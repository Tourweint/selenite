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

/** 一路外部资讯源（采集站）。`key` 只用于缓存主键命名空间与日志，不进卡片正文。 */
export interface FeedNewsSource {
	key: string;
	baseUrl: string;
	/** 取数口径：`selected` = 对方的精选；`all` = 全部公开动态（对方仍按自己的分数下限过滤）。 */
	mode: "selected" | "all";
}

/** 资讯条目路径（各采集站同构：AIHOT 引擎的公开只读接口）。 */
export const FEED_NEWS_ITEMS_PATH = "/api/v1/items?mode=selected&window=24h&limit=100";

/** 按取数口径拼条目路径；默认仍是精选。 */
export function feedNewsItemsPath(mode: "selected" | "all"): string {
	return mode === "all"
		? "/api/v1/items?mode=all&window=24h&limit=100"
		: FEED_NEWS_ITEMS_PATH;
}

/**
 * 外部资讯源清单（2026-12-23 多采集站）。
 *
 * - **未配 `FEED_NEWS_SOURCES`** → 只有一路，沿用 `FEED_AIHOT_BASE_URL`（默认线上站），
 *   `key` 固定 `aihot`：缓存主键、meta 键、`sourceRef` 与 2026-12-23 之前逐字节一致（零迁移）。
 * - **配了** → 逗号分隔，每项 `key=baseUrl` 或裸 `baseUrl`（裸项按出现顺序生成 `news1`、`news2`…），
 *   可选后缀 `;all` 取对方的全部公开动态（缺省 `;selected` 精选）。
 *   非法项（不是 http(s)、key 不是短名、key 重复）直接跳过；全部非法时退回单源，避免把动态清空。
 *
 * 回滚：删掉 `FEED_NEWS_SOURCES` 这一行即回到单源。
 */
export function feedNewsSources(env: NodeJS.ProcessEnv = process.env): FeedNewsSource[] {
	const raw = env.FEED_NEWS_SOURCES?.trim();
	if (!raw) return [{ key: "aihot", baseUrl: feedAihotBaseUrl(env), mode: "selected" }];
	const out: FeedNewsSource[] = [];
	const seen = new Set<string>();
	for (const part of raw.split(",")) {
		const text = part.trim();
		if (!text) continue;
		const [head, modeRaw] = text.split(";");
		const entry = (head ?? "").trim();
		if (!entry) continue;
		const mode = (modeRaw ?? "").trim().toLowerCase() === "all" ? "all" : "selected";
		const eq = entry.indexOf("=");
		const key = eq > 0 ? entry.slice(0, eq).trim() : "";
		const baseUrl = (eq > 0 ? entry.slice(eq + 1) : entry).trim().replace(/\/+$/, "");
		if (!/^https?:\/\//i.test(baseUrl)) continue;
		const resolvedKey = key || `news${out.length + 1}`;
		if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/.test(resolvedKey)) continue;
		if (seen.has(resolvedKey)) continue;
		seen.add(resolvedKey);
		out.push({ key: resolvedKey, baseUrl, mode });
	}
	return out.length > 0 ? out : [{ key: "aihot", baseUrl: feedAihotBaseUrl(env), mode: "selected" }];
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

/**
 * 反馈信号开关（2026-12-23）：默认开；仅 false / 0 / off 关。
 * 关 = 回到 2026-12-23 之前：不感兴趣同源硬屏蔽、反馈不进模型输入、不进打分。
 */
export function feedFeedbackSignalEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	return !isOff(env.FEED_FEEDBACK_SIGNAL);
}

/**
 * 个人卡主动生成总开关（2026-12-24）：默认开；仅 false / 0 / off 关。
 * 关 = 回到 2026-12-24 之前：不出 `kind=personal` 卡、候选预排回到「资讯优先占位」、
 * 主筛选提示词第 9 条回到旧文案、跳过表只记资讯。
 */
export function feedPersonalAgentEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	return !isOff(env.FEED_PERSONAL_AGENT);
}

/**
 * 个人卡联网检索开关（2026-12-24）：默认开；仅 false / 0 / off 关。
 * 关 = 个人卡拿不到外部证据（证据必须是本轮检索命中的 url 或本轮召回的记忆 id），
 * 等于关掉主动生成：不做任何模型调用与搜索。
 */
export function feedPersonalSearchEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	return !isOff(env.FEED_PERSONAL_SEARCH);
}

/**
 * 个人卡记忆库召回开关（2026-12-24 第 2 步）：默认开；仅 false / 0 / off 关。
 * 关 = 不跑 memory-lab 召回，证据只剩本轮检索命中的 url（记忆只当判断依据这一路也停）。
 * 召回本身失败（python 不在 / memory-lab 目录不在 / 超时）只跳过这一路，不影响热点与写卡。
 */
export function feedPersonalRecallEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	return !isOff(env.FEED_PERSONAL_RECALL);
}

/** 「动态版块说明」默认值（未保存过时返回 / 使用）。 */
export const DEFAULT_FEED_INSTRUCTION =
	"为我打造一个关于我兴趣的动态版块。保持内容简洁直接。确保可快速浏览。尽量避免点击诱饵。";

/** 「动态版块说明」最大字符数（trim 后，服务端校验）。 */
export const FEED_INSTRUCTION_MAX_CHARS = 1000;
