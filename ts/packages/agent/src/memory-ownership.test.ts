import assert from "node:assert/strict";
import { test } from "node:test";
import {
	CHIEF_MEMORY_SCOPE,
	CHIEF_MEMORY_SCOPE_KEY,
	chiefMemoryPrivateEnabled,
	isChiefOwner,
	isSharedFact,
	MEMORY_TOPIC_SCOPES,
	memoryTopicScopesEnabled,
	readScopeKeysOf,
	routeChiefWrite,
} from "./memory-ownership.ts";

/**
 * 总管记忆拆分（2026-12-23）：归属规则是纯函数，不碰任何库。
 * 口径参照人的记忆：公共语义（明说 + 长期成立）进共享层，其余进总管私有。
 */

test("开关：默认开，false/0/off 关", () => {
	assert.equal(chiefMemoryPrivateEnabled({} as NodeJS.ProcessEnv), true);
	assert.equal(chiefMemoryPrivateEnabled({ CHIEF_MEMORY_PRIVATE: "" } as NodeJS.ProcessEnv), true);
	for (const value of ["false", "0", "off", "OFF", " False "]) {
		assert.equal(chiefMemoryPrivateEnabled({ CHIEF_MEMORY_PRIVATE: value } as NodeJS.ProcessEnv), false, value);
	}
	assert.equal(chiefMemoryPrivateEnabled({ CHIEF_MEMORY_PRIVATE: "true" } as NodeJS.ProcessEnv), true);
});

test("isChiefOwner：只认 partner:chief", () => {
	assert.equal(isChiefOwner(CHIEF_MEMORY_SCOPE), true);
	assert.equal(isChiefOwner({ type: "partner", id: "abc" }), false);
	assert.equal(isChiefOwner({ type: "global" }), false);
	assert.equal(isChiefOwner({ type: "session", id: "42" }), false);
	assert.equal(isChiefOwner(null), false);
	assert.equal(isChiefOwner(undefined), false);
	assert.equal(CHIEF_MEMORY_SCOPE_KEY, "partner:chief");
});

test("公共语义：明说 + 长期成立才算；episode / inferred / impression 不算", () => {
	// 抽取候选：看 veracity + kind
	assert.equal(isSharedFact({ kind: "fact", veracity: "stated", source: "extract:heuristic" }), true);
	assert.equal(isSharedFact({ kind: "entity", veracity: "stated", source: "extract:heuristic" }), true);
	assert.equal(isSharedFact({ kind: "preference", veracity: "stated", source: "extract:preference" }), true);
	assert.equal(isSharedFact({ kind: "experience", veracity: "stated", source: "extract:experience" }), true);
	assert.equal(isSharedFact({ kind: "contract", veracity: "stated", source: "extract:contract" }), true);
	assert.equal(isSharedFact({ kind: "episode", veracity: "stated", source: "extract:heuristic" }), false);
	assert.equal(isSharedFact({ kind: "intention", veracity: "stated", source: "extract:heuristic" }), false);
	assert.equal(isSharedFact({ kind: "impression", veracity: "inferred", source: "extract:impression" }), false);
	// 推断永远不进共享层
	assert.equal(isSharedFact({ kind: "fact", veracity: "inferred", source: "extract:heuristic" }), false);
	// 显式 remember / 教一句：用户明说，种类不设限
	assert.equal(isSharedFact({ kind: "episode", veracity: "stated", source: "user" }), true);
	assert.equal(isSharedFact({ kind: "intention", veracity: "stated", source: "taught" }), true);
});

test("routeChiefWrite：公共语义 → global，其余 → partner:chief", () => {
	assert.deepEqual(routeChiefWrite({ kind: "fact", veracity: "stated", source: "verified_answer" }), {
		type: "global",
	});
	assert.deepEqual(routeChiefWrite({ kind: "episode", veracity: "stated", source: "extract:heuristic" }), {
		type: "partner",
		id: "chief",
	});
	assert.deepEqual(routeChiefWrite({ kind: "fact", veracity: "inferred", source: "extract:heuristic" }), {
		type: "partner",
		id: "chief",
	});
});

test("读范围：真执事不加 session，总管加 session，null 回旧口径；主题范围默认带上", () => {
	assert.deepEqual(readScopeKeysOf({ type: "partner", id: "abc" }, 42, {}), [
		"global",
		"partner:abc",
		...MEMORY_TOPIC_SCOPES,
	]);
	assert.deepEqual(readScopeKeysOf(CHIEF_MEMORY_SCOPE, 42, {}), [
		"global",
		"partner:chief",
		"session:42",
		...MEMORY_TOPIC_SCOPES,
	]);
	assert.deepEqual(readScopeKeysOf(null, 42, {}), ["global", "session:42", ...MEMORY_TOPIC_SCOPES]);
});

test("主题范围开关：默认开，false/0/off 关（关掉逐字节回到旧口径）", () => {
	assert.equal(memoryTopicScopesEnabled({} as NodeJS.ProcessEnv), true);
	assert.equal(memoryTopicScopesEnabled({ MEMORY_TOPIC_SCOPES: "" } as NodeJS.ProcessEnv), true);
	for (const value of ["false", "0", "off", "OFF", " Off "]) {
		assert.equal(memoryTopicScopesEnabled({ MEMORY_TOPIC_SCOPES: value } as NodeJS.ProcessEnv), false, value);
	}
	assert.deepEqual(readScopeKeysOf({ type: "partner", id: "abc" }, 42, { MEMORY_TOPIC_SCOPES: "false" }), [
		"global",
		"partner:abc",
	]);
	assert.deepEqual(MEMORY_TOPIC_SCOPES, ["topic:local-env", "topic:unclassified-project"]);
});
