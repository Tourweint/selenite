package main

/*
原生截图的纯函数（可单测）：矩形、DIP↔物理像素、压暗条带、拖动状态机、编码回退。
这里不碰 Win32、不碰 mygo 的窗口，输入输出全是值。
*/

import (
	"bytes"
	"encoding/base64"
	"image"
	"image/jpeg"
	"image/png"
	"math"

	xdraw "golang.org/x/image/draw"
)

const (
	// snapshotMaxBytes 编码后的上限 = 页面的 MAX_IMAGE_BYTES（attachments.js，8MB）。
	snapshotMaxBytes = 8 << 20
	// snapshotMaxWidth PNG、JPEG 都超限时，等比缩到这个宽度再编码。
	snapshotMaxWidth = 2560
	// snapshotJPEGQuality PNG 超限后先转 JPEG，质量 90。
	snapshotJPEGQuality = 90
	// snapshotClickSlopPx 按下到松开位移小于这个值（**物理像素**）算单击，走窗口吸附。
	snapshotClickSlopPx = 6
	// snapshotDimAlpha 选区之外压暗多少（黑，0.45）。
	snapshotDimAlpha = 0.45
	// snapshotCornerRadius 选框与成图的圆角（DIP；成图按所在屏 scale 换算成像素）。
	snapshotCornerRadius = 8.0
)

// snapshotCornerRadiusPxOf 成图的圆角像素值：按选区所在屏的 scale 把 DIP 圆角换算成
// 像素（findDisplayScale 找不到就用 DIP 值四舍五入）。跨屏选区取起点那块屏的 scale。
func snapshotCornerRadiusPxOf(sel pxRect, displays []displayInfo) int {
	scale := 1.0
	for _, d := range displays {
		if d.ScaleFactor <= 0 || d.Px.empty() {
			continue
		}
		// 选区起点落在哪块屏，就用哪块的 scale。
		if sel.X >= d.Px.X && sel.X < d.Px.X+d.Px.W && sel.Y >= d.Px.Y && sel.Y < d.Px.Y+d.Px.H {
			scale = d.ScaleFactor
			break
		}
	}
	return dipToPx(snapshotCornerRadius, scale)
}

// pxRect 物理像素矩形（X,Y 是左上角）。
type pxRect struct{ X, Y, W, H int }

// dipRect 遮罩窗内的 DIP 矩形。
type dipRect struct{ X, Y, W, H float32 }

func (r pxRect) empty() bool  { return r.W <= 0 || r.H <= 0 }
func (r dipRect) empty() bool { return r.W <= 0.01 || r.H <= 0.01 }

// ── 矩形 ───────────────────────────────────────────────

// clipRect 把矩形裁到 [0,w) × [0,h) 里；裁完什么都不剩返回零值（empty）。
func clipRect(r pxRect, w, h int) pxRect {
	x0, y0 := max(r.X, 0), max(r.Y, 0)
	x1, y1 := min(r.X+r.W, w), min(r.Y+r.H, h)
	if x1 <= x0 || y1 <= y0 {
		return pxRect{}
	}
	return pxRect{x0, y0, x1 - x0, y1 - y0}
}

// clipDipRect 同 clipRect，DIP 口径。
func clipDipRect(r dipRect, w, h float32) dipRect {
	x0, y0 := max(r.X, 0), max(r.Y, 0)
	x1, y1 := min(r.X+r.W, w), min(r.Y+r.H, h)
	if x1 <= x0 || y1 <= y0 {
		return dipRect{}
	}
	return dipRect{x0, y0, x1 - x0, y1 - y0}
}

// ── DIP ↔ 物理像素（换算只在这一处）────────────────────

// dipToPx DIP → 物理像素，四舍五入。150% 下 100 DIP = 150px，200% 下 = 200px。
func dipToPx(v float32, scale float64) int {
	return int(math.Round(float64(v) * scale))
}

// pxToDip 物理像素 → DIP。
func pxToDip(v int, scale float64) float32 {
	return float32(float64(v) / scale)
}

// rectToPx DIP 矩形 → 物理像素矩形：左右上下各算一次再相减，选框边缘与截图像素一一对齐
// （不先算宽高再乘，那样 150% 下会差 1px）。
func rectToPx(r dipRect, scale float64) pxRect {
	if r.empty() {
		return pxRect{}
	}
	l, t := dipToPx(r.X, scale), dipToPx(r.Y, scale)
	right, bottom := dipToPx(r.X+r.W, scale), dipToPx(r.Y+r.H, scale)
	return pxRect{l, t, right - l, bottom - t}
}

// rectToDip 物理像素矩形 → DIP 矩形；(ox,oy) 是物理坐标系里 DIP 原点的位置
// （遮罩窗左上角的屏幕坐标）。
func rectToDip(r pxRect, ox, oy int, scale float64) dipRect {
	if r.empty() {
		return dipRect{}
	}
	return dipRect{
		X: pxToDip(r.X-ox, scale),
		Y: pxToDip(r.Y-oy, scale),
		W: pxToDip(r.W, scale),
		H: pxToDip(r.H, scale),
	}
}

// displayInfo 一块显示器：Px 是它的物理矩形（虚拟桌面坐标，GetMonitorInfo 来的，
// 混合 DPI 下 DIP 推不出物理原点，必须单独存）；X/Y/W/H 是 mygo 的 DIP Bounds，
// ScaleFactor 是它的缩放。DIP 三样建窗用，物理矩形抓帧 / 切片用。
type displayInfo struct {
	Px          pxRect // 物理矩形（虚拟桌面坐标）
	X, Y, W, H  int    // mygo Bounds，DIP
	ScaleFactor float64
}

func absInt(v int) int {
	if v < 0 {
		return -v
	}
	return v
}

// ── 压暗条带 ───────────────────────────────────────────

// dimStrips 选区**之外**要压暗的区域：没有选区就是整屏一条；有选区就是上下左右最多四条，
// 选区本身不盖，留在原亮度——这就是「高亮」。
func dimStrips(full dipRect, sel *dipRect) []dipRect {
	if sel == nil || sel.empty() {
		return []dipRect{full}
	}
	s := clipDipRect(*sel, full.W, full.H)
	if s.empty() {
		return []dipRect{full}
	}
	right, bottom := s.X+s.W, s.Y+s.H
	strips := make([]dipRect, 0, 4)
	add := func(x, y, w, h float32) {
		if w > 0.01 && h > 0.01 {
			strips = append(strips, dipRect{x, y, w, h})
		}
	}
	add(full.X, full.Y, full.W, s.Y-full.Y)           // 上
	add(full.X, bottom, full.W, full.Y+full.H-bottom) // 下
	add(full.X, s.Y, s.X-full.X, s.H)                 // 左
	add(right, s.Y, full.X+full.W-right, s.H)         // 右
	return strips
}

// ── 尺寸标签的位置 ─────────────────────────────────────

// estimateTextWidth 估一段 12px 文字的宽度（DIP）：CJK 按一个字宽，其余按半个多一点。
// 只用来摆尺寸标签，差几个像素无妨。
func estimateTextWidth(s string) float32 {
	w := float32(16) // 左右 padding
	for _, r := range s {
		if r > 0x2E7F {
			w += 12
		} else {
			w += 6.8
		}
	}
	return w
}

const snapshotLabelHeight = 22

// labelPos 尺寸标签贴在选区右下角外侧；出了屏就挪回选区内侧，保证标签整块在屏内。
func labelPos(sel dipRect, textW, w, h float32) (x, y float32) {
	x, y = sel.X+sel.W+4, sel.Y+sel.H+4
	if x+textW > w-4 {
		x = sel.X + sel.W - textW - 4
	}
	if y+snapshotLabelHeight > h-4 {
		y = sel.Y + sel.H - snapshotLabelHeight - 4
	}
	return max(x, 4), max(y, 4)
}

// ── 拖动状态机 ─────────────────────────────────────────

// snapPointer 一帧的指针快照。Button：0 主键、1 右键、2 中键；Down = 正按着。
// X/Y 是**虚拟桌面物理像素**（2026-11-26 起跨屏拖动：按下后框架 SetCapture，
// 移出本遮罩窗仍收移动事件，坐标可为负/超界）。
type snapPointer struct {
	X, Y   int
	Button int
	Down   bool
}

// snapDrag 一次按下—拖动—松开；坐标全是虚拟桌面物理像素。只在主线程读写。
type snapDrag struct {
	Active bool
	SX, SY int // 按下点
	CX, CY int // 当前点 / 松开点
}

type snapSettle int

const (
	settleNone   snapSettle = iota // 还没结论
	settleCancel                   // 右键：取消
	settleClick                    // 位移过小：单击，走窗口吸附
	settleDrag                     // 框选完成
)

// snapStep 推进一步状态机：返回这一帧的结论。指针位置先夹回虚拟桌面内——拖出
// 屏幕外再松开，选框最多到桌面边，不会算出负尺寸。
func snapStep(d *snapDrag, p snapPointer, vx, vy, vw, vh int) snapSettle {
	if p.Down && p.Button == 1 {
		return settleCancel
	}
	x, y := min(max(p.X, vx), vx+vw), min(max(p.Y, vy), vy+vh)
	if p.Down && p.Button == 0 {
		if !d.Active {
			d.Active, d.SX, d.SY = true, x, y
		}
		d.CX, d.CY = x, y
		return settleNone
	}
	if !d.Active {
		return settleNone
	}
	d.Active = false
	d.CX, d.CY = x, y // 松开那一帧的位置也要算上：它可能比最后一个按住帧多走几像素
	// 单击判距用物理像素：各屏 scale 不同，DIP 阈值不好定；6 物理像素手一抖很难超。
	if hypotInt(d.CX-d.SX, d.CY-d.SY) < snapshotClickSlopPx {
		return settleClick
	}
	return settleDrag
}

// rect 当前选框（任意方向拖都归一成左上角 + 正宽高），虚拟桌面物理像素。
func (d snapDrag) rect() pxRect {
	return pxRect{min(d.SX, d.CX), min(d.SY, d.CY), absInt(d.CX - d.SX), absInt(d.CY - d.SY)}
}

func hypotInt(dx, dy int) float64 {
	return math.Hypot(float64(dx), float64(dy))
}

// ── 像素 ───────────────────────────────────────────────

// frameRGBA 把 GDI 抓到的 32bpp BGRA 缓冲**就地**变成 image.RGBA（不拷贝）：
// 交换 B/R，并把 alpha 钉成 255——屏幕 DC 抓下来的 alpha 常常是 0，不钉就会得到一张全透明的图。
func frameRGBA(bgra []byte, w, h int) *image.RGBA {
	n := w * h * 4
	if w <= 0 || h <= 0 || len(bgra) < n {
		return nil
	}
	pix := bgra[:n]
	for i := 0; i+3 < n; i += 4 {
		pix[i], pix[i+2] = pix[i+2], pix[i]
		pix[i+3] = 0xff
	}
	return &image.RGBA{Pix: pix, Stride: w * 4, Rect: image.Rect(0, 0, w, h)}
}

// cropRGBA 按物理像素矩形从冻结帧里抠出选区（r 已是帧内坐标）。
func cropRGBA(src *image.RGBA, r pxRect) *image.RGBA {
	if src == nil || r.empty() {
		return nil
	}
	r = clipRect(r, src.Rect.Dx(), src.Rect.Dy())
	if r.empty() {
		return nil
	}
	dst := image.NewRGBA(image.Rect(0, 0, r.W, r.H))
	for row := 0; row < r.H; row++ {
		from := src.PixOffset(r.X, r.Y+row)
		copy(dst.Pix[row*dst.Stride:row*dst.Stride+r.W*4], src.Pix[from:from+r.W*4])
	}
	return dst
}

// roundCorners 把成图的四个角抹成透明圆角（r 像素半径）：每角处理 r×r 的角块，
// 圆心在距两条边各 r 的内切点（左上角 = (r, r)），到圆心距离 > r 的像素抹成透明。
// 拿到的图已是独立拷贝（cropRGBA 的产物），就地改 alpha 不动冻结帧。
func roundCorners(img *image.RGBA, r int) *image.RGBA {
	if img == nil || r <= 0 {
		return img
	}
	w, h := img.Rect.Dx(), img.Rect.Dy()
	if 2*r > w || 2*r > h {
		r = min(w, h)/2 - 1
		if r <= 0 {
			return img // 图太小，圆不下
		}
	}
	r2 := r * r
	for corner := 0; corner < 4; corner++ {
		// 角块范围与圆心：左上 / 右上 / 左下 / 右下，右上 = 镜像左上。
		x0, x1, cx := 0, r, r
		if corner&1 != 0 {
			x0, x1, cx = w-r, w, w-1-r
		}
		y0, y1, cy := 0, r, r
		if corner&2 != 0 {
			y0, y1, cy = h-r, h, h-1-r
		}
		for y := y0; y < y1; y++ {
			for x := x0; x < x1; x++ {
				dx, dy := x-cx, y-cy
				if dx*dx+dy*dy > r2 {
					img.Pix[img.PixOffset(x, y)+3] = 0
				}
			}
		}
	}
	return img
}

// resizeRGBA 等比缩到目标宽度（双线性）。
func resizeRGBA(src *image.RGBA, targetW int) *image.RGBA {
	w, h := src.Rect.Dx(), src.Rect.Dy()
	targetW = max(targetW, 1)
	targetH := max(int(math.Round(float64(h)*float64(targetW)/float64(w))), 1)
	dst := image.NewRGBA(image.Rect(0, 0, targetW, targetH))
	xdraw.BiLinear.Scale(dst, dst.Bounds(), src, src.Bounds(), xdraw.Src, nil)
	return dst
}

// ── 编码回退 ───────────────────────────────────────────

// encodeSnapshot 出一张能过页面 8MB 上限的图：
//
//	PNG ≤ maxBytes → PNG
//	否则 JPEG（质量 90）≤ maxBytes → JPEG
//	否则等比缩到宽 ≤ maxWidth，再各编一次取小的那张
//	仍超 → errSnapshotTooLarge
func encodeSnapshot(img *image.RGBA, maxBytes, maxWidth int) (SnapshotResult, error) {
	if img == nil || img.Rect.Empty() {
		return SnapshotResult{}, errSnapshotEmpty
	}
	if data, err := pngBytes(img); err == nil && len(data) <= maxBytes {
		return pngResult(img, data), nil
	}
	if data, err := jpegBytes(img); err == nil && len(data) <= maxBytes {
		return jpegResult(img, data), nil
	}
	scaled := resizeRGBA(img, min(img.Rect.Dx(), maxWidth))
	jpg, errJ := jpegBytes(scaled)
	pngData, errP := pngBytes(scaled)
	switch {
	case errJ != nil && errP != nil:
		return SnapshotResult{}, errSnapshotTooLarge
	case errJ != nil || (errP == nil && len(pngData) <= len(jpg)):
		if len(pngData) > maxBytes {
			return SnapshotResult{}, errSnapshotTooLarge
		}
		return pngResult(scaled, pngData), nil
	default:
		if len(jpg) > maxBytes {
			return SnapshotResult{}, errSnapshotTooLarge
		}
		return jpegResult(scaled, jpg), nil
	}
}

func pngResult(img *image.RGBA, data []byte) SnapshotResult {
	return SnapshotResult{MimeType: "image/png", Data: base64.StdEncoding.EncodeToString(data), Width: img.Rect.Dx(), Height: img.Rect.Dy()}
}

func jpegResult(img *image.RGBA, data []byte) SnapshotResult {
	return SnapshotResult{MimeType: "image/jpeg", Data: base64.StdEncoding.EncodeToString(data), Width: img.Rect.Dx(), Height: img.Rect.Dy()}
}

func pngBytes(img image.Image) ([]byte, error) {
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

func jpegBytes(img image.Image) ([]byte, error) {
	var buf bytes.Buffer
	if err := jpeg.Encode(&buf, img, &jpeg.Options{Quality: snapshotJPEGQuality}); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}
