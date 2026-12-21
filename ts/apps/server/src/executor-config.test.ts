import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { Hono } from "hono";
import {
	executorConfigEnabled,
	executorForDelegation,
	executorLabel,
	executorLine,
	executorRuntimeIssue,
	executorSummary,
	executorView,
	isLoadedExecutorId,
	isKnownExecutorId,
	isSelectableExecutorKind,
	parseExecutorInput,
	readExecutorConfig,
	writeExecutorConfig,
	writeExecutorConfigFull,
	type CustomExecutorDef,
} from "./executor-config.ts";
import {
	withoutLoadedExecutor,
	withCustomExecutor,
} from "./custom-executor.ts";
import { mountExecutorApi } from "./executor-mount.ts";

const createdDirs: string[] = [];
after(() => {
	for (const dir of createdDirs) rmSync(dir, { recursive: true, force: true });
});

/** 一张真实的 1×1 PNG（透明像素）；头像校验与 partners 同一把尺子。 */
const VALID_PNG =
	"data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

function tempPath(): string {
	const dir = mkdtempSync(join(tmpdir(), "executor-config-"));
	createdDirs.push(dir);
	return join(dir, "executor.json");
}

test("没有文件：回落 env（执行器 / 模型 / 权限）", () => {
	const env = {
		CHANCELLOR_EMPLOYEE: "codex",
		CHANCELLOR_CODEX_MODEL: "gpt-x",
		CHANCELLOR_CODEX_PERMISSION: "edit",
		EXECUTOR_CONFIG_PATH: tempPath(),
	};
	const config = readExecutorConfig(env);
	assert.equal(config.employee, "codex");
	assert.equal(config.profiles.codex?.model, "gpt-x");
	assert.equal(config.profiles.codex?.permission, "edit");
	assert.equal(executorForDelegation(env).employee, "codex");
});

test("写入后读回：执行器与 profile 生效，且换了默认只影响新单（函数不缓存旧值）", () => {
	const env = { EXECUTOR_CONFIG_PATH: tempPath() };
	writeExecutorConfig(
		{
			employee: "claude-code",
			profiles: { "claude-code": { model: "opus", permission: "read" } },
		},
		env,
	);
	const config = readExecutorConfig(env);
	assert.equal(config.employee, "claude-code");
	assert.equal(config.profiles["claude-code"]?.model, "opus");
	assert.equal(config.profiles["claude-code"]?.permission, "read");
	assert.deepEqual(executorForDelegation(env).profile, {
		model: "opus",
		permission: "read",
	});

	// 文件里显式空串 = 跟随 CLI 自己的配置，不能回落成 env 默认。
	writeExecutorConfig(
		{
			employee: "opencode",
			profiles: { opencode: { model: "", permission: "full" } },
		},
		env,
	);
	const second = executorForDelegation(env);
	assert.equal(second.employee, "opencode");
	assert.equal(second.profile.model, "");
	assert.equal(second.profile.permission, "full");
});

test("EXECUTOR_CONFIG=false：文件存在也不读，一律 env", () => {
	const path = tempPath();
	writeFileSync(
		path,
		JSON.stringify({ employee: "codex", profiles: {} }),
		"utf8",
	);
	const env = {
		EXECUTOR_CONFIG: "false",
		CHANCELLOR_EMPLOYEE: "codebuddy",
		EXECUTOR_CONFIG_PATH: path,
	};
	assert.equal(executorConfigEnabled(env), false);
	const config = readExecutorConfig(env);
	assert.equal(config.employee, "codebuddy");
});

test("PUT 校验：手机/MCP 不可从界面选；权限与模型类型不对 400", () => {
	const env = { EXECUTOR_CONFIG_PATH: tempPath() };
	const current = readExecutorConfig(env);
	assert.equal(parseExecutorInput({ employee: "phone" }, current).ok, false);
	assert.equal(parseExecutorInput({ employee: "codex" }, current).ok, true);
	assert.equal(
		parseExecutorInput(
			{ employee: "codex", profiles: { codex: { permission: "root" } } },
			current,
		).ok,
		false,
	);
	assert.equal(
		parseExecutorInput(
			{ employee: "codex", profiles: { codex: { model: 1 } } },
			current,
		).ok,
		false,
	);
	assert.equal(
		parseExecutorInput(
			{ employee: "codex", profiles: { codex: { model: "gpt", permission: "edit" } } },
			current,
		).ok,
		true,
	);
	// 2026-11-19：本机池的 providerId 可选；形状不对 400。
	assert.equal(
		parseExecutorInput(
			{
				employee: "pool",
				profiles: { pool: { model: "cheap", providerId: "bailian" } },
			},
			current,
		).ok,
		true,
	);
	assert.equal(
		parseExecutorInput(
			{ employee: "pool", profiles: { pool: { providerId: 1 } } },
			current,
		).ok,
		false,
	);
});

test("本机池留空 = 跟随默认（2026-11-19 模型分工）：模型 + 供应商路由进建单快照", () => {
	const env = {
		CHANCELLOR_EMPLOYEE: "pool",
		EXECUTOR_CONFIG_PATH: tempPath(),
	};
	const out = executorForDelegation(env, {
		currentModel: () => ({ provider: "bailian", modelId: "cheap-fast" }),
		modelRoute: () => ({ baseUrl: "https://provider.example/v1", keyEnv: "PROVIDER_KEY" }),
	});
	assert.deepEqual(out, {
		employee: "pool",
		profile: {
			model: "cheap-fast",
			modelRoute: { baseUrl: "https://provider.example/v1", keyEnv: "PROVIDER_KEY" },
		},
	});
});

test("本机池显式模型优先于默认；providerId 决定路由", () => {
	const env = { EXECUTOR_CONFIG_PATH: tempPath() };
	writeExecutorConfig(
		{
			employee: "pool",
			profiles: {
				pool: { model: "work-model", providerId: "other" },
			},
		},
		env,
	);
	let asked: { providerId: string | null; modelId: string } | null = null;
	const out = executorForDelegation(env, {
		currentModel: () => ({ provider: "bailian", modelId: "default-model" }),
		modelRoute: (providerId, modelId) => {
			asked = { providerId, modelId };
			return { baseUrl: "https://other.example/v1", keyEnv: "OTHER_KEY" };
		},
	});
	assert.deepEqual(asked, { providerId: "other", modelId: "work-model" });
	assert.deepEqual(out.profile, {
		model: "work-model",
		modelRoute: { baseUrl: "https://other.example/v1", keyEnv: "OTHER_KEY" },
	});
});

test("EXECUTOR_NATIVE_FOLLOW_DEFAULT=false：池留空回到启动 env（旧行为）", () => {
	const env = {
		EXECUTOR_CONFIG_PATH: tempPath(),
		EXECUTOR_NATIVE_FOLLOW_DEFAULT: "false",
	};
	assert.deepEqual(executorForDelegation(env, {
		currentModel: () => ({ provider: "bailian", modelId: "default-model" }),
	}), { employee: "pool", profile: {} });

	// 2026-11-23：native 退役；历史 env 值映射到 pool，不再有第二套运行时。
	assert.deepEqual(executorForDelegation(
		{ ...env, CHANCELLOR_EMPLOYEE: "native" },
		{ currentModel: () => ({ provider: "bailian", modelId: "default-model" }) },
	), { employee: "pool", profile: {} });

	// 显式空串仍原样带上：语义是"不做覆盖"。
	writeExecutorConfig({ employee: "pool", profiles: { pool: { model: "" } } }, env);
	assert.deepEqual(executorForDelegation(env), {
		employee: "pool",
		profile: { model: "" },
	});
});

test("老配置迁移：employee/profiles 里的 native 读成 pool，设置不丢", () => {
	const env = { EXECUTOR_CONFIG_PATH: tempPath() };
	// 直接写一份旧形状（2026-11-23 之前可能落盘的文件）。
	writeFileSync(
		env.EXECUTOR_CONFIG_PATH,
		JSON.stringify({
			employee: "native",
			profiles: { native: { model: "work-model", providerId: "other" } },
		}),
		"utf8",
	);
	const config = readExecutorConfig(env);
	assert.equal(config.employee, "pool");
	assert.deepEqual(config.profiles.pool, { model: "work-model", providerId: "other" });

	// 显式 pool 存在时优先于旧 native 段。
	writeFileSync(
		env.EXECUTOR_CONFIG_PATH,
		JSON.stringify({
			employee: "native",
			profiles: {
				native: { model: "old" },
				pool: { model: "new" },
			},
		}),
		"utf8",
	);
	assert.deepEqual(readExecutorConfig(env).profiles.pool, { model: "new" });
});

test("本机池显式模型找不到供应商：只带模型名（回落启动 env 的地址 / key）", () => {
	const env = { EXECUTOR_CONFIG_PATH: tempPath() };
	writeExecutorConfig(
		{ employee: "pool", profiles: { pool: { model: "unknown-model" } } },
		env,
	);
	assert.deepEqual(
		executorForDelegation(env, { modelRoute: () => null }),
		{ employee: "pool", profile: { model: "unknown-model" } },
	);
});

test("phone 由 env 指定时视图锁定并说明原因", () => {
	const env = {
		CHANCELLOR_EMPLOYEE: "phone",
		EXECUTOR_CONFIG_PATH: tempPath(),
	};
	const view = executorView(env);
	assert.equal(view.employee, "phone");
	assert.equal(view.locked, true);
	assert.match(view.lockedReason ?? "", /CHANCELLOR_EMPLOYEE/);
	// phone 是部署形态，不参与 profiles。
	assert.equal(view.profiles.phone, undefined);
});

test("四档开关：host 只在 host / both 档可选；默认存 host 而档没开时明确失败", () => {
	const baseEnv = (runtime: string): NodeJS.ProcessEnv => ({
		AGENT_FLAGS_PATH: tempPath(),
		EXECUTOR_CONFIG_PATH: tempPath(),
		WORKER_RUNTIME: runtime,
	});

	const poolEnv = baseEnv("pool");
	assert.equal(isSelectableExecutorKind("host", poolEnv), false, "只池档不能从界面选 host");
	assert.equal(
		parseExecutorInput({ employee: "host" }, readExecutorConfig(poolEnv), poolEnv).ok,
		false,
	);
	const poolHost = executorView(poolEnv).kinds.find((kind) => kind.id === "host");
	assert.ok(poolHost, "单档 pool 时 kinds 仍列出 host（2026-12-05 双运行时方案 §七）");
	assert.equal(poolHost!.selectable, false, "卡片区仍按运行时是否已开算");
	assert.equal(poolHost!.defaultable, true, "host 恒可设为默认（服务端会自动写 both）");
	assert.equal(
		parseExecutorInput({ employee: "host" }, readExecutorConfig(poolEnv), poolEnv, {
			allowHostWithoutRuntime: true,
		}).ok,
		true,
		"PUT 走自动 both 时放宽 host 的运行时门槛（其余校验不放）",
	);

	const hostEnv = baseEnv("host");
	assert.equal(isSelectableExecutorKind("host", hostEnv), true);
	assert.equal(
		parseExecutorInput({ employee: "host" }, readExecutorConfig(hostEnv), hostEnv).ok,
		true,
	);
	assert.equal(
		executorView(hostEnv).kinds.find((kind) => kind.id === "host")?.selectable,
		true,
	);

	const bothEnv = baseEnv("both");
	assert.equal(isSelectableExecutorKind("host", bothEnv), true, "both 档两个都选");
	assert.equal(executorRuntimeIssue("pool", bothEnv), null);
	assert.equal(executorRuntimeIssue("host", bothEnv), null);

	// 默认执行器存 host、当前是只池档：派单明确失败，不静默换档。
	const hosted = baseEnv("pool");
	writeExecutorConfig({ employee: "host", profiles: {} }, hosted);
	const resolved = executorForDelegation(hosted);
	assert.equal(resolved.employee, "host", "设置里的默认原样读出来，不偷偷改成 pool");
	assert.equal(
		executorRuntimeIssue(resolved.employee, hosted),
		"派活失败：这个执行器没开，请派另一个。",
	);
	// off 档两个本机运行时都拦；外部 CLI 不归四档管。
	const offEnv = baseEnv("off");
	assert.match(executorRuntimeIssue("pool", offEnv) ?? "", /这个执行器没开/);
	assert.equal(executorRuntimeIssue("codex", offEnv), null);
	const offHost = executorView(offEnv).kinds.find((kind) => kind.id === "host");
	assert.ok(offHost, "off 档 kinds 仍列出 host（可设为默认会重开派活）");
	assert.equal(offHost!.selectable, false);
	assert.equal(offHost!.defaultable, true);
});

test("默认派给谁选 host：WORKER_RUNTIME=pool 时自动写 both，响应 restartRequired", async () => {
	const saved = {
		EXECUTOR_CONFIG_PATH: process.env.EXECUTOR_CONFIG_PATH,
		AGENT_FLAGS_PATH: process.env.AGENT_FLAGS_PATH,
		WORKER_RUNTIME: process.env.WORKER_RUNTIME,
	};
	const configPath = tempPath();
	const flagsPath = `${configPath}.flags.json`;
	process.env.EXECUTOR_CONFIG_PATH = configPath;
	process.env.AGENT_FLAGS_PATH = flagsPath;
	process.env.WORKER_RUNTIME = "pool";
	try {
		const app = new Hono();
		mountExecutorApi(app);
		const put = await app.request("/api/v1/agent/executor", {
			method: "PUT",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ employee: "host", profiles: { host: { model: "cheap" } } }),
		});
		assert.equal(put.status, 200);
		const view = (await put.json()) as {
			employee: string;
			restartRequired?: boolean;
			runtimeChanged?: string;
			kinds: Array<{ id: string; selectable: boolean; defaultable: boolean }>;
		};
		assert.equal(view.employee, "host");
		assert.equal(view.restartRequired, true);
		assert.equal(view.runtimeChanged, "both");
		assert.equal(readExecutorConfig(process.env).employee, "host");
		const flags = JSON.parse(readFileSync(flagsPath, "utf8")) as Record<string, string>;
		assert.equal(flags.WORKER_RUNTIME, "both", "开关先写 both");
		assert.equal(view.kinds.find((kind) => kind.id === "host")?.selectable, true);
	} finally {
		for (const [key, value] of Object.entries(saved)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
});

test("选 host 校验失败：400，executor 与 WORKER_RUNTIME 都不动", async () => {
	const saved = {
		EXECUTOR_CONFIG_PATH: process.env.EXECUTOR_CONFIG_PATH,
		AGENT_FLAGS_PATH: process.env.AGENT_FLAGS_PATH,
		WORKER_RUNTIME: process.env.WORKER_RUNTIME,
	};
	const configPath = tempPath();
	const flagsPath = `${configPath}.flags.json`;
	process.env.EXECUTOR_CONFIG_PATH = configPath;
	process.env.AGENT_FLAGS_PATH = flagsPath;
	process.env.WORKER_RUNTIME = "pool";
	try {
		const app = new Hono();
		mountExecutorApi(app);
		const put = await app.request("/api/v1/agent/executor", {
			method: "PUT",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				employee: "host",
				profiles: { host: { permission: "root" } },
			}),
		});
		assert.equal(put.status, 400);
		assert.equal(readExecutorConfig(process.env).employee, "pool", "executor 未写");
		assert.equal(existsSync(flagsPath), false, "开关也没写");
	} finally {
		for (const [key, value] of Object.entries(saved)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
});

test("选 host 开关写失败：400，executor 不动", async () => {
	const saved = {
		EXECUTOR_CONFIG_PATH: process.env.EXECUTOR_CONFIG_PATH,
		AGENT_FLAGS_PATH: process.env.AGENT_FLAGS_PATH,
		WORKER_RUNTIME: process.env.WORKER_RUNTIME,
	};
	const configPath = tempPath();
	// 把 flags 路径指到一个目录：setFlag 的原子写必然失败。
	const badFlags = mkdtempSync(join(tmpdir(), "executor-flags-dir-"));
	createdDirs.push(badFlags);
	process.env.EXECUTOR_CONFIG_PATH = configPath;
	process.env.AGENT_FLAGS_PATH = badFlags;
	process.env.WORKER_RUNTIME = "pool";
	try {
		const app = new Hono();
		mountExecutorApi(app);
		const put = await app.request("/api/v1/agent/executor", {
			method: "PUT",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ employee: "host", profiles: {} }),
		});
		assert.equal(put.status, 400);
		assert.equal(readExecutorConfig(process.env).employee, "pool", "开关失败不写 executor");
	} finally {
		for (const [key, value] of Object.entries(saved)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
});

test("端点：GET 读当前值，PUT 写文件并返回新视图；非法值 400", async () => {
	const prevPath = process.env.EXECUTOR_CONFIG_PATH;
	const prevEmployee = process.env.CHANCELLOR_EMPLOYEE;
	process.env.EXECUTOR_CONFIG_PATH = tempPath();
	process.env.CHANCELLOR_EMPLOYEE = "codebuddy";
	try {
		const app = new Hono();
		mountExecutorApi(app);

		const get = await app.request("/api/v1/agent/executor");
		assert.equal(get.status, 200);
		const before = (await get.json()) as {
			employee: string;
			kinds: unknown[];
		};
		assert.equal(before.employee, "codebuddy");
		assert.ok(Array.isArray(before.kinds));

		const put = await app.request("/api/v1/agent/executor", {
			method: "PUT",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				employee: "codex",
				profiles: { codex: { model: "gpt-x", permission: "edit" } },
			}),
		});
		assert.equal(put.status, 200);
		const after = (await put.json()) as {
			employee: string;
			profiles: Record<string, { model?: string; permission?: string }>;
		};
		assert.equal(after.employee, "codex");
		assert.equal(after.profiles.codex.model, "gpt-x");
		assert.equal(after.profiles.codex.permission, "edit");

		// 2026-11-19 模型分工：本机池的 providerId 能写能读；空串 = 不保留。
		const putPool = await app.request("/api/v1/agent/executor", {
			method: "PUT",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				employee: "pool",
				profiles: { pool: { model: "cheap", providerId: "bailian" } },
			}),
		});
		assert.equal(putPool.status, 200);
		const poolView = (await putPool.json()) as {
			profiles: Record<string, { model?: string; providerId?: string }>;
		};
		assert.equal(poolView.profiles.pool.model, "cheap");
		assert.equal(poolView.profiles.pool.providerId, "bailian");

		const bad = await app.request("/api/v1/agent/executor", {
			method: "PUT",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ employee: "codex", profiles: { codex: { permission: "root" } } }),
		});
		assert.equal(bad.status, 400);
	} finally {
		if (prevPath === undefined) delete process.env.EXECUTOR_CONFIG_PATH;
		else process.env.EXECUTOR_CONFIG_PATH = prevPath;
		if (prevEmployee === undefined) delete process.env.CHANCELLOR_EMPLOYEE;
		else process.env.CHANCELLOR_EMPLOYEE = prevEmployee;
	}
});

test("头像：存读 / 派单快照不带 / 非法拒绝 / EXECUTOR_AVATAR=false 忽略", () => {
	const env = { EXECUTOR_CONFIG_PATH: tempPath() };
	writeExecutorConfig(
		{ employee: "pool", profiles: { pool: { model: "cheap", avatar: VALID_PNG } } },
		env,
	);
	const config = readExecutorConfig(env);
	assert.equal(config.profiles.pool?.avatar, VALID_PNG);
	assert.equal(config.profiles.pool?.model, "cheap", "存头像不冲掉模型");
	assert.deepEqual(
		executorForDelegation(env).profile,
		{ model: "cheap" },
		"派单快照只重建 model/permission/bin，不复制 data URL",
	);

	const bad = parseExecutorInput(
		{ profiles: { pool: { avatar: "data:image/png;base64,AAAA" } } },
		config,
		env,
	);
	assert.equal(bad.ok, false, "非法 PNG 必须 400");
	const clear = parseExecutorInput({ profiles: { pool: { avatar: null } } }, config, env);
	assert.equal(clear.ok, true, "null = 清除");

	const offEnv = { EXECUTOR_CONFIG_PATH: env.EXECUTOR_CONFIG_PATH, EXECUTOR_AVATAR: "false" };
	const offView = executorView(offEnv);
	assert.equal(offView.avatarEnabled, false);
	assert.equal(offView.profiles.pool?.avatar, undefined, "关时读视图不下发头像");
	// PUT 忽略：同一路径再写一次，归一化会丢掉 avatar。
	writeExecutorConfig(
		{ employee: "pool", profiles: { pool: { avatar: VALID_PNG } } },
		offEnv,
	);
	assert.equal(readExecutorConfig(offEnv).profiles.pool?.avatar, undefined, "关时 PUT 忽略");
});

test("executorSummary / executorLine：派活的人和用户都能看到执行器/模型/权限", () => {	assert.equal(
		executorSummary("pool", { model: "cheap" }),
		"进程外运行时（模型 cheap）",
	);
	assert.equal(
		executorSummary("claude-code", { model: "opus", permission: "full" }),
		"Claude Code（模型 opus，权限 全权）",
	);
	assert.equal(
		executorSummary("codebuddy", { model: "deepseek-v4.1-flash" }),
		"CodeBuddy（模型 deepseek-v4.1-flash，权限 全权）",
	);

	const env = {
		EXECUTOR_CONFIG_PATH: tempPath(),
		CHANCELLOR_EMPLOYEE: "codex",
	};
	writeExecutorConfig(
		{ employee: "codex", profiles: { codex: { model: "gpt-x", permission: "edit" } } },
		env,
	);
	const line = executorLine(env);
	assert.match(line, /Codex CLI/);
	assert.match(line, /gpt-x/);
	assert.match(line, /可改/);
	assert.match(line, /派活默认交给/);
	assert.match(line, /换默认只影响新单/);

	// 本机池的三种口径（2026-11-19 模型分工）：跟随默认 / 显式 / 回滚。
	const poolEnv = { EXECUTOR_CONFIG_PATH: tempPath() };
	writeExecutorConfig({ employee: "pool", profiles: { pool: { model: "" } } }, poolEnv);
	assert.match(
		executorLine(poolEnv, {
			currentModel: () => ({ provider: "bailian", modelId: "cheap" }),
		}),
		/干活模型跟随默认（cheap）/,
	);
	writeExecutorConfig({ employee: "pool", profiles: { pool: { model: "work" } } }, poolEnv);
	assert.match(executorLine(poolEnv), /干活模型 work/);
	writeExecutorConfig({ employee: "pool", profiles: { pool: { model: "" } } }, poolEnv);
	assert.match(
		executorLine({ ...poolEnv, EXECUTOR_NATIVE_FOLLOW_DEFAULT: "false" }),
		/干活模型跟随启动 env/,
	);
});

test("豆包档：可选中、默认 DeepSeek V4.1 Flash、模型与权限写读一致", () => {
	const env = { EXECUTOR_CONFIG_PATH: tempPath() };
	assert.equal(
		parseExecutorInput({ employee: "doubao" }, readExecutorConfig(env)).ok,
		true,
	);
	writeExecutorConfig(
		{
			employee: "doubao",
			profiles: {
				doubao: {
					model: "person-deepseek-v4-pro-ga-260813",
					permission: "read",
				},
			},
		},
		env,
	);
	const config = readExecutorConfig(env);
	assert.equal(config.employee, "doubao");
	assert.deepEqual(config.profiles.doubao, {
		model: "person-deepseek-v4-pro-ga-260813",
		permission: "read",
	});
	assert.equal(
		executorSummary("doubao", {
			model: "person-deepseek-v4-1-flash-261017",
			permission: "full",
		}),
		"豆包 CLI（模型 person-deepseek-v4-1-flash-261017，权限 全权）",
	);

	// 没有文件 / 没有 env 时，豆包档的缺省就是 DeepSeek V4.1 Flash + 全权。
	const fresh = readExecutorConfig({ EXECUTOR_CONFIG_PATH: tempPath() });
	assert.deepEqual(fresh.profiles.doubao, {
		model: "person-deepseek-v4-1-flash-261017",
		permission: "full",
	});

	// 前端卡片数据源：kinds 里要有可选的豆包项与权限三段。
	const view = executorView({ EXECUTOR_CONFIG_PATH: tempPath() });
	const doubao = view.kinds.find((kind) => kind.id === "doubao");
	assert.equal(doubao?.selectable, true);
	assert.deepEqual(doubao?.permissions, ["read", "edit", "full"]);
	assert.match(doubao?.modelHint ?? "", /person-deepseek-v4-1-flash-261017/);
});

test("权限档按厂商收口（2026-11-23）：permissionOptions 只列该 CLI 实际支持的档", () => {
	const view = executorView({ EXECUTOR_CONFIG_PATH: tempPath() });
	const optionsOf = (id: string) =>
		view.kinds.find((kind) => kind.id === id)?.permissionOptions;

	// 豆包：两段，没有只读；label 用厂商自己的档名。
	assert.deepEqual(
		optionsOf("doubao")?.map((option) => [option.value, option.label]),
		[
			["edit", "风险确认"],
			["full", "全部允许"],
		],
	);
	assert.equal(
		optionsOf("doubao")?.some((option) => option.label === "只读"),
		false,
		"豆包没有只读档",
	);

	// OpenCode：edit / full 同走 --auto，只画两段。
	assert.deepEqual(
		optionsOf("opencode")?.map((option) => [option.value, option.label]),
		[
			["read", "只读"],
			["full", "全权"],
		],
	);

	// Claude Code / Codex 仍是完整三段，value 顺序与旧 permissions 一致。
	assert.deepEqual(
		optionsOf("claude-code")?.map((option) => [option.value, option.label]),
		[
			["read", "只读"],
			["edit", "可改"],
			["full", "全权"],
		],
	);
	assert.deepEqual(
		optionsOf("codex")?.map((option) => [option.value, option.label]),
		[
			["read", "只读"],
			["edit", "可改"],
			["full", "全权"],
		],
	);

	// CodeBuddy / Qoder（2026-11-23 接上厂商权限档）：三段，label 用原生档名。
	for (const id of ["codebuddy", "qoder-intl", "qoder-cn"]) {
		assert.deepEqual(
			optionsOf(id)?.map((option) => [option.value, option.label]),
			[
				["read", "只读"],
				["edit", "可改"],
				["full", "全权"],
			],
			`${id} 应有三段权限档`,
		);
		assert.match(
			optionsOf(id)?.find((option) => option.value === "full")?.hint ?? "",
			/bypass/i,
			`${id} 全权档要写清原生档名`,
		);
	}
	// CodeBuddy 只读档实测用 dontAsk（plan 也拒写但会生成计划文件）。
	assert.equal(
		optionsOf("codebuddy")?.find((option) => option.value === "read")?.hint,
		"dontAsk：写文件 / 跑命令都被拒",
	);

	// 固定全权的档不填 permissionOptions（前端继续按 permissions:null 渲染）。
	for (const id of ["pool", "phone", "mcp"]) {
		assert.equal(optionsOf(id), undefined, `${id} 不该有 permissionOptions`);
	}
});

test("CodeBuddy / Qoder 权限档：env 缺省进 profile，旧配置没字段 = full", () => {
	// 无文件、无 env → 三档缺省 full（行为与改动前一致）。
	const fresh = readExecutorConfig({ EXECUTOR_CONFIG_PATH: tempPath() });
	assert.equal(fresh.profiles.codebuddy?.permission, "full");
	assert.equal(fresh.profiles["qoder-intl"]?.permission, "full");
	assert.equal(fresh.profiles["qoder-cn"]?.permission, "full");

	// env 缺省生效。
	const fromEnv = readExecutorConfig({
		EXECUTOR_CONFIG_PATH: tempPath(),
		CHANCELLOR_CODEBUDDY_PERMISSION: "read",
		CHANCELLOR_QODER_PERMISSION: "edit",
		CHANCELLOR_QODER_CN_PERMISSION: "read",
	});
	assert.equal(fromEnv.profiles.codebuddy?.permission, "read");
	assert.equal(fromEnv.profiles["qoder-intl"]?.permission, "edit");
	assert.equal(fromEnv.profiles["qoder-cn"]?.permission, "read");

	// 文件里写过的权限优先于 env；旧配置只有 model = 权限回落 env（未设 = full）。
	const path = tempPath();
	writeExecutorConfig(
		{ employee: "codebuddy", profiles: { codebuddy: { model: "m", permission: "edit" } } },
		{ EXECUTOR_CONFIG_PATH: path, CHANCELLOR_CODEBUDDY_PERMISSION: "read" },
	);
	const written = readExecutorConfig({ EXECUTOR_CONFIG_PATH: path });
	assert.deepEqual(written.profiles.codebuddy, { model: "m", permission: "edit" });

	const legacyPath = tempPath();
	writeExecutorConfig(
		{ employee: "qoder-intl", profiles: { "qoder-intl": { model: "DeepSeek-Flash" } } },
		{ EXECUTOR_CONFIG_PATH: legacyPath },
	);
	const legacy = readExecutorConfig({ EXECUTOR_CONFIG_PATH: legacyPath });
	assert.equal(legacy.profiles["qoder-intl"]?.permission, "full");

	// 派单 profile 原样带上（executorForDelegation 不吞权限）。
	const dispatch = executorForDelegation(
		{
			EXECUTOR_CONFIG_PATH: path,
			CHANCELLOR_EMPLOYEE: "codebuddy",
		},
		{},
	);
	assert.equal(dispatch.employee, "codebuddy");
	assert.equal(dispatch.profile.permission, "edit");
});

/* ── 2026-12-09 ACP 三档（qwen / kimi / minimax）──────────────────── */

test("ACP 三档：默认已加载、可选、无权限档；qwen/minimax 允许写路径，kimi 不需要", () => {
	const env = { EXECUTOR_CONFIG_PATH: tempPath() };
	const config = readExecutorConfig(env);
	for (const id of ["qwen", "kimi", "minimax"]) {
		assert.ok(config.loaded.includes(id), `${id} 默认已加载`);
	}
	const view = executorView(env);
	for (const id of ["qwen", "kimi", "minimax"]) {
		const kind = view.kinds.find((item) => item.id === id);
		assert.ok(kind, `${id} 应出现在视图里`);
		assert.equal(kind!.origin, "builtin");
		assert.equal(kind!.loaded, true);
		assert.equal(kind!.selectable, true);
		assert.equal(kind!.defaultable, true);
		assert.equal(kind!.removable, true);
		assert.equal(kind!.permissions, null, "ACP 逐次审批，不吃预设权限档");
		assert.equal(kind!.permissionOptions, undefined);
		assert.match(kind!.modelHint, /ACP/);
	}
	assert.equal(view.kinds.find((item) => item.id === "qwen")?.requiresBin, true);
	assert.equal(view.kinds.find((item) => item.id === "minimax")?.requiresBin, true);
	assert.equal(view.kinds.find((item) => item.id === "kimi")?.requiresBin, false);

	// 派单：默认 qwen，模型跟 CLI 配置（空串照带），bin 覆盖随单下发。
	writeExecutorConfig(
		{ employee: "qwen", profiles: { qwen: { model: "", bin: "D:/ai-cli/qwen/bin/qwen.cmd" } } },
		env,
	);
	const dispatched = executorForDelegation(env);
	assert.equal(dispatched.employee, "qwen");
	assert.deepEqual(dispatched.profile, { model: "", bin: "D:/ai-cli/qwen/bin/qwen.cmd" });
});

test("EXECUTOR_PLUGINS=false 静态清单同样含 ACP 三档（可设默认、可派）", () => {
	const env = {
		EXECUTOR_CONFIG_PATH: tempPath(),
		EXECUTOR_PLUGINS: "false",
	};
	const view = executorView(env);
	for (const id of ["qwen", "kimi", "minimax"]) {
		assert.equal(view.kinds.find((kind) => kind.id === id)?.selectable, true, id);
		assert.equal(isSelectableExecutorKind(id, env), true, id);
	}
	const fromEnv = { ...env, CHANCELLOR_EMPLOYEE: "kimi" };
	const kimiView = executorView(fromEnv);
	assert.equal(kimiView.employee, "kimi", "静态清单下 env 播种也生效");
	assert.equal(executorForDelegation(fromEnv).employee, "kimi");
});

/* ── 2026-12-09 一次性三档（copilot / pi / amp）──────────────────── */

test("一次性三档：默认已加载、可选、都在 PATH 不强制写路径；权限两档，Amp 跟随设置", () => {
	const env = { EXECUTOR_CONFIG_PATH: tempPath() };
	const config = readExecutorConfig(env);
	for (const id of ["copilot", "pi", "amp"]) {
		assert.ok(config.loaded.includes(id), `${id} 默认已加载`);
	}
	const view = executorView(env);
	for (const id of ["copilot", "pi", "amp"]) {
		const kind = view.kinds.find((item) => item.id === id);
		assert.ok(kind, `${id} 应出现在视图里`);
		assert.equal(kind!.origin, "builtin");
		assert.equal(kind!.loaded, true);
		assert.equal(kind!.selectable, true);
		assert.equal(kind!.defaultable, true);
		assert.equal(kind!.removable, true);
		assert.equal(kind!.requiresBin, false, "都在 PATH；缺了由扫描报未检测到");
		assert.match(kind!.note ?? "", /一次性执行器/);
		assert.match(kind!.note ?? "", /不是 ACP/);
	}

	// Copilot / PI：只有 edit / full 两档（没有真只读）。
	for (const id of ["copilot", "pi"]) {
		const kind = view.kinds.find((item) => item.id === id);
		assert.deepEqual(kind?.permissions, ["edit", "full"]);
		assert.deepEqual(
			kind?.permissionOptions?.map((option) => [option.value, option.label]),
			[
				["edit", "可改"],
				["full", "全权"],
			],
		);
	}
	assert.equal(
		view.kinds.find((item) => item.id === "copilot")?.modelHint.includes("magpie/auto/deepseek-v4.1-flash"),
		true,
	);
	// Amp：权限跟随 Amp 设置，没有每调用开关（permissions null，不画控件）。
	const amp = view.kinds.find((item) => item.id === "amp");
	assert.equal(amp?.permissions, null);
	assert.equal(amp?.permissionOptions, undefined);
	assert.match(amp?.modelHint ?? "", /跟随 Amp 设置/);

	// 派单：默认 copilot，模型 / 权限原样进建单快照。
	writeExecutorConfig(
		{
			employee: "copilot",
			profiles: {
				copilot: { model: "magpie/auto/deepseek-v4.1-flash", permission: "edit" },
			},
		},
		env,
	);
	const dispatched = executorForDelegation(env);
	assert.equal(dispatched.employee, "copilot");
	assert.deepEqual(dispatched.profile, {
		model: "magpie/auto/deepseek-v4.1-flash",
		permission: "edit",
	});
});

test("EXECUTOR_PLUGINS=false 静态清单同样含一次性三档（可设默认、可派）", () => {
	const env = {
		EXECUTOR_CONFIG_PATH: tempPath(),
		EXECUTOR_PLUGINS: "false",
	};
	const view = executorView(env);
	for (const id of ["copilot", "pi", "amp"]) {
		assert.equal(view.kinds.find((kind) => kind.id === id)?.selectable, true, id);
		assert.equal(isSelectableExecutorKind(id, env), true, id);
	}
	const fromEnv = { ...env, CHANCELLOR_EMPLOYEE: "pi" };
	assert.equal(executorView(fromEnv).employee, "pi", "静态清单下 env 播种也生效");
	assert.equal(executorForDelegation(fromEnv).employee, "pi");
});

/* ── 2026-12-05 可插拔执行器：loaded / 自定义 / view 形状 ───────── */

const MY_CLI: CustomExecutorDef = {
	id: "my-cli",
	label: "My CLI",
	command: "mycli",
	args: ["-p", "{prompt}"],
	promptMode: "arg",
	output: { format: "text" },
};

test("旧文件没有 loaded：默认集合不含 Qoder；employee=qoder-cn 回落 pool", () => {
	const path = tempPath();
	writeFileSync(
		path,
		JSON.stringify({
			employee: "qoder-cn",
			profiles: { "qoder-cn": { model: "DeepSeek-Flash", permission: "edit" } },
		}),
		"utf8",
	);
	const env = { EXECUTOR_CONFIG_PATH: path };
	const config = readExecutorConfig(env);
	for (const id of [
		"pool",
		"host",
		"codebuddy",
		"claude-code",
		"codex",
		"opencode",
		"doubao",
	]) {
		assert.ok(config.loaded.includes(id), `${id} 默认已加载`);
	}
	assert.equal(config.loaded.includes("qoder-intl"), false, "Qoder 默认未加载");
	assert.equal(config.loaded.includes("qoder-cn"), false, "QoderCN 默认未加载");
	assert.equal(config.employee, "pool", "默认执行器未加载则回落 pool");
	// profiles 原样保留，不因为回落 pool 被清掉。
	assert.deepEqual(config.profiles["qoder-cn"], {
		model: "DeepSeek-Flash",
		permission: "edit",
	});
	assert.equal(executorForDelegation(env).employee, "pool");

	const qoder = executorView(env).kinds.find((kind) => kind.id === "qoder-cn");
	assert.equal(qoder?.loaded, false);
	assert.equal(qoder?.selectable, false);
	assert.equal(qoder?.requiresBin, true);
});

test("Qoder 加载 / 卸载：bin 与 profile 保留，卸载后默认回 pool", () => {
	const env = { EXECUTOR_CONFIG_PATH: tempPath() };
	const base = readExecutorConfig(env);
	writeExecutorConfigFull(
		{
			...base,
			employee: "qoder-cn",
			loaded: [...base.loaded, "qoder-cn"],
			profiles: {
				...base.profiles,
				"qoder-cn": {
					model: "DeepSeek-Flash",
					permission: "edit",
					bin: "C:/qoder/qoderclicn.exe",
				},
			},
		},
		env,
	);

	let view = executorView(env);
	const kind = view.kinds.find((item) => item.id === "qoder-cn");
	assert.equal(kind?.loaded, true);
	assert.equal(kind?.selectable, true);
	assert.equal(view.employee, "qoder-cn");
	assert.equal(view.profiles["qoder-cn"]?.bin, "C:/qoder/qoderclicn.exe");
	assert.notEqual(executorForDelegation(env).employee, "pool");

	const dispatched = executorForDelegation(env);
	assert.equal(dispatched.employee, "qoder-cn");
	assert.deepEqual(dispatched.profile, {
		model: "DeepSeek-Flash",
		permission: "edit",
		bin: "C:/qoder/qoderclicn.exe",
	});

	// 卸载只改 loaded：profile / bin 原样保留，默认回 pool。
	writeExecutorConfigFull(withoutLoadedExecutor(readExecutorConfig(env), "qoder-cn"), env);
	view = executorView(env);
	assert.equal(view.employee, "pool");
	assert.equal(view.kinds.find((item) => item.id === "qoder-cn")?.loaded, false);
	assert.equal(view.profiles["qoder-cn"]?.bin, "C:/qoder/qoderclicn.exe");
	assert.equal(executorForDelegation(env).employee, "pool");

	// 再加载：模型 / 权限 / bin 原样回来；默认不会被自动改回，仍由用户重新选。
	writeExecutorConfigFull(
		withLoadedProfile(readExecutorConfig(env), "qoder-cn"),
		env,
	);
	const reloaded = executorView(env);
	assert.equal(
		reloaded.kinds.find((item) => item.id === "qoder-cn")?.loaded,
		true,
	);
	assert.deepEqual(reloaded.profiles["qoder-cn"], {
		model: "DeepSeek-Flash",
		permission: "edit",
		bin: "C:/qoder/qoderclicn.exe",
	});
});

/** 测试辅助：把 id 加回 loaded（保留 profile）。 */
function withLoadedProfile(
	config: ReturnType<typeof readExecutorConfig>,
	id: string,
): ReturnType<typeof readExecutorConfig> {
	return { ...config, loaded: [...config.loaded, id] };
}

test("自定义执行器：executorForDelegation 返回完整定义与 profile", () => {
	const env = { EXECUTOR_CONFIG_PATH: tempPath() };
	const base = readExecutorConfig(env);
	writeExecutorConfigFull(
		{
			...base,
			employee: "my-cli",
			loaded: [...base.loaded, "my-cli"],
			custom: [MY_CLI],
			profiles: {
				...base.profiles,
				"my-cli": { model: "my-model", permission: "edit", bin: "C:/bin/mycli.exe" },
			},
		},
		env,
	);

	assert.equal(isKnownExecutorId("my-cli", env, readExecutorConfig(env)), true);
	assert.equal(isLoadedExecutorId("my-cli", env, readExecutorConfig(env)), true);
	assert.equal(executorLabel("my-cli", env), "My CLI");

	const out = executorForDelegation(env);
	assert.equal(out.employee, "my-cli");
	assert.equal(out.custom?.label, "My CLI");
	assert.deepEqual(out.profile, {
		model: "my-model",
		permission: "edit",
		bin: "C:/bin/mycli.exe",
	});

	// 不再加载时默认回落 pool，自定义定义仍在配置里。
	writeExecutorConfigFull(
		{ ...readExecutorConfig(env), loaded: ["pool", "host", "codebuddy"] },
		env,
	);
	assert.equal(readExecutorConfig(env).employee, "pool");
	assert.equal(readExecutorConfig(env).custom.length, 1);
});

test("view 形状：origin / loaded / removable / requiresBin / custom", () => {
	const env = { EXECUTOR_CONFIG_PATH: tempPath() };
	const base = readExecutorConfig(env);
	writeExecutorConfigFull(withCustomExecutor(base, MY_CLI), env);
	const view = executorView(env);
	const kindOf = (id: string) => view.kinds.find((kind) => kind.id === id);

	assert.deepEqual(
		[
			kindOf("pool")?.origin,
			kindOf("pool")?.loaded,
			kindOf("pool")?.removable,
			kindOf("pool")?.requiresBin,
		],
		["runtime", true, false, false],
	);
	assert.deepEqual(
		[
			kindOf("codebuddy")?.origin,
			kindOf("codebuddy")?.loaded,
			kindOf("codebuddy")?.removable,
			kindOf("codebuddy")?.requiresBin,
		],
		["builtin", true, true, false],
	);
	assert.deepEqual(
		[
			kindOf("qoder-intl")?.origin,
			kindOf("qoder-intl")?.loaded,
			kindOf("qoder-intl")?.removable,
			kindOf("qoder-intl")?.requiresBin,
		],
		["builtin", false, true, true],
	);
	assert.deepEqual(
		[
			kindOf("phone")?.origin,
			kindOf("phone")?.loaded,
			kindOf("phone")?.removable,
			kindOf("phone")?.requiresBin,
		],
		["deployment", false, false, false],
	);
	const custom = kindOf("my-cli");
	assert.equal(custom?.origin, "custom");
	assert.equal(custom?.loaded, true);
	assert.equal(custom?.selectable, true);
	assert.equal(custom?.removable, true);
	assert.equal(custom?.requiresBin, false);
	assert.equal(custom?.custom?.command, "mycli");
	// 未加载的内置 CLI 仍在 kinds 里（页面「未加载」段），只是不可选。
	assert.equal(kindOf("qoder-cn")?.selectable, false);
});

test("view 的 mode：外部 CLI / 自定义下发 acp|stream|oneshot，运行时与部署形态不带", () => {
	const path = tempPath();
	const base = readExecutorConfig({ EXECUTOR_CONFIG_PATH: path });
	writeExecutorConfigFull(withCustomExecutor(base, MY_CLI), {
		EXECUTOR_CONFIG_PATH: path,
	});
	const kindOf = (view: ReturnType<typeof executorView>, id: string) =>
		view.kinds.find((kind) => kind.id === id);

	// 总开关未开：ACP 专属三档按 acp；全部内置流式档按 stream；仅自定义 oneshot。
	const off = executorView({ EXECUTOR_CONFIG_PATH: path });
	for (const id of ["qwen", "kimi", "minimax"]) {
		assert.equal(kindOf(off, id)?.mode, "acp", id);
	}
	for (const id of [
		"claude-code",
		"codex",
		"opencode",
		"codebuddy",
		"qoder-intl",
		"qoder-cn",
		"doubao",
		"copilot",
		"pi",
		"amp",
	]) {
		assert.equal(kindOf(off, id)?.mode, "stream", id);
	}
	for (const id of ["my-cli"]) {
		assert.equal(kindOf(off, id)?.mode, "oneshot", id);
	}
	for (const id of ["pool", "host", "phone", "mcp"]) {
		assert.equal("mode" in (kindOf(off, id) ?? {}), false, `${id} 不带 mode`);
	}

	// 打开总开关 + 显式允许列表：列内跟 ACP；其余内置流式档仍 stream，自定义仍 oneshot。
	const on = executorView({
		EXECUTOR_CONFIG_PATH: path,
		EXECUTOR_ACP: "true",
		EXECUTOR_ACP_KINDS: "opencode,codebuddy,qoder-cn,qwen,kimi,minimax",
	});
	for (const id of ["opencode", "codebuddy", "qoder-cn", "qwen", "kimi", "minimax"]) {
		assert.equal(kindOf(on, id)?.mode, "acp", id);
	}
	for (const id of ["claude-code", "codex", "doubao", "qoder-intl", "copilot", "pi", "amp"]) {
		assert.equal(kindOf(on, id)?.mode, "stream", id);
	}
	for (const id of ["my-cli"]) {
		assert.equal(kindOf(on, id)?.mode, "oneshot", id);
	}

	// 自定义恒 oneshot（即使 ACP 允许列表里出现同名 id）。
	const customAcp = executorView({
		EXECUTOR_CONFIG_PATH: path,
		EXECUTOR_ACP: "true",
		EXECUTOR_ACP_KINDS: "my-cli",
	});
	assert.equal(kindOf(customAcp, "my-cli")?.mode, "oneshot");
});

test("EXECUTOR_PLUGINS=false：静态清单（含 Qoder）全部 loaded，不返回自定义", () => {
	const env = {
		EXECUTOR_CONFIG_PATH: tempPath(),
		EXECUTOR_PLUGINS: "false",
	};
	const base = readExecutorConfig({ EXECUTOR_CONFIG_PATH: env.EXECUTOR_CONFIG_PATH });
	writeExecutorConfigFull(withCustomExecutor(base, MY_CLI), {
		EXECUTOR_CONFIG_PATH: env.EXECUTOR_CONFIG_PATH,
	});
	const view = executorView(env);
	const qoder = view.kinds.find((kind) => kind.id === "qoder-cn");
	assert.equal(qoder?.loaded, true);
	assert.equal(qoder?.selectable, true);
	assert.equal(view.kinds.some((kind) => kind.id === "my-cli"), false);
	assert.equal(isSelectableExecutorKind("qoder-cn", env), true);
	// 静态清单下所有内置 CLI 都可选（host 仍看四档开关）。
	for (const id of ["codebuddy", "claude-code", "codex", "opencode", "doubao"]) {
		assert.equal(view.kinds.find((kind) => kind.id === id)?.selectable, true, id);
	}
});

test("EXECUTOR_CUSTOM=false：不返回自定义条目，定义仍留在文件里", () => {
	const path = tempPath();
	const base = readExecutorConfig({ EXECUTOR_CONFIG_PATH: path });
	writeExecutorConfigFull(withCustomExecutor({ ...base, employee: "my-cli" }, MY_CLI), {
		EXECUTOR_CONFIG_PATH: path,
	});
	const env = { EXECUTOR_CONFIG_PATH: path, EXECUTOR_CUSTOM: "false" };
	const view = executorView(env);
	assert.equal(view.kinds.some((kind) => kind.id === "my-cli"), false);
	assert.equal(view.employee, "pool", "自定义默认在开关关闭时回落 pool");
	assert.equal(executorForDelegation(env).employee, "pool");
	// 文件里的定义没被洗掉。
	const raw = JSON.parse(readFileSync(path, "utf8")) as { custom?: unknown[] };
	assert.equal(raw.custom?.length, 1);
});

test("EXECUTOR_PLUGINS=false：默认 Qoder 不被 loaded 回落（env 与旧文件两条路径）", () => {
	// 路径一：空配置 + env 指定 Qoder —— 静态清单下 env 播种也要生效。
	const fromEnv = {
		EXECUTOR_CONFIG_PATH: tempPath(),
		EXECUTOR_PLUGINS: "false",
		CHANCELLOR_EMPLOYEE: "qoder-cn",
	};
	const envView = executorView(fromEnv);
	assert.equal(envView.employee, "qoder-cn");
	const envKind = envView.kinds.find((kind) => kind.id === "qoder-cn");
	assert.equal(envKind?.loaded, true);
	assert.equal(envKind?.selectable, true);
	assert.equal(executorForDelegation(fromEnv).employee, "qoder-cn");

	// 路径二：旧配置里存着 employee:qoder-cn（没有 loaded 键）。
	const path = tempPath();
	writeFileSync(
		path,
		JSON.stringify({
			employee: "qoder-cn",
			profiles: { "qoder-cn": { model: "DeepSeek-Flash", permission: "edit" } },
		}),
		"utf8",
	);
	const fromFile = { EXECUTOR_CONFIG_PATH: path, EXECUTOR_PLUGINS: "false" };
	const fileView = executorView(fromFile);
	assert.equal(fileView.employee, "qoder-cn");
	assert.equal(
		fileView.kinds.find((kind) => kind.id === "qoder-cn")?.selectable,
		true,
	);
	const dispatched = executorForDelegation(fromFile);
	assert.equal(dispatched.employee, "qoder-cn");
	assert.equal(dispatched.profile.model, "DeepSeek-Flash");
	assert.equal(dispatched.profile.permission, "edit");
});
