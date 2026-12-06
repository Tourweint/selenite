import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemoryStore, MemoryEngine, type MemoryKind, type MemoryRecord } from "@lifediary/memory";
import { pruneSessionMemory } from "./memory-prune.ts";

/**
 * 会话记忆封顶修剪的服务端装配（2026-12-07 补测）。
 *
 * memory 包的 selftest 已覆盖 pruneOldest 的删旧 / 保偏好 / 保引用 / global 拒绝；
 * 这里只钉服务端这一层容易漏的边界：`MEMORY_SESSION_CAP` 的 env 读法、
 * `session:` / `partner:` 之外（尤其 project / global）一条不动、坏值等于关。
 */

const at = (index: number): string => new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString();

function seed(store: InMemoryStore, scope: string, count: number, prefix: string): string[] {
	const ids: string[] = [];
	for (let index = 0; index < count; index += 1) {
		const record: MemoryRecord = {
			id: `${prefix}-${index}`,
			kind: "fact" as MemoryKind,
			scope,
			content: `${prefix} 第 ${index} 条`,
			importance: 0.5,
			veracity: "stated",
			source: "test",
			createdAt: at(index),
			validUntil: null,
			supersededBy: null,
			recallCount: 0,
			lastRecalledAt: null,
		};
		store.put(record);
		ids.push(record.id);
	}
	return ids;
}

function withCap<T>(value: string | undefined, run: () => T): T {
	const saved = process.env.MEMORY_SESSION_CAP;
	try {
		if (value === undefined) delete process.env.MEMORY_SESSION_CAP;
		else process.env.MEMORY_SESSION_CAP = value;
		return run();
	} finally {
		if (saved === undefined) delete process.env.MEMORY_SESSION_CAP;
		else process.env.MEMORY_SESSION_CAP = saved;
	}
}

test("MEMORY_SESSION_CAP：正数只剪 session / partner，project / global 一条不动", () => {
	const store = new InMemoryStore();
	const session = seed(store, "session:probe", 6, "session");
	seed(store, "partner:probe", 5, "partner");
	seed(store, "project:probe", 4, "project");
	seed(store, "global", 3, "global");
	const engine = new MemoryEngine({ store });

	const removed = withCap("2", () => pruneSessionMemory(engine));

	assert.equal(removed, 7, "6→2 删 4 条，5→2 删 3 条，合计 7");
	assert.equal(store.countByScope("session:probe"), 2);
	assert.equal(store.countByScope("partner:probe"), 2);
	assert.equal(store.get(session[0]!), undefined, "最旧的会话记忆先删");
	assert.equal(store.get(session[3]!), undefined, "第 4 条也被删（封顶 2）");
	assert.ok(store.get(session[4]!), "倒数第二条保留");
	assert.ok(store.get(session[5]!), "最新一条保留");
	assert.equal(store.countByScope("project:probe"), 4, "项目记忆不是会话沉淀，不参与修剪");
	assert.equal(store.countByScope("global"), 3, "global 永不自动修剪");

	// 缺省 200：数据量远低于上限时不该动任何东西。
	const before = store.count();
	assert.equal(withCap(undefined, () => pruneSessionMemory(engine)), 0, "缺省 200 = 不触发");
	assert.equal(store.count(), before);
});

test("MEMORY_SESSION_CAP：0 / 负数 / 非法值 = 关；null engine / 空库不炸", () => {
	const store = new InMemoryStore();
	seed(store, "session:probe", 5, "session");
	const engine = new MemoryEngine({ store });
	const before = store.count();

	for (const value of ["0", "-5", "abc", "", "1e999"]) {
		assert.equal(withCap(value, () => pruneSessionMemory(engine)), 0, `cap=${JSON.stringify(value)} 应关闭`);
		assert.equal(store.count(), before, `cap=${JSON.stringify(value)} 不该删任何记录`);
	}

	assert.equal(withCap("1", () => pruneSessionMemory(null)), 0, "没有引擎时静默返回 0");
	assert.equal(withCap("1", () => pruneSessionMemory(new MemoryEngine({ store: new InMemoryStore() }))), 0, "空库返回 0");
});
