/**
 * 2026-11-30 取消自主轮第二套规则：`forceAsk` / `AUTONOMY_NO_ESCALATION_TOOLS` /
 * `autonomyEscalationBlockReason` / `autonomyNoEscalationEnabled` 的测试已随实现删除。
 *
 * 本文件保留一个最小守卫：`AUTONOMY_RISK_TOOLS` 表还在，但只剩"无人值守时先跳过"
 * 一个用途（`unattended.ts`）；审批不再有自主轮专属分支。
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { AUTONOMY_RISK_TOOLS } from "./autonomy-risk.ts";

test("自主轮第二套规则已删除，只留无人值守用的高危工具表", () => {
	assert.equal(AUTONOMY_RISK_TOOLS.bash, "write");
	assert.equal(AUTONOMY_RISK_TOOLS.delegate, "new_task");
});
