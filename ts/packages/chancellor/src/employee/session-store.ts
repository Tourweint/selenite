/**
 * 工人会话落盘（`session.json`）的 store 标记（2026-12-12 切片 B 铺路）。
 *
 * 为什么需要：pool / host / 将来的主 Harness 各有独立的 conversation id 空间
 * （都是自增、都可猜）。同一张票续跑时，数字 id 必须交回当初写它的那个库；
 * 丢掉来源就可能续到一条无关会话。`store` 把「会话在哪个库」写进票目录。
 *
 * 取值：
 * - `"host"`：`.data/worker-host/host.sqlite`（host 运行时，与宿主同进程）；
 * - `"pool"`：`.data/worker-pool/pool-<n>.sqlite`（池进程）；
 * - `"main"`：主 Harness 的 `.data/agent.sqlite`（2026-12-12 切片 B 第一步：
 *   单 task 新票在开关 `TASK_SESSION_UNIFY=host-main` 下用 `task-<票号>` 执行）。
 *
 * 旧票没有 `store`：host 票按 `runtime:"host"` 推断；池票历史上只落
 * `{conversationId, poolIndex}`，推断不出——读取方按自己的旧路径处理
 * （host 读 host 库、池读池库），不猜主库。显式写了不认识的 store
 * 一律视为「不属于本读取方」，不回退旧路径。
 */

export type WorkerSessionStore = "host" | "pool" | "main";

/** `session.json` 里与本模块相关的字段（其余字段读取方各自解析）。 */
export interface WorkerSessionMarker {
  conversationId?: unknown;
  store?: unknown;
  runtime?: unknown;
  poolIndex?: unknown;
}

export type WorkerSessionStoreHint =
  /** 明确属于某个库：显式 `store`，或旧票按 `runtime` 推断。 */
  | { kind: "store"; store: WorkerSessionStore }
  /** 显式 `store` 是读取方不认识的值：不猜，任何读取方都不认。 */
  | { kind: "foreign"; store: string }
  /** 既没有 `store` 也没有可识别的 `runtime`：旧票，读取方按自己的旧路径处理。 */
  | { kind: "legacy" };

/**
 * 会话属于哪个库：显式 `store` 优先；缺省按 `runtime` 推断；
 * 都没有 / 显式值不认识 → `legacy` / `foreign`（含义见类型注释）。
 */
export function sessionStoreHint(
  record: Pick<WorkerSessionMarker, "store" | "runtime">,
): WorkerSessionStoreHint {
	if (record.store === "host" || record.store === "pool" || record.store === "main") {
		return { kind: "store", store: record.store };
	}
  if (record.store !== undefined) {
    return { kind: "foreign", store: typeof record.store === "string" ? record.store : "" };
  }
  if (record.runtime === "host" || record.runtime === "pool") {
    return { kind: "store", store: record.runtime };
  }
  return { kind: "legacy" };
}

/**
 * 读取方认领判定：这条记录是否属于 `store`。
 *
 * `legacy`（旧票无任何标记）默认不认领；读取方要按自己的旧路径续跑时传
 * `{ legacy: true }`。显式写了他库 / 未知 store 的一律不认领。
 */
export function sessionStoreOwnedBy(
  record: Pick<WorkerSessionMarker, "store" | "runtime">,
  store: WorkerSessionStore,
  options: { legacy?: boolean } = {},
): boolean {
  const hint = sessionStoreHint(record);
  if (hint.kind === "store") return hint.store === store;
  if (hint.kind === "foreign") return false;
  return options.legacy === true;
}
