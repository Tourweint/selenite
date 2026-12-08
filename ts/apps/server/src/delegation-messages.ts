import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

/**
 * 派活留言（2026-11-07）。
 *
 * 存在的理由：现在总管派活走的是 `spawn --requirement=<原文>`，需求只是
 * `ticket.json.prompt` 里的一段裸文本——**看不出是谁发的、什么时候发的**，
 * 更没有一个"这是一条对我说的话"的位置。用户打开任务时想要的是"总管说过什么"，
 * 拿到的却是一段孤立的需求描述。
 *
 * 这里把派活落成**一条留言**（发送者 + 时间 + 正文），与 cindy 的
 * `[From Orca Lead]` 是同一个心智，只是不试图改 chancellor 的 CLI：
 * 那条链路是跨仓契约，而且 CLI 承载不了"会话"这个概念。
 *
 * 刻意不做：**不伪造** `pi.user` 进任务会话。2026-11-08 扫尾批 8g 起任务有了
 * 专线会话（`task-<票号>`），但留言仍走这张表、会话里的留言走 `pi.assistant`
 * 镜像条目；只有主人自己在任务详情里说的那句话才是真正的 `pi.user`。
 * 留言是**旁路记录**，只读展示，不改变派单语义。
 *
 * 与回执/死信同库（`delegations.sqlite`）：同一类簿记，少一个文件、少一处备份。
 */

const DEFAULT_DB_PATH = ".data/delegations.sqlite";

/** 一条留言的方向：out = 派出去的话，in = 交回来的结论，system = 过程里的机动说明。 */
export type DelegationMessageDirection = "out" | "in" | "system";

/** 发送者类型。worker 只出现在 in（结论由谁交回）。 */
export type DelegationSenderKind = "chief" | "partner" | "worker" | "system";

/**
 * in 留言的送达记账（2026-11-15 回信送达兜底，方案 §A）：
 * 0 = 待送达（settle 落行时的初态，写回会话成功才销账）；
 * 1 = 已送达；2 = 跳过（会话已不存在 / 按设计不写回——补送也不会成功，不再扫）。
 * 老库历史行默认 1，升级不触发批量补送。
 */
export type DeliveryState = 0 | 1 | 2;

export interface DelegationMessage {
	ticketId: string;
	direction: DelegationMessageDirection;
	fromKind: DelegationSenderKind;
	/** 展示名（总管 / 执事名 / worker 的 slug）；system 可为空。 */
	fromName: string;
	body: string;
	createdAt: string;
	/**
	 * 对应 Agent 消息 id（2026-12-08 双向消息 P1，纯增量）：新消息路径与
	 * `agent.message` 共享同一个 id；老库历史行 / 旧路径为缺省（不出现）。
	 */
	messageId?: string;
}

/** 单条正文上限：派活原文本来就由 chancellor 限长，这里再兜一层防表被撑爆。 */
const BODY_LIMIT = 20_000;

export class DelegationMessages {
	private readonly db: DatabaseSync;

	constructor(path: string = process.env.DELEGATIONS_DB_PATH?.trim() || DEFAULT_DB_PATH) {
		mkdirSync(dirname(resolve(path)), { recursive: true });
		this.db = new DatabaseSync(path);
		this.db.exec(`
			CREATE TABLE IF NOT EXISTS delegation_messages (
				id         INTEGER PRIMARY KEY AUTOINCREMENT,
				ticket_id  TEXT NOT NULL,
				direction  TEXT NOT NULL,
				from_kind  TEXT NOT NULL,
				from_name  TEXT NOT NULL DEFAULT '',
				body       TEXT NOT NULL,
				created_at TEXT NOT NULL,
				delivered  INTEGER NOT NULL DEFAULT 1,
				message_id TEXT NOT NULL DEFAULT ''
			);
			CREATE INDEX IF NOT EXISTS idx_delegation_messages_ticket
				ON delegation_messages (ticket_id, id);
		`);
		this.migrateDeliveredColumn();
		this.migrateMessageIdColumn();
	}

	/**
	 * 送达记账列（2026-11-15 回信送达兜底）：老库补 `delivered` 列。
	 * 默认 1 = 已送达——升级时历史留言不触发批量补送；只有结算链路显式写 0 的
	 * "待送达"行才参与启动扫描。方案见 docs/设计方案/2026-11-15-派活回信送达兜底.
	 */
	private migrateDeliveredColumn(): void {
		const columns = this.db.prepare("PRAGMA table_info(delegation_messages)").all() as Array<
			Record<string, unknown>
		>;
		if (columns.some((column) => column.name === "delivered")) return;
		this.db.exec("ALTER TABLE delegation_messages ADD COLUMN delivered INTEGER NOT NULL DEFAULT 1");
	}

	/**
	 * 消息 id 列（2026-12-08 双向消息 P1）：老库补 `message_id`，历史行为空串
	 * （空串 = 不参与幂等去重，老数据原样保留）。列只加不改，旧读侧零影响。
	 */
	private migrateMessageIdColumn(): void {
		const columns = this.db.prepare("PRAGMA table_info(delegation_messages)").all() as Array<
			Record<string, unknown>
		>;
		if (!columns.some((column) => column.name === "message_id")) {
			this.db.exec("ALTER TABLE delegation_messages ADD COLUMN message_id TEXT NOT NULL DEFAULT ''");
		}
		// 幂等索引无条件建（新库建表时列已存在，也要走到这里）。
		this.db.exec(`
			CREATE UNIQUE INDEX IF NOT EXISTS idx_delegation_messages_message_id
				ON delegation_messages (ticket_id, message_id) WHERE message_id <> ''
		`);
	}

	/**
	 * 追加一条留言。
	 *
	 * 幂等口径：**默认不去重**——同一次派单可能先落"受理中"再落"单号已定"，
	 * 那本来就是两条不同时刻的簿记；读侧按 id 排序原样展示。
	 *
	 * 2026-12-08 双向消息 P1：带非空 `messageId` 时按 `(ticket_id, message_id)`
	 * 幂等——同一封消息双写（agent.message + 兼容表）只留一行，重复调用返回
	 * 已有行 id，**不删历史行**。
	 *
	 * 写失败只抛给调用方决定——宿主的派单主链路不该因为簿记失败而中断，
	 * 所以 `delegation.ts` 那边是 catch 后告警，不是让派单失败。
	 *
	 * 返回自增行 id（2026-11-15 送达记账用）；不需要的调用方照旧忽略返回值。
	 */
	append(
		message: DelegationMessage,
		options: { delivered?: DeliveryState; messageId?: string } = {},
	): number {
		const messageId = (options.messageId ?? message.messageId ?? "").trim();
		if (messageId) {
			const existing = this.db
				.prepare(
					`SELECT id FROM delegation_messages
					 WHERE ticket_id = ? AND message_id = ? LIMIT 1`,
				)
				.get(message.ticketId, messageId) as { id?: unknown } | undefined;
			if (existing && existing.id !== undefined) return Number(existing.id);
		}
		const result = this.db
			.prepare(
				`INSERT INTO delegation_messages
				 (ticket_id, direction, from_kind, from_name, body, created_at, delivered, message_id)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				message.ticketId,
				message.direction,
				message.fromKind,
				message.fromName.slice(0, 120),
				message.body.slice(0, BODY_LIMIT),
				message.createdAt,
				options.delivered ?? 1,
				messageId,
			);
		return Number(result.lastInsertRowid);
	}

	/**
	 * 送达销账（2026-11-15 回信送达兜底）。只对 direction='in' 的行生效——
	 * out / system 是旁路记录，不参与补送。
	 */
	markDelivery(id: number, state: DeliveryState): void {
		this.db
			.prepare(
				`UPDATE delegation_messages SET delivered = ? WHERE id = ? AND direction = 'in'`,
			)
			.run(state, id);
	}

	/** 待送达的结论行（delivered=0），按落库顺序；上限 200 防一次扫爆。 */
	listUndelivered(): Array<{ id: number; ticketId: string; body: string; createdAt: string }> {
		const rows = this.db
			.prepare(
				`SELECT id, ticket_id, body, created_at FROM delegation_messages
				 WHERE direction = 'in' AND delivered = 0 ORDER BY id LIMIT 200`,
			)
			.all() as Array<Record<string, unknown>>;
		return rows.map((row) => ({
			id: Number(row.id ?? 0),
			ticketId: String(row.ticket_id ?? ""),
			body: String(row.body ?? ""),
			createdAt: String(row.created_at ?? ""),
		}));
	}

	/** 一张单的全部留言，按落库顺序（先进先出）。没有记录 = 空数组，不是错误。 */
	list(ticketId: string): DelegationMessage[] {
		const rows = this.db
			.prepare(
				`SELECT ticket_id, direction, from_kind, from_name, body, created_at, message_id
				 FROM delegation_messages WHERE ticket_id = ? ORDER BY id`,
			)
			.all(ticketId) as Array<Record<string, unknown>>;
		return rows.map((row) => {
			const messageId = String(row.message_id ?? "");
			return {
				ticketId: String(row.ticket_id ?? ""),
				direction: String(row.direction ?? "out") as DelegationMessageDirection,
				fromKind: String(row.from_kind ?? "system") as DelegationSenderKind,
				fromName: String(row.from_name ?? ""),
				body: String(row.body ?? ""),
				createdAt: String(row.created_at ?? ""),
				...(messageId ? { messageId } : {}),
			};
		});
	}

	close(): void {
		this.db.close();
	}
}

/** 进程内单例：留言是纯追加簿记，不需要每次请求重开库。 */
let shared: DelegationMessages | null = null;

export function delegationMessages(): DelegationMessages {
	shared ??= new DelegationMessages();
	return shared;
}

/** 测试/探针用：换一个落点（例如临时目录）。传入 null 表示回到默认单例。 */
export function resetDelegationMessages(path?: string): void {
	if (shared) {
		shared.close();
		shared = null;
	}
	if (path !== undefined) shared = new DelegationMessages(path);
}
