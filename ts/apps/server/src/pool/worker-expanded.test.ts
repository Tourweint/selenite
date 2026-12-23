import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import {
  bindWorkerSkillSnapshot,
  buildWorkerExtraTools,
  createWorkerMcpHttpClient,
  createWorkerMcpProxyTools,
  prepareWorkerSkillSnapshot,
  releaseWorkerConversation,
  resetWorkerExpandedForTests,
  restoreWorkerSkillSnapshot,
  workerSkillSnapshotOf,
  WORKER_EXCLUDED_SKILLS,
} from "./worker-expanded.ts";
import {
  clearWorkerMcpDefinitions,
  filterWorkerMcpDefs,
  seedWorkerMcpDefsForTests,
  type WorkerMcpToolDef,
} from "../mcp-tools.ts";

// 夹具隔离：SKILL_STATE=false = 不走启停位过滤，避免开发机真实状态文件把临时技能藏掉。
process.env.SKILL_STATE = "false";

/**
 * 派活工人扩容装配（2026-12-22 设计 §三 / §四）单测。
 *
 * 覆盖 §八 ④（技能摘要 / 全文 / skill_not_found / 6 份排除 / 空集）、
 * ⑧（分项与总闸回滚）、③ 边界闭包接线、⑥ MCP 代理工具与 HTTP 回调形状。
 * 不起真 Harness、不调真模型、不连真 MCP server。
 */

const SKILL_DIR = mkdtempSync(join(tmpdir(), "worker-expanded-skills-"));

after(() => {
  resetWorkerExpandedForTests();
  clearWorkerMcpDefinitions();
  try {
    rmSync(SKILL_DIR, { recursive: true, force: true });
  } catch {
    /* 临时目录留系统清理 */
  }
});

function writeSkill(name: string, summary: string, body: string): void {
  writeFileSync(join(SKILL_DIR, `${name}.md`), `${summary}\n${body}`, "utf8");
}

function freshEnv(overrides: Record<string, string> = {}): NodeJS.ProcessEnv {
  // SKILL_STATE=false：不过滤启停位（避免开发机真实状态文件把夹具技能全藏掉）。
  return { ...process.env, SKILL_STATE: "false", ...overrides };
}

interface PlainResult {
  output: Array<{ type: string; text: string }>;
  isError?: boolean;
}

function resultOf(value: unknown): PlainResult {
  return value as PlainResult;
}

test("技能快照：可见技能进 names + 索引，6 份专用内置排除", () => {
  resetWorkerExpandedForTests();
  writeSkill("guide_flow", "引导流程摘要", "引导流程完整正文");
  // 6 份排除名单里的 delegate 直接落到临时目录也不该被工人看到。
  writeSkill("delegate", "委派摘要", "委派正文");
  const env = freshEnv({ AGENT_SKILLS_DIR: SKILL_DIR });
  const snapshot = prepareWorkerSkillSnapshot(env);
  assert.ok(!snapshot.names.includes("delegate"), "delegate 在排除名单内");
  assert.ok(snapshot.names.includes("guide_flow"), "普通技能应进 names");
  assert.match(snapshot.indexText, /guide_flow：引导流程摘要/);
  assert.doesNotMatch(snapshot.indexText, /delegate/);
  assert.equal(WORKER_EXCLUDED_SKILLS.size, 6);
});

test("快照绑定 / 续跑恢复 / 释放：坏形状回 undefined，释放后读不到", () => {
  resetWorkerExpandedForTests();
  const snapshot = { names: ["guide_flow"], indexText: "- guide_flow：摘要" };
  bindWorkerSkillSnapshot(701 as never, snapshot);
  assert.deepEqual(workerSkillSnapshotOf(701 as never), {
    names: ["guide_flow"],
    indexText: "- guide_flow：摘要",
  });

  const restored = restoreWorkerSkillSnapshot(702 as never, snapshot);
  assert.deepEqual(restored, snapshot);
  assert.equal(workerSkillSnapshotOf(702 as never), restored);

  // 坏形状：names 不是数组 / indexText 不是字符串 → undefined，按无技能跑。
  assert.equal(restoreWorkerSkillSnapshot(703 as never, undefined), undefined);
  assert.equal(
    restoreWorkerSkillSnapshot(704 as never, { names: "x", indexText: "" } as never),
    undefined,
  );

  releaseWorkerConversation(701 as never);
  assert.equal(workerSkillSnapshotOf(701 as never), undefined);
});

test("skill 工具：冻结名取全文，不在索引回 skill_not_found", async () => {
  resetWorkerExpandedForTests();
  const env = freshEnv({ AGENT_SKILLS_DIR: SKILL_DIR });
  const snapshot = prepareWorkerSkillSnapshot(env);
  bindWorkerSkillSnapshot(801 as never, snapshot);

  const extra = buildWorkerExtraTools({
    env,
    rootsOf: () => [SKILL_DIR],
    workDirOf: () => SKILL_DIR,
  });
  const skillTool = extra.extraTools.find((tool) => tool.name === "skill");
  assert.ok(skillTool, "技能开关开着时应注册 skill 工具");

  const found = resultOf(
    await skillTool.execute({ name: "guide_flow" }, { conversationId: 801 } as never, {} as never),
  );
  const foundText = found.output.map((block) => block.text).join("\n");
  assert.ok(foundText.includes("引导流程完整正文"), "取到的是完整手册正文");

  const missing = resultOf(
    await skillTool.execute({ name: "delegate" }, { conversationId: 801 } as never, {} as never),
  );
  const missingText = missing.output.map((block) => block.text).join("\n");
  assert.ok(missingText.includes("skill_not_found"), "不在冻结索引 → skill_not_found");

	// 没有本票冻结快照（未绑定会话）也不能回退进程级可见名单。
	const noSnapshot = resultOf(
		await skillTool.execute({ name: "guide_flow" }, { conversationId: 999 } as never, {} as never),
	);
	assert.ok(
		noSnapshot.output.map((block) => block.text).join("\n").includes("skill_not_found"),
		"无冻结快照 → skill_not_found",
	);
});

test("只读探索工具：省略 path 默认落在本票 workDir（不是 taskDir）", async () => {
	resetWorkerExpandedForTests();
	const base = mkdtempSync(join(tmpdir(), "worker-expanded-roots-"));
	const taskDir = join(base, "task");
	const workDir = join(base, "work");
	try {
		const { mkdirSync } = await import("node:fs");
		mkdirSync(taskDir, { recursive: true });
		mkdirSync(workDir, { recursive: true });
		// 两个目录各放一个不同的文件：默认根错成 taskDir 就会扫到 task-only.ts。
		writeFileSync(join(taskDir, "task-only.ts"), "export const x = 1;\n", "utf8");
		writeFileSync(join(workDir, "work-only.ts"), "export const x = 1;\n", "utf8");
		const extra = buildWorkerExtraTools({
			env: freshEnv({ WORKER_SKILLS: "false", WORKER_WEB_SEARCH: "false" }),
			rootsOf: () => [taskDir, workDir],
			workDirOf: () => workDir,
		});
		const glob = extra.extraTools.find((tool) => tool.name === "glob");
		assert.ok(glob, "glob 应注册");
		const result = resultOf(
			await glob.execute({ pattern: "*.ts" }, { conversationId: 811 } as never, {} as never),
		);
		const text = result.output.map((block) => block.text).join("\n");
		assert.ok(text.includes("work-only.ts"), "应扫到 workDir 下文件");
		assert.ok(!text.includes("task-only.ts"), "不应默认扫 taskDir");
	} finally {
		rmSync(base, { recursive: true, force: true });
	}
});

test("空技能集：skill 工具不注册（空集不出现在本票工具面）", () => {
  resetWorkerExpandedForTests();
  const emptyDir = mkdtempSync(join(tmpdir(), "worker-expanded-empty-"));
  try {
    const env = freshEnv({ AGENT_SKILLS_DIR: emptyDir });
    const extra = buildWorkerExtraTools({
      env,
      rootsOf: () => [emptyDir],
      workDirOf: () => emptyDir,
      skillNames: [],
    });
    assert.ok(!extra.extraTools.some((tool) => tool.name === "skill"));
  } finally {
    rmSync(emptyDir, { recursive: true, force: true });
  }
});

test("分项开关回滚：总闸关 / 分项关都不注册对应工具；全开装配目录正确", () => {
  resetWorkerExpandedForTests();
  const dir = SKILL_DIR;

  // 总闸关：所有分项回旧形态。
  const off = buildWorkerExtraTools({
    env: freshEnv({ WORKER_EXPANDED: "false" }),
    rootsOf: () => [dir],
    workDirOf: () => dir,
  });
  assert.deepEqual(off.extraToolNames, []);

  // 总闸开，只读三件单独关：ls/glob/grep 不进；技能 / 搜索关。
  const readOff = buildWorkerExtraTools({
    env: freshEnv({ WORKER_READ_TOOLS: "false", WORKER_SKILLS: "false", WORKER_WEB_SEARCH: "false" }),
    rootsOf: () => [dir],
    workDirOf: () => dir,
  });
  for (const name of ["ls", "glob", "grep", "skill", "web_search"]) {
    assert.ok(!readOff.extraToolNames.includes(name), `关闭项 ${name} 不应注册`);
  }

  // 只读三件开：目录里有 ls/glob/grep。
  const readOn = buildWorkerExtraTools({
    env: freshEnv({ WORKER_SKILLS: "false", WORKER_WEB_SEARCH: "false" }),
    rootsOf: () => [dir],
    workDirOf: () => dir,
  });
  for (const name of ["ls", "glob", "grep"]) {
    assert.ok(readOn.extraToolNames.includes(name), `只读工具 ${name} 应注册`);
  }

  // web_search 单独开（搜索模块未配时工具仍注册，执行回 search_not_configured）。
  const webOn = buildWorkerExtraTools({
    env: freshEnv({ WORKER_READ_TOOLS: "false", WORKER_SKILLS: "false" }),
    rootsOf: () => [dir],
    workDirOf: () => dir,
  });
  assert.ok(webOn.extraToolNames.includes("web_search"));
});

const MCP_DEFS: WorkerMcpToolDef[] = [
  {
    name: "mcp__notes__search",
    serverId: "notes",
    remoteName: "search",
    description: "【MCP:notes】搜笔记",
    parameters: { type: "object", additionalProperties: true },
  },
  {
    name: "mcp__files__read",
    serverId: "files",
    remoteName: "read",
    description: "【MCP:files】读文件",
    parameters: { type: "object", additionalProperties: true },
  },
];

test("MCP 代理工具：同名同 schema 注册，execute 走注入调用器；白名单过滤", async () => {
  clearWorkerMcpDefinitions();
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const call = async (name: string, args: Record<string, unknown>) => {
    calls.push({ name, args });
    return { output: [{ type: "text" as const, text: `ok:${name}` }] };
  };
  const proxies = createWorkerMcpProxyTools(MCP_DEFS, call);
  assert.deepEqual(
    proxies.map((tool) => tool.name),
    MCP_DEFS.map((def) => def.name),
  );
  const target = proxies.find((tool) => tool.name === "mcp__notes__search")!;
  const result = resultOf(await target.execute({ query: "x" }, {} as never, {} as never));
  assert.deepEqual(calls, [{ name: "mcp__notes__search", args: { query: "x" } }]);
  assert.equal(result.output[0]?.text, "ok:mcp__notes__search");

  // 宿主定义表 + 白名单：files 不在白名单。
  seedWorkerMcpDefsForTests(MCP_DEFS);
  const allowed = filterWorkerMcpDefs(MCP_DEFS, ["notes"]);
  assert.deepEqual(allowed.map((def) => def.serverId), ["notes"]);
});

test("MCP HTTP 回调：带 Bearer 令牌与 JSON 体；宿主不可达回失败结果不抛", async () => {
  const originalFetch = globalThis.fetch;
  const holder: { captured: { url: string; auth: string; body: string } | null } = { captured: null };
  try {
    globalThis.fetch = (async (url, init) => {
      holder.captured = {
        url: String(url),
        auth: String((init?.headers as Record<string, string> | undefined)?.authorization ?? ""),
        body: String(init?.body ?? ""),
      };
      return {
        ok: true,
        json: async () => ({ ok: true, result: { output: [{ type: "text" as const, text: "remote" }] } }),
      } as Response;
    }) as typeof fetch;

    const client = createWorkerMcpHttpClient("http://127.0.0.1:39847", "secret-token");
    const result = resultOf(await client("mcp__notes__search", { q: 1 }));
    assert.equal(holder.captured?.url, "http://127.0.0.1:39847/api/v1/agent/worker-mcp/call");
    assert.equal(holder.captured?.auth, "Bearer secret-token");
    assert.match(holder.captured?.body ?? "", /mcp__notes__search/);
    assert.equal(result.output[0]?.text, "remote");

    // 不可达：回 isError 结果，不把异常抛进工人循环。
    globalThis.fetch = (async () => {
      throw new Error("connect refused");
    }) as typeof fetch;
    const failed = resultOf(await client("mcp__notes__search", {}));
    assert.equal(failed.isError, true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("MCP 开关关：即使有定义与调用器也不挂代理工具", () => {
  resetWorkerExpandedForTests();
  const extra = buildWorkerExtraTools({
    env: freshEnv({ WORKER_MCP: "false" }),
    rootsOf: () => [SKILL_DIR],
    workDirOf: () => SKILL_DIR,
    mcpDefs: MCP_DEFS,
    mcpCall: async () => ({ output: [] }),
  });
  assert.ok(!extra.extraToolNames.some((name) => name.startsWith("mcp__")));
});
