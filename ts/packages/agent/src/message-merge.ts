/**
 * 消息合并 + 去重（2026-12-14，方案 §6.7）。
 *
 * 三层：
 *   1. 纯计划器 `planMessageMerge()`：不碰数据库，输入两侧 entry 快照，输出移动/重复清单；
 *   2. 存储执行器 `applyMessageMerge()`：只做校验、单事务 UPDATE、返回影响行数；
 *   3. 迁移日志 `runMessageMerge()`：按 mergeId 幂等，记录 moved/duplicates/originalValues。
 *
 * 去重口径（刻意为之）：
 *   - **源内只按 entry id 去重**，同正文不同时间戳的周触发 / 空错误重试一律保留；
 *   - 跨目标用“任务感知指纹多重集”：指纹含 kind / role / 正文 / 工具字段 / timestamp /
 *     byTaskId / data；目标已有 1 条同指纹，只跳过源里 1 条，其余仍迁移；
 *   - **禁止正文级去重**。
 *
 * 能力边界（v1）：
 *   - 只实现 `move`（改 `entries.conversation_id`），不支持 `copy` 的源清理；
 *   - 不支持跨库、不支持在线并发写；执行前要求服务停写/独占锁；
 *   - 不修改 `commit_seq` / `record_ids` / `conversations` / `sqlite_sequence`；
 *   - **列与 record JSON 必须同时改**（方案 §6.2/§6.4）：durable 1.8 的 `entries.record`
 *     里也有一份 `conversationId`，读取路径会在两处之间做校验（按会话读 entry 用
 *     record 里的值比对，按会话扫描用列过滤）。只改列会造成“源会话仍读得到、目标会话
 *     读不到”的错乱；这里在同一事务里用 `json_set(record, '$.conversationId', CAST(? AS INTEGER))` 更新，
 *     保留其它字段与键顺序，并在提交前校验两处都等于目标。
 *   - 失败中止条件：源=目标、`head` 指向仍留在源里的 entry、计数/影响行数不符、
 *     列与 record 校验不一致、事务中途抛错。
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

/** v1 只实现 `move`；`copy` 仅保留类型位，计划器会明确拒绝。 */
export type MergeMode = "move" | "copy";

export interface MergeMessage {
	role?: string;
	content?: unknown;
	timestamp?: number;
	toolCallId?: string;
	toolName?: string;
	name?: string;
	arguments?: unknown;
	output?: unknown;
	[key: string]: unknown;
}

export interface MergeEntryRecord {
	id?: number;
	conversationId?: number;
	kind: string;
	model?: readonly MergeMessage[];
	data?: unknown;
	byTaskId?: number;
	head?: number;
	timestamp?: number;
}

export interface StoredEntry {
	id: number;
	conversationId: number;
	head: number | null;
	commitSeq?: number;
	record: MergeEntryRecord;
}

export type MergeAllowlist = readonly number[] | ((entry: StoredEntry) => boolean);

export interface MessageMergePlanInput {
	sourceConversationId: number;
	targetConversationId: number;
	sourceEntries: readonly StoredEntry[];
	targetEntries: readonly StoredEntry[];
	allowlist: MergeAllowlist;
	mode?: MergeMode;
}

export interface MessageMergePlan {
	mergeId: string;
	sourceConversationId: number;
	targetConversationId: number;
	mode: MergeMode;
	/** v1 恒为 true（计划器已拒绝 copy）；留给调用方做防御。 */
	readonly moveOnly: true;
	/** 实际选中并真正要移动的 entry id（源内按 id 去重后） */
	allowlist: number[];
	moves: number[];
	/** 目标已有同指纹、按多重集跳过、**留在源里**的 entry id */
	duplicates: number[];
	skipped: number[];
	warnings: string[];
	expectedCounts: {
		sourceBefore: number;
		sourceAfter: number;
		targetBefore: number;
		targetAfter: number;
		duplicates: number;
	};
}

export class MessageMergeError extends Error {
	constructor(
		readonly code:
			| "source_equals_target"
			| "copy_unsupported"
			| "head_cross_source"
			| "count_mismatch"
			| "update_failed",
		message: string,
	) {
		super(message);
		this.name = "MessageMergeError";
	}
}

// ── 纯工具 ────────────────────────────────────────────────

/** 递归按 key 排序的 JSON：同样内容永远同字节。 */
export function stableJson(value: unknown): string {
	if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
	if (Array.isArray(value)) return `[${value.map((item) => stableJson(item)).join(",")}]`;
	const object = value as Record<string, unknown>;
	const keys = Object.keys(object).sort();
	return `{${keys.map((key) => `${JSON.stringify(key)}:${stableJson(object[key])}`).join(",")}}`;
}

function textOfContent(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const pieces: string[] = [];
	for (const part of content) {
		if (typeof part === "string") {
			pieces.push(part);
			continue;
		}
		if (part && typeof part === "object") {
			const record = part as Record<string, unknown>;
			if (typeof record.text === "string") pieces.push(record.text);
		}
	}
	return pieces.join("");
}

function normalizeText(text: string): string {
	return text.replace(/\r\n?/g, "\n").trim();
}

function toolSignature(model: readonly MergeMessage[]): unknown[] {
	const signature: unknown[] = [];
	for (const message of model) {
		const direct: Record<string, unknown> = {};
		for (const key of ["toolCallId", "toolName", "name", "arguments", "output"]) {
			if (message[key] !== undefined) direct[key] = message[key];
		}
		if (Object.keys(direct).length > 0) signature.push(direct);
		const content = Array.isArray(message.content) ? message.content : [];
		for (const part of content) {
			if (!part || typeof part !== "object") continue;
			const record = part as Record<string, unknown>;
			const toolPart: Record<string, unknown> = {};
			for (const key of [
				"toolCallId",
				"toolName",
				"name",
				"arguments",
				"args",
				"input",
				"output",
				"result",
			]) {
				if (record[key] !== undefined) toolPart[key] = record[key];
			}
			if (Object.keys(toolPart).length > 0) signature.push(toolPart);
		}
	}
	return signature;
}

/**
 * 任务感知指纹：正文只取 model[0]，再带工具字段 / timestamp / byTaskId / data。
 * 三条正文相同的周触发（timestamp 不同）和四条空错误重试（timestamp 不同）不会互相碰撞。
 */
export function mergeFingerprint(entry: StoredEntry): string {
	const record = entry.record;
	const model = Array.isArray(record.model) ? record.model : [];
	const first = model[0] ?? null;
	const payload = {
		kind: record.kind ?? "",
		role: first?.role ?? null,
		text: first ? normalizeText(textOfContent(first.content)) : "",
		tools: toolSignature(model),
		timestamp: (first?.timestamp ?? record.timestamp ?? null) as number | null,
		byTaskId: record.byTaskId ?? null,
		data: record.data ?? null,
	};
	return createHash("sha256").update(stableJson(payload)).digest("hex");
}

function selectedIds(
	sourceEntries: readonly StoredEntry[],
	allowlist: MergeAllowlist,
): { ids: number[]; skipped: number[]; warnings: string[] } {
	const sourceById = new Map<number, StoredEntry>();
	for (const entry of sourceEntries) sourceById.set(entry.id, entry);
	const warnings: string[] = [];
	if (typeof allowlist === "function") {
		const ids = [...sourceById.values()]
			.filter((entry) => allowlist(entry))
			.map((entry) => entry.id)
			.sort((a, b) => a - b);
		return { ids, skipped: [], warnings };
	}
	const ids: number[] = [];
	const skipped: number[] = [];
	const seen = new Set<number>();
	for (const raw of allowlist) {
		const id = Number(raw);
		if (!Number.isInteger(id) || id <= 0) {
			skipped.push(id);
			continue;
		}
		if (!sourceById.has(id)) {
			skipped.push(id);
			warnings.push(`entry ${id} 不在源会话里，已跳过`);
			continue;
		}
		if (seen.has(id)) continue;
		seen.add(id);
		ids.push(id);
	}
	ids.sort((a, b) => a - b);
	return { ids, skipped, warnings };
}

/** 纯计划器：不碰数据库。 */
export function planMessageMerge(input: MessageMergePlanInput): MessageMergePlan {
	if (input.sourceConversationId === input.targetConversationId) {
		throw new MessageMergeError("source_equals_target", "源会话和目标会话相同，拒绝自我移动");
	}
	const mode = input.mode ?? "move";
	if (mode !== "move") {
		throw new MessageMergeError("copy_unsupported", "v1 只支持 move；copy 需要先解决源清理与 byTaskId 丢失");
	}
	const { ids, skipped, warnings } = selectedIds(input.sourceEntries, input.allowlist);
	const sourceById = new Map(input.sourceEntries.map((entry) => [entry.id, entry]));
	const candidates = ids
		.map((id) => sourceById.get(id))
		.filter((entry): entry is StoredEntry => Boolean(entry));

	// 目标指纹多重集：只减计数，不按正文合并。
	const targetCounts = new Map<string, number>();
	for (const entry of input.targetEntries) {
		const fingerprint = mergeFingerprint(entry);
		targetCounts.set(fingerprint, (targetCounts.get(fingerprint) ?? 0) + 1);
	}

	const moves: number[] = [];
	const duplicates: number[] = [];
	for (const entry of candidates) {
		const fingerprint = mergeFingerprint(entry);
		const remaining = targetCounts.get(fingerprint) ?? 0;
		if (remaining > 0) {
			targetCounts.set(fingerprint, remaining - 1);
			duplicates.push(entry.id);
			continue;
		}
		moves.push(entry.id);
	}

	// head 不能指向“仍留在源里”的 entry；否则移动后活跃上下文会跨源。
	const moveSet = new Set(moves);
	for (const entry of candidates) {
		if (!moveSet.has(entry.id)) continue;
		if (entry.head !== null && entry.head !== undefined && !moveSet.has(entry.head)) {
			throw new MessageMergeError(
				"head_cross_source",
				`entry ${entry.id} 的 head=${entry.head} 不随本次移动；移动后会跨源，拒绝`,
			);
		}
	}

	const mergeId = createHash("sha256")
		.update(
			stableJson({
				source: input.sourceConversationId,
				target: input.targetConversationId,
				mode,
				allowlist: ids,
			}),
		)
		.digest("hex");

	return {
		mergeId,
		sourceConversationId: input.sourceConversationId,
		targetConversationId: input.targetConversationId,
		mode,
		moveOnly: true,
		allowlist: ids,
		moves,
		duplicates,
		skipped,
		warnings,
		expectedCounts: {
			sourceBefore: input.sourceEntries.length,
			sourceAfter: input.sourceEntries.length - moves.length,
			targetBefore: input.targetEntries.length,
			targetAfter: input.targetEntries.length + moves.length,
			duplicates: duplicates.length,
		},
	};
}

// ── 存储执行器 ────────────────────────────────────────────

export interface MergeDatabase {
	prepare(sql: string): {
		all(...params: Array<string | number | null>): unknown[];
		run(...params: Array<string | number | null>): { changes: number | bigint };
	};
	exec(sql: string): void;
}

export function readStoredEntries(db: MergeDatabase, conversationId: number): StoredEntry[] {
	const rows = db
		.prepare(
			"SELECT id, conversation_id, head, commit_seq, record FROM entries WHERE conversation_id = ? ORDER BY id",
		)
		.all(conversationId) as Array<Record<string, unknown>>;
	return rows.map((row) => ({
		id: Number(row.id),
		conversationId: Number(row.conversation_id),
		head: row.head === null || row.head === undefined ? null : Number(row.head),
		commitSeq: row.commit_seq === undefined ? undefined : Number(row.commit_seq),
		record: JSON.parse(String(row.record)) as MergeEntryRecord,
	}));
}

function countEntries(db: MergeDatabase, conversationId: number): number {
	const rows = db
		.prepare("SELECT COUNT(*) AS count FROM entries WHERE conversation_id = ?")
		.all(conversationId) as Array<{ count?: unknown }>;
	return Number(rows[0]?.count ?? 0);
}

export interface ApplyMergeOptions {
	dryRun?: boolean;
	/** 测试注入：事务提交前的钩子；抛错必须触发回滚。 */
	beforeCommit?: () => void;
}

export interface ApplyMergeResult {
	applied: boolean;
	changes: number;
}

/**
 * 单事务移动：一条 `UPDATE ... WHERE id IN (白名单) AND conversation_id = 源`，
 * 同一句里用 `json_set` 把 record JSON 的 `conversationId` 一并改成目标。
 *
 * 白名单 = `plan.moves`（`plan.allowlist` 去掉判定为重复的条目），影响行数必须等于它；
 * 更新后再校验两处都等于目标。任何不符 → 整体回滚。
 */
export function applyMessageMerge(
	db: MergeDatabase,
	plan: MessageMergePlan,
	options: ApplyMergeOptions = {},
): ApplyMergeResult {
	if (options.dryRun) return { applied: false, changes: 0 };

	const sourceBefore = countEntries(db, plan.sourceConversationId);
	const targetBefore = countEntries(db, plan.targetConversationId);
	if (
		sourceBefore !== plan.expectedCounts.sourceBefore ||
		targetBefore !== plan.expectedCounts.targetBefore
	) {
		throw new MessageMergeError(
			"count_mismatch",
			`执行前计数与计划不一致（源 ${sourceBefore}/${plan.expectedCounts.sourceBefore}，目标 ${targetBefore}/${plan.expectedCounts.targetBefore}）`,
		);
	}

	let changes = 0;
	db.exec("BEGIN IMMEDIATE");
	try {
		const moveIds = plan.moves;
		if (moveIds.length > 0) {
			const placeholders = moveIds.map(() => "?").join(", ");
			// `json_set` 只替换 `$.conversationId` 的值，其它字段与键顺序原样保留。
			// `CAST(... AS INTEGER)`：JSON1 没有列亲和性，直接绑 JS number 会写成 `3971.0`。
			// 源会话的 record 也必须写着源（而不是第三个值），否则宁可中止不猜。
			const update = db.prepare(
				`UPDATE entries SET conversation_id = ?, record = json_set(record, '$.conversationId', CAST(? AS INTEGER)) ` +
					`WHERE id IN (${placeholders}) AND conversation_id = ? ` +
					`AND json_extract(record, '$.conversationId') = ?`,
			);
			const result = update.run(
				plan.targetConversationId,
				plan.targetConversationId,
				...moveIds,
				plan.sourceConversationId,
				plan.sourceConversationId,
			);
			if (Number(result.changes) !== moveIds.length) {
				throw new MessageMergeError(
					"update_failed",
					`移动 ${moveIds.length} 条，实际影响 ${String(result.changes)} 行；有 entry 不在源会话或 record 与列不一致`,
				);
			}
			const verify = db
				.prepare(
					`SELECT COUNT(*) AS count FROM entries WHERE id IN (${placeholders}) ` +
						`AND conversation_id = ? AND json_extract(record, '$.conversationId') = ?`,
				)
				.all(...moveIds, plan.targetConversationId, plan.targetConversationId) as Array<{
				count?: unknown;
			}>;
			const consistent = Number(verify[0]?.count ?? 0);
			if (consistent !== moveIds.length) {
				throw new MessageMergeError(
					"update_failed",
					`更新后列与 record 一致的有 ${consistent}/${moveIds.length} 条，回滚`,
				);
			}
			changes = moveIds.length;
		}
		options.beforeCommit?.();
		const sourceAfter = countEntries(db, plan.sourceConversationId);
		const targetAfter = countEntries(db, plan.targetConversationId);
		if (
			sourceAfter !== plan.expectedCounts.sourceAfter ||
			targetAfter !== plan.expectedCounts.targetAfter
		) {
			throw new MessageMergeError(
				"count_mismatch",
				`执行后计数与计划不一致（源 ${sourceAfter}/${plan.expectedCounts.sourceAfter}，目标 ${targetAfter}/${plan.expectedCounts.targetAfter}）`,
			);
		}
		db.exec("COMMIT");
		return { applied: true, changes };
	} catch (error) {
		db.exec("ROLLBACK");
		throw error;
	}
}

// ── 迁移日志 / 幂等入口 ──────────────────────────────────

export interface MessageMergeLog {
	version: 1;
	mergeId: string;
	sourceConversationId: number;
	targetConversationId: number;
	mode: MergeMode;
	status: "done" | "failed";
	allowlist: number[];
	moved: number[];
	duplicates: number[];
	skipped: number[];
	/** entry id → 移动前的 conversation_id（反向修复用） */
	originalValues: Record<string, number>;
	expectedCounts: MessageMergePlan["expectedCounts"];
	startedAt: string;
	endedAt: string;
	reason?: string;
}

export function mergeLogPath(logDir: string, mergeId: string): string {
	return join(logDir, `${mergeId}.json`);
}

export function readMergeLog(logDir: string, mergeId: string): MessageMergeLog | null {
	const path = mergeLogPath(logDir, mergeId);
	if (!existsSync(path)) return null;
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8")) as MessageMergeLog;
		if (parsed?.version !== 1 || parsed.mergeId !== mergeId) return null;
		return parsed;
	} catch {
		return null;
	}
}

export function writeMergeLog(logDir: string, log: MessageMergeLog): string {
	mkdirSync(logDir, { recursive: true });
	const path = mergeLogPath(logDir, log.mergeId);
	const temp = `${path}.tmp`;
	writeFileSync(temp, `${JSON.stringify(log, null, 2)}\n`, "utf8");
	renameSync(temp, path);
	return path;
}

export interface MessageMergeRunOptions {
	dbPath: string;
	sourceConversationId: number;
	targetConversationId: number;
	allowlist: MergeAllowlist;
	mode?: MergeMode;
	/** 默认 `<db 所在目录>/migrations/`。 */
	logDir?: string;
	dryRun?: boolean;
	beforeCommit?: () => void;
	now?: () => Date;
}

export interface MessageMergeRunResult {
	status: "planned" | "applied" | "already-done" | "failed";
	plan: MessageMergePlan;
	logPath?: string;
	changes?: number;
	reason?: string;
}

/**
 * 幂等入口：先读日志；`done` = already-done。失败时写 `failed` 日志（保留原因），
 * 重跑时日志不是 done 就继续按当前源/目标重新计划，只补齐缺失部分。
 */
export function runMessageMerge(options: MessageMergeRunOptions): MessageMergeRunResult {
	const db = new DatabaseSync(options.dbPath);
	try {
		const sourceEntries = readStoredEntries(db, options.sourceConversationId);
		const targetEntries = readStoredEntries(db, options.targetConversationId);
		const plan = planMessageMerge({
			sourceConversationId: options.sourceConversationId,
			targetConversationId: options.targetConversationId,
			sourceEntries,
			targetEntries,
			allowlist: options.allowlist,
			mode: options.mode,
		});
		const logDir = options.logDir ?? join(dirname(options.dbPath), "migrations");
		const existing = readMergeLog(logDir, plan.mergeId);
		if (existing?.status === "done") {
			return { status: "already-done", plan, logPath: mergeLogPath(logDir, plan.mergeId) };
		}
		if (options.dryRun) {
			return { status: "planned", plan };
		}
		if (plan.moves.length === 0 && plan.duplicates.length === 0) {
			// 没有可动的条目（allowlist 全不在源里）：不写 done 日志，下次仍按实际状态重算。
			return { status: "already-done", plan, logPath: mergeLogPath(logDir, plan.mergeId) };
		}

		const startedAt = (options.now?.() ?? new Date()).toISOString();
		try {
			const applied = applyMessageMerge(db, plan, {
				beforeCommit: options.beforeCommit,
			});
			const endedAt = (options.now?.() ?? new Date()).toISOString();
			const log: MessageMergeLog = {
				version: 1,
				mergeId: plan.mergeId,
				sourceConversationId: plan.sourceConversationId,
				targetConversationId: plan.targetConversationId,
				mode: plan.mode,
				status: "done",
				allowlist: plan.allowlist,
				moved: plan.moves,
				duplicates: plan.duplicates,
				skipped: plan.skipped,
				originalValues: Object.fromEntries(
					plan.moves.map((id) => [String(id), plan.sourceConversationId]),
				),
				expectedCounts: plan.expectedCounts,
				startedAt,
				endedAt,
			};
			const logPath = writeMergeLog(logDir, log);
			return { status: "applied", plan, logPath, changes: applied.changes };
		} catch (error) {
			const endedAt = (options.now?.() ?? new Date()).toISOString();
			const log: MessageMergeLog = {
				version: 1,
				mergeId: plan.mergeId,
				sourceConversationId: plan.sourceConversationId,
				targetConversationId: plan.targetConversationId,
				mode: plan.mode,
				status: "failed",
				allowlist: plan.allowlist,
				moved: [],
				duplicates: plan.duplicates,
				skipped: plan.skipped,
				originalValues: {},
				expectedCounts: plan.expectedCounts,
				startedAt,
				endedAt,
				reason: error instanceof Error ? error.message : String(error),
			};
			const logPath = writeMergeLog(logDir, log);
			return {
				status: "failed",
				plan,
				logPath,
				reason: log.reason,
			};
		}
	} finally {
		db.close();
	}
}
