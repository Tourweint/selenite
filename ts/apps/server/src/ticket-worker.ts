/**
 * 「派给谁」的服务端视图（2026-11-30）。
 *
 * 事实源是 `ticket.options.worker`（新单派单时由 startDelegation 落盘，见
 * `delegation-start-delegation.ts` 的 launch）。旧 ticket.json 没有那个键时按
 * `ticket.employee` 兜底：只有执行器名，模型 / 权限照 `options.employeeProfile` 补。
 *
 * 视图多带一个 `text`：`执行器池 · 模型 X · 全权`。三处界面（侧栏悬停、任务中心、
 * 详情页）显示同一句话，拼法只有这一份——前端不再各自拼字段，省得说法漂移。
 */

import type { EmployeePermission, Ticket } from "../../../packages/chancellor/src/types.ts";
import { executorLabel, ticketWorkerText, type ExecutorKind } from "./executor-config.ts";

export interface TaskWorkerView {
	/** 执行器 id（pool / claude-code / codebuddy …） */
	kind: string;
	/** 展示名（执行器池 / Claude Code …） */
	label: string;
	model?: string;
	permission?: EmployeePermission;
	/** 一行给人看：`执行器池 · 模型 X · 全权` */
	text: string;
}

/** 票据 → 派单目标视图。读不出（老票连 employee 都没有）→ null，前端按"不显示"处理。 */
export function ticketWorkerView(ticket: Ticket | null | undefined): TaskWorkerView | null {
	if (!ticket) return null;
	const stored = ticket.options?.worker;
	const kind = String(stored?.kind ?? ticket.employee ?? "").trim();
	if (!kind) return null;
	const model = String(stored?.model ?? ticket.options?.employeeProfile?.model ?? "").trim();
	const permission = stored?.permission ?? ticket.options?.employeeProfile?.permission;
	const label = String(stored?.label ?? "").trim() || executorLabel(kind as ExecutorKind);
	const view: TaskWorkerView = {
		kind,
		label,
		...(model ? { model } : {}),
		...(permission ? { permission } : {}),
		text: "",
	};
	return { ...view, text: ticketWorkerText(view) };
}
