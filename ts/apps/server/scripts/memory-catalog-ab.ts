/**
 * 离线 A/B 实验：记忆目录能否提升召回质量（2026-12-05）。
 *
 * 只读实验，不改产品源码、不写 memory.db：
 * - 目录统计走 `readOnly` 打开的 .data/memory.db；
 * - 召回用 MemoryEngine + SqliteMemoryStore，但每次召回都从原库复制一份临时快照，
 *   召回写回的 recall_count / 衰减只落在临时副本，原库零改动。
 *
 * 用法（在 ts/ 下）：
 *   pnpm --filter @lifediary/server exec tsx scripts/memory-catalog-ab.ts --dry-run
 *   pnpm --filter @lifediary/server exec tsx scripts/memory-catalog-ab.ts
 *
 * `.env` 读取 LLM_BASE_URL / LLM_API_KEY / LLM_MODEL；LLM_BASE_URL 缺省时回退
 * 服务端 provider.ts 的同款默认地址（日志会明确打印），缺 key / model 直接报错退出。
 */

import { copyFileSync, existsSync, readFileSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import {
	decayedImportance,
	MemoryEngine,
	SqliteMemoryStore,
	type MemoryRecord,
} from "@lifediary/memory";

const HERE = dirname(fileURLToPath(import.meta.url));
const SERVER_DIR = resolve(HERE, "..");

const FIXTURE_PATH = join(HERE, "fixtures", "memory-recall-ab-20261205.json");
const RESULT_PATH = join(HERE, "fixtures", "memory-catalog-ab-result-20261205.json");
const DIAGNOSTIC_PATH = join(HERE, "fixtures", "memory-catalog-ab-diagnostic-20261205.json");
const WEIGHT_MATRIX_PATH = join(HERE, "fixtures", "memory-catalog-ab-weight-matrix-20261205.json");
const MEMORY_DB_PATH = join(SERVER_DIR, ".data", "memory.db");
const PROJECTS_DB_PATH = join(SERVER_DIR, ".data", "projects.sqlite");
const ENV_PATH = join(SERVER_DIR, ".env");

const DEFAULT_BASE_URL = "https://dashscope.aliyuncs.com/compatible-mode/v1";
const SYSTEM_PROMPT = "你是项目记忆检索助手。严格按用户要求输出，不要解释。";
const RECALL_LIMIT = 5;
const MAX_QUERY_CHARS = 60;
const MAX_CATALOG_CHARS = 200;
const DRY_RUN = process.argv.includes("--dry-run");
const DIAGNOSE = process.argv.includes("--diagnose");
const WEIGHT_MATRIX =
	process.argv.includes("--weights") || process.argv.includes("--weight-matrix");
const ONLY_CASE = (() => {
	const i = process.argv.indexOf("--case");
	return i >= 0 ? process.argv[i + 1]?.trim() : undefined;
})();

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

interface Catalog {
	projectName: string;
	projectLine: string;
	globalLine: string;
	block: string;
	project: ProjectStats;
	global: GlobalStats;
}

interface ProjectStats {
	scope: string;
	projectName: string;
	activeCount: number;
	latestDate: string;
	kinds: Array<{ kind: string; count: number }>;
	topics: string[];
}

interface GlobalStats {
	activeCount: number;
	topics: string[];
}

interface ModelConfig {
	baseUrl: string;
	baseUrlSource: "env" | "default";
	apiKey: string;
	model: string;
	thinkingDisabled: boolean;
}

interface CaseResult {
	id: string;
	scope: string;
	projectName: string;
	difficulty: string;
	question: string;
	recordId: string;
	queryA: string;
	queryB: string;
	queryLenA: number;
	queryLenB: number;
	hitA: boolean;
	hitB: boolean;
	rrA: number;
	rrB: number;
	rankA: number;
	rankB: number;
	/** 辅助诊断（不进主指标）：limit=200 时的真实排名，用于判断 Hit@5 是否地板效应。 */
	fullRankA: number;
	fullRankB: number;
	fallbackA: boolean;
	fallbackB: boolean;
	rawA: string;
	rawB: string;
	topHitIdsA: string[];
	topHitIdsB: string[];
	winner: "A" | "B" | "tie";
	error?: string;
}

// ── .env / 模型配置 ─────────────────────────────────────────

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
	if (!apiKey) {
		throw new Error(`.env 缺少可用配置：LLM_API_KEY 为空（${ENV_PATH}）`);
	}
	if (!model) {
		throw new Error(`.env 缺少可用配置：LLM_MODEL 为空（${ENV_PATH}）`);
	}
	const envBase = env.LLM_BASE_URL?.trim();
	const baseUrl = (envBase || DEFAULT_BASE_URL).replace(/\/+$/, "");
	if (!envBase) {
		console.warn(
			`[config] .env 未配置 LLM_BASE_URL，回退服务端默认地址（provider.ts DEFAULT_BASE_URL）：${baseUrl}`,
		);
	}
	return {
		baseUrl,
		baseUrlSource: envBase ? "env" : "default",
		apiKey,
		model,
		// deepseek-v4.1-flash 是推理模型：开着 thinking 时 64 token 预算会被
		// reasoning_content 吃光、content 恒为空，实验只能全部 fallback。
		// 关 thinking 与产品 fast 档同一做法，输出才是查询词本身。
		thinkingDisabled: true,
	};
}

// ── 目录实时统计（只读原库）────────────────────────────────

interface ActiveRow {
	id: string;
	kind: string;
	content: string;
	createdAt: string;
}

const STOPWORDS = new Set([
	// 用户点名的泛词
	"这个", "可以", "问题", "记忆",
	// 指示 / 连接 / 情态 / 泛化动词
	"那个", "这些", "那些", "这样", "那样", "这种", "那种", "一种", "一样",
	"什么", "怎么", "如何", "为什么", "什么样", "哪些", "哪个",
	"就是", "不是", "没有", "还是", "因为", "所以", "但是", "如果", "然后",
	"现在", "已经", "需要", "使用", "进行", "通过", "支持", "包括", "以及",
	"或者", "对于", "关于", "根据", "按照", "比如", "例如", "等等",
	"一个", "一些", "一下", "一点", "有些", "有的", "每个", "各个", "其他", "其它",
	"时候", "的话", "之前", "之后", "目前", "当前", "主要", "相关", "部分",
	"自己", "我们", "他们", "用户", "别人", "东西", "情况", "方式", "地方",
	"时间", "一条", "所有", "每次", "其中", "里面", "这里", "那里",
	"也是", "不能", "可能", "应该", "只是", "就会", "还有", "还要",
	"怎么", "直接", "默认", "一样", "不会", "不是", "已经", "出来", "起来",
	"得到", "保持", "增加", "减少", "出现", "存在", "属于", "作为",
	"发现", "看到", "觉得", "认为", "知道", "告诉", "处理", "实现",
	"不要", "不用", "必须", "否则", "默认", "唯一", "新增", "提交",
	"本地", "执行", "状态", "这类", "那类", "工作", "代码", "变更",
	"任务", "验证", "场景", "配置", "文件", "规范", "需求", "产物",
	"清理", "保留", "主题", "移出", "工具", "信息", "具体", "技术",
	"环境", "个人", "抽象", "表述",
	"内容", "记录", "功能", "系统", "项目", "全局", "数据",
]);

function readActiveRows(db: DatabaseSync, scope: string): ActiveRow[] {
	return db
		.prepare(
			`SELECT id, kind, content, created_at AS createdAt
			 FROM memories
			 WHERE scope = ? AND archived_at IS NULL AND superseded_by IS NULL
			 ORDER BY created_at DESC`,
		)
		.all(scope) as unknown as ActiveRow[];
}

function countKinds(rows: ActiveRow[]): Array<{ kind: string; count: number }> {
	const counts = new Map<string, number>();
	for (const row of rows) counts.set(row.kind, (counts.get(row.kind) ?? 0) + 1);
	return [...counts.entries()]
		.map(([kind, count]) => ({ kind, count }))
		.sort((a, b) => b.count - a.count || a.kind.localeCompare(b.kind));
}

const segmenter = new Intl.Segmenter("zh-CN", { granularity: "word" });

function topicsOf(rows: ActiveRow[]): string[] {
	const docFreq = new Map<string, number>();
	const occurrences = new Map<string, number>();
	for (const row of rows) {
		const seen = new Set<string>();
		for (const part of segmenter.segment(row.content)) {
			if (!part.isWordLike) continue;
			const token = part.segment.trim();
			if (!/^\p{Script=Han}{2,4}$/u.test(token)) continue;
			if (STOPWORDS.has(token)) continue;
			occurrences.set(token, (occurrences.get(token) ?? 0) + 1);
			seen.add(token);
		}
		for (const token of seen) docFreq.set(token, (docFreq.get(token) ?? 0) + 1);
	}

	const n = rows.length || 1;
	const ranked = [...docFreq.entries()]
		// 超过 85% 记录都出现的词是背景噪声，不是"常见主题"
		.filter(([, df]) => df / n <= 0.85)
		.map(([token, df]) => ({ token, df, occ: occurrences.get(token) ?? 0 }))
		.sort((a, b) => b.df - a.df || b.occ - a.occ || a.token.localeCompare(b.token));

	return ranked.slice(0, 4).map((entry) => entry.token);
}

function formatKinds(kinds: Array<{ kind: string; count: number }>): string {
	return kinds
		.slice(0, 3)
		.map((entry) => `${entry.kind} ${entry.count}`)
		.join("、");
}

function clipCatalog(text: string): string {
	if ([...text].length <= MAX_CATALOG_CHARS) return text;
	let clipped = text;
	while ([...clipped].length > MAX_CATALOG_CHARS) {
		const lines = clipped.split("\n");
		const last = lines[lines.length - 1] ?? "";
		const marker = "常见主题：";
		const at = last.lastIndexOf(marker);
		if (at < 0) break;
		const topics = last.slice(at + marker.length).split("、").filter(Boolean);
		if (topics.length <= 1) break;
		topics.pop();
		lines[lines.length - 1] = last.slice(0, at + marker.length) + topics.join("、");
		clipped = lines.join("\n");
	}
	return [...clipped].slice(0, MAX_CATALOG_CHARS).join("");
}

function buildCatalog(projectId: string, projectName: string, db: DatabaseSync): Catalog {
	const projectRows = readActiveRows(db, `project:${projectId}`);
	const globalRows = readActiveRows(db, "global");

	const project: ProjectStats = {
		scope: `project:${projectId}`,
		projectName,
		activeCount: projectRows.length,
		latestDate: projectRows[0]?.createdAt.slice(0, 10) ?? "无",
		kinds: countKinds(projectRows),
		topics: topicsOf(projectRows),
	};
	const global: GlobalStats = {
		activeCount: globalRows.length,
		topics: topicsOf(globalRows),
	};

	const projectLine =
		`- 项目：${projectName}，${project.activeCount} 条记忆，最近更新 ${project.latestDate}，` +
		`主要类型 ${formatKinds(project.kinds)}，常见主题：${project.topics.join("、")}`;
	const globalLine = `- 全局：${global.activeCount} 条记忆，常见主题：${global.topics.join("、")}`;
	const block = clipCatalog(`当前记忆目录：\n${projectLine}\n${globalLine}`);

	return { projectName, projectLine, globalLine, block, project, global };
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

// ── prompt ─────────────────────────────────────────────────

function promptFor(question: string, projectName: string, catalogBlock?: string): string {
	const head = `你在项目「${projectName}」里工作。用户问：${question}`;
	const tail = "你会用一句话检索项目记忆。只输出检索查询词，不要解释，不要加引号。";
	return catalogBlock ? `${head}\n${catalogBlock}\n${tail}` : `${head}\n${tail}`;
}

// ── 模型调用 ───────────────────────────────────────────────

async function askModel(config: ModelConfig, userPrompt: string): Promise<string> {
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
			...(config.thinkingDisabled ? { enable_thinking: false } : {}),
		}),
	});
	if (!response.ok) {
		const body = await response.text().catch(() => "");
		throw new Error(`模型请求失败 HTTP ${response.status}: ${body.slice(0, 300)}`);
	}
	const json = (await response.json()) as {
		choices?: Array<{ message?: { content?: string | null } }>;
		error?: { message?: string };
	};
	if (json.error?.message) throw new Error(`模型返回错误: ${json.error.message}`);
	const content = json.choices?.[0]?.message?.content;
	if (typeof content !== "string") throw new Error("模型响应缺少 choices[0].message.content");
	return content;
}

function parseQuery(raw: string, question: string): { query: string; fallback: boolean } {
	const firstLine = raw.split(/\r?\n/)[0] ?? "";
	const trimmed = firstLine.trim().replace(/^["'“”‘’`]+|["'“”‘’`]+$/g, "").trim();
	if (!trimmed || [...trimmed].length > MAX_QUERY_CHARS) {
		return { query: question, fallback: true };
	}
	return { query: trimmed, fallback: false };
}

// ── 召回（每次从原库复制临时快照，原库只读）────────────────

function recallInSnapshot(
	snapshotPath: string,
	query: string,
	scope: string,
	limit: number,
): { hits: Array<{ id: string; score: number }> } {
	const store = new SqliteMemoryStore(snapshotPath);
	try {
		const engine = new MemoryEngine({ store });
		const hits = engine.recall({
			text: query,
			scopes: ["global", scope],
			limit,
		});
		return { hits: hits.map((hit) => ({ id: hit.record.id, score: hit.score })) };
	} finally {
		store.close();
	}
}

function runRecall(
	tempDir: string,
	tag: string,
	query: string,
	scope: string,
	recordId: string,
	limit = RECALL_LIMIT,
): { rank: number; topIds: string[] } {
	const snapshotPath = join(tempDir, `${tag}.db`);
	copyFileSync(MEMORY_DB_PATH, snapshotPath);
	try {
		const { hits } = recallInSnapshot(snapshotPath, query, scope, limit);
		const rank = hits.findIndex((hit) => hit.id === recordId) + 1;
		return { rank, topIds: hits.map((hit) => hit.id) };
	} finally {
		try {
			unlinkSync(snapshotPath);
		} catch {
			// 临时副本删除失败不影响实验结果
		}
	}
}

// ── 诊断模式：为什么目标进不了前 5 ─────────────────────────

const DAY_MS = 86_400_000;
/** recall.ts 的权重（现行口径）。 */
const CURRENT_WEIGHTS = { importance: 0.45, recency: 0.3, keyword: 0.2, timesRecalled: 0.05 };
/** 反事实权重（只在诊断里算，不改代码）。 */
const COUNTERFACTUAL_WEIGHTS = { importance: 0.3, recency: 0.15, keyword: 0.5, timesRecalled: 0.05 };

interface ScoreComponents {
	importance: number;
	recency: number;
	keyword: number;
	timesRecalled: number;
	kindBoost: number;
}

interface WeightedContributions {
	importance: number;
	recency: number;
	keyword: number;
	timesRecalled: number;
}

interface Breakdown extends ScoreComponents {
	/** 截断到 1 之前的 importance（W5 对数压缩用它）。 */
	rawImportance: number;
	score: number;
	contributions: WeightedContributions;
}

/** 与 recall.ts 的 extractKeywords 逐字一致（该函数未导出，只能同口径复刻）。 */
function extractKeywords(text: string): string[] {
	const cleaned = text.replace(/[^\p{Script=Han}\p{L}\p{N}]/gu, " ").trim();
	if (!cleaned) return [];

	const words = new Set<string>();
	for (const chunk of cleaned.split(/\s+/)) {
		if (!chunk) continue;
		if (/\p{Script=Han}/u.test(chunk)) {
			for (let i = 0; i < chunk.length - 1; i++) words.add(chunk.slice(i, i + 2));
		} else if (chunk.length >= 3) {
			words.add(chunk.toLowerCase());
		}
	}
	return [...words].slice(0, 40);
}

/** 与 recall.ts 的 keywordScore 逐字一致。 */
function keywordScore(content: string, keywords: string[]): number {
	if (keywords.length === 0) return 0;
	const lower = content.toLowerCase();
	let matched = 0;
	for (const keyword of keywords) {
		if (lower.includes(keyword)) matched++;
	}
	return Math.min(1, matched / Math.max(3, keywords.length * 0.2));
}

function recencyScore(createdAt: string, now: Date): number {
	const created = Date.parse(createdAt);
	if (Number.isNaN(created)) return 0;
	const ageDays = Math.max(0, (now.getTime() - created) / DAY_MS);
	return Math.exp((-Math.LN2 * ageDays) / 21);
}

/** 按 recall.ts 的现行公式逐项算分（decayDaily=0，与 MemoryEngine 默认一致）。 */
function breakdownOf(record: MemoryRecord, keywords: string[], now: Date): Breakdown {
	const importance =
		record.kind === "intention" || record.kind === "experience"
			? record.importance
			: decayedImportance(
					record.importance,
					record.lastRecalledAt ?? record.createdAt,
					now,
					0,
				);
	const clampedImportance = Math.min(1, importance);
	const recency = recencyScore(record.createdAt, now);
	const keyword = keywordScore(record.content, keywords);
	const timesRecalled = Math.min(1, record.recallCount / 10);
	const kindBoost = record.kind === "experience" ? 1.08 : 1;
	const contributions: WeightedContributions = {
		importance: clampedImportance * CURRENT_WEIGHTS.importance * kindBoost,
		recency: recency * CURRENT_WEIGHTS.recency * kindBoost,
		keyword: keyword * CURRENT_WEIGHTS.keyword * kindBoost,
		timesRecalled: timesRecalled * CURRENT_WEIGHTS.timesRecalled * kindBoost,
	};
	return {
		importance: clampedImportance,
		rawImportance: importance,
		recency,
		keyword,
		timesRecalled,
		kindBoost,
		score:
			(clampedImportance * CURRENT_WEIGHTS.importance +
				recency * CURRENT_WEIGHTS.recency +
				keyword * CURRENT_WEIGHTS.keyword +
				timesRecalled * CURRENT_WEIGHTS.timesRecalled) *
			kindBoost,
		contributions,
	};
}

function counterfactualScore(breakdown: ScoreComponents): number {
	return (
		breakdown.importance * COUNTERFACTUAL_WEIGHTS.importance +
		breakdown.recency * COUNTERFACTUAL_WEIGHTS.recency +
		breakdown.keyword * COUNTERFACTUAL_WEIGHTS.keyword +
		breakdown.timesRecalled * COUNTERFACTUAL_WEIGHTS.timesRecalled
	);
}

interface DiagnosticHit {
	id: string;
	scope: string;
	kind: string;
	score: number;
	breakdown: Breakdown;
}

function recallWithDetails(
	snapshotPath: string,
	query: string,
	scope: string,
	recordId: string,
): {
	hits: Array<{ id: string; record: MemoryRecord; score: number }>;
	targetRecord: MemoryRecord | null;
	ftsIds: Set<string>;
	recencyIds: Set<string>;
	now: Date;
} {
	const store = new SqliteMemoryStore(snapshotPath);
	try {
		const now = new Date();
		// 与 WeightedRetriever(limit=200) 的候选窗口一致：max(200*5, 200)=1000。
		const windowLimit = Math.max(200 * 5, 200);
		const ftsRows = store.search({
			scopes: ["global", scope],
			text: query,
			order: "relevance",
			limit: windowLimit,
		});
		const recencyRows = store.search({ scopes: ["global", scope], limit: windowLimit });
		// 在 recall 之前取目标原记录：recall 会对命中行 touchRecall（importance +0.05、
		// recallCount +1），之后 store.get 拿到的已不是打分时用的那份。
		const targetRecord = store.get(recordId) ?? null;
		const engine = new MemoryEngine({ store, now: () => now });
		const recalled = engine.recall({ text: query, scopes: ["global", scope], limit: 200 });
		return {
			hits: recalled.map((hit) => ({
				id: hit.record.id,
				record: hit.record,
				score: hit.score,
			})),
			targetRecord,
			ftsIds: new Set(ftsRows.map((row) => row.id)),
			recencyIds: new Set(recencyRows.map((row) => row.id)),
			now,
		};
	} finally {
		store.close();
	}
}

function median(values: number[]): number {
	if (values.length === 0) return 0;
	const sorted = [...values].sort((a, b) => a - b);
	const mid = Math.floor(sorted.length / 2);
	return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

async function runDiagnostics(fixture: Fixture, db: DatabaseSync): Promise<void> {
	const tempDir = mkdtempSync(join(tmpdir(), "memory-catalog-diag-"));
	const cases: Array<Record<string, unknown>> = [];
	let maxScoreDelta = 0;
	try {
		for (const entry of fixture.cases) {
			const row = db
				.prepare("SELECT id, scope, content FROM memories WHERE id = ?")
				.get(entry.recordId) as { id?: string; scope?: string; content?: string } | undefined;
			if (!row?.content) throw new Error(`case ${entry.id} 的目标记录不存在: ${entry.recordId}`);
			if (row.scope !== entry.scope) {
				throw new Error(
					`case ${entry.id} 的目标 scope 不匹配: db=${row.scope} fixture=${entry.scope}`,
				);
			}

			const snapshotPath = join(tempDir, `${entry.id}.db`);
			copyFileSync(MEMORY_DB_PATH, snapshotPath);
			let detail: ReturnType<typeof recallWithDetails>;
			try {
				detail = recallWithDetails(snapshotPath, row.content, entry.scope, entry.recordId);
			} finally {
				try {
					unlinkSync(snapshotPath);
				} catch {
					// 临时副本删除失败不影响诊断结果
				}
			}

			const keywords = extractKeywords(row.content);
			const targetRecord =
				detail.targetRecord ??
				({
					id: entry.recordId,
					scope: entry.scope,
					kind: entry.kind,
					content: row.content,
				} as MemoryRecord);

			const scored = detail.hits.map((hit) => {
				const breakdown = breakdownOf(hit.record, keywords, detail.now);
				const delta = Math.abs(breakdown.score - hit.score);
				if (delta > maxScoreDelta) maxScoreDelta = delta;
				return {
					id: hit.id,
					scope: hit.record.scope,
					kind: hit.record.kind,
					score: hit.score,
					breakdown,
				} satisfies DiagnosticHit;
			});
			const targetIndex = scored.findIndex((hit) => hit.id === entry.recordId);
			const rank = targetIndex + 1;
			// 目标在 hits 里时用召回时的 record（touchRecall 之前），否则用快照里的原记录。
			const targetBreakdown =
				targetIndex >= 0
					? scored[targetIndex].breakdown
					: breakdownOf(targetRecord, keywords, detail.now);
			const targetScore = targetIndex >= 0 ? scored[targetIndex].score : targetBreakdown.score;

			// 反事实：同一候选集、同一 query，只换权重，不加 kindBoost。
			const counterfactual = [...scored]
				.map((hit) => ({ id: hit.id, score: counterfactualScore(hit.breakdown) }))
				.sort((a, b) => b.score - a.score);
			const counterfactualRank =
				counterfactual.findIndex((hit) => hit.id === entry.recordId) + 1;
			const top5 = scored.slice(0, 5).map((hit) => ({
				id: hit.id,
				scope: hit.scope,
				kind: hit.kind,
				score: hit.score,
				components: {
					importance: hit.breakdown.importance,
					recency: hit.breakdown.recency,
					keyword: hit.breakdown.keyword,
					timesRecalled: hit.breakdown.timesRecalled,
					kindBoost: hit.breakdown.kindBoost,
				},
				contributions: hit.breakdown.contributions,
			}));

			const result = {
				id: entry.id,
				scope: entry.scope,
				difficulty: entry.difficulty,
				recordId: entry.recordId,
				queryChars: [...row.content].length,
				candidatePaths: {
					fts: detail.ftsIds.has(entry.recordId),
					recency: detail.recencyIds.has(entry.recordId),
					both: detail.ftsIds.has(entry.recordId) && detail.recencyIds.has(entry.recordId),
				},
				candidateCount: scored.length,
				rank,
				score: targetScore,
				components: {
					importance: targetBreakdown.importance,
					recency: targetBreakdown.recency,
					keyword: targetBreakdown.keyword,
					timesRecalled: targetBreakdown.timesRecalled,
					kindBoost: targetBreakdown.kindBoost,
				},
				contributions: targetBreakdown.contributions,
				top5,
				counterfactual: {
					rank: counterfactualRank,
					hitAt5: counterfactualRank > 0 && counterfactualRank <= 5,
					score: counterfactualScore(targetBreakdown),
				},
			};
			cases.push(result);

			const top1 = top5[0];
			console.log(
				[
					entry.id.padEnd(8),
					String(rank).padStart(3),
					targetScore.toFixed(3),
					`${targetBreakdown.importance.toFixed(3)}|${targetBreakdown.recency.toFixed(3)}|${targetBreakdown.keyword.toFixed(3)}`,
					top1 ? `${top1.scope} ${top1.score.toFixed(3)}` : "-",
				].join(" | "),
			);
		}
	} finally {
		rmSync(tempDir, { recursive: true, force: true });
	}

	if (maxScoreDelta > 1e-6) {
		throw new Error(`分量复算与引擎分数不一致，最大差 ${maxScoreDelta}`);
	}

	const ranks = cases.map((entry) => Number(entry.rank));
	const counterfactualRanks = cases.map((entry) =>
		Number((entry.counterfactual as { rank: number }).rank),
	);
	const top5Entries = cases.flatMap(
		(entry) => entry.top5 as Array<{ scope: string; contributions: WeightedContributions }>,
	);
	const targetEntries = cases.map((entry) => ({
		contributions: entry.contributions as WeightedContributions,
	}));
	const scopeCounts = { targetProject: 0, global: 0, session: 0, other: 0 };
	for (const entry of cases) {
		for (const hit of entry.top5 as Array<{ scope: string }>) {
			if (hit.scope === entry.scope) scopeCounts.targetProject++;
			else if (hit.scope === "global") scopeCounts.global++;
			else if (hit.scope.startsWith("session:")) scopeCounts.session++;
			else scopeCounts.other++;
		}
	}

	const average = (values: number[]): number =>
		values.length === 0 ? 0 : values.reduce((sum, value) => sum + value, 0) / values.length;
	const counterfactualHits = counterfactualRanks.filter((rank) => rank > 0 && rank <= 5).length;
	const summary = {
		caseCount: cases.length,
		candidatePaths: {
			fts: cases.filter((entry) => (entry.candidatePaths as { fts: boolean }).fts).length,
			recency: cases.filter((entry) => (entry.candidatePaths as { recency: boolean }).recency)
				.length,
			both: cases.filter((entry) => (entry.candidatePaths as { both: boolean }).both).length,
			neither: cases.filter(
				(entry) =>
					!(entry.candidatePaths as { fts: boolean; recency: boolean }).fts &&
					!(entry.candidatePaths as { fts: boolean; recency: boolean }).recency,
			).length,
		},
		rank: {
			min: Math.min(...ranks),
			median: median(ranks),
			max: Math.max(...ranks),
			zeroCount: ranks.filter((rank) => rank === 0).length,
		},
		top5ScopeCounts: scopeCounts,
		avgContributions: {
			top5: {
				importance: average(top5Entries.map((entry) => entry.contributions.importance)),
				recency: average(top5Entries.map((entry) => entry.contributions.recency)),
				keyword: average(top5Entries.map((entry) => entry.contributions.keyword)),
				timesRecalled: average(top5Entries.map((entry) => entry.contributions.timesRecalled)),
			},
			target: {
				importance: average(targetEntries.map((entry) => entry.contributions.importance)),
				recency: average(targetEntries.map((entry) => entry.contributions.recency)),
				keyword: average(targetEntries.map((entry) => entry.contributions.keyword)),
				timesRecalled: average(targetEntries.map((entry) => entry.contributions.timesRecalled)),
			},
		},
		counterfactual: {
			weights: COUNTERFACTUAL_WEIGHTS,
			hitAt5: counterfactualHits,
			hitRate: counterfactualHits / cases.length,
			rank: {
				min: Math.min(...counterfactualRanks),
				median: median(counterfactualRanks),
				max: Math.max(...counterfactualRanks),
			},
		},
	};

	console.log("\n[诊断汇总]");
	console.log(
		`候选路径：FTS ${summary.candidatePaths.fts}/${cases.length}，` +
			`recency ${summary.candidatePaths.recency}/${cases.length}，` +
			`两路都进 ${summary.candidatePaths.both}/${cases.length}，` +
			`都没进 ${summary.candidatePaths.neither}/${cases.length}`,
	);
	console.log(
		`目标最终名次：min ${summary.rank.min} / median ${summary.rank.median} / max ${summary.rank.max}` +
			`（未召回 ${summary.rank.zeroCount} 条）`,
	);
	console.log(
		`top-5 scope：目标 project ${scopeCounts.targetProject}，global ${scopeCounts.global}，` +
			`session ${scopeCounts.session}，其他 ${scopeCounts.other}`,
	);
	console.log(
		`平均加权贡献：top-5 recency ${summary.avgContributions.top5.recency.toFixed(3)} / ` +
			`keyword ${summary.avgContributions.top5.keyword.toFixed(3)}；` +
			`目标 recency ${summary.avgContributions.target.recency.toFixed(3)} / ` +
			`keyword ${summary.avgContributions.target.keyword.toFixed(3)}`,
	);
	console.log(
		`反事实权重 importance*0.3 + recency*0.15 + keyword*0.5 + timesRecalled*0.05：` +
			`Hit@5 ${summary.counterfactual.hitAt5}/${cases.length} ` +
			`(${pct(summary.counterfactual.hitRate)})，目标名次 min ${summary.counterfactual.rank.min} / ` +
			`median ${summary.counterfactual.rank.median} / max ${summary.counterfactual.rank.max}`,
	);

	writeFileSync(
		DIAGNOSTIC_PATH,
		`${JSON.stringify(
			{
				meta: {
					createdAt: new Date().toISOString(),
					fixture: FIXTURE_PATH,
					memoryDb: MEMORY_DB_PATH,
					dbReadOnly: true,
					query: "目标记忆完整正文",
					recall: { scopes: "['global', case.scope]", rankLimit: 200 },
					currentWeights: CURRENT_WEIGHTS,
					counterfactualWeights: COUNTERFACTUAL_WEIGHTS,
					note: "诊断模式不调用模型；每次召回使用从原库复制的临时快照",
				},
				summary,
				cases,
			},
			null,
			2,
		)}\n`,
		"utf8",
	);
	console.log(`\n[诊断结果] 已写入 ${DIAGNOSTIC_PATH}`);
}

// ── 权重矩阵：用主实验的真实 query 重算分数 ────────────────

interface MainResultCase {
	id: string;
	queryA: string;
	queryB: string;
}

interface MainResult {
	cases: MainResultCase[];
}

interface WeightScheme {
	key: "W0" | "W1" | "W2" | "W3" | "W4" | "W5";
	description: string;
	base: typeof CURRENT_WEIGHTS;
	scopeBoost?: number;
	logImportance?: boolean;
}

const WEIGHT_SCHEMES: WeightScheme[] = [
	{ key: "W0", description: "现状", base: CURRENT_WEIGHTS },
	{
		key: "W1",
		description: "importance*0.30 + recency*0.15 + keyword*0.50 + timesRecalled*0.05",
		base: { importance: 0.3, recency: 0.15, keyword: 0.5, timesRecalled: 0.05 },
	},
	{
		key: "W2",
		description: "温和：importance*0.40 + recency*0.20 + keyword*0.35 + timesRecalled*0.05",
		base: { importance: 0.4, recency: 0.2, keyword: 0.35, timesRecalled: 0.05 },
	},
	{
		key: "W3",
		description: "W0 + 当前 case.scope 记录分数 ×1.2",
		base: CURRENT_WEIGHTS,
		scopeBoost: 1.2,
	},
	{
		key: "W4",
		description: "W1 + 当前 case.scope 记录分数 ×1.2",
		base: { importance: 0.3, recency: 0.15, keyword: 0.5, timesRecalled: 0.05 },
		scopeBoost: 1.2,
	},
	{
		key: "W5",
		description:
			"W0 但 importance 先算 log(1+raw)/log(11) 再乘 0.45（raw 为截断到 1 之前的原始 importance）",
		base: CURRENT_WEIGHTS,
		logImportance: true,
	},
];

interface SchemeScore {
	score: number;
	importanceUsed: number;
	scopeBoosted: boolean;
}

function scoreUnderScheme(
	scope: string,
	breakdown: Breakdown,
	scheme: WeightScheme,
	caseScope: string,
): SchemeScore {
	const importanceUsed = scheme.logImportance
		? Math.min(1, Math.log(1 + breakdown.rawImportance) / Math.log(11))
		: breakdown.importance;
	let score =
		(importanceUsed * scheme.base.importance +
			breakdown.recency * scheme.base.recency +
			breakdown.keyword * scheme.base.keyword +
			breakdown.timesRecalled * scheme.base.timesRecalled) *
		breakdown.kindBoost;
	const scopeBoosted = Boolean(scheme.scopeBoost && scope === caseScope);
	if (scopeBoosted && scheme.scopeBoost) score *= scheme.scopeBoost;
	return { score, importanceUsed, scopeBoosted };
}

function distributionOf(values: number[]): Record<string, number> {
	const sorted = [...values].sort((a, b) => a - b);
	const quantile = (p: number): number => {
		if (sorted.length === 0) return 0;
		const index = (sorted.length - 1) * p;
		const low = Math.floor(index);
		const high = Math.ceil(index);
		return sorted[low] + (sorted[high] - sorted[low]) * (index - low);
	};
	return {
		n: sorted.length,
		min: sorted[0] ?? 0,
		p10: quantile(0.1),
		p25: quantile(0.25),
		p50: quantile(0.5),
		p75: quantile(0.75),
		p90: quantile(0.9),
		max: sorted[sorted.length - 1] ?? 0,
		mean: sorted.length ? sorted.reduce((sum, value) => sum + value, 0) / sorted.length : 0,
		ge1: sorted.filter((value) => value >= 1).length,
		ge1_5: sorted.filter((value) => value >= 1.5).length,
		ge2: sorted.filter((value) => value >= 2).length,
		atCeiling: sorted.filter((value) => value >= 10).length,
	};
}

interface ScoredCandidate {
	id: string;
	scope: string;
	kind: string;
	breakdown: Breakdown;
}

function scopeBucket(scope: string, caseScope: string): "targetProject" | "global" | "session" | "other" {
	if (scope === caseScope) return "targetProject";
	if (scope === "global") return "global";
	if (scope.startsWith("session:")) return "session";
	return "other";
}

async function runWeightMatrix(fixture: Fixture, db: DatabaseSync): Promise<void> {
	if (!existsSync(RESULT_PATH)) throw new Error(`主实验结果不存在，先跑主实验: ${RESULT_PATH}`);
	const main = JSON.parse(readFileSync(RESULT_PATH, "utf8")) as MainResult;
	const mainById = new Map(main.cases.map((entry) => [entry.id, entry]));

	const tempDir = mkdtempSync(join(tmpdir(), "memory-catalog-weights-"));
	const cases: Array<Record<string, unknown>> = [];
	try {
		for (const entry of fixture.cases) {
			const mainCase = mainById.get(entry.id);
			if (!mainCase) throw new Error(`主实验结果里缺少 case ${entry.id}`);
			const perCondition: Record<string, unknown> = { id: entry.id, scope: entry.scope };
			for (const condition of ["A", "B"] as const) {
				const query = condition === "A" ? mainCase.queryA : mainCase.queryB;
				const snapshotPath = join(tempDir, `${entry.id}-${condition}.db`);
				copyFileSync(MEMORY_DB_PATH, snapshotPath);
				let detail: ReturnType<typeof recallWithDetails>;
				try {
					detail = recallWithDetails(snapshotPath, query, entry.scope, entry.recordId);
				} finally {
					try {
						unlinkSync(snapshotPath);
					} catch {
						// 临时副本删除失败不影响评估
					}
				}

				const keywords = extractKeywords(query);
				const scored: ScoredCandidate[] = detail.hits.map((hit) => ({
					id: hit.id,
					scope: hit.record.scope,
					kind: hit.record.kind,
					breakdown: breakdownOf(hit.record, keywords, detail.now),
				}));
				const targetCandidate = scored.find((hit) => hit.id === entry.recordId) ?? null;
				const targetFallback: ScoredCandidate | null = detail.targetRecord
					? {
							id: detail.targetRecord.id,
							scope: detail.targetRecord.scope,
							kind: detail.targetRecord.kind,
							breakdown: breakdownOf(detail.targetRecord, keywords, detail.now),
						}
					: null;

				const byScheme: Record<string, unknown> = {};
				for (const scheme of WEIGHT_SCHEMES) {
					const ranked = scored
						.map((candidate) => ({
							id: candidate.id,
							scope: candidate.scope,
							score: scoreUnderScheme(
								candidate.scope,
								candidate.breakdown,
								scheme,
								entry.scope,
							).score,
						}))
						.sort((a, b) => b.score - a.score);
					const targetRank = ranked.findIndex((hit) => hit.id === entry.recordId) + 1;
					const top5 = ranked.slice(0, 5);
					const targetScore =
						targetCandidate !== null
						? scoreUnderScheme(
								targetCandidate.scope,
								targetCandidate.breakdown,
								scheme,
								entry.scope,
							)
						: targetFallback
							? scoreUnderScheme(
									targetFallback.scope,
									targetFallback.breakdown,
									scheme,
									entry.scope,
								)
							: null;
					byScheme[scheme.key] = {
						rank: targetRank,
						hitAt5: targetRank > 0 && targetRank <= 5,
						rrAt5: targetRank > 0 && targetRank <= 5 ? 1 / targetRank : 0,
						targetScore: targetScore?.score ?? null,
						targetImportanceUsed: targetScore?.importanceUsed ?? null,
						targetScopeBoosted: targetScore?.scopeBoosted ?? false,
						top5Scopes: top5.map((hit) => scopeBucket(hit.scope, entry.scope)),
					};
				}
				perCondition[condition] = { query, candidateCount: scored.length, schemes: byScheme };
			}
			cases.push(perCondition);
		}
	} finally {
		rmSync(tempDir, { recursive: true, force: true });
	}

	const conditions: Record<string, Record<string, unknown>> = { A: {}, B: {} };
	for (const condition of ["A", "B"] as const) {
		for (const scheme of WEIGHT_SCHEMES) {
			const cells = cases.map(
				(entry) =>
					(entry[condition] as {
						schemes: Record<string, { hitAt5: boolean; rrAt5: number; top5Scopes: string[] }>;
					}).schemes[scheme.key],
			);
			const top5ScopeCounts = { targetProject: 0, global: 0, session: 0, other: 0 };
			for (const cell of cells) {
				for (const bucket of cell.top5Scopes) {
					top5ScopeCounts[bucket as keyof typeof top5ScopeCounts]++;
				}
			}
			conditions[condition][scheme.key] = {
				hitAt5: cells.filter((cell) => cell.hitAt5).length,
				hitRate: cells.filter((cell) => cell.hitAt5).length / cells.length,
				mrrAt5: cells.reduce((sum, cell) => sum + cell.rrAt5, 0) / cells.length,
				top5ScopeCounts,
			};
		}
	}

	const pairByCondition: Record<string, { w4Wins: number; w0Wins: number; ties: number }> = {};
	for (const condition of ["A", "B"] as const) {
		let w4Wins = 0;
		let w0Wins = 0;
		let ties = 0;
		for (const entry of cases) {
			const schemes = (entry[condition] as {
				schemes: Record<string, { hitAt5: boolean }>;
			}).schemes;
			const w0 = schemes.W0.hitAt5;
			const w4 = schemes.W4.hitAt5;
			if (w4 && !w0) w4Wins++;
			else if (w0 && !w4) w0Wins++;
			else ties++;
		}
		pairByCondition[condition] = { w4Wins, w0Wins, ties };
	}
	const pairTotal = {
		w4Wins:
			(pairByCondition.A as { w4Wins: number }).w4Wins +
			(pairByCondition.B as { w4Wins: number }).w4Wins,
		w0Wins:
			(pairByCondition.A as { w0Wins: number }).w0Wins +
			(pairByCondition.B as { w0Wins: number }).w0Wins,
		ties: (pairByCondition.A as { ties: number }).ties + (pairByCondition.B as { ties: number }).ties,
	};

	const globalImportance = (
		db
			.prepare(
				`SELECT importance FROM memories
				 WHERE scope = 'global' AND archived_at IS NULL AND superseded_by IS NULL`,
			)
			.all() as Array<{ importance: number }>
	).map((row) => row.importance);
	const targetIds = fixture.cases.map((entry) => entry.recordId);
	const targetImportanceRows = db
		.prepare(
			`SELECT id, importance FROM memories WHERE id IN (${targetIds.map(() => "?").join(", ")})`,
		)
		.all(...targetIds) as Array<{ id: string; importance: number }>;
	const targetImportance = targetImportanceRows.map((row) => row.importance);

	const summary = {
		conditions,
		pairW4vsW0: { byCondition: pairByCondition, total: pairTotal },
		importanceDistribution: {
			globalActive: distributionOf(globalImportance),
			projectTargets: distributionOf(targetImportance),
		},
	};

	console.log("\n[权重矩阵] 条件 × 权重：Hit@5(命中/20) / MRR@5");
	console.log(["条件", ...WEIGHT_SCHEMES.map((scheme) => scheme.key)].join(" | "));
	for (const condition of ["A", "B"] as const) {
		const cells = WEIGHT_SCHEMES.map((scheme) => {
			const value = conditions[condition][scheme.key] as { hitAt5: number; mrrAt5: number };
			return `${value.hitAt5}/20 / ${value.mrrAt5.toFixed(3)}`;
		});
		console.log([condition, ...cells].join(" | "));
	}

	console.log("\n[每 case 命中名次] W1 / W4（0 = 未进前 5）");
	console.log("caseId | W1-A | W1-B | W4-A | W4-B");
	for (const entry of cases) {
		const a = (entry.A as { schemes: Record<string, { rank: number }> }).schemes;
		const b = (entry.B as { schemes: Record<string, { rank: number }> }).schemes;
		console.log(
			[
				String(entry.id).padEnd(8),
				String(a.W1.rank).padStart(4),
				String(b.W1.rank).padStart(4),
				String(a.W4.rank).padStart(4),
				String(b.W4.rank).padStart(4),
			].join(" | "),
		);
	}

	const pair = pairByCondition as Record<string, { w4Wins: number; w0Wins: number; ties: number }>;
	console.log(
		`\nW4 vs W0（按 Hit@5 逐条配对）：A 胜${pair.A.w4Wins}/平${pair.A.ties}/负${pair.A.w0Wins}；` +
			`B 胜${pair.B.w4Wins}/平${pair.B.ties}/负${pair.B.w0Wins}；` +
			`合计 胜${pairTotal.w4Wins}/平${pairTotal.ties}/负${pairTotal.w0Wins}`,
	);

	const g = summary.importanceDistribution.globalActive;
	const t = summary.importanceDistribution.projectTargets;
	console.log(
		`\n[importance 原始值] global active n=${g.n}：min ${g.min.toFixed(3)} / ` +
			`p25 ${g.p25.toFixed(3)} / p50 ${g.p50.toFixed(3)} / p75 ${g.p75.toFixed(3)} / ` +
			`p90 ${g.p90.toFixed(3)} / max ${g.max.toFixed(3)}；>=1 ${g.ge1}/${g.n}，` +
			`>=2 ${g.ge2}/${g.n}，>=10 ${g.atCeiling}/${g.n}`,
	);
	console.log(
		`project 目标 n=${t.n}：min ${t.min.toFixed(3)} / p50 ${t.p50.toFixed(3)} / ` +
			`max ${t.max.toFixed(3)}；>=1 ${t.ge1}/${t.n}`,
	);
	for (const condition of ["A", "B"] as const) {
		const w0 = conditions[condition].W0 as {
			top5ScopeCounts: { global: number; targetProject: number };
		};
		const w5 = conditions[condition].W5 as {
			top5ScopeCounts: { global: number; targetProject: number };
		};
		console.log(
			`W5 top-5 scope（${condition}）：W0 global ${w0.top5ScopeCounts.global}/100、` +
				`目标 project ${w0.top5ScopeCounts.targetProject}；` +
				`W5 global ${w5.top5ScopeCounts.global}/100、目标 project ${w5.top5ScopeCounts.targetProject}`,
		);
	}

	writeFileSync(
		WEIGHT_MATRIX_PATH,
		`${JSON.stringify(
			{
				meta: {
					createdAt: new Date().toISOString(),
					fixture: FIXTURE_PATH,
					querySource: RESULT_PATH,
					memoryDb: MEMORY_DB_PATH,
					dbReadOnly: true,
					recall: { scopes: "['global', case.scope]", candidateLimit: 200 },
					weights: WEIGHT_SCHEMES.map((scheme) => ({
						key: scheme.key,
						description: scheme.description,
						base: scheme.base,
						scopeBoost: scheme.scopeBoost ?? null,
						logImportance: scheme.logImportance ?? false,
					})),
					note: "同一 case/条件使用同一临时快照与同一候选集，只改分数计算；不调用模型",
				},
				summary,
				cases,
			},
			null,
			2,
		)}\n`,
		"utf8",
	);
	console.log(`\n[权重矩阵结果] 已写入 ${WEIGHT_MATRIX_PATH}`);
}

// ── 主流程 ─────────────────────────────────────────────────

function pct(value: number): string {
	return `${(value * 100).toFixed(1)}%`;
}

async function main(): Promise<void> {
	if (!existsSync(FIXTURE_PATH)) throw new Error(`评测集不存在: ${FIXTURE_PATH}`);
	if (!existsSync(MEMORY_DB_PATH)) throw new Error(`记忆库不存在: ${MEMORY_DB_PATH}`);

	const fixture = JSON.parse(readFileSync(FIXTURE_PATH, "utf8")) as Fixture;
	console.log("[db] memory.db 只读统计 + 召回在临时副本上执行（原库不写）");

	const readable = new DatabaseSync(MEMORY_DB_PATH, { readOnly: true });
	let projectsDb: DatabaseSync | null = null;
	try {
		projectsDb = new DatabaseSync(PROJECTS_DB_PATH, { readOnly: true });
	} catch {
		projectsDb = null;
	}

	try {
		if (DIAGNOSE) {
			console.log(
				"\n[诊断] query = 目标记忆完整正文；rankLimit=200；只换权重算反事实，不调模型",
			);
			await runDiagnostics(fixture, readable);
			return;
		}
		if (WEIGHT_MATRIX) {
			console.log(
				"\n[权重矩阵] query 取自主实验结果文件的 queryA/queryB；同一候选集只换权重，不调模型",
			);
			await runWeightMatrix(fixture, readable);
			return;
		}
		const config = resolveModelConfig();
		console.log(`[config] baseUrl=${config.baseUrl} (${config.baseUrlSource}) model=${config.model}`);
		console.log(`[config] systemPrompt=${JSON.stringify(SYSTEM_PROMPT)}`);
		const catalogByScope = new Map<string, Catalog>();
		for (const entry of fixture.scopes) {
			const projectId = entry.scope.slice("project:".length);
			const projectName = readProjectName(projectsDb, projectId);
			const catalog = buildCatalog(projectId, projectName, readable);
			catalogByScope.set(entry.scope, catalog);
		}

		console.log("\n[目录] 实时统计（active = archived_at IS NULL AND superseded_by IS NULL）");
		for (const [scope, catalog] of catalogByScope) {
			console.log(`  ${scope}`);
			console.log(`    ${catalog.projectLine}`);
			console.log(`    ${catalog.globalLine}`);
		}

		const chosen = ONLY_CASE
			? fixture.cases.filter((entry) => entry.id === ONLY_CASE)
			: DRY_RUN
				? fixture.cases.slice(0, 1)
				: fixture.cases;
		if (chosen.length === 0) throw new Error(`没有匹配的 case: ${ONLY_CASE}`);

		const tempDir = mkdtempSync(join(tmpdir(), "memory-catalog-ab-"));
		const results: CaseResult[] = [];
		try {
			for (const entry of chosen) {
				const catalog = catalogByScope.get(entry.scope);
				if (!catalog) throw new Error(`case ${entry.id} 的 scope 不在目录表中: ${entry.scope}`);

				const promptA = promptFor(entry.question, catalog.projectName);
				const promptB = promptFor(entry.question, catalog.projectName, catalog.block);

				if (DRY_RUN || ONLY_CASE) {
					console.log(`\n${"=".repeat(72)}\n[dry-run] ${entry.id} (${entry.difficulty}) scope=${entry.scope}`);
					console.log("--- 条件 A 完整 prompt ---");
					console.log(promptA);
					console.log("--- 条件 B 完整 prompt ---");
					console.log(promptB);
					console.log("--- A/B 差异 ---");
					const bWithoutCatalog = promptB.replace(`${catalog.block}\n`, "");
					const onlyCatalogDiff = bWithoutCatalog === promptA;
					console.log(
						`A ${[...promptA].length} 字，B ${[...promptB].length} 字，目录段 ${[...catalog.block].length} 字` +
							`；B 去掉目录段后与 A 逐字相同: ${onlyCatalogDiff}`,
					);
					if (!onlyCatalogDiff) throw new Error(`case ${entry.id} 的 A/B 差异不只目录段`);
					console.log(catalog.block);
				}

				const rawA = await askModel(config, promptA);
				const rawB = await askModel(config, promptB);
				const parsedA = parseQuery(rawA, entry.question);
				const parsedB = parseQuery(rawB, entry.question);

				const recallA = runRecall(tempDir, `${entry.id}-A`, parsedA.query, entry.scope, entry.recordId);
				const recallB = runRecall(tempDir, `${entry.id}-B`, parsedB.query, entry.scope, entry.recordId);
				// 辅助诊断只读同一批临时快照口径，不参与 Hit@5 / MRR / 胜负判定。
				const fullRecallA = runRecall(
					tempDir,
					`${entry.id}-A-full`,
					parsedA.query,
					entry.scope,
					entry.recordId,
					200,
				);
				const fullRecallB = runRecall(
					tempDir,
					`${entry.id}-B-full`,
					parsedB.query,
					entry.scope,
					entry.recordId,
					200,
				);

				const hitA = recallA.rank > 0;
				const hitB = recallB.rank > 0;
				const winner: "A" | "B" | "tie" = hitA && !hitB ? "A" : hitB && !hitA ? "B" : "tie";

				const result: CaseResult = {
					id: entry.id,
					scope: entry.scope,
					projectName: catalog.projectName,
					difficulty: entry.difficulty,
					question: entry.question,
					recordId: entry.recordId,
					queryA: parsedA.query,
					queryB: parsedB.query,
					queryLenA: [...parsedA.query].length,
					queryLenB: [...parsedB.query].length,
					hitA,
					hitB,
					rrA: hitA ? 1 / recallA.rank : 0,
					rrB: hitB ? 1 / recallB.rank : 0,
					rankA: recallA.rank,
					rankB: recallB.rank,
					fullRankA: fullRecallA.rank,
					fullRankB: fullRecallB.rank,
					fallbackA: parsedA.fallback,
					fallbackB: parsedB.fallback,
					rawA,
					rawB,
					topHitIdsA: recallA.topIds,
					topHitIdsB: recallB.topIds,
					winner,
				};
				results.push(result);

				if (DRY_RUN || ONLY_CASE) {
					console.log("--- query / 召回 ---");
					console.log(`A raw: ${JSON.stringify(rawA)}`);
					console.log(`A query: ${JSON.stringify(parsedA.query)} fallback=${parsedA.fallback}`);
					console.log(`B raw: ${JSON.stringify(rawB)}`);
					console.log(`B query: ${JSON.stringify(parsedB.query)} fallback=${parsedB.fallback}`);
					console.log(`A rank=${recallA.rank} hit=${hitA} | B rank=${recallB.rank} hit=${hitB}`);
				}
			}
		} finally {
			rmSync(tempDir, { recursive: true, force: true });
		}

		const hitA = results.filter((r) => r.hitA).length;
		const hitB = results.filter((r) => r.hitB).length;
		const mrrA = results.reduce((sum, r) => sum + r.rrA, 0) / results.length;
		const mrrB = results.reduce((sum, r) => sum + r.rrB, 0) / results.length;
		const winsA = results.filter((r) => r.winner === "A").length;
		const winsB = results.filter((r) => r.winner === "B").length;
		const ties = results.filter((r) => r.winner === "tie").length;
		const avgLenA = results.reduce((sum, r) => sum + r.queryLenA, 0) / results.length;
		const avgLenB = results.reduce((sum, r) => sum + r.queryLenB, 0) / results.length;
		const fallbacks = results.filter((r) => r.fallbackA || r.fallbackB);

		const summary = {
			caseCount: results.length,
			hitA,
			hitB,
			hitRateA: hitA / results.length,
			hitRateB: hitB / results.length,
			mrrA,
			mrrB,
			winsA,
			winsB,
			ties,
			avgQueryLenA: avgLenA,
			avgQueryLenB: avgLenB,
			fallbackCountA: results.filter((r) => r.fallbackA).length,
			fallbackCountB: results.filter((r) => r.fallbackB).length,
			fallbackCases: fallbacks.map((r) => ({
				id: r.id,
				fallbackA: r.fallbackA,
				fallbackB: r.fallbackB,
			})),
			// 辅助诊断，不进主指标。
			auxFullRank: {
				avgRankA: results.reduce((sum, r) => sum + r.fullRankA, 0) / results.length,
				avgRankB: results.reduce((sum, r) => sum + r.fullRankB, 0) / results.length,
				bBetter: results.filter((r) => r.fullRankB < r.fullRankA).length,
				aBetter: results.filter((r) => r.fullRankA < r.fullRankB).length,
				same: results.filter((r) => r.fullRankA === r.fullRankB).length,
			},
		};

		console.log("\n[汇总]");
		console.log(
			[
				"条件",
				"Hit@5",
				"MRR",
				"胜/平/负",
				"平均query长度",
			].join(" | "),
		);
		console.log(
			[
				"A（无目录）",
				`${hitA}/${results.length} (${pct(summary.hitRateA)})`,
				mrrA.toFixed(4),
				`A胜${winsA} / 平${ties} / B胜${winsB}`,
				avgLenA.toFixed(1),
			].join(" | "),
		);
		console.log(
			[
				"B（有目录）",
				`${hitB}/${results.length} (${pct(summary.hitRateB)})`,
				mrrB.toFixed(4),
				`A胜${winsA} / 平${ties} / B胜${winsB}`,
				avgLenB.toFixed(1),
			].join(" | "),
		);
		console.log(
			`fallback: A=${summary.fallbackCountA} B=${summary.fallbackCountB}` +
				(fallbacks.length
					? `；涉及 ${fallbacks.map((r) => r.id).join(", ")}`
					: "；无"),
		);
		console.log(
			`[辅助诊断，不进主指标] limit=200 真实排名：A 平均 ${summary.auxFullRank.avgRankA.toFixed(1)}` +
				` / B 平均 ${summary.auxFullRank.avgRankB.toFixed(1)}` +
				`；B 更靠前 ${summary.auxFullRank.bBetter} 条、A 更靠前 ${summary.auxFullRank.aBetter} 条、` +
				`相同 ${summary.auxFullRank.same} 条`,
		);

		if (!DRY_RUN && !ONLY_CASE) {
			const payload = {
				meta: {
					createdAt: new Date().toISOString(),
					fixture: FIXTURE_PATH,
					memoryDb: MEMORY_DB_PATH,
					dbReadOnly: true,
					systemPrompt: SYSTEM_PROMPT,
					model: {
						baseUrl: config.baseUrl,
						baseUrlSource: config.baseUrlSource,
						model: config.model,
						temperature: 0,
						maxTokens: 64,
						enableThinking: false,
					},
					recall: { scopes: "['global', case.scope]", limit: RECALL_LIMIT },
					auxDiagnostic:
						"fullRankA/fullRankB = 同一 query 在 limit=200 下的目标排名，仅用于判断 Hit@5 地板效应，不参与主指标",
					catalogRule: {
						active: "archived_at IS NULL AND superseded_by IS NULL",
						kinds: "top 3",
						topics: "Intl.Segmenter zh-CN, Han 2-4 chars, stopwords removed, top 4 by doc frequency",
						maxBlockChars: MAX_CATALOG_CHARS,
					},
				},
				catalogs: [...catalogByScope.entries()].map(([scope, catalog]) => ({
					scope,
					projectName: catalog.projectName,
					projectLine: catalog.projectLine,
					globalLine: catalog.globalLine,
					block: catalog.block,
					project: catalog.project,
					global: catalog.global,
				})),
				summary,
				cases: results,
			};
			writeFileSync(RESULT_PATH, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
			console.log(`\n[结果] 已写入 ${RESULT_PATH}`);
		} else {
			console.log("\n[dry-run] 未写结果文件");
		}
	} finally {
		readable.close();
		projectsDb?.close();
	}
}

main().catch((error) => {
	console.error(`\n[fatal] ${error instanceof Error ? error.message : String(error)}`);
	process.exit(1);
});
