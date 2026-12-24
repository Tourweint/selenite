/**
 * 记忆类工具工厂（2026-12-07 C 批：tools.ts 拆分 / agent::memory 域）。
 *
 * remember / recall 从 tools.ts 原文逐字搬来，不改 schema / 描述 / 行为。
 * 两个工厂由 tools.ts 在初始数组位置调用——顺序是缓存前缀资产。
 */
import { Type } from "typebox";
import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import { findSimilarMemories, scopeKey, type MemoryEngine, type MemoryKind, type MemoryRecord, type MemoryScope } from "@lifediary/memory";
import { partnersStore } from "@lifediary/agent/partner-rows.ts";
import { isChiefOwner, readScopeKeysOf, routeChiefWrite } from "@lifediary/agent/memory-ownership.ts";
import { pruneSessionMemory } from "@lifediary/agent/memory-prune.ts";
import { dropInjectedHits, injectedMemoryTextOf } from "@lifediary/agent/memory-injected.ts";
import {
	isRecallableProjectId,
	personaProjectIdsOfConversationAsync,
	projectIdOfConversation,
	projectMemoryStateOf,
	recallableProjectIds,
	resolveProjectWriteTarget,
} from "@lifediary/agent/agent/project-scope.ts";
import { projectsStore, type Project } from "@lifediary/agent/projects.ts";
import { memoryRecallSkipInjectedEnabled, recallKeywordGateEnabled } from "@lifediary/core/flags";
import { err, ok } from "@lifediary/tools";
import { MEMORY_RELEVANCE_HINT, memoryRelevanceHintEnabled } from "@lifediary/agent/memory-inject.ts";
import {
	REMEMBER_MAX_CHARS,
	renderPersonaAsk,
	renderExternalBankAsk,
	type PersonaRecallResult,
	type MemoryBankAccess,
} from "./tool-handler-support.ts";
import { textToolResult } from "./tool-handler-common.ts";

const MEMORY_KINDS: MemoryKind[] = ["fact", "episode", "preference", "entity", "intention"];

/**
 * 纠错闭环回滚开关（2026-12-20）：`MEMORY_CORRECTION_HINTS`。
 *
 * 默认**开**：remember / recall 返回条目 id 与确定性相似建议（只建议，不自动改库）。
 * `false` / `0` / `off` = 关（回到旧返回形状，不返回 id / items / 建议）。
 * 内部边界开关：直接读 env，不进 plugins.json（照 MEMORY_INJECT_TRACE 写法）。
 */
export function memoryCorrectionHintsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	const value = (env.MEMORY_CORRECTION_HINTS ?? "").trim().toLowerCase();
	return value !== "false" && value !== "0" && value !== "off";
}

/** 建议/结构化返回里的正文上限：模型在 recall 的 message 里已看到全文，这里只做映射。 */
const CORRECTION_HINT_CONTENT_CHARS = 500;

type SimilarHintItem = {
	id: string;
	kind: MemoryKind;
	content: string;
	createdAt: string;
};

function clipHintContent(content: string): string {
	return content.length <= CORRECTION_HINT_CONTENT_CHARS
		? content
		: `${content.slice(0, CORRECTION_HINT_CONTENT_CHARS - 1)}…`;
}

function hintItemOf(record: MemoryRecord): SimilarHintItem {
	return {
		id: record.id,
		kind: record.kind,
		content: clipHintContent(record.content),
		createdAt: record.createdAt,
	};
}

/** 确定性相似记忆（同 scope + 同 kind）——只用于建议，绝不自动改库（D18）。 */
function similarHintsOf(engine: MemoryEngine, record: MemoryRecord, limit = 3): SimilarHintItem[] {
	if (typeof engine.browse !== "function" || !record.id || !record.scope || !record.kind) return [];
	try {
		const rows = engine.browse({
			scopes: [record.scope],
			kinds: [record.kind],
			limit: 200,
		}).items;
		return findSimilarMemories(record, rows, { threshold: 0.5, limit }).map((match) =>
			hintItemOf(match.record),
		);
	} catch {
		return [];
	}
}

function similarPairsOf(
	hits: ReadonlyArray<{ record: MemoryRecord }>,
): Array<{ keepId: string; dropId: string; similarity: number }> {
	const records = hits.map((hit) => hit.record).filter((record) => typeof record.id === "string" && record.id);
	const pairs: Array<{ keepId: string; dropId: string; similarity: number }> = [];
	const seen = new Set<string>();
	for (const record of records) {
		for (const match of findSimilarMemories(record, records, { threshold: 0.5, limit: 5 })) {
			const other = match.record;
			const key = [record.id, other.id].sort().join("\u0000");
			if (seen.has(key)) continue;
			seen.add(key);
			const keep = record.createdAt >= other.createdAt ? record : other;
			const drop = keep.id === record.id ? other : record;
			pairs.push({
				keepId: keep.id,
				dropId: drop.id,
				similarity: Math.round(match.similarity * 100) / 100,
			});
		}
	}
	return pairs.slice(0, 5);
}

export interface MemoryToolDeps {
	memory: MemoryEngine | null;
	scopeOf: (conversationId: number) => MemoryScope;
	/**
	 * 记忆归属（2026-12-23 总管记忆拆分）：总管 / 主对话 → `partner:chief`，真执事 → `partner:<id>`。
	 * 不传或返回 null = 旧行为（总管读写 `global` + `session`）。
	 */
	ownerScopeOf?: (conversationId: number) => MemoryScope | null;
	memoryBank?: MemoryBankAccess | null;
}


/** remember */
export function createRememberTool(deps: MemoryToolDeps): ToolRegistration {
	const requireMemory = (): MemoryEngine => {
		if (!deps.memory) throw new Error("记忆库未启用（MEMORY_ENABLED=false 或初始化失败）");
		return deps.memory;
	};
	const { scopeOf } = deps;
	const rememberTool = defineTool({
			name: "remember",
			description:
				"把一件事写进长期记忆，以后每次对话都可能被想起来。" +
				"适合：偏好、家人朋友宠物、长期目标、重要经历；不适合：一次性琐事、马上会变的信息。" +
				// 2026-11-09 T4 §3：前瞻意图单独一类，带有效期；过期自动降级为事实。
				"还没发生的计划（「我打算 / 下周开始…」）用 kind=intention，并尽量给 expiresInDays（到期自动降级为事实）。" +
				// 2026-11-08 员工人格化刀一 E3：被教诲必须落成偏好，不能只在当下照做
				//（偏好层有"永不删"保护，教过的话不会被衰减掉）。
				"**用户用「以后 / 记住 / 下次」立规矩时，必须立刻记一条 kind=preference、taught=true**：" +
				"记的是规矩本身（做什么 / 不做什么），不是这次对话的经过。" +
				// 2026-11-08 刀三 E3：教诲分两层，规矩与方法不互斥：规矩进偏好（永不删），方法进技能（按需取用）。
				"教的是方法 / 步骤而非规矩时，另写成技能文件（partner_skill_write）；规矩本身仍落 preference。",
			parameters: Type.Object({
				content: Type.String({ description: "要记住的内容，一句话，用第三人称或原话" }),
				kind: Type.Optional(
					Type.Unsafe<MemoryKind>({
						type: "string",
						enum: MEMORY_KINDS,
						description:
							"fact=事实 / episode=经历过的事 / preference=偏好 / entity=人事物 / intention=打算（我打算…）",
					}),
				),
				// 2026-11-09 T4 §3：只对 kind=intention 有意义。其余 kind 传了也忽略。
				expiresInDays: Type.Optional(
					Type.Number({
						description:
							"kind=intention 时有效：多少天后这条打算自动降级为普通事实。1..365，不传 = 不过期。",
						minimum: 1,
						maximum: 365,
					}),
				),
				importance: Type.Optional(
					Type.Number({ description: "重要程度 0..1，默认 0.7", minimum: 0, maximum: 1 }),
				),
				// 2026-11-08 刀一 E3：教诲来源标记。store 的 source 是自由字符串（imported 先例），
				// 不需要改记忆 schema；巩固 / 召回都不按 source 分支，写进去只是留审计线索。
				taught: Type.Optional(
					Type.Boolean({
						description: "用户立规矩（「以后… / 记住…」）时为 true：这条标成 taught 来源。普通事实不填。",
					}),
				),
				// 项目记忆（2026-11-15 项目记忆方案）：scope="project" 把记忆挂到当前会话所属的
				// 项目上（构建方式 / 部署口径 / 踩过的坑这类只在该项目成立的事）。
				// 默认 auto = 现行为（执事会话进执事键空间，其余进会话键空间）。
				// 2026-11-15 多挂载方案：负责多个项目时用 project 参数按名指写。
					scope: Type.Optional(
						Type.Union([
							Type.Literal("auto"),
							Type.Literal("project"),
						], {
							description:
								"auto=默认归属；project=挂到项目记忆里（只在聊这个项目时被想起）。" +
								"项目相关的口径（怎么构建、怎么部署、踩过什么坑）用 project。",
						}),
					),
				project: Type.Optional(
					Type.String({
						description:
							"scope=project 时用：项目名（负责项目清单里的名字）。" +
							"你负责多个项目时必填；只负责一个或会话已绑定项目时不用填。",
					}),
				),
			}),
			execute: async (args, api) => {
				// 契约级记忆只能由人确认晋升产生（2026-12-20 3.1）；schema 枚举不含 contract，
				// 这里再兜一层运行时输入，避免绕过 schema 直接写契约。
				if ((args.kind as string | undefined) === "contract") {
					return textToolResult(
						err(
							"contract_locked",
							"契约级记忆只能由人在记忆页确认晋升产生，模型不能直接创建。",
							"先记成 preference；主人确认后才会升为契约。",
						),
					);
				}
				// 单条正文上限（2026-12-05）：外部库与内置库两个槽位都先在这里拦。
				// 超限明确报错，不截断后照写——截断会让工具回「已记住」而实际少了半条。
				if (args.content.trim().length > REMEMBER_MAX_CHARS) {
					return textToolResult(
						err(
							"content_too_long",
							`这条记忆 ${args.content.trim().length} 字，超过单条上限 ${REMEMBER_MAX_CHARS} 字，没有写入。`,
							`拆成几条短句分别记住（每条不超过 ${REMEMBER_MAX_CHARS} 字）。`,
						),
					);
				}
				// 记忆库槽位（2026-11-23）：外部模式 = 起 repair.py 写外部库，**不写内置引擎**。
				// 工具名 / schema / 注册位置都不变；只换后面的库。
				const bank = deps.memoryBank;
				if (bank && bank.active() === "external") {
					if (partnersStore().isGroupSession(api.conversationId)) {
						return textToolResult(
							err(
								"group_session",
								"群聊里的内容不进个人记忆；需要记住的事请主人在私聊里说。",
								"在私聊里重新说一遍要记的事。",
							),
						);
					}
					if (!bank.writable()) {
						// PERSONA_WRITE_ENABLED=false / 只读库：明确回「写入未开启」，**不 spawn**。
						return textToolResult(
							err(
								"memory_write_disabled",
								"外部记忆库的写入未开启（PERSONA_WRITE_ENABLED=false，或这个库没有 repair.py）。",
								"让主人在 设置 → 一生记忆库（写）里打开写入。",
							),
						);
					}
					const content = args.content.trim();
					let result: { ok: boolean; line?: string; statementId?: string; error?: string };
					try {
						// 外部库只收原话：kind / scope / project / importance / expiresInDays / taught
						// 在本批都不生效（remember 没有 about / tag 参数，也不传）。
						result = await bank.write({ body: content, why: "用户让记住" });
					} catch {
						result = { ok: false };
					}
					// 只记字数 / 状态，不记 body 原文（日志纪律）。
					console.log(`[remember] bank=external body=${[...content].length}字 ok=${result.ok}`);
					if (!result.ok) {
						return textToolResult(
							err(
								"memory_write_failed",
								result.error ?? "外部记忆库写入没成功（原因已记日志）。",
								"把失败原因转告主人；不要编造「已经写入」。不要改写到本地记忆里。",
							),
						);
					}
					return textToolResult(
						ok({
							message:
								`已记住：${content}` +
								(result.statementId ? `（留痕 id：${result.statementId}）` : "") +
								"\n（外部记忆库只收原话；kind/scope 等参数未生效）",
						}),
					);
				}
				const engine = requireMemory();
				// 群会话不进个人记忆（2026-11-06 群组方案 §2.2）：群里听到的事写进执事私人记忆
				// 就是串台。模型侧明说原因，别让它对着一个会失败的接口反复重试。
				if (partnersStore().isGroupSession(api.conversationId)) {
					return textToolResult(
						err(
							"group_session",
							"群聊里的内容不进个人记忆；需要记住的事请主人在私聊里说。",
							"在私聊里重新说一遍要记的事。",
						),
					);
				}
				let scope = scopeOf(api.conversationId);
				// 归属（2026-12-23 总管记忆拆分）：总管 / 主对话里用 remember 工具记下的东西
				// = 用户明说的规矩 / 事实 → 共享事实层 global（与「教一句」一致），不再落本会话；
				// 真执事会话（scopeOf 已是 partner:<id>）与开关关 / 未注入归属时保持旧口径。
				const owner = deps.ownerScopeOf?.(api.conversationId) ?? null;
				if (isChiefOwner(owner)) {
					scope = routeChiefWrite({
						kind: args.kind ?? "fact",
						veracity: "stated",
						source: args.taught ? "taught" : "user",
					});
				}
				if (args.scope === "project") {
					// 写入解析（2026-11-15 多挂载方案）：阶梯收在纯函数里（可单测），这里只把
					// 会话解析成三个入参：显式指名 / 绑定项目 / 负责清单（含项目名）。
					const bound = await projectIdOfConversation(api.conversationId);
					const mountedIds = await personaProjectIdsOfConversationAsync(api.conversationId);
					const registered = projectsStore().listProjects(true);
					const resolution = resolveProjectWriteTarget(
						args.project,
						bound,
						mountedIds
							.map((id) => registered.find((entry) => entry.id === id))
							.filter((entry): entry is Project => Boolean(entry)),
					);
					if (!resolution.ok) {
						return textToolResult(err(resolution.code, resolution.message, resolution.hint));
					}
					// 归档 / 删除的项目不再接收新记忆（2026-11-16 用户拍板）：写进去也召回不到，
					// 等于死账。归档期间不给写；恢复归档后照常写。删除的按"登记没了"提示。
					const state = projectMemoryStateOf(resolution.projectId);
					if (state !== "active") {
						const name = registered.find((entry) => entry.id === resolution.projectId)?.name;
						const label = name ? `「${name}」` : "这个项目";
						return textToolResult(
							err(
								"project_inactive",
								state === "archived"
									? `${label}已归档，不再接收新的项目记忆（归档期间写进去的也召回不到）。`
									: `${label}已经不在项目登记里，不能再写项目记忆。`,
								state === "archived"
									? "先恢复项目再记；或者把这条记成普通记忆（不带 scope 参数）。"
									: "把这条记成普通记忆（不带 scope 参数）。",
							),
						);
					}
					scope = { type: "project", id: resolution.projectId };
				}
				const record = engine.remember({
					kind: args.kind ?? "fact",
					scope,
					content: args.content,
					importance: args.importance,
					// 人自己说的（或当面转述的），可信度最高
					veracity: "stated",
					source: args.taught ? "taught" : "user",
					// 有效期只对 intention 生效（2026-11-09 T4 §3）：其它 kind 传了也忽略，
					// 不因为一个多余参数把普通事实变成"会过期"。
					expiresAt:
						(args.kind ?? "fact") === "intention" && typeof args.expiresInDays === "number"
							? new Date(
									api.now() +
										Math.min(365, Math.max(1, Math.floor(args.expiresInDays))) * 86_400_000,
								).toISOString()
							: null,
				});
				// 写入路径末尾同样按 cap 修剪（只记条数，见 memory-prune.ts）。
				const pruned = pruneSessionMemory(engine);
				if (pruned > 0) console.log(`[memory] 会话记忆修剪 -${pruned} 条`);
				// 2026-12-20 纠错闭环：回新建 id，并对同 scope+同 kind 的高相似旧条出建议（不自动改）。
				const hintsOn = memoryCorrectionHintsEnabled();
				const similar = hintsOn ? similarHintsOf(engine, record) : [];
				const suggestion =
					similar.length > 0
						? `发现 ${similar.length} 条同范围同类型的相似旧记忆（id：${similar.map((item) => item.id).join("、")}）。` +
							`如果这次是对它的纠正或替代，调用 memory_supersede({id: 旧id, byId: "${record.id}"}) 把旧条标为过时（不会删除）。`
						: "";
				return textToolResult(
					ok({
						message: `已记住：${record.content}` + (suggestion ? `\n${suggestion}` : ""),
						...(hintsOn && record.id ? { id: record.id } : {}),
						...(similar.length > 0 ? { similar, suggestion } : {}),
					}),
				);
			},
		})
	return rememberTool;
}

/** recall */
export function createRecallTool(deps: MemoryToolDeps): ToolRegistration {
	const requireMemory = (): MemoryEngine => {
		if (!deps.memory) throw new Error("记忆库未启用（MEMORY_ENABLED=false 或初始化失败）");
		return deps.memory;
	};
	const { scopeOf } = deps;
	const recallTool = defineTool({
			name: "recall",
			description:
				"在长期记忆里检索。和对方有关的事想不起来了，先用它查，不要猜。" +
				"当前对话的上下文里通常已经带了相关记忆，只有在不够用时才调用。" +
				"已经在本轮上下文里的条目会自动略去，不重复返回。" +
				"结果和问题对不上就如实说没查到，不要拿最近的旧事凑答案。",
			parameters: Type.Object({
				query: Type.String({ description: "要查什么，用关键词或一句话" }),
				limit: Type.Optional(Type.Number({ description: "最多返回几条，默认 5" })),
			}),
			execute: async (args, api) => {
				// 记忆库槽位（2026-11-23）：外部模式 = 经 ask.py 查外接库，输出仍走
				// `renderPersonaAsk()`，形状仍是 `{count, message}`（schema 不变）。
				// 外部失败明确报错，**不回落内置库**（两库条目不同构，悄悄换库比报错更糟）。
				const bank = deps.memoryBank;
				if (bank && bank.active() === "external") {
					if (partnersStore().isGroupSession(api.conversationId)) {
						return textToolResult(
							err(
								"group_session",
								"群聊不走个人记忆；答案以群里的聊天记录为准。",
								"按群里的聊天记录回答，不要当这里是私聊。",
							),
						);
					}
					const limit = Math.max(1, Math.min(20, Math.floor(args.limit ?? 5)));
					let result: PersonaRecallResult;
					try {
						result = await bank.ask(args.query, { limit });
					} catch {
						// 注入实现理论上不抛，这里兜一层：检索失败绝不打断裂对话轮。
						result = { ok: false, question: args.query };
					}
					const flat = result.hits;
					const hits = flat
						? flat.length
						: result.groups
							? Object.values(result.groups).reduce((sum, group) => sum + (group?.length ?? 0), 0)
							: 0;
					// 只记字数 / 状态 / 条数，不记 query 原文与正文（日志纪律）。
					// vectorUnsupported = 库不认 --vector、已退回普通检索（不是失败，2026-11-24）。
					console.log(
						`[recall] bank=external q=${args.query.length}字 ok=${result.ok} hits=${hits}${result.vectorUnsupported === true ? " vectorUnsupported=true" : ""}`,
					);
					if (!result.ok) {
						const disabled = /已关闭/.test(result.error ?? "");
						// 超时是可行动信息（2026-11-24）：只对它透传 error 原文，其余失败仍走通用文案。
						if (result.timedOut === true) {
							return textToolResult(
								err(
									"memory_unavailable",
									result.error ?? "persona 检索超时",
									"告诉主人这次查得太慢、没查完；可以换更短的关键词再试一次，别连续重试同一个查询。",
								),
							);
						}
						return textToolResult(
							err(
								"memory_unavailable",
								disabled
									? "外部记忆库已关闭（PERSONA_MEMORY_ENABLED=false）。"
									: "外部记忆库暂时查不了（原因已记日志），你可以说说想确认什么，我换个方式找。",
								disabled
									? "让主人到 设置 → 一生记忆库（查）里重新打开。"
									: "稍后重试，或让主人检查外部记忆库脚本；不要当这里没有这回事。",
							),
						);
					}
					return textToolResult(
						ok({
							count: hits,
							message: flat ? renderExternalBankAsk(result) : renderPersonaAsk(result),
						}),
					);
				}
				const engine = requireMemory();
				// 群会话不参与记忆引擎（群组方案 §2.2，v1 最简形态）：群聊查记忆也跳过
				if (partnersStore().isGroupSession(api.conversationId)) {
					return textToolResult(
						err(
							"group_session",
							"群聊不走个人记忆；答案以群里的聊天记录为准。",
							"按群里的聊天记录回答，不要当这里是私聊。",
						),
					);
				}
				// 项目记忆（2026-11-15 项目记忆方案）：会话归属项目时项目键空间也进候选。
				// 人格挂载（2026-11-15 跟人走立项、同日多挂载方案扩化）：全部负责项目都可查
				// ——主动查不受注入闸门限制（闸门只管"自动浮出"，不管"伸手去查"）。
				const projectId = await projectIdOfConversation(api.conversationId);
				const mountedIds = await personaProjectIdsOfConversationAsync(api.conversationId);
				// 归档 / 删除的项目退出召回库（2026-11-16 用户拍板）：主动查也不放行——
				// 规则是"不进召回库"，不是"只是不自动注入"。
				const boundProjectId = projectId && isRecallableProjectId(projectId) ? projectId : null;
				const liveMountedIds = recallableProjectIds(mountedIds);
				const boundKey = boundProjectId ? scopeKey({ type: "project", id: boundProjectId }) : null;
				const projectKeys = [
					...(boundKey ? [boundKey] : []),
					...liveMountedIds.map((id) => scopeKey({ type: "project", id })),
				];
				// 语义召回预热（2026-12-24 接线）：工具路径本来就是异步的，直接先算 query 向量；
				// 没配密钥 / 上游失败都 failopen（prepareRecallQuery 自己吞错回 false），不影响这次查询。
				await engine.prepareRecallQuery(args.query);
				const hits = engine.recall({
					text: args.query,
					// 归属（2026-12-23 总管记忆拆分）：真执事 = global + partner:<id>（不变）；
					// 总管 = global + partner:chief + 本会话；开关关 / 未注入 = 旧口径。
					scopes: [
						...readScopeKeysOf(deps.ownerScopeOf?.(api.conversationId) ?? null, Number(api.conversationId)),
						...new Set(projectKeys),
					],
					limit: Math.max(1, Math.min(20, Math.floor(args.limit ?? 5))),
					// 相关性闸门（2026-11-26）：默认只回与 query 有字面关键词交集的那批，
					// 切不出关键词的短查询放行。回滚 MEMORY_RECALL_KEYWORD_GATE=false。
					requireKeyword: recallKeywordGateEnabled(),
				});
				// 注入 / 召回去重（2026-11-26）：本轮自动注入里已有的条目不重复返回。
				// 回滚 MEMORY_RECALL_SKIP_INJECTED=false → 不做剔除，回到旧行为。
				const injected = memoryRecallSkipInjectedEnabled()
					? injectedMemoryTextOf(Number(api.conversationId))
					: "";
				const fresh = dropInjectedHits(hits, injected);
				// 被剔掉的条目把「记录日期」带回来：注入行没有日期，模型问「什么时候说的」
				// 时不能因为不重复返回就丢掉这个信息。
				const dropped = hits.filter((hit) => !fresh.includes(hit));
				const droppedDates = dropped
					.map((hit) => hit.record.createdAt.slice(0, 10))
					.filter((date) => /^\d{4}-\d{2}-\d{2}$/.test(date));
				const datesText =
					droppedDates.length > 0
						? `，记录日期：${[...new Set(droppedDates)].join("、")}`
						: "";
				// 2026-12-20 纠错闭环：只加结构化返回（id / 相似建议），message 保持旧文案。
				const hintsOn = memoryCorrectionHintsEnabled();
				if (fresh.length === 0) {
					return textToolResult(
						ok({
							count: 0,
							message:
								hits.length > 0
									? `相关记忆已经在当前上下文里（${dropped.length} 条${datesText}），不重复列出；不要换个说法重试。`
									: "没有找到相关记忆。",
							...(hintsOn && dropped.length > 0
								? { alreadyInjected: dropped.map((hit) => hintItemOf(hit.record)) }
								: {}),
						}),
					);
				}
				const droppedTailNote =
					dropped.length > 0
						? `\n（另有 ${dropped.length} 条已在当前上下文${datesText}）`
						: "";
				// 相关性口径提示（2026-12-20）：只在有结果时追加，空结果仍走旧文案；
				// 不改工具描述 / 注册顺序（缓存前缀资产）。回滚 MEMORY_RELEVANCE_HINT=false。
				const relevanceHint = memoryRelevanceHintEnabled() ? `\n${MEMORY_RELEVANCE_HINT}` : "";
				const possibleDuplicates = hintsOn ? similarPairsOf(fresh) : [];
				const suggestion =
					possibleDuplicates.length > 0
						? `发现 ${possibleDuplicates.length} 对同范围同类型的相似/可能矛盾记忆；` +
							`若旧的那条已过时，调用 memory_supersede({id: 旧id, byId: 新id}) 把旧条标为过时（不会删除）。`
						: "";
				return textToolResult(
					ok({
						count: fresh.length,
						// 正文只走 message（与迁移前逐字节一致）；2026-12-20 起为纠错闭环另带 items（id 等）。
						message:
							fresh
								.map(
									(hit) =>
										`- [${hit.record.kind}] ${hit.record.content}（${hit.record.createdAt.slice(0, 10)}）`,
								)
								.join("\n") +
							droppedTailNote +
							(suggestion ? `\n${suggestion}` : "") +
							relevanceHint,
						...(hintsOn ? { items: fresh.map((hit) => hintItemOf(hit.record)) } : {}),
						...(possibleDuplicates.length > 0 ? { possibleDuplicates, suggestion } : {}),
					}),
				);
			},
		})
	return recallTool;
}
