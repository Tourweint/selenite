import assert from "node:assert/strict";
import { test } from "node:test";

import { selectWorkerModel } from "./worker-model-selection.ts";
import { ticketWorkerText, type ConfiguredModelLookup } from "./executor-config.ts";

/**
 * 模型 / 推理档优先级（2026-12-12 一期 C）：
 * 显式 > profile > 执行器干活模型 > 默认；两个回滚开关各自忽略对应字段；
 * 外部 CLI 不支持思考档时明确拒绝，不传假参数；显式换模型必须清掉旧 route。
 */

const MODELS: Record<string, { providerId: string; thinkingLevels: string[]; route: unknown }> = {
	"m-small": {
		providerId: "p1",
		thinkingLevels: ["off", "low", "high"],
		route: { baseUrl: "https://p1.example/v1", keyEnv: "P1_KEY" },
	},
	"m-big": {
		providerId: "p2",
		thinkingLevels: ["off", "low", "medium", "high", "xhigh", "max"],
		route: null,
	},
};

function lookup(modelId: string, providerId?: string): ConfiguredModelLookup {
	const hit = MODELS[modelId];
	if (!hit) {
		return { ok: false, reason: "unknown_model", candidates: Object.keys(MODELS) };
	}
	if (providerId && providerId !== hit.providerId) {
		return { ok: false, reason: "provider_mismatch", candidates: [hit.providerId] };
	}
	return {
		ok: true,
		modelId,
		providerId: hit.providerId,
		thinkingLevels: hit.thinkingLevels,
		route: hit.route as { baseUrl: string; keyEnv: string } | null,
	};
}

const WORK = { workModel: "m-work", workProviderId: "pw" };

test("优先级：显式 > profile > 干活模型", () => {
	const explicit = selectWorkerModel({
		executorKind: "pool",
		...WORK,
		profileModel: "m-small",
		explicitModel: "m-big",
		lookup,
	});
	assert.equal(explicit.ok, true);
	if (!explicit.ok) return;
	assert.equal(explicit.selection.model, "m-big");
	assert.equal(explicit.selection.modelSource, "explicit");
	assert.equal(explicit.selection.providerId, "p2");
	// m-big 的 route 是 null：调用方必须清掉旧 route。
	assert.equal(explicit.selection.route, null);

	const profile = selectWorkerModel({
		executorKind: "pool",
		...WORK,
		profileModel: "m-small",
		lookup,
	});
	assert.equal(profile.ok, true);
	if (!profile.ok) return;
	assert.equal(profile.selection.model, "m-small");
	assert.equal(profile.selection.modelSource, "profile");
	assert.deepEqual(profile.selection.route, MODELS["m-small"]!.route);

	const work = selectWorkerModel({ executorKind: "pool", ...WORK, lookup });
	assert.equal(work.ok, true);
	if (!work.ok) return;
	assert.equal(work.selection.model, "m-work");
	assert.equal(work.selection.modelSource, "work");
	// 干活模型不在目录里：不挡单、也不改 route（调用方保留执行器的 route）。
	assert.equal(work.selection.route, undefined);
});

test("推理档：显式 > profile；模型支持域外明确拒绝", () => {
	const ok = selectWorkerModel({
		executorKind: "pool",
		...WORK,
		profileReasoning: "low",
		explicitReasoning: "high",
		lookup,
		profileModel: "m-small",
	});
	assert.equal(ok.ok, true);
	if (!ok.ok) return;
	assert.equal(ok.selection.reasoning, "high");
	assert.equal(ok.selection.reasoningSource, "explicit");

	const outside = selectWorkerModel({
		executorKind: "pool",
		workModel: "m-small",
		explicitReasoning: "max",
		lookup,
	});
	assert.equal(outside.ok, false);
	if (outside.ok) return;
	assert.equal(outside.code, "reasoning_not_supported");
	assert.match(outside.message, /off \/ low \/ high/);
});

test("外部 CLI：能力表没有 reasoning 就明确拒绝（profile_not_supported）", () => {
	for (const executorKind of ["claude-code", "codex", "qwen"]) {
		const result = selectWorkerModel({
			executorKind,
			workModel: "sonnet",
			explicitReasoning: "high",
			lookup,
		});
		assert.equal(result.ok, false, `${executorKind} 必须拒绝`);
		if (result.ok) continue;
		assert.equal(result.code, "profile_not_supported");
	}
	// 不请求思考档时，外部 CLI 的自由文本模型照常可用（不拿本机清单卡它）。
	const free = selectWorkerModel({ executorKind: "claude-code", workModel: "sonnet" });
	assert.equal(free.ok, true);
	if (!free.ok) return;
	assert.equal(free.selection.model, "sonnet");
});

test("回滚：MODEL=false 忽略显式 / profile 模型；REASONING=false 忽略思考档", () => {
	const modelOff = selectWorkerModel({
		executorKind: "pool",
		...WORK,
		profileModel: "m-small",
		explicitModel: "m-big",
		env: { WORKER_PROFILE_MODEL: "false" } as NodeJS.ProcessEnv,
		lookup,
	});
	assert.equal(modelOff.ok, true);
	if (!modelOff.ok) return;
	assert.equal(modelOff.selection.model, "m-work");

	const reasoningOff = selectWorkerModel({
		executorKind: "claude-code",
		workModel: "sonnet",
		explicitReasoning: "high",
		env: { WORKER_PROFILE_REASONING: "off" } as NodeJS.ProcessEnv,
		lookup,
	});
	assert.equal(reasoningOff.ok, true, "开关关掉后外部 CLI 也不因 reasoning 被拒");
	if (!reasoningOff.ok) return;
	assert.equal(reasoningOff.selection.reasoning, undefined);
});

test("错误码：未知模型 / 供应商不匹配 / providerId 单独出现", () => {
	const unknown = selectWorkerModel({
		executorKind: "pool",
		explicitModel: "nope",
		lookup,
	});
	assert.equal(unknown.ok, false);
	if (unknown.ok) return;
	assert.equal(unknown.code, "unknown_model");

	const mismatch = selectWorkerModel({
		executorKind: "pool",
		explicitModel: "m-small",
		explicitProviderId: "p2",
		lookup,
	});
	assert.equal(mismatch.ok, false);
	if (mismatch.ok) return;
	assert.equal(mismatch.code, "model_provider_mismatch");

	const orphan = selectWorkerModel({
		executorKind: "pool",
		explicitProviderId: "p1",
		lookup,
	});
	assert.equal(orphan.ok, false);
	if (orphan.ok) return;
	assert.equal(orphan.code, "invalid_model");
});

test("任务详情文案：模型 · 档位（中文短标签）", () => {
	assert.equal(
		ticketWorkerText({ kind: "pool", label: "执行器池", model: "m1", reasoning: "high" }),
		"执行器池 · 模型 m1 · 档位 高",
	);
	assert.equal(
		ticketWorkerText({ kind: "pool", label: "执行器池", reasoning: "max" }),
		"执行器池 · 档位 最多",
	);
});
