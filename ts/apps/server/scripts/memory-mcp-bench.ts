/**
 * 记忆库 MCP 路径基线（2026-12-05）。
 *
 * 目的：给「MCP 接入形态」一组当前工作区可复现的延迟 / 失败率数字。
 * 明确不做 A/B：旧 ask/repair 路径已在本轮工作区删除（`persona-ask.ts` /
 * `persona-write.ts` 为 D 状态），没有可比的旧实现；这里只测当前 MCP 路径本身。
 *
 * 用真实 `memory-bank.ts` 槽位模块 + `scripts/fixtures/memory-bank-fixture.mjs`
 * （零依赖 stdio MCP server），配置与数据目录都在系统临时目录，跑完清掉。
 * 不启动 HTTP 服务、不写真实 `.data`、不调真实模型。
 *
 * 用法（在 ts/ 下）：
 *   pnpm --filter @lifediary/server exec tsx scripts/memory-mcp-bench.ts
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	bankAsk,
	bankAskLight,
	bankCatalog,
	bankWrite,
	closeMemoryBankMcp,
	resetMemoryBankCacheForTests,
	setActiveBank,
	setExternalBank,
} from "../src/memory-bank.ts";

const SERVER_ROOT = join(import.meta.dirname, "..");
const FIXTURE = join(SERVER_ROOT, "scripts", "fixtures", "memory-bank-fixture.mjs");
const OUT_PATH = join(SERVER_ROOT, "scripts", "fixtures", "memory-mcp-bench-20261205.json");
const RECALL_N = 30;
const LIGHT_N = 10;
const WRITE_N = 10;
const CATALOG_N = 3;

const ROOT = mkdtempSync(join(tmpdir(), "lifediary-mcp-bench-"));
const DATA = join(ROOT, "data");
const CONFIG = join(ROOT, "memory-bank.json");
const LOG = join(ROOT, "fixture.log");

interface Sample {
	ok: boolean;
	latencyMs: number;
	hits?: number;
	matched?: boolean;
	error?: string;
	statementId?: string;
	lines?: number;
}

function fixtureServer(): Record<string, unknown> {
	return {
		id: "memory_lab",
		name: "memory-lab",
		transport: "stdio",
		command: process.execPath,
		args: [FIXTURE],
		env: { MEMORY_BANK_FIXTURE_LOG: LOG },
		headers: {},
	};
}

function percentile(values: number[], p: number): number {
	if (values.length === 0) return 0;
	const sorted = [...values].sort((a, b) => a - b);
	const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
	return sorted[index]!;
}

interface MetricSummary {
	n: number;
	ok: number;
	failed: number;
	failureRate: number;
	p50Ms: number;
	p95Ms: number;
	maxMs: number;
}

function summary(samples: Sample[]): MetricSummary {
	const latencies = samples.filter((sample) => sample.ok).map((sample) => sample.latencyMs);
	return {
		n: samples.length,
		ok: samples.filter((sample) => sample.ok).length,
		failed: samples.filter((sample) => !sample.ok).length,
		failureRate: samples.length
			? samples.filter((sample) => !sample.ok).length / samples.length
			: 0,
		p50Ms: percentile(latencies, 50),
		p95Ms: percentile(latencies, 95),
		maxMs: latencies.length ? Math.max(...latencies) : 0,
	};
}

async function timed(fn: () => Promise<Sample>): Promise<Sample> {
	const startedAt = performance.now();
	try {
		const sample = await fn();
		return { ...sample, latencyMs: performance.now() - startedAt };
	} catch (error) {
		return {
			ok: false,
			latencyMs: performance.now() - startedAt,
			error: error instanceof Error ? error.message : String(error),
		};
	}
}

async function main(): Promise<void> {
	if (!existsSync(FIXTURE)) throw new Error(`fixture 不存在: ${FIXTURE}`);
	mkdirSync(DATA, { recursive: true });
	// 隔离：不读用户 .data；工具策略 / flags / 记忆都指向临时目录。
	process.env.MEMORY_BANK_PATH = CONFIG;
	process.env.MEMORY_BANK_MCP = "";
	process.env.MEMORY_ENABLED = "true";
	process.env.PERSONA_MEMORY_ENABLED = "true";
	process.env.PERSONA_MEMORY_INJECT = "true";
	process.env.PERSONA_WRITE_ENABLED = "true";
	process.env.TOOL_POLICY_PATH = join(DATA, "tool-policy.json");
	process.env.AGENT_FLAGS_PATH = join(DATA, "agent-flags.json");
	process.env.MEMORY_DB_PATH = join(DATA, "memory.db");
	resetMemoryBankCacheForTests();

	try {
		const saved = await setExternalBank({
			server: fixtureServer(),
			name: "mcp-bench",
			vector: false,
		});
		if (!saved.ok) throw new Error(`接入 fixture MCP 失败: ${saved.message ?? saved.error}`);
		const switched = setActiveBank("external");
		if (!switched.ok) throw new Error(`切 external 失败: ${switched.error ?? switched.message}`);

		// 首连不计入稳态：连接 / 进程启动 / tools/list 只发生一次。
		const warmup = await timed(async () => {
			const result = await bankAsk("旧事", { limit: 5 });
			return {
				ok: result.ok,
				latencyMs: 0,
				hits: result.hits?.length ?? 0,
				matched: (result.hits ?? []).some((hit) => (hit.text ?? "").includes("fixture 命中正文")),
				...(result.ok ? {} : { error: result.error }),
			};
		});

		const recallSamples: Sample[] = [];
		for (let i = 0; i < RECALL_N; i += 1) {
			recallSamples.push(
				await timed(async () => {
					const result = await bankAsk("旧事", { limit: 5 });
					return {
						ok: result.ok,
						latencyMs: 0,
						hits: result.hits?.length ?? 0,
						matched: (result.hits ?? []).some((hit) =>
							(hit.text ?? "").includes("fixture 命中正文"),
						),
						...(result.ok ? {} : { error: result.error }),
					};
				}),
			);
		}

		const lightSamples: Sample[] = [];
		for (let i = 0; i < LIGHT_N; i += 1) {
			lightSamples.push(
				await timed(async () => {
					const result = await bankAskLight("旧事");
					return {
						ok: result.ok,
						latencyMs: 0,
						hits: result.hits?.length ?? 0,
						...(result.ok ? {} : { error: result.error }),
					};
				}),
			);
		}

		const writeSamples: Sample[] = [];
		for (let i = 0; i < WRITE_N; i += 1) {
			writeSamples.push(
				await timed(async () => {
					const result = await bankWrite({ body: "评测用写入", why: "评测" });
					return {
						ok: result.ok,
						latencyMs: 0,
						...(result.statementId ? { statementId: result.statementId } : {}),
						...(result.ok ? {} : { error: result.error }),
					};
				}),
			);
		}

		const catalogSamples: Sample[] = [];
		for (let i = 0; i < CATALOG_N; i += 1) {
			catalogSamples.push(
				await timed(async () => {
					const result = await bankCatalog();
					return {
						ok: result.ok,
						latencyMs: 0,
						lines: result.lines.length,
						...(result.ok ? {} : { error: result.error }),
					};
				}),
			);
		}

		const logRows = existsSync(LOG)
			? readFileSync(LOG, "utf8")
					.split(/\r?\n/)
					.filter(Boolean)
					.map((line) => JSON.parse(line) as { type?: string; name?: string })
			: [];
		const toolCalls = logRows.filter((row) => row.type === "tool");

		const output = {
			meta: {
				createdAt: new Date().toISOString(),
				purpose:
					"当前 MCP 槽位路径延迟/失败率基线；不做 A/B——旧 ask/repair 路径已在工作区删除。",
				fixture: FIXTURE,
				config: "临时目录（跑完删除）",
				transport: "stdio",
				vector: false,
				n: { recall: RECALL_N, light: LIGHT_N, write: WRITE_N, catalog: CATALOG_N },
				warmup,
				notes: [
					"recall = bankAsk，等价 MCP recall {scope:all, mode:keyword, limit:5}。",
					"light = bankAskLight，等价 MCP recall {scope:all, mode:keyword, limit:2}；直接调模块，不走 60s 节流。",
					"write = bankWrite，等价 MCP remember（fixture 只回提案，不写真实库）。",
					"catalog 第 2/3 次命中 10 分钟缓存，延迟不能当 MCP 往返。",
					"fixture 是本地零依赖进程，数字只代表进程边界开销；真 memory-lab 单次约 1.0s / 轻召回 0.55s（2026-12-05 变更记录，单次实测）。",
				],
			},
			summary: {
				recall: {
					...summary(recallSamples),
					matched: recallSamples.filter((sample) => sample.matched).length,
				},
				light: summary(lightSamples),
				write: {
					...summary(writeSamples),
					withStatementId: writeSamples.filter((sample) => sample.statementId).length,
				},
				catalog: summary(catalogSamples),
				mcpToolCalls: {
					total: toolCalls.length,
					recall: toolCalls.filter((row) => row.name === "recall").length,
					remember: toolCalls.filter((row) => row.name === "remember").length,
					catalog: toolCalls.filter((row) => row.name === "catalog").length,
				},
			},
			samples: {
				recall: recallSamples,
				light: lightSamples,
				write: writeSamples,
				catalog: catalogSamples,
			},
		};
		writeFileSync(OUT_PATH, `${JSON.stringify(output, null, 2)}\n`, "utf8");

		const print = (label: string, row: MetricSummary): void => {
			console.log(
				`${label.padEnd(10)} n=${String(row.n).padEnd(3)} ok=${String(row.ok).padEnd(3)} ` +
					`fail=${String(row.failed).padEnd(3)} p50=${Number(row.p50Ms).toFixed(1)}ms ` +
					`p95=${Number(row.p95Ms).toFixed(1)}ms max=${Number(row.maxMs).toFixed(1)}ms`,
			);
		};
		console.log("\n[MCP 槽位基线] 当前 MCP 路径（fixture，本地进程）");
		print("recall", output.summary.recall);
		print("light", output.summary.light);
		print("write", output.summary.write);
		print("catalog", output.summary.catalog);
		console.log(
			`recall 命中 fixture 正文 ${output.summary.recall.matched}/${output.summary.recall.n}；` +
				`write 带 proposal_id ${output.summary.write.withStatementId}/${output.summary.write.n}`,
		);
		console.log(`\n[结果] 已写入 ${OUT_PATH}`);
	} finally {
		closeMemoryBankMcp();
		resetMemoryBankCacheForTests();
		rmSync(ROOT, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
	}
}

main().catch((error) => {
	console.error(error instanceof Error ? error.stack ?? error.message : String(error));
	process.exit(1);
});
