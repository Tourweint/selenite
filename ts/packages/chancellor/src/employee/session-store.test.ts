import assert from "node:assert/strict";
import { test } from "node:test";
import { sessionStoreHint, sessionStoreOwnedBy } from "./session-store.ts";

/**
 * `session.json` 的 store 推断（2026-12-12 切片 B 铺路）：
 * 显式 store 优先；缺省按 runtime；unknown store 不回退；两者都没有 = legacy。
 */

test("显式 store 优先：host / pool / main 都认，不看 runtime", () => {
	assert.deepEqual(sessionStoreHint({ store: "host", runtime: "pool" }), {
		kind: "store",
		store: "host",
	});
	assert.deepEqual(sessionStoreHint({ store: "pool", runtime: "host" }), {
		kind: "store",
		store: "pool",
	});
	assert.deepEqual(sessionStoreHint({ store: "main", runtime: "host" }), {
		kind: "store",
		store: "main",
	});
});

test("缺 store 按 runtime 推断", () => {
	assert.deepEqual(sessionStoreHint({ runtime: "host" }), { kind: "store", store: "host" });
	assert.deepEqual(sessionStoreHint({ runtime: "pool" }), { kind: "store", store: "pool" });
});

test("显式未知 store = foreign：不回退 runtime，也不按旧路径", () => {
	assert.deepEqual(sessionStoreHint({ store: "other", runtime: "host" }), {
		kind: "foreign",
		store: "other",
	});
	assert.equal(sessionStoreOwnedBy({ store: "other" }, "host", { legacy: true }), false);
	assert.equal(sessionStoreOwnedBy({ store: "other" }, "pool", { legacy: true }), false);
});

test("main 是已知 store，但 host / pool 读取方都不认领", () => {
	assert.equal(sessionStoreOwnedBy({ store: "main" }, "host", { legacy: true }), false);
	assert.equal(sessionStoreOwnedBy({ store: "main" }, "pool", { legacy: true }), false);
});

test("两者都没有 = legacy：默认不认领，读取方显式 legacy:true 才按旧路径认领", () => {
	assert.deepEqual(sessionStoreHint({}), { kind: "legacy" });
	assert.equal(sessionStoreOwnedBy({}, "host"), false);
	assert.equal(sessionStoreOwnedBy({}, "host", { legacy: true }), true);
	assert.equal(sessionStoreOwnedBy({}, "pool", { legacy: true }), true);
});

test("他库不认领：store / runtime 推断成 pool 的，host 读取方不认", () => {
	assert.equal(sessionStoreOwnedBy({ store: "pool" }, "host", { legacy: true }), false);
	assert.equal(sessionStoreOwnedBy({ runtime: "pool" }, "host", { legacy: true }), false);
	assert.equal(sessionStoreOwnedBy({ store: "host" }, "pool", { legacy: true }), false);
});
