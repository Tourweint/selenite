import assert from "node:assert/strict";
import { after, test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MemoryScope } from "@lifediary/memory";

/**
 * 执事自开新会话线（2026-11-30）。
 *
 * 真 Harness + 真临时 SQLite（照 partner-session-delete.test.ts 的隔离口径）：
 * `partner_self_session` 调的是既有 `createPartnerSideSession`，所以链接行 / role=side /
 * 会话选择器可见都要在真存储上验，不能只验一个桩。
 *
 * 钉五件：开关开 → 工具在册且能建出挂同一执事的 side；开关关 → 工具消失；
 * 总管 / 群 / 任务线程 → 稳定错误码；title 走 renameChat；只读档被拦（与同类写类一致）。
 */

const root = mkdtempSync(join(tmpdir(), "lifediary-partner-self-session-"));
process.env.AGENT_DB_PATH = join(root, "agent.sqlite");
process.env.AGENT_CHAT_META_PATH = join(root, "chat-meta.json");
process.env.AGENT_APPROVALS_PATH = join(root, "approvals.json");
process.env.AGENT_POLICY_PATH = join(root, "policy.json");
process.env.AGENT_GATE_AUDIT_PATH = join(root, "gate-blocks.jsonl");
process.env.AGENT_FLAGS_PATH = join(root, "agent-flags.json");
process.env.MEMORY_ENABLED = "false";
process.env.PARTNERS_DB_PATH = join(root, "partners.sqlite");
process.env.PARTNER_HOMES_ROOT = join(root, "partner-homes");
process.env.CHIEF_PARTNER = "false";
process.env.PROJECTS_DB_PATH = join(root, "projects.sqlite");
process.env.COMPANIONS_ENABLED = "true";
process.env.PARTNER_SIDE_SESSIONS = "true";
process.env.PARTNER_SELF_SESSION_ENABLED = "true";
process.env.LLM_PROVIDER = "faux";

const { installRealPartnerAgentPort } = await import("./agent-port.test-support.ts");
installRealPartnerAgentPort();
// B7：agent → delegation 端口（测试不是发布代码，装真实实现）。
const { installRealAgentDelegationPort } = await import("./agent-delegation-port.test-support.ts");
installRealAgentDelegationPort();

const { Hono } = await import("hono");
const { partnersStore } = await import("@lifediary/agent/partner-rows.ts");
const { CHIEF_PARTNER_ID } = await import("@lifediary/agent/partner-contract.ts");
const { createTools } = await import("./tools.ts");
const { createPartnerSideSession } = await import("@lifediary/agent/partner-runtime.ts");
const { partnerSelfSessionEnabled } = await import("@lifediary/agent/partner-session-role.ts");
const { accessBlockReason } = await import("@lifediary/agent/agent/policy.ts");
const { mountCompanions } = await import("./companion-api.ts");
const session = await import("@lifediary/agent/agent/session.ts");
const { chatIndexEntriesOf } = await import("@lifediary/agent/agent/session-index.ts");
const { readChatMeta, renameChat } = await import("@lifediary/agent/agent/session-meta.ts");
const { CTX } = await import("@lifediary/agent/agent/shared.ts");
const lifecycle = await import("@lifediary/agent/agent/lifecycle.ts");
const { openPartnerSelfSessionLine } = await import("@lifediary/agent/agent/lifecycle-harness.ts");

const SCOPE: MemoryScope = { type: "global" };

after(async () => {
	try {
		await lifecycle.closeHarnessForMaintenance();
	} catch {
		/* 没开过 */
	}
	try {
		partnersStore().close();
	} catch {
		/* 没开过 */
	}
	try {
		rmSync(root, { recursive: true, force: true });
	} catch {
		/* Windows 句柄延迟释放：留给系统清 */
	}
});

/** 生产装配的等价实现（lifecycle 注入的那一段）：直接引用生产函数，不另写替身。 */
const openSelfSession = openPartnerSelfSessionLine;

function selfSessionTools() {
	return createTools({
		memory: null,
		scopeOf: () => SCOPE,
		partners: true,
		partnerSelfSession: openSelfSession,
	});
}

function findTool(tools: ReturnType<typeof createTools>) {
	const tool = tools.find((entry) => entry.name === "partner_self_session");
	assert.ok(tool, "开关开时 partner_self_session 应在册");
	return tool!;
}

async function run(tool: ReturnType<typeof findTool>, conversationId: number, args: Record<string, unknown> = {}) {
	const result = await tool.execute(args as never, { conversationId } as never, {} as never);
	return JSON.parse(
		(result.output ?? []).map((item) => (item.type === "text" ? item.text : "")).join(""),
	) as {
		ok: boolean;
		data?: {
			conversationId?: string;
			message?: string;
			messageDelivered?: boolean;
			message_failed?: { code: string; message: string };
		};
		error?: { code: string; message: string; hint?: string };
	};
}

test("开关：缺省开；false / 0 / off 关；关时工具不注册（回到无此工具形态）", () => {
	assert.equal(partnerSelfSessionEnabled({} as NodeJS.ProcessEnv), true);
	for (const off of ["false", "0", "off"]) {
		assert.equal(
			partnerSelfSessionEnabled({ PARTNER_SELF_SESSION_ENABLED: off } as NodeJS.ProcessEnv),
			false,
			`${off} 应关`,
		);
	}
	// 父门关（执事体系）时也视为关：flagEnabled 的父子门语义。
	assert.equal(
		partnerSelfSessionEnabled({
			PARTNER_SELF_SESSION_ENABLED: "true",
			COMPANIONS_ENABLED: "false",
		} as NodeJS.ProcessEnv),
		false,
	);
	assert.ok(
		!createTools({ memory: null, scopeOf: () => SCOPE, partners: true }).some(
			(entry) => entry.name === "partner_self_session",
		),
		"不传实现 = 不上架",
	);
});

test("只读档：与 partner_skill_write / group_manage 同类，被能力边界拦下", () => {
	assert.match(
		accessBlockReason("read-only", "partner_self_session") ?? "",
		/只读/,
		"新建会话行 + 链接行属于写类，只读档必须拦",
	);
});

test("总管 / 群 / 任务线程 / 无执事：稳定错误码 not_partner_session，不建会话", async () => {
	const store = partnersStore();
	const tools = selfSessionTools();
	const tool = findTool(tools);

	store.linkSession({
		partnerId: CHIEF_PARTNER_ID,
		role: "canonical",
		routeKey: "canonical",
		sessionId: 401,
	});
	const chiefResult = await run(tool, 401);
	assert.equal(chiefResult.ok, false);
	assert.equal(chiefResult.error?.code, "not_partner_session");
	assert.match(chiefResult.error?.message ?? "", /总管/);

	const groupPartner = store.create("群成员执事");
	store.linkSession({
		partnerId: groupPartner.id,
		role: "group",
		routeKey: "group-g1",
		sessionId: 402,
	});
	const groupResult = await run(tool, 402);
	assert.equal(groupResult.ok, false);
	assert.equal(groupResult.error?.code, "not_partner_session");
	assert.match(groupResult.error?.message ?? "", /群会话/);

	const routinePartner = store.create("例行执事");
	store.linkSession({
		partnerId: routinePartner.id,
		role: "routine",
		routeKey: "routine-r1",
		sessionId: 403,
	});
	const routineResult = await run(tool, 403);
	assert.equal(routineResult.ok, false);
	assert.equal(routineResult.error?.code, "not_partner_session");
	assert.match(routineResult.error?.message ?? "", /任务线程/);

	const plainResult = await run(tool, 404);
	assert.equal(plainResult.ok, false);
	assert.equal(plainResult.error?.code, "not_partner_session");

	assert.equal(store.sideLinksOf(groupPartner.id).length, 0, "被拒的上下文不落会话");
	assert.equal(store.sideLinksOf(routinePartner.id).length, 0, "被拒的任务线程不落会话");
});

test("执事主会话调用：建出挂同一执事的 side，选择器可见（role=side），title 落 chat-meta，本线不受影响", async () => {
	const store = partnersStore();
	const partner = store.create("自开线执事");
	store.linkSession({
		partnerId: partner.id,
		role: "canonical",
		routeKey: "canonical",
		sessionId: 501,
	});

	const tools = selfSessionTools();
	const tool = findTool(tools);
	const result = await run(tool, 501, { title: "另起一段" });
	assert.equal(result.ok, true, JSON.stringify(result.error));
	const conversationId = result.data?.conversationId ?? "";
	assert.match(conversationId, new RegExp(`^partner-${partner.id}-side-[0-9a-f]{8}$`), "对外 id 是 side 形态");
	assert.equal(result.data?.message?.includes("本线不受影响"), true);

	// 真会话行能打开，链接行 role=side 挂同一执事（选择器靠 sideLinksOf 列出来）。
	const chat = await session.openChat(conversationId);
	assert.ok(chat, "新线是真实会话");
	const link = store.linkOfSession(chat!.internalId);
	assert.equal(link?.partnerId, partner.id);
	assert.equal(link?.role, "side");
	assert.equal(link?.routeKey, conversationId);
	assert.equal(store.sideLinksOf(partner.id).length, 1);

	// title 走 renameChat 的 80 字口径。
	assert.equal(readChatMeta().titles[conversationId], "另起一段");
	const entry = (await chatIndexEntriesOf([conversationId]))[0];
	assert.equal(entry?.sessionRole, "side", "会话索引带 sessionRole=side");

	// 真实选择器端点（真 Hono + 真存储）能看到它。
	const app = new Hono();
	mountCompanions(app);
	const res = await app.request(`/api/v1/partners/${partner.id}/sessions`);
	assert.equal(res.status, 200);
	const body = (await res.json()) as {
		sessions: Array<{ conversationId: string; role: string; title?: string }>;
	};
	const listed = body.sessions.find((item) => item.conversationId === conversationId);
	assert.equal(listed?.role, "side");
	assert.equal(listed?.title, "另起一段");

	// 之前那条（主会话）与外线都不受影响：链接表里 canonical 还在。
	assert.ok(store.linkOfSession(501), "原会话链接未被改写");
});

test("标题超 80 字：bad_request，且不建会话", async () => {
	const store = partnersStore();
	const partner = store.create("长标题执事");
	store.linkSession({ partnerId: partner.id, role: "canonical", routeKey: "canonical", sessionId: 601 });
	const result = await run(findTool(selfSessionTools()), 601, { title: "啊".repeat(81) });
	assert.equal(result.ok, false);
	assert.equal(result.error?.code, "bad_request");
	assert.equal(store.sideLinksOf(partner.id).length, 0);
});

/** 等新线落进那条交接话（提交 → 落库是异步的；faux 模型那一轮也可能同时写别的条目）。 */
async function waitHandoffEntry(chat: NonNullable<Awaited<ReturnType<typeof session.openChat>>>, text: string) {
	const deadline = Date.now() + 3000;
	while (Date.now() < deadline) {
		const view = await chat.conversation.context(CTX);
		const hit = view.entries.find((entry) => JSON.stringify(entry.model ?? []).includes(text));
		if (hit) return hit;
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
	return null;
}

test("message：开线后把交接话真投递进新线（带来源标记），没给 title 用首行命名", async () => {
	const store = partnersStore();
	const partner = store.create("交接执事");
	store.linkSession({ partnerId: partner.id, role: "canonical", routeKey: "canonical", sessionId: 701 });

	const result = await run(findTool(selfSessionTools()), 701, {
		message: "把上次的账号清单整理成表\n再发我一份",
	});
	assert.equal(result.ok, true, JSON.stringify(result.error));
	assert.equal(result.data?.messageDelivered, true, "投递成功要在 data 里明说");
	assert.equal(result.data?.message_failed, undefined);

	const conversationId = result.data?.conversationId ?? "";
	assert.match(conversationId, new RegExp(`^partner-${partner.id}-side-[0-9a-f]{8}$`));
	// title 兜底：收据的首行（第二行不进标题）。
	assert.equal(readChatMeta().titles[conversationId], "把上次的账号清单整理成表");

	const chat = await session.openChat(conversationId);
	assert.ok(chat, "新线是真实会话");
	const entry = await waitHandoffEntry(chat!, "[来自 交接执事 的另一条线]");
	assert.ok(entry, "新线 entries 里查得到那条交接话");
	assert.equal(entry!.kind, "pi.user", "作为一条 user 输入投递（不是 assistant 旁白）");
	const body = JSON.stringify(entry!.model ?? []);
	assert.match(body, /\[来自 交接执事 的另一条线\] 把上次的账号清单整理成表/, "正文带来源标记 + 原话");
});

test("message 超 2000 字：bad_request，且不建会话", async () => {
	const store = partnersStore();
	const partner = store.create("超长交接执事");
	store.linkSession({ partnerId: partner.id, role: "canonical", routeKey: "canonical", sessionId: 801 });
	const result = await run(findTool(selfSessionTools()), 801, { message: "字".repeat(2001) });
	assert.equal(result.ok, false);
	assert.equal(result.error?.code, "bad_request");
	assert.match(result.error?.message ?? "", /2000/);
	assert.equal(store.sideLinksOf(partner.id).length, 0);
});

test("投递失败：新线仍算开成功，message_failed 如实报，别混成一句失败", async () => {
	const store = partnersStore();
	const partner = store.create("掉线交接执事");
	store.linkSession({ partnerId: partner.id, role: "canonical", routeKey: "canonical", sessionId: 901 });
	// 替身只模拟"线开好了、话没递进去"这一步；建线仍走真的 createPartnerSideSession。
	const tools = createTools({
		memory: null,
		scopeOf: () => SCOPE,
		partners: true,
		partnerSelfSession: async ({ partnerId }) => {
			const chat = await createPartnerSideSession(partnerId);
			if (!chat) return null;
			return {
				conversationId: chat.externalId,
				messageError: { code: "message_failed", message: "投递失败：通道堵了" },
			};
		},
	});
	const result = await run(findTool(tools), 901, { message: "这句话递不进去" });
	assert.equal(result.ok, true, "开线成功就是成功");
	assert.equal(result.data?.conversationId?.startsWith(`partner-${partner.id}-side-`), true);
	assert.equal(result.data?.message_failed?.code, "message_failed");
	assert.match(result.data?.message ?? "", /交接话没投递进去/);
	assert.match(result.data?.message ?? "", /可以在这条新线里重新说/);

	const conversationId = result.data?.conversationId ?? "";
	const chat = await session.openChat(conversationId);
	assert.ok(chat!);
	const entry = await waitHandoffEntry(chat!, "[来自 掉线交接执事 的另一条线]");
	assert.equal(entry, null, "失败的投递不该留下半条消息");
});
