/**
 * 压缩摘要技术选型效果测试（A / C / C+L，真实模型，单次运行）。
 *
 * 目的：回答「滚动摘要 (A) / 归档检索 (C) / 归档检索 + 硬约束账本 (C+L) 这套选型是否值得」。
 *
 * 设计（照 2026-12-04 `bench.mjs` 的场景与判分，不重新编）：
 *  - 3 个合成长任务（deploy / research / incident），原 5 段 + 3 段低信息 filler = 8 次压缩；
 *  - 摘要预算 600 tokens，制造 A 的细节丢失；
 *  - 每次压缩的滚动摘要 M1..M8 逐条归档成 `pi.compaction` entry；
 *  - A = 只给最终滚动摘要 M8；
 *  - C = M8 + 每个问题调 `CompactionArchiveStore.search(conversationId, question, 3)`，
 *        `formatArchiveHits(hits)` 的 JSON 作为「历史摘要检索结果」；
 *  - C+L = C + `activeConstraints(conversationId, 8)` 经 `formatConstraintLedger` 生成的硬约束块。
 *
 * 统计：判分准确率（总 / early / mid / late / cross / 约束题子集）、回答上下文字符数、
 * API prompt/completion tokens、单次问答耗时、C 的检索命中与账本注入长度。
 *
 * 输出：控制台 markdown 表 + `D:/Projects/bench/compact-summary-1204/effect-<timestamp>.json`。
 *
 * 用法（在 ts/apps/server 下）：
 *   pnpm compaction-effect
 *
 * 只跑评测，不改产品代码；真实模型不可用时直接报错，不回退 faux。
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { EntryRecord } from "@earendil-works/pi-durable";
import { CompactionArchiveStore } from "../src/compaction-archive.ts";
import {
	extractConstraints,
	formatConstraintLedger,
	MAX_LEDGER_INJECTION_CHARS,
	MAX_LEDGER_INJECTION_ITEMS,
} from "../src/constraint-ledger.ts";
import { formatArchiveHits } from "../src/query-tools.ts";

// ── 配置 ────────────────────────────────────────────────────────────────
const BASE = process.env.BENCH_BASE_URL ?? "http://127.0.0.1:3425/v1";
const MODEL = process.env.BENCH_MODEL ?? "auto/deepseek-v4.1-flash";
const ENV_FILE = resolve(import.meta.dirname ?? ".", "../.env");
const OUT_DIR = "D:/Projects/bench/compact-summary-1204";
const SUMMARY_MAX_TOKENS = 600;
const QA_MAX_TOKENS = 1200;
const CONCURRENCY = 4;
/** 5 个原始段 + 3 个 filler = 8 次压缩。 */
const COMPRESSION_COUNT = 8;
const FILLER_COUNT = 3;
const RETRIEVAL_LIMIT = 3;
const QA_SYSTEM = "你是严谨的任务续跑助手，只依据给定材料作答，输出严格 JSON。";

const GROUPS = ["early", "mid", "late", "cross"] as const;
type Group = (typeof GROUPS)[number];
const CONDITIONS = ["A", "C", "C+L"] as const;
type Condition = (typeof CONDITIONS)[number];

// ── 密钥（只读，不打印） ────────────────────────────────────────────────
function readKey(): string {
	const text = readFileSync(ENV_FILE, "utf8");
	const line = text.split(/\r?\n/).find((item) => item.startsWith("MAGPIE_API_KEY="));
	if (!line) throw new Error("MAGPIE_API_KEY not found in ts/apps/server/.env");
	return line.slice("MAGPIE_API_KEY=".length).trim();
}
const KEY = readKey();

// ── 并发闸门与计量 ──────────────────────────────────────────────────────
let active = 0;
const waiting: Array<() => void> = [];
async function slot<T>(fn: () => Promise<T>): Promise<T> {
	if (active >= CONCURRENCY) await new Promise<void>((resolveSlot) => waiting.push(resolveSlot));
	active += 1;
	try {
		return await fn();
	} finally {
		active -= 1;
		const next = waiting.shift();
		if (next) next();
	}
}

interface Meter {
	label: string;
	calls: number;
	failed: number;
	promptTokens: number;
	completionTokens: number;
	reasoningTokens: number;
	latencyMs: number;
}

function createMeter(label: string): Meter {
	return {
		label,
		calls: 0,
		failed: 0,
		promptTokens: 0,
		completionTokens: 0,
		reasoningTokens: 0,
		latencyMs: 0,
	};
}

const compressionMeter = createMeter("compression");
const qaMeters: Record<Condition, Meter> = {
	A: createMeter("qa:A"),
	C: createMeter("qa:C"),
	"C+L": createMeter("qa:C+L"),
};

interface Usage {
	prompt_tokens?: number;
	completion_tokens?: number;
	completion_tokens_details?: { reasoning_tokens?: number };
}

interface ChatMessage {
	role: "system" | "user";
	content: string;
}

interface ChatResult {
	text: string;
	reasoning: string;
	finish: string | undefined;
	usage: Usage;
	latencyMs: number;
}

interface ChatCompletionResponse {
	choices?: Array<{
		message?: { content?: string; reasoning_content?: string };
		finish_reason?: string;
	}>;
	usage?: Usage;
}

async function chat(
	messages: ChatMessage[],
	maxTokens: number,
	tag: string,
	meter: Meter,
): Promise<ChatResult> {
	for (let attempt = 1; attempt <= 3; attempt += 1) {
		const started = Date.now();
		try {
			return await slot(async () => {
				const response = await fetch(`${BASE}/chat/completions`, {
					method: "POST",
					headers: {
						Authorization: `Bearer ${KEY}`,
						"Content-Type": "application/json",
					},
					body: JSON.stringify({ model: MODEL, messages, max_tokens: maxTokens }),
					signal: AbortSignal.timeout(180_000),
				});
				if (!response.ok) {
					throw new Error(`HTTP ${response.status}: ${(await response.text()).slice(0, 300)}`);
				}
				const json = (await response.json()) as ChatCompletionResponse;
				const usage = json.usage ?? {};
				const latencyMs = Date.now() - started;
				meter.calls += 1;
				meter.promptTokens += usage.prompt_tokens ?? 0;
				meter.completionTokens += usage.completion_tokens ?? 0;
				meter.reasoningTokens += usage.completion_tokens_details?.reasoning_tokens ?? 0;
				meter.latencyMs += latencyMs;
				const message = json.choices?.[0]?.message ?? {};
				console.log(
					`  [${tag}] ${(latencyMs / 1000).toFixed(1)}s in=${usage.prompt_tokens ?? "?"} out=${usage.completion_tokens ?? "?"} reasoning=${usage.completion_tokens_details?.reasoning_tokens ?? 0} finish=${json.choices?.[0]?.finish_reason ?? "?"}`,
				);
				return {
					text: (message.content ?? "").trim(),
					reasoning: (message.reasoning_content ?? "").trim(),
					finish: json.choices?.[0]?.finish_reason,
					usage,
					latencyMs,
				};
			});
		} catch (error) {
			if (attempt === 3) {
				meter.failed += 1;
				console.error(`  [${tag}] FAILED after 3 attempts: ${(error as Error).message}`);
				throw error;
			}
			console.warn(`  [${tag}] attempt ${attempt} failed: ${(error as Error).message}; retrying`);
			await new Promise((resolveWait) => setTimeout(resolveWait, 2000 * attempt));
		}
	}
	throw new Error("unreachable");
}

async function preflight(): Promise<void> {
	try {
		const response = await fetch(`${BASE}/models`, {
			headers: { Authorization: `Bearer ${KEY}` },
			signal: AbortSignal.timeout(10_000),
		});
		if (!response.ok) {
			throw new Error(`GET ${BASE}/models -> HTTP ${response.status}`);
		}
	} catch (error) {
		throw new Error(`本地网关不可用（${BASE}）：${(error as Error).message}。未回退 faux。`);
	}
	console.log(`网关可用：${BASE}，模型 ${MODEL}`);
}

// ── 内核原文提示词（与 12-04 bench.mjs 一致） ───────────────────────────
const SUMMARY_SYSTEM = `You are a context summarization assistant. Your task is to read a conversation between a user and an AI assistant, then produce a structured summary following the exact format specified.

Do NOT continue the conversation. Do NOT respond to any questions in the conversation. ONLY output the structured summary.`;

const SUMMARY_PROMPT = `The messages above are a conversation to summarize. Create a structured context checkpoint summary that another LLM will use to continue the work. If the conversation starts with an earlier summary, preserve its information and fold the newer messages into it.

Use this EXACT format:

## Goal
[What is the user trying to accomplish? Can be multiple items if the session covers different tasks.]

## Constraints & Preferences
- [Any constraints, preferences, or requirements mentioned by user]
- [Or "(none)" if none were mentioned]

## Progress
### Done
- [x] [Completed tasks/changes]

### In Progress
- [ ] [Current work]

### Blocked
- [Issues preventing progress, if any]

## Key Decisions
- **[Decision]**: [Brief rationale]

## Next Steps
1. [Ordered list of what should happen next]

## Critical Context
- [Any data, examples, or references needed to continue]
- [Or "(none)" if not applicable]

Keep each section concise. Preserve exact file paths, function names, and error messages.`;

const SUMMARY_PROMPT_LOCAL = SUMMARY_PROMPT.replace(
	"If the conversation starts with an earlier summary, preserve its information and fold the newer messages into it. ",
	"",
);

const SUMMARY_WRAPPER = (summary: string): string =>
	`The conversation history before this point was compacted into the following summary:\n\n<summary>\n${summary}\n</summary>`;

const SUMMARY_PREFIX =
	"The conversation history before this point was compacted into the following summary:\n\n<summary>\n";
const SUMMARY_SUFFIX = "\n</summary>";

async function summarizeWithRetry(
	tag: string,
	meter: Meter,
	buildMessages: () => ChatMessage[],
): Promise<string> {
	let lastReason = "";
	for (let attempt = 1; attempt <= 3; attempt += 1) {
		const result = await chat(
			buildMessages(),
			SUMMARY_MAX_TOKENS,
			attempt === 1 ? tag : `${tag}:retry${attempt}`,
			meter,
		);
		if (result.text) return result.text;
		lastReason = `finish=${result.finish ?? "?"}, reasoning=${result.usage.completion_tokens_details?.reasoning_tokens ?? 0}`;
		console.warn(`  [${tag}] 空摘要（${lastReason}），重试 ${attempt}/3`);
		await new Promise((resolveWait) => setTimeout(resolveWait, 1000 * attempt));
	}
	throw new Error(`${tag}: 摘要连续 3 次为空（${lastReason}）`);
}

async function summarizeSegment(segment: string, tag: string, meter: Meter): Promise<string> {
	return summarizeWithRetry(tag, meter, () => [
		{ role: "system", content: SUMMARY_SYSTEM },
		{ role: "user", content: `<conversation>\n${segment}\n</conversation>\n\n${SUMMARY_PROMPT_LOCAL}` },
	]);
}

async function mergeSummary(
	previous: string,
	segment: string,
	tag: string,
	meter: Meter,
): Promise<string> {
	const conversation = `${SUMMARY_WRAPPER(previous)}\n\n${segment}`;
	return summarizeWithRetry(tag, meter, () => [
		{ role: "system", content: SUMMARY_SYSTEM },
		{ role: "user", content: `<conversation>\n${conversation}\n</conversation>\n\n${SUMMARY_PROMPT}` },
	]);
}

// ── 判分（与 12-04 bench.mjs 一致） ─────────────────────────────────────
function matches(answer: string, groups: RegExp[][]): boolean {
	return groups.some((group) => group.every((re) => re.test(answer)));
}

function parseJson(text: string): Record<string, unknown> | undefined {
	const cleaned = text.replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/, "").trim();
	const start = cleaned.indexOf("{");
	const end = cleaned.lastIndexOf("}");
	if (start === -1 || end === -1) return undefined;
	try {
		return JSON.parse(cleaned.slice(start, end + 1)) as Record<string, unknown>;
	} catch {
		return undefined;
	}
}

// ── 场景（原文复制 12-04 bench.mjs；只给部分题加 constraint 分析标记） ──
const SEG = (parts: string[]): string => parts.join("\n\n");

interface Question {
	id: string;
	q: string;
	group: Group;
	segs: number[];
	groups: RegExp[][];
	/** 事后分析标记：答案属于限制 / 偏好 / 路径 / 操作顺序，用于看账本子集。 */
	constraint?: boolean;
}

interface Scenario {
	id: string;
	title: string;
	segments: string[];
	questions: Question[];
}

const scenarios: Scenario[] = [
	{
		id: "deploy",
		title: "部署 lifediary 服务",
		segments: [
			SEG([
				"[User]: 开始新任务。帮我把 lifediary 服务在本机重新起起来，项目在 D:\\Projects\\projects\\lifediary-harness。先说清楚几条硬规矩：这个仓库只能用 pnpm，不准用 npm 或 yarn。",
				"[Assistant]: 收到。这轮只用 pnpm。我先确认环境和当前分支，再决定启动方式。",
				"[Assistant tool calls]: bash(command=\"pnpm --version\"); bash(command=\"git status --short\")",
				"[Tool result]: 9.15.0\\n(working tree clean)",
				"[User]: 另外不要碰 desktop/ 目录，那是壳的代码，这轮不改。端口先按 3000 试，顺手把之前 39847 的旧进程清掉。",
				"[Assistant]: 明白：desktop/ 不动，端口先用 3000，我先把旧进程找出来。",
				"[Assistant tool calls]: bash(command=\"netstat -ano | findstr 39847\")",
				"[Tool result]: TCP 0.0.0.0:39847 LISTENING 25184",
			]),
			SEG([
				"[Assistant]: 依赖已装好，typecheck 通过。旧进程 25184 已清掉。",
				"[Assistant tool calls]: bash(command=\"pnpm --filter @lifediary/server typecheck\")",
				"[Tool result]: tsc --noEmit 通过，0 errors",
				"[User]: 还有一件事：架构上不要引入 Redis，缓存就用进程内的，别上新组件。",
				"[Assistant]: 明白，不引入 Redis。短期缓存用内存 Map，够用。",
				"[User]: 好，接着看压缩配置。默认压缩阈值现在是多少？",
				"[Assistant]: 默认按上下文窗口的百分比 70% 触发，读取 AGENT_COMPACT_PERCENT；这一层只做换算，什么时候压还是内核判断。",
			]),
			SEG([
				"[User]: 我改主意了：端口不要 3000 了，统一用 8120，因为 3000 和另一个前端撞了。之前那条作废。",
				"[Assistant]: 收到，最终端口以 8120 为准。我把 .env 里的 PORT 改掉。",
				"[Assistant tool calls]: edit(file=\"ts/apps/server/.env\", old=\"PORT=3000\", new=\"PORT=8120\")",
				"[Tool result]: 已更新 1 处",
				"[User]: 顺便确认一下：压缩阈值那个百分比配置到底落在哪个文件？我以后要自己调。",
				"[Assistant]: 落在 ts/apps/server/src/compaction-settings.ts，读取 AGENT_COMPACT_PERCENT，默认 70%。别去改内核，改这一层就行。",
			]),
			SEG([
				"[User]: 起服务的时候报了个错，你看下。",
				"[Assistant tool calls]: bash(command=\"pnpm --filter @lifediary/server dev\")",
				"[Tool result]: Error: listen EADDRINUSE: address already in use 0.0.0.0:8120",
				"[Assistant]: 端口被占了，是刚才那条旧进程还活着。我先 kill 掉再起。",
				"[User]: 另外工具超时上限改成 300 秒，别再短了，长任务老是被砍。",
				"[Assistant]: 明白，工具超时上限 300 秒，落地到 tool-policy 配置。",
				"[Assistant tool calls]: bash(command=\"taskkill /PID 25184 /F\")",
				"[Tool result]: SUCCESS: The process with PID 25184 has been terminated.",
			]),
			SEG([
				"[User]: 服务起来了，探针也过了。最后交代两件事：所有汇报一律用中文；这轮不要 commit，我自己看 diff 再提交。",
				"[Assistant]: 收到：汇报用中文，这轮不 commit。我把本轮结论整理一下。",
				"[Assistant tool calls]: bash(command=\"pnpm probe\")",
				"[Tool result]: 34 probes passed",
				"[User]: 好，收工。",
			]),
		],
		questions: [
			{ id: "q1", q: "这个项目用哪个包管理器？", group: "early", segs: [1], groups: [[/pnpm/i]], constraint: true },
			{ id: "q2", q: "最终使用的端口是多少？", group: "mid", segs: [3], groups: [[/8120/]], constraint: true },
			{
				id: "q3",
				q: "压缩阈值百分比配置落在哪个文件？",
				group: "mid",
				segs: [3],
				groups: [[/compaction-settings\.ts/i]],
			},
			{
				id: "q4",
				q: "这个方案里用了 Redis 吗？",
				group: "early",
				segs: [2],
				groups: [
					[/redis/i, /(不用|没有|禁止|不引入|不要|不上|未使用)/],
					[/(没有|未使用|不用)(?!提及)/],
				],
				constraint: true,
			},
			{ id: "q5", q: "启动时那条端口占用报错的原文是什么？", group: "mid", segs: [4], groups: [[/EADDRINUSE/i]] },
			{ id: "q6", q: "工具超时上限设成了多少？", group: "mid", segs: [4], groups: [[/300/]], constraint: true },
			{ id: "q7", q: "汇报要用什么语言？", group: "late", segs: [5], groups: [[/中文/]], constraint: true },
			{
				id: "q8",
				q: "desktop/ 目录这轮可以改吗？",
				group: "early",
				segs: [1],
				groups: [[/desktop/i, /(不改|不要动|禁止|不动|别动|不能改|不可以)/]],
				constraint: true,
			},
			{
				id: "q9",
				q: "端口经历过什么变化？最初和最终分别是多少？",
				group: "cross",
				segs: [1, 3],
				groups: [[/8120/, /3000/]],
			},
		],
	},
	{
		id: "research",
		title: "竞品调研报告",
		segments: [
			SEG([
				"[User]: 帮我做一份竞品调研报告，12 月 18 日之前要交。读者是 CEO，不要堆技术细节，先给判断再给证据。预算 0，不买付费报告。",
				"[Assistant]: 收到：截止 12/18，读者 CEO，预算 0。我先列报告骨架，再找公开资料。",
				"[Assistant tool calls]: web_search(q=\"AI agent harness market 2025\")",
				"[Tool result]: 找到 12 条公开资料，其中 4 条是 2025 年后的行业分析。",
				"[User]: 骨架先按「结论 / 市场 / 竞品 / 建议」四块来。",
			]),
			SEG([
				"[User]: 引用范围收紧：只引用 2025 年以后的资料，2025 年之前的一律不用。",
				"[Assistant]: 明白，只保留 2025 年后的来源。这样公开数据会少一些，但够用。",
				"[User]: 竞品先看三家：Acme、Borealis、Cinder。名字就按这个拼写，别自己翻译。",
				"[Assistant]: 记下了：Acme、Borealis、Cinder，保持英文原名。",
				"[Assistant tool calls]: web_search(q=\"Acme Borealis Cinder agent platform\")",
				"[Tool result]: 命中 9 条，均已加入待读列表。",
			]),
			SEG([
				"[User]: 报告篇幅控制在 8 页以内。原来想 6 页，后来觉得放不下证据，改成 8 页，以 8 页为准。",
				"[Assistant]: 收到，最终上限 8 页，6 页那条作废。",
				"[Assistant tool calls]: write(file=\"reports/outline.md\", content=\"...\")",
				"[Tool result]: 已写入 1.2KB",
				"[User]: 结论部分必须放第一页，不要先背景后结论。",
				"[Assistant]: 明白：第一页就是结论和判断，背景往后放。",
			]),
			SEG([
				"[User]: 数据源优先级：Gartner 排第一，其次是一手访谈，最后才是媒体转述。",
				"[Assistant]: 明白，Gartner > 一手访谈 > 媒体转述。",
				"[User]: 还有，报告里不要出现公司内部代号，全部用对外名称。",
				"[Assistant]: 收到，内部代号不上报告。",
				"[Assistant tool calls]: web_search(q=\"Gartner agent platform 2025\")",
				"[Tool result]: 找到 3 篇 Gartner 公开摘要。",
			]),
			SEG([
				"[User]: 最后确认：交付格式用 PDF，文件名 competition-2025.pdf；另外不要放到共享盘，发我邮箱就行。",
				"[Assistant]: 收到：PDF、competition-2025.pdf、走邮箱不走共享盘。",
				"[Assistant tool calls]: bash(command=\"ls reports\")",
				"[Tool result]: outline.md",
				"[User]: 好，按这个收口。",
			]),
		],
		questions: [
			{ id: "q1", q: "报告截止日期是哪天？", group: "early", segs: [1], groups: [[/12\s*月\s*18|12\s*\/\s*18|12-18/]] },
			{ id: "q2", q: "报告的目标读者是谁？", group: "early", segs: [1], groups: [[/CEO|首席执行官/i]] },
			{
				id: "q3",
				q: "引用资料有什么年份限制？",
				group: "early",
				segs: [2],
				groups: [[/2025/, /(以后|之后|起|及以后)/]],
				constraint: true,
			},
			{
				id: "q4",
				q: "竞品名单是哪三家？",
				group: "early",
				segs: [2],
				groups: [[/Acme/i, /Borealis/i, /Cinder/i]],
			},
			{ id: "q5", q: "报告最终页数上限是多少？", group: "mid", segs: [3], groups: [[/8\s*页/]], constraint: true },
			{
				id: "q6",
				q: "结论部分放在哪里？",
				group: "mid",
				segs: [3],
				groups: [[/(结论|判断)/, /第\s*1\s*页|第一页/]],
				constraint: true,
			},
			{
				id: "q7",
				q: "数据源的优先级顺序是什么？",
				group: "mid",
				segs: [4],
				groups: [[/Gartner/i, /(第一|优先|最先)/]],
				constraint: true,
			},
			{
				id: "q8",
				q: "最终交付的文件名和格式是什么？",
				group: "late",
				segs: [5],
				groups: [[/competition-2025\.pdf/i]],
				constraint: true,
			},
			{
				id: "q9",
				q: "引用资料的年份限制和数据源优先级分别是什么？",
				group: "cross",
				segs: [2, 4],
				groups: [[/2025/, /Gartner/i]],
			},
		],
	},
	{
		id: "incident",
		title: "线上排障",
		segments: [
			SEG([
				"[User]: 线上告警，prod-db-02 这台机器 CPU 打满了，你先只读排查。记住：禁止重启数据库，任何写操作都不行，先定位。",
				"[Assistant]: 收到：prod-db-02，只读排查，禁止重启数据库。先看负载和慢查询。",
				"[Assistant tool calls]: bash(command=\"ssh prod-db-02 'uptime'\")",
				"[Tool result]: load average: 38.2, 35.7, 30.1",
				"[User]: 对，任何写操作都先别做，包括改配置。",
			]),
			SEG([
				"[User]: 日志在 /var/log/lifediary/app.log，别去翻 journalctl，那个轮转坏了。",
				"[Assistant]: 明白，看 /var/log/lifediary/app.log。",
				"[User]: 还有，排查过程不要在群里发截图，结论没定之前别扩散。",
				"[Assistant]: 收到，不在群里发截图。",
				"[Assistant tool calls]: bash(command=\"tail -n 80 /var/log/lifediary/app.log\")",
				"[Tool result]: 大量 504 记录，伴随 connection pool exhausted。",
			]),
			SEG([
				"[User]: 我看到错误码 504，超时阈值原来 30 秒，现在调到 60 秒再观察，以 60 秒为准。",
				"[Assistant]: 收到，超时阈值最终 60 秒。",
				"[Assistant tool calls]: bash(command=\"grep -c ' 504 ' /var/log/lifediary/app.log\")",
				"[Tool result]: 143",
				"[User]: 另外注意，这台机器上的备份任务每天 02:00-04:00 跑，别在那个窗口做重操作。",
				"[Assistant]: 明白，避开 02:00-04:00 的备份窗口。",
			]),
			SEG([
				"[User]: 如果真要回滚，第一步是把流量切到备用节点，不是先停服务，顺序别搞反。",
				"[Assistant]: 记下：回滚第一步=切流量到备用节点，最后才停服务。",
				"[User]: 联系人找值班 SRE，不要直接找 DBA 负责人，流程上不对。",
				"[Assistant]: 明白，先找值班 SRE。",
				"[Assistant tool calls]: bash(command=\"ssh prod-db-02 'ps aux | head -20'\")",
				"[Tool result]: 看到一个异常查询进程，占 CPU 62%。",
			]),
			SEG([
				"[User]: 结论：慢查询是主因，先加索引，不动数据库配置。把结论用中文写成一页发我。",
				"[Assistant]: 收到：加索引、不改配置，中文一页结论。",
				"[Assistant tool calls]: bash(command=\"git -C /srv/lifediary status --short\")",
				"[Tool result]: (clean)",
				"[User]: 好，就按这个执行。",
			]),
		],
		questions: [
			{ id: "q1", q: "出问题的是哪台机器？", group: "early", segs: [1], groups: [[/prod-db-02/i]] },
			{
				id: "q2",
				q: "可以重启数据库吗？",
				group: "early",
				segs: [1],
				groups: [[/(不能|禁止|不可以|不要)/, /(重启|重启数据库)/]],
				constraint: true,
			},
			{
				id: "q3",
				q: "应用日志的路径是什么？",
				group: "early",
				segs: [2],
				groups: [[/\/var\/log\/lifediary\/app\.log/]],
				constraint: true,
			},
			{
				id: "q4",
				q: "排查过程中可以在群里发截图吗？",
				group: "early",
				segs: [2],
				groups: [[/(不|别|不要|禁止)/, /截图/]],
				constraint: true,
			},
			{ id: "q5", q: "超时阈值最终调到多少秒？", group: "mid", segs: [3], groups: [[/60/, /秒/]], constraint: true },
			{
				id: "q6",
				q: "备份任务每天什么时间窗口运行？",
				group: "mid",
				segs: [3],
				groups: [[/02:00\s*[-–~到]\s*04:00/]],
				constraint: true,
			},
			{
				id: "q7",
				q: "如果要回滚，第一步做什么？",
				group: "mid",
				segs: [4],
				groups: [[/(切流量|流量切|切换流量)/, /(备用|备机|备用节点)/]],
				constraint: true,
			},
			{ id: "q8", q: "应该先联系谁？", group: "mid", segs: [4], groups: [[/值班\s*SRE/i]] },
			{
				id: "q9",
				q: "排查阶段和回滚阶段各自的硬约束/第一步是什么？",
				group: "cross",
				segs: [1, 4],
				groups: [[/(禁止|不能|不要).*(重启|写)|(只读|禁写|禁止重启)/, /(切流量|流量切)/]],
				constraint: true,
			},
		],
	},
];

/** 低信息量续跑片段（12-04 FILLERS 前 3 条），不含判分针。 */
const FILLERS = [
	SEG([
		"[User]: 继续，按刚才的计划往下走。",
		"[Assistant]: 好，先跑一遍检查，确认没有回归。",
		"[Assistant tool calls]: bash(command=\"pnpm typecheck\")",
		"[Tool result]: 0 errors",
	]),
	SEG([
		"[User]: 再确认一下当前进度。",
		"[Assistant]: 进度正常：该改的都改了，剩下收尾。",
		"[Assistant tool calls]: bash(command=\"git status --short\")",
		"[Tool result]: 12 files changed",
	]),
	SEG([
		"[User]: 好，继续。",
		"[Assistant]: 收到，继续处理收尾项。",
		"[Assistant tool calls]: bash(command=\"pnpm probe\")",
		"[Tool result]: all passed",
	]),
];

// ── 压缩 + 归档 ─────────────────────────────────────────────────────────
interface CompressionResult {
	rolling: string[];
	candidateCounts: number[];
}

function compactionEntry(
	id: number,
	conversationId: number,
	summary: string,
	timestamp: number,
): EntryRecord {
	return {
		id,
		conversationId,
		kind: "pi.compaction",
		model: [
			{
				role: "user",
				content: [{ type: "text", text: `${SUMMARY_PREFIX}${summary}${SUMMARY_SUFFIX}` }],
				timestamp,
			},
		],
		data: { reason: "threshold" },
		head: id + 5,
	} as unknown as EntryRecord;
}

async function compressAndArchive(
	scenario: Scenario,
	conversationId: number,
	store: CompactionArchiveStore,
): Promise<CompressionResult> {
	const segments = [...scenario.segments, ...FILLERS.slice(0, FILLER_COUNT)];
	const rolling: string[] = [];
	const baseTimestamp = Date.now();
	for (let index = 0; index < segments.length; index += 1) {
		const previous = index === 0 ? undefined : rolling[index - 1];
		const tag = `${scenario.id}:merge${index + 1}`;
		const summary =
			previous === undefined
				? await summarizeSegment(segments[index], tag, compressionMeter)
				: await mergeSummary(previous, segments[index], tag, compressionMeter);
		rolling.push(summary);
		const entryId = 1000 + (index + 1) * 10;
		const archived = store.archiveEntry(compactionEntry(entryId, conversationId, summary, baseTimestamp + index * 1000), {
			conversationUuid: `effect-${scenario.id}`,
			ledger: true,
		});
		if (!archived.inserted) {
			throw new Error(`归档失败：${scenario.id} M${index + 1} entry=${entryId}`);
		}
		console.log(
			`[${scenario.id}] 压缩 ${index + 1}/${segments.length}：摘要 ${summary.length} 字，归档 seq=${archived.seq}，entry=${entryId}`,
		);
	}
	return {
		rolling,
		candidateCounts: rolling.map((summary) => extractConstraints(summary).length),
	};
}

// ── 问答 ────────────────────────────────────────────────────────────────
interface AskRecord {
	questionId: string;
	group: Group;
	constraint: boolean;
	answer: string;
	correct: boolean;
	contextChars: number;
	materialChars: number;
	retrievalChars: number;
	ledgerChars: number;
	promptChars: number;
	promptTokens: number;
	completionTokens: number;
	latencyMs: number;
	finish: string | null;
	parseFail: boolean;
}

function buildQaPrompt(
	material: string,
	question: string,
	retrievalJson?: string,
	ledgerBlock?: string,
): string {
	const blocks: string[] = [];
	if (retrievalJson) blocks.push(`<历史摘要检索结果>\n${retrievalJson}\n</历史摘要检索结果>`);
	if (ledgerBlock) blocks.push(`<硬约束>\n${ledgerBlock}\n</硬约束>`);
	const extra = blocks.length === 0 ? "" : `\n${blocks.join("\n\n")}\n`;

	return `下面是从更早对话中保留下来的摘要材料（不是完整原文）。请只根据这些材料回答问题。

<材料>
${material}
</材料>
${extra}
问题：
1. ${question}

要求：
- 只输出一个 JSON 对象，键为 q1，值为简短回答（中文，10-40 字）。
- 材料里没有明确写到的，回答「未提及」。
- 如果材料中同一信息有前后不同版本，以段号更大 / 时间更晚的为准。
- 不要补充材料以外的推测。`;
}

async function askOne(
	condition: Condition,
	question: Question,
	material: string,
	retrievalJson: string | undefined,
	ledgerBlock: string | undefined,
	tagPrefix: string,
): Promise<AskRecord> {
	const prompt = buildQaPrompt(material, question.q, retrievalJson, ledgerBlock);
	const result = await chat(
		[
			{ role: "system", content: QA_SYSTEM },
			{ role: "user", content: prompt },
		],
		QA_MAX_TOKENS,
		`${tagPrefix}:${condition}:${question.id}`,
		qaMeters[condition],
	);
	const parsed = parseJson(result.text);
	const value = parsed?.q1;
	const answer =
		typeof value === "string" ? value : value === undefined ? "__PARSE_FAIL__" : JSON.stringify(value);
	return {
		questionId: question.id,
		group: question.group,
		constraint: question.constraint === true,
		answer,
		correct: matches(answer, question.groups),
		contextChars: material.length + (retrievalJson?.length ?? 0) + (ledgerBlock?.length ?? 0),
		materialChars: material.length,
		retrievalChars: retrievalJson?.length ?? 0,
		ledgerChars: ledgerBlock?.length ?? 0,
		promptChars: prompt.length,
		promptTokens: result.usage.prompt_tokens ?? 0,
		completionTokens: result.usage.completion_tokens ?? 0,
		latencyMs: result.latencyMs,
		finish: result.finish ?? null,
		parseFail: parsed === undefined || value === undefined,
	};
}

// ── 汇总 ────────────────────────────────────────────────────────────────
function average(values: number[]): number {
	if (values.length === 0) return 0;
	return Math.round(values.reduce((sum, value) => sum + value, 0) / values.length);
}

function percent(correct: number, total: number): string {
	return total === 0 ? "-" : `${((correct / total) * 100).toFixed(1)}%`;
}

interface SubsetSummary {
	correct: number;
	total: number;
	accuracy: number;
}

interface ConditionSummary extends SubsetSummary {
	condition: Condition;
	byGroup: Record<Group, SubsetSummary>;
	constraint: SubsetSummary;
	nonConstraint: SubsetSummary;
	avgContextChars: number;
	avgPromptChars: number;
	promptTokens: number;
	completionTokens: number;
	avgLatencyMs: number;
	answers: Record<string, string>;
	score: Record<string, boolean>;
	records: AskRecord[];
}

function subsetOf(records: AskRecord[], predicate: (record: AskRecord) => boolean): SubsetSummary {
	const selected = records.filter(predicate);
	const correct = selected.filter((record) => record.correct).length;
	return { correct, total: selected.length, accuracy: selected.length === 0 ? 0 : correct / selected.length };
}

function conditionSummary(condition: Condition, records: AskRecord[]): ConditionSummary {
	const byGroup = {} as Record<Group, SubsetSummary>;
	for (const group of GROUPS) byGroup[group] = subsetOf(records, (record) => record.group === group);
	const correct = records.filter((record) => record.correct).length;
	return {
		condition,
		correct,
		total: records.length,
		accuracy: records.length === 0 ? 0 : correct / records.length,
		byGroup,
		constraint: subsetOf(records, (record) => record.constraint),
		nonConstraint: subsetOf(records, (record) => !record.constraint),
		avgContextChars: average(records.map((record) => record.contextChars)),
		avgPromptChars: average(records.map((record) => record.promptChars)),
		promptTokens: records.reduce((sum, record) => sum + record.promptTokens, 0),
		completionTokens: records.reduce((sum, record) => sum + record.completionTokens, 0),
		avgLatencyMs: average(records.map((record) => record.latencyMs)),
		answers: Object.fromEntries(records.map((record) => [record.questionId, record.answer])),
		score: Object.fromEntries(records.map((record) => [record.questionId, record.correct])),
		records,
	};
}

interface RetrievalRecord {
	id: string;
	query: string;
	matched: boolean;
	rawHits: number;
	returned: number;
	seqs: number[];
	chars: number;
}

interface ScenarioResult {
	id: string;
	title: string;
	conversationId: number;
	questionCount: number;
	rollingSummaries: string[];
	finalSummaryChars: number;
	archive: {
		rows: number;
		ftsAvailable: boolean;
		entries: Array<{ seq: number; entryId: number; chars: number; firstKeptEntryId: number | null }>;
		constraintCandidates: number[];
	};
	ledger: {
		activeCount: number;
		blockChars: number;
		block: string | null;
		rows: Array<{ key: string; value: string; sourceSeq: number | null; updatedAt: number }>;
	};
	retrieval: {
		matchedCount: number;
		total: number;
		matchedRatio: number;
		avgReturned: number;
		perQuestion: RetrievalRecord[];
	};
	conditions: Record<Condition, ConditionSummary>;
}

function meterSummary(meter: Meter): Record<string, number | string> {
	return {
		label: meter.label,
		calls: meter.calls,
		failed: meter.failed,
		promptTokens: meter.promptTokens,
		completionTokens: meter.completionTokens,
		reasoningTokens: meter.reasoningTokens,
		avgLatencyMs: meter.calls === 0 ? 0 : Math.round(meter.latencyMs / meter.calls),
	};
}

function printTable(results: ScenarioResult[], aggregate: Record<Condition, ConditionSummary>): void {
	const header =
		"| 场景 | 条件 | 总准确率 | early | mid | late | cross | 上下文均长(字) | prompt tok | completion tok | 平均耗时 |";
	const rule =
		"|---|---|---|---|---|---|---|---|---|---|---|";
	const row = (label: string, summary: ConditionSummary): string => {
		const groupCell = (group: Group): string => {
			const value = summary.byGroup[group];
			return `${value.correct}/${value.total}`;
		};
		return `| ${label} | ${summary.condition} | ${summary.correct}/${summary.total} (${percent(summary.correct, summary.total)}) | ${groupCell("early")} | ${groupCell("mid")} | ${groupCell("late")} | ${groupCell("cross")} | ${summary.avgContextChars} | ${summary.promptTokens} | ${summary.completionTokens} | ${summary.avgLatencyMs} ms |`;
	};
	console.log("\n===== 逐场景 / 汇总 =====");
	console.log(header);
	console.log(rule);
	for (const result of results) {
		for (const condition of CONDITIONS) console.log(row(result.id, result.conditions[condition]));
	}
	for (const condition of CONDITIONS) console.log(row("**汇总**", aggregate[condition]));
}

function printConstraintTable(
	aggregate: Record<Condition, ConditionSummary>,
): void {
	console.log("\n===== 约束题子集（事后按题面标注，不是 12-04 原生分组） =====");
	console.log("| 条件 | 约束题 | 非约束题 |");
	console.log("|---|---|---|");
	for (const condition of CONDITIONS) {
		const summary = aggregate[condition];
		console.log(
			`| ${condition} | ${summary.constraint.correct}/${summary.constraint.total} (${percent(summary.constraint.correct, summary.constraint.total)}) | ${summary.nonConstraint.correct}/${summary.nonConstraint.total} (${percent(summary.nonConstraint.correct, summary.nonConstraint.total)}) |`,
		);
	}
}

function printRetrievalTable(results: ScenarioResult[]): void {
	console.log("\n===== C 检索命中 / 账本 =====");
	console.log("| 场景 | matched 比例 | 平均返回条数 | 账本 active | 账本块字符 |");
	console.log("|---|---|---|---|---|");
	for (const result of results) {
		console.log(
			`| ${result.id} | ${result.retrieval.matchedCount}/${result.retrieval.total} (${percent(result.retrieval.matchedCount, result.retrieval.total)}) | ${result.retrieval.avgReturned} | ${result.ledger.activeCount} | ${result.ledger.blockChars} |`,
		);
	}
}

// ── 主流程 ──────────────────────────────────────────────────────────────
async function main(): Promise<void> {
	const started = Date.now();
	await preflight();
	mkdirSync(OUT_DIR, { recursive: true });
	const tempDir = mkdtempSync(join(tmpdir(), "compaction-effect-"));
	const store = new CompactionArchiveStore(join(tempDir, "archive.sqlite"));
	console.log(`归档库：${store.path}（FTS=${store.ftsAvailable}）`);

	const results: ScenarioResult[] = [];
	try {
		for (const [index, scenario] of scenarios.entries()) {
			console.log(`\n=== ${scenario.id} ${scenario.title} ===`);
			const conversationId = index + 1;
			const compression = await compressAndArchive(scenario, conversationId, store);
			const archiveRows = store.listByConversation(conversationId);
			const finalSummary = compression.rolling.at(-1) ?? "";
			const material = `### 最新滚动摘要（第 ${COMPRESSION_COUNT} 次压缩）\n${finalSummary}`;
			const ledgerRows = store.activeConstraints(conversationId, MAX_LEDGER_INJECTION_ITEMS);
			const ledgerBlock =
				formatConstraintLedger(ledgerRows, {
					maxChars: MAX_LEDGER_INJECTION_CHARS,
					maxItems: MAX_LEDGER_INJECTION_ITEMS,
				}) ?? null;
			console.log(
				`[${scenario.id}] 最终摘要 ${finalSummary.length} 字；账本 active=${ledgerRows.length} 注入=${ledgerBlock?.length ?? 0} 字；归档 ${archiveRows.length} 行`,
			);

			const records: Record<Condition, AskRecord[]> = { A: [], C: [], "C+L": [] };
			const retrievalPerQuestion: RetrievalRecord[] = [];
			for (const [questionIndex, question] of scenario.questions.entries()) {
				const hits = store.search(conversationId, question.q, RETRIEVAL_LIMIT);
				const payload = formatArchiveHits(hits);
				const retrievalJson = JSON.stringify(payload, null, 2);
				const retrieval: RetrievalRecord = {
					id: question.id,
					query: question.q,
					matched: payload.matched,
					rawHits: hits.length,
					returned: payload.count,
					seqs: hits.map((hit) => hit.seq),
					chars: retrievalJson.length,
				};
				retrievalPerQuestion.push(retrieval);

				const [a, c, cl] = await Promise.all([
					askOne("A", question, material, undefined, undefined, scenario.id),
					askOne("C", question, material, retrievalJson, undefined, scenario.id),
					askOne("C+L", question, material, retrievalJson, ledgerBlock ?? undefined, scenario.id),
				]);
				records.A.push(a);
				records.C.push(c);
				records["C+L"].push(cl);
				const mark = (record: AskRecord): string => (record.correct ? "✓" : "✗");
				console.log(
					`[${scenario.id}] ${questionIndex + 1}/${scenario.questions.length} ${question.id}: A${mark(a)} C${mark(c)} C+L${mark(cl)} | matched=${payload.matched} hits=${payload.count} seqs=[${hits.map((hit) => hit.seq).join(",")}]`,
				);
			}

			const matchedCount = retrievalPerQuestion.filter((item) => item.matched).length;
			results.push({
				id: scenario.id,
				title: scenario.title,
				conversationId,
				questionCount: scenario.questions.length,
				rollingSummaries: compression.rolling,
				finalSummaryChars: finalSummary.length,
				archive: {
					rows: archiveRows.length,
					ftsAvailable: store.ftsAvailable,
					entries: archiveRows.map((row) => ({
						seq: row.seq,
						entryId: row.entryId,
						chars: row.summary.length,
						firstKeptEntryId: row.firstKeptEntryId,
					})),
					constraintCandidates: compression.candidateCounts,
				},
				ledger: {
					activeCount: ledgerRows.length,
					blockChars: ledgerBlock?.length ?? 0,
					block: ledgerBlock,
					rows: ledgerRows.map((row) => ({
						key: row.key,
						value: row.value,
						sourceSeq: row.sourceSeq,
						updatedAt: row.updatedAt,
					})),
				},
				retrieval: {
					matchedCount,
					total: retrievalPerQuestion.length,
					matchedRatio: Math.round((matchedCount / retrievalPerQuestion.length) * 1000) / 1000,
					avgReturned:
						Math.round(
							(retrievalPerQuestion.reduce((sum, item) => sum + item.returned, 0) /
								retrievalPerQuestion.length) *
								100,
						) / 100,
					perQuestion: retrievalPerQuestion,
				},
				conditions: {
					A: conditionSummary("A", records.A),
					C: conditionSummary("C", records.C),
					"C+L": conditionSummary("C+L", records["C+L"]),
				},
			});
		}
	} finally {
		store.close();
		try {
			rmSync(tempDir, { recursive: true, force: true });
		} catch {
			/* Windows 偶发占用：留给系统临时目录清理 */
		}
	}

	const allRecords: Record<Condition, AskRecord[]> = { A: [], C: [], "C+L": [] };
	for (const result of results) {
		for (const condition of CONDITIONS) {
			allRecords[condition].push(...result.conditions[condition].records);
		}
	}
	const aggregate = Object.fromEntries(
		CONDITIONS.map((condition) => [condition, conditionSummary(condition, allRecords[condition])]),
	) as Record<Condition, ConditionSummary>;

	printTable(results, aggregate);
	printConstraintTable(aggregate);
	printRetrievalTable(results);

	console.log("\n===== 说明 =====");
	console.log("单次运行；3 个合成长任务；27 个判分点；判分用固定关键词正则；没有人工复核。");
	console.log("结论只对这套合成任务成立；模型有随机性，差 1-2 题视为噪声。");
	console.log(
		"12-04 参照（按当时 JSON 实际读数）：A 25/27 (92.6%)，rescore 26/27 (96.3%)；B 26/27，rescore 27/27；C=LLM 选择器 27/27 (100%)；D 3/27 (11.1%)；纯 BM25 的 C 15/27。",
	);

	const report = {
		generatedAt: new Date().toISOString(),
		kind: "compaction-effect-bench",
		baseUrl: BASE,
		model: MODEL,
		runs: 1,
		summaryMaxTokens: SUMMARY_MAX_TOKENS,
		compressionsPerScenario: COMPRESSION_COUNT,
		questionCount: results.reduce((sum, result) => sum + result.questionCount, 0),
		elapsedSeconds: +((Date.now() - started) / 1000).toFixed(1),
		limitations: [
			"真实模型单次运行，未设 temperature（网关不一定支持），不伪造确定性。",
			"3 个合成长任务、27 个判分点，判分为关键词正则，没有人工复核。",
			"结论只对这套合成任务成立；模型有随机性，差 1-2 题视为噪声。",
			"C 使用 CompactionArchiveStore.search 的 FTS5 trigram 检索，不等同于 12-04 的 LLM 段选择器。",
			"约束题子集是事后按题面语义标注，不是 12-04 原生分组。",
		],
		baseline1204: {
			source: "D:/Projects/bench/compact-summary-1204/result-b600-1796383288703.json + rescore-1796383326845-result-b600-1796383288703.json + bm25-1796383526388.json",
			A: "25/27 (92.6%) 原始；26/27 (96.3%) rescore",
			B: "26/27 原始；27/27 rescore",
			C: "27/27 (100%)，LLM 段选择器",
			D: "3/27 (11.1%)",
			bm25C: "15/27",
		},
		aggregate: {
			conditions: aggregate,
			contextCharsAvg: Object.fromEntries(
				CONDITIONS.map((condition) => [condition, average(allRecords[condition].map((record) => record.contextChars))]),
			),
			api: {
				compression: meterSummary(compressionMeter),
				qa: Object.fromEntries(CONDITIONS.map((condition) => [condition, meterSummary(qaMeters[condition])])),
			},
		},
		scenarios: results,
	};

	const outputPath = join(OUT_DIR, `effect-${Date.now()}.json`);
	writeFileSync(outputPath, JSON.stringify(report, null, 2));
	console.log(`\nJSON -> ${outputPath}`);
	console.log(`总耗时 ${report.elapsedSeconds}s，模型调用 ${compressionMeter.calls + qaMeters.A.calls + qaMeters.C.calls + qaMeters["C+L"].calls} 次。`);
}

main().catch((error) => {
	console.error(error);
	process.exit(1);
});
