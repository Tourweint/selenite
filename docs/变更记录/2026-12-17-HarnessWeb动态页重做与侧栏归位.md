# 2026-12-17 Harness Web 动态页重做与侧栏归位（J-1）

## 背景

前序 I-1 把「动态」做成了总管下面的独立 `.side-item` 行 + 带 `aria-current` 的蓝色选中态，
页面是顶部两行 chips + 常驻「来源与接口」面板 + 堆满 source 标签 / 英文 category（`industry` /
`ai-products`）/ 截断来源标签 / 推荐理由 / 赞·不感兴趣 / 原生 `<details>` 来源引用的调试面板观感。
用户口径：

- 「动态应该跟执事、会话、项目、群组一样，用一个正常的东西就行，排在它们底下，也别选中了。」
- 「点进去的话，界面重新设一下嘛，弄得好看一点嘛……主要是不太符合逻辑。」
- 保留 I-1 后的全部数据口径与功能：`GET /api/v1/agent/feed?limit=50`、空列表自动 refresh 一次、
  类别 / 地区筛选、反馈乐观更新与失败恢复、`GET/POST /api/v1/agent/feed/instruction` 说明编辑、
  来源与接口说明（AIHOT URL / 本机来源 / feed 4 端点 + instruction 2 端点 / 鉴权与 403·404 /
  国内海外粗分口径非官方 / 当前来源统计 / `sourceRef`）、XSS 转义与链接安全。

本批只改 Harness Web 前端 + 对应测试 / 文档；不改后端 API、手机仓、kanban、设计方案；
未还原 / 覆盖工作区既有未提交改动；未提交。

## 关键决定

### A. 侧栏入口归位（展开 + 收起轨道，均无选中态）

- **展开侧栏**：撤掉总管之后的独立 `.side-item` 行，在 `#sec-groups` 之后、`.side-foot` 之前新增
  `<section class="side-sec feed-sec" id="sec-feed">`，内部只有 `.side-sec-top > button.side-sec-head#open-feed`
  （图标 `.sec-ico` + `.sec-name`「动态」）。它与执事 / 会话 / 项目 / 群组分区头共用同一套 CSS
  （padding `0 6px 0 8px`、36px 高、14px / `--fw-emphasis`、图标槽 20px、hover 底色），可点整行 `go("feed")`；
  没有折叠体、没有 `⋯`、没有 `aria-current` / 选中样式，#/feed 时也保持普通态。
  因为 `shell.js` 只按 `SIDE_SECTIONS = ["partners","chats","projects","groups"]` 绑折叠监听，
  `#sec-feed` / `#open-feed` 不会被误绑折叠。
- **收起轨道**：`#rail-feed` 从总管之后挪到 `#rail-groups` 之后（`.rail-flex` 之前），仍是 `.rail-btn`，
  点击直达 `#/feed`，不挂悬停卡；同样不设 `aria-current` / 不亮选中胶囊。
- **选中逻辑**：`route.js` 的 `syncRailCurrent` / `syncSideRowsCurrent` 删除对 `railFeed` / `openFeed`
  的 `aria-current` 写入；执事 / 群组 / 会话的选中同步保持不变。`sidebar-morph.js` 的图标飞行配对表按页面
  顺序重排为 总管 → 执事 → 会话 → 项目 → 群组 → 动态 → 设置；`nav-history.js` 的「动态」标签沿用。
- 不新增 CSS 到 `style-02-sidebar.css` / `style-03-sidebar-zones.css`（复用既有 `.side-sec-*` 规则即对齐）。

### B. 动态页整体重设计（`feed-page.js` + `style-35-feed.css` + `index.html`）

- **版式**：居中单栏 `max-width: 820px`（`.feed-shell`）；页头 64px：返回 + 「动态」+ 条数（筛选后条数，
  未加载显示「读取中…」）+ 右侧「来源」轻按钮 + 刷新图标按钮（刷新中图标旋转，`prefers-reduced-motion` 停）。
- **说明条**：胶囊 `.feed-instruction`（圆角全、弱底、标签 accent-soft + 文本单行省略 + 铅笔图标），
  点击仍开原「动态版块说明」弹层（所有读取 / 保存 / 校验 / 403 / 失败内联行为不变，弹层宽度 560px）。
- **筛选**：单行 `.feed-filters`：左侧类别 tab（`.feed-tab`，中性 weak pill 选中，不用强调色大块），
  右侧仅「全部 / 资讯」时显示 `.feed-origin-group` 紧凑分段（全部 / 国内 / 海外）；筛选逻辑与
  `feedFilterOf` / `feedOriginOf` 口径不变，数据属性仍为 `data-feed-kind` / `data-feed-origin`。
- **卡片层级**（单列流，`--r-xl` 大圆角、`--card` 纸色底、单层 `--card-border` 描边、hover 仅换边色 + 轻提升 1px）：
  1. meta 行：中文 kind 小标（低饱和 tint）→ 来源名（优先 `sourceName`，长名 CSS 省略 + `title` 完整）→
     地区小标（国内 / 海外 / 本机，细描边、非蓝块）→ 相对时间 → 右端「原文 ↗」（只放行 http(s)）。
  2. 标题 18px / 600 / 1.48；摘要 14px / 1.75 / `--text-2`；推荐理由做成暖色弱底条（星标 + 「推荐理由」+ 文本）。
  3. 标签清洗：新增 `FEED_TAG_LABELS` 与 `feedTagLabelOf`：`industry→行业`、`ai-models→模型`、
     `ai-products→产品`、`tip→技巧`、`paper→论文`、`opinion→观点` 等映射中文；未知英文 slug（纯小写 /
     kebab / snake）过滤不上屏；`feedTagsOf` 过滤与 kind / sourceName 重复的标签，并用前缀规则过滤旧数据
     残留的 16 字截断来源（如 `TechCrunch：AI（RS` 对完整 `TechCrunch：AI（RSS）`），映射后去重、最多 3 个。
  4. 操作区：赞 / 不感兴趣改为低干扰 icon + 文字的 ghost 按钮（保留 `aria-pressed`、busy 禁用、乐观更新、
     失败恢复与 `feedback/self` 端点行为，不弹窗）；「来源引用」不再是原生 `<details>`，改为低调小按钮 +
     绝对定位 `<code>` 浮层（点开 / 点外 / Esc 收起，`feedView.openRefs` 记住展开态，重渲染保留）。
- **来源与接口**：删除常驻面板节点，页头「来源」按钮调 `openModal("来源与接口", …, { className: "modal-feed-sources" })`
  打开统一弹层（Esc / 遮罩 / 右上 ✕ 关闭沿用 `ui-atoms.js`）。内部分块：
  数据从哪来（AIHOT URL + 本机 memory / conversation / agent）→ 接口（feed 4 端点 + instruction 2 端点 +
  鉴权 / 403 / `FEED_ENABLED=false` 404 `feed_disabled`）→ 当前来源统计（总数、四类 kind 计数、国内 / 海外
  来源名 ×条数、本机三类计数，随当前筛选）→ 分类口径（域名粗分、非 AIHOT 官方分类、sourceRef 说明）。
- **状态**：初次加载渲染 3 张骨架卡（`.feed-skeleton` 呼吸，reduced-motion 停）；空态 / 错误（带重试）/
  Disabled（隐藏说明条与筛选，刷新钮禁用，显示「动态未开启（FEED_ENABLED=false）」+ 短副句）/
  刷新中 / 反馈失败 notice 都用同一套短句状态块，不弹 alert；说明条加载失败继续用默认说明兜底。
- **主题 / 窄屏**：颜色 / 圆角 / 字体全部复用 `style-01-tokens.css` 变量（亮 / 暗主题、主题色、字号缩放跟随）；
  ≤800px 收窄页头 / 间距 / 卡片内边距 / 标题字号，来源统计行竖排，无横向溢出。
- `dom.js` 移除已不存在的 `feedSources` 映射；`app.js` 无需改动（已 import / `wireFeedPage()`）。

## 文件清单

- `ts/apps/server/web/index.html`：侧栏 `#open-feed` 归位到 `#sec-groups` 后的 `#sec-feed`（分区头同级、无选中态）；
  `#rail-feed` 挪到 `#rail-groups` 之后；动态视图改为页头（来源 / 刷新图标）+ `.feed-shell`（说明胶囊 / 筛选 / 状态 / 列表）。
- `ts/apps/server/web/route.js`：移除 `railFeed` / `openFeed` 的 `aria-current` 写入（保留执事 / 群组 / 会话选中）。
- `ts/apps/server/web/sidebar-morph.js`：图标飞行配对顺序改为 群组 → 动态，与页面一致。
- `ts/apps/server/web/dom.js`：移除 `feedSources` 旧节点映射（来源面板改弹层，其余映射保留）。
- `ts/apps/server/web/feed-page.js`：卡片 / 筛选 / 状态 / 来源弹层 / 引用浮层重写；新增标签中文映射与截断来源过滤；
  保留并导出全部原纯函数，新增 `FEED_TAG_LABELS` / `feedTagLabelOf` / `FEED_INSTRUCTION_API_ENDPOINTS` / `feedSkeletonHtml`。
- `ts/apps/server/web/style-35-feed.css`：全量重写页面样式 + `.modal-panel.modal-feed-*` 弹层作用域样式（只动 `#view-feed` / `.feed-*` 与这两个弹层类）。
- `ts/apps/server/src/web-feed-page.test.mjs`：更新 / 扩充至 21 项：侧栏位置与无选中态静态断言、标签映射与截断过滤、
  卡片 HTML（转义 / 链接 / 浮层 / 反馈态）、骨架、来源弹层内容与开关、静态接线。
- `docs/基线文档/系统架构.md`：更新 Web 界面条目里的动态页位置 / 布局 / 来源弹层描述。
- `docs/变更记录/2026-12-17-HarnessWeb动态页重做与侧栏归位.md`：本文件。

未改动：`feed-*.test.ts`、后端 feed API / 契约、手机仓、kanban、设计方案、`style.css`（仍末尾 import style-35）、`app.js`、`nav-history.js`。

## 验证（真实执行结果）

在 `D:\Projects\projects\lifediary-harness\ts`：

1. `pnpm typecheck` → 通过（exit 0，无错误输出）。
2. 定向：
   `node node_modules/tsx/dist/cli.mjs --test --test-force-exit --import ./apps/server/tests/test-env.ts apps/server/src/web-feed-page.test.mjs`
   → `tests 21 / pass 21 / fail 0`。
3. 既有 web 测试：
   `node node_modules/tsx/dist/cli.mjs --test --test-force-exit --import ./apps/server/tests/test-env.ts apps/server/src/web-*.test.mjs apps/server/src/web-search.test.ts`
   → `tests 240 / pass 240 / fail 0`。
4. 全量 `pnpm --filter @lifediary/server test` → 15 批中 14 批通过，唯一失败为既有第 3 批（退出码 1）：
   `tests 160 / pass 158 / fail 2`，两项均为既有 host/task transcript 相关：
   - `host-transcript.test.ts`：「A. host-main 单 task 全链：POST /agent/tasks → 同一 transcript /messages / 续跑 / 分支 / 编辑拒绝」
     （`taskPlan` 期望最新 `write_plan（30 步完整）`，实际 `undefined`）；
   - 「D1. TASK_SESSION_UNIFY=off：新 host 单 task 票回到旧 host.sqlite，展示读穿只读可读且不写库」
     （旧 host 票应 done，实际 needs_you，REPORT.md 契约无法解析）。
   汇总 `tests 2705 / pass 2703 / fail 2`（本次 `web-feed-page.test.mjs` 所在批次 144 项全通过）。
   两处均为工作区既有未提交改动 / host 链路问题，与本次前端改动无关；按要求未修、未还原。
5. Headless Chrome（`--headless=new`，复用 `D:\tmp\chrome-feed-profile` 会话，只读访问运行中的 39847 静态页与 GET 接口；
   未重启 / 未写生产数据）通过 CDP 自检：
   - 展开侧栏 `#open-feed` 与 `#sec-groups-toggle` 实测计算样式一致（padding `0 6px 0 8px`、height 36px、14px、600、
     gap 7px、图标 20px / `--text-3`），位置在 `#sec-groups` 之后、`.side-foot` 之前；`aria-current` 为 null；
   - `#rail-feed` 顺序为 `rail-chief, rail-partners, rail-chats, rail-proj, rail-groups, rail-feed`，`aria-current` null、
     computed background 透明 / 无 box-shadow（不亮选中胶囊）；
   - 亮色主页面、暗色（`data-theme=indigo`）、720px 窄屏（收起侧栏后 `doc=720`、无横向溢出、卡片宽 648px）、
     「来源与接口」弹层、说明编辑弹层、来源引用浮层（修复后 229px 单行代码块）、Disabled / 空 / 错误（500）状态
     截图目测通过；筛选切「记忆」时条数变 8、origin 分段隐藏。截图落在 `D:\tmp\web_feed_j1*.png`。

## 未验证 / 风险

- 生产页面上未点「赞 / 不感兴趣」「刷新」「保存说明」这几条会写后端数据的路径（避免动生产数据）；
  其纯函数、请求参数、乐观更新 / 失败恢复代码保持原逻辑，由单测与代码走查覆盖，真实点击由用户验收。
- 图标飞行（展开 / 收起）只按新配对顺序改了 `sidebar-morph.js` 并做了收起后的 rail 截图，未逐帧录屏验证飞行轨迹。
- 说明条加载失败兜底、403 token 门交互未在浏览器里断网 / 去令牌实测（沿用原有逻辑）。
- 侧栏分区较多时「动态」位于群组下方，需要侧栏滚动才可见（按用户「排在它们底下」实现；1500px 高窗口截图中可见）。

## 回滚 / 边界

- 纯前端改动，无新 env 开关；回滚 = 还原上述前端文件与 `系统架构.md`（后端 `FEED_ENABLED=false` 仍可整体关闭动态端点）。
- 不新增后端字段 / 端点；不改手机仓；没有依赖 / 构建步骤变化。
