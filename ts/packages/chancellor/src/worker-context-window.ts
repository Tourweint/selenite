import { readFileSync } from "node:fs";

/**
 * providers.json 的候选落点（按序试，与池 `apps/server/src/pool/pool-main.ts`
 * 的 `contextWindowOf` 同口径）。worker 子进程 cwd 可能是 `apps/server`（桌面壳）
 * 也可能是 `ts/`（手工起）或别处，所以保留同样的三种相对落点。
 */
export const PROVIDER_CATALOG_CANDIDATES = [
  ".data/providers.json",
  "apps/server/.data/providers.json",
  "../.data/providers.json",
] as const;

const DEFAULT_CONTEXT_WINDOW = 200_000;

/**
 * 这一票模型的上下文窗口：读第一个可解析的 providers.json 里的
 * `modelMeta[modelId].contextWindow`。
 *
 * 读不到文件 / 非 JSON / 字段缺失 / 非正 / 非有限 → 回落 200000（宿主缺省同值）。
 * 不缓存：worker 进程一件活只构造一次模型；也让单测彼此无状态串扰。
 */
export function contextWindowOf(
  modelId: string,
  candidates: readonly string[] = PROVIDER_CATALOG_CANDIDATES,
): number {
  for (const candidate of candidates) {
    let catalog: Array<Record<string, unknown>> | null = null;
    try {
      const parsed: unknown = JSON.parse(readFileSync(candidate, "utf8"));
      const list = Array.isArray(parsed)
        ? parsed
        : (parsed as { providers?: unknown } | null)?.providers;
      if (Array.isArray(list)) {
        catalog = list as Array<Record<string, unknown>>;
      }
    } catch {
      // 读不到 / 非 JSON：试下一个落点（各自 try/catch）
    }
    if (!catalog) continue;

    for (const entry of catalog) {
      const metas = (entry as { modelMeta?: unknown } | null)?.modelMeta;
      if (!metas || typeof metas !== "object") continue;
      const meta = (metas as Record<string, { contextWindow?: unknown } | undefined>)[modelId];
      const window = meta?.contextWindow;
      if (typeof window === "number" && Number.isFinite(window) && window > 0) {
        return window;
      }
    }
    // 与池同口径：第一个有效目录就是最终来源，不再往后试。
    return DEFAULT_CONTEXT_WINDOW;
  }
  return DEFAULT_CONTEXT_WINDOW;
}
