import assert from "node:assert/strict";
import { after, test } from "node:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import type { MemoryRecord } from "@lifediary/memory";

/**
 * 永久删除（2026-11-13 归档管理对齐 ZCode 批A）服务端测试。
 *
 * 与 archive.test.ts 的隔离套路同款：先设 env 再动态 import（CHAT_META_PATH / DB_PATH
 * 在模块加载时读）。这里**起真 Harness + 真临时 SQLite**（LLM_PROVIDER=faux 只是为了让
 * readLlmConfig 不空，不真调模型；条目全部用 write submission 写入，零模型调用）——
 * SQLite 手术、维护互斥、映射文档清理、chat-meta 清理都走真实路径（mock 不许空转）。
 *
 * 忙态夹具：直接经 tx.doc(LiveDoc) 写 `run` 字段（内核注释"present exactly while busy"）。
 * 这是忙态的唯一事实源，写它等于把会话摆到"正在运行"的状态，不依赖模型时长、确定性。
 *
 * 没覆盖：批 C 的 http 探针（真起服务的端到端）；这里用 mountDurableDelete 的裸 Hono
 * app 覆盖端点行为本身。
 */

const root = mkdtempSync(join(tmpdir(), "lifediary-durable-delete-"));
process.env.AGENT_DB_PATH = join(root, "agent.sqlite");
process.env.AGENT_CHAT_META_PATH = join(root, "chat-meta.json");
process.env.AGENT_APPROVALS_PATH = join(root, "approvals.json");
process.env.AGENT_POLICY_PATH = join(root, "policy.json");
process.env.AGENT_GATE_AUDIT_PATH = join(root, "gate-blocks.jsonl");
process.env.AGENT_FLAGS_PATH = join(root, "agent-flags.json");
process.env.MEMORY_ENABLED = "false";
process.env.MEMORY_DB_PATH = join(root, "memory.db");
process.env.ATTACHMENTS_DIR = join(root, "attachments");
process.env.TASK_WORK_DIR = join(root, "task-work");
process.env.LIFEDIARY_DB_PATH = join(root, "lifediary.sqlite");
process.env.PARTNERS_DB_PATH = join(root, "partners.sqlite");
process.env.PARTNER_HOMES_ROOT = join(root, "partner-homes");
process.env.CHIEF_PARTNER = "false";
process.env.PROJECTS_DB_PATH = join(root, "projects.sqlite");
// 任务会话删除（2026-12-11 方案 B）：票据目录与派单回执库都落临时目录，
// 不碰仓库真实 runs/ 与 .data/delegations.sqlite。
process.env.CHANCELLOR_WORK_ROOT = join(root, "runs");
process.env.DELEGATIONS_DB_PATH = join(root, "delegations.sqlite");
mkdirSync(process.env.CHANCELLOR_WORK_ROOT, { recursive: true });
// 只为 readLlmConfig() 不空：faux 假模型，条目全走 write submission，零模型调用
process.env.LLM_PROVIDER = "faux";

// B7：agent → delegation 端口（测试不是发布代码，装真实实现）。
const { installRealAgentDelegationPort } = await import("../agent-delegation-port.test-support.ts");
installRealAgentDelegationPort();
// 任务会话删除端口：真实实现（Store / 回执库 / 专线缓存都走临时代码路径）。
const { installTaskChatDeletePort } = await import("../task-chat-delete-port.ts");
installTaskChatDeletePort();

const { BACKGROUND_CONTEXT: CTX } = await import("@earendil-works/chord/context");
const { LiveDoc } = await import("@earendil-works/pi-durable");
const session = await import("@lifediary/agent/agent/session.ts");
const lifecycle = await import("@lifediary/agent/agent/lifecycle.ts");
const durableDelete = await import("@lifediary/agent/agent/durable-delete.ts");
const { Chats, ChatKinds, ChatOrigins, ChatProjects } = await import("@lifediary/agent/agent/shared.ts");
const { openNodeSqliteDatabase } = await import("@earendil-works/pi-durable/storage/sqlite/node");
const { Store } = await import("@lifediary/chancellor/store");
const { findTicket } = await import("../ticket-locate.ts");
const { DelegationReceipts } = await import("../delegation-receipts.ts");
const { SqliteMemoryStore, scopeKey } = await import("@lifediary/memory");
const { renderFileManifest } = await import("@lifediary/shared");
const { purgePromotionSuggestionsByMemoryIds, insertPendingPromotion, markPromotionConfirmedCas } =
  await import("../promotion-store.ts");
const { setDurableDeletePurgePort } = await import("@lifediary/agent/agent/durable-delete-purge-port.ts");
const { DatabaseSync } = await import("node:sqlite");
setDurableDeletePurgePort({ purgePromotionRowsByMemoryIds: purgePromotionSuggestionsByMemoryIds });

after(async () => {
  // 收尾把 Harness / 惰性单例的句柄都交出来（Windows 下不关干净 rmSync 会 EPERM）
  try {
    await lifecycle.closeHarnessForMaintenance();
  } catch {
    /* 已关 */
  }
  try {
    const { partnersStore } = await import("@lifediary/agent/partner-rows.ts");
    partnersStore().close();
  } catch {
    /* 没开过 */
  }
  try {
    rmSync(root, { recursive: true, force: true });
  } catch {
    /* 个别句柄被系统延迟释放：临时目录留给 OS 清，不影响测试结论 */
  }
});

// ── 夹具工具 ─────────────────────────────────────────────

async function writeUserEntry(externalId: string, text: string, at = Date.now()): Promise<void> {
  const chat = await session.openChat(externalId);
  if (!chat) throw new Error(`夹具会话不存在: ${externalId}`);
  await chat.conversation.submit(
    {
      type: "write",
      entry: {
        kind: "pi.user",
        model: [{ role: "user", content: [{ type: "text", text }], timestamp: at }],
      },
    },
    CTX,
  );
}

/** 新建一个普通会话（worker 种类）并写一条 pi.user；返回对外/内部 id。 */
async function createWorkerChat(
  firstText: string,
  at = Date.now(),
): Promise<{ externalId: string; internalId: number }> {
  const chat = await session.openChat(undefined, undefined, "worker");
  if (!chat) throw new Error("夹具建会话失败（readLlmConfig 为空？）");
  await writeUserEntry(chat.externalId, firstText, at);
  return { externalId: chat.externalId, internalId: chat.internalId };
}

/** 任务票据夹具：写 ticket.json + chancellor 索引（listTickets 可见）。 */
function seedTicket(ticketId: string, status: string): void {
  const store = new Store(process.env.CHANCELLOR_WORK_ROOT!);
  try {
    store.saveTicket({
      id: ticketId,
      prompt: `任务 ${ticketId}`,
      status,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      options: {},
    } as never);
  } finally {
    store.close();
  }
}

/** 任务会话夹具：建 `task-<票号>` 主库会话 + 写一条正文。 */
async function createTaskChat(
  ticketId: string,
): Promise<{ externalId: string; internalId: number }> {
  const externalId = `task-${ticketId}`;
  const chat = await session.openOrCreateChat(externalId);
  if (!chat) throw new Error("夹具建任务会话失败");
  await writeUserEntry(externalId, `任务会话 ${ticketId}`);
  return { externalId, internalId: chat.internalId };
}

/** 派单簿记夹具：回执 / 作废位 / 死信各留一条，删除后应全清。 */
function seedReceipts(ticketId: string): InstanceType<typeof DelegationReceipts> {
  const receipts = new DelegationReceipts();
  const requestId = `req:${ticketId}`;
  receipts.begin(requestId, `fp:${ticketId}`, { explicit: true });
  receipts.accept(requestId, ticketId);
  receipts.cancelTicket(ticketId, null);
  receipts.recordDeadLetter({
    parentTicketId: ticketId,
    childTicketId: `${ticketId}-child`,
    childStatus: "done",
    note: "迟到的结果",
  });
  return receipts;
}

/** 从源会话 fork 一个子会话（带对外映射与 worker 种类，与新建会话的落表口径一致）。 */
async function forkWorker(sourceInternalId: number, newExternalId: string): Promise<number> {
  const harness = await lifecycle.getHarness();
  const source = await harness.conversation(sourceInternalId as never, CTX);
  if (!source) throw new Error("夹具源会话不存在");
  const view = await source.context(CTX);
  const at = view.entries.at(-1)?.id;
  if (!at) throw new Error("夹具源会话没有条目，不能 fork");
  const conversation = await source.fork(
    at,
    {
      ownership: { kind: "ownerless" },
      init: async (tx, conversationId) => {
        const chats = await tx.doc(Chats);
        chats.byExternal[newExternalId] = Number(conversationId);
        const kinds = await tx.doc(ChatKinds);
        kinds.byInternal[String(conversationId)] = "worker";
      },
    },
    CTX,
  );
  return Number(conversation.id);
}

/** 忙态夹具：写/清 `pi.live.run`（"present exactly while busy" 是内核注释原文）。 */
async function setFakeBusy(internalId: number, busy: boolean): Promise<void> {
  const harness = await lifecycle.getHarness();
  await harness.commit(async (tx) => {
    const live = await tx.doc(LiveDoc, internalId as never);
    if (busy) live.run = { taskId: 9_000_001 as never, inputs: [] as never, turns: 0 };
    else delete live.run;
  }, CTX);
}

async function chatMappings(): Promise<{
  chats: Record<string, number>;
  kinds: Record<string, string>;
  projects: Record<string, string>;
}> {
  const harness = await lifecycle.getHarness();
  const [chats, kinds, projects] = await Promise.all([
    harness.snapshot(Chats, CTX),
    harness.snapshot(ChatKinds, CTX),
    harness.snapshot(ChatProjects, CTX),
  ]);
  return {
    chats: { ...(chats?.byExternal ?? {}) },
    kinds: { ...(kinds?.byInternal ?? {}) },
    projects: { ...(projects?.byInternal ?? {}) },
  };
}

/** 裸 SQL 点名：按谓词计数（? 会被逐 id 替换），删除残留断言用。 */
async function countRowsWhere(table: string, where: string, ids: number[]): Promise<number> {
  const db = await openNodeSqliteDatabase(process.env.AGENT_DB_PATH!);
  try {
    let total = 0;
    for (const id of ids) {
      const row = await db.get<{ n: number }>(
        `SELECT COUNT(*) AS n FROM ${table} WHERE ${where.replace("?", "?")}`,
        id,
      );
      total += Number(row?.n ?? 0);
    }
    return total;
  } finally {
    await db.close();
  }
}

function readMetaFile(): Record<string, unknown> {
  return JSON.parse(readFileSync(process.env.AGENT_CHAT_META_PATH!, "utf8")) as Record<
    string,
    unknown
  >;
}

/** 非 worker 夹具（chief / task-）的对外 id：blocked 用例登记，删除用例断言"别的会话不动"。 */
const keptExternalIds: string[] = [];

// ── 纯函数：子树 BFS ─────────────────────────────────────

test("排他维护段：并发删除串行执行，后一段看到前一段的效果", async () => {
  const order: string[] = [];
  const first = lifecycle.runExclusiveMaintenance(async () => {
    order.push("a-start");
    await new Promise((resolve) => setTimeout(resolve, 20));
    order.push("a-end");
    return "a";
  });
  const second = lifecycle.runExclusiveMaintenance(async () => {
    order.push("b-start");
    return "b";
  });
  assert.deepEqual(await first, "a");
  assert.deepEqual(await second, "b");
  assert.deepEqual(order, ["a-start", "a-end", "b-start"], "b 必须等 a 出段才开始");
  // 段都结束：闸放行（active=false）
  assert.equal(lifecycle.harnessMaintenanceActive(), false);
  // 抛错的段不堵队列：下一段照常执行
  await assert.rejects(
    lifecycle.runExclusiveMaintenance(async () => {
      throw new Error("第一段炸了");
    }),
    /第一段炸了/,
  );
  const after = await lifecycle.runExclusiveMaintenance(async () => "ok");
  assert.equal(after, "ok");
});

test("子树 BFS：父→子→孙逐层收集、无父边的行跳过、坏 JSON 不炸", () => {
  const rows = [
    { id: 1, record: JSON.stringify({ id: 1 }) },
    { id: 2, record: JSON.stringify({ id: 2, parent: { conversationId: 1, at: 5 } }) },
    { id: 3, record: JSON.stringify({ id: 3, parent: { conversationId: 2, at: 9 } }) },
    { id: 4, record: JSON.stringify({ id: 4, parent: { conversationId: 3, at: 9 } }) },
    { id: 5, record: "不是 JSON" },
    { id: 6, record: JSON.stringify({ id: 6, parent: { conversationId: "坏类型" } }) },
    { id: 7, record: JSON.stringify({ id: 7, parent: { conversationId: 99, at: 1 } }) }, // 父在集合外
  ];
  const index = durableDelete.buildForkChildrenIndex(rows);
  // 根=1 的子树：1、2、3、4（5/6 没有有效父边；7 的父 99 不在子树，从 1 出发收不到）
  assert.deepEqual(durableDelete.forkSubtreeOf(index, 1), [1, 2, 3, 4]);
  // 独立根：只有自己
  assert.deepEqual(durableDelete.forkSubtreeOf(index, 7), [7]);
  assert.deepEqual(durableDelete.forkSubtreeOf(index, 3), [3, 4], "从中间节点出发收它下面的枝");
});

// ── busy 拒绝归档（任务1）────────────────────────────────

test("busy 拒绝归档：archiveChatGuarded 忙时 400，空闲照旧归档", async () => {
  const { externalId, internalId } = await createWorkerChat("busy-400 夹具会话");

  await setFakeBusy(internalId, true);
  const busy = await session.archiveChatGuarded(externalId);
  assert.equal(busy.ok, false, "运行中拒绝归档");
  if (!busy.ok) {
    assert.equal(busy.status, 400);
    assert.equal(busy.error, "conversation_busy");
    assert.equal(busy.message, "会话正在运行，请先停止再归档");
  }
  assert.deepEqual(session.chatMetaSummary(), { archived: 0 }, "拒绝时不得写归档");

  await setFakeBusy(internalId, false);
  const idle = await session.archiveChatGuarded(externalId);
  assert.deepEqual(idle, { ok: true }, "空闲照旧归档");
  assert.deepEqual(session.chatMetaSummary(), { archived: 1 });
});

// ── 预检 blocked（not-archived / kind / busy）──────────────

test("预检 blocked：not-archived（门槛第一）；kind（chief / task- / partner）；busy", async () => {
  // not-archived：普通 worker 会话没归档
  const fresh = await createWorkerChat("未归档不能删");
  const freshPreview = await durableDelete.previewChatDeletion(fresh.externalId);
  assert.ok(freshPreview.ok, "预检本身应当成功（blocked 是响应内的字段）");
  if (freshPreview.ok) {
    assert.equal(freshPreview.preview.blocked?.reason, "not-archived");
    assert.deepEqual(freshPreview.preview.subtree, [], "blocked 时子树名单为空数组");
  }

  // kind=chief：总管会话（缺项即 chief），归档了也拒
  const chief = await session.openChat(undefined);
  assert.ok(chief);
  await writeUserEntry(chief.externalId, "总管会话正文");
  keptExternalIds.push(chief.externalId);
  session.archiveChat(chief.externalId, 100);
  const chiefPreview = await durableDelete.previewChatDeletion(chief.externalId);
  assert.ok(chiefPreview.ok);
  if (chiefPreview.ok) {
    assert.equal(chiefPreview.preview.blocked?.reason, "kind");
    assert.match(chiefPreview.preview.blocked?.detail ?? "", /总管/);
  }

  // task-：任务会话（2026-12-11 方案 B）。单还在跑 → task_active；关掉回滚开关 → 原 kind。
  seedTicket("TST-1", "running");
  const task = await session.openOrCreateChat("task-TST-1");
  await writeUserEntry(task.externalId, "任务专线正文");
  keptExternalIds.push(task.externalId);
  session.archiveChat(task.externalId, 200);
  const taskPreview = await durableDelete.previewChatDeletion(task.externalId);
  assert.ok(taskPreview.ok);
  if (taskPreview.ok) {
    assert.equal(taskPreview.preview.blocked?.reason, "task_active");
    assert.match(taskPreview.preview.blocked?.detail ?? "", /先取消|等它结束/);
  }

  // 回滚开关：TASK_CHAT_DELETE=false → 任务会话回到 2026-11-18 的 kind 拒绝
  process.env.TASK_CHAT_DELETE = "false";
  try {
    const offPreview = await durableDelete.previewChatDeletion(task.externalId);
    assert.ok(offPreview.ok);
    if (offPreview.ok) {
      assert.equal(offPreview.preview.blocked?.reason, "kind");
      assert.match(offPreview.preview.blocked?.detail ?? "", /任务/);
    }
    const offDelete = await durableDelete.deleteChatForever(task.externalId);
    assert.equal(offDelete.ok, false, "开关关时删除也必须回到 kind 拒绝");
    if (!offDelete.ok) assert.equal(offDelete.blocked?.reason, "kind");
  } finally {
    delete process.env.TASK_CHAT_DELETE;
  }

  // kind=partner：执事专线（partner_session_links 决定，客户端不能自报）
  const partners = await import("@lifediary/agent/partner-rows.ts");
  const store = partners.partnersStore();
  const partner = store.create("删除测试执事");
  const partnerChat = await session.openChat(undefined);
  assert.ok(partnerChat);
  await writeUserEntry(partnerChat.externalId, "执事专线正文");
  keptExternalIds.push(partnerChat.externalId);
  store.linkSession({
    partnerId: partner.id,
    role: "canonical",
    routeKey: "canonical",
    sessionId: partnerChat.internalId,
  });
  session.archiveChat(partnerChat.externalId, 300);
  const partnerPreview = await durableDelete.previewChatDeletion(partnerChat.externalId);
  assert.ok(partnerPreview.ok);
  if (partnerPreview.ok) {
    assert.equal(partnerPreview.preview.blocked?.reason, "kind");
    assert.match(partnerPreview.preview.blocked?.detail ?? "", /执事/);
  }

  // busy：根会话忙
  const busyTarget = await createWorkerChat("忙会话不能删");
  session.archiveChat(busyTarget.externalId, 400);
  await setFakeBusy(busyTarget.internalId, true);
  const busyPreview = await durableDelete.previewChatDeletion(busyTarget.externalId);
  assert.ok(busyPreview.ok);
  if (busyPreview.ok) {
    assert.equal(busyPreview.preview.blocked?.reason, "busy");
    assert.match(busyPreview.preview.blocked?.detail ?? "", /正在运行/);
    assert.deepEqual(busyPreview.preview.subtree, []);
  }
  await setFakeBusy(busyTarget.internalId, false);
});

// ── 任务会话删除（2026-12-11 方案 B）────────────────────────

test("任务会话删除：已结束可删，级联票据 / 回执，别家不动", async () => {
  const ticketId = "T-TASK-DONE-1";
  const otherId = "T-TASK-KEEP-1";
  seedTicket(ticketId, "done");
  seedTicket(otherId, "done");
  const receipts = seedReceipts(ticketId);
  const { externalId } = await createTaskChat(ticketId);
  const other = await createTaskChat(otherId);
  session.archiveChat(externalId, 700);

  const preview = await durableDelete.previewChatDeletion(externalId);
  assert.ok(preview.ok);
  if (!preview.ok) return;
  assert.equal(preview.preview.blocked, undefined, "已结束的任务会话不应被 kind 挡住");

  const result = await durableDelete.deleteChatForever(externalId);
  assert.ok(result.ok, JSON.stringify(result));
  assert.equal(await session.openChat(externalId), null, "会话应已删");

  // 1) 票据目录与索引不可见；墓碑目录也收干净
  assert.equal(findTicket(process.env.CHANCELLOR_WORK_ROOT!, ticketId), null);
  assert.equal(existsSync(join(process.env.CHANCELLOR_WORK_ROOT!, ticketId)), false);
  const tombstones = readdirSync(process.env.CHANCELLOR_WORK_ROOT!).filter((name) =>
    name.startsWith(`${ticketId}.deleted-`),
  );
  assert.deepEqual(tombstones, [], "墓碑目录应已删除");
  const store = new Store(process.env.CHANCELLOR_WORK_ROOT!);
  try {
    const rows = store.listTickets(50);
    assert.equal(rows.some((row) => row.id === ticketId), false, "listTickets 不再有它");
    assert.equal(rows.some((row) => row.id === otherId), true, "别的票原样");
  } finally {
    store.close();
  }
  // 2b) 回执 / 作废位 / 死信全清
  assert.equal(receipts.lookup(`req:${ticketId}`), null, "回执清掉");
  assert.equal(receipts.isCanceled(ticketId), false, "作废位清掉");
  assert.deepEqual(receipts.listDeadLetters(ticketId), [], "死信清掉");

  // 2) 别的任务会话与票据不受影响
  assert.notEqual(await session.openChat(other.externalId), null);
  session.archiveChat(other.externalId, 701);
  const otherResult = await durableDelete.deleteChatForever(other.externalId);
  assert.ok(otherResult.ok);
});

test("无主库会话的任务票：归档后可预览并删除（只清票目录 / 回执 / chat-meta）", async () => {
  const ticketId = "T-TASK-NOSESSION-1";
  const externalId = `task-${ticketId}`;
  seedTicket(ticketId, "done");
  const receipts = seedReceipts(ticketId);
  assert.equal(await session.openChat(externalId), null, "夹具：主库没有 task-<id> 会话");

  // 未归档 → not-archived 拦下（与有会话任务同口径）
  const unarchived = await durableDelete.previewChatDeletion(externalId);
  assert.ok(unarchived.ok, JSON.stringify(unarchived));
  if (unarchived.ok) {
    assert.equal(unarchived.preview.blocked?.reason, "not-archived");
    assert.deepEqual(unarchived.preview.subtree, []);
  }
  session.archiveChat(externalId, 900);

  const preview = await durableDelete.previewChatDeletion(externalId);
  assert.ok(preview.ok, JSON.stringify(preview));
  if (preview.ok) {
    assert.equal(preview.preview.blocked, undefined);
    assert.deepEqual(preview.preview.subtree, []);
    assert.equal(preview.preview.estimate.conversations, 0);
  }

  const result = await durableDelete.deleteChatForever(externalId);
  assert.ok(result.ok, JSON.stringify(result));
  if (result.ok) {
    assert.deepEqual(result.deleted, { conversations: 0, entries: 0, tasks: 0, submissions: 0 });
  }
  assert.equal(findTicket(process.env.CHANCELLOR_WORK_ROOT!, ticketId), null, "票目录不可见");
  assert.equal(existsSync(join(process.env.CHANCELLOR_WORK_ROOT!, ticketId)), false);
  assert.equal(receipts.lookup(`req:${ticketId}`), null, "回执清掉");
  assert.equal(receipts.isCanceled(ticketId), false, "作废位清掉");
  const meta = readMetaFile();
  const archived = (meta.archived as string[]) ?? [];
  assert.equal(archived.includes(externalId), false, "chat-meta 归档痕迹清掉");
  assert.equal(await session.openChat(externalId), null, "不会为删除新建会话");
});

test("任务会话删除：还在办被拦；ticket 不存在的僵尸会话可删", async () => {
  const activeId = "T-TASK-ACTIVE-1";
  seedTicket(activeId, "needs_you");
  const active = await createTaskChat(activeId);
  session.archiveChat(active.externalId, 800);

  const blocked = await durableDelete.deleteChatForever(active.externalId);
  assert.equal(blocked.ok, false);
  if (!blocked.ok) {
    assert.equal(blocked.status, 400);
    assert.equal(blocked.error, "delete_blocked");
    assert.equal(blocked.blocked?.reason, "task_active");
    assert.match(blocked.blocked?.detail ?? "", /先取消|等它结束/);
  }
  assert.notEqual(await session.openChat(active.externalId), null, "被拦时会话不动");
  const stillThere = findTicket(process.env.CHANCELLOR_WORK_ROOT!, activeId);
  assert.ok(stillThere, "被拦时票据不动");
  stillThere.store.close();

  // ticket 不存在的僵尸任务会话：允许删，只清会话
  const zombieId = "T-TASK-ZOMBIE-1";
  const zombie = await createTaskChat(zombieId);
  session.archiveChat(zombie.externalId, 801);
  const zombiePreview = await durableDelete.previewChatDeletion(zombie.externalId);
  assert.ok(zombiePreview.ok);
  if (zombiePreview.ok) {
    assert.equal(zombiePreview.preview.blocked, undefined, "无票的僵尸会话可删");
  }
  const zombieResult = await durableDelete.deleteChatForever(zombie.externalId);
  assert.ok(zombieResult.ok, JSON.stringify(zombieResult));
  assert.equal(await session.openChat(zombie.externalId), null);
});

test("归档页永久删除：放行 side 副会话、清链接；有未归档子分支先拦", async () => {
  const partners = await import("@lifediary/agent/partner-rows.ts");
  const store = partners.partnersStore();
  const partner = store.create("副会话删除执事");
  const chat = await createWorkerChat("归档副会话");
  store.linkSession({
    partnerId: partner.id,
    role: "side",
    routeKey: chat.externalId,
    sessionId: chat.internalId,
  });
  session.archiveChat(chat.externalId, 500);

  const preview = await durableDelete.previewChatDeletion(chat.externalId);
  assert.ok(preview.ok);
  if (!preview.ok) return;
  assert.equal(preview.preview.blocked, undefined, "side 副会话不应被 kind 挡住");

  // 先造一条未归档子分支：应被 has-branches 拦下
  const harness = await lifecycle.getHarness();
  await harness.commit(async (tx) => {
    const origins = await tx.doc(ChatOrigins);
    origins.byExternal["side-child-probe"] = { source: chat.externalId, at: Date.now() };
  }, CTX);
  const blockedPreview = await durableDelete.previewChatDeletion(chat.externalId);
  assert.ok(blockedPreview.ok);
  if (blockedPreview.ok) {
    assert.equal(blockedPreview.preview.blocked?.reason, "has-branches");
  }
  // 撤掉子分支再删
  await harness.commit(async (tx) => {
    const origins = await tx.doc(ChatOrigins);
    delete origins.byExternal["side-child-probe"];
  }, CTX);

  const result = await durableDelete.deleteChatForever(chat.externalId);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(await session.openChat(chat.externalId), null, "会话应已删");
  assert.equal(store.linkOfSession(chat.internalId), null, "side 链接应清掉");
});

test("端点：未知名 404；开关关 400「永久删除已关闭」；删除 blocked 400", async () => {
  const app = new Hono();
  durableDelete.mountDurableDelete(app);

  const unknownPreview = await app.request("/api/v1/agent/chat/nope/deletion-preview");
  assert.equal(unknownPreview.status, 404);
  const unknownDelete = await app.request("/api/v1/agent/chat/nope/delete", { method: "POST" });
  assert.equal(unknownDelete.status, 404);

  // 开关关：两端点 400（回滚开关）
  process.env.CHAT_HARD_DELETE = "false";
  try {
    const offPreview = await app.request("/api/v1/agent/chat/x/deletion-preview");
    assert.equal(offPreview.status, 400);
    const offBody = (await offPreview.json()) as { message: string };
    assert.equal(offBody.message, "永久删除已关闭");
    const offDelete = await app.request("/api/v1/agent/chat/x/delete", { method: "POST" });
    assert.equal(offDelete.status, 400);
    const offDeleteBody = (await offDelete.json()) as { message: string };
    assert.equal(offDeleteBody.message, "永久删除已关闭");
  } finally {
    delete process.env.CHAT_HARD_DELETE;
  }

  // blocked 删除：未归档 → 400 + blocked 结构
  const fresh = await createWorkerChat("delete-blocked 夹具");
  const blocked = await app.request(`/api/v1/agent/chat/${fresh.externalId}/delete`, {
    method: "POST",
  });
  assert.equal(blocked.status, 400);
  const blockedBody = (await blocked.json()) as {
    error: string;
    message: string;
    blocked: { reason: string };
  };
  assert.equal(blockedBody.error, "delete_blocked");
  assert.equal(blockedBody.blocked.reason, "not-archived");
});

test("删除前重跑预检：预检通过后被恢复（状态漂移），执行拒绝 not-archived", async () => {
  const drift = await createWorkerChat("状态漂移夹具");
  session.archiveChat(drift.externalId, 500);
  const before = await durableDelete.previewChatDeletion(drift.externalId);
  assert.ok(before.ok);
  if (before.ok) assert.equal(before.preview.blocked, undefined, "预检应当通过");

  // 预检与执行之间被恢复：执行前重跑的预检必须挡下
  session.unarchiveChat(drift.externalId);
  const rejected = await durableDelete.deleteChatForever(drift.externalId);
  assert.ok(!rejected.ok, "漂移后执行必须拒绝");
  if (!rejected.ok) {
    assert.equal(rejected.blocked?.reason, "not-archived");
    assert.equal(rejected.status, 400);
  }

  // 数据没动：会话行还在
  assert.equal(await countRowsWhere("conversations", "id = ?", [drift.internalId]), 1);
  session.archiveChat(drift.externalId, 600);
});

// ── 全量删除：子树连根删 + 计数 + 无残留 ──────────────────

test("永久删除：预检形状、执行计数、映射与 chat-meta 无残留、搜索源不含它", async () => {
  // 子树：W → C1 → C2（父→子→孙，fork 边真实存在于 conversations.record）
  const W = await createWorkerChat("唯一锚点词 zanzibar77：根会话第一句", 1_000);
  await writeUserEntry(W.externalId, "根会话第二句", 2_000);
  const C1 = randomUUID();
  const c1Internal = await forkWorker(W.internalId, C1);
  await writeUserEntry(C1, "分叉一自己的一句", 3_000);
  const C2 = randomUUID();
  const c2Internal = await forkWorker(c1Internal, C2);
  await writeUserEntry(C2, "分叉二自己的一句", 4_000);

  const before = await chatMappings();
  assert.equal(before.chats[W.externalId], W.internalId);
  assert.equal(before.chats[C1], c1Internal);
  assert.equal(before.chats[C2], c2Internal);
  assert.equal(before.kinds[String(W.internalId)], "worker");
  assert.equal(before.kinds[String(c1Internal)], "worker");
  assert.equal(before.kinds[String(c2Internal)], "worker");

  // 项目归属夹具（清 ChatProjects 条目的断言面）
  const harness = await lifecycle.getHarness();
  await harness.commit(async (tx) => {
    const projects = await tx.doc(ChatProjects);
    projects.byInternal[String(W.internalId)] = "project-del-1";
    projects.byInternal[String(c1Internal)] = "project-del-1";
  }, CTX);

  // chat-meta 夹具：三个都归档 + 标题 + C1 还带一个置顶
  session.archiveChat(W.externalId, 10_000);
  session.archiveChat(C1, 11_000);
  session.archiveChat(C2, 12_000);
  session.renameChat(W.externalId, "要删的根会话");
  session.pinChat(C1, true);

  // 预检形状（非 blocked）：名单含整棵子树 + estimate
  const preview = await durableDelete.previewChatDeletion(W.externalId);
  assert.ok(preview.ok);
  if (!preview.ok) return;
  const p = preview.preview;
  assert.equal(p.conversationId, W.externalId);
  assert.equal(p.title, "要删的根会话");
  assert.equal(p.rounds, 2, "根会话两条用户消息 = 2 轮");
  assert.ok(p.lastAt > 0);
  assert.equal(p.archivedAt, 10_000);
  assert.equal(p.blocked, undefined);
  assert.deepEqual(
    p.subtree.map((node) => node.conversationId).sort(),
    [W.externalId, C1, C2].sort(),
    "子树名单 = 根 + 两级分叉",
  );
  assert.equal(p.estimate.conversations, 3);
  assert.equal(p.estimate.entries, 4, "根2 + 分叉一1 + 分叉二1（fork 不复制 entries）");
  assert.equal(p.estimate.submissions, 4, "每条 write submission 一行");
  assert.equal(p.estimate.tasks, 0, "夹具没有定时任务");

  // 执行
  const result = await durableDelete.deleteChatForever(W.externalId);
  assert.ok(result.ok, `删除应成功：${result.ok ? "" : JSON.stringify(result)}`);
  if (!result.ok) return;
  assert.deepEqual(result.deleted, { conversations: 3, entries: 4, tasks: 0, submissions: 4 });

  // durable 残留：conversations / entries / 会话作用域文档全空
  const subtreeIds = [W.internalId, c1Internal, c2Internal];
  assert.equal(await countRowsWhere("conversations", "id = ?", subtreeIds), 0);
  assert.equal(await countRowsWhere("entries", "conversation_id = ?", subtreeIds), 0);
  assert.equal(
    await countRowsWhere("documents", "scope_kind = 'conversation' AND owner_id = ?", subtreeIds),
    0,
    "会话作用域文档（pi.agent / pi.live…）一并清掉",
  );

  // 三张映射：子树条目清光，别的会话原样
  const after = await chatMappings();
  for (const externalId of [W.externalId, C1, C2]) {
    assert.equal(after.chats[externalId], undefined, `Chats 不再有 ${externalId.slice(0, 8)}…`);
  }
  for (const internalId of subtreeIds) {
    assert.equal(after.kinds[String(internalId)], undefined, "ChatKinds 条目清掉");
    assert.equal(after.projects[String(internalId)], undefined, "ChatProjects 条目清掉");
  }
  for (const externalId of keptExternalIds) {
    assert.notEqual(after.chats[externalId], undefined, `别的会话映射还在：${externalId.slice(0, 8)}…`);
  }

  // chat-meta：四组痕迹全清，别的条目不动
  const meta = readMetaFile();
  const archived = (meta.archived as string[]) ?? [];
  const titles = (meta.titles as Record<string, string>) ?? {};
  const pins = (meta.pins as string[]) ?? [];
  const archivedAt = (meta.archivedAt as Record<string, number>) ?? {};
  for (const externalId of [W.externalId, C1, C2]) {
    assert.equal(archived.includes(externalId), false);
    assert.equal(externalId in titles, false);
    assert.equal(externalId in archivedAt, false);
    assert.equal(pins.includes(externalId), false);
  }
  for (const externalId of keptExternalIds) {
    assert.ok(archived.includes(externalId), "别的会话的归档记录不动");
  }

  // 搜索源（枚举面 = Chats 映射）不再含它：唯一锚点词搜不到；被删会话按 id 打不开
  const hits = await session.searchTranscripts("zanzibar77");
  assert.deepEqual(hits, [], "映射清了，搜索自动不含被删会话");
  assert.equal(await session.openChat(W.externalId), null);
  assert.equal(await session.openChat(C1), null);

  // 删除后 harness 照常工作：chief / task- 还能解析
  for (const externalId of keptExternalIds) {
    assert.notEqual(await session.openChat(externalId), null);
  }
});

test("自愈：chat-meta 里指向已不存在会话的孤儿被清掉（清库残留）", async () => {
  const { externalId } = await createWorkerChat("自愈测试：真实会话");
  session.archiveChat(externalId);

  // 手工塞孤儿（模拟清库后 chat-meta 没跟着清）：归档 / 置顶 / 改名三处各留一条
  const metaPath = process.env.AGENT_CHAT_META_PATH as string;
  const meta = JSON.parse(readFileSync(metaPath, "utf8")) as {
    titles: Record<string, string>;
    archived: string[];
    archivedAt: Record<string, number>;
    pins: string[];
  };
  meta.archived.push("ghost-archived-1", "ghost-archived-2");
  meta.archivedAt["ghost-archived-1"] = Date.now();
  meta.pins.push("ghost-pinned-1");
  meta.titles["ghost-titled-1"] = "已删会话";
  writeFileSync(metaPath, JSON.stringify(meta, null, 2), "utf8");

  const removed = await session.pruneChatMetaOrphans();
  assert.equal(removed, 4, "剔除 2 条归档 + 1 条置顶 + 1 条改名");

  const after = JSON.parse(readFileSync(metaPath, "utf8")) as typeof meta;
  // 前面的用例共用同一个 chat-meta，所以只钉"孤儿被清、真实条目还在"，不断言全数组
  assert.ok(after.archived.includes(externalId), "真实存在的归档保留");
  assert.equal(after.archived.includes("ghost-archived-1"), false, "孤儿归档清掉");
  assert.equal(after.archived.includes("ghost-archived-2"), false, "孤儿归档清掉");
  assert.equal(after.pins.includes("ghost-pinned-1"), false, "孤儿置顶清掉");
  assert.equal(after.titles["ghost-titled-1"], undefined, "孤儿改名胜清");
  assert.equal(after.archivedAt["ghost-archived-1"], undefined, "孤儿归档时间清掉");

  // 幂等：没有孤儿时返回 0，不写文件
  assert.equal(await session.pruneChatMetaOrphans(), 0);
  session.unarchiveChat(externalId);
});

// ── 永久删除真删（2026-12-21）：record_ids / 会话记忆 / 附件 / task-work ──

function memoryRecord(id: string, scope: string, content: string): MemoryRecord {
  return {
    id,
    kind: "fact",
    scope,
    content,
    importance: 0.5,
    veracity: "stated",
    source: "test",
    createdAt: new Date().toISOString(),
    validUntil: null,
    supersededBy: null,
    recallCount: 0,
    lastRecalledAt: null,
  };
}

async function recordIdsCount(ids: number[]): Promise<number> {
  if (ids.length === 0) return 0;
  const db = await openNodeSqliteDatabase(process.env.AGENT_DB_PATH!);
  try {
    let total = 0;
    for (let index = 0; index < ids.length; index += 400) {
      const chunk = ids.slice(index, index + 400);
      const row = await db.get<{ n: number }>(
        `SELECT COUNT(*) AS n FROM record_ids WHERE id IN (${chunk.map(() => "?").join(",")})`,
        ...chunk,
      );
      total += Number(row?.n ?? 0);
    }
    return total;
  } finally {
    await db.close();
  }
}

test("永久删除真删：record_ids / 会话 scope 记忆 / 附件 / 晋升建议清掉，共享 scope 与别的引用不动", async () => {
  const W = await createWorkerChat("真删根会话第一句");
  const C1 = randomUUID();
  const c1Internal = await forkWorker(W.internalId, C1);
  const keeper = await createWorkerChat("真删保留会话");
  session.archiveChat(W.externalId, 20_000);
  session.archiveChat(C1, 20_001);

  // 1) record_ids 夹具：收集待删会话 / entries / documents / submissions 的 id
  const agentDb = await openNodeSqliteDatabase(process.env.AGENT_DB_PATH!);
  let deletedIds: number[] = [];
  try {
    const entryRows = await agentDb.all<{ id: number }>(
      "SELECT id FROM entries WHERE conversation_id IN (?, ?)",
      W.internalId,
      c1Internal,
    );
    const docRows = await agentDb.all<{ id: number }>(
      "SELECT id FROM documents WHERE scope_kind = 'conversation' AND owner_id IN (?, ?)",
      W.internalId,
      c1Internal,
    );
    const submissionRows = await agentDb.all<{ id: number }>(
      "SELECT id FROM submissions WHERE conversation_id IN (?, ?)",
      W.internalId,
      c1Internal,
    );
    deletedIds = [
      W.internalId,
      c1Internal,
      ...entryRows.map((row) => Number(row.id)),
      ...docRows.map((row) => Number(row.id)),
      ...submissionRows.map((row) => Number(row.id)),
    ];
  } finally {
    await agentDb.close();
  }
  assert.ok(deletedIds.length > 4);
  assert.ok((await recordIdsCount(deletedIds)) > 0, "删除前 record_ids 有这些行");
  const keeperIds = [keeper.internalId];
  assert.ok((await recordIdsCount(keeperIds)) > 0);

  // 2) 会话 scope 记忆 + document + FTS + 晋升建议夹具
  const wScope = scopeKey({ type: "session", id: String(W.internalId) });
  const cScope = scopeKey({ type: "session", id: String(c1Internal) });
  const keepScope = scopeKey({ type: "session", id: String(keeper.internalId) });
  const sharedScopes = ["global", "partner:partner-1", "project:project-1", "day:2026-12-21", "topic:topic-1"];
  const memoryStore = new SqliteMemoryStore(process.env.MEMORY_DB_PATH!);
  try {
    memoryStore.put(memoryRecord("m-w", wScope, "要删的根会话记忆"));
    memoryStore.put(memoryRecord("m-c", cScope, "要删的子会话记忆"));
    memoryStore.put(memoryRecord("m-keep", keepScope, "保留会话的记忆"));
    sharedScopes.forEach((scope, index) =>
      memoryStore.put(memoryRecord(`m-shared-${index}`, scope, `共享记忆 ${scope}`)),
    );
    memoryStore.putDocument({
      id: "doc-w",
      scope: wScope,
      title: "要删原文",
      content: "要删原文正文",
      source: "test",
      sourceRef: null,
      sha256: null,
      chars: 6,
      createdAt: new Date().toISOString(),
      updatedAt: null,
    });
    memoryStore.putDocument({
      id: "doc-shared",
      scope: "project:project-1",
      title: "共享原文",
      content: "共享原文正文",
      source: "test",
      sourceRef: null,
      sha256: null,
      chars: 6,
      createdAt: new Date().toISOString(),
      updatedAt: null,
    });
  } finally {
    memoryStore.close();
  }
  const promotionIdBySource = insertPendingPromotion({
    id: randomUUID(),
    scope: "global",
    sourceId: "m-w",
    sourceKind: "fact",
    targetKind: "preference",
    content: "晋升源命中",
    evidence: {},
  });
  const promotionIdBySourceKeep = insertPendingPromotion({
    id: randomUUID(),
    scope: "global",
    sourceId: "m-keep",
    sourceKind: "fact",
    targetKind: "preference",
    content: "晋升源保留",
    evidence: {},
  });
  const promotionIdByResult = insertPendingPromotion({
    id: randomUUID(),
    scope: "global",
    sourceId: "other-source",
    sourceKind: "fact",
    targetKind: "preference",
    content: "晋升结果命中",
    evidence: {},
  });
  assert.equal(markPromotionConfirmedCas(promotionIdByResult, "m-c", new Date().toISOString()), true);

  // 3) 附件夹具：只被删会话引用 / 被保留会话共享引用 / attachmentsDir 之外的用户自选路径
  mkdirSync(process.env.ATTACHMENTS_DIR!, { recursive: true });
  const fileOnly = join(process.env.ATTACHMENTS_DIR!, "hash-only.txt");
  const fileShared = join(process.env.ATTACHMENTS_DIR!, "hash-shared.txt");
  const fileOutside = join(root, "user-picked.txt");
  writeFileSync(fileOnly, "only", "utf8");
  writeFileSync(fileShared, "shared", "utf8");
  writeFileSync(fileOutside, "outside", "utf8");
  await writeUserEntry(
    W.externalId,
    renderFileManifest([
      { path: fileOnly, name: "only.txt" },
      { path: fileShared, name: "shared.txt" },
      { path: fileOutside, name: "user.txt" },
    ]),
  );
  await writeUserEntry(
    keeper.externalId,
    renderFileManifest([{ path: fileShared, name: "shared.txt" }]),
  );

  const result = await durableDelete.deleteChatForever(W.externalId);
  assert.ok(result.ok, JSON.stringify(result));

  // record_ids：被删 id 全部清掉，保留会话还在
  assert.equal(await recordIdsCount(deletedIds), 0, "被删 conversation/entry/submission/document 的 record_ids 行全清");
  assert.ok((await recordIdsCount(keeperIds)) > 0, "别的会话 record_ids 不动");

  // 记忆：只删 session:<子树 id>；其它 scope / document / FTS 保留
  const checkStore = new SqliteMemoryStore(process.env.MEMORY_DB_PATH!);
  try {
    assert.equal(checkStore.count(wScope), 0);
    assert.equal(checkStore.count(cScope), 0);
    assert.equal(checkStore.countDocuments(wScope), 0);
    assert.equal(checkStore.count(keepScope), 1, "别的会话 scope 不动");
    for (const scope of sharedScopes) {
      assert.equal(checkStore.count(scope), 1, `共享 scope 不动：${scope}`);
    }
    assert.equal(checkStore.countDocuments("project:project-1"), 1, "共享原文档案不动");
  } finally {
    checkStore.close();
  }
  const memoryDb = new DatabaseSync(process.env.MEMORY_DB_PATH!);
  try {
    const row = memoryDb
      .prepare("SELECT COUNT(*) AS n FROM memory_fts WHERE content_id IN (?, ?)")
      .get("m-w", "m-c") as { n: number };
    assert.equal(Number(row.n), 0, "被删记忆的 FTS 镜像行清掉");
  } finally {
    memoryDb.close();
  }
  // 晋升建议行：source_id / result_id 命中被删记忆 id 的清掉，别的保留
  const storageDb = new DatabaseSync(process.env.LIFEDIARY_DB_PATH!);
  try {
    const gone = storageDb
      .prepare("SELECT id FROM memory_promotion_suggestions WHERE id IN (?, ?)")
      .all(promotionIdBySource, promotionIdByResult) as Array<{ id: string }>;
    assert.deepEqual(gone, [], "指向被删记忆 id 的晋升建议行清掉");
    const kept = storageDb
      .prepare("SELECT id FROM memory_promotion_suggestions WHERE id = ?")
      .get(promotionIdBySourceKeep) as { id: string } | undefined;
    assert.ok(kept, "别的晋升建议行保留");
  } finally {
    storageDb.close();
  }

  // 附件：只被删会话引用的删掉；共享引用 / 目录外路径保留
  assert.equal(existsSync(fileOnly), false, "attachmentsDir 内且无剩余引用 → 删");
  assert.equal(existsSync(fileShared), true, "别的会话仍引用同一路径 → 不删");
  assert.equal(existsSync(fileOutside), true, "attachmentsDir 之外的用户路径 → 不删");
  assert.notEqual(await session.openChat(keeper.externalId), null);
});

test("任务会话删除清 task-work jsonl；开关关时回到只删账本", async () => {
  const workDir = process.env.TASK_WORK_DIR!;
  mkdirSync(workDir, { recursive: true });
  const ticketId = "T-PURGE-ON-1";
  const otherTicketId = "T-PURGE-KEEP-1";
  seedTicket(ticketId, "done");
  seedTicket(otherTicketId, "done");
  const task = await createTaskChat(ticketId);
  session.archiveChat(task.externalId, 30_000);
  const workFile = join(workDir, `${ticketId}.jsonl`);
  const otherWorkFile = join(workDir, `${otherTicketId}.jsonl`);
  writeFileSync(workFile, '{"type":"tool","state":"done"}\n', "utf8");
  writeFileSync(otherWorkFile, '{"type":"tool","state":"done"}\n', "utf8");
  const onResult = await durableDelete.deleteChatForever(task.externalId);
  assert.ok(onResult.ok, JSON.stringify(onResult));
  assert.equal(existsSync(workFile), false, "任务删除清掉本票 task-work jsonl");
  assert.equal(existsSync(otherWorkFile), true, "别的票 task-work 不动");

  // 回滚开关：CHAT_HARD_DELETE_PURGE=false → record_ids / 会话记忆 / 附件 / task-work 全留，
  // 只删会话账本与任务票据收尾。
  const offTicketId = "T-PURGE-OFF-1";
  seedTicket(offTicketId, "done");
  const offTask = await createTaskChat(offTicketId);
  session.archiveChat(offTask.externalId, 30_001);
  const offWorkFile = join(workDir, `${offTicketId}.jsonl`);
  writeFileSync(offWorkFile, '{"type":"tool","state":"done"}\n', "utf8");
  const offScope = scopeKey({ type: "session", id: String(offTask.internalId) });
  const offMemory = new SqliteMemoryStore(process.env.MEMORY_DB_PATH!);
  try {
    offMemory.put(memoryRecord("m-off", offScope, "开关关时保留的记忆"));
  } finally {
    offMemory.close();
  }
  mkdirSync(process.env.ATTACHMENTS_DIR!, { recursive: true });
  const offAttachment = join(process.env.ATTACHMENTS_DIR!, "hash-off.txt");
  writeFileSync(offAttachment, "off", "utf8");
  await writeUserEntry(
    offTask.externalId,
    renderFileManifest([{ path: offAttachment, name: "off.txt" }]),
  );
  const offDb = await openNodeSqliteDatabase(process.env.AGENT_DB_PATH!);
  let offRecordIds: number[] = [];
  try {
    const entryRows = await offDb.all<{ id: number }>(
      "SELECT id FROM entries WHERE conversation_id = ?",
      offTask.internalId,
    );
    offRecordIds = [offTask.internalId, ...entryRows.map((row) => Number(row.id))];
  } finally {
    await offDb.close();
  }
  assert.ok((await recordIdsCount(offRecordIds)) > 0);

  process.env.CHAT_HARD_DELETE_PURGE = "false";
  try {
    const offResult = await durableDelete.deleteChatForever(offTask.externalId);
    assert.ok(offResult.ok, JSON.stringify(offResult));
    assert.equal(await session.openChat(offTask.externalId), null, "会话账本仍照旧删");
    assert.ok((await recordIdsCount(offRecordIds)) > 0, "开关关：record_ids 孤儿行保留");
    const keptMemory = new SqliteMemoryStore(process.env.MEMORY_DB_PATH!);
    try {
      assert.equal(keptMemory.count(offScope), 1, "开关关：会话 scope 记忆保留");
    } finally {
      keptMemory.close();
    }
    assert.equal(existsSync(offAttachment), true, "开关关：附件文件保留");
    assert.equal(existsSync(offWorkFile), true, "开关关：task-work jsonl 保留");
  } finally {
    delete process.env.CHAT_HARD_DELETE_PURGE;
  }
});
