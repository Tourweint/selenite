import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

/**
 * 坏记忆库 fail-open（2026-12-07 补测）。
 *
 * `assist.ts` 的 memoryEngine 是模块级单例：初始化失败只 warn 一次并以无记忆运行。
 * 这里用一份不是 SQLite 的文件占住 MEMORY_DB_PATH，确认真实装配路径不会让导入/对话崩，
 * 且 recallContext / memory_recall provider 都降级为空。
 */

const root = mkdtempSync(join(tmpdir(), "lifediary-memory-bad-db-"));
const dbPath = join(root, "memory.db");
process.env.AGENT_DB_PATH = join(root, "agent.sqlite");
process.env.PARTNERS_DB_PATH = join(root, "partners.sqlite");
process.env.PARTNER_HOMES_ROOT = join(root, "homes");
process.env.PROJECTS_DB_PATH = join(root, "projects.sqlite");
process.env.AGENT_FLAGS_PATH = join(root, "agent-flags.json");
process.env.AGENT_SKILLS_DIR = join(root, "skills");
process.env.MEMORY_DB_PATH = dbPath;
process.env.MEMORY_ENABLED = "true";
process.env.MEMORY_EXTRACT = "off";
process.env.CHANCELLOR_ENABLED = "false";
process.env.COMPANIONS_ENABLED = "false";

after(() => {
	try {
		rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
	} catch {
		/* Windows 上 SQLite 句柄可能还握着临时目录，交给系统清理 */
	}
});

test("坏 DB：记忆引擎初始化失败不崩，召回与注入降级为空", async () => {
	// 不是 SQLite 文件：构造 / 建表阶段就会抛错，属于"坏库"而不是"空库"。
	writeFileSync(dbPath, "this is not a sqlite database\n");

	// 非字面量 query：同一测试进程里拿一份新的 assist 模块实例（其余依赖仍复用）。
	const tag = "corrupt-memory-db";
	const { memoryEngine, memoryRecallProvider, recallContext } = await import(
		`@lifediary/agent/agent/assist.ts?${tag}`
	);
	assert.equal(memoryEngine, null, "初始化失败应按无记忆运行，而不是把模块导入打崩");
	assert.equal(recallContext(1, "深夜 写代码"), "", "召回失败降级为空串");
	assert.equal(
		memoryRecallProvider({ conversationId: 1, userText: "深夜 写代码" }),
		undefined,
		"provider 不注 memory_recall",
	);
});
