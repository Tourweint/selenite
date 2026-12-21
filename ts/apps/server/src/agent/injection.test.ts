/**
 * 注入框架（2026-11-10 批 26b 批 A + 批 27 B/C/D）单测。
 *
 * 钉住：条目形状 / 排序稳定 / 同 id 去重（后者覆盖）/ 按 channel 分流 / 审计只回元数据；
 * 外加**硬标准**——每一处接管后内容与位置与改造前逐字节一致。
 *
 * 测试自己造临时目录（PARTNERS / PROJECTS / 技能 / 技能启停位），
 * 不碰真实 `.data/`（AGENTS 的测试纪律）；env 必须在 import 之前设好——
 * assist.ts 的 memoryEngine / skillStore 是模块级单例。
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { InjectionContext, InjectionProvider } from "@lifediary/agent/agent/injection.ts";

const root = mkdtempSync(join(tmpdir(), "lifediary-injection-"));
process.env.PARTNERS_DB_PATH = join(root, "partners.sqlite");
process.env.PARTNER_HOMES_ROOT = join(root, "homes");
process.env.PROJECTS_DB_PATH = join(root, "projects.sqlite");
process.env.MEMORY_ENABLED = "false";
process.env.AGENT_SKILLS_DIR = join(root, "skills");
process.env.AGENT_SKILLS_STATE_PATH = join(root, "skills-state.json");
// 2026-11-16 worker 人设每轮现读：指到临时目录，不碰真实 .data/worker-persona.md
process.env.WORKER_PERSONA_PATH = join(root, "worker-persona.md");
process.env.CHANCELLOR_WORK_ROOT = join(root, "runs");
// 2026-12-18 插件开关也落临时目录，不读仓库 `.data/agent-flags.json`。
process.env.AGENT_FLAGS_PATH = join(root, "agent-flags.json");
delete process.env.AGENT_INJECTION_GUARD;

const SKILL_NAME = "probe-skill";
const SKILL_SUMMARY = "探针技能摘要";
const SKILL_MANUAL = "第一行步骤\n第二行步骤";
mkdirSync(join(root, "skills"), { recursive: true });
writeFileSync(join(root, "skills", `${SKILL_NAME}.md`), `${SKILL_SUMMARY}\n${SKILL_MANUAL}\n`, "utf8");
// 逃生门测试用：默认关着的技能，SKILL_STATE=false 时应重新进索引
writeFileSync(join(root, "skills", "hidden-skill.md"), "隐藏技能摘要\n隐藏技能正文\n", "utf8");
// 2026-11-21 普通助手独立技能可见性：只给保留键 worker 开的技能
writeFileSync(join(root, "skills", "worker-skill.md"), "普通助手独开摘要\n普通助手独开正文\n", "utf8");
writeFileSync(
	join(root, "skills-state.json"),
	`${JSON.stringify({
		enabled: { [SKILL_NAME]: true },
		partners: { worker: { enabled: { "worker-skill": true } } },
	})}\n`,
	"utf8",
);

// B7：agent → delegation 端口（测试不是发布代码，装真实实现）。
const { installRealAgentDelegationPort } = await import("../agent-delegation-port.test-support.ts");
installRealAgentDelegationPort();

const { INJECTION_GUARD } = await import("@lifediary/agent/agent/injection-guard.ts");
const {
	INJECTION_ORDER,
	auditInjections,
	collectInjections,
	guardProvider,
	injectionAuditEnabled,
} = await import("@lifediary/agent/agent/injection.ts");
const { INJECTION_REGISTRY } = await import("@lifediary/agent/agent/injection-registry.ts");
const {
	LIFECYCLE_MESSAGE_PROVIDERS,
	LIFECYCLE_SECTION_PROVIDERS,
	clarifyContractProvider,
	currentProjectLiveProvider,
	currentProjectProvider,
	partnerContextProvider,
	personaProvider,
	recoverNoteProvider,
	skillSlashProvider,
	skillsProvider,
	toolIndexProvider,
	turnLimitApproachingProvider,
	turnLimitProvider,
	verificationIronLawProvider,
} = await import("@lifediary/agent/agent/lifecycle-injections.ts");
const { LIFECYCLE_SECTIONS } = await import("@lifediary/agent/agent/lifecycle.ts");
const { PERSONA, skillStore } = await import("@lifediary/agent/agent/assist.ts");
const { readWorkerPersona, WORKER_PERSONA_CHAT_TOOLS } = await import("../worker-persona.ts");
const { buildPartnerTurnContext } = await import("@lifediary/agent/agent/partner-context.ts");
const { PartnersStore } = await import("@lifediary/agent/partner-store.ts");
const { partnersStore } = await import("@lifediary/agent/partner-rows.ts");
const { MAX_TURNS, TURN_LIMIT_INSTRUCTION, VERIFICATION_IRON_LAW } = await import("@lifediary/agent/agent/turn-gate.ts");
const { CLARIFY_CONTRACT } = await import("../delegation-delegation-kickoff.ts");
const { markRecoverResume } = await import("@lifediary/agent/agent/recover-note.ts");

after(() => {
	// 单例 PartnersStore 还握着句柄：Windows 上删不掉是正常的，忽略即可
	try {
		rmSync(root, { recursive: true, force: true });
	} catch {
		/* 临时目录留给系统清理 */
	}
});

const BASE: InjectionContext = { conversationId: 1 };

function collect(provider: InjectionProvider, context: Partial<InjectionContext> = {}) {
	return collectInjections([provider], { ...BASE, ...context });
}
/** system 通道首条正文（section 类注入）。 */
function sysText(provider: InjectionProvider, context: Partial<InjectionContext> = {}) {
	return collect(provider, context).system[0]?.text;
}
/** message 通道首条正文（extra.push 类注入）。 */
function msgText(provider: InjectionProvider, context: Partial<InjectionContext> = {}) {
	return collect(provider, context).message[0]?.text;
}

// ── 框架：排序 / 去重 / 分流 ────────────────────────────

test("排序：order 升序 / 同 order 按 id 字典序；打乱 providers 顺序输出一致", () => {
	const sys = (id: string, text: string, order: number): InjectionProvider => () => ({
		id,
		text,
		order,
		scope: "session",
		channel: "system",
	});
	const pA = sys("b", "B", 2);
	const pB = sys("a", "A", 1);
	const pC = sys("c", "C", 1);
	const out1 = collectInjections([pA, pB, pC], BASE);
	const out2 = collectInjections([pC, pA, pB], BASE);
	assert.deepEqual(out1, out2, "打乱输入顺序输出不变");
	assert.deepEqual(out1.system.map((item) => item.id), ["a", "c", "b"]);
});

test("同 id 去重：后者覆盖（规范序里最后一次出现胜出），不受 provider 顺序影响", () => {
	const dup: InjectionProvider = () => [
		{ id: "dup", text: "FIRST", order: 1, scope: "session", channel: "system" },
		{ id: "dup", text: "LATER", order: 2, scope: "session", channel: "system" },
	];
	const out = collectInjections([dup], BASE);
	assert.equal(out.system.length, 1);
	assert.equal(out.system[0]?.text, "LATER");
});

test("按 channel 分流：system / message 各归各位", () => {
	const both: InjectionProvider = () => [
		{ id: "m", text: "M", order: 0, scope: "turn", channel: "message" },
		{ id: "s", text: "S", order: 0, scope: "session", channel: "system" },
	];
	const out = collectInjections([both], BASE);
	assert.deepEqual(out.system.map((item) => item.id), ["s"]);
	assert.deepEqual(out.message.map((item) => item.id), ["m"]);
});

// ── 硬标准：B 期各 section 的正文逐字节一致 ────────────

test("B: injection_guard 正文 === INJECTION_GUARD（批 A 硬标准不回退）", () => {
	const item = collect(guardProvider).system[0];
	assert.equal(item?.text, INJECTION_GUARD);
	assert.equal(item?.id, "injection_guard");
	assert.equal(item?.channel, "system");
});

test("B: persona —— chief 回落 PERSONA，worker 每轮现读人设文件（默认同 WORKER_PERSONA），非 chief 执事不注", () => {
	assert.equal(sysText(personaProvider, { chatKind: "chief", partnerId: null }), PERSONA);
	assert.equal(
		sysText(personaProvider, { chatKind: "worker", partnerId: null }),
		// 2026-11-16 批2 拆层：正文（共享）+ 会话工具提示（只有会话有这三件工具）
		readWorkerPersona() + WORKER_PERSONA_CHAT_TOOLS,
	);
	assert.equal(personaProvider({ ...BASE, chatKind: "chief", partnerId: "p-1" }), undefined);
});

test("B: verification_iron_law —— 总管/无身份注，普通执事不注（由 partner-context 补）", () => {
	assert.equal(sysText(verificationIronLawProvider, { partnerId: null }), VERIFICATION_IRON_LAW);
	assert.equal(sysText(verificationIronLawProvider, { partnerId: "chief" }), VERIFICATION_IRON_LAW);
	assert.equal(verificationIronLawProvider({ ...BASE, partnerId: "p-1" }), undefined);
});

test("B: clarify_contract —— 总管注、worker / 普通执事不注；开关关时整段省略", () => {
	assert.equal(
		sysText(clarifyContractProvider, { partnerId: null, chatKind: "chief" }),
		CLARIFY_CONTRACT,
	);
	assert.equal(
		clarifyContractProvider({ ...BASE, partnerId: null, chatKind: "worker" }),
		undefined,
	);
	assert.equal(clarifyContractProvider({ ...BASE, partnerId: "p-1", chatKind: "chief" }), undefined);
	const saved = process.env.AGENT_CLARIFY_CONTRACT;
	process.env.AGENT_CLARIFY_CONTRACT = "false";
	try {
		assert.equal(
			clarifyContractProvider({ ...BASE, partnerId: null, chatKind: "chief" }),
			undefined,
		);
	} finally {
		if (saved === undefined) delete process.env.AGENT_CLARIFY_CONTRACT;
		else process.env.AGENT_CLARIFY_CONTRACT = saved;
	}
});

test("B: current_project —— 固定部分与动态部分分家（2026-11-19 前缀锁定）", () => {
	// 测试环境没有工作区 / 项目 / 会话快照：固定段整段省略，不造空段。
	assert.equal(currentProjectProvider(BASE), undefined);
	// 动态的「当前项目 / 相对路径基准」走消息尾部，每轮现算。
	const live = collect(currentProjectLiveProvider, BASE).message[0];
	assert.equal(live?.channel, "message");
	assert.equal(live?.scope, "turn");
	assert.equal(live?.text, "当前无特定项目（杂事模式）。文件操作默认在主工作区。");
});

test("B: skills —— live 走 indexFor（按会话冻结的同一份），dryRun 不冻结", () => {
	const live = sysText(skillsProvider, { conversationId: 7 });
	assert.equal(live, skillStore?.indexFor(7), "与技能库渲染逐字节一致");
	assert.match(live ?? "", new RegExp(SKILL_NAME), "临时技能进了索引");
	assert.equal(sysText(skillsProvider, { conversationId: 7 }), live, "冻结后取值不变");
	assert.equal(skillsProvider({ ...BASE, conversationId: 99, dryRun: true }), undefined);
});

test("B: SKILL_STATE=false 逃生门 —— 默认关着的技能也全进索引", () => {
	const old = process.env.SKILL_STATE;
	process.env.SKILL_STATE = "false";
	try {
		const text = sysText(skillsProvider, { conversationId: 123 });
		assert.match(text ?? "", /hidden-skill/, "逃生门打开后不再按启停位过滤");
	} finally {
		if (old === undefined) delete process.env.SKILL_STATE;
		else process.env.SKILL_STATE = old;
	}
});

test("B: skills —— 普通助手（chatKind=worker）走独立命名空间，不吃别的角色的按人覆盖", () => {
	const text = sysText(skillsProvider, { conversationId: 321, chatKind: "worker" });
	assert.match(text ?? "", /worker-skill/, "worker 独开的技能进了普通助手索引");
	assert.match(text ?? "", new RegExp(SKILL_NAME), "全局已开的照旧有");
	const chief = sysText(skillsProvider, { conversationId: 322, chatKind: "chief" });
	assert.doesNotMatch(chief ?? "", /worker-skill/, "别的角色索引不吃 worker 的独开");
});

test("B: tool_index —— 无可加载 deferred 整段省略；有列表走消息尾部注入（2026-11-25 移出 system）", () => {
	assert.deepEqual(
		collect(toolIndexProvider, { deferred: [] }),
		{ system: [], message: [] },
		"空列表不造空段",
	);
	const out = collect(toolIndexProvider, {
		deferred: [{ name: "routine_manage", description: "自建常驻自主轮。" }],
	});
	assert.deepEqual(out.system, [], "不再进 system 前缀");
	const item = out.message[0];
	assert.ok(item);
	assert.equal(item?.id, "tool_index");
	assert.equal(item?.channel, "message");
	assert.equal(item?.scope, "turn");
	assert.match(item?.text ?? "", /^按需工具（初始不加载）：/);
	assert.match(item?.text ?? "", /- routine_manage：自建常驻自主轮/);
	assert.match(item?.text ?? "", /tool_search\(\{name\}\)/);
});

test("tool_index 登记在消息注入表、不在 system 段表（2026-11-25）", () => {
	assert.ok(LIFECYCLE_MESSAGE_PROVIDERS.includes(toolIndexProvider), "消息注入表含 tool_index");
	assert.ok(
		!LIFECYCLE_SECTION_PROVIDERS.includes(toolIndexProvider),
		"system 段表不含 tool_index（留在 system 会因加载工具而改前缀）",
	);
});

test("B: section 顺序快照（位置 = 数组下标，改序打掉提示词缓存）", () => {
	assert.deepEqual(
		LIFECYCLE_SECTIONS.map((section) => section.key),
		[
			"persona",
			// 2026-11-19：关于我（全局固定背景，紧跟 persona；worker / 群会话由 provider 跳过）。
			"user_profile",
			"verification_iron_law",
			"clarify_contract",
			// 2026-12-18 执事固定段进系统提示词（契约四节 → 当前目标 → 纪律各块）。
			"partner_contract_scope",
			"partner_contract_decision",
			"partner_contract_acceptance",
			"partner_contract_report",
			"partner_goal",
			"partner_verification",
			"partner_ruling",
			"partner_work_silence",
			"partner_grounding",
			"partner_artifact_handoff",
			"partner_owner_data",
			"partner_brief_card",
			"partner_attention",
			"injection_guard",
			"current_project",
			// 2026-11-22 记忆外挂源批：一生库目录（固定前缀段；未配置 = 零字节）。
			"persona_catalog",
			// 2026-11-16：派活执行器知情段（新单派给谁 / 模型 / 权限）。
			"delegate_executor",
			"skills",
			// 2026-11-25：tool_index 移出 system（改走尾部消息注入），system 段清单少一段。
		],
	);
});

test("B: section render 产出与 provider 逐字节一致（框架确实在驱动）", async () => {
	const fakeInput = {
		conversationId: "1",
		read: { snapshot: async () => ({ byInternal: {} }) },
	};
	const byKey = new Map(LIFECYCLE_SECTIONS.map((section) => [section.key, section]));
	const render = (key: string) => byKey.get(key)!.render(fakeInput as never, {} as never);
	assert.equal(await render("persona"), PERSONA);
	assert.equal(await render("verification_iron_law"), VERIFICATION_IRON_LAW);
	assert.equal(await render("clarify_contract"), CLARIFY_CONTRACT);
	assert.equal(await render("injection_guard"), INJECTION_GUARD);
	// 当前项目 / 主工作区的文案随工作区是否存在变化（2026-11-16 补主工作区路径），
	// 这里只钉「框架驱动 == provider 直接调用」，不钉具体文案。
	assert.equal(
		await render("current_project"),
		sysText(currentProjectProvider, fakeInput as never),
	);
	assert.match((await render("skills")) ?? "", new RegExp(SKILL_NAME));
});

// ── 硬标准：C/D 期消息注入 ─────────────────────────────

test("C: 技能斜杠 —— 模板逐字节一致（/名字 + 手册正文 + 括注）", () => {
	assert.equal(
		msgText(skillSlashProvider, { userText: `/${SKILL_NAME} 帮我按这个做` }),
		`【技能调用 · ${SKILL_NAME}】\n${SKILL_MANUAL}\n（用户消息开头的 /${SKILL_NAME} 就是调用这份手册；其余文字是这一轮的指令。）`,
	);
	assert.equal(skillSlashProvider({ ...BASE, userText: "普通消息" }), undefined);
});

test("D: 回合上限 —— 只在 turn > MAX_TURNS 时注，正文 === TURN_LIMIT_INSTRUCTION", () => {
	assert.equal(turnLimitProvider({ ...BASE, turn: MAX_TURNS }), undefined);
	assert.equal(msgText(turnLimitProvider, { turn: MAX_TURNS + 1 }), TURN_LIMIT_INSTRUCTION);
});

test("D: 恢复注记 —— 取走即核销（每张单一次），dryRun 不消费", () => {
	const conversationId = 501;
	markRecoverResume(conversationId);
	assert.equal(recoverNoteProvider({ conversationId, dryRun: true }), undefined, "审计不消费");
	const first = collect(recoverNoteProvider, { conversationId }).message[0];
	assert.ok(first?.text, "第一次取到注记");
	assert.equal(first?.scope, "once");
	assert.equal(recoverNoteProvider({ conversationId }), undefined, "取走即核销");
});

test("C: partner-context —— 各段 text 拼回改造前那一段（顺序不变）", () => {
	const store = new PartnersStore(join(root, "partner2.sqlite"), join(root, "homes2"));
	try {
		const partner = store.create("小澈", { soulSeed: "你是小澈。" });
		store.linkSession({
			partnerId: partner.id,
			role: "canonical",
			routeKey: "canonical",
			sessionId: 606,
		});
		const context = buildPartnerTurnContext(partner.id, 606, {
			store,
			workRoot: join(root, "runs"),
			approvals: { pendingOf: () => [] },
		});
		const expected = [context.contract, context.goal, context.discipline, context.status]
			.filter((part): part is string => Boolean(part))
			.join("\n\n");
		assert.equal(context.text, expected, "合并文本 = 改造前的四段 join");
		assert.ok(!(context.text ?? "").includes("【材料安全】"), "防线已合并进 lifecycle 系统段");
	} finally {
		store.close();
	}
});

// ── 执事固定段进系统提示词（2026-12-18）────────────────────

const FIXED_SYSTEM_KEYS = [
	"partner_contract_scope",
	"partner_contract_decision",
	"partner_contract_acceptance",
	"partner_contract_report",
	"partner_goal",
	"partner_verification",
	"partner_ruling",
	"partner_work_silence",
	"partner_grounding",
	"partner_artifact_handoff",
	"partner_owner_data",
	"partner_brief_card",
	"partner_attention",
] as const;

function sectionInputOf(conversationId: number) {
	// 每次模拟一轮 prepare：同一个 input 对象被 13 个 section 共用（WeakMap 缓存按它生效）。
	return {
		conversationId: String(conversationId),
		read: { snapshot: async () => ({ byInternal: {} }) },
	};
}

test("固定段进系统提示词：契约四节 / 目标 / 纪律各块按 key 渲染；chief 不重复验证铁律；无 partner 不渲染", async () => {
	const previous = process.env.PARTNER_FIXED_SECTIONS_SYSTEM;
	delete process.env.PARTNER_FIXED_SECTIONS_SYSTEM;
	try {
		const store = partnersStore();
		const partner = store.create("系统段执事", { soulSeed: "你是系统段执事。" });
		store.linkSession({
			partnerId: partner.id,
			role: "canonical",
			routeKey: "canonical",
			sessionId: 801,
		});
		store.bumpContract(
			partner.id,
			[
				"## 职责范围",
				"负责系统段。",
				"",
				"## 决策分级",
				"自己定。",
				"",
				"## 验收标准",
				"探针全绿。",
				"",
				"## 汇报对象",
				"向总管汇报。",
			].join("\n"),
		);
		store.setCurrentGoal(partner.id, "把固定段搬进系统提示词");

		const byKey = new Map(LIFECYCLE_SECTIONS.map((section) => [section.key, section]));
		const render = (key: string, input: object) =>
			byKey.get(key)!.render(input as never, {} as never);

		const partnerInput = sectionInputOf(801);
		assert.equal(await render("partner_contract_scope", partnerInput), "## 职责范围\n负责系统段。");
		assert.equal(await render("partner_contract_decision", partnerInput), "## 决策分级\n自己定。");
		assert.equal(await render("partner_contract_acceptance", partnerInput), "## 验收标准\n探针全绿。");
		assert.equal(await render("partner_contract_report", partnerInput), "## 汇报对象\n向总管汇报。");
		assert.equal(await render("partner_goal", partnerInput), "【当前目标】把固定段搬进系统提示词");
		assert.match((await render("partner_verification", partnerInput)) ?? "", /^【验证铁律】/);
		assert.match((await render("partner_ruling", partnerInput)) ?? "", /^【裁决纪律】/);
		assert.match((await render("partner_work_silence", partnerInput)) ?? "", /^【干活期间】/);
		assert.match((await render("partner_grounding", partnerInput)) ?? "", /^【答案接地】/);
		assert.match((await render("partner_artifact_handoff", partnerInput)) ?? "", /^【产物交接】/);
		assert.match((await render("partner_owner_data", partnerInput)) ?? "", /^【主人数据红线】/);
		assert.match((await render("partner_brief_card", partnerInput)) ?? "", /^【汇报卡】/);
		assert.match((await render("partner_attention", partnerInput)) ?? "", /^【提问纪律】/);

		// chief：契约 / 目标 / 其余纪律块都有；验证铁律由 verification_iron_law 注，
		// `partner_verification` 不渲染（不重复）；汇报卡不给总管。
		store.ensureChief("你是总管。");
		store.bumpContract("chief", "## 职责范围\n统筹全局。");
		store.setCurrentGoal("chief", "看住全盘");
		store.linkSession({
			partnerId: "chief",
			role: "canonical",
			routeKey: "canonical",
			sessionId: 802,
		});
		const chiefInput = sectionInputOf(802);
		assert.equal(await render("partner_contract_scope", chiefInput), "## 职责范围\n统筹全局。");
		assert.equal(await render("partner_contract_decision", chiefInput), undefined, "chief 空节省略");
		assert.equal(await render("partner_goal", chiefInput), "【当前目标】看住全盘");
		assert.match((await render("partner_ruling", chiefInput)) ?? "", /^【裁决纪律】/);
		assert.match((await render("partner_owner_data", chiefInput)) ?? "", /^【主人数据红线】/);
		assert.equal(await render("partner_verification", chiefInput), undefined, "chief 不重复验证铁律");
		assert.equal(
			await render("verification_iron_law", chiefInput),
			VERIFICATION_IRON_LAW,
			"chief 的铁律仍由 lifecycle 段注",
		);
		assert.equal(await render("partner_brief_card", chiefInput), undefined, "汇报卡不给总管");

		// 无 partner 会话：这些段全不渲染。
		const unlinkedInput = sectionInputOf(803);
		for (const key of FIXED_SYSTEM_KEYS) {
			assert.equal(await render(key, unlinkedInput), undefined, `${key} 无 partner 不渲染`);
		}
	} finally {
		if (previous === undefined) delete process.env.PARTNER_FIXED_SECTIONS_SYSTEM;
		else process.env.PARTNER_FIXED_SECTIONS_SYSTEM = previous;
	}
});

test("回滚开关 PARTNER_FIXED_SECTIONS_SYSTEM=false：新增系统段全不渲染，固定段回到 partner_context 尾部", async () => {
	const previous = process.env.PARTNER_FIXED_SECTIONS_SYSTEM;
	process.env.PARTNER_FIXED_SECTIONS_SYSTEM = "false";
	try {
		const store = partnersStore();
		const partner = store.create("回滚执事", { soulSeed: "你是回滚执事。" });
		store.linkSession({
			partnerId: partner.id,
			role: "canonical",
			routeKey: "canonical",
			sessionId: 811,
		});
		store.bumpContract(partner.id, "## 职责范围\n回滚也要看契约。");
		store.setCurrentGoal(partner.id, "回滚目标");

		const byKey = new Map(LIFECYCLE_SECTIONS.map((section) => [section.key, section]));
		const sectionInput = sectionInputOf(811);
		for (const key of FIXED_SYSTEM_KEYS) {
			assert.equal(
				await byKey.get(key)!.render(sectionInput as never, {} as never),
				undefined,
				`flag 关：${key} 不渲染`,
			);
		}

		const ctx: InjectionContext = { conversationId: 811, partnerId: partner.id, turn: 1 };
		const off = partnerContextProvider(ctx);
		const offText = Array.isArray(off) ? off.map((item) => item.text).join("\n\n") : off?.text ?? "";
		assert.match(offText, /【岗位契约】/);
		assert.match(offText, /【当前目标】回滚目标/);
		assert.match(offText, /【验证铁律】/);

		// 默认（开关开）：固定段不在 partner_context 里（无动态段时可能整条 undefined）。
		delete process.env.PARTNER_FIXED_SECTIONS_SYSTEM;
		const on = partnerContextProvider(ctx);
		const onText = Array.isArray(on) ? on.map((item) => item.text).join("\n\n") : on?.text ?? "";
		assert.ok(!onText.includes("【岗位契约】"), "flag 开：尾部消息不含固定段");
		assert.ok(!onText.includes("【当前目标】"));
		assert.ok(!onText.includes("【验证铁律】"));
	} finally {
		if (previous === undefined) delete process.env.PARTNER_FIXED_SECTIONS_SYSTEM;
		else process.env.PARTNER_FIXED_SECTIONS_SYSTEM = previous;
	}
});

// ── 顺序常量快照 ───────────────────────────────────────

test("顺序快照：INJECTION_ORDER 是缓存前缀资产（改它 = 有意的契约变更）", () => {
	const ordered = Object.entries(INJECTION_ORDER)
		.sort((a, b) => a[1] - b[1] || (a[0] < b[0] ? -1 : 1))
		.map(([key]) => key);
	assert.deepEqual(ordered, [
		"persona",
		// 2026-11-19：关于我（order 5，紧跟 persona；新增 system 段 = 有意的契约变更）
		"user_profile",
		"verification_iron_law",
		"clarify_contract",
		"injection_guard",
		"current_project",
		// 2026-11-19 前缀锁定：当前项目的动态一半（走消息尾部）
		"current_project_live",
		// 2026-11-22 记忆外挂源批：一生库目录常驻段（order 46，skills 之前，进静态前缀）
		"persona_catalog",
		"skills",
		// 2026-11-16 C 段：低频工具索引排在消息注入之前
		"tool_index",
		// 2026-11-15 项目记忆多挂载：负责项目索引排在记忆召回之前
		// （先知道"负责哪几摊"，后面那批记忆行才有归属可对）
		"project_index",
		"memory_recall",
		// 2026-11-22 记忆外挂源批：一生库轻召回（order 105，小库之后、技能斜杠之前）
		"persona_recall_light",
		// 2026-12-05 P2b：压缩摘要硬约束账本（order 106，轻召回之后、技能斜杠之前）
		"hard_constraint_ledger",
		"skill_slash",
		"recover_note",
		"turn_limit_approaching",
		"turn_limit",
		"partner_context",
		"partner_contract",
		"partner_goal",
		"partner_verification",
		"partner_ruling",
		"partner_work_silence",
		"partner_grounding",
		"partner_artifact_handoff",
		"partner_owner_data",
		"partner_brief_card",
		"partner_attention",
		"partner_status",
		// 2026-11-15 批3：学习 / 主动性挂在状态段之后
		"partner_learning",
		"partner_proactivity",
		// 2026-11-15 批2：活模块三段挂在在办之后（印象 → 心情 → 心里话）
		"partner_impression",
		"partner_mood",
		"partner_heart",
	]);
	const values = Object.values(INJECTION_ORDER);
	assert.equal(new Set(values).size, values.length, "order 不允许重值");
});

// ── 一生记忆库外挂注入（2026-11-22 记忆外挂源批；2026-12-05 槽位改走 MCP）────────────

const BANK_FIXTURE = join(import.meta.dirname, "..", "..", "scripts", "fixtures", "memory-bank-fixture.mjs");

/** 外接库槽位夹具：v2 external（fixture MCP server）+ active=external。 */
function externalBankFixture(): { configPath: string; env: NodeJS.ProcessEnv } {
	const bankRoot = join(root, "bank");
	mkdirSync(bankRoot, { recursive: true });
	const configPath = join(root, "memory-bank.json");
	writeFileSync(
		configPath,
		`${JSON.stringify({
			v: 2,
			active: "external",
			external: {
				id: "memory_lab",
				name: "探针库",
				transport: "stdio",
				command: process.execPath,
				args: [BANK_FIXTURE],
				env: {},
				headers: {},
				vector: false,
				origin: "user",
				addedAt: "2026-12-05T00:00:00+08:00",
			},
			timeouts: { lightMs: 8000, askMs: 15000 },
		})}
`,
		"utf8",
	);
	const flagsPath = join(root, `persona-catalog-${process.pid}.json`);
	return {
		configPath,
		env: {
			...process.env,
			MEMORY_BANK_PATH: configPath,
			MEMORY_BANK_MCP: "",
			MEMORY_ENABLED: "true",
			PERSONA_MEMORY_ENABLED: "true",
			PERSONA_MEMORY_INJECT: "true",
			AGENT_FLAGS_PATH: flagsPath,
		},
	};
}

const ENV_KEYS = ["MEMORY_BANK_PATH", "MEMORY_BANK_MCP", "MEMORY_ENABLED", "PERSONA_MEMORY_ENABLED", "PERSONA_MEMORY_INJECT", "AGENT_FLAGS_PATH"] as const;

function saveEnv(): Record<string, string | undefined> {
	return Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
}

function restoreEnv(saved: Record<string, string | undefined>): void {
	for (const key of ENV_KEYS) {
		if (saved[key] === undefined) delete process.env[key];
		else process.env[key] = saved[key];
	}
}

test("persona_catalog：槽位 external + 成功拉过才注；群聊 / 非 chief 执事 / 未拉过不注", async () => {
	const { externalBankCatalogProvider } = await import("@lifediary/agent/agent/lifecycle-injections.ts");
	const { bankCatalogCachedText, refreshBankCatalogInjection, resetMemoryBankCacheForTests } = await import("../memory-bank.ts");
	const fixture = externalBankFixture();
	writeFileSync(fixture.env.AGENT_FLAGS_PATH!, "{}\n", "utf8");
	const saved = saveEnv();
	Object.assign(process.env, fixture.env);
	resetMemoryBankCacheForTests();
	try {
		// 还没成功拉过目录：整段不注（不造空标题段）。
		assert.equal(externalBankCatalogProvider(BASE), undefined, "没拉过目录不注");

		await refreshBankCatalogInjection(fixture.env);
		assert.ok(bankCatalogCachedText(), "拉取成功进缓存");

		const item = externalBankCatalogProvider(BASE);
		assert.ok(item && !Array.isArray(item), "槽位 external + 拉过 → 注入");
		if (item && !Array.isArray(item)) {
			assert.equal(item.id, "persona_catalog");
			assert.equal(item.channel, "system");
			assert.equal(item.scope, "session");
			assert.match(item.text ?? "", /^以下是当前外部记忆库的边界/);
			assert.match(item.text ?? "", /events: 3/);
		}
		assert.equal(
			externalBankCatalogProvider({ ...BASE, group: true }),
			undefined,
			"群聊不注（群聊不走个人记忆）",
		);
		assert.equal(
			externalBankCatalogProvider({ ...BASE, partnerId: "p-1" }),
			undefined,
			"非 chief 执事不注（执事轮已有大量 partner_context，目录收益低）",
		);
		// 审计投影自动覆盖：登记表里走一遍，persona_catalog 要出现。
		const rows = auditInjections(
			INJECTION_REGISTRY.filter((row) => row.source === "lifecycle"),
			{ conversationId: 1, chatKind: "chief", partnerId: null, dryRun: true },
		);
		assert.ok(
			rows.some((row) => row.id === "persona_catalog"),
			"审计投影覆盖新注入 id（无白名单要补）",
		);
	} finally {
		resetMemoryBankCacheForTests();
		restoreEnv(saved);
		rmSync(fixture.env.AGENT_FLAGS_PATH!, { force: true });
	}
});

test("总闸 PERSONA_MEMORY_INJECT=false：catalog 段与轻召回两处净增消失", async () => {
	const { externalBankCatalogProvider } = await import("@lifediary/agent/agent/lifecycle-injections.ts");
	const { bankCatalogCachedText, refreshBankCatalogInjection, resetMemoryBankCacheForTests } = await import("../memory-bank.ts");
	const { personaInjectGatesClosed } = await import("@lifediary/agent/persona-inject.ts");
	const fixture = externalBankFixture();
	writeFileSync(fixture.env.AGENT_FLAGS_PATH!, "{}\n", "utf8");
	const saved = saveEnv();
	Object.assign(process.env, fixture.env, { PERSONA_MEMORY_INJECT: "false" });
	resetMemoryBankCacheForTests();
	try {
		const offEnv: NodeJS.ProcessEnv = { ...fixture.env, PERSONA_MEMORY_INJECT: "false" };
		assert.equal(personaInjectGatesClosed(offEnv), true, "总闸关 = 闸门判关");
		await refreshBankCatalogInjection(offEnv);
		assert.equal(bankCatalogCachedText(), null, "总闸关时不拉目录");
		assert.equal(externalBankCatalogProvider(BASE), undefined, "catalog 段消失");
		// 审计走真实 process.env：总闸关 → catalog provider 返回 undefined。
		const rows = auditInjections(INJECTION_REGISTRY, {
			conversationId: 1,
			chatKind: "chief",
			partnerId: null,
			dryRun: true,
		});
		assert.ok(!rows.some((row) => row.id === "persona_catalog"), "审计清单里没有 catalog");
		assert.ok(
			!rows.some((row) => row.id === "persona_recall_light"),
			"轻召回走 beforeRequest 拼条目，总闸关时整条不产生",
		);
	} finally {
		resetMemoryBankCacheForTests();
		restoreEnv(saved);
		rmSync(fixture.env.AGENT_FLAGS_PATH!, { force: true });
	}
});

// ── 审计 ───────────────────────────────────────────────

test("审计：只回 {id,source,scope,channel,length}，不回正文", () => {
	const rows = auditInjections(INJECTION_REGISTRY, {
		conversationId: 1,
		chatKind: "chief",
		partnerId: null,
		dryRun: true,
	});
	const ids = rows.map((row) => row.id);
	assert.ok(ids.includes("injection_guard"));
	assert.ok(ids.includes("persona"));
	assert.ok(!ids.includes("skills"), "按会话冻结的技能不进审计（避免冻结）");
	for (const row of rows) {
		assert.deepEqual(Object.keys(row).sort(), ["channel", "id", "length", "scope", "source"]);
		assert.equal(row.source, "lifecycle");
		assert.ok(!("text" in row));
	}
	assert.ok(!JSON.stringify(rows).includes("【材料安全】"), "全文不含注入正文");
});

test("审计：执事会话列出 partner-context 各段（source 能区分来源模块）", () => {
	// 必须落在**单例**库（PARTNERS_DB_PATH）里：审计走 partnersStore()，不接测试注入的 deps
	const store = partnersStore();
	const partner = store.create("阿岚", { soulSeed: "你是阿岚。" });
	store.linkSession({
		partnerId: partner.id,
		role: "canonical",
		routeKey: "canonical",
		sessionId: 707,
	});
	const rows = auditInjections(INJECTION_REGISTRY, {
		conversationId: 707,
		chatKind: "chief",
		partnerId: partner.id,
		dryRun: true,
	});
	const ids = rows.filter((row) => row.source === "partner-context").map((row) => row.id);
	assert.ok(ids.includes("partner_contract"));
	assert.ok(ids.includes("partner_ruling"));
	assert.ok(ids.includes("partner_attention"));
	assert.ok(!ids.includes("partner_status"), "在办要扫 runs/，审计不列");
	// 普通执事：lifecycle 的 persona / 铁律 / 课题都不注，防线仍注（system 段）
	assert.ok(!rows.some((row) => row.id === "persona"));
	assert.ok(rows.some((row) => row.id === "injection_guard"));
});

test("审计开关 AGENT_INJECTION_AUDIT：默认开，显式 false 关", () => {
	assert.equal(injectionAuditEnabled({}), true);
	assert.equal(injectionAuditEnabled({ AGENT_INJECTION_AUDIT: "" }), true);
	assert.equal(injectionAuditEnabled({ AGENT_INJECTION_AUDIT: "0" }), true);
	assert.equal(injectionAuditEnabled({ AGENT_INJECTION_AUDIT: "FALSE" }), false);
});


// ── 撞上限前提示（2026-11-13 工具层结果契约化批次三 §2.2）────────────

test("D: 撞上限前提示 —— 剩最后 5 轮（MAX_TURNS-4..MAX_TURNS）注，更早与超限后不注", () => {
	assert.equal(turnLimitApproachingProvider({ ...BASE, turn: MAX_TURNS - 5 }), undefined, "≤MAX_TURNS-5 不注");
	assert.match(msgText(turnLimitApproachingProvider, { turn: MAX_TURNS - 4 }), /即将到达轮次上限/);
	assert.ok(turnLimitApproachingProvider({ ...BASE, turn: MAX_TURNS }), "第 MAX_TURNS 轮仍注");
	assert.equal(turnLimitApproachingProvider({ ...BASE, turn: MAX_TURNS + 1 }), undefined, "超限后交给硬上限 turn_limit");
});
