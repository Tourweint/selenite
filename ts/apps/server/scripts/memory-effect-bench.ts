/**
 * 记忆选型效果评测（2026-12-05）：打分 v2 vs legacy，真实引擎 + 原库只读快照。
 *
 * 只读实验，不改产品源码、不写真实 `.data/memory.db`：
 * - 原库先 `VACUUM INTO` 成一份临时基准快照（一致、无 WAL 尾巴），之后每个
 *   case/条件再从基准快照复制一份独立副本；`recall` 的 `touchRecall` 回写只落在副本。
 * - 召回统一走真实 `MemoryEngine` + `SqliteMemoryStore`，只改
 *   `scoreProfile` / `boostScopes` / `decayDaily` 三个实验变量。
 * - query 两种来源：
 *     cached = `memory-catalog-ab-result-20261205.json` 的 `queryA`（2026-12-04 真模型生成）
 *     live   = 本轮按同一 prompt 重新调 `.env` 里的真实模型生成
 *   默认 both；同一 query 下两档打分共用同一条 query，避免模型波动混进 A/B。
 *
 * 用法（在 ts/ 下；`--key=value` 直接跟在脚本路径后即可）：
 *   pnpm --filter @lifediary/server exec tsx scripts/memory-effect-bench.ts
 *   pnpm --filter @lifediary/server exec tsx scripts/memory-effect-bench.ts --queries=cached
 *   pnpm --filter @lifediary/server exec tsx scripts/memory-effect-bench.ts --queries=question
 *   pnpm --filter @lifediary/server exec tsx scripts/memory-effect-bench.ts --case=case-01 --out=tmp.json
 *
 * `.env` 读取 LLM_BASE_URL / LLM_API_KEY / LLM_MODEL；LLM_BASE_URL 缺省时回退
 * 服务端 provider.ts 的同款默认地址（日志会明确打印），缺 key / model 在 live 模式直接报错。
 * 只打印地址、模型名、耗时、token；不打印 key。
 */

import { createHash } from "node:crypto";
import {
	copyFileSync,
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import {
	MemoryEngine,
	SqliteMemoryStore,
	type ScoreProfile,
} from "@lifediary/memory";

const HERE = dirname(fileURLToPath(import.meta.url));
const SERVER_DIR = resolve(HERE, "..");

const FIXTURE_PATH = join(HERE, "fixtures", "memory-recall-ab-20261205.json");
const QUERY_RESULT_PATH = join(HERE, "fixtures", "memory-catalog-ab-result-20261205.json");
const MEMORY_DB_PATH = join(SERVER_DIR, ".data", "memory.db");
const PROJECTS_DB_PATH = join(SERVER_DIR, ".data", "projects.sqlite");
const ENV_PATH = join(SERVER_DIR, ".env");
const OUT_PATH = (() => {
	const value = argValue("out");
	return value ? resolve(value) : join(HERE, "fixtures", "memory-effect-bench-20261205.json");
})();

const DEFAULT_BASE_URL = "https://dashscope.aliyuncs.com/compatible-mode/v1";
const SYSTEM_PROMPT = "你是项目记忆检索助手。严格按用户要求输出，不要解释。";
const MAX_QUERY_CHARS = 60;
const RECALL_LIMIT = 5;
const FULL_RANK_LIMIT = 200;
/** 主实验时钟（2026-12-04T18:25:42.026Z）：与既有对照/回归用例同一时刻，结果可比。 */
const PINNED_NOW = new Date("2026-12-04T18:25:42.026Z");

/** 兼容 `--key=value` 与 `--key value` 两种写法（pnpm exec 直接透传时常见前者）。 */
function argValue(name: string): string | undefined {
	const prefix = `--${name}=`;
	const inline = process.argv.find((arg) => arg.startsWith(prefix));
	if (inline) return inline.slice(prefix.length).trim();
	const i = process.argv.indexOf(`--${name}`);
	return i >= 0 ? process.argv[i + 1]?.trim() : undefined;
}

const QUERY_SOURCE_ARG = (() => {
	const value = argValue("queries") ?? "both";
	return value === "live" ||
		value === "cached" ||
		value === "question" ||
		value === "all" ||
		value === "both"
		? value
		: "both";
})();
const ONLY_CASE = argValue("case");
const NOW_MODE = (() => {
	const value = argValue("now") ?? "pinned";
	return value === "current" ? "current" : "pinned";
})();
const LIVE_QUERIES =
	QUERY_SOURCE_ARG === "live" || QUERY_SOURCE_ARG === "both" || QUERY_SOURCE_ARG === "all";
const CACHED_QUERIES =
	QUERY_SOURCE_ARG === "cached" || QUERY_SOURCE_ARG === "both" || QUERY_SOURCE_ARG === "all";
const QUESTION_QUERIES =
	QUERY_SOURCE_ARG === "question" || QUERY_SOURCE_ARG === "all";

interface FixtureCase {
	id: string;
	scope: string;
	recordId: string;
	kind: string;
	question: string;
	difficulty: string;
	contentPreview?: string;
}

interface Fixture {
	createdAt: string;
	scopes: Array<{ scope: string; activeCount: number }>;
	cases: FixtureCase[];
}

interface CachedQueryCase {
	id: string;
	queryA: string;
}

interface ModelConfig {
	baseUrl: string;
	baseUrlSource: "env" | "default";
	apiKey: string;
	model: string;
}

type QuerySource = "live" | "cached" | "question";

interface QueryRow {
	caseId: string;
	source: QuerySource;
	query: string;
	raw?: string;
	fallback: boolean;
	latencyMs?: number;
	usage?: { promptTokens?: number; completionTokens?: number; totalTokens?: number };
	error?: string;
}

interface Condition {
	key: string;
	profile: ScoreProfile;
	boost: boolean;
	decayDaily: number;
}

/** 产品口径：`MEMORY_SCORE_PROFILE` 只切权重；boost 由会话绑定项目传，decay 默认 0.99。 */
const CONDITIONS: Condition[] = [
	{ key: "v2+boost/decay0.99", profile: "v2", boost: true, decayDaily: 0.99 },
	{ key: "legacy+boost/decay0.99", profile: "legacy", boost: true, decayDaily: 0.99 },
	{ key: "v2/decay0.99", profile: "v2", boost: false, decayDaily: 0.99 },
	{ key: "legacy/decay0.99", profile: "legacy", boost: false, decayDaily: 0.99 },
	{ key: "v2+boost/decay0", profile: "v2", boost: true, decayDaily: 0 },
	{ key: "legacy+boost/decay0", profile: "legacy", boost: true, decayDaily: 0 },
	{ key: "v2/decay0", profile: "v2", boost: false, decayDaily: 0 },
	{ key: "legacy/decay0", profile: "legacy", boost: false, decayDaily: 0 },
];

interface RankedHit {
	id: string;
	kind: string;
	scope: string;
	score: number;
}

interface CaseRun {
	caseId: string;
	scope: string;
	recordId: string;
	difficulty: string;
	querySource: QuerySource;
	condition: string;
	profile: ScoreProfile;
	boost: boolean;
	decayDaily: number;
	query: string;
	rank5: number;
	fullRank: number;
	hit1: boolean;
	hit3: boolean;
	hit5: boolean;
	score: number | null;
	fullScore: number | null;
	latencyMs: number;
	top5: RankedHit[];
	error?: string;
}

interface PairSummary {
	source: QuerySource;
	boost: boolean;
	decay: number;
	v2Wins: number;
	legacyWins: number;
	ties: number;
	cases: Array<{ caseId: string; rankA: number; rankB: number; winner: string }>;
}

interface SummaryRow {
	querySource: QuerySource;
	condition: string;
	n: number;
	hit1: number;
	hit3: number;
	hit5: number;
	hit10: number;
	hit16: number;
	hitRate5: number;
	mrr5: number;
	noHit: number;
	medianRank: number;
	avgRank: number;
	p50LatencyMs: number;
	p95LatencyMs: number;
	errors: number;
	top5Scope: Record<string, number>;
}

function loadEnvFile(path: string): Record<string, string> {
	const env: Record<string, string> = {};
	if (!existsSync(path)) return env;
	for (const rawLine of readFileSync(path, "utf8").split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line || line.startsWith("#")) continue;
		const eq = line.indexOf("=");
		if (eq <= 0) continue;
		const key = line.slice(0, eq).trim();
		let value = line.slice(eq + 1).trim();
		if (
			(value.startsWith('"') && value.endsWith('"')) ||
			(value.startsWith("'") && value.endsWith("'"))
		) {
			value = value.slice(1, -1);
		}
		env[key] = value;
	}
	return env;
}

function resolveModelConfig(): ModelConfig {
	const env = loadEnvFile(ENV_PATH);
	const apiKey = env.LLM_API_KEY?.trim();
	const model = env.LLM_MODEL?.trim();
	if (!apiKey) throw new Error(`.env 缺少可用配置：LLM_API_KEY 为空（${ENV_PATH}）`);
	if (!model) throw new Error(`.env 缺少可用配置：LLM_MODEL 为空（${ENV_PATH}）`);
	const envBase = env.LLM_BASE_URL?.trim();
	const baseUrl = (envBase || DEFAULT_BASE_URL).replace(/\/+$/, "");
	if (!envBase) {
		console.warn(
			`[config] .env 未配置 LLM_BASE_URL，回退服务端默认地址（provider.ts DEFAULT_BASE_URL）：${baseUrl}`,
		);
	}
	return { baseUrl, baseUrlSource: envBase ? "env" : "default", apiKey, model };
}

/** 与 memory-catalog-ab.ts 的 promptFor(question, projectName) 逐字一致（条件 A）。 */
function promptFor(question: string, projectName: string): string {
	const head = `你在项目「${projectName}」里工作。用户问：${question}`;
	const tail = "你会用一句话检索项目记忆。只输出检索查询词，不要解释，不要加引号。";
	return `${head}\n${tail}`;
}

/** 与 memory-catalog-ab.ts 的 parseQuery 同口径。 */
function parseQuery(raw: string, question: string): { query: string; fallback: boolean } {
	const firstLine = raw.split(/\r?\n/)[0] ?? "";
	const trimmed = firstLine.trim().replace(/^["'“”‘’`]+|["'“”‘’`]+$/g, "").trim();
	if (!trimmed || [...trimmed].length > MAX_QUERY_CHARS) {
		return { query: question, fallback: true };
	}
	return { query: trimmed, fallback: false };
}

async function askModel(
	config: ModelConfig,
	userPrompt: string,
): Promise<{
	content: string;
	usage?: { promptTokens?: number; completionTokens?: number; totalTokens?: number };
}> {
	const response = await fetch(`${config.baseUrl}/chat/completions`, {
		method: "POST",
		headers: {
			Authorization: `Bearer ${config.apiKey}`,
			"Content-Type": "application/json",
		},
		body: JSON.stringify({
			model: config.model,
			messages: [
				{ role: "system", content: SYSTEM_PROMPT },
				{ role: "user", content: userPrompt },
			],
			temperature: 0,
			max_tokens: 64,
			// 推理模型开着 thinking 时 64 token 预算会被 reasoning_content 吃光。
			enable_thinking: false,
		}),
	});
	if (!response.ok) {
		const body = await response.text().catch(() => "");
		throw new Error(`模型请求失败 HTTP ${response.status}: ${body.slice(0, 300)}`);
	}
	const json = (await response.json()) as {
		choices?: Array<{ message?: { content?: string | null } }>;
		usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
		error?: { message?: string };
	};
	if (json.error?.message) throw new Error(`模型返回错误: ${json.error.message}`);
	const content = json.choices?.[0]?.message?.content;
	if (typeof content !== "string") throw new Error("模型响应缺少 choices[0].message.content");
	return {
		content,
		usage: json.usage
			? {
					promptTokens: json.usage.prompt_tokens,
					completionTokens: json.usage.completion_tokens,
					totalTokens: json.usage.total_tokens,
				}
			: undefined,
	};
}

function readProjectName(db: DatabaseSync | null, projectId: string): string {
	if (!db) return projectId.slice(0, 8);
	try {
		const row = db.prepare("SELECT name FROM projects WHERE id = ?").get(projectId) as
			| { name?: unknown }
			| undefined;
		const name = String(row?.name ?? "").trim();
		return name || projectId.slice(0, 8);
	} catch {
		return projectId.slice(0, 8);
	}
}

function snapshotBase(tempDir: string): string {
	const out = join(tempDir, "memory-base.db");
	// 原库只读 VACUUM INTO：一致的独立快照，不受 WAL / 并发写影响。
	const source = new DatabaseSync(MEMORY_DB_PATH, { readOnly: true });
	try {
		const escaped = out.replace(/'/g, "''");
		let lastError: unknown = null;
		for (let attempt = 0; attempt < 5; attempt += 1) {
			try {
				source.exec(`VACUUM INTO '${escaped}'`);
				return out;
			} catch (error) {
				lastError = error;
				const message = error instanceof Error ? error.message : String(error);
				if (!/busy|locked/i.test(message)) throw error;
				const until = Date.now() + 200 * (attempt + 1);
				while (Date.now() < until) {
					// 同步等待，避免把 sqlite 忙等带进异步流程。
				}
			}
		}
		throw lastError instanceof Error ? lastError : new Error(String(lastError));
	} finally {
		source.close();
	}
}

function sha256File(path: string): string {
	const hash = createHash("sha256");
	hash.update(readFileSync(path));
	return hash.digest("hex");
}

function percentile(values: number[], p: number): number {
	if (values.length === 0) return 0;
	const sorted = [...values].sort((a, b) => a - b);
	const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
	return sorted[index]!;
}

function median(values: number[]): number {
	if (values.length === 0) return 0;
	const sorted = [...values].sort((a, b) => a - b);
	const mid = Math.floor(sorted.length / 2);
	return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function recallOnce(
	baseSnapshot: string,
	snapshotPath: string,
	condition: Condition,
	query: string,
	scope: string,
	recordId: string,
	now: Date,
	limit: number,
): { rank: number; score: number | null; top: RankedHit[]; latencyMs: number } {
	copyFileSync(baseSnapshot, snapshotPath);
	const store = new SqliteMemoryStore(snapshotPath);
	try {
		const engine = new MemoryEngine({
			store,
			scoreProfile: condition.profile,
			decayDaily: condition.decayDaily,
			now: () => now,
		});
		// 只计召回本身：快照复制 / store 打开（建表、FTS 对账）是实验脚手架成本。
		const startedAt = performance.now();
		const hits = engine.recall(
			{ text: query, scopes: ["global", scope], limit },
			condition.boost ? [scope] : undefined,
		);
		const latencyMs = performance.now() - startedAt;
		const index = hits.findIndex((hit) => hit.record.id === recordId);
		return {
			rank: index + 1,
			score: index >= 0 ? hits[index]!.score : null,
			top: hits.slice(0, limit === RECALL_LIMIT ? RECALL_LIMIT : 5).map((hit) => ({
				id: hit.record.id,
				kind: hit.record.kind,
				scope: hit.record.scope,
				score: hit.score,
			})),
			latencyMs,
		};
	} finally {
		store.close();
		try {
			unlinkSync(snapshotPath);
		} catch {
			// 删除失败不影响结果
		}
	}
}

function summarize(runs: CaseRun[], querySource: QuerySource, condition: string): SummaryRow {
	const rows = runs.filter((row) => row.querySource === querySource && row.condition === condition);
	const ranks = rows.map((row) => row.rank5).filter((rank) => rank > 0);
	const top5Scope: Record<string, number> = {};
	for (const row of rows) {
		for (const hit of row.top5) {
			const bucket = hit.scope === row.scope ? "targetProject" : hit.scope === "global" ? "global" : hit.scope.startsWith("session:") ? "session" : "other";
			top5Scope[bucket] = (top5Scope[bucket] ?? 0) + 1;
		}
	}
	const latencies = rows.filter((row) => !row.error).map((row) => row.latencyMs);
	return {
		querySource,
		condition,
		n: rows.length,
		hit1: rows.filter((row) => row.hit1).length,
		hit3: rows.filter((row) => row.hit3).length,
		hit5: rows.filter((row) => row.hit5).length,
		hit10: rows.filter((row) => row.fullRank > 0 && row.fullRank <= 10).length,
		hit16: rows.filter((row) => row.fullRank > 0 && row.fullRank <= 16).length,
		hitRate5: rows.length ? rows.filter((row) => row.hit5).length / rows.length : 0,
		mrr5: rows.length
			? rows.reduce((sum, row) => sum + (row.rank5 > 0 ? 1 / row.rank5 : 0), 0) / rows.length
			: 0,
		noHit: rows.filter((row) => !row.hit5).length,
		medianRank: median(ranks),
		avgRank: ranks.length ? ranks.reduce((sum, rank) => sum + rank, 0) / ranks.length : 0,
		p50LatencyMs: percentile(latencies, 50),
		p95LatencyMs: percentile(latencies, 95),
		errors: rows.filter((row) => row.error).length,
		top5Scope,
	};
}

function pairKey(source: string, profileA: string, profileB: string, boost: boolean, decay: number): string {
	return `${source} | ${profileA} vs ${profileB} | boost=${boost} | decay=${decay}`;
}

function pairwise(
	runs: CaseRun[],
	source: QuerySource,
	profileA: "v2" | "legacy",
	profileB: "v2" | "legacy",
	boost: boolean,
	decay: number,
): { winsA: number; winsB: number; ties: number; cases: Array<{ caseId: string; rankA: number; rankB: number; winner: string }> } {
	const byCase = new Map<string, { a?: CaseRun; b?: CaseRun }>();
	for (const row of runs) {
		if (row.querySource !== source || row.boost !== boost || row.decayDaily !== decay) continue;
		if (row.profile !== profileA && row.profile !== profileB) continue;
		const bucket = byCase.get(row.caseId) ?? {};
		if (row.profile === profileA) bucket.a = row;
		else bucket.b = row;
		byCase.set(row.caseId, bucket);
	}
	let winsA = 0;
	let winsB = 0;
	let ties = 0;
	const cases: Array<{ caseId: string; rankA: number; rankB: number; winner: string }> = [];
	for (const [caseId, bucket] of [...byCase.entries()].sort(([a], [b]) => (a < b ? -1 : 1))) {
		if (!bucket.a || !bucket.b) continue;
		const rankA = bucket.a.rank5;
		const rankB = bucket.b.rank5;
		let winner: string;
		if (rankA === rankB) {
			winner = "tie";
			ties += 1;
		} else if (rankA > 0 && (rankB === 0 || rankA < rankB)) {
			winner = profileA;
			winsA += 1;
		} else if (rankB > 0 && (rankA === 0 || rankB < rankA)) {
			winner = profileB;
			winsB += 1;
		} else {
			winner = "tie";
			ties += 1;
		}
		cases.push({ caseId, rankA, rankB, winner });
	}
	return { winsA, winsB, ties, cases };
}

function printTable(rows: SummaryRow[]): void {
	const header = ["source", "condition", "n", "Hit@1", "Hit@3", "Hit@5", "Hit@10*", "Hit@16*", "noHit", "MRR@5", "p50ms", "p95ms", "err"];
	console.log(header.map((text) => text.padEnd(text === "condition" ? 26 : 10)).join(" "));
	for (const row of rows) {
		const values = [
			row.querySource,
			row.condition,
			String(row.n),
			`${row.hit1}/${row.n}`,
			`${row.hit3}/${row.n}`,
			`${row.hit5}/${row.n}`,
			`${row.hit10}/${row.n}`,
			`${row.hit16}/${row.n}`,
			String(row.noHit),
			row.mrr5.toFixed(3),
			row.p50LatencyMs.toFixed(1),
			row.p95LatencyMs.toFixed(1),
			String(row.errors),
		];
		console.log(
			values
				.map((text, index) => text.padEnd(index === 1 ? 26 : 10))
				.join(" "),
		);
	}
}

async function main(): Promise<void> {
	if (!existsSync(FIXTURE_PATH)) throw new Error(`评测集不存在: ${FIXTURE_PATH}`);
	if (!existsSync(QUERY_RESULT_PATH)) throw new Error(`主实验结果不存在: ${QUERY_RESULT_PATH}`);
	if (!existsSync(MEMORY_DB_PATH)) throw new Error(`记忆库不存在: ${MEMORY_DB_PATH}`);

	const fixture = JSON.parse(readFileSync(FIXTURE_PATH, "utf8")) as Fixture;
	const mainResult = JSON.parse(readFileSync(QUERY_RESULT_PATH, "utf8")) as {
		meta?: { model?: unknown };
		cases: CachedQueryCase[];
	};
	const cachedQueries = new Map(mainResult.cases.map((entry) => [entry.id, entry.queryA]));
	const chosen = ONLY_CASE
		? fixture.cases.filter((entry) => entry.id === ONLY_CASE)
		: fixture.cases;
	if (chosen.length === 0) throw new Error(`没有匹配的 case: ${ONLY_CASE}`);

	let projectsDb: DatabaseSync | null = null;
	try {
		projectsDb = new DatabaseSync(PROJECTS_DB_PATH, { readOnly: true });
	} catch {
		projectsDb = null;
	}
	const projectNameByScope = new Map<string, string>();
	for (const entry of fixture.scopes) {
		const projectId = entry.scope.slice("project:".length);
		projectNameByScope.set(entry.scope, readProjectName(projectsDb, projectId));
	}
	projectsDb?.close();

	const now = NOW_MODE === "current" ? new Date() : PINNED_NOW;
	const model = LIVE_QUERIES ? resolveModelConfig() : null;
	if (model) {
		console.log(`[config] baseUrl=${model.baseUrl} (${model.baseUrlSource}) model=${model.model}`);
	}

	// ── query 生成 ────────────────────────────────────────────
	const queries: QueryRow[] = [];
	if (LIVE_QUERIES) {
		console.log(`\n[query] 真实模型生成 ${chosen.length} 条 query（单变量：两档打分共用同一条）`);
		for (const entry of chosen) {
			const projectName = projectNameByScope.get(entry.scope) ?? entry.scope.slice(0, 8);
			const prompt = promptFor(entry.question, projectName);
			let lastError: unknown = null;
			let row: QueryRow | null = null;
			for (let attempt = 0; attempt < 3; attempt += 1) {
				const startedAt = performance.now();
				try {
					const answer = await askModel(model!, prompt);
					const parsed = parseQuery(answer.content, entry.question);
					row = {
						caseId: entry.id,
						source: "live",
						query: parsed.query,
						raw: answer.content,
						fallback: parsed.fallback,
						latencyMs: performance.now() - startedAt,
						usage: answer.usage,
					};
					break;
				} catch (error) {
					lastError = error;
					const message = error instanceof Error ? error.message : String(error);
					console.warn(`  ${entry.id} 第 ${attempt + 1} 次失败：${message}`);
					await new Promise((until) => setTimeout(until, 1000 * (attempt + 1)));
				}
			}
			if (row) {
				queries.push(row);
				console.log(`  ${entry.id} ${row.fallback ? "fallback" : "ok"} ${row.latencyMs!.toFixed(0)}ms ${row.query}`);
			} else {
				const cached = cachedQueries.get(entry.id);
				if (!cached) {
					throw new Error(
						`case ${entry.id} live query 失败且没有 cached query：${
							lastError instanceof Error ? lastError.message : String(lastError)
						}`,
					);
				}
				queries.push({
					caseId: entry.id,
					source: "live",
					query: cached,
					fallback: true,
					error: `live 失败，回落 cached query：${
						lastError instanceof Error ? lastError.message : String(lastError)
					}`,
				});
				console.warn(`  ${entry.id} live 失败，回落 cached query`);
			}
		}
	}
	if (CACHED_QUERIES) {
		for (const entry of chosen) {
			const query = cachedQueries.get(entry.id);
			if (!query) throw new Error(`case ${entry.id} 缺少 cached queryA`);
			queries.push({ caseId: entry.id, source: "cached", query, fallback: false });
		}
	}
	if (QUESTION_QUERIES) {
		// 生产 `recallContext` 直接用用户原话，不先让模型改写成检索词串。
		// 这一路是"生产形态"参照，用来判断关键词型 query 的收益能外推多少。
		for (const entry of chosen) {
			queries.push({
				caseId: entry.id,
				source: "question",
				query: entry.question,
				fallback: false,
			});
		}
	}

	const sourceSet = [...new Set(queries.map((row) => row.source))];
	console.log(`\n[query] 来源 ${sourceSet.join(" + ")}；条件 ${CONDITIONS.length} 个；case ${chosen.length}`);

	// ── 基准快照 ──────────────────────────────────────────────
	const tempDir = mkdtempSync(join(tmpdir(), "lifediary-memory-effect-"));
	const runs: CaseRun[] = [];
	let baseSnapshot = "";
	try {
		baseSnapshot = snapshotBase(tempDir);
		console.log(
			`[db] 原库只读快照：${MEMORY_DB_PATH} → ${statSync(baseSnapshot).size} bytes；` +
				`原库 mtime=${statSync(MEMORY_DB_PATH).mtime.toISOString()} sha256=${sha256File(MEMORY_DB_PATH).slice(0, 16)}…`,
		);
		console.log(`[clock] ${NOW_MODE} = ${now.toISOString()}`);

		for (const entry of chosen) {
			for (const queryRow of queries.filter((row) => row.caseId === entry.id)) {
				for (const condition of CONDITIONS) {
					const tag = `${entry.id}-${queryRow.source}-${condition.key}`.replace(/[^a-zA-Z0-9._-]/g, "_");
					try {
						const top = recallOnce(
							baseSnapshot,
							join(tempDir, `${tag}.db`),
							condition,
							queryRow.query,
							entry.scope,
							entry.recordId,
							now,
							RECALL_LIMIT,
						);
						const full = recallOnce(
							baseSnapshot,
							join(tempDir, `${tag}-full.db`),
							condition,
							queryRow.query,
							entry.scope,
							entry.recordId,
							now,
							FULL_RANK_LIMIT,
						);
						runs.push({
							caseId: entry.id,
							scope: entry.scope,
							recordId: entry.recordId,
							difficulty: entry.difficulty,
							querySource: queryRow.source,
							condition: condition.key,
							profile: condition.profile,
							boost: condition.boost,
							decayDaily: condition.decayDaily,
							query: queryRow.query,
							rank5: top.rank,
							fullRank: full.rank,
							hit1: top.rank === 1,
							hit3: top.rank > 0 && top.rank <= 3,
							hit5: top.rank > 0 && top.rank <= 5,
							score: top.score,
							fullScore: full.score,
							latencyMs: top.latencyMs,
							top5: top.top,
						});
					} catch (error) {
						runs.push({
							caseId: entry.id,
							scope: entry.scope,
							recordId: entry.recordId,
							difficulty: entry.difficulty,
							querySource: queryRow.source,
							condition: condition.key,
							profile: condition.profile,
							boost: condition.boost,
							decayDaily: condition.decayDaily,
							query: queryRow.query,
							rank5: 0,
							fullRank: 0,
							hit1: false,
							hit3: false,
							hit5: false,
							score: null,
							fullScore: null,
							latencyMs: 0,
							top5: [],
							error: error instanceof Error ? error.message : String(error),
						});
					}
				}
			}
			console.log(`  ${entry.id} 完成`);
		}

		// ── 汇总 ────────────────────────────────────────────────
		const summary: SummaryRow[] = [];
		for (const source of sourceSet) {
			for (const condition of CONDITIONS) {
				summary.push(summarize(runs, source, condition.key));
			}
		}
		console.log("\n[汇总] 命中率 / top-k / 延迟（limit=5；目标记录是否在前 k）");
		printTable(summary);

		const pairs: PairSummary[] = [];
		for (const source of sourceSet) {
			for (const boost of [true, false]) {
				for (const decay of [0.99, 0]) {
					const result = pairwise(runs, source, "v2", "legacy", boost, decay);
					pairs.push({
						source,
						boost,
						decay,
						v2Wins: result.winsA,
						legacyWins: result.winsB,
						ties: result.ties,
						cases: result.cases,
					});
				}
			}
		}
		console.log("\n[逐条] v2 vs legacy（按 rank5，命中优先、名次小者胜）");
		for (const pair of pairs) {
			console.log(
				`  ${pairKey(String(pair.source), "v2", "legacy", Boolean(pair.boost), Number(pair.decay))}: ` +
					`v2 ${pair.v2Wins} 胜 / legacy ${pair.legacyWins} 胜 / 平 ${pair.ties}`,
			);
		}

		const fixtureById = new Map(fixture.cases.map((entry) => [entry.id, entry]));
		const failureSamples = {
			v2Misses: runs
				.filter((row) => row.querySource === "cached" && row.condition === "v2+boost/decay0.99" && !row.hit5)
				.map((row) => ({
					caseId: row.caseId,
					difficulty: row.difficulty,
					query: row.query,
					targetPreview: fixtureById.get(row.caseId)?.contentPreview,
					rank5: row.rank5,
					fullRank: row.fullRank,
					fullScore: row.fullScore === null ? null : Number(row.fullScore.toFixed(4)),
					top5: row.top5.map((hit) => ({
						id: hit.id,
						kind: hit.kind,
						scope: hit.scope,
						score: Number(hit.score.toFixed(4)),
					})),
				})),
			legacyMisses: runs
				.filter((row) => row.querySource === "cached" && row.condition === "legacy+boost/decay0.99" && !row.hit5)
				.map((row) => ({
					caseId: row.caseId,
					difficulty: row.difficulty,
					query: row.query,
					targetPreview: fixtureById.get(row.caseId)?.contentPreview,
					rank5: row.rank5,
					fullRank: row.fullRank,
					fullScore: row.fullScore === null ? null : Number(row.fullScore.toFixed(4)),
					top5: row.top5.map((hit) => ({
						id: hit.id,
						kind: hit.kind,
						scope: hit.scope,
						score: Number(hit.score.toFixed(4)),
					})),
				})),
		};

		const output = {
			meta: {
				createdAt: new Date().toISOString(),
				fixture: FIXTURE_PATH,
				querySource: QUERY_RESULT_PATH,
				memoryDb: {
					path: MEMORY_DB_PATH,
					size: statSync(MEMORY_DB_PATH).size,
					mtime: statSync(MEMORY_DB_PATH).mtime.toISOString(),
					sha256: sha256File(MEMORY_DB_PATH),
					snapshot: "VACUUM INTO 临时副本；原库只读，未写入",
				},
				model: model
					? {
							baseUrl: model.baseUrl,
							baseUrlSource: model.baseUrlSource,
							model: model.model,
							temperature: 0,
							maxTokens: 64,
							enableThinking: false,
						}
					: mainResult.meta?.model ?? null,
				clock: { mode: NOW_MODE, iso: now.toISOString() },
				recall: {
					scopes: ["global", "case.scope"],
					limit: RECALL_LIMIT,
					candidateWindow: "max(limit*5, 200)",
					boostScope: "case.scope（仅 boost=true 条件）",
					decayDaily: [0.99, 0],
				},
				conditions: CONDITIONS,
				n: chosen.length,
				notes: [
					"每个 case/条件单独复制基准快照；recall 的 touchRecall 只写副本。",
					"live query 与 cached query 分开汇总；同一 source 内 v2/legacy 共用同一条 query。",
					"cached = 2026-12-04 真模型生成的 queryA；live = 本轮真模型重新生成。",
					"question = 用户原话（与生产 recallContext 同形态，不先改写成检索词串）。",
					"fullRank = limit=200 的独立快照，仅作候选池诊断，不参与 Hit@5。",
					"Hit@10* / Hit@16* 由 fullRank 派生（默认注入条数上限 16），未计 2000 字注入预算截断。",
				],
			},
			queries,
			summary,
			pairs,
			failureSamples,
			cases: runs,
		};
		writeFileSync(OUT_PATH, `${JSON.stringify(output, null, 2)}\n`, "utf8");
		console.log(`\n[结果] 已写入 ${OUT_PATH}`);
	} finally {
		rmSync(tempDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
	}
}

main().catch((error) => {
	console.error(error instanceof Error ? error.stack ?? error.message : String(error));
	process.exit(1);
});
