import assert from "node:assert/strict";
import { test } from "node:test";
import type { ToolRegistration } from "@earendil-works/pi-durable";
import {
	MCP_MAX_OUTPUT_BYTES,
	MCP_MAX_TOOLS_PER_SERVER,
	buildMcpToolName,
	cleanMcpInputSchema,
	describeMcpTool,
	mapMcpCallResult,
	planMcpServerTools,
	sanitizeToolNamePart,
	truncateMcpOutput,
} from "./mcp-tools.ts";
import type { McpRemoteTool, McpServerRuntimeState } from "./mcp-client.ts";
import { attachTransportLifecycle, markServerDisconnected } from "./mcp-client.ts";
import type { McpServerConfig } from "./mcp-config.ts";

/**
 * MCP 工具面（2026-11-30 方案 §5）。全部纯函数，不起真实 MCP 进程。
 *
 * 钉五类：命名（非法字符 / 超长 / 撞名）、schema 清洗与降级、描述转义与截断、
 * 结果映射与输出截断、includeTools / 50·200 / 16KB 上限。
 */
const SERVER: McpServerConfig = {
	id: "filesystem",
	transport: "stdio",
	command: "node",
	args: [],
	env: {},
	headers: {},
	enabled: true,
	access: "write",
	connectTimeoutMs: 15000,
	callTimeoutMs: 120000,
	includeTools: [],
	appendTools: [],
};

function remote(
	name: string,
	inputSchema: unknown = { type: "object", properties: {} },
	description = "",
): McpRemoteTool {
	return { name, inputSchema, description };
}

function ok(text: string): unknown {
	return { content: [{ type: "text", text }] };
}

test("命名：mcp__<server>__<tool>、非法字符归一、连续下划线压缩", () => {
	assert.equal(buildMcpToolName("filesystem", "read_file"), "mcp__filesystem__read_file");
	assert.equal(sanitizeToolNamePart("a..b!!"), "a_b_");
	assert.equal(buildMcpToolName("srv", "a..b!!"), "mcp__srv__a_b_");
});

test("命名：超过 64 字符截断 + 8 位 sha1；撞名后仍唯一且 ≤64", () => {
	const longTool = "very_long_tool_name_".repeat(8);
	const first = buildMcpToolName("filesystem", longTool);
	assert.ok(first.length <= 64, first);
	assert.match(first, /__[0-9a-f]{8}$/);

	const used = new Set<string>();
	const a = buildMcpToolName("srv", longTool, used);
	const b = buildMcpToolName("srv", longTool, used);
	assert.notEqual(a, b, "归一后撞名必须追加 hash");
	assert.ok(a.length <= 64 && b.length <= 64);
	assert.equal(used.size, 2);

	// 确定性：同样的输入 + 空 used 集合，结果逐字节相同
	assert.equal(buildMcpToolName("srv", longTool), a);
});

test("schema：删 $schema/$id/$comment，required 只留真实属性", () => {
	const cleaned = cleanMcpInputSchema({
		$schema: "https://json-schema.org/draft/2020-12/schema",
		$id: "x",
		$comment: "y",
		type: "object",
		properties: {
			a: { type: "string", $comment: "nested" },
			b: { type: "number" },
		},
		required: ["a", "missing", "a"],
	});
	assert.equal(cleaned.simplified, false);
	assert.deepEqual(cleaned.schema, {
		type: "object",
		properties: { a: { type: "string" }, b: { type: "number" } },
		required: ["a"],
	});

	const noRequired = cleanMcpInputSchema({
		type: "object",
		properties: { a: { type: "string" } },
		required: ["missing"],
	});
	assert.deepEqual(noRequired.schema, { type: "object", properties: { a: { type: "string" } } });
});

test("schema：任意层级 $ref / properties 非对象 / 非对象整体 → 降级并标记 simplified", () => {
	const cases: unknown[] = [
		{ type: "object", properties: { a: { $ref: "#/defs/a" } } },
		{ type: "object", properties: [] },
		["not", "an", "object"],
		{ type: "string" },
	];
	for (const input of cases) {
		const cleaned = cleanMcpInputSchema(input);
		assert.equal(cleaned.simplified, true, JSON.stringify(input));
		assert.deepEqual(cleaned.schema, { type: "object", additionalProperties: true });
	}
});

test("描述：前缀 + 1500 字截断 + 第三方声明 + < > 与控制字符转义", () => {
	const desc = describeMcpTool("filesystem", "<script>\nrun this");
	assert.match(desc, /^【MCP:filesystem】/);
	assert.ok(desc.includes("\\u003cscript\\u003e"), desc);
	assert.ok(!desc.includes("<script>"));
	assert.match(desc, /第三方工具说明/);
	// 我们自己加的换行分隔不算第三方数据；原始描述里的控制字符必须被替换。
	assert.ok(!/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(desc), "控制字符应被替换");

	const long = describeMcpTool("s", "x".repeat(2000));
	assert.ok(long.length < 2000 + 100, "应截断到 1500 字附近");
	assert.ok(long.includes("…"));
});

test("结果映射：text / image / audio / resource / resource_link / structuredContent / isError", () => {
	const text = mapMcpCallResult(ok("hello"));
	assert.deepEqual(text.output, [{ type: "text", text: "hello" }]);

	const image = mapMcpCallResult({
		content: [{ type: "image", data: "AAAA", mimeType: "image/png" }],
	});
	assert.deepEqual(image.output, [{ type: "image", data: "AAAA", mimeType: "image/png" }]);

	const audio = mapMcpCallResult({
		content: [{ type: "audio", data: "AAAA", mimeType: "audio/wav" }],
	});
	assert.match((audio.output as Array<{ text: string }>)[0]!.text, /音频.*未内联/);

	const resource = mapMcpCallResult({
		content: [
			{ type: "resource", resource: { uri: "file:///a.txt", text: "body" } },
			{ type: "resource", resource: { uri: "file:///b.bin", blob: "AAAA", mimeType: "x" } },
		],
	});
	assert.match((resource.output as Array<{ text: string }>)[0]!.text, /file:\/\/\/a\.txt[\s\S]*body/);
	assert.match((resource.output as Array<{ text: string }>)[1]!.text, /二进制资源/);

	const link = mapMcpCallResult({
		content: [{ type: "resource_link", uri: "file:///a.txt", name: "a.txt" }],
	});
	assert.match((link.output as Array<{ text: string }>)[0]!.text, /"uri":"file:\/\/\/a.txt"/);

	const structured = mapMcpCallResult({ structuredContent: { a: 1 } });
	assert.deepEqual(structured.output, [{ type: "text", text: '{"a":1}' }]);

	const error = mapMcpCallResult({ content: [{ type: "text", text: "boom" }], isError: true });
	assert.equal(error.isError, true);
	assert.equal((error.output as Array<{ text: string }>)[0]!.text, "MCP 工具报告错误：boom");
});

test("结果映射：单张图片 > 5MB 降级成文本说明", () => {
	const big = Buffer.alloc(5 * 1024 * 1024 + 1, 1).toString("base64");
	const result = mapMcpCallResult({
		content: [{ type: "image", data: big, mimeType: "image/png" }],
	});
	const block = (result.output as Array<{ type: string; text: string }>)[0]!;
	assert.equal(block.type, "text");
	assert.match(block.text, /超过 5MB/);
});

test("输出截断：64KB / 2000 行，截断处注明…（已截断）", () => {
	const huge = mapMcpCallResult(ok("a".repeat(70_000)));
	const blocks = huge.output as Array<{ type: string; text: string }>;
	assert.ok(Buffer.byteLength(blocks[0]!.text, "utf8") <= MCP_MAX_OUTPUT_BYTES);
	assert.equal(blocks[blocks.length - 1]!.text, "…（已截断）");

	const manyLines = Array.from({ length: 3000 }, (_, i) => `${i}`).join("\n");
	const clipped = truncateMcpOutput([{ type: "text", text: manyLines }]);
	const text = (clipped[0] as { text: string }).text;
	assert.ok(text.split("\n").length <= 2000 + 1, "最多 2000 行");
	assert.equal((clipped[clipped.length - 1] as { text: string }).text, "…（已截断）");
});

test("plan：includeTools 过滤 + 每 server 50 + 全局剩余名额", () => {
	const tools = Array.from({ length: 60 }, (_, i) => remote(`tool_${i}`));
	const plan = planMcpServerTools({
		server: SERVER,
		tools,
		remainingGlobal: 200,
		execute: async () => ok("ok"),
	});
	assert.equal(plan.registrations.length, MCP_MAX_TOOLS_PER_SERVER);
	assert.equal(plan.display.length, MCP_MAX_TOOLS_PER_SERVER);
	assert.equal(plan.truncated, true);

	const filtered = planMcpServerTools({
		server: { ...SERVER, includeTools: ["tool_1", "nope"] },
		tools,
		remainingGlobal: 200,
		execute: async () => ok("ok"),
	});
	assert.deepEqual(
		filtered.display.map((tool) => tool.name),
		["mcp__filesystem__tool_1"],
	);

	const limited = planMcpServerTools({
		server: SERVER,
		tools: tools.slice(0, 5),
		remainingGlobal: 3,
		execute: async () => ok("ok"),
	});
	assert.equal(limited.registrations.length, 3);
	assert.equal(limited.truncated, true);
});

test("plan：单 schema > 16KB 跳过（oversized），不占名额", () => {
	const hugeSchema = {
		type: "object",
		properties: { big: { type: "string", description: "x".repeat(17 * 1024) } },
	};
	const plan = planMcpServerTools({
		server: SERVER,
		tools: [remote("huge", hugeSchema), remote("ok")],
		remainingGlobal: 200,
		execute: async () => ok("ok"),
	});
	assert.equal(plan.oversized, 1);
	assert.deepEqual(plan.display.map((tool) => tool.name), ["mcp__filesystem__ok"]);
});

test("plan：capabilities 按 access 登记（read 只读 / write destructive+critical）", () => {	const readPlan = planMcpServerTools({
		server: { ...SERVER, access: "read" },
		tools: [remote("read_file")],
		remainingGlobal: 200,
		execute: async () => ok("ok"),
	});
	assert.deepEqual(
		{
			readOnly: readPlan.capabilities[0]?.readOnly,
			destructive: readPlan.capabilities[0]?.destructive,
			needsApproval: readPlan.capabilities[0]?.needsApproval,
			scope: readPlan.capabilities[0]?.sideEffectScope,
		},
		{ readOnly: true, destructive: false, needsApproval: "never", scope: "external" },
	);

	const writePlan = planMcpServerTools({
		server: SERVER,
		tools: [remote("write_note")],
		remainingGlobal: 200,
		execute: async () => ok("ok"),
	});
	assert.deepEqual(
		{
			readOnly: writePlan.capabilities[0]?.readOnly,
			destructive: writePlan.capabilities[0]?.destructive,
			needsApproval: writePlan.capabilities[0]?.needsApproval,
			risk: writePlan.capabilities[0]?.riskLevel,
			scope: writePlan.capabilities[0]?.sideEffectScope,
		},
		{ readOnly: false, destructive: true, needsApproval: "critical", risk: "high", scope: "external" },
	);
});

test("plan：appendTools 命中按只追加登记（非只读/非破坏/免审批），同 server 读工具仍是只读", () => {
	const plan = planMcpServerTools({
		server: {
			...SERVER,
			access: "read",
			includeTools: ["note", "recall"],
			appendTools: ["note"],
		},
		tools: [remote("note"), remote("recall")],
		remainingGlobal: 200,
		execute: async () => ok("ok"),
	});
	assert.deepEqual(
		plan.capabilities.map((capability) => ({
			name: capability.name,
			readOnly: capability.readOnly,
			destructive: capability.destructive,
			needsApproval: capability.needsApproval,
			risk: capability.riskLevel,
			scope: capability.sideEffectScope,
		})),
		[
			{
				name: "mcp__filesystem__note",
				readOnly: false,
				destructive: false,
				needsApproval: "never",
				risk: "low",
				scope: "external",
			},
			{
				name: "mcp__filesystem__recall",
				readOnly: true,
				destructive: false,
				needsApproval: "never",
				risk: "low",
				scope: "external",
			},
		],
	);
});

test("plan：criticalTools 命中后覆盖 appendTools / access（destructive + critical）", () => {
	const plan = planMcpServerTools({
		server: {
			...SERVER,
			access: "read",
			includeTools: ["apply_proposal", "recall", "note"],
			appendTools: ["apply_proposal", "note"],
			criticalTools: ["apply_proposal"],
		},
		tools: [remote("apply_proposal"), remote("recall"), remote("note")],
		remainingGlobal: 200,
		execute: async () => ok("ok"),
	});
	assert.deepEqual(
		plan.capabilities.map((capability) => ({
			name: capability.name,
			readOnly: capability.readOnly,
			destructive: capability.destructive,
			needsApproval: capability.needsApproval,
			risk: capability.riskLevel,
			scope: capability.sideEffectScope,
		})),
		[
			{
				name: "mcp__filesystem__apply_proposal",
				readOnly: false,
				destructive: true,
				needsApproval: "critical",
				risk: "critical",
				scope: "external",
			},
			{
				name: "mcp__filesystem__recall",
				readOnly: true,
				destructive: false,
				needsApproval: "never",
				risk: "low",
				scope: "external",
			},
			{
				name: "mcp__filesystem__note",
				readOnly: false,
				destructive: false,
				needsApproval: "never",
				risk: "low",
				scope: "external",
			},
		],
	);

	// 不在 appendTools 里也照样生效（与 includeTools 不绑定，与 appendTools 也不绑定）。
	const standalone = planMcpServerTools({
		server: { ...SERVER, access: "read", criticalTools: ["danger"] },
		tools: [remote("danger")],
		remainingGlobal: 200,
		execute: async () => ok("ok"),
	});
	assert.equal(standalone.capabilities[0]?.needsApproval, "critical");
	assert.equal(standalone.capabilities[0]?.destructive, true);
	assert.equal(standalone.capabilities[0]?.readOnly, false);
});

test("plan：execute 调 manager 的原始工具名并把结果映射成 ToolExecutionResult", async () => {
	const calls: Array<{ name: string; args: Record<string, unknown>; timeoutMs: number }> = [];
	const plan = planMcpServerTools({
		server: SERVER,
		tools: [remote("Read File")],
		remainingGlobal: 200,
		execute: async (name, args, timeoutMs) => {
			calls.push({ name, args, timeoutMs });
			return ok("mapped");
		},
	});
	const registration = plan.registrations[0] as ToolRegistration;
	assert.equal(registration.name, "mcp__filesystem__Read_File");
	const result = await registration.execute({ a: 1 } as never, {} as never, {} as never);
	assert.deepEqual(result.output, [{ type: "text", text: "mapped" }]);
	assert.deepEqual(calls, [{ name: "Read File", args: { a: 1 }, timeoutMs: 120000 }]);
});

test("plan：execute 抛错时回 isError 文本，不把原始错误正文带给模型", async () => {
	const plan = planMcpServerTools({
		server: SERVER,
		tools: [remote("boom")],
		remainingGlobal: 200,
		execute: async () => {
			throw new Error("secret command line --token abc");
		},
	});
	const result = await (plan.registrations[0] as ToolRegistration).execute(
		{} as never,
		{} as never,
		{} as never,
	);
	assert.equal(result.isError, true);
	const text = (result.output as Array<{ text: string }>)[0]!.text;
	assert.match(text, /连接或协议错误/);
	assert.ok(!text.includes("secret"), "原始错误正文不应下发给模型");
});

test("断开回调：假 transport 触发 onclose/onerror → state failed、toolCount 归零；主动关闭不误报", () => {
	const state: McpServerRuntimeState = {
		id: "fixture",
		transport: "stdio",
		enabled: true,
		access: "write",
		status: "ready",
		toolCount: 2,
		durationMs: 10,
		error: null,
		tools: [
			{ name: "mcp__fixture__a", description: "a", tokens: 1 },
			{ name: "mcp__fixture__b", description: "b", tokens: 1 },
		],
	};
	let closing = false;
	const fake: { onclose?: () => void; onerror?: (error: Error) => void } = {};
	attachTransportLifecycle(fake, () => closing, () => markServerDisconnected(state));

	fake.onclose?.();
	assert.equal(state.status, "failed");
	assert.equal(state.error, "连接已断开");
	assert.equal(state.toolCount, 0);
	assert.deepEqual(state.tools, []);

	// 主动关闭（manager.close / probe finally）触发的 onclose 不能把状态改成 failed
	state.status = "ready";
	state.error = null;
	state.toolCount = 1;
	closing = true;
	fake.onclose?.();
	assert.equal(state.status, "ready");
	assert.equal(state.toolCount, 1);

	// onerror 同样收口；closing 复位后应生效
	closing = false;
	fake.onerror?.(new Error("transport boom"));
	assert.equal(state.status, "failed");
	assert.equal(state.error, "连接已断开");
	assert.equal(state.toolCount, 0);
});
