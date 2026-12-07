# P2c：Chat Completions vs Responses 原生协议效果对照（2026-12-06）

状态：**已落地（未 commit）**。新增 `chat-vs-responses` 数据集与 suite，跑 20 题 × 2 条件 × 2 轮
（80 次模型调用）。产品代码、产品默认协议、runner、grader 均未改。

结论先行：**在本机网关 + `auto/deepseek-v4.1-flash` 上，Chat Completions 的首 token 与总延迟都更低**
（p50 TTFT 887ms vs 1,225ms，Chat 低 27.6%；p50 总延迟 1,256ms vs 1,479ms，Chat 低 15.1%），
token 用量与 Responses 基本一致；Responses 的优势只在原生 `tool_search` 等协议能力，不在本批指标上。
**生产代码的缺省协议应继续保持 `openai-completions`**；需要原生工具延迟加载的模型/路由再按
`modelApis` 显式选 `openai-responses`。

## 改了什么

- 新增 `ts/apps/server/tests/bench/cases/chat-vs-responses/v1.json`：20 题，覆盖短问答 / 长上下文 /
  工具调用 / 多轮；`grader: "regex"`，`expect: { patterns: ["\\S"] }`（只要求回答含非空白字符，
  性能对照不测正确性，未新增 grader）。
- 新增 `ts/apps/server/tests/bench/suites/chat-vs-responses.bench.ts`：
  - conditions = `chat`（`POST /v1/chat/completions`）/ `responses`（`POST /v1/responses`）；
  - 每 case 流式请求，记录 TTFT、总延迟、SSE 原始字节、usage 的 prompt/completion/total/cached tokens；
  - 开跑前各发 1 个最小请求做协议探测，Responses 不可用时报 `responses unavailable`；
  - 逐 case 打 `[metric]`、每 condition×run 打 `[summary]`；报告 JSON 只带 `latencyMs` 与 `tokens`
    （`CaseOutput` 没有额外字段位，写进 `text` 会污染判分）。
- `ts/apps/server/package.json` 新增 `chat-vs-responses`：
  `tsx tests/bench/runners/cli.ts --suite=chat-vs-responses`。
- `ts/apps/server/tests/matrix.json` 新增一条：`needsModel=true`、`needsKey=true`、`estMinutes=null`、`modules=["bench"]`。
- `cases/README.md` / `suites/README.md` 的清单补 `chat-vs-responses`（5 → 6）。

## 协议探测（真实跑之前）

两条路径各发 1 个最小流式请求（`max_tokens/max_output_tokens=16`，无工具）：

| 路径 | HTTP | Content-Type | SSE 事件数 | 首个事件 | usage | 原始字节 | 耗时 |
|---|---:|---|---:|---|---|---:|---:|
| Chat `/chat/completions` | 200 | `text/event-stream` | 4 | `chat.chunk` | 有 | 1,565 | 1,269ms |
| Responses `/responses` | 200 | `text/event-stream; charset=utf-8` | 10 | `response.created` | 有 | 3,013 | 1,025ms |

形状差异（实读，不是推断）：

- Chat：`data:` 帧，`choices[0].delta.content` 增量；末帧 `usage`（`prompt_tokens` /
  `completion_tokens` / `total_tokens` / `prompt_tokens_details.cached_tokens`）；`data: [DONE]` 结束。
- Responses：`event:` + `data:` 成对，生命周期事件 `response.created` → `response.in_progress` →
  `response.output_item.added` → `response.content_part.added` → `response.output_text.delta` →
  `...done` → `response.completed`；usage 在 `response.completed.response.usage`
  （`input_tokens` / `output_tokens` / `total_tokens` / `input_tokens_details.cached_tokens`）。
- 工具调用：Chat 走 `delta.tool_calls[]`（`function.name` + 分片 `arguments`）；
  Responses 走 `response.output_item.added`（`item.type=function_call`）+
  `response.function_call_arguments.delta`，`response.output_item.done` 带完整 `arguments`。
- 网关支持 Responses；探测结论为 **available**，没有 `unavailable` 分支落数据。

产品侧适配（2026-12-06 实读）：`ts/packages/llm/src/provider.ts` 的 `modelApis[modelId]` 决定线协议，
缺省 `openai-completions`，显式 `openai-responses` 才挂 pi-ai 原生 Responses 适配器；
`src/agent/session-stream.ts` 只消费内核事件，不碰线协议。本次本地 `providers.json` 当前选中的
`magpie/auto/deepseek-v4.1-flash` 配的是 `openai-responses`；suite 的 `responses` 条件按这条真实形状发，
`chat` 条件按同一网关/同一模型的 Chat 形状发。

## 20 条 prompt

| # | id | 类别 | 内容摘要 | maxTokens |
|---:|---|---|---|---:|
| 1 | `short-arithmetic` | 短问答 | 容斥原理算至少参加一个团体的人数，要求算式 | 160 |
| 2 | `short-list` | 短问答 | 三种数据库索引类型及适用场景 | 200 |
| 3 | `short-idempotency` | 短问答 | 一句话解释幂等性并举 HTTP 例子 | 120 |
| 4 | `short-translate` | 短问答 | 中译英（默认关闭 / 显式开启） | 80 |
| 5 | `short-summarize` | 短问答 | 把清理临时文件的通知压到 20 字内 | 80 |
| 6 | `short-distance` | 短问答 | 地球到太阳的平均距离（数量级） | 100 |
| 7 | `long-log-e4417` | 长上下文 | 132 行服务日志（约 14.1K 字符 JSON），找 `E-4417` 首次时间戳 | 64 |
| 8 | `long-config-retry` | 长上下文 | 14 节配置手册（约 5.1K 字符），第 12 节 sync 通道默认重试次数 | 64 |
| 9 | `long-port-week` | 长上下文 | 12 周会议纪要（约 4.5K 字符），端口改为 39847 的周数 | 64 |
| 10 | `long-table-owner` | 长上下文 | 120 行报销单表（约 5.2K 字符），`R-073` 的负责人 | 64 |
| 11 | `long-mixed-cache` | 长上下文 | 60 段混杂片段（约 4.6K 字符），缓存键默认保留时长 | 64 |
| 12 | `tool-weather` | 工具调用 | 强制 `get_weather(city=杭州)` | 96 |
| 13 | `tool-calc` | 工具调用 | 强制 `calc(37*(19-5)+12)` | 96 |
| 14 | `tool-note` | 工具调用 | 强制 `save_note(title=周会, content=…)` | 128 |
| 15 | `tool-search` | 工具调用 | 强制 `search_docs(query=SSE 断线重连策略)` | 96 |
| 16 | `tool-reminder` | 工具调用 | 强制 `create_reminder(time=明天 09:30, text=提交周报)` | 96 |
| 17 | `multi-name` | 多轮 | 4 条消息：自我介绍 → 助手确认 → 问项目语言 | 96 |
| 18 | `multi-edit` | 多轮 | 4 条消息：改写 → 助手精简 → 再压到 20 字 | 96 |
| 19 | `multi-debug` | 多轮 | 4 条消息：SSE 丢尾帧 → 助手建议 → 追问客户端还要查什么 | 128 |
| 20 | `multi-budget` | 多轮 | 4 条消息：成都 3000 元方案 → 助手建议 → 预算降到 2000 元怎么调 | 160 |

- 长上下文题的「字符数」是数据集 JSON 里该条 case 的序列化长度（含 JSON 转义，略大于实际 prompt）。
- 工具题用 `tool_choice` 强制指定工具，避免模型自由选择导致 Chat/Responses 命中不同轮次；
  工具不执行，只测首轮协议往返。
- 所有题 `temperature=0`；Chat 关思考（`enable_thinking=false`，与产品 `#think-off` 变体同口径），
  Responses 不发 reasoning（产品的 Responses 模型 `reasoning=false`）。
- 判分：`regex` + `patterns=["\\S"]`。工具轮没有可见正文时，suite 把工具名+参数序列化进 `text`
  供非空判分；不影响延迟/字节/token 指标。

## 结果

口径：每条件 20 题 × 2 轮 = 40 个样本；延迟为单次请求的墙钟（含网络与网关排队），
TTFT = 首个内容增量（Chat `delta.content` 非空；Responses `response.output_text.delta` 非空或
首个 function_call 项）。SSE 字节 = 读到的原始响应体字节（含 `event:` / `data:` 帧与空行）。
汇总来自运行日志的 `[metric]` 行，`[summary]` 为同口径的逐轮值；报告 JSON 的
`metrics.promptTokens` 在本 suite 里是每 case `tokens`（total_tokens）的求和。

### 总体（两轮合并，n=40/条件）

| 指标 | Chat Completions | Responses | 差异（Responses − Chat） |
|---|---:|---:|---:|
| TTFT p50 | **887ms** | 1,225ms | +338ms（+38.1%） |
| TTFT p95 | **2,322ms** | 3,418ms | +1,096ms（+47.2%） |
| TTFT 均值 | **1,175ms** | 1,583ms | +408ms（+34.7%） |
| 总延迟 p50 | **1,256ms** | 1,479ms | +223ms（+17.8%） |
| 总延迟 p95 | **2,858ms** | 3,586ms | +728ms（+25.5%） |
| 总延迟均值 | **1,511ms** | 1,952ms | +441ms（+29.2%） |
| SSE 字节 p50 | **2,461B** | 3,329B | +868B（+35.3%） |
| SSE 字节 p95 | 15,563B | **9,841B** | −5,722B（−36.8%） |
| SSE 字节均值 | 5,586B | **4,830B** | −756B（−13.5%） |
| prompt tokens 合计 | 37,186 | 37,194 | +8（+0.02%） |
| completion tokens 合计 | 1,444 | 1,542 | +98（+6.8%） |
| total tokens 合计 | 38,630 | 38,736 | +106（+0.27%） |
| cached tokens 合计 | 15,616 | 17,664 | +2,048 |
| 缓存命中率（cached/prompt） | 42.0% | 47.5% | +5.5pp |

逐轮（缓存冷/热对照）：

| 轮次 | 条件 | TTFT p50 | 总延迟 p50 | SSE 字节 p50 | prompt | completion | cached | 缓存命中 |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| run 0 | chat | 870ms | 1,195ms | 2,111B | 18,593 | 773 | 0 | 0% |
| run 0 | responses | 1,199ms | 1,375ms | 3,329B | 18,597 | 774 | 1,920 | 10.3% |
| run 1 | chat | 1,125ms | 1,256ms | 2,461B | 18,593 | 671 | 15,616 | 84.0% |
| run 1 | responses | 1,241ms | 1,670ms | 3,329B | 18,597 | 768 | 15,744 | 84.7% |

按类别（两轮合并，p50）：

| 类别 | 条件 | TTFT | 总延迟 | SSE 字节 | prompt | completion | cached |
|---|---|---:|---:|---:|---:|---:|---:|
| 短问答（6 题×2） | chat | **809ms** | **1,112ms** | **2,461B** | 788 | 320 | 0 |
| 短问答（6 题×2） | responses | 1,089ms | 1,375ms | 4,181B | 788 | 323 | 0 |
| 长上下文（5 题×2） | chat | **954ms** | **1,195ms** | **1,816B** | 32,154 | 62 | 14,976 |
| 长上下文（5 题×2） | responses | 1,148ms | 1,293ms | 3,045B | 32,154 | 68 | 17,024 |
| 工具调用（5 题×2） | chat | **707ms** | **874ms** | 5,160B | 3,404 | 540 | 640 |
| 工具调用（5 题×2） | responses | 1,241ms | 1,416ms | **3,047B** | 3,412 | 542 | 640 |
| 多轮（4 题×2） | chat | **1,125ms** | **1,422ms** | **1,634B** | 840 | 522 | 0 |
| 多轮（4 题×2） | responses | 1,273ms | 1,950ms | 3,713B | 840 | 609 | 0 |

（按类别的 completion 合计里，多轮 Chat 少 87 token：主要是 run 1 的 `multi-budget` 只生成 69 token
就停了（Responses 两轮都是 160），其余 `multi-name`/`multi-edit` 各有 1–2 token 的小差异。
属于模型/网关的运行间波动，不是协议节省。）

### 观察

- **延迟**：Chat 在总体和四个类别上 TTFT/总延迟 p50 都更低；工具调用差距最大（总延迟 874ms vs 1,416ms），
  短问答次之。p95 也是 Chat 更低。Responses 的 `response.created` / `in_progress` 等生命周期事件
  不直接产生正文，首正文增量要等 `response.output_text.delta`；这是 TTFT 差距的一个结构性来源。
- **SSE 体积**：中位数 Responses 高 35%（短回答固定多出约 1–2KB 的生命周期帧）；但 p95 和均值
  Chat 更高，因为 Chat 网关按 token 逐帧发（每帧约 250B 的重复 JSON 信封），长回答会放大；
  Responses 的 delta 有合并（160 token 的多轮回答只有 19 个事件）。字节数受「回答长度 + 分帧粒度」
  影响，不能单独当作协议开销。
- **token**：同一题的 prompt tokens 完全一致（工具题 Responses +4/轮，来自工具声明的扁平/嵌套形状差异，
  总体 +0.02%）；completion 差异主要来自模型生成长度波动。**没有看到 Responses 更省 token 的证据。**
- **缓存**：run 0 Chat 0%、Responses 10.3%；run 1 两边都约 84–85%，长上下文 93–95%。
  这是网关自动前缀缓存，重复同一题的第二轮命中；协议不是决定因素，且 run 0 的少量命中可能来自
  探测请求或网关其它流量，**无法在本实验里隔离缓存收益**。
- **异常值**：Responses `multi-debug` 有一次 TTFT 9,902ms / 总延迟 11,450ms（40 个样本里的最大值），
  Chat 同题最大 4,765ms；p50/p95 不受单个最大值主导，但说明单次长尾可以很重。

## 结论

1. **生产代码缺省继续走 Chat Completions**（`provider.ts` 当前 `DEFAULT_MODEL_API="openai-completions"`）。
   本网关/本模型上它 TTFT p50 低 338ms、总延迟 p50 低 223ms，token 用量不劣于 Responses。
2. **Responses 只在需要原生能力时显式选**：`modelApis[modelId]="openai-responses"` 用于原生
   `tool_search` / 工具延迟加载等场景；不要为了「协议更新」把普通聊天默认切过去。
   本地 `magpie/auto/deepseek-v4.1-flash` 当前就配的 Responses，本次不改它（产品默认协议不动）。
3. **不要用 SSE 字节中位数判断协议优劣**：短回答 Responses 帧更多，长回答 Chat 逐 token 帧更重；
   若关心流量，应按「回答长度分档」看，并优先减少 Chat 的逐帧 JSON 信封（属于网关/适配层优化，
   不在本次范围）。

## 局限

- **单网关、单模型**：`http://127.0.0.1:3425/v1` + `auto/deepseek-v4.1-flash`。官方 OpenAI
  Responses、其它中转、其它模型的延迟/缓存/分帧策略可能完全不同，结论不能外推。
- **单机、单网络、串行**：`--concurrency=1`，延迟含本机到网关的往返与网关排队；没有测并发下的
  排队/限流表现。TTFT 是客户端观察到的时间，不是上游首 token 的服务端时间。
- **缓存无法隔离**：网关自动前缀缓存跨请求生效，run 1 的命中率大幅上升；条件按「Chat 全部跑完再跑
  Responses」执行，Responses 可能吃到 Chat 留下的同文本缓存，反之亦然。缓存命中只作为观察值，
  不作为协议对比结论。
- **只有 2 轮**：没有 3 次以上均值/方差/置信区间；单次长尾（如 Responses 11.45s）能明显影响均值，
  不能据此判断稳定性。
- **模型非确定性**：`temperature=0` 仍出现 completion 长度差异（多轮 Chat 有一次提前停），
  token 对比只能看总量，不能逐题对齐。
- **工具轮是强制调用、不执行工具**：`tool_choice` 指定工具，只测首轮「模型产出工具调用」的协议往返；
  没有测多轮工具执行、`tool_search` 延迟加载、工具结果回传后的第二轮。
- **SSE 字节含协议帧**：包含 `event:` / `data:`、重复的 `id/model/created` 等信封字段和分帧粒度差异；
  不是「有效正文体积」。
- **报告字段有限**：`CaseOutput` 只有 `text/list/latencyMs/tokens`；TTFT、SSE 字节、prompt/completion/
  cached 明细只在本 suite 的 `[metric]`/`[summary]` 日志与本文，报告 JSON 里没有。报告
  `metrics.promptTokens` 在本 suite 里实际是 total_tokens 求和（命名沿用 runner 的通用字段）。
- **探测只证明端点可用**：最小请求 200 + 事件形状正确，不代表所有参数组合都被网关支持；
  本次只用了 `temperature`、`max_tokens/max_output_tokens`、`tools/tool_choice`。

## 不确定项

- 网关为什么在 Responses 上合并 delta、在 Chat 上逐 token 发帧：是网关实现还是上游模型差异，未查。
- run 0 Responses 的 1,920 cached tokens 来自探测请求、前序 Chat 流量还是网关自身预热，未隔离。
- 官方 OpenAI Responses 是否也会比 Chat 慢约 300ms，未验证；本结论只对 magpie 网关成立。
- 并发（`--concurrency>1`）下两条协议的排队/限流差异，未测。
- 工具轮如果把工具真正执行、回传结果再请求第二轮，延迟差距是否保持，未测。

## 验证

- `pnpm typecheck`（`ts/`）→ **0**。
- `pnpm chat-vs-responses --dry-run`（`ts/apps/server`）→
  `[bench] dry-run ok: suite=chat-vs-responses ... v1 cases=20/20 conditions=chat,responses runs=1 seed=1 concurrency=1`。
- 协议探测：Chat 200 / 4 events / usage=yes；Responses 200 / 10 events / usage=yes（见上表）。
- 单题冒烟：`--case=short-arithmetic --runs=1`，两条件均 PASS，chat TTFT 899ms / responses 673ms
  （单次，仅验证链路）。
- 全量：`pnpm chat-vs-responses --runs=2` → **EXIT=0**，80/80 PASS，无重试、无超时、
  无 `without completion marker` 警告。报告（`tests/bench/results/`，gitignored）：
  - `chat-vs-responses-b0e7fde-chat-20261206T091512Z.json`（40 cases，accuracy=1，p50=1288.5ms，
    `tokens` 合计 38,630）
  - `chat-vs-responses-b0e7fde-responses-20261206T091512Z.json`（40 cases，accuracy=1，p50=1537ms，
    `tokens` 合计 38,736）
  - 运行日志：`tests/bench/results/chat-vs-responses-full-20261206T091511Z.log`
    （含 80 条 `[metric]` 与逐轮/逐类 `[summary]`）。
- 未打印任何 key；配置日志只回 `apiKey=set`。

## 没做

- 未改产品代码、产品默认协议、`providers.json`、提示词、开关默认值。
- 未改 runner / grader，未新增判分器。
- 未测其它网关/模型、未做并发、未做 3 轮以上重复、未做置信区间。
- 未真正执行工具，未测 `tool_search` 延迟加载链路，未测工具结果回传后的第二轮。
- 未把 TTFT / SSE 字节 / prompt·completion·cached tokens 塞进报告 JSON（runner 契约没有位置）。
