/**
 * 一人多会话：对外 id 解析、续话分流与开关（2026-11-17 批1，纯函数模块）。
 *
 * 单独成模块的理由：这三件事都是无副作用的判定，单测要能直接测；
 * 不 import agent / 存储，避免单测被真实装配与 `.data` 牵连。
 */

import { flagEnabled } from "@lifediary/core/flags";

/**
 * 副会话开关（插件页默认开、即时生效；env 同名变量兜底）。
 * 透传 `flagEnabled` 的父子门语义：`COMPANIONS_ENABLED` 关时本开关也视为关。
 * （分支会话管理开关 PARTNER_SESSION_MANAGE 2026-11-21 退役，缩进与删除恒生效。）
 */
export function sideSessionsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	return flagEnabled("PARTNER_SIDE_SESSIONS", env);
}

/**
 * 总管副会话永久删除（2026-12-08，方案 docs/设计方案/2026-12-08-总管副会话永久删除.md）。
 *
 * 默认开：总管会话里除主对话外都能在选择器里永久删除（旧数据无 ChatOrigins 来源的分支也放行）。
 * `false` / `0` / `off` = 回到旧规则（总管无来源会话一律不可删，列表 `deletable` 也不标 true）。
 * 刻意不走 flagEnabled：这是回滚微开关，不进插件页（与 PROJECT_RESTORE_OVERLAP_CHECK 同口径）。
 */
export function chiefSideDeleteEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	const raw = (env.CHIEF_SIDE_DELETE ?? "").trim().toLowerCase();
	return !(raw === "false" || raw === "0" || raw === "off");
}

/**
 * 执事给自己开新会话线（2026-11-30）：`PARTNER_SELF_SESSION_ENABLED` 默认开。
 *
 * 这是**注册期**开关（关掉 = `partner_self_session` 工具不上架，回到 18 件形态），
 * 改完要重启服务；副会话总闸 `PARTNER_SIDE_SESSIONS` 是它语义上的父门。
 */
export function partnerSelfSessionEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	return flagEnabled("PARTNER_SELF_SESSION_ENABLED", env);
}

export interface ParsedPartnerSessionId {
	partnerId: string;
	role: "canonical" | "side" | "group";
}

/**
 * 解析 partner- 前缀的对外会话 id。顺序很重要：
 * 1) /^partner-(.+)-side-[0-9a-f]{8}$/  → side
 * 2) /^partner-(.+)-group-(.+)$/        → group
 * 3) /^partner-(.+)$/                   → canonical
 * 不是 partner- 开头 → null。
 * partnerId 本身可能含 "-"，禁止 split("-") 猜。
 */
export function parsePartnerExternalId(
	externalId: string | null | undefined,
): ParsedPartnerSessionId | null {
	if (!externalId) return null;
	if (!externalId.startsWith("partner-")) return null;
	const side = /^partner-(.+)-side-[0-9a-f]{8}$/.exec(externalId);
	if (side) return { partnerId: side[1], role: "side" };
	const group = /^partner-(.+)-group-(.+)$/.exec(externalId);
	if (group) return { partnerId: group[1], role: "group" };
	const canonical = /^partner-(.+)$/.exec(externalId);
	if (canonical) return { partnerId: canonical[1], role: "canonical" };
	return null;
}

/**
 * /agent/chat 续话按链接角色分流：canonical 折回主会话；side 放行；side 开关关 → reject；
 * group / routine / topic / delegation / null 保持旧行为（折回 canonical）。
 */
export function partnerContinuePlan(
	role: "canonical" | "routine" | "topic" | "delegation" | "group" | "side" | null,
	sideEnabled: boolean,
): "canonical" | "side" | "reject" {
	if (role === "side") return sideEnabled ? "side" : "reject";
	return "canonical";
}

/**
 * 选择器里能不能移除（归档）：除主对话外全部可归档（2026-11-30）。
 * 主对话 = 执事 canonical / 总管第一条无来源会话；`mainId` 缺省表示没有主对话，全部可归档。
 */
export function sessionArchivable(
	session: { conversationId: string; role: string },
	mainId?: string,
): boolean {
	return session.role !== "canonical" && session.conversationId !== mainId;
}
