import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  confirmRequestFor,
  dismissRequestFor,
  hasBulkSuggestionAction,
  manualRetrospectiveBody,
  rejectRequestFor,
  retrospectiveCardView,
  retrospectiveEntryVisible,
  retrospectiveListVisible,
  retryRequestFor,
  templateApplyRequestFor,
} from "../web/retrospective-view.js";

const HERE = dirname(fileURLToPath(import.meta.url));

const RETRO = {
  retrospectiveId: "11111111-1111-4111-8111-111111111111",
  triggerKind: "manual",
  subjectType: "ticket_group",
  subjectId: "P-1",
  projectId: "proj-1",
  windowStart: null,
  windowEnd: null,
  status: "ready",
  errorCode: null,
  narrative: { did: "完成了一次整理", worked: ["a"], failed: ["b"], lessons: ["c"] },
  suggestions: [
    {
      suggestionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      kind: "memory_preference",
      status: "pending",
      payload: { kind: "memory_preference", content: "偏好正文", reason: "理由" },
      createdAt: 1,
      decidedAt: null,
      result: null,
    },
    {
      suggestionId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      kind: "memory_contract",
      status: "pending",
      payload: { kind: "memory_contract", sourceMemoryId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc" },
      createdAt: 2,
      decidedAt: null,
      result: null,
    },
    {
      suggestionId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
      kind: "skill",
      status: "pending",
      payload: { kind: "skill", name: "retro-skill", summary: "摘要", content: "摘要\n\n正文" },
      createdAt: 3,
      decidedAt: null,
      result: null,
    },
    {
      suggestionId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
      kind: "task_template",
      status: "pending",
      payload: {
        kind: "task_template",
        template: {
          name: "模板",
          steps: [{ ref: "a", title: "A", instruction: "做 A" }],
        },
      },
      createdAt: 4,
      decidedAt: null,
      result: null,
    },
  ],
  createdAt: 1,
  updatedAt: 2,
};

test("卡片展示映射：叙事 + 四类建议标签 / 正文 / 逐条状态", () => {
  const view = retrospectiveCardView(RETRO);
  assert.equal(view.retrospectiveId, RETRO.retrospectiveId);
  assert.equal(view.statusLabel, "待确认");
  assert.deepEqual(view.narrative, {
    did: "完成了一次整理",
    worked: ["a"],
    failed: ["b"],
    lessons: ["c"],
  });
  assert.equal(view.suggestions.length, 4);
  assert.equal(view.suggestions[0].kindLabel, "记忆 · 偏好");
  assert.equal(view.suggestions[0].body, "偏好正文");
  assert.equal(view.suggestions[1].needsConfirmDialog, true);
  assert.equal(view.suggestions[1].sourceMemoryId, "cccccccc-cccc-4ccc-8ccc-cccccccccccc");
  assert.equal(view.suggestions[2].skillName, "retro-skill");
  assert.equal(view.suggestions[3].templateName, "模板");
  assert.ok(view.suggestions.every((item) => item.canConfirm && item.canReject));

  const confirmed = retrospectiveCardView({
    ...RETRO,
    suggestions: [
      {
        ...RETRO.suggestions[0],
        status: "confirmed",
        result: { type: "memory", recordId: "ffffffff-ffff-4fff-8fff-ffffffffffff" },
      },
      { ...RETRO.suggestions[2], status: "stale" },
    ],
  });
  assert.equal(confirmed.suggestions[0].canConfirm, false);
  assert.equal(confirmed.suggestions[0].statusLabel, "已确认");
  assert.equal(confirmed.suggestions[1].statusLabel, "已失效");
  assert.equal(confirmed.suggestions[1].canReject, false);
  const failed = retrospectiveCardView({ ...RETRO, status: "failed", suggestions: [] });
  assert.equal(failed.canRetry, true);
  assert.equal(failed.statusLabel, "生成失败");
});

test("开关关隐藏入口 / 列表；列表过滤 dismissed", () => {
  assert.equal(retrospectiveEntryVisible({ retrospective: true }), true);
  assert.equal(retrospectiveEntryVisible({}), true);
  assert.equal(retrospectiveEntryVisible({ retrospective: false }), false);
  assert.deepEqual(retrospectiveListVisible([RETRO], { retrospective: false }), []);
  const list = [RETRO, { ...RETRO, retrospectiveId: "22222222-2222-4222-8222-222222222222", status: "dismissed" }];
  assert.equal(retrospectiveListVisible(list, { retrospective: true }).length, 1);
});

test("确认请求逐条构造：skill 默认不带 enable，显式勾选才 enable:true；其余不带 body 字段", () => {
  const skill = RETRO.suggestions[2];
  const pref = RETRO.suggestions[0];
  const skillReq = confirmRequestFor(RETRO.retrospectiveId, skill, {});
  assert.match(skillReq.path, /suggestions\/dddddddd-dddd-4ddd-8ddd-dddddddddddd\/confirm$/);
  assert.deepEqual(skillReq.body, {});
  assert.deepEqual(confirmRequestFor(RETRO.retrospectiveId, skill, { enable: true }).body, { enable: true });
  const prefReq = confirmRequestFor(RETRO.retrospectiveId, pref, { enable: true });
  assert.deepEqual(prefReq.body, {}, "非 skill 不接受 enable");
  assert.equal(hasBulkSuggestionAction(), false);
  assert.notEqual(confirmRequestFor(RETRO.retrospectiveId, pref).path, confirmRequestFor(RETRO.retrospectiveId, skill).path);
});

test("忽略 / 重试 / 暂不 / 手动触发 body / 模板 apply 参数复用 2.6", () => {
  assert.match(dismissRequestFor(RETRO.retrospectiveId).path, /\/dismiss$/);
  assert.match(retryRequestFor(RETRO.retrospectiveId).path, /\/retry$/);
  assert.match(rejectRequestFor(RETRO.retrospectiveId, RETRO.suggestions[0].suggestionId).path, /\/reject$/);
  assert.deepEqual(manualRetrospectiveBody(" P-1 ", { project: " proj-1", requestId: "abc" }), {
    subjectType: "ticket_group",
    subjectId: "P-1",
    project: "proj-1",
    requestId: "abc",
  });
  assert.deepEqual(
    templateApplyRequestFor("tmpl-1", "application-1", "proj-1"),
    {
      method: "POST",
      path: "/api/v1/agent/task-templates/tmpl-1/apply",
      body: { applicationId: "application-1", project: "proj-1" },
    },
  );
  assert.deepEqual(templateApplyRequestFor("tmpl-1", "application-1").body, {
    applicationId: "application-1",
  });
});

test("无批量确认：view / 接线模块都不含「全部确认 / 全部应用」动作", () => {
  const strip = (src) =>
    src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/[^\n]*/g, "$1");
  const viewSrc = strip(readFileSync(join(HERE, "../web/retrospective-view.js"), "utf8"));
  const wireSrc = strip(readFileSync(join(HERE, "../web/retrospectives.js"), "utf8"));
  for (const text of ["全部确认", "全部应用", "批量确认", "批量应用"]) {
    assert.ok(!viewSrc.includes(text), `view 不应包含 ${text}`);
    assert.ok(!wireSrc.includes(text), `wire 不应包含 ${text}`);
  }
  assert.ok(resolve(join(HERE, "../web/retrospectives.js")).length > 0);
});
