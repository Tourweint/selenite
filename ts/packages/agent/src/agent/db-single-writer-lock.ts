/**
 * 会话库单写入者锁（2026-12-07，方案《会话库编号冲突》D3）。
 *
 * 为什么：pi-durable 的记录编号是「每个存储实例一份内存计数器」，两个进程同时打开同一个
 * 会话库，后写的一方就会拿到已被占用的号（`ID N already belongs to entry`）——内核把存储
 * 抛错当致命错误，整个 Harness 判死。单个进程自己不会撞号；所以只要保证「一个库文件同一
 * 时间只有一个写入者」就够了。2026-12-06 的事故是测试进程打开了 live 库（D1 / D2 已治本）；
 * 这把锁防的是下一个：另起的服务、脚本、数据医生——再冒出第二个进程时**当场报错**，而不是
 * 分叉计数器。
 *
 * 语义：
 *   - 锁文件放在库文件旁边：`<库路径>.lock`，内容是本进程 pid（格式对齐
 *     `.data/relay-identity.pid`：`<pid>\n`）；
 *   - 持有者是**别的活着的进程** → 抛错（`storage_locked:` 开头，报出对方 pid、库路径、回滚开关）；
 *   - 持有者就是本进程 → 放行（Harness 弃用重开不该被自己挡住；进程内一次只有一个 Harness
 *     由 lifecycle-harness 的开闭逻辑保证）；
 *   - 持有者已不存在 / 内容坏了（陈旧锁）→ 接管：确认内容没变 → 删掉 → 独占重建。
 *     接管之间的竞态没做到完美（「读到陈旧 → 别人刚接管 → 这里再删」有一个很窄的窗口），
 *     但对活着的持有者不会误伤：每次都先读 pid、判存活，只有独占创建成功才算拿到；
 *   - 进程退出时释放（只在锁文件里仍是本进程 pid 时才删）；Harness 弃用 / 维护重开**不**释放；
 *   - 回滚：`AGENT_DB_SINGLE_WRITER=false`（/ 0 / off）时整段跳过，回到「多实例可同时打开」。
 *
 * 只管走 `openHarness()` 的会话库；pool / host worker / chancellor worker 各用自己的库文件、
 * 不经 `openHarness()`，不受影响。它也管不住**旧代码**的进程（不取锁）和直接拿 SQLite 打开
 * 库文件的脚本——那是 pid 文件锁的边界。
 *
 * 开关只认 env、不进插件清单（机制 / 回滚微开关，口径见 `接口-端点7-权限技能与开关.md` §2.20）；
 * 刻意不用 `flagEnabled()`：它只认 plugins.json 登记过的键，未登记一律回 false，
 * 默认开的锁会被误判成关。
 *
 * 可单测：文件操作、pid 存活判定、退出钩子都能注入，单测不碰真实 pid 表。
 */

import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

type Env = Record<string, string | undefined>;

/** 回滚开关名：`false` / `0` / `off` = 整段跳过。 */
export const SINGLE_WRITER_FLAG_ENV = "AGENT_DB_SINGLE_WRITER";

/**
 * 「库被别的进程占着 / 没能确认写入权」的稳定前缀。
 * `packages/llm/src/stream-error.ts` 按它归类到 `storage_conflict`，改字面量要两边一起。
 */
export const STORAGE_LOCKED_PREFIX = "storage_locked:";

const LOCK_SUFFIX = ".lock";
/** 独占创建 → 读持有者 → 接管 的最多轮数（每轮只处理一次「文件刚好被别人改了」）。 */
const MAX_ATTEMPTS = 5;

/** 开关：默认开；显式 false / 0 / off 才关。 */
export function singleWriterLockEnabled(env: Env = process.env): boolean {
	const raw = (env[SINGLE_WRITER_FLAG_ENV] ?? "").trim().toLowerCase();
	return !(raw === "false" || raw === "0" || raw === "off");
}

/** 锁文件内容（与 `.data/relay-identity.pid` 同格式）。 */
export function lockContent(pid: number): string {
	return `${pid}\n`;
}

/** 从锁文件内容里读 pid（整串都得是整数）；读不出正整数 = null（按陈旧锁处理）。 */
export function parseLockPid(raw: string): number | null {
	const text = raw.trim();
	if (!/^\d+$/.test(text)) return null;
	const pid = Number(text);
	return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
}

export interface SingleWriterLockFs {
	/** 独占创建；文件已存在时抛 `code === "EEXIST"` 的错。 */
	createExclusive(path: string, content: string): void;
	/** 读全文；文件不存在时抛 `code === "ENOENT"` 的错。 */
	read(path: string): string;
	/** 删锁文件；文件不存在时抛错（由调用方决定要不要紧）。 */
	unlink(path: string): void;
	/** 确保锁文件所在目录存在（库还没建过时目录可能不在）。 */
	ensureDir(path: string): void;
}

export interface SingleWriterLockOptions {
	pid?: number;
	env?: Env;
	fs?: SingleWriterLockFs;
	/** pid 是否还活着。 */
	isAlive?: (pid: number) => boolean;
	/** 登记「进程退出时调用」的钩子；默认 `process.once("exit", …)`。 */
	onExit?: (hook: () => void) => void;
}

export type SingleWriterLockResult =
	/** 新建或接管了陈旧锁 */
	| { status: "acquired" }
	/** 本来就是本进程持有 */
	| { status: "held" }
	/** `AGENT_DB_SINGLE_WRITER=false`，整段跳过 */
	| { status: "skipped" };

export interface SingleWriterLock {
	/** 打开会话库之前调用。被别的活进程占着 / 没能确认写入权 → 抛 `storage_locked:` 开头的错。 */
	acquire(dbPath: string): SingleWriterLockResult;
	/** 只在锁文件里仍是本进程 pid 时才删；幂等。 */
	release(): void;
	/** 本进程当前持有的锁文件路径；没持有 = null。 */
	heldLockPath(): string | null;
}

const realFs: SingleWriterLockFs = {
	createExclusive: (path, content) => writeFileSync(path, content, { flag: "wx", mode: 0o600 }),
	read: (path) => readFileSync(path, "utf8"),
	unlink: (path) => unlinkSync(path),
	ensureDir: (path) => mkdirSync(dirname(path), { recursive: true }),
};

/**
 * pid 还在不在（写法参考 `index.ts` 的 `relayIdentityOwner()`，差别只有一处）：
 * EPERM 说明进程在、只是没权限发信号——按**活着**算。中继身份锁那里宁可双连也要起得来；
 * 这里反过来，宁可拒绝打开，也不放第二个写入者进会话库。
 */
function defaultIsAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

function defaultOnExit(hook: () => void): void {
	process.once("exit", hook);
}

function hasCode(error: unknown, code: string): boolean {
	return (error as { code?: unknown } | null)?.code === code;
}

function describe(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export function createSingleWriterLock(options: SingleWriterLockOptions = {}): SingleWriterLock {
	const fs = options.fs ?? realFs;
	const isAlive = options.isAlive ?? defaultIsAlive;
	const pid = options.pid ?? process.pid;
	const onExit = options.onExit ?? defaultOnExit;
	/** 本进程持有的锁文件路径（一个进程通常只有一个会话库）。 */
	let held: string | null = null;
	let exitHookInstalled = false;

	function markHeld(lockPath: string): void {
		held = lockPath;
		if (exitHookInstalled) return;
		exitHookInstalled = true;
		// 只在进程退出时释放：Harness 弃用 / 维护窗口的重开不经过这里（同进程重开 = 自己持锁，放行）。
		onExit(() => release());
	}

	function release(): void {
		const lockPath = held;
		if (lockPath === null) return;
		held = null;
		try {
			if (parseLockPid(fs.read(lockPath)) === pid) fs.unlink(lockPath);
		} catch {
			/* 没有锁文件 / 读不了 / 删不掉：都不动。本进程退出后 pid 失效，下一个进程按陈旧锁接管。 */
		}
	}

	function acquire(dbPath: string): SingleWriterLockResult {
		if (!singleWriterLockEnabled(options.env ?? process.env)) return { status: "skipped" };
		const lockPath = `${dbPath}${LOCK_SUFFIX}`;
		if (held === lockPath) return { status: "held" };

		const rollback = `确认没有别的进程在用这个库时，可设 ${SINGLE_WRITER_FLAG_ENV}=false 回到不检查的旧行为。`;
		const wrap = (step: string) => (error: unknown): Error =>
			new Error(
				`${STORAGE_LOCKED_PREFIX} 会话库 ${dbPath} 的锁文件 ${lockPath} ${step}失败（${describe(error)}），` +
					`没法确认只有一个写入者。请检查该目录是否可写后重试；${rollback}`,
			);

		try {
			fs.ensureDir(lockPath);
		} catch (error) {
			throw wrap("所在目录创建")(error);
		}

		for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
			// ① 独占创建：成功 = 拿到锁（没人持有，或别人刚把陈旧锁让出来）。
			try {
				fs.createExclusive(lockPath, lockContent(pid));
				markHeld(lockPath);
				return { status: "acquired" };
			} catch (error) {
				if (!hasCode(error, "EEXIST")) throw wrap("创建")(error);
			}

			// ② 已经有锁文件：读出持有者再判。
			let raw: string;
			try {
				raw = fs.read(lockPath);
			} catch (error) {
				// 刚被别人接管后删了：下一轮回到独占创建。
				if (hasCode(error, "ENOENT")) continue;
				throw wrap("读取")(error);
			}
			const owner = parseLockPid(raw);
			if (owner === pid) {
				markHeld(lockPath);
				return { status: "held" };
			}
			if (owner !== null && isAlive(owner)) {
				throw new Error(
					`${STORAGE_LOCKED_PREFIX} 会话库 ${dbPath} 正被另一个进程打开（pid ${owner}）。` +
						`同一个会话库同一时间只允许一个写入者，否则两边的记录编号会冲突。` +
						`请先结束那个进程再重试；${rollback}`,
				);
			}

			// ③ 陈旧锁（持有者已退出 / 内容坏了）：确认内容没变再删，然后回到 ① 独占重建。
			try {
				if (fs.read(lockPath) !== raw) continue;
			} catch {
				continue;
			}
			try {
				fs.unlink(lockPath);
			} catch {
				/* 已经被别人删了：直接回到 ① */
			}
		}
		throw new Error(
			`${STORAGE_LOCKED_PREFIX} 会话库 ${dbPath} 的锁文件 ${lockPath} 一直在被别的进程改动，没能确认写入权。` +
				`请稍后重试；${rollback}`,
		);
	}

	return {
		acquire,
		release,
		heldLockPath: () => held,
	};
}

let sessionLock: SingleWriterLock | null = null;

/**
 * `openHarness()` 打开会话库之前调用。进程内共用一份状态：Harness 弃用 / 维护重开时
 * 锁还在自己手里，直接放行；进程退出时由 exit 钩子释放。
 */
export function acquireSessionDbLock(dbPath: string): SingleWriterLockResult {
	sessionLock ??= createSingleWriterLock();
	return sessionLock.acquire(dbPath);
}

/** 立刻释放本进程持有的会话库锁（测试 / 诊断用；生产只在进程退出时由 exit 钩子调用）。 */
export function releaseSessionDbLock(): void {
	sessionLock?.release();
}
