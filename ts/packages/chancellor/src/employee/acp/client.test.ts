import assert from "node:assert/strict";
import { test } from "node:test";
import {
  AcpClient,
  errorFromMeta,
  promptErrorOf,
  selectPermissionOption,
  type AcpPermissionRequest,
  type AcpSessionUpdate,
} from "./client.ts";
import type { AcpLaunchSpec } from "./targets.ts";
import { FakeAcp, waitFor } from "./test-support.ts";

const LAUNCH: AcpLaunchSpec = {
  kind: "opencode",
  label: "OpenCode",
  supportsClose: true,
  supportsLoad: true,
  killProcessTreeOnClose: false,
  supportsCancel: true,
  command: "opencode",
  args: ["acp"],
  env: {},
};

const PERMISSION_PARAMS = {
  sessionId: "sess-1",
  toolCall: {
    toolCallId: "call-1",
    name: "write",
    title: "hello.txt",
    kind: "edit",
    rawInput: { path: "C:\\work\\hello.txt", content: "ok\n" },
  },
  options: [
    { optionId: "once", kind: "allow_once", name: "Allow once" },
    { optionId: "always", kind: "allow_always", name: "Always allow" },
    { optionId: "reject", kind: "reject_once", name: "Reject" },
  ],
};

test("握手参数：protocolVersion=1，fs/terminal 都不声明，然后 session/new + prompt", async () => {
  const fake = new FakeAcp({ sessionId: "sess-handshake" });
  const client = new AcpClient({
    launch: LAUNCH,
    cwd: "C:\\work",
    spawn: fake.spawn,
    killTree: () => {},
  });
  client.start();

  const initialized = await client.initialize();
  assert.equal(initialized.protocolVersion, 1);
  const initRequest = fake.requestsOf("initialize")[0];
  assert.ok(initRequest);
  assert.deepEqual(initRequest.params, {
    protocolVersion: 1,
    clientCapabilities: {
      fs: { readTextFile: false, writeTextFile: false },
      terminal: false,
    },
    clientInfo: { name: "lifediary-chancellor", version: "0.1.0" },
  });

  const session = await client.newSession("C:\\work");
  assert.equal(session.sessionId, "sess-handshake");
  const newRequest = fake.requestsOf("session/new")[0];
  assert.ok(newRequest);
  assert.deepEqual(newRequest.params, { cwd: "C:\\work", mcpServers: [] });

  const prompt = await client.prompt("写一个探针文件");
  assert.equal(prompt.stopReason, "end_turn");
  const promptRequest = fake.requestsOf("session/prompt")[0];
  assert.ok(promptRequest);
  assert.deepEqual(promptRequest.params, {
    sessionId: "sess-handshake",
    prompt: [{ type: "text", text: "写一个探针文件" }],
  });
});

test("session/update 通知按 sessionId + update 分发", async () => {
  const fake = new FakeAcp();
  const updates: AcpSessionUpdate[] = [];
  const client = new AcpClient({
    launch: LAUNCH,
    cwd: "C:\\work",
    spawn: fake.spawn,
    killTree: () => {},
    onUpdate: (update) => updates.push(update),
  });
  client.start();
  await client.initialize();
  await client.newSession("C:\\work");

  fake.update("sess-1", {
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: "hi" },
  });
  assert.equal(updates.length, 1);
  assert.equal(updates[0]?.sessionId, "sess-1");
  assert.equal(updates[0]?.update.sessionUpdate, "agent_message_chunk");
});

test("permission：server→client 原 id 回复（id=0），按 kind 选 optionId", async () => {
  const fake = new FakeAcp({ autoPrompt: false });
  const requests: AcpPermissionRequest[] = [];
  const client = new AcpClient({
    launch: LAUNCH,
    cwd: "C:\\work",
    spawn: fake.spawn,
    killTree: () => {},
    onPermission: (request) => {
      requests.push(request);
      return true;
    },
  });
  client.start();
  await client.initialize();
  await client.newSession("C:\\work");

  const promptPromise = client.prompt("写文件");
  const promptRequest = fake.requestsOf("session/prompt")[0];
  assert.ok(promptRequest);

  fake.requestFromServer(0, "session/request_permission", PERMISSION_PARAMS);
  await waitFor(() => fake.responsesTo(0).length === 1, "permission 回复");
  assert.equal(requests.length, 1);
  assert.deepEqual(fake.responsesTo(0)[0]?.result, {
    outcome: { outcome: "selected", optionId: "once" },
  });

  fake.respond(promptRequest.id!, { stopReason: "end_turn" });
  const prompt = await promptPromise;
  assert.equal(prompt.stopReason, "end_turn");
});

test("permission：拒绝选 reject_once；拿不到选项回 cancelled", async () => {
  const denyFake = new FakeAcp({ autoPrompt: false });
  const denyClient = new AcpClient({
    launch: LAUNCH,
    cwd: "C:\\work",
    spawn: denyFake.spawn,
    killTree: () => {},
    onPermission: () => false,
  });
  denyClient.start();
  await denyClient.initialize();
  await denyClient.newSession("C:\\work");
  const denyPrompt = denyClient.prompt("写文件");
  denyFake.requestFromServer(7, "session/request_permission", PERMISSION_PARAMS);
  await waitFor(() => denyFake.responsesTo(7).length === 1, "拒绝回复");
  assert.deepEqual(denyFake.responsesTo(7)[0]?.result, {
    outcome: { outcome: "selected", optionId: "reject" },
  });
  denyFake.respond(denyFake.requestsOf("session/prompt")[0]!.id!, {
    stopReason: "end_turn",
  });
  await denyPrompt;

  // 只有 allow_always、没有 allow_once 时允许仍要能落地；完全没有 allow 选项 = cancelled。
  assert.equal(
    selectPermissionOption(
      [{ optionId: "always", kind: "allow_always", name: "Always allow" }],
      true,
    ),
    "always",
  );
  assert.equal(
    selectPermissionOption(
      [{ optionId: "reject", kind: "reject_once", name: "Reject" }],
      true,
    ),
    null,
  );
});

test("cancel：发 session/cancel 通知（无 id）", async () => {
  const fake = new FakeAcp({ autoPrompt: false });
  const client = new AcpClient({
    launch: LAUNCH,
    cwd: "C:\\work",
    spawn: fake.spawn,
    killTree: () => {},
  });
  client.start();
  await client.initialize();
  await client.newSession("C:\\work");

  client.cancel();
  const cancels = fake.notificationsOf("session/cancel");
  assert.equal(cancels.length, 1);
  assert.deepEqual(cancels[0]?.params, { sessionId: "sess-1" });
});

test("进程提前退出：pending 立即 reject，不留下挂起的 prompt", async () => {
  const fake = new FakeAcp({ autoPrompt: false });
  const client = new AcpClient({
    launch: LAUNCH,
    cwd: "C:\\work",
    spawn: fake.spawn,
    killTree: () => {},
  });
  client.start();
  await client.initialize();
  await client.newSession("C:\\work");

  const promptPromise = client.prompt("写文件");
  fake.child.emitClose(1, null);
  await assert.rejects(promptPromise, /ACP 进程已退出/);
  assert.equal(client.exitCode, 1);
});

test("promptErrorOf：refusal 不是 RPC error，_meta 里的 error 要挖出来", () => {
  assert.equal(
    promptErrorOf({
      stopReason: "refusal",
      meta: { "opencode/error": { message: "quota exceeded" } },
      usage: null,
      raw: {},
    }),
    "quota exceeded",
  );
  assert.equal(
    promptErrorOf({ stopReason: "refusal", meta: {}, usage: null, raw: {} }),
    "模型拒绝执行（stopReason=refusal）",
  );
  assert.equal(
    promptErrorOf({ stopReason: "end_turn", meta: { requestId: "abc" }, usage: null, raw: {} }),
    null,
  );
  assert.equal(errorFromMeta({ nested: { error: "boom" } }), "boom");
});

test("shutdown：支持 close 的先 session/close 再 EOF；CodeBuddy 直接杀树", async () => {
  const opencode = new FakeAcp();
  const opencodeClient = new AcpClient({
    launch: LAUNCH,
    cwd: "C:\\work",
    spawn: opencode.spawn,
    killTree: () => {},
    exitGraceMs: 10,
  });
  opencodeClient.start();
  await opencodeClient.initialize();
  await opencodeClient.newSession("C:\\work");
  const shutdown = opencodeClient.shutdown(10);
  await waitFor(() => opencode.requestsOf("session/close").length === 1, "close 请求");
  // 让 shutdown 从 close 的 await 里恢复，走到 stdin.end 之后再模拟进程退出。
  await new Promise<void>((resolve) => setImmediate(resolve));
  opencode.child.emitClose(0, null);
  await shutdown;
  assert.equal(opencode.child.stdin.ended, true, "close 之后要关 stdin");

  const codebuddy = new FakeAcp();
  let killed = 0;
  const codebuddyClient = new AcpClient({
    launch: { ...LAUNCH, kind: "codebuddy", killProcessTreeOnClose: true, supportsClose: false },
    cwd: "C:\\work",
    spawn: codebuddy.spawn,
    killTree: () => {
      killed += 1;
    },
    exitGraceMs: 10,
  });
  codebuddyClient.start();
  await codebuddyClient.initialize();
  await codebuddyClient.newSession("C:\\work");
  await codebuddyClient.shutdown(10);
  assert.equal(codebuddy.requestsOf("session/close").length, 0, "CodeBuddy 不该发 close");
  assert.equal(killed, 1, "CodeBuddy 必须杀进程树");
});
