# 2026-12-17 Harness Web 动态页与来源说明

## 背景

用户要求「在 Harness 里也做一个动态……在侧边栏里做出来，保持简约美观」，并希望知道这些信息从哪里来
（国内 / 海外资讯、本机信息），以及接口在哪里。后端已有个人动态（推荐流）的四个端点（`E-2`，
`docs/基线文档/接口-端点8-个人动态.md`），手机端已有 Feed 页；本变更只做 **Harness Web 端**入口与独立页，
不改后端行为 / 契约、不改手机仓、不加新依赖。

## 做了什么

- **侧栏入口**：
  - 展开侧栏：总管条目下方新增独立行「动态」（`#open-feed`，sparkles 线性图标，与 `.side-item` 同规格）；
    `#/feed` 时由 `syncSideRowsCurrent` 同步 `aria-current`（复用既有黄色选中底）。
  - 收起轨道：总管钮之后新增 `#rail-feed`（`aria-label="动态"`），点击 `go("feed")`；`syncRailCurrent`
    同步 `aria-current`。`sidebar-morph.js` 的图标飞行配对表补上 `#rail-feed svg ↔ #open-feed svg`。
- **路由与视图**：
  - `currentRoute()` 增加 `/feed`（匹配 `#/feed`、`#/feed?...`、`#/feed/`，不误伤 `/feedback`）；
    `go("feed")` 写 `#/feed`；`applyRoute()` 显隐 `#view-feed`、`document.documentElement.dataset.route = "feed"`、
    进入调用 `openFeed()`、离开 `closeFeed()`，`scrollerOfView` 支持 `feedScroll` 滚动记忆。
  - `nav-history.js` 的 `pageLabel` 加「动态」，返回 / 前进悬停提示可读。
  - `index.html` 新增 `<main class="main feed" id="view-feed" hidden>`：页头（返回对话 / 标题「动态」 /
    条目数 / 「来源与接口」开关 / 刷新）→ 滚动区（来源面板、筛选、状态行、卡片流）。
- **动态页（`web/feed-page.js`）**：
  - 数据：`GET /api/v1/agent/feed?limit=50`（走 `net.js` 的 `request()`，沿用页面 token；失败 403 由既有
    token 门处理）。进入页先画内存缓存（切走再回来不白屏），再拉最新；不轮询。
  - 空列表自动 `POST /api/v1/agent/feed/refresh`（body `{}`）一次再拉一次，`autoRefreshTried` 防重复；
    刷新按钮同端点后再重拉（`timeoutMs: 60s`，采集 + 生成可能超过默认 5 秒）。`404 feed_disabled`
    显示「动态未开启（FEED_ENABLED=false）」。不做分页加载（只取最近 50 条）、不做已读自动上报、
    不做分享 / 收藏假按钮。
  - 筛选：来源类别「全部 / 资讯 / 记忆 / 对话 / 电脑活动」；来源地区「全部 / 国内 / 海外」只作用于资讯
    （非资讯类别时该行隐藏；在「全部」下选国内 / 海外时只列对应地区的资讯卡）。
  - 卡片：顶部 kind 中文标签 + 来源名 + 地区徽标（国内 / 海外 / 本机）+ 相对时间 +（资讯且有安全 http(s)
    链接时）「原文 ↗」（`target=_blank rel=noopener noreferrer`）；标题 / 摘要 / 推荐理由（`--warn` 暖金）；
    标签最多 3 个（去掉与类别 / 来源名重复的项）；底部「赞 / 不感兴趣」走
    `POST /api/v1/agent/feed/:id/feedback`（乐观更新、失败恢复原状态，不弹窗）；`<details>`「来源引用」
    展开显示 `sourceRef`（`aihot:…` / `memory:…` / `conversation:…` / `ticket:…#…`）。
  - 所有文本走 `esc` / `attr` 转义；链接只放行 `http:` / `https:`（`javascript:` 等不出链接）。
- **「来源与接口」面板**（页头 slim 开关，展开为单卡）：
  - 数据从哪来：① 外部资讯 = AIHOT 公开只读 API
    `https://aihot.news/api/v1/items?mode=selected&window=24h&limit=100&lang=zh`（匿名只读、无需 Key；
    AIHOT 聚合海外 RSS / X / 官方博客与国内公众号等信源；返回候选经本机筛选 / 生成后入库；卡片来源名
    优先取 `tags[2]`（后端截断至 16 字，缺位回退原文域名），原文链接取 `links.original`）；② 本机来源 =
    记忆（global 记忆 / 画像）、对话（会话摘要）、电脑活动（已完成任务 transcript 的工具发现 / 汇报）。
  - 接口清单（可复制 code 行）：`GET /api/v1/agent/feed?limit=50`、
    `POST /api/v1/agent/feed/refresh`、`POST /api/v1/agent/feed/:id/feedback`、
    `POST /api/v1/agent/feed/:id/read` 与上面的 AIHOT 地址；鉴权说明（Bearer 设备 / 主令牌，失败 403 空体；
    `FEED_ENABLED=false` → 404 `feed_disabled`）。
  - 分类口径：**国内 / 海外按原文链接域名粗分**——`.cn` 后缀与常见国内平台 / 厂商域名（公众号 / IT之家 /
    腾讯混元 / 36氪 / 机器之心 / 量子位 / InfoQ 中文 / CSDN / 掘金 / 少数派 / 爱范儿 / 虎嗅 / 钛媒体 /
    雷锋网 / 新浪 / 搜狐 / 网易 / 知乎 / 哔哩哔哩 / 抖音 / DeepSeek / 月之暗面 / MiniMax 等）归国内，
    其余归海外，无链接按海外，本机三类标「本机」；**仅作浏览筛选，不是 AIHOT 官方分类**。
  - 当前来源统计：按 kind 计数 + 去重资讯来源名（分国内 / 海外、带条数），按当前列表（含筛选）动态生成。
- 样式：`web/style-35-feed.css`（`style.css` 末尾 @import），只新增 `#view-feed` / `.feed-*`，复用既有
  design tokens（亮 / 暗主题、主题色、字号缩放）；单层卡片描边；窄屏 ≤800px 换行不溢出；按钮可聚焦。

## 来源 / 接口 / 分类口径（速查）

| 项 | 口径 |
|---|---|
| 外部资讯来源 | AIHOT 公开只读 `GET https://aihot.news/api/v1/items?mode=selected&window=24h&limit=100&lang=zh` |
| 外部资讯入库路径 | 后端 `feed-sources` 映射 + 缓存 / 筛选 / 生成后写 `feed_items`；前端只看 `/api/v1/agent/feed` 返回 |
| 本机来源 | `memory`（global 记忆 / 画像）、`conversation`（会话索引摘要）、`agent`（任务 transcript 工具发现 / 汇报） |
| Web 页消费端点 | `GET /api/v1/agent/feed`、`POST /api/v1/agent/feed/refresh`、`POST /api/v1/agent/feed/:id/feedback`、`POST /api/v1/agent/feed/:id/read` |
| 国内 / 海外分类 | 前端纯函数 `feedOriginOf(item)` 按 `item.link` 域名粗分（`.cn` + 国内平台 / 厂商白名单），**非 AIHOT 官方分类** |
| 鉴权 | 沿用页面 token（`request()` 附 `Authorization: Bearer …`）；失败 403 空体走现有 token 门 |

## 文件清单

新增：

- `ts/apps/server/web/feed-page.js`：动态页数据加载 / 状态机 / 筛选 / 卡片与来源面板渲染 / 反馈 / 纯函数。
- `ts/apps/server/web/style-35-feed.css`：动态页样式（`#view-feed`、`.feed-*`、≤800px 适配）。
- `ts/apps/server/src/web-feed-page.test.mjs`：纯函数、HTML 转义、路由识别、静态接线与 `web.ts` 静态路由测试。
- `docs/变更记录/2026-12-17-HarnessWeb动态页与来源说明.md`：本文件。

修改：

- `ts/apps/server/web/index.html`：`#rail-feed`、`#open-feed`、`#view-feed` 骨架。
- `ts/apps/server/web/route.js`：`/feed` 路由、`go("feed")`、视图显隐、`openFeed` / `closeFeed`、选中态、滚动记忆。
- `ts/apps/server/web/dom.js`：动态页相关元素映射。
- `ts/apps/server/web/app.js`：import `./feed-page.js` 并启动时 `wireFeedPage()`。
- `ts/apps/server/web/sidebar-morph.js`：图标飞行配对加 `#rail-feed ↔ #open-feed`。
- `ts/apps/server/web/nav-history.js`：返回 / 前进标签加「动态」。
- `ts/apps/server/web/style.css`：末尾 `@import url("./style-35-feed.css")`。
- `ts/apps/server/scripts/run-tests.mjs`：测试清单追加 `src/web-feed-page.test.mjs` 一行。
- `docs/基线文档/系统架构.md`：Web 界面条目补动态页一行说明。
- `docs/基线文档/接口-端点8-个人动态.md`：消费方补 Web 侧栏动态页。

## 验证

- `cd ts && pnpm typecheck`：通过（`tsc --noEmit`，无错误）。
- `pnpm --filter @lifediary/server exec tsx --test --test-force-exit --import ./tests/test-env.ts src/web-feed-page.test.mjs`：
  通过（14 项，0 失败；含 `web.ts` 静态路由 GET `/assets/feed-page.js`、`/assets/style-35-feed.css` 200 与首页含 `view-feed`）。
- 既有 web 测试（`web-imports` / `web-hover-tip` / `web-fonts` / `web-task-page`）：通过（36 项，0 失败）。
- `pnpm --filter @lifediary/server test`（全量）：失败 —— 共 1 批（第 3 批）退出码 1；单独复跑该批为 160 项中 158 通过、2 失败：
  `host-transcript.test.ts` 的「A. host-main 单 task 全链」（`taskPlan = 最新 write_plan（30 步完整）`）与
  「D1. TASK_SESSION_UNIFY=off」（旧 host 票应为 done 实际 needs_you，REPORT.md 缺 json 代码块）。
  两处均在 host/task transcript 链路，与本次前端静态文件改动无关（工作区已有前序未提交改动；未还原 / 未修）。
  本次新增的 `web-feed-page.test.mjs` 在全量里通过（115 项批次 0 失败）。
- 未做真实浏览器 UI 目测（未启动长驻服务 / 未用 Chrome 探针）；动态页交互（筛选 / 反馈 / 刷新 / 面板展开）
  只经过纯函数、静态 HTML 断言与代码走查，没有在浏览器里点过。

## 回滚 / 边界

- **纯前端入口，无新 env 开关**：回滚 = 移除 `index.html` 的 `#rail-feed` / `#open-feed` / `#view-feed`、
  `dom.js` / `app.js` / `route.js` / `sidebar-morph.js` / `nav-history.js` / `style.css` 的接线并删
  `feed-page.js` / `style-35-feed.css`（不改后端，无需迁移数据）。
- 后端回滚仍走既有 `FEED_ENABLED=false`：四个端点 404 `feed_disabled`，Web 页显示「动态未开启」。
- 边界：不做离线缓存（切页面缓存只在内存，刷新即重新拉）、不做实时推送 / 轮询、不分页（只取最近 50 条）、
  不自动标记已读（`/read` 端点只在接口清单列出）、不做分享 / 收藏。
- 已知取舍：来源名来自后端 `tags[2]`，后端截断至 16 字（如 `TechCrunch：AI（RS`），页面原样显示；
  国内 / 海外是域名白名单粗分，域名未收录的国内信源可能落到「海外」，只在面板里作为浏览筛选标注。

## 追加（2026-12-17）

- 已在动态页顶部补「动态版块说明」胶囊（读写 `GET/POST /api/v1/agent/feed/instruction`，点击开编辑弹层）；
  来源名改为独立 `sourceName` 字段（真实 AIHOT `source.name` 完整名，旧库从 `feed_news_cache.source_name`
  回填，旧卡仍兼容 `tags[2]` 回退，不再 16 字截断），「来源与接口」面板文案同步更新。
  详见 `docs/变更记录/2026-12-17-Web说明条与来源信息修复.md`；上文「来源名来自后端 `tags[2]`（截断至 16 字）」
  为当时口径，已被本追加取代。
