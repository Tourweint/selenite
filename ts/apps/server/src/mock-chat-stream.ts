import type { Context } from "hono";
import { streamSSE } from "hono/streaming";
import type { ChatEvent } from "@lifediary/shared";

/**
 * 未配置 key 时的回显流：证明 SSE 通路、首字节时机、中止行为都正常。
 * mock **不建会话、不写库**，所以也没有事件可落——seq 方案下同样直发不带 seq
 * （接口文档 §2.1"未配置模型"口径：这条流从来不是重放通道）。
 */
export function streamMock(c: Context, last: string) {
  const conversationId = crypto.randomUUID();
  // 回复里带代码块 + 表格：界面渲染（高亮/复制按钮/markdown/表格）在无 key 环境也有得验
  const codeExample = [
    "",
    "顺便验证代码块的渲染与复制：",
    "",
    "```js",
    "const greeting = \"你好\"; // 注释也会上色",
    "function hi(name) {",
    "  return `${greeting}，${name}！`;",
    "}",
    "```",
    "",
    "顺便验证表格渲染（批次二）：",
    "",
    "| 能力 | 状态 |",
    "| --- | --- |",
    "| 代码块 | 上色 + 复制 |",
    "| 表格 | 你正在看 |",
    "",
  ].join("\n");
  const reply =
    `（mock 模式，未配置 LLM_API_KEY）链路已通。你说的是：「${last}」。` +
    `配置 LLM_API_KEY 后这里会换成真实模型输出。${codeExample}`;

  return streamSSE(c, async (stream) => {
    const id = crypto.randomUUID();
    await stream.writeSSE({
      data: JSON.stringify({ type: "start", id, conversationId } satisfies ChatEvent),
    });
    // 思考事件也走一遍（2026-11-04 批次一）：mock 的职责是让链路可验，
    // 客户端的 thinking 折叠卡没有这段就没法在无 key 环境里测。
    const thinkingText = "（mock）这是一段思考过程的示例文本：先理解问题，再组织回答。";
    await stream
      .writeSSE({ data: JSON.stringify({ type: "thinking", text: thinkingText } satisfies ChatEvent) })
      .catch(() => undefined);
    for (const char of reply) {
      if (stream.aborted) return;
      await stream.writeSSE({ data: JSON.stringify({ type: "delta", text: char } satisfies ChatEvent) });
      await new Promise((resolve) => setTimeout(resolve, 18));
    }
    await stream
      .writeSSE({
        data: JSON.stringify({
          type: "done",
          id,
          finishReason: "stop",
          // 数字仅供链路验证，不代表真实计费
          usage: { input: 12, output: Math.max(1, Math.round(reply.length / 2)), cacheRead: 0 },
        } satisfies ChatEvent),
      })
      .catch(() => undefined);
  });
}
