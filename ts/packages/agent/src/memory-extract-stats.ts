/**
 * 抽取链路体检计数（2026-12-24）。
 *
 * 为什么需要：抽取器在"这轮没抽到"时不留任何痕迹——没配模型、模型解析不出来、
 * 上游报错 / 超时、返回不是 JSON、置信度不够、引文校验拒收，统统静默。
 * 2026-12-24 排查"extract:* 24 天零产出"时，真实情况是：12-13 之后根本没有对话、
 * 12-01~12-13 只有 65 个回合，但**没有任何计数能证明抽取器被调用过**，
 * 于是"没东西可抽"和"链路断了"长得一模一样。
 *
 * 这里只数数（不记对话内容，D8），落 `.data/memory-extract-stats.json` 跨重启累计，
 * 记忆页 / 接口可以直接回答"试了多少次、模型答了多少次、出过几条、最后一次出条是什么时候"。
 *
 * 落盘位置跟记忆库走（`MEMORY_DB_PATH` 同目录）；`MEMORY_EXTRACT_STATS=false` 关掉落盘（纯内存计数）。
 * 读写失败一律静默——体检计数绝不能影响对话。
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export interface MemoryExtractStats {
	/** 抽取器被调用的回合数。 */
	attempts: number;
	/** 模型真的返回了文本的次数。 */
	modelAnswered: number;
	/** 没拿到模型文本的次数（没配置 / faux / 模型解析不出 / 报错 / 超时）。 */
	modelNull: number;
	/** 其中属于报错 / 超时 / 上游 error 的次数。 */
	modelError: number;
	/** 产出的候选总数。 */
	candidates: number;
	preferences: number;
	experiences: number;
	episodes: number;
	/** 一条都没抽到的回合数。 */
	zeroTurns: number;
	/** 当前连续零产出回合数（出一条就归零）。 */
	zeroStreak: number;
	/** 结算时按设计**根本没进抽取**的回合数（2026-12-24）：任务专线 / 本轮没跑完 / 记忆引擎关着。 */
	skipTaskConversation: number;
	skipNotDone: number;
	skipMemoryDisabled: number;
	lastAttemptAt: string | null;
	lastCandidateAt: string | null;
	/** 最近一次没拿到模型文本的原因（枚举，不含正文）。 */
	lastNullReason: string | null;
}

const EMPTY: MemoryExtractStats = {
	attempts: 0,
	modelAnswered: 0,
	modelNull: 0,
	modelError: 0,
	candidates: 0,
	preferences: 0,
	experiences: 0,
	episodes: 0,
	zeroTurns: 0,
	zeroStreak: 0,
	skipTaskConversation: 0,
	skipNotDone: 0,
	skipMemoryDisabled: 0,
	lastAttemptAt: null,
	lastCandidateAt: null,
	lastNullReason: null,
};

let cache: MemoryExtractStats | null = null;

function statsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	const raw = (env.MEMORY_EXTRACT_STATS ?? "").trim().toLowerCase();
	if (!raw) return true;
	return !["0", "false", "off", "no"].includes(raw);
}

export function memoryExtractStatsPath(env: NodeJS.ProcessEnv = process.env): string {
	const override = env.MEMORY_EXTRACT_STATS_FILE?.trim();
	if (override) return override;
	const dbPath = env.MEMORY_DB_PATH ?? ".data/memory.db";
	return join(dirname(dbPath), "memory-extract-stats.json");
}

function load(): MemoryExtractStats {
	if (cache) return cache;
	cache = { ...EMPTY };
	if (!statsEnabled()) return cache;
	try {
		const parsed = JSON.parse(readFileSync(memoryExtractStatsPath(), "utf8")) as Partial<MemoryExtractStats>;
		for (const key of Object.keys(EMPTY) as Array<keyof MemoryExtractStats>) {
			const value = parsed[key];
			if (typeof EMPTY[key] === "number") {
				if (typeof value === "number" && Number.isFinite(value)) {
					(cache[key] as number) = value;
				}
			} else if (typeof value === "string" || value === null) {
				(cache[key] as string | null) = value;
			}
		}
	} catch {
		// 没有文件 / 读不懂 = 从零开始
	}
	return cache;
}

function persist(): void {
	if (!statsEnabled()) return;
	const path = memoryExtractStatsPath();
	const tmp = `${path}.${process.pid}.tmp`;
	try {
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(tmp, `${JSON.stringify(cache ?? EMPTY, null, 2)}\n`, "utf8");
		renameSync(tmp, path);
	} catch {
		// 落盘失败不影响对话
	}
}

/** 当前累计计数（只读快照）。 */
export function memoryExtractStats(): MemoryExtractStats {
	return { ...load() };
}

/** 测试用：清零（含磁盘）。 */
export function resetMemoryExtractStats(): void {
	cache = { ...EMPTY };
	persist();
}

export function noteExtractAttempt(at = new Date()): void {
	const stats = load();
	stats.attempts += 1;
	stats.lastAttemptAt = at.toISOString();
	persist();
}

/** 结算时按设计没进抽取（2026-12-24）：不记内容，只记原因计数。 */
export function noteExtractSkipped(reason: "task_conversation" | "not_done" | "memory_disabled"): void {
	const stats = load();
	if (reason === "task_conversation") stats.skipTaskConversation += 1;
	else if (reason === "not_done") stats.skipNotDone += 1;
	else stats.skipMemoryDisabled += 1;
	persist();
}

export function noteExtractModelAnswered(): void {
	const stats = load();
	stats.modelAnswered += 1;
	persist();
}

/** reason 是不含正文的枚举，如 `no_llm_config` / `faux` / `model_not_resolved` / `upstream_error` / `timeout`。 */
export function noteExtractModelNull(reason: string): void {
	const stats = load();
	stats.modelNull += 1;
	if (reason === "upstream_error" || reason === "timeout" || reason === "aborted") stats.modelError += 1;
	stats.lastNullReason = reason;
	persist();
}

export function noteExtractOutcome(counts: { preferences: number; experiences: number; episodes: number }): void {
	const stats = load();
	const total = counts.preferences + counts.experiences + counts.episodes;
	stats.preferences += counts.preferences;
	stats.experiences += counts.experiences;
	stats.episodes += counts.episodes;
	stats.candidates += total;
	if (total > 0) {
		stats.zeroStreak = 0;
		stats.lastCandidateAt = new Date().toISOString();
	} else {
		stats.zeroTurns += 1;
		stats.zeroStreak += 1;
	}
	persist();
}
