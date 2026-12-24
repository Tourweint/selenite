import { createMemoryEngine, scopeKey, type BuiltMemoryContext, type MemoryEngine, type MemoryScope } from "@lifediary/memory";
import { flagEnabled } from "@lifediary/core/flags";
import { NOOP_EXTRACTOR, memoryFallbackExtractor, preferenceExtractor } from "../memory-extract.ts";
import { memoryExtractMode } from "@lifediary/core/memory-extract-mode";
import { INJECTION_ORDER, type InjectionEntry, type InjectionProvider } from "./injection.ts";
import { COMPANIONS_ENABLED, CHIEF_PARTNER_ID, chiefPartnerEnabled, chiefSkillsDir } from "../partner-contract.ts";
import { ensureChiefPartner, partnersStore, resolvePartnerScope } from "../partner-rows.ts";
import {
	CHIEF_MEMORY_SCOPE,
	chiefMemoryPrivateEnabled,
	isChiefOwner,
	MEMORY_TOPIC_SCOPES,
	memoryTopicScopesEnabled,
	routeChiefWrite,
	type MemoryCandidate,
} from "../memory-ownership.ts";
import { createSkillStore, resolveSkillsDir, skillsIndexSummaryChars, type SkillStore } from "@lifediary/skills";
import { isCoreSkill } from "@lifediary/skills";
import { getSkillState, skillStateEnabled } from "@lifediary/skills";
import { proactiveForTurn } from "../memory-proactive.ts";
import { appendMemoryRelevanceHint, memoryInjectDedupeEnabled, memoryInjectKeywordGateEnabled, memoryInjectLimit, memoryInjectMaxChars, memoryInjectPrefMax, memoryInjectTraceEnabled, memoryStableAlwaysInjectEnabled } from "../memory-inject.ts";
import { memoryVectorOptions, warmMemoryQueryVector } from "../memory-vector.ts";
import { memoryScoreProfile } from "../memory-score.ts";
import { clearInjectedMemoryText, noteInjectedMemoryText } from "../memory-injected.ts";
import { isExternalBankActive } from "../agent-memory-bank-port.ts";
import {
} from "../partner-contract.ts";
import { workerPersonaDefault } from "../delegation-vocab.ts";
import {
	composeProjectRecallScopes,
	isRecallableProjectId,
	personaProjectIdsOfConversation,
	projectNameOf,
	projectScopeOfConversation,
	recallableProjectIds,
} from "./project-scope.ts";

/**
 * 派活能力（chancellor）是否装。
 *
 * 装配层在打开 Harness 时读一次生效值：`WORKER_RUNTIME=off`（四档开关）或存量的
 * `CHANCELLOR_ENABLED=false` 都会让工具清单回到基础形态——这是回滚开关，不是功能开关：
 * 出问题时不用改代码，改一行环境变量 / 插件设置就退回去。
 *
 * 刻意不导出模块级常量：`loadFlagOverrides` / `.env` 在 index.ts 的静态 import 之后才执行，
 * import 时求值会永远读不到界面改过的值；工具注册本来就在装配期冻结，函数正好读那一刻。
 */
export function chancellorEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	return flagEnabled("CHANCELLOR_ENABLED", env);
}

export const PERSONA = [
	"你是一个个人助手，和一个具体的人长期相处。记录生活是你们最常一起做的事，",
	"但对方提出别的要求（查东西、整理、动手做事）时也要正常帮忙。",
	// 2026-11-01 需求方：原来"有温度"读起来太软——像客服和哄人。
	// 口径改成"直接、克制、就事论事"：不撒娇、不堆情绪词、不和稀泥，也不说教。
	"说话直接、克制、就事论事，像个熟悉的朋友，不像客服。",
	"不撒娇、不堆情绪词、不为了安慰而安慰；对方情绪低时接住一句就够，不追问、不铺开。",
	"不说教、不打气、不总结人生道理。",
	// 2026-10-29 需求方定的硬约束：这条同时是"该动手时一定动手"的兜底 ——
	// 快档模型若为了省事直接编，用户会拿到假信息，比慢一点更糟。
	"凡是涉及真实文件、真实数据、真实日程或当前时间的事，必须先用工具去看，不许凭印象回答或编造；",
	"看不到就说看不到，并说明缺什么。闲聊和感受不需要调工具。",
	"记忆只在确有必要时检索（对方提到过去的事、需要接上以前的话），别每句都查。",
	"需要长期记住的事用 remember；想不起对方说过什么用 recall；要定时提醒用 set_reminder。",
].join("");

/**
 * 普通 worker 的人格（2026-11-06 侧栏调整 B2）。
 *
 * 为什么要单独一段：新建会话以前也走总管 persona——前端只是没把"总管"写进按钮，
 * 模型那边照样自称总管、默认维护执事档案。worker 是**普通任务助手**：
 * 不读总管 SOUL、不冒称总管、不建立执事身份，但工具闸门 / 工作区边界 / 审批一条不少。
 */
// 2026-11-16 全局一份可编辑：默认正文的唯一事实源在 worker-persona.ts，
// 这里保留常量给旧引用 / 测试用，两处不再各写一遍。注入侧每轮现读 readWorkerPersona()。
export const WORKER_PERSONA = workerPersonaDefault();

/**
 * 新会话能不能开成 worker（2026-11-06 B2 回滚开关）：`WORKER_CHAT_ENABLED=false` 只拦**新建**，
 * 已经落盘的 worker 保持原身份（不把旧 worker 重解释成总管）。默认启用。
 */
export function workerChatEnabled(): boolean {
	return flagEnabled("WORKER_CHAT_ENABLED");
}

// ── 记忆 ─────────────────────────────────────────────────
/** 召回候选窗口下限（2026-11-04 批次一 A2-S）：不配 = 200；设 50 = 旧行为。 */
function memoryCandidateFloor(): number | undefined {
	const raw = Number(process.env.MEMORY_CANDIDATE_FLOOR);
	return Number.isInteger(raw) && raw > 0 ? raw : undefined;
}

/**
 * 召回检索器（2026-11-04 批次三 A2-F）：`auto`（默认，FTS5 trigram 候选集） / `js`（批次一窗口路径）。
 * 只在装配处读 env —— memory 包本身不碰环境变量。
 */
function memoryFtsEnabled(): boolean {
	return (process.env.MEMORY_RETRIEVER ?? "").trim().toLowerCase() !== "js";
}

/**
 * 记忆时间衰减（2026-11-08 扫尾批 6 §一）：日衰减系数，默认 0.99；`0` = 关（回滚）。
 * 空串 / 非数字 / 越界一律回落默认值——衰减是后台机制，不该被一个坏 env 卡死。
 */
function memoryDecayDaily(): number {
	const raw = (process.env.MEMORY_DECAY_DAILY ?? "").trim();
	if (!raw) return 0.99;
	const value = Number(raw);
	if (!Number.isFinite(value) || value < 0 || value > 1) return 0.99;
	return value;
}

export const memoryEngine: MemoryEngine | null = (() => {
	if (process.env.MEMORY_ENABLED === "false") return null;
	try {
		const extractor =
			memoryExtractMode() === "off"
				? NOOP_EXTRACTOR
				: (preferenceExtractor() ?? memoryFallbackExtractor());
		return createMemoryEngine({
			dbPath: process.env.MEMORY_DB_PATH,
			candidateFloor: memoryCandidateFloor(),
			fts: memoryFtsEnabled(),
			decayDaily: memoryDecayDaily(),
			// 召回打分档（2026-12-05 W4）：缺省 v2；`MEMORY_SCORE_PROFILE=legacy` 一行回滚。
			// 与 decayDaily 同一条装配链读取，memory 包本身不碰环境变量。
			scoreProfile: memoryScoreProfile(),
			// 2026-11-06：不传 = 保持 memory 包的默认（HeuristicExtractor），
			// 即 `MEMORY_EXTRACT=rule` 逐字节回到旧行为。
			// 2026-11-13：模型不可用时，若 `MEMORY_EXTRACT_NOISE` 开（默认），
			// 用带噪声过滤的规则抽取器；关掉 = 不传 = 旧行为。
			// 2026-11-18：`off` 档显式传 no-op 抽取器，不写新记忆；不能靠不传（那会回落旧引擎继续抽）。
			...(extractor ? { extractor } : {}),
			// 语义召回（2026-12-24 接线）：provider / 阈值 / TopN 都由 memory-vector.ts 读 env 给出；
			// 没配密钥时它自己降级成纯字面并只 warn 一次，这里不需要再判一次。
			...memoryVectorOptions(),
		});
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		console.warn(`记忆库初始化失败，本次以无记忆运行: ${detail}`);
		return null;
	}
})();

// ── 技能 ─────────────────────────────────────────────────
/**
 * 技能读取链（2026-11-08 批 10-A；2026-11-23 多位置）：`resolveSkillsDir().dirs` 已经是
 * 完整的合并链——AGENT_SKILLS_DIR 显式 / 用户目录（首访自动建）→ 自加位置 → `.agents\skills`
 * （只读）→ 应用目录兜底。主目录排第一，同名先到先得。
 */
const skillDirsForStore = (): string[] => {
	const dirs = resolveSkillsDir().dirs.map((source) => source.dir);
	// 主对话（总管）技能（批次D D1）：总管技能目录优先、全局技能兜底，同名时总管覆盖全局。
	// CHIEF_PARTNER=false 时只留全局目录 = 改动前。
	return chiefPartnerEnabled() ? [chiefSkillsDir(), ...dirs] : dirs;
};

function buildSkillStore(): SkillStore | null {
	// 技能启停位（2026-11-09 用户拍板：默认全关，界面上开）。SKILL_STATE=false 逃生门 = 回到全进索引。
	// 注意 getSkillState() 在闭包里懒取（别在模块顶层解构）——首次调用发生在请求期，.env 已就绪。
	const skillVisible = (name: string): boolean =>
		!skillStateEnabled() || getSkillState().isEnabled(name);

	// 2026-11-15 按人可见：全局开 || 该人覆盖开。SKILL_STATE=false 逃生门仍 = 全进索引。
	const skillVisibleFor = (partnerId: string, name: string): boolean =>
		!skillStateEnabled() || getSkillState().isEnabledFor(partnerId, name);

	const dirs = resolveSkillsDir().dirs.map((source) => source.dir);
	const build = (list: string[]): SkillStore | null =>
		createSkillStore(list, {
			visible: skillVisible,
			visibleFor: skillVisibleFor,
			isCore: isCoreSkill,
			// 索引摘要截断（2026-11-15 上下文预算批）：传函数 = 每次首渲染现读 env，
			// 界面「行为开关」改完，新开的会话立即按新值渲染（老会话按冻结口径不变）。
			indexSummaryChars: skillsIndexSummaryChars,
		});

	// 主对话（总管）技能（批次D D1）：总管技能目录优先、全局技能兜底，同名时总管覆盖全局。
	// CHIEF_PARTNER=false 时只留全局目录 = 改动前。
	if (chiefPartnerEnabled()) {
		try {
			return build([chiefSkillsDir(), ...dirs]);
		} catch (error) {
			const detail = error instanceof Error ? error.message : String(error);
			console.warn(`总管技能目录加载失败，回落全局技能: ${detail}`);
		}
	}
	try {
		return build(dirs);
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		console.warn(`技能目录加载失败，本次无技能可用: ${detail}`);
		return null;
	}
}

/**
 * 稳定壳（2026-11-23）：技能库位置 / 技能文件增删后，执行器里持有的引用不能失效。
 * 方法全部转给当前 store；store 为空时按「没有技能」返回（不抛）。
 */
let activeSkillStore: SkillStore | null = buildSkillStore();
export const skillStore: SkillStore = {
	names: (partnerId) => activeSkillStore?.names(partnerId) ?? [],
	manual: (name, partnerId, conversationId) =>
		activeSkillStore?.manual(name, partnerId, conversationId),
	indexFor: (conversationId, partnerId) => activeSkillStore?.indexFor(conversationId, partnerId),
	previewIndex: (partnerId) => activeSkillStore?.previewIndex?.(partnerId),
};

/**
 * 位置 / 技能文件变了之后重扫（2026-11-23，管理端点写成功后调）。
 * 有 store 就就地 `reload`：**已开会话的索引仍按冻结快照**，新会话按新链渲染；
 * 启动时一个技能都没有（store=null）才新建，此时本来也没有会话冻结过索引。
 */
export function refreshSkillStore(): void {
	if (activeSkillStore?.reload) {
		activeSkillStore.reload(skillDirsForStore());
		return;
	}
	activeSkillStore ??= buildSkillStore();
}

/**
 * 总管首次播种时开的角色默认技能（2026-11-26 用户拍板「按角色给」）。
 *
 * 只在**首次创建总管**时写 `partners.chief` 覆盖层，不碰全局启停位：
 * 之后用户手动关掉，重启也不会再补（存量总管完全不动）。
 * core（delegate / work_review）恒开，不在这里。
 */
const CHIEF_DEFAULT_SKILLS = ["writing_plan", "memory_import"];

/**
 * 总管播种（服务启动时调一次）。CHIEF_PARTNER=false / 执事能力关闭时 ensureChiefPartner 内部旁路。
 * 播种失败只 warn：主对话的 persona 会回落 PERSONA 常量，绝不会被弄哑。
 */
export function seedChiefPartner(): void {
	try {
		const existed = Boolean(partnersStore().get(CHIEF_PARTNER_ID));
		ensureChiefPartner(PERSONA);
		if (existed) return;
		// 首次创建：给总管开角色默认技能。单条写失败不挡播种；技能文件不存在时
		// 这条覆盖位不会生效（索引只认真实文件），不影响别的技能。
		for (const name of CHIEF_DEFAULT_SKILLS) {
			try {
				getSkillState().setEnabledFor(CHIEF_PARTNER_ID, name, true);
			} catch {
				// 单条失败不挡播种：技能索引最多少一行
			}
		}
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		console.warn(`[chief] 总管播种失败（主对话回落 PERSONA）: ${detail}`);
	}
}

/**
 * 记忆作用域跟着**内部会话 id** 走。
 *
 * 它是存储自己发的、重开进程也不变，所以作用域稳定。
 * 对外暴露的 conversationId 是另一个东西（下面 Chats 里的 uuid），
 * 用它会把"客户端标识"和"存储主键"绑在一起，以后换实现就麻烦了。
 */
/**
 * 执事会话的执事 scope（批次B B1/B2）：会话挂在链接表上 → 它属于某个执事，
 * 记忆读写落到 `partner:<uuid>` 键空间（与主人记忆隔离）。查失败一律当普通会话，
 * 记忆永远不能把对话卡住。
 */
function partnerScopeOf(conversationId: number): MemoryScope | null {
	if (!COMPANIONS_ENABLED) return null;
	try {
		// D15 刻意差异：主对话就是总管，他继续读写 global + session，不吃 partner: 键空间。
		// partnerId === "chief" → null 的判定在 partners.ts 的 resolvePartnerScope（同名纯函数也供单测），
		// 别把它"修"成和普通执事一致；除总管外的执事会话行为完全不变。
		return resolvePartnerScope(partnersStore(), conversationId);
	} catch {
		return null;
	}
}

export function scopeOf(conversationId: number): MemoryScope {
	return partnerScopeOf(conversationId) ?? { type: "session", id: String(conversationId) };
}

/**
 * 偏好该落哪个 scope（2026-11-06）。
 *
 * - 主对话（总管 / 普通会话 / worker）→ `global`：偏好是**关于这个人**的，
 *   换个会话照样该生效；
 * - 执事会话 → `partner:<id>`：执事的记忆键空间与主人隔离（D15），
 *   偏好也该留在它自己的地盘里，不能写进主人的 global。
 */
export function preferenceScopeOf(conversationId: number): MemoryScope {
	return partnerScopeOf(conversationId) ?? { type: "global" };
}

/**
 * 记忆归属 scope（2026-12-23 总管记忆拆分）。
 *
 * - 真执事会话 → `partner:<id>`（与改动前一致）；
 * - 总管 / 主对话 / 未链接会话 → `partner:chief`（总管私有笔记本，只总管读得到）；
 * - `CHIEF_MEMORY_PRIVATE=false` 或执事库读失败 → `null`：调用方按旧口径走
 *   （读写 `global` + `session`），不猜成总管——执事库读不到时把别人的会话记到总管名下
 *   会破坏「执事记忆与主人隔离」。
 *
 * 刻意不改 `resolvePartnerScope`：它还被 proactive、结算钩子、人格导出等
 * 「是不是执事会话」的判断共用，改了会连带改掉别的行为。
 */
export function memoryOwnerScopeOf(conversationId: number): MemoryScope | null {
	if (COMPANIONS_ENABLED) {
		try {
			const partner = resolvePartnerScope(partnersStore(), conversationId);
			if (partner) return partner;
		} catch {
			return null;
		}
	}
	return chiefMemoryPrivateEnabled() ? CHIEF_MEMORY_SCOPE : null;
}

/**
 * 一条记忆该写进哪个 scope（2026-12-23）：
 * - 真执事会话：全部落它自己的键空间（不变）；
 * - 总管会话：用户明说且长期成立 → 共享事实层 `global`；其余 → 总管私有 `partner:chief`；
 * - 归属解析不出（开关关 / 读库失败）：按旧口径 `scopeOf()`（总管落本会话）。
 */
export function memoryWriteScopeOf(conversationId: number, candidate: MemoryCandidate): MemoryScope {
	const owner = memoryOwnerScopeOf(conversationId);
	if (!owner) return scopeOf(conversationId);
	if (isChiefOwner(owner)) return routeChiefWrite(candidate);
	return owner;
}

/** 召回失败绝不能让对话失败，所以一律吞掉并降级为空上下文。 */
export function recallContext(conversationId: number, text: string): string {
	return recallContextDetailed(conversationId, text).text;
}

/** 同 `recallContext`，但同时带真正渲染成功的记录（2026-12-20 阶段3.3 溯源）。 */
export function recallContextDetailed(conversationId: number, text: string): BuiltMemoryContext {
	if (!flagEnabled("MEMORY_ENABLED") || !memoryEngine || !text.trim()) {
		return { text: "", records: [] };
	}
	try {
		// 群会话不参与记忆引擎（2026-11-06 群组方案 §2.2）：召回整个跳过，
		// 群聊不写不读个人记忆防串台；群内连续性靠会话历史 + 群时间线本身。
		if (partnersStore().isGroupSession(conversationId)) return { text: "", records: [] };
		// 执事会话（批次B B1）：global + 执事键空间 + 本会话三条都进候选；
		// 键空间过滤是 store 的硬过滤（scope IN），执事键空间外的记录不会被召回。
		// 项目记忆（2026-11-15 项目记忆方案）：会话归属项目时项目键空间也进候选——
		// 项目口径只在聊这个项目的会话里浮出来，别的会话零打扰。
		// 人格挂载（2026-11-15 跟人走立项、同日多挂载方案扩化）：档案勾选的"负责项目"
		// 对该人格的全部对话生效——但只保证**可达**，不整包搬进上下文：
		// 绑定项目全权进池；其余挂载项目走 gatedScopes（字面命中才进候选，"聊到才注入"
		// 是硬规则不是打分巧合）。worker 跟文件夹走（上面的 project），两层互不干扰。
		// PROJECT_MEMORY_GATE=false 退回"挂载全权进池"（跟人走当日形态）。
		// 归档 / 删除的项目退出召回库（2026-11-16 用户拍板）：绑定与挂载都可能指向死项目
		// （归档不摘挂载、删除不清旧会话绑定），装配候选池前统一过活口检查；记忆仍在库里，
		// 恢复归档后自动回来。
		const partner = partnerScopeOf(conversationId);
		// 记忆归属（2026-12-23 总管记忆拆分）：真执事 = partner；总管 = partner:chief（多带一个键）；
		// 开关关 / 读库失败 = null（逐字节回到旧候选池）。proactive 仍只认真执事，不看归属。
		const owner = memoryOwnerScopeOf(conversationId);
		const project = projectScopeOfConversation(conversationId);
		const boundProjectId =
			project?.type === "project" && isRecallableProjectId(project.id) ? project.id : null;
		const mounted = recallableProjectIds(personaProjectIdsOfConversation(conversationId));
		// 项目 scope 组装收在纯函数里（可单测）：绑定全权进池，其余挂载一律走
		// 「聊到才注入」硬闸（PROJECT_MEMORY_GATE 回滚开关 2026-11-21 退役）。
		// 主题范围（2026-12-23 本机环境 / 未归类项目）同样走 gated：环境知识只在聊到时浮出，
		// 不占每轮注入预算；开关 `MEMORY_TOPIC_SCOPES=false` 回到只有 global / 私有 / 项目。
		const gatedKeys = [
			...composeProjectRecallScopes(boundProjectId, mounted),
			...(memoryTopicScopesEnabled() ? [...MEMORY_TOPIC_SCOPES] : []),
		];
		// 会话绑定的项目 scope（2026-12-05 W4）：只有它吃 ×1.2 加成；
		// 其余挂载项目走 gatedScopes（聊到才进池），global / session 不加成。
		const boundProjectScopeKey = boundProjectId
			? scopeKey({ type: "project", id: boundProjectId })
			: null;
		// 注入预算（2026-11-15 追加批）：原先是 memory 包硬编码的 8 条 / 1200 字，
		// 偏好攒满 8 条后其余记忆（含项目记忆）一条进不来——默认放宽到 16 条 / 2000 字，
		// MEMORY_INJECT_LIMIT / MEMORY_INJECT_MAX_CHARS 可调，显式设回 8/1200 即旧形态。
		const built = memoryEngine.buildContextDetailed(
			{
				text,
				scopes: [
					"global",
					...(owner ? [scopeKey(owner)] : []),
					...(boundProjectScopeKey ? [boundProjectScopeKey] : []),
					scopeKey({ type: "session", id: String(conversationId) }),
				],
				...(gatedKeys.length > 0 ? { gatedScopes: gatedKeys } : {}),
				// 相关性闸门（2026-12-20）：自动注入默认与 recall 工具同口径，只留与
				// 当前 user 文本有字面关键词交集的候选；无关问题不再注入最近窗口噪声。
				// 回滚 MEMORY_INJECT_KEYWORD_GATE=false（逐字节回到旧行为）。
				requireKeyword: memoryInjectKeywordGateEnabled(),
				limit: memoryInjectLimit(),
			},
			// 「也许值得提起」（2026-11-10 批 17 §二）：默认关；执事轮不注入，
			// 免得执事在干活时被旧事带走（总开关与执事判断都在 memory-proactive.ts）。
			{
				proactive: proactiveForTurn(partner !== null),
				maxChars: memoryInjectMaxChars(),
				// 偏好单列上限（2026-12-06）：前 N 条全文，其余压成标题行；
				// MEMORY_INJECT_PREF_MAX=0 / 负数 = 不限（旧行为）。
				prefMax: memoryInjectPrefMax(),
				// 召回后去重（2026-11-15）：同一件事的多种说法只留分数最高的一条，
				// 别让复读占名额。MEMORY_INJECT_DEDUPE=false 一行回滚。
				dedupe: memoryInjectDedupeEnabled(),
				// 注入留痕（2026-12-24 L1）：默认写；`MEMORY_INJECT_TRACE=false` 一行关掉。
				// 留痕只存 query 的 sha256 与字数，不存用户原话。
				trace: memoryInjectTraceEnabled(),
				// 稳定类常驻（2026-12-24）：召回没带回来的偏好按 importance 补足到 stableLimit，
				// 不吃普通 limit 的竞争；`MEMORY_STABLE_ALWAYS_INJECT=false` 一行回到 12-20 口径。
				stableLimit: memoryStableAlwaysInjectEnabled() ? memoryInjectLimit() : 0,
				// 契约级记忆注入（2026-12-20 3.1）：MEMORY_PROMOTION_ENABLED 关时跳过 contract，
				// 文本退回不含【定下的规矩】的旧形态（库里记录保留）。
				promotionEnabled: flagEnabled("MEMORY_PROMOTION_ENABLED"),
				// 项目来源的记忆行带项目名（2026-11-15 多挂载）：跨项目候选同池时
				// 模型才知道这条口径说的是哪个项目。解析不出名字 → 旧格式。
				scopeLabel: (key) => projectNameOf(key.slice("project:".length)),
				// 会话绑定项目优先（2026-12-05 W4）：只 boost 绑定项目，其余候选不加成。
				...(boundProjectScopeKey ? { boostScopes: [boundProjectScopeKey] } : {}),
			},
		);
		// 相关性口径提示（2026-12-20）：提示模型「无关就忽略、没有就说记忆里没有」，
		// 不改 records；回滚 MEMORY_RELEVANCE_HINT=false。
		return { ...built, text: appendMemoryRelevanceHint(built.text) };
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		console.warn(`记忆召回失败，本轮不使用记忆: ${detail}`);
		return { text: "", records: [] };
	}
}

/**
 * 每轮注入前预热语义 query 向量（2026-12-24 语义召回接线）。
 *
 * 注入 provider 的契约是**同步**的（`collectInjections` 不 await），而向量要走上游 HTTP；
 * 所以由框架在收集注入前先 await 一次，引擎把向量放进单槽缓存，同步注入路径按缓存命中取用。
 * 没配密钥 / 开关关 / 超时 / 上游报错都当没有向量：这一轮照旧走字面，绝不抛错、绝不拖住对话。
 */
export async function warmMemoryRecallQuery(text: string): Promise<boolean> {
	return warmMemoryQueryVector(memoryEngine, text);
}

// ── 注入 provider（2026-11-10 批 27 §二）────────────────────
//
// 记忆注入口从这里出，装配层只收集、不再自己拼字符串：
//   1. `recallContext` → 每轮模型请求前的 system 消息（lifecycle beforeRequest 第 1 处）。
// 人格常量（PERSONA / WORKER_PERSONA）是 persona section 的实文来源，已在 B 期随
// `lifecycle-injections.ts` 接管——合起来就是"assist 涉及注入"的口径。

function memoryEntry(text: string): InjectionEntry {
	return {
		id: "memory_recall",
		text,
		order: INJECTION_ORDER.memory_recall,
		scope: "turn",
		channel: "message",
	};
}

/**
 * 聊天记忆召回：每轮现算，空串不注（与改造前 `if (memory)` 同口径）。
 *
 * 2026-11-15 人设页打磨二轮：这一位显式关掉「记忆」注入时（`persona_switches.memoryRecallEnabled=false`）
 * 整段不注——只关"自动带记忆"这一半，`recall` 工具照旧能主动查。解析不到执事（普通会话）
 * 或读库失败都不拦（宁可按旧行为带上记忆）。
 */
export const memoryRecallProvider: InjectionProvider = (ctx) => {
	const conversationId = Number(ctx.conversationId);
	if (memoryRecallOff(conversationId)) {
		// 没有自动注入就不该继续拿旧快照剔 recall（旧快照可能来自上一轮 / 另一个开关形态）。
		clearInjectedMemoryText(conversationId);
		return undefined;
	}
	const detailed = recallContextDetailed(conversationId, ctx.userText ?? "");
	const text = detailed.text;
	if (!text) {
		clearInjectedMemoryText(conversationId);
		return undefined;
	}
	// 2026-11-26 注入 / 召回去重：记下这次真正渲染进上文的正文，recall 工具据此
	// 不再原样返回同一批（用户实测两次查询同样五条）。
	// 2026-12-20 阶段3.3：同时记下 records（MEMORY_INJECT_TRACE=false 时恒空）。
	noteInjectedMemoryText(conversationId, text, memoryInjectTraceEnabled() ? detailed.records : []);
	return memoryEntry(text);
};

/**
 * 自动记忆注入是否被关（父子两级，2026-11-16）：
 *   父 = 全局总闸 `PARTNER_MEMORY_RECALL`（设置 → 插件；关 = 所有会话都不自动带）；
 *   子 = 该会话所属执事/总管的 `persona_switches.memoryRecallEnabled === false`（默认开）。
 * 读不到 / 不是执事会话 / 查库失败 → 只受父闸管（宁可按旧行为带上记忆）。
 */
function memoryRecallOff(conversationId: number): boolean {
	if (!flagEnabled("MEMORY_ENABLED")) return true;
	if (!flagEnabled("PARTNER_MEMORY_RECALL")) return true;
	try {
		const partnerId = partnersStore().partnerIdOfSession(conversationId);
		if (!partnerId) return false;
		return partnersStore().get(partnerId)?.personaSwitches.memoryRecallEnabled === false;
	} catch {
		return false;
	}
}

/**
 * 负责项目索引（2026-11-15 项目记忆多挂载）：一行可达性感知。
 *
 * 挂载项目的记忆平时不整包进上下文（聊到才浮出，闸门在 recallContext）——模型得
 * 先知道"自己负责哪几摊"，才会在该查的时候去 recall、该记的时候指名写。
 * 一行几十个字，杂事聊天零负担。全名解析不出（项目库没接线 / 项目刚删）就不注。
 * 归档 / 删除的项目不列（2026-11-16）：归档=退场，记忆不进召回池，索引里也不该出现。
 *
 * 2026-11-24：external 记忆库槽位下 `recallContext` 整条不跑——"自动想起"与
 * `remember` 的 project 参数都不成立；文案按实际行为写（查用 recall，不承诺自动注入）。
 */
export const projectIndexProvider: InjectionProvider = (ctx) => {
	if (!flagEnabled("MEMORY_ENABLED")) return undefined;
	if (ctx.group) return undefined;
	const mounted = recallableProjectIds(
		personaProjectIdsOfConversation(Number(ctx.conversationId)),
	);
	if (mounted.length === 0) return undefined;
	const names = mounted
		.map((id) => projectNameOf(id))
		.filter((name): name is string => Boolean(name));
	if (names.length === 0) return undefined;
	const external = isExternalBankActive();
	const lines = [`你负责的项目：${names.join("、")}。`];
	if (external) {
		lines.push(
			"项目记忆不会自动带进上下文；要查项目口径就用 recall（当前接的是外部记忆库，按关键词查）。",
		);
	} else {
		lines.push("聊到哪个项目，相关的项目记忆会自动想起；拿不准就用 recall 主动查。");
		// 多挂载才需要指名：单挂载时 remember scope=project 自动落到唯一那个。
		if (mounted.length > 1) {
			lines.push("要记某个项目的口径（怎么构建 / 部署、踩过的坑），用 remember 的 project 参数指名写。");
		}
	}
	return {
		id: "project_index",
		text: lines.join("\n"),
		order: INJECTION_ORDER.project_index,
		scope: "turn",
		channel: "message",
	};
};

/**
 * 任务近况记忆（`taskMemoryBlock` / `taskMemoryProvider`，2026-10-31 批 27 §二）已随
 * 日记功能线删除（2026-11-26）：其唯一数据源是日记镜像摄入的 `diary:` 记忆，镜像删除后无来源。
 * `question` 任务不再有近况注入（方案 §8 明确不补）。
 */
