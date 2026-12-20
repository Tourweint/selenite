import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  milestoneActionsFor,
  milestoneChangeLabel,
  milestoneEntryVisible,
  milestoneErrorText,
  milestoneGoalStaleText,
  milestoneLinkLabel,
  milestoneLinkView,
  milestoneListView,
  milestoneSectionVisible,
  milestoneStatusLabel,
} from "../web/milestone-view.js";

const HERE = dirname(fileURLToPath(import.meta.url));

const M1 = {
  milestoneId: "11111111-1111-4111-8111-111111111111",
  partnerId: "chief",
  title: "里程碑一",
  description: "说明",
  status: "active",
  sortOrder: 20,
  projectId: null,
  goalStale: true,
  checks: [{ kind: "assert", key: "pkg", op: "path_exists", path: "package.json" }],
  linkedTickets: [
    { linkId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", ticketId: "P-1", groupId: "G-1", role: "root", linkSource: "manual", available: true, createdAt: 1 },
    { linkId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", ticketId: "S-9", groupId: null, role: "member", linkSource: "manual", available: false, createdAt: 2 },
  ],
  createdAt: 100,
  updatedAt: 200,
  completedAt: null,
};
const M2 = {
  ...M1,
  milestoneId: "22222222-2222-4222-8222-222222222222",
  title: "里程碑二",
  status: "planned",
  sortOrder: 10,
  goalStale: false,
  checks: [],
  linkedTickets: [],
};

test("状态文案与显式动作判定：archived 无动作", () => {
  assert.equal(milestoneStatusLabel("planned"), "计划中");
  assert.equal(milestoneStatusLabel("active"), "推进中");
  assert.equal(milestoneStatusLabel("paused"), "已暂停");
  assert.equal(milestoneStatusLabel("done"), "已完成");
  assert.equal(milestoneStatusLabel("archived"), "已归档");
  assert.deepEqual(
    milestoneActionsFor({ status: "planned" }).map((item) => item.action),
    ["activate", "pause", "complete", "archive"],
  );
  assert.deepEqual(
    milestoneActionsFor({ status: "done" }).map((item) => item.action),
    ["reopen", "archive"],
  );
  assert.deepEqual(milestoneActionsFor({ status: "archived" }), []);
});

test("列表投影按 (sortOrder, createdAt, id) 升序；带上 stale 提示 / 检查数 / 关联展示", () => {
  const view = milestoneListView([M1, M2]);
  assert.deepEqual(
    view.map((item) => item.milestoneId),
    [M2.milestoneId, M1.milestoneId],
  );
  const first = view[1];
  assert.equal(first.statusLabel, "推进中");
  assert.equal(first.goalStale, true);
  assert.equal(first.staleNote, "目标已变更，请确认这些里程碑是否仍沿用");
  assert.equal(first.checkCount, 1);
  assert.equal(first.links.length, 2);
  assert.equal(first.links[0].label, "根票 · 票 P-1 + 组 G-1");
  assert.equal(first.links[0].grayed, false);
  assert.equal(first.links[1].label, "单票 · 票 S-9（不可用）");
  assert.equal(first.links[1].grayed, true);
  assert.equal(first.links[1].unavailable, true);
  assert.equal(view[0].canMoveUp, false);
  assert.equal(view[0].canMoveDown, true);
  assert.equal(view[1].canMoveUp, true);
  assert.equal(view[1].canMoveDown, false);
});

test("goalStale 提示 / 关联展示 / 错误码转人话 / 变更类型文案", () => {
  assert.equal(milestoneGoalStaleText(false), "");
  assert.equal(milestoneGoalStaleText(true), "目标已变更，请确认这些里程碑是否仍沿用");
  assert.equal(milestoneLinkView(M1.linkedTickets[0]).grayed, false);
  assert.equal(milestoneLinkView(M1.linkedTickets[1]).grayed, true);
  assert.equal(milestoneLinkLabel({ role: "group", groupId: "G", available: false }), "组 · 组 G（不可用）");
  assert.equal(milestoneErrorText(403, {}), "鉴权失败");
  assert.equal(milestoneErrorText(404, { error: "milestones_disabled" }), "里程碑未开启");
  assert.equal(milestoneErrorText(404, { error: "execution_checks_disabled" }), "可执行验收未开启");
  assert.equal(milestoneErrorText(404, { error: "milestone_not_found" }), "里程碑不存在");
  assert.equal(milestoneErrorText(409, { error: "milestone_archived" }), "里程碑已归档，不能再改");
  assert.equal(milestoneErrorText(503, { error: "storage_unavailable" }), "本地存储不可用，请稍后再试");
  assert.equal(milestoneErrorText(400, { error: "bad_request", message: "标题不能为空" }), "标题不能为空");
  assert.equal(milestoneChangeLabel("goal_reanchored"), "重新对齐目标");
});

test("开关 / policy 隐藏：capabilities.milestones !== true 不渲染；已有目标才渲染区块", () => {
  assert.equal(milestoneEntryVisible({ milestones: true }), true);
  assert.equal(milestoneEntryVisible({ milestones: false }), false);
  assert.equal(milestoneEntryVisible({}), false);
  assert.equal(milestoneSectionVisible({ milestones: true }, "目标"), true);
  assert.equal(milestoneSectionVisible({ milestones: true }, "   "), false);
  assert.equal(milestoneSectionVisible({ milestones: false }, "目标"), false);
});

test("接线静态检查：目标弹层 / 岗位卡 / 任务详情接入且不新增一级导航", () => {
  const plus = readFileSync(join(HERE, "../web/plus-menu.js"), "utf8");
  const profile = readFileSync(join(HERE, "../web/partner-profile.js"), "utf8");
  const detail = readFileSync(join(HERE, "../web/tasks-detail.js"), "utf8");
  const state = readFileSync(join(HERE, "../web/state.js"), "utf8");
  assert.ok(plus.includes("mountMilestonePanel"));
  assert.ok(plus.includes("milestoneSectionVisible"));
  assert.ok(profile.includes("mountMilestonePanel"));
  assert.ok(profile.includes("milestoneSectionVisible"));
  assert.ok(detail.includes("mountTicketMilestones"));
  assert.ok(state.includes("milestones: false"));
  assert.equal(plus.includes("openMilestonePage"), false);
});
