import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DEFAULT_MAX_FRAME_BYTES,
  encodeFrame,
  makeErrorResponse,
  NdjsonDecoder,
  parseFrame,
} from "./protocol.ts";

test("NDJSON 解码：半行跨 chunk 缓冲，拼起来才交出去", () => {
  const lines: string[] = [];
  const decoder = new NdjsonDecoder({ onLine: (line) => lines.push(line) });
  decoder.push('{"jsonrpc":"2.0","id":1,"result":');
  assert.deepEqual(lines, [], "半行不许提前交");
  decoder.push("{}}\n");
  assert.deepEqual(lines, ['{"jsonrpc":"2.0","id":1,"result":{}}']);
});

test("NDJSON 解码：一个 chunk 多帧 + CRLF", () => {
  const lines: string[] = [];
  const decoder = new NdjsonDecoder({ onLine: (line) => lines.push(line) });
  decoder.push('{"id":1}\r\n{"id":2}\n\n{"id":3}\n');
  assert.deepEqual(lines, ['{"id":1}', '{"id":2}', "", '{"id":3}']);
});

test("NDJSON 解码：进程退出时最后一段无换行帧也要交", () => {
  const lines: string[] = [];
  const decoder = new NdjsonDecoder({ onLine: (line) => lines.push(line) });
  decoder.push('{"id":9}');
  decoder.end();
  assert.deepEqual(lines, ['{"id":9}']);
});

test("帧解析：请求 / 通知 / 响应；id=0 不许当真值丢掉", () => {
  const request = parseFrame(
    '{"jsonrpc":"2.0","id":0,"method":"session/request_permission","params":{"sessionId":"s"}}',
  );
  assert.equal(request.ok, true);
  assert.ok(request.ok && request.message.kind === "request");
  assert.equal(request.ok && request.message.kind === "request" ? request.message.id : null, 0);

  const notification = parseFrame(
    '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s"}}',
  );
  assert.ok(notification.ok && notification.message.kind === "notification");

  const response = parseFrame('{"jsonrpc":"2.0","id":3,"result":{"stopReason":"end_turn"}}');
  assert.ok(response.ok && response.message.kind === "response");
  assert.equal(
    response.ok && response.message.kind === "response" ? String(response.message.id) : "",
    "3",
  );
});

test("帧解析：坏 JSON / 非对象 / 缺 method 与 id 都返回错误而不是抛", () => {
  for (const line of ['{"jsonrpc":', "[]", "123", '"text"', '{"foo":"bar"}']) {
    const result = parseFrame(line);
    assert.equal(result.ok, false, `${line} 应是错误帧`);
    if (!result.ok) assert.ok(result.error.length > 0);
  }
});

test("帧解析：错误响应保留 code/message", () => {
  const result = parseFrame(
    '{"jsonrpc":"2.0","id":2,"error":{"code":-32603,"message":"Session already has an active ACP prompt"}}',
  );
  assert.ok(result.ok && result.message.kind === "response");
  if (result.ok && result.message.kind === "response") {
    assert.deepEqual(result.message.error, {
      code: -32603,
      message: "Session already has an active ACP prompt",
    });
  }
});

test("超长行：完整超长帧与跨 chunk 超长帧都丢弃，并能重新同步", () => {
  const overflows: number[] = [];
  const lines: string[] = [];
  const decoder = new NdjsonDecoder({
    maxLineBytes: 32,
    onLine: (line) => lines.push(line),
    onOverflow: (bytes) => overflows.push(bytes),
  });

  // 一个 chunk 里就是完整超长帧 + 正常帧。
  decoder.push(`${"x".repeat(100)}\n{"id":1}\n`);
  assert.deepEqual(lines, ['{"id":1}'], "正常帧不许被超长帧连坐");
  assert.equal(overflows.length, 1);

  // 超长帧跨 chunk：前半段触发丢弃，后半段到换行前都丢掉，换行后的正常帧恢复。
  decoder.push("y".repeat(40));
  decoder.push("z".repeat(40));
  decoder.push(`\n{"id":2}\n`);
  assert.deepEqual(lines, ['{"id":1}', '{"id":2}']);
  assert.equal(overflows.length, 2);
});

test("编码：一帧一行，JSON 里的换行被转义", () => {
  const line = encodeFrame({
    jsonrpc: "2.0",
    id: 1,
    method: "session/prompt",
    params: { text: "第一行\n第二行" },
  });
  assert.ok(line.endsWith("\n"));
  assert.equal(line.trimEnd().split("\n").length, 1, "编码结果必须只有一行");
  const parsed = parseFrame(line.trimEnd());
  assert.ok(parsed.ok && parsed.message.kind === "request");
});

test("错误帧构造：id 原样保留（含 0 / null）", () => {
  assert.deepEqual(makeErrorResponse(0, -32601, "nope"), {
    jsonrpc: "2.0",
    id: 0,
    error: { code: -32601, message: "nope" },
  });
  assert.equal(makeErrorResponse(null, -32700, "parse").id, null);
  assert.ok(DEFAULT_MAX_FRAME_BYTES >= 1024 * 1024);
});
