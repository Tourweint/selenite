/**
 * 自主动作审计时间线（2026-12-20 阶段 4.5）：纯逻辑 + 归档读取。
 *
 * - 时间解析：epoch ms 或 ISO 8601；
 * - 范围上限：时间线 31 天、导出 366 天、导出行数 200,000；
 * - 归档读取：扫描 `event_log-*.jsonl`（文件名是「删除当月」不是「事件当月」），
 *   必须逐行按行内 `at` 过滤，不能按文件名猜月份；
 * - 投影：归档行带 `id` / `scopeId`，导出前一律投影掉（不暴露内部标识）；
 * - 失败口径：归档文件不存在 = 0 行；文件读失败 / 坏行 → 抛错（端点 503，绝不静默缺行）。
 */

import { existsSync, readdirSync as fsReaddirSync, readFileSync as fsReadFileSync, statSync as fsStatSync } from "node:fs";
import { basename, join } from "node:path";
import type { AuditLine, EventKind, EventScope } from "./event-log.ts";

const DAY_MS = 24 * 60 * 60 * 1_000;
export const AUDIT_TIMELINE_DEFAULT_RANGE_MS = DAY_MS;
export const AUDIT_TIMELINE_MAX_RANGE_MS = 31 * DAY_MS;
export const AUDIT_EXPORT_MAX_RANGE_MS = 366 * DAY_MS;
export const AUDIT_EXPORT_MAX_ROWS = 200_000;

/** epoch ms（数字串）或 ISO 8601 → epoch ms；非法 / 空 → null。 */
export function parseAuditTime(raw: unknown): number | null {
	if (typeof raw !== "string") return null;
	const text = raw.trim();
	if (!text) return null;
	if (/^-?\d+$/.test(text)) {
		const value = Number(text);
		if (!Number.isSafeInteger(value) || value < 0) return null;
		return value;
	}
	if (text.startsWith("-")) return null;
	const parsed = Date.parse(text);
	return Number.isFinite(parsed) ? Math.floor(parsed) : null;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export interface ArchiveAuditDeps {
	existsSync: (path: string) => boolean;
	readdirSync: (path: string) => string[];
	statSync: (path: string) => { isFile(): boolean };
	readFileSync: (path: string, encoding: "utf8") => string;
}

function parseArchiveAt(raw: unknown): number | null {
	if (typeof raw === "number") {
		return Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : null;
	}
	return parseAuditTime(raw);
}

/**
 * 读取归档目录内所有 `event_log-*.jsonl`，按行内 `at` 过滤 `[from, to]`，
 * 投影成 `AuditLine`（不带 `id` / `scopeId`）。目录不存在 = 空；坏行 / 读失败抛错。
 */
export function readArchiveAuditLines(
	dir: string,
	from: number,
	to: number,
	deps: Partial<ArchiveAuditDeps> = {},
): AuditLine[] {
	const exists = deps.existsSync ?? existsSync;
	if (!exists(dir)) return [];
	const readdir = deps.readdirSync ?? ((path: string) => fsReaddirSync(path) as unknown as string[]);
	const stat = deps.statSync ?? ((path: string) => fsStatSync(path));
	const readFile = deps.readFileSync ?? ((path: string, encoding: "utf8") => fsReadFileSync(path, encoding));

	const names = readdir(dir)
		.filter((name) => /^event_log-.*\.jsonl$/.test(name))
		.sort();
	const lines: AuditLine[] = [];
	for (const name of names) {
		const file = join(dir, name);
		if (!stat(file).isFile()) continue;
		let raw: string;
		try {
			raw = readFile(file, "utf8");
		} catch {
			throw new Error(`审计归档读取失败：${basename(file)}`);
		}
		const rows = raw.split(/\r?\n/);
		for (let index = 0; index < rows.length; index += 1) {
			const line = rows[index]!;
			if (!line.trim()) continue;
			let parsed: unknown;
			try {
				parsed = JSON.parse(line);
			} catch {
				throw new Error(`审计归档行不是合法 JSON：${basename(file)} 第 ${index + 1} 行`);
			}
			if (!isPlainObject(parsed)) {
				throw new Error(`审计归档行不是对象：${basename(file)} 第 ${index + 1} 行`);
			}
			const at = parseArchiveAt(parsed.at);
			if (at === null) {
				throw new Error(`审计归档行 at 非法：${basename(file)} 第 ${index + 1} 行`);
			}
			if (at < from || at > to) continue;
			if (typeof parsed.scope !== "string" || !parsed.scope) {
				throw new Error(`审计归档行缺 scope：${basename(file)} 第 ${index + 1} 行`);
			}
			if (typeof parsed.kind !== "string" || !parsed.kind) {
				throw new Error(`审计归档行缺 kind：${basename(file)} 第 ${index + 1} 行`);
			}
			lines.push({
				at: new Date(at).toISOString(),
				scope: parsed.scope as EventScope,
				kind: parsed.kind as EventKind,
				actor: typeof parsed.actor === "string" ? parsed.actor : null,
				data: isPlainObject(parsed.data) ? parsed.data : null,
				...(typeof parsed.turnId === "string" && parsed.turnId ? { turnId: parsed.turnId } : {}),
			});
		}
	}
	return lines;
}

/**
 * 合并库内与归档的审计行，按 at 升序；同毫秒保持来源内原顺序（库内在前）。
 * 用稳定排序（下标做次键），不依赖运行时排序稳定性。
 */
export function mergeAuditLines(live: AuditLine[], archive: AuditLine[]): AuditLine[] {
	const combined = [...live, ...archive].map((line, index) => ({
		line,
		index,
		at: Date.parse(line.at),
	}));
	combined.sort((a, b) => {
		const left = Number.isFinite(a.at) ? a.at : 0;
		const right = Number.isFinite(b.at) ? b.at : 0;
		return left - right || a.index - b.index;
	});
	return combined.map((entry) => entry.line);
}
