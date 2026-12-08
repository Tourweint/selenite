/**
 * 执行器与 MCP 管理工具单测（2026-12-05）
 *
 * 只测工具层：临时 `EXECUTOR_CONFIG_PATH` / `MCP_CONFIG_PATH`，不碰仓库真实 `.data`；
 * 执行器浅检测与 MCP 连接都注入桩——不 spawn 任何进程、不出网。
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { MemoryScope } from "@lifediary/memory";

const root = mkdtempSync(join(tmpdir(), "lifediary-settings-tools-"));
const EXECUTOR_PATH = join(root, "executor.json");
const MCP_PATH = join(root, "mcp.json");

// 先落 env 再 import 被测模块：executor-config / mcp-config 的路径与开关都在调用期读 env，
// 但把路径先固定住能保证任何一处读取都落在临时目录。
process.env.EXECUTOR_CONFIG_PATH = EXECUTOR_PATH;
process.env.MCP_CONFIG_PATH = MCP_PATH;
process.env.EXECUTOR_CONFIG = "true";
process.env.EXECUTOR_PLUGINS = "true";
process.env.EXECUTOR_CUSTOM = "true";
process.env.MCP_ENABLED = "true";
process.env.SETTINGS_ADMIN_TOOLS = "true";
delete process.env.SETTINGS_TEST_MISSING_VAR;

const { createSettingsTools } = await import("./settings-tools.ts");
const { readExecutorConfig } = await import("./executor-config.ts");
const { readMcpConfig, writeMcpConfig } = await import("./mcp-config.ts");

type SettingsTool = ReturnType<typeof createSettingsTools>[number];

interface ParsedToolResult {
	ok: boolean;
	data?: Record<string, any>;
	error?: { code: string; message: string; hint?: string };
}

function resetConfigs(): void {
	rmSync(EXECUTOR_PATH, { force: true });
	rmSync(MCP_PATH, { force: true });
}

function resetEnvironment(): void {
	process.env.EXECUTOR_CONFIG = "true";
	process.env.EXECUTOR_PLUGINS = "true";
	process.env.EXECUTOR_CUSTOM = "true";
	process.env.MCP_ENABLED = "true";
	process.env.SETTINGS_ADMIN_TOOLS = "true";
}

type DetectStub = (env: unknown, options?: unknown) => any[];
type ProbeStub = (server: any) => Promise<any>;

const DEFAULT_DETECT: DetectStub = () => [];

let probeCalls: Array<Record<string, unknown>> = [];
const probeStub: ProbeStub = async (server: Record<string, unknown>) => {
	probeCalls.push(server);
	return {
		ok: true,
		toolCount: 2,
		tools: [
			{ name: "echo", description: "回显" },
			{ name: "ping", description: "探活" },
		],
		durationMs: 5,
		error: null,
	};
};

function toolsOf(options: { detect?: DetectStub; probeMcp?: ProbeStub } = {}) {
	return createSettingsTools({
		detect: (options.detect ?? DEFAULT_DETECT) as never,
		probeMcp: (options.probeMcp ?? probeStub) as never,
	});
}

function toolByName(name: string, options: Parameters<typeof toolsOf>[0] = {}): SettingsTool {
	const found = toolsOf(options).find((tool) => tool.name === name);
	assert.ok(found, `应注册工具 ${name}`);
	return found;
}

async function run(tool: SettingsTool, args: Record<string, unknown>): Promise<ParsedToolResult> {
	const result = await tool.execute(args as never, { conversationId: 1 } as never, {} as never);
	const text = (result.output ?? [])
		.map((item) => (item.type === "text" ? item.text : ""))
		.join("");
	return JSON.parse(text) as ParsedToolResult;
}

after(() => {
	resetEnvironment();
	rmSync(root, { recursive: true, force: true });
});

test("七个工具按固定顺序注册", () => {
	assert.deepEqual(
		toolsOf().map((tool) => tool.name),
		[
			"executor_scan",
			"executor_add",
			"executor_remove",
			"mcp_list",
			"mcp_add",
			"mcp_remove",
			"mcp_test",
		],
	);
});

test("executor_scan：用注入的浅检测，不 spawn；scope=unloaded 只留未加载", async () => {
	resetConfigs();
	const calls: Array<unknown> = [];
	const detect = (_env: unknown, options?: unknown) => {
		calls.push(options);
		return [
			{
				id: "codebuddy",
				label: "CodeBuddy",
				origin: "builtin" as const,
				loaded: true,
				detected: true,
				path: "C:\\bin\\codebuddy.exe",
				source: "env" as const,
				requiresBin: false,
			},
			{
				id: "qoder-cn",
				label: "Qoder 国内",
				origin: "builtin" as const,
				loaded: false,
				detected: false,
				path: null,
				source: "known-path" as const,
				requiresBin: true,
			},
			{
				id: "my-cli",
				label: "我的 CLI",
				origin: "custom" as const,
				loaded: false,
				detected: true,
				path: "D:\\bin\\my.exe",
				source: "custom" as const,
				requiresBin: false,
			},
		];
	};

	const all = await run(toolByName("executor_scan", { detect }), {});
	assert.equal(all.ok, true);
	assert.equal(calls.length, 1, "浅检测应被调用一次");
	assert.ok(calls[0], "应把已读配置传给浅检测");
	assert.equal(all.data?.plugins, true);
	assert.equal(all.data?.kinds?.length, 3);
	assert.deepEqual(
		all.data?.kinds?.map((entry: any) => entry.id),
		["codebuddy", "qoder-cn", "my-cli"],
	);
	const qoder = all.data?.kinds?.find((entry: any) => entry.id === "qoder-cn");
	assert.equal(qoder?.loaded, false);
	assert.equal(qoder?.detected, false);
	assert.equal(qoder?.path, null);
	assert.equal(qoder?.requiresBin, true);

	const unloaded = await run(toolByName("executor_scan", { detect }), { scope: "unloaded" });
	assert.deepEqual(
		unloaded.data?.kinds?.map((entry: any) => entry.id),
		["qoder-cn", "my-cli"],
	);

	const badScope = await run(toolByName("executor_scan", { detect }), { scope: "nope" });
	assert.equal(badScope.error?.code, "bad_request");
});

test("executor_add：已知 id + bin、自定义定义、setDefault、错误码", async () => {
	resetConfigs();
	resetEnvironment();
	const add = toolByName("executor_add");

	const known = await run(add, {
		id: "qoder-cn",
		bin: "C:\\fake\\qoderclicn.exe",
		setDefault: true,
	});
	assert.equal(known.ok, true, JSON.stringify(known));
	let config = readExecutorConfig();
	assert.ok(config.loaded.includes("qoder-cn"));
	assert.equal(config.employee, "qoder-cn");
	assert.equal(config.profiles["qoder-cn"]?.bin, "C:\\fake\\qoderclicn.exe");
	assert.equal(known.data?.target?.id, "qoder-cn");

	const custom = await run(add, {
		custom: {
			label: "My Fancy CLI",
			command: "myfancy",
			args: ["-p", "{prompt}"],
			output: { format: "text" },
		},
		setDefault: true,
	});
	assert.equal(custom.ok, true, JSON.stringify(custom));
	config = readExecutorConfig();
	const def = config.custom.find((entry) => entry.label === "My Fancy CLI");
	assert.ok(def, "自定义定义应落盘");
	assert.equal(def?.id, "my-fancy-cli", "id 由 label 生成");
	assert.ok(config.loaded.includes("my-fancy-cli"));
	assert.equal(config.employee, "my-fancy-cli");

	const invalidCustom = await run(add, { custom: { label: "缺 command" } });
	assert.equal(invalidCustom.error?.code, "bad_request");

	const unknown = await run(add, { id: "no-such-executor" });
	assert.equal(unknown.error?.code, "unknown_executor");

	const pool = await run(add, { id: "pool" });
	assert.equal(pool.error?.code, "bad_request");

	const missing = await run(add, {});
	assert.equal(missing.error?.code, "bad_request");

	const tooLongBin = await run(add, { id: "codex", bin: "x".repeat(513) });
	assert.equal(tooLongBin.error?.code, "bad_request");

	process.env.EXECUTOR_PLUGINS = "false";
	const pluginsOff = await run(add, { id: "codebuddy" });
	assert.equal(pluginsOff.error?.code, "plugins_disabled");
	resetEnvironment();

	process.env.EXECUTOR_CUSTOM = "false";
	const customOff = await run(add, {
		custom: { label: "Another", command: "another", args: ["{prompt}"] },
	});
	assert.equal(customOff.error?.code, "custom_disabled");
	resetEnvironment();

	process.env.EXECUTOR_CONFIG = "false";
	const configOff = await run(add, { id: "codebuddy" });
	assert.equal(configOff.error?.code, "executor_disabled");
	resetEnvironment();
});

test("executor_remove：卸载保留 profile、删除自定义、默认回 pool、错误码", async () => {
	resetConfigs();
	resetEnvironment();
	const add = toolByName("executor_add");
	const remove = toolByName("executor_remove");

	const added = await run(add, {
		custom: { label: "Mine", command: "mine", args: ["{prompt}"], output: { format: "text" } },
		setDefault: true,
	});
	assert.equal(added.ok, true, JSON.stringify(added));
	let config = readExecutorConfig();
	assert.equal(config.employee, "mine");

	const unloaded = await run(remove, { id: "mine" });
	assert.equal(unloaded.ok, true);
	config = readExecutorConfig();
	assert.equal(config.employee, "pool", "默认是它则回进程外运行时");
	assert.ok(!config.loaded.includes("mine"));
	assert.ok(config.custom.some((entry) => entry.id === "mine"), "默认只卸载，定义保留");
	assert.ok(config.profiles.mine, "profile 保留");

	// 重新加载后连定义删除
	await run(add, { id: "mine", setDefault: true });
	const deleted = await run(remove, { id: "mine", deleteCustom: true });
	assert.equal(deleted.ok, true);
	config = readExecutorConfig();
	assert.equal(config.employee, "pool");
	assert.ok(!config.custom.some((entry) => entry.id === "mine"));
	assert.equal(config.profiles.mine, undefined);

	// 内置：卸载保留 bin
	await run(add, { id: "codex", bin: "C:\\fake\\codex.exe", setDefault: true });
	await run(remove, { id: "codex" });
	config = readExecutorConfig();
	assert.equal(config.employee, "pool");
	assert.ok(!config.loaded.includes("codex"));
	assert.equal(config.profiles.codex?.bin, "C:\\fake\\codex.exe");

	const unknown = await run(remove, { id: "nope" });
	assert.equal(unknown.error?.code, "unknown_executor");
	const pool = await run(remove, { id: "pool" });
	assert.equal(pool.error?.code, "bad_request");

	process.env.EXECUTOR_PLUGINS = "false";
	const pluginsOff = await run(remove, { id: "codebuddy" });
	assert.equal(pluginsOff.error?.code, "plugins_disabled");
	resetEnvironment();

	process.env.EXECUTOR_CONFIG = "false";
	const configOff = await run(remove, { id: "codebuddy" });
	assert.equal(configOff.error?.code, "executor_disabled");
	resetEnvironment();
});

test("mcp_list：回状态字段，不回 env / headers 真实值", async () => {
	resetConfigs();
	resetEnvironment();
	const written = writeMcpConfig(
		{
			servers: {
				one: {
					transport: "stdio",
					command: "node",
					args: ["server.js"],
					env: { TOKEN: "super-secret" },
					enabled: true,
					access: "read",
				},
			},
		},
		process.env,
	);
	assert.equal(written.ok, true);

	const result = await run(toolByName("mcp_list"), {});
	assert.equal(result.ok, true);
	assert.equal(result.data?.enabled, true);
	assert.equal(result.data?.servers?.length, 1);
	const server = result.data?.servers?.[0];
	assert.equal(server.id, "one");
	assert.equal(server.transport, "stdio");
	assert.equal(server.enabled, true);
	assert.equal(server.access, "read");
	assert.equal(server.status, "not-loaded");
	assert.equal(server.toolCount, 0);
	assert.equal(server.command, "node");
	const serialized = JSON.stringify(result.data);
	assert.ok(!serialized.includes("super-secret"), "不得回真实密钥");
	assert.ok(!serialized.includes("TOKEN"), "不应包含 env 内容");
});

test("mcp_add：upsert、*** 保留旧值、criticalTools 透传 / 校验、非法定义错误", async () => {
	resetConfigs();
	resetEnvironment();
	const add = toolByName("mcp_add");
	assert.ok(
		(add.parameters as { properties?: Record<string, unknown> }).properties?.criticalTools,
		"mcp_add 的 schema 应声明 criticalTools",
	);
	writeMcpConfig(
		{
			servers: {
				one: {
					transport: "stdio",
					command: "node",
					args: ["server.js"],
					env: { TOKEN: "old-secret" },
				},
			},
		},
		process.env,
	);

	const upsert = await run(add, {
		id: "one",
		transport: "stdio",
		command: "node",
		args: ["new.js"],
		env: { TOKEN: "***" },
		enabled: true,
		access: "read",
		criticalTools: ["apply_proposal", "apply_proposal"],
	});
	assert.equal(upsert.ok, true, JSON.stringify(upsert));
	assert.equal(upsert.data?.restartPending, true);

	const raw = JSON.parse(readFileSync(MCP_PATH, "utf8")) as {
		servers: Record<
			string,
			{ args: string[]; env: Record<string, string>; access: string; criticalTools?: string[] }
		>;
	};
	assert.deepEqual(raw.servers.one?.args, ["new.js"]);
	assert.equal(raw.servers.one?.env.TOKEN, "old-secret", "*** 应保留旧值");
	assert.equal(raw.servers.one?.access, "read");
	assert.deepEqual(
		raw.servers.one?.criticalTools,
		["apply_proposal"],
		"criticalTools 应透传并按 mcp-config 口径去重",
	);

	const http = await run(add, {
		id: "remote",
		transport: "http",
		url: "https://example.com/mcp",
		headers: { Authorization: "${MCP_TOKEN}" },
	});
	assert.equal(http.ok, true, JSON.stringify(http));
	const afterHttp = JSON.parse(readFileSync(MCP_PATH, "utf8")) as {
		servers: Record<string, unknown>;
	};
	assert.ok(afterHttp.servers.remote);
	assert.ok(afterHttp.servers.one, "已有条目不应被整体覆盖丢掉");

	const badId = await run(add, { id: "Bad ID", transport: "stdio", command: "node" });
	assert.equal(badId.error?.code, "bad_request");
	const missingCommand = await run(add, { id: "two", transport: "stdio" });
	assert.equal(missingCommand.error?.code, "bad_request");
	const emptyCritical = await run(add, {
		id: "emptycritical",
		transport: "stdio",
		command: "node",
		criticalTools: [""],
	});
	assert.equal(emptyCritical.error?.code, "bad_request");
	assert.match(emptyCritical.error?.message ?? "", /criticalTools/);
	const tooManyCritical = await run(add, {
		id: "toomanycritical",
		transport: "stdio",
		command: "node",
		criticalTools: Array.from({ length: 65 }, (_, index) => `t${index}`),
	});
	assert.equal(tooManyCritical.error?.code, "bad_request");
	assert.match(tooManyCritical.error?.message ?? "", /criticalTools/);

	process.env.MCP_ENABLED = "false";
	const disabled = await run(add, { id: "three", transport: "stdio", command: "node" });
	assert.equal(disabled.error?.code, "mcp_disabled");
	resetEnvironment();
});

test("mcp_remove：不存在报错、删除成功、MCP 关闭", async () => {
	resetConfigs();
	resetEnvironment();
	const remove = toolByName("mcp_remove");
	writeMcpConfig(
		{
			servers: {
				one: { transport: "stdio", command: "node", args: ["a.js"] },
				two: { transport: "stdio", command: "node", args: ["b.js"] },
			},
		},
		process.env,
	);

	const notFound = await run(remove, { id: "nope" });
	assert.equal(notFound.error?.code, "mcp_not_found");

	const removed = await run(remove, { id: "one" });
	assert.equal(removed.ok, true);
	assert.equal(removed.data?.restartPending, true);
	assert.deepEqual(readMcpConfig(process.env).servers.map((server) => server.id), ["two"]);

	process.env.MCP_ENABLED = "false";
	const disabled = await run(remove, { id: "two" });
	assert.equal(disabled.error?.code, "mcp_disabled");
	resetEnvironment();
});

test("mcp_test：注入 probe；缺 env 与草稿 *** 拒绝", async () => {
	resetConfigs();
	resetEnvironment();
	probeCalls = [];
	const testTool = toolByName("mcp_test");
	writeMcpConfig(
		{
			servers: {
				saved: {
					transport: "stdio",
					command: "node",
					args: ["s.js"],
					env: { TOKEN: "secret" },
				},
				needs: {
					transport: "stdio",
					command: "node",
					env: { TOKEN: "${SETTINGS_TEST_MISSING_VAR}" },
				},
			},
		},
		process.env,
	);

	const saved = await run(testTool, { id: "saved" });
	assert.equal(saved.ok, true);
	assert.equal(saved.data?.ok, true);
	assert.equal(saved.data?.toolCount, 2);
	assert.deepEqual(
		saved.data?.tools?.map((tool: any) => tool.name),
		["echo", "ping"],
	);
	assert.equal(probeCalls.length, 1);
	assert.equal((probeCalls[0]?.env as Record<string, string>).TOKEN, "secret", "应展开后传真实值");

	const missing = await run(testTool, { id: "needs" });
	assert.equal(missing.error?.code, "mcp_missing_env");
	assert.equal(probeCalls.length, 1, "缺 env 时不得起进程");

	const maskedDraft = await run(testTool, {
		draft: {
			transport: "stdio",
			command: "node",
			env: { TOKEN: "***" },
		},
	});
	assert.equal(maskedDraft.error?.code, "bad_request");
	assert.match(maskedDraft.error?.message ?? "", /\*\*\*/);
	assert.equal(probeCalls.length, 1, "草稿带 *** 时不得起进程");

	const draft = await run(testTool, {
		draft: { transport: "stdio", command: "node", args: ["d.js"] },
	});
	assert.equal(draft.ok, true);
	assert.equal(probeCalls.length, 2);

	const notFound = await run(testTool, { id: "nope" });
	assert.equal(notFound.error?.code, "mcp_not_found");

	const both = await run(testTool, {
		id: "saved",
		draft: { transport: "stdio", command: "node" },
	});
	assert.equal(both.error?.code, "bad_request");
	const none = await run(testTool, {});
	assert.equal(none.error?.code, "bad_request");

	process.env.MCP_ENABLED = "false";
	const disabled = await run(testTool, { id: "saved" });
	assert.equal(disabled.error?.code, "mcp_disabled");
	resetEnvironment();
});

test("SETTINGS_ADMIN_TOOLS=false 时整批不注册；EXECUTOR_CONFIG / MCP_ENABLED 各自收口", async () => {
	resetEnvironment();
	const { createTools } = await import("./tools.ts");
	const SCOPE: MemoryScope = { type: "global" };
	const names = () =>
		createTools({ memory: null, scopeOf: () => SCOPE }).map((tool) => tool.name);
	const settings = [
		"executor_scan",
		"executor_add",
		"executor_remove",
		"mcp_list",
		"mcp_add",
		"mcp_remove",
		"mcp_test",
	];

	assert.ok(settings.every((name) => names().includes(name)), "默认全开时应注册 7 件");

	process.env.SETTINGS_ADMIN_TOOLS = "false";
	const off = names();
	assert.ok(settings.every((name) => !off.includes(name)), "总闸关闭时 7 件都不注册");
	resetEnvironment();

	process.env.EXECUTOR_CONFIG = "false";
	const noExecutor = names();
	assert.ok(!noExecutor.includes("executor_scan"));
	assert.ok(!noExecutor.includes("executor_add"));
	assert.ok(noExecutor.includes("mcp_list"), "MCP 不受执行器开关影响");
	resetEnvironment();

	process.env.MCP_ENABLED = "false";
	const noMcp = names();
	assert.ok(!noMcp.includes("mcp_list"));
	assert.ok(noMcp.includes("executor_scan"), "执行器不受 MCP 开关影响");
	resetEnvironment();
});
