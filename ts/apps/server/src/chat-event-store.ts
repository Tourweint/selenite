import { ChatEventStore, sseSeqEnabled } from "@lifediary/agent/chat-events.ts";

// SSE 事件重放库（2026-11-04 seq 方案）。惰性建：回滚开关关着就永远不建库。
// 库路径可用 AGENT_SSE_SEQ_DB_PATH 覆盖（探针用），默认 .data/chat-events.sqlite。
let chatEventStore: ChatEventStore | undefined;
export const chatEventStoreOf = (): ChatEventStore | undefined => {
  if (!sseSeqEnabled()) return undefined;
  chatEventStore ??= new ChatEventStore();
  return chatEventStore;
};
