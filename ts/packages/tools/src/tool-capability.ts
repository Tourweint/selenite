/**
 * 工具能力声明（2026-11-09 任务书 T3 §1；2026-11-10 批 21 §一 起接管审批判定）。
 *
 * 2026-11-09 那批做的是「**登记，不是接管**」：把每个已注册工具的口径显式写成一份可测的声明，
 * 让「谁写盘、谁起进程、谁要人点头」从散落在 `WRITE_TOOLS` / `DEFAULT_CRITICAL_TOOLS`
 * / 注释里的隐性知识，变成一张表 + 单测断言。
 *
 * 2026-11-10 批 21：**审批判定已读本表**（`approval-policy.ts` 的 `needsApproval()`）：
 *   - `destructive` 承担 `WRITE_TOOLS` 在审批里的角色（`ask-all` 的问法）；
 *   - `needsApproval === "critical"` 承担 `DEFAULT_CRITICAL_TOOLS` 的角色；
 *   - `AGENT_APPROVAL_CRITICAL_TOOLS` / 调用方显式清单仍然整体覆盖（人配的优先）；
 *   - 表里没有的工具按最严处理（destructive + critical）并 warn 一次。
 * **零行为变更**：两个集合与老清单逐项等值，由 `tool-capability.test.ts` 双向断言。
 * `readOnlyBlockReason()`（只读档的能力边界）仍读 `WRITE_TOOLS`——那是与审批正交的另一条轴。
 *
 * 字段口径：
 * - `destructive` = 不可撤销（写盘 / 起进程 / 派活）。**与 `WRITE_TOOLS` 逐项等值**，
 *   这是 1.3 一致性守卫的锚点；`remember` 这类只写可清理的内部状态不算。
 * - `needsApproval` = **该工具自身要求的审批下限**：
 *     `critical` = 进 `DEFAULT_CRITICAL_TOOLS`（`ask-critical` 也问）；
 *     `always`   = 任何档位都问（当前无）；
 *     `never`    = 自身不要求（是否问取决于 `ask-all` 的写类集合）。
 *   所以 `write` / `edit` 是 `never`：它们只在 `ask-all` 档被问，属于"档位带出来"的确认，
 *   不是这个工具自己的下限。断言 `{needsApproval !== "never"} === DEFAULT_CRITICAL_TOOLS`。
 * - `readOnly` / `sideEffectScope` / `riskLevel`（low / medium / high / critical）/ `concurrentSafe`
 *   目前只供人读与后续批次使用。
 *
 * **2026-11-30 运行时覆盖层**（本地 MCP 加载）：MCP 工具名在启动装配时才确定，不可能预先
 * 写进静态表。`registerRuntimeToolCapabilities()` 把这一批工具的能力声明放进进程内覆盖层，
 * `capabilityOf()` **先查静态表、再查覆盖层**——静态表逐项不动，`tool-capability.test.ts`
 * 的双向等值断言继续成立；MCP 工具只活在覆盖层里，重开 Harness 时由 `loadMcpTools` 换一批。
 */

export type SideEffectScope = "none" | "memory" | "workspace" | "process" | "external";
/** `critical` 供运行时覆盖层（MCP `criticalTools`，2026-12-06）标注"必须审批"的工具；不参与判定本身。 */
export type ToolRiskLevel = "low" | "medium" | "high" | "critical";
export type ApprovalFloor = "never" | "critical" | "always";

export interface ToolCapability {
	name: string;
	/** 纯读，无副作用 */
	readOnly: boolean;
	/** 不可撤销（写盘 / 起进程 / 派活）——与 WRITE_TOOLS 逐项等值 */
	destructive: boolean;
	sideEffectScope: SideEffectScope;
	riskLevel: ToolRiskLevel;
	/** 与审批三档对齐的"下限"：critical = 进高危清单；never = 自身不要求 */
	needsApproval: ApprovalFloor;
	/** 同一会话内可否并发 */
	concurrentSafe: boolean;
	/** 一句话说明（中文） */
	notes?: string;
}

export const TOOL_CAPABILITIES: Record<string, ToolCapability> = {
	// ── 内核 CodingTools 五件 ──────────────────────────────
	read: {
		name: "read",
		readOnly: true,
		destructive: false,
		sideEffectScope: "none",
		riskLevel: "low",
		needsApproval: "never",
		concurrentSafe: true,
		notes: "读文件，纯读；受限两档（只读 / 在工作区内修改）也走 path-guard 限根，完全访问不限（2026-11-20）。",
	},
	write: {
		name: "write",
		readOnly: false,
		destructive: true,
		sideEffectScope: "workspace",
		riskLevel: "medium",
		needsApproval: "never",
		concurrentSafe: false,
		notes: "写文件；只读档一律拦，只读白名单永远不覆盖它。",
	},
	edit: {
		name: "edit",
		readOnly: false,
		destructive: true,
		sideEffectScope: "workspace",
		riskLevel: "medium",
		needsApproval: "never",
		concurrentSafe: false,
		notes: "改文件（差异化写入）；同一路径不能并发改。",
	},
	bash: {
		name: "bash",
		readOnly: false,
		destructive: true,
		sideEffectScope: "process",
		riskLevel: "high",
		needsApproval: "critical",
		concurrentSafe: false,
		notes: "起子进程；命令文本不预扫，靠审批与 cwd 圈定兜底。",
	},
	powershell: {
		name: "powershell",
		readOnly: false,
		destructive: true,
		sideEffectScope: "process",
		riskLevel: "high",
		needsApproval: "critical",
		concurrentSafe: false,
		notes: "Windows 下的同类；与 bash 同档。",
	},

	// ── 记忆 / 提醒 / 提醒类 ───────────────────────────────
	remember: {
		name: "remember",
		readOnly: false,
		destructive: false,
		sideEffectScope: "memory",
		riskLevel: "low",
		needsApproval: "never",
		concurrentSafe: true,
		notes: "写记忆库；可被整理/清理，不属于不可撤销写盘。",
	},
	recall: {
		name: "recall",
		readOnly: true,
		destructive: false,
		sideEffectScope: "memory",
		riskLevel: "low",
		needsApproval: "never",
		concurrentSafe: true,
		notes: "查记忆；只读（命中会强化权重，仍属读路径）。",
	},
	set_reminder: {
		name: "set_reminder",
		readOnly: false,
		destructive: false,
		sideEffectScope: "memory",
		riskLevel: "low",
		needsApproval: "never",
		concurrentSafe: true,
		notes: "给自己排一个 durable 闹钟；不改工作区、不起外部进程。",
	},

	// ── 派活 / 项目 ────────────────────────────────────────
	delegate: {
		name: "delegate",
		readOnly: false,
		destructive: true,
		sideEffectScope: "process",
		riskLevel: "high",
		needsApproval: "critical",
		concurrentSafe: true,
		notes: "起 worker 去写文件；本身不动手，但会让别人动手。",
	},
	delegate_batch: {
		name: "delegate_batch",
		readOnly: false,
		destructive: true,
		sideEffectScope: "process",
		riskLevel: "high",
		needsApproval: "critical",
		concurrentSafe: true,
		notes: "一次起 1–5 个 worker 子会话；与 delegate 同档（会起执行、烧 token）。",
	},
	propose_project: {
		name: "propose_project",
		readOnly: false,
		destructive: true,
		sideEffectScope: "workspace",
		riskLevel: "low",
		needsApproval: "never",
		concurrentSafe: true,
		notes: "只提交待确认的项目提议；确认后会建目录，故与派活同进闸门。",
	},

	// ── 技能 ───────────────────────────────────────────────
	skill: {
		name: "skill",
		readOnly: true,
		destructive: false,
		sideEffectScope: "none",
		riskLevel: "low",
		needsApproval: "never",
		concurrentSafe: true,
		notes: "按需取技能手册正文，纯读。",
	},
	// 会话考古（2026-12-01 补声明）：跨会话检索 transcript，只读；
	// 之前漏登记，被兜底当 destructive + critical（doc 里登记过的代码债），补上后归位。
	recall_sessions: {
		name: "recall_sessions",
		readOnly: true,
		destructive: false,
		sideEffectScope: "none",
		riskLevel: "low",
		needsApproval: "never",
		concurrentSafe: true,
		notes: "跨会话检索 transcript（只读，不建索引、不做向量检索）。",
	},
	// 低频工具索引（2026-11-16 C 段）：只改会话工具面，不进 WRITE_TOOLS。
	tool_search: {
		name: "tool_search",
		readOnly: true,
		destructive: false,		sideEffectScope: "none",
		riskLevel: "low",
		needsApproval: "never",
		concurrentSafe: true,
		notes: "只把已注册的延迟工具加载进本会话工具面；不动工作区、不起进程、不写盘。",
	},
	partner_skill_write: {
		name: "partner_skill_write",
		readOnly: false,
		destructive: true,
		sideEffectScope: "workspace",
		riskLevel: "medium",
		needsApproval: "never",
		concurrentSafe: false,
		notes: "写执事/总管技能文件（原子写、有大小上限）。",
	},

	// ── 执事 / 群组 / 例行 ─────────────────────────────────
	partner_manage: {
		name: "partner_manage",
		readOnly: false,
		destructive: true,
		sideEffectScope: "workspace",
		riskLevel: "high",
		needsApproval: "critical",
		concurrentSafe: true,
		notes: "建/停执事、改派发权；会动角色目录与 chancellor 领域目录。",
	},
	group_manage: {
		name: "group_manage",
		readOnly: false,
		destructive: true,
		sideEffectScope: "workspace",
		riskLevel: "medium",
		needsApproval: "never",
		concurrentSafe: true,
		notes: "建/停群会话；改的是「谁跟谁在一起」。",
	},
	routine_manage: {
		name: "routine_manage",
		readOnly: false,
		destructive: true,
		sideEffectScope: "workspace",
		riskLevel: "high",
		needsApproval: "critical",
		concurrentSafe: true,
		notes: "自建常驻自主轮；与 partner_manage 同档，第一次要人点头。",
	},
	// 2026-11-30 执事自开新线：新建一条 side 会话 + 链接行（落库），所以是 destructive；
	// 与 group_manage 同档（不烧 token、不起自主轮），建完不写任何话，不需要审批。
	partner_self_session: {
		name: "partner_self_session",
		readOnly: false,
		destructive: true,
		sideEffectScope: "workspace",
		riskLevel: "medium",
		needsApproval: "never",
		concurrentSafe: true,
		notes: "给当前会话所属执事再开一条 side 会话线；会话选择器可见，不自动写话。",
	},
	// ── 搜索 / 递话 ───────────────────────────────────────
	web_search: {
		name: "web_search",
		readOnly: true,
		destructive: false,
		sideEffectScope: "external",
		riskLevel: "low",
		needsApproval: "never",
		concurrentSafe: true,
		notes: "纯网络读；出网但无本地副作用。",
	},
	send_to_agent: {
		name: "send_to_agent",
		readOnly: false,
		destructive: false,
		sideEffectScope: "external",
		riskLevel: "medium",
		needsApproval: "critical",
		concurrentSafe: false,
		notes: "给另一个执事递话（会起对方一轮、烧 token）；不写盘不起进程，边界在通道闸。",
	},

	// ── 未来（本批之后的 ask_user，先登记口径）───────────────
	ask_user: {
		name: "ask_user",
		readOnly: false,
		destructive: false,
		sideEffectScope: "none",
		riskLevel: "low",
		needsApproval: "never",
		concurrentSafe: false,
		notes: "向用户提问并等回答；不改任何外部状态，但一轮里只能挂一个提问。",
	},

	// ── 决策上报答复（2026-11-19 批2：worker→总管→用户上报链）──
	respond_escalation: {
		name: "respond_escalation",
		readOnly: false,
		destructive: false,
		sideEffectScope: "none",
		riskLevel: "low",
		needsApproval: "never",
		concurrentSafe: false,
		notes:
			"答复工人上报：经批1 插话通道投一条答复回 worker，或把问题升级成 ask 卡；不写盘、不起进程、不派活。",
	},

	// ── 中途播报（2026-11-10 批 13 §三）──────────────────────
	report_progress: {
		name: "report_progress",
		readOnly: false,
		destructive: false,
		sideEffectScope: "none",
		riskLevel: "low",
		needsApproval: "never",
		concurrentSafe: true,
		notes: "中途对主人说一句（notice 帧，不结束本轮）；不落盘、不写时间线，没开流就收不到。",
	},
	save_skill_advice: {
		name: "save_skill_advice",
		readOnly: false,
		destructive: false,
		sideEffectScope: "workspace",
		riskLevel: "low",
		needsApproval: "never",
		concurrentSafe: false,
		// 批 30 修订：只写建议快照（.data/skills-advice.json），不碰启停位——
		// 采纳是人的动作（设置页 PUT）。原子写，坏不了技能目录。
		notes: "技能分类建议落盘：写建议快照；启停位不动，采纳由人在设置页决定。",
	},
	// 提醒沉淀（2026-11-19 批4）：只写建议快照（.data/reminder-advice.json），不碰记忆库——
	// 偏好写入只发生在人采纳时（记忆页 PUT，D18：只建议、人采纳）。
	save_reminder_advice: {
		name: "save_reminder_advice",
		readOnly: false,
		destructive: false,
		sideEffectScope: "workspace",
		riskLevel: "low",
		needsApproval: "never",
		concurrentSafe: false,
		notes: "提醒沉淀建议落盘：写建议快照；记忆库不动，采纳由人在记忆页决定。",
	},

	// ── 查询类直注册工具（2026-12-01 批次 1）─────────────
	// 全部只读：不改盘、不起进程、不派活；只进只读档放行，不进 WRITE_TOOLS。
	session_list: {
		name: "session_list",
		readOnly: true,
		destructive: false,
		sideEffectScope: "none",
		riskLevel: "low",
		needsApproval: "never",
		concurrentSafe: true,
		notes: "列最近会话（不含归档 / 任务专线）；纯读。",
	},
	session_read: {
		name: "session_read",
		readOnly: true,
		destructive: false,
		sideEffectScope: "none",
		riskLevel: "low",
		needsApproval: "never",
		concurrentSafe: true,
		notes: "按 conversationId 读会话正文；纯读。",
	},
	project_list: {
		name: "project_list",
		readOnly: true,
		destructive: false,
		sideEffectScope: "none",
		riskLevel: "low",
		needsApproval: "never",
		concurrentSafe: true,
		notes: "列项目与全部文件夹；纯读。",
	},
	task_list: {
		name: "task_list",
		readOnly: true,
		destructive: false,
		sideEffectScope: "none",
		riskLevel: "low",
		needsApproval: "never",
		concurrentSafe: true,
		notes: "列派活任务单（读各领域 runs 目录的 sqlite + ticket.json）；纯读。",
	},
	task_get: {
		name: "task_get",
		readOnly: true,
		destructive: false,
		sideEffectScope: "none",
		riskLevel: "low",
		needsApproval: "never",
		concurrentSafe: true,
		notes: "按单号读任务详情；纯读。",
	},
	reminder_list: {
		name: "reminder_list",
		readOnly: true,
		destructive: false,
		sideEffectScope: "none",
		riskLevel: "low",
		needsApproval: "never",
		concurrentSafe: true,
		notes: "列定时任务 / 提醒；纯读。",
	},
	memory_list: {
		name: "memory_list",
		readOnly: true,
		destructive: false,
		sideEffectScope: "memory",
		riskLevel: "low",
		needsApproval: "never",
		concurrentSafe: true,
		notes: "列当前记忆范围（全局 + 当前会话）的条目；纯读，不改权重。",
	},
	memory_get: {
		name: "memory_get",
		readOnly: true,
		destructive: false,
		sideEffectScope: "memory",
		riskLevel: "low",
		needsApproval: "never",
		concurrentSafe: true,
		notes: "按 id 读一条记忆的完整正文；只读当前会话可见范围。",
	},
	context_usage: {
		name: "context_usage",
		readOnly: true,
		destructive: false,
		sideEffectScope: "none",
		riskLevel: "low",
		needsApproval: "never",
		concurrentSafe: true,
		notes: "看当前会话 token 占用与来源占比；纯读。",
	},
	usage_summary: {
		name: "usage_summary",
		readOnly: true,
		destructive: false,
		sideEffectScope: "none",
		riskLevel: "low",
		needsApproval: "never",
		concurrentSafe: true,
		notes: "看累计 token 用量；纯读。",
	},
	bgjob_list: {
		name: "bgjob_list",
		readOnly: true,
		destructive: false,
		sideEffectScope: "none",
		riskLevel: "low",
		needsApproval: "never",
		concurrentSafe: true,
		notes: "列当前会话后台任务；纯读。",
	},
	bgjob_log: {
		name: "bgjob_log",
		readOnly: true,
		destructive: false,
		sideEffectScope: "none",
		riskLevel: "low",
		needsApproval: "never",
		concurrentSafe: true,
		notes: "读后台任务日志尾部；纯读。",
	},
	// 压缩摘要检索（2026-12-05 P1）：只读本会话已归档的压缩摘要，不跨会话、不改归档。
	history_recall: {
		name: "history_recall",
		readOnly: true,
		destructive: false,
		sideEffectScope: "none",
		riskLevel: "low",
		needsApproval: "never",
		concurrentSafe: true,
		notes: "在当前会话已被压缩掉的历史摘要里按关键词找细节；纯读（回填是本地库 best-effort 写，不进工作区）。",
	},

	// ── 文件检索（2026-12-01）：只读，路径限工作区根 ──────
	ls: {
		name: "ls",
		readOnly: true,
		destructive: false,
		sideEffectScope: "none",
		riskLevel: "low",
		needsApproval: "never",
		concurrentSafe: true,
		notes: "列目录；只读、限工作区根。",
	},
	glob: {
		name: "glob",
		readOnly: true,
		destructive: false,
		sideEffectScope: "none",
		riskLevel: "low",
		needsApproval: "never",
		concurrentSafe: true,
		notes: "按通配符找文件；只读、限工作区根。",
	},
	grep: {
		name: "grep",
		readOnly: true,
		destructive: false,
		sideEffectScope: "none",
		riskLevel: "low",
		needsApproval: "never",
		concurrentSafe: true,
		notes: "按正则搜文件内容；只读、限工作区根、跳过二进制与超大文件。",
	},

	// ── 人设读写（2026-12-01）：写类只开 SOUL / 契约 / 纪律 / 关于我 ──
	persona_read: {
		name: "persona_read",
		readOnly: true,
		destructive: false,
		sideEffectScope: "none",
		riskLevel: "low",
		needsApproval: "never",
		concurrentSafe: true,
		notes: "读目标人的 SOUL / 契约 / 纪律 / 全局关于我；纯读。",
	},
	persona_edit: {
		name: "persona_edit",
		readOnly: false,
		destructive: true,
		sideEffectScope: "external",
		riskLevel: "high",
		needsApproval: "critical",
		concurrentSafe: false,
		notes: "写目标人的 SOUL / 契约 / 纪律；改的是每轮都生效的人设文本，必须审批。",
	},
	user_profile_write: {
		name: "user_profile_write",
		readOnly: false,
		destructive: true,
		sideEffectScope: "external",
		riskLevel: "high",
		needsApproval: "critical",
		concurrentSafe: false,
		notes: "写全局「关于我」；影响所有 Agent，必须审批。",
	},

	// ── 执行器与 MCP 管理（2026-12-05）──────────────────────
	// 读两件只窥探本机状态；写五件会改派活设置 / 新增外部连接或本机子进程，
	// 与 bash 同档（destructive + external + critical）。external 让 agent/policy.ts 的
	// isMcpWriteTool() 在「在工作区内修改」档一并拦住这 5 件，不依赖名字前缀。
	executor_scan: {
		name: "executor_scan",
		readOnly: true,
		destructive: false,
		sideEffectScope: "none",
		riskLevel: "low",
		needsApproval: "never",
		concurrentSafe: true,
		notes: "浅扫本机 CLI：只解析可执行路径与加载状态，不跑 --version、不起进程。",
	},
	executor_add: {
		name: "executor_add",
		readOnly: false,
		destructive: true,
		sideEffectScope: "external",
		riskLevel: "high",
		needsApproval: "critical",
		concurrentSafe: false,
		notes: "把执行器加入已加载，或创建自定义 CLI 定义；写入派活配置。",
	},
	executor_remove: {
		name: "executor_remove",
		readOnly: false,
		destructive: true,
		sideEffectScope: "external",
		riskLevel: "high",
		needsApproval: "critical",
		concurrentSafe: false,
		notes: "卸载执行器 / 删除自定义定义；改派活配置，默认是它则回池。",
	},
	mcp_list: {
		name: "mcp_list",
		readOnly: true,
		destructive: false,
		sideEffectScope: "none",
		riskLevel: "low",
		needsApproval: "never",
		concurrentSafe: true,
		notes: "列已配置 MCP 服务与状态；密钥掩码，不连 server。",
	},
	mcp_add: {
		name: "mcp_add",
		readOnly: false,
		destructive: true,
		sideEffectScope: "external",
		riskLevel: "high",
		needsApproval: "critical",
		concurrentSafe: false,
		notes: "新增 / 整体替换 MCP 服务配置；写 .data/mcp.json，重启后生效。",
	},
	mcp_remove: {
		name: "mcp_remove",
		readOnly: false,
		destructive: true,
		sideEffectScope: "external",
		riskLevel: "high",
		needsApproval: "critical",
		concurrentSafe: false,
		notes: "删除一条 MCP 服务配置；写 .data/mcp.json，重启后生效。",
	},
	mcp_test: {
		name: "mcp_test",
		readOnly: false,
		destructive: true,
		sideEffectScope: "external",
		riskLevel: "high",
		needsApproval: "critical",
		concurrentSafe: false,
		notes: "临时连接 MCP server 取工具清单；会起子进程 / 出网，不落盘。",
	},

	// ── 维护类（2026-12-01）──────────────────────────────
	memory_delete: {
		name: "memory_delete",
		readOnly: false,
		destructive: true,
		sideEffectScope: "memory",
		riskLevel: "high",
		needsApproval: "critical",
		concurrentSafe: false,
		notes: "硬删一条记忆；不可恢复，必须审批。",
	},
	memory_supersede: {
		name: "memory_supersede",
		readOnly: false,
		destructive: true,
		sideEffectScope: "memory",
		riskLevel: "high",
		needsApproval: "critical",
		concurrentSafe: false,
		notes: "把一条记忆标为过时；原条目退出默认召回，按不可逆写对待。",
	},
	context_compact: {
		name: "context_compact",
		readOnly: false,
		destructive: false,
		sideEffectScope: "workspace",
		riskLevel: "medium",
		needsApproval: "critical",
		concurrentSafe: false,
		notes: "手动压缩当前会话；会调模型、丢细节，必须审批，但不写文件 / 不起进程。",
	},

	// ── 控制类（2026-12-01）──────────────────────────────
	session_update: {
		name: "session_update",
		readOnly: false,
		destructive: false,
		sideEffectScope: "workspace",
		riskLevel: "low",
		needsApproval: "never",
		concurrentSafe: false,
		notes: "会话改名 / 归档 / 恢复；改 chat-meta，可逆、不写文件。",
	},
	task_control: {
		name: "task_control",
		readOnly: false,
		destructive: true,
		sideEffectScope: "process",
		riskLevel: "high",
		needsApproval: "critical",
		concurrentSafe: false,
		notes: "取消 / 重试 / 给任务单插话；会烧 token、改执行方向，必须审批。",
	},
	reminder_update: {
		name: "reminder_update",
		readOnly: false,
		destructive: false,
		sideEffectScope: "memory",
		riskLevel: "low",
		needsApproval: "never",
		concurrentSafe: false,
		notes: "改提醒内容 / 时间 / 重复规则 / 开关；与 set_reminder 同档。",
	},
	reminder_delete: {
		name: "reminder_delete",
		readOnly: false,
		destructive: false,
		sideEffectScope: "memory",
		riskLevel: "low",
		needsApproval: "never",
		concurrentSafe: false,
		notes: "取消一条提醒；与 set_reminder 可撤销同档。",
	},
	reminder_run_now: {
		name: "reminder_run_now",
		readOnly: false,
		destructive: false,
		sideEffectScope: "memory",
		riskLevel: "high",
		needsApproval: "critical",
		concurrentSafe: false,
		notes: "立即跑一次提醒；会起一轮模型花钱，必须审批。",
	},
	bgjob_kill: {
		name: "bgjob_kill",
		readOnly: false,
		destructive: true,
		sideEffectScope: "process",
		riskLevel: "high",
		needsApproval: "critical",
		concurrentSafe: false,
		notes: "杀当前会话的后台任务进程；不可撤销，必须审批。",
	},
	project_update: {
		name: "project_update",
		readOnly: false,
		destructive: false,
		sideEffectScope: "workspace",
		riskLevel: "low",
		needsApproval: "never",
		concurrentSafe: false,
		notes: "项目改名 / 归档 / 文件夹增删提升；只改登记表，可逆。",
	},
};

/**
 * 运行时覆盖层（2026-11-30 本地 MCP）：启动装配时才知道名字的工具。
 *
 * 只读 / 只读档拦截 / 审批 / 无人值守 / 按人关闭都通过 `capabilityOf()` 读到这里，
 * 所以 MCP 工具不需要另开一套判定。静态表优先：同名时以静态声明为准，覆盖层不能
 * 改写内置工具的口径。
 */
const runtimeCapabilities = new Map<string, ToolCapability>();

/** 整批替换覆盖层（`loadMcpTools` 每次重开 Harness 调用一次）。 */
export function registerRuntimeToolCapabilities(
	input: ReadonlyMap<string, ToolCapability> | Record<string, ToolCapability>,
): void {
	runtimeCapabilities.clear();
	const entries = input instanceof Map ? [...input.entries()] : Object.entries(input);
	for (const [name, capability] of entries) runtimeCapabilities.set(name, capability);
}

/** 清空覆盖层（`MCP_ENABLED=false` / 空配置 / 重开 Harness 前）。 */
export function clearRuntimeToolCapabilities(): void {
	runtimeCapabilities.clear();
}

/** 覆盖层里的工具名（测试与诊断用；不参与判定）。 */
export function runtimeToolCapabilityNames(): string[] {
	return [...runtimeCapabilities.keys()].sort();
}

export function capabilityOf(name: string): ToolCapability | undefined {
	return TOOL_CAPABILITIES[name] ?? runtimeCapabilities.get(name);
}

/** 声明表里的工具名（测试与后续批次用；不参与运行时判定）。 */
export function declaredToolNames(): string[] {
	return Object.keys(TOOL_CAPABILITIES).sort();
}
