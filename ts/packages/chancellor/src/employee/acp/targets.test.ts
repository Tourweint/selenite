import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { test } from "node:test";
import {
  acpTargetFor,
  acpTargetKinds,
  isAcpTargetKind,
  resolveAcpLaunch,
} from "./targets.ts";

test("目标表：六档启动参数与关闭方式", () => {
  assert.deepEqual([...acpTargetKinds()], [
    "opencode",
    "codebuddy",
    "qoder-cn",
    "qwen",
    "kimi",
    "minimax",
  ]);
  assert.equal(isAcpTargetKind("opencode"), true);
  assert.equal(isAcpTargetKind("qwen"), true);
  assert.equal(isAcpTargetKind("kimi"), true);
  assert.equal(isAcpTargetKind("minimax"), true);
  assert.equal(isAcpTargetKind("doubao"), false);

  const opencode = acpTargetFor("opencode");
  assert.ok(opencode);
  assert.equal(opencode.supportsClose, true);
  assert.equal(opencode.killProcessTreeOnClose, false);

  const codebuddy = acpTargetFor("codebuddy");
  assert.ok(codebuddy);
  assert.equal(codebuddy.supportsClose, false);
  assert.equal(codebuddy.killProcessTreeOnClose, true, "CodeBuddy 无 close / EOF，必须杀树");

  const qoder = acpTargetFor("qoder-cn");
  assert.ok(qoder);
  assert.equal(qoder.supportsClose, true);
  assert.equal(qoder.killProcessTreeOnClose, false);

  const qwen = acpTargetFor("qwen");
  assert.ok(qwen);
  assert.equal(qwen.supportsClose, false, "Qwen session/close 返回 -32601");
  assert.equal(qwen.killProcessTreeOnClose, true, "Qwen 无 close / EOF，必须杀树");
  assert.equal(qwen.supportsLoad, true);

  const kimi = acpTargetFor("kimi");
  assert.ok(kimi);
  assert.equal(kimi.supportsClose, true);
  assert.equal(kimi.killProcessTreeOnClose, false);
  assert.equal(kimi.supportsLoad, true);

  const minimax = acpTargetFor("minimax");
  assert.ok(minimax);
  assert.equal(minimax.supportsClose, true);
  assert.equal(minimax.killProcessTreeOnClose, false);
  assert.equal(minimax.supportsLoad, true);
});

test("启动参数：opencode=kimi=minimax=acp，codebuddy/qoder-cn/qwen=--acp；未知档返回 null", () => {
  const opencode = resolveAcpLaunch("opencode", { bin: "opencode", env: {} });
  assert.ok(opencode);
  assert.deepEqual(opencode.args, ["acp"]);

  const codebuddy = resolveAcpLaunch("codebuddy", { bin: "codebuddy", env: {} });
  assert.ok(codebuddy);
  assert.deepEqual(codebuddy.args, ["--acp"]);

  const qoder = resolveAcpLaunch("qoder-cn", { bin: "qoderclicn", env: {} });
  assert.ok(qoder);
  assert.deepEqual(qoder.args, ["--acp"]);

  const qwen = resolveAcpLaunch("qwen", { bin: "qwen", env: {} });
  assert.ok(qwen);
  assert.deepEqual(qwen.args, ["--acp"]);

  const kimi = resolveAcpLaunch("kimi", { bin: "kimi", env: {} });
  assert.ok(kimi);
  assert.deepEqual(kimi.args, ["acp"]);

  const minimax = resolveAcpLaunch("minimax", { bin: "mcode", env: {} });
  assert.ok(minimax);
  assert.deepEqual(minimax.args, ["acp"]);

  assert.equal(resolveAcpLaunch("doubao", { env: {} }), null);
  assert.equal(resolveAcpLaunch("qoder-intl", { env: {} }), null);
});

test("CodeBuddy 启动 env 清掉宿主的 CODEBUDDY_* / WORKBUDDY_*", () => {
  const launch = resolveAcpLaunch("codebuddy", {
    bin: "codebuddy",
    env: {
      PATH: "",
      CODEBUDDY_SESSION_ID: "host-session",
      WORKBUDDY_APP_VERSION: "1.0.0",
      KEEP_ME: "yes",
    },
  });
  assert.ok(launch);
  assert.equal(launch.env.CODEBBUDDY_SESSION_ID, undefined);
  assert.equal(launch.env.WORKBUDDY_APP_VERSION, undefined);
  assert.equal(launch.env.KEEP_ME, "yes");
});

/** 造一份假安装目录，返回 bin 路径；测试不依赖真机有没有装这些 CLI。 */
function fakeRoot(name: string): string {
  return mkdtempSync(join(tmpdir(), `chancellor-acp-${name}-`));
}

function touch(file: string): void {
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, "");
}

test("Qwen shim 解回 qwen-code 自带 node + lib/cli-entry.js，不 spawn .cmd", () => {
  const root = fakeRoot("qwen");
  const shim = join(root, "bin", "qwen.cmd");
  touch(shim);
  const node = join(root, "qwen-code", "node", "node.exe");
  const entry = join(root, "qwen-code", "lib", "cli-entry.js");
  touch(node);
  touch(entry);

  const launch = resolveAcpLaunch("qwen", { bin: shim, env: {} });
  assert.ok(launch);
  assert.equal(launch.command, node);
  assert.deepEqual(launch.args, [entry, "--acp"]);
  assert.ok(!launch.command.toLowerCase().endsWith(".cmd"));
});

test("MiniMax shim 按 current 版本找 @minimax-ai/code/cli.js，用宿主 node 起", () => {
  const root = fakeRoot("minimax");
  const shim = join(root, "mcode.cmd");
  touch(shim);
  writeFileSync(join(root, "current"), "0.8.5\n");
  const entry = join(
    root,
    "releases",
    "0.8.5",
    "node_modules",
    "@minimax-ai",
    "code",
    "cli.js",
  );
  touch(entry);

  const launch = resolveAcpLaunch("minimax", { bin: shim, env: {} });
  assert.ok(launch);
  assert.equal(launch.command, process.execPath);
  assert.deepEqual(launch.args, [entry, "acp"]);
});

test("Qwen / MiniMax shim 结构不成对时拒绝 spawn .cmd（交给通用解析报清楚）", () => {
  const qwenRoot = fakeRoot("qwen-broken");
  const qwenShim = join(qwenRoot, "bin", "qwen.cmd");
  touch(qwenShim);
  assert.throws(
    () => resolveAcpLaunch("qwen", { bin: qwenShim, env: {} }),
    /无法从 .*qwen\.cmd 解出 Qwen/,
  );

  const miniRoot = fakeRoot("minimax-broken");
  const miniShim = join(miniRoot, "mcode.cmd");
  touch(miniShim);
  writeFileSync(join(miniRoot, "current"), "9.9.9\n");
  assert.throws(
    () => resolveAcpLaunch("minimax", { bin: miniShim, env: {} }),
    /无法从 .*mcode\.cmd 解出 MiniMax/,
  );
});
