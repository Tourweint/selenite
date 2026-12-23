import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { POOL_TOOL_NAMES } from "@lifediary/chancellor/work-task-profile";
import {
	agentProfileEnabled,
	parseWorkerProfileText,
	readWorkerProfile,
	renderWorkerProfileText,
	workerProfileModelEnabled,
	workerProfileReasoningEnabled,
	workerProfileSnapshot,
	workerProfilesDir,
	WORKER_PROFILE_PERSONA_LIMIT,
} from "./worker-profiles.ts";

/**
 * 命名工人模板解析（2026-12-11 子智能体建设 一期 A）。
 * 覆盖：合法 / 未知 / 非法工具 / 空 tools / 同名冲突 / YAML 列表拒绝 / system 文件。
 * 全部用临时目录，不碰真实 `.data`。
 */

const root = mkdtempSync(join(tmpdir(), "worker-profiles-"));

test.after(() => {
	rmSync(root, { recursive: true, force: true });
});

function parse(raw: string, name = "reviewer") {
	return parseWorkerProfileText(raw, name, root);
}

test("合法 profile：tools 收敛成 canonical 顺序，正文进 persona", () => {
	const result = parse(
		[
			"---",
			"name: reviewer",
			"description: 只读审查",
			"system: 你是只读审查员。",
			"tools: reply, read",
			"permission: read",
			"---",
			"发现问题只报告，不改文件。",
		].join("\n"),
	);
	assert.equal(result.ok, true);
	if (!result.ok) return;
	assert.equal(result.profile.name, "reviewer");
	assert.equal(result.profile.description, "只读审查");
	assert.deepEqual(result.profile.tools, ["read", "reply"]);
	assert.equal(result.profile.permission, "read");
	assert.match(result.profile.persona, /你是只读审查员/);
	assert.match(result.profile.persona, /不改文件/);
	// system 在正文之前
	assert.ok(result.profile.persona.indexOf("只读审查员") < result.profile.persona.indexOf("不改文件"));
});

test("扩容工具名：profile tools 可写 skill / 探索三件 / web_search，按固定顺序回", () => {
	const result = parse(["---", "description: 普通模板", "tools: read, skill, reply, glob", "---", ""].join("\n"));
	assert.equal(result.ok, true);
	if (!result.ok) return;
	assert.deepEqual(result.profile.tools, ["read", "reply", "glob", "skill"]);
});

test("没写 tools = 全 7 件（旧行为）", () => {
	const result = parse(["---", "description: 普通模板", "---", ""].join("\n"));
	assert.equal(result.ok, true);
	if (!result.ok) return;
	assert.deepEqual(result.profile.tools, [...POOL_TOOL_NAMES]);
});

test("tools: [] = 去掉了全部能力，只剩协议三件在执行时恒开", () => {
	const result = parse(["---", "tools: []", "---", ""].join("\n"));
	assert.equal(result.ok, true);
	if (!result.ok) return;
	assert.deepEqual(result.profile.tools, []);
});

test("非法工具名明确报错（delegate 不能授予）", () => {
	const result = parse(["---", "tools: read, delegate", "---", ""].join("\n"));
	assert.equal(result.ok, false);
	if (result.ok) return;
	assert.equal(result.code, "invalid_profile");
	assert.match(result.message, /delegate/);
	assert.match(result.message, /不能授予/);
});

test("YAML 列表写法明确拒绝，不静默放宽成全 7 件", () => {
	const result = parse(["---", "tools:", "  - read", "  - reply", "---", ""].join("\n"));
	assert.equal(result.ok, false);
	if (result.ok) return;
	assert.equal(result.code, "invalid_profile");
	assert.match(result.message, /YAML/);
});

test("frontmatter 的 name 与文件名冲突就报错", () => {
	const result = parse(["---", "name: other", "---", ""].join("\n"));
	assert.equal(result.ok, false);
	if (result.ok) return;
	assert.equal(result.code, "profile_conflict");
});

test("没有 frontmatter / 没闭合都报错", () => {
	const noFront = parse("你是审查员");
	assert.equal(noFront.ok, false);
	const unclosed = parse(["---", "tools: read", "正文"].join("\n"));
	assert.equal(unclosed.ok, false);
});

test("permission 只认三档", () => {
	const result = parse(["---", "permission: admin", "---", ""].join("\n"));
	assert.equal(result.ok, false);
	if (result.ok) return;
	assert.match(result.message, /permission/);
});

test("system 指向 profile 目录内的文件时读文件内容", () => {
	writeFileSync(join(root, "persona.md"), "来自文件的人设", "utf8");
	const result = parse(["---", "system: ./persona.md", "---", "补充一句"].join("\n"));
	assert.equal(result.ok, true);
	if (!result.ok) return;
	assert.match(result.profile.persona, /来自文件的人设/);
	assert.match(result.profile.persona, /补充一句/);
});

test("system 路径不能逃出 profile 目录", () => {
	const result = parse(["---", "system: ../outside.md", "---", ""].join("\n"));
	assert.equal(result.ok, false);
	if (result.ok) return;
	assert.match(result.message, /不能逃出/);
});

test("人设超过上限报错", () => {
	const result = parse(["---", "system: x", "---", "啊".repeat(WORKER_PROFILE_PERSONA_LIMIT)].join("\n"));
	assert.equal(result.ok, false);
	if (result.ok) return;
	assert.match(result.message, /上限/);
});

test("未知 profile：明确报 unknown_profile + 候选，不静默回退", () => {
	const dir = join(root, "unknown-dir");
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "writer.md"), ["---", "description: 写手", "---", ""].join("\n"));
	const env = { WORKER_PROFILES_DIR: dir } as NodeJS.ProcessEnv;
	const missing = readWorkerProfile("reviewer", env);
	assert.equal(missing.ok, false);
	if (missing.ok) return;
	assert.equal(missing.code, "unknown_profile");
	assert.deepEqual(missing.candidates, ["writer"]);

	const found = readWorkerProfile("writer", env);
	assert.equal(found.ok, true);
	if (!found.ok) return;
	assert.equal(found.profile.name, "writer");
});

test("目录读不到 = 未知 profile（不抛错）", () => {
	const env = { WORKER_PROFILES_DIR: join(root, "not-there") } as NodeJS.ProcessEnv;
	const result = readWorkerProfile("reviewer", env);
	assert.equal(result.ok, false);
	if (result.ok) return;
	assert.equal(result.code, "unknown_profile");
});

test("回滚开关 AGENT_PROFILE：缺省开，false/0/off 才关", () => {
	assert.equal(agentProfileEnabled({} as NodeJS.ProcessEnv), true);
	assert.equal(agentProfileEnabled({ AGENT_PROFILE: "false" } as NodeJS.ProcessEnv), false);
	assert.equal(agentProfileEnabled({ AGENT_PROFILE: "0" } as NodeJS.ProcessEnv), false);
	assert.equal(agentProfileEnabled({ AGENT_PROFILE: "off" } as NodeJS.ProcessEnv), false);
	assert.equal(agentProfileEnabled({ AGENT_PROFILE: "yes" } as NodeJS.ProcessEnv), true);
});

test("WORKER_PROFILES_DIR 可覆盖落点", () => {
	assert.equal(workerProfilesDir({ WORKER_PROFILES_DIR: "/tmp/x" } as NodeJS.ProcessEnv), "/tmp/x");
	assert.equal(workerProfilesDir({} as NodeJS.ProcessEnv), ".data/worker-profiles");
});

/* ── 2026-12-12 一期 C：模型 / 推理档 ───────────────────── */

const FAKE_MODELS: Record<string, { providerId: string; thinkingLevels: string[] }> = {
	"m-small": { providerId: "p1", thinkingLevels: ["off", "low", "high"] },
	"m-big": { providerId: "p2", thinkingLevels: ["off", "low", "medium", "high", "xhigh", "max"] },
};

function fakeLookup(modelId: string, providerId?: string) {
	const hit = FAKE_MODELS[modelId];
	if (!hit) {
		return { ok: false as const, reason: "unknown_model" as const, candidates: Object.keys(FAKE_MODELS) };
	}
	if (providerId && providerId !== hit.providerId) {
		return { ok: false as const, reason: "provider_mismatch" as const, candidates: [hit.providerId] };
	}
	return { ok: true as const, model: hit };
}

function parseWithModels(raw: string, env: NodeJS.ProcessEnv = {}) {
	return parseWorkerProfileText(raw, "reviewer", root, { lookup: fakeLookup, env });
}

test("模型 / 推理档：合法时进 profile 与快照", () => {
	const result = parseWithModels(
		["---", "model: m-big", "providerId: p2", "reasoning: xhigh", "---", ""].join("\n"),
	);
	assert.equal(result.ok, true);
	if (!result.ok) return;
	assert.equal(result.profile.model, "m-big");
	assert.equal(result.profile.providerId, "p2");
	assert.equal(result.profile.reasoning, "xhigh");
	const snapshot = workerProfileSnapshot(result.profile, {} as NodeJS.ProcessEnv);
	assert.equal(snapshot.model, "m-big");
	assert.equal(snapshot.providerId, "p2");
	assert.equal(snapshot.reasoning, "xhigh");
});

test("模型：未知 / 供应商不匹配 / 只写 providerId 都明确报错", () => {
	const unknown = parseWithModels(["---", "model: nope", "---", ""].join("\n"));
	assert.equal(unknown.ok, false);
	if (unknown.ok) return;
	assert.equal(unknown.code, "unknown_model");
	assert.deepEqual(unknown.candidates, Object.keys(FAKE_MODELS));

	const mismatch = parseWithModels(["---", "model: m-small", "providerId: p2", "---", ""].join("\n"));
	assert.equal(mismatch.ok, false);
	if (mismatch.ok) return;
	assert.equal(mismatch.code, "model_provider_mismatch");

	const orphan = parseWithModels(["---", "providerId: p1", "---", ""].join("\n"));
	assert.equal(orphan.ok, false);
	if (orphan.ok) return;
	assert.equal(orphan.code, "invalid_profile");
	assert.match(orphan.message, /providerId 必须和 model/);
});

test("推理档：非七档拒绝；模型支持域外的档明确拒绝（不 clamp）", () => {
	const bad = parseWithModels(["---", "reasoning: ultra", "---", ""].join("\n"));
	assert.equal(bad.ok, false);
	if (bad.ok) return;
	assert.equal(bad.code, "invalid_profile");

	const notSupported = parseWithModels(
		["---", "model: m-small", "reasoning: max", "---", ""].join("\n"),
	);
	assert.equal(notSupported.ok, false);
	if (notSupported.ok) return;
	assert.equal(notSupported.code, "reasoning_not_supported");
	assert.match(notSupported.message, /off \/ low \/ high/);
});

test("回滚开关：关掉时忽略对应字段，不把回滚变成报错", () => {
	const text = ["---", "model: nope", "reasoning: max", "---", ""].join("\n");
	const modelOff = parseWithModels(text, { WORKER_PROFILE_MODEL: "false" });
	assert.equal(modelOff.ok, true, "模型开关关掉后不再校验未知模型");
	if (!modelOff.ok) return;
	assert.equal(modelOff.profile.model, undefined);
	assert.equal(modelOff.profile.reasoning, "max", "推理开关仍开，未知模型下只校验七档");

	const reasoningOff = parseWithModels(text, {
		WORKER_PROFILE_MODEL: "false",
		WORKER_PROFILE_REASONING: "off",
	});
	assert.equal(reasoningOff.ok, true);
	if (!reasoningOff.ok) return;
	assert.equal(reasoningOff.profile.model, undefined);
	assert.equal(reasoningOff.profile.reasoning, undefined);

	const snapshot = workerProfileSnapshot(
		{
			name: "reviewer",
			description: "",
			persona: "",
			tools: [...POOL_TOOL_NAMES],
			model: "m-big",
			providerId: "p2",
			reasoning: "max",
			path: "",
		},
		{ WORKER_PROFILE_MODEL: "0", WORKER_PROFILE_REASONING: "off" } as NodeJS.ProcessEnv,
	);
	assert.equal(snapshot.model, undefined);
	assert.equal(snapshot.providerId, undefined);
	assert.equal(snapshot.reasoning, undefined);
});

test("渲染：model / providerId / reasoning 写进 frontmatter", () => {
	const rendered = renderWorkerProfileText(
		{ name: "reviewer", system: "只读", model: "m-big", providerId: "p2", reasoning: "high" },
		{ lookup: fakeLookup, env: {} },
	);
	assert.equal(rendered.ok, true);
	if (!rendered.ok) return;
	assert.match(rendered.text, /^model: m-big$/m);
	assert.match(rendered.text, /^providerId: p2$/m);
	assert.match(rendered.text, /^reasoning: high$/m);
});

test("两个回滚开关：缺省开，false / 0 / off 才关", () => {
	assert.equal(workerProfileModelEnabled({} as NodeJS.ProcessEnv), true);
	assert.equal(workerProfileModelEnabled({ WORKER_PROFILE_MODEL: "yes" } as NodeJS.ProcessEnv), true);
	assert.equal(workerProfileModelEnabled({ WORKER_PROFILE_MODEL: "false" } as NodeJS.ProcessEnv), false);
	assert.equal(workerProfileModelEnabled({ WORKER_PROFILE_MODEL: "0" } as NodeJS.ProcessEnv), false);
	assert.equal(workerProfileModelEnabled({ WORKER_PROFILE_MODEL: "off" } as NodeJS.ProcessEnv), false);
	assert.equal(workerProfileReasoningEnabled({} as NodeJS.ProcessEnv), true);
	assert.equal(
		workerProfileReasoningEnabled({ WORKER_PROFILE_REASONING: "false" } as NodeJS.ProcessEnv),
		false,
	);
	assert.equal(workerProfileReasoningEnabled({ WORKER_PROFILE_REASONING: "0" } as NodeJS.ProcessEnv), false);
	assert.equal(workerProfileReasoningEnabled({ WORKER_PROFILE_REASONING: "off" } as NodeJS.ProcessEnv), false);
});
