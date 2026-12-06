import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	expandMcpValue,
	maskedConfigView,
	mcpConfigPath,
	mcpEnabled,
	missingEnvVarsOf,
	readMcpConfig,
	resolveMcpServerValues,
	validateMcpServers,
	writeMcpConfig,
} from "./mcp-config.ts";

/**
 * 本地 MCP 配置层（2026-11-30 方案 §4）。全程临时文件，不碰真实 `.data/`。
 *
 * 钉六类：路径 / 开关、逐条校验（不抛、非法条目不挡合法条目）、`${VAR}` 展开、
 * 掩码往返（`***` 保留旧值）、原子写、坏 JSON 容忍。
 */
const root = mkdtempSync(join(tmpdir(), "lifediary-mcp-config-"));
const path = join(root, "mcp.json");
const env = { MCP_CONFIG_PATH: path } as NodeJS.ProcessEnv;

test.after(() => {
	rmSync(root, { recursive: true, force: true });
});

function stdio(over: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		transport: "stdio",
		command: "node",
		args: ["server.js"],
		env: {},
		headers: {},
		...over,
	};
}

test("路径与开关：缺省 .data/mcp.json；MCP_ENABLED=false / 0 / off 回滚", () => {
	assert.ok(mcpConfigPath({}).endsWith(join(".data", "mcp.json")));
	assert.equal(mcpConfigPath(env), path);
	assert.equal(mcpEnabled({}), true);
	assert.equal(mcpEnabled({ MCP_ENABLED: "" }), true);
	assert.equal(mcpEnabled({ MCP_ENABLED: "true" }), true);
	for (const value of ["false", "0", "off", " FALSE "]) {
		assert.equal(mcpEnabled({ MCP_ENABLED: value }), false, value);
	}
	assert.deepEqual(readMcpConfig({ ...env, MCP_ENABLED: "false" }), {
		enabled: false,
		path,
		servers: [],
		invalid: [],
		missingEnv: [],
	});
});

test("校验：合法 stdio / http 通过，缺省值补齐", () => {
	const result = validateMcpServers({
		filesystem: stdio({ args: ["-y", "pkg", "D:/Workspace"] }),
		remote: {
			transport: "http",
			url: "http://127.0.0.1:8765/mcp",
			headers: { Authorization: "Bearer ${MCP_HTTP_TOKEN}" },
		},
	});
	assert.deepEqual(result.errors, []);
	assert.equal(result.servers.length, 2);
	const [fs, remote] = result.servers;
	assert.equal(fs?.enabled, true);
	assert.equal(fs?.access, "write");
	assert.equal(fs?.connectTimeoutMs, 15000);
	assert.equal(fs?.callTimeoutMs, 120000);
	assert.deepEqual(fs?.includeTools, []);
	assert.deepEqual(fs?.appendTools, []);
	assert.deepEqual(fs?.criticalTools, []);
	assert.equal(remote?.transport, "http");
	assert.deepEqual(remote?.args, []);
	assert.deepEqual(remote?.env, {});
});

test("校验：非法条目只报错、不抛出，合法条目照常保留", () => {
	const result = validateMcpServers({
		good: stdio(),
		"Bad Id": stdio(),
		nocommand: stdio({ command: "" }),
		badurl: { transport: "http", url: "ftp://example.com" },
		badauth: { transport: "http", url: "http://user:pass@example.com/mcp" },
		badtimeout: stdio({ connectTimeoutMs: 999 }),
		badargs: stdio({ args: "nope" }),
		badappend: stdio({ appendTools: [""] }),
		badappendtype: stdio({ appendTools: "note" }),
		badcritical: stdio({ criticalTools: [""] }),
		badcriticaltype: stdio({ criticalTools: "apply_proposal" }),
		badenv: stdio({ env: { TOKEN: 1 } }),
		badheader: { transport: "http", url: "http://x/mcp", headers: { "bad header": "x" } },
	});
	assert.equal(result.servers.length, 1);
	assert.equal(result.servers[0]?.id, "good");
	const servers = new Set(result.errors.map((error) => error.server));
	for (const id of [
		"Bad Id",
		"nocommand",
		"badurl",
		"badauth",
		"badtimeout",
		"badargs",
		"badappend",
		"badappendtype",
		"badcritical",
		"badcriticaltype",
		"badenv",
		"badheader",
	]) {
		assert.ok(servers.has(id), `应报错：${id}`);
	}
});

test("校验：不安全 id（__proto__ / constructor / prototype）显式拒绝", () => {
	for (const id of ["__proto__", "constructor", "prototype"]) {
		const input = JSON.parse(`{"${id}":${JSON.stringify(stdio())}}`) as unknown;
		const result = validateMcpServers(input);
		assert.equal(result.servers.length, 0, id);
		assert.match(result.errors[0]?.message ?? "", /不安全/, id);
	}
	// 正则挡住的其它名字也报 id 错，但不应误报"不安全"
	const bad = validateMcpServers({ "Upper": stdio() });
	assert.match(bad.errors[0]?.message ?? "", /小写|32 字符/);
});

test("校验：上限（args / includeTools / appendTools / env / headers / url）", () => {
	const tooManyArgs = validateMcpServers({
		a: stdio({ args: new Array(65).fill("x") }),
	});
	assert.equal(tooManyArgs.servers.length, 0);
	assert.match(tooManyArgs.errors[0]?.message ?? "", /最多 64 项/);

	// args 是命令行参数，重复项有语义（`-v -v`），不能被去重；includeTools 才去重。
	const repeatedArgs = validateMcpServers({ a: stdio({ args: ["-v", "-v"] }) });
	assert.deepEqual(repeatedArgs.servers[0]?.args, ["-v", "-v"]);

	const tooLongArg = validateMcpServers({ a: stdio({ args: ["x".repeat(4097)] }) });
	assert.match(tooLongArg.errors[0]?.message ?? "", /4096/);

	const tooManyEnv = validateMcpServers({
		a: stdio({ env: Object.fromEntries(Array.from({ length: 65 }, (_, i) => [`K${i}`, "v"])) }),
	});
	assert.match(tooManyEnv.errors[0]?.message ?? "", /最多 64 项/);

	const tooLongUrl = validateMcpServers({
		a: { transport: "http", url: `http://x/${"a".repeat(2100)}` },
	});
	assert.match(tooLongUrl.errors[0]?.message ?? "", /2048/);

	const tooManyInclude = validateMcpServers({
		a: stdio({ includeTools: Array.from({ length: 257 }, (_, i) => `t${i}`) }),
	});
	assert.match(tooManyInclude.errors[0]?.message ?? "", /最多 256 项/);

	const tooManyAppend = validateMcpServers({
		a: stdio({ appendTools: Array.from({ length: 257 }, (_, i) => `t${i}`) }),
	});
	assert.match(tooManyAppend.errors[0]?.message ?? "", /最多 256 项/);

	// criticalTools 的条数上限是 64（比 appendTools 窄）。
	const tooManyCritical = validateMcpServers({
		a: stdio({ criticalTools: Array.from({ length: 65 }, (_, i) => `t${i}`) }),
	});
	assert.equal(tooManyCritical.servers.length, 0);
	assert.match(tooManyCritical.errors[0]?.message ?? "", /最多 64 项/);

	const maxCritical = validateMcpServers({
		a: stdio({ criticalTools: Array.from({ length: 64 }, (_, i) => `t${i}`) }),
	});
	assert.deepEqual(maxCritical.errors, [], "64 项应当通过");
});

test("appendTools：缺省 []、去重、不要求出现在 includeTools、拒绝空串；视图与写回保留", () => {
	const result = validateMcpServers({
		memory_lab: stdio({
			includeTools: ["catalog", "note"],
			appendTools: ["note", "note", "propose_edit"],
		}),
	});
	assert.deepEqual(result.errors, []);
	assert.deepEqual(result.servers[0]?.includeTools, ["catalog", "note"]);
	assert.deepEqual(result.servers[0]?.appendTools, ["note", "propose_edit"], "去重且不要求与 includeTools 一致");

	const empty = validateMcpServers({ a: stdio({ appendTools: [""] }) });
	assert.equal(empty.servers.length, 0);
	assert.match(empty.errors[0]?.message ?? "", /空字符串/);

	assert.equal(
		writeMcpConfig(
			{ servers: { memory_lab: stdio({ includeTools: ["catalog", "note"], appendTools: ["note"] }) } },
			env,
		).ok,
		true,
	);
	const view = maskedConfigView(env).servers[0]!;
	assert.deepEqual(view.appendTools, ["note"], "GET 视图带 appendTools");
	// 设置页原样 PUT 回视图：appendTools 不丢
	assert.equal(writeMcpConfig({ servers: { memory_lab: view } }, env).ok, true);
	assert.deepEqual(readMcpConfig(env).servers[0]?.appendTools, ["note"]);
});

test("criticalTools：缺省 []、去重、拒绝空串、不要求出现在 includeTools 里；视图与写回保留", () => {
	const result = validateMcpServers({
		memory_lab: stdio({
			includeTools: ["catalog", "apply_proposal"],
			criticalTools: ["apply_proposal", "apply_proposal"],
		}),
	});
	assert.deepEqual(result.errors, []);
	assert.deepEqual(
		result.servers[0]?.criticalTools,
		["apply_proposal"],
		"去重且不要求与 includeTools 一致",
	);

	const empty = validateMcpServers({ a: stdio({ criticalTools: [""] }) });
	assert.equal(empty.servers.length, 0);
	assert.match(empty.errors[0]?.message ?? "", /空字符串/);

	assert.equal(
		writeMcpConfig(
			{
				servers: {
					memory_lab: stdio({
						includeTools: ["catalog", "apply_proposal"],
						appendTools: ["apply_proposal"],
						criticalTools: ["apply_proposal"],
					}),
				},
			},
			env,
		).ok,
		true,
	);
	const view = maskedConfigView(env).servers[0]!;
	assert.deepEqual(view.criticalTools, ["apply_proposal"], "GET 视图带 criticalTools");
	// 设置页原样 PUT 回视图：criticalTools 不丢
	assert.equal(writeMcpConfig({ servers: { memory_lab: view } }, env).ok, true);
	assert.deepEqual(readMcpConfig(env).servers[0]?.criticalTools, ["apply_proposal"]);
});

test("${VAR}：展开 process.env；展开不到 → missingEnv；不碰 command", () => {
	const raw = {
		servers: {
			remote: {
				transport: "http",
				url: "http://127.0.0.1:8765/mcp",
				headers: { Authorization: "Bearer ${MCP_TEST_TOKEN}" },
				env: { PLAIN: "${MCP_TEST_TOKEN}-suffix" },
			},
		},
	};
	writeMcpConfig(raw, env);

	const missing = readMcpConfig({ ...env });
	assert.deepEqual(missing.missingEnv, [{ id: "remote", vars: ["MCP_TEST_TOKEN"] }]);
	assert.deepEqual(missingEnvVarsOf(missing.servers[0]!, {}), ["MCP_TEST_TOKEN"]);

	const resolved = readMcpConfig({ ...env, MCP_TEST_TOKEN: "secret" });
	assert.deepEqual(resolved.missingEnv, []);
	const server = resolved.servers[0]!;
	const values = resolveMcpServerValues(server, { MCP_TEST_TOKEN: "secret" });
	assert.deepEqual(values.headers, { Authorization: "Bearer secret" });
	assert.deepEqual(values.env, { PLAIN: "secret-suffix" });

	assert.deepEqual(expandMcpValue("a-${X}-${Y}", { X: "1" }), {
		value: "a-1-${Y}",
		missing: ["Y"],
	});
});

test("掩码往返：GET 视图只回 ***；PUT 的 *** 保留旧值，删 key 即清空", () => {
	writeMcpConfig(
		{
			servers: {
				filesystem: stdio({
					env: { SOME_TOKEN: "${SOME_TOKEN}", PLAIN: "hello" },
					headers: { Authorization: "Bearer ${SOME_TOKEN}" },
				}),
			},
		},
		env,
	);

	const view = maskedConfigView(env);
	const server = view.servers[0]!;
	assert.deepEqual(server.env, { SOME_TOKEN: "***", PLAIN: "***" });
	assert.deepEqual(server.headers, { Authorization: "***" });
	assert.deepEqual(server.envKeys.sort(), ["PLAIN", "SOME_TOKEN"]);
	assert.deepEqual(server.headerKeys, ["Authorization"]);

	// 模拟设置页把视图原样 PUT 回来：*** 应还原成旧值，不落盘成字面量 ***
	const payload = {
		servers: Object.fromEntries(view.servers.map((item) => [item.id, item])),
	};
	const written = writeMcpConfig(payload, env);
	assert.equal(written.ok, true);
	const reread = readMcpConfig({ ...env, SOME_TOKEN: "real" }).servers[0]!;
	assert.equal(reread.env.SOME_TOKEN, "${SOME_TOKEN}");
	assert.equal(reread.env.PLAIN, "hello");
	assert.equal(reread.headers.Authorization, "Bearer ${SOME_TOKEN}");

	// 删 key 即清空；旧配置里没有的 *** 不写进去
	const cleared = writeMcpConfig(
		{ servers: { filesystem: stdio({ env: { SOME_TOKEN: "***" }, headers: {} }) } },
		env,
	);
	assert.equal(cleared.ok, true);
	const afterClear = readMcpConfig(env).servers[0]!;
	assert.equal(afterClear.env.SOME_TOKEN, "${SOME_TOKEN}");
	assert.deepEqual(afterClear.headers, {});
});

test("原子写：落盘是整份 JSON，不留临时文件；校验失败不覆盖旧文件", () => {
	const ok = writeMcpConfig({ servers: { a: stdio() } }, env);
	assert.equal(ok.ok, true);
	const parsed = JSON.parse(readFileSync(path, "utf8")) as { servers: Record<string, unknown> };
	assert.ok(parsed.servers.a);
	assert.deepEqual(
		readdirSync(root).filter((name) => name.includes(".tmp-")),
		[],
		"临时文件应已被 rename 掉",
	);

	const before = readFileSync(path, "utf8");
	const bad = writeMcpConfig({ servers: { b: { transport: "stdio" } } }, env);
	assert.equal(bad.ok, false);
	assert.equal(readFileSync(path, "utf8"), before, "校验失败不写文件");
});

test("坏 JSON / 缺 servers：read 不抛，invalid 里报 (config)", () => {
	writeFileSync(path, "not json", "utf8");
	const broken = readMcpConfig(env);
	assert.deepEqual(broken.servers, []);
	assert.equal(broken.invalid[0]?.id, "(config)");
	assert.match(broken.invalid[0]?.message ?? "", /JSON/);

	writeFileSync(path, JSON.stringify({ nope: [] }), "utf8");
	const noServers = readMcpConfig(env);
	assert.match(noServers.invalid[0]?.message ?? "", /servers/);

	rmSync(path, { force: true });
	const missing = readMcpConfig(env);
	assert.deepEqual(missing.servers, []);
	assert.deepEqual(missing.invalid, []);
	assert.equal(missing.enabled, true);
});

test("env / headers 不安全 key：校验失败、不写文件、GET 视图不回显", () => {
	const unsafeMap = (key: string): Record<string, string> => Object.fromEntries([[key, "x"]]);
	for (const key of ["__proto__", "constructor", "prototype"]) {
		const envResult = validateMcpServers({ a: stdio({ env: unsafeMap(key) }) });
		assert.equal(envResult.servers.length, 0, `env.${key}`);
		assert.match(envResult.errors[0]?.message ?? "", /不安全/, `env.${key}`);
		const headerResult = validateMcpServers({ a: stdio({ headers: unsafeMap(key) }) });
		assert.equal(headerResult.servers.length, 0, `headers.${key}`);
		assert.match(headerResult.errors[0]?.message ?? "", /不安全/, `headers.${key}`);
	}

	// 校验失败一条都不写：旧文件逐字节不动
	assert.equal(writeMcpConfig({ servers: { a: stdio() } }, env).ok, true);
	const before = readFileSync(path, "utf8");
	for (const key of ["__proto__", "constructor", "prototype"]) {
		const written = writeMcpConfig({ servers: { a: stdio({ env: unsafeMap(key) }) } }, env);
		assert.equal(written.ok, false, key);
	}
	assert.equal(readFileSync(path, "utf8"), before, "校验失败不写文件");

	// 手写坏配置：该 server 进 invalid，GET 视图的 servers 不出现，也不回显 key
	writeFileSync(
		path,
		JSON.stringify({ servers: { bad: stdio({ env: unsafeMap("__proto__") }) } }),
		"utf8",
	);
	const view = maskedConfigView(env);
	assert.equal(view.servers.length, 0);
	assert.equal(view.invalid.length, 1);
	assert.ok(!JSON.stringify(view.servers).includes("__proto__"));
});

test("读缓存：文件内容变了（mtime+size）能重新解析", async () => {
	writeMcpConfig({ servers: { a: stdio() } }, env);
	assert.equal(readMcpConfig(env).servers.length, 1);
	await new Promise((resolve) => setTimeout(resolve, 10));
	writeMcpConfig({ servers: { a: stdio(), b: stdio() } }, env);
	assert.equal(readMcpConfig(env).servers.length, 2);
});
