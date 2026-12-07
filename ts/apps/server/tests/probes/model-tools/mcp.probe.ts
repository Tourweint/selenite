/**
 * 本地 MCP 探针（2026-11-30 方案 §11）。
 *
 * 真起一个 stdio fixture server（scripts/fixtures/mcp-fixture-server.mjs），走真实的
 * @modelcontextprotocol/sdk 连接、tools/list、tools/call；不联网、不读真实 .data。
 *
 * 断言：
 *   1. 配置 → loadMcpTools 命名（mcp__fixture__echo / write_note）
 *   2. echo 真调用返回 echo:...
 *   3. write_note 真写文件
 *   4. 能力覆盖层：write 是 destructive + critical，read 不是
 *   5. 只读档拦 write、放 read；在工作区内修改档拦 write
 *   6. ask-critical 问 write、不问 read
 *   7. GET 投影 env/headers 只回 "***"
 *
 * pnpm --filter @lifediary/server mcp
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "lifediary-mcp-probe-"));
const outFile = join(root, "note.txt");
const configPath = join(root, "mcp.json");
const fixture = join(process.cwd(), "scripts/fixtures/mcp-fixture-server.mjs");

process.env.MCP_ENABLED = "true";
process.env.MCP_CONFIG_PATH = configPath;
process.env.AGENT_POLICY_PATH = join(root, "policy.json");
delete process.env.AGENT_APPROVAL_CRITICAL_TOOLS;
delete process.env.LLM_PROVIDER;

// 两个 server 共用同一个 fixture 进程定义，靠 access 分开：
//   fixture-read  → 只读 server，只挂 echo
//   fixture-write → 可写 server，只挂 write_note
// access 是 server 级声明（设计 §4/§6），所以这里不能在一个 write server 里断言 read。
const baseServer = {
	transport: "stdio",
	command: process.execPath,
	args: [fixture],
	enabled: true,
	connectTimeoutMs: 15000,
	callTimeoutMs: 20000,
};
writeFileSync(
	configPath,
	JSON.stringify(
		{
			servers: {
				"fixture-read": {
					...baseServer,
					access: "read",
					includeTools: ["echo"],
					env: {},
				},
				"fixture-write": {
					...baseServer,
					access: "write",
					includeTools: ["write_note"],
					env: { MCP_FIXTURE_OUT: outFile },
				},
			},
		},
		null,
		"\t",
	),
	"utf8",
);

let failures = 0;
function check(ok: boolean, label: string, detail = ""): void {
	if (ok) {
		console.log(`  ✓ ${label}${detail ? ` — ${detail}` : ""}`);
	} else {
		failures += 1;
		console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ""}`);
	}
}

const { loadMcpTools, mcpServerStates } = await import("../../../src/mcp-tools.ts");
const { capabilityOf } = await import("@lifediary/tools");
const { accessBlockReason } = await import("@lifediary/agent/agent/policy.ts");
const { needsApproval } = await import("@lifediary/tools");
const { maskedConfigView } = await import("../../../src/mcp-config.ts");

try {
	const tools = await loadMcpTools();
	const names = tools.map((tool) => tool.name).sort();
	const readName = "mcp__fixture-read__echo";
	const writeName = "mcp__fixture-write__write_note";
	check(names.includes(readName) && names.includes(writeName), "命名", names.join(", "));

	const states = mcpServerStates();
	check(states.length === 2 && states.every((state) => state.status === "ready"), "两个 server 就绪",
		states.map((state) => state.status).join(", "));
	check(states.every((state) => state.toolCount === 1), "每个 server 1 个工具",
		states.map((state) => state.toolCount).join(", "));

	const echo = tools.find((tool) => tool.name === readName);
	const write = tools.find((tool) => tool.name === writeName);
	assert.ok(echo && write, "fixture 工具缺失");

	const echoResult = await echo.execute(
		{ text: "你好" } as never,
		{} as never,
		{} as never,
	);
	const echoText = JSON.stringify(echoResult.output);
	check(echoText.includes("echo:你好"), "echo 真调用", echoText.slice(0, 80));

	const writeResult = await write.execute(
		{ text: "probe-note" } as never,
		{} as never,
		{} as never,
	);
	const wrote = readFileSync(outFile, "utf8").trim();
	check(wrote === "probe-note", "write_note 真写文件", wrote);
	check(!JSON.stringify(writeResult).includes('"isError":true'), "write_note 非错误");

	const echoCap = capabilityOf(readName);
	const writeCap = capabilityOf(writeName);
	check(echoCap?.readOnly === true && echoCap.destructive === false, "read 能力声明");
	check(writeCap?.destructive === true && writeCap.needsApproval === "critical", "write 能力声明");

	check(accessBlockReason("read-only", writeName) !== undefined, "只读档拦 write");
	check(accessBlockReason("read-only", readName) === undefined, "只读档放 read");
	check(accessBlockReason("no-shell", writeName) !== undefined, "在工作区内修改档拦 write");
	check(
		needsApproval({ approvalLevel: "ask-critical" }, writeName).kind === "ask",
		"ask-critical 问 write",
	);
	check(
		needsApproval({ approvalLevel: "ask-critical" }, readName).kind === "allow",
		"ask-critical 不问 read",
	);

	const view = maskedConfigView();
	const entry = view.servers.find((server) => server.id === "fixture-write");
	check(entry !== undefined, "GET 投影有 server");
	check(
		Object.values(entry?.env ?? {}).every((value) => value === "***"),
		"env 只回掩码",
		JSON.stringify(entry?.env ?? {}),
	);
} finally {
	rmSync(root, { recursive: true, force: true });
}

console.log(failures === 0 ? "\nMCP 探针全部通过" : `\nMCP 探针失败 ${failures} 项`);
process.exit(failures === 0 ? 0 : 1);
