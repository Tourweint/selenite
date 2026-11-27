package main

/*
原生截图的遮罩窗组（2026-11-26 起多显示器）：每块显示器一张 mygo 原生窗（不是 WebView 页面）
+ package ui 自绘，共享同一张整虚拟桌面冻结帧与同一份拖动状态。

指针 / 键盘 API 以 mygo v0.10.0 的源码为准：
  ui/input.go  PointerPosition / PressedButton —— 按下期间框架 SetCapture，
    移出窗口仍收移动事件（坐标可为负 / 超界），跨屏拖动靠的就是这个
  Context.Shortcut(0, ui.KeyEscape)            —— 同 menuView 的方向键 / Enter
  Window.Invalidate —— 任意线程安全；拖动归属窗推进共享 drag 后，用它喂别的屏重绘，
    压暗 / 选框才能跨屏同步（ui 是每窗一个 runtime，别的窗收不到指针事件）。

多屏交互口径：
  - 按下发生在哪块屏，拖动就归属哪块屏的视图推进（snapStep 收全局物理像素）；
    悬停高亮每块屏自己画自己光标下的窗口。
  - 结论只回给 session.done 一次；窗怎么销毁、焦点去哪，close() 统一收。
*/

import (
	"fmt"
	"image"

	"github.com/egoist/mygo"
	"github.com/egoist/mygo/ui"
)

const (
	snapshotHint      = "拖动框选 · 单击选窗口 · Esc 取消"
	snapshotHintWidth = 268.0
)

// snapshotOutcome 一次遮罩的结论：取消，或要截的矩形（虚拟桌面物理像素）。
type snapshotOutcome struct {
	canceled bool
	rect     pxRect
}

// snapshotWin 一块屏的遮罩窗。
type snapshotWin struct {
	sess    *snapshotSession
	display displayInfo // 本屏的 mygo Bounds（DIP）与 ScaleFactor
	index   int         // 显示器序号（窗口标题 / 元素 key 用）

	bitmap  *ui.Bitmap // 本屏的冻结帧切片
	scale   float64
	left    int // 本遮罩左上角的屏幕坐标（物理像素），建窗后取自 GetWindowRect
	top     int
	width   float32 // 遮罩尺寸（DIP）= 本屏 Bounds
	height  float32
	self    uintptr          // 遮罩窗自己的 Win32 句柄（吸附时排除自己就靠它不在名单里）
	exclude map[uintptr]bool // 本窗要排除的窗（建窗前后差集，遮罩自己已摘走）
	overlay *mygo.Window

	// 悬停缓存（每窗一份；同一位置不重复查）。
	hoverKeyX int // 全局物理像素
	hoverKeyY int
	hoverPx   pxRect
	hover     dipRect
	hoverOK   bool
}

// snapshotSession 一场遮罩：所有屏的窗、共享的冻结帧与拖动状态。
type snapshotSession struct {
	frame *image.RGBA // 整条虚拟桌面冻结帧（物理像素）
	vs    pxRect      // 虚拟桌面的屏幕坐标（物理像素）
	wins  []*snapshotWin

	drag     snapDrag // 全局物理像素；只有拖动归属窗的视图推进它
	dragFrom *snapshotWin

	finished bool
	done     chan snapshotOutcome
}

// openSnapshotSession 建出所有屏的遮罩窗。汇入主线程：读显示器列表、建位图、
// 建窗都要在主线程，而且「建窗前后各数一次本进程的顶层窗」要在同一段主线程代码里做，
// 中间不能插进别的窗。
func openSnapshotSession(target snapshotTarget, frame *image.RGBA) (*snapshotSession, error) {
	var (
		sess    *snapshotSession
		failure error
		ran     bool
	)
	mygo.RunOnMain(func() {
		ran = true
		sess, failure = openSessionOnMain(target, frame)
	})
	if !ran {
		return nil, errSnapshotNoWindow // 主循环不在（老壳 / 测试环境）
	}
	return sess, failure
}

func openSessionOnMain(target snapshotTarget, frame *image.RGBA) (*snapshotSession, error) {
	displays := shellDisplays()
	sess := &snapshotSession{
		frame: frame,
		vs:    target.vs,
		done:  make(chan snapshotOutcome, 1),
	}
	for _, d := range displays {
		if d.W <= 0 || d.H <= 0 || d.ScaleFactor <= 0 {
			continue
		}
		sess.wins = append(sess.wins, &snapshotWin{
			sess:    sess,
			display: d, // 整个拷过来（含 Px 物理矩形）——漏字段会让切片宽高算成 0
			index:   len(sess.wins),
		})
	}
	if len(sess.wins) == 0 {
		return nil, fmt.Errorf("没有可用的显示器")
	}

	for _, w := range sess.wins {
		if err := w.openOnMain(); err != nil {
			// 收掉已建出来的窗，别留半场：一半屏压暗一半屏能点。
			for _, built := range sess.wins {
				if built.overlay != nil && !built.overlay.IsDestroyed() {
					built.overlay.Destroy()
				}
			}
			return nil, err
		}
	}
	// 焦点给光标所在的那块屏（拖动多半从它开始）。
	if w := sess.winAtCursor(); w != nil {
		w.overlay.Focus()
	}
	return sess, nil
}

// winAtCursor 光标所在的屏，没有就第一块。
func (s *snapshotSession) winAtCursor() *snapshotWin {
	if cx, cy, ok := cursorScreenPos(); ok {
		for _, w := range s.wins {
			if w.containsScreen(cx, cy) {
				return w
			}
		}
	}
	if len(s.wins) > 0 {
		return s.wins[0]
	}
	return nil
}

// containsScreen 本屏盖不盖这个屏幕坐标（物理像素）：以建窗后校准过的 left/top
// 与 DIP×scale 的宽高为准。
func (w *snapshotWin) containsScreen(x, y int) bool {
	return x >= w.left && x < w.left+w.dipToPxRound(w.width) &&
		y >= w.top && y < w.top+w.dipToPxRound(w.height)
}

// dipToPxRound 本屏 scale 下的 DIP → 物理像素（取整）。
func (w *snapshotWin) dipToPxRound(v float32) int {
	return dipToPx(v, w.scale)
}

// openOnMain 建一块屏的遮罩窗（主线程）。
func (w *snapshotWin) openOnMain() error {
	// 先把 scale / 尺寸定死，再算切片：frameSlice 会用到它们。顺序反过来时
	// w.scale 还是 0，DIP 兜底路径会算出 0×0（2026-11-26 真机抓到的 bug）。
	w.scale = w.display.ScaleFactor
	w.width, w.height = float32(w.display.W), float32(w.display.H)

	// 本屏的冻结帧切片：GDI 帧坐标 = 虚拟桌面，切出这块屏。切片只读，
	// 各窗共享同一底层数组不拷贝。
	// 越界就裁到帧内（Px 与虚拟桌面边界差几像素是常见的，别因此整张截不了）；
	// 裁完仍空才报，错误信息带上所有数值方便复制给我诊断（2026-11-26）。
	r := clipRect(w.frameSlice(), w.sess.frame.Rect.Dx(), w.sess.frame.Rect.Dy())
	if r.empty() {
		ox, oy := w.screenOrigin()
		return fmt.Errorf(
			"显示器 DIP %+v 推不出冻结帧切片：物理原点 (%d,%d) 虚拟桌面原点 (%d,%d) 原始切片 (%+v) 帧 %dx%d scale=%v left/top=(%d,%d)",
			w.display, ox, oy, w.sess.vs.X, w.sess.vs.Y, w.frameSlice(),
			w.sess.frame.Rect.Dx(), w.sess.frame.Rect.Dy(), w.scale, w.left, w.top,
		)
	}
	sub, ok := w.sess.frame.SubImage(image.Rect(r.X, r.Y, r.X+r.W, r.Y+r.H)).(*image.RGBA)
	if !ok {
		return fmt.Errorf("冻结帧切片类型不对")
	}
	w.bitmap = ui.NewBitmap(sub)

	before := ownTopLevelWindows()
	w.overlay = mygo.NewWindow(mygo.WindowOptions{
		Title:             fmt.Sprintf("Selenite 截图 %d", w.index+1),
		X:                 w.display.X,
		Y:                 w.display.Y,
		Width:             w.display.W,
		Height:            w.display.H,
		Frameless:         true,
		AlwaysOnTop:       true,
		SkipTaskbar:       true,
		DisableResize:     true,
		DisableMove:       true,
		DisableMinimize:   true,
		DisableMaximize:   true,
		DisableShadow:     true,
		DisableFullScreen: true,
		BackgroundColor:   "#000000", // 首帧之前别闪白
		Content:           ui.View(w.view),
	})
	w.exclude, w.self = newTopLevelWindowsExcluding(before)

	// 落点以遮罩窗自己的 GetWindowRect 为准（物理像素，虚拟桌面坐标）：混合 DPI 下
	// DIP Bounds ≠ 精确物理覆盖（mygo dips.go：每屏 DIP 原点 = 物理原点 × 96/minDPI），
	// 靠 DIP 推算会在 150% + 100% 的双屏上错位。left/top 校准后，frameSlice 给出的
	// 切片原点若跟着变了，重建一次切片（宽高按 DIP×scale 本就不差）。
	if wr, ok := windowBounds(w.self); ok {
		w.left, w.top = wr.X, wr.Y
		if fix := clipRect(w.frameSlice(), w.sess.frame.Rect.Dx(), w.sess.frame.Rect.Dy()); !fix.empty() && fix != r {
			if sub2, ok2 := w.sess.frame.SubImage(image.Rect(fix.X, fix.Y, fix.X+fix.W, fix.Y+fix.H)).(*image.RGBA); ok2 {
				w.bitmap = ui.NewBitmap(sub2)
			}
		}
	}
	return nil
}

// frameSlice 本屏在整虚拟桌面冻结帧里的物理像素矩形（帧内坐标）。
// 原点与宽高优先用本屏的 Win32 物理矩形 Px（EnumDisplayMonitors 直接给的，混合 DPI 也准）；
// 原点在校准后（left/top）用窗自己的真实落点。绝不从 DIP 原点推物理——mygo dips.go
// 的 DIP 原点 = 物理原点 × 96/minDPI，反推必错位（正是「推不出切片」的根因）。
func (w *snapshotWin) frameSlice() pxRect {
	if w.display.Px.empty() && w.scale <= 0 {
		return pxRect{} // 物理矩形和 scale 都没有：没法定尺寸，别拿 0 去建空位图
	}
	ox, oy := w.screenOrigin()
	if !w.display.Px.empty() {
		return pxRect{X: ox - w.sess.vs.X, Y: oy - w.sess.vs.Y, W: w.display.Px.W, H: w.display.Px.H}
	}
	return pxRect{X: ox - w.sess.vs.X, Y: oy - w.sess.vs.Y, W: w.dipToPxRound(w.width), H: w.dipToPxRound(w.height)}
}

// screenOrigin 本屏左上角的物理像素（虚拟桌面坐标）。优先级：
//  1. 校准后的遮罩窗真实落点（GetWindowRect）；
//  2. Win32 枚举的显示器物理矩形 Px（GetMonitorInfo，混 DPI 也准）；
//  3. 都没有才按 DIP×scale 兜底（单屏/等缩放才准，测试桩里用）。
func (w *snapshotWin) screenOrigin() (int, int) {
	if w.left != 0 || w.top != 0 {
		return w.left, w.top
	}
	if !w.display.Px.empty() {
		return w.display.Px.X, w.display.Px.Y
	}
	return dipToPx(float32(w.display.X), w.scale), dipToPx(float32(w.display.Y), w.scale)
}

// close 销毁所有遮罩窗并把主窗口拉回前台——别让焦点留在已销毁的窗口上。
func (s *snapshotSession) close() {
	mygo.RunOnMain(func() {
		for _, w := range s.wins {
			if w.overlay != nil && !w.overlay.IsDestroyed() {
				w.overlay.Destroy()
			}
		}
		if win != nil && !win.IsDestroyed() {
			win.Focus()
		}
	})
}

// finish 收尾（只做一次）：把结论交给 Bind goroutine。之后的帧什么都不画。
func (s *snapshotSession) finish(out snapshotOutcome) {
	if s.finished {
		return
	}
	s.finished = true
	select {
	case s.done <- out:
	default:
	}
}

// displaysOf 这场遮罩覆盖的显示器信息（圆角像素换算用）。
func (s *snapshotSession) displaysOf() []displayInfo {
	out := make([]displayInfo, 0, len(s.wins))
	for _, w := range s.wins {
		out = append(out, w.display)
	}
	return out
}

// pokeOthers 拖动 / 收尾状态变了，喂**别的**屏重绘（本窗的指针事件自然会触发自己
// 的重绘）。Invalidate 任意线程安全、一帧内的多次调用合并成一次。
func (s *snapshotSession) pokeOthers(from *snapshotWin) {
	for _, w := range s.wins {
		if w != from {
			w.overlay.Invalidate()
		}
	}
}

// view 本窗的每帧入口。
func (w *snapshotWin) view(c *ui.Context) {
	w.sess.viewWin(w, c)
}

// viewWin 一块屏的每帧：读指针 → 推状态机 → 画冻结帧、压暗、选框、尺寸标签、提示条。
// 选区（含别的屏正在拖的那份）用全局物理像素换算到本窗内画。
func (s *snapshotSession) viewWin(w *snapshotWin, c *ui.Context) {
	if s.finished {
		return
	}
	W, H := w.width, w.height
	if c.Shortcut(0, ui.KeyEscape) {
		s.finish(snapshotOutcome{canceled: true})
		return
	}

	// 指针层：整窗一块透明盒子。按下落在任何一层都算到它头上。
	pad := ui.Box(c).Absolute().Left(0).Top(0).Width(W).Height(H).Cursor(ui.CursorCrosshair)
	x, y, _ := pad.PointerPosition() // 窗内 DIP；按下期间跨屏可为负 / 超界
	button, down := pad.PressedButton()
	if down && button == 0 && s.dragFrom == nil {
		s.dragFrom = w
	}
	// 指针 → 全局物理像素：窗内 DIP × 本屏 scale + 窗的物理落点。
	gx := w.left + w.dipToPxRound(x)
	gy := w.top + w.dipToPxRound(y)
	switch snapStep(&s.drag, snapPointer{X: gx, Y: gy, Button: button, Down: down}, s.vs.X, s.vs.Y, s.vs.W, s.vs.H) {
	case settleCancel:
		s.finish(snapshotOutcome{canceled: true})
		return
	case settleClick:
		r, ok := w.windowUnderGlobal(gx, gy)
		if !ok {
			s.finish(snapshotOutcome{canceled: true})
			return
		}
		s.finish(snapshotOutcome{rect: r})
		return
	case settleDrag:
		s.finish(snapshotOutcome{rect: s.drag.rect()})
		return
	}

	// 现在的高亮：任一屏拖动中是选框，否则是本屏光标下的窗口。
	var selPx pxRect // 全局物理像素
	switch {
	case s.drag.Active:
		selPx = s.drag.rect()
	default:
		var ok bool
		selPx, ok = w.hoverRectGlobal(gx, gy)
		if !ok {
			selPx = pxRect{}
		}
	}
	dragging := s.drag.Active && !selPx.empty()

	// 拖动归属窗每帧喂别的屏：压暗 / 选框跨屏同步。Invalidate 一帧内合并，
	// 每帧调一次正好一比一。
	if s.drag.Active && s.dragFrom == w {
		s.pokeOthers(w)
	}

	// ── 画（全部换算到本窗内 DIP）──
	full := dipRect{0, 0, W, H}
	pad.Children(func() {
		ui.Image(c, w.bitmap).Absolute().Left(0).Top(0).Width(W).Height(H)
		selDip := rectToDip(selPx, w.left, w.top, w.scale)
		var selPtr *dipRect
		if dragging || !selDip.empty() {
			selPtr = &selDip
		}
		for i, strip := range dimStrips(full, selPtr) {
			ui.Box(c.Key(i)).Absolute().Left(strip.X).Top(strip.Y).Width(strip.W).Height(strip.H).Background(ui.RGBA(0, 0, 0, snapshotDimAlpha))
		}
		// 顶部居中的操作提示条：每一帧都画——光标在桌面 / 任务栏上没有可高亮的窗口时，
		// 用户也得知道怎么操作。挂在指针层下面，落在它上面的按下照样算到指针层。
		ui.Column(c).Absolute().Left((W - snapshotHintWidth) / 2).Top(16).Width(snapshotHintWidth).Height(32).Center().Background(ui.Hex("#191919")).Radius(10).Children(func() {
			ui.Text(c, snapshotHint).FontSize(12).Font(popoverFont).TextColor(ui.Hex("#f7f7f5"))
		})
		if selDip.empty() {
			return
		}
		// 圆角选框：外圈深色勾边 + 内圈亮蓝，亮底暗底都看得清。
		ui.Box(c.Key("sel-out")).Absolute().Left(selDip.X-1).Top(selDip.Y-1).Width(selDip.W+2).Height(selDip.H+2).Border(1, ui.RGBA(0, 0, 0, 0.55)).Radius(snapshotCornerRadius)
		ui.Box(c.Key("sel-in")).Absolute().Left(selDip.X).Top(selDip.Y).Width(selDip.W).Height(selDip.H).Border(1, ui.Hex("#3d8bff")).Radius(snapshotCornerRadius)
		text := fmt.Sprintf("%d × %d", selPx.W, selPx.H)
		lx, ly := labelPos(selDip, estimateTextWidth(text), W, H)
		ui.Column(c).Absolute().Left(lx).Top(ly).Padding(3, 8).Background(ui.Hex("#191919")).Radius(6).Children(func() {
			ui.Text(c, text).FontSize(12).Font(popoverFont).TextColor(ui.Hex("#f7f7f5"))
		})
	})
}

// windowUnderGlobal 全局屏幕坐标下最上面的可截窗口（物理像素，虚拟桌面坐标）。
// 找不到（桌面、任务栏、自己）返回 false。
func (w *snapshotWin) windowUnderGlobal(sx, sy int) (pxRect, bool) {
	r, ok := windowAtScreenPoint(int32(sx), int32(sy), w.exclude)
	return r, ok && !r.empty()
}

// hoverRectGlobal 悬停高亮的窗口（全局物理像素）。同一位置不重复查：不动鼠标的
// 那些帧直接用上次的结果。
func (w *snapshotWin) hoverRectGlobal(x, y int) (pxRect, bool) {
	if !w.hoverOK || x != w.hoverKeyX || y != w.hoverKeyY {
		w.hoverPx, w.hoverOK = w.windowUnderGlobal(x, y)
		w.hoverKeyX, w.hoverKeyY = x, y
		w.hover = rectToDip(w.hoverPx, w.left, w.top, w.scale)
	}
	return w.hoverPx, w.hoverOK
}
