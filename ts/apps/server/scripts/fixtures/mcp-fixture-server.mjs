/**
 * MCP 探针用的最小 stdio server（2026-11-30 本地 MCP 加载）。
 *
 * 只给 scripts/mcp-probe.ts 用：两个工具——
 *   echo       只读，把 text 原样回显
 *   write_note 写，把 text 追加到 MCP_FIXTURE_OUT 指向的文件（不设就只回长度）
 *
 * 走 stdout 的 JSON-RPC，调试信息只能走 stderr。
 */
import { appendFileSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const server = new McpServer({ name: "lifediary-mcp-fixture", version: "0.0.1" });

server.registerTool(
	"echo",
	{
		description: "把 text 原样回显；测试第三方描述里的 <注入> 与 > 字符清洗",
		inputSchema: { text: z.string().describe("要回显的文字") },
	},
	async ({ text }) => ({ content: [{ type: "text", text: `echo:${text}` }] }),
);

server.registerTool(
	"write_note",
	{
		description: "把 text 追加到探针临时文件；用于验证写类 MCP 工具被只读档拦下",
		inputSchema: { text: z.string().describe("要追加的文字") },
	},
	async ({ text }) => {
		const out = process.env.MCP_FIXTURE_OUT ?? "";
		if (out) appendFileSync(out, `${text}\n`, "utf8");
		return { content: [{ type: "text", text: `wrote:${out ? Buffer.byteLength(text, "utf8") : 0}` }] };
	},
);

await server.connect(new StdioServerTransport());
