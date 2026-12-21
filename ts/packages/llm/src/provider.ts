import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
	createModels,
	createProvider,
	envApiKeyAuth,
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
	type Model,
	type Models,
	type Provider,
	type ProviderStreams,
} from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";
import { ThinkingLevelSchema, type ThinkingLevel } from "@lifediary/shared";
import { z } from "zod";
import { KEY_ENV_PATTERN, removeProviderKeys, writeProviderKey } from "./provider-secrets.ts";
import { SEARCH_VENDORS } from "./search-vendors.ts";
import { swapWebSearchTool } from "./server-tool-support.ts";

/**
 * 模型接入（2026-11-04 批次五重写）。
 *
 * 模型不再是"一个 env 里的模型名"，而是**供应商 + 模型**：
 * `.data/providers.json` 存供应商清单（只存 keyEnv 变量名，绝不存密钥值），
 * 会话与运行时选择存 `ModelRef = { providerId, modelId }`。
 *
 * 目录的生命周期（审查 S2 定死）：
 *   - `Models` 是**单例**，Harness 拿到的是 `currentModels` 这个访问器（每个使用点现调）；
 *   - 配置每次访问都查文件版本，变了才重建；绝不每请求重建，也绝不缓存陈旧目录；
 *   - 重建 = 与单例 diff → setProvider / deleteProvider 原子应用，顺手清掉基座已消失的派生模型。
 *
 * 身份比较也是成对的（审查 S1）：同名模型跨供应商必须当换模型处理，
 * 否则 `providerId` 不同、`modelId` 相同会被误判成"没变"，切换成了空操作。
 */

const DEFAULT_PROVIDER_ID = "bailian";
const DEFAULT_MODEL = "deepseek-v4.1-flash";
const DEFAULT_BASE_URL = "https://dashscope.aliyuncs.com/compatible-mode/v1";

/** 逐模型元数据的缺省值：沿用现状硬编码（接口文档 §2.10，2026-11-05 起可被 modelMeta 覆盖）。
 *  2026-11-28 用户口径：所有模型默认 200K / 10K——没检测之前不知道哪个模型大哪个小，
 *  先用同一组兜底；检测到的上游值优先。 */
const CUSTOM_CONTEXT_WINDOW = 200_000;
const CUSTOM_MAX_TOKENS = 10_000;
/** 元数据上限：挡住手滑多写几个 0，也挡住把窗口写成天文数字 */
const MODEL_META_MAX = 10_000_000;

const PROVIDER_ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/;
const RESERVED_PROVIDER_IDS = new Set(["faux", "mock"]);
/** 这些字段写进 providers.json 就整份拒绝：密钥值只能待在 .env */
const FORBIDDEN_FIELDS = new Set(["apiKey", "key", "headers"]);

/**
 * 搜索专用 key（`SEARCH_VENDORS` 的 `keyEnv`）：**绝不允许**被模型 provider 拿来当 key。
 * 否则一次误配就会让搜索 key 去调 chat/completions，账单和权限都说不清（2026-12-07）。
 * 注意普通模型 key（如 `DEEPSEEK_API_KEY`）不在这里，仍可正常用作模型 key。
 */
const SEARCH_KEY_ENVS = new Set(SEARCH_VENDORS.map((vendor) => vendor.keyEnv));

function searchKeyAsModelKeyMessage(id: string, keyEnv: string): string {
	return `搜索专用 key 不能用作模型 key：provider ${id} 的 keyEnv=${keyEnv}`;
}

/** fail-closed：命中就抛，宁可加载失败也不让搜索 key 进入模型 auth */
function assertNoSearchKey(entry: { id: string; keyEnv: string }): void {
	if (SEARCH_KEY_ENVS.has(entry.keyEnv)) {
		throw new Error(searchKeyAsModelKeyMessage(entry.id, entry.keyEnv));
	}
}

/**
 * 逐模型线协议（2026-11-27 Responses 路线方案 §2.1）。
 *
 * 协议只由 `providers.json` 的 `modelApis[modelId]` 决定：缺省 `openai-completions`
 * （旧文件无需改）；显式 `openai-responses` 才挂 pi-ai 的原生 Responses 适配器。
 * **不做能力探测、不做静默回退**：配错时上游错误原样暴露（方案 §4）。
 */
export type ModelApi = "openai-completions" | "openai-responses";
const MODEL_API_VALUES: readonly ModelApi[] = ["openai-completions", "openai-responses"];
const MODEL_API_SET = new Set<string>(MODEL_API_VALUES);
const DEFAULT_MODEL_API: ModelApi = "openai-completions";

/**
 * 思考档位（2026-11-04 思考档位方案 D2；2026-11-26 增 `max`；2026-11-28 增 `minimal` / `xhigh`）：
 * - 缺省支持域 = `["off","low","high"]`，**刻意不含 minimal / medium / xhigh / max**（未声明模型的保守缺省）；
 * - 序是 `off < minimal < low < medium < high < xhigh < max`（与内核 pi-ai 的 ModelThinkingLevel 对齐），
 *   换模型回退按这个序取"≤ 当前档的最高档"。
 */
const DEFAULT_THINKING_LEVELS: ThinkingLevel[] = ["off", "low", "high"];
const THINKING_LEVEL_ORDER: ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
const THINKING_LEVEL_SET = new Set<string>(THINKING_LEVEL_ORDER);

// ── 类型 ─────────────────────────────────────────────────

/** 会话与 durable 用的模型引用（字段名跟内核一致） */
export interface ModelRef {
	provider: string;
	modelId: string;
}

/** 对外接口用的模型引用（接口文档 §2.8） */
export interface PublicModelRef {
	providerId: string;
	modelId: string;
}

export interface LlmConfig {
	/** 当前选中的模型（深档；快/深同款，D1 不变） */
	model: ModelRef;
	/**
	 * 部署别名（`LLM_MODEL_FAST`）：**不入 providers.json**，仍从 env 读。
	 * D1 之后快/深同款，这个字段只剩兼容意义；env 为空时跟随 `model`。
	 */
	fastModel: ModelRef;
}

/** 逐模型的上下文 / 输出上限（2026-11-05）。缺省走 CUSTOM_*，不写进文件 */
export interface ModelMeta {
	contextWindow?: number;
	maxTokens?: number;
}

export interface ProviderEntry {
	id: string;
	name: string;
	baseUrl: string;
	keyEnv: string;
	models: string[];
	/** 每模型上下文 / 输出上限（键 = modelId）。可选：旧文件没有就是缺省值 */
	modelMeta?: Record<string, ModelMeta>;
	/**
	 * 每模型支持的思考档（键 = modelId）。可选：旧文件没有就是缺省域。
	 * 用供应商级 record 而不是改 `models[]` 的形状，对 `.strict()` 侵入最小（方案 D9）。
	 */
	modelThinkingLevels?: Record<string, ThinkingLevel[]>;
	/**
	 * 每模型线协议（键 = modelId）。可选：缺省 `openai-completions`。
	 * 同一个供应商下不同路由能力不同（AUTO 组走 Responses、OpenCode 组走 Completions），
	 * 所以协议按模型配、不按供应商配（2026-11-27 Responses 路线方案 §2.1）。
	 */
	modelApis?: Record<string, ModelApi>;
	/**
	 * 供应商级默认线协议；缺省 `openai-completions`（2026-12-13）。
	 * 稀疏存储：只有需要 Responses 的供应商才写；解析顺序
	 * `modelApis[modelId] ?? defaultApi ?? openai-completions`。
	 */
	defaultApi?: ModelApi;
	createdAt: string;
}

interface ProvidersDocument {
	schemaVersion: 1;
	providers: ProviderEntry[];
}

/** 设置页投影用的行：清单仍是扁平字符串（脚本与表单只认 id） */
export interface ProviderSummary {
	id: string;
	name: string;
	models: string[];
	hasKey: boolean;
}

export interface ProviderDetail extends ProviderSummary {
	baseUrl: string;
	keyEnv: string;
	/** 稀疏：只含用户显式设置过的模型（缺省值不落盘，也不在这里展开） */
	modelMeta: Record<string, ModelMeta>;
	/** 每模型**生效**的思考档（含缺省域），UI 直接渲染，不用再猜默认 */
	modelThinkingLevels: Record<string, ThinkingLevel[]>;
	/** 稀疏：只含用户显式配置过的协议（缺省 openai-completions 不展开） */
	modelApis: Record<string, ModelApi>;
	/** 供应商级**生效**默认协议（2026-12-13；存储仍是可选的稀疏字段） */
	defaultApi: ModelApi;
}

/** composer 投影的模型行（2026-11-04 思考档位方案 D9；2026-11-05 补上下文 / 输出） */
export interface CatalogModel {
	id: string;
	thinkingLevels: ThinkingLevel[];
	contextWindow: number;
	maxTokens: number;
}

export interface CatalogProvider {
	id: string;
	name: string;
	models: CatalogModel[];
	hasKey: boolean;
}

export interface ModelCatalog {
	current: PublicModelRef | null;
	providers: CatalogProvider[];
}

// ── 校验 ─────────────────────────────────────────────────

const SelectionSchema = z
	.object({
		providerId: z.string().trim().min(1),
		modelId: z.string().trim().min(1),
	})
	.strict();

const ProviderEntrySchema = z
	.object({
		id: z.string().regex(PROVIDER_ID_PATTERN),
		name: z.string().trim().min(1).max(80),
		baseUrl: z
			.string()
			.trim()
			.min(1)
			.max(500)
			.refine((value) => validBaseUrl(value), "baseUrl 需要 http/https 绝对地址"),
		keyEnv: z.string().regex(KEY_ENV_PATTERN),
		// 允许空清单：新 UI 先建供应商、再逐个添加模型（2026-11-05 模型元数据方案）
		models: z.array(z.string().trim().min(1).max(200)),
		// 内容是逐模型对象，具体字段在 parseProvidersFile 里过滤：
		// 一个脏字段不该让整份配置读不了（与思考档同口径）
		modelMeta: z.record(z.string(), z.unknown()).optional(),
		// 只校验"是字符串数组"，具体档位在 parseProvidersFile 里过滤：
		// 一个拼错的档位名不该让整份配置读不了（旧文件兼容，方案 D2）
		modelThinkingLevels: z.record(z.string(), z.array(z.string())).optional(),
		// 只校验"是字符串映射"，具体协议名在 parseProvidersFile 里过滤：
		// 一个拼错的协议名回退缺省，不该让整份配置读不了（2026-11-27 方案 §2.1）
		modelApis: z.record(z.string(), z.string()).optional(),
		// 只校验"是字符串"，具体协议名在 parseProvidersFile 里归一（2026-12-13）：
		// 一个拼错的值只回退该字段，不让整份配置读不了（与 modelApis 同口径）
		defaultApi: z.string().optional(),
		createdAt: z.string().min(1),
	})
	.strict();

const ProvidersFileSchema = z
	.object({
		schemaVersion: z.literal(1),
		providers: z.array(ProviderEntrySchema),
		// 2026-11-26 退役「默认供应商」：字段只做旧文件兼容读，解析后丢弃、不再写回
		defaultSelection: SelectionSchema.nullable().optional(),
	})
	.strict();

/** `.strict()` 报的是 unrecognized_keys；这里显式点名，错误信息才说得清"只能填变量名" */
function assertNoSecretFields(raw: unknown, path = "providers.json"): void {
	if (!raw || typeof raw !== "object") return;
	for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
		if (FORBIDDEN_FIELDS.has(key)) {
			throw new Error(
				`${path}.${key} 不允许出现：这里只存环境变量名（keyEnv），密钥值请放 .env`,
			);
		}
		assertNoSecretFields(value, `${path}.${key}`);
	}
}

function parseProvidersFile(text: string): ProvidersDocument {
	const raw = JSON.parse(text) as unknown;
	assertNoSecretFields(raw);
	const parsed = ProvidersFileSchema.safeParse(raw);
	if (!parsed.success) {
		throw new Error(parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; "));
	}
	const document: ProvidersDocument = {
		schemaVersion: 1,
		providers: parsed.data.providers.map(
			({ modelMeta, modelThinkingLevels, modelApis, defaultApi: rawDefaultApi, ...entry }) => {
				const models = dedupe(entry.models);
				assertNoSearchKey(entry);
				const levels = modelThinkingLevels ? normalizeThinkingLevels(modelThinkingLevels, models) : {};
				const meta = modelMeta ? normalizeModelMeta(modelMeta, models) : {};
				const apis = modelApis ? normalizeModelApis(modelApis, models) : {};
				const defaultApi = normalizeDefaultApi(rawDefaultApi);
				return {
					...entry,
					models,
					...(Object.keys(meta).length > 0 ? { modelMeta: meta } : {}),
					...(Object.keys(levels).length > 0 ? { modelThinkingLevels: levels } : {}),
					...(Object.keys(apis).length > 0 ? { modelApis: apis } : {}),
					...(defaultApi ? { defaultApi } : {}),
				};
			},
		),
	};
	if (document.providers.some((entry) => RESERVED_PROVIDER_IDS.has(entry.id))) {
		throw new Error("供应商 id 不能用保留字 faux / mock");
	}
	return document;
}

// ── 文件位置与原子写 ──────────────────────────────────────

function providersPath(): string {
	return process.env.PROVIDERS_PATH?.trim() || ".data/providers.json";
}

function runtimeStatePath(): string {
	return process.env.MODEL_RUNTIME_PATH?.trim() || ".data/runtime.json";
}

/** 回滚开关：false = 忽略 providers.json、不播种、纯 env（接口文档 §2.10） */
export function providersConfigEnabled(): boolean {
	return (process.env.PROVIDERS_CONFIG ?? "").trim().toLowerCase() !== "false";
}

/**
 * 回滚开关（2026-11-05 密钥直填）：false = 端点一律 400 `secrets_disabled`。
 * 启动注入不受它影响——文件里已有的 key 照常生效，只是界面不能再写。
 */
export function providerSecretsEnabled(): boolean {
	return (process.env.PROVIDER_SECRETS ?? "").trim().toLowerCase() !== "false";
}

function writeJsonAtomic(path: string, value: unknown): void {
	mkdirSync(dirname(path), { recursive: true });
	const temp = `${path}.tmp-${process.pid}`;
	writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`);
	renameSync(temp, path);
}

function fileSignature(path: string): string {
	try {
		const stat = statSync(path);
		return `${stat.mtimeMs}:${stat.size}`;
	} catch {
		return "missing";
	}
}

function dedupe(values: string[]): string[] {
	return [...new Set(values.map((value) => value.trim()).filter(Boolean))];
}

/**
 * 过滤非法协议名（拼错的丢弃、回退供应商默认，而不是整份拒绝）；只留仍在清单里的模型。
 * 空对象不写进文件（缺省不落盘，与 modelMeta 同口径）。
 */
function normalizeModelApis(
	raw: Record<string, string>,
	models: string[],
): Record<string, ModelApi> {
	const normalized: Record<string, ModelApi> = {};
	for (const [modelId, value] of Object.entries(raw)) {
		if (!models.includes(modelId)) {
			console.warn(`[provider] modelApis.${modelId} 不在 models[] 里，已忽略`);
			continue;
		}
		const api = value.trim().toLowerCase();
		if (!MODEL_API_SET.has(api)) {
			console.warn(
				`[provider] modelApis.${modelId}=${JSON.stringify(value)} 不是已知协议（${MODEL_API_VALUES.join(" / ")}），按供应商默认处理`,
			);
			continue;
		}
		normalized[modelId] = api as ModelApi;
	}
	return normalized;
}

/** 过滤非法供应商默认协议（拼错的回退缺省，而不是整份拒绝）；显式合法值原样保留 */
function normalizeDefaultApi(value: string | undefined): ModelApi | undefined {
	if (value === undefined) return undefined;
	const api = value.trim().toLowerCase();
	if (!MODEL_API_SET.has(api)) {
		console.warn(
			`[provider] defaultApi=${JSON.stringify(value)} 不是已知协议（${MODEL_API_VALUES.join(" / ")}），按 ${DEFAULT_MODEL_API} 处理`,
		);
		return undefined;
	}
	return api as ModelApi;
}

/** 过滤非法档位值（拼错的名字丢掉而不是整份拒绝），按档位序排好 */
function normalizeThinkingLevels(
	raw: Record<string, string[]>,
	models: string[],
): Record<string, ThinkingLevel[]> {
	const normalized: Record<string, ThinkingLevel[]> = {};
	for (const [modelId, levels] of Object.entries(raw)) {
		if (!models.includes(modelId)) continue;
		const kept = new Set<ThinkingLevel>();
		for (const value of levels) {
			const level = value.trim().toLowerCase();
			if (THINKING_LEVEL_SET.has(level)) kept.add(level as ThinkingLevel);
		}
		const ordered = THINKING_LEVEL_ORDER.filter((level) => kept.has(level));
		// 过滤后为空 = 没声明过，按缺省域处理（不写进文件形状）
		if (ordered.length > 0) normalized[modelId] = ordered;
	}
	return normalized;
}

/** 正整数（数字或数字字符串），越界 / 小数 / NaN 一律当没填 */
function positiveInt(value: unknown): number | undefined {
	const parsed =
		typeof value === "number" || typeof value === "string" ? Number(value) : Number.NaN;
	if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed <= 0 || parsed > MODEL_META_MAX) {
		return undefined;
	}
	return parsed;
}

/** 只保留仍在清单里的模型；空对象不写进文件（缺省值不落盘，方案 §二） */
function normalizeModelMeta(
	raw: Record<string, unknown>,
	models: string[],
): Record<string, ModelMeta> {
	const normalized: Record<string, ModelMeta> = {};
	for (const modelId of models) {
		const candidate = raw[modelId];
		if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) continue;
		const record = candidate as { contextWindow?: unknown; maxTokens?: unknown };
		const contextWindow = positiveInt(record.contextWindow);
		const maxTokens = positiveInt(record.maxTokens);
		if (contextWindow === undefined && maxTokens === undefined) continue;
		normalized[modelId] = {
			...(contextWindow !== undefined ? { contextWindow } : {}),
			...(maxTokens !== undefined ? { maxTokens } : {}),
		};
	}
	return normalized;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** 请求里的思考档：undefined = 不改；不是对象 = 400；值里的拼错档位过滤掉 */
function modelThinkingLevelsInput(
	raw: unknown,
	models: string[],
): Record<string, ThinkingLevel[]> | null | undefined {
	if (raw === undefined) return undefined;
	if (!isPlainRecord(raw)) return null;
	const record: Record<string, string[]> = {};
	for (const [modelId, levels] of Object.entries(raw)) {
		if (!Array.isArray(levels)) return null;
		record[modelId] = levels.filter((value): value is string => typeof value === "string");
	}
	return normalizeThinkingLevels(record, models);
}

/** 请求里的逐模型元数据：undefined = 不改；不是对象 = 400；非法数值丢弃 */
function modelMetaInput(
	raw: unknown,
	models: string[],
): Record<string, ModelMeta> | null | undefined {
	if (raw === undefined) return undefined;
	if (!isPlainRecord(raw)) return null;
	for (const value of Object.values(raw)) {
		if (!isPlainRecord(value)) return null;
	}
	return normalizeModelMeta(raw, models);
}

/**
 * 请求里的逐模型协议：undefined = 不改；不是对象 = 400；
 * 非字符串 / 未知协议名丢弃（按缺省 completions），与读文件同口径。
 */
function modelApisInput(
	raw: unknown,
	models: string[],
): Record<string, ModelApi> | null | undefined {
	if (raw === undefined) return undefined;
	if (!isPlainRecord(raw)) return null;
	const record: Record<string, string> = {};
	for (const [modelId, value] of Object.entries(raw)) {
		if (typeof value === "string") record[modelId] = value;
	}
	return normalizeModelApis(record, models);
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

// ── env 派生 / 播种 ──────────────────────────────────────

function isFaux(): boolean {
	return (process.env.LLM_PROVIDER ?? "").trim().toLowerCase() === "faux";
}
export { isFaux };

function envModelId(): string {
	return process.env.LLM_MODEL?.trim() || DEFAULT_MODEL;
}

function envBaseUrl(): string {
	return (process.env.LLM_BASE_URL?.trim() || DEFAULT_BASE_URL).replace(/\/+$/, "");
}

/** env 清单：`LLM_MODELS` 逗号分隔；没配 = 只有当前模型（选择器退化成只读行） */
function declaredModelIds(envId: string): string[] {
	const list = (process.env.LLM_MODELS ?? "")
		.split(",")
		.map((entry) => entry.trim())
		.filter(Boolean);
	return dedupe(list.includes(envId) ? list : [envId, ...list]);
}

/** env 派生的一份供应商（不落盘）：播种失败、文件被删、`PROVIDERS_CONFIG=false` 都走它 */
function envDocument(): ProvidersDocument | null {
	if (isFaux()) return null;
	if (!process.env.LLM_API_KEY?.trim()) return null;
	const modelId = envModelId();
	return {
		schemaVersion: 1,
		providers: [
			{
				id: DEFAULT_PROVIDER_ID,
				name: "默认供应商",
				baseUrl: envBaseUrl(),
				keyEnv: "LLM_API_KEY",
				models: declaredModelIds(modelId),
				createdAt: new Date().toISOString(),
			},
		],
	};
}

/** 首启播种：faux / 无 key 不播种，免得探针与 mock 环境生成假配置 */
function seedDocument(): ProvidersDocument | null {
	const base = envDocument();
	if (!base) return null;
	const seeded = base.providers[0];
	if (seeded) seeded.name = envBaseUrl().includes("dashscope") ? "百炼" : "默认供应商";
	return base;
}

// ── 目录状态 ─────────────────────────────────────────────

let document: ProvidersDocument | null = null;
let documentLoaded = false;
/** 当前 document 对应的文件签名（或 "env" / "missing"） */
let documentSignature: string | null = null;
/** 启动时文件损坏 → 回退 env 后记下签名，别每次访问都重复解析同一份坏文件 */
let warnedSignature: string | null = null;
/** 目录代数：文件变化 / 派生模型增删都 +1；`builtRevision` 落后就重建 */
let revision = 0;
let builtRevision = -1;
let singleton: ReturnType<typeof createModels> | null = null;

interface VariantSpec {
	/** 派生模型 id（`<真实模型>#think-<档>` / `<真实模型>#t0.4m4000r…`） */
	id: string;
	providerId: string;
	/** 基座模型：基座没了，派生模型也一起清掉 */
	baseModelId: string;
	samplingParams: Record<string, unknown>;
}
/** 派生模型按 `${providerId}|${id}` 存：同名模型跨供应商不能共用一个键（审查 S1） */
const variantSpecs = new Map<string, VariantSpec>();

/**
 * 执行会话专用 provider id 前缀（2026-12-12 切片 B 模型隔离）。
 *
 * `task-` 会话的模型引用落在 `task-<hash>` 上，与主聊天 / 其他票的
 * `providerId` 绝不重合；hash 由 baseUrl + keyEnv + modelId 派生，同一组合复用。
 */
export const TASK_SESSION_PROVIDER_PREFIX = "task-";

/**
 * 执行会话专用 provider（不进 providers.json，只活在本进程）。
 *
 * 为什么不能像 host 那样反复覆盖同一个 provider id：主 Harness 是长活进程，
 * 同一时刻可能有两个不同模型的 `task-` 会话；覆盖会让先开的那票在下一轮换模型。
 * 每个（路由 + 模型）一份 provider，会话各自持有自己的 model ref。
 *
 * 目录重建（providers.json 变化）时 `rebuild()` 会把这张表重新并进 desired，
 * 否则下一次 `currentModels()` 会把任务 provider 当成"已删除的供应商"清掉。
 */
const taskProviders = new Map<string, Provider>();

/** `createModels()` 的具体实例类型（`setProvider` 只在该类型上）。 */
type ModelsInstance = ReturnType<typeof createModels>;

function variantKey(providerId: string, id: string): string {
	return `${providerId}|${id}`;
}

/**
 * 思考变体的**纯派生**（2026-11-07 扫尾批 2 / A2 从 `chatModelRef` 拆出）。
 *
 * 给定基座模型与档位算出 spec，不碰注册表、不读运行时选择——注册表重建期与调用期共用，
 * 避免两套派生逻辑漂移（任务书 §1）。
 */
function thinkingVariantSpec(
	providerId: string,
	baseModelId: string,
	thinking: ThinkingLevel,
): VariantSpec {
	const id = `${baseModelId}#think-${thinking}`;
	return {
		id,
		providerId,
		baseModelId,
		// `model` 盖回真实模型名；思考档显式声明，不赌上游默认值。
		// 两档形状不同：off 只发 enable_thinking:false，其余只发 reasoning_effort
		// （同时带两个会让上游按自己的优先级挑，档位就不可预测了）
		samplingParams:
			thinking === "off"
				? { model: baseModelId, enable_thinking: false }
				: { model: baseModelId, reasoning_effort: thinking },
	};
}

/** 只往 variantSpecs 补一条（已存在就跳过）；不动目录代数、不触发发布 */
function registerVariantSpec(spec: VariantSpec): void {
	const key = variantKey(spec.providerId, spec.id);
	if (variantSpecs.has(key)) return;
	variantSpecs.set(key, spec);
}

/**
 * 回滚开关（2026-11-07 扫尾批 2 / A2）：false = 注册表重建时不预注册变体，
 * 回到懒注册形态（即本 bug），纯逃生门（方案 §六）。
 */
export function variantPreseedEnabled(): boolean {
	return (process.env.MODEL_VARIANT_PRESEEDED ?? "").trim().toLowerCase() !== "false";
}

/**
 * 变体随注册表重建确定性预注册（2026-11-07 扫尾批 2 / A2，方案 §二 主修）。
 *
 * 会话创建把派生变体 id（`<模型>#think-<档>`）写进 durable 会话并持久化；重启后注册表
 * 只剩基础模型，且旧会话 resume 不重走创建路径；只有聊天流里的 `ensureConversationModel`
 * 修复路径会补注册，任务专线 / 直接 configure 的入口不会 → 变体无人注册 →
 * 内核 `Model ... is not available`。
 * 这里在每次重建时按目录把该注册的变体一次性补齐：
 *   - `#think-off` 恒注册（创建路径对任何模型都用它）；
 *   - 其余档按该模型生效支持域（声明优先 / 缺省 off-low-high），不承载模型不支持的参数。
 * 复用 `thinkingVariantSpec` / `registerVariantSpec`，不另写派生逻辑。
 * **不动 revision**：重建本身会把 variantSpecs 带进单例，再改代数会触发无限重建。
 * 任务温度变体（`<模型>#t…`）参数来自每次派发的请求体、非确定性规范形，不在此预注册（方案 §四边界）。
 */
function preseedThinkingVariants(doc: ProvidersDocument): void {
	if (!variantPreseedEnabled()) return;
	for (const entry of doc.providers) {
		for (const modelId of entry.models) {
			registerVariantSpec(thinkingVariantSpec(entry.id, modelId, "off"));
			// rebuild 时 document === doc；thinkingLevelsFor 返回生效支持域（含缺省）
			for (const level of thinkingLevelsFor(entry.id, modelId)) {
				if (level === "off") continue;
				registerVariantSpec(thinkingVariantSpec(entry.id, modelId, level));
			}
		}
	}
}

/** `models()` 传给 Harness 的访问器：先查文件版本，没变直接返回单例（审查 S2） */
export function currentModels(): Models {
	if (isFaux()) return fauxModels();
	ensureDocument();
	if (!document) {
		if (!singleton) singleton = createModels();
		return singleton;
	}
	if (!singleton) singleton = createModels();
	if (builtRevision !== revision) rebuild();
	return singleton;
}

function rebuild(): void {
	const doc = document;
	const models = singleton ?? (singleton = createModels());
	if (!doc) return;

	// 基座已消失的派生模型先清掉（供应商被删 / 模型被移出清单）
	for (const [key, spec] of variantSpecs) {
		const entry = doc.providers.find((provider) => provider.id === spec.providerId);
		if (!entry || !entry.models.includes(spec.baseModelId)) variantSpecs.delete(key);
	}

	// 重建期确定性预注册（2026-11-07 扫尾批 2 / A2）：重启后旧会话绑定的派生变体不再丢
	preseedThinkingVariants(doc);

	const desired = new Map<string, Provider>();
	for (const entry of doc.providers) desired.set(entry.id, buildProvider(entry));
	// 执行会话专用 provider 不来自 providers.json，但必须一起并进 desired：
	// 否则目录一重建就被上面的"删除未知供应商"逻辑清掉，正在跑的 task- 会话下一轮 no_model。
	for (const provider of taskProviders.values()) {
		if (!desired.has(provider.id)) desired.set(provider.id, provider);
	}

	for (const provider of models.getProviders()) {
		if (!desired.has(provider.id)) models.deleteProvider(provider.id);
	}
	for (const provider of desired.values()) models.setProvider(provider);
	builtRevision = revision;
}

/** 聊天模型：本仓只挂这两条线协议（2026-11-27 Responses 路线方案 §2.2） */
type ChatModel = Model<"openai-completions"> | Model<"openai-responses">;

/** 某模型该走哪条线协议：逐模型覆盖 > 供应商默认 > completions（2026-12-13） */
function modelApiOf(entry: ProviderEntry, modelId: string): ModelApi {
	return entry.modelApis?.[modelId] ?? entry.defaultApi ?? DEFAULT_MODEL_API;
}

function buildModel(entry: ProviderEntry, modelId: string): ChatModel {
	const meta = entry.modelMeta?.[modelId];
	const shared = {
		id: modelId,
		name: modelId,
		provider: entry.id,
		baseUrl: entry.baseUrl,
		reasoning: false,
		input: ["text" as const],
		// 单价填 0：用量按 token 计数，不假装知道人民币价格
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: meta?.contextWindow ?? CUSTOM_CONTEXT_WINDOW,
		maxTokens: meta?.maxTokens ?? CUSTOM_MAX_TOKENS,
	};
	if (modelApiOf(entry, modelId) === "openai-responses") {
		return {
			...shared,
			api: "openai-responses",
			// 只开这两个：toolSearch 决定 getResponsesToolSupport() 返回 "additions"；
			// 系统消息必须按原位置保留，否则适配器会把整段历史的 toolsAdded 合并进首条
			// system message，延迟加载的工具直接进顶层 tools（方案 §2.3 有源码取证）。
			compat: { supportsToolSearch: true, supportsMidConvoSystemMessages: true },
		};
	}
	return { ...shared, api: "openai-completions" };
}

/**
 * 服务端联网工具注入（2026-11-19）。
 *
 * 只在「白名单端点 + 白名单模型」上生效（判定见 `server-tool-support.ts`）：
 * 命中时把 function 版 `web_search` 换成 DeepSeek 的 `deepseek_web_search`，
 * 搜索改由服务端执行，客户端不再跑工具调用（也就没有第二轮模型往返）。
 *
 * 为什么走 `onPayload`：pi-ai 的 openai-completions 在请求发出前会调它，
 * 这是不 fork 库就能改 `tools` 的唯一口子（`dist/api/openai-completions.js:188`）。
 *
 * 三条纪律：
 *   - 原有 tools 里没有 `web_search` 就不注入——尊重「搜索被禁用」的既有语义；
 *   - 非白名单端点一个字节都不动（百炼会 400，部分中转会静默丢弃）；
 *   - 日志只记 providerId，不记 query 与响应体。
 */
export function buildApi(): ReturnType<typeof openAICompletionsApi> {
	const base = openAICompletionsApi();
	return {
		...base,
		stream: (model: any, context: any, options: any) =>
			base.stream(model, context, {
				...options,
				onPayload: async (params: any, current: any) => {
					const next = ((options?.onPayload ? await options.onPayload(params, current) : undefined) ?? params) as {
						tools?: unknown[];
					};
					const tools = Array.isArray(next.tools) ? next.tools : [];
					const swap = swapWebSearchTool(tools, current?.baseUrl ?? "", current?.id ?? "");
					if (swap.swapped) {
						next.tools = swap.tools;
						console.log(
							`[server-tools] ${current?.id} → deepseek_web_search（${swap.providerId}），替换本地 web_search`,
						);
					}
					return next;
				},
			}),
	} as ReturnType<typeof openAICompletionsApi>;
}

/**
 * Responses 线协议（2026-11-27 Responses 路线方案 §2.2，用户实测口径）。
 *
 * 两层：
 *   1. 原样用 pi-ai 的适配器：`toolsAdded` → `tool_search_call` / `tool_search_output`、
 *      增量 `toolsAdded` 都在库内，不打补丁；
 *   2. **原生 `tool_search` 声明**：官方 / OpenCode 的原生 /v1/responses 要求顶层
 *      `tools` 里是 `{type:"tool_search", execution:"client", description, parameters}`，
 *      而不是同名 function 工具（只有 magpie 会替 completions-only 供应商模拟）。
 *      在 `onPayload` 里把 function 版替换掉，**不保留两份**（共存会 400）。
 *
 * `onPayload` 是 pi-ai 的公开口子（`dist/api/openai-responses.js` 请求前调用），
 * 不 fork 库。没有 `tool_search`（按需池为空 / 被按人关闭）时一个字节都不动。
 *
 * **刻意不套** `buildApi()` 的 web_search `onPayload` 包装：`deepseek_web_search`
 * 是 Chat Completions 白名单端点认的服务端工具，Responses 请求体形状不同。
 */
export function buildResponsesApi(): ProviderStreams {
	const base = openAIResponsesApi();
	const withNativeToolSearch = (options: any) => ({
		...options,
		onPayload: async (params: any, model: any) => {
			// 先换声明、再交给调用方的 onPayload：外部观察到的就是真实上线形状
			const tools = Array.isArray(params?.tools) ? params.tools : [];
			const index = tools.findIndex(
				(tool: unknown) =>
					Boolean(tool) &&
					typeof tool === "object" &&
					(tool as { type?: unknown }).type === "function" &&
					(tool as { name?: unknown }).name === "tool_search",
			);
			const original =
				index >= 0 ? (tools[index] as { description?: unknown; parameters?: unknown }) : null;
			if (original) {
				params.tools = tools.map((tool: unknown, position: number) =>
					position === index
						? {
								type: "tool_search",
								execution: "client",
								description: original.description,
								parameters: original.parameters,
							}
						: tool,
				);
				console.log(`[responses-tools] ${model?.id ?? "?"} → 原生 tool_search 声明（替换 function 版）`);
			}
			if (!options?.onPayload) return params;
			return (await options.onPayload(params, model)) ?? params;
		},
	});
	return {
		...base,
		stream: (model, context, options) => base.stream(model, context, withNativeToolSearch(options)),
		streamSimple: (model, context, options) =>
			base.streamSimple(model, context, withNativeToolSearch(options)),
	} as ProviderStreams;
}

/**
 * 派生模型的 `samplingParams` 是按 Chat Completions 形状写的（`enable_thinking` /
 * `reasoning_effort` / `max_tokens` / `response_format`）。Responses 端点对未知字段
 * 会直接 400（2026-11-27 实测：OpenCode 对 `enable_thinking` 报
 * "requires a native Responses target"），所以按协议换形：
 *   - `off` 变体（`enable_thinking:false`）不送 reasoning；
 *   - 其它档 `reasoning_effort` → `reasoning.effort`；
 *   - 任务变体的 `enable_thinking:true` → `reasoning.effort:"high"`（与 `#think-on`
 *     旧读法一致）；
 *   - `max_tokens` → `max_output_tokens`；
 *   - `response_format` 不搬（Responses 的 `text.format` 形状不同，本批不做，任务通道
 *     在 Responses 模型上不启用 JSON 模式）。
 * Completions 模型原样返回，逐字节不变。
 */
function variantSamplingParams(api: ModelApi, spec: VariantSpec): Record<string, unknown> {
	const params = spec.samplingParams;
	if (api !== "openai-responses") return params;
	const { enable_thinking, reasoning_effort, max_tokens, response_format: _format, ...rest } = params;
	const effort =
		typeof reasoning_effort === "string"
			? reasoning_effort
			: enable_thinking === true
				? "high"
				: undefined;
	return {
		...rest,
		...(effort ? { reasoning: { effort } } : {}),
		...(typeof max_tokens === "number" ? { max_output_tokens: max_tokens } : {}),
	};
}

function buildProvider(entry: ProviderEntry): Provider {
	const models: ChatModel[] = entry.models.map((modelId) => buildModel(entry, modelId));
	for (const spec of variantSpecs.values()) {
		if (spec.providerId !== entry.id) continue;
		const base = models.find((model) => model.id === spec.baseModelId);
		if (!base) continue;
		models.push({
			...base,
			id: spec.id,
			name: spec.id,
			samplingParams: variantSamplingParams(base.api, spec),
		});
	}
	// 始终挂 completions：空清单供应商（allowEmptyModels）没有模型，但 createProvider
	// 拒绝空 api map；多挂一份未用到的适配器没有副作用。
	const apis: Partial<Record<ModelApi, ProviderStreams>> = { "openai-completions": buildApi() };
	for (const model of models) {
		if (model.api === "openai-responses") apis["openai-responses"] ??= buildResponsesApi();
	}
	for (const modelId of entry.models) {
		if (modelApiOf(entry, modelId) === "openai-responses") {
			console.log(
				`[provider] ${entry.id}/${modelId} 协议=openai-responses（原生 tool_search 追加，顶层 tools 不变）`,
			);
		}
	}
	return createProvider({
		id: entry.id,
		name: entry.name,
		baseUrl: entry.baseUrl,
		// 每次解析都读 env：换 key 不用重启，也永远不会把值写进配置
		auth: { apiKey: envApiKeyAuth(`${entry.name} API key`, [entry.keyEnv]) },
		models,
		api: apis,
	});
}

/**
 * 执行会话模型引用（2026-12-12 切片 B 模型隔离）。
 *
 * 输入是**一张票的模型快照**：modelId + 可选供应商 / 路由（`run.modelRoute` 的
 * `{baseUrl,keyEnv}`）。每次调用都为这个组合准备一份独立 provider（id `task-<hash>`），
 * 返回 `{provider, modelId}` 写进该会话的 `pi.agent.model`；其他会话仍引用原 provider。
 *
 * 为什么必须独立 provider 而不是复用 providers.json 的 provider：
 *   - 主目录的模型是 `reasoning:false`，会话级 `thinkingLevel` 会被上游适配层静默丢掉；
 *     任务 provider 显式打开 `reasoning:true` 并映射 xhigh/max，七档才逐档透传；
 *   - 同一票可能带 `modelRoute`（跨供应商 baseUrl / keyEnv），覆盖目录里的地址；
 *   - 两票不同模型并发时，各自的 model ref 指向不同 provider，不会互相覆盖。
 *
 * `models` 缺省是主 Harness 用的单例目录；测试可传自己的实例。密钥仍只认 env 变量名，
 * 不接收也不落任何密钥值。
 */
export interface TaskSessionModelOptions {
	modelId: string;
	/** 期望的供应商（providers.json 的 id）；给了就必须包含该模型 */
	providerId?: string | null;
	/** 票面路由；给了就以它为准（跨供应商） */
	route?: { baseUrl: string; keyEnv: string } | null;
	contextWindow?: number;
	maxTokens?: number;
}

export interface TaskSessionModelTarget {
	provider: string;
	modelId: string;
}

/** providers.json 里某供应商是否包含这个模型；不传 providerId 时按模型找第一家。 */
function taskModelSourceOf(
	providerId: string | null | undefined,
	modelId: string,
): ProviderEntry | null {
	if (!document) return null;
	const wanted = providerId?.trim();
	if (wanted) return document.providers.find((entry) => entry.id === wanted) ?? null;
	const byModel = document.providers.find((entry) => entry.models.includes(modelId));
	if (byModel) return byModel;
	const selected = readLlmConfig()?.model.provider;
	return selected ? (document.providers.find((entry) => entry.id === selected) ?? null) : null;
}

/** 任务 provider 的模型：`reasoning:true` + xhigh/max 映射（与池侧 modelSpec 同口径）。 */
function buildTaskModel(
	providerId: string,
	modelId: string,
	baseUrl: string,
	api: ModelApi,
	contextWindow: number,
	maxTokens: number,
): ChatModel {
	const shared = {
		id: modelId,
		name: modelId,
		provider: providerId,
		baseUrl,
		reasoning: true,
		// 不声明 xhigh / max 时，pi-ai 会把它们 clamp 成 high（假装降级成功）。
		thinkingLevelMap: { xhigh: "xhigh", max: "max" },
		input: ["text" as const],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow,
		maxTokens,
	};
	if (api === "openai-responses") {
		return {
			...shared,
			api: "openai-responses",
			compat: { supportsToolSearch: true, supportsMidConvoSystemMessages: true },
		};
	}
	return { ...shared, api: "openai-completions" };
}

function buildTaskProvider(
	providerId: string,
	baseUrl: string,
	authEnvNames: string[],
	model: ChatModel,
): Provider {
	const apis: Partial<Record<ModelApi, ProviderStreams>> = { "openai-completions": buildApi() };
	if (model.api === "openai-responses") apis["openai-responses"] = buildResponsesApi();
	return createProvider({
		id: providerId,
		name: "执行会话（OpenAI 兼容）",
		baseUrl,
		auth: { apiKey: envApiKeyAuth("执行会话 API key", authEnvNames) },
		models: [model],
		api: apis,
	});
}

export function taskSessionModelRef(
	options: TaskSessionModelOptions,
	env: NodeJS.ProcessEnv = process.env,
	models?: ModelsInstance,
): TaskSessionModelTarget {
	const modelId = options.modelId?.trim();
	if (!modelId) throw new Error("执行会话模型隔离：modelId 不能为空");

	ensureDocument();
	const source = taskModelSourceOf(options.providerId, modelId);
	if (options.providerId?.trim() && source && !source.models.includes(modelId)) {
		throw new Error(
			`执行会话模型隔离：${source.id}/${modelId} 不在供应商清单里（model_provider_mismatch）`,
		);
	}
	const baseUrl = (options.route?.baseUrl ?? source?.baseUrl ?? "").trim().replace(/\/+$/, "");
	const keyEnv = (options.route?.keyEnv ?? source?.keyEnv ?? "").trim();
	if (!baseUrl || !keyEnv) {
		throw new Error(
			`执行会话模型隔离：模型 ${modelId} 没有可用的供应商路由（providers.json 或 modelRoute）`,
		);
	}
	// 与池侧同一套回退：票面 keyEnv 缺失时退回宿主通用 key；值只在请求时从 env 读。
	const authEnvNames = [...new Set([keyEnv, "CHANCELLOR_LLM_API_KEY", "LLM_API_KEY"])];
	if (!authEnvNames.some((name) => (env[name] ?? "").trim())) {
		throw new Error(
			`执行会话模型隔离：模型 ${modelId} 的供应商 key 未配置（${keyEnv} / CHANCELLOR_LLM_API_KEY / LLM_API_KEY）`,
		);
	}

	const api = source?.models.includes(modelId) ? modelApiOf(source, modelId) : DEFAULT_MODEL_API;
	const contextWindow =
		options.contextWindow ?? source?.modelMeta?.[modelId]?.contextWindow ?? CUSTOM_CONTEXT_WINDOW;
	const maxTokens =
		options.maxTokens ?? source?.modelMeta?.[modelId]?.maxTokens ?? CUSTOM_MAX_TOKENS;
	const digest = createHash("sha256")
		.update([baseUrl, keyEnv, modelId].join("\n"))
		.digest("hex")
		.slice(0, 12);
	const providerId = `${TASK_SESSION_PROVIDER_PREFIX}${digest}`;
	const model = buildTaskModel(providerId, modelId, baseUrl, api, contextWindow, maxTokens);
	const provider = buildTaskProvider(providerId, baseUrl, authEnvNames, model);
	taskProviders.set(providerId, provider);
	// 主 Harness 的访问器是 `currentModels()` 单例；直接热挂，下一轮 getModel 就能查到。
	const target = models ?? (currentModels() as ModelsInstance);
	target.setProvider(provider);
	return { provider: providerId, modelId };
}

/** 文件变没变：变了才重载；运行期坏文件保留上一份可用配置（不静默换端点） */
function ensureDocument(): void {
	if (!providersConfigEnabled()) {
		if (documentSignature !== "env") {
			document = envDocument();
			documentLoaded = true;
			documentSignature = "env";
			revision += 1;
		}
		return;
	}

	const path = providersPath();
	const signature = fileSignature(path);
	if (documentLoaded && signature === documentSignature) return;

	if (signature === "missing") {
		if (!documentLoaded) {
			// 首启：能播种就播种，播不了就按 env 跑（或 mock）
			const seeded = seedDocument();
			if (seeded) {
				try {
					writeJsonAtomic(path, seeded);
					document = seeded;
					documentSignature = fileSignature(path);
					documentLoaded = true;
					revision += 1;
					console.log(`[provider] 已按 env 播种 ${path}（env 仅播种，此后以文件为准）`);
					return;
				} catch (error) {
					console.warn(
						`[provider] 播种 ${path} 失败，本次回退 env-only: ${errorText(error)}`,
					);
				}
			}
			document = envDocument();
			documentLoaded = true;
			documentSignature = "missing";
			revision += 1;
			return;
		}
		// 运行期文件被删：env 接管（不重新播种，避免"删了又长回来"）
		document = envDocument();
		documentLoaded = true;
		documentSignature = "missing";
		revision += 1;
		return;
	}

	try {
		document = parseProvidersFile(readFileSync(path, "utf8"));
		documentLoaded = true;
		documentSignature = signature;
		warnedSignature = null;
		revision += 1;
	} catch (error) {
		const detail = errorText(error);
		if (warnedSignature !== signature) {
			warnedSignature = signature;
			console.error(
				`[provider] ${path} 不可用（${detail}）；${documentLoaded ? "保留上一份配置" : "本次回退 env-only"}`,
			);
		}
		if (documentLoaded) return; // 运行期：上一份配置继续用
		document = envDocument();
		documentLoaded = true;
		documentSignature = signature;
		revision += 1;
	}
}

// ── 运行时选择 ───────────────────────────────────────────

let storedSignature: string | null = null;
let storedLoaded = false;
let storedSelection: PublicModelRef | null = null;
// 全局默认思考档（2026-11-21）：跟运行时选择一起落 runtime.json。存"用户想要的档"，
// 消费方（新会话建档 / 投影）各自按目标模型的支持域 clamp——模型不支持时不回写这里。
let storedThinking: ThinkingLevel | null = null;

/** 回滚开关：`MODEL_RUNTIME_OVERRIDE=false` = 关闭运行时切模型（接口拒绝 + 启动忽略选择） */
export function modelOverrideEnabled(): boolean {
	return (process.env.MODEL_RUNTIME_OVERRIDE ?? "").trim().toLowerCase() !== "false";
}

/** 读运行时选择；旧版裸 id 按默认供应商解释（接口文档 §2.8） */
function readStoredSelection(): PublicModelRef | null {
	const path = runtimeStatePath();
	const signature = fileSignature(path);
	if (storedLoaded && signature === storedSignature) return storedSelection;
	storedLoaded = true;
	storedSignature = signature;

	try {
		const parsed = JSON.parse(readFileSync(path, "utf8")) as { model?: unknown; thinking?: unknown };
		// 思考档先于模型解析：文件里只有档没有模型（坏档）时档也保住，第一家接得住
		if (typeof parsed.thinking === "string") {
			const level = ThinkingLevelSchema.safeParse(parsed.thinking.trim().toLowerCase());
			storedThinking = level.success ? level.data : null;
		} else {
			storedThinking = null;
		}
		const raw = parsed.model;
		if (raw && typeof raw === "object") {
			const ref = raw as { providerId?: unknown; modelId?: unknown };
			if (typeof ref.providerId === "string" && typeof ref.modelId === "string") {
				storedSelection = { providerId: ref.providerId.trim(), modelId: ref.modelId.trim() };
				return storedSelection;
			}
		}
		if (typeof raw === "string" && raw.trim()) {
			const modelId = raw.trim();
			// 2026-11-26 起没有「默认供应商」：裸 id 落到第一家含这个模型的供应商
			const providerId =
				document?.providers.find((entry) => entry.models.includes(modelId))?.id ??
				document?.providers[0]?.id;
			storedSelection = providerId ? { providerId, modelId } : null;
			return storedSelection;
		}
		storedSelection = null;
	} catch {
		storedSelection = null; // 没有覆盖值 / 坏了都当没有，文件默认接管
	}
	return storedSelection;
}

function selectionValid(ref: PublicModelRef | null): boolean {
	if (!ref || !document) return false;
	const entry = document.providers.find((provider) => provider.id === ref.providerId);
	return Boolean(entry?.models.includes(ref.modelId));
}

/**
 * 优先级：runtime.json > 第一家 `models[]` 非空的供应商的第一个模型（2026-11-26 起没有「默认供应商」）
 */
function resolveSelection(): PublicModelRef | null {
	if (!document) return null;
	const stored = modelOverrideEnabled() ? readStoredSelection() : null;
	if (selectionValid(stored)) return stored;
	const first = document.providers.find((entry) => entry.models.length > 0);
	return first ? { providerId: first.id, modelId: first.models[0] } : null;
}

function fastModelIdOf(modelId: string): string {
	// 部署别名只从 env 读，不写进 providers.json（接口文档 §2.10）；空则跟随当前模型
	return process.env.LLM_MODEL_FAST?.trim() || modelId;
}

function writeStoredSelection(ref: PublicModelRef): void {
	try {
		writeJsonAtomic(runtimeStatePath(), {
			model: { providerId: ref.providerId, modelId: ref.modelId },
			...(storedThinking ? { thinking: storedThinking } : {}),
			at: new Date().toISOString(),
		});
		storedSelection = ref;
		storedLoaded = true;
		storedSignature = fileSignature(runtimeStatePath());
	} catch (error) {
		// 写不进去只影响"重启后是否记得"，本轮已经生效，不当致命错误
		console.warn(
			`[model] 选择写不进 ${runtimeStatePath()}: ${errorText(error)}`,
		);
	}
}

/**
 * 供应商被删后清掉指向它的运行时选择（2026-11-23）。
 *
 * 留着是条死引用：`selectionValid()` 每次都得判一次；更隐蔽的是同 id 重建后
 * 这份旧选择会重新生效，用户会看到"我没选它，模型自己回来了"。
 * `thinking` 不动——档位跟模型走，模型没了也不该顺手清用户的全局档。
 */
function clearStoredSelectionIf(providerId: string): void {
	if (!modelOverrideEnabled()) return;
	const stored = readStoredSelection();
	if (stored?.providerId !== providerId) return;
	try {
		writeJsonAtomic(runtimeStatePath(), {
			...(storedThinking ? { thinking: storedThinking } : {}),
			at: new Date().toISOString(),
		});
		storedSelection = null;
		storedLoaded = true;
		storedSignature = fileSignature(runtimeStatePath());
	} catch (error) {
		// 清不掉只影响"删掉后是否还记得旧选择"，不影响删除结果
		console.warn(`[model] 清理 ${runtimeStatePath()} 的失效选择失败: ${errorText(error)}`);
	}
}

/**
 * 模型被移出清单后把运行时选择改挂到同家剩下的第一个模型（2026-11-26）。
 *
 * 编辑模型清单不再拦「在用」：删掉的正好是当前模型时不能留一条死引用，
 * 也不跨供应商猜（删 B 家的模型不该把当前模型带到 A 家）；同家一个不剩才清掉。
 * `thinking` 不动，与删除供应商同口径。
 */
function repointStoredSelection(providerId: string, models: string[]): void {
	if (!modelOverrideEnabled()) return;
	const stored = readStoredSelection();
	if (stored?.providerId !== providerId || models.includes(stored.modelId)) return;
	if (models.length > 0) {
		writeStoredSelection({ providerId, modelId: models[0] });
		return;
	}
	clearStoredSelectionIf(providerId);
}

/** 全局默认思考档；null = 没设过（新会话建档落到 off） */
export function runtimeThinking(): ThinkingLevel | null {
	return modelOverrideEnabled() ? storedThinking : null;
}

/**
 * 设全局默认思考档（2026-11-21 用户口径：设置里默认模型要能带档位，新会话好继承）。
 * 按当前全局模型的支持域 clamp（域内最低支持档兜底）；只改档不换模型，写同一份 runtime.json。
 * 切模型时这里不动：档保持原值，消费方按新模型支持域再 clamp。
 */
export function setRuntimeThinking(level: ThinkingLevel): SetModelResult {
	if (!modelOverrideEnabled()) {
		return {
			ok: false,
			reason: "override_disabled",
			message: "模型切换被 MODEL_RUNTIME_OVERRIDE=false 关闭",
		};
	}
	if (isFaux()) {
		return { ok: false, reason: "faux", message: "faux 是假模型，没有可切换的真实模型" };
	}
	ensureDocument();
	if (!document) {
		return {
			ok: false,
			reason: "llm_not_configured",
			message: "未配置 LLM_API_KEY（mock 流），没有档位可设",
		};
	}
	const selected = resolveSelection();
	if (!selected) {
		return { ok: false, reason: "llm_not_configured", message: "没有可用模型，没有档位可设" };
	}
	const applied = clampThinkingLevel(level, thinkingLevelsFor(selected.providerId, selected.modelId));
	storedThinking = applied;
	try {
		writeJsonAtomic(runtimeStatePath(), {
			model: { providerId: selected.providerId, modelId: selected.modelId },
			thinking: applied,
			at: new Date().toISOString(),
		});
		storedSignature = fileSignature(runtimeStatePath());
		storedLoaded = true;
	} catch (error) {
		console.warn(`[model] 思考档写不进 ${runtimeStatePath()}: ${errorText(error)}`);
	}
	console.log(`[model] 全局默认思考档 → ${applied}`);
	return { ok: true, model: selected.modelId, provider: selected.providerId, models: [], thinking: applied };
}

/**
 * 当前模型配置。返回 null = 未配置（mock 流）。
 *
 * 注意：`providerId` 与 `modelId` 必须成对看待。只比 `modelId` 会把
 * "同名模型换供应商"误判成没变（审查 S1）。
 */
export function readLlmConfig(): LlmConfig | null {
	if (isFaux()) return fauxConfig();
	ensureDocument();
	if (!document) return null;
	const selected = resolveSelection();
	if (!selected) return null;
	const provider = document.providers.find((entry) => entry.id === selected.providerId);
	if (!provider) return null;
	return {
		model: { provider: selected.providerId, modelId: selected.modelId },
		fastModel: {
			provider: selected.providerId,
			modelId: fastModelIdOf(selected.modelId),
		},
	};
}

// ── 派生模型 ─────────────────────────────────────────────

/**
 * 聊天档位的**思考变体**（2026-11-04 思考档位方案 D1/D3）。
 *
 * 档位不靠换模型（换模型 = 上游缓存清零），而是**同一个模型的思考变体**（off/low/medium/high/max）：
 * `off → enable_thinking:false`；`low/medium/high/max → reasoning_effort:<档>`。
 * 透传手段与任务派生模型同款：`samplingParams` 的键原样合并进上游请求体、且最后写入，
 * `model` 盖回真实模型名（派生 id 漏到上游就 404）。
 * 支持域校验在调用方（/mode 直接 400；X-Mode / D3 按 `clampThinkingLevel` 落回）。
 */
/**
 * 会话级模型切换的回滚开关（2026-11-19）：false/0/off = 回到旧的全局对齐行为
 * （每轮把会话拉到当前全局默认）；默认开 = 会话自己记模型、主模型只在建会话时读一次。
 * 消费处每轮懒读，改完重启也不影响已存配置。
 */
export function chatSessionModelEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	const raw = (env.CHAT_SESSION_MODEL ?? "").trim().toLowerCase();
	return !["false", "0", "off"].includes(raw);
}

export function chatModelRef(thinking: ThinkingLevel): ModelRef {
	const config = readLlmConfig();
	if (!config) throw new Error("LLM 未配置");
	return chatModelRefFor(config.model.provider, config.model.modelId, thinking);
}

/**
 * 指定模型的思考变体引用（2026-11-19 会话级模型切换）。
 *
 * 和 `chatModelRef` 同一套派生 / 注册逻辑，只是模型不再取全局选择：
 * 会话自己的模型、新会话请求里带的模型都从这里进 durable。
 * 基座不在目录里 → 抛错，调用方转 400 / 回退，不静默换模型。
 */
export function chatModelRefFor(
	providerId: string,
	modelId: string,
	thinking: ThinkingLevel,
): ModelRef {
	if (isFaux()) return { provider: providerId, modelId };
	const baseModelId = modelId.split("#")[0] ?? modelId;
	const spec = thinkingVariantSpec(providerId, baseModelId, thinking);
	const key = variantKey(providerId, spec.id);
	if (!variantSpecs.has(key)) {
		const base = currentModels().getModel(providerId, baseModelId);
		if (!base) {
			throw new Error(`聊天模型不在目录里：${providerId}/${baseModelId}`);
		}
		registerVariantSpec(spec);
		revision += 1;
		currentModels(); // 立刻把新变体发布进单例
	}
	return { provider: providerId, modelId: spec.id };
}

/**
 * 模型在目录里是否可用（2026-11-19 会话级模型切换的修复判定）：
 * 精确变体在 / 基座在都算可用；变体缺失会在 `chatModelRefFor` 里补注册。
 */
export function modelAvailable(providerId: string, modelId: string): boolean {
	try {
		const baseModelId = modelId.split("#")[0] ?? modelId;
		const models = currentModels();
		return Boolean(
			models.getModel(providerId, modelId) ?? models.getModel(providerId, baseModelId),
		);
	} catch {
		return false;
	}
}

/** 某模型支持的思考档：providers.json 声明优先，缺省 `["off","low","high"]` */
export function thinkingLevelsFor(providerId: string, modelId: string): ThinkingLevel[] {
	const entry = document?.providers.find((provider) => provider.id === providerId);
	const declared = entry?.modelThinkingLevels?.[modelId];
	return declared && declared.length > 0 ? [...declared] : [...DEFAULT_THINKING_LEVELS];
}

/** 当前选中模型的支持域（/mode 校验、换模型回退都用它） */
export function currentThinkingLevels(): ThinkingLevel[] {
	const config = readLlmConfig();
	if (!config) return [...DEFAULT_THINKING_LEVELS];
	return thinkingLevelsFor(config.model.provider, config.model.modelId);
}

/**
 * 落回支持域内 **≤ 目标档的最高档**（序 `off < low < medium < high < max`）。
 * 2026-11-04 思考档位 D8：换模型 / X-Mode / D3 目标档越界时用，不靠报错把用户卡住。
 * 2026-11-26 修正：目标档比支持域最低档还低时（如域 `["low","high","max"]` 上的目标 `off`），
 * 回**域内按等级序最低的支持档**，不再硬编码 `off`（上游可能根本不支持关闭思考）。
 */
export function clampThinkingLevel(level: ThinkingLevel, domain: ThinkingLevel[]): ThinkingLevel {
	const supported = domain.length > 0 ? domain : DEFAULT_THINKING_LEVELS;
	for (let index = THINKING_LEVEL_ORDER.indexOf(level); index >= 0; index -= 1) {
		const candidate = THINKING_LEVEL_ORDER[index];
		if (candidate && supported.includes(candidate)) return candidate;
	}
	// 目标比域内最低档还低：取域内最低的支持档（不硬编码 off）
	return THINKING_LEVEL_ORDER.find((candidate) => supported.includes(candidate)) ?? "off";
}

// ── 思考档自动探活（2026-11-04 D1）───────────────────────

/**
 * 从没声明过档位的模型，切过去时后台试一遍真实支持域。
 *
 * 判定口径（任务书 §2.1）：
 *   - 2xx → 支持；
 *   - 400/404/422 且错误体提到 reasoning/effort/thinking/InvalidParameter/invalid → 不支持；
 *   - 其他（5xx/认证/网络/超时）→ **未知**，一个未知就整份不写（写一半等于撒谎），UI 走缺省域。
 *
 * `off` 不探：`enable_thinking:false` 是兼容基线，一律视为支持。
 * 探活只读 providers.json 里的 baseUrl / keyEnv，密钥现读 env，绝不落盘、绝不进日志。
 */
const PROBE_LEVELS: ThinkingLevel[] = ["minimal", "low", "medium", "high", "xhigh", "max"];
const PROBE_TIMEOUT_MS = 8_000;
/** 同一时刻最多两个模型的探活（串行跑档位）；超出的排队，避免上游限流连坐 */
const PROBE_MAX_CONCURRENT = 2;
/** 错误体里出现这些词 = 上游在抱怨思考档（大小写不敏感） */
const PROBE_REJECT_PATTERN = /reasoning|effort|thinking|invalidparameter|invalid/i;

type ProbeVerdict =
	| { kind: "ok"; status: number }
	| { kind: "rejected"; status: number; reason: string }
	| { kind: "unknown"; cause: string; status?: number };

/** 回滚开关：false = 完全不探不写（UI 走缺省域） */
export function thinkingProbeEnabled(): boolean {
	return (process.env.MODEL_PROBE_LEVELS ?? "").trim().toLowerCase() !== "false";
}

/** 错误体里的命中词只用于日志枚举；`InvalidParameter` 归一成 `invalid_parameter` */
function normalizeProbeReason(value: string): string {
	const lower = value.trim().toLowerCase();
	if (lower === "invalidparameter") return "invalid_parameter";
	return lower.replace(/[^a-z0-9_]+/g, "_").replace(/^_+|_+$/g, "") || "invalid";
}

/** 优先取结构化 error.code（上游多半有），没有再看命中词 */
function probeReasonOf(body: string): string | null {
	const code = /"code"\s*:\s*"([^"]+)"/i.exec(body)?.[1];
	if (code && PROBE_REJECT_PATTERN.test(code)) return normalizeProbeReason(code);
	const hit = PROBE_REJECT_PATTERN.exec(body)?.[0];
	return hit ? normalizeProbeReason(hit) : null;
}

async function probeLevel(
	entry: ProviderEntry,
	modelId: string,
	level: ThinkingLevel,
): Promise<ProbeVerdict> {
	const key = process.env[entry.keyEnv]?.trim();
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
	try {
		const response = await fetch(`${entry.baseUrl.replace(/\/+$/, "")}/chat/completions`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				...(key ? { authorization: `Bearer ${key}` } : {}),
			},
			body: JSON.stringify({
				model: modelId,
				messages: [{ role: "user", content: "ping" }],
				max_tokens: 16,
				reasoning_effort: level,
				stream: false,
			}),
			signal: controller.signal,
		});
		if (response.ok) {
			// 只要状态码；正文丢弃（最多是个 pong，不记内容）
			await response.text().catch(() => "");
			return { kind: "ok", status: response.status };
		}
		// 错误体最多读 2KB：只用来匹配枚举词，绝不写进日志
		const body = (await response.text().catch(() => "")).slice(0, 2_000);
		if (response.status === 400 || response.status === 404 || response.status === 422) {
			const reason = probeReasonOf(body);
			if (reason) return { kind: "rejected", status: response.status, reason };
		}
		return { kind: "unknown", cause: `http_${response.status}`, status: response.status };
	} catch {
		return { kind: "unknown", cause: controller.signal.aborted ? "timeout" : "network" };
	} finally {
		clearTimeout(timer);
	}
}

let activeProbes = 0;
const waitingProbes: (() => void)[] = [];

/** 模型级并发闸：最多两个在探，其余排队（同模型已在 Map 里，不会重复入队） */
async function withProbeSlot<T>(run: () => Promise<T>): Promise<T> {
	if (activeProbes >= PROBE_MAX_CONCURRENT) {
		await new Promise<void>((resolve) => waitingProbes.push(resolve));
	}
	activeProbes += 1;
	try {
		return await run();
	} finally {
		activeProbes -= 1;
		waitingProbes.shift()?.();
	}
}

/** 进行中的探活（键 = provider|model）：同模型并发切换只探一次 */
const probeTasks = new Map<string, Promise<void>>();

function describeVerdict(verdict: ProbeVerdict): string {
	if (verdict.kind === "ok") return "ok";
	if (verdict.kind === "rejected") return `rejected(${verdict.status} ${verdict.reason})`;
	return `unknown(${verdict.cause})`;
}

/** 探完落盘；任何异常只记日志，绝不外抛到聊天主链路 */
export async function probeAndPersist(providerId: string, modelId: string): Promise<void> {
	const verdicts = new Map<ThinkingLevel, ProbeVerdict>();
	let entry: ProviderEntry | undefined;
	for (const level of PROBE_LEVELS) {
		// 每档前重读：用户可能在探活期间改了地址 / 删了模型
		ensureDocument();
		entry = document?.providers.find((provider) => provider.id === providerId);
		if (!entry || !entry.models.includes(modelId)) return;
		verdicts.set(level, await probeLevel(entry, modelId, level));
	}

	const summary = PROBE_LEVELS.map(
		(level) => `${level}=${describeVerdict(verdicts.get(level)!)}`,
	).join(" ");

	// 落盘前再确认一次：期间可能已被声明（声明 = 事实源，永不覆盖）
	ensureDocument();
	const latest = document?.providers.find((provider) => provider.id === providerId);
	if (!latest || !latest.models.includes(modelId)) return;
	const declared = latest.modelThinkingLevels?.[modelId];
	if (declared && declared.length > 0) {
		console.log(
			`[probe] ${providerId}/${modelId} ${summary} -> 已声明(${JSON.stringify(declared)})，不覆盖`,
		);
		return;
	}

	// 2026-11-26：上游元数据优先（与检测端点同源）。元数据是上游自述的完整支持域，
	// 比单档探测更权威；有它就照写，探测里的 unknown 不拦。
	const meta = await fetchModelLimits(latest, modelId);
	const source = meta.thinkingLevels.length > 0 ? "meta" : "probe";

	// 元数据请求期间可能又被声明 / 模型被删：落盘前再确认一次。
	ensureDocument();
	const current = document?.providers.find((provider) => provider.id === providerId);
	if (!current || !current.models.includes(modelId)) return;
	const declaredNow = current.modelThinkingLevels?.[modelId];
	if (declaredNow && declaredNow.length > 0) {
		console.log(
			`[probe] ${providerId}/${modelId} ${summary} -> 已声明(${JSON.stringify(declaredNow)})，不覆盖`,
		);
		return;
	}

	let levels: ThinkingLevel[];
	if (source === "meta") {
		levels = [...meta.thinkingLevels];
	} else {
		// 元数据缺失：回到旧行为——任一档 unknown 就不写；否则 off + 探测 ok。
		const unknown = PROBE_LEVELS.filter((level) => verdicts.get(level)?.kind === "unknown");
		if (unknown.length > 0) {
			// 未知不等于不支持：宁可不写，让 UI 按缺省域兜底
			console.log(`[probe] ${providerId}/${modelId} ${summary} -> 未写入(unknown)`);
			return;
		}
		const supported = new Set(
			PROBE_LEVELS.filter((level) => verdicts.get(level)?.kind === "ok"),
		);
		levels = THINKING_LEVEL_ORDER.filter(
			(level) => level === "off" || supported.has(level),
		);
	}
	const next: ProvidersDocument = {
		...document!,
		providers: document!.providers.map((provider) =>
			provider.id === providerId
				? {
						...provider,
						modelThinkingLevels: {
							...(provider.modelThinkingLevels ?? {}),
							[modelId]: levels,
						},
					}
				: provider,
		),
	};
	persistDocument(next);
	console.log(
		`[probe] ${providerId}/${modelId} ${summary} -> ${source} ${JSON.stringify(levels)}`,
	);
}

/**
 * 切模型成功后的后台触发（任务书 §2.3）。
 *
 * 不阻塞响应、不返回结果：写盘后下一次打开菜单 / 对齐会话自然按新声明走。
 * 已声明 / faux / `PROVIDERS_CONFIG=false` / 没有 key 的供应商一律跳过；
 * 同模型并发只探一次（in-flight Map）。
 */
export function scheduleThinkingProbe(providerId: string, modelId: string): void {
	if (!thinkingProbeEnabled() || isFaux() || !providersConfigEnabled()) return;
	const key = variantKey(providerId, modelId);
	if (probeTasks.has(key)) return;

	ensureDocument();
	// env 派生（文件缺失 / 运行期被删）没有落盘目标：探了也写不了，
	// 更不能顺手把文件"种"回来（ensureDocument 的既有口径）
	if (!document || documentSignature === "missing" || documentSignature === "env") return;
	const entry = document.providers.find((provider) => provider.id === providerId);
	if (!entry || !entry.models.includes(modelId)) return;
	// 声明 = 事实源：探过就不再探
	if ((entry.modelThinkingLevels?.[modelId]?.length ?? 0) > 0) return;
	if (!hasKey(entry)) {
		console.log(`[probe] ${providerId}/${modelId} skip(no-key)`);
		return;
	}

	const task = withProbeSlot(() => probeAndPersist(providerId, modelId))
		.catch((error) => {
			// 探活失败永不影响聊天；原始错误只进服务端日志
			console.warn(`[probe] ${providerId}/${modelId} 异常（忽略）: ${errorText(error)}`);
		})
		.finally(() => {
			probeTasks.delete(key);
		});
	probeTasks.set(key, task);
}

// ── 单模型检测（2026-11-05 模型元数据方案 §三）────────────

const DETECT_PING_TIMEOUT_MS = 6_000;
const DETECT_META_TIMEOUT_MS = 5_000;
/** 上游 /models 里常见的上下文 / 输出上限字段（大小写不敏感，扫一层嵌套） */
const CONTEXT_KEYS = [
	"context_length",
	"contextwindow",
	"context_window",
	"max_context_length",
	"max_model_len",
	"max_input_tokens",
	"input_token_limit",
	"inputtokenlimit",
];
const OUTPUT_KEYS = [
	"max_output_tokens",
	"max_completion_tokens",
	"output_token_limit",
	"outputtokenlimit",
	"max_output_length",
];

export interface ModelDetection {
	providerId: string;
	modelId: string;
	/** 拿到过任何 HTTP 响应 = 端点可达（不代表 2xx） */
	reachable: boolean;
	/** ping 的状态码；网络失败为 null */
	status: number | null;
	latencyMs: number | null;
	contextWindow: number | null;
	maxTokens: number | null;
	/** 推断出的支持域：上游元数据优先，其次探测为 ok 的档；实在拿不到才退已声明 / 缺省域 */
	thinkingLevels: ThinkingLevel[];
	/** 逐档结论：ok / rejected / unknown（UI 用来解释"为什么没勾上"） */
	levels: Record<string, "ok" | "rejected" | "unknown">;
	message: string;
}

export type DetectModelResult =
	| { ok: true; detection: ModelDetection }
	| { ok: false; status: 400 | 404 | 503; error: string; message: string };

function authHeaders(entry: ProviderEntry): Record<string, string> {
	const key = process.env[entry.keyEnv]?.trim();
	return {
		"content-type": "application/json",
		...(key ? { authorization: `Bearer ${key}` } : {}),
	};
}

interface PingOutcome {
	reached: boolean;
	status: number | null;
	latencyMs: number | null;
	cause?: string;
}

async function pingModel(entry: ProviderEntry, modelId: string): Promise<PingOutcome> {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), DETECT_PING_TIMEOUT_MS);
	const started = Date.now();
	try {
		const response = await fetch(`${entry.baseUrl.replace(/\/+$/, "")}/chat/completions`, {
			method: "POST",
			headers: authHeaders(entry),
			body: JSON.stringify({
				model: modelId,
				messages: [{ role: "user", content: "ping" }],
				max_tokens: 8,
				stream: false,
			}),
			signal: controller.signal,
		});
		// 只要状态码与耗时；正文丢弃（可能含上游回显，不进日志）
		await response.text().catch(() => "");
		return { reached: true, status: response.status, latencyMs: Date.now() - started };
	} catch {
		return {
			reached: false,
			status: null,
			latencyMs: null,
			cause: controller.signal.aborted ? "timeout" : "network",
		};
	} finally {
		clearTimeout(timer);
	}
}

function numberField(record: Record<string, unknown>, keys: string[]): number | undefined {
	for (const [rawKey, value] of Object.entries(record)) {
		if (!keys.includes(rawKey.toLowerCase())) continue;
		const parsed = positiveInt(value);
		if (parsed !== undefined) return parsed;
	}
	return undefined;
}

const REASONING_LEVEL_KEYS = ["reasoning_levels", "reasoninglevels"];
const SUPPORTED_REASONING_LEVEL_KEYS = ["supported_reasoning_levels", "supportedreasoninglevels"];

/**
 * 从模型记录抽上游声明的思考档（2026-11-26）。
 *
 * 认两种形状：`reasoning_levels: ["low","high","max"]` 与
 * `supported_reasoning_levels: [{ "effort": "low" }]`。只留本仓已知档位
 * （`none` 等一律过滤），按本仓等级序去重；上游顺序不作为契约。
 * 顶层没有再看一层嵌套（与上下文字段同口径）。
 */
function reasoningLevelsFromRecord(record: Record<string, unknown>): ThinkingLevel[] {
	const kept = new Set<ThinkingLevel>();
	const add = (raw: unknown): void => {
		if (typeof raw !== "string") return;
		const level = raw.trim().toLowerCase();
		if (THINKING_LEVEL_SET.has(level)) kept.add(level as ThinkingLevel);
	};
	const scan = (value: Record<string, unknown>): void => {
		for (const [rawKey, rawValue] of Object.entries(value)) {
			const key = rawKey.trim().toLowerCase();
			if (REASONING_LEVEL_KEYS.includes(key)) {
				if (Array.isArray(rawValue)) rawValue.forEach(add);
				continue;
			}
			if (SUPPORTED_REASONING_LEVEL_KEYS.includes(key)) {
				if (!Array.isArray(rawValue)) continue;
				for (const item of rawValue) {
					if (typeof item === "string") add(item);
					else if (item && typeof item === "object") {
						add((item as { effort?: unknown }).effort);
					}
				}
			}
		}
	};
	scan(record);
	if (kept.size === 0) {
		for (const value of Object.values(record)) {
			if (!value || typeof value !== "object" || Array.isArray(value)) continue;
			scan(value as Record<string, unknown>);
		}
	}
	return THINKING_LEVEL_ORDER.filter((level) => kept.has(level));
}

/** 从模型记录里抽上下文 / 输出上限与上游声明的思考档；再看一层嵌套（如 OpenRouter 的 top_provider） */
function limitsFromRecord(record: Record<string, unknown>): {
	contextWindow: number | null;
	maxTokens: number | null;
	thinkingLevels: ThinkingLevel[];
} {
	let contextWindow = numberField(record, CONTEXT_KEYS) ?? null;
	let maxTokens = numberField(record, OUTPUT_KEYS) ?? null;
	if (contextWindow === null || maxTokens === null) {
		for (const value of Object.values(record)) {
			if (!value || typeof value !== "object" || Array.isArray(value)) continue;
			const nested = value as Record<string, unknown>;
			contextWindow ??= numberField(nested, CONTEXT_KEYS) ?? null;
			maxTokens ??= numberField(nested, OUTPUT_KEYS) ?? null;
		}
	}
	return { contextWindow, maxTokens, thinkingLevels: reasoningLevelsFromRecord(record) };
}

function modelRecordFrom(payload: unknown, modelId: string): Record<string, unknown> | null {
	const bucket = payload as { data?: unknown; models?: unknown } | null;
	const candidates = [payload, bucket?.data, bucket?.models];
	for (const candidate of candidates) {
		if (!Array.isArray(candidate)) {
			if (candidate && typeof candidate === "object" && candidate !== bucket) {
				const record = candidate as { id?: unknown; model?: unknown; name?: unknown };
				if (record.id === modelId || record.model === modelId || record.name === modelId) {
					return candidate as Record<string, unknown>;
				}
			}
			continue;
		}
		for (const item of candidate) {
			if (!item || typeof item !== "object") continue;
			const record = item as { id?: unknown; model?: unknown; name?: unknown };
			if (record.id === modelId || record.model === modelId || record.name === modelId) {
				return item as Record<string, unknown>;
			}
		}
	}
	return null;
}

/** 先看 /models 列表，再退到单模型端点；拿不到就 null（不猜） */
async function fetchModelLimits(
	entry: ProviderEntry,
	modelId: string,
): Promise<{
	contextWindow: number | null;
	maxTokens: number | null;
	thinkingLevels: ThinkingLevel[];
}> {
	const base = entry.baseUrl.replace(/\/+$/, "");
	const headers: Record<string, string> = {};
	const key = process.env[entry.keyEnv]?.trim();
	if (key) headers.authorization = `Bearer ${key}`;
	const readJson = async (url: string): Promise<unknown> => {
		try {
			const response = await fetch(url, {
				headers,
				signal: AbortSignal.timeout(DETECT_META_TIMEOUT_MS),
			});
			if (!response.ok) return null;
			const text = await response.text();
			if (text.length > 1_000_000) return null;
			return JSON.parse(text) as unknown;
		} catch {
			return null;
		}
	};

	const list = await readJson(`${base}/models`);
	const found = list ? modelRecordFrom(list, modelId) : null;
	const fromList = found
		? limitsFromRecord(found)
		: { contextWindow: null, maxTokens: null, thinkingLevels: [] as ThinkingLevel[] };
	if (fromList.contextWindow !== null && fromList.maxTokens !== null) return fromList;
	const single = await readJson(`${base}/models/${encodeURIComponent(modelId)}`);
	const singleRecord =
		single && typeof single === "object" && !Array.isArray(single)
			? ((single as { data?: unknown }).data && typeof (single as { data?: unknown }).data === "object"
				? ((single as { data: Record<string, unknown> }).data)
				: (single as Record<string, unknown>))
			: null;
	const fromSingle = singleRecord
		? limitsFromRecord(singleRecord)
		: { contextWindow: null, maxTokens: null, thinkingLevels: [] as ThinkingLevel[] };
	// 列表里缺的字段由单模型端点补；思考档优先用列表那份（同一份上游元数据，列表通常更全）
	return {
		contextWindow: fromList.contextWindow ?? fromSingle.contextWindow,
		maxTokens: fromList.maxTokens ?? fromSingle.maxTokens,
		thinkingLevels:
			fromList.thinkingLevels.length > 0 ? fromList.thinkingLevels : fromSingle.thinkingLevels,
	};
}

/**
 * 检测一个模型（只读，不写配置）：
 *   - 真打一次 /chat/completions 看连通；
 *   - 从 /models 找上下文 / 输出上限与上游声明的思考档（`reasoning_levels`）；
 *   - 并行探 minimal/low/medium/high/xhigh/max 思考档（off 视为兼容基线，不探）。
 * 允许检测尚未加入 models[] 的 ID——添加模型本来就是"先检测再添加"。
 */
export async function detectProviderModel(
	providerId: string,
	rawModelId: string,
): Promise<DetectModelResult> {
	if (!providersConfigEnabled()) {
		return {
			ok: false,
			status: 400,
			error: "providers_disabled",
			message: "PROVIDERS_CONFIG=false：供应商配置文件已停用",
		};
	}
	ensureDocument();
	const entry = document?.providers.find((provider) => provider.id === providerId);
	if (!entry) {
		return { ok: false, status: 404, error: "unknown_provider", message: `没有这个供应商：${providerId}` };
	}
	const modelId = rawModelId.trim();
	if (!modelId) {
		return { ok: false, status: 400, error: "bad_request", message: "需要 modelId" };
	}

	// 八路并行：ping / 元数据 / 六个思考档；任何一路慢都不拖住其它
	const levelProbes = Promise.all(PROBE_LEVELS.map((level) => probeLevel(entry, modelId, level)));
	const [ping, limits] = await Promise.all([
		pingModel(entry, modelId),
		fetchModelLimits(entry, modelId),
	]);
	const verdicts = await levelProbes;

	const levels: Record<string, "ok" | "rejected" | "unknown"> = {};
	PROBE_LEVELS.forEach((level, index) => {
		const verdict = verdicts[index];
		levels[level] = verdict?.kind === "ok" ? "ok" : verdict?.kind === "rejected" ? "rejected" : "unknown";
	});
	// 支持域取值优先级（2026-11-26）：
	//   1. 上游 /models 给了 reasoning_levels → 用元数据（不补 off）；
	//   2. 没给 → 探测通过的档（不补 off）；
	//   3. 探测全 unknown/rejected → 该 provider 已声明的 levels；
	//   4. 再没有 → 缺省域。
	const declaredLevels = entry.modelThinkingLevels?.[modelId];
	const probedLevels = PROBE_LEVELS.filter((level) => levels[level] === "ok");
	const thinkingLevels: ThinkingLevel[] =
		limits.thinkingLevels.length > 0
			? [...limits.thinkingLevels]
			: probedLevels.length > 0
				? [...probedLevels]
				: declaredLevels && declaredLevels.length > 0
					? [...declaredLevels]
					: [...DEFAULT_THINKING_LEVELS];
	const reachable =
		ping.reached || verdicts.some((verdict) => verdict.kind !== "unknown" || verdict.status !== undefined);

	const okStatus = ping.status !== null && ping.status >= 200 && ping.status < 300;
	const message = !reachable
		? `没连上（${ping.cause ?? "network"}）`
		: okStatus
			? limits.contextWindow !== null
				? "模型可用，已拿到上下文"
				: "模型可用；上游没给上下文，请手填"
			: `端点可达，但请求被拒（HTTP ${ping.status}）`;

	// 只记枚举与耗时；不记上游错误正文
	console.log(
		`[detect] ${providerId}/${modelId} reachable=${reachable} status=${ping.status ?? "none"} ` +
			`ctx=${limits.contextWindow ?? "none"} levels=${JSON.stringify(levels)}`,
	);

	return {
		ok: true,
		detection: {
			providerId,
			modelId,
			reachable,
			status: ping.status,
			latencyMs: ping.latencyMs,
			contextWindow: limits.contextWindow,
			maxTokens: limits.maxTokens,
			thinkingLevels,
			levels,
			message,
		},
	};
}

/**
 * 从会话里存的模型引用读档位（`<模型>#think-<档>`）。
 *
 * 旧后缀读兼容（方案 D3）：`#think-on` 按 `high`、`#think-off` 按 `off`；
 * 不带后缀（更早的会话）返回 null，由调用方按粘性/默认处理。
 */
export function levelFromModelId(modelId: string): ThinkingLevel | null {
	const suffix = /#think-([a-z]+)$/.exec(modelId)?.[1];
	if (!suffix) return null;
	if (suffix === "on") return "high";
	return THINKING_LEVEL_SET.has(suffix) ? (suffix as ThinkingLevel) : null;
}

export interface TaskSampling {
	temperature?: number;
	maxTokens?: number;
	responseFormat?: unknown;
}

/** 参数 → 稳定后缀。同参数复用同一个派生模型，避免每次请求都往目录里塞新模型 */
function variantSuffix(params: TaskSampling): string {
	const temperature = typeof params.temperature === "number" ? params.temperature : "-";
	const maxTokens = typeof params.maxTokens === "number" ? params.maxTokens : "-";
	const format = params.responseFormat ? String(JSON.stringify(params.responseFormat)) : "-";
	// 只取哈希的前 8 位：够区分，也不会把整段 JSON 塞进模型 id
	const digest = createHash("sha256").update(format).digest("hex").slice(0, 8);
	// 任务一律思考开：把思考标志编进 id，避免同参数两种思考档互相覆盖
	return `t${temperature}m${maxTokens}r${format === "-" ? "-" : digest}th1`;
}

/**
 * 任务通道要用哪个模型引用：在当前模型上挂参数派生一份。
 *
 * - faux 模式只有一个模型、上游请求体也不存在 → 直接返回当前引用；
 * - 未配置 LLM → 抛错（调用方已经先判过 `readLlmConfig()`）。
 */
export function taskModelRef(params: TaskSampling): ModelRef {
	const config = readLlmConfig();
	if (!config) throw new Error("LLM 未配置");
	if (isFaux()) return config.model;

	const { provider, modelId } = config.model;
	const id = `${modelId}#${variantSuffix(params)}`;
	const key = variantKey(provider, id);
	if (!variantSpecs.has(key)) {
		const base = currentModels().getModel(provider, modelId);
		if (!base) throw new Error("当前模型不在目录里，无法派生任务模型");
		const samplingParams: Record<string, unknown> = {
			// 关键：派生模型只活在 harness 的模型目录里，**上游必须收到真实模型名**
			model: modelId,
			// 任务一律思考开：一次性会话无历史包袱，质量优先
			enable_thinking: true,
		};
		if (typeof params.temperature === "number") samplingParams.temperature = params.temperature;
		// max_tokens 也走 samplingParams：它最后写入，能盖掉模型自身的默认上限
		if (typeof params.maxTokens === "number") samplingParams.max_tokens = params.maxTokens;
		if (params.responseFormat) samplingParams.response_format = params.responseFormat;
		variantSpecs.set(key, { id, providerId: provider, baseModelId: modelId, samplingParams });
		revision += 1;
		currentModels();
	}
	return { provider, modelId: id };
}

// ── faux / mock ──────────────────────────────────────────

let faux: { models: Models; config: LlmConfig } | null = null;

function fauxConfig(): LlmConfig {
	if (faux) return faux.config;
	const provider = fauxProvider({ models: [{ id: "faux" }], tokensPerSecond: 120 });
	const models = createModels();
	models.setProvider(provider.provider);
	// 每次模型请求消耗一条；给足量，省得探针里还要续队列。
	// LLM_FAUX_TOOL 让它"只会调工具、永远不收尾"，专门用来验工具回合上限。
	// bash 要给一份合法参数：默认空对象过不了内核校验，审批探针根本走不到 beforeTool。
	// LLM_FAUX_ARGS（JSON 对象）让探针给 faux 工具调用塞任意参数；不配时行为与改动前
	// 逐字一致（recall / bash 的合法参数、其余空对象）。仅测试用，不碰真实供应商。
	const toolName = process.env.LLM_FAUX_TOOL?.trim();
	const fauxArgs: Record<string, string> = (() => {
		const raw = process.env.LLM_FAUX_ARGS?.trim();
		if (raw) {
			try {
				const parsed = JSON.parse(raw) as unknown;
				if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
					return parsed as Record<string, string>;
				}
			} catch {
				// 非法 JSON 回落默认，别让探针的拼写错误把服务启动挂掉
			}
		}
		return toolName === "recall"
			? { query: "faux" }
			: toolName === "bash"
				? { command: "sleep 2" }
				: {};
	})();
	// 阶段 4.2 探针用：LLM_FAUX_REPLY 提供固定回复文本（含末行标记等）；未设置时逐字节不变。
	const fauxReplyRaw = process.env.LLM_FAUX_REPLY;
	const fauxReply =
		typeof fauxReplyRaw === "string" && fauxReplyRaw.length > 0 ? fauxReplyRaw : null;
	const respond = () =>
		toolName
			? fauxAssistantMessage([fauxToolCall(toolName, fauxArgs)], { stopReason: "toolUse" })
			: fauxAssistantMessage(fauxReply ?? "（faux 模型）链路已通。");
	provider.setResponses(Array.from({ length: 500 }, () => respond));
	const model = provider.getModel();
	const ref = { provider: model.provider, modelId: model.id };
	faux = { models, config: { model: ref, fastModel: ref } };
	return faux.config;
}

function fauxModels(): Models {
	fauxConfig();
	return faux!.models;
}

// ── 对外投影（接口文档 §2.8 / §2.10）────────────────────

function hasKey(entry: ProviderEntry): boolean {
	return Boolean(process.env[entry.keyEnv]?.trim());
}

/** composer 投影：不含 baseUrl / keyEnv / 任何密钥值 */
export function modelCatalog(): ModelCatalog {
	ensureDocument();
	if (isFaux()) {
		return {
			current: { providerId: "faux", modelId: "faux" },
			providers: (document?.providers ?? []).map(catalogOf),
		};
	}
	const config = readLlmConfig();
	return {
		current: config ? { providerId: config.model.provider, modelId: config.model.modelId } : null,
		providers: (document?.providers ?? []).map(catalogOf),
	};
}

/**
 * 所有会进会话的模型引用 → 上下文窗口（`${provider}/${modelId}`，2026-11-14）。
 *
 * 为什么不能只登记基座：会话里存的模型是**思考变体** `<模型>#think-<档>`
 * （`openChat` 用 `chatModelRef`），任务专线还会用参数变体 `<模型>#t…th1`；
 * 内核 `compactionPolicy()` 是按 `${provider}/${modelId}` **精确查表**的
 * （`compaction.js:194-203`），只登记基座会让百分比 / 绝对 K 对全部会话失效。
 *
 * 拿不到文档（faux / 未配置）时返回空表：调用方回落到内核默认白，不假装知道窗口。
 */
export function contextWindowsByRef(): Map<string, number> {
	const out = new Map<string, number>();
	const addTaskWindows = (): void => {
		for (const provider of taskProviders.values()) {
			for (const model of provider.getModels()) {
				out.set(`${provider.id}/${model.id}`, model.contextWindow);
			}
		}
	};
	try {
		ensureDocument();
	} catch {
		addTaskWindows();
		return out;
	}
	const doc = document;
	if (!doc) {
		addTaskWindows();
		return out;
	}
	const windowOf = (providerId: string, modelId: string): number => {
		const entry = doc.providers.find((item) => item.id === providerId);
		return entry?.modelMeta?.[modelId]?.contextWindow ?? CUSTOM_CONTEXT_WINDOW;
	};
	for (const entry of doc.providers) {
		for (const modelId of entry.models) {
			const window = windowOf(entry.id, modelId);
			out.set(`${entry.id}/${modelId}`, window);
			// 档位变体逐个登记：目录里没注册也没关系，压缩策略不等它注册
			for (const level of thinkingLevelsFor(entry.id, modelId)) {
				out.set(`${entry.id}/${modelId}#think-${level}`, window);
			}
		}
	}
	// 任务派生模型：窗口照抄基座，避免它们落回 16384 的兜底白
	for (const spec of variantSpecs.values()) {
		const key = `${spec.providerId}/${spec.id}`;
		if (!out.has(key)) out.set(key, windowOf(spec.providerId, spec.baseModelId));
	}
	// 执行会话专用 provider（2026-12-12 切片 B）：压缩的百分比按各自窗口换算。
	addTaskWindows();
	return out;
}

/**
 * composer 的模型行（2026-11-04 思考档位）：`{ id, thinkingLevels }`。
 * 设置页与 POST /agent/model 仍是扁平字符串，别顺手统一——那会破旧字段兼容。
 */function catalogOf(entry: ProviderEntry): CatalogProvider {
	return {
		id: entry.id,
		name: entry.name,
		models: entry.models.map((modelId) => ({
			id: modelId,
			thinkingLevels: thinkingLevelsFor(entry.id, modelId),
			contextWindow: entry.modelMeta?.[modelId]?.contextWindow ?? CUSTOM_CONTEXT_WINDOW,
			maxTokens: entry.modelMeta?.[modelId]?.maxTokens ?? CUSTOM_MAX_TOKENS,
		})),
		hasKey: hasKey(entry),
	};
}

function summaryOf(entry: ProviderEntry): ProviderSummary {
	return { id: entry.id, name: entry.name, models: [...entry.models], hasKey: hasKey(entry) };
}

/** 设置页投影：回填编辑需要 baseUrl / keyEnv；仍无任何密钥值 */
export function providerCatalog(): { providers: ProviderDetail[] } {
	ensureDocument();
	return { providers: (document?.providers ?? []).map((entry) => detailOf(entry)) };
}

export interface RuntimeModelInfo {
	/** 当前生效的模型 id；未配置（mock 流）时是 null */
	model: string | null;
	/** /healthz 的扁平清单：当前模型所在供应商的模型；不可切 / faux / mock 时 [] */
	models: string[];
}

/** /healthz：`models` 语义是"当前模型所在供应商的清单"（接口文档 §2.5） */
export function runtimeModelInfo(): RuntimeModelInfo {
	if (isFaux()) return { model: "faux", models: [] };
	const config = readLlmConfig();
	if (!config) return { model: null, models: [] };
	if (!modelOverrideEnabled()) return { model: config.model.modelId, models: [] };
	const provider = document?.providers.find((entry) => entry.id === config.model.provider);
	return { model: config.model.modelId, models: provider ? [...provider.models] : [] };
}

export type SetModelResult =
	| { ok: true; model: string; provider: string; models: string[]; thinking?: ThinkingLevel }
	| {
			ok: false;
			reason:
				| "override_disabled"
				| "faux"
				| "llm_not_configured"
				| "unknown_provider"
				| "unknown_model";
			message: string;
	  };

/** 运行时切模型（接口文档 §2.8）。校验、生效、持久化都在这一处。 */
export function setRuntimeModel(input: { modelId: string; providerId?: string }): SetModelResult {
	if (!modelOverrideEnabled()) {
		return {
			ok: false,
			reason: "override_disabled",
			message: "模型切换被 MODEL_RUNTIME_OVERRIDE=false 关闭",
		};
	}
	if (isFaux()) {
		return { ok: false, reason: "faux", message: "faux 是假模型，没有可切换的真实模型" };
	}
	ensureDocument();
	if (!document) {
		return {
			ok: false,
			reason: "llm_not_configured",
			message: "未配置 LLM_API_KEY（mock 流），没有模型可切",
		};
	}
	const modelId = input.modelId.trim();
	const providerId = input.providerId?.trim();
	// 显式给了 id 就只认它；旧形状只带 model 时落到第一家含这个模型的供应商（2026-11-26）
	const entry = providerId
		? document.providers.find((provider) => provider.id === providerId)
		: document.providers.find((provider) => provider.models.includes(modelId));
	if (!entry) {
		return providerId
			? {
					ok: false,
					reason: "unknown_provider",
					message: `没有这个供应商：${providerId}`,
				}
			: {
					ok: false,
					reason: "unknown_model",
					message: `没有供应商的清单里有这个模型：${modelId}`,
				};
	}
	if (!entry.models.includes(modelId)) {
		return {
			ok: false,
			reason: "unknown_model",
			message: `模型不在 ${entry.name} 的清单里：${modelId}`,
		};
	}
	const ref = { providerId: entry.id, modelId };
	writeStoredSelection(ref);
	return { ok: true, model: modelId, provider: entry.id, models: [...entry.models] };
}

// ── 供应商 CRUD（接口文档 §2.10）─────────────────────────

export interface ProviderInput {
	id?: string;
	previousId?: string;
	name?: string;
	baseUrl?: string;
	keyEnv?: string;
	models?: unknown;
	modelsUrl?: string;
	test?: boolean;
	/** 逐模型上下文 / 输出上限（键 = modelId；不传 = 保留旧值） */
	modelMeta?: unknown;
	/** 每模型思考档（不传 = 保留旧值） */
	modelThinkingLevels?: unknown;
	/** 每模型线协议（不传 = 保留旧值） */
	modelApis?: unknown;
	/**
	 * 供应商级默认协议（2026-12-13）：`undefined` = 保留旧值；`null` = 删除；
	 * 合法字符串 = 写入；其他值 → `400 bad_default_api`。
	 */
	defaultApi?: unknown;
	/** 允许空模型清单（新 UI 先建供应商、再逐个加模型；旧客户端不传 = 维持原校验） */
	allowEmptyModels?: boolean;
}

export type ProviderResult =
	| { ok: true; provider: ProviderDetail; message?: string }
	| { ok: false; status: 400 | 404; error: string; message: string };

function detailOf(entry: ProviderEntry): ProviderDetail {
	return {
		...summaryOf(entry),
		baseUrl: entry.baseUrl,
		keyEnv: entry.keyEnv,
		modelMeta: { ...(entry.modelMeta ?? {}) },
		modelThinkingLevels: Object.fromEntries(
			entry.models.map((modelId) => [modelId, thinkingLevelsFor(entry.id, modelId)]),
		),
		// 稀疏回显：让用户不翻 providers.json 也能看到哪个模型走哪种协议
		modelApis: { ...(entry.modelApis ?? {}) },
		// 生效值：UI 必须始终能渲染下拉（与 modelThinkingLevels 同口径）
		defaultApi: entry.defaultApi ?? DEFAULT_MODEL_API,
	};
}

function bad(error: string, message: string): ProviderResult {
	return { ok: false, status: 400, error, message };
}

/**
 * 界面直填密钥的绑定变量名：`LIFEDIARY_KEY_<ID大写>`，`-` → `_`。
 * id 只可能是 `[a-z0-9-]`，前缀以字母开头 —— 结果必然符合 KEY_ENV_PATTERN，
 * 因此**不需要放宽正则**（用户手填走的是原有校验）。
 */
export function providerKeyEnv(id: string): string {
	return `LIFEDIARY_KEY_${id.toUpperCase().replace(/-/g, "_")}`;
}

export type SetProviderSecretResult =
	| { ok: true; keyEnv: string }
	| { ok: false; status: 400 | 404 | 500; error: string; message: string };

/**
 * 密钥直填（接口文档 §2.10，2026-11-05）。
 *
 * 顺序是**先落盘再生效**：写密钥文件 → 同步 providers.json 的 keyEnv → 热注入 env。
 * 任一步失败都不谎报成功；错误信息里不含密钥值，日志只记 id 与变量名。
 */
export function setProviderSecret(providerId: string, rawKey: string): SetProviderSecretResult {
	if (!providersConfigEnabled()) {
		return { ok: false, status: 400, error: "providers_disabled", message: "PROVIDERS_CONFIG=false：供应商配置文件已停用" };
	}
	if (!providerSecretsEnabled()) {
		return { ok: false, status: 400, error: "secrets_disabled", message: "PROVIDER_SECRETS=false：界面直填密钥已停用" };
	}
	ensureDocument();
	const entry = document?.providers.find((provider) => provider.id === providerId);
	if (!entry) {
		return { ok: false, status: 404, error: "unknown_provider", message: `没有这个供应商：${providerId}` };
	}
	const apiKey = rawKey.trim();
	if (apiKey.length < 1 || apiKey.length > 512) {
		return { ok: false, status: 400, error: "bad_request", message: "apiKey 需要 1–512 个字符" };
	}

	const keyEnv = providerKeyEnv(entry.id);
	try {
		writeProviderKey(keyEnv, apiKey);
	} catch {
		// 失败原因（文件只读 / 内容损坏）只写服务端日志；响应不回显任何细节
		console.error(`[secret] provider ${entry.id} 密钥写入失败`);
		return { ok: false, status: 500, error: "secrets_write_failed", message: "密钥保存失败，请检查服务端数据目录" };
	}

	const next: ProvidersDocument = {
		...document!,
		providers: document!.providers.map((provider) =>
			provider.id === entry.id ? { ...provider, keyEnv } : provider,
		),
	};
	try {
		persistDocument(next);
	} catch {
		console.error(`[secret] provider ${entry.id} 的 keyEnv 写入 providers.json 失败`);
		return { ok: false, status: 500, error: "secrets_write_failed", message: "密钥已保存，但供应商配置写入失败" };
	}

	// 热注入：pi-ai 的 auth 层每次请求现读 env，下一轮立即用新 key；无需重启
	process.env[keyEnv] = apiKey;
	console.log(`[secret] provider ${entry.id} keyEnv 已更新（来源=界面）`);
	return { ok: true, keyEnv };
}

function normalizeModels(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	return dedupe(value.filter((item): item is string => typeof item === "string"));
}

function slugify(name: string): string {
	const base = name
		.toLowerCase()
		.normalize("NFKD")
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 40);
	return base || `provider-${Date.now().toString(36)}`;
}

function uniqueId(base: string, taken: Set<string>): string {
	if (!taken.has(base)) return base;
	let index = 2;
	while (taken.has(`${base}-${index}`)) index += 1;
	return `${base}-${index}`;
}

/** 从中文名生成的 slug 可能是保留字：加后缀再查重，不能直接落成 faux/mock */
function generatedId(name: string, taken: Set<string>): string {
	let base = slugify(name);
	if (RESERVED_PROVIDER_IDS.has(base)) base = `${base}-provider`;
	return uniqueId(base, taken);
}

function validBaseUrl(value: string): boolean {
	try {
		const url = new URL(value);
		return (url.protocol === "http:" || url.protocol === "https:") && Boolean(url.host);
	} catch {
		return false;
	}
}

/**
 * 上游 `recommended_api` → 本仓线协议（2026-12-13 OpenCode 直连模板）。
 *
 * 样例（OpenCode `/openai/v1/models`）里值是 `chat-completions` / `responses` /
 * `embeddings` / `images` / `systemone` …；只认两条对话协议，其余一律算非对话。
 * 返回 `undefined` = 上游没给这个字段，**保守保留**（跟随供应商默认），不凭 id 猜。
 */
const RECOMMENDED_API_MAP: Record<string, ModelApi> = {
	"chat-completions": "openai-completions",
	responses: "openai-responses",
};

type RecommendedModelApi = ModelApi | "other" | undefined;

function recommendedModelApi(value: string | undefined): RecommendedModelApi {
	if (value === undefined) return undefined;
	const api = value.trim().toLowerCase();
	return RECOMMENDED_API_MAP[api] ?? "other";
}

/** 非对话模型的 id 兜底正则：上游没给 `recommended_api` 时仍然滤掉明显的语音 / 嵌入 / 重排 */
const NON_CHAT_MODEL = /audio|realtime|embedding|rerank|tts|asr|moderation|transcription/i;

interface UpstreamModel {
	id: string;
	/** 上游 `recommended_api` 原文；字段缺失 = undefined */
	recommendedApi?: string;
}

/** 三种响应形状兼容：裸数组 / `{data:[…]}` / `{models:[…]}`，元素可为字符串或对象 */
function upstreamModelsFrom(payload: unknown): UpstreamModel[] {
	const bucket = payload as { data?: unknown; models?: unknown } | null;
	const arrays: unknown[] = [
		payload,
		bucket?.data,
		bucket?.models,
	];
	const models: UpstreamModel[] = [];
	for (const candidate of arrays) {
		if (!Array.isArray(candidate)) continue;
		for (const item of candidate) {
			if (typeof item === "string" && item.trim()) {
				models.push({ id: item.trim() });
				continue;
			}
			if (item && typeof item === "object") {
				const record = item as {
					id?: unknown;
					name?: unknown;
					model?: unknown;
					recommended_api?: unknown;
				};
				const value = record.id ?? record.model ?? record.name;
				if (typeof value !== "string" || !value.trim()) continue;
				models.push({
					id: value.trim(),
					...(typeof record.recommended_api === "string" && record.recommended_api.trim()
						? { recommendedApi: record.recommended_api.trim() }
						: {}),
				});
			}
		}
	}
	return models;
}

/**
 * 过滤后的模型行（`models` 与 `items` 的唯一来源，保证一一对应）：
 * 1. `recommended_api` 明确不是对话协议 → 丢弃（比 id 正则可靠）；
 * 2. 没声明 → 保留、`api=null`；
 * 3. id 命中 NON_CHAT → 丢弃（兜底）；命中不了的全部保留（宁可多给也不能悄悄丢掉能用的对话模型）。
 * 去重按过滤后的首个命中；上限 500 条。
 */
function modelItemsFrom(payload: unknown): ModelListItem[] {
	const items: ModelListItem[] = [];
	const seen = new Set<string>();
	for (const model of upstreamModelsFrom(payload)) {
		if (NON_CHAT_MODEL.test(model.id)) continue;
		const api = recommendedModelApi(model.recommendedApi);
		if (api === "other") continue;
		if (seen.has(model.id)) continue;
		seen.add(model.id);
		items.push({ id: model.id, api: api ?? null });
		if (items.length >= 500) break;
	}
	return items;
}

/**
 * 拉模型清单：三种响应形状兼容；超时 5s、响应 ≤1MB；错误里绝不带 key。
 * `allowEmpty` 只给「空清单 + modelsUrl 建档」用：上游返回空列表不是拉取失败，
 * 要由调用方区分为 `bad_models`（提示上游清单为空），而不是 models_fetch_failed。
 */
async function fetchModelList(
	baseUrl: string,
	keyEnv: string,
	options: { allowEmpty?: boolean } = {},
): Promise<{ ok: true; models: string[] } | { ok: false; error: string; message: string }> {
	const fetched = await fetchModelListWithKey(baseUrl, process.env[keyEnv]?.trim(), options);
	// 既有调用点（test:true / modelsUrl）只认扁平 id；推荐协议只在预览端点下发（2026-12-13）
	return fetched.ok ? { ok: true, models: fetched.models } : fetched;
}

/** `fetchModelList` 的直接 Key 版本（2026-12-13 临时预览端点；不落盘、不读 env） */
async function fetchModelListWithKey(
	baseUrl: string,
	key: string | undefined,
	options: { allowEmpty?: boolean } = {},
): Promise<
	| { ok: true; models: string[]; items: ModelListItem[] }
	| { ok: false; error: string; message: string }
> {
	let response: Response;
	try {
		response = await fetch(`${baseUrl.replace(/\/+$/, "")}/models`, {
			headers: key ? { authorization: `Bearer ${key}` } : {},
			signal: AbortSignal.timeout(5_000),
		});
	} catch {
		return { ok: false, error: "models_fetch_failed", message: "拉不到模型清单：连不上或超时" };
	}
	if (!response.ok) {
		return {
			ok: false,
			error: "models_fetch_failed",
			message: `拉不到模型清单：上游返回 ${response.status}`,
		};
	}
	const text = await response.text().catch(() => "");
	if (text.length > 1_000_000) {
		return { ok: false, error: "models_fetch_failed", message: "模型清单超过 1MB，拒绝读取" };
	}
	let payload: unknown;
	try {
		payload = JSON.parse(text);
	} catch {
		return { ok: false, error: "models_fetch_failed", message: "模型清单不是合法 JSON" };
	}
	const items = modelItemsFrom(payload);
	const models = items.map((item) => item.id);
	if (models.length === 0 && !options.allowEmpty) {
		return { ok: false, error: "models_fetch_failed", message: "模型清单为空或形状不认识" };
	}
	return { ok: true, models, items };
}

/** 上游模型清单的一条：`api=null` = 上游没声明推荐协议（保守保留，跟随供应商默认） */
export interface ModelListItem {
	id: string;
	api: ModelApi | null;
}

export interface PreviewProviderModelsInput {
	baseUrl?: unknown;
	apiKey?: unknown;
	providerId?: unknown;
}

export type PreviewProviderModelsResult =
	| { ok: true; models: string[]; items: ModelListItem[] }
	| { ok: false; status: 400 | 404; error: string; message: string };

/**
 * 临时预览上游模型清单（2026-12-13，接口文档 §2.10）：
 * 不写 providers.json / provider-keys.json / process.env，也不落任何 Key；
 * 日志只记 `provider=<id|adhoc>` 与条数，不记 baseUrl / Key / 上游响应。
 */
export async function previewProviderModels(
	input: PreviewProviderModelsInput,
): Promise<PreviewProviderModelsResult> {
	if (!providersConfigEnabled()) {
		return {
			ok: false,
			status: 400,
			error: "providers_disabled",
			message: "PROVIDERS_CONFIG=false：供应商配置文件已停用",
		};
	}
	const baseUrl =
		typeof input.baseUrl === "string" ? input.baseUrl.trim().replace(/\/+$/, "") : "";
	if (!baseUrl || baseUrl.length > 500 || !validBaseUrl(baseUrl)) {
		return {
			ok: false,
			status: 400,
			error: "bad_base_url",
			message: "baseUrl 需要 http/https 绝对地址（1–500 字符）",
		};
	}
	const rawKey = typeof input.apiKey === "string" ? input.apiKey.trim() : "";
	if (rawKey.length > 512) {
		return {
			ok: false,
			status: 400,
			error: "bad_request",
			message: "apiKey 不能超过 512 个字符",
		};
	}
	let key: string | undefined = rawKey || undefined;
	const providerId = typeof input.providerId === "string" ? input.providerId.trim() : "";
	// 只有没显式给 Key 时才查已保存供应商；查不到是 404，不是静默不带鉴权
	if (!key && providerId) {
		ensureDocument();
		const entry = document?.providers.find((provider) => provider.id === providerId);
		if (!entry) {
			return {
				ok: false,
				status: 404,
				error: "unknown_provider",
				message: `没有这个供应商：${providerId}`,
			};
		}
		key = process.env[entry.keyEnv]?.trim() || undefined;
	}
	const fetched = await fetchModelListWithKey(baseUrl, key, { allowEmpty: true });
	if (!fetched.ok) return { ok: false, status: 400, error: fetched.error, message: fetched.message };
	if (fetched.models.length === 0) {
		return {
			ok: false,
			status: 400,
			error: "bad_models",
			message: "上游清单为空：确认 Key 与 baseUrl 后再拉",
		};
	}
	console.log(`[models-preview] provider=${providerId || "adhoc"} count=${fetched.models.length}`);
	// models 是旧字段（扁平 id，向后兼容）；items 是同一批模型的 id + 推荐协议
	return { ok: true, models: fetched.models, items: fetched.items };
}

/**
 * 请求里的供应商默认协议（2026-12-13）：
 * `undefined` = 保留旧值；`null` = 删除；合法字符串 = 写入；其他 = 400。
 * 显式保存不静默吞错（与读盘的宽容口径不同）。
 */
function defaultApiInput(
	raw: unknown,
	existing: ProviderEntry | undefined,
): { ok: true; value: ModelApi | undefined } | { ok: false } {
	if (raw === undefined) return { ok: true, value: existing?.defaultApi };
	if (raw === null) return { ok: true, value: undefined };
	if (typeof raw === "string") {
		const api = raw.trim().toLowerCase();
		if (MODEL_API_SET.has(api)) return { ok: true, value: api as ModelApi };
	}
	return { ok: false };
}

/** 新增 / 更新供应商（带 id 且存在 = 更新） */
export async function saveProvider(input: ProviderInput): Promise<ProviderResult> {
	if (!providersConfigEnabled()) {
		return bad("providers_disabled", "PROVIDERS_CONFIG=false：供应商配置文件已停用");
	}
	ensureDocument();
	const doc = document ?? { schemaVersion: 1 as const, providers: [] };

	if (input.previousId && input.id && input.previousId.trim() !== input.id.trim()) {
		return bad("provider_id_locked", "供应商 id 不能改；要换 id 请新建一个供应商");
	}

	const name = input.name?.trim() ?? "";
	const baseUrl = (input.baseUrl?.trim() ?? "").replace(/\/+$/, "");
	const keyEnv = input.keyEnv?.trim() ?? "";
	if (!name || name.length > 80) return bad("bad_provider_name", "名称需要 1–80 个字符");
	if (!validBaseUrl(baseUrl)) return bad("bad_base_url", "baseUrl 需要 http/https 绝对地址");
	if (!KEY_ENV_PATTERN.test(keyEnv)) {
		return bad("bad_key_env", "keyEnv 只能是大写字母、数字、下划线，且不以数字开头（例如 LLM_API_KEY）");
	}

	const taken = new Set(doc.providers.map((entry) => entry.id));
	const requestedId = input.id?.trim();
	let id: string;
	if (requestedId) {
		if (!PROVIDER_ID_PATTERN.test(requestedId)) {
			return bad("bad_provider_id", "id 只能是小写字母、数字、连字符（例如 bailian）");
		}
		if (RESERVED_PROVIDER_IDS.has(requestedId)) {
			return bad("bad_provider_id", `id ${requestedId} 是保留字，不能用作供应商`);
		}
		id = requestedId;
	} else {
		const existing = input.previousId?.trim();
		id = existing ?? generatedId(name, taken);
	}

	// 搜索专用 key 不能拿来当模型 key（2026-12-07）：写盘前就拒绝，避免坏配置落盘到下次启动
	if (SEARCH_KEY_ENVS.has(keyEnv)) {
		return bad("search_key_as_model_key", searchKeyAsModelKeyMessage(id, keyEnv));
	}

	const existing = doc.providers.find((entry) => entry.id === id);
	const defaultApi = defaultApiInput(input.defaultApi, existing);
	if (!defaultApi.ok) {
		return bad(
			"bad_default_api",
			'defaultApi 只能是 "openai-completions" | "openai-responses"，或 null 清除',
		);
	}
	let models = normalizeModels(input.models);
	if (input.test) {
		// 测试只证明"key 有值 + 端点可访问"，不写文件，也不要求先填模型清单
		if (!process.env[keyEnv]?.trim()) {
			return bad("missing_key", `环境变量 ${keyEnv} 还没有值：把钥匙放进 .env 再来测`);
		}
		const fetched = await fetchModelList(baseUrl, keyEnv);
		if (!fetched.ok) return bad(fetched.error, fetched.message);
		const testModels = models.length > 0 ? models : fetched.models;
		return {
			ok: true,
			provider: {
				id,
				name,
				baseUrl,
				keyEnv,
				models: testModels,
				hasKey: true,
				modelMeta: {},
				modelThinkingLevels: Object.fromEntries(
					testModels.map((modelId) => [modelId, [...DEFAULT_THINKING_LEVELS]]),
				),
				modelApis: {},
				defaultApi: defaultApi.value ?? DEFAULT_MODEL_API,
			},
			message: "钥匙已就位（变量有值且模型清单可访问；不代表模型一定可用）",
		};
	}
	// 带 modelsUrl = 服务端代拉：允许先建空清单，拉取结果直接作为清单。
	// allowEmpty 让"上游清单为空"落到 bad_models（区别于是连不上 / 形状不认识）。
	const modelsUrl = input.modelsUrl?.trim() ?? "";
	if (modelsUrl) {
		const fetched = await fetchModelList(baseUrl, keyEnv, { allowEmpty: true });
		if (!fetched.ok) return bad(fetched.error, fetched.message);
		models = fetched.models;
		// 拉取成功但上游是空列表：明确报上游为空，不能借用旧清单假装拉到了
		if (models.length === 0) {
			return bad("bad_models", "上游清单为空：确认 Key 与 baseUrl 后再拉，或直接填几个模型 id");
		}
	}
	// 编辑既有供应商且没填新清单时，沿用原清单（避免清空后选中的模型悬空）
	// allowEmptyModels 是新 UI 的显式语义：先建空供应商，再逐个添加模型。
	const allowEmptyModels = input.allowEmptyModels === true;
	if (models.length === 0 && existing && !allowEmptyModels) models = [...existing.models];
	if (models.length === 0 && !allowEmptyModels) {
		return bad("bad_models", "模型清单不能为空：填几个模型 id，或先存 Key 后拉取清单");
	}

	// 思考档 / 元数据：传了就以请求为准（UI 逐模型编辑），没传就保留旧值并随清单裁剪。
	const levels = modelThinkingLevelsInput(input.modelThinkingLevels, models);
	if (levels === null) {
		return bad("bad_thinking_levels", "modelThinkingLevels 必须是 { modelId: 档位数组 }");
	}
	const meta = modelMetaInput(input.modelMeta, models);
	if (meta === null) {
		return bad("bad_model_meta", "modelMeta 必须是 { modelId: { contextWindow, maxTokens } }");
	}
	const apis = modelApisInput(input.modelApis, models);
	if (apis === null) {
		return bad(
			"bad_model_apis",
			'modelApis 必须是 { modelId: "openai-completions" | "openai-responses" }',
		);
	}
	const keptLevels =
		levels ??
		Object.fromEntries(
			Object.entries(existing?.modelThinkingLevels ?? {}).filter(([modelId]) => models.includes(modelId)),
		);
	const keptMeta =
		meta ??
		Object.fromEntries(
			Object.entries(existing?.modelMeta ?? {}).filter(([modelId]) => models.includes(modelId)),
		);
	const keptApis =
		apis ??
		Object.fromEntries(
			Object.entries(existing?.modelApis ?? {}).filter(([modelId]) => models.includes(modelId)),
		);
	const entry: ProviderEntry = {
		id,
		name,
		baseUrl,
		keyEnv,
		models,
		...(Object.keys(keptMeta).length > 0 ? { modelMeta: keptMeta } : {}),
		...(Object.keys(keptLevels).length > 0 ? { modelThinkingLevels: keptLevels } : {}),
		...(Object.keys(keptApis).length > 0 ? { modelApis: keptApis } : {}),
		...(defaultApi.value ? { defaultApi: defaultApi.value } : {}),
		createdAt: existing?.createdAt ?? new Date().toISOString(),
	};
	const providers = existing
		? doc.providers.map((item) => (item.id === id ? entry : item))
		: [...doc.providers, entry];

	persistDocument({ schemaVersion: 1, providers });
	// 删掉的正好是在用模型：同家还有模型就改挂第一个，没有就清掉选择（2026-11-26）
	repointStoredSelection(id, models);
	return { ok: true, provider: detailOf(entry) };
}

export function removeProvider(id: string): ProviderResult {
	if (!providersConfigEnabled()) {
		return bad("providers_disabled", "PROVIDERS_CONFIG=false：供应商配置文件已停用");
	}
	ensureDocument();
	if (!document) {
		return { ok: false, status: 404, error: "unknown_provider", message: `没有这个供应商：${id}` };
	}
	const entry = document.providers.find((provider) => provider.id === id);
	if (!entry) {
		return { ok: false, status: 404, error: "unknown_provider", message: `没有这个供应商：${id}` };
	}
	// 2026-11-23 用户拍板：默认 / 在用 / 最后一家都不拦——"没供应商也没关系"。
	// 2026-11-26 起没有「默认供应商」概念：删谁只影响它自己，运行时选择指向它时清掉；
	// 后续由 resolveSelection 的兜底（第一家还有模型的）与 mock 流接住。
	const providers = document.providers.filter((provider) => provider.id !== id);
	persistDocument({ ...document, providers });
	clearStoredSelectionIf(id);
	// 删除联动（2026-11-05 H2）：旧 keyEnv 与界面直填绑定名都试一遍。
	// 清理失败只告警，不改删除结果——供应商已经删掉，残留条目最多是条无主密钥。
	try {
		const removed = removeProviderKeys([entry.keyEnv, providerKeyEnv(entry.id)]);
		if (removed > 0) {
			console.log(`[secret] provider ${entry.id} 的密钥条目已清除（${removed} 个）`);
		}
	} catch {
		console.warn(`[secret] provider ${entry.id} 的密钥条目清除失败（不影响删除结果）`);
	}
	return { ok: true, provider: detailOf(entry) };
}

function persistDocument(next: ProvidersDocument): void {
	writeJsonAtomic(providersPath(), next);
	document = next;
	documentLoaded = true;
	documentSignature = fileSignature(providersPath());
	warnedSignature = null;
	revision += 1;
}
