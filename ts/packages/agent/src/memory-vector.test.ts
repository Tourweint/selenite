/**
 * 语义召回装配开关的口径单测（2026-12-24 接线）。
 *
 * 只测"配置怎么定"这一层：env > 设置页文件 > 内置默认，以及缺密钥 / 关开关时
 * 必须安静降级（不许把记忆整体搞哑）。不真打上游——上游连通性由
 * `GET /api/v1/agent/memory/vector-status?probe=…` 在活着的进程里验。
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { MemoryEngine } from "@lifediary/memory";
import {
	MEMORY_VECTOR_DEFAULTS,
	memorySemanticThreshold,
	memoryVectorApiKey,
	memoryVectorBaseUrl,
	memoryVectorDimensions,
	memoryVectorEnabled,
	memoryVectorModel,
	memoryVectorOptions,
	memoryVectorProvider,
	memoryVectorSettings,
	memoryVectorTopN,
	memoryVectorWarmTimeoutMs,
	warmMemoryQueryVector,
} from "./memory-vector.ts";

const root = mkdtempSync(join(tmpdir(), "memory-vector-"));
const settingsPath = join(root, "embedding-model.json");

function writeSettings(value: unknown): void {
	writeFileSync(settingsPath, typeof value === "string" ? value : JSON.stringify(value), "utf8");
}

function clearSettings(): void {
	rmSync(settingsPath, { force: true });
}

/** 干净 env：默认不带任何 MEMORY_* / 密钥，避免把本机进程环境带进断言。 */
function envWith(extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
	return { MEMORY_EMBEDDING_MODEL_CONFIG: settingsPath, ...extra };
}

const VALID_SETTINGS = {
	enabled: true,
	baseUrl: "https://example.test/v1",
	keyEnv: "MY_VECTOR_KEY",
	model: "text-embedding-v3",
	dimensions: 512,
	topN: 12,
	threshold: 0.42,
};

test("没存过设置、没写 env：默认开，模型 / 阈值 / TopN / 维度走内置默认", () => {
	clearSettings();
	const env = envWith();
	assert.equal(memoryVectorSettings(env), null);
	assert.equal(memoryVectorEnabled(env), true);
	assert.equal(memoryVectorModel(env), MEMORY_VECTOR_DEFAULTS.model);
	assert.equal(memoryVectorBaseUrl(env), MEMORY_VECTOR_DEFAULTS.baseUrl);
	assert.equal(memoryVectorDimensions(env), MEMORY_VECTOR_DEFAULTS.dimensions);
	assert.equal(memorySemanticThreshold(env), MEMORY_VECTOR_DEFAULTS.threshold);
	assert.equal(memoryVectorTopN(env), MEMORY_VECTOR_DEFAULTS.topN);
	assert.equal(memoryVectorWarmTimeoutMs(env), MEMORY_VECTOR_DEFAULTS.warmTimeoutMs);
});

test("缺密钥：provider 为 null，选项里 vectorEnabled=false（字面召回不受影响）", () => {
	clearSettings();
	const env = envWith();
	assert.equal(memoryVectorApiKey(env), "");
	assert.equal(memoryVectorProvider(env), null);
	const options = memoryVectorOptions(env);
	assert.equal(options.vectorEnabled, false);
	assert.equal(options.embeddingProvider, undefined);
	assert.equal(options.semanticThreshold, MEMORY_VECTOR_DEFAULTS.threshold);
});

test("设置页文件：enabled / 模型 / 维度 / TopN / 阈值 / keyEnv 全部生效", () => {
	writeSettings(VALID_SETTINGS);
	const env = envWith({ MY_VECTOR_KEY: "sk-test" });
	assert.equal(memoryVectorEnabled(env), true);
	assert.equal(memoryVectorModel(env), "text-embedding-v3");
	assert.equal(memoryVectorBaseUrl(env), "https://example.test/v1");
	assert.equal(memoryVectorDimensions(env), 512);
	assert.equal(memoryVectorTopN(env), 12);
	assert.equal(memorySemanticThreshold(env), 0.42);
	// 密钥只按变量名取，值不落文件
	assert.equal(memoryVectorApiKey(env), "sk-test");
	assert.notEqual(memoryVectorProvider(env), null);
});

test("设置页关掉：enabled=false 时不建 provider", () => {
	writeSettings({ ...VALID_SETTINGS, enabled: false });
	const env = envWith({ MY_VECTOR_KEY: "sk-test" });
	assert.equal(memoryVectorEnabled(env), false);
	assert.equal(memoryVectorProvider(env), null);
});

test("env 压过设置页：开关 / 模型 / 阈值 / TopN / 维度 / 密钥都能覆盖", () => {
	writeSettings(VALID_SETTINGS);
	const env = envWith({
		MY_VECTOR_KEY: "sk-from-settings",
		MEMORY_VECTOR_ENABLED: "false",
		MEMORY_EMBEDDING_MODEL: "text-embedding-v4",
		MEMORY_EMBEDDING_BASE_URL: "https://override.test/v1",
		MEMORY_EMBEDDING_DIMENSIONS: "1024",
		MEMORY_SEMANTIC_THRESHOLD: "0.6",
		MEMORY_VECTOR_TOPN: "80",
		MEMORY_EMBEDDING_API_KEY: "sk-from-env",
	});
	assert.equal(memoryVectorEnabled(env), false);
	assert.equal(memoryVectorModel(env), "text-embedding-v4");
	assert.equal(memoryVectorBaseUrl(env), "https://override.test/v1");
	assert.equal(memoryVectorDimensions(env), 1024);
	assert.equal(memorySemanticThreshold(env), 0.6);
	assert.equal(memoryVectorTopN(env), 80);
	assert.equal(memoryVectorApiKey(env), "sk-from-env");
});

test("env 显式打开能压过设置页的 false", () => {
	writeSettings({ ...VALID_SETTINGS, enabled: false });
	const env = envWith({ MEMORY_VECTOR_ENABLED: "on", MY_VECTOR_KEY: "sk-test" });
	assert.equal(memoryVectorEnabled(env), true);
	assert.notEqual(memoryVectorProvider(env), null);
});

test("非法 env 回落默认，越界 clamp 到边界（不因坏 env 把语义路弄没或撑爆）", () => {
	clearSettings();
	const env = envWith({
		MEMORY_SEMANTIC_THRESHOLD: "abc",
		MEMORY_VECTOR_TOPN: "0",
		MEMORY_EMBEDDING_DIMENSIONS: "-5",
		MEMORY_VECTOR_WARM_TIMEOUT_MS: "999999",
	});
	assert.equal(memorySemanticThreshold(env), MEMORY_VECTOR_DEFAULTS.threshold);
	assert.equal(memoryVectorTopN(env), 1);
	assert.equal(memoryVectorDimensions(env), 64);
	assert.equal(memoryVectorWarmTimeoutMs(env), 60000);
});

test("设置文件坏了：当作没存过，回落 env / 默认", () => {
	writeSettings("{ 这不是 JSON");
	assert.equal(memoryVectorSettings(envWith()), null);
	writeSettings({ enabled: "yes", baseUrl: 1 });
	assert.equal(memoryVectorSettings(envWith()), null);
	assert.equal(memoryVectorEnabled(envWith()), true);
});

test("预热 query 向量：没引擎 / 空文本 / 没密钥都不打上游", async () => {
	clearSettings();
	const engine = { prepareRecallQuery: async () => true } as unknown as MemoryEngine;
	assert.equal(await warmMemoryQueryVector(null, "任意", envWith()), false);
	assert.equal(await warmMemoryQueryVector(engine, "   ", envWith({ DASHSCOPE_API_KEY: "sk" })), false);
	assert.equal(await warmMemoryQueryVector(engine, "任意", envWith()), false);
});

test("预热 query 向量：引擎给结果就透传；上游卡住到硬超时则当没有向量（failopen）", async () => {
	clearSettings();
	const ok = { prepareRecallQuery: async () => true } as unknown as MemoryEngine;
	const no = { prepareRecallQuery: async () => false } as unknown as MemoryEngine;
	const hang = { prepareRecallQuery: () => new Promise<boolean>(() => {}) } as unknown as MemoryEngine;
	const env = envWith({ DASHSCOPE_API_KEY: "sk", MEMORY_VECTOR_WARM_TIMEOUT_MS: "500" });
	assert.equal(await warmMemoryQueryVector(ok, "任意", env), true);
	assert.equal(await warmMemoryQueryVector(no, "任意", env), false);
	const started = Date.now();
	assert.equal(await warmMemoryQueryVector(hang, "任意", env), false);
	assert.ok(Date.now() - started >= 400, "应当等到硬超时再放弃");
});

test("收尾：删掉临时设置文件", () => {
	clearSettings();
	rmSync(root, { recursive: true, force: true });
});
