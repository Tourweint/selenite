import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import { Hono } from "hono";
import { GROUP_MEMBER_MAX, GROUP_MEMBER_MIN, PARTNER_AVATAR_PREFIX } from "@lifediary/shared";
import { mountGroups } from "./group-api.ts";
import { partnersStore } from "./partner-rows.ts";
import { PartnersStore } from "./partner-store.ts";

/**
 * 群头像 / 群附件服务端（2026-12-07 群聊头像与附件方案）：
 * 头像 PATCH 语义与原子性、开关投影、存储补列幂等与坏 JSON 容错。
 * 存储用临时目录；HTTP 走 Hono 直调，不起真端口。
 */

const VALID_PNG =
	"data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

const root = mkdtempSync(join(tmpdir(), "lifediary-group-api-"));
process.env.PARTNERS_DB_PATH = join(root, "partners.sqlite");
process.env.PARTNER_HOMES_ROOT = join(root, "homes");
process.env.AGENT_FLAGS_PATH = join(root, "agent-flags.json");

after(() => {
	try {
		partnersStore().close();
	} catch {
		/* 没建过就没什么可关的 */
	}
	rmSync(root, { recursive: true, force: true });
});

function appWithGroups(): Hono {
	const app = new Hono();
	mountGroups(app);
	return app;
}

async function jsonOf<T>(response: Response): Promise<T> {
	return (await response.json()) as T;
}

function seedGroup(): string {
	// 通过 HTTP 建群不接 member 名字，直接落库后再走端点。
	const store = new PartnersStore(
		process.env.PARTNERS_DB_PATH,
		process.env.PARTNER_HOMES_ROOT,
	);
	try {
		const first = store.create("阅读助手");
		const second = store.create("记账助手");
		const group = store.createGroup({
			name: "书房小事",
			memberIds: [first.id, second.id],
			responderKind: "member",
			responderPartnerId: first.id,
		});
		return group.id;
	} finally {
		store.close();
	}
}

test("PATCH 加成员：到上限成功，第 21 位被拒（上限来自 shared）", async () => {
	const app = appWithGroups();
	const groupId = seedGroup();
	const store = partnersStore();
	const existing = store.getGroup(groupId)!;
	assert.equal(existing.members.length, GROUP_MEMBER_MIN, "seedGroup 起点是下界人数");
	// 造到上界所需的其余执事（名字不重复）：seedGroup 已建 2 位，再建 MAX-2 位。
	const extra = Array.from({ length: GROUP_MEMBER_MAX - GROUP_MEMBER_MIN }, (_, index) =>
		store.create(`加群执事${index + 1}`),
	);
	const allIds = [...existing.members.map((member) => member.partnerId), ...extra.map((partner) => partner.id)];
	const overflow = store.create("第21位执事").id;
	const patch = (addMemberIds: string[]) =>
		app.request(`/api/v1/groups/${groupId}`, {
			method: "PATCH",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ addMemberIds }),
		});

	const toMax = await patch(allIds.slice(GROUP_MEMBER_MIN));
	assert.equal(toMax.status, 200, "加到上界应成功");
	const maxBody = await jsonOf<{ group: { members: unknown[] } }>(toMax);
	assert.equal(maxBody.group.members.length, GROUP_MEMBER_MAX);

	const rejected = await patch([overflow]);
	assert.equal(rejected.status, 400);
	const body = await jsonOf<{ error: string; message: string }>(rejected);
	assert.equal(body.error, "bad_request");
	assert.match(body.message, new RegExp(`成员要 ${GROUP_MEMBER_MIN}–${GROUP_MEMBER_MAX} 名执事`));
	const after = await jsonOf<{ group: { members: unknown[] } }>(
		await app.request(`/api/v1/groups/${groupId}`),
	);
	assert.equal(after.group.members.length, GROUP_MEMBER_MAX, "被拒的第 21 位没落库");
});

test("群头像：省略不改 / null 清除 / 合法 PNG 设置，GET 与 PATCH 都带 avatar", async () => {
	const app = appWithGroups();
	const groupId = seedGroup();

	const initial = await jsonOf<{ group: { avatar?: string | null } }>(
		await app.request(`/api/v1/groups/${groupId}`),
	);
	assert.equal(initial.group.avatar, null, "老群默认 null = 成员头像拼合");

	const set = await app.request(`/api/v1/groups/${groupId}`, {
		method: "PATCH",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ avatar: VALID_PNG, name: "书房小事2" }),
	});
	assert.equal(set.status, 200);
	const setBody = await jsonOf<{ group: { name: string; avatar?: string | null } }>(set);
	assert.equal(setBody.group.name, "书房小事2");
	assert.equal(setBody.group.avatar, VALID_PNG);

	const read = await jsonOf<{ group: { avatar?: string | null } }>(
		await app.request(`/api/v1/groups/${groupId}`),
	);
	assert.equal(read.group.avatar, VALID_PNG, "设置后 GET 回读一致");

	const omitted = await app.request(`/api/v1/groups/${groupId}`, {
		method: "PATCH",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ notice: "只改公告" }),
	});
	const omittedBody = await jsonOf<{ group: { avatar?: string | null } }>(omitted);
	assert.equal(omittedBody.group.avatar, VALID_PNG, "省略 avatar = 不改");

	const cleared = await app.request(`/api/v1/groups/${groupId}`, {
		method: "PATCH",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ avatar: null }),
	});
	const clearedBody = await jsonOf<{ group: { avatar?: string | null } }>(cleared);
	assert.equal(clearedBody.group.avatar, null, "null = 恢复成员拼合");
});

test("群头像：非法 PNG 400，且同一请求里的 name 也不落库（先校验后写）", async () => {
	const app = appWithGroups();
	const groupId = seedGroup();
	const before = await jsonOf<{ group: { name: string } }>(
		await app.request(`/api/v1/groups/${groupId}`),
	);

	const response = await app.request(`/api/v1/groups/${groupId}`, {
		method: "PATCH",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ name: "不该保存的名字", avatar: `${PARTNER_AVATAR_PREFIX}AAAA` }),
	});
	assert.equal(response.status, 400);
	const body = await jsonOf<{ error: string }>(response);
	assert.equal(body.error, "bad_request");

	const afterBody = await jsonOf<{ group: { name: string; avatar?: string | null } }>(
		await app.request(`/api/v1/groups/${groupId}`),
	);
	assert.equal(afterBody.group.name, before.group.name, "avatar 非法时 name 不落库");
	assert.equal(afterBody.group.avatar, null);

	const jpeg = await app.request(`/api/v1/groups/${groupId}`, {
		method: "PATCH",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ avatar: "data:image/jpeg;base64,/9j/4AAQ" }),
	});
	assert.equal(jpeg.status, 400);
});

test("群头像开关：缺省开；GROUP_AVATAR_ENABLED=false 时不投影、PATCH 400、库里值保留", async () => {
	const app = appWithGroups();
	const groupId = seedGroup();
	const on = await app.request(`/api/v1/groups/${groupId}`, {
		method: "PATCH",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ avatar: VALID_PNG }),
	});
	assert.equal(on.status, 200);

	process.env.GROUP_AVATAR_ENABLED = "false";
	try {
		const read = await app.request(`/api/v1/groups/${groupId}`);
		const body = await jsonOf<{ group: Record<string, unknown> }>(read);
		assert.equal("avatar" in body.group, false, "关开关时投影不输出 avatar");

		const patch = await app.request(`/api/v1/groups/${groupId}`, {
			method: "PATCH",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ avatar: null }),
		});
		assert.equal(patch.status, 400);
		const patchBody = await jsonOf<{ message: string }>(patch);
		assert.match(patchBody.message, /GROUP_AVATAR_ENABLED=false/);
	} finally {
		delete process.env.GROUP_AVATAR_ENABLED;
	}

	const restored = await jsonOf<{ group: { avatar?: string | null } }>(
		await app.request(`/api/v1/groups/${groupId}`),
	);
	assert.equal(restored.group.avatar, VALID_PNG, "重新打开开关后库里的值恢复");
});

test("群附件：空 text + 空附件 / 5 图 / 9 文件 / 坏路径 / 开关关 → 400", async () => {
	const app = appWithGroups();
	const groupId = seedGroup();
	const post = (payload: unknown) =>
		app.request(`/api/v1/groups/${groupId}/chat`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(payload),
		});

	const empty = await post({ text: "   " });
	assert.equal(empty.status, 400);
	assert.equal((await jsonOf<{ message: string }>(empty)).message, "需要 text 或附件");

	const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
	const fiveImages = await post({
		attachments: Array.from({ length: 5 }, () => ({ type: "image", mimeType: "image/png", data: png })),
	});
	assert.equal(fiveImages.status, 400);
	assert.match((await jsonOf<{ message: string }>(fiveImages)).message, /最多 4 张/);

	const nineFiles = await post({
		attachments: Array.from({ length: 9 }, (_, index) => ({
			type: "file",
			// 用真实存在的文件，确保先撞到「9 个文件」上限而不是路径不存在
			path: process.execPath,
			name: `${index}.txt`,
		})),
	});
	assert.equal(nineFiles.status, 400);
	assert.match((await jsonOf<{ message: string }>(nineFiles)).message, /最多 8 个文件/);

	const badPath = await post({
		attachments: [{ type: "file", path: "relative/a.txt", name: "a.txt" }],
	});
	assert.equal(badPath.status, 400);
	assert.match((await jsonOf<{ message: string }>(badPath)).message, /绝对路径/);

	process.env.GROUP_ATTACHMENTS_ENABLED = "false";
	try {
		const off = await post({
			text: "看看",
			attachments: [{ type: "image", mimeType: "image/png", data: png }],
		});
		assert.equal(off.status, 400);
		assert.match((await jsonOf<{ message: string }>(off)).message, /GROUP_ATTACHMENTS_ENABLED=false/);
	} finally {
		delete process.env.GROUP_ATTACHMENTS_ENABLED;
	}
});

test("群附件开关关：时间线回读不投影 attachments，重开恢复", async () => {
	const app = appWithGroups();
	const groupId = seedGroup();
	const store = partnersStore();
	store.appendGroupMessage({
		groupId,
		kind: "message",
		authorKind: "user",
		authorId: null,
		authorName: "主人",
		content: "",
		attachments: [
			{ type: "image", mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==" },
		],
		roundId: "round-attachments",
	});

	const on = await jsonOf<{ messages: Array<{ attachments?: unknown[] }> }>(
		await app.request(`/api/v1/groups/${groupId}/messages`),
	);
	assert.equal(on.messages.at(-1)?.attachments?.length, 1);

	process.env.GROUP_ATTACHMENTS_ENABLED = "false";
	try {
		const off = await jsonOf<{ messages: Array<{ attachments?: unknown[] }> }>(
			await app.request(`/api/v1/groups/${groupId}/messages`),
		);
		assert.equal(off.messages.at(-1)?.attachments, undefined, "关开关时回读不投影附件");
	} finally {
		delete process.env.GROUP_ATTACHMENTS_ENABLED;
	}

	const restored = await jsonOf<{ messages: Array<{ attachments?: unknown[] }> }>(
		await app.request(`/api/v1/groups/${groupId}/messages`),
	);
	assert.equal(restored.messages.at(-1)?.attachments?.length, 1, "重开开关后库里的附件恢复");
});

test("存储补列：旧库自动加 avatar / attachments，坏 JSON 读成无附件，重复打开幂等", () => {
	const oldRoot = mkdtempSync(join(tmpdir(), "lifediary-group-old-"));
	const dbPath = join(oldRoot, "partners.sqlite");
	const homes = join(oldRoot, "homes");
	try {
		const raw = new DatabaseSync(dbPath);
		raw.exec(`
			CREATE TABLE groups (
				id TEXT PRIMARY KEY,
				name TEXT NOT NULL,
				notice TEXT NOT NULL DEFAULT '',
				responder_kind TEXT NOT NULL DEFAULT 'member',
				responder_partner_id TEXT,
				created_at TEXT NOT NULL,
				updated_at TEXT NOT NULL
			);
			CREATE TABLE group_members (
				group_id TEXT NOT NULL,
				partner_id TEXT NOT NULL,
				position INTEGER NOT NULL,
				joined_at TEXT NOT NULL,
				PRIMARY KEY (group_id, partner_id)
			);
			CREATE TABLE group_messages (
				id TEXT PRIMARY KEY,
				group_id TEXT NOT NULL,
				seq INTEGER NOT NULL,
				kind TEXT NOT NULL,
				author_kind TEXT NOT NULL,
				author_id TEXT,
				author_name TEXT NOT NULL,
				content TEXT NOT NULL,
				at TEXT NOT NULL,
				round_id TEXT
			);
		`);
		const now = new Date().toISOString();
		raw.prepare(
			"INSERT INTO groups (id, name, notice, responder_kind, responder_partner_id, created_at, updated_at) VALUES (?, ?, '', 'member', NULL, ?, ?)",
		).run("old-group", "旧群", now, now);
		raw.prepare(
			"INSERT INTO group_messages (id, group_id, seq, kind, author_kind, author_id, author_name, content, at, round_id) VALUES (?, ?, 1, 'message', 'user', NULL, '主人', '旧消息', ?, NULL)",
		).run("old-message", "old-group", now);
		raw.close();

		const first = new PartnersStore(dbPath, homes);
		try {
			const group = first.getGroup("old-group");
			assert.ok(group);
			assert.equal(group?.avatar, null, "旧行 avatar 读 null");
			const messages = first.listGroupMessages("old-group");
			assert.equal(messages[0]?.content, "旧消息");
			assert.equal(messages[0]?.attachments, undefined, "旧行附件读无");
			assert.equal(first.updateGroup("old-group", { avatar: VALID_PNG })?.avatar, VALID_PNG);

			// 附件正常往返
			first.appendGroupMessage({
				groupId: "old-group",
				kind: "message",
				authorKind: "user",
				authorId: null,
				authorName: "主人",
				content: "",
				attachments: [{ type: "image", mimeType: "image/png", data: "AAAA" }],
				roundId: "round-1",
			});
			assert.equal(first.listGroupMessages("old-group").at(-1)?.attachments?.length, 1);
		} finally {
			first.close();
		}

		// 坏 JSON / 非数组 / 坏项：读侧容错，不抛
		const rawAgain = new DatabaseSync(dbPath);
		rawAgain
			.prepare("UPDATE group_messages SET attachments = ? WHERE id = ?")
			.run("不是 JSON", "old-message");
		rawAgain.prepare(
			"INSERT INTO group_messages (id, group_id, seq, kind, author_kind, author_id, author_name, content, attachments, at, round_id) VALUES (?, ?, 2, 'message', 'user', NULL, '主人', '坏项', ?, ?, NULL)",
		).run(
			"bad-item",
			"old-group",
			JSON.stringify([{ type: "image", mimeType: "image/png", data: "AAAA" }, { type: "bogus" }, null]),
			now,
		);
		rawAgain.close();

		const reopened = new PartnersStore(dbPath, homes);
		try {
			const messages = reopened.listGroupMessages("old-group");
			const old = messages.find((message) => message.id === "old-message");
			assert.equal(old?.attachments, undefined, "坏 JSON 读成无附件");
			const badItem = messages.find((message) => message.id === "bad-item");
			assert.equal(badItem?.attachments?.length, 1, "坏项跳过、好项保留");

			const schemaReader = new DatabaseSync(dbPath);
			try {
				const groupColumns = schemaReader.prepare("PRAGMA table_info(groups)").all() as Array<{
					name?: unknown;
				}>;
				assert.equal(
					groupColumns.filter((column) => column.name === "avatar").length,
					1,
					"重复打开不重复补列",
				);
				const messageColumns = schemaReader
					.prepare("PRAGMA table_info(group_messages)")
					.all() as Array<{ name?: unknown }>;
				assert.equal(
					messageColumns.filter((column) => column.name === "attachments").length,
					1,
					"重复打开不重复补列",
				);
			} finally {
				schemaReader.close();
			}
		} finally {
			reopened.close();
		}
	} finally {
		rmSync(oldRoot, { recursive: true, force: true });
	}
});
