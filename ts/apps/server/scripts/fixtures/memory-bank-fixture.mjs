/**
 * 记忆库槽位（MCP）测试用的最小 stdio server（2026-12-05）。
 *
 * 零依赖：不 import @modelcontextprotocol/sdk，手写 newline-delimited JSON-RPC 2.0，
 * stdout 只走协议、日志只走 stderr。契约照 memory-lab 的 `service/mcp_server.py`：
 *   initialize / notifications/initialized / ping / tools/list / tools/call
 * 工具：catalog / recall / get / graph / remember。
 *
 * 行为由环境变量控制（测试 / 探针用）：
 *   MEMORY_BANK_FIXTURE_MODE=normal | iserror | recall-error | no-tools | catalog-only | timeout
 *     - normal       正常返回
 *     - iserror      tools/call 一律返回 isError:true（content 里是 JSON error）
 *     - recall-error catalog / remember 正常，只有 recall 返回 isError（探测能过、检索失败）
 *     - no-tools     连接成功但 tools/list 为空（MCP 客户端的 no-tools 分支）
 *     - catalog-only tools/list 只给 catalog（模拟缺 recall / remember）
 *     - timeout      收到 tools/call 后不响应（等客户端超时）
 *   MEMORY_BANK_FIXTURE_LOG=path  追加 JSONL：{type:"start"|"list"|"tool",pid,...}
 *
 * 记忆库工具的返回形状是跨仓契约：改这里先对照
 * docs/设计方案/2026-12-05-记忆库槽位改走MCP（退役一读一写）.md §4。
 */
import { appendFileSync } from "node:fs";

const MODE = (process.env.MEMORY_BANK_FIXTURE_MODE ?? "normal").trim().toLowerCase();
const LOG = process.env.MEMORY_BANK_FIXTURE_LOG ?? "";
const PROTOCOL_VERSION = "2025-06-18";

function log(record) {
	if (!LOG) return;
	try {
		appendFileSync(LOG, `${JSON.stringify({ pid: process.pid, ...record })}\n`, "utf8");
	} catch {
		/* 日志失败不影响协议 */
	}
}

const TOOL_DEFS = {
	catalog: {
		name: "catalog",
		description: "库的边界：条数 / 层 / 备注",
		inputSchema: { type: "object", properties: {}, additionalProperties: false },
	},
	recall: {
		name: "recall",
		description: "检索证据",
		inputSchema: {
			type: "object",
			properties: {
				query: { type: "string" },
				scope: { type: "string", enum: ["all", "memory", "raw"] },
				mode: { type: "string", enum: ["hybrid", "keyword"] },
				limit: { type: "number", minimum: 1, maximum: 30 },
				date_from: { type: "string" },
				date_to: { type: "string" },
			},
			required: ["query"],
			additionalProperties: false,
		},
	},
	get: {
		name: "get",
		description: "按证据 id 回读全文",
		inputSchema: {
			type: "object",
			properties: { id: { type: "string" } },
			required: ["id"],
			additionalProperties: false,
		},
	},
	graph: {
		name: "graph",
		description: "从种子出发的图",
		inputSchema: {
			type: "object",
			properties: {
				seed: { type: "string" },
				depth: { type: "number", minimum: 1, maximum: 3 },
				type: { type: "string", enum: ["auto", "person", "event", "topic"] },
			},
			required: ["seed"],
			additionalProperties: false,
		},
	},
	remember: {
		name: "remember",
		description: "生成一条待批准提案",
		inputSchema: {
			type: "object",
			properties: {
				body: { type: "string" },
				why: { type: "string" },
				about: { type: "string" },
			},
			required: ["body"],
			additionalProperties: false,
		},
	},
};

function listedTools() {
	if (MODE === "no-tools") return [];
	if (MODE === "catalog-only") return [TOOL_DEFS.catalog];
	return Object.values(TOOL_DEFS);
}

function executeTool(name, args) {
	switch (name) {
		case "catalog":
			return {
				tool: "catalog",
				counts: { events: 3, people: 2, months: 4 },
				layers: ["event", "segment"],
				note: "fixture 记忆库边界",
			};
		case "recall":
			return {
				tool: "recall",
				query: String(args.query ?? ""),
				scope: String(args.scope ?? "all"),
				mode: String(args.mode ?? "keyword"),
				counts: { evidence: 1 },
				evidence: [
					{
						id: "ev-1",
						date: "2026-01-02",
						kind: "event",
						source: "diary",
						text: `fixture 命中正文：${String(args.query ?? "")}`,
						layer: "event",
					},
				],
			};
		case "get":
			if (String(args.id ?? "") !== "ev-1") {
				return { tool: "get", id: String(args.id ?? ""), found: false };
			}
			return {
				tool: "get",
				id: "ev-1",
				found: true,
				layer: "event",
				kind: "event",
				date: "2026-01-02",
				text: "fixture 命中正文：旧事",
				meta: { source: "diary" },
			};
		case "graph":
			return {
				tool: "graph",
				seed: String(args.seed ?? ""),
				nodes: [{ id: "n1", label: String(args.seed ?? "") }],
				edges: [],
			};
		case "remember":
			return {
				tool: "remember",
				proposal: {
					proposal_id: "prop-fixture-1",
					body: String(args.body ?? ""),
					why: String(args.why ?? ""),
					about: args.about === undefined ? null : String(args.about),
					status: "pending",
				},
				note: "已生成待批准提案",
			};
		default:
			return { error: `unknown tool: ${name}` };
	}
}

function send(message) {
	process.stdout.write(`${JSON.stringify(message)}\n`);
}

function reply(id, result) {
	send({ jsonrpc: "2.0", id, result });
}

function replyError(id, code, message) {
	send({ jsonrpc: "2.0", id, error: { code, message } });
}

function handle(message) {
	if (!message || typeof message !== "object" || Array.isArray(message)) {
		replyError(null, -32700, "Parse error");
		return;
	}
	const { id, method, params } = message;
	const isNotification = id === undefined;
	if (method === "notifications/initialized") return;
	if (method === "initialize") {
		reply(id, {
			protocolVersion: typeof params?.protocolVersion === "string" ? params.protocolVersion : PROTOCOL_VERSION,
			capabilities: { tools: {} },
			serverInfo: { name: "memory-lab-fixture", version: "0.0.1" },
		});
		return;
	}
	if (method === "ping") {
		if (!isNotification) reply(id, {});
		return;
	}
	if (method === "tools/list") {
		const tools = listedTools();
		log({ type: "list", names: tools.map((tool) => tool.name) });
		if (!isNotification) reply(id, { tools });
		return;
	}
	if (method === "tools/call") {
		const name = typeof params?.name === "string" ? params.name : "";
		const args = params && typeof params.arguments === "object" && params.arguments !== null ? params.arguments : {};
		log({ type: "tool", name, args });
		if (MODE === "timeout") return;
		if (MODE === "iserror" || (MODE === "recall-error" && name === "recall")) {
			if (!isNotification) {
				reply(id, {
					content: [{ type: "text", text: JSON.stringify({ error: "fixture failure" }) }],
					isError: true,
				});
			}
			return;
		}
		const available = new Set(listedTools().map((tool) => tool.name));
		if (!available.has(name)) {
			if (!isNotification) replyError(id, -32602, `tool not available: ${name}`);
			return;
		}
		const result = executeTool(name, args);
		if (!isNotification) {
			reply(id, {
				content: [{ type: "text", text: JSON.stringify(result) }],
				isError: false,
			});
		}
		return;
	}
	if (!isNotification) replyError(id, -32601, `Method not found: ${String(method)}`);
}

log({ type: "start", mode: MODE });

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
	buffer += chunk;
	let newline = buffer.indexOf("\n");
	while (newline >= 0) {
		const line = buffer.slice(0, newline).trim();
		buffer = buffer.slice(newline + 1);
		if (line) {
			let message;
			try {
				message = JSON.parse(line);
			} catch {
				replyError(null, -32700, "Parse error");
				newline = buffer.indexOf("\n");
				continue;
			}
			handle(message);
		}
		newline = buffer.indexOf("\n");
	}
});
process.stdin.on("end", () => process.exit(0));
