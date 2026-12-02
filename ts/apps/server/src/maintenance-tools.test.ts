import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { MemoryEngine, MemoryRecord, MemoryScope } from "@lifediary/memory";

/**
 * 维护类工具单测（2026-12-01，系统工具面扩展 §4）。
 *
 * 用假记忆引擎（只实现 getRecord / forget / supersede 三个桩）验 scope 校验与写路径：
 * - scope 内删除 / 取代成功；
 * - scope 外、不存在、byId 越界 / 自指一律 memory_not_found，且不触发写；
 * - context_compact 只测参数长度校验——压缩要真 Harness，这里不碰。
 *
 * 全程临时目录 + `MEMORY_ENABLED=false`：不起真 Harness、不碰真实 `.data/`。
 * 先钉环境再动态 import：agent 侧模块图在顶层会初始化若干单例。
 */

const root = mkdtempSync(join(tmpdir(), "lifediary-maintenance-tools-"));
process.env.MEMORY_ENABLED = "false";
process.env.MEMORY_DB_PATH = join(root, "memory.sqlite");
process.env.AGENT_DB_PATH = join(root, "agent.sqlite");
process.env.PARTNERS_DB_PATH = join(root, "partners.sqlite");
process.env.PROJECTS_DB_PATH = join(root, "projects.sqlite");
process.env.AGENT_CHAT_META_PATH = join(root, "chat-meta.json");

const { createMaintenanceTools } = await import("./maintenance-tools.ts");

test.after(() => {
	rmSync(root, { recursive: true, force: true });
});

/** 测试会话的可见范围：global + session:42。 */
const SESSION_SCOPE: MemoryScope = { type: "session", id: "42" };

function depsOf(memory: MemoryEngine | null) {
	return { memory, scopeOf: () => SESSION_SCOPE };
}

function memoryRecord(id: string, scope: string): MemoryRecord {
	return {
		id,
		kind: "fact",
		scope,
		content: `记忆正文 ${id}`,
		importance: 0.5,
		veracity: "stated",
		source: "user",
		createdAt: "2026-12-01T00:00:00.000Z",
		validUntil: null,
		supersededBy: null,
		recallCount: 0,
		lastRecalledAt: null,
	};
}

/** 假引擎：内存 Map + 两个写路径的调用记录。 */
function fakeMemory(records: MemoryRecord[]) {
	const rows = new Map(records.map((record) => [record.id, record]));
	const forgotten: string[] = [];
	const superseded: Array<{ id: string; byId: string | null }> = [];
	const engine = {
		getRecord: (id: string) => rows.get(id),
		forget: (id: string) => {
			forgotten.push(id);
			return rows.delete(id);
		},
		supersede: (id: string, byId: string | null = null) => {
			const record = rows.get(id);
			if (!record) return null;
			if (byId !== null && (byId === id || !rows.has(byId))) return null;
			superseded.push({ id, byId });
			return { ...record, supersededBy: byId ?? id };
		},
	};
	return { engine: engine as unknown as MemoryEngine, forgotten, superseded };
}

type MaintenanceTool = ReturnType<typeof createMaintenanceTools>[number];

function toolNamed(tools: MaintenanceTool[], name: string): MaintenanceTool {
	const tool = tools.find((item) => item.name === name);
	assert.ok(tool, `缺少工具 ${name}`);
	return tool;
}

async function runTool(
	tool: MaintenanceTool,
	args: Record<string, unknown>,
	conversationId = 42,
): Promise<{
	ok: boolean;
	data?: Record<string, unknown>;
	error?: { code?: string; message?: string; hint?: string };
}> {
	const result = await tool.execute(args as never, { conversationId } as never, {} as never);
	const text = (result.output ?? [])
		.map((item) => (item.type === "text" ? item.text : ""))
		.join("");
	return JSON.parse(text) as {
		ok: boolean;
		data?: Record<string, unknown>;
		error?: { code?: string; message?: string; hint?: string };
	};
}

test("memory_delete：global 条目在 scope 内，硬删并回 {id, deleted:true}", async () => {
	const fake = fakeMemory([memoryRecord("m-global", "global")]);
	const tool = toolNamed(createMaintenanceTools(depsOf(fake.engine)), "memory_delete");

	const result = await runTool(tool, { id: "m-global" });

	assert.equal(result.ok, true);
	assert.deepEqual(result.data, { id: "m-global", deleted: true });
	assert.deepEqual(fake.forgotten, ["m-global"]);
	assert.equal(fake.engine.getRecord("m-global"), undefined, "引擎里应已删掉");
});

test("memory_delete：当前会话 scope 内的条目同样允许删", async () => {
	const fake = fakeMemory([memoryRecord("m-session", "session:42")]);
	const tool = toolNamed(createMaintenanceTools(depsOf(fake.engine)), "memory_delete");

	const result = await runTool(tool, { id: "m-session" });

	assert.equal(result.ok, true);
	assert.deepEqual(result.data, { id: "m-session", deleted: true });
	assert.deepEqual(fake.forgotten, ["m-session"]);
});

test("memory_delete：scope 外 / 不存在的 id 一律 memory_not_found，且不触发删除", async () => {
	const fake = fakeMemory([memoryRecord("m-other", "session:99")]);
	const tool = toolNamed(createMaintenanceTools(depsOf(fake.engine)), "memory_delete");

	const outside = await runTool(tool, { id: "m-other" });
	assert.equal(outside.ok, false);
	assert.equal(outside.error?.code, "memory_not_found");

	const missing = await runTool(tool, { id: "m-missing" });
	assert.equal(missing.ok, false);
	assert.equal(missing.error?.code, "memory_not_found");

	assert.deepEqual(fake.forgotten, [], "越界 / 不存在都不该调 forget");
});

test("memory_supersede：合法 byId（同可见范围）标记过时并回 {id, byId}", async () => {
	const fake = fakeMemory([
		memoryRecord("m-old", "global"),
		memoryRecord("m-new", "session:42"),
	]);
	const tool = toolNamed(createMaintenanceTools(depsOf(fake.engine)), "memory_supersede");

	const result = await runTool(tool, { id: "m-old", byId: "m-new" });

	assert.equal(result.ok, true);
	assert.deepEqual(result.data, { id: "m-old", byId: "m-new" });
	assert.deepEqual(fake.superseded, [{ id: "m-old", byId: "m-new" }]);
});

test("memory_supersede：省略 byId = 只下线，回 byId null", async () => {
	const fake = fakeMemory([memoryRecord("m-old", "global")]);
	const tool = toolNamed(createMaintenanceTools(depsOf(fake.engine)), "memory_supersede");

	const result = await runTool(tool, { id: "m-old" });

	assert.equal(result.ok, true);
	assert.deepEqual(result.data, { id: "m-old", byId: null });
	assert.deepEqual(fake.superseded, [{ id: "m-old", byId: null }]);
});

test("memory_supersede：byId 越界 / 不存在 / 自指都拒绝，且不写", async () => {
	const fake = fakeMemory([
		memoryRecord("m-old", "global"),
		memoryRecord("m-other", "session:99"),
	]);
	const tool = toolNamed(createMaintenanceTools(depsOf(fake.engine)), "memory_supersede");

	const outside = await runTool(tool, { id: "m-old", byId: "m-other" });
	assert.equal(outside.ok, false);
	assert.equal(outside.error?.code, "memory_not_found");

	const missing = await runTool(tool, { id: "m-old", byId: "m-missing" });
	assert.equal(missing.ok, false);
	assert.equal(missing.error?.code, "memory_not_found");

	const self = await runTool(tool, { id: "m-old", byId: "m-old" });
	assert.equal(self.ok, false);
	assert.equal(self.error?.code, "memory_not_found");

	assert.deepEqual(fake.superseded, [], "三类非法 byId 都不该调 supersede");
});

test("memory_delete / memory_supersede：主 id 越界时同样不写", async () => {
	const fake = fakeMemory([memoryRecord("m-other", "session:99")]);
	const tools = createMaintenanceTools(depsOf(fake.engine));

	for (const name of ["memory_delete", "memory_supersede"]) {
		const result = await runTool(toolNamed(tools, name), { id: "m-other" });
		assert.equal(result.ok, false, name);
		assert.equal(result.error?.code, "memory_not_found", name);
	}
	assert.deepEqual(fake.forgotten, []);
	assert.deepEqual(fake.superseded, []);
});

test("记忆引擎未启用：两个记忆工具都明确报 memory_disabled", async () => {
	const tools = createMaintenanceTools(depsOf(null));
	for (const name of ["memory_delete", "memory_supersede"]) {
		const result = await runTool(toolNamed(tools, name), { id: "m-any" });
		assert.equal(result.ok, false, name);
		assert.equal(result.error?.code, "memory_disabled", name);
	}
});

test("context_compact：instructions 超过 2000 字 → bad_request（不触发 Harness）", async () => {
	const tool = toolNamed(createMaintenanceTools(depsOf(null)), "context_compact");

	const result = await runTool(tool, { instructions: "字".repeat(2_001) });

	assert.equal(result.ok, false);
	assert.equal(result.error?.code, "bad_request");
	assert.match(result.error?.message ?? "", /2000/);
});
