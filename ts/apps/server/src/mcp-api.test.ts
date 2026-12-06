import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Hono } from "hono";
import { mountMcpRoutes, mcpRestartPending } from "./mcp-api.ts";
import {
	connectableMcpServers,
	mcpConfigSignature,
	validateMcpServers,
	type McpConfigRead,
} from "./mcp-config.ts";

/**
 * restartPending 必须比「配置指纹」而不是只比 server id（2026-11-30）。
 *
 * 只改 access / includeTools / 超时 / 密钥 / 参数，实际都要重启才生效；只比 id 会让
 * 界面显示"不用重启"，但旧权限档 / 旧工具面还在跑。这里钉住：
 *   - 指纹相同 → false
 *   - 改 access / env / args / includeTools → true
 *   - 配置只多了 disabled server → 不算待重启（它本来就不加载）
 */

const BASE = {
	transport: "stdio" as const,
	command: "node",
	args: ["server.js"],
	enabled: true,
	access: "read" as const,
	env: {},
	headers: {},
	includeTools: [],
};

function configOf(servers: Record<string, unknown>, missingEnv: McpConfigRead["missingEnv"] = []): McpConfigRead {
	const validated = validateMcpServers(servers);
	assert.equal(validated.errors.length, 0, JSON.stringify(validated.errors));
	return {
		enabled: true,
		path: "/tmp/mcp.json",
		servers: validated.servers,
		invalid: [],
		missingEnv,
	};
}

test("restartPending：指纹相同为 false；改 access / env / args / includeTools / appendTools 都为 true", () => {
	const base = configOf({ one: BASE });
	const signature = mcpConfigSignature(connectableMcpServers(base));
	assert.equal(mcpRestartPending(base, ["one"], signature), false);

	for (const changed of [
		{ ...BASE, access: "write" },
		{ ...BASE, env: { TOKEN: "x" } },
		{ ...BASE, args: ["other.js"] },
		{ ...BASE, includeTools: ["echo"] },
		{ ...BASE, appendTools: ["note"] },
		{ ...BASE, callTimeoutMs: 30000 },
	]) {
		const next = configOf({ one: changed });
		assert.equal(
			mcpRestartPending(next, ["one"], signature),
			true,
			`改动应触发待重启：${JSON.stringify(changed)}`,
		);
	}
});

test("restartPending：加密钥值也触发（只存哈希，不回显）", () => {
	const one = configOf({ one: { ...BASE, env: { TOKEN: "old" } } });
	const signature = mcpConfigSignature(connectableMcpServers(one));
	const two = configOf({ one: { ...BASE, env: { TOKEN: "new" } } });
	assert.equal(mcpRestartPending(two, ["one"], signature), true);
});

test("restartPending：只加 disabled server 不算待重启；missing-env 的 server 不加载", () => {
	const base = configOf({ one: BASE });
	const signature = mcpConfigSignature(connectableMcpServers(base));
	const withDisabled = configOf({ one: BASE, two: { ...BASE, enabled: false } });
	assert.equal(mcpRestartPending(withDisabled, ["one"], signature), false);

	const withMissing = configOf({ one: { ...BASE, env: { TOKEN: "${NOT_SET}" } } }, [
		{ id: "one", vars: ["NOT_SET"] },
	]);
	assert.deepEqual(
		connectableMcpServers(withMissing).map((server) => server.id),
		[],
		"缺环境变量的 server 不进装配集",
	);
});

test("restartPending：还没装配过（signature=null）不提示重启；装配过但指纹缺失回落 id", () => {
	const base = configOf({ one: BASE });
	assert.equal(mcpRestartPending(base, [], null), false, "not-loaded 单独报，不是待重启");
	assert.equal(mcpRestartPending(base, ["one"], null), false);
	assert.equal(mcpRestartPending(base, ["other"], null), true);
});

test("路由：GET 回掩码配置；PUT 整体替换并报 restartPending；/test 走注入的 probe", async () => {
	const root = mkdtempSync(join(tmpdir(), "lifediary-mcp-api-"));
	const env = {
		...process.env,
		MCP_ENABLED: "true",
		MCP_CONFIG_PATH: join(root, "mcp.json"),
	};
	let probed = 0;
	const app = new Hono();
	mountMcpRoutes(app, {
		env,
		applied: () => [],
		// 模拟 Harness 已按"空配置"装配过：此时加 server 才是待重启（不是 not-loaded）。
		appliedSignature: () => mcpConfigSignature([]),
		states: () => [],
		probe: async () => {
			probed += 1;
			return { ok: true, toolCount: 2, tools: [], durationMs: 1, error: null };
		},
	});
	try {
		const get = await app.request("/api/v1/agent/mcp");
		assert.equal(get.status, 200);
		const empty = (await get.json()) as { ok: boolean; enabled: boolean; servers: unknown[] };
		assert.equal(empty.ok, true);
		assert.equal(empty.enabled, true);
		assert.deepEqual(empty.servers, []);

		const put = await app.request("/api/v1/agent/mcp", {
			method: "PUT",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				servers: {
					one: {
						transport: "stdio",
						command: "node",
						args: ["server.js"],
						env: { TOKEN: "secret" },
					},
				},
			}),
		});
		assert.equal(put.status, 200);
		const saved = (await put.json()) as {
			servers: Array<{ id: string; env: Record<string, string> }>;
			restartPending: boolean;
		};
		assert.equal(saved.restartPending, true, "应用集为空 + 配置非空 → 待重启");
		assert.equal(saved.servers[0]?.id, "one");
		assert.deepEqual(saved.servers[0]?.env, { TOKEN: "***" }, "GET 不回真实密钥");

		const testRoute = await app.request("/api/v1/agent/mcp/test", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				transport: "stdio",
				command: "node",
				args: ["server.js"],
			}),
		});
		const testBody = (await testRoute.json()) as { ok: boolean; toolCount: number };
		assert.equal(testBody.ok, true);
		assert.equal(testBody.toolCount, 2);
		assert.equal(probed, 1);

		const maskedTest = await app.request("/api/v1/agent/mcp/test", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				id: "missing",
				server: {
					transport: "stdio",
					command: "node",
					args: ["server.js"],
					env: { TOKEN: "***" },
				},
			}),
		});
		const maskedBody = (await maskedTest.json()) as { ok: boolean; error: string };
		assert.equal(maskedBody.ok, false);
		assert.match(maskedBody.error, /请先保存再测试/);
		assert.equal(probed, 1, "还原不了掩码时不得起进程");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

