# 2026-11-26 recall_sessions 排除当前会话

## 改了什么

`recall_sessions`（模型侧会话考古工具）检索时不再读**调用方当前所在的会话**。

- `session-search.ts`：`SessionSearchOptions` 加 `excludeInternalId`（durable 内部 id），
  `readTranscriptSources` 在遍历 `Chats.byExternal` 时跳过该会话——连 `conversation.context()`
  都不打开，不是读完再过滤。
- `tools.ts`：工具 execute 用 `api.conversationId` 填这个排除项；模型侧参数形状
  `{query, days?, limit?}` 不变，工具描述与注册顺序不变（不动缓存前缀）。
- 只读搜索端点 `GET /api/v1/agent/sessions/search` **不传**排除项，行为与以前逐字节相同：
  「找旧事」是用户自己翻所有会话，包括当前这个。

## 为什么

当前会话的内容已经在本轮上下文里。模型调 `recall_sessions` 找旧事时，如果命中自己正在说的
这段话，返回的只是回声：占结果条数、挤掉真正的旧会话命中，还可能让它误以为"这是别的会话里的
证据"。用户要求搜其他对话，不搜自己。

## 没做什么

- 没有改 `searchTranscripts`（会话列表/标题搜索，`session-evidence.ts`）：那是另一条读取路径，
  调用方本来就是列表，没有"当前会话"的概念。
- 没有改 `readTranscriptSources` 的其他消费方（`reminder-distill` 不传排除项）。
- 没有动搜索页的红色错误提示 / 对话页错误卡（那是另外的 UI 话题，等用户指定）。

## 验证

- `pnpm typecheck`：0 错。
- `pnpm exec tsx --test src/agent/session-search.test.ts`：13/13 通过；新增两条——
  （1）`excludeInternalId` 跳过目标会话且不打开它的 context，其他会话照常命中，不传时行为不变；
  （2）工具 execute 确实把 `api.conversationId` 作为 `excludeInternalId` 传给检索。
- 未跑：全量单测、`pnpm probe`、`pnpm --filter @lifediary/server http`、真页面/真模型调用。
