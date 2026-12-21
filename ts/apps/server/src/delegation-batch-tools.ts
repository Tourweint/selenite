/**
 * delegate_batch：一次调用建多个**独立子会话**（2026-12-12 子智能体建设 二期 D）。
 *
 * 与 `delegate.tasks` 的边界（工具描述里必须写清）：
 * - `delegate.tasks` = 一张票内部拆步骤（票内 `seq / dependsOn`），只有一个 worker；
 * - `delegate_batch` = 建 1–5 个各自独立的子会话（各有一张票、一个执行器、一份汇报），
 *   子会话之间只通过 `dependsOn` 串行，不共享票内计划。
 *
 * 已拍板口径（2026-12-12）：
 * - 父 = 发起会话：不建合成父票、不设 `parentTicketId`；所有子票共享一次生成的 `groupId`，
 *   `originConversationId` 由 `startDelegation` 按调用方会话落盘；
 * - 上限 5（与 `delegate.tasks` 一致），超过必须拆两次调用；
 * - `children[].dependsOn` 是 **0 起数组索引**，只能依赖更小索引；旧 `delegate.tasks`
 *   的 `dependsOn` 是 **1 起 seq**，两套序号不要混用；
 * - 先全量校验（项目 / 上限 / 索引 / 环 / profile / 模型 / 权限 / isolation），再逐张建；
 *   中途失败返回已建 ticketId 与失败索引，**不静默回滚已建单**；依赖失败索引的子票不建，
 *   在响应里标 `blocked`（不挂在永远不会 done 的依赖上）；
 * - 幂等：`batchRequestId + index` 作为每个 child 的 `requestId`。同一 batch 重试返回原
 *   ticketId，不重复建单（沿用 `delegate` 的 receipts 口径）；
 * - 回滚：`DELEGATE_BATCH=false/0/off` → 工具不注册（已有票照跑）。
 *
 * 不引入 task 实体：建出来的就是多个普通子会话（票），组只是票面上的 `groupId` 关系。
 */

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";

import { Type } from "typebox";
import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import { MAX_TASKS_DEFAULT } from "@lifediary/chancellor/config";
import { validateTaskInput } from "@lifediary/chancellor/plan";
import { POOL_TOOL_NAMES } from "@lifediary/chancellor/work-task-profile";
import type {
	EmployeeProfile,
	PlannedTask,
	Ticket,
	TicketBudget,
	WorkerProfileSnapshot,
} from "@lifediary/chancellor/types";
import { flagEnabled } from "@lifediary/core/flags";
import { ok } from "@lifediary/tools";
import { isRoutineTurn } from "@lifediary/agent/unattended.ts";
import { recordWorkSettlement } from "@lifediary/agent/work-record.ts";
import { writeAgentMessageInConversation } from "@lifediary/agent/agent-message-write.ts";
import {
	resolveDelegationProject,
	type ProjectRef,
} from "@lifediary/agent/projects.ts";

import {
	appendDelegationProjectMemory,
	delegationProjectMemoryText,
} from "./delegation-project-memory.ts";
import {
	chancellorWorkRoot,
	emitDelegation,
	normalizeDelegationIsolation,
	type DelegationIsolation,
	type DelegationRuntime,
} from "./delegation-delegation-kickoff.ts";
import { planProfilePermission, startDelegation } from "./delegation-start-delegation.ts";
import { scheduleTaskTitle } from "./task-title.ts";
import { cycleIfCreate, defaultBudget } from "./orchestrate.ts";
import {
	agentProfileEnabled,
	readWorkerProfile,
	workerProfileSnapshot,
} from "./worker-profiles.ts";
import { selectWorkerModel } from "./worker-model-selection.ts";
import {
	executorForDelegation,
	executorRuntimeIssue,
	type CustomExecutorDef,
	type ExecutorKind,
} from "./executor-config.ts";
import { currentApprovalLevel, currentAuthority } from "./delegation-authority.ts";
import {
	delegationRunSource,
	priorityOfRunSource,
	runSourceEnabled,
} from "./run-source.ts";
import { requestFingerprint, type DelegationReceipts } from "./delegation-receipts.ts";
import type { DelegationToolDeps } from "./delegation-tools.ts";
import {
	callerDomainOf,
	combineAbortSignals,
	delegateFailedResult,
	delegateNeedsProject,
	delegateResult,
	envFlag,
	receiptsOf,
	senderOf,
} from "./tool-handler-common.ts";

/** 一次批量最多建几个子会话：与 `delegate.tasks` 的 1–5 上限一致（2026-12-12 拍板）。 */
export const DELEGATE_BATCH_MAX_CHILDREN = 5;

/** 缺省开；显式 false / 0 / off → 工具不注册（已有票照跑）。 */
export function delegateBatchEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	const raw = (env.DELEGATE_BATCH ?? "").trim().toLowerCase();
	return raw !== "false" && raw !== "0" && raw !== "off";
}

// ── 依赖索引校验（纯函数，单测直接喂）──────────────────────────

export interface BatchDependencyInput {
	dependsOn?: unknown;
}

export type BatchDependencyVerdict =
	| { ok: true; dependsOn: number[][] }
	| {
			ok: false;
			code: "invalid_depends_on" | "dependency_cycle";
			message: string;
			index?: number;
			cycle?: string[];
	  };

/**
 * 校验 `children[].dependsOn`：0 起数组索引、只依赖更小索引、无环。
 *
 * 环检测必须**先于**「只能更小」判定，才有真实的拒绝路径：调用方给了
 * `[{dependsOn:[1]},{dependsOn:[0]}]` 时 `cycleIfCreate` 能直接指出环；
 * 只是向前引用但不形成环（`[1]` 而 1 无依赖）再按索引规则拒绝。
 * 复用 `cycleIfCreate`（`orchestrate.ts`），不新写一套图算法。
 */
export function validateBatchDependencies(
	children: ReadonlyArray<BatchDependencyInput>,
): BatchDependencyVerdict {
	const count = children.length;
	const normalized: number[][] = [];
	const planned: Ticket[] = [];
	for (let index = 0; index < count; index += 1) {
		const raw = children[index]?.dependsOn;
		const deps: number[] = [];
		if (raw !== undefined && raw !== null) {
			if (!Array.isArray(raw)) {
				return {
					ok: false,
					code: "invalid_depends_on",
					index,
					message: `children[${index}].dependsOn 必须是索引数组`,
				};
			}
			for (const value of raw) {
				if (typeof value !== "number" || !Number.isInteger(value)) {
					return {
						ok: false,
						code: "invalid_depends_on",
						index,
						message: `children[${index}].dependsOn 只能写 0 起的整数索引（当前 ${String(value)}）`,
					};
				}
				if (value < 0 || value >= count) {
					return {
						ok: false,
						code: "invalid_depends_on",
						index,
						message: `children[${index}].dependsOn 越界：${value}（本次只有 ${count} 个子会话，索引 0–${count - 1}）`,
					};
				}
				if (!deps.includes(value)) deps.push(value);
			}
		}
		// 占位 id 只用于图判定；真正建票时再映射成 ticketId。
		const placeholderDeps = deps.map((dep) => `#${dep}`);
		const cycle = cycleIfCreate(planned, `#${index}`, placeholderDeps);
		if (cycle) {
			return {
				ok: false,
				code: "dependency_cycle",
				index,
				cycle,
				message: `children[${index}] 的依赖成环（${cycle.join(" → ")}），已拒绝建单`,
			};
		}
		normalized.push(deps);
		planned.push({ id: `#${index}`, dependsOn: placeholderDeps } as unknown as Ticket);
	}
	// 结构规则：只能依赖更小索引（DAG 的建单顺序因此天然成立）。
	for (let index = 0; index < count; index += 1) {
		for (const dep of normalized[index] ?? []) {
			if (dep >= index) {
				return {
					ok: false,
					code: "invalid_depends_on",
					index,
					message: `children[${index}].dependsOn 只能引用更小的索引（当前 ${dep}；0 起，且必须小于 ${index}）`,
				};
			}
		}
	}
	return { ok: true, dependsOn: normalized };
}

// ── 参数形状 ──────────────────────────────────────────────────

const reasoningSchema = Type.Union([
	Type.Literal("off"),
	Type.Literal("minimal"),
	Type.Literal("low"),
	Type.Literal("medium"),
	Type.Literal("high"),
	Type.Literal("xhigh"),
	Type.Literal("max"),
]);

const budgetSchema = Type.Object({
	maxTokens: Type.Optional(Type.Number()),
	maxMinutes: Type.Optional(Type.Number()),
	maxToolCalls: Type.Optional(Type.Number()),
	onExceed: Type.Optional(
		Type.Union([Type.Literal("pause"), Type.Literal("degrade"), Type.Literal("escalate")]),
	),
});

export interface BatchBudgetInput {
	maxTokens?: number;
	maxMinutes?: number;
	maxToolCalls?: number;
	onExceed?: "pause" | "degrade" | "escalate";
}

export interface BatchChildArgs {
	title: string;
	body: string;
	profile?: string;
	tools?: string[];
	model?: string;
	reasoning?: "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
	dependsOn?: number[];
	writes: string[];
	done_when: string;
	isolation?: "auto" | "worktree" | "direct";
	budget?: BatchBudgetInput;
}

export interface BatchArgs {
	project: string;
	batchRequestId?: string;
	group?: string;
	profile?: string;
	tools?: string[];
	model?: string;
	reasoning?: BatchChildArgs["reasoning"];
	budget?: BatchBudgetInput;
	children: BatchChildArgs[];
}

// ── 全量校验后的子会话 ────────────────────────────────────────

interface PreparedChild {
	index: number;
	title: string;
	body: string;
	writes: string[];
	doneWhen: string;
	dependsOn: number[];
	profile?: WorkerProfileSnapshot;
	executor: {
		employee: ExecutorKind;
		profile: EmployeeProfile;
		custom?: CustomExecutorDef;
	};
	isolation?: DelegationIsolation;
	budgetJson?: TicketBudget;
	task: PlannedTask;
	memoryText: string;
}

type PrepareResult =
	| { ok: true; project: ProjectRef; children: PreparedChild[] }
	| {
			ok: false;
			code: string;
			message: string;
			index?: number;
			candidates?: string[];
			needsProjectText?: string;
	  };

function childFailure(
	index: number,
	code: string,
	message: string,
	candidates?: string[],
): PrepareResult {
	return {
		ok: false,
		code,
		message: `children[${index}]：${message}`,
		index,
		...(candidates && candidates.length > 0 ? { candidates } : {}),
	};
}

function textOf(value: unknown): string {
	return typeof value === "string" ? value.trim() : "";
}

function normalizeToolSubset(
	raw: unknown,
): { ok: true; tools?: string[] } | { ok: false; message: string } {
	if (raw === undefined || raw === null) return { ok: true };
	if (!Array.isArray(raw)) return { ok: false, message: "tools 必须是工具名数组" };
	if (raw.some((item) => typeof item !== "string")) {
		return { ok: false, message: "tools 只能写工具名（字符串）" };
	}
	const wanted = raw.map((item) => (item as string).trim()).filter(Boolean);
	const known = new Set<string>(POOL_TOOL_NAMES);
	const unknown = [...new Set(wanted.filter((tool) => !known.has(tool)))];
	if (unknown.length > 0) {
		return {
			ok: false,
			message:
				`非法工具：${unknown.join("、")}（只允许 ${POOL_TOOL_NAMES.join(" / ")}；` +
				"delegate / delegate_batch 不能授予）",
		};
	}
	const selected = new Set(wanted);
	return { ok: true, tools: POOL_TOOL_NAMES.filter((tool) => selected.has(tool)) };
}

/** 只把显式给的合法字段取出来；坏值回落默认（与 `delegate` 的预算解析同口径）。 */
function budgetFields(raw: unknown): Partial<TicketBudget> {
	if (!raw || typeof raw !== "object") return {};
	const value = raw as Record<string, unknown>;
	const out: Partial<TicketBudget> = {};
	for (const key of ["maxTokens", "maxMinutes", "maxToolCalls"] as const) {
		const number = value[key];
		if (typeof number === "number" && Number.isFinite(number) && number > 0) {
			out[key] = Math.floor(number);
		}
	}
	if (value.onExceed === "pause" || value.onExceed === "degrade" || value.onExceed === "escalate") {
		out.onExceed = value.onExceed;
	}
	return out;
}

/** 批级预算为底，子项逐字段覆盖；两边都没写 = 不落 budget（走 chancellor 默认）。 */
function mergeBudget(batchRaw: unknown, childRaw: unknown): TicketBudget | undefined {
	const merged = { ...budgetFields(batchRaw), ...budgetFields(childRaw) };
	if (Object.keys(merged).length === 0) return undefined;
	return { ...defaultBudget(), ...merged };
}

/**
 * 全量校验：任何一项不合法都在**建第一张票之前**返回，避免"建了一半才发现参数错"。
 * 返回的每个 child 都已解析好 profile / 工具子集 / 模型 / 推理档 / 权限 / 预算 / 任务。
 */
function prepareBatch(args: BatchArgs, deps: DelegationToolDeps): PrepareResult {
	const rawChildren = Array.isArray(args.children) ? args.children : [];
	if (rawChildren.length < 1 || rawChildren.length > DELEGATE_BATCH_MAX_CHILDREN) {
		return {
			ok: false,
			code: "invalid_batch",
			message:
				`children 数量是 ${rawChildren.length}，必须在 1–${DELEGATE_BATCH_MAX_CHILDREN} 之间；` +
				`超过 ${DELEGATE_BATCH_MAX_CHILDREN} 个请拆成两次 delegate_batch 调用（dependsOn 只认本次索引）。`,
		};
	}

	const projectArg = textOf(args.project);
	if (!projectArg) {
		return { ok: false, code: "invalid_batch", message: "project 不能为空" };
	}
	const gate = resolveDelegationProject(projectArg, deps.projects ?? null);
	if (!gate.ok) {
		return {
			ok: false,
			code: "needs_project",
			message: gate.text,
			needsProjectText: gate.text,
		};
	}
	const project = gate.project;

	const dependencies = validateBatchDependencies(rawChildren);
	if (!dependencies.ok) {
		return {
			ok: false,
			code: dependencies.code,
			message: dependencies.message,
			...(dependencies.index !== undefined ? { index: dependencies.index } : {}),
		};
	}

	const plannedBase = executorForDelegation(process.env, {});
	const executorIssue = executorRuntimeIssue(plannedBase.employee);
	if (executorIssue) {
		return { ok: false, code: "executor_disabled", message: executorIssue };
	}

	const batchTools = normalizeToolSubset(args.tools);
	if (!batchTools.ok) {
		return { ok: false, code: "invalid_tools", message: batchTools.message };
	}

	const profileOn = agentProfileEnabled();
	const profileCache = new Map<string, WorkerProfileSnapshot>();
	const children: PreparedChild[] = [];

	for (let index = 0; index < rawChildren.length; index += 1) {
		const raw = rawChildren[index];
		if (!raw || typeof raw !== "object") {
			return childFailure(index, "invalid_batch", "必须是对象");
		}
		const child = raw as BatchChildArgs;
		const title = textOf(child.title);
		const body = textOf(child.body);
		const doneWhen = textOf(child.done_when);
		if (!title) return childFailure(index, "invalid_batch", "title 不能为空");
		if (!body) return childFailure(index, "invalid_batch", "body 不能为空");
		if (!doneWhen) return childFailure(index, "invalid_batch", "done_when 不能为空");
		if (!Array.isArray(child.writes)) {
			return childFailure(index, "invalid_batch", "writes 必须是数组（只读任务给 []）");
		}

		const isolationCheck = normalizeDelegationIsolation(child.isolation);
		if (!isolationCheck.ok) {
			return childFailure(index, "invalid_isolation", isolationCheck.message);
		}

		// profile：子项优先，缺省沿用批级；AGENT_PROFILE=false 时整段忽略（日志留痕）。
		const wantedProfile = textOf(child.profile) || textOf(args.profile);
		let profile: WorkerProfileSnapshot | undefined;
		if (wantedProfile) {
			if (!profileOn) {
				console.log(
					`[delegate_batch] AGENT_PROFILE=false，忽略 children[${index}] 的 profile「${wantedProfile}」`,
				);
			} else {
				const key = wantedProfile.toLowerCase();
				const cached = profileCache.get(key);
				if (cached) {
					profile = cached;
				} else {
					const found = readWorkerProfile(wantedProfile);
					if (!found.ok) {
						return childFailure(
							index,
							found.code,
							found.message,
							found.candidates,
						);
					}
					profile = workerProfileSnapshot(found.profile);
					profileCache.set(key, profile);
				}
			}
		}

		// 按单工具子集：只能从 7 件里减；与 profile 同时给时取交集（只减不加）。
		const rawTools =
			child.tools === undefined || child.tools === null ? batchTools.tools : child.tools;
		const toolsCheck = normalizeToolSubset(rawTools);
		if (!toolsCheck.ok) {
			return childFailure(index, "invalid_tools", toolsCheck.message);
		}
		if (toolsCheck.tools !== undefined) {
			if (profile) {
				const allowed = new Set(toolsCheck.tools);
				profile = { ...profile, tools: profile.tools.filter((tool) => allowed.has(tool)) };
			} else {
				profile = {
					name: "inline",
					description: "按单工具子集（未使用命名配置）",
					persona: "",
					tools: toolsCheck.tools,
				};
			}
		}

		const provisionalTask = {
			title,
			// slug 只认小写字母 / 数字 / 连字符；子项标题可能是中文，用稳定序号。
			slug: `child-${index + 1}`,
			instruction: body,
			done_when: doneWhen,
			writes: child.writes,
		};
		let task: PlannedTask;
		try {
			// 与 delegate 的 tasks 同一份校验：writes 必须是项目内相对路径。
			task = validateTaskInput([provisionalTask], MAX_TASKS_DEFAULT).tasks[0]!;
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			return childFailure(index, "invalid_batch", message);
		}

		// 2026-12-12 三运行时对齐：收窄表达不了就在建单前拒绝（ACP 没有工具白名单 /
		// 预设权限档；CLI 没有对应档）。与 delegate / 直派任务的判定同一条。
		const permissionPlan = planProfilePermission({
			...(profile ? { profile } : {}),
			kind: plannedBase.employee,
			...(plannedBase.custom ? { custom: plannedBase.custom } : {}),
			...(plannedBase.profile.permission
				? { executorPermission: plannedBase.profile.permission }
				: {}),
		});
		if (!permissionPlan.ok) {
			return childFailure(index, permissionPlan.code, permissionPlan.message);
		}

		// 优先级：显式（子项 > 批级）> profile > 执行器干活模型 > 默认。
		const explicitModel = textOf(child.model) || textOf(args.model);
		const explicitReasoning = child.reasoning ?? args.reasoning;
		const selected = selectWorkerModel({
			executorKind: plannedBase.employee,
			...(plannedBase.custom ? { custom: plannedBase.custom } : {}),
			...(plannedBase.profile.model !== undefined
				? { workModel: plannedBase.profile.model }
				: {}),
			...(plannedBase.profile.providerId
				? { workProviderId: plannedBase.profile.providerId }
				: {}),
			...(profile?.model ? { profileModel: profile.model } : {}),
			...(profile?.providerId ? { profileProviderId: profile.providerId } : {}),
			...(profile?.reasoning ? { profileReasoning: profile.reasoning } : {}),
			...(explicitModel ? { explicitModel } : {}),
			...(explicitReasoning ? { explicitReasoning } : {}),
		});
		if (!selected.ok) {
			return childFailure(index, selected.code, selected.message, selected.candidates);
		}
		const pick = selected.selection;
		const nextProfile: EmployeeProfile = {
			...plannedBase.profile,
			...(pick.model ? { model: pick.model } : {}),
			...(pick.providerId ? { providerId: pick.providerId } : {}),
			...(pick.reasoning ? { reasoning: pick.reasoning } : {}),
		};
		// route=null：换了模型但该模型没有可用 key，必须清掉旧路由，不能指到旧供应商。
		if (pick.route === null) delete nextProfile.modelRoute;
		else if (pick.route) nextProfile.modelRoute = pick.route;

		// 项目记忆只拼进交给 chancellor 的正文，不参与幂等指纹。
		const memoryText = delegationProjectMemoryText(deps.memory, project, body);

		children.push({
			index,
			title,
			body,
			writes: [...task.writes],
			doneWhen,
			dependsOn: dependencies.dependsOn[index] ?? [],
			...(profile ? { profile } : {}),
			executor: {
				employee: plannedBase.employee,
				profile: nextProfile,
				...(plannedBase.custom ? { custom: plannedBase.custom } : {}),
			},
			...(isolationCheck.isolation ? { isolation: isolationCheck.isolation } : {}),
			budgetJson: mergeBudget(args.budget, child.budget),
			task: {
				...task,
				instruction: appendDelegationProjectMemory(task.instruction, memoryText),
			},
			memoryText,
		});
	}

	return { ok: true, project, children };
}

// ── 建单 ──────────────────────────────────────────────────────

function ticketGroupOf(workRoot: string, ticketId: string): string | undefined {
	try {
		const raw = readFileSync(path.join(workRoot, ticketId, "ticket.json"), "utf8");
		const parsed = JSON.parse(raw) as { groupId?: unknown };
		const group = typeof parsed.groupId === "string" ? parsed.groupId.trim() : "";
		return group || undefined;
	} catch {
		return undefined;
	}
}

/** 重试时沿用原组：任一已受理子票的票面 groupId 就是这一批的组号。 */
function recoverGroup(
	receipts: DelegationReceipts,
	workRoot: string,
	requestIdOf: (index: number) => string,
	count: number,
): string | undefined {
	for (let index = 0; index < count; index += 1) {
		const receipt = receipts.lookup(requestIdOf(index));
		const ticketId = receipt?.ticketId?.trim();
		if (!ticketId) continue;
		const group = ticketGroupOf(workRoot, ticketId);
		if (group) return group;
	}
	return undefined;
}

export function createDelegateBatchTool(deps: DelegationToolDeps): ToolRegistration {
	const { lastProjectByConversation, run } = deps;

	return defineTool({
		name: "delegate_batch",
		description:
			"一次建 1–5 个**独立子会话**（每个子会话一张票、一个执行器、一份汇报），共享一个组号，可用 dependsOn 串成 DAG。" +
			"**与 `delegate.tasks` 的区别必须先分清**：`delegate.tasks` 是**一张票内部拆步骤**（票内 seq/dependsOn，只有一个 worker）；" +
			"要把活分给多个子代理并行 / 串行协作，才用 `delegate_batch`。" +
			"父 = 本会话：不建合成父票、不设 parentTicketId；子会话的汇报都回到本会话。" +
			"**先全量校验参数、再逐张建单**；部分失败会返回已建 ticketId 与失败 / 阻塞索引，已建单不回滚。" +
			"**重试必须带同一个 `batchRequestId`**（可选再带原 `group`）：同索引返回原 ticketId，不重复建单。" +
			"children 里只写目标 / 验收 / 写集 / 依赖，**不要写 tasks/steps**——子会话自己 `write_plan` 维护执行清单。" +
			"多张子会话并行改同一项目时给 `isolation:\"worktree\"`；只读查证可用 `direct`。" +
			"`profile` / `model` / `reasoning` 只对新单生效；未知配置或表达不了的收窄会明确报错，不静默回落。" +
			"首次使用前可调 skill({name:\"delegate\"}) 读「批量建子会话」一节。",
		parameters: Type.Object({
			project: Type.String({
				description: "已登记的项目名或 id；批量建单必须带（手机 / 设备活不走本工具）。",
			}),
			batchRequestId: Type.Optional(
				Type.String({
					description:
						"幂等键。同一次批量在重试 / 重启后要用同一个 id；工具按 `batchRequestId + 索引` 返回原 ticketId，" +
						"不重复建单。不填 = 服务端每次生成新批号，重试会重复建。",
				}),
			),
			group: Type.Optional(
				Type.String({
					description:
						"组号（同一次批量共享）。不填 = 生成 uuid；补批时可传已有组号把新子会话并入同一组。" +
						"重试时若已受理子票带有原组号，会自动沿用；显式给的组号与它不一致会拒绝。",
				}),
			),
			profile: Type.Optional(
				Type.String({
					description:
						"命名工人配置名（`.data/worker-profiles/<name>.md`），作为所有 child 的默认；child.profile 覆盖。" +
						"只对新单生效；未知配置返回 unknown_profile + 候选，不静默回落。",
				}),
			),
			tools: Type.Optional(
				Type.Array(Type.String(), {
					description:
						"所有 child 的默认工具子集（7 件白名单：read/write/edit/bash/write_plan/escalate/reply）。" +
						"只减不加：与 profile 同时给时取交集；child.tools 覆盖本项。",
				}),
			),
			model: Type.Optional(
				Type.String({
					description:
						"所有 child 的默认模型（覆盖 profile 与执行器干活模型）；child.model 覆盖。" +
						"pool / host 会按本机已配置模型清单校验；只对新单生效。",
				}),
			),
			reasoning: Type.Optional(
				Type.Union(
					[
						Type.Literal("off"),
						Type.Literal("minimal"),
						Type.Literal("low"),
						Type.Literal("medium"),
						Type.Literal("high"),
						Type.Literal("xhigh"),
						Type.Literal("max"),
					],
					{
						description:
							"所有 child 的默认思考档（覆盖 profile；child.reasoning 覆盖）。" +
							"只对能表达的 runtime（pool / host）生效，外部 CLI 会明确拒绝。",
					},
				),
			),
			budget: Type.Optional(budgetSchema),
			children: Type.Array(
				Type.Object({
					title: Type.String({ description: "子会话标题，一句话" }),
					body: Type.String({
						description:
							"这个子会话要做的事（目标 / 边界 / 必要背景）。不要写逐步清单；子会话自己 write_plan。" +
							"写文件用项目内相对路径。",
					}),
					profile: Type.Optional(Type.String({ description: "覆盖批级 profile" })),
					tools: Type.Optional(
						Type.Array(Type.String(), {
							description: "覆盖批级 tools（只减不加；只允许 7 件白名单）",
						}),
					),
					model: Type.Optional(Type.String({ description: "覆盖批级 model" })),
					reasoning: Type.Optional(reasoningSchema),
					dependsOn: Type.Optional(
						Type.Array(Type.Number(), {
							description:
								"依赖的兄弟索引（0 起，只能依赖更小索引）；全部 done 前这个子会话不启动。" +
								"注意与 delegate.tasks 的 1 起 seq 不是同一套序号。",
						}),
					),
					writes: Type.Array(Type.String(), {
						description: "这个子会话会写的项目内相对路径；只读任务给空数组 []",
					}),
					done_when: Type.String({ description: "可机械验证的完成标准" }),
					isolation: Type.Optional(
						Type.Union(
							[Type.Literal("auto"), Type.Literal("worktree"), Type.Literal("direct")],
							{
								description:
									"隔离方式：auto=跟随全局默认；worktree=在副本里改（并行改同一项目建议用）；" +
									"direct=直接在项目目录干。不填 = auto。",
							},
						),
					),
					budget: Type.Optional(budgetSchema),
				}),
				{
					minItems: 1,
					maxItems: DELEGATE_BATCH_MAX_CHILDREN,
					description:
						`子会话列表（1–${DELEGATE_BATCH_MAX_CHILDREN} 个）。` +
						"每个 child 都是独立会话，不是一张票里的多个步骤；dependsOn 只认本次数组索引。",
				},
			),
		}),
		execute: async (args, api, context) => {
			const conversationId = Number(api.conversationId);
			// 批量建树建立在编排内核上：依赖释放 / 双闸 / 唤醒都由 ORCHESTRATION_ENABLED 管。
			// 关着时明确拒绝，不静默把 dependsOn 当没写（否则子票永远不启动）。
			if (!flagEnabled("ORCHESTRATION_ENABLED")) {
				return delegateFailedResult(
					ok({
						error: "orchestration_disabled",
						message:
							"派活失败：多智能体编排未开启（ORCHESTRATION_ENABLED=false），delegate_batch 需要依赖 / 双闸 / 唤醒内核。",
					}),
				);
			}

			const prepared = prepareBatch(args as BatchArgs, deps);
			if (!prepared.ok) {
				if (prepared.code === "needs_project" && prepared.needsProjectText) {
					return delegateNeedsProject(prepared.needsProjectText);
				}
				return delegateFailedResult(
					ok({
						error: prepared.code,
						message: `派活失败：${prepared.message}`,
						...(prepared.index !== undefined ? { index: prepared.index } : {}),
						...(prepared.candidates && prepared.candidates.length > 0
							? { candidates: prepared.candidates }
							: {}),
					}),
				);
			}

			const { project, children } = prepared;
			const workRoot = chancellorWorkRoot();
			const receipts = receiptsOf(deps);
			const batchId = textOf(args.batchRequestId) || randomUUID();
			const requestIdOf = (index: number): string => `batch:${batchId}:${index}`;

			const explicitGroup = textOf(args.group);
			const recoveredGroup = recoverGroup(receipts, workRoot, requestIdOf, children.length);
			if (explicitGroup && recoveredGroup && explicitGroup !== recoveredGroup) {
				return delegateFailedResult(
					ok({
						error: "group_mismatch",
						message:
							`派活失败：group「${explicitGroup}」与这批已受理子会话的组「${recoveredGroup}」不一致；` +
							"重试请沿用原组，或不传 group（工具会从已受理子票的票面恢复）。",
					}),
				);
			}
			const groupId = explicitGroup || recoveredGroup || randomUUID();

			const domain = callerDomainOf(conversationId)?.trim() ?? "";
			const runSource = delegationRunSource({
				device: false,
				routineTurn: isRoutineTurn(conversationId),
			});
			const priority = priorityOfRunSource(runSource);
			const asyncMode = envFlag("DELEGATION_ASYNC", true);
			// 批量始终后台跑：DELEGATION_ASYNC=false 只影响是否把本轮 abortSignal 挂到子票上，
			// 不把工具变成同步等待（那会让 5 个子会话串行跑完才返回）。
			const autoReport = envFlag("DELEGATION_AUTO_REPORT", true);
			const sender = senderOf(conversationId) ?? undefined;

			const runtime: DelegationRuntime = {
				run: (request, options) =>
					run(
						{ ...request, workRoot },
						{
							...options,
							signal: combineAbortSignals(
								options.signal,
								asyncMode ? undefined : context.abortSignal,
							),
						},
					),
				emit: emitDelegation,
				...(deps.reportDelegation ? { report: deps.reportDelegation } : {}),
				autoReport,
				...(deps.hasActiveEscalation
					? { hasActiveEscalation: deps.hasActiveEscalation }
					: {}),
				writeMessage: (input) =>
					writeAgentMessageInConversation(input.conversationId, {
						agent: input.agent,
						direction: input.direction,
					}),
				isCanceled: (id) => receipts.isCanceled?.(id) ?? false,
				recordWork: recordWorkSettlement,
				// 批量派出去的每张新单也自动生成任务标题（2026-12-17）。
				generateTitle: scheduleTaskTitle,
				authorityAtAccept: (id) =>
					receipts.lookupByTicket(id)?.authority?.level ?? null,
				approvalLevelNow: () => currentApprovalLevel(),
				log: (line) => console.warn(line),
			};

			type Created = {
				index: number;
				ticketId: string;
				messageId?: string;
				status: "created" | "reused";
				/** 同一 requestId 但本次内容与首次受理不同：仍返回原单，但要说出来。 */
				contentChanged?: boolean;
			};
			type Failed = {
				index: number;
				status: "failed";
				error: string;
				ticketId?: string;
				message: string;
			};
			type Blocked = {
				index: number;
				status: "blocked";
				dependsOn: number[];
				reason: "dependency_failed";
				message: string;
			};

			const byIndex: Array<Created | null> = Array.from(
				{ length: children.length },
				() => null,
			);
			const failed: Failed[] = [];
			const blocked: Blocked[] = [];
			const failedIndexes = new Set<number>();
			const blockedIndexes = new Set<number>();

			// 回执库异常不该把「已建单」也说成失败：簿记失败只告警，不改变建单事实。
			// 日志不带 requestId / 正文（可能来自模型输入），只留枚举与错误类。
			const acceptReceipt = (requestId: string, ticketId: string): void => {
				try {
					receipts.accept(requestId, ticketId, conversationId);
				} catch (error) {
					console.warn(
						`[delegate_batch] 回执落库失败（不改变建单事实）: ${
							error instanceof Error ? error.message : String(error)
						}`.slice(0, 200),
					);
				}
			};
			const failReceipt = (requestId: string): void => {
				try {
					receipts.markFailed(requestId);
				} catch (error) {
					console.warn(
						`[delegate_batch] 回执置失败失败: ${
							error instanceof Error ? error.message : String(error)
						}`.slice(0, 200),
					);
				}
			};

			for (const child of children) {
				const index = child.index;
				// 依赖失败 / 阻塞的子项不建票：建了也会挂在一个永远不会 done 的依赖上。
				const blockers = child.dependsOn.filter(
					(dep) => failedIndexes.has(dep) || blockedIndexes.has(dep),
				);
				if (blockers.length > 0) {
					blocked.push({
						index,
						status: "blocked",
						dependsOn: blockers,
						reason: "dependency_failed",
						message: `依赖的 ${blockers.map((dep) => `#${dep}`).join("、")} 没有建成，本子会话未建（避免挂在永远不会 done 的依赖上）。`,
					});
					blockedIndexes.add(index);
					continue;
				}
				const dependsOn = child.dependsOn
					.map((dep) => byIndex[dep]?.ticketId)
					.filter((id): id is string => Boolean(id));
				if (dependsOn.length !== child.dependsOn.length) {
					// 防御：正常流程不会到这里（只允许依赖更小索引，前面都已处理过）。
					blocked.push({
						index,
						status: "blocked",
						dependsOn: child.dependsOn,
						reason: "dependency_failed",
						message: "依赖的子会话没有可用的 ticketId，本子会话未建。",
					});
					blockedIndexes.add(index);
					continue;
				}

				const requestId = requestIdOf(index);
				const fingerprint = requestFingerprint({
					conversationId,
					batchRequestId: batchId,
					index,
					title: child.title,
					body: child.body,
					done_when: child.doneWhen,
					writes: child.writes,
					dependsOn: child.dependsOn,
					profile: child.profile?.name ?? "",
					tools: child.profile?.tools ?? [],
					model: child.executor.profile.model ?? "",
					reasoning: child.executor.profile.reasoning ?? "",
					isolation: child.isolation ?? "auto",
					projectId: project.id,
				});
				const begun = (() => {
					try {
						return receipts.begin(requestId, fingerprint, {
							explicit: true,
							workRoot,
							authority: currentAuthority(),
							...(runSourceEnabled() ? { runSource } : {}),
						});
					} catch (error) {
						console.warn(
							`[delegate_batch] 回执读取失败 index=${index}: ${
								error instanceof Error ? error.message : String(error)
							}`.slice(0, 200),
						);
						return null;
					}
				})();
				if (!begun) {
					failed.push({
						index,
						status: "failed",
						error: "receipt_failed",
						message: "建单簿记失败，本子会话未建；已建的其他子会话不受影响。",
					});
					failedIndexes.add(index);
					continue;
				}

				if (begun.kind === "uncertain") {
					failed.push({
						index,
						status: "failed",
						error: "uncertain",
						...(begun.receipt?.ticketId
							? { ticketId: begun.receipt.ticketId }
							: {}),
						message:
							"建单结果未知（受理过程中断过），不自动重派；依赖它的子项已阻塞。先确认原单是否在跑。",
					});
					failedIndexes.add(index);
					continue;
				}

				if (begun.kind === "existing" || begun.kind === "conflict") {
					const existing = begun.receipt?.ticketId?.trim() ?? "";
					if (!existing) {
						failed.push({
							index,
							status: "failed",
							error: "uncertain",
							message:
								"这张子会话还在受理中（还没拿到单号），不重复建；依赖它的子项已阻塞。",
						});
						failedIndexes.add(index);
						continue;
					}
					byIndex[index] = {
						index,
						ticketId: existing,
						status: "reused",
						...(begun.kind === "conflict" ? { contentChanged: true } : {}),
					};
					continue;
				}

				// kind === "new"：真正建一张子票。
				try {
					const launched = startDelegation(
						{
							conversationId,
							domain,
							requirement: appendDelegationProjectMemory(
								`${child.title}\n\n${child.body}`,
								child.memoryText,
							),
							body: child.body,
							...(sender ? { sender } : {}),
							priority,
							executor: child.executor,
							project,
							...(child.profile ? { workerProfile: child.profile } : {}),
							tasks: [child.task],
							requestId,
							...(child.isolation ? { isolation: child.isolation } : {}),
							groupId,
							...(dependsOn.length > 0 ? { dependsOn } : {}),
							...(child.budgetJson ? { budgetJson: child.budgetJson } : {}),
						},
						runtime,
					);
					if (!launched.ticketId) {
						// 正常链路 chancellor 在第一个 await 之前同步发单号；拿不到就无法建立
						// 依赖映射。按失败处理，但保留回执（后续 outcome 若带回单号会补 accept）。
						failReceipt(requestId);
						failed.push({
							index,
							status: "failed",
							error: "ticket_id_missing",
							message:
								"建单没有同步拿到单号，无法建立依赖关系；已按失败处理，重试请带同一个 batchRequestId。",
						});
						failedIndexes.add(index);
						void launched.outcome
							.then((result) => {
								if (result.ticketId) acceptReceipt(requestId, result.ticketId);
							})
							.catch(() => failReceipt(requestId));
						continue;
					}
					acceptReceipt(requestId, launched.ticketId);
					byIndex[index] = {
						index,
						ticketId: launched.ticketId,
						status: "created",
						...(launched.messageId ? { messageId: launched.messageId } : {}),
					};
					void launched.outcome
						.then((result) => {
							if (result.ticketId) acceptReceipt(requestId, result.ticketId);
						})
						.catch(() => failReceipt(requestId));
				} catch (error) {
					const detail = error instanceof Error ? error.message : String(error);
					// 原始错误只进服务端日志（可能带上游地址）；工具结果用固定文案。
					console.warn(
						`[delegate_batch] 建单失败 index=${index}: ${detail.slice(0, 200)}`,
					);
					failReceipt(requestId);
					failed.push({
						index,
						status: "failed",
						error: "dispatch_failed",
						message: "建单失败，请稍后再试；依赖它的子项已阻塞。",
					});
					failedIndexes.add(index);
				}
			}

			const tickets = byIndex.filter((entry): entry is Created => entry !== null);
			if (tickets.length > 0) lastProjectByConversation.set(conversationId, project);
			const allOk = failed.length === 0 && blocked.length === 0;
			const reused = tickets.filter((entry) => entry.status === "reused").length;
			const created = tickets.length - reused;
			const counts = `新建 ${created}、沿用 ${reused}`;
			const lines = [
				allOk
					? `派活成功：本批 ${tickets.length} 个子会话（${counts}，组 ${groupId}）。`
					: `派活未全部成功：本批 ${tickets.length}/${children.length} 个子会话（${counts}，组 ${groupId}）。`,
			];
			for (const entry of tickets) {
				lines.push(
					`- #${entry.index} ${entry.ticketId}` +
						(entry.status === "reused" ? "（沿用原单）" : "") +
						(entry.contentChanged
							? "（本次内容与该请求号首次受理时不同，未重建）"
							: "") +
						(entry.messageId ? `（消息 ${entry.messageId}）` : ""),
				);
			}
			for (const entry of failed) {
				lines.push(
					`- #${entry.index} 建单失败：${entry.message}${entry.ticketId ? `（${entry.ticketId}）` : ""}`,
				);
			}
			for (const entry of blocked) {
				lines.push(`- #${entry.index} 未建：${entry.message}`);
			}
			lines.push(
				allOk
					? "子会话在后台执行，汇报会回到本会话；不要等、不要重复派、不要轮询。"
					: "已建的单不会回滚；重试请带同一个 batchRequestId（工具按索引返回原单）。",
			);
			const message = lines.join("\n");
			const data = {
				groupId,
				batchRequestId: batchId,
				tickets,
				failed,
				blocked,
			};
			return allOk
				? delegateResult(message, data)
				: delegateFailedResult(
						ok({
							error: "partial_failure",
							message,
							...data,
						}),
					);
		},
	});
}

