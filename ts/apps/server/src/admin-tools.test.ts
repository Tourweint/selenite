/**
 * 控制类工具单测（2026-12-01，admin-tools）
 *
 * 只测不依赖模型、不碰仓库真实 .data 的分支：临时 AGENT_CHAT_META_PATH / PROJECTS_DB_PATH /
 * 临时工作区与临时后台任务目录，直接调工具 execute。
 * 不真起 Harness、不跑模型；提醒类只覆盖动手前的参数校验（取提醒本身需要 Harness）。
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const root = mkdtempSync(join(tmpdir(), "lifediary-admin-tools-"));

// 先落 env 再 import 被测模块：session-meta 的 CHAT_META_PATH、agent/shared 的 DB_PATH
// 都是模块加载时捕获的常量。
process.env.AGENT_CHAT_META_PATH = join(root, "chat-meta.json");
process.env.PROJECTS_DB_PATH = join(root, "projects.sqlite");
process.env.AGENT_FLAGS_PATH = join(root, "agent-flags.json");
process.env.AGENT_BG_JOBS_DIR = join(root, "bg-jobs");
process.env.AGENT_DB_PATH = join(root, "agent.sqlite");
process.env.CHANCELLOR_WORK_ROOT = join(root, "runs");
process.env.REMINDER_RUNS_STATE_PATH = join(root, "reminder-runs.json");
// 不读仓库里的 .data/providers.json；没有 LLM 配置 → 归档判忙的 openChat 快速失败，
// archiveChatGuarded 按空闲处理，不会打开任何持久库。
process.env.PROVIDERS_CONFIG = "false";
delete process.env.LLM_API_KEY;

type AdminTool = Awaited<ReturnType<typeof toolByName>>;

async function toolByName(name: string) {
	const { createAdminTools } = await import("./admin-tools.ts");
	const found = createAdminTools().find((entry) => entry.name === name);
	assert.ok(found, `应注册工具 ${name}`);
	return found;
}

interface ParsedToolResult {
	ok: boolean;
	data?: Record<string, any>;
	error?: { code: string; message: string; hint?: string };
}

async function run(tool: AdminTool, args: Record<string, unknown>): Promise<ParsedToolResult> {
	const result = await tool.execute(args as never, { conversationId: 1 } as never, {} as never);
	const text = (result.output ?? [])
		.map((item) => (item.type === "text" ? item.text : ""))
		.join("");
	return JSON.parse(text) as ParsedToolResult;
}

function readChatMetaFile(): {
	titles: Record<string, string>;
	archived: string[];
	archivedAt: Record<string, number>;
} {
	return JSON.parse(readFileSync(process.env.AGENT_CHAT_META_PATH as string, "utf8")) as {
		titles: Record<string, string>;
		archived: string[];
		archivedAt: Record<string, number>;
	};
}

after(async () => {
	const { resetProjectsStoreForTest } = await import("@lifediary/agent/projects.ts");
	resetProjectsStoreForTest();
	rmSync(root, { recursive: true, force: true });
});

test("createAdminTools：七个控制类工具按固定顺序注册", async () => {
	const { createAdminTools } = await import("./admin-tools.ts");
	assert.deepEqual(
		createAdminTools().map((entry) => entry.name),
		[
			"session_update",
			"task_control",
			"reminder_update",
			"reminder_delete",
			"reminder_run_now",
			"bgjob_kill",
			"project_update",
		],
	);
});

test("session_update：rename / archive / unarchive 落到 chat-meta 并能读回", async () => {
	const tool = await toolByName("session_update");
	const conversationId = "admin-tools-chat-1";

	const renamed = await run(tool, {
		conversationId,
		action: "rename",
		title: "  周会记录  ",
	});
	assert.equal(renamed.ok, true);
	assert.equal(renamed.data?.title, "周会记录");
	assert.equal(readChatMetaFile().titles[conversationId], "周会记录");

	const archived = await run(tool, { conversationId, action: "archive" });
	assert.equal(archived.ok, true);
	const afterArchive = readChatMetaFile();
	assert.ok(afterArchive.archived.includes(conversationId));
	assert.equal(typeof afterArchive.archivedAt[conversationId], "number");

	const restored = await run(tool, { conversationId, action: "unarchive" });
	assert.equal(restored.ok, true);
	const afterRestore = readChatMetaFile();
	assert.ok(!afterRestore.archived.includes(conversationId));
	assert.equal(afterRestore.archivedAt[conversationId], undefined);
});

test("session_update：空 title / 超长 title / 未知 action 都是 bad_request", async () => {
	const tool = await toolByName("session_update");
	const conversationId = "admin-tools-chat-2";
	const before = readChatMetaFile();

	for (const args of [
		{ conversationId, action: "rename", title: "   " },
		{ conversationId, action: "rename", title: "长".repeat(81) },
		{ conversationId, action: "delete" },
		{ conversationId: "", action: "rename", title: "有效名字" },
	]) {
		const out = await run(tool, args);
		assert.equal(out.ok, false);
		assert.equal(out.error?.code, "bad_request");
	}
	// 失败的调用不该写 meta
	assert.deepEqual(readChatMetaFile(), before);
});

test("project_update：rename / archive / unarchive / add_root 走登记表", async () => {
	const { projectsStore } = await import("@lifediary/agent/projects.ts");
	const store = projectsStore();
	const workspaceDir = join(root, "workspace");
	const projectDir = join(workspaceDir, "demo");
	const extraDir = join(workspaceDir, "extra");
	mkdirSync(projectDir, { recursive: true });
	mkdirSync(extraDir, { recursive: true });
	store.setWorkspace(workspaceDir);
	const proposal = store.proposeProject("演示项目", projectDir);
	const project = store.confirmProposal(proposal.id);

	const tool = await toolByName("project_update");

	const renamed = await run(tool, {
		projectId: project.id,
		action: "rename",
		name: "改名后的项目",
	});
	assert.equal(renamed.ok, true);
	assert.equal(renamed.data?.project?.name, "改名后的项目");
	assert.equal(
		store.listProjects().find((entry) => entry.id === project.id)?.name,
		"改名后的项目",
	);

	const archived = await run(tool, { projectId: project.id, action: "archive" });
	assert.equal(archived.ok, true);
	assert.equal(
		store.listProjects().some((entry) => entry.id === project.id),
		false,
		"归档后不出现在活跃清单",
	);
	assert.equal(
		store.listProjects(true).find((entry) => entry.id === project.id)?.archived,
		true,
	);

	const unarchived = await run(tool, { projectId: project.id, action: "unarchive" });
	assert.equal(unarchived.ok, true);
	assert.ok(store.listProjects().some((entry) => entry.id === project.id));

	const added = await run(tool, {
		projectId: project.id,
		action: "add_root",
		path: extraDir,
		label: "附件目录",
	});
	assert.equal(added.ok, true);
	const roots = store.listProjects(true).find((entry) => entry.id === project.id)?.roots ?? [];
	assert.equal(roots.length, 2);
	assert.ok(
		roots.some(
			(root) => root.label === "附件目录" && root.path === realpathSync(extraDir),
		),
	);

	// 主文件夹不能直接移除（store 的既有护栏原样透出）
	const primary = roots.find((root) => root.role === "primary");
	const removed = await run(tool, {
		projectId: project.id,
		action: "remove_root",
		rootId: primary?.id,
	});
	assert.equal(removed.ok, false);
	assert.equal(removed.error?.code, "root_is_primary");
});

test("project_update：不存在的目录 / 未知 action 返回 err，不登记", async () => {
	const { projectsStore } = await import("@lifediary/agent/projects.ts");
	const store = projectsStore();
	const project = store.listProjects(true)[0];
	assert.ok(project, "前置用例应已建出项目");
	const before = store.listProjects(true).find((entry) => entry.id === project.id)?.roots.length;

	const tool = await toolByName("project_update");
	const missing = await run(tool, {
		projectId: project.id,
		action: "add_root",
		path: join(root, "not-exist-dir"),
	});
	assert.equal(missing.ok, false);
	assert.equal(missing.error?.code, "bad_path");

	for (const args of [
		{ projectId: project.id, action: "delete" },
		{ projectId: "", action: "archive" },
		{ projectId: project.id, action: "rename", name: "   " },
		{ projectId: project.id, action: "remove_root" },
	]) {
		const out = await run(tool, args);
		assert.equal(out.ok, false);
		assert.equal(out.error?.code, "bad_request");
	}

	assert.equal(
		store.listProjects(true).find((entry) => entry.id === project.id)?.roots.length,
		before,
		"失败调用不该改登记",
	);
});

test("task_control / reminder_* / bgjob_kill：动手前的参数校验", async () => {
	const taskControl = await toolByName("task_control");
	for (const args of [
		{ ticketId: "", action: "cancel" },
		{ ticketId: "t-1", action: "delete" },
		{ ticketId: "t-1", action: "say" },
		{ ticketId: "t-1", action: "say", text: "  " },
		{ ticketId: "t-1", action: "say", text: "字".repeat(4_001) },
	]) {
		const out = await run(taskControl, args);
		assert.equal(out.ok, false);
		assert.equal(out.error?.code, "bad_request");
	}

	const reminderUpdate = await toolByName("reminder_update");
	for (const args of [
		{ taskId: 0 },
		{ taskId: -1 },
		{ taskId: "abc" },
		{ taskId: 1.5 },
		{ taskId: 1, at: 0 },
		{ taskId: 1, repeat: "hourly" },
		{ taskId: 1, visibility: "public" },
	]) {
		const out = await run(reminderUpdate, args);
		assert.equal(out.ok, false);
		assert.equal(out.error?.code, "bad_request");
	}

	const reminderDelete = await toolByName("reminder_delete");
	for (const taskId of [0, "abc", undefined]) {
		const out = await run(reminderDelete, { taskId });
		assert.equal(out.ok, false);
		assert.equal(out.error?.code, "bad_request");
	}

	const reminderRunNow = await toolByName("reminder_run_now");
	for (const taskId of [0, "abc", -5]) {
		const out = await run(reminderRunNow, { taskId });
		assert.equal(out.ok, false);
		assert.equal(out.error?.code, "bad_request");
	}

	const bgjobKill = await toolByName("bgjob_kill");
	const empty = await run(bgjobKill, { id: "  " });
	assert.equal(empty.ok, false);
	assert.equal(empty.error?.code, "bad_request");
	// 临时后台目录里没有这个 id：如实回找不到，不是假装杀了
	const missing = await run(bgjobKill, { id: "bg-missing-1" });
	assert.equal(missing.ok, false);
	assert.equal(missing.error?.code, "bgjob_not_found");
});
