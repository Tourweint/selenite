import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import test, { after } from "node:test";

/**
 * 供应商配置的不变量（2026-11-04 批次五）。
 *
 * 这里只测不依赖网络的纯配置逻辑；"换地址 / 换 keyEnv 真的打到下一轮"由
 * `scripts/providers-probe.ts` 用假上游验。
 */

const dir = mkdtempSync(join(tmpdir(), "lifediary-providers-"));
process.env.LLM_PROVIDER = "faux";
process.env.PROVIDERS_CONFIG = "true";
process.env.MODEL_RUNTIME_OVERRIDE = "true";
process.env.PROVIDERS_PATH = join(dir, "providers.json");
process.env.MODEL_RUNTIME_PATH = join(dir, "runtime.json");

const {
	clampThinkingLevel,
	detectProviderModel,
	modelCatalog,
	probeAndPersist,
	providerCatalog,
	removeProvider,
	saveProvider,
	setRuntimeModel,
	setRuntimeThinking,
} = await import("./provider.ts");
const providersPath = process.env.PROVIDERS_PATH;

test("新增供应商只写 keyEnv 变量名", async () => {
	const result = await saveProvider({
		id: "alpha",
		name: "Alpha",
		baseUrl: "http://127.0.0.1:9/v1",
		keyEnv: "ALPHA_KEY",
		models: ["m1", "m2"],
	});
	assert.equal(result.ok, true);
	const raw = readFileSync(providersPath, "utf8");
	assert.ok(raw.includes('"keyEnv": "ALPHA_KEY"'));
	assert.ok(!raw.includes("apiKey"));
	assert.ok(!raw.includes("headers"));
	assert.ok(!raw.includes("defaultSelection"), "不再写默认选择");
	const catalog = providerCatalog();
	assert.equal(catalog.providers.length, 1);
	assert.ok(!("isDefault" in (catalog.providers[0] ?? {})), "不再有默认标记");
	assert.equal(catalog.providers[0]?.hasKey, false);
});

test("逐模型元数据落盘、回读；非法值丢弃", async () => {
	const result = await saveProvider({
		id: "alpha",
		previousId: "alpha",
		name: "Alpha",
		baseUrl: "http://127.0.0.1:9/v1",
		keyEnv: "ALPHA_KEY",
		models: ["m1", "m2"],
		modelMeta: { m1: { contextWindow: 200000, maxTokens: 8192 }, m2: { contextWindow: -5 } },
		modelThinkingLevels: { m1: ["off", "high"] },
	});
	assert.equal(result.ok, true);
	if (!result.ok) return;
	assert.deepEqual(result.provider.modelMeta, { m1: { contextWindow: 200000, maxTokens: 8192 } });
	assert.deepEqual(result.provider.modelThinkingLevels.m1, ["off", "high"]);
	const catalog = modelCatalog();
	const row = catalog.providers[0]?.models.find((model) => model.id === "m1");
	assert.equal(row?.contextWindow, 200000);
	assert.equal(row?.maxTokens, 8192);
	const raw = readFileSync(providersPath, "utf8");
	assert.ok(raw.includes('"modelMeta"'));
	const parsed = JSON.parse(raw) as {
		providers: { id: string; modelMeta?: Record<string, unknown> }[];
	};
	assert.equal(parsed.providers.find((item) => item.id === "alpha")?.modelMeta?.m2, undefined);
});

test("空清单要显式开关；不带开关仍按老语义拒绝", async () => {
	const rejected = await saveProvider({
		id: "empty",
		name: "Empty",
		baseUrl: "http://127.0.0.1:9/v1",
		keyEnv: "EMPTY_KEY",
		models: [],
	});
	assert.equal(rejected.ok, false);
	if (!rejected.ok) assert.equal(rejected.error, "bad_models");
	const allowed = await saveProvider({
		id: "empty",
		name: "Empty",
		baseUrl: "http://127.0.0.1:9/v1",
		keyEnv: "EMPTY_KEY",
		models: [],
		allowEmptyModels: true,
	});
	assert.equal(allowed.ok, true);
	assert.equal(removeProvider("empty").ok, true);
});

/**
 * 2026-11-26 用户口径：不再有「默认供应商」，删模型也不再拦「在用」。
 * 删掉的正好是运行时当前模型时，同家还有模型就改挂第一个，没有就清掉选择。
 */
test("编辑把在用模型移出清单 → 允许，运行时选择改挂同家剩余模型", async () => {
	writeFileSync(
		process.env.MODEL_RUNTIME_PATH as string,
		`${JSON.stringify({ model: { providerId: "alpha", modelId: "m1" } })}\n`,
	);
	const result = await saveProvider({
		id: "alpha",
		previousId: "alpha",
		name: "Alpha",
		baseUrl: "http://127.0.0.1:9/v1",
		keyEnv: "ALPHA_KEY",
		models: ["m2"],
	});
	assert.equal(result.ok, true, "删掉在用的模型不再 400");
	const runtime = JSON.parse(
		readFileSync(process.env.MODEL_RUNTIME_PATH as string, "utf8"),
	) as { model?: { providerId?: string; modelId?: string }; thinking?: string };
	assert.deepEqual(
		runtime.model,
		{ providerId: "alpha", modelId: "m2" },
		"同家改挂到剩下的第一个模型",
	);
	assert.equal(runtime.thinking, undefined, "思考档不动");
});

test("删供应商：允许，其余供应商不动，响应不再有默认字段", async () => {
	await saveProvider({
		id: "beta",
		name: "Beta",
		baseUrl: "http://127.0.0.1:9/v1",
		keyEnv: "BETA_KEY",
		models: ["b1"],
	});
	const removed = removeProvider("beta");
	assert.equal(removed.ok, true);
	const catalog = providerCatalog();
	assert.equal(catalog.providers.length, 1);
	assert.equal(catalog.providers[0]?.id, "alpha");
	assert.ok(!("defaultSelection" in catalog), "响应里没有 defaultSelection");
});

test("faux 下切模型返回 faux", () => {
	const result = setRuntimeModel({ providerId: "alpha", modelId: "m1" });
	assert.equal(result.ok, false);
	if (!result.ok) assert.equal(result.reason, "faux");
});

test("faux 下设全局默认思考档同样返回 faux（与切模型同一道门，2026-11-21）", () => {
	const result = setRuntimeThinking("high");
	assert.equal(result.ok, false);
	if (!result.ok) assert.equal(result.reason, "faux");
});

test("运行期坏文件保留上一份可用配置", () => {
	writeFileSync(
		providersPath,
		JSON.stringify({
			schemaVersion: 1,
			providers: [
				{
					id: "leak",
					name: "Leak",
					baseUrl: "http://127.0.0.1:9/v1",
					keyEnv: "LEAK_KEY",
					apiKey: "should-not-live-here",
					models: ["m"],
					createdAt: "2026-11-04T00:00:00.000Z",
				},
			],
			defaultSelection: { providerId: "leak", modelId: "m" },
		}),
	);
	const catalog = providerCatalog();
	assert.equal(catalog.providers.length, 1);
	assert.equal(catalog.providers[0]?.id, "alpha");
});

/**
 * 2026-11-23 用户拍板：默认 / 在用 / 最后一家都不设删除保护。
 * 2026-11-26 起没有「默认供应商」：删谁只影响它自己；删到零 = 零供应商
 * （对话入口读 `readLlmConfig()` 得 null，自然走 mock 流；真 HTTP 由 providers-probe §9 验）。
 */
test("供应商都能删：删光 = 零供应商，落盘不再写默认字段", async () => {
	const added = await saveProvider({
		id: "beta",
		name: "Beta",
		baseUrl: "http://127.0.0.1:9/v1",
		keyEnv: "BETA_KEY",
		models: ["b1"],
	});
	assert.equal(added.ok, true);
	const removed = removeProvider("alpha");
	assert.equal(removed.ok, true, "任何供应商都能删");
	const catalog = providerCatalog();
	assert.equal(catalog.providers.length, 1);
	assert.equal(catalog.providers[0]?.id, "beta");
	assert.ok(!("defaultSelection" in catalog), "响应里没有 defaultSelection");

	const removedLast = removeProvider("beta");
	assert.equal(removedLast.ok, true, "最后一家也能删");
	const empty = providerCatalog();
	assert.equal(empty.providers.length, 0);
	assert.ok(!("defaultSelection" in empty), "零供应商也没有默认字段");
	const raw = JSON.parse(readFileSync(providersPath, "utf8")) as Record<string, unknown>;
	assert.ok(!("defaultSelection" in raw), "落盘不再写 defaultSelection");
});

/**
 * 扫尾批 2 / A2 回归（2026-11-07）：重启后旧会话绑定的派生变体 id 必须可解析。
 *
 * 用「带 query 的全新模块实例」模拟重启：variantSpecs / singleton / document 全空，
 * 只有 providers.json 持久化——正是旧会话报 `...#think-off is not available` 的状态。
 * 修复前这个用例红：目录里从未被 `chatModelRef` 碰过的模型，其变体没人注册。
 */
test("重启（注册表重建）后目录内模型的派生变体可直接解析（2026-11-07 扫尾批 2 / A2）", async () => {
	const restartDir = mkdtempSync(join(tmpdir(), "lifediary-preseed-"));
	const restartProviders = join(restartDir, "providers.json");
	const restartRuntime = join(restartDir, "runtime.json");
	writeFileSync(
		restartProviders,
		`${JSON.stringify({
			schemaVersion: 1,
			providers: [
				{
					id: "alpha",
					name: "Alpha",
					baseUrl: "http://127.0.0.1:9/v1",
					keyEnv: "ALPHA_KEY",
					models: ["mA", "mB"],
					// mB 显式声明支持 low / high；缺省域也刻意不含 medium
					modelThinkingLevels: { mB: ["off", "low", "high"] },
					createdAt: "2026-11-07T00:00:00.000Z",
				},
			],
			defaultSelection: { providerId: "alpha", modelId: "mA" },
		})}\n`,
	);

	const envKeys = [
		"LLM_PROVIDER",
		"LLM_API_KEY",
		"PROVIDERS_CONFIG",
		"PROVIDERS_PATH",
		"MODEL_RUNTIME_PATH",
		"MODEL_VARIANT_PRESEEDED",
	] as const;
	const saved = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
	try {
		process.env.LLM_PROVIDER = "";
		process.env.LLM_API_KEY = "test-key";
		process.env.PROVIDERS_CONFIG = "true";
		process.env.PROVIDERS_PATH = restartProviders;
		process.env.MODEL_RUNTIME_PATH = restartRuntime;
		delete process.env.MODEL_VARIANT_PRESEEDED; // 默认启用预注册
		const fresh = await import(`./provider.ts?preseed=${Date.now()}`);
		const models = fresh.currentModels(); // 首次访问触发注册表重建
		// mB 从未被 chatModelRef 调用过：修复前 getModel 返回 undefined（not available）
		assert.ok(
			models.getModel("alpha", "mB#think-off"),
			"mB#think-off 应可解析（not available 语义：重启后旧会话模型绑定）",
		);
		assert.ok(models.getModel("alpha", "mB#think-low"), "mB 声明支持 low，#think-low 应可解析");
		assert.ok(models.getModel("alpha", "mA#think-off"), "mA（默认模型）#think-off 应可解析");
		// 支持域外不注册：mB 没声明 medium，缺省域也刻意不含 medium
		assert.equal(models.getModel("alpha", "mB#think-medium"), undefined, "未声明的 medium 不预注册");
		// 复用既有派生逻辑：上游必须收到真实模型名，派生 id 不漏到 body.model
		const derived = models.getModel("alpha", "mB#think-off") as
			| { samplingParams?: Record<string, unknown> }
			| undefined;
		assert.equal(derived?.samplingParams?.model, "mB", "派生变体把 model 盖回真实模型名");

		// 2026-11-19 会话级模型切换：指定模型的变体派生 / 可用性判定。
		assert.deepEqual(
			fresh.chatModelRefFor("alpha", "mB", "low"),
			{ provider: "alpha", modelId: "mB#think-low" },
		);
		assert.equal(fresh.modelAvailable("alpha", "mB#think-off"), true);
		assert.equal(fresh.modelAvailable("alpha", "mB"), true);
		assert.equal(fresh.modelAvailable("alpha", "nope"), false);
		assert.equal(fresh.modelAvailable("missing", "mB"), false);

		// 回滚开关：false 时跳过预注册，回到懒注册旧行为（方案 §六 / 接口文档 §6）
		process.env.MODEL_VARIANT_PRESEEDED = "false";
		const rolledBack = await import(`./provider.ts?preseed-off=${Date.now()}`);
		assert.equal(
			rolledBack.currentModels().getModel("alpha", "mB#think-off"),
			undefined,
			"MODEL_VARIANT_PRESEEDED=false 回到旧行为（变体不再预注册）",
		);
	} finally {
		for (const key of envKeys) {
			const value = saved[key];
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		rmSync(restartDir, { recursive: true, force: true });
	}
});

/**
 * 2026-11-26 新语义：clamp 不再硬编码 off 兜底。
 * 支持域为 `["low","high","max"]` 时，目标 off 要落回域内最低档 low（上游可能根本不支持关思考）。
 */
test("clampThinkingLevel：≤ 目标最高档；目标低于域内最低档时取域内最低档（2026-11-26）", () => {
	assert.equal(clampThinkingLevel("high", ["low", "high", "max"]), "high");
	assert.equal(clampThinkingLevel("max", ["low", "high"]), "high");
	assert.equal(clampThinkingLevel("off", ["low", "high", "max"]), "low");
	assert.equal(clampThinkingLevel("off", ["low", "high"]), "low");
	assert.equal(clampThinkingLevel("medium", ["off", "low", "high"]), "low");
	assert.equal(clampThinkingLevel("max", ["off", "low", "high"]), "high");
	// 空支持域走缺省 off/low/high
	assert.equal(clampThinkingLevel("off", []), "off");
	assert.equal(clampThinkingLevel("max", []), "high");
});

/**
 * 2026-11-26：检测结果的支持域优先级 —
 * 上游 reasoning_levels / supported_reasoning_levels > 探测 ok > 已声明 > 缺省域。
 * 都不补 off（上游没有关闭档时不能假装有）。
 */
test("单模型检测：思考档优先上游元数据，其次探测 / 已声明 / 缺省（2026-11-26）", async () => {
	writeFileSync(
		providersPath,
		`${JSON.stringify({
			schemaVersion: 1,
			providers: [
				{
					id: "meta",
					name: "Meta",
					baseUrl: "http://127.0.0.1:9/v1",
					keyEnv: "META_KEY",
					models: ["m1", "m2", "m3", "m4", "m5"],
					modelThinkingLevels: { m3: ["off", "low"], m4: ["off", "low"] },
					createdAt: "2026-11-26T00:00:00.000Z",
				},
			],
			defaultSelection: { providerId: "meta", modelId: "m1" },
		})}\n`,
	);

	const modelsPayload = {
		data: [
			{
				id: "m1",
				context_length: 4096,
				max_output_tokens: 512,
				reasoning_levels: ["low", "high", "max", "none", "xhigh"],
				supported_reasoning_levels: [{ effort: "high" }, { effort: "max" }],
			},
			{
				id: "m2",
				context_length: 4096,
				max_output_tokens: 512,
				supported_reasoning_levels: [{ effort: "low" }, { effort: "medium" }],
			},
			{ id: "m3", context_length: 4096, max_output_tokens: 512 },
			{ id: "m4", context_length: 4096, max_output_tokens: 512 },
			{ id: "m5", context_length: 4096, max_output_tokens: 512 },
		],
	};
	const realFetch = globalThis.fetch;
	globalThis.fetch = (async (
		input: Parameters<typeof fetch>[0],
		init?: Parameters<typeof fetch>[1],
	) => {
		const url = String(input);
		if (url.endsWith("/models")) {
			return new Response(JSON.stringify(modelsPayload), { status: 200 });
		}
		if (url.includes("/chat/completions")) {
			const body = JSON.parse(String(init?.body ?? "{}")) as {
				model?: string;
				reasoning_effort?: string;
			};
			const model = body.model ?? "";
			const level = body.reasoning_effort;
			if (model === "m1") {
				return new Response('{"error":{"code":"InvalidParameter"}}', { status: 400 });
			}
			if (model === "m4" || model === "m5") {
				return new Response("upstream error", { status: 500 });
			}
			if (model === "m3" && (level === "medium" || level === "max")) {
				return new Response('{"error":"unsupported reasoning effort"}', { status: 400 });
			}
			return new Response("{}", { status: 200 });
		}
		return new Response("{}", { status: 404 });
	}) as typeof fetch;

	try {
		const r1 = await detectProviderModel("meta", "m1");
		assert.equal(r1.ok, true);
		if (!r1.ok) return;
		// 上游元数据优先；none / xhigh 过滤掉；不补 off
		assert.deepEqual(r1.detection.thinkingLevels, ["low", "high", "max"]);
		assert.equal(r1.detection.levels.max, "rejected", "探测结论仍逐档返回");

		const r2 = await detectProviderModel("meta", "m2");
		assert.equal(r2.ok, true);
		if (!r2.ok) return;
		assert.deepEqual(r2.detection.thinkingLevels, ["low", "medium"]);

		const r3 = await detectProviderModel("meta", "m3");
		assert.equal(r3.ok, true);
		if (!r3.ok) return;
		// 元数据没有 → 只留探测 ok 的档（medium/max rejected），不补 off
		assert.deepEqual(r3.detection.thinkingLevels, ["low", "high"]);
		assert.equal(r3.detection.levels.medium, "rejected");
		assert.equal(r3.detection.levels.max, "rejected");

		const r4 = await detectProviderModel("meta", "m4");
		assert.equal(r4.ok, true);
		if (!r4.ok) return;
		// 探测全 unknown → 回退 provider 已声明的 levels
		assert.deepEqual(r4.detection.thinkingLevels, ["off", "low"]);
		assert.equal(r4.detection.levels.low, "unknown");

		const r5 = await detectProviderModel("meta", "m5");
		assert.equal(r5.ok, true);
		if (!r5.ok) return;
		// 没有元数据、探测全 unknown、也没声明 → 缺省域
		assert.deepEqual(r5.detection.thinkingLevels, ["off", "low", "high"]);
	} finally {
		globalThis.fetch = realFetch;
	}
});

/**
 * 2026-11-26：后台自动探活（`probeAndPersist`）与检测端点同源 —
 * 上游元数据优先（不补 off），元数据缺失才回到旧行为（unknown 不写 / off + 探测 ok）。
 */
test("自动探活落盘：元数据优先不补 off；无元数据保持旧行为（2026-11-26）", async () => {
	writeFileSync(
		providersPath,
		`${JSON.stringify({
			schemaVersion: 1,
			providers: [
				{
					id: "probe",
					name: "Probe",
					baseUrl: "http://127.0.0.1:9/v1",
					keyEnv: "PROBE_KEY",
					models: ["p1", "p2", "p3"],
					createdAt: "2026-11-26T00:00:00.000Z",
				},
			],
			defaultSelection: { providerId: "probe", modelId: "p1" },
		})}\n`,
	);

	const modelsPayload = {
		data: [
			{
				id: "p1",
				context_length: 4096,
				max_output_tokens: 512,
				reasoning_levels: ["low", "high", "max"],
			},
			{ id: "p2", context_length: 4096, max_output_tokens: 512 },
			{ id: "p3", context_length: 4096, max_output_tokens: 512 },
		],
	};
	const readLevels = (): Record<string, string[]> | undefined => {
		const raw = JSON.parse(readFileSync(providersPath, "utf8")) as {
			providers: { id: string; modelThinkingLevels?: Record<string, string[]> }[];
		};
		return raw.providers.find((item) => item.id === "probe")?.modelThinkingLevels;
	};

	const realFetch = globalThis.fetch;
	globalThis.fetch = (async (
		input: Parameters<typeof fetch>[0],
		init?: Parameters<typeof fetch>[1],
	) => {
		const url = String(input);
		if (url.endsWith("/models")) {
			return new Response(JSON.stringify(modelsPayload), { status: 200 });
		}
		if (url.includes("/chat/completions")) {
			const body = JSON.parse(String(init?.body ?? "{}")) as {
				model?: string;
				reasoning_effort?: string;
			};
			const model = body.model ?? "";
			const level = body.reasoning_effort;
			if (model === "p1" || model === "p3") {
				return new Response("upstream error", { status: 500 });
			}
			if (model === "p2" && (level === "medium" || level === "max")) {
				return new Response('{"error":"unsupported reasoning effort"}', { status: 400 });
			}
			return new Response("{}", { status: 200 });
		}
		return new Response("{}", { status: 404 });
	}) as typeof fetch;

	try {
		// 元数据给了 low/high/max：即使探测全 unknown 也照写，且不补 off
		await probeAndPersist("probe", "p1");
		assert.deepEqual(readLevels()?.p1, ["low", "high", "max"]);

		// 元数据缺失：探测 low/high ok、medium/max rejected → 旧行为 off + 探测 ok
		await probeAndPersist("probe", "p2");
		assert.deepEqual(readLevels()?.p2, ["off", "low", "high"]);

		// 元数据缺失且探测有 unknown：不写
		await probeAndPersist("probe", "p3");
		assert.equal(readLevels()?.p3, undefined);
	} finally {
		globalThis.fetch = realFetch;
	}
});

after(() => {
	rmSync(dir, { recursive: true, force: true });
});
