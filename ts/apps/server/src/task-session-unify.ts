/**
 * 任务会话执行 / 展示合一的长期开关（2026-12-12 切片 B 本体第一步）。
 *
 * 为什么单独一个模块：开关被两条互不相干的路径读——只读投影（`host-transcript.ts`）
 * 与执行选路（`host-worker/host-worker.ts`）。前者 import 后者会成环
 * （`host-transcript` 已经 import `hostDbDir`），所以解析放这里，两边都只依赖本文件。
 *
 * 2026-12-15 档 4：档 1–3 的临时开关（`TASK_TRANSCRIPT_SINGLE` / `TASK_TRANSCRIPT_UI`）、
 * 防覆盖进程内标记（`markMainExecutionSession` 等）与 `work.jsonl` 旁路均已删除；
 * 旧行为回滚 = 回退上一版发布，不再由 env 复活已删模块。这里只保留长期回滚值：
 *
 * `TASK_SESSION_UNIFY`：
 * - 不设（缺省）：`host-main`（2026-12-12 用户拍板默认启用）；
 * - `off`（显式 / 空值 / 拼错）：新 host 单 task 票回到旧 host 执行路径
 *   （`.data/worker-host/host.sqlite`，展示仍读 host 只读投影）；
 * - `host-read`：host 执行仍走自己的库，展示读 host 只读投影（兼容旧值）；
 * - `host-main`：单 task 新 host 票在主 Harness 用 `task-<票号>` 执行
 *   （展示会话 = 执行会话）；旧票 / 多 task 票继续旧 `host.sqlite`。
 *
 * 每票 / 每请求现读 env，改完不用重启。
 */

export type TaskSessionUnifyMode = "off" | "host-read" | "host-main";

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
 * pool 读穿开关（2026-12-12 Batch 1，Batch 2 接展示）：`TASK_SESSION_POOL_READ=on|off`，缺省 on。
 *
 * 2026-12-15 档 4 后口径：pool 票只读打开 `pool-<n>.sqlite` 执行库投影展示；
 * 显式 `off` 回滚 = 不读池执行库（`/messages` 与任务详情返回 `pool_read_disabled`
 * 原因码 / 空消息，不白屏也不去主库找展示镜像——镜像已删）。显式空串 / 拼错按 off
 * （沿用「非法值不偷偷启用新行为」的既有口径，只有整个变量没设才走默认）。
 *
 * `TASK_SESSION_UNIFY=off` 是**总开关优先**：总开关关时即使 pool 开关写 on 也不读。
 * 只读 env、每次现读，改完不用重启。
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
 * 覆盖「打开执行端库 + 折 transcript」整段；超时按失败处理、返回 `timeout` 原因码。
 * host / pool 同一口径。非正数 / 非法值回落缺省，不把超时关掉
 * （关掉等于让一次卡住的跨进程读拖住任务页）。
 */
export function taskTranscriptTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
	const parsed = Number(env.TASK_SESSION_POOL_READ_TIMEOUT_MS);
	return Number.isFinite(parsed) && parsed > 0
		? Math.floor(parsed)
		: TASK_TRANSCRIPT_TIMEOUT_DEFAULT_MS;
}
