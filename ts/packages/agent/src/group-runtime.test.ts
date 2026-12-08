import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { Conversation } from "@earendil-works/pi-durable";
import type { PartnerAgentPort, PartnerChatStreamInput } from "./partner-agent-port.ts";
import { setPartnerAgentPort } from "./partner-agent-port.ts";
import { startGroupRound } from "./group-runtime.ts";
import { partnersStore } from "./partner-rows.ts";

/**
 * 群附件 fan-out（2026-12-07 群聊头像与附件方案 §2.2.4）：
 * 本轮用户消息的图片作为 image parts、文件作为路径清单；同一成员本轮只带一次图；
 * 历史附件只给名字摘要，不给路径。
 */

const root = mkdtempSync(join(tmpdir(), "lifediary-group-runtime-"));
process.env.PARTNERS_DB_PATH = join(root, "partners.sqlite");
process.env.PARTNER_HOMES_ROOT = join(root, "homes");
process.env.AGENT_FLAGS_PATH = join(root, "agent-flags.json");

after(() => {
	try {
		partnersStore().close();
	} catch {
		/* 没建过就没什么可关的 */
	}
	rmSync(root, { recursive: true, force: true });
});

const PNG_1X1 =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const CURRENT_FILE = "D:\\docs\\本轮.pdf";
const HISTORY_FILE = "D:\\old\\旧.pdf";

interface Captured {
	partnerId: string;
	text: string;
	parts?: PartnerChatStreamInput["parts"];
}

function fakeConversation(externalId: string): Conversation {
	const partnerId = /^partner-(.+)-group-(.+)$/.exec(externalId)?.[1] ?? externalId;
	return {
		__partnerId: partnerId,
		async configure() {},
	} as unknown as Conversation;
}

test("fan-out：本轮图片进 parts、文件给路径、同一成员接力不重复发图、历史附件只给名字", async () => {
	const store = partnersStore();
	const first = store.create("阅读助手");
	const second = store.create("记账助手");
	const group = store.createGroup({
		name: "书房小事",
		memberIds: [first.id, second.id],
		responderKind: "member",
		responderPartnerId: first.id,
	});

	// 上一轮的历史附件：窗口里只应出现名字摘要，不应出现路径
	store.appendGroupMessage({
		groupId: group.id,
		kind: "message",
		authorKind: "user",
		authorId: null,
		authorName: "主人",
		content: "",
		attachments: [{ type: "file", path: HISTORY_FILE, name: "旧.pdf" }],
		roundId: "old-round",
	});

	const captured: Captured[] = [];
	setPartnerAgentPort({
		async *chatStream(input: PartnerChatStreamInput) {
			const partnerId = (input.conversation as unknown as { __partnerId: string }).__partnerId;
			captured.push({ partnerId, text: input.text, parts: input.parts });
			const reply =
				partnerId === first.id
					? `@${second.name} 你接着说`
					: `@${first.name} 补充一句`;
			yield { type: "delta", text: reply };
		},
		async openOrCreateChat(externalId: string) {
			return {
				conversation: fakeConversation(externalId),
				externalId,
				internalId: 1,
			};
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
	} as unknown as PartnerAgentPort);

	const { channel } = startGroupRound(group, {
		text: `@${first.name} 看看这个`,
		attachments: [
			{ type: "image", mimeType: "image/png", data: PNG_1X1 },
			{ type: "file", path: CURRENT_FILE, name: "本轮.pdf" },
		],
	});
	for await (const event of channel.subscribe()) {
		if (event.type === "done") break;
	}

	assert.equal(captured.length, 3, "A 首轮 → B 接力 → A 二次发言");

	const aFirst = captured[0]!;
	assert.ok(aFirst.parts, "A 首轮应带 image parts");
	assert.equal(aFirst.parts?.[0]?.type, "text");
	assert.equal(aFirst.parts?.[1]?.type, "image");
	assert.match(aFirst.text, /# 本条附件/);
	assert.ok(aFirst.text.includes(JSON.stringify(CURRENT_FILE)), "本轮文件给路径（清单 JSON 转义后）");
	assert.match(aFirst.text, /\[图片 1 张\]/);
	assert.ok(aFirst.text.includes(JSON.stringify(HISTORY_FILE)) === false, "历史附件不给路径");
	assert.match(aFirst.text, /\[附件：旧\.pdf\]/, "历史附件只给名字摘要");
	assert.match(aFirst.text, /随本条输入附带的图片来自主人刚发的这条消息/);

	const bFirst = captured[1]!;
	assert.ok(bFirst.parts?.some((part) => part.type === "image"), "不同成员各自收到本轮图片");

	const aSecond = captured[2]!;
	assert.equal(aSecond.parts, undefined, "同一成员本轮第二次发言不重复发图");
	assert.ok(
		aSecond.text.includes(JSON.stringify(CURRENT_FILE)),
		"本轮文件路径仍可拿到（不依赖增量窗口）",
	);
	assert.ok(aSecond.text.includes(JSON.stringify(HISTORY_FILE)) === false);
});
