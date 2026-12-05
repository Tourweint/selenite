import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { Hono } from "hono";
import {
	generateCustomId,
	normalizeCustomExecutors,
	parseCustomExecutorInput,
	withCustomExecutor,
} from "./custom-executor.ts";
import {
	executorForDelegation,
	executorView,
	readExecutorConfig,
	writeExecutorConfigFull,
} from "./executor-config.ts";
import { mountExecutorApi } from "./executor-mount.ts";

const createdDirs: string[] = [];
after(() => {
	for (const dir of createdDirs) rmSync(dir, { recursive: true, force: true });
});

function tempPath(): string {
	const dir = mkdtempSync(join(tmpdir(), "custom-executor-"));
	createdDirs.push(dir);
	return join(dir, "executor.json");
}

function validDef(over: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		label: "My CLI",
		command: "mycli",
		args: ["-p", "{prompt}"],
		promptMode: "arg",
		output: { format: "text" },
		...over,
	};
}

/** 挂载端点并临时改写 process.env；结束后原样恢复。 */
async function withProcessEnv<T>(
	vars: Record<string, string | undefined>,
	fn: () => Promise<T>,
): Promise<T> {
	const previous = new Map<string, string | undefined>();
	for (const [key, value] of Object.entries(vars)) {
		previous.set(key, process.env[key]);
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	try {
		return await fn();
	} finally {
		for (const [key, value] of previous) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
}

function request(
	app: Hono,
	method: string,
	path: string,
	body?: unknown,
): Response | Promise<Response> {
	return app.request(path, {
		method,
		headers: { "content-type": "application/json" },
		...(body === undefined ? {} : { body: JSON.stringify(body) }),
	});
}

interface RawExecutorFile {
	employee?: string;
	loaded?: string[];
	custom?: { id?: string; label?: string }[];
	profiles?: Record<string, { bin?: string }>;
}

function rawConfig(path: string): RawExecutorFile {
	if (!existsSync(path)) return {};
	return JSON.parse(readFileSync(path, "utf8")) as RawExecutorFile;
}

/* ── 纯函数：id 生成与定义校验 ─────────────────────────────────── */

test("id 生成：label slug、冲突加 -2、中文 label 有兜底", () => {
	assert.equal(generateCustomId("My CLI", []), "my-cli");
	assert.equal(generateCustomId("My CLI", ["my-cli"]), "my-cli-2");
	assert.equal(generateCustomId("My CLI", ["my-cli", "my-cli-2"]), "my-cli-3");
	assert.equal(generateCustomId("我的 CLI", []), "cli");
	assert.match(generateCustomId("123", []), /^[a-z][a-z0-9-]{0,31}$/);
});

test("定义校验：合法定义通过；id 形状 / 冲突 / 占位符 / 输出 / 数值越界 400", () => {
	const ok = parseCustomExecutorInput(validDef(), { reservedIds: ["codex"] });
	assert.equal(ok.ok, true);
	if (ok.ok) {
		assert.equal(ok.value.id, "my-cli");
		assert.deepEqual(ok.value.args, ["-p", "{prompt}"]);
	}

	const cases: [string, Record<string, unknown>][] = [
		["显式 id 形状不对", validDef({ id: "Bad_ID" })],
		["id 撞内置", validDef({ id: "codex" })],
		["arg 模式没有 {prompt}", validDef({ args: ["-p"] })],
		["arg 模式两个 {prompt}", validDef({ args: ["{prompt}", "{prompt}"] })],
		["stdin 模式仍带 {prompt}", validDef({ promptMode: "stdin" })],
		["modelArgs 缺 {model}", validDef({ modelArgs: ["--model"] })],
		["output json 缺 field", validDef({ output: { format: "json" } })],
		["output 格式未知", validDef({ output: { format: "yaml" } })],
		["timeoutS 越界", validDef({ timeoutS: 10 })],
		["permissions 键非法", validDef({ permissions: { admin: ["--x"] } })],
		["args 超过 32 项", validDef({ args: Array.from({ length: 33 }, () => "x") })],
		["models 超过 50 项", validDef({ models: Array.from({ length: 51 }, (_, i) => `m${i}`) })],
		["label 为空", validDef({ label: "  " })],
		["command 为空", validDef({ command: "" })],
		["stdout 非法", validDef({ stdout: "buffer" })],
	];
	for (const [name, input] of cases) {
		const parsed = parseCustomExecutorInput(input, { reservedIds: ["codex"] });
		assert.equal(parsed.ok, false, `${name} 应该被拒绝`);
	}
});

test("读文件归一：坏条目丢弃，好条目保留（坏文件不拖垮派活）", () => {
	const defs = normalizeCustomExecutors(
		[
			validDef({ id: "good-one" }),
			validDef({ id: "Bad_ID" }),
			validDef({ id: "good-one" }),
			validDef({ id: "good-two" }),
		],
		["codex"],
	);
	assert.deepEqual(
		defs.map((def) => def.id),
		["good-one", "good-two"],
	);
	assert.deepEqual(normalizeCustomExecutors(undefined, []), []);
	assert.deepEqual(normalizeCustomExecutors({ not: "array" }, []), []);
});

/* ── 端点：自定义 CRUD ────────────────────────────────────────── */

test("自定义 CRUD：创建即加载、id 冲突加 -2、更新、删除默认回 pool", async () => {
	const path = tempPath();
	await withProcessEnv(
		{
			EXECUTOR_CONFIG_PATH: path,
			CHANCELLOR_EMPLOYEE: undefined,
			EXECUTOR_PLUGINS: undefined,
			EXECUTOR_CUSTOM: undefined,
		},
		async () => {
			const app = new Hono();
			mountExecutorApi(app);

			const created = await request(
				app,
				"POST",
				"/api/v1/agent/executor/custom",
				validDef(),
			);
			assert.equal(created.status, 200);
			let view = (await created.json()) as {
				kinds: { id: string; loaded: boolean; selectable: boolean; origin: string }[];
				profiles: Record<string, unknown>;
			};
			const first = view.kinds.find((kind) => kind.id === "my-cli");
			assert.equal(first?.origin, "custom");
			assert.equal(first?.loaded, true);
			assert.equal(first?.selectable, true);
			assert.equal(rawConfig(path).custom?.length, 1);

			// 同 label 再建一个：id 加 -2。
			const second = await request(
				app,
				"POST",
				"/api/v1/agent/executor/custom",
				validDef(),
			);
			assert.equal(second.status, 200);
			view = (await second.json()) as typeof view;
			assert.ok(view.kinds.some((kind) => kind.id === "my-cli-2"));

			// 非法定义 400，不落盘。
			const bad = await request(
				app,
				"POST",
				"/api/v1/agent/executor/custom",
				validDef({ args: ["-p"] }),
			);
			assert.equal(bad.status, 400);
			assert.equal(rawConfig(path).custom?.length, 2);

			// 切默认到自定义；更新定义（id 不可改）不影响 loaded。
			const setDefault = await request(app, "PUT", "/api/v1/agent/executor", {
				employee: "my-cli",
				profiles: { "my-cli": { model: "m1", permission: "edit" } },
			});
			assert.equal(setDefault.status, 200);

			const updated = await request(
				app,
				"PUT",
				"/api/v1/agent/executor/custom/my-cli",
				validDef({ label: "Renamed CLI" }),
			);
			assert.equal(updated.status, 200);
			const updatedView = (await updated.json()) as {
				employee: string;
				kinds: { id: string; label: string; loaded: boolean }[];
			};
			assert.equal(updatedView.employee, "my-cli");
			const renamed = updatedView.kinds.find((kind) => kind.id === "my-cli");
			assert.equal(renamed?.label, "Renamed CLI");
			assert.equal(renamed?.loaded, true);

			// 更新时改 id → 400。
			const changeId = await request(
				app,
				"PUT",
				"/api/v1/agent/executor/custom/my-cli",
				validDef({ id: "other-id" }),
			);
			assert.equal(changeId.status, 400);

			// 删除默认：custom + loaded + profile 一起删，employee 回 pool。
			const deleted = await request(
				app,
				"DELETE",
				"/api/v1/agent/executor/custom/my-cli",
			);
			assert.equal(deleted.status, 200);
			const after = (await deleted.json()) as {
				employee: string;
				kinds: { id: string }[];
				profiles: Record<string, unknown>;
			};
			assert.equal(after.employee, "pool");
			assert.equal(after.kinds.some((kind) => kind.id === "my-cli"), false);
			assert.equal(after.profiles["my-cli"], undefined);
			assert.equal(rawConfig(path).loaded?.includes("my-cli"), false);

			const missing = await request(
				app,
				"DELETE",
				"/api/v1/agent/executor/custom/my-cli",
			);
			assert.equal(missing.status, 400);
		},
	);
});

test("自定义开关：EXECUTOR_CUSTOM=false 时写端点 400，定义不丢", async () => {
	const path = tempPath();
	const seeded = readExecutorConfig({ EXECUTOR_CONFIG_PATH: path });
	writeExecutorConfigFull(withCustomExecutor(seeded, {
		id: "my-cli",
		label: "My CLI",
		command: "mycli",
		args: ["{prompt}"],
		promptMode: "arg",
		output: { format: "text" },
	}), { EXECUTOR_CONFIG_PATH: path });

	await withProcessEnv(
		{ EXECUTOR_CONFIG_PATH: path, EXECUTOR_CUSTOM: "false" },
		async () => {
			const app = new Hono();
			mountExecutorApi(app);
			const get = await app.request("/api/v1/agent/executor");
			const view = (await get.json()) as {
				employee: string;
				kinds: { id: string }[];
			};
			assert.equal(view.kinds.some((kind) => kind.id === "my-cli"), false);

			for (const [method, url] of [
				["POST", "/api/v1/agent/executor/custom"],
				["PUT", "/api/v1/agent/executor/custom/my-cli"],
				["DELETE", "/api/v1/agent/executor/custom/my-cli"],
				["POST", "/api/v1/agent/executor/custom/test"],
			] as const) {
				const response = await request(app, method, url, validDef());
				assert.equal(response.status, 400, `${method} ${url} 应 400`);
			}
			// 定义仍在文件里（关掉再开原样回来）。
			assert.equal(rawConfig(path).custom?.length, 1);
			assert.equal(executorForDelegation().employee, "pool");
		},
	);
});

test("端点：load Qoder + bin；unload 后默认回 pool、profile 保留", async () => {
	const path = tempPath();
	await withProcessEnv(
		{
			EXECUTOR_CONFIG_PATH: path,
			CHANCELLOR_EMPLOYEE: undefined,
			EXECUTOR_PLUGINS: undefined,
			EXECUTOR_CUSTOM: undefined,
		},
		async () => {
			const app = new Hono();
			mountExecutorApi(app);

			const loaded = await request(app, "POST", "/api/v1/agent/executor/load", {
				id: "qoder-cn",
				bin: "C:/qoder/qoderclicn.exe",
			});
			assert.equal(loaded.status, 200);
			let view = (await loaded.json()) as {
				employee: string;
				kinds: { id: string; loaded: boolean; selectable: boolean }[];
				profiles: Record<string, { bin?: string }>;
			};
			const kind = view.kinds.find((item) => item.id === "qoder-cn");
			assert.equal(kind?.loaded, true);
			assert.equal(kind?.selectable, true);
			assert.equal(view.profiles["qoder-cn"]?.bin, "C:/qoder/qoderclicn.exe");

			// 切默认到 Qoder（已加载才能选）。
			const setDefault = await request(app, "PUT", "/api/v1/agent/executor", {
				employee: "qoder-cn",
			});
			assert.equal(setDefault.status, 200);

			const unloaded = await request(
				app,
				"POST",
				"/api/v1/agent/executor/unload",
				{ id: "qoder-cn" },
			);
			assert.equal(unloaded.status, 200);
			view = (await unloaded.json()) as typeof view;
			assert.equal(view.employee, "pool");
			assert.equal(
				view.kinds.find((item) => item.id === "qoder-cn")?.loaded,
				false,
			);
			assert.equal(view.profiles["qoder-cn"]?.bin, "C:/qoder/qoderclicn.exe");

			// 固定条目 / 未知 id / 非法 bin 一律 400。
			for (const body of [
				{ id: "pool" },
				{ id: "host" },
				{ id: "phone" },
				{ id: "no-such-cli" },
				{ id: "qoder-cn", bin: "x".repeat(513) },
				{ id: "qoder-cn", bin: "a\u0000b" },
			]) {
				const bad = await request(app, "POST", "/api/v1/agent/executor/load", body);
				assert.equal(bad.status, 400, JSON.stringify(body).slice(0, 40));
			}
			const unloadPool = await request(
				app,
				"POST",
				"/api/v1/agent/executor/unload",
				{ id: "pool" },
			);
			assert.equal(unloadPool.status, 400);
		},
	);
});

test("EXECUTOR_PLUGINS=false：Qoder 恢复可选，load / unload 端点 400", async () => {
	const path = tempPath();
	await withProcessEnv(
		{
			EXECUTOR_CONFIG_PATH: path,
			EXECUTOR_PLUGINS: "false",
			CHANCELLOR_EMPLOYEE: undefined,
		},
		async () => {
			const app = new Hono();
			mountExecutorApi(app);
			const view = executorView();
			const qoder = view.kinds.find((kind) => kind.id === "qoder-cn");
			assert.equal(qoder?.loaded, true);
			assert.equal(qoder?.selectable, true);

			for (const [url, body] of [
				["/api/v1/agent/executor/load", { id: "qoder-cn" }],
				["/api/v1/agent/executor/unload", { id: "qoder-cn" }],
			] as const) {
				const response = await request(app, "POST", url, body);
				assert.equal(response.status, 400, `${url} 应 400`);
			}
			// PUT 仍可把 Qoder 设为默认（静态清单口径）。
			const put = await request(app, "PUT", "/api/v1/agent/executor", {
				employee: "qoder-cn",
			});
			assert.equal(put.status, 200);
		},
	);
});

test("草稿自检：解析 command 并跑 doctorArgs；非法定义 400", async () => {
	const path = tempPath();
	await withProcessEnv(
		{
			EXECUTOR_CONFIG_PATH: path,
			CHANCELLOR_EMPLOYEE: undefined,
			EXECUTOR_PLUGINS: undefined,
			EXECUTOR_CUSTOM: undefined,
		},
		async () => {
			const app = new Hono();
			mountExecutorApi(app);

			const ok = await request(
				app,
				"POST",
				"/api/v1/agent/executor/custom/test",
				validDef({
					command: process.execPath,
					args: ["{prompt}"],
					doctorArgs: ["--version"],
				}),
			);
			assert.equal(ok.status, 200);
			const result = (await ok.json()) as {
				ok: boolean;
				path: string | null;
				version: string | null;
				elapsedMs: number;
				message: string;
			};
			assert.equal(result.ok, true);
			assert.ok(result.path);
			assert.match(result.version ?? "", /^v\d+/);
			assert.ok(result.elapsedMs >= 0);
			// 自检不写配置。
			assert.equal(rawConfig(path).custom, undefined);

			const bad = await request(
				app,
				"POST",
				"/api/v1/agent/executor/custom/test",
				validDef({ args: ["-p"] }),
			);
			assert.equal(bad.status, 400);
		},
	);
});
