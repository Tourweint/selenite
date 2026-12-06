import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setMinisterDispatchAuthority } from "@lifediary/agent/partner-manage.ts";
import { PartnersStore } from "@lifediary/agent/partner-store.ts";

/**
 * 执事派发权开关单测（2026-11-06，方案：设计方案/2026-11-06-执事派发权开关*.md）。
 *
 * 覆盖：默认关、开/关切换、无 domain 拒切、重启持久。
 * 2026-12-05 撤分管：ministerDispatchAllowed / ministerDispatchMasterEnabled 已删除，
 * 对应「闸门纯函数」用例随之移除；落库层与工具/端点共用的 setMinisterDispatchAuthority 保留。
 */

function tempStore() {
	const root = mkdtempSync(join(tmpdir(), "lifediary-dispatch-"));
	const db = join(root, "partners.sqlite");
	const homes = join(root, "homes");
	const store = new PartnersStore(db, homes);
	return {
		store,
		root,
		db,
		homes,
		cleanup: () => {
			store.close();
			rmSync(root, { recursive: true, force: true });
		},
	};
}

test("新建执事派发权默认关；普通执事也是 false", () => {
	const ctx = tempStore();
	try {
		const minister = ctx.store.create("小明", { domain: "frontend" });
		assert.equal(minister.dispatchAuthority, false);
		const plain = ctx.store.create("普通人");
		assert.equal(plain.dispatchAuthority, false);
	} finally {
		ctx.cleanup();
	}
});

test("setDispatchAuthority 开/关往返，get 读回一致", () => {
	const ctx = tempStore();
	try {
		const minister = ctx.store.create("小明", { domain: "frontend" });
		assert.equal(ctx.store.setDispatchAuthority(minister.id, true)?.dispatchAuthority, true);
		assert.equal(ctx.store.get(minister.id)?.dispatchAuthority, true);
		assert.equal(ctx.store.setDispatchAuthority(minister.id, false)?.dispatchAuthority, false);
		assert.equal(ctx.store.get(minister.id)?.dispatchAuthority, false);
	} finally {
		ctx.cleanup();
	}
});

test("setDispatchAuthority 不存在的 id 返回 null", () => {
	const ctx = tempStore();
	try {
		assert.equal(ctx.store.setDispatchAuthority("no-such-id", true), null);
	} finally {
		ctx.cleanup();
	}
});

test("开关状态重启后持久（关库重开）", () => {
	const ctx = tempStore();
	try {
		const minister = ctx.store.create("小明", { domain: "frontend" });
		ctx.store.setDispatchAuthority(minister.id, true);
		ctx.store.close();
		const reopened = new PartnersStore(ctx.db, ctx.homes);
		assert.equal(reopened.get(minister.id)?.dispatchAuthority, true);
		reopened.close();
		ctx.cleanup = () => rmSync(ctx.root, { recursive: true, force: true });
	} finally {
		ctx.cleanup();
	}
});

test("setMinisterDispatchAuthority：执事可切、普通执事拒、查无拒", () => {
	const ctx = tempStore();
	try {
		const minister = ctx.store.create("小明", { domain: "frontend" });
		const plain = ctx.store.create("普通人");
		assert.equal(setMinisterDispatchAuthority(minister.id, true, { store: ctx.store, workRoot: "" }).ok, true);
		assert.equal(ctx.store.get(minister.id)?.dispatchAuthority, true);
		const plainResult = setMinisterDispatchAuthority(plain.id, true, { store: ctx.store, workRoot: "" });
		assert.equal(plainResult.ok, false);
		if (!plainResult.ok) assert.match(plainResult.error, /domain/);
		assert.equal(
			setMinisterDispatchAuthority("no-such-id", true, { store: ctx.store, workRoot: "" }).ok,
			false,
		);
	} finally {
		ctx.cleanup();
	}
});
