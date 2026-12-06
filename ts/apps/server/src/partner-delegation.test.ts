import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { DOMAIN_PATTERN } from "@lifediary/chancellor/manager/registry";
import type {
	ChancellorEvent,
	ChancellorRequest,
	TicketResult,
} from "@lifediary/chancellor";
import { startDelegation } from "./delegation-start-delegation.ts";
import { delegationSoulSeed } from "@lifediary/agent/partner-api.ts";
import { PartnersStore } from "@lifediary/agent/partner-store.ts";

function tempRoot(): { db: string; homes: string; cleanup: () => void } {
	const root = mkdtempSync(join(tmpdir(), "lifediary-d2-"));
	return {
		db: join(root, "partners.sqlite"),
		homes: join(root, "homes"),
		cleanup: () => rmSync(root, { recursive: true, force: true }),
	};
}

test("domain 校验：与 chancellor DOMAIN_PATTERN 同口径（小写 ASCII）", () => {
	for (const good of ["finance", "desktop-shell", "a1", "a-b-c"]) {
		assert.equal(DOMAIN_PATTERN.test(good), true, `${good} 应合法`);
	}
	for (const bad of ["前端", "UPPER", "-bad", "bad-", "a_b", "a b", ""]) {
		assert.equal(DOMAIN_PATTERN.test(bad), false, `${bad} 应非法`);
	}
});

test("执事：create 带 domain → 反查命中；普通执事无 domain；旧领域查不到", () => {
	const { db, homes, cleanup } = tempRoot();
	const store = new PartnersStore(db, homes);
	try {
		const plain = store.create("小澈");
		const hand = store.create("阿岚", {
			domain: "desktop-shell",
			soulSeed: delegationSoulSeed("阿岚", "desktop-shell"),
		});
		assert.equal(plain.domain, null, "普通执事 domain 为 null（行为不变）");
		assert.equal(hand.domain, "desktop-shell");
		assert.match(store.readSoulFromHome(hand.id) ?? "", /你是阿岚，desktop-shell 领域的负责人/);
		assert.equal(store.partnerIdByDomain("desktop-shell"), hand.id);
		assert.equal(store.partnerIdByDomain("never-existed"), null, "旧领域查不到（兼容）");

		const link = store.findSessionLink(hand.id, "delegation", "desktop-shell");
		assert.ok(link, "delegation 链接已登记");
		assert.equal(link.role, "delegation");
		assert.equal(link.routeKey, "desktop-shell");
		assert.equal(store.partnerIdOfSession(0), null, "占位 session_id=0 不能被当成真实会话");
	} finally {
		store.close();
		cleanup();
	}
});

test("旧库补列：partners 表缺 domain 时自动 ALTER TABLE，老行按 null 读", () => {
	const { db, homes, cleanup } = tempRoot();
	const legacy = new DatabaseSync(db);
	legacy.exec(
		"CREATE TABLE partners (id TEXT PRIMARY KEY, name TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active', current_version INTEGER, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)",
	);
	legacy.exec(
		"INSERT INTO partners (id, name, status, current_version, created_at, updated_at) VALUES ('old-1', '老执事', 'active', NULL, '2026-01-01', '2026-01-01')",
	);
	legacy.close();

	const store = new PartnersStore(db, homes);
	try {
		const old = store.get("old-1");
		assert.ok(old);
		assert.equal(old.domain, null, "老行补不上信息，按 null 读");
		const fresh = store.create("新执事", { domain: "finance", soulSeed: "一句话 SOUL。" });
		assert.equal(fresh.domain, "finance");
		assert.equal(store.partnerIdByDomain("finance"), fresh.id);
	} finally {
		store.close();
		cleanup();
	}
});

test("startDelegation：domain 只作标签透传，不再带 managerIdentity", async () => {
	const finish: Promise<TicketResult> = Promise.resolve({
		ticketId: "T-1",
		status: "done",
		line: "ok",
		tasks: [],
	});
	let seen: ChancellorRequest | undefined;
	const runtime = {
		run: (request: ChancellorRequest, options: { onEvent?: (e: ChancellorEvent) => void }) => {
			seen = request;
			options.onEvent?.({ type: "ticket", ticketId: "T-1", message: "已受理" });
			return finish;
		},
		emit: () => undefined,
		autoReport: false,
	};

	const hit = startDelegation(
		{ conversationId: 1, domain: "finance", requirement: "做账" },
		runtime,
	);
	assert.equal(hit.ticketId, "T-1");
	assert.equal(seen?.domain, "finance", "domain 仍随票落盘");
	const raw = (seen ?? {}) as Record<string, unknown>;
	assert.equal("managerIdentity" in raw, false, "分管已撤：不再注入领域负责人身份");
	assert.equal("managers" in raw, false);
	await hit.outcome;

	const noDomain = startDelegation(
		{ conversationId: 4, domain: "", requirement: "直派 worker" },
		runtime,
	);
	assert.equal(seen?.domain, undefined);
	await noDomain.outcome;
});
