/**
 * 记忆 JSON 游标读取（2026-12-24 记忆闭环与一致性）。
 *
 * 口径（方案 docs/设计方案/2026-12-24-记忆闭环与一致性.md §3.3）：
 * - DB 是唯一权威；`.data` 下这些 JSON 只是**运行时游标**（夜间状态 / 待决建议 /
 *   任务启停覆盖 / 审计快照），损坏时回落安全默认值，不反推回库。
 * - 损坏（文件存在但 JSON 解析失败 / 形状不对）与「文件缺失」分开记：缺失是常态，
 *   损坏是需要可见的告警——不再只 `console.warn`。
 * - 健康登记只留最近若干条，供夜间状态 / 探针读取；不写正文、不写密钥。
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export interface CursorHealthEvent {
	kind: string;
	path: string;
	at: string;
	reason: string;
}

const MAX_HEALTH_EVENTS = 50;
const healthEvents: CursorHealthEvent[] = [];

export function recordHealth(kind: string, path: string, reason: string): void {
	healthEvents.push({ kind, path, at: new Date().toISOString(), reason: reason.slice(0, 160) });
	if (healthEvents.length > MAX_HEALTH_EVENTS) healthEvents.shift();
	// 可见告警：损坏游标必须在服务日志里抬到 error 级（2026-12-24 之前只 warn）。
	console.error(`[memory] 游标损坏已回落默认值 kind=${kind} reason=${reason.slice(0, 120)}`);
}

export function memoryHealthSummary(): { events: CursorHealthEvent[] } {
	return { events: [...healthEvents] };
}

/** 测试用：清空健康登记。 */
export function resetMemoryHealth(): void {
	healthEvents.length = 0;
}

export interface ReadCursorResult<T> {
	data: T;
	/** true = 文件存在但解析 / 形状失败（已回落默认值并记可见告警）。 */
	corrupt: boolean;
}

/**
 * 读 JSON 游标。`validate` 负责把未知形状收窄成 T；返回 false 视为损坏。
 * 文件不存在 / 读不到 → 回落 `fallback`，corrupt=false（常态）。
 */
export function readJsonCursor<T>(
	path: string,
	fallback: T,
	validate: (parsed: unknown) => T | null,
	kind: string,
): ReadCursorResult<T> {
	let raw: string;
	try {
		raw = readFileSync(path, "utf8");
	} catch {
		return { data: fallback, corrupt: false };
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw) as unknown;
	} catch (error) {
		recordHealth(kind, path, `JSON 解析失败: ${error instanceof Error ? error.message : String(error)}`);
		return { data: fallback, corrupt: true };
	}
	const validated = validate(parsed);
	if (validated === null) {
		recordHealth(kind, path, "JSON 形状不符合预期");
		return { data: fallback, corrupt: true };
	}
	return { data: validated, corrupt: false };
}

/** 原子写游标：先写临时文件再改名，读到的永远是整份 JSON。 */
export function writeJsonCursor(path: string, value: unknown): void {
	mkdirSync(dirname(path), { recursive: true });
	const tmp = `${path}.${process.pid}.tmp`;
	writeFileSync(tmp, JSON.stringify(value, null, 2), "utf8");
	try {
		renameSync(tmp, path);
	} catch (error) {
		// 落盘失败不挡主流程；只记摘要（路径可能含环境前缀，不记正文）。
		console.warn(`[memory] 游标落盘失败 kind=${kindOf(path)}: ${error instanceof Error ? error.message : String(error)}`);
	}
}

function kindOf(path: string): string {
	const parts = path.split(/[\\/]/);
	return parts[parts.length - 1] ?? path;
}
