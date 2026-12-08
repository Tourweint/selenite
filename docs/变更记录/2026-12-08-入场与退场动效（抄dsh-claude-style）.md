# 2026-12-08 入场与退场动效（抄 dsh-claude-style 第一批）

## 改了什么

抄 `Nwflower/dsh-claude-style`（MIT）的第一批，只挑纯 CSS / 低风险的两条：

1. **用户消息「原地长出来」**（`style-04-chat-base.css`）
   原来 `.msg.is-new` 用户和助手共用一条 `msgIn`（上浮 8px + 淡入）。现在拆开：
   - `.msg.user.is-new` → `msgGrow`：`scale(0) → scale(1)`，320ms，`cubic-bezier(.34,1.3,.64,1)`，
     `transform-origin: 100% 100%`（右下角 = 输入框那一侧）。
   - `.msg.assistant.is-new` → 保持原来的 `msgIn`。模型回的那条没有「从某处发出」的物理直觉，淡入上浮更安静。
   纯 transform，不动布局，不会把上面的消息顶走。过冲 1.3 只用在人的那条，弹一下才有「发出去」的实感。

2. **弹层退场动画**（`style-28-select.css` + `select-menu.js`）
   原来 `closeMenu()` 直接 `menu.remove()`，面板「啪」一下消失。现在：
   - 加 `.sel-menu.is-closing` → `sel-menu-out` 120ms 淡出（比进场 140ms 短：用户已经决定关它了，它只是在挡路）。
   - 退场期间 `pointer-events: none`，淡出中的面板不吃点击。
   - `animationend` 后移除，另有 200ms `setTimeout` 兜底（标签页切后台导致动画不跑时不能留死面板）。
   - reduce-motion 下仍直接移除。

## 为什么只做这两条

调研发现另外两条本来就在，不动：

- **灰块插入动画**已存在，且是 2026-11-21 用户拍板、对比页五版里选的「生长」（`tchipGrowClip`，clip-path 揭开）。
- **「工作 N 步」数字滚动**要改 DOM 结构和 `live-turn.js` 的续看写入路径，而那条路径正是「刷新保留步骤」，
  收益只是「3 变 4 时滚 160ms」，不值得动。列入待定。

## 验证

- HTTP 直取：`style-04` 有 `msgGrow`、`.msg.user.is-new`、`.msg.assistant.is-new`；`style-28` 有 `is-closing`、`sel-menu-out`；`select-menu.js` 有 `is-closing`、`noMotion`。
- 无头 Chrome + CDP 实测计算样式（硬重载、禁缓存）：
  `userAnim=msgGrow`、`userDur=0.32s`、`assistantAnim=msgIn`、`closingAnim=sel-menu-out`、`closingPE=none`。
- `npx tsx --test src/web-imports.test.mjs src/web-stream-reveal.test.mjs src/web-msg-clock.test.mjs` → 9/9。
- `npx tsc --noEmit` 干净。

## 回滚

两条都是纯前端，刷新即生效，无需重启。
- 用户消息入场：删掉 `.msg.user.is-new` 那条规则，`.msg.is-new` 会退回共用的 `msgIn`。
- 弹层退场：`select-menu.js` 里 `if (noMotion.matches)` 改成恒真，或删 `.sel-menu.is-closing` 规则。

## 来源与许可

`dsh-claude-style`，Copyright (c) 2026 Nwflower，MIT。
其中 `chat-send/`、`chat-reveal/`、`chat-wait/`、`caret/`、`chat-fold/`、`chat-follow/` 系从
`dsh-chat-ux`（Copyright (c) 2026 Alm，MIT）移植；部分转场来自 `transitions.dev`（Jakub Antalik，
允许商用/改/分发，禁止把动效库本身当竞品再发布）。
后续若继续抄，需在仓库根补一份 `THIRD_PARTY_NOTICES`，把这三份声明一起写上。

不可抄的部分：`packages/client/src/features/sodium/` 与 `packages/engine/src/sheet-rewrite.ts`
（PolyForm Shield 1.0.0，不得用于竞争产品）、Anthropic 三款字体、像素螃蟹 Clawd、Claude 标志与文案。

---

## 第二批：许可声明 + 流光层性能（同日）

### 1. 补 `THIRD_PARTY_NOTICES.md`（仓库根）

上面那句"需在仓库根补一份"已执行。三份声明（Nwflower MIT / Alm MIT / transitions.dev）
连同"明确未取用"清单（sodium、Anthropic 字体、Clawd、Claude 标志与文案）一起落盘。
末段写明截至今日实际取用范围：只有 `msgGrow` 与弹层退场状态机，其余为阅读参考。

### 2. `tool-chips-glow.js` 停掉每帧布局读写

**问题**（核实于 2026-12-08）：`tick → syncAll` 每帧全量扫注册表、每帧 `hasLayout`（`getClientRects`
+ `getComputedStyle`）与 `onScreen`（`getBoundingClientRect`）、每帧写 `left/top/width/height`。
一次工具跑 30 秒 ≈ 1800 帧，每帧 4~6 次布局读 + 4 次布局写。这是全站唯一持续跑的脚本循环。

**改法**（借参考仓库"动效长在元素自己身上"的思路，但不改架构）：

| 项 | 改前 | 改后 |
|---|---|---|
| 位置写入 | 每帧写 `left/top` | 写 `transform: translate()`，只在几何真变时写 |
| 尺寸写入 | 每帧写 `width/height` | 只在宽高真变时写 |
| `hasLayout` | `getClientRects()` + `getComputedStyle()` | `offsetParent` 判空 + `offsetWidth/Height` 判零 + 一次 visibility 查 |
| 后台标签页 | 循环照跑 | `document.hidden` 时不启动；`visibilitychange` 回前台再拉起 |
| reduce-motion | CSS 已 `display:none`，JS 循环仍跑 | `startLoop` 里直接拒绝启动 |
| host 切换 | — | `unmountGlow` 清 `lastGeom`，避免坐标系错用 |

`lastGeom` 做变化检测：位置/尺寸/宿主三者都没变就一个 style 都不写。
绝大多数帧走这条路径，浏览器不需要样式重算。

**验证**：无头 Chrome 造真块 + 真注册表，实测
`transform=matrix(1,0,0,1,120,60)`（块在 `left:120 top:60`）、`left=0px`、
`aligned=true / dx=0 / dy=0`（像素级对齐）、`stableTransform=true`（200ms 内不重复写）、
`::after` 动画仍是 `tchipSheen`。9/9 几何单测 + 28/28 web 测试 + typecheck 干净。

**回滚**：把 `renderView` 里的 `transform` 写回 `left/top`，并删掉 `lastGeom` 判断与
`startLoop` 的两条前置检查即可；CSS 的 `transform: translate(0,0)` 无副作用，可留着。

### 没做的两项（查证后确认不适用）

- **等待态「措辞锁 1 秒」**：参考是**一条**等待行、文案在「思考→调工具→写回答」间切换，所以要锁；
  我们是**每一步一枚独立灰块**，`verb` 在 `createChip` 时定死（`tool-chips.js:264`）、中途不改。
  架构上没有这个抖动，无需锁。
- **等待态「秒表」**：与既有口径冲突。代码三处明确写着"主界面不写秒数"
  （`tool-flow.js:7`、`tool-flow.js:102`、`tool-chips.js:5`），秒数只在点开的详情里。
- **等待态「loader 输出中不动」**：已满足。转圈 `tchipSpin .8s linear infinite`、
  流光 `tchipSheen 1.8s ease-in-out infinite`，都是恒定周期，不随状态切换。

### 待定：等太久的提示

grep 全仓无任何"超时/还没响应/等太久"的提示。参考的做法是「等待行超过 max(10s, 2×首字延迟)
就挂一枚超时徽章」。这是**新增交互**（新 UI + 阈值判定 + 文案），按项目规矩不擅自加，列出来待定。

---

## 第三批：等太久提示（用户 2026-12-08 拍板「保持整洁优美简约，无需太多解释性文字」）

### 做法

发出去 15 秒还没有任何进展（没思考正文、没工具、没第一个字），**就地把那枚思考块的动词
从「思考」换成「等待响应」**，底色与文字从 accent 挪到警示色一档。

- 不新增元素、不加第二行、不加徽章、不写秒数（守 2026-11-21「主界面不写秒数」）。
- 它回答的是「是不是卡住了」，不是「卡了多久」。
- 一旦有进展（思考正文到达 / 工具动手 / 收尾）立刻换回「思考」并摘掉标记。
  它只解释「这么久没动静」，不变成常驻信息。

改动三处：
- `tool-flow.js`：`SLOW_HINT_MS = 15000` 常量；`think()` 里挂定时器，`append` 有正文即清，
  `finish` / `drop` 一并清。
- `tool-chips.js`：新增 `chip.__setVerb(text)`（和既有 `__setTarget` / `__setState` 同一套口子），
  改块上动词的同时同步 `record.verb`，详情卡标题也跟着对。
- `style-06-tool-blocks.css`：`.tchip[data-slow]` 与 `.tchip[data-slow] .tchip-verb`。

### 踩到的坑（记下来免得下次重犯）

第一版把这两条规则写在 `.tchip:focus-visible` 后面，**没生效**。根因是运行态块另有一条
`.tchip[data-state="run"] { background: var(--accent-soft) }`，特异性同为 (0,2,0)，
但它在文件里更靠后，靠顺序赢了。改成写在运行态规则之后即生效。

定位过程：CDP 的 `CSS.getMatchedStylesForNode` 能直接列出这个节点匹配的全部规则及其顺序，
比猜特异性快得多（`document.styleSheets` 只暴露顶层表，`@import` 的子表看不到）。

### 验证

无头 Chrome 实测：`verbBefore=思考` → `verbAfter=等待响应`、`data-slow=1`、
`bgChanged=true`（`color(srgb 0.553 0.399 0.157)` = `--warn` 10% 混 `--chat-inset`）、
`verbColor=rgb(176,125,43)`（正是 `--warn: #b07d2b`）；
喂一段思考正文后 `verbRestored=思考`、`slowCleared=null`。
33/33 web 单测 + typecheck 干净。

### 回滚

删 `think()` 里的 `slowTimer` / `clearSlow` 与 `SLOW_HINT_MS` 即可，CSS 两条规则无副作用可留着。
