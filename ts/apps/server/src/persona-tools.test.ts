import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

/**
 * 人设读写工具（2026-12-01 系统工具面扩展 §2）单测。
 *
 * 全程临时目录：临时 partners 库 + 家目录 + 「关于我」文件；不起 Harness、不调模型。
 * 环境变量必须在动态 import 之前落好：`partnersStore()` 是模块级单例，第一次调用就认路径。
 * `AGENT_FLAGS_PATH` 也指向临时文件，避免开发机 `.data/agent-flags.json` 的覆盖串味。
 */

const root = mkdtempSync(join(tmpdir(), "lifediary-persona-tools-"));
process.env.PARTNERS_DB_PATH = join(root, "partners.sqlite");
process.env.PARTNER_HOMES_ROOT = join(root, "homes");
process.env.USER_PROFILE_PATH = join(root, "user-profile.md");
process.env.AGENT_FLAGS_PATH = join(root, "agent-flags.json");
process.env.COMPANIONS_ENABLED = "true";
process.env.PARTNER_CONTRACT = "true";
process.env.PARTNER_DISCIPLINE_EDIT = "true";
process.env.USER_PROFILE_ENABLED = "true";

const { createPersonaTools } = await import("./persona-tools.ts");
const { partnersStore } = await import("@lifediary/agent/partner-rows.ts");
const { readUserProfile } = await import("@lifediary/agent/user-profile.ts");

const store = partnersStore();
const partner = store.create("小记", { domain: "diary" });
store.linkSession({
	partnerId: partner.id,
	role: "canonical",
	routeKey: "canonical",
	sessionId: 1,
});
// 第二个执事只用来验「按名字找、大小写不敏感」，不参与其余用例。
const writer = store.create("Writer");

after(() => {
	try {
		store.close();
	} catch {
		/* 没开过 */
	}
	rmSync(root, { recursive: true, force: true });
});

interface ToolPayload {
	ok: boolean;
	data?: Record<string, any>;
	error?: { code: string; message: string; hint?: string };
}

function toolOf(name: string) {
	const tool = createPersonaTools().find((item) => item.name === name);
	assert.ok(tool, `缺少工具 ${name}`);
	return tool;
}

async function runTool(
	name: string,
	args: Record<string, unknown>,
	conversationId = 1,
): Promise<ToolPayload> {
	const result = await toolOf(name).execute(
		args as never,
		{ conversationId } as never,
		{} as never,
	);
	const text = (result.output ?? [])
		.map((item) => (item.type === "text" ? item.text : ""))
		.join("");
	return JSON.parse(text) as ToolPayload;
}

test("persona_read：省略 target 走会话归属人；SOUL / 契约 / 纪律 / 关于我四段都读得到", async () => {
	const all = await runTool("persona_read", { field: "all" });
	assert.equal(all.ok, true);
	assert.equal(all.data?.partner.id, partner.id);
	assert.equal(all.data?.partner.name, "小记");
	assert.equal(all.data?.partner.domain, "diary");
	assert.equal(all.data?.partner.preset, "work", "未设置人格 = 默认 work");
	assert.match(String(all.data?.soul), /你是小记/, "SOUL 是新建时播种的默认模板");
	assert.match(String(all.data?.contract), /职责范围/, "契约是新建时播种的空模板");
	assert.equal(all.data?.discipline, null, "纪律覆盖未写 = null");
	assert.equal(all.data?.profile, "", "关于我未写 = 空串");

	const soul = await runTool("persona_read", { field: "soul" });
	assert.deepEqual(Object.keys(soul.data ?? {}).sort(), ["partner", "soul"], "指定 field 只回这一段");
});

test("persona_read：target 支持 id / 名字（大小写不敏感）；找不到回 persona_not_found", async () => {
	const byId = await runTool("persona_read", { target: partner.id, field: "discipline" });
	assert.equal(byId.ok, true);
	assert.equal(byId.data?.partner.name, "小记");

	const byName = await runTool("persona_read", { target: "writer", field: "soul" });
	assert.equal(byName.ok, true);
	assert.equal(byName.data?.partner.id, writer.id, "名字匹配大小写不敏感");

	const missing = await runTool("persona_read", { target: "查无此人" });
	assert.equal(missing.ok, false);
	assert.equal(missing.error?.code, "persona_not_found");
});

test("persona_read：没有归属人且总管未播种 → persona_not_found", async () => {
	const result = await runTool("persona_read", {}, 999);
	assert.equal(result.ok, false);
	assert.equal(result.error?.code, "persona_not_found");
});

test("persona_edit：写 SOUL 后读回一致，身份版本 +1", async () => {
	const before = store.get(partner.id)?.currentVersion ?? 0;
	const written = await runTool("persona_edit", {
		field: "soul",
		content: "# 小记\n\n说话先给结论。",
	});
	assert.equal(written.ok, true);
	assert.equal(written.data?.partnerId, partner.id);
	assert.equal(written.data?.field, "soul");
	assert.equal(written.data?.version, before + 1, "bumpSoul 版本 +1");

	const readBack = await runTool("persona_read", { field: "soul" });
	assert.equal(readBack.data?.soul, "# 小记\n\n说话先给结论。");
	assert.equal(store.get(partner.id)?.currentVersion, before + 1);
});

test("persona_edit：写岗位契约后读回一致，版本 +1", async () => {
	const before = store.get(partner.id)?.currentVersion ?? 0;
	const written = await runTool("persona_edit", {
		target: "小记",
		field: "contract",
		content: "## 职责范围\n只做日记整理。",
	});
	assert.equal(written.ok, true);
	assert.equal(written.data?.version, before + 1);

	const readBack = await runTool("persona_read", { target: partner.id, field: "contract" });
	assert.equal(readBack.data?.contract, "## 职责范围\n只做日记整理。");
});

test("persona_edit：写纪律后读回一致，不 bump 身份版本", async () => {
	const before = store.get(partner.id)?.currentVersion ?? 0;
	const written = await runTool("persona_edit", {
		field: "discipline",
		content: "# 纪律\n\n先查证再动手。",
	});
	assert.equal(written.ok, true);
	assert.equal(written.data?.version, undefined, "纪律覆盖不是身份，不回版本号");

	const readBack = await runTool("persona_read", { field: "discipline" });
	assert.equal(readBack.data?.discipline, "# 纪律\n\n先查证再动手。");
	assert.equal(store.get(partner.id)?.currentVersion, before, "版本计数不动");
});

test("user_profile_write：写读一致（trim）；空串清空", async () => {
	const written = await runTool("user_profile_write", {
		content: "  我常用语音输入，可能有错字。  ",
	});
	assert.equal(written.ok, true);
	assert.equal(written.data?.chars, "我常用语音输入，可能有错字。".length);
	assert.equal(readUserProfile(), "我常用语音输入，可能有错字。");

	const readBack = await runTool("persona_read", { field: "profile" });
	assert.equal(readBack.data?.profile, "我常用语音输入，可能有错字。");

	const cleared = await runTool("user_profile_write", { content: "" });
	assert.equal(cleared.ok, true);
	assert.equal(cleared.data?.chars, 0);
	assert.equal(readUserProfile(), "");
});

test("开关关闭：contract / discipline / 关于我 回稳定错误码", async () => {
	try {
		process.env.PARTNER_CONTRACT = "false";
		const contract = await runTool("persona_edit", { field: "contract", content: "x" });
		assert.equal(contract.ok, false);
		assert.equal(contract.error?.code, "contract_disabled");
	} finally {
		process.env.PARTNER_CONTRACT = "true";
	}

	try {
		process.env.PARTNER_DISCIPLINE_EDIT = "false";
		const discipline = await runTool("persona_edit", { field: "discipline", content: "x" });
		assert.equal(discipline.ok, false);
		assert.equal(discipline.error?.code, "discipline_disabled");
	} finally {
		process.env.PARTNER_DISCIPLINE_EDIT = "true";
	}

	try {
		process.env.USER_PROFILE_ENABLED = "false";
		const profile = await runTool("user_profile_write", { content: "x" });
		assert.equal(profile.ok, false);
		assert.equal(profile.error?.code, "user_profile_disabled");
	} finally {
		process.env.USER_PROFILE_ENABLED = "true";
	}
});

test("边界：空正文 / 超 64KB / 关于我超 8192 字节都拒绝", async () => {
	const empty = await runTool("persona_edit", { field: "soul", content: "   " });
	assert.equal(empty.ok, false);
	assert.equal(empty.error?.code, "bad_request");

	const tooLong = await runTool("persona_edit", {
		field: "soul",
		content: "a".repeat(65_537),
	});
	assert.equal(tooLong.ok, false);
	assert.equal(tooLong.error?.code, "bad_request");

	const profileTooLong = await runTool("user_profile_write", { content: "a".repeat(8_193) });
	assert.equal(profileTooLong.ok, false);
	assert.equal(profileTooLong.error?.code, "bad_request");
});
