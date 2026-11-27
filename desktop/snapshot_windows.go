//go:build windows

package main

/*
原生截图的 Win32 部分：GDI 抓屏、显示器、光标下的窗口。

调用方式：标准库 syscall（LazyDLL + SyscallN）。没用 golang.org/x/sys/windows——它要连
sum.golang.org 校验 go.sum（2026-11-25 本机不通），而本机 purego v0.11.1 在 Windows 上
没有 Dlopen、取地址仍得靠标准库；所以直接用标准库，go.mod / go.sum 一个字没动。

坐标全是物理像素（壳进程是 Per-Monitor-Aware V2，见 snapshot.go 文头）。
*/

import (
	"errors"
	"fmt"
	"image"
	"syscall"
	"unicode/utf16"
	"unsafe"

	"github.com/egoist/mygo"
)

const (
	srcCopy                  = 0x00CC0020
	captureBlt               = 0x40000000
	biRGB                    = 0
	dibRGBColors             = 0
	gaRoot                   = 2
	gwhHwndNext              = 2
	dwmwaExtendedFrameBounds = 9
	dwmwaCloaked             = 14
	monitorDefaultToNearest  = 1
	// GetSystemMetrics 的多显示器下标（SM_XVIRTUALSCREEN 等）：整条虚拟桌面的边界。
	smXVirtualScreen  = 76
	smYVirtualScreen  = 77
	smCXVirtualScreen = 78
	smCYVirtualScreen = 79
	// snapshotMaxSide 单块显示器边长的上限，防脏数据开出一块离谱的缓冲。
	snapshotMaxSide = 16384
)

var (
	snapUser32   = syscall.NewLazyDLL("user32.dll")
	snapGdi32    = syscall.NewLazyDLL("gdi32.dll")
	snapDwmapi   = syscall.NewLazyDLL("dwmapi.dll")
	snapKernel32 = syscall.NewLazyDLL("kernel32.dll")

	procGetCursorPos          = snapUser32.NewProc("GetCursorPos")
	procMonitorFromPoint      = snapUser32.NewProc("MonitorFromPoint")
	procGetMonitorInfo        = snapUser32.NewProc("GetMonitorInfoW")
	procWindowFromPoint       = snapUser32.NewProc("WindowFromPoint")
	procGetDC                 = snapUser32.NewProc("GetDC") // 取屏/还屏是 user32 的，不在 gdi32
	procReleaseDC             = snapUser32.NewProc("ReleaseDC")
	procGetAncestor           = snapUser32.NewProc("GetAncestor")
	procGetWindowRect         = snapUser32.NewProc("GetWindowRect")
	procGetClassName          = snapUser32.NewProc("GetClassNameW")
	procIsWindowVisible       = snapUser32.NewProc("IsWindowVisible")
	procIsIconic              = snapUser32.NewProc("IsIconic")
	procWindowThreadProcessId = snapUser32.NewProc("GetWindowThreadProcessId")
	procGetShellWindow        = snapUser32.NewProc("GetShellWindow")
	procGetTopWindow          = snapUser32.NewProc("GetTopWindow")
	procGetWindow             = snapUser32.NewProc("GetWindow")
	procGetSystemMetrics      = snapUser32.NewProc("GetSystemMetrics")
	procEnumDisplayMonitors   = snapUser32.NewProc("EnumDisplayMonitors")
	procDwmGetWindowAttribute = snapDwmapi.NewProc("DwmGetWindowAttribute")
	procCreateCompatibleDC    = snapGdi32.NewProc("CreateCompatibleDC")
	procCreateDIBSection      = snapGdi32.NewProc("CreateDIBSection")
	procSelectObject          = snapGdi32.NewProc("SelectObject")
	procBitBlt                = snapGdi32.NewProc("BitBlt")
	procDeleteObject          = snapGdi32.NewProc("DeleteObject")
	procDeleteDC              = snapGdi32.NewProc("DeleteDC")
	procGdiFlush              = snapGdi32.NewProc("GdiFlush")
	procGetCurrentProcessId   = snapKernel32.NewProc("GetCurrentProcessId")
)

type winPoint struct{ X, Y int32 }

type winRect struct{ Left, Top, Right, Bottom int32 }

func (r winRect) toPx() pxRect {
	return pxRect{X: int(r.Left), Y: int(r.Top), W: int(r.Right - r.Left), H: int(r.Bottom - r.Top)}
}

func (r winRect) contains(x, y int32) bool {
	return x >= r.Left && x < r.Right && y >= r.Top && y < r.Bottom
}

type winMonitorInfo struct {
	Size    uint32
	Monitor winRect
	Work    winRect
	Flags   uint32
}

type winBitmapInfoHeader struct {
	Size          uint32
	Width, Height int32
	Planes        uint16
	BitCount      uint16
	Compression   uint32
	SizeImage     uint32
	XPelsPerMeter int32
	YPelsPerMeter int32
	ClrUsed       uint32
	ClrImportant  uint32
}

type winBitmapInfo struct {
	Header winBitmapInfoHeader
	Colors [1]uint32
}

// packPoint 把两个 int32 打包成一个 uintptr：POINT 按值传参时 8 字节正好占一个寄存器
// （Windows x64 调用约定），所以 MonitorFromPoint / WindowFromPoint 这样传等价于传结构体。
func packPoint(x, y int32) uintptr {
	return uintptr(uint64(uint32(x)) | uint64(uint32(y))<<32)
}

func nativeSnapshotSupported() bool { return true }

// snapshotGrab 整条虚拟桌面抓一帧（含全部显示器，物理像素；负坐标是常态，见
// snapshot.go 文头）。先于遮罩窗存在，所以遮罩不会进截图。
func snapshotGrab() (snapshotTarget, *image.RGBA, error) {
	x, y, w, h := virtualScreenBounds()
	if w <= 0 || h <= 0 || w > snapshotMaxSide || h > snapshotMaxSide {
		return snapshotTarget{}, nil, fmt.Errorf("虚拟桌面尺寸不对：%dx%d", w, h)
	}
	frame, err := captureScreenFrame(pxRect{X: x, Y: y, W: w, H: h})
	if err != nil {
		return snapshotTarget{}, nil, err
	}
	return snapshotTarget{vs: pxRect{X: x, Y: y, W: w, H: h}}, frame, nil
}

// virtualScreenBounds 整条虚拟桌面的边界（GetSystemMetrics SM_*VIRTUALSCREEN，
// 物理像素；X/Y 常为负——副屏在主屏左边时原点往左偏）。
func virtualScreenBounds() (x, y, w, h int) {
	r1, _, _ := syscall.SyscallN(procGetSystemMetrics.Addr(), smXVirtualScreen)
	r2, _, _ := syscall.SyscallN(procGetSystemMetrics.Addr(), smYVirtualScreen)
	r3, _, _ := syscall.SyscallN(procGetSystemMetrics.Addr(), smCXVirtualScreen)
	r4, _, _ := syscall.SyscallN(procGetSystemMetrics.Addr(), smCYVirtualScreen)
	x, y = int(int32(r1)), int(int32(r2))
	w, h = int(int32(r3)), int(int32(r4))
	return x, y, w, h
}

// enumDisplayMonitors 枚举每块显示器；fn 收 HMONITOR。syscall.NewCallback 只能
// 一个在飞（同 mygo system.go 的 monitorSink 写法），用完清掉。
func enumDisplayMonitors(fn func(mon uintptr)) {
	var sink uintptr
	cb := syscall.NewCallback(func(mon, _, _, _ uintptr) uintptr {
		if fn != nil {
			fn(mon)
		}
		return 1
	})
	sink = cb
	syscall.SyscallN(procEnumDisplayMonitors.Addr(), 0, 0, sink, 0)
}

// pointToDIP 一个物理屏幕点的 DIP 位置（按所在屏 scale 换算；点不在任何屏上时
// 按最近屏）。与 mygo dips.go 的 pointToDIP 同规则：DIP = 屏 DIP 原点 +（物理差 × 96/dpi），
// 屏 DIP 原点 = 物理原点 × 96/minDPI。minDPI 从全部屏的 DPI 里取最小。
func pointToDIP(x, y int) (float32, float32) {
	mons := monitorDPIs()
	if len(mons) == 0 {
		return float32(x), float32(y)
	}
	minDPI := 96
	for _, m := range mons {
		if m.dpi < minDPI {
			minDPI = m.dpi
		}
	}
	// 找这个点落在哪块屏（MonitorFromPoint 语义：不在任何屏上取最近——这里
	// 简化取包含它的，取不到取中心最近的）。
	best := -1
	bestDist := int64(-1)
	for i, m := range mons {
		if x >= m.rect.X && x < m.rect.X+m.rect.W && y >= m.rect.Y && y < m.rect.Y+m.rect.H {
			best = i
			break
		}
		dx, dy := x-(m.rect.X+m.rect.W/2), y-(m.rect.Y+m.rect.H/2)
		d := int64(dx)*int64(dx) + int64(dy)*int64(dy)
		if bestDist < 0 || d < bestDist {
			best, bestDist = i, d
		}
	}
	if best < 0 {
		return float32(x), float32(y)
	}
	m := mons[best]
	dipOX, dipOY := scaledDip(m.rect.X, minDPI), scaledDip(m.rect.Y, minDPI)
	sx := float64(96) / float64(m.dpi)
	return float32(float64(dipOX) + float64(x-m.rect.X)*sx), float32(float64(dipOY) + float64(y-m.rect.Y)*sx)
}

// monitorDPIs 每块显示器的物理矩形与 DPI（MonitorFromPoint 拿不到 DPI，
// 用 GetDpiForMonitor 的等价：这里是 MonitorFromPoint + GetMonitorInfo + 96×scale——
// DPI 用 mygo 的 Displays 反查不可靠，改用 per-monitor DPI：按 monitor 句柄查）。
func monitorDPIs() []monitorInfoPx {
	mons := physicalMonitors()
	out := make([]monitorInfoPx, 0, len(mons))
	for _, m := range mons {
		out = append(out, monitorInfoPx{rect: m, dpi: monitorDPIAt(m)})
	}
	return out
}

// monitorInfoPx 一块屏的物理矩形与 DPI。
type monitorInfoPx struct {
	rect pxRect
	dpi  int
}

// monitorDPIAt 某物理矩形那块屏的 DPI（96 × mygo Display.ScaleFactor 反查：
// 按 DIP 尺寸×scale ≈ 物理尺寸配对——同尺寸同缩放的屏 scale 相同，配错也不影响 DPI）。
func monitorDPIAt(m pxRect) int {
	for _, d := range mygo.Screen.Displays() {
		if d.ScaleFactor <= 0 || d.Bounds.Width <= 0 {
			continue
		}
		w := dipToPx(float32(d.Bounds.Width), d.ScaleFactor)
		h := dipToPx(float32(d.Bounds.Height), d.ScaleFactor)
		if absInt(w-m.W) <= 2 && absInt(h-m.H) <= 2 {
			return int(96 * d.ScaleFactor)
		}
	}
	return 96
}

// scaledDip v 物理像素在 minDPI 空间里的 DIP 值（mygo dips.go 的 origin 规则）。
func scaledDip(v, minDPI int) int {
	return (2*v*96 + minDPI) / (2 * minDPI) // 四舍五入，负数也对（同 mygo scaled）
}

// monitorAt 某个屏幕坐标所在的显示器（物理像素）。
func monitorAt(x, y int32) (pxRect, error) {
	mon, _, _ := syscall.SyscallN(procMonitorFromPoint.Addr(), packPoint(x, y), monitorDefaultToNearest)
	if mon == 0 {
		return pxRect{}, errors.New("找不到鼠标所在的显示器")
	}
	var mi winMonitorInfo
	mi.Size = uint32(unsafe.Sizeof(mi))
	if r, _, _ := syscall.SyscallN(procGetMonitorInfo.Addr(), mon, uintptr(unsafe.Pointer(&mi))); r == 0 {
		return pxRect{}, errors.New("读不到显示器信息")
	}
	m := mi.Monitor.toPx()
	if m.W <= 0 || m.H <= 0 {
		return pxRect{}, fmt.Errorf("显示器尺寸不对：%dx%d", m.W, m.H)
	}
	return m, nil
}

// captureScreenFrame GDI 抓屏：GetDC(NULL) → CreateCompatibleDC → CreateDIBSection → BitBlt，
// src 指屏幕上要抓的那一块（虚拟桌面坐标，物理像素）。实际用的是 CreateDIBSection
// （它本身就是一张兼容位图，而且直接给出像素指针，省掉 GetDIBits 那一次拷贝）。
// 带 CAPTUREBLT：分层窗口（多数截图工具自己、悬浮球）也抓进来。
func captureScreenFrame(src pxRect) (frame *image.RGBA, err error) {
	w, h := src.W, src.H
	if w <= 0 || h <= 0 || w > snapshotMaxSide || h > snapshotMaxSide {
		return nil, fmt.Errorf("抓屏区域尺寸不对：%dx%d", w, h)
	}
	screen, _, _ := syscall.SyscallN(procGetDC.Addr(), 0)
	if screen == 0 {
		return nil, errors.New("GetDC 失败")
	}
	defer func() { syscall.SyscallN(procReleaseDC.Addr(), 0, screen) }()

	var bi winBitmapInfo
	bi.Header.Size = uint32(unsafe.Sizeof(bi.Header))
	bi.Header.Width = int32(w)
	bi.Header.Height = -int32(h) // 负高度 = 自上而下，与 image 包同序
	bi.Header.Planes = 1
	bi.Header.BitCount = 32
	bi.Header.Compression = biRGB

	var bits unsafe.Pointer
	bmp, _, _ := syscall.SyscallN(procCreateDIBSection.Addr(), screen, uintptr(unsafe.Pointer(&bi)), dibRGBColors, uintptr(unsafe.Pointer(&bits)), 0, 0)
	if bmp == 0 {
		return nil, errors.New("CreateDIBSection 失败")
	}
	defer syscall.SyscallN(procDeleteObject.Addr(), bmp)
	// CreateDIBSection 的像素指针要 GdiFlush 之后才保证有效。
	syscall.SyscallN(procGdiFlush.Addr())

	dc, _, _ := syscall.SyscallN(procCreateCompatibleDC.Addr(), screen)
	if dc == 0 {
		return nil, errors.New("CreateCompatibleDC 失败")
	}
	defer syscall.SyscallN(procDeleteDC.Addr(), dc)
	syscall.SyscallN(procSelectObject.Addr(), dc, bmp)
	ok, _, _ := syscall.SyscallN(procBitBlt.Addr(), dc, 0, 0, uintptr(w), uintptr(h), screen, uintptr(int32(src.X)), uintptr(int32(src.Y)), srcCopy|captureBlt)
	if ok == 0 {
		return nil, errors.New("BitBlt 抓屏失败")
	}
	if bits == nil {
		return nil, errors.New("抓屏缓冲是空的")
	}
	// 像素拷进 Go 堆：位图马上要删，缓冲不能留着引用。
	raw := unsafe.Slice((*byte)(bits), w*h*4)
	pix := make([]byte, len(raw))
	copy(pix, raw)
	return frameRGBA(pix, w, h), nil
}

// shellDisplays 壳认识的显示器：Win32 枚举的**物理矩形**（虚拟桌面坐标，原点可负）
// + mygo 的 DIP Bounds 与缩放。建窗用 DIP，抓帧 / 切片 / 落点全用物理——混合 DPI 下
// DIP 推不出物理原点（mygo dips.go 的 DIP 原点 = 物理原点 × 96/minDPI，minDPI 不可见），
// 所以物理矩形必须从 GetMonitorInfo 来，不靠换算。
func shellDisplays() []displayInfo {
	mons := physicalMonitors()
	dips := mygo.Screen.Displays()
	out := make([]displayInfo, 0, len(mons))
	used := make([]bool, len(dips))
	for _, m := range mons {
		d := displayInfo{Px: m}
		// 配 mygo 的 Display：拿物理屏中心点转成 DIP（pointToDIP 按所在屏 scale 换算），
		// 落在哪个 mygo Display 的 Bounds 里就是哪块。同尺寸同缩放的几块屏 DIP Bounds
		// 不同、不会混。
		cx, cy := m.X+m.W/2, m.Y+m.H/2
		dx, dy := pointToDIP(cx, cy)
		for i, dd := range dips {
			if used[i] || dd.ScaleFactor <= 0 || dd.Bounds.Width <= 0 {
				continue
			}
			if int(dx) >= dd.Bounds.X && int(dx) < dd.Bounds.X+dd.Bounds.Width &&
				int(dy) >= dd.Bounds.Y && int(dy) < dd.Bounds.Y+dd.Bounds.Height {
				used[i] = true
				d.X, d.Y = dd.Bounds.X, dd.Bounds.Y
				d.W, d.H = dd.Bounds.Width, dd.Bounds.Height
				d.ScaleFactor = dd.ScaleFactor
				break
			}
		}
		out = append(out, d)
	}
	return out
}

// physicalMonitors 枚举每块显示器的物理矩形（GetMonitorInfo，虚拟桌面坐标）。
func physicalMonitors() []pxRect {
	var out []pxRect
	enumDisplayMonitors(func(mon uintptr) {
		var mi winMonitorInfo
		mi.Size = uint32(unsafe.Sizeof(mi))
		if r, _, _ := syscall.SyscallN(procGetMonitorInfo.Addr(), mon, uintptr(unsafe.Pointer(&mi))); r != 0 {
			if m := mi.Monitor.toPx(); !m.empty() {
				out = append(out, m)
			}
		}
	})
	return out
}

// ownTopLevelWindows 本进程此刻的顶层窗（主窗口、提示签、菜单……）。
func ownTopLevelWindows() map[uintptr]bool {
	return topLevelWindows(true)
}

// newTopLevelWindows 建窗前后各数一次，多出来的就是刚建的那张（遮罩）。
func newTopLevelWindows(before map[uintptr]bool) map[uintptr]bool {
	after := ownTopLevelWindows()
	for hwnd := range after {
		if before[hwnd] {
			delete(after, hwnd)
		}
	}
	return after
}

// newTopLevelWindowsExcluding 同 newTopLevelWindows，额外返回刚建的遮罩窗句柄
// （落点校准要用）。**遮罩自己必须留在 exclude 名单里**：windowAtScreenPoint 靠它
// 排除自己，摘走就会把铺满整屏的遮罩当成「光标下的窗口」，悬停永远选不出底下的
// APP（2026-11-26 真机抓到的 bug）。
func newTopLevelWindowsExcluding(before map[uintptr]bool) (map[uintptr]bool, uintptr) {
	after := newTopLevelWindows(before)
	self := uintptr(0)
	for h := range after {
		self = h
		break
	}
	return after, self
}

// cursorScreenPos 光标的屏幕位置（物理像素，虚拟桌面坐标）。
func cursorScreenPos() (int, int, bool) {
	var pt winPoint
	if r, _, _ := syscall.SyscallN(procGetCursorPos.Addr(), uintptr(unsafe.Pointer(&pt))); r == 0 {
		return 0, 0, false
	}
	return int(pt.X), int(pt.Y), true
}

// topLevelWindows 枚举顶层窗；onlyOwn 时只留本进程的。
func topLevelWindows(onlyOwn bool) map[uintptr]bool {
	out := map[uintptr]bool{}
	pid := uint32(0)
	if onlyOwn {
		pid = currentProcessID()
	}
	hwnd, _, _ := syscall.SyscallN(procGetTopWindow.Addr(), 0)
	for i := 0; hwnd != 0 && i < 4096; i++ {
		next, _, _ := syscall.SyscallN(procGetWindow.Addr(), hwnd, gwhHwndNext)
		if !onlyOwn || windowProcessID(hwnd) == pid {
			out[hwnd] = true
		}
		hwnd = next
	}
	return out
}

func currentProcessID() uint32 {
	r, _, _ := syscall.SyscallN(procGetCurrentProcessId.Addr())
	return uint32(r)
}

func windowProcessID(hwnd uintptr) uint32 {
	var pid uint32
	syscall.SyscallN(procWindowThreadProcessId.Addr(), hwnd, uintptr(unsafe.Pointer(&pid)))
	return pid
}

// windowBounds 窗口的可见边框（DWM 扩展边框，Win11 圆角阴影不算在内）；取不到退回 GetWindowRect。
func windowBounds(hwnd uintptr) (pxRect, bool) {
	if hwnd == 0 {
		return pxRect{}, false
	}
	var r winRect
	hr, _, _ := syscall.SyscallN(procDwmGetWindowAttribute.Addr(), hwnd, dwmwaExtendedFrameBounds, uintptr(unsafe.Pointer(&r)), unsafe.Sizeof(r))
	if int32(hr) < 0 {
		if ok, _, _ := syscall.SyscallN(procGetWindowRect.Addr(), hwnd, uintptr(unsafe.Pointer(&r))); ok == 0 {
			return pxRect{}, false
		}
	}
	p := r.toPx()
	return p, !p.empty()
}

// windowAtScreenPoint 某个屏幕坐标下最上面的那个可截窗口（物理像素，屏幕坐标）。
//
// 遮罩自己永远压在最上，WindowFromPoint 十有八九回的是它——所以先用 WindowFromPoint，
// 命中自己就按 Z 序从上往下找第一个「可截且盖住这个点」的窗口。可截 = 可见、没最小化、
// 不是桌面（Progman / WorkerW）、不是任务栏、没有被 DWM 隐藏（cloaked）、不在排除名单里。
func windowAtScreenPoint(x, y int32, exclude map[uintptr]bool) (pxRect, bool) {
	hwnd, _, _ := syscall.SyscallN(procWindowFromPoint.Addr(), packPoint(x, y))
	if hwnd != 0 {
		if root, _, _ := syscall.SyscallN(procGetAncestor.Addr(), hwnd, gaRoot); root != 0 {
			hwnd = root
		}
		if snapshotWindowUsable(hwnd, exclude) {
			if r, ok := windowBoundsPx(hwnd); ok && r.contains(x, y) {
				return r.toPx(), true
			}
		}
	}
	h, _, _ := syscall.SyscallN(procGetTopWindow.Addr(), 0)
	for i := 0; h != 0 && i < 4096; i++ {
		next, _, _ := syscall.SyscallN(procGetWindow.Addr(), h, gwhHwndNext)
		if snapshotWindowUsable(h, exclude) {
			if r, ok := windowBoundsPx(h); ok && r.contains(x, y) {
				return r.toPx(), true
			}
		}
		h = next
	}
	return pxRect{}, false
}

// windowBoundsPx 同 windowBounds，但返回 winRect（判定「盖住这个点」要用）。
func windowBoundsPx(hwnd uintptr) (winRect, bool) {
	p, ok := windowBounds(hwnd)
	if !ok {
		return winRect{}, false
	}
	return winRect{int32(p.X), int32(p.Y), int32(p.X + p.W), int32(p.Y + p.H)}, true
}

func snapshotWindowUsable(hwnd uintptr, exclude map[uintptr]bool) bool {
	if hwnd == 0 || exclude[hwnd] {
		return false
	}
	if r, _, _ := syscall.SyscallN(procIsWindowVisible.Addr(), hwnd); r == 0 {
		return false
	}
	if r, _, _ := syscall.SyscallN(procIsIconic.Addr(), hwnd); r != 0 {
		return false
	}
	if shell, _, _ := syscall.SyscallN(procGetShellWindow.Addr()); hwnd == shell {
		return false
	}
	switch windowClass(hwnd) {
	case "Progman", "WorkerW", "Shell_TrayWnd", "Shell_SecondaryTrayWnd":
		return false
	}
	var cloaked uint32
	hr, _, _ := syscall.SyscallN(procDwmGetWindowAttribute.Addr(), hwnd, dwmwaCloaked, uintptr(unsafe.Pointer(&cloaked)), unsafe.Sizeof(cloaked))
	return int32(hr) < 0 || cloaked == 0
}

func windowClass(hwnd uintptr) string {
	buf := make([]uint16, 256)
	n, _, _ := syscall.SyscallN(procGetClassName.Addr(), hwnd, uintptr(unsafe.Pointer(&buf[0])), uintptr(len(buf)))
	if n == 0 {
		return ""
	}
	return string(utf16.Decode(buf[:n]))
}
