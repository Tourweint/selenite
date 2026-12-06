/**
 * 测试专用：把 delegation 的真实实现装进 AgentDelegationPort（B7）。
 *
 * 生产装配在 index.ts；测试不是发布代码，允许直接 import delegation 实现来接线。
 */

import { forwardWorkerMessageAction, projectHasInFlightTickets } from "./delegation-actions.ts";
import { setApprovalLevelSource } from "./delegation-authority.ts";
import {
	chancellorWorkRoot,
	clarifyContractEnabled,
	clarifyContractFor,
	emitDelegation,
	watchDelegation,
} from "./delegation-delegation-kickoff.ts";
import { workerSteerEnabled } from "./delegation-gates.ts";
import { delegationMessages } from "./delegation-messages.ts";
import { wakeOnBgJobFinish, wakeOnDelegationReport } from "./delegation-wake.ts";
import { executorLine } from "./executor-config.ts";
import { buildTaskProfileSections } from "./pool/task-profile.ts";
import { poolToolCatalog } from "./pool/pool-tools.ts";
import { mirrorTaskNotice, taskConversationMirror } from "./task-conversation.ts";
import { readWorkerPersona } from "./worker-persona.ts";
import { workerToolsPayload } from "./worker-tools.ts";
import { installRealAgentRuntimePorts } from "./agent-runtime-port.test-support.ts";
import { setAgentDelegationPort } from "@lifediary/agent/agent-delegation-port.ts";

export function installRealAgentDelegationPort(): void {
	installRealAgentRuntimePorts();
	setAgentDelegationPort({
		setApprovalLevelSource,
		workerSteerEnabled,
		clarifyContractEnabled,
		clarifyContractFor,
		readWorkerPersona,
		chancellorWorkRoot,
		executorLine,
		emitDelegation,
		watchDelegation,
		wakeOnDelegationReport,
		wakeOnBgJobFinish,
		delegationMessages,
		taskConversationMirror,
		mirrorTaskNotice,
		forwardWorkerMessageAction,
		projectHasInFlightTickets,
		buildTaskProfileSections,
		poolToolCatalog,
		workerToolsPayload,
	});
}
