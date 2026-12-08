import assert from "node:assert/strict";
import { after, test } from "node:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * 归档模块（2026-11-12）服务端数据层单测。
 *
 * 覆盖：
 *   1. chat-meta 旧键 `hidden` → 新键 `archived` / `archivedAt` 的读兼容与写迁移；
 *   2. 归档 / 单条恢复 / 全部恢复（含重复归档更新时间、unarchive 幂等）；
 *   3. 项目连带归档的纯过滤（只认 projectId，跳过 task- / partner-，缺映射跳过）；
 *   4. 回滚开关 `PROJECT_ARCHIVE_CHATS`；
 *   5. 项目归档端点的响应形状（`archivedChats` / restore 不恢复会话），开关关闭时不拉 durable。
 *
 * 没覆盖：`listChats` / `listArchivedChats` 的 durable 读路径（要真起 harness），
 * 由 batch C 的 http 探针做真服务覆盖；这里只钉数据层与纯函数。
 */

const root = mkdtempSync(join(tmpdir(), "lifediary-archive-"));
const metaPath = join(root, "chat-meta.json");
// CHAT_META_PATH 在 session.ts 模块加载时读取，所以必须先设 env 再动态 import。
process.env.AGENT_CHAT_META_PATH = metaPath;
// 本文件不测连带归档的真 durable 路径；默认关掉，避免端点测试意外拉起 harness。
process.env.PROJECT_ARCHIVE_CHATS = "false";
const { installRealAgentDelegationPort } = await import("./agent-delegation-port.test-support.ts");
installRealAgentDelegationPort();
const session = await import("@lifediary/agent/agent/session.ts");

after(() => {
	rmSync(root, { recursive: true, force: true });
});

function writeMeta(value: unknown): void {
	writeFileSync(metaPath, JSON.stringify(value, null, 2), "utf8");
}

function readMeta(): Record<string, unknown> {
	return JSON.parse(readFileSync(metaPath, "utf8")) as Record<string, unknown>;
}

test("chat-meta：旧键 hidden 能读；首次写入落 archived / archivedAt 且不再写 hidden", () => {
	writeMeta({
		titles: { "legacy-1": "旧标题" },
		hidden: ["legacy-1", "legacy-2"],
		pins: ["legacy-2"],
	});

	assert.deepEqual(session.chatMetaSummary(), { archived: 2 }, "旧 hidden 应被读成归档");

	session.unarchiveChat("legacy-1");
	const meta = readMeta();
	assert.deepEqual(meta.archived, ["legacy-2"], "恢复只移除目标 id");
	assert.deepEqual(meta.archivedAt, {}, "旧数据没有归档时间");
	assert.equal("hidden" in meta, false, "写入新键后不能再回写旧键");
	assert.deepEqual(meta.titles, { "legacy-1": "旧标题" }, "标题不丢");
	assert.deepEqual(meta.pins, ["legacy-2"], "置顶不丢");
});

test("archive / unarchive / restore：重复归档更新时间、unarchive 幂等、全部恢复计数", () => {
	writeMeta({});

	session.archiveChat("chat-a", 100);
	session.archiveChat("chat-b", 200);
	let meta = readMeta();
	assert.deepEqual(meta.archived, ["chat-a", "chat-b"]);
	assert.deepEqual(meta.archivedAt, { "chat-a": 100, "chat-b": 200 });
	assert.deepEqual(session.chatMetaSummary(), { archived: 2 });

	session.archiveChat("chat-a", 300);
	meta = readMeta();
	assert.deepEqual(meta.archived, ["chat-a", "chat-b"], "重复归档不产生重复条目");
	assert.equal((meta.archivedAt as Record<string, number>)["chat-a"], 300, "重复归档更新时间");

	session.unarchiveChat("chat-a");
	session.unarchiveChat("chat-a");
	meta = readMeta();
	assert.deepEqual(meta.archived, ["chat-b"]);
	assert.deepEqual(meta.archivedAt, { "chat-b": 200 });

	assert.equal(session.restoreArchivedChats(), 1);
	meta = readMeta();
	assert.deepEqual(meta.archived, []);
	assert.deepEqual(meta.archivedAt, {});
	assert.deepEqual(session.chatMetaSummary(), { archived: 0 });
	assert.equal(session.restoreArchivedChats(), 0, "没有归档时全部恢复返回 0");

	// 兼容别名（旧调用方仍可用）
	assert.equal(session.hideChat, session.archiveChat);
	assert.equal(session.restoreChats, session.restoreArchivedChats);
});

test("chat-meta：文件不存在按空处理", () => {
	rmSync(metaPath, { force: true });
	assert.deepEqual(session.chatMetaSummary(), { archived: 0 });
	session.archiveChat("only-one", 1);
	assert.deepEqual(session.chatMetaSummary(), { archived: 1 });
});

test("归档清单映射：按 chat-meta 顺序反查，不经过活跃清单的 limit 截断", () => {
	// 300 条归档（远超 listChats 常见 limit）：纯映射必须全部保留；旧数据没有 archivedAt
	// 也照样能反查到（archivedAt 的回退在 listArchivedChats 里做）。
	const archivedIds = Array.from({ length: 300 }, (_, index) => `chat-${index}`);
	const chatsByExternal = Object.fromEntries(
		archivedIds.map((id, index) => [id, index + 1]),
	);
	const pairs = session.archivedChatPairs(archivedIds, chatsByExternal);
	assert.equal(pairs.length, 300, "不能按活跃清单截断");
	assert.equal(pairs[0]?.conversationId, "chat-0", "保持 chat-meta 的归档顺序");
	assert.equal(pairs[299]?.conversationId, "chat-299");
	assert.deepEqual(session.archivedChatPairs(["missing", "chat-1"], { "chat-1": 7 }), [
		{ conversationId: "chat-1", internalId: 7 },
	]);
});

test("项目连带归档的纯过滤：只认 projectId，跳过 task- / partner-，缺映射跳过", () => {
	const chatProjects = {
		"10": "project-1",
		"11": "project-1",
		"12": "project-1", // task- 前缀
		"13": "project-2", // 别的项目
		"14": "project-1", // partner- 前缀
		"15": "project-1", // 没有 external 映射
	};
	const chatsByExternal = {
		"chat-a": 10,
		"chat-b": 11,
		"task-T1": 12,
		"chat-c": 13,
		"partner-x": 14,
	};

	assert.deepEqual(
		session.projectChatExternalIds(chatProjects, chatsByExternal, "project-1"),
		["chat-a", "chat-b"],
	);
	assert.deepEqual(session.projectChatExternalIds(chatProjects, chatsByExternal, "project-2"), [
		"chat-c",
	]);
	assert.deepEqual(session.projectChatExternalIds({}, {}, "project-1"), [], "没有归属映射不猜");
	assert.deepEqual(
		session.projectChatExternalIds({ "99": "project-1" }, {}, "project-1"),
		[],
		"没有对外 id 的残留内部 id 跳过",
	);
});

test("回滚开关 PROJECT_ARCHIVE_CHATS：缺省开，只有 false 关", async () => {
	const { projectArchiveChatsEnabled } = await import("@lifediary/agent/projects.ts");
	const saved = process.env.PROJECT_ARCHIVE_CHATS;
	try {
		delete process.env.PROJECT_ARCHIVE_CHATS;
		assert.equal(projectArchiveChatsEnabled(), true, "缺省开");
		for (const value of ["true", "1", ""]) {
			process.env.PROJECT_ARCHIVE_CHATS = value;
			assert.equal(projectArchiveChatsEnabled(), true, value);
		}
		for (const value of ["false", "FALSE", " false "]) {
			process.env.PROJECT_ARCHIVE_CHATS = value;
			assert.equal(projectArchiveChatsEnabled(), false, value);
		}
	} finally {
		if (saved === undefined) delete process.env.PROJECT_ARCHIVE_CHATS;
		else process.env.PROJECT_ARCHIVE_CHATS = saved;
	}
});

test("项目归档端点：/archive 主入口与 /remove 别名带 archivedChats，restore 不动会话", async () => {
	const projects = await import("@lifediary/agent/projects.ts");
	const { Hono } = await import("hono");
	const savedDb = process.env.PROJECTS_DB_PATH;
	const savedFlag = process.env.PROJECT_ARCHIVE_CHATS;
	process.env.PROJECTS_DB_PATH = join(root, "projects.sqlite");
	// 端点测试不拉 durable：开关关掉时归档只改登记位，archivedChats 必须是 0。
	process.env.PROJECT_ARCHIVE_CHATS = "false";
	const workspace = join(root, "ws");
	let store: InstanceType<typeof projects.ProjectsStore> | null = null;
	try {
		mkdirSync(workspace, { recursive: true });
		store = projects.projectsStore();
		store.setWorkspace(workspace);
		const proposal = store.proposeProject("归档项目", "demo");
		const project = store.confirmProposal(proposal.id);

		const app = new Hono();
		projects.mountProjects(app);

		const archived = await app.request(`/api/v1/projects/${project.id}/archive`, {
			method: "POST",
		});
		assert.equal(archived.status, 200);
		const archivedBody = (await archived.json()) as {
			ok: boolean;
			project: { archived: boolean };
			archivedChats: number;
		};
		assert.equal(archivedBody.ok, true);
		assert.equal(archivedBody.project.archived, true);
		assert.equal(archivedBody.archivedChats, 0, "开关关时不连带归档");

		const removed = await app.request(`/api/v1/projects/${project.id}/remove`, {
			method: "POST",
		});
		const removedBody = (await removed.json()) as {
			ok: boolean;
			archivedChats: number;
		};
		assert.equal(removedBody.ok, true, "/remove 是 /archive 的兼容别名");
		assert.equal(removedBody.archivedChats, 0);

		const restored = await app.request(`/api/v1/projects/${project.id}/restore`, {
			method: "POST",
		});
		const restoredBody = (await restored.json()) as {
			ok: boolean;
			project: { archived: boolean };
			archivedChats?: number;
		};
		assert.equal(restoredBody.ok, true);
		assert.equal(restoredBody.project.archived, false);
		assert.equal("archivedChats" in restoredBody, false, "恢复只回项目登记，不碰会话");
	} finally {
		store?.close();
		if (savedDb === undefined) delete process.env.PROJECTS_DB_PATH;
		else process.env.PROJECTS_DB_PATH = savedDb;
		if (savedFlag === undefined) delete process.env.PROJECT_ARCHIVE_CHATS;
		else process.env.PROJECT_ARCHIVE_CHATS = savedFlag;
	}
});

test("项目删除端点：只删登记 + 连带解除执事挂载（2026-11-15 界面恢复入口）", async () => {
	const projects = await import("@lifediary/agent/projects.ts");
	const { partnersStore } = await import("@lifediary/agent/partner-rows.ts");
	const { Hono } = await import("hono");
	const savedDb = process.env.PROJECTS_DB_PATH;
	const savedPartners = process.env.PARTNERS_DB_PATH;
	const savedChancellor = process.env.CHANCELLOR_WORK_ROOT;
	// 三个落点全部钉进本文件的临时目录：项目登记、执事库、 chancellor 守卫的库
	// （conn() 会建 <workRoot>../data/chancellor.db，不钉就会写进仓库 cwd）。
	process.env.PROJECTS_DB_PATH = join(root, "projects-delete.sqlite");
	process.env.PARTNERS_DB_PATH = join(root, "partners-delete.sqlite");
	process.env.CHANCELLOR_WORK_ROOT = join(root, "chancellor-runs");
	const workspace = join(root, "ws-delete");
	let store: InstanceType<typeof projects.ProjectsStore> | null = null;
	try {
		// 上一条端点测试把单例关了：先重置，让本次按上面的临时库重开
		projects.resetProjectsStoreForTest();
		mkdirSync(workspace, { recursive: true });
		store = projects.projectsStore();
		store.setWorkspace(workspace);
		const proposal = store.proposeProject("删除登记项目", "demo-delete");
		const project = store.confirmProposal(proposal.id);

		// 一个执事挂着这个项目，另一个挂着别的：只清指向它的
		const partner = partnersStore().create("挂着项目的执事");
		partnersStore().setProjectIds(partner.id, [project.id]);
		const bystander = partnersStore().create("不相干的执事");
		partnersStore().setProjectIds(bystander.id, ["00000000-0000-4000-8000-0000000000aa"]);

		const app = new Hono();
		projects.mountProjects(app);

		const removed = await app.request(`/api/v1/projects/${project.id}`, { method: "DELETE" });
		assert.equal(removed.status, 200);
		const removedBody = (await removed.json()) as {
			ok: boolean;
			id: string;
			detachedPartners: number;
		};
		assert.equal(removedBody.ok, true);
		assert.equal(removedBody.id, project.id);
		assert.equal(removedBody.detachedPartners, 1, "只解除指向这个项目的挂载");
		assert.deepEqual(partnersStore().get(partner.id)?.projectIds, [], "挂载已清");
		assert.deepEqual(
			partnersStore().get(bystander.id)?.projectIds,
			["00000000-0000-4000-8000-0000000000aa"],
			"别人的挂载不动",
		);
		assert.equal(store.findProject(project.id), null, "登记行已删");
		assert.equal(projects.projectsStore().listProjects().length, 0);

		const again = await app.request(`/api/v1/projects/${project.id}`, { method: "DELETE" });
		assert.equal(again.status, 404, "再删一次 → not_found");
	} finally {
		// store 就是 projectsStore() 单例本身：reset 统一负责 close + 清 null（不要两次 close）
		projects.resetProjectsStoreForTest();
		// partnersStore 是模块级单例：句柄不关，Windows 上 rmSync 会 EPERM
		partnersStore().close();
		if (savedDb === undefined) delete process.env.PROJECTS_DB_PATH;
		else process.env.PROJECTS_DB_PATH = savedDb;
		if (savedPartners === undefined) delete process.env.PARTNERS_DB_PATH;
		else process.env.PARTNERS_DB_PATH = savedPartners;
		if (savedChancellor === undefined) delete process.env.CHANCELLOR_WORK_ROOT;
		else process.env.CHANCELLOR_WORK_ROOT = savedChancellor;
	}
});

test("归档项目：check-path 只读核对 + PATCH 改路径 200（真 HTTP）", async () => {
	const projects = await import("@lifediary/agent/projects.ts");
	const { Hono } = await import("hono");
	const savedDb = process.env.PROJECTS_DB_PATH;
	const savedCheck = process.env.PROJECT_RELOCATE_CHECK;
	process.env.PROJECTS_DB_PATH = join(root, "projects-relocate.sqlite");
	const workspace = join(root, "ws-relocate");
	const mainDir = join(root, "relocate-main");
	const movedDir = join(root, "relocate-moved");
	let store: InstanceType<typeof projects.ProjectsStore> | null = null;
	try {
		// 上一条端点测试把单例关了：先重置，让本次按上面的临时库重开
		projects.resetProjectsStoreForTest();
		for (const dir of [workspace, mainDir, movedDir]) mkdirSync(dir, { recursive: true });
		store = projects.projectsStore();
		store.setWorkspace(workspace);
		const project = store.confirmProposal(store.proposeProject("归档改路径", mainDir).id);
		store.setArchived(project.id, true);
		const rootId = project.roots[0].id;

		const app = new Hono();
		projects.mountProjects(app);
		const checkPath = (path: unknown): Response | Promise<Response> =>
			app.request(`/api/v1/projects/${project.id}/roots/${rootId}/check-path`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ path }),
			});

		// 归档项目也能核对：登记 vcs=none → no_git_record（不假装验证过）
		const checked = await checkPath(movedDir);
		assert.equal(checked.status, 200);
		const checkBody = (await checked.json()) as {
			ok: boolean;
			check: { verdict: string; recorded: { vcs: string }; blocked: unknown };
		};
		assert.equal(checkBody.ok, true);
		assert.equal(checkBody.check.verdict, "no_git_record");
		assert.equal(checkBody.check.recorded.vcs, "none");
		assert.equal(checkBody.check.blocked, null);

		// body 形状不对 → 400
		assert.equal((await checkPath(undefined)).status, 400);
		assert.equal((await checkPath("   ")).status, 400);

		// 归档项目 PATCH 改路径 → 200，归档位不变，路径变新值
		const patched = await app.request(`/api/v1/projects/${project.id}/roots/${rootId}`, {
			method: "PATCH",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ path: movedDir }),
		});
		assert.equal(patched.status, 200);
		const patchedBody = (await patched.json()) as {
			ok: boolean;
			project: { archived: boolean; roots: { id: string; path: string }[] };
		};
		assert.equal(patchedBody.ok, true);
		assert.equal(patchedBody.project.archived, true);
		assert.equal(
			patchedBody.project.roots.find((item) => item.id === rootId)?.path,
			realpathSync(movedDir),
		);

		// 改完之后同一文件夹 → same_path
		const again = (await (await checkPath(movedDir)).json()) as { check: { verdict: string } };
		assert.equal(again.check.verdict, "same_path");

		// 回滚开关：端点 404，PATCH 不受影响（上面已按旧行为改过）
		process.env.PROJECT_RELOCATE_CHECK = "false";
		const disabled = await checkPath(movedDir);
		assert.equal(disabled.status, 404);
		assert.equal(((await disabled.json()) as { error: string }).error, "relocate_check_disabled");
	} finally {
		projects.resetProjectsStoreForTest();
		if (savedDb === undefined) delete process.env.PROJECTS_DB_PATH;
		else process.env.PROJECTS_DB_PATH = savedDb;
		if (savedCheck === undefined) delete process.env.PROJECT_RELOCATE_CHECK;
		else process.env.PROJECT_RELOCATE_CHECK = savedCheck;
	}
});
