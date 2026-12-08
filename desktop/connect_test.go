package main

/*
连接流程防重（2026-12-08）。

启动页/失败页的「重新连接」按钮与托盘「重新连接」共用 connectInFlight 这道闸：
一轮流程从「换回启动页」跑到「指向业务页或失败页」为止，期间再来的点击全部忽略
（否则连点十次会起十条连接流程、十次 runtime.Start）。

这里只测闸本身：先后两次只放行一次、并发点击只放行一次、忙碌时 reconnectService
直接返回 false。Reconnect 真正拉起服务需要真环境，不在单测范围。
*/

import (
	goruntime "runtime"
	"sync"
	"sync/atomic"
	"testing"
)

func resetConnectGate(t *testing.T) {
	t.Helper()
	connectInFlight.Store(false)
	t.Cleanup(func() { connectInFlight.Store(false) })
}

func TestConnectGateAllowsOneAtATime(t *testing.T) {
	resetConnectGate(t)

	if !tryBeginConnect() {
		t.Fatal("空闸应该放行第一轮")
	}
	if tryBeginConnect() {
		t.Fatal("一轮没结束时不该放行第二轮")
	}
	endConnect()
	if !tryBeginConnect() {
		t.Fatal("一轮结束（endConnect）后应该重新放行")
	}
	endConnect()
}

func TestConnectGateOnlyOneOfManyConcurrentClicks(t *testing.T) {
	resetConnectGate(t)

	const clicks = 64
	var wins, attempts atomic.Int32
	release := make(chan struct{})
	var wg sync.WaitGroup
	for i := 0; i < clicks; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			attempts.Add(1)
			if tryBeginConnect() {
				wins.Add(1)
				<-release // 占住闸，等到所有点击都尝试过再放行
				endConnect()
			}
		}()
	}
	// 等 64 次尝试都发生（成功的那一轮还堵在 release 上），避免用固定 sleep 赌调度。
	for attempts.Load() < clicks {
		goruntime.Gosched()
	}
	close(release)
	wg.Wait()

	if got := wins.Load(); got != 1 {
		t.Fatalf("%d 次并发点击应只放行 1 轮，实际 %d 轮", clicks, got)
	}
}

func TestReconnectServiceIgnoredWhileBusy(t *testing.T) {
	resetConnectGate(t)

	if !tryBeginConnect() {
		t.Fatal("空闸应该放行")
	}
	defer endConnect()
	if reconnectService() {
		t.Fatal("已有连接流程在跑时 reconnectService 应返回 false（本次忽略）")
	}
}
