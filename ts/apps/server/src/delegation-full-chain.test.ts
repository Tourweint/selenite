/**
 * 派活全链路正确性（2026-12-13 事故回归）。
 *
 * 事故形态：服务进程跑旧代码，按 14 列 INSERT chancellor 的 tickets；库已被新代码
 * 迁移成 9 列，建单直接抛 `table tickets has no column named updated_at`。票停在
 * received、回执 uncertain、没有 plan.json、池从未启动——现有单测全是分段桩，
 * 没有一条从「受理」一路跑到「结算」。
 *
 * 本文件补三件事：
 * 1. 真链路：delegate 工具 → 回执 → startDelegation → runChancellor → 池进程（faux
 *    模型）→ 写 REPORT → 结算 done。断言回执 accepted、plan.json、worker-pool 日志
 *    的 dispatch/settle、终态 done、REPORT.md 非空。
 * 2. schema 防回退：tickets 必须恰好是当前 9 列；旧 14 列库被迁移且行不丢；
 *    旧 14 列 INSERT 在新库上会明确报「no column named updated_at」。
 * 3. 失败可观测：工人正常返回但没写 REPORT.md → 票 failed，结构化 failure.class
 *    是 report_missing，不能被当成成功。
 *
 * 隔离（硬约束）：所有落点都在本文件的临时目录里——CHANCELLOR_WORK_ROOT、
 * WORKER_POOL_DB_DIR、EXECUTOR_CONFIG_PATH、WORKER_PERSONA_PATH、WORKER_POOL_FAUX_*；
 * 池进程用临时 cwd 起，避免读仓库 .data 的 providers.json。其余 DB 路径由
 * `tests/test-env.ts` 的 `--import` 隔离。不调真实模型（LLM_PROVIDER=faux）。
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import v8 from "node:v8";
import vm from "node:vm";
import { runChancellor } from "@lifediary/chancellor";
import { setPoolClient } from "@lifediary/chancellor/employee/pool";
import { Store } from "@lifediary/chancellor/store";
import type { Ticket } from "@lifediary/chancellor/types";
import { createDelegateTool, type DelegationToolDeps } from "./delegation-tools.ts";
import { DelegationReceipts } from "./delegation-receipts.ts";
import { WorkerPoolSupervisor, type ChildLike } from "./pool/supervisor.ts";

/** 当前代码期望的 tickets 列集（2026-12-13 起只留查询用列）。顺序即建表顺序。 */
const TICKET_COLUMNS = [
	"id",
	"prompt",
	"status",
	"created_at",
	"employee",
	"idempotency_key",
	"parent_ticket_id",
	"group_id",
	"blocked_reason",
] as const;

/** 事故前的 14 列：9 个在用列 + 5 个只写不读列。 */
const LEGACY_TICKET_COLUMNS = [
	"id",
	"prompt",
	"status",
	"created_at",
	"updated_at",
	"error",
	"employee",
	"idempotency_key",
	"parent_ticket_id",
	"depends_on",
	"budget_json",
	"spent_json",
	"group_id",
	"blocked_reason",
] as const;

const TERMINAL_TICKET_STATUS = new Set(["done", "failed", "aborted", "needs_you", "idle"]);

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function tempRoot(prefix: string): string {
	return mkdtempSync(join(tmpdir(), `lifediary-${prefix}-`));
}

/** 环境变量按 key 保存/恢复；一个测试文件一个进程，仍保持自清理。 */
function envScope(): {
	set: (key: string, value: string) => void;
	restore: () => void;
} {
	const saved = new Map<string, string | undefined>();
	return {
		set(key, value) {
			if (!saved.has(key)) saved.set(key, process.env[key]);
			process.env[key] = value;
		},
		restore() {
			for (const [key, value] of saved) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
			saved.clear();
		},
	};
}

/**
 * 临时目录清理：runChancellor 主路径的 Store 句柄已于 2026-12-14 修复（返回即关），
 * 但池子进程 / 文件系统仍可能有短暂延迟。正常删除失败时强制 GC 一轮再试；
 * 仍不行就保留目录并打印位置，便于失败后翻库——绝不把生产目录当兜底。
 */
async function cleanupRoot(root: string): Promise<void> {
	for (let attempt = 0; attempt < 3; attempt += 1) {
		try {
			rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
			return;
		} catch {
			/* Windows 上句柄还没释放，走强制 GC */
		}
	}
	try {
		v8.setFlagsFromString("--expose-gc");
		const gc = vm.runInNewContext("gc") as () => void;
		for (let attempt = 0; attempt < 5; attempt += 1) {
			gc();
			await sleep(50);
		}
		rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
		return;
	} catch {
		/* 仍然删不掉：留目录 */
	}
	console.warn(`[delegation-full-chain] 临时目录未能删除（仍有 sqlite 句柄）: ${root}`);
}

async function waitFor<T>(
	label: string,
	probe: () => T | null | undefined,
	timeoutMs: number,
	intervalMs = 200,
): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	let last: unknown;
	while (Date.now() < deadline) {
		try {
			const value = probe();
			if (value !== null && value !== undefined) return value;
		} catch (error) {
			last = error;
		}
		await sleep(intervalMs);
	}
	throw new Error(`${label} 超时（${timeoutMs}ms）${last ? `；最后错误：${String(last)}` : ""}`);
}

function ticketColumns(dbPath: string): string[] {
	const db = new DatabaseSync(dbPath);
	try {
		const rows = db.prepare("PRAGMA table_info(tickets)").all() as Array<{ name?: unknown }>;
		return rows
			.map((row) => row.name)
			.filter((name): name is string => typeof name === "string");
	} finally {
		db.close();
	}
}

function sampleTicket(workRoot: string, id: string): Ticket {
	return {
		id,
		prompt: "全链路正确性测试票",
		status: "received",
		created_at: new Date().toISOString(),
		updated_at: new Date().toISOString(),
		options: { dry: false, maxTasks: 1, workRoot },
		employee: "pool",
	};
}

function readJsonFile<T>(file: string): T | null {
	try {
		return JSON.parse(readFileSync(file, "utf8")) as T;
	} catch {
		return null;
	}
}

/**
 * 在临时 cwd 里起池进程：生产默认 spawn 继承测试进程 cwd（ts/apps/server），
 * 池启动会读 `.data/providers.json`；这里把 cwd 指到临时目录，绝不读生产 .data。
 * tsx loader 用绝对路径，所以临时 cwd 不影响 TS 入口执行。
 */
function spawnPoolIn(cwd: string): (index: number, env: Record<string, string>) => ChildLike {
	const tsxLoader = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
	const entryPath = join(import.meta.dirname, "pool", "pool-main.ts");
	return (_index, env) =>
		spawn(process.execPath, ["--import", tsxLoader, entryPath], {
			cwd,
			env: { ...process.env, ...env },
			stdio: "pipe",
			windowsHide: true,
		}) as unknown as ChildLike;
}

test(
	"全链路：delegate → 回执 accepted → plan.json → 池 dispatch/settle → 票 done → REPORT.md",
	{ timeout: 90_000 },
	async () => {
		const root = tempRoot("delegation-chain");
		const workRoot = join(root, "runs");
		const logPath = join(root, "worker-pool.jsonl");
		const receipts = new DelegationReceipts(join(root, "delegations.sqlite"));
		const poolLogs: string[] = [];
		const env = envScope();
		const supervisor = new WorkerPoolSupervisor({
			// 一票就够，少起 7 个 node 进程把耗时压到几秒。
			config: { poolSize: 1 },
			entryPath: join(import.meta.dirname, "pool", "pool-main.ts"),
			dbDir: join(root, "worker-pool"),
			logPath,
			spawn: spawnPoolIn(root),
			onLog: (line) => poolLogs.push(line),
		});
		const deps: DelegationToolDeps = {
			projects: null,
			memory: null,
			receipts,
			lastTicketByConversation: new Map(),
			lastProjectByConversation: new Map(),
			run: runChancellor,
			projectRequired: false,
			deviceProjectExempt: true,
			bothWorkerRuntimes: false,
		};

		try {
			env.set("CHANCELLOR_WORK_ROOT", workRoot);
			env.set("WORKER_POOL_DB_DIR", join(root, "worker-pool"));
			env.set("EXECUTOR_CONFIG_PATH", join(root, "executor.json"));
			env.set("WORKER_PERSONA_PATH", join(root, "worker-persona.md"));
			env.set("WORKER_PERSONA_HOST_PATH", join(root, "worker-persona-host.md"));
			env.set("WORKER_RUNTIME", "pool");
			env.set("CHANCELLOR_EMPLOYEE", "pool");
			env.set("LLM_PROVIDER", "faux");
			env.set("EXECUTOR_NATIVE_FOLLOW_DEFAULT", "false");
			// 异步派活 = 生产默认：工具立即回单号，后台跑；测试随后轮询票终态。
			env.set("DELEGATION_ASYNC", "true");
			// 新消息路径会去 durable 开会话；这条测试不验消息投影，关掉保持最小面。
			env.set("AGENT_MESSAGE_ENABLED", "false");
			// faux 默认脚本 = 第 1 步写 ready 的 REPORT.md，第 2 步收尾；清掉外部模式干扰。
			for (const key of [
				"WORKER_POOL_FAUX_MODE",
				"WORKER_POOL_FAUX_CALLS",
				"WORKER_POOL_FAUX_SPAM",
			]) {
				env.set(key, "");
			}
			setPoolClient(supervisor);

			const delegate = createDelegateTool(deps);
			const requestId = `chain-${randomUUID()}`;
			const result = (await delegate.execute(
				{
					requirement: "在任务目录里写一份 REPORT，说明全链路测试已跑通。",
					requestId,
				} as never,
				{ conversationId: 9001 } as never,
				{} as never,
			)) as { isError?: boolean; output?: Array<{ type: string; text?: string }> };

			assert.notEqual(result.isError, true, `delegate 工具报了失败：${JSON.stringify(result)}`);
			assert.match(JSON.stringify(result), /派活成功/, "工具结果第一句必须是派活成功");

			// 1. 回执：accepted + 真单号（事故时这里是 uncertain / 空号）。
			const receipt = receipts.lookup(requestId);
			assert.ok(receipt, "回执必须落库");
			assert.equal(receipt.outcome, "accepted", `回执必须是 accepted，实际 ${receipt.outcome}`);
			assert.ok(receipt.ticketId, "回执必须带 ticketId");
			const ticketId = receipt.ticketId;
			assert.match(ticketId, /^t-\d{8}-\d{6}-[a-z0-9]{4}$/, `单号形状不对：${ticketId}`);

			// 2. 票必须真的跑到终态 done（事故时停在 received）。
			const ticket = await waitFor(
				"票终态",
				() => {
					const current = readJsonFile<{ status?: string; error?: string; stage?: string }>(
						join(workRoot, ticketId, "ticket.json"),
					);
					if (!current?.status) return null;
					// 任何终态都立刻返回；断言在外面，失败时能带出真实 error。
					return TERMINAL_TICKET_STATUS.has(current.status) ? current : null;
				},
				60_000,
			);
			assert.equal(
				ticket.status,
				"done",
				`票终态是 ${ticket.status}，不是 done（error=${ticket.error ?? "无"}）`,
			);
			assert.equal(ticket.stage, "done");

			// 3. plan.json 必须存在（事故时建单失败，从来没有这一步）。
			const plan = readJsonFile<{ tasks?: unknown[]; ok?: boolean }>(
				join(workRoot, ticketId, "plan.json"),
			);
			assert.ok(plan, `缺 plan.json：${join(workRoot, ticketId, "plan.json")}`);
			assert.equal(plan.ok, true);
			assert.ok(Array.isArray(plan.tasks) && plan.tasks.length >= 1, "plan.json 里必须有任务");

			// 4. worker-pool 日志：该票的 dispatch 与 settle 都在。
			const entries = await waitFor(
				"worker-pool dispatch/settle",
				() => {
					const rows = readFileSync(logPath, "utf8")
						.split("\n")
						.filter(Boolean)
						.map((line) => {
							try {
								return JSON.parse(line) as { kind?: string; ticketId?: string };
							} catch {
								return null;
							}
						})
						.filter((row): row is { kind?: string; ticketId?: string } => row !== null);
					const dispatch = rows.some(
						(row) => row.kind === "dispatch" && row.ticketId === ticketId,
					);
					const settle = rows.some(
						(row) => row.kind === "settle" && row.ticketId === ticketId,
					);
					return dispatch && settle ? rows : null;
				},
				10_000,
			);
			assert.ok(entries.length > 0);

			// 5. REPORT.md 存在且非空（结算依据）。
			const reportPath = join(workRoot, ticketId, "01-task", "REPORT.md");
			const report = readFileSync(reportPath, "utf8");
			assert.ok(report.trim().length > 0, `REPORT.md 为空：${reportPath}`);
			assert.match(report, /```json/, "REPORT.md 必须带 JSON 契约块");
			assert.match(report, /faux 票完成/, "REPORT 必须来自这次 faux 工人，而不是残留文件");
		} catch (error) {
			// 失败时把池进程日志尾部带进断言现场，避免只看到「超时」。
			const tail = poolLogs.slice(-20).join("\n");
			throw new Error(
				`${error instanceof Error ? error.message : String(error)}\n--- pool 日志尾部 ---\n${tail}`,
			);
		} finally {
			setPoolClient(null);
			await supervisor.stop();
			receipts.close();
			env.restore();
			await cleanupRoot(root);
		}
	},
);

test("schema 防回退：tickets 恰好 9 列；旧 14 列库被迁移且旧 INSERT 明确报错", { timeout: 20_000 }, async () => {
	const root = tempRoot("delegation-schema");
	try {
		// A. 当前代码建的新库：列集恰好是契约里的 9 列，saveTicket 能正常写入。
		const freshRoot = join(root, "fresh");
		const workRoot = join(freshRoot, "runs");
		const store = new Store(workRoot);
		try {
			store.saveTicket(sampleTicket(workRoot, "t-fresh"));
			assert.deepEqual(ticketColumns(store.dbPath), [...TICKET_COLUMNS]);
			assert.equal(store.listTickets().some((row) => row.id === "t-fresh"), true);
		} finally {
			store.close();
		}

		// B. 旧 14 列库：打开即迁移到 9 列，行数据原样保留。
		const legacyRoot = join(root, "legacy");
		const legacyWorkRoot = join(legacyRoot, "runs");
		const legacyDbPath = join(legacyRoot, "data", "chancellor.db");
		mkdirSync(dirname(legacyDbPath), { recursive: true });
		const legacy = new DatabaseSync(legacyDbPath);
		try {
			legacy.exec(`
				CREATE TABLE tickets (
					${LEGACY_TICKET_COLUMNS.map((column) => `${column} TEXT`).join(",\n")}
				);
			`);
			legacy
				.prepare(
					`INSERT INTO tickets (${LEGACY_TICKET_COLUMNS.join(", ")})
					 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				)
				.run(
					"t-legacy",
					"迁移前的老票",
					"done",
					"2026-12-01T00:00:00.000Z",
					"2026-12-01T01:00:00.000Z",
					null,
					"pool",
					"idem-legacy",
					null,
					null,
					null,
					null,
					"group-legacy",
					null,
				);
		} finally {
			legacy.close();
		}
		mkdirSync(join(legacyWorkRoot, "t-legacy"), { recursive: true });
		writeFileSync(
			join(legacyWorkRoot, "t-legacy", "ticket.json"),
			JSON.stringify({
				id: "t-legacy",
				prompt: "迁移前的老票",
				status: "done",
				created_at: "2026-12-01T00:00:00.000Z",
				options: {},
			}),
		);

		const legacyStore = new Store(legacyWorkRoot);
		try {
			// 打开（listTickets 走 conn → migrate）后列集必须收敛回 9 列。
			const rows = legacyStore.listTickets();
			assert.deepEqual(ticketColumns(legacyStore.dbPath), [...TICKET_COLUMNS]);
			assert.equal(rows.length, 1, "迁移不能丢行");
			assert.equal(rows[0]?.id, "t-legacy");
			assert.equal(rows[0]?.prompt, "迁移前的老票");
			assert.equal(rows[0]?.employee, "pool", "employee 列必须原样带过来");

			// 事故原样复现：旧代码的 14 列 INSERT 在 9 列库上必须明确报错，
			// 而不是静默写坏 / 写到一半。
			const raw = new DatabaseSync(legacyStore.dbPath);
			try {
				assert.throws(
					() =>
						raw
							.prepare(
								`INSERT INTO tickets (${LEGACY_TICKET_COLUMNS.join(", ")})
								 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
							)
							.run(
								"t-old-code",
								"旧代码写新库",
								"received",
								"2026-12-13T00:00:00.000Z",
								"2026-12-13T00:00:00.000Z",
								null,
								"pool",
								null,
								null,
								null,
								null,
								null,
								null,
								null,
							),
					/no column named updated_at/,
					"旧 14 列 INSERT 必须抛 no column named updated_at（2026-12-13 事故形态）",
				);
			} finally {
				raw.close();
			}
		} finally {
			legacyStore.close();
		}
	} finally {
		await cleanupRoot(root);
	}
});

test("失败可观测：工人不写 REPORT.md → 票 failed 且 failure.class=report_missing", { timeout: 20_000 }, async () => {
	const root = tempRoot("delegation-report-missing");
	const workRoot = join(root, "runs");
	const env = envScope();

	try {
		env.set("CHANCELLOR_WORK_ROOT", workRoot);
		env.set("CHANCELLOR_EMPLOYEE", "pool");
		// 假池：正常返回 ok，但什么都不写——模拟「工人干完却没交 REPORT」。
		setPoolClient({
			run: async () => ({ ok: true, reason: "" }),
			say: async () => ({ ok: true }),
			abort: async () => ({ ok: true }),
		});

		const result = await runChancellor({
			requirement: "写一份 REPORT 再收工",
			workRoot,
			employee: "pool",
			tasks: [
				{
					title: "整单任务",
					slug: "task",
					instruction: "写 REPORT",
					done_when: "REPORT.md 存在",
					writes: [],
				},
			],
		});

		assert.equal(result.status, "failed", `票必须判 failed，实际 ${result.status}`);
		assert.equal(
			result.failure?.class,
			"report_missing",
			`结构化失败原因必须是 report_missing，实际 ${result.failure?.class ?? "无"}`,
		);
		assert.match(result.line, /REPORT\.md/, "结果行必须点明 REPORT.md 缺失");

		const ticket = readJsonFile<{ status?: string; error?: string }>(
			join(workRoot, result.ticketId, "ticket.json"),
		);
		assert.ok(ticket, "ticket.json 必须落盘");
		assert.equal(ticket.status, "failed", "落盘的票状态也必须是 failed");
		assert.match(String(ticket.error ?? ""), /REPORT\.md/, "ticket.error 必须写明 REPORT.md 缺失");

		assert.equal(
			readJsonFile(join(workRoot, result.ticketId, "01-task", "REPORT.md")),
			null,
			"前提：工人确实没写 REPORT.md",
		);

		// 句柄回归（2026-12-14）：runChancellor 主路径返回时 Store 必须已 close。
		// 泄漏时 Windows 上 data/ 里的 sqlite 句柄还在，rmSync 会 EPERM；这里直接删
		// data/，删不掉即回归（POSIX 删得掉，不会误报）。runs/ 由 cleanupRoot 收尾。
		assert.doesNotThrow(
			() => rmSync(join(root, "data"), { recursive: true, force: true }),
			`Store 句柄未释放：${join(root, "data")} 删除失败（Windows EPERM）`,
		);
	} finally {
		setPoolClient(null);
		env.restore();
		await cleanupRoot(root);
	}
});

test("续跑 / 唤醒：Store 句柄在返回与异常时都已释放", { timeout: 20_000 }, async () => {
	const root = tempRoot("delegation-resume-wake-handle");
	const workRoot = join(root, "runs");
	const now = new Date().toISOString();
	const task = {
		title: "整单任务",
		slug: "task",
		instruction: "写一份 REPORT 再收工",
		done_when: "REPORT.md 存在",
		dependsOn: [],
		writes: [],
	};
	const writeTicket = (
		id: string,
		status: string,
		extra: { blockedReason?: string } = {},
	): string => {
		const dir = join(workRoot, id);
		mkdirSync(join(dir, "01-task"), { recursive: true });
		writeFileSync(
			join(dir, "ticket.json"),
			JSON.stringify({
				id,
				prompt: "续跑 / 唤醒句柄测试票",
				status,
				created_at: now,
				options: { dry: false, maxTasks: 1, workRoot },
				employee: "pool",
				...(extra.blockedReason ? { blockedReason: extra.blockedReason } : {}),
			}),
		);
		writeFileSync(
			join(dir, "plan.json"),
			JSON.stringify({
				ticket: id,
				employee: "pool",
				ok: true,
				tasks: [task],
				droppedDeps: [],
				error: null,
				attempts: [],
				source: "dispatcher",
				created_at: now,
			}),
		);
		return dir;
	};
	// 句柄在 Windows 上表现为：data/ 里还有打开的 sqlite 文件时 rmSync 报 EPERM。
	const assertDbRemovable = (label: string): void => {
		assert.doesNotThrow(
			() => rmSync(join(root, "data"), { recursive: true, force: true }),
			`${label} 后 Store 句柄未释放：${join(root, "data")} 删除失败（Windows EPERM）`,
		);
	};

	try {
		setPoolClient({
			run: async (run) => {
				writeFileSync(
					join(run.dir, "REPORT.md"),
					'```json\n{"status":"ready","summary":"续跑完成"}\n```\n',
				);
				return { ok: true, reason: "" };
			},
			say: async () => ({ ok: true }),
			abort: async () => ({ ok: true }),
		});

		// A. resume 正常返回：旧 REPORT 是 blocked，续跑后写成 ready → done。
		const resumeId = "t-resume-handle";
		const resumeDir = writeTicket(resumeId, "needs_you");
		writeFileSync(
			join(resumeDir, "01-task", "REPORT.md"),
			'```json\n{"status":"blocked","summary":"上一轮在等人"}\n```\n',
		);
		const resumed = await runChancellor({
			resumeTicketId: resumeId,
			answer: "继续",
			workRoot,
			employee: "pool",
		});
		assert.equal(resumed.status, "done", `续跑应 done，实际 ${resumed.status}`);
		assertDbRemovable("resume 正常返回");

		// B. resume 异常：已开库（tasksOf）后没有可续跑任务，throw 也必须关句柄。
		const resumeFailId = "t-resume-fail-handle";
		const resumeFailDir = writeTicket(resumeFailId, "done");
		writeFileSync(
			join(resumeFailDir, "01-task", "REPORT.md"),
			'```json\n{"status":"ready","summary":"已经做完"}\n```\n',
		);
		await assert.rejects(
			runChancellor({
				resumeTicketId: resumeFailId,
				answer: "继续",
				workRoot,
				employee: "pool",
			}),
			/没有可续跑的任务/,
		);
		assertDbRemovable("resume 抛错");

		// C. wake 正常返回：deps 阻塞的票被唤醒后跑完 → done。
		const wakeId = "t-wake-handle";
		writeTicket(wakeId, "received", { blockedReason: "deps" });
		const woken = await runChancellor({
			wakeTicketId: wakeId,
			workRoot,
			employee: "pool",
			tasks: [task],
		});
		assert.equal(woken.status, "done", `唤醒应 done，实际 ${woken.status}`);
		assertDbRemovable("wake 正常返回");

		// D. wake 提前 throw：不在阻塞态。这条路径在 lazy conn 之前就抛，本就不开
		// sqlite 句柄；补结构是防未来 Store 改 eager 时回归，断言只保证 data/ 不存在。
		const wakeFailId = "t-wake-fail-handle";
		writeTicket(wakeFailId, "done");
		await assert.rejects(
			runChancellor({ wakeTicketId: wakeFailId, workRoot, employee: "pool" }),
			/不在阻塞态/,
		);
		assertDbRemovable("wake 提前抛错");
	} finally {
		setPoolClient(null);
		await cleanupRoot(root);
	}
});
