/**
 * 测试专用：把 agent 的真实实现装进 PartnerAgentPort。
 *
 * 生产装配在 index.ts；测试不是发布代码，允许直接 import agent 实现来接线。
 * 用动态 import 引入（`await import(...)`），保证在测试文件设好 process.env 之后再加载
 * agent 模块（`agent/assist.ts` 的 memoryEngine 在模块初始化时读环境变量）。
 */

import { memoryEngine } from "@lifediary/agent/agent/assist.ts";
import { sayInConversation } from "@lifediary/agent/agent/lifecycle.ts";
import { lifediaryExt } from "@lifediary/agent/agent/lifecycle-harness.ts";
import { configureTaskChat, openOrCreateChat } from "@lifediary/agent/agent/session-open.ts";
import { chatStream, conversationIsBusy, stopChat } from "@lifediary/agent/agent/session-stream.ts";
import { sessionCwd } from "@lifediary/agent/agent/shared.ts";
import { setPartnerAgentPort } from "@lifediary/agent/partner-agent-port.ts";

export function installRealPartnerAgentPort(): void {
	setPartnerAgentPort({
		chatStream,
		openOrCreateChat,
		stopChat,
		configureTaskChat,
		sayInConversation,
		sessionCwd,
		conversationIsBusy,
		memoryEngine,
		lifediaryExt: () => lifediaryExt,
	});
}
