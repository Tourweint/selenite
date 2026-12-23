import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Conversation, Harness, Registry } from "@earendil-works/pi-durable";
import type { WorkerSessionStore } from "@lifediary/chancellor/employee/session-store";
import { firstInputOf, runTicketOnHarness } from "./run-ticket.ts";
import { resetWorkerExpandedForTests } from "./worker-expanded.ts";
import type { QueuedRun, RunHandle } from "./run-queue.ts";

/**
 * 首条输入形状（2026-12-08 P2-A）：正文由 `messageBody` 承载，补一行来源说明；
 * 续跑用 `resumeText`（总管回话）；两者都没有才退回 "开始"。
 *
 * 纯函数测试：不起 Harness、不碰 durable。
 */

test("新跑：总管消息正文 + [来源] 头", () => {
	assert.equal(
		firstInputOf({ messageBody: "  把登录超时改成 30s  " }),
		"[来源] 这条来自「总管」，不是主人本人输入。\n\n把登录超时改成 30s",
	);
});

test("续跑：resumeText 用「总管回话」来源头", () => {
	assert.equal(
		firstInputOf({ resumeText: "按 A 方案继续" }),
		"[来源] 总管回话：\n\n按 A 方案继续",
	);
});

test("两者都有：messageBody 优先（装配层保证续跑不带 messageBody）", () => {
	assert.equal(
		firstInputOf({ messageBody: "新任务正文", resumeText: "旧答复" }),
		"[来源] 这条来自「总管」，不是主人本人输入。\n\n新任务正文",
	);
});

test("空白正文 = 没有：逐级回退到 resumeText / 开始", () => {
	assert.equal(firstInputOf({ messageBody: "   ", resumeText: "继续" }), "[来源] 总管回话：\n\n继续");
	assert.equal(firstInputOf({ resumeText: "  " }), "开始");
	assert.equal(firstInputOf({}), "开始");
});

// ── session.json 的 store 标记（2026-12-12 切片 B 铺路）─────────────────────

/** 跑一票（假 Harness，不碰真库），返回落盘的 session.json 与会话 configure 记录。 */
async function runOneTicket(
	store: WorkerSessionStore,
	sessionExtra: Record<string, unknown>,
	conversationId: number,
	options: {
		resumeConversationId?: number;
		givenConversation?: boolean;
		preSession?: Record<string, unknown>;
		skillsDir?: string;
		/** 在本票 workDir 下写 AGENTS.md（测项目约定注入 / 续跑不重读）。 */
		agentsMd?: string;
		/** 假 registry 的工具形状（只测 run-ticket 的筛选，不建真 registry）。 */
		registryTools?: Array<{ name: string; extension?: string }>;
		/** 票面全局勾选（run.tools）；不传 = 旧行为（不限制）。 */
		runTools?: string[];
		profileTools?: string[];
	} = {},
): Promise<{
	record: Record<string, unknown>;
	configureCalls: Array<Record<string, unknown>>;
	instructions: string;
	toolNames: string[];
}> {
	const dir = mkdtempSync(join(tmpdir(), "run-ticket-store-"));
	const configureCalls: Array<Record<string, unknown>> = [];
	let createdInit: Record<string, unknown> | null = null;
	try {
		// 预写终态 REPORT：续行主循环直接收口，不进入接续轮。
		writeFileSync(
			join(dir, "REPORT.md"),
			'```json\n{"status":"ready","summary":"完成"}\n```\n',
			"utf8",
		);
		if (options.preSession) {
			writeFileSync(join(dir, "session.json"), JSON.stringify(options.preSession), "utf8");
		}
		if (options.agentsMd !== undefined) {
			writeFileSync(join(dir, "AGENTS.md"), options.agentsMd, "utf8");
		}
		const conversation = {
			id: conversationId,
			configure: async (payload: Record<string, unknown>) => {
				configureCalls.push(payload);
			},
			submit: async () => ({ wait: async () => undefined }),
			context: async () => ({ messages: [] }),
			abort: async () => undefined,
		};
		const harness = {
			createConversation: async (init: Record<string, unknown>) => {
				createdInit = init;
				return conversation;
			},
			conversation: async () => undefined,
		} as unknown as Harness;
		const registry = {
			snapshot: () => ({
				tools: () =>
					(options.registryTools ?? []).map((entry) => ({
						tool: { name: entry.name },
						...(entry.extension ? { extension: { name: entry.extension } } : {}),
					})),
			}),
		} as unknown as Registry;
		const controller = new AbortController();
		const handle: RunHandle = {
			emit: () => undefined,
			signal: controller.signal,
			onSay: () => () => undefined,
		};
		const run: QueuedRun = {
			ticketId: "T-store",
			dir,
			workDir: dir,
			instruction: "写 REPORT",
			doneWhen: "REPORT 存在",
			...(options.runTools ? { tools: options.runTools } : {}),
			...(options.profileTools ? { profileTools: options.profileTools } : {}),
			...(options.resumeConversationId !== undefined
				? { resumeConversationId: options.resumeConversationId }
				: {}),
		};
		const envBefore = process.env.AGENT_SKILLS_DIR;
		if (options.skillsDir !== undefined) process.env.AGENT_SKILLS_DIR = options.skillsDir;
		try {
			const result = await runTicketOnHarness({
				harness,
				registry,
				ctx: BACKGROUND_CONTEXT,
				run,
				handle,
				model: { provider: "faux", modelId: "faux-1" },
				persona: "人设",
				logPrefix: "[test]",
				bind: () => undefined,
				unbind: () => undefined,
				sessionExtra,
				store,
				sessionDir: dir,
				...(options.givenConversation ? { conversation: conversation as unknown as Conversation } : {}),
			});
			assert.deepEqual(result, { ok: true });
		} finally {
			if (options.skillsDir !== undefined) {
				if (envBefore === undefined) delete process.env.AGENT_SKILLS_DIR;
				else process.env.AGENT_SKILLS_DIR = envBefore;
			}
		}
		const record = JSON.parse(
			readFileSync(join(dir, "session.json"), "utf8"),
		) as Record<string, unknown>;
		const agent = (createdInit as { agent?: { instructions?: string; tools?: Array<{ name: string }> } } | null)
			?.agent;
		const firstConfigure = configureCalls[0];
		const instructions =
			agent?.instructions ??
			(typeof firstConfigure?.instructions === "string" ? firstConfigure.instructions : "");
		const configuredTools = (agent?.tools ?? firstConfigure?.tools ?? []) as Array<{ name: string }>;
		const toolNames = Array.isArray(configuredTools) ? configuredTools.map((tool) => tool.name) : [];
		return { record, configureCalls, instructions, toolNames };
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

afterEach(() => {
	resetWorkerExpandedForTests();
});

test("新票写入 store：host 路径写 host，runtime 仍保留", async () => {
	const { record } = await runOneTicket("host", { runtime: "host" }, 501);
	assert.equal(record.conversationId, 501);
	assert.equal(record.store, "host");
	assert.equal(record.runtime, "host");
	assert.equal(typeof record.updatedAt, "string");
});

test("新票写入 store：pool 路径写 pool，poolIndex 仍保留", async () => {
	const { record } = await runOneTicket("pool", { poolIndex: 2 }, 502);
	assert.equal(record.conversationId, 502);
	assert.equal(record.store, "pool");
	assert.equal(record.poolIndex, 2);
	assert.equal("runtime" in record, false);
});

test("新票 session.json 落技能快照（names + indexText）", async () => {
	const emptyDir = mkdtempSync(join(tmpdir(), "run-ticket-empty-skills-"));
	try {
		const { record } = await runOneTicket("pool", {}, 503, { skillsDir: emptyDir });
		const skills = record.workerSkills as { names: string[]; indexText: string };
		assert.ok(skills, "workerSkills 字段应落盘");
		assert.ok(Array.isArray(skills.names), "names 应为数组");
		assert.equal(typeof skills.indexText, "string");
	} finally {
		rmSync(emptyDir, { recursive: true, force: true });
	}
});

test("续跑旧票：沿用 session.json 旧快照，不重读目录；configure 不重写 instructions/tools", async () => {
	const emptyDir = mkdtempSync(join(tmpdir(), "run-ticket-resume-skills-"));
	try {
		const preSession = {
			conversationId: 606,
			store: "main",
			workerSkills: { names: ["old_skill"], indexText: "- old_skill：旧索引" },
		};
		const { record, configureCalls } = await runOneTicket("main", {}, 606, {
			resumeConversationId: 606,
			givenConversation: true,
			preSession,
			skillsDir: emptyDir,
		});
		const skills = record.workerSkills as { names: string[] };
		assert.deepEqual(skills.names, ["old_skill"], "续跑沿用旧快照，不追新目录");

		// 续跑：不重写 instructions / tools（模型 / 推理档 / cwd 仍按票面写）。
		assert.equal(configureCalls.length >= 1, true);
		for (const payload of configureCalls) {
			assert.ok(!("instructions" in payload), "续跑不应重写 instructions");
			assert.ok(!("tools" in payload), "续跑不应重写 tools");
		}
	} finally {
		rmSync(emptyDir, { recursive: true, force: true });
	}
});

test("新票（主 Harness 路径）：configure 整套写 instructions / tools", async () => {
	const emptyDir = mkdtempSync(join(tmpdir(), "run-ticket-new-skills-"));
	try {
		const { configureCalls } = await runOneTicket("main", {}, 607, {
			givenConversation: true,
			skillsDir: emptyDir,
		});
		assert.equal(configureCalls.length, 1);
		const payload = configureCalls[0]!;
		assert.ok("instructions" in payload, "新票整套 configure 要写 instructions");
		assert.ok("tools" in payload, "新票整套 configure 要写 tools");
	} finally {
		rmSync(emptyDir, { recursive: true, force: true });
	}
});

const OLD_TOOLS = ["read", "write", "edit", "bash", "escalate", "write_plan", "reply"];

test("主 Harness registry：只取工人扩展 / coding-tools；主进程同名工具与 MCP 不进工人工具面", async () => {
	const skillDir = mkdtempSync(join(tmpdir(), "run-ticket-filter-skills-"));
	writeFileSync(join(skillDir, "guide_flow.md"), "引导流程摘要\n引导流程正文", "utf8");
	const prevSkillState = process.env.SKILL_STATE;
	process.env.SKILL_STATE = "false";
	resetWorkerExpandedForTests();
	try {
		const registryTools = [
			...OLD_TOOLS.map((name) => ({ name, extension: name === "read" || name === "write" || name === "edit" || name === "bash" ? "coding-tools" : "lifediary-worker" })),
			{ name: "ls", extension: "lifediary-worker" },
			{ name: "glob", extension: "lifediary-worker" },
			{ name: "grep", extension: "lifediary-worker" },
			{ name: "skill", extension: "lifediary-worker" },
			{ name: "web_search", extension: "lifediary-worker" },
			// 主进程同名的三件：扩展是主 Harness，不是工人。
			{ name: "skill", extension: "lifediary" },
			{ name: "web_search", extension: "lifediary" },
			{ name: "mcp__files__read", extension: "lifediary" },
		];
		const { toolNames, instructions } = await runOneTicket("main", {}, 608, {
			givenConversation: true,
			skillsDir: skillDir,
			registryTools,
			runTools: [...OLD_TOOLS, "ls", "glob", "grep", "skill", "web_search", "mcp__files__read"],
		});
		for (const name of [...OLD_TOOLS, "ls", "glob", "grep", "skill", "web_search"]) {
			assert.ok(toolNames.includes(name), `工人工具面应包含 ${name}`);
		}
		assert.ok(!toolNames.includes("mcp__files__read"), "主 Harness 的 MCP 工具不应混入");
		assert.ok(instructions.includes("guide_flow"), "技能索引应注入系统提示");
	} finally {
		if (prevSkillState === undefined) delete process.env.SKILL_STATE;
		else process.env.SKILL_STATE = prevSkillState;
		rmSync(skillDir, { recursive: true, force: true });
	}
});

test("worker-tools escalate=false：profile.tools 去掉 escalate / reply 后工具面同步剔除", async () => {
	const root = mkdtempSync(join(tmpdir(), "run-ticket-tools-off-"));
	const toolsPath = join(root, "worker-tools.json");
	writeFileSync(toolsPath, JSON.stringify({ disabled: [], escalate: false, mcpServers: [] }), "utf8");
	const prev = process.env.WORKER_TOOLS_PATH;
	process.env.WORKER_TOOLS_PATH = toolsPath;
	resetWorkerExpandedForTests();
	try {
		const { toolNames } = await runOneTicket("main", {}, 609, {
			givenConversation: true,
			registryTools: OLD_TOOLS.map((name) => ({ name, extension: "lifediary-worker" })),
		});
		for (const name of ["read", "write", "edit", "bash", "write_plan"]) {
			assert.ok(toolNames.includes(name), `应包含 ${name}`);
		}
		assert.ok(!toolNames.includes("escalate"), "profile.tools 未列 escalate 应被剔除");
		assert.ok(!toolNames.includes("reply"), "profile.tools 未列 reply 应被剔除");
	} finally {
		if (prev === undefined) delete process.env.WORKER_TOOLS_PATH;
		else process.env.WORKER_TOOLS_PATH = prev;
		rmSync(root, { recursive: true, force: true });
	}
});

test("WORKER_SKILLS=false：不只不注索引，也不冻结技能名", async () => {
	const skillDir = mkdtempSync(join(tmpdir(), "run-ticket-skills-off-"));
	writeFileSync(join(skillDir, "guide_flow.md"), "引导流程摘要\n引导流程正文", "utf8");
	const prev = process.env.WORKER_SKILLS;
	process.env.WORKER_SKILLS = "false";
	resetWorkerExpandedForTests();
	try {
		const { instructions, record } = await runOneTicket("main", {}, 610, {
			givenConversation: true,
			skillsDir: skillDir,
		});
		assert.ok(!instructions.includes("## 可用技能"), "开关关着不应注入技能索引");
		assert.ok(!instructions.includes("guide_flow"), "开关关着不应出现技能名");
		const skills = record.workerSkills as { names: string[] };
		assert.deepEqual(skills.names, []);
	} finally {
		if (prev === undefined) delete process.env.WORKER_SKILLS;
		else process.env.WORKER_SKILLS = prev;
		rmSync(skillDir, { recursive: true, force: true });
	}
});

test("项目约定 AGENTS.md：新票注入，续跑不重读文件", async () => {
	const agents = "# 项目约定\n\n所有输出用中文。";
	const fresh = await runOneTicket("pool", {}, 611, {
		givenConversation: true,
		agentsMd: agents,
	});
	assert.ok(fresh.instructions.includes("## 项目约定（AGENTS.md）"));
	assert.ok(fresh.instructions.includes("所有输出用中文"));

	const prev = process.env.WORKER_PROJECT_AGENTS;
	process.env.WORKER_PROJECT_AGENTS = "false";
	try {
		const off = await runOneTicket("pool", {}, 612, {
			givenConversation: true,
			agentsMd: agents,
		});
		assert.ok(!off.instructions.includes("## 项目约定（AGENTS.md）"), "开关关着不注入");
	} finally {
		if (prev === undefined) delete process.env.WORKER_PROJECT_AGENTS;
		else process.env.WORKER_PROJECT_AGENTS = prev;
	}

	const resumed = await runOneTicket("pool", {}, 613, {
		resumeConversationId: 613,
		givenConversation: true,
		preSession: { conversationId: 613, store: "pool" },
		agentsMd: agents,
	});
	assert.equal(resumed.instructions, "", "续跑不重写 instructions，也不重读 AGENTS.md");
});
