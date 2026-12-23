import assert from "node:assert/strict";
import { test } from "node:test";
import { POOL_TOOL_NAMES, workerToolAllowed } from "./work-task-profile.ts";
import { WORKER_TOOL_NAMES } from "./worker-tools-source.ts";

/**
 * 池工具名单（2026-12-08 P2-A）：`reply` 必须进白名单，且与 canonical 四件同源、
 * 不重复。这里是定义层与执行层（`apps/server` 的 POOL_ALLOWED_TOOLS）共同读取的唯一一份。
 */

test("POOL_TOOL_NAMES：canonical 四件 + write_plan + escalate + reply", () => {
	assert.deepEqual([...POOL_TOOL_NAMES], [
		...WORKER_TOOL_NAMES,
		"write_plan",
		"escalate",
		"reply",
	]);
	assert.ok(POOL_TOOL_NAMES.includes("reply"), "缺 reply（2026-12-08 P2-A）");
});

test("POOL_TOOL_NAMES 没有重复项（定义层和执行层是同一个 Set 来源）", () => {
	assert.equal(new Set(POOL_TOOL_NAMES).size, POOL_TOOL_NAMES.length);
});

/**
 * 按单工具集过滤（2026-12-11 AgentProfile 一期 B）：只减不加，协议三件恒开。
 * 纯函数测试，直接喂全局勾选 / 模板子集。
 */

const four = [...WORKER_TOOL_NAMES];
const protocol = ["write_plan", "escalate", "reply"];

test("没有 profile：旧行为 = 全局四件 + 协议三件", () => {
	assert.deepEqual(
		POOL_TOOL_NAMES.filter((name) => workerToolAllowed(name, null, undefined)),
		[...four, ...protocol],
	);
	assert.deepEqual(
		POOL_TOOL_NAMES.filter((name) => workerToolAllowed(name, ["read"], undefined)),
		["read", ...protocol],
		"全局取消名单仍然生效",
	);
});

test("profile 子集：只注册选中的能力，协议三件恒开", () => {
	assert.deepEqual(
		POOL_TOOL_NAMES.filter((name) => workerToolAllowed(name, null, ["read", "reply"])),
		["read", ...protocol],
	);
	assert.deepEqual(
		POOL_TOOL_NAMES.filter((name) => workerToolAllowed(name, null, [])),
		protocol,
		"空 tools = 只有协议三件",
	);
});

test("只减不加：全局关掉的工具，profile 写回来也不生效", () => {
	assert.deepEqual(
		POOL_TOOL_NAMES.filter((name) =>
			workerToolAllowed(name, ["read"], ["read", "write", "edit", "bash"]),
		),
		["read", ...protocol],
	);
});

test("profile 工具集不能授予白名单外的名字", () => {
	assert.equal(workerToolAllowed("delegate", null, ["delegate"]), false);
	assert.equal(workerToolAllowed("delegate_batch", null, ["delegate_batch"]), false);
	assert.equal(workerToolAllowed("unknown", null, ["unknown"]), false);
});

/**
 * 扩容收窄（2026-12-22 设计 §三）：扩展工具（ls/glob/grep/skill/web_search）必须在
 * 本票注册集合里才放行；MCP 工具只认本票 mcpTools 集合；协议三件恒开。纯函数直喂。
 */

test("扩展工具：只在注册集合里放行，仍受全局 / profile 交集约束", () => {
	// 注册了 ls，但全局没勾 ls → 不放行；勾了才放行。
	assert.equal(
		workerToolAllowed("ls", null, undefined, { extended: ["ls"] }),
		true,
	);
	assert.equal(
		workerToolAllowed("ls", ["read"], undefined, { extended: ["ls"] }),
		false,
		"全局没勾 ls 不放行",
	);
	assert.equal(
		workerToolAllowed("ls", null, ["read"], { extended: ["ls"] }),
		false,
		"profile 没写 ls 不放行",
	);
	// 没在注册集合里：即使全局 / profile 都写了也不放行。
	assert.equal(
		workerToolAllowed("glob", null, ["glob"], { extended: ["ls"] }),
		false,
	);
});

test("MCP 工具：只放行本票注册集合里的 mcp__<server>__<tool>；白名单空 = 一个都不给", () => {
	const mcp = "mcp__filesystem__read_file";
	assert.equal(workerToolAllowed(mcp, null, undefined, { mcpTools: [mcp] }), true);
	assert.equal(workerToolAllowed(mcp, null, undefined, { mcpTools: [] }), false);
	// MCP 走独立 server 白名单，不走全局勾选 / profile 精确集合收窄。
	assert.equal(
		workerToolAllowed(mcp, ["read"], ["read"], { mcpTools: [mcp] }),
		true,
	);
	assert.equal(workerToolAllowed("mcp__other__tool", null, undefined, { mcpTools: [mcp] }), false);
});

test("profile 精确集合：[\"read\",\"skill\",\"reply\"] 只留这几件 + 协议三件", () => {
	const profileTools = ["read", "skill", "reply"];
	const registry = [...four, ...protocol, "ls", "glob", "grep", "skill", "web_search"];
	const allowed = new Set(
		registry.filter((name) =>
			workerToolAllowed(name, null, profileTools, { extended: registry, mcpTools: [] }),
		),
	);
	assert.deepEqual([...allowed].sort(), [...["read", "skill", ...protocol]].sort());
});

test("协议三件恒开：即使全局 / profile 都把它们摘掉", () => {
	for (const name of protocol) {
		assert.equal(workerToolAllowed(name, ["read"], [], {}), true, `${name} 恒开`);
	}
});
