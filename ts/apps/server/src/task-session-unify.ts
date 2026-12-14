/**
 * 任务会话执行 / 展示合一的开关（2026-12-12 切片 B 本体第一步）。
 *
 * 为什么单独一个模块：开关被两条互不相干的路径读——只读投影（`host-transcript.ts`）
 * 与执行选路（`host-worker/host-worker.ts`）。前者 import 后者会成环
 * （`host-transcript` 已经 import `hostDbDir`），所以解析放这里，两边都只依赖本文件。
 *
 * 取值：
 * - 不设（缺省）：`host-main`（2026-12-12 用户拍板默认启用，跳过手工验收）；
 * - `off`（显式 / 空值 / 拼错）：行为逐字节不变（回滚值，拼错也按它兜底）；
 * - `host-read`：切片 A，host 执行仍在自己的库，任务会话页只读投影 host transcript；
 * - `host-main`：切片 B 第一步，**单 task 新票**改在主 Harness 用 `task-<票号>` 执行
 *   （展示会话 = 执行会话）；旧票 / 多 task 票继续旧 `host.sqlite`。
 *
 * 每票 / 每请求现读 env，改完不用重启。`host-main` 下旧 host 票的只读投影仍然开着，
 * 否则回退到旧镜像会肉眼变少。
 */

export type TaskSessionUnifyMode = "off" | "host-read" | "host-main";

// ── 主 Harness 执行会话的进程内标记（2026-12-12 B3b）──────────────
//
// 为什么需要：`session.json store:"main"` 在跑票 configure / bind 之后才写；
// 这个窗口里 `ensureTaskConversation`（展示路径）如果重新 configure，会把
// 正在执行的主会话换成回声提示词 + `tools:[]`。host-worker 打开会话后立刻登记，
// 展示路径据此只读不覆盖。跨进程 / 重启由 session.json 兜底。

const mainExecutionSessions = new Map<number, string>();

export function markMainExecutionSession(conversationId: number, ticketId: string): void {
	if (!Number.isFinite(conversationId) || conversationId <= 0) return;
	mainExecutionSessions.set(conversationId, ticketId);
}

export function unmarkMainExecutionSession(conversationId: number): void {
	mainExecutionSessions.delete(conversationId);
}

/**
 * 这个会话号是不是**这张票**的主 Harness 执行会话。
 * 带票号比对：维护窗口关库重开后自增 id 可能复用，不能只凭数字认。
 */
export function isMainExecutionSession(conversationId: number, ticketId: string): boolean {
	return mainExecutionSessions.get(conversationId) === ticketId;
}

/** 测试用：清空进程内标记，避免用例互相污染。 */
export function resetMainExecutionSessionsForTest(): void {
	mainExecutionSessions.clear();
}

export function taskSessionUnifyMode(env: NodeJS.ProcessEnv = process.env): TaskSessionUnifyMode {
	// 只有「整个变量没设」才走默认 host-main；显式空值 / 拼错仍回退 off，
	// 保持原有「非法值不偷偷启用新执行路径」的口径。`TASK_SESSION_UNIFY=off` 是回滚值。
	const raw = (env.TASK_SESSION_UNIFY ?? "host-main").trim().toLowerCase();
	if (raw === "host-read" || raw === "host-main") return raw;
	return "off";
}

/** 主 Harness 执行（切片 B 第一步）是否开：只有 `host-main`。 */
export function hostMainExecutionEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	return taskSessionUnifyMode(env) === "host-main";
}

/**
 * 任务会话是否叠加 host 只读投影：`host-read` / `host-main` 都开。
 *
 * `host-main` 下新票的 `session.json` 写 `store:"main"`，`locateHostSessions`
 * 会返回 `main_store`（本投影不适用）——执行会话本身就在主库，直接可读；
 * 旧 host 票仍能拿到投影。
 */
export function hostTaskTranscriptEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	return taskSessionUnifyMode(env) !== "off";
}

/**
 * pool 读穿开关（2026-12-12 Batch 1，Batch 2 接展示）：`TASK_SESSION_POOL_READ=on|off`，缺省 on。
 *
 * 2026-12-12 用户拍板默认启用：Batch 3+4 已验证开关矩阵 / 共存 / 故障注入 / 性能 /
 * 真实旧票只读对照，任何一步失败都自动回退旧镜像。显式 `off` 仍是回滚值；显式空串 /
 * 拼错按 off（沿用「非法值不偷偷启用新行为」的既有口径，只有整个变量没设才走默认）。
 *
 * `TASK_SESSION_UNIFY=off` 是**总开关优先**：总开关关时即使 pool 开关写 on 也不读。
 * 只读 env、每次现读，改完不用重启。`/agent/chat/task-<票号>/messages`
 * 与任务详情 `messages` 会对 pool 票走只读投影；开关关着时原样回退旧镜像。
 */
export function poolSessionReadEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	if (taskSessionUnifyMode(env) === "off") return false;
	const raw = (env.TASK_SESSION_POOL_READ ?? "on").trim().toLowerCase();
	return raw === "1" || raw === "true" || raw === "on";
}

/** 只读投影整体超时的缺省值（毫秒）。 */
export const TASK_TRANSCRIPT_TIMEOUT_DEFAULT_MS = 1500;

/**
 * 任务会话只读投影的整体超时（2026-12-12 Batch 2）：缺省 1500ms。
 *
 * 覆盖「读展示镜像 + 打开执行端库 + 折 transcript」整段；超时按失败处理、调用方
 * 回退旧镜像。host / pool 同一口径。非正数 / 非法值回落缺省，不把超时关掉
 * （关掉等于让一次卡住的跨进程读拖住任务页）。
 */
export function taskTranscriptTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
	const parsed = Number(env.TASK_SESSION_POOL_READ_TIMEOUT_MS);
	return Number.isFinite(parsed) && parsed > 0
		? Math.floor(parsed)
		: TASK_TRANSCRIPT_TIMEOUT_DEFAULT_MS;
}
