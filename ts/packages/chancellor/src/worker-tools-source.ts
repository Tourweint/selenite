/**
 * 本机 worker 工具面注入口（2026-11-17 通用 worker 配置统一 批4）。
 *
 * 本机 worker 的工具面 = canonical 四件（read / write / edit / bash）。
 * 宿主（harness 服务端）让用户在「普通助手」页勾选，装配时把**取消名单的补集**
 * 推过来（依赖方向：server 推、chancellor 收，同 worker-persona-source 先例）；
 * 池执行器按这张表下发 `run.tools`（2026-11-22）。
 *
 * 2026-12-05 双运行时方案 §五：来源按 runtime 分两档（pool / host）。宿主启动时分别注入；
 * `employee/pool.ts` 取 pool、`employee/host.ts` 取 host。host 未装配 = null = 全开。
 *
 * 硬边界：交集只会在 `WORKER_TOOL_NAMES` 内——宿主配置坏了 / 传了别的东西，
 * worker 也不会多出工具；空集按空集跑（worker 只凭 TASK.md 回话，REPORT 缺失
 * 由验收如实报失败，不静默回退全开）。未注入 / null = 全开（旧行为）。
 * 外部 CLI 不走这条路：它们用自己的内置工具，宿主不管（2026-11-17 用户拍板）。
 */

/** 本机 worker 能有的全部工具（canonical）。 */
export const WORKER_TOOL_NAMES = ["read", "write", "edit", "bash"] as const;

export type WorkerToolName = (typeof WORKER_TOOL_NAMES)[number];

/**
 * 扩容后可勾选的扩展工具（2026-12-22 设计 §三）：只读探索三件 + 技能 + 联网搜索。
 * 协议三件恒开，不在勾选里。
 */
export const WORKER_EXTENDED_TOOL_NAMES = ["ls", "glob", "grep", "skill", "web_search"] as const;

/** 工人可勾选的全部工具名（基础四件 ∪ 扩展工具）。 */
export const WORKER_CHECKABLE_TOOL_NAMES = [...WORKER_TOOL_NAMES, ...WORKER_EXTENDED_TOOL_NAMES] as const;

export type WorkerToolsSource = () => string[] | null;

/** 两档本机运行时（2026-12-05 双运行时方案 §五）：池与宿主内各一份来源，缺省 pool。 */
export type WorkerToolsRuntime = "pool" | "host";

const sources: Record<WorkerToolsRuntime, WorkerToolsSource | null> = {
  pool: null,
  host: null,
};

/** 装配一个来源；`runtime` 缺省 pool，旧单参数调用不变（2026-12-05 §五）。 */
export function setWorkerToolsSource(
  fn: WorkerToolsSource | null,
  runtime: WorkerToolsRuntime = "pool",
): void {
  sources[runtime] = fn;
}

/**
 * 每张单现取一次（宿主每单现读配置，改完下一单生效）；抛错按未注入处理（全开）。
 * 返回 null = 宿主没装配 / 回滚开关关着 / 读取失败 → 全开。
 *
 * `runtime` 缺省 pool，旧调用不变；host 只认本进程注入的来源，**不读**
 * `CHANCELLOR_WORKER_TOOLS`（那是宿主随池票下发的名单，host 若继承会把池配置当成自己的）。
 */
export function workerAllowedTools(
  runtime: WorkerToolsRuntime = "pool",
  env: NodeJS.ProcessEnv = process.env,
): readonly string[] | null {
  const source = sources[runtime];
  if (source) {
    try {
      return source();
    } catch {
      return null;
    }
  }
  if (runtime === "host") return null;
  // worker 子进程里没有宿主注入的 source：宿主 spawn 时把同一份名单
  // 写成 `CHANCELLOR_WORKER_TOOLS`（逗号分隔），子单据此过滤。空串 = 真的零工具，
  // 没设这个变量 = 旧行为（全开）。
  const raw = env.CHANCELLOR_WORKER_TOOLS;
  if (raw === undefined) return null;
  return raw
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

/**
 * 把宿主给的名单收敛成合法白名单：只认可勾选工具（基础四件 ∪ 扩展工具）、去重、保序。
 * null / undefined / 空 / 乱值全部筛掉——筛完为空就是真的零工具，不回退全开。
 * 纯函数，单测直接喂。
 */
export function effectiveWorkerTools(
  raw: readonly string[] | null | undefined,
): readonly string[] {
  if (!Array.isArray(raw)) return [];
  const wanted = new Set(
    raw.filter((item) => (WORKER_CHECKABLE_TOOL_NAMES as readonly string[]).includes(item)),
  );
  return WORKER_CHECKABLE_TOOL_NAMES.filter((name) => wanted.has(name));
}
