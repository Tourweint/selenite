/**
 * 执行器模型清单的纯逻辑（2026-12-12）。
 *
 * 从 tasks-executor-chip.js 抽出来，只做「缓存形状 / 合并去重 / 失败保留 / 本地配置回退」，
 * 不碰 DOM、不发请求，好让 node:test 直接测。
 *
 * 口径（2026-12-12 用户要求）：
 * - 点执行器 / 展开菜单不主动探测上游；只在显式「刷新 / 检测」时 probe。
 * - 有缓存先显示；刷新失败保留上次成功清单，不清空。
 * - qwen / kimi / minimax（ACP）与 amp 本身没有模型清单命令，直接用 CLI 自己的配置，
 *   不发 probe；自定义执行器的候选来自定义本身。
 */

export const EXECUTOR_MODEL_CACHE_KEY = "lifediary.executorModelsCache";
export const EXECUTOR_MODEL_CACHE_TTL_MS = 30 * 60 * 1000;
/** probe 可能要 spawn 慢 CLI（Qoder 冷启动 120 秒），别用全局 5 秒请求超时。 */
export const EXECUTOR_PROBE_TIMEOUT_MS = 150_000;

/** 没有模型清单接口的执行器（executor-probe.ts 的 listModels 对它们返回空清单）。 */
const NO_LIST_EXECUTORS = new Set(["qwen", "kimi", "minimax", "amp"]);

function kindIdOf(kind) {
  return String((typeof kind === "string" ? kind : kind?.id) || "");
}

export function isNoListExecutor(kind) {
  return NO_LIST_EXECUTORS.has(kindIdOf(kind));
}

export function isCustomExecutor(kind) {
  return typeof kind === "object" && kind !== null && kind.origin === "custom";
}

/**
 * 这个执行器要不要 probe 才拿得到清单。
 * pool / host 走 /agent/model（本地目录）；自定义读定义；ACP / Amp 不列模型。
 */
export function needsModelProbe(kind) {
  const id = kindIdOf(kind);
  if (!id || id === "pool" || id === "host") return false;
  if (isCustomExecutor(kind) || isNoListExecutor(id)) return false;
  return true;
}

/** 模型行统一成 `{ id }`；去空、去重、保序。 */
export function normalizeModels(models) {
  const seen = new Set();
  const out = [];
  for (const raw of Array.isArray(models) ? models : []) {
    const id = typeof raw === "string" ? raw.trim() : String(raw?.id ?? "").trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({ id });
  }
  return out;
}

/** 同 normalizeModels，但保留行上的 providerId / hasKey / thinkingLevels 等字段。
 *  目录缓存用它；CLI 清单只有 id，两者都能收。 */
export function dedupeModelRows(models) {
  const seen = new Set();
  const out = [];
  for (const raw of Array.isArray(models) ? models : []) {
    const id = typeof raw === "string" ? raw.trim() : String(raw?.id ?? "").trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(typeof raw === "string" ? { id } : { ...raw, id });
  }
  return out;
}

/** 按顺序合并多份清单，后者只补前者没有的 id。 */
export function mergeModels(...lists) {
  const seen = new Set();
  const out = [];
  for (const list of lists) {
    for (const model of normalizeModels(list)) {
      if (seen.has(model.id)) continue;
      seen.add(model.id);
      out.push(model);
    }
  }
  return out;
}

export function cacheFresh(entry, now = Date.now(), ttl = EXECUTOR_MODEL_CACHE_TTL_MS) {
  return Boolean(entry) && Number.isFinite(entry.at) && now - entry.at < ttl;
}

/**
 * 本地配置就能给出的清单，不 probe：
 * - 自定义执行器：定义里的候选模型；
 * - ACP / Amp：没有清单，只回 hint（模型跟随 CLI 自己的配置）。
 * 其他执行器回 null，由缓存 / 显式刷新负责。
 */
export function localModelEntry(kind, profile = {}) {
  if (isCustomExecutor(kind)) {
    const models = normalizeModels(kind?.custom?.models ?? []);
    return {
      models,
      message: models.length
        ? `候选来自自定义执行器定义里的 ${models.length} 个；不在本机探测。`
        : "自定义执行器不在本机探测模型；请在定义里填候选模型，或直接手填。",
      local: true,
    };
  }
  if (isNoListExecutor(kind)) {
    const hint = String(kind?.modelHint || "").trim();
    const configured = String(profile?.model || "").trim();
    const base = hint || "这个执行器没有模型清单；模型跟随 CLI 自己的配置。";
    return {
      models: [],
      message: configured ? `${base}（设置里填的 ${configured} 对它不生效）` : base,
      local: true,
      noList: true,
    };
  }
  return null;
}

/**
 * 失败文案收敛：上游 429 / 「太频繁」不原样透给用户，改成「先用默认」；
 * 服务端已经分类过的「未安装 / 未登录」等仍保留。
 */
export function sanitizeProbeFailure({ status = 0, message = "", hasCache = false } = {}) {
  const text = String(message || "").trim();
  if (status === 429 || /频繁|too many|rate.?limit|429/i.test(text)) {
    return "暂时取不到模型，先用默认";
  }
  if (text) return text;
  return hasCache ? "刷新失败，显示的是上次缓存" : "暂时取不到模型，先用默认";
}

/**
 * 一次 probe（或读取）之后该写进缓存什么。
 * 失败一律保留上次成功清单；没有旧清单才写空表 + failed 标记（30 分钟内自动路径不再试）。
 */
export function nextListEntry({ ok, models, message, status, cached, now = Date.now() } = {}) {
  const fresh = normalizeModels(models);
  const previous = normalizeModels(cached?.models);
  if (ok === true && fresh.length > 0) {
    return { at: now, models: fresh, message: String(message || "").trim() };
  }
  if (previous.length > 0) {
    const reason = sanitizeProbeFailure({ status, message, hasCache: true });
    const note =
      reason === "暂时取不到模型，先用默认"
        ? "暂时取不到新清单，显示的是上次缓存"
        : reason === "刷新失败，显示的是上次缓存"
          ? reason
          : `刷新失败，显示的是上次缓存（${reason}）`;
    return {
      at: now,
      models: previous,
      message: ok === true ? "这次没取到新清单，显示的是上次缓存" : note,
      failed: true,
    };
  }
  return {
    at: now,
    models: [],
    message:
      ok === true
        ? String(message || "").trim() || "这个 CLI 没有返回模型清单"
        : sanitizeProbeFailure({ status, message, hasCache: false }),
    failed: true,
  };
}

/** `/agent/model` 的 providers 摊平成模型行；同一供应商内按 id 去重。 */
export function flattenCatalog(catalog) {
  const rows = [];
  for (const provider of catalog?.providers || []) {
    const seen = new Set();
    for (const raw of Array.isArray(provider.models) ? provider.models : []) {
      const id = typeof raw === "string" ? raw.trim() : String(raw?.id ?? "").trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      rows.push({
        id,
        providerId: provider.id,
        providerName: provider.name || provider.id,
        hasKey: provider.hasKey !== false,
        ...(Array.isArray(raw?.thinkingLevels) ? { thinkingLevels: raw.thinkingLevels } : {}),
      });
    }
  }
  return rows;
}

/** 按供应商分组；空 providerId 归到「模型」一组。 */
export function groupModels(models) {
  const groups = new Map();
  for (const model of Array.isArray(models) ? models : []) {
    const key = model?.providerId || "";
    if (!groups.has(key)) {
      groups.set(key, {
        providerId: model?.providerId || "",
        providerName: model?.providerName || model?.providerId || "模型",
        hasKey: model?.hasKey !== false,
        models: [],
      });
    }
    groups.get(key).models.push(model);
  }
  return [...groups.values()];
}
