/**
 * 探针：验证 pi-durable 1.4.0 的 whenBusy=steer 与多段生成的流式形状。
 * 只回答三件事：
 *   1. 忙时 submit(whenBusy:'steer') 会不会插进当前 run（而不是排到下一轮）
 *   2. 工具轮之后，pi.live.generation.message 是不是从空开始（新段）
 *   3. 插话之后模型看到的消息序列里有没有这句话
 */
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import {
	createRegistry, defineExtension, defineTool, Harness, LiveDoc, type LiveState,
} from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { probeTempDir } from "../probe-temp.ts";

const DB = join(probeTempDir("steer"), "probe-steer.sqlite");
const CTX = BACKGROUND_CONTEXT;
rmSync(DB, { force: true });

const faux = fauxProvider({ models: [{ id: "probe" }], tokensPerSecond: 200 });
const models = createModels();
models.setProvider(faux.provider);
const ref = { provider: faux.getModel().provider, modelId: faux.getModel().id };

let sawSecond = "";
const echo = defineTool({
	name: "echo",
	description: "慢工具",
	parameters: Type.Object({ text: Type.String() }),
	execute: async (args) => {
		await sleep(400);
		return { output: [{ type: "text", text: `echo:${args.text}` }] };
	},
});

faux.setResponses([
	// 第一段：先说话，再调工具（模拟"工具调用前的正文"）
	fauxAssistantMessage(
		[
			{ type: "text", text: "先看一眼。" },
			fauxToolCall("echo", { text: "x" }),
		] as never,
		{ stopReason: "toolUse" },
	),
	// 第二段：工具轮之后继续说话
	fauxAssistantMessage("第二段正文。"),
]);

const registry = createRegistry();
registry.install(CodingToolsLike());
function CodingToolsLike() {
	return defineExtension({ name: "probe", tools: [echo] });
}

const storage = await openNodeSqliteStorage(DB);
const harness = await Harness.open(storage, {
	models,
	registry,
	env: () => new NodeExecutionEnv({ cwd: process.cwd() }),
}, CTX);
harness.resume();

const conversation = await harness.createConversation(
	{ ownership: { kind: "ownerless" }, agent: { model: ref } },
	CTX,
);

const watch = await conversation.watch(CTX);
const segments: string[] = [];
let last = "";
// pi 1.8（chord 1.5 起）：listener 收 WatchCall，取 call.value；failed 是可恢复失败，跳过。
watch.start(async (call) => {
	if (call.kind !== "value") return;
	const value = call.value;
	const live = value.docs["pi.live"] as LiveState | undefined;
	sawSecond = live?.generation?.message
		? (live.generation.message as { content?: Array<{ type?: string; text?: string }> }).content
				?.filter((b) => b.type === "text")
				.map((b) => b.text ?? "")
				.join("") ?? ""
		: "";
	if (sawSecond !== last) {
		segments.push(sawSecond);
		last = sawSecond;
	}
});

const first = await conversation.submit({ type: "input", content: "开始" }, CTX);
// 等工具真的在跑（run 还在），再插话
await sleep(120);
const liveBefore = await harness.snapshot(LiveDoc, conversation.id, CTX);
console.log("busy before steer:", Boolean(liveBefore?.run));
const second = await conversation.submit(
	{ type: "input", content: "顺便把 Y 也改了", whenBusy: "steer" },
	CTX,
);
console.log("steer submit status:", await second.status(CTX));

const record = await first.wait(CTX);
console.log("first settle:", record.status);

const view = await conversation.context(CTX);
console.log("--- model messages ---");
for (const message of view.messages) {
	const text = typeof message.content === "string"
		? message.content
		: (message.content as Array<{ type?: string; text?: string }>)
				.map((b) => b.text ?? `[${b.type}]`)
				.join(" | ");
	console.log(`  ${message.role}: ${text.slice(0, 80)}`);
}
console.log("--- observed partial segments ---");
segments.forEach((text, index) => console.log(`  #${index}: ${JSON.stringify(text)}`));
await watch.stop();
await harness.close?.(CTX);
rmSync(DB, { force: true });
