import assert from "node:assert/strict";
import { test } from "node:test";
import {
	workerExpandedEnabled,
	workerMcpEnabled,
	workerProjectAgentsEnabled,
	workerReadToolsEnabled,
	workerSkillsEnabled,
	workerWebSearchEnabled,
} from "./flags.ts";

/**
 * 派活工人扩容回滚开关（2026-12-22 设计 §七）：总闸 WORKER_EXPANDED + 五个分项。
 * 缺省开；false / 0 / off（大小写不敏感）算关。总闸关着一律回旧形态，分项再各自判关。
 * 纯 env 活读：直接喂普通 env 对象，不碰 process.env。
 */

const ON = {};
const OFF = { WORKER_EXPANDED: "false" };

test("缺省开：总闸与五个分项默认 true", () => {
	assert.equal(workerExpandedEnabled(ON), true);
	assert.equal(workerReadToolsEnabled(ON), true);
	assert.equal(workerSkillsEnabled(ON), true);
	assert.equal(workerWebSearchEnabled(ON), true);
	assert.equal(workerMcpEnabled(ON), true);
	assert.equal(workerProjectAgentsEnabled(ON), true);
});

test("判关口径：false / 0 / off（大小写与空白）都算关", () => {
	for (const raw of ["false", "0", "off", "FALSE", " Off ", "0"]) {
		assert.equal(workerExpandedEnabled({ WORKER_EXPANDED: raw }), false, `raw=${raw}`);
		assert.equal(workerProjectAgentsEnabled({ WORKER_PROJECT_AGENTS: raw }), false, `raw=${raw}`);
	}
});

test("总闸关：分项即使自己开着也回旧形态（一律 false）", () => {
	const env = {
		WORKER_EXPANDED: "false",
		WORKER_READ_TOOLS: "true",
		WORKER_SKILLS: "true",
		WORKER_WEB_SEARCH: "true",
		WORKER_MCP: "true",
		WORKER_PROJECT_AGENTS: "true",
	};
	assert.equal(workerReadToolsEnabled(env), false);
	assert.equal(workerSkillsEnabled(env), false);
	assert.equal(workerWebSearchEnabled(env), false);
	assert.equal(workerMcpEnabled(env), false);
	assert.equal(workerProjectAgentsEnabled(env), false);
});

test("分项各自判关：总闸开着，分项 false 才关，其它分项不受影响", () => {
	assert.equal(workerReadToolsEnabled({ WORKER_READ_TOOLS: "false" }), false);
	assert.equal(workerSkillsEnabled({ WORKER_SKILLS: "0" }), false);
	assert.equal(workerWebSearchEnabled({ WORKER_WEB_SEARCH: "off" }), false);
	assert.equal(workerMcpEnabled({ WORKER_MCP: "false" }), false);
	assert.equal(workerProjectAgentsEnabled({ WORKER_PROJECT_AGENTS: "off" }), false);
	// 一项关不波及其它项
	assert.equal(workerSkillsEnabled({ WORKER_READ_TOOLS: "false" }), true);
	assert.equal(workerMcpEnabled({ WORKER_SKILLS: "false" }), true);
});

test("总闸关的几种写法都生效", () => {
	assert.equal(workerExpandedEnabled({ WORKER_EXPANDED: "0" }), false);
	assert.equal(workerExpandedEnabled({ WORKER_EXPANDED: "off" }), false);
	assert.equal(workerExpandedEnabled({ WORKER_EXPANDED: "FALSE" }), false);
});

void OFF;
