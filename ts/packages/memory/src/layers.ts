/**
 * 记忆四层派生（2026-12-23）：注入层快照、主题画像、每日原始层 markdown。
 *
 * 第一版口径（已拍板）：
 * - **纯模板拼装、零模型**：结果可复现，重算幂等；
 * - 一切派生只从 **active claim**（未作废、未归档、未过期）生成，带来源 id；
 * - 画像与注入摘要**不是新事实**：不写回 `memories`，不参与 supersede 链；
 * - 每日层按 claim `createdAt` 的本地日期一天一个桶。
 */

import { createHash } from "node:crypto";
import type {
	InjectSection,
	MemoryInjectSnapshot,
	MemoryProfile,
	MemoryRecord,
	ProfileCategory,
} from "./types.ts";

export const INJECT_SECTIONS: InjectSection[] = ["memory", "user", "alignment", "people", "groups"];
/**
 * 画像类别（2026-12-24 口径）：`people` / `groups` 由派生产出；
 * `topics` / `shopping` / `travel` **刻意没有生成逻辑**——只预留表与只读端点，
 * 返回空列表，不删表。等有明确的派生规则再补。
 */
export const PROFILE_CATEGORIES: ProfileCategory[] = ["people", "groups", "topics", "shopping", "travel"];

export function localDateKey(value: string | Date): string {
	const date = value instanceof Date ? value : new Date(value);
	if (Number.isNaN(date.getTime())) return "1970-01-01";
	return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

export function sha256Hex(text: string): string {
	return createHash("sha256").update(text, "utf8").digest("hex");
}

export function shortHash(text: string): string {
	return sha256Hex(text).slice(0, 16);
}

/**
 * 快照正文 hash（2026-12-24）：统一按去首尾空白的正文算，与只读派生 md 落盘时的
 * `body.trim()` 对齐——否则尾部换行就会让磁盘校验误报 hash 不一致。
 */
export function contentHash(text: string): string {
	return shortHash(text.trim());
}

function oneLine(text: string): string {
	return String(text ?? "").replace(/\s+/g, " ").trim();
}

function isExpired(record: MemoryRecord, now: Date): boolean {
	if (record.validUntil) {
		const until = Date.parse(record.validUntil);
		if (Number.isFinite(until) && until <= now.getTime()) return true;
	}
	if (record.expiresAt && record.kind === "intention") {
		const expires = Date.parse(record.expiresAt);
		if (Number.isFinite(expires) && expires <= now.getTime()) return false;
	}
	return false;
}

export function isActiveClaim(record: MemoryRecord, now: Date = new Date()): boolean {
	if (record.supersededBy) return false;
	if (record.archivedAt) return false;
	if (isExpired(record, now)) return false;
	return true;
}

function byNewest(left: MemoryRecord, right: MemoryRecord): number {
	return left.createdAt < right.createdAt ? 1 : left.createdAt > right.createdAt ? -1 : left.id.localeCompare(right.id);
}

function bullet(record: MemoryRecord): string {
	const text = oneLine(record.content);
	return `- ${text}`;
}

function section(title: string, lines: string[]): string {
	if (lines.length === 0) return "";
	return `## ${title}\n\n${lines.join("\n")}`;
}

interface ImpressionEntry {
	subject: string;
	text: string;
	at: string;
	id: string;
}

function parseImpression(record: MemoryRecord): ImpressionEntry | null {
	try {
		const parsed = JSON.parse(record.content) as { subject?: unknown; text?: unknown };
		const text = typeof parsed.text === "string" ? oneLine(parsed.text) : "";
		if (!text) return null;
		const subject = typeof parsed.subject === "string" && parsed.subject.trim() ? parsed.subject.trim() : "unknown";
		return { subject, text, at: record.createdAt, id: record.id };
	} catch {
		return null;
	}
}

function subjectLabel(subject: string): string {
	if (subject === "owner") return "主人";
	return subject;
}

function safeKeyPart(text: string, max = 28): string {
	const cleaned = oneLine(text).replace(/[\\/:*?"<>|#]+/g, " ").trim();
	return (cleaned || "unknown").slice(0, max);
}

function memorySnapshot(scope: string, active: MemoryRecord[], now: Date): MemoryInjectSnapshot {
	const included = active.filter((record) => record.kind !== "work" && record.kind !== "impression");
	const contracts = included.filter((record) => record.kind === "contract").sort(byNewest);
	const facts = included.filter((record) => record.kind === "fact").sort(byNewest);
	const relations = included.filter((record) => record.kind === "entity").sort(byNewest);
	const recentCutoff = now.getTime() - 14 * 24 * 60 * 60 * 1000;
	const recent = included
		.filter((record) => record.kind === "episode" && Date.parse(record.createdAt) >= recentCutoff)
		.sort(byNewest)
		.slice(0, 20);
	// 偏好段刻意不在 MEMORY 快照单列（2026-12-24）：偏好统一由 alignment 快照承载，
	// 避免同一批偏好正文在两份 md 里重复出现。
	const sections = [
		section("定下的规矩", contracts.map(bullet)),
		section("长期事实", facts.map(bullet)),
		section("人物关系", relations.map(bullet)),
		section("近期", recent.map(bullet)),
	].filter(Boolean);
	const body = `# MEMORY\n\n${sections.length ? sections.join("\n\n") : "（暂无）"}\n`;
	const sourceClaimIds = included
		.filter((record) => contracts.includes(record) || facts.includes(record) || relations.includes(record) || recent.includes(record))
		.map((record) => record.id);
	return {
		ownerScope: scope,
		section: "memory",
		contentMd: body,
		sourceClaimIds,
		generatedAt: now.toISOString(),
		hash: contentHash(body),
	};
}

function userSnapshot(scope: string, userProfile: string | undefined, now: Date): MemoryInjectSnapshot {
	const body = String(userProfile ?? "").trim();
	const contentMd = `# USER\n\n${body || "（本人尚未填写「关于我」）"}\n`;
	return {
		ownerScope: scope,
		section: "user",
		contentMd,
		sourceClaimIds: [],
		generatedAt: now.toISOString(),
		hash: contentHash(contentMd),
	};
}

function alignmentSnapshot(scope: string, active: MemoryRecord[], now: Date): MemoryInjectSnapshot {
	const prefs = active
		.filter((record) => record.kind === "preference" && record.scope !== "")
		.sort(byNewest);
	const lines = prefs.map(bullet);
	const contentMd = `# alignment\n\n${lines.length ? lines.join("\n") : "（暂无沟通与相处偏好）"}\n`;
	return {
		ownerScope: scope,
		section: "alignment",
		contentMd,
		sourceClaimIds: prefs.map((record) => record.id),
		generatedAt: now.toISOString(),
		hash: contentHash(contentMd),
	};
}

function peopleIndex(active: MemoryRecord[], now: Date): { snapshot: MemoryInjectSnapshot; profiles: MemoryProfile[] } {
	const impressions = active
		.filter((record) => record.kind === "impression")
		.map(parseImpression)
		.filter((entry): entry is ImpressionEntry => Boolean(entry));
	const entities = active.filter((record) => record.kind === "entity");
	const bySubject = new Map<string, ImpressionEntry[]>();
	for (const entry of impressions) {
		const list = bySubject.get(entry.subject) ?? [];
		list.push(entry);
		bySubject.set(entry.subject, list);
	}

	// 已知主体名（2026-12-24）：除印象里出现过的主体外，把事实 / 情节里点名到已知主体的
	// 记录也收进对应人物画像。纯规则、零模型：只按名字字面命中，不猜新人名。
	const knownNames = new Set<string>(
		impressions.map((entry) => entry.subject).filter((subject) => subject !== "owner" && subject.length >= 2),
	);
	const factMentions = new Map<string, MemoryRecord[]>();
	for (const record of active) {
		if (record.kind !== "fact" && record.kind !== "episode") continue;
		const text = oneLine(record.content);
		for (const name of knownNames) {
			if (text.includes(name)) {
				const list = factMentions.get(name) ?? [];
				list.push(record);
				factMentions.set(name, list);
				break;
			}
		}
	}

	const profiles: MemoryProfile[] = [];
	const indexLines: string[] = [];
	const sourceIds: string[] = [];
	for (const [subject, entries] of [...bySubject.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
		entries.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : a.id.localeCompare(b.id)));
		const factLines = (factMentions.get(subject) ?? []).map((record) => `- ${oneLine(record.content)}`);
		const lines = [...entries.map((entry) => `- ${entry.text}`), ...factLines];
		const contentMd = `# ${subjectLabel(subject)}\n\n${lines.join("\n")}\n`;
		const derivedFrom = [...entries.map((entry) => entry.id), ...(factMentions.get(subject) ?? []).map((record) => record.id)];
		profiles.push({
			ownerScope: "",
			category: "people",
			subjectKey: subject,
			contentMd,
			derivedFrom,
			generatedAt: now.toISOString(),
			status: "active",
		});
		indexLines.push(`- ${subjectLabel(subject)}（${entries.length} 条印象）`);
		sourceIds.push(...derivedFrom);
	}
	for (const record of [...entities].sort(byNewest)) {
		const text = oneLine(record.content);
		const contentMd = `# ${text}\n\n- ${text}\n`;
		profiles.push({
			ownerScope: "",
			category: "people",
			subjectKey: safeKeyPart(text, 40),
			contentMd,
			derivedFrom: [record.id],
			generatedAt: now.toISOString(),
			status: "active",
		});
		indexLines.push(`- ${text}`);
		sourceIds.push(record.id);
	}
	const contentMd = `# 人物索引\n\n${indexLines.length ? indexLines.join("\n") : "（暂无人物条目）"}\n`;
	return {
		snapshot: {
			ownerScope: "",
			section: "people",
			contentMd,
			sourceClaimIds: [...new Set(sourceIds)],
			generatedAt: now.toISOString(),
			hash: contentHash(contentMd),
		},
		profiles,
	};
}

function groupsLayer(active: MemoryRecord[], now: Date): { snapshot: MemoryInjectSnapshot; profiles: MemoryProfile[] } {
	const groupClaims = active
		.filter((record) => record.kind !== "impression" && record.kind !== "work" && /群|group/i.test(record.content))
		.sort(byNewest);
	const profiles: MemoryProfile[] = [];
	const lines: string[] = [];
	for (const record of groupClaims) {
		const text = oneLine(record.content);
		profiles.push({
			ownerScope: "",
			category: "groups",
			subjectKey: safeKeyPart(text, 40),
			contentMd: `# ${text}\n\n- ${text}\n`,
			derivedFrom: [record.id],
			generatedAt: now.toISOString(),
			status: "active",
		});
		lines.push(`- ${text}`);
	}
	const contentMd = `# 群组索引\n\n${lines.length ? lines.join("\n") : "（暂无群组条目）"}\n`;
	return {
		snapshot: {
			ownerScope: "",
			section: "groups",
			contentMd,
			sourceClaimIds: groupClaims.map((record) => record.id),
			generatedAt: now.toISOString(),
			hash: contentHash(contentMd),
		},
		profiles,
	};
}

export interface DerivedLayers {
	snapshots: MemoryInjectSnapshot[];
	profiles: MemoryProfile[];
}

/** 从 scope 的全量记录里派生注入快照与主题画像（纯函数，零模型）。 */
export function deriveLayers(
	scope: string,
	records: MemoryRecord[],
	options: { userProfile?: string; now?: Date } = {},
): DerivedLayers {
	const now = options.now ?? new Date();
	const active = records.filter((record) => isActiveClaim(record, now));
	const people = peopleIndex(active, now);
	const groups = groupsLayer(active, now);
	const snapshots: MemoryInjectSnapshot[] = [
		memorySnapshot(scope, active, now),
		userSnapshot(scope, scope === "global" ? options.userProfile : undefined, now),
		alignmentSnapshot(scope, active, now),
		{ ...people.snapshot, ownerScope: scope },
		{ ...groups.snapshot, ownerScope: scope },
	];
	const profiles = [...people.profiles, ...groups.profiles].map((profile) => ({ ...profile, ownerScope: scope }));
	return { snapshots, profiles };
}

/** 每日层分桶：按 createdAt 的本地日期聚合（一天一个桶）。 */
export function groupByLocalDay(records: MemoryRecord[]): Map<string, MemoryRecord[]> {
	const buckets = new Map<string, MemoryRecord[]>();
	for (const record of records) {
		const day = localDateKey(record.createdAt);
		const list = buckets.get(day) ?? [];
		list.push(record);
		buckets.set(day, list);
	}
	for (const list of buckets.values()) list.sort(byNewest);
	return buckets;
}

export function dailyBuckets(records: MemoryRecord[]): Array<{ date: string; count: number; active: number; superseded: number; archived: number }> {
	const map = groupByLocalDay(records);
	return [...map.entries()]
		.map(([date, list]) => ({
			date,
			count: list.length,
			active: list.filter((record) => isActiveClaim(record)).length,
			superseded: list.filter((record) => Boolean(record.supersededBy)).length,
			archived: list.filter((record) => Boolean(record.archivedAt)).length,
		}))
		.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
}

function claimStatus(record: MemoryRecord): string {
	if (record.supersededBy) return "已作废";
	if (record.archivedAt) return "已归档";
	return "生效中";
}

export function renderDailyMarkdown(scope: string, date: string, records: MemoryRecord[], generatedAt: Date = new Date()): string {
	const bodyLines: string[] = [];
	for (const record of [...records].sort(byNewest)) {
		bodyLines.push(`## ${record.kind} · ${claimStatus(record)}`);
		bodyLines.push("");
		bodyLines.push(oneLine(record.content));
		bodyLines.push("");
		bodyLines.push(`- 时间：${record.createdAt}`);
		if (record.quote) bodyLines.push(`- 原话：${oneLine(record.quote)}`);
		if (record.sourceRef) bodyLines.push(`- 来源：${record.sourceRef}`);
		if (record.supersededBy) {
			bodyLines.push(`- 被取代：${record.supersededBy}${record.supersededAt ? `（${record.supersededAt}）` : ""}`);
		}
		if (record.archivedAt) bodyLines.push(`- 归档：${record.archivedAt}`);
		bodyLines.push("");
	}
	const body = `# 每日记忆 · ${date}\n\n${bodyLines.length ? bodyLines.join("\n").trim() : "（这一天没有记忆）"}\n`;
	return renderReadonlyMarkdown({
		body,
		generatedAt,
		hash: contentHash(body),
		sourceCount: records.length,
		scope,
	});
}

export function renderReadonlyMarkdown(input: {
	body: string;
	generatedAt: Date;
	hash: string;
	sourceCount?: number;
	scope?: string;
}): string {
	const stamp = input.generatedAt.toISOString();
	const meta = [
		`只读派生快照，以数据库为准；不要手改，重算会覆盖`,
		`生成时间：${stamp}`,
		`hash：${input.hash}`,
		...(input.scope ? [`归属：${input.scope}`] : []),
		...(input.sourceCount === undefined ? [] : [`来源 claim：${input.sourceCount} 条`]),
	].join(" · ");
	return `<!-- ${meta} -->\n\n${input.body.trim()}\n`;
}