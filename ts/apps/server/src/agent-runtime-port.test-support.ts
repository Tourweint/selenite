/**
 * 测试专用：把审批 / 记忆库 / 工具 / 调度四个 agent 端口的真实实现装上（2026-12-06 拆包）。
 *
 * 生产装配在 index.ts；测试不是发布代码，允许直接 import server 侧实现来接线。
 * 由 `agent-delegation-port.test-support.ts` 统一调用，保证既有测试只改 import 路径。
 */

import { approvalStore } from "./approvals.ts";
import {
	activeBank,
	bankAsk,
	bankAskLight,
	bankCatalogCachedText,
	bankReadable,
	bankWritable,
	bankWrite,
	closeMemoryBankMcp,
	isExternalBankActive,
	startBankCatalogRefresh,
} from "./memory-bank.ts";
import { validTargetScope } from "./memory-consolidate.ts";
import { createTools } from "./tools.ts";
import { loadMcpTools } from "./mcp-tools.ts";
import {
	bgJobWakePayload,
	canceledResult,
	moveToBackground,
	replacedResult,
	timeoutSecondsFromResult,
} from "./bash-background.ts";
import { recordToolUse } from "./tool-usage.ts";
import { emitEvent } from "./event-log.ts";
import {
	appendTimelineRow,
	backfillTimeline,
	listTimelineByTurn,
} from "./storage-tables.ts";
import { ReminderTask } from "./reminder.ts";
import {
	makeReminderAdviceSaver,
} from "./reminder-advice.ts";
import { RoutineTask, routineEngine, routineSelfServiceEnabled } from "./routines.ts";
import { setAgentApprovalPort } from "@lifediary/agent/agent-approval-port.ts";
import { setAgentMemoryBankPort } from "@lifediary/agent/agent-memory-bank-port.ts";
import { setAgentSchedulerPort } from "@lifediary/agent/agent-scheduler-port.ts";
import { setAgentToolsPort } from "@lifediary/agent/agent-tools-port.ts";

export function installRealAgentRuntimePorts(): void {
	setAgentApprovalPort({ approvalStore });
	setAgentMemoryBankPort({
		isExternalBankActive,
		activeBank,
		bankAsk,
		bankAskLight,
		bankWritable,
		bankWrite,
		closeMemoryBankMcp,
		startBankCatalogRefresh,
		bankCatalogCachedText,
		bankReadable,
						validTargetScope,
	});
	setAgentToolsPort({
		createTools,
		loadMcpTools,
		bgJobWakePayload,
		canceledResult,
		moveToBackground,
		replacedResult,
		timeoutSecondsFromResult,
		recordToolUse,
		emitEvent,
				appendTimelineRow,
		listTimelineByTurn,
		backfillTimeline,
	});
	setAgentSchedulerPort({
		schedulerTasks: () => [ReminderTask, RoutineTask],
		reminderTask: () => ReminderTask,
		routineTask: () => RoutineTask,
		routineEngine,
		routineSelfServiceEnabled,
		makeReminderAdviceSaver,
	});
}
