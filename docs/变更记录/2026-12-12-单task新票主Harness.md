# 2026-12-12 单 task 新票改走主 Harness（切片 B 本体第一步）

## 改了什么

`TASK_SESSION_UNIFY` 从两档扩成三档（默认 `off`，拼错按 `off`）：

| 值 | 行为 |
|---|---|
| `off` | 全部保持改动前：host 执行仍用自己的 `host.sqlite`，任务会话页只读展示镜像 |
| `host-read` | 切片 A：执行路径不变，任务会话页只读投影 host 真实 transcript |
| `host-main` | 本批：**单 task 新票**在主 Harness（`getHarness()`，不 close）里用外部 id `task-<ticketId>` 执行；展示会话 = 执行会话 |

`host-main` 只切换「单 task 新票」这一种票；其余一律继续旧库：

- 旧票：`session.json` 已存在（`store:"host"`、旧票无 `store` / 无 `runtime`、或别的 store）→ 旧 `host.sqlite`；
- 多 task 票：票目录 `plan.json` 的 `tasks.length > 1` → 旧 `host.sqlite`（硬规则，先于
  `store:"main"` 判，哪怕 session.json 写着 main 也不进主库）；
- `off` / `host-read` / 拼错 → 旧 `host.sqlite`；
- `session.json` 显式 `store:"main"` 的票 → 主 Harness 续跑（显式标记优先，切回 `off` 也不能把主库会话续到旧库）；
- `store:"main"` 但 `conversationId` 坏了 → 该票失败（`bad_main_session`），不回退旧库、不猜 id。

选择规则在 `planHostTicketRoute()`（`ts/apps/server/src/host-worker/host-worker.ts`），单测直接覆盖。

## 会话身份与 configure

主 Harness 路径（`runTicketOnMain`）：

1. 外部 id 恒为 `task-<ticketId>`，用 `openOrCreateChatOn()` 建 / 取会话；创建提交里写
   `Chats.byExternal` 与 `ChatKinds=task`。已存在的展示会话（派单时预建）直接复用，
   `ensureChatIdentityOn()` 补齐缺失的映射 / 种类。
2. `session.json` 写 `{conversationId, runtime:"host", store:"main"}`；续跑只按这份文件里的
   `store` + `conversationId` 打开同一会话，不跨库猜数字 id。
3. 首次与续跑都在提交前做一次**完整 configure**（`runTicketOnHarness` 的既有会话路径）：
   - instructions：`buildTaskProfile` 的任务提示词（人设 + 任务书），不是专线回声提示词；
   - tools：按 `run.tools` / `run.profileTools` 过滤后的白名单 + `write_plan` / `escalate` / `reply`；
   - extensions：`extensionSelection("task-…", {without:[lifediaryExt]})`，加工人扩展、摘记忆 / 人格 / 审批；
   - model / thinkingLevel：票面快照走 `planTaskSessionModel()`（`taskSessionModelRef` 专用 provider）+ `run.reasoning`；
   - cwd：本票 `run.workDir`；
   - 不注入记忆 / 人格 / 审批（`lifediaryExt` 已在会话扩展选择里移除）。
4. 主 Harness 的按会话表 `mainStates` 与旧 host 的 `states` 分开：两个库的自增 id 各有空间，
   同一个数字可能同时属于两张票；升级 / worker 工具的路由不混用。
5. 工人扩展在第一次主 Harness 票时才装进主 registry（`ensureMainWorkerExtension`）；
   `Harness` 的 `settings` 访问器随即用 `worker.defaultSettings()` 把它从**默认选择**排除，
   普通会话的工具面与安装前逐字节一致（既有 `worker-extension-main-registry.test.ts` 继续兜底）。
   工具描述未改；普通会话的工具有序集合不变，`task-` 执行会话是新形态（CodingTools 注册序 +
   `escalate` / `write_plan` / `reply`），不构成对普通会话缓存前缀的改动。

`runTicketOnHarness` 新增可选参数 `conversation` / `externalId` / `configure`；不传时
（池、旧 host）逐字节走原路径。

## 回滚

`TASK_SESSION_UNIFY=off`（或不设 / 拼错）：不再产生新的主 Harness 票；
已有 `store:"main"` 的票仍按显式标记续跑（否则丢会话）。回到完全旧形态需要同时
清掉这些票的 `session.json` 或手工处置，不在本批自动迁移。

工人扩展的安装本身没有独立开关：只有主 Harness 真要跑票（`host-main` 新票，或
`store:"main"` 的显式续跑）时才发生；`ensureMainWorkerExtension` 每 Harness 幂等。

## 验证

- `ts/apps/server/src/host-worker/host-main.test.ts`（新增，已加入 `pnpm test` 列表）：
  - 开关三档 / 拼错；
  - 选路：单 task 新票 → main；多 task / 旧票 / 旧 legacy / off / host-read → host；
    `store:"main"` 续跑、坏 id 失败；
  - 真 `MemoryStorage` Harness：建出 `task-<票号>`，`Chats.byExternal` / `ChatKinds=task` /
    `session.json store:"main"` 都落盘；instructions 是任务提示词；工具面按 `run.tools` 过滤；
    模型是 `task-` 专用 provider、档位 `high`、cwd 是 workDir；
  - 续跑同一会话不新建，两轮输入落在同一会话，`resumedFrom` 写回；
  - 装了工人扩展后普通会话看不到三件协议工具。
- 回归：`session-store.test.ts`、`host-employee.test.ts`、`host-worker.test.ts`、
  `host-transcript.test.ts`（新增 main_session 定位）、`run-ticket.test.ts`、
  `pool-tools.test.ts`、`worker-extension.test.ts`、`worker-extension-main-registry.test.ts`、
  `task-session-model.test.ts`（新增：真实主 Harness 里按需装工人扩展后普通会话工具面不变）。
- `tsc --noEmit` 通过。

## 未验证 / 已知边界

- 未跑真上游的长任务与并发多票；主库锁竞争只做了结构判断，没有压测。
- 未验证进程在「主 Harness 票跑到一半」被杀后的恢复：`task-resume-guard` 会中止主库
  live run，由 chancellor 的 inflight 按旧链路恢复；这一步本批没有真跑。
- 未做旧数据迁移；旧票不会自动变成 `store:"main"`。
- `TASK_SESSION_UNIFY` 每票现读，但主 Harness 已打开后再开 `host-main` 也能补装工人扩展；
  没验证「同一进程内反复切换开关」的边界。
- 外部 CLI / 池 / 手机端未改；chancellor 恢复链路未改。

## B3b 去重清单（去重前不可对用户开放）

`host-main` 下展示会话与执行会话已经是同一条，但镜像写入仍未退役，已知重复：

1. `taskConversationMirror` 仍把派活进度 / 汇报写成 `pi.assistant` / `agent.message` 条目，
   与执行会话里真实的模型输出并存。
2. `appendTaskUserMessage` / `submitTaskReply` 仍先写一条 `pi.user`，续跑时
   `runTicketOnHarness` 又提交同一条 `resumeText`，用户消息会出现两次。
3. `ensureTaskConversation` 的 `configureTaskChat`（回声提示词 + `tools:[]`）在缓存未命中时
   会把会话重新配成展示形态。进程重启后 `reply` 触发的镜像写若先于/夹在跑票中到达，
   可能把**正在执行**的主会话工具面清空，直到下一次跑票重新 configure。这是 B3b 之前
   不开放给用户的第二个硬理由（第一个是重复消息 / 镜像进模型上下文）。
4. 任务详情旧留言表 / 旧 `pi.assistant` 镜像的兼容读取仍在；B3b 需要确认只留一份事实源。
5. `host-read` 投影对 `store:"main"` 的票返回 `main_session` 并回退展示会话；这在本批是
   正确行为，但去重后应删掉整条 host 投影分支。
6. 镜像的 `pi.assistant` / `agent.message` 条目带 `model`，而执行会话与展示会话已经是
   同一条：这些镜像文本会进入执行工人的模型上下文，不只是"展示重复"。B3b 必须先让
   镜像退出模型上下文（或停写），否则工人会把自己没说过的话当成历史。
7. 用户在任务会话里直接发消息（`/agent/chat` 的 `task-<票号>`）现在落到执行会话，
   可能与正在跑的票交错；本批不开放给用户，B3b 要决定"只读展示 / 转执行端"的入口口径。

**本批默认 off，且明确不开放给用户。**

> 2026-12-12 后续：上面 1–7 的镜像去重 / 防覆盖已由
> `docs/变更记录/2026-12-12-镜像收敛与去重.md`（切片 B3b）处理；`host-main`
> 仍默认 off、未对用户开放。
>
> 2026-12-12 后续（二）：用户拍板**直接默认启用 `host-main`、跳过手工验收**，
> 见 `docs/变更记录/2026-12-12-进程内合一默认启用.md`；回滚值 `TASK_SESSION_UNIFY=off`。
