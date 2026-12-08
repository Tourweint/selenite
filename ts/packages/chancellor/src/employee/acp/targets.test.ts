import assert from "node:assert/strict";
import { test } from "node:test";
import {
  acpTargetFor,
  acpTargetKinds,
  isAcpTargetKind,
  resolveAcpLaunch,
} from "./targets.ts";

test("目标表：三档启动参数与关闭方式", () => {
  assert.deepEqual([...acpTargetKinds()], ["opencode", "codebuddy", "qoder-cn"]);
  assert.equal(isAcpTargetKind("opencode"), true);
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
});

test("启动参数：opencode=acp，codebuddy/qoder-cn=--acp；未知档返回 null", () => {
  const opencode = resolveAcpLaunch("opencode", { bin: "opencode", env: {} });
  assert.ok(opencode);
  assert.deepEqual(opencode.args, ["acp"]);

  const codebuddy = resolveAcpLaunch("codebuddy", { bin: "codebuddy", env: {} });
  assert.ok(codebuddy);
  assert.deepEqual(codebuddy.args, ["--acp"]);

  const qoder = resolveAcpLaunch("qoder-cn", { bin: "qoderclicn", env: {} });
  assert.ok(qoder);
  assert.deepEqual(qoder.args, ["--acp"]);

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
