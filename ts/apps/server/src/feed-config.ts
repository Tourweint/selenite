/**
 * 个人动态（推荐流）的环境变量口径（2026-12-17 E-2）。
 *
 * 方案：`docs/设计方案/2026-12-17-Muse式个人动态（推荐流）方案.md` §7.3。
 * 这里不新增 `plugins.json` 条目（E-2 允许路径不含 `packages/core`），
 * `FEED_*` 全部直接读 env：`FEED_ENABLED` 缺省 / 空 / true / 1 / on = 开，
 * 仅 `false` / `0` / `off` 关。改后下一次请求 / 下一次刷新现读生效（无缓存）。
 */

function isOff(raw: string | undefined): boolean {
	const value = (raw ?? "").trim().toLowerCase();
	return value === "false" || value === "0" || value === "off";
}

function intEnv(
	raw: string | undefined,
	fallback: number,
	min: number,
	max: number,
): number {
	const text = (raw ?? "").trim();
	if (!text) return fallback;
	const value = Number(text);
	if (!Number.isFinite(value)) return fallback;
	const rounded = Math.floor(value);
	if (rounded < min) return min;
	if (rounded > max) return max;
	return rounded;
}

/** 总回滚开关：默认开；仅 false / 0 / off 关。 */
export function feedEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	return !isOff(env.FEED_ENABLED);
}

/** 独立旁路库路径（默认 `.data/feed.sqlite`）。 */
export function feedDbPath(env: NodeJS.ProcessEnv = process.env): string {
	return env.FEED_DB_PATH?.trim() || ".data/feed.sqlite";
}

/** 外部资讯源（AIHOT）采集开关：默认开；仅 false / 0 / off 关。 */
export function feedAihotEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	return !isOff(env.FEED_AIHOT_ENABLED);
}

/** AIHOT 基址（默认线上站；末尾斜杠归一掉）。 */
export function feedAihotBaseUrl(env: NodeJS.ProcessEnv = process.env): string {
	const raw = env.FEED_AIHOT_BASE_URL?.trim() || "https://aihot.news";
	return raw.replace(/\/+$/, "");
}

export function feedAihotTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
	return intEnv(env.FEED_AIHOT_TIMEOUT_MS, 5000, 1, 60_000);
}

/** 新闻缓存 TTL（分钟，最小 1）。 */
export function feedAihotCacheMinutes(env: NodeJS.ProcessEnv = process.env): number {
	return intEnv(env.FEED_AIHOT_CACHE_MINUTES, 10, 1, 24 * 60);
}

/** 两个成功 refresh 的最小间隔（秒）；0 = 不节流。 */
export function feedMinRefreshSeconds(env: NodeJS.ProcessEnv = process.env): number {
	return intEnv(env.FEED_MIN_REFRESH_SECONDS, 60, 0, 86_400);
}

export function feedLlmTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
	return intEnv(env.FEED_LLM_TIMEOUT_MS, 20_000, 1, 120_000);
}

/** 单次入库卡片上限（默认 24；顶部封顶 24，成本口径）。 */
export function feedMaxItemsPerRefresh(env: NodeJS.ProcessEnv = process.env): number {
	return intEnv(env.FEED_MAX_ITEMS_PER_REFRESH, 24, 1, 24);
}

export function feedKeepItems(env: NodeJS.ProcessEnv = process.env): number {
	return intEnv(env.FEED_KEEP_ITEMS, 300, 1, 100_000);
}

export function feedRetentionDays(env: NodeJS.ProcessEnv = process.env): number {
	return intEnv(env.FEED_RETENTION_DAYS, 30, 1, 3650);
}

/** 可选后台定时刷新间隔（分钟）；0（默认）= 不注册定时器。 */
export function feedRefreshIntervalMinutes(env: NodeJS.ProcessEnv = process.env): number {
	return intEnv(env.FEED_REFRESH_INTERVAL_MINUTES, 0, 0, 7 * 24 * 60);
}

/** 不感兴趣后同源抑制天数（默认 14）。 */
export function feedDislikeSuppressDays(env: NodeJS.ProcessEnv = process.env): number {
	return intEnv(env.FEED_DISLIKE_SUPPRESS_DAYS, 14, 1, 3650);
}

/** 「动态版块说明」默认值（未保存过时返回 / 使用）。 */
export const DEFAULT_FEED_INSTRUCTION =
	"为我打造一个关于我兴趣的动态版块。保持内容简洁直接。确保可快速浏览。尽量避免点击诱饵。";

/** 「动态版块说明」最大字符数（trim 后，服务端校验）。 */
export const FEED_INSTRUCTION_MAX_CHARS = 1000;
