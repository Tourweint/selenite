import assert from "node:assert/strict";
import { register } from "node:module";
import { test } from "node:test";

/**
 * 归档会话归属分组（2026-12-13）：总管 / 各执事 / 普通会话 / 任务专线 / 其他。
 * archive-page.js 会拉进整个 UI 图（route → 各页面），Node 直接 import 会触发浏览器副作用；
 * 这里用 loader hook 只替换它的直接依赖，被测模块仍是仓库源码（同 font-settings.test.mjs）。
 */

const STUBS = {
  "./archive-delete.js": "export const openDeleteChatModal = () => {};",
  "./chats-list.js":
    "export const chatLabel = (chat) => chat?.title || chat?.firstText || '未命名'; export const loadChats = async () => {};",
  "./icons.js": "export const chevSvg = () => '<svg></svg>';",
  "./markdown.js":
    "export const attr = (value) => String(value ?? ''); export const esc = (value) => String(value ?? '');",
  "./net.js":
    "export const request = async () => ({ ok: false, status: 0, json: async () => ({}) });",
  "./settings-projects.js":
    "export const projectCardMarkup = () => ''; export const wireProjectActions = () => {};",
  "./surfaces.js": "export const flagOn = () => false;",
  "./ui-atoms.js": "export const toast = () => {};",
};

const hooks = `
const STUBS = ${JSON.stringify(STUBS)};
export async function resolve(specifier, context, nextResolve) {
  const parent = context.parentURL || "";
  if (parent.indexOf("/web/archive-page.js") !== -1 && Object.hasOwn(STUBS, specifier)) {
    return {
      url: "data:text/javascript," + encodeURIComponent(STUBS[specifier]),
      shortCircuit: true,
    };
  }
  return nextResolve(specifier, context);
}
`;
register(`data:text/javascript,${encodeURIComponent(hooks)}`);

const {
  ARCHIVE_GROUP_CHIEF,
  ARCHIVE_GROUP_OTHER,
  ARCHIVE_GROUP_TASK,
  ARCHIVE_GROUP_WORKER,
  archiveChatRowMarkup,
  archiveGroupOf,
  archiveView,
  groupArchiveChats,
} = await import("../web/archive-page.js");

let seq = 0;
function chat(overrides = {}) {
  seq += 1;
  return {
    conversationId: `chat-${seq}`,
    chatKind: "worker",
    archivedAt: 100 + seq,
    lastAt: 100 + seq,
    ...overrides,
  };
}

const roster = {
  partnerOrder: ["p2", "p1"],
  partnerNameOf: (id) => new Map([["p1", "执事一"], ["p2", "执事二"]]).get(id) || "",
};

test("总管会话与 partner-chief 都进「总管」组", () => {
  const byKind = archiveGroupOf(chat({ chatKind: "chief" }));
  assert.equal(byKind.key, ARCHIVE_GROUP_CHIEF);
  assert.equal(byKind.label, "总管");

  const byPartnerId = archiveGroupOf(chat({ chatKind: "partner", partnerId: "chief" }));
  assert.equal(byPartnerId.key, ARCHIVE_GROUP_CHIEF);
  assert.equal(byPartnerId.label, "总管");
});

test("有 partnerId 的会话进该执事组；名字缺失回退 partnerId", () => {
  const named = archiveGroupOf(chat({ chatKind: "partner", partnerId: "p1" }), "执事一");
  assert.deepEqual(named, { key: "own:p1", label: "执事一", partnerId: "p1" });

  const missing = archiveGroupOf(chat({ chatKind: "partner", partnerId: "p9" }), "");
  assert.equal(missing.key, "own:p9");
  assert.equal(missing.label, "p9");
});

test("群成员会话按 partnerId 归到执事组", () => {
  const group = archiveGroupOf(
    chat({ chatKind: "partner", partnerId: "p1", sessionRole: "group" }),
    "执事一",
  );
  assert.equal(group.key, "own:p1");
  assert.equal(group.label, "执事一");
});

test("普通会话 / 任务专线 / 其他三类固定归属", () => {
  assert.equal(archiveGroupOf(chat({ chatKind: "worker" })).key, ARCHIVE_GROUP_WORKER);
  assert.equal(archiveGroupOf(chat({ chatKind: "worker" })).label, "普通会话");
  assert.equal(archiveGroupOf(chat({ chatKind: "task" })).key, ARCHIVE_GROUP_TASK);
  assert.equal(archiveGroupOf(chat({ chatKind: "task" })).label, "任务专线");
  assert.equal(archiveGroupOf(chat({ chatKind: "partner" })).key, ARCHIVE_GROUP_OTHER);
  assert.equal(archiveGroupOf(chat({ chatKind: "partner" })).label, "其他");
});

test("组序固定：总管 → 花名册中的执事 → 花名册外的执事按 label → 普通会话 → 任务专线 → 其他；空组不出现", () => {
  const chats = [
    chat({ chatKind: "worker" }), // 普通会话
    chat({ chatKind: "task" }), // 任务专线
    chat({ chatKind: "partner" }), // 无 partnerId → 其他
    chat({ chatKind: "chief" }), // 总管
    chat({ chatKind: "partner", partnerId: "p3" }), // 花名册外，label p3
    chat({ chatKind: "partner", partnerId: "p4" }), // 花名册外，label p4
    chat({ chatKind: "partner", partnerId: "p1" }),
    chat({ chatKind: "partner", partnerId: "p2" }),
  ];
  const list = groupArchiveChats(chats, { ...roster, sort: "archived" });
  assert.deepEqual(
    list.map((group) => group.key),
    ["own:chief", "own:p2", "own:p1", "own:p3", "own:p4", "own:worker", "own:task", "own:other"],
  );

  const onlyChief = groupArchiveChats([chat({ chatKind: "chief" })], { ...roster, sort: "archived" });
  assert.deepEqual(onlyChief.map((group) => group.key), ["own:chief"]);
});

test("组内按排序键倒序（archived / last 两种口径）", () => {
  const old = chat({ chatKind: "worker", archivedAt: 100, lastAt: 900 });
  const recent = chat({ chatKind: "worker", archivedAt: 300, lastAt: 200 });
  const byArchived = groupArchiveChats([old, recent], { ...roster, sort: "archived" });
  assert.deepEqual(byArchived[0].chats.map((item) => item.conversationId), [
    recent.conversationId,
    old.conversationId,
  ]);
  const byLast = groupArchiveChats([old, recent], { ...roster, sort: "last" });
  assert.deepEqual(byLast[0].chats.map((item) => item.conversationId), [
    old.conversationId,
    recent.conversationId,
  ]);
});

test("行内 meta 追加项目名与群聊标记", () => {
  archiveView.sort = "archived";
  const html = archiveChatRowMarkup(
    chat({
      title: "群里的会话",
      turns: 2,
      archivedAt: new Date(2026, 11, 13, 10, 30).getTime(),
      projectName: "项目甲",
      sessionRole: "group",
    }),
  );
  assert.match(html, /2 轮/);
  assert.match(html, /归档于 2026-12-13 10:30/);
  assert.match(html, /项目甲/);
  assert.match(html, /群聊/);
});
