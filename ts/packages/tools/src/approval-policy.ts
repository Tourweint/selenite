/**
 * 审批判定（2026-11-04 批次二，A1）。
 *
 * 单独成模块的理由同 reliability.ts：agent.ts 模块加载即建 memoryEngine / skillStore，
 * 单测 import 它会有副作用。这里只做"给定策略与工具名 → 拦 / 问 / 放"的纯判断。
 *
 * **独立轴**：三档（access）是能力边界，审批档是确认策略，两者可以同时成立。
 * 同时成立时**拦优先**——只读模式下问都不用问，直接拒。
 *
 * 2026-11-08 扫尾批 10-C：确认轴从布尔 `confirmWrites` 升级为三档
 * （`ask-all` / `ask-critical` / `none`）；旧布尔在 policy 层做兼容映射。
 *
 * ── 审批档的「作用半径」（2026-11-10 批 16 §三；只写清口径，不改机制）──
 *
 * 同一个词「审批」按**谁能改、多久生效**分三类，混着理解会得出错误结论：
 *   - **即时生效**：API 引擎（本文件的 `needsApproval` + `agent/policy.ts` 的 `policy`）。
 *     `AGENT_APPROVAL_*` 环境变量或界面开关改完，**下一次工具调用（下一轮）**就按新档判，
 *     不重启、不重建会话；已经在跑的那一轮里已经判过的调用不回改。
 *   - **turn 锁定**：自带模式的引擎（qoder / codebuddy 这类 CLI，启动参数里的
 *     `--permission-mode` / `--yolo` 在**起子进程时写死**）。一个 turn（一单）内不变；
 *     要换档只能重开一单，宿主侧档位对它们不生效——它自己就是审批方。
 *   - **代答型**：`ask_user` 的答复与审批 pending 的答复。**立即生效、只作用于这一次调用**：
 *     批准是一次性放行（工具 + 参数指纹核销一次），问题答复是交回原单的一次输入；
 *     都不构成"以后都放行"的授权。
 *
 * 三类的共同点：都**不提升能力边界**——`readOnlyBlockReason()` 的 block 永远优先，
 * 谁答都一样。
 */

import { TOOL_CAPABILITIES, capabilityOf, type ToolCapability } from "./tool-capability.ts";

/**
 * 会写文件 / 起进程 / 派活的工具。新工具必须加进来，否则 `AGENT_TOOL_POLICY=read-only` 就是个谎。
 * `delegate` 本身不写文件，但它会起 worker 去写；`propose_project` 只写 proposal 行，
 * 但会引出"建目录/登记项目"，与 delegate 同档。
 *
 * 2026-11-10 批 21：**审批判定改读能力声明**（`tool-capability.ts` 的 `destructive` /
 * `needsApproval`），本集合只剩 `readOnlyBlockReason()` 这个能力边界在用。
 * 之所以不一起搬走：`AGENT_TOOL_POLICY=read-only` 的"谁能写盘"是与审批正交的另一条轴
 * （见文件头），改它等于改能力边界，不属本批"零行为变更"。两边的一致性由
 * `tool-capability.test.ts` 双向断言钉住。
 */
// partner_skill_write（2026-11-05 批次B B2）：写执事的技能文件——写盘即进闸门，这是硬约束。
// partner_manage（批次D D3）：建 / 停执事 = "授予常驻指令 / 新建任务"类，
// 会改角色与 chancellor 领域目录，同样进 WRITE_TOOLS（D14 备忘兑现）。
// group_manage（2026-11-07 群组入口统一）：总管建群 = 新建常驻多成员会话，
// 与 partner_manage 同档（会改"谁跟谁在一起"的关系，不是只读）。
// routine_manage（2026-11-08 刀二 E4）：执事给自己建 / 停 / 删例行规则 = 新建常驻
// 自主轮，同样进闸门；`ROUTINE_SELF_SERVICE=false` 时整个工具不上架（一行回滚）。
// partner_self_session（2026-11-30）：执事给自己开一条 side 会话线 = 新建会话行 + 链接行，
// 与 group_manage / partner_skill_write 同类状态变更，只读档同样拦；
// `PARTNER_SELF_SESSION_ENABLED=false` 时整个工具不上架（一行回滚）。
export const WRITE_TOOLS = new Set([
	"write",
	"edit",
	"bash",
	"powershell",
	"delegate",
	"delegate_batch",
	"propose_project",
	"partner_skill_write",
	"partner_manage",
	"group_manage",
	"routine_manage",
	"partner_self_session",
	// 2026-12-01 系统工具面扩展：人设写 / 记忆删改 / 任务控制 / 后台任务 kill。
	"persona_edit",
	"user_profile_write",
	"memory_delete",
	"memory_supersede",
	"task_control",
	"bgjob_kill",
	// 2026-12-05 执行器与 MCP 管理：新增可执行命令定义 / 外部连接 / 本机子进程。
	"executor_add",
	"executor_remove",
	"mcp_add",
	"mcp_remove",
	"mcp_test",
]);

export interface ApprovalPolicy {
	/** 审批档：全问 / 只问高危 / 全不问 */
	approvalLevel: ApprovalLevel;
}

/**
 * 这个工具是否按"不可撤销写"对待（2026-11-30 本地 MCP）。
 *
 * 静态工具仍由 `WRITE_TOOLS` 兜底；MCP 工具的 `destructive` 只存在于运行时覆盖层，
 * 不在 `WRITE_TOOLS` 里（`WRITE_TOOLS` 刻意不扩，静态表的双向等值断言才不会漂）。
 * **未登记的 `mcp__` 名字按写类兜底**：覆盖层意外缺失时宁可多拦，不能与审批侧
 * "未登记 = destructive + critical" 出现口径差。
 * 只读档 / 在工作区内修改档都读这一条，保证"能力边界"与"审批"看到同一份事实。
 */
export function isDestructiveTool(name: string): boolean {
	if (WRITE_TOOLS.has(name)) return true;
	const capability = capabilityOf(name);
	if (capability) return capability.destructive === true;
	// fail-closed：带 mcp__ 前缀却没在运行时覆盖层登记（覆盖层意外缺失 / 装配中途），
	// 一律按写类拦。审批侧对未登记工具本来就是 destructive + critical 兜底，
	// 能力边界与审批必须同一口径——宁可多拦一次，也不能让只读档放行。
	return name.startsWith("mcp__");
}

/** 审批三档（2026-11-08 扫尾批 10-C，用户拍板） */
export type ApprovalLevel = "ask-all" | "ask-critical" | "none";

/**
 * `ask-critical` 的缺省高危清单：会起执行 / 烧 token 的动作。
 *
 * 文件 write / edit 这类常规写**不在**清单里——"只问重要的"就是让它们自动放行。
 * `send_to_agent` 不在 `WRITE_TOOLS`（它不写文件），但它会起一轮对方模型调用，
 * 同样属于"会花钱"的一类，所以单列进来。
 * `routine_manage`（2026-11-08 刀二 E4）：让模型在后台自主跑轮的事，与
 * `partner_manage` **同档高危**——第一次要人点头。
 */
export const DEFAULT_CRITICAL_TOOLS = [
	"bash",
	"powershell",
	"delegate",
	"delegate_batch",
	"partner_manage",
	"send_to_agent",
	"routine_manage",
	// 2026-12-01 系统工具面扩展：写人设 / 删改记忆 / 控制任务 / 杀后台 / 立即跑提醒 / 压缩上下文。
	"persona_edit",
	"user_profile_write",
	"memory_delete",
	"memory_supersede",
	"task_control",
	"bgjob_kill",
	"reminder_run_now",
	"context_compact",
	// 2026-12-05 执行器与 MCP 管理：改派活设置 / 新增外部连接，与 bash 同档。
	"executor_add",
	"executor_remove",
	"mcp_add",
	"mcp_remove",
	"mcp_test",
] as const;

/**
 * 为什么 `ask_user` 两个清单都不进（2026-11-09 §3.3，逐处确认过）：
 * - 它不写盘、不起进程，进 `WRITE_TOOLS` 会让只读档误伤一个纯问答工具；
 * - 它**本来就必然等一个人答复**，进高危清单再套一层审批是套娃（同一件事问两遍）。
 * 按名判断的其它位置（autonomy-risk / path-guard / loop-guard / relay / session 研究专线）
 * 都只认各自的写 / 风险 / 路径 / 读工具名，`ask_user` 不在其中；
 * `approvals.ts` 按 tool 名匹配 pending 的几处天然容纳它（记录里带 `kind=ask_user`）。
 */

/**
 * 能力声明说"该按高危问"的工具（2026-11-10 批 21 §一）。
 * 与 `DEFAULT_CRITICAL_TOOLS` 逐项等值，由 `tool-capability.test.ts` 双向断言；
 * 声明是事实源，常量留着给文档与单测对照。
 */
export function declaredCriticalTools(): ReadonlySet<string> {
	return new Set(
		Object.values(TOOL_CAPABILITIES)
			.filter((capability) => capability.needsApproval === "critical")
			.map((capability) => capability.name),
	);
}

/** 未登记的工具：按最严处理（写盘 + 高危），并只在第一次见到时告警一次。 */
const UNREGISTERED_CAPABILITY: ToolCapability = {
	name: "(unregistered)",
	readOnly: false,
	destructive: true,
	sideEffectScope: "process",
	riskLevel: "high",
	needsApproval: "critical",
	concurrentSafe: false,
};

const warnedUnregistered = new Set<string>();

/**
 * 取工具的能力声明；表里没有 = 保守当作 destructive + critical（§1.3）。
 *
 * 为什么保守：声明是新增工具时必须补的一行；漏补时宁可多问一次，
 * 也不能让一个会写盘的陌生工具从闸门底下溜过去。
 */
export function capabilityForApproval(tool: string): ToolCapability {
	const capability = capabilityOf(tool);
	if (capability) return capability;
	if (!warnedUnregistered.has(tool)) {
		warnedUnregistered.add(tool);
		console.warn(
			`[approval] 未登记的工具「${tool}」按最严处理（destructive + critical），请在 tool-capability.ts 补声明`,
		);
	}
	return UNREGISTERED_CAPABILITY;
}

/**
 * 实际生效的高危清单。`AGENT_APPROVAL_CRITICAL_TOOLS`（逗号分隔）可整体覆盖；
 * 空串 / 未设回落缺省（配错了宁可多问，不能悄悄变成"全不问"）。
 */
export function approvalCriticalTools(
	env: Record<string, string | undefined> = process.env,
): ReadonlySet<string> {
	const raw = env.AGENT_APPROVAL_CRITICAL_TOOLS?.trim();
	if (!raw) return new Set(DEFAULT_CRITICAL_TOOLS);
	return new Set(
		raw
			.split(",")
			.map((name) => name.trim())
			.filter(Boolean),
	);
}

export type ApprovalVerdict =
	/** 已有策略直接拦下，与审批无关 */
	| { kind: "block"; reason: string }
	/** 挂起等客户端答复 */
	| { kind: "ask" }
	/** 照常放行 */
	| { kind: "allow" };

/**
 * 这次工具调用该拦、该问、还是放行。
 *
 * `blockReason` 来自现有的 `readOnlyBlockReason()`：黑名单、只读档、在工作区内修改档都在这里落地。
 * 它优先于审批——被策略拦下的调用没有"确认后就能跑"的说法。
 *
 * 三档（2026-11-08 扫尾批 10-C）：
 *   - `ask-all`：写类工具（能力声明的 `destructive`）全问，另加高危清单——保证三档单调
 *     （`ask-all` 一定包含 `ask-critical` 问的那些；`send_to_agent` 不是 destructive，
 *     旧布尔只有 true/false，没有"全问却漏掉递话"的道理）；
 *   - `ask-critical`：只问高危清单（缺省命令 / 派活 / 执事管理 / 递话）；
 *   - `none`：不问——与旧 `confirmWrites:false` 一致。
 *
 * 2026-11-10 批 21 §一：判定改读能力声明，**不是**改语义——
 *   - `destructive` 与旧 `WRITE_TOOLS` 逐项等值（单测双向钉住）；
 *   - 高危清单的优先级：调用方显式传入 > `AGENT_APPROVAL_CRITICAL_TOOLS` > 声明。
 *     人显式配的必须盖过声明，否则"界面把 bash 从高危里去掉"会失效。
 *   - 未登记的工具按最严处理并 warn 一次（见 `capabilityForApproval`）。
 */
export function needsApproval(
	policy: ApprovalPolicy,
	tool: string,
	blockReason?: string,
	critical?: ReadonlySet<string>,
): ApprovalVerdict {
	if (blockReason) return { kind: "block", reason: blockReason };
	const capability = capabilityForApproval(tool);
	// 显式清单（参数或 env）是"整体覆盖"：配了 write 就只有 write，不叠加声明。
	const override =
		critical ??
		(process.env.AGENT_APPROVAL_CRITICAL_TOOLS?.trim() ? approvalCriticalTools() : undefined);
	const isCritical = override ? override.has(tool) : capability.needsApproval === "critical";
	if (policy.approvalLevel === "ask-all" && (capability.destructive || isCritical)) {
		return { kind: "ask" };
	}
	if (policy.approvalLevel === "ask-critical" && isCritical) return { kind: "ask" };
	return { kind: "allow" };
}

export type ApprovalDenial = "rejected" | "timeout" | "aborted";

/**
 * 外部记忆库模式下 `remember` 的审批档（2026-11-23 外部记忆库接入）。
 *
 * 它从「只写可清理的小库」变成「起进程往外部库落字」，按 critical 对待：
 * `ask-all` / `ask-critical` 都问；`approval=none` 是用户显式选择，不问。
 * 内置 remember 的判定不经过这里（行为不变）。
 */
export function externalRememberApproval(level: ApprovalLevel): "ask" | "allow" {
	return level === "none" ? "allow" : "ask";
}

/**
 * 拒绝/超时/中止时回给模型的理由（没有参数内容，只有工具名与状态）。
 *
 * `feedback`（2026-11-09 §4.1）：拒绝时人可以附一句指导语。带了就换成
 * `你拒绝了这次 <tool> 调用。主人的要求：<feedback>`；不带时**逐字节等于**旧文案。
 */
export function denialReason(
	status: ApprovalDenial,
	tool: string,
	timeoutS: number,
	feedback?: string,
): string {
	const note = feedback?.trim();
	if (status === "rejected" && note) {
		return `你拒绝了这次 ${tool} 调用。主人的要求：${note}`;
	}
	if (status === "rejected") return `你拒绝了这次 ${tool} 调用，工具没有执行。`;
	if (status === "timeout") {
		return `审批等待超过 ${timeoutS} 秒没有答复，已按拒绝处理，${tool} 没有执行。`;
	}
	return `本轮已停止，${tool} 的审批被取消，工具没有执行。`;
}

/**
 * 审批等待秒数。默认 120（两分钟够人看见并决定，又不至于让一轮对话僵住）。
 * 非法值或 `0` 一律回落 120 —— 这是安全机制，不能因为配错就变成"永不超时"。
 */
export function approvalTimeoutSeconds(env: Record<string, string | undefined>): number {
	const raw = Number(env.AGENT_APPROVAL_TIMEOUT_S?.trim());
	return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 120;
}
