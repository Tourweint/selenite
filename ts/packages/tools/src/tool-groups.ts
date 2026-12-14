/**
 * 模型可见工具的功能分组（2026-12-02 工具页左清单右详情）
 *
 * 这张表原来住在 `partner-tools.ts`（人设页勾选目录，2026-11-16）。
 * 工具页也要按功能分组筛，加上「人设页不再管工具」后两处都要用它；
 * 抽成无依赖小模块，避免 `tool-pool.ts` 为了拿分组去 import `partner-tools.ts`
 * （后者会拖进 lifecycle-harness，形成环）。
 *
 * 口径：按**工具名**硬编码分组，未知工具一律归「其他」，外部 MCP 按 `mcp__` 前缀识别。
 * 分组只用于界面归类，不影响工具注册、请求前缀或权限。
 *
 * 2026-12-02 扩表：补上 2026-12-01 批次的查询 / 控制 / 维护 / 人设工具，
 * 从六组扩到九组（新增「会话与任务」「上下文与用量」「外部 MCP」），避免一半工具落进「其他」。
 */

/** 组名与固定顺序；前端照这个顺序铺组头，空组不画。 */
export const TOOL_GROUPS = [
	"文件与命令",
	"记忆",
	"派活与任务",
	"会话与任务",
	"资料与技能",
	"执事与人设",
	"上下文与用量",
	"执行器与 MCP",
	"外部 MCP",
	"其他",
] as const;

const TOOL_GROUP_OF: Record<string, string> = {
	// 文件与命令
	read: "文件与命令",
	write: "文件与命令",
	edit: "文件与命令",
	bash: "文件与命令",
	powershell: "文件与命令",
	ls: "文件与命令",
	glob: "文件与命令",
	grep: "文件与命令",
	// 记忆
	remember: "记忆",
	recall: "记忆",
	recall_sessions: "记忆",
	memory_list: "记忆",
	memory_get: "记忆",
	history_recall: "记忆",
	memory_delete: "记忆",
	memory_supersede: "记忆",
	memory_curation: "记忆",
	memory_merge: "记忆",
	// 派活与任务（把活分出去、项目归属、例行规则）
	delegate: "派活与任务",
	// 2026-12-12 二期 D：批量建子会话（与 delegate 同组，工具页不落「其他」）
	delegate_batch: "派活与任务",
	propose_project: "派活与任务",
	project_list: "派活与任务",
	project_update: "派活与任务",
	routine_manage: "派活与任务",
	set_reminder: "派活与任务",
	save_reminder_advice: "派活与任务",
	report_progress: "派活与任务",
	ask_user: "派活与任务",
	escalate: "派活与任务",
	write_plan: "派活与任务",
	// 会话与任务（会话 / 任务 / 提醒 / 后台任务）
	session_list: "会话与任务",
	session_read: "会话与任务",
	session_update: "会话与任务",
	task_list: "会话与任务",
	task_get: "会话与任务",
	task_control: "会话与任务",
	reminder_list: "会话与任务",
	reminder_update: "会话与任务",
	reminder_delete: "会话与任务",
	reminder_run_now: "会话与任务",
	bgjob_list: "会话与任务",
	bgjob_log: "会话与任务",
	bgjob_kill: "会话与任务",
	// 资料与技能
	web_search: "资料与技能",
	skill: "资料与技能",
	save_skill_advice: "资料与技能",
	partner_skill_write: "资料与技能",
	// 执事与人设
	partner_manage: "执事与人设",
	group_manage: "执事与人设",
	send_to_agent: "执事与人设",
	respond_escalation: "执事与人设",
	partner_self_session: "执事与人设",
	persona_read: "执事与人设",
	persona_edit: "执事与人设",
	user_profile_write: "执事与人设",
	// 上下文与用量
	context_usage: "上下文与用量",
	context_compact: "上下文与用量",
	usage_summary: "上下文与用量",
	tool_search: "上下文与用量",
	// 执行器与 MCP（2026-12-05 对话管理工具）
	executor_scan: "执行器与 MCP",
	executor_add: "执行器与 MCP",
	executor_remove: "执行器与 MCP",
	mcp_list: "执行器与 MCP",
	mcp_add: "执行器与 MCP",
	mcp_remove: "执行器与 MCP",
	mcp_test: "执行器与 MCP",
};

/** 外部 MCP 工具统一前缀（`mcp__<server>__<tool>`，见 mcp-tools.ts）。 */
export const MCP_TOOL_NAME_PREFIX = "mcp__";

/** 工具名 → 组名；外部 MCP 与未知工具各有一组。 */
export function toolGroupOf(name: string): string {
	if (String(name).startsWith(MCP_TOOL_NAME_PREFIX)) return "外部 MCP";
	return TOOL_GROUP_OF[name] ?? "其他";
}
