# Selenite 桌面壳（desktop）

**壳不是宿主，是客户端。** 它只做两件事：确认服务在跑、把服务给的界面显示出来。
Agent、记忆、会话全在 `../ts/apps/server`（Node，`:39847`），这里不碰业务。

方案见 `../docs/设计方案/2026-11-03-桌面壳（MyGo）.md`。

## 现在是什么阶段

**P0**：窗口加载 `http://127.0.0.1:39847/`（服务自带的调试页），验证 WebView2 里能跑通。
前端还没内嵌，`mygo.config.ts` 也还没建——那些是 P1/P3。

已经就位的：

- 单实例（再启动一次会唤出已有窗口）
- 托盘：显示窗口 / 重新连接 / **只退出壳（服务继续跑）** / 退出并停止服务（2026-11-20：原「设置」项退役；窗口 X 仍只是隐藏。「只退出壳」2026-11-22 补回：重编 exe 前退壳不必停服务；「退出并停止服务」才是把 Node 一起收掉）
- **关窗 = 隐藏**，服务不停（手机还要连、提醒还要跑）
- 服务没起来时给一页说明，而不是 WebView 的默认错误页
- **原生弹出层（2026-11-19 批1）**：悬停提示与右键菜单族（`openMenuAt` / `openSecMenu`）
  改由壳的 MyGo flyout（`popovers.go`）GPU 自绘——独立小窗、贴页面坐标、能伸出窗口边缘、
  外点击只关不穿透。页面启动探一次 `Shell.Capabilities()`，普通浏览器 / 老壳 / 调用失败
  都自动回 DOM 旧路；业务闭包不过桥（壳只回所选序号）。
  **2026-11-21 起菜单小窗常驻复用**：每个摆位一张、关闭只 Hide 不销毁、启动时预建并
  预热字体管线（宋体跟齐 `--font`）——点 ⋯ 即开，不再「每次建窗等一会儿」。
  方案与真机验收记录见
  `../docs/设计方案/2026-11-19-壳弹出层原生化（mygo ui 接管悬停提示与右键菜单）.md`，
  长期口径见 `../docs/基线文档/系统架构.md` §6.3。

## 前置

| | |
|---|---|
| Go | **1.27.3+**（MyGo v0.10.0 的 `go.mod` 硬要求，不是建议版本） |
| WebView2 | Windows 11 自带；Win10 需要装运行时 |
| 服务 | `cd ../ts && pnpm dev` |

国内拉不到 `proxy.golang.org`，先设代理：

```powershell
$env:GOPROXY='https://goproxy.cn,direct'
```

## 跑

```powershell
# 先把服务起来
cd ../ts; pnpm dev

# 再开壳（第一次/升级 mygo 后先准备一次 .mygo，见下节）
cd ../desktop
powershell -ExecutionPolicy Bypass -File .\prepare-mygo.ps1
go run .
```

### mygo 补丁（WebView2 自动填充 + FitContent 取整）

`go.mod` 用 `replace github.com/egoist/mygo => ./.mygo`。`.mygo/` 不入库，由
`prepare-mygo.ps1` 从 Go 模块缓存复制 mygo v0.10.0、再按文件名顺序打
`patches/mygo-0.10.0-*.patch` 生成（已在 `desktop/.gitignore`）。

1. `mygo-0.10.0-webview-autofill.patch`（2026-11-26）：关掉 WebView2 的「通用自动填充」
   （`ICoreWebView2Settings4.put_IsGeneralAutofillEnabled`）。不关的话 WebView2 会把页面里
   输入过的值存进 profile（连聊天输入框都存），之后聚焦字段弹下拉；`autocomplete="off"`
   拦不住，这是实测结论。回滚：`$env:LIFEDIARY_SHELL_AUTOFILL='on'` 再启动，回到 WebView2 默认行为。
2. `mygo-0.10.0-fit-content-ceil.patch`（2026-12-02）：FitContent 的尺寸零头**只入不舍**
   （去掉 `ceil(css - 1/128)` 里的减项）。内容高度按未取整的小数宽度量、窗口宽度却被抹掉
   1/128 DIP 后取整，边界上会把最后一个字折进窗口外的第二行——原生悬停提示尾部缺字 /
   看起来"两行、下半截被切"。没有运行期开关（向上取整本来就是"装得下"的定义）。

没准备 `.mygo/` 时 `go build` 会直接报 replace 目录不存在（不会静默用回未打补丁的版本）。
升级 mygo 版本要按新源码重做补丁；脚本会先报版本不匹配。

`build.ps1` 会自动先跑这一步，手工构建/开发才需要自己跑。

上游已修：[egoist/mygo#2408](https://github.com/egoist/mygo/pull/2408)（2026-11-27 合并）把 Windows
改成默认关闭，但修复不在 v0.10.0 里（最新 release 仍是 v0.10.0）；等下一个 tag 出来再升 mygo、删补丁。

## 出 exe

```powershell
cd desktop
powershell -ExecutionPolicy Bypass -File .\build.ps1
```

脚本等价于：

```powershell
.\prepare-mygo.ps1
go build -ldflags="-H windowsgui -X main.version=$(git describe --tags --always)" -o lifediary-shell.exe .
```

`-H windowsgui` 不能省：不加的话它是控制台程序，双击会先弹一个黑框
（那正是"桌面上冒出个 node 进程"的来源）。加上之后是 GUI 子系统，双击直接出窗口。

版本号由 `build.ps1` 注入 `main.version`，启动时记一行日志（`Selenite <version>`，
GUI 构建看不到；`go run .` / 手工 `go build` 没有注入时是 `dev`）。托盘悬停提示只显示
产品名「Selenite」（2026-11-20 用户口径：状态由图标颜色表达，不再塞版本与服务状态）。
图标已由 `rsrc.syso` 嵌入，构建不重生成。

服务不用手动起：壳探不到 `/healthz` 会用隐藏进程把它拉起来，无控制台窗口。
设置 → 本机 → 运行时那张卡的「开机自启」开关写 HKCU Run（由 MyGo 维护，任务管理器
的「启动」页可关掉）；它只管壳，服务仍由壳拉起。

服务不在默认端口时：

```powershell
$env:LIFEDIARY_BASE_URL='http://127.0.0.1:9000'
```

壳自己的开关（环境变量）：

| | |
|---|---|
| `LIFEDIARY_BASE_URL` | 服务地址（默认 `http://127.0.0.1:39847`） |
| `LIFEDIARY_SERVER_DIR` | 服务目录（默认按壳的兄弟目录找） |
| `LIFEDIARY_SHELL_BINDINGS` | `off` = 整组 `Shell` 绑定不挂（页面退化成手输路径） |
| `LIFEDIARY_SHELL_WATCH` | `off` = 关掉服务失联自动重拉守护 |
| `LIFEDIARY_QUIT_STOP_SERVICE` | `off` = 托盘退出只关壳、不停 Node 服务（回到 2026-11-20 前的形态） |
| `LIFEDIARY_NATIVE_POPOVERS` | `off` = 原生弹出层回滚开关：Capabilities 报 `nativePopups=false`，页面全量回 DOM 旧路（回滚不等于改代码） |
| `LIFEDIARY_NATIVE_SNAPSHOT` | `off` / `false` / `0` = 原生截图回滚开关（2026-11-25）：Capabilities 报 `nativeScreenshot=false`，页面退回 `getDisplayMedia` |
| `LIFEDIARY_SHELL_AUTOFILL` | `on` = 恢复 WebView2 默认的表单自动填充（回滚开关，2026-11-26）；不设 = 关 |
| `LIFEDIARY_THEME` | 显式指定壳记住的主题（white/celadon/devin/antigravity/indigo/black，六套同外观页；认不出的落 devin），调试取色用 |
| `LIFEDIARY_THEME_FILE` | 主题记忆文件落点（测试用） |

## 已验证

- `go vet` / `go build` 通过，exe 约 13.5 MB
- 启动后 WebView2 子进程正常派生，窗口标题变成服务的页面标题（说明页面真的加载了服务，不是兜底页）
- 空闲内存约 79 MB（含 WebView2 进程组）
- 自动填充关闭（2026-11-26）：同一输入在未打补丁的壳里写进 profile 的 `Web Data`，
  打补丁后 `autofill` 与 `autofill_edge_field_values` 都是 0 条

## 下一步

P1 把 `ts/apps/server/src/debug-page.ts` 换成一个真前端（Vite + `dist/` 由 `mygo.config.ts` 内嵌），
数据层收敛到唯一的 `src/api.ts`，走 HTTP + SSE，与浏览器共用同一份代码。
