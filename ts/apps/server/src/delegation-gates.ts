/**
 * 闸门与开关（取消 / 群发 / 打手插话）
 *
 * 2026-11-13 从 delegation-api.ts 的 L1–L130 整段切出；正文原文搬运，未改一行实现。
 */

export function delegationCancelEnabled(): boolean {
	const raw = (process.env.DELEGATION_CANCEL?.trim() || "true").toLowerCase();
	return raw !== "false" && raw !== "0";
}

export function fanoutGroupEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	const raw = (env.DELEGATION_FANOUT_GROUP ?? "").trim().toLowerCase();
	if (!raw) return true;
	return raw !== "false" && raw !== "0" && raw !== "off";
}

/**
 * worker 插话通道（2026-11-19 插话统一 批1）。缺省开；
 * `WORKER_STEER_ENABLED=false` / `0` / `off` → 通道下架：
 * `POST /agent/delegations/:ticketId/message` 一律 400、`send_to_agent` 不注入
 * mode 参数与单号目标（工具保持改动前的形态），本机池照常起跑。
 */
export function workerSteerEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	const raw = (env.WORKER_STEER_ENABLED ?? "").trim().toLowerCase();
	if (!raw) return true;
	return raw !== "false" && raw !== "0" && raw !== "off";
}

/**
 * 归档任务专线不出现在票据列表（2026-12-05）。默认开。
 * 口径：chat-meta.archived 含 `task-<票号>` → 该单从 `GET /api/v1/tickets` 消失，
 * 详情端点不受影响（老链接仍可看）。`TICKETS_HIDE_ARCHIVED=false` / `0` / `off`
 * → 不过滤，回到改动前形态（一行回滚）。
 */
export function ticketsHideArchived(env: NodeJS.ProcessEnv = process.env): boolean {
	const raw = (env.TICKETS_HIDE_ARCHIVED ?? "").trim().toLowerCase();
	if (!raw) return true;
	return raw !== "false" && raw !== "0" && raw !== "off";
}

/**
 * 父子会话控制面（2026-12-12 子智能体二期 E）。缺省开；
 * `ORCH_CONTROL_PLANE=false` / `0` / `off` → 组取消端点 404、前端组区块整体隐藏。
 * 单票取消 / 重试与既有编排不变。
 */
export function orchControlPlaneEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	const raw = (env.ORCH_CONTROL_PLANE ?? "").trim().toLowerCase();
	if (!raw) return true;
	return raw !== "false" && raw !== "0" && raw !== "off";
}

