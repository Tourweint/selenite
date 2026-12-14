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
	previewProviderModels,
	probeAndPersist,
	providerCatalog,
	removeProvider,
	saveProvider,
	setProviderSecret,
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
 * 2026-11-27 Responses 路线：modelApis 缺省 / 显式 / 非法值 / PUT 往返。
 *
 * 口径：缺省 openai-completions 不落盘；显式值（含显式 completions）保留；
 * 非法协议名与不在 models[] 里的键过滤掉，不让整份配置读不了。
 */
test("modelApis：缺省不落盘、显式保留、非法值过滤、PUT 密钥往返不丢（2026-11-27）", async () => {
	const saved = await saveProvider({
		id: "mix",
		name: "Mix",
		baseUrl: "http://127.0.0.1:9/v1",
		keyEnv: "MIX_KEY",
		models: ["chat", "resp"],
		modelApis: {
			resp: "openai-responses",
			chat: "openai-completions",
			bogus: "openai-telepathy",
			ghost: "openai-responses",
		},
	});
	assert.equal(saved.ok, true);
	if (!saved.ok) return;
	// bogus / ghost 都不在 models[] 里 → 丢弃（非法协议名的回退由下一条用例覆盖）
	assert.deepEqual(saved.provider.modelApis, {
		chat: "openai-completions",
		resp: "openai-responses",
	});
	const raw = JSON.parse(readFileSync(providersPath, "utf8")) as {
		providers: { id: string; modelApis?: Record<string, string> }[];
	};
	assert.deepEqual(raw.providers.find((item) => item.id === "mix")?.modelApis, {
		chat: "openai-completions",
		resp: "openai-responses",
	});

	// 缺省 = 不写进文件，投影里是空对象（稀疏，与 modelMeta 同口径）
	const plain = await saveProvider({
		id: "plain-api",
		name: "Plain",
		baseUrl: "http://127.0.0.1:9/v1",
		keyEnv: "PLAIN_KEY",
		models: ["p1"],
	});
	assert.equal(plain.ok, true);
	if (!plain.ok) return;
	assert.deepEqual(plain.provider.modelApis, {});
	const rawAfter = JSON.parse(readFileSync(providersPath, "utf8")) as {
		providers: { id: string; modelApis?: Record<string, string> }[];
	};
	assert.equal(rawAfter.providers.find((item) => item.id === "plain-api")?.modelApis, undefined);

	// 非对象 → 400；不传 modelApis = 保留旧值并按清单裁剪
	const badInput = await saveProvider({
		id: "mix",
		previousId: "mix",
		name: "Mix",
		baseUrl: "http://127.0.0.1:9/v1",
		keyEnv: "MIX_KEY",
		models: ["chat", "resp"],
		modelApis: ["openai-responses"],
	});
	assert.equal(badInput.ok, false);
	if (!badInput.ok) assert.equal(badInput.error, "bad_model_apis");

	const kept = await saveProvider({
		id: "mix",
		previousId: "mix",
		name: "Mix",
		baseUrl: "http://127.0.0.1:9/v1",
		keyEnv: "MIX_KEY",
		models: ["chat", "resp"],
	});
	assert.equal(kept.ok, true);
	if (!kept.ok) return;
	assert.deepEqual(kept.provider.modelApis, {
		chat: "openai-completions",
		resp: "openai-responses",
	});

	// PUT 密钥（会整份重写 providers.json）必须保留 modelApis
	const keysPath = join(dir, "provider-keys.json");
	const previousKeysPath = process.env.PROVIDER_KEYS_PATH;
	process.env.PROVIDER_KEYS_PATH = keysPath;
	try {
		const secret = setProviderSecret("mix", "sk-test-not-a-real-key");
		assert.equal(secret.ok, true);
	} finally {
		if (previousKeysPath === undefined) delete process.env.PROVIDER_KEYS_PATH;
		else process.env.PROVIDER_KEYS_PATH = previousKeysPath;
	}
	const afterSecret = providerCatalog().providers.find((item) => item.id === "mix");
	assert.deepEqual(afterSecret?.modelApis, {
		chat: "openai-completions",
		resp: "openai-responses",
	});
	const secretRaw = JSON.parse(readFileSync(providersPath, "utf8")) as {
		providers: { id: string; modelApis?: Record<string, string> }[];
	};
	assert.deepEqual(secretRaw.providers.find((item) => item.id === "mix")?.modelApis, {
		chat: "openai-completions",
		resp: "openai-responses",
	});

	// 模型被移出清单 → 对应协议条目跟着裁掉
	const pruned = await saveProvider({
		id: "mix",
		previousId: "mix",
		name: "Mix",
		baseUrl: "http://127.0.0.1:9/v1",
		keyEnv: "MIX_KEY",
		models: ["chat"],
	});
	assert.equal(pruned.ok, true);
	if (!pruned.ok) return;
	assert.deepEqual(pruned.provider.modelApis, { chat: "openai-completions" });

	removeProvider("mix");
	removeProvider("plain-api");
});

/**
 * 2026-11-27：读文件的非法协议名回退缺省；buildModel 按模型选协议，
 * 且 provider 按 model.api 分发到真的适配器（抓 fetch 的 URL 验）。
 * 用带 query 的独立模块实例，避免污染本文件其它用例的 faux 单例。
 */
test("modelApis 装配：Responses 模型带 compat，变体继承，分发到 /responses（2026-11-27）", async () => {
	const apiDir = mkdtempSync(join(tmpdir(), "lifediary-model-apis-"));
	const apiProviders = join(apiDir, "providers.json");
	const apiRuntime = join(apiDir, "runtime.json");
	writeFileSync(
		apiProviders,
		`${JSON.stringify({
			schemaVersion: 1,
			providers: [
				{
					id: "mix",
					name: "Mix",
					baseUrl: "http://127.0.0.1:9/v1",
					keyEnv: "MIX_KEY",
					models: ["resp", "chat"],
					// bad 非法 → 回退缺省；ghost 不在清单 → 丢弃
					modelApis: {
						resp: "openai-responses",
						chat: "openai-completions",
						bad: "responses-native",
						ghost: "openai-responses",
					},
					createdAt: "2026-11-27T00:00:00.000Z",
				},
				{
					id: "plain",
					name: "Plain",
					baseUrl: "http://127.0.0.1:9/v1",
					keyEnv: "PLAIN_KEY",
					models: ["p1"],
					createdAt: "2026-11-27T00:00:00.000Z",
				},
				{
					// 空清单供应商（allowEmptyModels 的建档中间态）：createProvider 不接受空 api map
					id: "empty",
					name: "Empty",
					baseUrl: "http://127.0.0.1:9/v1",
					keyEnv: "EMPTY_KEY",
					models: [],
					createdAt: "2026-11-27T00:00:00.000Z",
				},
			],
		})}\n`,
	);

	const envKeys = [
		"LLM_PROVIDER",
		"LLM_API_KEY",
		"PROVIDERS_CONFIG",
		"PROVIDERS_PATH",
		"MODEL_RUNTIME_PATH",
		"MODEL_VARIANT_PRESEEDED",
		"MIX_KEY",
	] as const;
	const saved = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
	try {
		process.env.LLM_PROVIDER = "";
		process.env.LLM_API_KEY = "";
		process.env.PROVIDERS_CONFIG = "true";
		process.env.PROVIDERS_PATH = apiProviders;
		process.env.MODEL_RUNTIME_PATH = apiRuntime;
		process.env.MODEL_VARIANT_PRESEEDED = "true";
		process.env.MIX_KEY = "probe-key";
		const fresh = await import(`./provider.ts?modelApis=${Date.now()}`);
		const catalog = fresh.providerCatalog();
		assert.deepEqual(catalog.providers.find((item: { id: string }) => item.id === "mix")?.modelApis, {
			chat: "openai-completions",
			resp: "openai-responses",
		});
		assert.deepEqual(catalog.providers.find((item: { id: string }) => item.id === "plain")?.modelApis, {});

		const models = fresh.currentModels();
		assert.equal(models.getModel("empty", "none"), undefined, "空清单供应商也能装配（不抛）");
		const resp = models.getModel("mix", "resp") as
			| { api?: string; compat?: Record<string, unknown> }
			| undefined;
		assert.equal(resp?.api, "openai-responses");
		assert.deepEqual(resp?.compat, {
			supportsToolSearch: true,
			supportsMidConvoSystemMessages: true,
		});
		const chat = models.getModel("mix", "chat") as
			| { api?: string; compat?: Record<string, unknown> }
			| undefined;
		assert.equal(chat?.api, "openai-completions");
		assert.equal(chat?.compat, undefined, "completions 模型不额外设 compat");
		const plainModel = models.getModel("plain", "p1") as { api?: string } | undefined;
		assert.equal(plainModel?.api, "openai-completions", "旧文件缺省 = completions");

		// 思考变体从基座浅拷贝：api / compat 必须一起带过去
		const variant = models.getModel("mix", "resp#think-off") as
			| { api?: string; compat?: Record<string, unknown>; samplingParams?: Record<string, unknown> }
			| undefined;
		assert.equal(variant?.api, "openai-responses");
		assert.deepEqual(variant?.compat, {
			supportsToolSearch: true,
			supportsMidConvoSystemMessages: true,
		});
		// Responses 不认 completions 形状的 samplingParams（实测 OpenCode 对 enable_thinking 400）
		assert.deepEqual(variant?.samplingParams, { model: "resp" }, "off 变体不送 reasoning/enable_thinking");
		const lowVariant = models.getModel("mix", "resp#think-low") as
			| { samplingParams?: Record<string, unknown> }
			| undefined;
		assert.deepEqual(lowVariant?.samplingParams, {
			model: "resp",
			reasoning: { effort: "low" },
		});
		const chatVariant = models.getModel("mix", "chat#think-off") as
			| { samplingParams?: Record<string, unknown> }
			| undefined;
		assert.deepEqual(
			chatVariant?.samplingParams,
			{ model: "chat", enable_thinking: false },
			"Completions 变体保持原形状",
		);
		// 任务变体：enable_thinking→reasoning.effort、max_tokens→max_output_tokens，
		// response_format 不搬到 Responses
		const taskRef = fresh.taskModelRef({
			temperature: 0.2,
			maxTokens: 500,
			responseFormat: { type: "json_object" },
		});
		assert.equal(taskRef.provider, "mix");
		const taskVariant = models.getModel(taskRef.provider, taskRef.modelId) as
			| { samplingParams?: Record<string, unknown> }
			| undefined;
		assert.deepEqual(taskVariant?.samplingParams, {
			model: "resp",
			temperature: 0.2,
			reasoning: { effort: "high" },
			max_output_tokens: 500,
		});

		// 分发验证：同一供应商下两条协议各打各的端点（fetch 只抓 URL 就中止）
		const urls: string[] = [];
		const fetchStub = (async (input: unknown) => {
			urls.push(String(input));
			throw new Error("probe-stop");
		}) as unknown as typeof fetch;
		const run = async (model: Parameters<typeof models.streamSimple>[0]) => {
			const stream = models.streamSimple(
				model,
				{ messages: [{ role: "user", content: "hi", timestamp: 0 }] },
				{ fetch: fetchStub, maxRetries: 0, reasoning: "off" },
			);
			for await (const event of stream) void event;
		};
		await run(models.getModel("mix", "resp")!);
		await run(models.getModel("mix", "chat")!);
		assert.equal(urls.length, 2, `两次请求都应到达 fetch：${urls.join(", ")}`);
		assert.ok(urls[0]?.endsWith("/responses"), `Responses 模型打到 /responses：${urls[0]}`);
		assert.ok(
			urls[1]?.endsWith("/chat/completions"),
			`Completions 模型打到 /chat/completions：${urls[1]}`,
		);
	} finally {
		for (const key of envKeys) {
			const value = saved[key];
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		rmSync(apiDir, { recursive: true, force: true });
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
		// 上游元数据优先；none 过滤掉、xhigh 保留；不补 off
		assert.deepEqual(r1.detection.thinkingLevels, ["low", "high", "xhigh", "max"]);
		assert.equal(r1.detection.levels.max, "rejected", "探测结论仍逐档返回");

		const r2 = await detectProviderModel("meta", "m2");
		assert.equal(r2.ok, true);
		if (!r2.ok) return;
		assert.deepEqual(r2.detection.thinkingLevels, ["low", "medium"]);

		const r3 = await detectProviderModel("meta", "m3");
		assert.equal(r3.ok, true);
		if (!r3.ok) return;
		// 元数据没有 → 只留探测 ok 的档（medium/max rejected），不补 off
		assert.deepEqual(r3.detection.thinkingLevels, ["minimal", "low", "high", "xhigh"]);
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

		// 元数据缺失：探测 minimal/low/high/xhigh ok、medium/max rejected → 旧行为 off + 探测 ok
		await probeAndPersist("probe", "p2");
		assert.deepEqual(readLevels()?.p2, ["off", "minimal", "low", "high", "xhigh"]);

		// 元数据缺失且探测有 unknown：不写
		await probeAndPersist("probe", "p3");
		assert.equal(readLevels()?.p3, undefined);
	} finally {
		globalThis.fetch = realFetch;
	}
});

/**
 * 2026-12-07：搜索专用 key 不得被模型 provider 当作 key。
 * 写进 providers.json 后加载必须报错（fail-closed），错误明确点名「搜索专用 key」。
 */
test("providers.json 的 keyEnv 写成搜索专用 key → 加载报错且不采用该配置（2026-12-07）", async () => {
	const dir = mkdtempSync(join(tmpdir(), "lifediary-searchkey-provider-"));
	const file = join(dir, "providers.json");
	writeFileSync(
		file,
		`${JSON.stringify({
			schemaVersion: 1,
			providers: [
				{
					id: "leaky",
					name: "Leaky",
					baseUrl: "http://127.0.0.1:9/v1",
					keyEnv: "DEEPSEEK_SEARCH_API_KEY",
					models: ["m1"],
					createdAt: "2026-12-07T00:00:00.000Z",
				},
			],
		})}\n`,
	);

	const envKeys = [
		"LLM_PROVIDER",
		"LLM_API_KEY",
		"PROVIDERS_CONFIG",
		"PROVIDERS_PATH",
		"MODEL_RUNTIME_PATH",
	] as const;
	const saved = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
	const errors: string[] = [];
	const originalError = console.error;
	console.error = (...args: unknown[]) => {
		errors.push(args.map((item) => String(item)).join(" "));
	};
	try {
		process.env.LLM_PROVIDER = "";
		process.env.LLM_API_KEY = "";
		process.env.PROVIDERS_CONFIG = "true";
		process.env.PROVIDERS_PATH = file;
		process.env.MODEL_RUNTIME_PATH = join(dir, "runtime.json");
		const fresh = await import(`./provider.ts?searchkey=${Date.now()}`);
		const catalog = fresh.providerCatalog();
		assert.equal(catalog.providers.length, 0, "坏配置不被采用（回退 env-only，且无 LLM_API_KEY）");
		const joined = errors.join("\n");
		assert.match(joined, /搜索专用 key/, "加载错误要点明是搜索专用 key");
		assert.match(joined, /DEEPSEEK_SEARCH_API_KEY/, "加载错误要带出变量名");
		assert.match(joined, /leaky/, "加载错误要带出 provider id");
	} finally {
		console.error = originalError;
		for (const key of envKeys) {
			const value = saved[key];
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		rmSync(dir, { recursive: true, force: true });
	}
});

/**
 * 2026-12-13 供应商默认协议：写入口三态 + ProviderDetail 返回生效值。
 * 缺省 completions 不落盘；undefined 保留旧值；null 删除；非法值 400。
 */
test("defaultApi：写入口三态、详情返回生效值（2026-12-13）", async () => {
	const base = {
		id: "defprov",
		name: "Def",
		baseUrl: "http://127.0.0.1:9/v1",
		keyEnv: "DEF_KEY",
		models: ["m1"],
	};
	const rawOf = () => {
		const raw = JSON.parse(readFileSync(providersPath, "utf8")) as {
			providers: { id: string; defaultApi?: string }[];
		};
		return raw.providers.find((item) => item.id === "defprov")?.defaultApi;
	};

	const initial = await saveProvider(base);
	assert.equal(initial.ok, true);
	if (!initial.ok) return;
	assert.equal(initial.provider.defaultApi, "openai-completions");
	assert.equal(rawOf(), undefined, "缺省不落盘");

	const written = await saveProvider({ ...base, previousId: "defprov", defaultApi: "openai-responses" });
	assert.equal(written.ok, true);
	if (!written.ok) return;
	assert.equal(written.provider.defaultApi, "openai-responses");
	assert.equal(rawOf(), "openai-responses");

	// undefined（不传字段）= 保留旧值，旧客户端不丢配置
	const kept = await saveProvider({ ...base, previousId: "defprov" });
	assert.equal(kept.ok, true);
	if (!kept.ok) return;
	assert.equal(kept.provider.defaultApi, "openai-responses");
	assert.equal(rawOf(), "openai-responses");

	// 显式写 completions 也合法（UI 下次保存会归一成 null）
	const explicit = await saveProvider({
		...base,
		previousId: "defprov",
		defaultApi: "openai-completions",
	});
	assert.equal(explicit.ok, true);
	if (!explicit.ok) return;
	assert.equal(explicit.provider.defaultApi, "openai-completions");
	assert.equal(rawOf(), "openai-completions");

	// null = 删除字段
	const cleared = await saveProvider({ ...base, previousId: "defprov", defaultApi: null });
	assert.equal(cleared.ok, true);
	if (!cleared.ok) return;
	assert.equal(cleared.provider.defaultApi, "openai-completions");
	assert.equal(rawOf(), undefined);

	// 非法值 / 非字符串：显式保存不静默吞错
	for (const badValue of ["responses-native", 1, ["openai-responses"]]) {
		const rejected = await saveProvider({ ...base, previousId: "defprov", defaultApi: badValue });
		assert.equal(rejected.ok, false);
		if (!rejected.ok) assert.equal(rejected.error, "bad_default_api");
	}
	const stillCleared = providerCatalog().providers.find((item) => item.id === "defprov");
	assert.equal(stillCleared?.defaultApi, "openai-completions", "拒绝的写入不改存盘");

	removeProvider("defprov");
});

/**
 * 2026-12-13 读盘归一与装配：模型覆盖 > 默认 > completions；
 * 拼错的 defaultApi 只回退该字段并 warn，整份文件仍可读；变体继承基座协议。
 */
test("defaultApi 解析顺序与装配：覆盖 > 默认 > completions（2026-12-13）", async () => {
	const defDir = mkdtempSync(join(tmpdir(), "lifediary-default-api-"));
	const defProviders = join(defDir, "providers.json");
	writeFileSync(
		defProviders,
		`${JSON.stringify({
			schemaVersion: 1,
			providers: [
				{
					id: "resp-default",
					name: "RespDefault",
					baseUrl: "http://127.0.0.1:9/v1",
					keyEnv: "RD_KEY",
					models: ["a", "b"],
					defaultApi: "openai-responses",
					modelApis: { b: "openai-completions" },
					createdAt: "2026-12-13T00:00:00.000Z",
				},
				{
					id: "override-only",
					name: "OverrideOnly",
					baseUrl: "http://127.0.0.1:9/v1",
					keyEnv: "OO_KEY",
					models: ["x", "y"],
					modelApis: { x: "openai-responses" },
					createdAt: "2026-12-13T00:00:00.000Z",
				},
				{
					id: "typo-default",
					name: "TypoDefault",
					baseUrl: "http://127.0.0.1:9/v1",
					keyEnv: "TY_KEY",
					models: ["z"],
					defaultApi: "responses-native",
					createdAt: "2026-12-13T00:00:00.000Z",
				},
			],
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
	const warnings: string[] = [];
	const originalWarn = console.warn;
	console.warn = (...args: unknown[]) => {
		warnings.push(args.map((item) => String(item)).join(" "));
	};
	try {
		process.env.LLM_PROVIDER = "";
		process.env.LLM_API_KEY = "";
		process.env.PROVIDERS_CONFIG = "true";
		process.env.PROVIDERS_PATH = defProviders;
		process.env.MODEL_RUNTIME_PATH = join(defDir, "runtime.json");
		process.env.MODEL_VARIANT_PRESEEDED = "true";

		const fresh = await import(`./provider.ts?defaultapi=${Date.now()}`);
		const catalog = fresh.providerCatalog();
		const detailOf = (id: string) => catalog.providers.find((item: { id: string }) => item.id === id);
		assert.equal(detailOf("resp-default")?.defaultApi, "openai-responses");
		assert.equal(detailOf("override-only")?.defaultApi, "openai-completions");
		assert.equal(detailOf("typo-default")?.defaultApi, "openai-completions");
		// modelApis 保持稀疏，不被 defaultApi 展开
		assert.deepEqual(detailOf("resp-default")?.modelApis, { b: "openai-completions" });
		assert.deepEqual(detailOf("override-only")?.modelApis, { x: "openai-responses" });
		assert.deepEqual(detailOf("typo-default")?.modelApis, {});

		const joinedWarnings = warnings.join("\n");
		assert.match(joinedWarnings, /defaultApi=.*responses-native/, "拼错值要告警");
		assert.match(joinedWarnings, /openai-completions/, "告警要说明回退到缺省协议");

		const models = fresh.currentModels();
		const apiOf = (provider: string, modelId: string) =>
			(models.getModel(provider, modelId) as { api?: string } | undefined)?.api;
		assert.equal(apiOf("resp-default", "a"), "openai-responses", "默认覆盖全部未单独配置的模型");
		assert.equal(apiOf("resp-default", "b"), "openai-completions", "逐模型覆盖优先于供应商默认");
		assert.equal(apiOf("override-only", "x"), "openai-responses", "只有覆盖时按覆盖");
		assert.equal(apiOf("override-only", "y"), "openai-completions", "无默认无覆盖 = completions");
		assert.equal(apiOf("typo-default", "z"), "openai-completions", "拼错默认回退 completions");

		const variant = models.getModel("resp-default", "a#think-off") as { api?: string } | undefined;
		assert.equal(variant?.api, "openai-responses", "思考变体继承基座的默认协议");
	} finally {
		console.warn = originalWarn;
		for (const key of envKeys) {
			const value = saved[key];
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		rmSync(defDir, { recursive: true, force: true });
	}
});

/**
 * 2026-12-13 临时预览端点（库层）：正常返回、错误码、Key 解析顺序与纪律。
 * 全部用 fetch 桩，不依赖 live 数据。
 */
test("previewProviderModels：形状、错误码与 Key 纪律（2026-12-13）", async () => {
	const realFetch = globalThis.fetch;
	const realLog = console.log;
	const calls: { url: string; auth: string | undefined }[] = [];
	const logs: string[] = [];
	let responder: () => Response = () =>
		new Response(
			JSON.stringify({ data: [{ id: "model-a" }, { id: "model-b" }, { id: "whisper-audio" }] }),
			{ status: 200 },
		);
	globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
		const headers = init?.headers as Record<string, string> | undefined;
		calls.push({ url: String(input), auth: headers?.authorization });
		return responder();
	}) as typeof fetch;
	console.log = (...args: unknown[]) => {
		logs.push(args.map((item) => String(item)).join(" "));
	};
	try {
		const ok = await previewProviderModels({
			baseUrl: " https://api.example.com/v1/ ",
			apiKey: " sk-test ",
		});
		assert.equal(ok.ok, true);
		if (!ok.ok) return;
		assert.deepEqual(ok.models, ["model-a", "model-b"], "过滤非对话模型");
		// 没给 recommended_api = 保守保留，api 为 null（跟随供应商默认）
		assert.deepEqual(ok.items, [
			{ id: "model-a", api: null },
			{ id: "model-b", api: null },
		]);
		assert.equal(calls.at(-1)?.url, "https://api.example.com/v1/models");
		assert.equal(calls.at(-1)?.auth, "Bearer sk-test", "显式 Key 走 Authorization");
		assert.ok(!JSON.stringify(ok).includes("sk-test"), "响应不回显 Key");

		// providerId：用已保存供应商的 env key
		const savedProvider = await saveProvider({
			id: "pv",
			name: "Preview",
			baseUrl: "https://api.example.com/v1",
			keyEnv: "PV_KEY",
			models: ["m1"],
		});
		assert.equal(savedProvider.ok, true);
		process.env.PV_KEY = "env-secret";
		const byId = await previewProviderModels({
			baseUrl: "https://api.example.com/v1",
			providerId: "pv",
		});
		assert.equal(byId.ok, true);
		assert.equal(calls.at(-1)?.auth, "Bearer env-secret", "providerId 读已保存的 env key");

		// 显式 apiKey 优先于 providerId
		const explicit = await previewProviderModels({
			baseUrl: "https://api.example.com/v1",
			apiKey: "explicit-key",
			providerId: "pv",
		});
		assert.equal(explicit.ok, true);
		assert.equal(calls.at(-1)?.auth, "Bearer explicit-key");

		// 不带 Key 且没有 providerId：不带 Authorization（本机免鉴权网关）
		const anonymous = await previewProviderModels({ baseUrl: "https://api.example.com/v1" });
		assert.equal(anonymous.ok, true);
		assert.equal(calls.at(-1)?.auth, undefined);

		// 未知供应商：404，不发请求
		const beforeUnknown = calls.length;
		const unknown = await previewProviderModels({
			baseUrl: "https://api.example.com/v1",
			providerId: "nope",
		});
		assert.equal(unknown.ok, false);
		if (!unknown.ok) {
			assert.equal(unknown.status, 404);
			assert.equal(unknown.error, "unknown_provider");
		}
		assert.equal(calls.length, beforeUnknown, "unknown_provider 不发上游请求");

		// baseUrl 缺失 / 非 http / 超长
		for (const baseUrl of ["", "ftp://api.example.com/v1", `https://a.example/${"x".repeat(600)}`]) {
			const rejected = await previewProviderModels({ baseUrl });
			assert.equal(rejected.ok, false);
			if (!rejected.ok) {
				assert.equal(rejected.status, 400);
				assert.equal(rejected.error, "bad_base_url");
			}
		}

		// apiKey 超长
		const longKey = await previewProviderModels({
			baseUrl: "https://api.example.com/v1",
			apiKey: "k".repeat(513),
		});
		assert.equal(longKey.ok, false);
		if (!longKey.ok) assert.equal(longKey.error, "bad_request");

		// 上游非 2xx
		responder = () => new Response("boom", { status: 500 });
		const upstreamError = await previewProviderModels({ baseUrl: "https://api.example.com/v1" });
		assert.equal(upstreamError.ok, false);
		if (!upstreamError.ok) {
			assert.equal(upstreamError.status, 400);
			assert.equal(upstreamError.error, "models_fetch_failed");
			assert.match(upstreamError.message, /500/);
		}

		// 非法 JSON
		responder = () => new Response("not json", { status: 200 });
		const badJson = await previewProviderModels({ baseUrl: "https://api.example.com/v1" });
		assert.equal(badJson.ok, false);
		if (!badJson.ok) assert.equal(badJson.error, "models_fetch_failed");

		// 空清单 = bad_models（与拉取失败区分）
		responder = () => new Response(JSON.stringify({ data: [] }), { status: 200 });
		const empty = await previewProviderModels({ baseUrl: "https://api.example.com/v1" });
		assert.equal(empty.ok, false);
		if (!empty.ok) {
			assert.equal(empty.status, 400);
			assert.equal(empty.error, "bad_models");
		}

		// PROVIDERS_CONFIG=false 统一关闭
		responder = () =>
			new Response(JSON.stringify({ data: [{ id: "model-a" }] }), { status: 200 });
		process.env.PROVIDERS_CONFIG = "false";
		const disabled = await previewProviderModels({ baseUrl: "https://api.example.com/v1" });
		assert.equal(disabled.ok, false);
		if (!disabled.ok) {
			assert.equal(disabled.status, 400);
			assert.equal(disabled.error, "providers_disabled");
		}

		// 日志只记 provider 与条数，不含 Key / baseUrl
		assert.ok(
			logs.some((line) => line.includes("[models-preview] provider=pv count=2")),
			`应记 provider 与条数：${logs.join(" | ")}`,
		);
		for (const line of logs) {
			assert.ok(!line.includes("sk-test"), "日志不含显式 Key");
			assert.ok(!line.includes("env-secret"), "日志不含 env Key");
			assert.ok(!line.includes("explicit-key"), "日志不含显式 Key（providerId 分支）");
			assert.ok(!line.includes("api.example.com"), "日志不含 baseUrl");
		}
	} finally {
		process.env.PROVIDERS_CONFIG = "true";
		delete process.env.PV_KEY;
		console.log = realLog;
		globalThis.fetch = realFetch;
		removeProvider("pv");
	}
});

/**
 * 2026-12-13 OpenCode 直连模板：上游 `/models` 的 `recommended_api` 决定线协议。
 * 形状取自 `.tmp/opencode-direct-probe-1213/models-raw.json`（必要片段内联，测试不依赖 .tmp）。
 */
const opencodeMixedPayload = {
	object: "list",
	data: [
		{ id: "chat-a", object: "model", recommended_api: "chat-completions" },
		{ id: "resp-a", object: "model", recommended_api: "responses" },
		{ id: "no-api-a", object: "model" },
		{ id: "embed-a", object: "model", recommended_api: "embeddings" },
		{ id: "image-a", object: "model", recommended_api: "images" },
		{ id: "decision-a", object: "model", recommended_api: "systemone" },
		// 兜底：声明是对话协议、但 id 命中非对话正则 → 仍丢弃
		{ id: "whisper-audio", object: "model", recommended_api: "chat-completions" },
		// 重复 id：只保留第一次出现的行
		{ id: "chat-a", object: "model", recommended_api: "chat-completions" },
	],
};

test("previewProviderModels：recommended_api 映射与过滤，items 与 models 一一对应（2026-12-13）", async () => {
	const realFetch = globalThis.fetch;
	globalThis.fetch = (async () =>
		new Response(JSON.stringify(opencodeMixedPayload), { status: 200 })) as typeof fetch;
	try {
		const result = await previewProviderModels({ baseUrl: "https://opencode.example/v1" });
		assert.equal(result.ok, true);
		if (!result.ok) return;
		assert.deepEqual(result.models, ["chat-a", "resp-a", "no-api-a"], "混协议只留对话模型");
		assert.deepEqual(result.items, [
			{ id: "chat-a", api: "openai-completions" },
			{ id: "resp-a", api: "openai-responses" },
			{ id: "no-api-a", api: null },
		]);
		assert.equal(result.items.length, result.models.length, "items 与 models 条数一致");
		result.items.forEach((item, index) => {
			assert.equal(item.id, result.models[index], "items 顺序与 models 对应");
		});
	} finally {
		globalThis.fetch = realFetch;
	}
});

test("modelsUrl 代拉与预览同一套过滤，写进清单的仍是扁平 id（2026-12-13）", async () => {
	const realFetch = globalThis.fetch;
	process.env.MIXED_MODELS_KEY = "mixed-secret";
	globalThis.fetch = (async () =>
		new Response(JSON.stringify(opencodeMixedPayload), { status: 200 })) as typeof fetch;
	try {
		const result = await saveProvider({
			id: "mixed-models",
			name: "MixedModels",
			baseUrl: "https://opencode.example/v1",
			keyEnv: "MIXED_MODELS_KEY",
			models: [],
			modelsUrl: "https://opencode.example/v1/models",
		});
		assert.equal(result.ok, true);
		if (!result.ok) return;
		assert.deepEqual(result.provider.models, ["chat-a", "resp-a", "no-api-a"]);
	} finally {
		delete process.env.MIXED_MODELS_KEY;
		globalThis.fetch = realFetch;
		removeProvider("mixed-models");
	}
});

after(() => {
	rmSync(dir, { recursive: true, force: true });
});
