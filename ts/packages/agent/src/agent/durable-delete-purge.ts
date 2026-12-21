/**
 * 永久删除真删的资产清理（2026-12-21）。
 *
 * 账本行由 durable-delete-delete-subtree-rows.ts 同事务删除；本模块处理账本之外的：
 * - 会话作用域记忆（memory.db 的 session:<internalId> scope + 指向被删记忆 id 的晋升建议）；
 * - 服务端附件（attachmentsDir() 内、且删除后不再被任何剩余 entry 引用的文件）；
 * - 任务工作日志（在 server 的任务删除端口里删，不在这里）。
 *
 * 全部为 best-effort：失败只 warn 条数与错误摘要（code / name），**不记文件路径、不记正文**；
 * 不回滚已删会话。调用位置在维护互斥闸内、Harness 关闭后。
 */

import { existsSync, statSync, unlinkSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { contentText } from "@earendil-works/pi-ai";
import { attachmentsDir } from "@lifediary/core/attachment-files";
import { SqliteMemoryStore, scopeKey } from "@lifediary/memory";
import { FILE_MANIFEST_PREFIX, parseFileManifest } from "@lifediary/shared";
import type { NodeSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/node";
import { chunked, placeholders } from "./durable-delete-delete-subtree-rows.ts";
import { getDurableDeletePurgePort } from "./durable-delete-purge-port.ts";

/** 只取错误码 / 类名：fs / sqlite 错误原文可能带路径，日志不能带路径或正文。 */
export function purgeErrorSummary(error: unknown): string {
	if (error && typeof error === "object") {
		const record = error as { code?: unknown; name?: unknown };
		if (typeof record.code === "string" && record.code) return record.code.slice(0, 40);
		if (typeof record.name === "string" && record.name) return record.name.slice(0, 60);
	}
	return "unknown";
}

function attachmentPathsOfModel(model: unknown): string[] {
	if (!Array.isArray(model)) return [];
	const paths: string[] = [];
	for (const message of model) {
		if (!message || typeof message !== "object") continue;
		const content = (message as { content?: unknown }).content;
		if (content === undefined || content === null) continue;
		let text = "";
		try {
			text = contentText(content as Parameters<typeof contentText>[0]);
		} catch {
			continue;
		}
		const { files } = parseFileManifest(text);
		for (const file of files) {
			if (typeof file.path === "string" && file.path) paths.push(file.path);
		}
	}
	return paths;
}

/** 从一条 durable entry 的 record JSON 里取 `[附件]` 清单的路径（坏 JSON / 无清单一律空）。 */
function attachmentPathsOfEntryRecord(raw: string): string[] {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return [];
	}
	if (!parsed || typeof parsed !== "object") return [];
	const model = (parsed as { model?: unknown }).model;
	if (model === undefined) return [];
	return attachmentPathsOfModel(model);
}

/** 删除前：收集本次要删的会话子树 entries 里的附件路径候选（去重前原样返回）。 */
export async function collectAttachmentCandidates(
	db: NodeSqliteDatabase,
	conversationIds: readonly number[],
): Promise<string[]> {
	const paths: string[] = [];
	for (const chunk of chunked(conversationIds)) {
		if (chunk.length === 0) continue;
		const rows = await db.all<{ record: string }>(
			`SELECT record FROM entries WHERE conversation_id IN (${placeholders(chunk.length)})`,
			...chunk,
		);
		for (const row of rows) paths.push(...attachmentPathsOfEntryRecord(String(row.record ?? "")));
	}
	return paths;
}

/** 删除后：扫描剩余 entries 的 `[附件]` 清单（只订阅含清单前缀的 record，避免读全库正文）。 */
async function remainingAttachmentPaths(db: NodeSqliteDatabase): Promise<Set<string>> {
	const refs = new Set<string>();
	const rows = await db.all<{ record: string }>(
		"SELECT record FROM entries WHERE instr(record, ?) > 0",
		FILE_MANIFEST_PREFIX,
	);
	for (const row of rows) {
		for (const path of attachmentPathsOfEntryRecord(String(row.record ?? ""))) {
			refs.add(resolve(path));
		}
	}
	return refs;
}

export interface AttachmentPurgeResult {
	removed: number;
	keptReferenced: number;
	skippedOutside: number;
	failed: number;
}

/**
 * 删附件：只在 `attachmentsDir()` 目录内、且剩余 entries 不再引用该路径时 unlink。
 * 先扫剩余引用再删；扫描失败向上抛（调用方 warn 并放弃删文件，宁可留孤儿也不误删）。
 */
export async function purgeAttachmentCandidates(
	db: NodeSqliteDatabase,
	candidates: readonly string[],
	env: NodeJS.ProcessEnv = process.env,
): Promise<AttachmentPurgeResult> {
	const result: AttachmentPurgeResult = { removed: 0, keptReferenced: 0, skippedOutside: 0, failed: 0 };
	const unique = [...new Set(candidates.filter((value) => typeof value === "string" && value.trim()))];
	if (unique.length === 0) return result;
	const referenced = await remainingAttachmentPaths(db);
	const root = resolve(attachmentsDir(env));
	for (const candidate of unique) {
		const full = resolve(candidate);
		const rel = relative(root, full);
		// 目录外（用户自选路径）、目录自身、跨盘相对路径一律不碰
		if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
			result.skippedOutside += 1;
			continue;
		}
		if (referenced.has(full)) {
			result.keptReferenced += 1;
			continue;
		}
		try {
			if (!existsSync(full)) continue;
			if (!statSync(full).isFile()) continue;
			unlinkSync(full);
			result.removed += 1;
		} catch {
			result.failed += 1;
		}
	}
	return result;
}

export interface MemoryPurgeResult {
	scopes: number;
	records: number;
	documents: number;
	promotionRows: number;
}

/**
 * 硬删子树每个内部会话的 `session:<id>` 记忆 scope（memories / memory_documents / FTS）。
 * 其它 scope（global / partner / project / day / topic）不动。memory.db 不存在则不创建。
 * 指向被删记忆 id 的晋升建议行经端口 best-effort 清掉；端口失败不抬高原调用。
 */
export function purgeSessionScopeMemories(
	internalIds: readonly number[],
	env: NodeJS.ProcessEnv = process.env,
): MemoryPurgeResult {
	const outcome: MemoryPurgeResult = { scopes: 0, records: 0, documents: 0, promotionRows: 0 };
	const dbPath = env.MEMORY_DB_PATH ?? ".data/memory.db";
	if (!dbPath || !existsSync(dbPath)) return outcome;
	const fts = (env.MEMORY_RETRIEVER ?? "").trim().toLowerCase() !== "js";
	const store = new SqliteMemoryStore(dbPath, { fts });
	try {
		const deletedIds: string[] = [];
		for (const id of internalIds) {
			const scope = scopeKey({ type: "session", id: String(id) });
			const purged = store.purgeScope(scope);
			if (purged.records > 0 || purged.documents > 0) outcome.scopes += 1;
			outcome.records += purged.records;
			outcome.documents += purged.documents;
			if (purged.memoryIds.length > 0) deletedIds.push(...purged.memoryIds);
		}
		const port = getDurableDeletePurgePort();
		if (port && deletedIds.length > 0) {
			try {
				outcome.promotionRows = port.purgePromotionRowsByMemoryIds(deletedIds);
			} catch (error) {
				console.warn(
					`[chat-delete] 晋升建议清理失败（会话已删）：memoryIds=${deletedIds.length} code=${purgeErrorSummary(error)}`,
				);
			}
		}
		return outcome;
	} finally {
		try {
			store.close();
		} catch {
			/* 关闭失败不影响已删数据与调用方 */
		}
	}
}
