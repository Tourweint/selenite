/**
 * pool 读穿前置探针（2026-12-12 Batch 1 第 1 步）：另一个进程写、本进程只读。
 *
 * 要回答的问题不是"只读 API 会不会用"，而是 Windows + WAL 下这几件事的真实表现：
 *   1. 写进程（真 `openNodeSqliteStorage` + 真 Harness）活着时，只读连接能不能读已提交 entry；
 *   2. 只读连接打开 / 读取 / 关闭会不会改动 db / -wal / -shm（按 sha256 比对）；
 *   3. 写进程提交新 entry 后，重新只读打开能不能看到；
 *   4. 写进程持续提交时，只读打开 / 读取的耗时与 SQLITE_BUSY 表现；
 *   5. **硬 kill 写进程后**（WAL 未 checkpoint、-shm 可能残留）还能不能只读读；
 *   6. 另一连接拿 EXCLUSIVE 写锁时，只读打开的 busy timeout 实际等多久、报什么。
 *
 * 结论只用于决定产品代码能不能按 `openNodeSqliteDatabase({mode:"read-only"})` +
 * `SqliteStorage.open(只读 facade)` 读 pool 库；失败就停，不硬写。
 *
 * 用法（cwd = ts/apps/server，与其它探针一致）：
 *   pnpm --filter @lifediary/server probe --suite=pool-readonly
 *   或 node --import tsx tests/probes/pool/pool-readonly.probe.ts
 *
 * 本文件同时是子进程入口（argv[2] = child-hold / child-churn / child-exclusive）。
 */

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { openNodeSqliteDatabase } from "@earendil-works/chord/sqlite/node";
import { Harness, createRegistry, type Storage } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { createModels } from "@earendil-works/pi-ai";
import { foldTranscriptEntries } from "@lifediary/agent/agent/session.ts";
import { openReadOnlyHostStorage } from "../../../src/host-transcript.ts";

const CTX = BACKGROUND_CONTEXT;
const SELF = fileURLToPath(import.meta.url);
const SERVER_DIR = resolve(dirname(SELF), "../../..");

interface CheckResult {
	label: string;
	ok: boolean;
	detail: string;
}

const checks: CheckResult[] = [];
function check(ok: boolean, label: string, detail = ""): void {
	checks.push({ label, ok, detail });
	console.log(`  ${ok ? "✓" : "✗"} ${label}${detail ? ` — ${detail}` : ""}`);
}

function logSection(title: string): void {
	console.log(`\n[${title}]`);
}

function sleep(ms: number): Promise<void> {
	return new Promise((done) => setTimeout(done, ms));
}

function sha256(file: string): string {
	try {
		return createHash("sha256").update(readFileSync(file)).digest("hex").slice(0, 16);
	} catch {
		return "missing";
	}
}

function listing(dir: string): string {
	try {
		return readdirSync(dir)
			.sort()
			.map((name) => `${name}:${statSync(join(dir, name)).size}`)
			.join(",");
	} catch {
		return "unreadable";
	}
}

function fileSnapshot(dir: string): Record<string, string> {
	return {
		listing: listing(dir),
		db: sha256(join(dir, "pool-0.sqlite")),
		wal: sha256(join(dir, "pool-0.sqlite-wal")),
		shm: sha256(join(dir, "pool-0.sqlite-shm")),
	};
}

function contentUnchanged(left: Record<string, string>, right: Record<string, string>): boolean {
	// -shm 是 WAL 的锁/索引页，读者取读标记时会改；db 与 -wal 是数据本体，必须一个字节不变。
	return left.db === right.db && left.wal === right.wal;
}

function diffSnapshot(left: Record<string, string>, right: Record<string, string>): string {
	const changed = (["db", "wal", "shm"] as const).filter((key) => left[key] !== right[key]);
	return changed.length === 0 ? "无变化" : `变化=${changed.join(",")}`;
}

function userEntry(text: string, at: number): Record<string, unknown> {
	return { kind: "pi.user", model: [{ role: "user", content: text, timestamp: at }] };
}

function assistantEntry(text: string, at: number): Record<string, unknown> {
	return {
		kind: "pi.assistant",
		model: [
			{
				role: "assistant",
				content: [{ type: "text", text }],
				timestamp: at,
				api: "test",
				provider: "test",
				model: "test",
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop",
			},
		],
	};
}

// ── 子进程侧 ────────────────────────────────────────────────────────────────

async function childHold(dbPath: string): Promise<void> {
	const storage = await openNodeSqliteStorage(dbPath);
	const harness = await Harness.open(
		storage,
		{
			models: createModels(),
			registry: createRegistry(),
			settings: { retry: { enabled: false }, progress: { partialIntervalMs: 0, outputIntervalMs: 0 } },
		},
		CTX,
	);
	const conversation = await harness.createConversation(
		{ ownership: { kind: "ownerless" } },
		CTX,
	);
	const write = async (role: "user" | "assistant", text: string, at: number): Promise<void> => {
		await conversation.submit(
			{
				type: "write",
				entry: (role === "user" ? userEntry(text, at) : assistantEntry(text, at)) as never,
			},
			CTX,
		);
	};
	await write("user", "pool child 第一条", 1000);
	await write("assistant", "pool child 已提交 1", 2000);
	process.stdout.write(
		`${JSON.stringify({ event: "ready", conversationId: Number(conversation.id), pid: process.pid })}\n`,
	);

	let serial = 3;
	const lines = createInterface({ input: process.stdin });
	for await (const line of lines) {
		const command = line.trim();
		if (command === "write") {
			await write("assistant", `pool child 追加 ${serial}`, serial * 1000);
			serial += 1;
			process.stdout.write(`${JSON.stringify({ event: "written", count: serial - 3 })}\n`);
		} else if (command === "close") {
			await harness.close(CTX);
			process.stdout.write(`${JSON.stringify({ event: "closed" })}\n`);
			process.exit(0);
		}
	}
}

async function childChurn(dbPath: string): Promise<void> {
	const storage = await openNodeSqliteStorage(dbPath);
	const harness = await Harness.open(
		storage,
		{
			models: createModels(),
			registry: createRegistry(),
			settings: { retry: { enabled: false }, progress: { partialIntervalMs: 0, outputIntervalMs: 0 } },
		},
		CTX,
	);
	const conversation = await harness.createConversation(
		{ ownership: { kind: "ownerless" } },
		CTX,
	);
	process.stdout.write(`${JSON.stringify({ event: "ready", pid: process.pid })}\n`);
	for (let index = 0; index < 80; index += 1) {
		await conversation.submit(
			{
				type: "write",
				entry: assistantEntry(`churn ${index}`, 10_000 + index) as never,
			},
			CTX,
		);
		await sleep(10);
	}
	process.stdout.write(`${JSON.stringify({ event: "churn-done" })}\n`);
	await sleep(60_000);
}

async function childExclusive(dbPath: string, kind: string): Promise<void> {
	// 仅用于锁行为观测：真实池进程不会用 EXCLUSIVE / rollback 日志；这里制造争用。
	const { DatabaseSync } = await import("node:sqlite");
	const database = new DatabaseSync(dbPath, { timeout: 5_000 });
	database.exec(kind === "rollback" ? "PRAGMA journal_mode = DELETE" : "PRAGMA journal_mode = WAL");
	const journal = database.prepare("PRAGMA journal_mode").get() as { journal_mode?: string };
	database.exec("PRAGMA locking_mode = EXCLUSIVE");
	if (kind === "rollback") {
		database.exec("CREATE TABLE IF NOT EXISTS lock_probe (id INTEGER PRIMARY KEY)");
		database.exec("INSERT INTO lock_probe (id) VALUES (1)");
	}
	database.exec("BEGIN EXCLUSIVE");
	process.stdout.write(
		`${JSON.stringify({ event: "locked", pid: process.pid, kind, journal: journal?.journal_mode })}\n`,
	);
	// 闭包必须引用 database：否则 GC 回收 DatabaseSync 会顺手关连接、放锁。
	setInterval(() => database.prepare("SELECT 1").get(), 1_000);
}

// ── 父进程侧 ────────────────────────────────────────────────────────────────

interface ChildHandle {
	child: ChildProcessWithoutNullStreams;
	ready: Promise<Record<string, unknown>>;
	stderr: () => string;
	send: (line: string) => void;
	nextEvent: (timeoutMs?: number) => Promise<Record<string, unknown>>;
	/** 从启动起就监听，避免 kill 后 `exitCode` 竞态。 */
	exited: () => number | null;
}

function startChild(mode: string, dbPath: string, extra?: string): ChildHandle {
	const args = ["--import", "tsx", SELF, mode, dbPath];
	if (extra) args.push(extra);
	const child = spawn(process.execPath, args, {
		cwd: SERVER_DIR,
		stdio: ["pipe", "pipe", "pipe"],
		windowsHide: true,
	});
	let exitCode: number | null = null;
	child.once("exit", (code) => {
		exitCode = code ?? -1;
	});
	let stderr = "";
	child.stderr.on("data", (chunk: Buffer) => {
		stderr += chunk.toString("utf8");
	});
	const queue: Record<string, unknown>[] = [];
	const waiters: Array<{
		resolve: (value: Record<string, unknown>) => void;
		reject: (error: Error) => void;
		timer: NodeJS.Timeout;
	}> = [];
	const push = (value: Record<string, unknown>): void => {
		const waiter = waiters.shift();
		if (waiter) {
			clearTimeout(waiter.timer);
			waiter.resolve(value);
		} else {
			queue.push(value);
		}
	};
	createInterface({ input: child.stdout }).on("line", (line) => {
		const trimmed = line.trim();
		if (!trimmed) return;
		try {
			push(JSON.parse(trimmed) as Record<string, unknown>);
		} catch {
			console.log(`  (child stdout 非 JSON: ${trimmed.slice(0, 120)})`);
		}
	});
	const nextEvent = (timeoutMs = 20_000): Promise<Record<string, unknown>> => {
		const buffered = queue.shift();
		if (buffered) return Promise.resolve(buffered);
		return new Promise((resolveEvent, rejectEvent) => {
			const timer = setTimeout(() => {
				rejectEvent(new Error(`child ${mode} 事件超时（stderr: ${stderr.slice(0, 300)}）`));
			}, timeoutMs);
			waiters.push({ resolve: resolveEvent, reject: rejectEvent, timer });
		});
	};
	return {
		child,
		ready: nextEvent(),
		stderr: () => stderr,
		send: (line) => child.stdin.write(`${line}\n`),
		nextEvent,
		exited: () => exitCode,
	};
}

async function readRawOnce(
	dbPath: string,
	options: { busyTimeoutMs?: number; sql?: string } = {},
): Promise<{ ok: true; count: number; ms: number } | { ok: false; error: string; ms: number }> {
	const started = performance.now();
	let database: Awaited<ReturnType<typeof openNodeSqliteDatabase>> | null = null;
	try {
		database = await openNodeSqliteDatabase(dbPath, {
			mode: "read-only",
			...(options.busyTimeoutMs === undefined ? {} : { busyTimeoutMs: options.busyTimeoutMs }),
		});
		const rows = await database.all<{ count: number }>(
			options.sql ?? "SELECT count(*) AS count FROM entries",
		);
		return { ok: true, count: Number(rows[0]?.count ?? 0), ms: performance.now() - started };
	} catch (error) {
		return {
			ok: false,
			error: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
			ms: performance.now() - started,
		};
	} finally {
		await database?.close().catch(() => undefined);
	}
}

async function readThroughFacade(
	dbPath: string,
	conversationId: number,
): Promise<{ ok: true; texts: string[]; ms: number } | { ok: false; error: string; ms: number }> {
	const started = performance.now();
	let storage: Storage | null = null;
	let harness: Awaited<ReturnType<typeof Harness.open>> | null = null;
	try {
		storage = await openReadOnlyHostStorage(dbPath);
		harness = await Harness.open(
			storage,
			{ models: createModels(), registry: createRegistry(), readOnly: true },
			CTX,
		);
		const conversation = await harness.conversation(conversationId as never, CTX);
		if (!conversation) return { ok: false, error: "conversation_missing", ms: performance.now() - started };
		const view = await conversation.context(CTX);
		const messages = foldTranscriptEntries("probe", view.entries);
		return { ok: true, texts: messages.map((message) => message.text), ms: performance.now() - started };
	} catch (error) {
		return {
			ok: false,
			error: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
			ms: performance.now() - started,
		};
	} finally {
		if (harness) await harness.close(CTX).catch(() => undefined);
		else if (storage) await storage.close(CTX).catch(() => undefined);
	}
}

async function waitExit(handle: ChildHandle, timeoutMs = 10_000): Promise<number | null> {
	const started = Date.now();
	while (handle.exited() === null) {
		if (Date.now() - started > timeoutMs) return null;
		await sleep(50);
	}
	return handle.exited();
}

async function main(): Promise<void> {
	const mode = process.argv[2];
	if (mode === "child-hold") return childHold(process.argv[3]!);
	if (mode === "child-churn") return childChurn(process.argv[3]!);
	if (mode === "child-exclusive") return childExclusive(process.argv[3]!, process.argv[4] ?? "wal");

	const root = mkdtempSync(join(tmpdir(), "lifediary-pool-readonly-"));
	const dbDir = join(root, "worker-pool");
	const dbPath = join(dbDir, "pool-0.sqlite");
	let holder: ChildHandle | null = null;
	let churner: ChildHandle | null = null;
	let exclusive: ChildHandle | null = null;

	console.log(`[env] node=${process.version} platform=${process.platform} arch=${process.arch}`);
	console.log(`[env] temp=${root}`);

	try {
		// ── 1. 写进程活着，只读读已提交 entry ───────────────────────────────
		logSection("1. 写进程活着：并发只读");
		holder = startChild("child-hold", dbPath);
		const ready = await holder.ready;
		const conversationId = Number(ready.conversationId);
		check(Number.isInteger(conversationId) && conversationId > 0, "子进程已建立会话", `conversationId=${conversationId} pid=${ready.pid}`);
		const before = fileSnapshot(dbDir);
		console.log(`  文件初始：${before.listing}`);
		console.log(`  sha db=${before.db} wal=${before.wal} shm=${before.shm}`);

		const raw1 = await readRawOnce(dbPath);
		check(raw1.ok && raw1.count >= 2, "裸只读连接读到已提交 entry", JSON.stringify(raw1));
		const facade1 = await readThroughFacade(dbPath, conversationId);
		check(
			facade1.ok && facade1.texts.some((text) => text.includes("已提交 1")),
			"只读 facade + Harness(readOnly) 读到会话正文",
			JSON.stringify(facade1),
		);
		const after1 = fileSnapshot(dbDir);
		check(
			contentUnchanged(before, after1),
			"只读读出前后 db/-wal 数据本体未变（-shm 记录差异）",
			`${diffSnapshot(before, after1)}；after=${after1.listing}`,
		);

		// ── 2. 写进程提交后重读 ─────────────────────────────────────────────
		logSection("2. 写进程提交新 entry 后重读");
		holder.send("write");
		const written = await holder.nextEvent();
		check(written.event === "written", "子进程追加提交完成", JSON.stringify(written));
		const raw2 = await readRawOnce(dbPath);
		check(raw2.ok && raw2.count >= 3, "重新只读打开看到新提交", JSON.stringify(raw2));
		const facade2 = await readThroughFacade(dbPath, conversationId);
		check(
			facade2.ok && facade2.texts.some((text) => text.includes("追加 3")),
			"facade 重读看到追加正文",
			JSON.stringify(facade2),
		);

		// ── 3. 写进程持续提交时的读取耗时 / busy ────────────────────────────
		logSection("3. 写进程持续提交：读耗时与 busy");
		churner = startChild("child-churn", join(dbDir, "pool-1.sqlite"));
		await churner.ready;
		const samples: Array<{ ok: boolean; ms: number; count?: number; error?: string }> = [];
		for (let index = 0; index < 20; index += 1) {
			const result = await readRawOnce(join(dbDir, "pool-1.sqlite"));
			samples.push(result);
			await sleep(25);
		}
		const failed = samples.filter((sample) => !sample.ok);
		const slowest = Math.max(...samples.map((sample) => sample.ms));
		check(failed.length === 0, "并发读无失败", `失败 ${failed.length}/20；最慢 ${slowest.toFixed(1)}ms`);
		if (failed.length > 0) console.log(`  失败样本：${JSON.stringify(failed.slice(0, 3))}`);
		churner.child.kill();
		await waitExit(churner);

		// ── 4. 硬 kill 写进程后重读 ─────────────────────────────────────────
		logSection("4. 硬 kill 写进程后重读");
		const beforeKill = fileSnapshot(dbDir);
		console.log(`  kill 前：${beforeKill.listing} wal=${beforeKill.wal} shm=${beforeKill.shm}`);
		holder.child.kill();
		const exitCode = await waitExit(holder);
		holder = null;
		await sleep(400);
		console.log(`  kill 后 exit=${exitCode}`);
		const afterKill = fileSnapshot(dbDir);
		console.log(`  kill 后：${afterKill.listing} wal=${afterKill.wal} shm=${afterKill.shm}`);
		const raw3 = await readRawOnce(dbPath);
		check(raw3.ok && raw3.count >= 3, "硬 kill 后裸只读仍能读", JSON.stringify(raw3));
		const facade3 = await readThroughFacade(dbPath, conversationId);
		check(
			facade3.ok && facade3.texts.some((text) => text.includes("追加 3")),
			"硬 kill 后 facade 仍能读",
			JSON.stringify(facade3),
		);
		const afterRead3 = fileSnapshot(dbDir);
		console.log(`  重读后：${afterRead3.listing} wal=${afterRead3.wal} shm=${afterRead3.shm}`);

		// ── 5. 锁争用下的 busy timeout ──────────────────────────────────────
		logSection("5. 锁争用：WAL EXCLUSIVE（真实池形态）与 rollback 日志（人造最坏）");
		const walDb = join(dbDir, "pool-2.sqlite");
		const walSeed = await openNodeSqliteStorage(walDb);
		await walSeed.close(CTX);
		exclusive = startChild("child-exclusive", walDb, "wal");
		await exclusive.ready;
		const walLocked = await readRawOnce(walDb);
		check(
			!walLocked.ok && walLocked.ms >= 4_000,
			"WAL 下另一连接持 EXCLUSIVE 锁：只读等满 busy timeout（~5000ms）后失败",
			JSON.stringify(walLocked),
		);
		exclusive.child.kill();
		await waitExit(exclusive);
		exclusive = null;

		// rollback 日志下独占锁会真正挡住读者，用来看 adapter 的 busy timeout 是否生效。
		const rollbackDb = join(dbDir, "pool-3.sqlite");
		const rollbackSeed = await openNodeSqliteStorage(rollbackDb);
		await rollbackSeed.close(CTX);
		exclusive = startChild("child-exclusive", rollbackDb, "rollback");
		const rollbackLocked = await exclusive.ready;
		console.log(`  rollback 锁进程：${JSON.stringify(rollbackLocked)}`);
		const defaultBusy = await readRawOnce(rollbackDb, {
			sql: "SELECT count(*) AS count FROM lock_probe",
		});
		check(
			!defaultBusy.ok && defaultBusy.ms >= 4_000,
			"rollback 独占锁：默认 busy timeout 等满 ~5000ms 后失败",
			JSON.stringify(defaultBusy),
		);
		const quickBusy = await readRawOnce(rollbackDb, {
			busyTimeoutMs: 100,
			sql: "SELECT count(*) AS count FROM lock_probe",
		});
		check(
			!quickBusy.ok && quickBusy.ms < 2_000,
			"rollback 独占锁：busyTimeoutMs=100 快速失败",
			JSON.stringify(quickBusy),
		);
		exclusive.child.kill();
		await waitExit(exclusive);
		exclusive = null;

		const afterBusy = await readRawOnce(rollbackDb, {
			busyTimeoutMs: 2_000,
			sql: "SELECT count(*) AS count FROM lock_probe",
		});
		check(afterBusy.ok, "释放锁后只读恢复", JSON.stringify(afterBusy));
	} finally {
		for (const handle of [holder, churner, exclusive]) {
			if (!handle) continue;
			try {
				handle.child.kill();
			} catch {
				// ignore
			}
		}
		await sleep(300);
		try {
			rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
		} catch {
			// Windows 句柄释放延迟：留给系统清理，不挡结论。
		}
	}

	const failedCount = checks.filter((result) => !result.ok).length;
	console.log(`\n[结论] ${checks.length - failedCount}/${checks.length} 通过`);
	if (failedCount > 0) {
		console.log("失败项：");
		for (const result of checks.filter((item) => !item.ok)) {
			console.log(`  - ${result.label}${result.detail ? `：${result.detail}` : ""}`);
		}
		process.exitCode = 1;
	}
	console.log(
		`[文件残留] ${existsSync(root) ? "临时目录仍在（Windows 句柄延迟，可忽略）" : "已清理"}`,
	);
}

await main();
