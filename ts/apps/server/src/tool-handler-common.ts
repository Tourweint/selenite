/**
 * 工具 handler 共用底层 helper（2026-12-07 C 批：tools.ts 拆分）。
 *
 * 全部从 tools.ts 原文逐字搬来，不含任何 handler 工厂；tools.ts 与各领域工厂
 * 从这里 import，避免同一 helper 定义两份。
 */
import { encodeToolResult, ok, type ToolResult } from "@lifediary/tools";
import { CHIEF_PARTNER_ID, COMPANIONS_ENABLED } from "@lifediary/agent/partner-contract.ts";
import { partnersStore } from "@lifediary/agent/partner-rows.ts";
import { DelegationReceipts } from "./delegation-receipts.ts";
import type { DelegationReceipts as _DR } from "./delegation-receipts.ts";
interface ReceiptsCarrier { receipts?: _DR | null; }

// senderOf / callerDomainOf（原 234–263）

/**
 * 这条派活该记成"谁说的"（2026-11-07 派活留言）。
 *
 * 口径与 `effectivePartnerIdOfSession` 一致：执事会话 → 该执事的名字；
 * 主人 / 总管会话 → 总管。查不到名字就返回 null（不记留言，不猜一个假名）。
 *
 * 为什么不在派单里现查：这里把"身份"和"领域"分开——领域是路由，
 * 身份是"这句话谁说的"，两件事不该共用一次查询。
 */
function senderOf(
	conversationId: number,
): { kind: "chief" | "partner"; name: string; id: string } | null {
	if (!COMPANIONS_ENABLED) return { kind: "chief", name: "总管", id: CHIEF_PARTNER_ID };
	try {
		const store = partnersStore();
		const partnerId = store.partnerIdOfSession(conversationId);
		if (!partnerId) return { kind: "chief", name: "总管", id: CHIEF_PARTNER_ID };
		const name = store.get(partnerId)?.name?.trim();
		return name ? { kind: "partner", name, id: partnerId } : null;
	} catch {
		return { kind: "chief", name: "总管", id: CHIEF_PARTNER_ID };
	}
}

/**
 * 调用方会话所属执事的领域（2026-11-07 执事直派）。
 *
 * 只认链接表里真实的执事档案：总管（`chief`）与主人会话没有领域，
 * 返回 null —— 路由据此走"原样分管"。查库失败也返回 null（宁可按旧行为），
 * 不让一次读失败把派单挡下来。
 */
function callerDomainOf(conversationId: number): string | null {
	if (!COMPANIONS_ENABLED) return null;
	try {
		const partnerId = partnersStore().partnerIdOfSession(conversationId);
		if (!partnerId) return null;
		return partnersStore().get(partnerId)?.domain ?? null;
	} catch {
		return null;
	}
}

// receiptsOf / envFlag / combineAbortSignals（原 410–449）

let sharedReceipts: DelegationReceipts | null = null;

function receiptsOf(deps: ReceiptsCarrier): DelegationReceipts {
	if (deps.receipts) return deps.receipts;
	if (!sharedReceipts) sharedReceipts = new DelegationReceipts();
	return sharedReceipts;
}

/** 读布尔 env；只有明确写 false/0 才关，避免拼错一个值把功能误关掉。 */
function envFlag(name: string, fallback: boolean): boolean {
	const raw = process.env[name]?.trim().toLowerCase();
	if (!raw) return fallback;
	return raw !== "false" && raw !== "0";
}

/**
 * 合并两路中止信号（2026-11-22 M0）：同步回滚路径里，取消这张单（票级 controller）
 * 与用户中断本轮对话（聊天 abortSignal）任一发生都该停。空信号忽略；Node 支持
 * `AbortSignal.any` 就用它，否则手写一个监听两路的 controller。
 */
function combineAbortSignals(
	first?: AbortSignal,
	second?: AbortSignal,
): AbortSignal | undefined {
	if (!first) return second;
	if (!second || first === second) return first;
	const anySignals = (AbortSignal as unknown as {
		any?: (signals: AbortSignal[]) => AbortSignal;
	}).any;
	if (typeof anySignals === "function") return anySignals.call(AbortSignal, [first, second]);
	const controller = new AbortController();
	const onAbort = (): void => controller.abort();
	if (first.aborted || second.aborted) {
		controller.abort();
	} else {
		first.addEventListener("abort", onAbort, { once: true });
		second.addEventListener("abort", onAbort, { once: true });
	}
	return controller.signal;
}

// isDeviceWorkerDelegation（原 451–474）

/**
 * 设备 worker 判定（2026-11-08 扫尾批 3-H B3）：执行体是否"不落本机磁盘项目"。
 *
 * `delegate` 入参里没有 worker 字段（参数见本文件 `delegate.parameters`）。代码里
 * 设备执行体有两种表达，两种都不该过本机项目前置：
 *  1. `targetDevice` 明确点名另一台设备 —— 走本文件的远程分支，在 `return` 处就
 *     结束，天然到不了项目前置（注释「本机的项目前置不参与」）。"auto" 挑不出落回
 *     本机时不算设备活：那时是本机执行，仍要项目。
 *  2. chancellor 的雇员档 `CHANCELLOR_EMPLOYEE=phone`（chancellor `config.ts:9`
 *     的 `EMPLOYEE: WorkerKind`，`WorkerKind` 含 `"phone"`）——本机 chancellor 把活
 *     派给手机 worker，活去手机屏幕、不落本机磁盘（`plan.ts` 把 phone 单 writes
 *     置空、`review.ts` 按汇报验收）。这条**会**走到项目前置，正是被 `needs_project`
 *     硬拦的一条；本次豁免的就是它。
 *
 * 只判"执行体"，不改 `project` 本身的语义：设备活根本不进 `resolveDelegationProject`。
 */
export function isDeviceWorkerDelegation(
	args: { targetDevice?: string },
	env: NodeJS.ProcessEnv = process.env,
): boolean {
	const explicitDevice = (args.targetDevice ?? "").trim();
	if (explicitDevice && explicitDevice !== "auto") return true;
	return (env.CHANCELLOR_EMPLOYEE ?? "").trim().toLowerCase() === "phone";
}

// textToolResult / delegateResult / delegateFailedResult / delegateNeedsProject / writeToolResult / delegateJsonData（原 476–534）

/** 统一契约形态的工具输出（批 16 §一）：一行 JSON，只给新工具用。 */
function textToolResult<T>(result: ToolResult<T>) {
	return { output: [{ type: "text" as const, text: encodeToolResult(result) }] };
}

/**
 * `delegate` 的工具结果（2026-11-10 批 23b 五§八#1）：只包外层，人读 `message` 逐字不变。
 *
 * 业务分支的附加字段（`ticketId`、`needs_project` 的候选项目清单、幂等命中的原单号）
 * 放 `data`——模型靠它们决定下一步，塞进 `error` 就只剩一句话。真正的失败
 * （设备矩阵不可用 / 派单异常）走 `err`。
 */
function delegateResult(message: string, extra: Record<string, unknown> = {}) {
	return textToolResult(ok({ message, ...extra }));
}

/**
 * 派活没成（业务上没受理）的工具结果（2026-11-25 用户口径：成功还是失败要看得见）。
 *
 * JSON 形状照旧——模型要的 `projects` / `ticketId` 都还在 `data` 里；只在外层加
 * `isError: true`。聊天里的灰块据此画成失败（不再把"没派出去"画成一个绿勾），
 * 同类失败连击也按工具失败记账。真正受理成功的分支走 delegateResult，不加这个标记。
 */
function delegateFailedResult<T>(result: ToolResult<T>) {
	return { ...textToolResult(result), isError: true };
}

/** `needs_project` 的失败回话：候选项目清单原样保留，只在 message 开头说清"没派成"。 */
function delegateNeedsProject(gateText: string) {
	const data = delegateJsonData(gateText);
	const message = typeof data.message === "string" ? data.message : gateText;
	return delegateFailedResult(ok({ ...data, message: `派活失败：${message}` }));
}

/**
 * 写类工具的统一成功形状（2026-11-10 批 25 §一）：只包外层，`message` 逐字不变。
 * 与 `delegateResult` 同构；分开命名只是让调用点读得出"这是哪一类工具"。
 */
function writeToolResult(message: string, extra: Record<string, unknown> = {}) {
	return textToolResult(ok({ message, ...extra }));
}

/**
 * `needs_project` 这类分支迁移前就是一段 JSON（`{error, message, projects}`）。
 * "原样进 data" = 连字段名一起保留，只去掉内层的 `ok`（外层已经有 `ok: true`）。
 */
function delegateJsonData(raw: string): Record<string, unknown> {
	try {
		const parsed = JSON.parse(raw) as unknown;
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
			const data = { ...(parsed as Record<string, unknown>) };
			delete data.ok;
			return data;
		}
	} catch {
		// 不是 JSON（旧文案）→ 只当 message
	}
	return { message: raw };
}

// ── 对外导出面（C 批拆分后，各领域工厂 / tools.ts 从这里取）─────────────
export {
	senderOf,
	callerDomainOf,
	receiptsOf,
	envFlag,
	combineAbortSignals,
	textToolResult,
	writeToolResult,
	delegateResult,
	delegateFailedResult,
	delegateNeedsProject,
	delegateJsonData,
};
