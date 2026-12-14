派活：给工人发一条消息 / 任务书四段 / tasks 拆单 / 续线程 / 四行回报 / 裁决纪律的完整手册

第一次派活前读这一份；工具描述只讲何时用、怎么调。工具描述负责告诉你「什么时候派、怎么填参数」，这一份负责告诉你「派出去了之后整套流程怎么走」。

## 发消息（2026-12-08 起）

`delegate` 的语义是**给某个工人发一条消息**，不是"调一个派活工具"：

- `body`：要说的正文（旧字段 `requirement` 仍可用，二者同义、`body` 优先）。
- `to`：只负责**找人**——工人 / 执行器名，或 `t-` 开头的线程号；不填 = 默认执行器。
  它不决定开不开单，开单看 `execution`（或旧顶层字段）。
- `threadId`：续这条线程（等价旧 `resume: true` 的上一张单，且优先）。
- `messageKind`：`request`（默认）/ `reply` / `question` / `answer` / `notice`；续线程缺省 `answer`。
- `execution`：开单参数的分组写法（`project / targetDevice / steps / tasks / workdir /
  permission / isolation / runtime / requestId / budget / dependsOn / parentTicketId / groupId`）；
  旧顶层字段仍优先。

返回会带「任务单号 + 消息 id」；「派活成功」才是发出去了。工具只回执，不假装对方已读。
工人中途可以用 `reply(progress | question | report)` 主动发消息：progress 不唤醒你，
question 会走上报等待你的答复，report 是中途汇报；终态汇报仍由结算的 REPORT 给。


## 当前派活执行器

系统提示里有一行「当前派活执行器」；`delegate` 的返回也会带上「已派发到 X（模型 Y，权限 Z）」。
派完之后可以照实转述给用户。续跑沿用原单执行器，不会因为设置里换了默认而改派。

## 隔离（isolation）

`delegate` 的 `isolation` 管这张单在哪儿动手：

- 不填 / `auto`：跟随全局默认（`CHANCELLOR_TASK_ISOLATION`），且只有 git 项目才会开 worktree。
- `worktree`：这张单强制在副本里改，按租约合并；非 git 项目会回落 direct，并在结果里如实说明。**多张单并行改同一个项目时用它**。
- `direct`：直接在项目目录里干，不起副本；只读查证 / 单张小改可以用。

续跑不生效，沿用原单的快照。worktree 只隔离文件改动，不防危险命令（权限档仍按 `permission` 管）。

## 权限（permission）

`delegate` 的 `permission` 管这张单能做什么：

- `read`：只读。写文件的工具会被拒（Qoder `dont_ask` / CodeBuddy `dontAsk` / Claude `plan`）。
- `edit`：能写文件，但跑命令被拒（Qoder `accept_edits` / CodeBuddy `acceptEdits` 实测都如此）。
- `full`：写文件 + 跑命令都放行。
- 不填 = 跟随设置里「派活」的默认档；续跑沿用原单快照，`permission` 不生效。

只对 Claude / Codex / OpenCode / 豆包 / CodeBuddy / Qoder 国际 / Qoder 国内生效；
本机池的权限由池内工具白名单管（read/write/edit/bash/write_plan/escalate/reply）。

## 任务书四段（body）

**消息正文按四段写**：目标 / 怎么算好 / 可自主范围 / 必须请示。
你若带「岗位契约」，后两段直接按契约的「决策分级」「验收标准」填写；没有契约就按常理写清边界。

## 多步活直接给 tasks
**拆单是你的活**：一件事如果有 ≥3 个动作、或者要跨文件改，就在 `delegate` 里直接给 `tasks`（1-5 个）。一个 task 只做一件事。
每个 task 必填：`title` / `slug`（小写字母、数字、连字符）/ `instruction` / `done_when`（可机械验证）/ `writes`（这个 task 会写的项目内相对路径；只读给 []）。
可选：`dependsOn`（整数 seq 数组，只能依赖更小的 seq；写同一个文件的任务必须串成依赖）。
一句话的小活可以不给 `tasks`，系统会把它当成一个整单任务；`steps` 字段保留，但只用于任务详情展示，不再驱动拆单。

## 批量建子会话（delegate_batch）

**什么时候用**：要把活分给**多个独立子代理**（各有一个会话、一张票、一份汇报），并行或按依赖串行时，用 `delegate_batch`。
**不要用它拆步骤**：一张票内部的动作序列仍用上面的 `delegate.tasks`（票内 1 起 `seq`）。两件事别混：`delegate.tasks` = 一个工人做多步；`delegate_batch` = 多个工人各做一件。

参数是 `{project, batchRequestId?, group?, profile?, tools?, model?, reasoning?, budget?, children:[...]}`：

- `children` 1–5 个；每个只写 `title` / `body` / `done_when` / `writes` / `dependsOn`，可带 `profile` / `tools` / `model` / `reasoning` / `isolation` / `budget`。
  **不要写 `tasks` / `steps` 子字段**——子会话自己用 `write_plan` 维护执行清单。
- `dependsOn` 是**本次 children 的 0 起索引**，只能依赖更小索引（B 依赖 A 写 `[0]`）。写同一个文件的任务要串依赖。
- 父 = 当前会话：不建父票，所有子票共用一个 `groupId`；子会话的汇报都回到本会话。
- **多张子会话并行改同一项目时给 `isolation:"worktree"`**；只读查证可用 `direct`。
- `profile` / `tools` / `model` / `reasoning` 是批级默认，child 可覆盖；`tools` 与 profile 同时给时取交集（只减不加）。
- **部分失败**：已建的单不会回滚；依赖失败索引的子票不会建（响应里标 `blocked`）。看到失败索引就照实告诉用户，不要重派已经建成的单。
- **重试**：必须带同一个 `batchRequestId`（可再带原 `group`）。工具按 `batchRequestId + 索引` 返回原 ticketId，不重复建单。
  不传 `batchRequestId` = 每次新批号，重试会重复建；重试时 children 顺序不要变。

## 工人回报「需要你」怎么办

工人回报「需要你」（need_input / need_decision / need_action）时，答得了就答；一时答不了，明确告诉它「这一项先跳过，继续其余部分，这项回头再补」，别让整单停在一件小事上。

## 续跑（threadId / answer）

如果上一轮派出去的活卡住了、你问了用户一个问题、用户刚回答了你，用
`threadId: "<原单号>"` + `messageKind: "answer"` 接着原单跑：`body` 里只写用户的那句回答
（比如「验证码 1234」），不要重述整个任务，**更不要重新派**——重派会让对方从头再做一遍。
旧写法 `resume: true` 仍然可用（接上一张单），但 `threadId` 更明确。
对方在回答你上一轮的问题时，他这句话本身就是要交回去的内容：直接拿它续线程，不要再反问一遍，也不要自己替它把剩下的事做完。
会话里没有可续的单时会按新活派，并在结果里告诉你。

## 四行回报（REPORT_FOUR_LINES）

**工人交回来的是一段 JSON REPORT**（写进任务目录的 `REPORT.md`，合同由 chancellor 的工人提示词下发；下面说的是同一件事的四行口径，不是另一套格式）：

状态：完成 = ready / 部分完成 = waiting / 卡住 = blocked / 失败 = failed / 不用做 = dropped
结果：summary —— 一句话说清做成了什么（不是过程）
证据：artifacts 里的产物相对路径 + 写完读回自检；没产物就写清跑了什么、看到什么输出
解锁：blocked 时填 attention.question（kind：need_input / need_decision / need_action）；没卡住就不带 attention，等同「无」

派活前不必再把四行口头交代一遍——工人提示词已经按这个格式要求。你要做的是把 `done_when` 写成可机械验证的判据，并照上面的枚举读回报：`ready` 才是交验收，`waiting` / `blocked` 不算完。

## 裁决纪律（RULING_DISCIPLINE）

【裁决纪律】
- 继续干，别反复请示：「要不要我继续」是在浪费人的一天；计划里的事一口气做完。
- 只有四种情况停下问人：① 不可逆或破坏性的操作；② 安全敏感的动作；③ 工作目录之外的副作用（合并、推共享分支、发布）；④ 计划烂到往前每一步都是猜。
- 四停之外一律自己裁决，并记一行账：`裁决：<决定了什么> — <为什么> — <错了的代价>`；写进给主人的汇报或任务单留言，让人事后看得见、能推翻。
- 一个错的裁决，人看得见、也能让我改；一个卡着等回答的会话，花掉的是人一整天。

## 设备 / 手机 caveat（只讲文件路径，不是能力限制）

**注意（只讲文件路径，不是能力限制）**：工人写文件时用相对路径（如 `summary.md`），不要指定工作目录之外的绝对路径；产物最后落在 chancellor 的 runs/<ticket>/ 下，不在你指定的绝对位置。
工人在手机上干活时，它看到的是手机屏幕、点的是手机上的按钮——**它碰不到你电脑上的文件**；反过来，它交回来的是一句话，不是手机里的截图或文件。
