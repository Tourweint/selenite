# AgentProfile 一期第三批：模板管理界面、新建任务选模板、详情展示

- **日期**：2026-12-12
- **方案**：`docs/设计方案/2026-12-11-子智能体建设（AgentProfile与父子编排）.md` §4.1 A 的 UI 部分（一期第三批）
- **状态**：已落地（typecheck + 新增 API 单测 + 相关既有单测通过；真浏览器点击未跑）

## 做了什么

### 1. 服务端：模板管理端点

新增 `ts/apps/server/src/worker-profiles-api.ts`，挂在 `/api/v1/agent/*` 鉴权之内（`mount-all.ts` 里紧跟执行器设置）：

- `GET /api/v1/agent/worker-profiles`：列表 + 7 件工具目录 + 协议三件 + 读不出的文件；
- `GET /api/v1/agent/worker-profiles/:name`：单个模板（人设 / 工具 / 权限回填）；
- `PUT /api/v1/agent/worker-profiles/:name`：新建 / 保存；
- `DELETE /api/v1/agent/worker-profiles/:name`：删除。

`AGENT_PROFILE=false/0/off` 时整组 404，复用 `worker-profiles.ts` 的 `agentProfileEnabled()`，没有另造开关。
**不新增数据库表**：模板仍是 `.data/worker-profiles/<name>.md`。

校验 / 解析复用 `worker-profiles.ts`；新增的只是文件形状 helper：

- `renderWorkerProfileText()`：把编辑表单拼成 profile 文本，再交给唯一解析器复验；
- `saveWorkerProfile()`：临时文件 + rename 原子替换；大小写不敏感的同名冲突明确报错；
- `deleteWorkerProfile()`：按名字找文件后删除，未知 / 非法名与读接口同码。
- `WorkerProfileFailureCode` 增加 `profile_write_failed`（磁盘失败，HTTP 500），读接口不会返回它。

编辑器把人设统一写在 frontmatter 之后的正文里，不回写 `system:`；读接口返回的是合并后的 `system`，
所以编辑一个用 `system: ./x.md` 的旧模板会把文件内容落到正文（语义相同）。

### 2. 新建任务带模板

- `shared` 的 `CreateDirectTaskSchema` 末尾追加可选 `profile`（纯增量，手机端零改动）。
- `POST /api/v1/agent/tasks` 把 `profile` 交给 `createDirectTask`，与 `delegate` 共用
  `readWorkerProfile()` / `workerProfileSnapshot()`；未知 / 非法 / 同名冲突 400 带说明，
  成功快照进 `ticket.options.workerProfile`，续跑沿用。`AGENT_PROFILE=false` 时忽略并记一行日志。

### 3. 界面

- 设置页新增一级分区 **工人模板**（Agent 组，派活旁边）：列表显示模板名、说明、工具面摘要、权限档；
  新建 / 编辑弹层含 name、description、多行 system、7 件工具复选（协议三件「恒开」不可取消）、permission 下拉；
  删除走二次确认；保存后列表刷新，服务端 400 文案原样展示。`AGENT_PROFILE=false`（端点 404）显示未启用空态。
- 新建任务空白页在发送键左侧新增「模板 · X / 跟随默认」chip（与执行器 / 模型选择器同一行、同一套 pill 与
  弹层样式）；没有模板时面板只列「跟随默认」；选中只写草稿 override，建单时带 `profile`。
- 任务详情在「派给 …」旁显示「模板 · reviewer」；旧票没有 `ticket.options.workerProfile` 就整段不出现。

## 改动文件

| 文件 | 改动 |
|---|---|
| `ts/packages/shared/src/index.ts` | `CreateDirectTaskSchema` 末尾加可选 `profile` |
| `ts/apps/server/src/worker-profiles.ts` | 新增名字校验 / 文本渲染 / 原子保存 / 删除 helper；错误码加 `profile_write_failed` |
| `ts/apps/server/src/worker-profiles-api.ts` | 新增：四个模板管理端点 |
| `ts/apps/server/src/worker-profiles-api.test.ts` | 新增：列表 / 新建 / 读取 / 校验失败 / 同名冲突 / 删除 / 开关关闭 |
| `ts/apps/server/src/direct-task.ts` | 直派任务接收 `profile`，解析后落 `workerProfile` 快照 |
| `ts/apps/server/src/delegation-mount.ts` | 建单 body 透传 `profile` |
| `ts/apps/server/src/mount-all.ts` | 挂载模板管理端点 |
| `ts/apps/server/web/settings-base.js` | 设置导航新增「工人模板」分区 |
| `ts/apps/server/web/settings-router.js` | 渲染 / 接线模板页 |
| `ts/apps/server/web/settings-worker-profiles.js` | 新增：列表、创建 / 编辑弹层、删除确认 |
| `ts/apps/server/web/index.html` | 新建任务模板 chip 的 DOM |
| `ts/apps/server/web/tasks-profile-chip.js` | 新增：草稿态模板选择 chip |
| `ts/apps/server/web/app.js` | 挂载模板 chip |
| `ts/apps/server/web/chat-open.js` | 草稿 override 认 `profile` |
| `ts/apps/server/web/tasks-create.js` | 建单 body 带 `profile` |
| `ts/apps/server/web/tasks-detail.js` | 详情显示模板名 |
| `ts/apps/server/web/style-11-composer-tools.css` | 模板 chip / 面板样式 |
| `ts/apps/server/web/style-14-settings-pages.css` | 工具复选两列排布 |
| `ts/apps/server/package.json` | 测试清单加 `worker-profiles-api.test.ts` |
| `docs/基线文档/接口-端点3-模型任务与供应商.md` | 建单 body 补 `profile`；新增 §2.9.4 模板管理端点 |
| `docs/变更记录/2026-12-12-AgentProfile界面与模板管理.md` | 本文件 |

## 回滚

- `AGENT_PROFILE=false/0/off`：管理端点整组 404、设置页显示未启用空态、新建任务模板 chip 隐藏、
  直派任务忽略 `profile`；已派出单仍按票面快照跑完。
- shared 的 `profile` 是可选字段，旧客户端 / 旧请求不传时行为逐字不变。

## 未验证 / 已知边界

- **真浏览器点击未跑**：只做了 typecheck、API 单测与 web 静态导入护栏；设置页弹层、chip 弹层、
  删除确认的实际交互未在浏览器里点过。
- 外部 CLI 的 TASK.md 人设仍只用全局工人人设（一期已登记边界，本批未改）。
- 编辑旧模板会把 `system: <路径>` 解析成正文再写回（语义相同，文件形状会变）。
- 未做模型 / 推理档、`delegate_batch`、父子控制面。
