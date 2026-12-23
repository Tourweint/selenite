import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

/**
 * 默认页单测（2026-11-16 工具裁剪 B 扩）：工具面按 role 对应的人设 disabledTools 过滤。
 * 真起 faux Harness + 临时 SQLite / 伙伴家目录，不碰 .data / .env / 39847 活服务。
 * 先钉环境再动态 import —— memoryEngine / skillStore 在 assist.ts 模块顶层构造，
 * 静态 import 会读真实 .data（companion-api.test.ts 同款口径）。
 */
const root = mkdtempSync(join(tmpdir(), "lifediary-ctx-defaults-"));
process.env.PARTNERS_DB_PATH = join(root, "partners.sqlite");
process.env.PARTNER_HOMES_ROOT = join(root, "homes");
process.env.COMPANIONS_ENABLED = "true";
process.env.LLM_PROVIDER = "faux";
process.env.MEMORY_ENABLED = "false";
process.env.CHANCELLOR_ENABLED = "false";
process.env.AGENT_DB_PATH = join(root, "agent.sqlite");
process.env.AGENT_SSE_SEQ_DB_PATH = join(root, "chat-events.sqlite");
process.env.AGENT_APPROVALS_PATH = join(root, "approvals.json");
process.env.MEMORY_DB_PATH = join(root, "memory.db");
process.env.PROJECTS_DB_PATH = join(root, "projects.sqlite");
process.env.PROVIDERS_PATH = join(root, "providers.json");
process.env.DELEGATIONS_DB_PATH = join(root, "delegations.sqlite");
process.env.AGENT_POLICY_PATH = join(root, "policy.json");
process.env.ROUTINES_STATE_PATH = join(root, "routines.json");
process.env.AGENT_SKILLS_STATE_PATH = join(root, "skills-state.json");
process.env.PARTNER_TOOLS_ENABLED = "true";
process.env.WORKER_TOOLS_PATH = join(root, "worker-tools.json");
// 2026-12-05 双运行时方案：两档人设 / 工具分开，测试同样指到临时目录。
process.env.WORKER_PERSONA_PATH = join(root, "worker-persona.md");
process.env.WORKER_PERSONA_HOST_PATH = join(root, "worker-persona-host.md");
process.env.WORKER_TOOLS_HOST_PATH = join(root, "worker-tools-host.json");
// 2026-12-17 九段可编辑：段覆盖文件与开关清单同样挪到临时目录。
process.env.WORKER_CONTEXT_PATH = join(root, "worker-context.json");
process.env.WORKER_CONTEXT_HOST_PATH = join(root, "worker-context-host.json");
process.env.AGENT_FLAGS_PATH = join(root, "agent-flags.json");
// 2026-11-26 按需池默认 9 件：把池配置也挪到临时目录，断言默认名单时不受 .data/tool-pool.json 影响。
process.env.AGENT_TOOL_POOL_PATH = join(root, "tool-pool.json");

// B7：agent → delegation 端口（测试不是发布代码，装真实实现；auto-archive.test.ts 同款）。
const { installRealAgentDelegationPort } = await import("./agent-delegation-port.test-support.ts");
installRealAgentDelegationPort();

const {
  DEFAULT_SECTION_KEYS,
  completeDefaultSections,
  contextDefaultPayload,
} = await import("@lifediary/agent/context-defaults.ts");
const { partnersStore } = await import("@lifediary/agent/partner-rows.ts");
const { CHIEF_PARTNER_ID } = await import("@lifediary/agent/partner-contract.ts");

after(() => {
  partnersStore().close();
  try {
    rmSync(root, { recursive: true, force: true });
  } catch {
    // Windows 上 Harness 的 SQLite 句柄可能还没放：临时目录留着不挡测试通过
  }
});

/**
 * 默认开销的完整字段清单（2026-11-16）：
 * 不管总管 / 执事 / worker，页面都按同一份清单显示；不适用字段保留 0 字槽位。
 */
test("完整清单：固定 28 个字段（2026-11-25 移除 tool_index 段），缺的补空；已有内容原位保留", () => {
	const sections = completeDefaultSections([
		{ key: "persona", text: "总管人设" },
		{ key: "partner_voice", text: "" },
	]);
	assert.equal(
		DEFAULT_SECTION_KEYS.length,
		28,
		"2026-11-25 按需工具默认常驻：tool_index 改走尾部注入，system 段清单再减一（旧断言 29）",
	);
	assert.deepEqual(
		sections.map((section) => section.key),
		[...DEFAULT_SECTION_KEYS],
	);
	assert.equal(sections.find((section) => section.key === "persona")?.text, "总管人设");
	assert.equal(sections.find((section) => section.key === "partner_voice")?.text, "");
	assert.equal(sections.find((section) => section.key === "partner_values")?.text, "");
});

test("skills 是单独块：不占字段位，但保留在系统段末尾", () => {
	const sections = completeDefaultSections([
		{ key: "persona", text: "人设" },
		{ key: "skills", text: "- 查资料：先搜再答" },
	]);
	assert.equal(sections.at(-1)?.key, "skills");
	assert.equal(sections.at(-1)?.text, "- 查资料：先搜再答");
	assert.equal(sections.filter((section) => section.key === "skills").length, 1);
	assert.equal(sections.length, DEFAULT_SECTION_KEYS.length + 1);
});

test("普通 worker 档已从默认开销目录移除（2026-11-24）", async () => {
	const payload = await contextDefaultPayload("chief");
	assert.ok(payload, "总管默认页可读");
	assert.ok(
		!(payload!.roles ?? []).some((role) => role.id === "worker"),
		"角色目录不再列出普通 worker",
	);
	assert.equal(await contextDefaultPayload("worker"), null, "worker 角色不再可读（路由 404）");
});

test("工具面按 role 的 disabledTools 过滤：partner / chief 少一项", async () => {
	const store = partnersStore();
	const partner = store.create("默认页工具执事");

	const baseline = await contextDefaultPayload("chief");
	const total = baseline?.tools.count ?? 0;
	assert.ok(total > 0, "真实 extension 已装：默认工具面非空");
	assert.ok(
		(baseline?.tools.items ?? []).some((tool) => tool.name === "read"),
		"基线含 read（用于过滤对照）",
	);

	store.setDisabledTools(partner.id, ["read"]);
	const filtered = await contextDefaultPayload(`partner:${partner.id}`);
	assert.equal(filtered?.tools.count, total - 1, "执事默认页少一个工具");
	assert.ok(
		!(filtered?.tools.items ?? []).some((tool) => tool.name === "read"),
		"被取消的 read 不出现在执事默认页",
	);

	store.ensureChief("你是总管");
	store.setDisabledTools(CHIEF_PARTNER_ID, ["read"]);
	const chief = await contextDefaultPayload("chief");
	assert.equal(chief?.tools.count, total - 1, "总管默认页同样按总管行过滤");
	assert.ok(!(chief?.tools.items ?? []).some((tool) => tool.name === "read"));

	// 后面的用例还要拿总管当干净基线：这里把总管行的取消名单还原。
	store.setDisabledTools(CHIEF_PARTNER_ID, []);
});

test("默认 9 件按需：注册 tool_search、按需工具不在初始工具面（2026-11-26 恢复）", async () => {
	const payload = await contextDefaultPayload("chief");
	assert.ok(payload, "总管默认页可读");
	assert.ok(
		!payload!.system.sections.some((item) => item.key === "tool_index"),
		"system 段里没有 tool_index（走尾部消息注入，默认页不列）",
	);

	const names = payload!.tools.items.map((item) => item.name);
	assert.ok(names.includes("tool_search"), "默认有按需工具，应注册 tool_search");
	// 默认按需池里的四件在本装配环境里一定注册，deferred 不进初始工具面。
	for (const deferred of ["routine_manage", "partner_manage", "group_manage", "send_to_agent"]) {
		assert.ok(!names.includes(deferred), `${deferred} 默认按需，不应在初始工具面`);
	}
});

test("dispatch-worker：池任务 profile 的九段 + 五件工具（2026-11-22）", async () => {
  const payload = await contextDefaultPayload("dispatch-worker");
  assert.ok(payload, "dispatch-worker 默认页可读");
  assert.equal(payload!.role.kind, "dispatch");
  assert.equal(payload!.role.label, "派活工人（进程外）");
  const keys = payload!.system.sections.map((section) => section.key);
  for (const key of [
    "worker_rules",
    "injection_guard",
    "verification_iron_law",
    "persona",
    "task",
    "project_memory",
    "upstream",
    "project_agents",
    "delivery_contract",
    "boundary",
  ]) {
    assert.ok(keys.includes(key), `缺 ${key}`);
  }
  const persona = payload!.system.sections.find((section) => section.key === "persona");
  assert.equal(persona?.editable, true, "人设段可编辑（共用的 worker-persona）");
  assert.match(persona?.text ?? "", /^<persona>/);
  assert.deepEqual(
    payload!.tools.items.map((tool) => tool.name),
    ["read", "write", "edit", "bash", "escalate"],
  );
  assert.equal(payload!.skills.count, 0, "池工人不读技能索引");
});


test("dispatch-worker-host：同一套九段，人设与工具各取 host 配置；池角色不变", async () => {
  const prevChancellor = process.env.CHANCELLOR_ENABLED;
  const prevDispatch = process.env.WORKER_TOOLS_DISPATCH;
  // WORKER_TOOLS_DISPATCH 有父门 CHANCELLOR_ENABLED：这个用例要验勾选过滤，先临时打开。
  process.env.CHANCELLOR_ENABLED = "true";
  process.env.WORKER_TOOLS_DISPATCH = "true";
  try {
    writeFileSync(process.env.WORKER_PERSONA_PATH!, "池工人人设正文。", "utf8");
    writeFileSync(process.env.WORKER_PERSONA_HOST_PATH!, "宿主内工人人设正文。", "utf8");
    writeFileSync(process.env.WORKER_TOOLS_PATH!, JSON.stringify({ disabled: ["bash"] }), "utf8");
    writeFileSync(process.env.WORKER_TOOLS_HOST_PATH!, JSON.stringify({ disabled: ["read"] }), "utf8");

    const roles = (await contextDefaultPayload("chief"))!.roles ?? [];
    assert.ok(roles.some((role) => role.id === "dispatch-worker"), "池角色仍在");
    const hostRole = roles.find((role) => role.id === "dispatch-worker-host");
    assert.ok(hostRole, "角色目录新增宿主内派活工人");
    assert.equal(hostRole!.label, "派活工人（进程内）");
    assert.equal(hostRole!.kind, "dispatch");

    const pool = await contextDefaultPayload("dispatch-worker");
    const host = await contextDefaultPayload("dispatch-worker-host");
    assert.ok(pool && host);
    assert.equal(pool!.role.id, "dispatch-worker");
    assert.equal(host!.role.id, "dispatch-worker-host");
    // 段结构与池同源：host 不另写一套清单。
    assert.deepEqual(
      host!.system.sections.map((section) => section.key),
      pool!.system.sections.map((section) => section.key),
    );
    const personaText = (payload: NonNullable<typeof pool>) =>
      payload.system.sections.find((section) => section.key === "persona")?.text ?? "";
    assert.match(personaText(pool!), /池工人人设正文/);
    assert.match(personaText(host!), /宿主内工人人设正文/);
    assert.doesNotMatch(personaText(host!), /池工人人设正文/, "host 预览不串池人设");

    assert.deepEqual(
      pool!.tools.items.map((tool) => tool.name),
      ["read", "write", "edit", "escalate"],
      "池按池工具配置（bash 被关）",
    );
    assert.deepEqual(
      host!.tools.items.map((tool) => tool.name),
      ["write", "edit", "bash", "escalate"],
      "host 按 host 工具配置（read 被关）",
    );
  } finally {
    if (prevChancellor === undefined) delete process.env.CHANCELLOR_ENABLED;
    else process.env.CHANCELLOR_ENABLED = prevChancellor;
    if (prevDispatch === undefined) delete process.env.WORKER_TOOLS_DISPATCH;
    else process.env.WORKER_TOOLS_DISPATCH = prevDispatch;
  }
});


test("dispatch-worker / dispatch-worker-host：预览按各档读取段覆盖（2026-12-17 九段可编辑）", async () => {
  writeFileSync(
    process.env.WORKER_CONTEXT_PATH!,
    JSON.stringify({ sections: { injection_guard: "池覆盖防线" } }),
    "utf8",
  );
  writeFileSync(
    process.env.WORKER_CONTEXT_HOST_PATH!,
    JSON.stringify({ sections: { injection_guard: "宿主覆盖防线" } }),
    "utf8",
  );
  try {
    const pool = await contextDefaultPayload("dispatch-worker");
    const host = await contextDefaultPayload("dispatch-worker-host");
    assert.ok(pool && host);
    const text = (payload: NonNullable<typeof pool>, key: string) =>
      payload.system.sections.find((section) => section.key === key)?.text ?? "";
    assert.match(text(pool!, "injection_guard"), /池覆盖防线/);
    assert.doesNotMatch(text(pool!, "injection_guard"), /宿主覆盖防线/);
    assert.match(text(host!, "injection_guard"), /宿主覆盖防线/);
    assert.doesNotMatch(text(host!, "injection_guard"), /池覆盖防线/);
  } finally {
    rmSync(process.env.WORKER_CONTEXT_PATH!, { force: true });
    rmSync(process.env.WORKER_CONTEXT_HOST_PATH!, { force: true });
  }
});

test("PARTNER_TOOLS_ENABLED=false：默认页不过滤（回滚到所有人同一份工具面）", async () => {
	const store = partnersStore();
	const partner = store.create("关过滤执事");
	store.setDisabledTools(partner.id, ["read"]);
	const prev = process.env.PARTNER_TOOLS_ENABLED;
	process.env.PARTNER_TOOLS_ENABLED = "false";
	try {
		const baseline = await contextDefaultPayload("chief");
		const filtered = await contextDefaultPayload(`partner:${partner.id}`);
		assert.equal(filtered?.tools.count, baseline?.tools.count, "开关关：不过滤");
		assert.ok((filtered?.tools.items ?? []).some((tool) => tool.name === "read"));
	} finally {
		if (prev === undefined) delete process.env.PARTNER_TOOLS_ENABLED;
		else process.env.PARTNER_TOOLS_ENABLED = prev;
	}
});

test("dispatch-worker：worker-tools escalate=false 时预览工具少 escalate、纪律走第三态文案（2026-12-17）", async () => {
  const prevChancellor = process.env.CHANCELLOR_ENABLED;
  const prevDispatch = process.env.WORKER_TOOLS_DISPATCH;
  // WORKER_TOOLS_DISPATCH 有父门 CHANCELLOR_ENABLED：要验存储值生效得先把两档开关打开。
  process.env.CHANCELLOR_ENABLED = "true";
  process.env.WORKER_TOOLS_DISPATCH = "true";
  rmSync(process.env.WORKER_TOOLS_PATH!, { force: true });
  rmSync(process.env.WORKER_TOOLS_HOST_PATH!, { force: true });
  writeFileSync(
    process.env.WORKER_TOOLS_PATH!,
    JSON.stringify({ disabled: [], escalate: false }),
    "utf8",
  );
  try {
    const pool = await contextDefaultPayload("dispatch-worker");
    const host = await contextDefaultPayload("dispatch-worker-host");
    assert.ok(pool && host);
    assert.deepEqual(
      pool!.tools.items.map((tool) => tool.name),
      ["read", "write", "edit", "bash"],
      "池关掉发消息：五件变四件",
    );
    assert.deepEqual(
      host!.tools.items.map((tool) => tool.name),
      ["read", "write", "edit", "bash", "escalate"],
      "host 缺文件仍按默认开",
    );
    const rulesOf = (payload: NonNullable<typeof pool>) =>
      payload.system.sections.find((section) => section.key === "worker_rules")?.text ?? "";
    assert.match(rulesOf(pool!), /REPORT\.md 的 blocked 报告里/);
    assert.doesNotMatch(rulesOf(pool!), /messageKind:"question"/);
    assert.match(rulesOf(host!), /messageKind:"question"/);
  } finally {
    rmSync(process.env.WORKER_TOOLS_PATH!, { force: true });
    rmSync(process.env.WORKER_TOOLS_HOST_PATH!, { force: true });
    if (prevChancellor === undefined) delete process.env.CHANCELLOR_ENABLED;
    else process.env.CHANCELLOR_ENABLED = prevChancellor;
    if (prevDispatch === undefined) delete process.env.WORKER_TOOLS_DISPATCH;
    else process.env.WORKER_TOOLS_DISPATCH = prevDispatch;
  }
});

test("dispatch-worker：worker-context disabled 的段在预览里消失（含 0 字槽位）；host 不受影响（2026-12-17 段开关）", async () => {
  rmSync(process.env.WORKER_CONTEXT_PATH!, { force: true });
  rmSync(process.env.WORKER_CONTEXT_HOST_PATH!, { force: true });
  writeFileSync(
    process.env.WORKER_CONTEXT_PATH!,
    JSON.stringify({ sections: {}, disabled: ["delivery_contract", "upstream"] }),
    "utf8",
  );
  try {
    const pool = await contextDefaultPayload("dispatch-worker");
    const host = await contextDefaultPayload("dispatch-worker-host");
    assert.ok(pool && host);
    const keysOf = (payload: NonNullable<typeof pool>) =>
      payload.system.sections.map((section) => section.key);
    assert.ok(!keysOf(pool!).includes("delivery_contract"));
    assert.ok(!keysOf(pool!).includes("upstream"), "upstream 的 0 字槽位也按 disabled 省略");
    assert.ok(keysOf(pool!).includes("project_memory"), "未 disabled 的 0 字槽位保留");
    assert.ok(keysOf(host!).includes("delivery_contract"));
    assert.ok(keysOf(host!).includes("upstream"), "host 缺文件 = 全开");
  } finally {
    rmSync(process.env.WORKER_CONTEXT_PATH!, { force: true });
    rmSync(process.env.WORKER_CONTEXT_HOST_PATH!, { force: true });
  }
});

test("默认开销：执事/总管岗位契约 / 目标 / 纪律带 <key> 包装，与真实系统段对齐（2026-12-18）", async () => {
  const store = partnersStore();
  const partner = store.create("默认页固定段执事");
  store.bumpContract(
    partner.id,
    [
      "## 职责范围",
      "负责默认页。",
      "",
      "## 决策分级",
      "自己定。",
      "",
      "## 验收标准",
      "字段对得上。",
      "",
      "## 汇报对象",
      "向总管汇报。",
    ].join("\n"),
  );
  store.setCurrentGoal(partner.id, "让预览和系统段一致");

  const partnerPayload = await contextDefaultPayload(`partner:${partner.id}`);
  assert.ok(partnerPayload);
  const textOf = (payload: NonNullable<typeof partnerPayload>, key: string) =>
    payload.system.sections.find((section) => section.key === key)?.text ?? "";
  assert.equal(
    textOf(partnerPayload!, "partner_contract_scope"),
    "<partner_contract_scope>\n## 职责范围\n负责默认页。\n</partner_contract_scope>",
  );
  assert.equal(
    textOf(partnerPayload!, "partner_contract_report"),
    "<partner_contract_report>\n## 汇报对象\n向总管汇报。\n</partner_contract_report>",
  );
  assert.equal(
    textOf(partnerPayload!, "partner_goal"),
    "<partner_goal>\n【当前目标】让预览和系统段一致\n</partner_goal>",
  );
  assert.match(textOf(partnerPayload!, "partner_verification"), /^<partner_verification>\n【验证铁律】/);
  assert.match(textOf(partnerPayload!, "partner_owner_data"), /^<partner_owner_data>\n【主人数据红线】/);
  // 身份节与动态段（学习 / 主动性）保持原样，不套 key 包装。
  assert.ok(!textOf(partnerPayload!, "partner_soul").startsWith("<partner_soul>"));

  // 总管：执事库有 chief 行时同样带契约 / 目标 / 纪律固定段。
  store.ensureChief("你是总管");
  store.bumpContract(CHIEF_PARTNER_ID, "## 职责范围\n统筹全局。");
  store.setCurrentGoal(CHIEF_PARTNER_ID, "看住全盘");
  const chiefPayload = await contextDefaultPayload("chief");
  assert.ok(chiefPayload);
  assert.equal(
    textOf(chiefPayload!, "partner_contract_scope"),
    "<partner_contract_scope>\n## 职责范围\n统筹全局。\n</partner_contract_scope>",
  );
  assert.equal(
    textOf(chiefPayload!, "partner_goal"),
    "<partner_goal>\n【当前目标】看住全盘\n</partner_goal>",
  );
  assert.match(textOf(chiefPayload!, "partner_ruling"), /^<partner_ruling>\n【裁决纪律】/);
  // 铁律不重复：partner_verification 是空槽位，verification_iron_law 仍是系统段。
  assert.equal(textOf(chiefPayload!, "partner_verification"), "");
  assert.match(textOf(chiefPayload!, "verification_iron_law"), /^<verification_iron_law>/);
});