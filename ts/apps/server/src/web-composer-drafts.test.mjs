import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DRAFT_KILL_KEY,
  DRAFT_MAX_AGE_MS,
  DRAFT_PREFIX,
  chatDraftKey,
  createComposerDraftController,
  groupDraftKey,
  pruneDrafts,
  readDraft,
  taskDraftKey,
  workerDraftKey,
  writeDraft,
} from "../web/composer-drafts.js";

/**
 * composer 草稿缓存的前端行为（2026-12-06）。
 * 模块本身不碰 DOM / localStorage；这里用内存 storage 与假输入框验：
 * 分键隔离、恢复、防抖、发送成功清除/失败保留、空串删除、损坏 JSON 与写满降级。
 */

function memoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial).map(([key, value]) => [key, String(value)]));
  return {
    get length() {
      return map.size;
    },
    key(index) {
      return [...map.keys()][index] ?? null;
    },
    getItem(key) {
      return map.has(key) ? map.get(key) : null;
    },
    setItem(key, value) {
      map.set(key, String(value));
    },
    removeItem(key) {
      map.delete(key);
    },
  };
}

function throwingStorage() {
  const boom = () => {
    throw new Error("storage blocked");
  };
  return {
    get length() {
      return boom();
    },
    key: boom,
    getItem: boom,
    setItem: boom,
    removeItem: boom,
  };
}

function fakeInput(value = "") {
  const listeners = new Map();
  const selections = [];
  return {
    value,
    selections,
    addEventListener(type, fn) {
      listeners.set(type, fn);
    },
    removeEventListener(type, fn) {
      if (listeners.get(type) === fn) listeners.delete(type);
    },
    setSelectionRange(start, end) {
      selections.push([start, end]);
    },
    fire(type) {
      listeners.get(type)?.();
    },
    listening(type) {
      return listeners.has(type);
    },
  };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("chatDraftKey：按会话 / 伙伴 / 任务 / 新会话分键，绝不共用", () => {
  assert.equal(chatDraftKey({ conversationId: "conv-a" }), "chat:conv-a");
  assert.notEqual(
    chatDraftKey({ conversationId: "conv-a" }),
    chatDraftKey({ conversationId: "conv-b" }),
  );

  // 伙伴：伙伴 id + 会话 id；canonical 与 side 是两条会话
  assert.equal(
    chatDraftKey({ conversationId: "partner-diary" }),
    "partner:diary:partner-diary",
  );
  assert.equal(
    chatDraftKey({ conversationId: "partner-diary-side-1a2b3c4d" }),
    "partner:diary:partner-diary-side-1a2b3c4d",
  );
  assert.notEqual(
    chatDraftKey({ conversationId: "partner-diary" }),
    chatDraftKey({ conversationId: "partner-diary-side-1a2b3c4d" }),
  );
  assert.notEqual(
    chatDraftKey({ conversationId: "partner-diary" }),
    chatDraftKey({ conversationId: "partner-other" }),
  );

  // 任务线程与任务详情共用一个 key，传任务 id 或 task-<id> 都归一
  assert.equal(chatDraftKey({ conversationId: "task-t-1" }), "task:t-1");
  assert.equal(taskDraftKey("t-1"), "task:t-1");
  assert.equal(taskDraftKey("task-t-1"), "task:t-1");
  // 同一任务的两个输入框分开：主线程 vs 详情回话
  assert.equal(taskDraftKey("t-1", "reply"), "task:t-1:reply");
  assert.notEqual(taskDraftKey("t-1"), taskDraftKey("t-1", "reply"));

  // 新会话按身份分；空白任务页刻意不存
  assert.equal(chatDraftKey({ conversationId: "", chatKind: "chief" }), "new:chief");
  assert.equal(chatDraftKey({ conversationId: "", chatKind: "worker" }), "new:worker");
  assert.equal(chatDraftKey({ conversationId: "", draftTask: true }), "");

  assert.equal(groupDraftKey("g-1"), "group:g-1");
  assert.equal(groupDraftKey("g:1"), "group:g%3A1");
  assert.equal(workerDraftKey("w-1"), "worker:w-1");
});

test("writeDraft / readDraft：分键隔离、空内容删除、损坏 JSON 降级", () => {
  const storage = memoryStorage();
  writeDraft("chat:a", "A 的草稿", storage, 1000);
  writeDraft("chat:b", "B 的草稿", storage, 1001);
  writeDraft("group:g", "群草稿", storage, 1002);
  writeDraft("task:t", "任务草稿", storage, 1003);
  writeDraft("partner:p:partner-p", "伙伴草稿", storage, 1004);

  assert.equal(readDraft("chat:a", storage), "A 的草稿");
  assert.equal(readDraft("chat:b", storage), "B 的草稿");
  assert.equal(readDraft("group:g", storage), "群草稿");
  assert.equal(readDraft("task:t", storage), "任务草稿");
  assert.equal(readDraft("partner:p:partner-p", storage), "伙伴草稿");
  assert.equal(readDraft("chat:missing", storage), null);

  // 空串 / 纯空白 = 删除
  writeDraft("chat:a", "", storage);
  assert.equal(readDraft("chat:a", storage), null);
  writeDraft("chat:b", "   \n\t", storage);
  assert.equal(readDraft("chat:b", storage), null);

  // 损坏 JSON：读返回 null，坏条目被清掉，不抛
  storage.setItem(`${DRAFT_PREFIX}chat:bad`, "{not json");
  assert.equal(readDraft("chat:bad", storage), null);
  assert.equal(storage.getItem(`${DRAFT_PREFIX}chat:bad`), null);

  // 形状不对 / 空正文同样当坏数据
  storage.setItem(
    `${DRAFT_PREFIX}chat:shape`,
    JSON.stringify({ v: 1, text: 42, at: Date.now() }),
  );
  assert.equal(readDraft("chat:shape", storage), null);

  // 存储不可用：读写都不抛
  assert.equal(readDraft("chat:a", throwingStorage()), null);
  assert.equal(writeDraft("chat:a", "x", throwingStorage()), false);
});

test("pruneDrafts：启动清理 >30 天、损坏、空正文、缺时间戳", () => {
  const storage = memoryStorage();
  const now = 10_000_000_000_000;
  writeDraft("chat:old", "old", storage, now - DRAFT_MAX_AGE_MS - 1);
  writeDraft("chat:new", "new", storage, now - 1000);
  storage.setItem(`${DRAFT_PREFIX}chat:bad`, "{oops");
  storage.setItem(
    `${DRAFT_PREFIX}chat:shape`,
    JSON.stringify({ v: 1, text: "", at: now }),
  );
  storage.setItem(
    `${DRAFT_PREFIX}chat:no-at`,
    JSON.stringify({ v: 1, text: "no timestamp" }),
  );
  storage.setItem("other.key", "not a draft");

  const removed = pruneDrafts(storage, now, DRAFT_MAX_AGE_MS);
  assert.equal(removed, 4);
  assert.equal(readDraft("chat:new", storage), "new");
  assert.equal(storage.getItem(`${DRAFT_PREFIX}chat:old`), null);
  assert.equal(storage.getItem(`${DRAFT_PREFIX}chat:bad`), null);
  assert.equal(storage.getItem(`${DRAFT_PREFIX}chat:shape`), null);
  assert.equal(storage.getItem(`${DRAFT_PREFIX}chat:no-at`), null);
  assert.equal(storage.getItem("other.key"), "not a draft");
  assert.equal(pruneDrafts(null, now), 0);
});

test("controller：输入防抖落盘，切上下文先存旧的再恢复新的，光标到末尾", async () => {
  const storage = memoryStorage();
  const input = fakeInput("");
  const restored = [];
  const drafts = createComposerDraftController({ storage, delay: 10 });
  drafts.attach({
    input,
    getKey: () => "chat:a",
    onRestore: (text) => restored.push(text),
  });
  drafts.switchTo("chat:a");
  assert.equal(input.value, "");

  // 防抖：第一笔未到时不写；连续两笔只落最后一笔
  input.value = "he";
  input.fire("input");
  await sleep(4);
  assert.equal(readDraft("chat:a", storage), null);
  input.value = "hello";
  input.fire("input");
  await sleep(35);
  assert.equal(readDraft("chat:a", storage), "hello");

  // B 有草稿：切过去立即落盘 A 并恢复 B
  writeDraft("chat:b", "world", storage);
  drafts.switchTo("chat:b");
  assert.equal(readDraft("chat:a", storage), "hello");
  assert.equal(input.value, "world");
  assert.deepEqual(input.selections.at(-1), [5, 5]);
  assert.deepEqual(restored, ["", "world"]);

  // 同一个 key 再切一次：不动用户正在打的字
  input.value = "still typing";
  drafts.switchTo("chat:b");
  assert.equal(input.value, "still typing");

  // 切到另一个会话：旧 key 的最后一笔立即落盘
  drafts.switchTo("chat:c");
  assert.equal(readDraft("chat:b", storage), "still typing");
  assert.equal(input.value, "");
});

test("controller.clearIfMatches：发送成功清、失败/用户又改了保留", () => {
  const storage = memoryStorage();
  const drafts = createComposerDraftController({ storage });
  writeDraft("chat:x", "typed", storage);

  // 发出的文字与存储不一致（发送期间又改过）：不清
  assert.equal(drafts.clearIfMatches("chat:x", "sent"), false);
  assert.equal(readDraft("chat:x", storage), "typed");

  // 首尾空白不影响匹配；一致才清
  writeDraft("chat:x", "  typed \n", storage);
  assert.equal(drafts.clearIfMatches("chat:x", "typed"), true);
  assert.equal(readDraft("chat:x", storage), null);

  // 没有草稿也算成功（幂等）
  assert.equal(drafts.clearIfMatches("chat:x", "typed"), true);
});

test("controller.retarget：新会话拿到 id 时迁移草稿，不回读、不清输入框", () => {
  const storage = memoryStorage();
  const input = fakeInput("");
  const drafts = createComposerDraftController({ storage });
  drafts.attach({ input, getKey: () => "chat:new-id" });
  drafts.switchTo("new:chief");
  writeDraft("new:chief", "carry me", storage);

  drafts.retarget("chat:new-id");
  assert.equal(readDraft("chat:new-id", storage), "carry me");
  assert.equal(readDraft("new:chief", storage), null);
  assert.equal(input.value, "", "迁移不回读，也不清输入框");

  // 输入框里有发送期间新打的字：这段属于新上下文
  const input2 = fakeInput("");
  const drafts2 = createComposerDraftController({ storage });
  drafts2.attach({ input: input2, getKey: () => "chat:new-id" });
  drafts2.switchTo("new:chief");
  writeDraft("new:chief", "old", storage);
  input2.value = "typed during send";
  drafts2.retarget("chat:new-id");
  assert.equal(readDraft("chat:new-id", storage), "typed during send");
  assert.equal(readDraft("new:chief", storage), null);
});

test("存储不可用 / 回滚开关：静默降级，不恢复也不清空输入框", async () => {
  // localStorage 抛错（隐私模式 / 写满）：不要打断聊天
  const input = fakeInput("keep me");
  const drafts = createComposerDraftController({ storage: throwingStorage(), delay: 5 });
  drafts.attach({ input, getKey: () => "chat:a" });
  drafts.switchTo("chat:b");
  assert.equal(input.value, "keep me");
  input.value = "changed";
  input.fire("input");
  await sleep(20);
  assert.equal(input.value, "changed");

  // 回滚开关 = off：同样不接管
  const storage = memoryStorage({ [DRAFT_KILL_KEY]: "off" });
  writeDraft("chat:a", "hidden from controller", storage);
  const input2 = fakeInput("");
  const drafts2 = createComposerDraftController({ storage, delay: 5 });
  drafts2.attach({ input: input2, getKey: () => "chat:a" });
  drafts2.switchTo("chat:a");
  assert.equal(input2.value, "");
  input2.value = "not saved";
  input2.fire("input");
  await sleep(20);
  assert.equal(readDraft("chat:a", storage), "hidden from controller");
});

test("空 key 上下文（空白新建任务页）：不写草稿，也不进入写失败降级", async () => {
  const storage = memoryStorage();
  const input = fakeInput("task requirement in progress");
  const drafts = createComposerDraftController({ storage, delay: 5 });
  drafts.attach({ input, getKey: () => "" });
  drafts.switchTo("");
  input.fire("input");
  await sleep(20);
  assert.equal(drafts.saveNow(), false);
  assert.equal(readDraft("new:chief", storage), null);

  // 切回真实会话：恢复该会话草稿；空 key 那段本来就不该落盘
  writeDraft("chat:a", "saved", storage);
  drafts.switchTo("chat:a");
  assert.equal(input.value, "saved");
  assert.equal(readDraft("new:chief", storage), null);
});
