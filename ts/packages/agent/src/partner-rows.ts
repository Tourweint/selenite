/**
 * 解析与映射（单例 / 人格 / 作用域 / 行转对象 / 默认 SOUL）
 *
 * 2026-11-13 从 partners.ts 的 L1351–L1531 整段切出；正文原文搬运，未改一行实现。
 */

import { MemoryScope } from "@lifediary/memory";
import {
	GroupAttachmentSchema,
	PartnerPersonaModuleIds,
	PARTNER_MOODS,
	PARTNER_OWNER_TIERS,
	type GroupAttachment,
	type PartnerMood,
	type PartnerOwnerTier,
	type PartnerPersonaModule,
	type PartnerPersonaPreset,
	type PartnerPersonaSwitches,
} from "@lifediary/shared";
import { join } from "node:path";
import { CHIEF_PARTNER_ID, COMPANIONS_ENABLED, chiefPartnerEnabled } from "./partner-contract.ts";
import type { GroupMessageRow, GroupResponderKind, GroupRow, PartnerRow, PartnerSessionLinkRow, PartnerStatus, RoutineDef, RoutineTrigger } from "./partner-types.ts";
import { PartnersStore } from "./partner-store.ts";

let store: PartnersStore | null = null;

export function partnersStore(): PartnersStore {
	store ??= new PartnersStore();
	return store;
}

export function ensureChiefPartner(seedSoul: string): void {
	if (!chiefPartnerEnabled() || !COMPANIONS_ENABLED) return;
	partnersStore().ensureChief(seedSoul);
}

export function chiefSoul(store: PartnersStore): string | null {
	if (!store.get(CHIEF_PARTNER_ID)) return null;
	// 2026-11-15 快照退役：磁盘当前值是唯一事实源（原来版本行快照优先、磁盘兜底）。
	const soul = store.readSoulFromHome(CHIEF_PARTNER_ID);
	return soul?.trim() ? soul : null;
}

export function resolvePersona(getStore: () => PartnersStore, fallback: string): string {
	if (!chiefPartnerEnabled()) return fallback;
	try {
		return chiefSoul(getStore()) ?? fallback;
	} catch {
		return fallback;
	}
}

export function effectivePartnerIdOfSession(store: PartnersStore, sessionId: number): string | null {
	const linked = store.partnerIdOfSession(sessionId);
	if (linked !== null) return linked;
	return chiefPartnerEnabled() ? CHIEF_PARTNER_ID : null;
}

export function resolvePartnerScope(store: PartnersStore, sessionId: number): MemoryScope | null {
	const id = effectivePartnerIdOfSession(store, sessionId);
	if (id === CHIEF_PARTNER_ID) return null;
	return id ? { type: "partner", id } : null;
}

function toPartner(row: Record<string, unknown>): PartnerRow {
	return {
		id: String(row.id),
		name: String(row.name),
		status: (String(row.status) as PartnerStatus) || "active",
		currentVersion:
			row.current_version === null || row.current_version === undefined
				? null
				: Number(row.current_version),
		createdAt: String(row.created_at ?? ""),
		updatedAt: String(row.updated_at ?? ""),
		domain: row.domain === null || row.domain === undefined ? null : String(row.domain),
		avatar: row.avatar === null || row.avatar === undefined ? null : String(row.avatar),
		dispatchAuthority: Number(row.dispatch_authority ?? 0) !== 0,
		toolProjection:
			row.tool_projection === null || row.tool_projection === undefined
				? null
				: Number(row.tool_projection) === 1
					? 1
					: Number(row.tool_projection) === 0
						? 0
						: null,
		currentGoal:
			row.current_goal === null || row.current_goal === undefined
				? null
				: String(row.current_goal),
		tagline:
			row.tagline === null || row.tagline === undefined ? null : String(row.tagline),
		projectIds: toProjectIds(row.project_ids),
		disabledTools: toToolNames(row.disabled_tools),
		promotedTools: toToolNames(row.promoted_tools),
		// 关于我（2026-11-19）：1 / NULL = 读；0 = 不读。缺列 / 脏值按读处理（默认开）。
		userProfileRead: row.user_profile_read === null || row.user_profile_read === undefined
			? true
			: Number(row.user_profile_read) !== 0,
		personaPreset: toPersonaPreset(row.persona_preset),
		personaModules: toPersonaModules(row.persona_modules),
		personaSwitches: toPersonaSwitches(row.persona_switches),
		ownerTier: toOwnerTier(row.owner_tier),
		nearby: nullableText(row.nearby),
		mood: toMood(row.mood),
		moodReason: nullableText(row.mood_reason),
		moodUpdatedAt: nullableText(row.mood_updated_at),
		moodSource: toMoodSource(row.mood_source),
	};
}

function nullableText(raw: unknown): string | null {
	return raw === null || raw === undefined || String(raw) === "" ? null : String(raw);
}

/**
 * 项目挂载列（2026-11-15 多挂载方案）：JSON 数组、只留非空字符串；坏 JSON / 脏值
 * 当"没挂"。store 的 detachProject 也用它读列（同一套解析口径，别处别再抄一份）。
 */
function toProjectIds(raw: unknown): string[] {
	if (raw === null || raw === undefined || String(raw).trim() === "") return [];
	try {
		const parsed: unknown = JSON.parse(String(raw));
		if (!Array.isArray(parsed)) return [];
		return parsed.filter((item): item is string => typeof item === "string" && item.length > 0);
	} catch {
		return [];
	}
}

/**
 * 工具名单列（2026-11-16 工具裁剪 B；2026-11-17 常驻名单共用）：JSON 数组、只留非空字符串项；
 * 非数组 / 坏 JSON / 脏值当"空名单"（取消名单 → 全开；常驻名单 → 全按需）。与 `toProjectIds`
 * 同一套口径。两列（disabled_tools / promoted_tools）共用一份解析，别处别再抄。
 */
function toToolNames(raw: unknown): string[] {
	if (raw === null || raw === undefined || String(raw).trim() === "") return [];
	try {
		const parsed: unknown = JSON.parse(String(raw));
		if (!Array.isArray(parsed)) return [];
		return parsed.filter((item): item is string => typeof item === "string" && item.length > 0);
	} catch {
		return [];
	}
}

/** 旧名（导出面与测试在用）：取消名单的解析就是上面那份，保留别名不另写一套。 */
const toDisabledTools = toToolNames;

/** 温度：只认五档；老库 / 脏值一律回初始档 `生疏`。 */
function toOwnerTier(raw: unknown): PartnerOwnerTier {
	const value = raw === null || raw === undefined ? "" : String(raw);
	return (PARTNER_OWNER_TIERS as readonly string[]).includes(value)
		? (value as PartnerOwnerTier)
		: "生疏";
}

/** 心情：只认五种；老库 / 脏值一律回 `平静`。 */
function toMood(raw: unknown): PartnerMood {
	const value = raw === null || raw === undefined ? "" : String(raw);
	return (PARTNER_MOODS as readonly string[]).includes(value) ? (value as PartnerMood) : "平静";
}

function toMoodSource(raw: unknown): "rule" | "manual" | null {
	const value = raw === null || raw === undefined ? "" : String(raw);
	return value === "rule" || value === "manual" ? value : null;
}

/** 子开关列：只认已登记的键且值为布尔；坏 JSON / 脏值当"没改过"。 */
function toPersonaSwitches(raw: unknown): PartnerPersonaSwitches {
	if (raw === null || raw === undefined) return {};
	let parsed: unknown;
	try {
		parsed = JSON.parse(String(raw));
	} catch {
		return {};
	}
	if (!parsed || typeof parsed !== "object") return {};
	const source = parsed as Record<string, unknown>;
	const out: PartnerPersonaSwitches = {};
	if (typeof source.moodAffectTone === "boolean") out.moodAffectTone = source.moodAffectTone;
	if (typeof source.nudgeEnabled === "boolean") out.nudgeEnabled = source.nudgeEnabled;
	// 记忆召回（2026-11-15 人设页打磨二轮）：只在显式写过时出现；未出现 = 开。
	if (typeof source.memoryRecallEnabled === "boolean") out.memoryRecallEnabled = source.memoryRecallEnabled;
	return out;
}

/**
 * 人格预设：白名单 = shared 的 `PartnerPersonaPresetSchema`（2026-11-15 人设页打磨
 * 加全才 / 学徒）；老库 / 脏值一律回默认 `work`。加预设必须同步这里——护栏会吃掉不认的值。
 */
function toPersonaPreset(raw: unknown): PartnerPersonaPreset {
	const value = raw === null || raw === undefined ? "" : String(raw);
	return value === "companion" || value === "allrounder" || value === "apprentice" || value === "custom"
		? value
		: "work";
}

/** 人格开关列：只留 14 个 id 且值为布尔的键；坏 JSON / 脏值当"没显式改过"。 */
function toPersonaModules(raw: unknown): Partial<Record<PartnerPersonaModule, boolean>> {
	if (raw === null || raw === undefined) return {};
	let parsed: unknown;
	try {
		parsed = JSON.parse(String(raw));
	} catch {
		return {};
	}
	if (!parsed || typeof parsed !== "object") return {};
	const source = parsed as Record<string, unknown>;
	const out: Partial<Record<PartnerPersonaModule, boolean>> = {};
	for (const id of PartnerPersonaModuleIds) {
		const value = source[id];
		if (typeof value === "boolean") out[id] = value;
	}
	return out;
}

function toRoutine(row: Record<string, unknown>): RoutineDef {
	let triggers: RoutineTrigger[] = [];
	try {
		const parsed: unknown = JSON.parse(String(row.triggers ?? "[]"));
		if (Array.isArray(parsed)) triggers = parsed as RoutineTrigger[];
	} catch {
		// 坏 JSON 当无触发器：任务不会响，但档案可改
	}
	const untilNote =
		row.until_note === null || row.until_note === undefined ? "" : String(row.until_note).trim();
	const maxRunsRaw = Number(row.max_runs);
	return {
		id: String(row.id),
		partnerId: String(row.partner_id),
		name: String(row.name),
		prompt: String(row.prompt ?? ""),
		triggers,
		sessionMode: row.session_mode === "fresh" ? "fresh" : "persistent",
		enabled: Number(row.enabled ?? 0) === 1,
		...(untilNote ? { until: { note: untilNote } } : {}),
		...(Number.isFinite(maxRunsRaw) && maxRunsRaw > 0
			? { maxRuns: Math.floor(maxRunsRaw) }
			: {}),
		revision: Number(row.revision ?? 1),
		createdAt: String(row.created_at ?? ""),
		updatedAt: String(row.updated_at ?? ""),
	};
}

function toLink(row: Record<string, unknown>): PartnerSessionLinkRow {
	return {
		partnerId: String(row.partner_id),
		role: String(row.role) as PartnerSessionLinkRow["role"],
		routeKey: row.route_key === null || row.route_key === undefined ? null : String(row.route_key),
		sessionId: Number(row.session_id),
		appliedVersion:
			row.applied_version === null || row.applied_version === undefined
				? null
				: Number(row.applied_version),
		createdAt: String(row.created_at ?? ""),
	};
}

function toGroup(
	row: Record<string, unknown>,
	members: GroupRow["members"],
): GroupRow {
	const kind = String(row.responder_kind ?? "member") as GroupResponderKind;
	return {
		id: String(row.id),
		name: String(row.name),
		avatar:
			row.avatar === null || row.avatar === undefined || String(row.avatar) === ""
				? null
				: String(row.avatar),
		notice: String(row.notice ?? ""),
		responderKind: kind === "everyone" || kind === "mentions" ? kind : "member",
		responderPartnerId:
			row.responder_partner_id === null || row.responder_partner_id === undefined
				? null
				: String(row.responder_partner_id),
		members,
		createdAt: String(row.created_at ?? ""),
		updatedAt: String(row.updated_at ?? ""),
	};
}

/**
 * 群消息附件 JSON → 数组。坏 JSON / 非数组当无附件；单个坏项跳过（不抛）。
 * 2026-12-07 群聊附件：附件随消息存，读侧容错优先于严格失败。
 */
function toGroupAttachments(raw: unknown): GroupAttachment[] | undefined {
	if (typeof raw !== "string" || !raw.trim()) return undefined;
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return undefined;
	}
	if (!Array.isArray(parsed)) return undefined;
	const attachments: GroupAttachment[] = [];
	for (const item of parsed) {
		const result = GroupAttachmentSchema.safeParse(item);
		if (result.success) attachments.push(result.data);
	}
	return attachments.length ? attachments : undefined;
}

function toGroupMessage(row: Record<string, unknown>): GroupMessageRow {
	return {
		id: String(row.id),
		groupId: String(row.group_id),
		seq: Number(row.seq),
		kind: String(row.kind) === "system" ? "system" : "message",
		authorKind: ((): "user" | "partner" | "system" => {
			const raw = String(row.author_kind ?? "system");
			return raw === "user" || raw === "partner" ? raw : "system";
		})(),
		authorId: row.author_id === null || row.author_id === undefined ? null : String(row.author_id),
		authorName: String(row.author_name ?? ""),
		content: String(row.content ?? ""),
		attachments: toGroupAttachments(row.attachments),
		at: String(row.at ?? ""),
		roundId: row.round_id === null || row.round_id === undefined ? null : String(row.round_id),
	};
}

function defaultSoul(name: string): string {
	return [
		`# ${name}`,
		"",
		"<!-- SOUL.md：这个执事是谁。改这里的正文，下一轮生效（版本快照在 partners.sqlite）。",
		"     写什么：性格、说话方式、在意的边界、长期在做的事。单文件 64KB 上限。 -->",
		"",
		`你是${name}，一个和一个具体的人长期相处的执事。`,
		"说话直接、克制、就事论事；不堆情绪词，不说教。",
		"涉及真实文件、数据、日程的事先用工具去看，不许凭印象编造。",
	].join("\n");
}

export { defaultSoul, store, toDisabledTools, toGroup, toGroupMessage, toLink, toPartner, toProjectIds, toRoutine, toToolNames };
