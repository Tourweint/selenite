//go:build !windows

package main

import "image"

// 壳只在 Windows 出包；别的平台「原生截图」恒不可用，Capabilities 报 false，页面走 getDisplayMedia。
// 这里只留纯函数层用得到的桩：建窗 / 枚举窗 / 吸附都是 Windows 才走得到的功能。

func nativeSnapshotSupported() bool { return false }

func snapshotGrab() (snapshotTarget, *image.RGBA, error) {
	return snapshotTarget{}, nil, errSnapshotUnsupported
}

func shellDisplays() []displayInfo { return nil }

func cursorScreenPos() (int, int, bool) { return 0, 0, false }

// 遮罩窗的建窗交互都是 Windows 才走得到的功能；桩只保编译（非 Windows 上
// nativeSnapshotSupported() 恒 false，CaptureSnapshot 在它们之前就报不支持）。

func ownTopLevelWindows() map[uintptr]bool { return nil }

func newTopLevelWindowsExcluding(map[uintptr]bool) (map[uintptr]bool, uintptr) { return nil, 0 }

func windowBounds(uintptr) (pxRect, bool) { return pxRect{}, false }

func windowAtScreenPoint(int32, int32, map[uintptr]bool) (pxRect, bool) { return pxRect{}, false }
