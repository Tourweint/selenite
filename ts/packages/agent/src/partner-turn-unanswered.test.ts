import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

/**
 * runPartnerTurn 的 unanswered 失败口径（2026-12-07）。
 *
 * 上游 classified 错误由 chatStream 以 unanswered 事件交来；它不能进正文、
 * 更不能让 ok=true。用假 PartnerAgentPort 钉住：ok=false、error 是分类短句、
 * text 不含该短句、errorCode 带分类。不跑模型、不碰仓库 .data。
 */

const root = mkdtempSync(join(tmpdir(), "lifediary-partner-turn-unanswered-"));
process.env.PARTNERS_DB_PATH = join(root, "partners.sqlite");
process.env.PARTNER_HOMES_ROOT = join(root, "partner-homes");
process.env.PARTNER_CWD_WORKSPACE = "false";
process.env.MEMORY_ENABLED = "false";
process.env.COMPANIONS_ENABLED = "true";
process.env.LLM_PROVIDER = "faux";

const { partnersStore } = await import("./partner-rows.ts");
const { setPartnerAgentPort } = await import("./partner-agent-port.ts");
const { runPartnerTurn } = await import("./partner-runtime.ts");

const store = partnersStore();
const partner = store.create("失败判定执事");

const conversation = {
	configure: async () => undefined,
	agent: async () => ({ model: null, cwd: "" }),
};

setPartnerAgentPort({
	async *chatStream(input: {
		onSettled?: (record: unknown) => void;
	}) {
		input.onSettled?.({
			status: "unanswered",
			reason: "model_error",
			detail: "fetch failed: ECONNREFUSED",
		});
		yield {
			type: "unanswered",
			message: "连不上上游服务，检查网络或供应商地址。",
			code: "network",
		};
	},
	async openOrCreateChat(externalId: string) {
		return { conversation, externalId, internalId: 77 };
	},
	async stopChat() {},
	async configureTaskChat() {},
	async sayInConversation() {
		return true;
	},
	sessionCwd() {
		return root;
	},
	async conversationIsBusy() {
		return false;
	},
	memoryEngine: null,
	lifediaryExt() {
		return null;
	},
} as never);

after(() => {
	try {
		store.close();
	} catch {
		/* 已关 */
	}
	rmSync(root, { recursive: true, force: true });
});

test("runPartnerTurn：unanswered → ok=false、error 是分类短句、text 不含该短句", async () => {
	const result = await runPartnerTurn(partner.id, "到点跑一轮", {
		authority: "autonomous",
		sessionMode: "persistent",
		quiet: false,
	});
	assert.equal(result.ok, false);
	assert.equal(result.error, "连不上上游服务，检查网络或供应商地址。");
	assert.equal(result.errorCode, "network");
	assert.equal(result.text, "", "错误短句不能进模型正文");
	assert.ok(!result.text.includes("连不上上游服务"), "text 不含错误短句");
	assert.equal(result.quiet, undefined, "失败轮不参与安静契约");
});
