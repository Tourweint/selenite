import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ToolExecutionResult } from "@earendil-works/pi-durable";
import { contentText } from "@earendil-works/pi-ai";
import {
	READ_FILE_STATE_MAX_PATHS,
	applyReadFileState,
	readFileStateEnabled,
	readFileStateSizeForTest,
	resetReadFileStateForTest,
	unchangedStubText,
} from "@lifediary/agent/read-file-state.ts";

/**
 * 读文件状态（阶段 1.1 B）：同会话同 hash 命中、不同会话不命中、
 * 开关关闭时行为不变、只认整文件 read。每个用例一份临时文件，不碰真实工作区。
 */
const root = mkdtempSync(join(tmpdir(), "lifediary-read-state-"));
let seq = 0;

test.beforeEach(() => {
	resetReadFileStateForTest();
});

test.after(() => {
	resetReadFileStateForTest();
	rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
});

function fileWith(content: string): string {
	const path = join(root, `file-${++seq}.txt`);
	writeFileSync(path, content, "utf8");
	return path;
}

function readResult(text = "file body"): ToolExecutionResult {
	return { output: [{ type: "text", text }] };
}

function rendered(result: ToolExecutionResult): string {
	return contentText(result.output as Parameters<typeof contentText>[0]);
}

function apply(
	result: ToolExecutionResult,
	path: string,
	conversationId: number,
	extra: { args?: Record<string, unknown>; env?: NodeJS.ProcessEnv } = {},
) {
	return applyReadFileState(result, {
		conversationId,
		toolName: "read",
		arguments: { path, ...(extra.args ?? {}) },
		env: extra.env ?? {},
	});
}

test("同会话同 hash：第二次读换「未变」短桩，并保留首次读取时间", async () => {
	const path = fileWith("hello");
	const first = await apply(readResult("hello"), path, 7);
	assert.equal(first.hit, false);
	assert.equal(first.recorded, true);

	const second = await apply(readResult("hello"), path, 7);
	assert.equal(second.hit, true);
	assert.equal(second.recorded, false);
	const stub = rendered(second.result);
	assert.match(stub, /^【未变】/);
	assert.ok(stub.includes(path));
	assert.ok(stub.includes("没有改动，内容与上文一致"));
	assert.match(stub, /offset\/limit/);
});

test("不同会话不命中：状态按会话隔离", async () => {
	const path = fileWith("shared");
	await apply(readResult("shared"), path, 1);
	const other = await apply(readResult("shared"), path, 2);
	assert.equal(other.hit, false);
	assert.equal(other.recorded, true);
	assert.equal(readFileStateSizeForTest(1), 1);
	assert.equal(readFileStateSizeForTest(2), 1);
});

test("文件内容变了：不命中，并刷新记录", async () => {
	const path = fileWith("v1");
	await apply(readResult("v1"), path, 3);
	writeFileSync(path, "v2", "utf8");
	const changed = await apply(readResult("v2"), path, 3);
	assert.equal(changed.hit, false);
	assert.equal(changed.recorded, true);
	const again = await apply(readResult("v2"), path, 3);
	assert.equal(again.hit, true);
});

test("相对路径按会话 cwd 归一化，跨写法仍命中", async () => {
	const cwd = root;
	writeFileSync(join(cwd, "rel-file.txt"), "relative", "utf8");
	await applyReadFileState(readResult("relative"), {
		conversationId: 4,
		toolName: "read",
		arguments: { path: "rel-file.txt" },
		cwd,
		env: {},
	});
	// 用同一相对路径的另一种写法（带 `./`）再读同一文件
	const rel = `./rel-file.txt`;
	const second = await applyReadFileState(readResult("relative"), {
		conversationId: 4,
		toolName: "read",
		arguments: { path: rel },
		cwd,
		env: {},
	});
	assert.equal(second.hit, true);
	assert.equal(readFileStateSizeForTest(4), 1);
});

test("开关关闭：不记录、不命中", async () => {
	const path = fileWith("off");
	const env = { TOOL_READ_STATE: "off" };
	const first = await apply(readResult("off"), path, 5, { env });
	const second = await apply(readResult("off"), path, 5, { env });
	assert.equal(first.hit, false);
	assert.equal(first.recorded, false);
	assert.equal(second.hit, false);
	assert.equal(second.recorded, false);
	assert.equal(readFileStateSizeForTest(5), 0);

	assert.equal(readFileStateEnabled({ TOOL_READ_STATE: "OFF" }), false);
	assert.equal(readFileStateEnabled({ TOOL_READ_STATE: "0" }), false);
	assert.equal(readFileStateEnabled({}), true);
});

test("非 read / 失败 / 带 offset 或 limit 的读都不记录", async () => {
	const path = fileWith("partial");
	for (const toolName of ["bash", "grep", "write"]) {
		const outcome = await applyReadFileState(readResult("partial"), {
			conversationId: 6,
			toolName,
			arguments: { path },
			env: {},
		});
		assert.equal(outcome.recorded, false, `${toolName} 不该记录`);
	}
	const failed = await applyReadFileState({ output: [{ type: "text", text: "err" }], isError: true }, {
		conversationId: 6,
		toolName: "read",
		arguments: { path },
		env: {},
	});
	assert.equal(failed.recorded, false);
	for (const args of [{ offset: 1 }, { limit: 10 }]) {
		const outcome = await apply(readResult("partial"), path, 6, { args });
		assert.equal(outcome.recorded, false);
		assert.equal(outcome.hit, false);
	}
	assert.equal(readFileStateSizeForTest(6), 0);
});

test("不存在的文件不记录（读失败时不制造状态）", async () => {
	const outcome = await apply(readResult("body"), join(root, "missing.txt"), 8);
	assert.equal(outcome.recorded, false);
	assert.equal(outcome.hit, false);
	assert.equal(readFileStateSizeForTest(8), 0);
});

test("每会话 LRU 上限 512 个路径", async () => {
	const content = "same";
	for (let index = 0; index < READ_FILE_STATE_MAX_PATHS + 1; index += 1) {
		const path = join(root, `lru-${index}.txt`);
		writeFileSync(path, content, "utf8");
		await apply(readResult(content), path, 9);
	}
	assert.equal(readFileStateSizeForTest(9), READ_FILE_STATE_MAX_PATHS);
});

test("未变短桩文案固定形状", () => {
	const stub = unchangedStubText("a.txt", new Date("2026-12-06T01:02:03.000Z").getTime());
	assert.match(stub, /^【未变】a\.txt 自上次读取（\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}）没有改动，内容与上文一致。需要重看请带 offset\/limit。$/);
});
