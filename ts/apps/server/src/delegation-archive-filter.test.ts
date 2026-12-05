import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { Hono } from "hono";

/**
 * 归档任务专线不进票据列表（2026-12-05）。
 *
 * 口径：chat-meta.archived 含 `task-<票号>` → `GET /api/v1/tickets` 不返回该单；
 * 详情 `GET /api/v1/tickets/:id` 不受影响；`TICKETS_HIDE_ARCHIVED=false` 回到不过滤。
 *
 * CHAT_META_PATH 在 session-meta 模块加载时读取，所以先设 env 再动态 import
 * （与 archive.test.ts / task-chat-index.test.ts 同款）。
 */

const root = mkdtempSync(join(tmpdir(), "lifediary-tickets-archive-"));
const metaPath = join(root, "chat-meta.json");
process.env.AGENT_CHAT_META_PATH = metaPath;
process.env.DELEGATIONS_DB_PATH = join(root, "delegations.sqlite");

const { mountDelegationApi } = await import("./delegation-mount.ts");
const { Store } = await import("../../../packages/chancellor/src/store.ts");
type Ticket = import("../../../packages/chancellor/src/types.ts").Ticket;

function makeTicket(id: string, workRoot: string): Ticket {
	const now = new Date().toISOString();
	return {
		id,
		prompt: "测试任务",
		status: "dispatching",
		created_at: now,
		updated_at: now,
		options: { dry: true, maxTasks: 8, workRoot },
	};
}

test("列表：归档任务专线的单消失，详情仍可看；开关关闭时回到不过滤", async () => {
	const workRoot = join(root, "runs");
	const store = new Store(workRoot);
	store.saveTicket(makeTicket("T-visible", workRoot));
	store.saveTicket(makeTicket("T-archived", workRoot));
	store.close();
	writeFileSync(
		metaPath,
		JSON.stringify({ archived: ["task-T-archived"], archivedAt: { "task-T-archived": Date.now() } }),
		"utf8",
	);

	const app = new Hono();
	mountDelegationApi(app, { workRoot });

	const listIds = async (): Promise<string[]> => {
		const response = await app.request("/api/v1/tickets");
		assert.equal(response.status, 200);
		const body = (await response.json()) as { tickets: Array<{ id: string }> };
		return body.tickets.map((ticket) => ticket.id).sort();
	};

	assert.deepEqual(await listIds(), ["T-visible"], "归档的任务专线应从列表消失");

	const detail = await app.request("/api/v1/tickets/T-archived");
	assert.equal(detail.status, 200, "详情端点不判归档：老链接仍可看");

	process.env.TICKETS_HIDE_ARCHIVED = "false";
	try {
		assert.deepEqual(await listIds(), ["T-archived", "T-visible"], "开关关闭时两张都在");
	} finally {
		delete process.env.TICKETS_HIDE_ARCHIVED;
	}

	// 复位后仍按默认开走过滤（同进程内多请求不缓存判定）
	assert.deepEqual(await listIds(), ["T-visible"]);
});

after(() => {
	try {
		rmSync(root, { recursive: true, force: true });
	} catch {
		/* Windows 句柄延迟释放：留给系统清 */
	}
});
