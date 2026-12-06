/**
 * 自主轮高危工具表（2026-11-05 批次C C2，cindy taskActionRisk 的本仓映射）。
 *
 * 2026-11-30 最终口径：**取消"自主轮第二套规则"**；2026-12-02 观察层退役后口径不变。
 *   - 审批一律走全局 `needsApproval`（完全访问就全放行，ask-all / ask-critical 照问）；
 *     不再有 forceAsk / strict / 结构性 block；
 *   - `origin=autonomous` 只作为审批待办的审计标记保留；
 *   - 下表唯一用途：无人值守（`unattended.ts`）判断"这一步没人看着时先跳过"。
 *
 * 结构上不可达的两类（工具不存在，模型够不着）："删除自动化"、"恢复暂停执行"。
 * "routine 管理"于 2026-11-08 刀二 E4 落地为 `routine_manage`；批次D D3 的
 * `partner_manage`（建 / 停执事）同理。
 */

export type AutonomyRiskCategory = "schedule" | "new_task" | "write";

export const AUTONOMY_RISK_TOOLS: Record<string, AutonomyRiskCategory> = {
	set_reminder: "schedule",
	delegate: "new_task",
	propose_project: "new_task",
	partner_manage: "new_task",
	group_manage: "new_task",
	// 执事自建巡逻（刀二 E4）：新建常驻自主轮，与 partner_manage 同档。
	routine_manage: "new_task",
	write: "write",
	edit: "write",
	bash: "write",
	powershell: "write",
	partner_skill_write: "write",
};
