# DeepSeek 原生延迟加载工具适配（Responses 路线）

> **状态：已落地 2026-11-27**。`providers.json` 新增按模型协议覆盖 `modelApis`；
> 配成 `openai-responses` 的模型走 pi-ai Responses 适配器，并把 `tool_search` 换成
> 原生 `{type:"tool_search"}` 声明，用 `tool_search_call` / `tool_search_output`
> 追加历史，顶层 `tools` 保持不变；未配置的模型维持 `openai-completions`。
> 另给 pi-ai 1.4.0 打了一个本地 pnpm 补丁，让它认识上游返回的原生 `tool_search_call`。
> 落地记录见 `docs/变更记录/2026-11-27-DeepSeek原生延迟加载适配.md`。
>
> | 内容 | 长期落点（落地后下沉） |
> |---|---|
> | `modelApis` 字段 / 校验 / 投影 / 设置页模型弹层 | `基线文档/接口-端点3-模型任务与供应商.md` §2.10 |
> | `provider.ts` 按模型选协议、Responses 适配器与原生声明 | `基线文档/系统架构.md` §3 `provider.ts` 行 |
> | 「原生多协议上游」从刻意不做改为部分启用 | `基线文档/系统架构.md`「刻意没有的」 |
> | pi-ai 补丁与升级注意 | `基线文档/系统架构.md` 依赖/补丁段、`ts/package.json` |
> | 落地记录 | `变更记录/2026-11-27-DeepSeek原生延迟加载适配.md` |
>
> 冲突以长期文档为准。

## 0. 结论先行

1. **协议是逐模型配置，不是逐供应商。** `providers.json` 的供应商条目新增可选
   `modelApis: { "<modelId>": "openai-completions" | "openai-responses" }`；缺省
   `openai-completions`。同一个 magpie 供应商下，AUTO 组走 Responses、别的组走
   Completions 是合法配置。
2. **Responses 路由的两层改造：**
   - `buildModel()` 按模型取 `api`，`buildProvider()` 传按 `model.api` 分发的 api map；
     配成 Responses 的模型加
     `compat: { supportsToolSearch: true, supportsMidConvoSystemMessages: true }`；
   - `buildResponsesApi()` 在 pi-ai 的 `onPayload` 里把顶层 `{type:"function", name:"tool_search"}`
     **替换**成原生 `{type:"tool_search", execution:"client", description, parameters}`。
     原生声明是上游执行 tool_search 的硬前提；不能用普通函数 + 合成 output 伪造。
3. **pi-ai 1.4.0 打一个本地补丁**：它的 Responses 输出流只映射
   `reasoning/message/function_call/custom_tool_call`，原生 `tool_search_call` 会被
   静默丢掉。补丁把它翻译成内部 `toolCall`（名字仍是 `tool_search`），pi-durable
   才能执行 `tool_search` 并拿到 `control.addTools`。补丁钉 1.4.0，升级必须重打。
4. **延迟加载保持现有工具面不变。** 不改工具名、描述、注册顺序、`WRITE_TOOLS`、
   `tool_search` 返回值，也不动 `tool_index`（仍在请求尾部 user 注入）。原生模式下
   `tool_index` 继续告诉模型"还能加载哪些"；模型调 `tool_search` 后，内核 `addTools`
   只追加 `modelTools.add`，适配器把这次追加渲染成历史里的
   `tool_search_call` + `tool_search_output`，**顶层 `tools` 一个字节不变**。
5. **不做能力探测，不做静默回退。** 没配 `openai-responses` = 走 Completions（现有行为）；
   配了就按 Responses 发，上游不支持 `/responses` 或返回 400/404 时错误按现有模型错误
   路径原样暴露。理由见 §4。
6. **Anthropic 路线明确不做。** 官方 `deepseek/deepseek-flash` 的 `defer_loading` 可用，
   但 pi-ai 的 Anthropic `tool_addition` 仍是 search-first 形态，不如 Responses 稳；
   OpenCode 的 Anthropic `defer_loading` 直接被忽略。本批不接。

## 1. 背景（用户已实测，本方案不重新论证）

用户用 magpie 本地网关（`baseUrl = http://127.0.0.1:3425/v1`，供应商 id `magpie`，
`keyEnv = LIFEDIARY_KEY_MAGPIE`）。当前 `provider.ts` 把 `api: "openai-completions"`
写死，所有模型都走 Chat Completions。2026-11-27 的两轮实测（官方 + OpenCode 全形态、
AUTO 四家 + 原生声明）结论：

| 能力 | 模型 / 说明 |
|---|---|
| Responses 原生 `tool_search` 可用 | 官方 `deepseek/deepseek-flash`、`opencode-go/deepseek-v4.1-flash`、AUTO 四家（`workbuddy/deepseek-v4.1-flash`、`trae-cn/deepseek-v4.1-flash-max`、`codearts/deepseek-v4.1-flash`、`raccoon/sn-deepseek-v4-1-flash-1017`）、`auto/deepseek-v4.1-flash` |
| Anthropic `defer_loading` | 官方可用但不作为首选；OpenCode 忽略 `defer_loading`，tool_reference 无从触发 |
| 429 账号验证 | `doubaowork/person-deepseek-v4-1-flash-261017` |

关键细节（决定了实现形状）：

- Responses 顶层 tools 必须是原生 `{type:"tool_search", execution:"client", description, parameters}`；
  普通函数名 `tool_search` / `search_tools` + 合成 output **不行**（模型会再次调搜索；
  普通函数 + output-only 官方直接 400 `No tool call found for tool output`；复用 call_id 会
  400 `Duplicate tool output`）。
- 上游第一步返回的是 `tool_search_call` 输出项（**不是** `function_call`）。pi-ai 1.4.0
  原版不认，必须补丁；补丁后第二轮回放形状是
  「模型那次调用 + `function_call_output` + 一对独立的 `tool_search_call` / `tool_search_output`」，
  官方 / OpenCode / AUTO 四家都接受。
- magpie 对 chat/completions-only 供应商会**模拟** tool_search（返回普通 function_call）；
  能走通不代表上游原生支持 Responses。协议必须显式配置，不能靠探测。

用户最终路由安排：magpie 的 AUTO 路由组只放 workbuddy / trae / 华为 codearts /
小浣熊 raccoon 四家，模型名仍是 `auto/deepseek-v4.1-flash`，给本项目用，走 Responses；
OpenCode 单独一组给自己写代码用，也走 Responses（Anthropic 路线不可用）。

## 2. 实现

### 2.1 配置形状（`providers.json`）

```json
{
  "schemaVersion": 1,
  "providers": [
    {
      "id": "magpie",
      "name": "magpie",
      "baseUrl": "http://127.0.0.1:3425/v1",
      "keyEnv": "LIFEDIARY_KEY_MAGPIE",
      "models": ["auto/deepseek-v4.1-flash", "opencode-go/deepseek-v4.1-flash"],
      "modelApis": {
        "auto/deepseek-v4.1-flash": "openai-responses",
        "opencode-go/deepseek-v4.1-flash": "openai-responses"
      },
      "createdAt": "2026-11-27T00:00:00.000Z"
    }
  ]
}
```

- 键 = `modelId`，值只认 `openai-completions` / `openai-responses`；
- 缺省 = `openai-completions`（旧文件无需改，行为逐字节不变）；
- 用供应商级 record 而不是改 `models[]` 形状，和 `modelMeta` / `modelThinkingLevels`
  同口径，对 `.strict()` 侵入最小；
- 非法值 / 不在 `models[]` 里的键在读文件时过滤并 `warn`，**不让整份配置读不了**；
  过滤掉的条目按缺省 `openai-completions` 处理；
- `GET /api/v1/agent/providers` 的 `ProviderDetail` 只读回传**用户显式配置**的稀疏
  `modelApis`（缺省不展开、不落盘）；
- `POST /api/v1/agent/providers` 接受可选 `modelApis`；不传 = 保留旧值并按
  `models[]` 裁剪；显式 `"openai-completions"` 是合法值，会保留；
- `PUT /api/v1/agent/providers/:id/secret` 等所有写回路径都保留该字段。

### 2.2 设置页（模型弹层）

`ts/apps/server/web/provider-form.js` 的「添加 / 编辑模型」弹层在「思考强度」后新增
「接口协议」单选：`Chat Completions`（默认）/ `Responses`。旧配置没有 `modelApis`
时显示默认；模型行 meta 对显式 Responses 的模型加一个小标记，完整说明放 `title`。
`provider-save.js` 的 `providerModelPayload()` 只写显式 Responses 的条目（稀疏），
旧服务端不认该字段时行为不变（本仓服务端已接受并往返）。

### 2.3 模型装配

```text
buildModel(entry, modelId)
  api = entry.modelApis?.[modelId] ?? "openai-completions"
  openai-completions → 与改动前逐字节相同的 Model
  openai-responses   → 同字段 + compat: { supportsToolSearch: true,
                                           supportsMidConvoSystemMessages: true }

buildProvider(entry)
  按本供应商实际用到的 api 组装 map：
    { "openai-completions": buildApi(), "openai-responses": buildResponsesApi() }
  buildApi() 仍是原来的 completions + web_search onPayload 包装，一个字节不改；
  buildResponsesApi() = pi-ai Responses 适配器 + 原生 tool_search 声明替换
  （不套 web_search 包装：deepseek_web_search 是 completions 白名单端点的服务端工具）。
```

思考档变体（`#think-*`）从基座浅拷贝，保留 `api` / `compat`；`samplingParams`
按协议换形（见 §2.5）。

### 2.4 为什么 Responses 还要开 `supportsMidConvoSystemMessages`

- `openai-responses.js` 的 `stream()` 先按 `compat.supportsMidConvoSystemMessages`
  调 `resolveTranscript()`；为 `false` 时 `collapseSystemMessages()` 会把整段历史里的
  `toolsAdded` 全部合并进首条 system message（`getCurrentTools()`）；
- `buildParams()` 随后用 `resolveTranscriptTools()` 算顶层 `tools`，看到的已经是
  "全部工具"，加载过的工具直接进顶层，`tool_search_call` / `tool_search_output`
  根本不会生成（2026-11-27 用 `convertResponsesMessages` 直接验证：`false` 无
  `tool_search_*`，`true` 才有）；
- 开成 `true` 后，系统消息按原位置保留：首条 system 的 `toolsAdded` 进顶层 `tools`，
  后续只带新加载工具的 system 条目渲染成 `tool_search_call` + `tool_search_output`
  （内容为空时不会多发一条 system 文本）。

其余 compat 字段一律不设（走适配器默认）。

### 2.5 派生模型参数按协议换形

`samplingParams` 原本是按 Chat Completions 形状写的，Responses 端点对未知字段会 400
（实测 OpenCode 对 `enable_thinking` 报 "requires a native Responses target"）。
`buildProvider()` 对 Responses 模型做一次换形：

| 原字段（Completions） | Responses |
|---|---|
| `enable_thinking:false`（`#think-off`） | 不送 reasoning |
| `reasoning_effort:<档>` | `reasoning: { effort: <档> }` |
| `enable_thinking:true`（任务变体） | `reasoning: { effort: "high" }`（与旧 `#think-on` 读法一致） |
| `max_tokens` | `max_output_tokens` |
| `response_format` | **不搬**（Responses 的 `text.format` 形状不同，本批不做） |

`model` 字段照旧盖回真实模型名。Completions 模型原样返回，逐字节不变。

### 2.6 pi-ai 补丁

- 文件：`ts/patches/@earendil-works__pi-ai@1.4.0.patch`，在 `ts/package.json` 的
  `pnpm.patchedDependencies` 登记（与 pi-durable 既有补丁同一机制）。
- 内容：`processResponsesStream` 的 `createSlot` 与 `response.output_item.done`
  分支识别 `item.type === "tool_search_call"`：
  - `added`：建 `{type:"toolCall", id:"<call_id>|<id>", name:"tool_search", arguments, partialJson:""}`，
    push `toolcall_start`；
  - `done`：用 `item.arguments` 覆盖 `block.arguments`、删 `partialJson`，push `toolcall_end`；
  - 流式期间仍到 `response.function_call_arguments.delta/done` 的事件由原有分支处理。
- 回放不改：`convertResponsesMessages` 已会把 toolCall 转成 `function_call` +
  `function_call_output`，上游接受（V1 形状）。
- 不动 `openai-completions` 适配器、不动 pi-durable。
- **升级注意**：补丁钉 1.4.0；升级 pi-ai 必须按新源码重打。回滚 = 去掉
  `patchedDependencies` 里的条目与 patch 文件，然后 `pnpm install`；回滚后
  Responses 模型的上游 `tool_search_call` 会被静默丢弃（表现为模型"没调工具"）。

## 3. 两条路的行为

| 场景 | 行为 |
|---|---|
| 未配 `openai-responses`（含旧文件、env 播种、`PROVIDERS_CONFIG=false`） | `openai-completions`：`tool_search` 返回完整定义 + 内核 `addTools`，下一轮顶层 `tools` 增加该工具。缓存断，功能正常；**不是错误** |
| 配了 `openai-responses`，上游支持 | 首轮顶层 `tools` = 基础工具 + 原生 `tool_search`；`tool_search` 后历史追加 `tool_search_call` + `tool_search_output`，顶层 `tools` 不变；本轮 / 下一轮可调用加载的工具 |
| 配了 `openai-responses`，上游不支持 `/responses` | 按现有模型错误路径原样暴露（HTTP 4xx / 流错误事件），**不吞、不降级到 Completions** |
| 调用不存在的工具 / 被按人禁用 | 维持现有 `tool_search` 错误文案与行为，不变 |
| 加载后模型没调用它 | 不是错误；不重试、不伪造结果 |

`tool_search` 返回完整 schema 文本是已知的重复 token 代价，本批不动。
`modelTools.remove`（按人取消 deferred）只在用户改配置时发生，会触发一次非增量
变更（顶层 `tools` 回退到"最后一次非增量变更后"的集合），不是每轮发生。

## 4. 为什么不自动探测 / 为什么静默回退是错的

- Responses 下 200 不等于支持原生延迟加载：实测 `deepseek/deepseek-flash` 在 Responses
  下返回 200，但给的是普通 `function_call`，不是原生 `tool_search_call`；协议形状不对
  时上游还可能用普通搜索函数糊弄过去。只看状态码会误判。
- 探测要发真实请求、消耗额度、引入启动 / 对话前的额外失败面，收益只是省一次手工配置。
- 配置错误必须看得见：配了 `openai-responses` 而上游没有 `/responses`，应当报错，
  而不是悄悄换回 Completions 让用户以为"原生已生效"。
- 因此：系统**不会**在启动或对话前探测模型是否支持原生延迟加载；未配置 =
  Completions（可用、缓存会断），已配置 = Responses（错误原样暴露）。

## 5. 备选方案（未采用）

| 方案 | 未采用原因 |
|---|---|
| 供应商级 `api` 字段 | 同一 magpie 下不同组协议不同，供应商级不够 |
| 按 `baseUrl` / 模型名前缀自动判定 | 名字特判不可维护，且实测同名模型不同路由能力不同；本仓也不该出现具体网关模型名 |
| 每次对话前探测能力 | 见 §4：200 会误判、消耗额度、增加失败面 |
| 在业务层包装 fetch 改写 SSE（替代补丁） | 可在不改 node_modules 的前提下做，但要自己解析 / 重放 Responses 流，等价于把补丁写在业务层；用户拍板选 pnpm 补丁，保留在库的边界内 |
| Anthropic `defer_loading` 路线 | 官方可用但 search-first 不稳；OpenCode 直接忽略；不做 |

## 6. 明确不做

- **Anthropic 适配**：`anthropic-messages` 路线不接，官方 `deepseek/deepseek-flash`
  维持 Responses（或 Completions，按配置）。
- **自动探测模型能力**：不做启动 / 对话前探测，不做模型名 / 端点白名单。
- **`tool_search` 结果瘦身 / 去重**：返回完整 schema 文本的重复 token 本批不动。
- **`tool_index` 形态调整**：仍在请求尾部 user 注入，不挪回 system，不删除；
  原生模式下它继续是"还能加载哪些工具"的目录。
- **OpenCode 丢前缀的 UI 提示**：本批不做前端提示。TODO（后续）：设置页可在
  `modelApis` 缺省（Completions）的模型旁标注"延迟加载会断前缀缓存"。
- **Responses 路由的 `deepseek_web_search` 注入**：现有 `onPayload` 包装只适用于
  Completions 白名单端点，不套到 Responses 上；Responses 模型继续用客户端
  `web_search` 工具。
- **任务通道的 Responses `response_format`**：不搬 `text.format`，任务变体在
  Responses 模型上不启用 JSON 模式（chat 主链路不受影响）。
- **pi-durable 打补丁**：`addTools` 的增量语义够用，不动。

## 7. 验证口径（2026-11-27 实跑）

1. `pnpm typecheck` 通过。
2. `provider.test.ts`：缺省 = `openai-completions`；显式 = `openai-responses`；非法值
   过滤 / 回退；`PUT secret` 往返保留；模型装配的 `api` / `compat` 正确；变体继承；
   两条协议分发到 `/responses` 与 `/chat/completions`。
3. `pnpm --filter @lifediary/server responses`（`scripts/responses-probe.ts`）：
   - A 段（离线形状）：顶层 `tools` 不含后来加载的工具、前后两次字节一致、
     `input` 里有 `tool_search_call` + `tool_search_output`（含完整定义）、
     `tool_search` 是原生声明且没有同名 function；
   - B 段（真机）：官方、OpenCode、AUTO 四家、`auto/deepseek-v4.1-flash`
     全部跑通「加载 → 下一轮调用加载的工具」，顶层 tools 字节一致；
   - C 段（Completions）：旧路径 `tool_search` 可用、加载的工具被调用；
     顶层增长由 A 段 C1 形状断言覆盖。
4. 全量服务端单测。

## 8. 已知风险

- **`supportsMidConvoSystemMessages: true` 的代价**：会话中途若有 system 段变化
  （项目切换、系统注入更新），会以 `role:"system"` 的 input item 发给上游；DeepSeek
  Responses 是否接受未单独验证。`tool_index` 走尾部 user 注入，加载工具本身不会触发
  这种 system 变更。
- **pi-ai 补丁钉 1.4.0**：升级后若补丁漂移，AUTO 四家的原生 `tool_search_call` 会被
  静默丢弃。升级时先跑 `scripts/responses-probe.ts`。
- **任务变体的 `response_format`**：Responses 模型上不启用 JSON 模式（见 §2.5）。
- **magpie AUTO 组尚未按新四家重配时**，`auto/deepseek-v4.1-flash` 的路由可能与探针
  结果不同；协议配置本身不受影响。
