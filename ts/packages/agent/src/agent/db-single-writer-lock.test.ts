import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	SINGLE_WRITER_FLAG_ENV,
	STORAGE_LOCKED_PREFIX,
	createSingleWriterLock,
	lockContent,
	parseLockPid,
	singleWriterLockEnabled,
	type SingleWriterLockFs,
	type SingleWriterLockResult,
} from "./db-single-writer-lock.ts";

/**
 * 会话库单写入者锁（2026-12-07 方案《会话库编号冲突》D3）钉住的口径：
 *   - 别的活 pid 占用 → 拒绝，报出对方 pid / 库路径 / 回滚开关，锁文件原样不动；
 *   - 陈旧锁（持有者已退出 / 内容坏了）→ 接管；
 *   - 本进程持有 → 放行；
 *   - `AGENT_DB_SINGLE_WRITER=false` → 整段跳过；
 *   - 只在进程退出时释放，且只删「里面仍是本进程 pid」的锁文件。
 *
 * 文件操作、pid 存活、退出钩子全部注入——单测不碰真实 pid 表，也不在仓库里留锁文件。
 * 最后一例用真实文件系统走一遍（系统临时目录），钉住 `wx` 独占创建与删除在本机的行为。
 */

const DB = "/tmp/lifediary-x/agent.sqlite";
const LOCK = `${DB}.lock`;
const ME = 111;
const OTHER = 4242;

function fsError(code: string): NodeJS.ErrnoException {
	return Object.assign(new Error(code), { code });
}

type FakeFs = SingleWriterLockFs & { files: Map<string, string> };

/** 内存文件系统：错误码对齐真实实现（独占创建撞已有文件 = EEXIST，读不存在的 = ENOENT）。 */
function fakeFs(initial: Record<string, string> = {}): FakeFs {
	const files = new Map(Object.entries(initial));
	return {
		files,
		createExclusive(path, content) {
			if (files.has(path)) throw fsError("EEXIST");
			files.set(path, content);
		},
		read(path) {
			const content = files.get(path);
			if (content === undefined) throw fsError("ENOENT");
			return content;
		},
		unlink(path) {
			if (!files.has(path)) throw fsError("ENOENT");
			files.delete(path);
		},
		ensureDir() {},
	};
}

interface Rig {
	files: Map<string, string>;
	/** 登记过的退出钩子（真实实现挂 `process.once("exit")`，这里由测试手动触发）。 */
	exitHooks: Array<() => void>;
	acquire: () => SingleWriterLockResult;
	release: () => void;
	heldLockPath: () => string | null;
}

/** 一份「进程」：pid 固定 111，`alive` 是这台机器上活着的 pid 集合。 */
function rig(input: { env?: Record<string, string | undefined>; alive?: number[]; files?: Record<string, string>; fs?: FakeFs } = {}): Rig {
	const fs = input.fs ?? fakeFs(input.files);
	const alive = new Set(input.alive ?? []);
	const exitHooks: Array<() => void> = [];
	const lock = createSingleWriterLock({
		pid: ME,
		env: input.env ?? {},
		fs,
		isAlive: (pid) => alive.has(pid),
		onExit: (hook) => exitHooks.push(hook),
	});
	return {
		files: fs.files,
		exitHooks,
		acquire: () => lock.acquire(DB),
		release: () => lock.release(),
		heldLockPath: () => lock.heldLockPath(),
	};
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

test("开关：默认开；false / 0 / off 才关", () => {
	assert.equal(singleWriterLockEnabled({}), true);
	assert.equal(singleWriterLockEnabled({ [SINGLE_WRITER_FLAG_ENV]: "true" }), true);
	for (const value of ["false", "0", "off", " FALSE "]) {
		assert.equal(singleWriterLockEnabled({ [SINGLE_WRITER_FLAG_ENV]: value }), false, value);
	}
});

test("锁文件内容：<pid> 换行；读不出正整数按陈旧锁处理", () => {
	assert.equal(lockContent(1234), "1234\n");
	assert.equal(parseLockPid("1234\n"), 1234);
	assert.equal(parseLockPid(" 4242 "), 4242);
	for (const raw of ["", "\n", "abc", "0", "-5", "12.7", "NaN"]) {
		assert.equal(parseLockPid(raw), null, JSON.stringify(raw));
	}
});

test("别的活 pid 占用 → 拒绝：storage_locked: 开头，报出对方 pid / 库路径 / 回滚开关，锁文件原样不动", () => {
	const r = rig({ files: { [LOCK]: `${OTHER}\n` }, alive: [OTHER] });
	assert.throws(
		() => r.acquire(),
		(error: unknown) => {
			const message = messageOf(error);
			assert.ok(message.startsWith(STORAGE_LOCKED_PREFIX), message);
			assert.ok(message.includes(`pid ${OTHER}`), "报出对方 pid");
			assert.ok(message.includes(DB), "报出库路径");
			assert.ok(message.includes(`${SINGLE_WRITER_FLAG_ENV}=false`), "报出回滚开关");
			return true;
		},
	);
	// 不误伤活着的持有者：它的锁文件一个字节都没动，本进程也不算持有。
	assert.equal(r.files.get(LOCK), `${OTHER}\n`);
	assert.equal(r.heldLockPath(), null);
	assert.equal(r.exitHooks.length, 0, "没拿到锁就不登记退出钩子");
});

test("陈旧锁：持有者已退出 → 接管（内容换成自己的 pid）", () => {
	const r = rig({ files: { [LOCK]: `${OTHER}\n` }, alive: [] });
	assert.deepEqual(r.acquire(), { status: "acquired" });
	assert.equal(r.files.get(LOCK), `${ME}\n`);
	assert.equal(r.heldLockPath(), LOCK);
	assert.equal(r.exitHooks.length, 1, "拿到锁才登记退出钩子");
});

test("陈旧锁：内容坏了（空 / 非 pid / 0）→ 接管", () => {
	for (const raw of ["", "garbage", "0\n"]) {
		const r = rig({ files: { [LOCK]: raw }, alive: [OTHER] });
		assert.deepEqual(r.acquire(), { status: "acquired" }, JSON.stringify(raw));
		assert.equal(r.files.get(LOCK), `${ME}\n`);
	}
});

test("本进程持有 → 放行：同进程重开（Harness 弃用 / 维护窗口）不被自己挡住", () => {
	const r = rig();
	assert.deepEqual(r.acquire(), { status: "acquired" });
	assert.deepEqual(r.acquire(), { status: "held" });
	assert.equal(r.exitHooks.length, 1, "退出钩子只登记一次");

	// 进程内状态丢了（比如模块重新加载）但锁文件里是自己的 pid：同样放行，不报错。
	const r2 = rig({ files: { [LOCK]: `${ME}\n` }, alive: [OTHER, ME] });
	assert.deepEqual(r2.acquire(), { status: "held" });
	assert.equal(r2.files.get(LOCK), `${ME}\n`);
});

test("开关关闭 → 整段跳过：一个文件操作都不做，即使别的活进程占着也放行", () => {
	for (const value of ["false", "0", "off"]) {
		const touched: string[] = [];
		const base = fakeFs();
		const fs: FakeFs = {
			files: base.files,
			createExclusive: (...args) => {
				touched.push("createExclusive");
				return base.createExclusive(...args);
			},
			read: (...args) => {
				touched.push("read");
				return base.read(...args);
			},
			unlink: (...args) => {
				touched.push("unlink");
				return base.unlink(...args);
			},
			ensureDir: (...args) => {
				touched.push("ensureDir");
				return base.ensureDir(...args);
			},
		};
		const r = rig({ env: { [SINGLE_WRITER_FLAG_ENV]: value }, alive: [OTHER], fs });
		assert.deepEqual(r.acquire(), { status: "skipped" }, value);
		assert.deepEqual(touched, [], "关着时不读不写锁文件");
		assert.equal(r.exitHooks.length, 0);
	}
});

test("只在进程退出时释放：只删里面仍是本进程 pid 的锁文件", () => {
	// 正常退出：锁文件删掉，重复触发无副作用。
	const r = rig();
	r.acquire();
	assert.equal(r.exitHooks.length, 1);
	r.exitHooks[0]!();
	assert.equal(r.files.has(LOCK), false);
	assert.equal(r.heldLockPath(), null);
	r.exitHooks[0]!();

	// 退出前锁已被别的进程接管（里面不是自己的 pid）：不许删别人的锁。
	const taken = rig();
	taken.acquire();
	taken.files.set(LOCK, `${OTHER}\n`);
	taken.exitHooks[0]!();
	assert.equal(taken.files.get(LOCK), `${OTHER}\n`, "别人接管的锁不许被自己删掉");
});

test("接管陈旧锁的竞态：复核发现内容已被别人换成活 pid → 不删、拒绝", () => {
	// 第一次读到的是陈旧内容（4242 已退出）；复核时文件已被 pid 7777（活着）接管。
	let reads = 0;
	let unlinked = 0;
	const racing: SingleWriterLockFs = {
		createExclusive: () => {
			throw fsError("EEXIST");
		},
		read: () => {
			reads += 1;
			return reads === 1 ? `${OTHER}\n` : "7777\n";
		},
		unlink: () => {
			unlinked += 1;
		},
		ensureDir: () => {},
	};
	const lock = createSingleWriterLock({
		pid: ME,
		env: {},
		fs: racing,
		isAlive: (pid) => pid === 7777,
		onExit: () => {},
	});
	assert.throws(
		() => lock.acquire(DB),
		(error: unknown) =>
			messageOf(error).startsWith(STORAGE_LOCKED_PREFIX) && messageOf(error).includes("pid 7777"),
	);
	assert.equal(unlinked, 0, "复核发现内容变了就不删——不误伤刚接管的活持有者");
});

test("锁文件建不出来 → 同样 storage_locked: 开头并报出回滚开关（不静默放行第二个写入者）", () => {
	const broken: SingleWriterLockFs = {
		createExclusive: () => {
			throw fsError("EACCES");
		},
		read: () => {
			throw fsError("ENOENT");
		},
		unlink: () => {},
		ensureDir: () => {},
	};
	const lock = createSingleWriterLock({ pid: ME, env: {}, fs: broken, isAlive: () => false, onExit: () => {} });
	assert.throws(
		() => lock.acquire(DB),
		(error: unknown) =>
			messageOf(error).startsWith(STORAGE_LOCKED_PREFIX) && messageOf(error).includes(`${SINGLE_WRITER_FLAG_ENV}=false`),
	);
	assert.equal(lock.heldLockPath(), null);
});

test("真实文件系统（系统临时目录）：独占创建、目录自动补、别人被拒、退出时删除", () => {
	const root = mkdtempSync(join(tmpdir(), "lifediary-db-lock-"));
	try {
		// 库放在还不存在的子目录里：锁模块要先把目录建出来。
		const dbPath = join(root, "nested", "agent.sqlite");
		const lockPath = `${dbPath}.lock`;
		const exitHooks: Array<() => void> = [];
		const lock = createSingleWriterLock({
			pid: process.pid,
			env: {},
			isAlive: () => false,
			onExit: (hook) => exitHooks.push(hook),
		});
		assert.deepEqual(lock.acquire(dbPath), { status: "acquired" });
		assert.equal(lock.heldLockPath(), lockPath);
		assert.equal(readFileSync(lockPath, "utf8"), `${process.pid}\n`, "格式对齐 .data/relay-identity.pid");
		assert.deepEqual(lock.acquire(dbPath), { status: "held" }, "同进程重开放行");
		assert.equal(exitHooks.length, 1);

		// 另一个「进程」（另一份实例）看到活着的持有者 → 拒绝，且不动锁文件。
		const challenger = createSingleWriterLock({
			pid: process.pid + 1,
			env: {},
			isAlive: (pid) => pid === process.pid,
			onExit: () => {},
		});
		assert.throws(
			() => challenger.acquire(dbPath),
			(error: unknown) =>
				messageOf(error).startsWith(STORAGE_LOCKED_PREFIX) && messageOf(error).includes(`pid ${process.pid}`),
		);
		assert.equal(existsSync(lockPath), true);
		assert.equal(readFileSync(lockPath, "utf8"), `${process.pid}\n`);

		exitHooks[0]!();
		assert.equal(existsSync(lockPath), false, "进程退出时释放");
		assert.equal(lock.heldLockPath(), null);
	} finally {
		rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
	}
});
