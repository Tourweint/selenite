/**
 * composer 草稿缓存（2026-12-06）
 *
 * 需求：主对话 / 伙伴 / 执事 / 群聊 / 任务专线的输入框，按各自上下文分键保存在
 * localStorage；刷新、切会话、浏览器后退后回来能恢复；只有发送成功才清。
 *
 * 设计取舍：
 * - 纯函数 + 一个可注入 storage / 输入元素的 controller，模块顶层不碰 DOM，
 *   这样 node --test 能直接 import（仓库 web-*.test.mjs 的既有做法）。
 * - 存储值统一 `{ v: 1, text, at }`；空串 / 纯空白 = 删除该条，不长期堆垃圾。
 * - 读写一律 try/catch：隐私模式、写满、损坏 JSON 都静默降级，绝不打断聊天。
 * - 写失败一次后 controller 进入降级态：之后切上下文不再清空/覆盖输入框，
 *   退回"输入框内容留在 DOM 里"的旧行为，避免把没存下来的字清掉。
 *
 * 回滚：localStorage `lifediary.composerDrafts = "off"`（或在控制台执行
 * localStorage.setItem("lifediary.composerDrafts", "off") 后刷新）。关闭后
 * controller 不读不写、不恢复也不清空，行为回到本次改动前。
 */

import { parsePartnerExternalId } from "./partner-sessions.js";

/** 统一 key 前缀。 */
const DRAFT_PREFIX = "lifediary.draft.";
/** 超过 30 天的草稿在启动时清掉。 */
const DRAFT_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
/** 输入后写盘防抖（需求给的范围 200–300ms，取中间）。 */
const DRAFT_DEBOUNCE_MS = 250;
/** 前端回滚开关：值 "off" 即关闭草稿缓存。 */
const DRAFT_KILL_KEY = "lifediary.composerDrafts";

/** localStorage 访问可能直接抛（隐私模式 / 被策略禁用），拿不到就返回 null。 */
function safeStorage() {
  try {
    const storage = globalThis.localStorage;
    if (!storage) return null;
    // 某些浏览器 getItem 才抛；这里探一次，别等到第一次输入才炸。
    storage.getItem(`${DRAFT_PREFIX}__probe__`);
    return storage;
  } catch {
    return null;
  }
}

/** 回滚开关。storage 不可用时返回 false（controller 会退化成不接管输入框）。 */
function draftsEnabled(storage = safeStorage()) {
  if (!storage) return false;
  try {
    return storage.getItem(DRAFT_KILL_KEY) !== "off";
  } catch {
    return false;
  }
}

/** key 片段编码：id 里理论上可能出现分隔符，编码后不会串键。 */
function part(value) {
  return encodeURIComponent(String(value ?? ""));
}

/**
 * 主输入框（主对话 / 伙伴 / 执事 / 任务线程）的草稿 key。
 *
 * - 任务线程 `task-<ticketId>` → `task:<ticketId>`（任务详情回话框另加 `:reply`，两份分开）
 * - 伙伴 / 执事 `partner-...` → `partner:<partnerId>:<conversationId>`（伙伴可切多会话）
 * - 普通会话 → `chat:<conversationId>`
 * - 还没有会话 id → `new:chief` / `new:worker`
 * - 空白"新建任务"页（state.draftTask）输入框正文刻意不存：还没有任务 id；
 *   项目草稿另存 `lifediary.draftTask`（2026-12-08），刷新后仍是任务页。
 *   第一条消息发出去、拿到 `task-<id>` 后才按任务线程分键。
 */
function chatDraftKey({ conversationId = "", chatKind = "", draftTask = false } = {}) {
  const conversation = String(conversationId || "");
  if (conversation.startsWith("task-") && conversation.length > "task-".length) {
    return `task:${part(conversation.slice("task-".length))}`;
  }
  const partner = parsePartnerExternalId(conversation);
  if (partner) return `partner:${part(partner.partnerId)}:${part(conversation)}`;
  if (conversation) return `chat:${part(conversation)}`;
  if (draftTask) return "";
  return chatKind === "worker" ? "new:worker" : "new:chief";
}

/** 群聊草稿 key：按群 id。 */
function groupDraftKey(groupId) {
  const id = String(groupId || "").trim();
  return id ? `group:${part(id)}` : "";
}

/**
 * 任务专线草稿 key：按任务 id（传 `task-<id>` 或裸 id 都行）。
 * surface 用于同一任务的不同输入框（主输入框线程 / 任务详情回话框）分开存：
 * 两个 input 各挂一个 controller，共用一个 key 会互相覆盖对方屏幕上的字。
 */
function taskDraftKey(ticketId, surface = "") {
  const raw = String(ticketId || "").trim();
  if (!raw) return "";
  const id = raw.startsWith("task-") ? raw.slice("task-".length) : raw;
  if (!id) return "";
  const suffix = surface ? `:${part(surface)}` : "";
  return `task:${part(id)}${suffix}`;
}

/** 工人池预留：当前 web 端没有工人的消息输入框；留这个 key 形态给后续入口用。 */
function workerDraftKey(workerId) {
  const id = String(workerId || "").trim();
  return id ? `worker:${part(id)}` : "";
}

function removeDraft(key, storage = safeStorage()) {
  if (!key || !storage) return false;
  try {
    storage.removeItem(DRAFT_PREFIX + key);
    return true;
  } catch {
    return false;
  }
}

/**
 * 读一条草稿。返回 { text, at } | null。
 * 损坏 JSON / 形状不对 / 空正文：顺手删掉坏条目，返回 null（不让一次坏数据卡住以后每次恢复）。
 */
function readDraftRecord(key, storage = safeStorage()) {
  if (!key || !storage) return null;
  let raw;
  try {
    raw = storage.getItem(DRAFT_PREFIX + key);
  } catch {
    return null;
  }
  if (!raw) return null;
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    removeDraft(key, storage);
    return null;
  }
  if (!parsed || typeof parsed.text !== "string" || !parsed.text.trim()) {
    removeDraft(key, storage);
    return null;
  }
  return { text: parsed.text, at: Number(parsed.at) || 0 };
}

/** 读草稿正文；没有 / 读不了返回 null。 */
function readDraft(key, storage = safeStorage()) {
  const record = readDraftRecord(key, storage);
  return record ? record.text : null;
}

/**
 * 写草稿。空内容（含纯空白）= 删除该条。
 * 返回是否落盘；storage 不可用 / 写满都是 false，不抛。
 */
function writeDraft(key, text, storage = safeStorage(), now = Date.now()) {
  if (!key) return false;
  const value = String(text ?? "");
  if (!value.trim()) {
    removeDraft(key, storage);
    return true;
  }
  if (!storage) return false;
  try {
    storage.setItem(
      DRAFT_PREFIX + key,
      JSON.stringify({ v: 1, text: value, at: Number(now) || Date.now() }),
    );
    return true;
  } catch {
    return false;
  }
}

/**
 * 启动清理：删掉超过 30 天、损坏、空正文、缺时间戳的草稿。
 * 返回删掉的条数；storage 不可用时 0。
 */
function pruneDrafts(storage = safeStorage(), now = Date.now(), maxAge = DRAFT_MAX_AGE_MS) {
  if (!storage) return 0;
  let fullKeys;
  try {
    fullKeys = [];
    const length = Number(storage.length) || 0;
    for (let index = 0; index < length; index += 1) {
      const key = storage.key(index);
      if (key && key.startsWith(DRAFT_PREFIX)) fullKeys.push(key);
    }
  } catch {
    return 0;
  }
  let removed = 0;
  for (const fullKey of fullKeys) {
    let raw;
    try {
      raw = storage.getItem(fullKey);
    } catch {
      continue;
    }
    let parsed = null;
    try {
      parsed = raw ? JSON.parse(raw) : null;
    } catch {
      parsed = null;
    }
    const at = Number(parsed?.at) || 0;
    const expired = Number.isFinite(now) && Number.isFinite(maxAge) ? now - at > maxAge : false;
    const bad =
      !parsed ||
      typeof parsed.text !== "string" ||
      !parsed.text.trim() ||
      !at ||
      expired;
    if (!bad) continue;
    try {
      storage.removeItem(fullKey);
      removed += 1;
    } catch {
      /* 某一条删不掉不影响其它条 */
    }
  }
  return removed;
}

/**
 * 单个输入框的草稿控制器。
 *
 * options:
 * - storage：可注入（测试 / 降级）；不传则懒取 localStorage。
 * - delay：防抖毫秒，默认 250。
 * - input / getKey / onRestore：也可在 attach({...}) 时给。
 *
 * 关键语义：
 * - switchTo(key)：切换上下文。先把旧上下文当前文字落盘，再恢复新上下文草稿；
 *   同一 key 直接返回，不覆盖用户正在打的内容。
 * - retarget(key)：上下文 id 在发送过程中变了（新会话拿到 id / 404 重开），
 *   把当前文字或旧 key 的草稿迁到新 key，不回读、不清输入框。
 * - clearIfMatches(key, text)：只有发送成功才调；存储里的草稿与发出的文字
 *   对不上（用户又改了）就保留，避免误删新输入。
 */
function createComposerDraftController(options = {}) {
  let input = null;
  let getKey = typeof options.getKey === "function" ? options.getKey : () => "";
  let onRestore = typeof options.onRestore === "function" ? options.onRestore : null;
  let storage = options.storage === undefined ? undefined : options.storage;
  let delay = Math.max(0, Number(options.delay ?? DRAFT_DEBOUNCE_MS) || 0);
  let activeKey = null;
  let timer = 0;
  let writeFailed = false;
  const handlers = { input: null, blur: null, visibility: null };

  const getStorage = () => {
    if (storage !== undefined) return storage;
    storage = safeStorage();
    return storage;
  };
  const usableStorage = () => {
    if (writeFailed) return null;
    const current = getStorage();
    if (!current || !draftsEnabled(current)) return null;
    return current;
  };

  function clearTimer() {
    if (!timer) return;
    clearTimeout(timer);
    timer = 0;
  }

  function saveNow() {
    // 空 key = 当前上下文刻意不存草稿（如空白新建任务页）：不写，也不算写失败。
    if (!input || !activeKey) return false;
    const current = usableStorage();
    if (!current) return false;
    const ok = writeDraft(activeKey, input.value, current);
    if (!ok) writeFailed = true;
    return ok;
  }

  function scheduleSave() {
    clearTimer();
    timer = setTimeout(() => {
      timer = 0;
      saveNow();
    }, delay);
  }

  function flush() {
    clearTimer();
    return saveNow();
  }

  function restoreKey(key) {
    if (!input || !key) return false;
    const current = usableStorage();
    if (!current) return false;
    const text = readDraft(key, current) ?? "";
    input.value = text;
    if (typeof input.setSelectionRange === "function") {
      try {
        input.setSelectionRange(text.length, text.length);
      } catch {
        /* 非 textarea / 选区越界：不影响恢复正文 */
      }
    }
    onRestore?.(text);
    return true;
  }

  function switchTo(nextKey) {
    const key = String(nextKey || "");
    if (activeKey === key) return;
    if (activeKey === null) {
      activeKey = key;
      if (key) restoreKey(key);
      return;
    }
    flush();
    activeKey = key;
    if (key) restoreKey(key);
  }

  function retarget(nextKey) {
    const key = String(nextKey || "");
    if (activeKey === key) return;
    const old = activeKey;
    if (!key) {
      // 迁到"不存"上下文：不动输入框，也不删旧草稿（由调用方决定是否保留）。
      activeKey = "";
      return;
    }
    const current = usableStorage();
    if (old !== null && current) {
      const typed = input ? String(input.value ?? "") : "";
      if (typed.trim()) {
        // 用户在发送过程中又打了字：这段属于新上下文，迁过去。
        // 写成功才删旧 key——写满时宁可留旧草稿，也不能把唯一一份弄丢。
        if (writeDraft(key, typed, current)) removeDraft(old, current);
        else writeFailed = true;
      } else {
        // 输入框已清空（发送成功/404 重开）：把旧 key 里未发出的草稿迁过去。
        const record = readDraftRecord(old, current);
        if (record) {
          if (writeDraft(key, record.text, current, record.at)) removeDraft(old, current);
          else writeFailed = true;
        }
      }
    }
    activeKey = key;
  }

  function clearIfMatches(key, expected) {
    if (!key) return false;
    // 清草稿不依赖"写成功"：写满只挡 setItem，removeItem 通常还能用；
    // 发送成功就得把已发出的那条从存储里拿掉。
    const current = getStorage();
    if (!current || !draftsEnabled(current)) return false;
    const record = readDraftRecord(key, current);
    if (!record) return true;
    const wanted = String(expected ?? "").trim();
    if (wanted && record.text.trim() !== wanted) return false;
    return removeDraft(key, current);
  }

  function detach() {
    clearTimer();
    if (input) {
      if (handlers.input) input.removeEventListener("input", handlers.input);
      if (handlers.blur) input.removeEventListener("blur", handlers.blur);
    }
    if (typeof window !== "undefined" && handlers.blur) {
      window.removeEventListener("pagehide", handlers.blur);
    }
    if (typeof document !== "undefined" && handlers.visibility) {
      document.removeEventListener("visibilitychange", handlers.visibility);
    }
    input = null;
    handlers.input = null;
    handlers.blur = null;
    handlers.visibility = null;
  }

  function attach(next = {}) {
    detach();
    input = next.input || null;
    if (typeof next.getKey === "function") getKey = next.getKey;
    if (typeof next.onRestore === "function") onRestore = next.onRestore;
    if (next.storage !== undefined) storage = next.storage;
    if (next.delay !== undefined) {
      delay = Math.max(0, Number(next.delay) || 0);
    }
    if (!input) return api;

    handlers.input = () => {
      const key = String(getKey() || "");
      // 空 key = 当前上下文不存草稿；也不去动 activeKey，保持"不接管"。
      if (!key) return;
      // 正常路径由 switchTo / retarget 显式切 key；这里只兜底"状态变了但没接线"。
      if (key !== activeKey && activeKey !== null) activeKey = key;
      scheduleSave();
    };
    handlers.blur = () => {
      flush();
    };
    input.addEventListener("input", handlers.input);
    input.addEventListener("blur", handlers.blur);
    if (typeof window !== "undefined") window.addEventListener("pagehide", handlers.blur);
    if (typeof document !== "undefined") {
      handlers.visibility = () => {
        if (document.visibilityState === "hidden") flush();
      };
      document.addEventListener("visibilitychange", handlers.visibility);
    }
    return api;
  }

  const api = {
    attach,
    detach,
    switchTo,
    retarget,
    flush,
    saveNow,
    restoreKey,
    clearIfMatches,
    currentKey: () => activeKey,
  };
  return api;
}

/** 主输入框共用的控制器：plus-menu 负责 attach，chat-open/composer-send 负责切 key / 清草稿。 */
const mainDrafts = createComposerDraftController();

export {
  DRAFT_DEBOUNCE_MS,
  DRAFT_KILL_KEY,
  DRAFT_MAX_AGE_MS,
  DRAFT_PREFIX,
  chatDraftKey,
  createComposerDraftController,
  draftsEnabled,
  groupDraftKey,
  mainDrafts,
  pruneDrafts,
  readDraft,
  readDraftRecord,
  safeStorage,
  taskDraftKey,
  workerDraftKey,
  writeDraft,
};
