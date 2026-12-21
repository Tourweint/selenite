/**
 * 会话打开与配置（聊天模式 / 压缩 / 模型同步 / 开聊 / 会话类型 / 编辑分叉）
 *
 * 2026-11-13 从 session.ts 的 L1–L572 整段切出；正文原文搬运，未改一行实现。
 */

import { auxPinnedModelId, auxiliaryEnabled } from "@lifediary/llm";
import { chatKindTaskEnabled } from "@lifediary/core/flags";
import { COMPANIONS_ENABLED } from "../partner-contract.ts";
import { partnersStore } from "../partner-rows.ts";
import { projectsStore } from "../projects.ts";
import type { ChatDirPick } from "../projects.ts";
import { chatModelRef, chatModelRefFor, chatSessionModelEnabled, clampThinkingLevel, currentThinkingLevels, isFaux, levelFromModelId, modelAvailable, readLlmConfig, runtimeThinking, thinkingLevelsFor } from "@lifediary/llm";
import { markTaskSession, isTaskSession } from "../unattended.ts";
import { getHarness, lifediaryExt, rememberLevel, stickyThinkingLevel } from "./lifecycle.ts";
import {
	configureTaskSessionModel,
	isTaskSessionModelRef,
	planTaskSessionModel,
	taskSessionModelIsolationEnabled,
	type TaskSessionModelSpec,
} from "./task-session-model.ts";
import { CTX, ChatKinds, ChatProjects, Chats, ResolvedChat, TASK_CONVERSATION_PREFIX } from "./shared.ts";
import type { Conversation, Harness, ToolRegistration, Tx } from "@earendil-works/pi-durable";
import { configure } from "@earendil-works/pi-durable";
import type { WorkerExtensionSelection } from "./worker-extension.ts";
import { ChatKind, NewChatKind, ThinkingLevel } from "@lifediary/shared";
import { randomUUID } from "node:crypto";
import { conversationIsBusy } from "./session-stream.ts";
import { messageIdOf } from "./session-transcript.ts";

export interface SessionModelInfo {
	/** 供应商 id */
	provider: string;
	/** 基座模型 id（去掉 `#think-…` / `#t…` 后缀） */
	modelId: string;
	/** 当前思考档（已落到支持域内） */
	thinking: ThinkingLevel;
	/** 该模型支持的思考档 */
	levels: ThinkingLevel[];
}

/**
 * 会话当前模型的投影（2026-11-19 会话级模型切换）：
 * 模型 pill、右上角、/mode、切模型端点共用这一份解析。
 * 会话没有模型引用 → null（调用方回退全局默认）。
 */
export async function sessionModelInfo(chat: ResolvedChat): Promise<SessionModelInfo | null> {
	const agent = await chat.conversation.agent(CTX).catch(() => null);
	const current = agent?.model ?? null;
	if (!current) return null;
	const modelId = current.modelId.split("#")[0] ?? current.modelId;
	const levels = thinkingLevelsFor(current.provider, modelId);
	// 显示与建档同一条链（2026-11-21）：全局默认档也进来，别让 pill 显示的档
	// 和第一轮实际跑的档脱节。
	const previous =
		levelFromModelId(current.modelId) ??
		stickyThinkingLevel(chat.internalId) ??
		runtimeThinking() ??
		"off";
	return {
		provider: current.provider,
		modelId,
		thinking: clampThinkingLevel(previous, levels),
		levels,
	};
}

export async function applyChatMode(chat: ResolvedChat, level: ThinkingLevel): Promise<void> {
	// 回滚开关关掉时按全局模型的支持域，不看会话模型。
	const info = chatSessionModelEnabled() ? await sessionModelInfo(chat) : null;
	const config = readLlmConfig();
	if (!info && !config) return;
	// 2026-11-19：档位按**本会话模型**的支持域校验；没有会话模型才回全局默认。
	const provider = info?.provider ?? config!.model.provider;
	const modelId = info?.modelId ?? config!.model.modelId;
	const levels = info?.levels ?? currentThinkingLevels();
	const target0 = clampThinkingLevel(level, levels);
	if (target0 !== level) {
		console.log(
			`[agent] 会话 ${chat.internalId} 档位 ${level} 不在当前模型支持域，落回 ${target0}`,
		);
	}
	const target = chatModelRefFor(provider, modelId, target0);
	const agent = await chat.conversation.agent(CTX);
	// 供应商与模型都要比：同名模型跨供应商是另一个上游，不能算"没变"（审查 S1）。
	// faux 下变体 id 不变，但档位仍要记账——否则下一次 sessionModelInfo 会读回旧档。
	if (agent.model?.provider === target.provider && agent.model?.modelId === target.modelId) {
		rememberLevel(chat.internalId, target0);
		return;
	}
	await chat.conversation.configure({ model: target }, CTX);
	rememberLevel(chat.internalId, target0);
	console.log(
		`[agent] 会话 ${chat.internalId} 档位 → ${target0}（${target.provider}/${target.modelId}）`,
	);
}

export type CompactTaskId = Awaited<ReturnType<Conversation["compact"]>>;

let compactModelIgnoredWarned = false;

function warnCompactModelIgnored(env: NodeJS.ProcessEnv = process.env): void {
	if (compactModelIgnoredWarned) return;
	if (!auxiliaryEnabled(env)) return;
	if (!auxPinnedModelId("compact", env)) return;
	compactModelIgnoredWarned = true;
	console.warn("[aux] 当前内核不支持指定压缩模型，AUX_MODEL_COMPACT 未生效");
}

export async function startChatCompaction(
	chat: ResolvedChat,
	instructions?: string,
): Promise<CompactTaskId> {
	warnCompactModelIgnored();
	return chat.conversation.compact(instructions, CTX);
}

export async function waitChatCompaction(
	taskId: CompactTaskId,
	timeoutMs: number,
): Promise<boolean> {
	const harness = await getHarness();
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<false>((resolve) => {
		timer = setTimeout(() => resolve(false), Math.max(0, timeoutMs));
	});
	try {
		return await Promise.race([
			harness.waitForTask(taskId, CTX).then(
				() => true,
				() => true,
			),
			timeout,
		]);
	} finally {
		if (timer) clearTimeout(timer);
	}
}

export async function conversationThinkingLevel(chat: ResolvedChat): Promise<ThinkingLevel | null> {
	const agent = await chat.conversation.agent(CTX).catch(() => null);
	return agent?.model ? levelFromModelId(agent.model.modelId) : null;
}

export async function configureTaskChat(
	chat: ResolvedChat,
	prompt: string,
	model?: { provider: string; modelId: string },
	taskModel?: TaskSessionModelSpec,
): Promise<void> {
	// 显式传 taskModel = 执行会话按票面模型隔离；不传 = 旧行为，逐字节不变。
	const planned = taskModel ? planTaskSessionModel(taskModel) : null;
	const target = planned?.model ?? model;
	await chat.conversation.configure(
		{
			instructions: prompt,
			tools: [],
			...(lifediaryExt ? { extensions: { remove: [lifediaryExt] } } : {}),
			...(target ? { model: target } : {}),
			// 传了票面快照就由它独占档位：回滚路径（plan 无档位）要清回 null，
			// 不能把上一形态的 max / high 留在会话里。
			...(planned ? { thinkingLevel: planned.thinkingLevel ?? null } : {}),
		},
		CTX,
	);
}

/**
 * 隐藏只读检查会话配置（2026-12-20 阶段 2.3 验收人）。
 * 与 configureTaskChat 同形：固定提示词 + 只读工具面 + 摘掉 lifediaryExt + cwd；
 * 不依赖遗留的 configureJudgeChat（旧裁判层已删）。
 */
export async function configureInspectChat(
	chat: ResolvedChat,
	prompt: string,
	tools: readonly ToolRegistration[],
	cwd?: string,
): Promise<void> {
	await chat.conversation.configure(
		{
			instructions: prompt,
			tools,
			...(lifediaryExt ? { extensions: { remove: [lifediaryExt] } } : {}),
			...(cwd ? { cwd } : {}),
		},
		CTX,
	);
}

export async function configureJudgeChat(
	chat: ResolvedChat,
	prompt: string,
	tools: readonly ToolRegistration[],
	cwd?: string,
): Promise<void> {
	await chat.conversation.configure(
		{
			instructions: prompt,
			tools,
			...(lifediaryExt ? { extensions: { remove: [lifediaryExt] } } : {}),
			...(cwd ? { cwd } : {}),
		},
		CTX,
	);
}

/**
 * 回滚路径（`CHAT_SESSION_MODEL=false`）：恢复 2026-11-19 之前的旧行为——
 * 每轮把会话对齐到当前全局默认。只改回 `ensureConversationModel` 的分支，
 * 端点 / 前端由同一个开关挡住（见 index.ts / hover-tip.js）。
 */
async function alignConversationToGlobal(
	conversation: Conversation,
	internalId: number,
	config: NonNullable<ReturnType<typeof readLlmConfig>>,
	current: { provider: string; modelId: string } | null,
	previous: ThinkingLevel,
): Promise<void> {
	const level = clampThinkingLevel(previous, currentThinkingLevels());
	try {
		if (
			current?.provider === config.model.provider &&
			current.modelId.split("#")[0] === config.model.modelId
		) {
			return;
		}
		const target = chatModelRef(level);
		if (current?.provider === target.provider && current?.modelId === target.modelId) return;
		await conversation.configure({ model: target }, CTX);
		if (level !== previous) {
			console.log(
				`[model] 会话 ${internalId} 的档位 ${previous} 不在新模型支持域，落回 ${level}`,
			);
		}
		console.log(
			`[model] 会话 ${internalId} 对齐到 ${config.model.provider}/${config.model.modelId}（档位 ${level}）`,
		);
	} catch (error) {
		// 旧会话引用的供应商可能已被删：真回退到当前全局模型（审查 S4）
		console.warn(
			`[model] 会话 ${internalId} 对齐失败，回退当前全局模型: ${error instanceof Error ? error.message : String(error)}`,
		);
		try {
			await conversation.configure(
				{ model: { provider: config.model.provider, modelId: config.model.modelId } },
				CTX,
			);
		} catch (fallbackError) {
			console.warn(
				`[model] 会话 ${internalId} 回退当前全局模型也失败: ${
					fallbackError instanceof Error ? fallbackError.message : String(fallbackError)
				}`,
			);
		}
	}
}

/**
 * 会话模型**只修复、不对齐**（2026-11-19 会话级模型切换）。
 *
 * 语义变化：全局默认只在建会话时读一次；之后就归会话自己。
 * 每轮开跑前仍调一次，但正常路径是零 configure：
 *   - 会话有模型且目录里可用 → 不动（变体缺失会补注册）；
 *   - 档位不在该模型支持域 → 只 clamp 档位，不换模型；
 *   - 模型 / 供应商被删 → 回退到当前全局默认（这是修复，不是"跟新全局"）。
 * 回滚：`CHAT_SESSION_MODEL=false` 回到旧的全对齐行为。
 */
async function ensureConversationModel(
	conversation: Conversation,
	internalId: number,
): Promise<void> {
	const config = readLlmConfig();
	if (!config || isFaux()) return;
	const current = await conversation
		.agent(CTX)
		.then((agent) => agent.model ?? null)
		.catch(() => null);
	// 档位来源（2026-11-21 插入全局层）：引用里的后缀（含旧 `#think-on` = high）
	// > 进程内粘性 > 全局默认思考档（设置里默认模型带的那一档，runtimeThinking）
	// > 默认 off。新会话因此继承设置里的全局档；没设过才落 off。
	const previous =
		(current ? levelFromModelId(current.modelId) : null) ??
		stickyThinkingLevel(internalId) ??
		runtimeThinking() ??
		"off";

	// 执行会话模型隔离（2026-12-12 切片 B）：`task-` 会话的 model / thinkingLevel
	// 由建会话时按票面快照钉死；这里只修复"坏引用"，不能按主聊天的档位域重算它，
	// 否则 `max` 会被主目录的缺省域 clamp 成 `high`、甚至被换成 think 变体。
	if (
		taskSessionModelIsolationEnabled() &&
		isTaskSession(internalId) &&
		isTaskSessionModelRef(current)
	) {
		return;
	}

	if (!chatSessionModelEnabled()) {
		await alignConversationToGlobal(conversation, internalId, config, current, previous);
		return;
	}

	if (current && modelAvailable(current.provider, current.modelId)) {
		// 任务专线的参数变体（`<模型>#t…`）不是思考变体：不要拿它做档位归一化，
		// 否则会把任务采样参数换成 thinking 变体。只有无后缀 / `#think-` 才归我们修。
		const marker = current.modelId.includes("#")
			? current.modelId.slice(current.modelId.indexOf("#") + 1)
			: "";
		if (marker && !marker.startsWith("think-")) return;
		const baseModelId = current.modelId.split("#")[0] ?? current.modelId;
		const levels = thinkingLevelsFor(current.provider, baseModelId);
		const level = clampThinkingLevel(previous, levels);
		try {
			const target = chatModelRefFor(current.provider, baseModelId, level);
			// 只比 modelId 会把"同名模型换供应商"当成没变（审查 S1），供应商也要比。
			if (current.provider === target.provider && current.modelId === target.modelId) return;
			await conversation.configure({ model: target }, CTX);
			rememberLevel(internalId, level);
			if (level !== previous) {
				console.log(
					`[model] 会话 ${internalId} 的档位 ${previous} 不在模型支持域，落回 ${level}`,
				);
			}
			console.log(
				`[model] 会话 ${internalId} 修复模型引用 → ${target.provider}/${target.modelId}`,
			);
			return;
		} catch (error) {
			console.warn(
				`[model] 会话 ${internalId} 的模型引用修复失败，回退全局默认: ${
					error instanceof Error ? error.message : String(error)
				}`,
			);
		}
	}

	// 没有模型 / 模型已被删 / 修复失败：回退当前全局默认。
	const levels = thinkingLevelsFor(config.model.provider, config.model.modelId);
	const level = clampThinkingLevel(previous, levels);
	try {
		const target = chatModelRefFor(config.model.provider, config.model.modelId, level);
		await conversation.configure({ model: target }, CTX);
		rememberLevel(internalId, level);
		if (level !== previous) {
			console.log(
				`[model] 会话 ${internalId} 的档位 ${previous} 不在回退模型支持域，落回 ${level}`,
			);
		}
		console.log(
			`[model] 会话 ${internalId} 没有可用模型，回退到 ${target.provider}/${target.modelId}（档位 ${level}）`,
		);
	} catch (error) {
		console.warn(
			`[model] 会话 ${internalId} 回退全局默认失败: ${
				error instanceof Error ? error.message : String(error)
			}`,
		);
	}
}

export async function openChat(
	externalId: string | undefined,
	modelRef?: { provider: string; modelId: string },
	kind?: NewChatKind,
	dir?: ChatDirPick,
): Promise<ResolvedChat | null> {
	return openChatOn(await getHarness(), externalId, modelRef, kind, dir);
}

/**
 * `openChat` 的显式 Harness 版本（2026-12-12 切片 B 第一步）。
 *
 * host-worker 要把主 Harness 传进来：`getHarness()` 是懒开单例，测试夹具 / 探针
 * 也有自己的实例；把"用哪个库"变成参数，才不用在跑票路径里再猜一次。
 */
export async function openChatOn(
	harness: Harness,
	externalId: string | undefined,
	modelRef?: { provider: string; modelId: string },
	kind?: NewChatKind,
	dir?: ChatDirPick,
): Promise<ResolvedChat | null> {
	const config = readLlmConfig();
	if (!config) return null;

	if (!externalId) {
		const id = crypto.randomUUID();
		const chatKind: NewChatKind = kind ?? "chief";
		// 项目归属只记普通会话（2026-11-12 归档模块 §5）：执事 / 群 / 任务会话不该被
		// "项目归档"连带。当前项目每轮现读；项目库坏了只旁路归属，绝不让建会话失败。
		//
		// 2026-11-13 会话绑定即快照：这里把"这一刻的主文件夹"钉进 `pi.agent.cwd`。
		// 之后用户换主文件夹 / 加文件夹都不影响这个会话——它始终在自己的那条路上跑。
		//
		// 2026-11-16 用户拍板：普通对话就是 worker，**必须带项目记忆**，
		// 所以继续跟随「当前项目」；没选项目时才落主工作区（杂事态）。项目行不再
		// 提供"新建对话"入口（那个按钮会 silent 改当前项目），但「选中项目」本身保留。
		// 只绑 `worker`（开发会话）；`chief` 是总管人格，留在杂事态（方案留了可调口）。
		let projectId: string | null = null;
		let projectRoot: string | null = null;
		if (chatKind === "worker") {
			// 2026-11-17：新建时直接选了目录 → 用目录（项目归属由目录反推，可能为空）；
			// 没选 → 沿用「当前项目主文件夹」的旧口径。
			if (dir) {
				projectId = dir.projectId;
				projectRoot = dir.path;
			} else {
				try {
					const current = projectsStore().getCurrentProject();
					projectId = current?.id ?? null;
					projectRoot = current?.rootPath ?? null;
				} catch {
					projectId = null;
					projectRoot = null;
				}
			}
		}
		const conversation = await harness.createConversation(
			{
				ownership: { kind: "ownerless" },
				// 新会话默认思考关（2026-10-31 方案 D2：聊天一律不思考，首字 0.8~0.9s）
				agent: { model: modelRef ?? chatModelRef("off") },
				// 建会话、写映射、记种类（以及普通会话的项目归属）在同一个提交里，
				// 要么都在要么都不在
				init: async (tx, conversationId) => {
					const chats = await tx.doc(Chats);
					chats.byExternal[id] = Number(conversationId);
					const kinds = await tx.doc(ChatKinds);
					kinds.byInternal[String(conversationId)] = chatKind;
					if (projectId) {
						const chatProjects = await tx.doc(ChatProjects);
						chatProjects.byInternal[String(conversationId)] = projectId;
					}
					// cwd 与项目绑定分开（2026-11-17）：只选目录、推不出项目时也要落 cwd
					if (projectRoot) await configure(tx, conversationId, { cwd: projectRoot });
				},
			},
			CTX,
		);
		return { conversation, externalId: id, internalId: Number(conversation.id) };
	}

	const chats = await harness.snapshot(Chats, CTX);
	const internalId = chats?.byExternal?.[externalId];
	if (internalId === undefined) return null;

	const conversation = await harness.conversation(internalId as never, CTX);
	if (!conversation) return null;
	// `task-` 前缀会话登记（2026-11-10 批 13 §一）：无人值守判定是同步的，
	// external→internal 的 durable 映射是异步的，打开时顺手记一笔。
	if (externalId.startsWith(TASK_CONVERSATION_PREFIX)) markTaskSession(Number(internalId));
	return { conversation, externalId, internalId };
}

/**
 * 确保「外部 id → 内部会话 id」与 `ChatKinds=task` 已经落库（2026-12-12 切片 B 第一步）。
 *
 * 主 Harness 续跑时按 `session.json` 的 `conversationId` 直接打开会话，绕过了创建
 * 时的 `init`；若映射 / 种类缺失（历史展示会话、手工修库），在这里补齐。
 * 映射已存在且指向别的会话 = 调用方应先拒绝，本函数不负责判冲突。
 */
export async function ensureChatIdentityOn(
	harness: Harness,
	externalId: string,
	internalId: number,
	kind: "task",
): Promise<void> {
	const chats = await harness.snapshot(Chats, CTX);
	const kinds = kind === "task" && chatKindTaskEnabled() ? await harness.snapshot(ChatKinds, CTX) : null;
	const mapped = chats?.byExternal?.[externalId];
	const storedKind = kinds?.byInternal?.[String(internalId)];
	if (mapped === internalId && (kind !== "task" || !chatKindTaskEnabled() || storedKind === "task")) {
		return;
	}
	await harness.commit(async (tx) => {
		const nextChats = await tx.doc(Chats);
		nextChats.byExternal[externalId] = internalId;
		if (kind === "task" && chatKindTaskEnabled()) {
			const nextKinds = await tx.doc(ChatKinds);
			nextKinds.byInternal[String(internalId)] = "task";
		}
	}, CTX);
}

export interface OpenOrCreateChatOptions {
	/**
	 * 新建会话时的 `agent.extensions` 编辑值（切片 B：`task-` 执行会话加工人扩展、
	 * 摘 lifediaryExt）。已存在的会话由调用方再 `configure`，这里不覆盖。
	 */
	extensions?: WorkerExtensionSelection;
}

export async function openOrCreateChat(
	externalId: string,
	modelRef?: { provider: string; modelId: string },
	kind?: "task",
	taskModel?: TaskSessionModelSpec,
	options?: OpenOrCreateChatOptions,
): Promise<ResolvedChat> {
	return openOrCreateChatOn(await getHarness(), externalId, modelRef, kind, taskModel, options);
}

/** `openOrCreateChat` 的显式 Harness 版本（host-worker 主 Harness 路径用）。 */
export async function openOrCreateChatOn(
	harness: Harness,
	externalId: string,
	modelRef?: { provider: string; modelId: string },
	kind?: "task",
	taskModel?: TaskSessionModelSpec,
	options?: OpenOrCreateChatOptions,
): Promise<ResolvedChat> {
	const existing = await openChatOn(harness, externalId);
	if (existing) {
		// 续跑 / 已存在的 task- 会话：票面模型是新快照时才改，不覆盖普通会话。
		if (taskModel && externalId.startsWith(TASK_CONVERSATION_PREFIX)) {
			await configureTaskSessionModel(existing.conversation, taskModel);
		}
		// 切片 B：执行会话可能是先由展示路径建出来的，身份表要补齐。
		if (kind === "task") {
			await ensureChatIdentityOn(harness, externalId, existing.internalId, "task");
		}
		return existing;
	}

	const config = readLlmConfig();
	if (!config) throw new Error("LLM 未配置");

	// 2026-12-12 切片 B：执行会话按票面模型注册自己的 provider，模型 / 推理档一起
	// 写进创建提交；不传 taskModel 的旧调用（任务展示回声等）完全走原逻辑。
	const planned = taskModel ? planTaskSessionModel(taskModel) : null;
	const effectiveModel = planned?.model ?? modelRef ?? chatModelRef("off");
	const conversation = await harness.createConversation(
		{
			ownership: { kind: "ownerless" },
			agent: {
				model: effectiveModel,
				...(planned?.thinkingLevel ? { thinkingLevel: planned.thinkingLevel } : {}),
				...(options?.extensions ? { extensions: options.extensions } : {}),
			},
			init: async (tx, conversationId) => {
				const chats = await tx.doc(Chats);
				chats.byExternal[externalId] = Number(conversationId);
				// 任务会话身份（2026-12-08）：只由服务端写，回读才知道这不是总管。
				// `CHAT_KIND_TASK=false` 时不写 → chatKindOfInternal 按旧规则回落 chief。
				if (kind === "task" && chatKindTaskEnabled()) {
					const kinds = await tx.doc(ChatKinds);
					kinds.byInternal[String(conversationId)] = "task";
				}
			},
		},
		CTX,
	);
	const internalId = Number(conversation.id);
	if (externalId.startsWith(TASK_CONVERSATION_PREFIX)) markTaskSession(internalId);
	return { conversation, externalId, internalId };
}

export async function externalChatIds(): Promise<Map<number, string>> {
	const harness = await getHarness();
	const chats = await harness.snapshot(Chats, CTX);
	const map = new Map<number, string>();
	for (const [externalId, internalId] of Object.entries(chats?.byExternal ?? {})) {
		const id = Number(internalId);
		if (Number.isFinite(id)) map.set(id, externalId);
	}
	return map;
}

export async function chatKindOf(chat: ResolvedChat): Promise<ChatKind> {
	const harness = await getHarness();
	const kinds = await harness.snapshot(ChatKinds, CTX);
	return chatKindOfInternal(chat.internalId, kinds?.byInternal ?? {});
}

export function chatKindOfInternal(
	internalId: number,
	byInternal: Record<string, "chief" | "worker" | "task">,
): ChatKind {
	if (COMPANIONS_ENABLED) {
		try {
			if (partnersStore().partnerIdOfSession(internalId)) return "partner";
		} catch {
			/* 同上 */
		}
	}
	const stored = byInternal[String(internalId)];
	// 任务专线（2026-12-08）：读到 task 原样返回；回滚开关关着时仍按旧规则回落 chief。
	if (stored === "task" && chatKindTaskEnabled()) return "task";
	return stored === "worker" ? "worker" : "chief";
}

/**
 * 编辑重发的截断条目（2026-12-02）：用 `edits` 把被编辑消息及其后的所有条目
 * 从模型上下文里 `omit` 掉；读取侧（回读 / 搜索）同时按同一份 omit 过滤。
 *
 * 为什么不用 `head`：内核的 head 语义是"active range 从某条开始到 tail"，只能丢前缀，
 * 不能"保留前缀、丢掉后缀"。`edits` 可以逐条 omit 任意条目，且账本仍然 append-only
 * （旧条目留在磁盘上，只是不再进模型上下文与界面）。
 */
export const EDIT_CUT_ENTRY_KIND = "lifediary.edit-cut";

/**
 * 在同一会话里把这条用户消息及其后的内容从 active 视图里切掉（2026-12-02，取代 fork 新会话）。
 *
 * 做法：追加一条无 `model` 的标记条目，`edits` 对"这条消息 → 当时的 tail"逐条 `omit`。
 * 模型上下文由内核 `deriveRange()` 直接按 edits 过滤；界面回读与搜索按同一份 omit 过滤。
 * 编辑后的文本仍由调用方走 `chatStream` 主链路提交（SSE/用量/记忆全继承）。
 */
export async function truncateForEdit(
	chat: ResolvedChat,
	messageId: string,
): Promise<
	| { ok: true }
	| { ok: false; status: 400 | 409; error: string; message: string }
> {
	// 会话在跑：与插话同口径（409），不排队——编辑的语义是"替换那一句"，排队会切两次
	if (await conversationIsBusy(chat.conversation)) {
		return {
			ok: false,
			status: 409,
			error: "conversation_busy",
			message: "这一轮还在跑，等它结束再改",
		};
	}

	const view = await chat.conversation.context(CTX);
	const index = view.entries.findIndex(
		(entry) =>
			entry.kind === "pi.user" &&
			messageIdOf(chat.externalId, Number(entry.id)) === messageId,
	);
	if (index < 0) {
		return {
			ok: false,
			status: 400,
			error: "message_not_found",
			message: "这条消息不在这个会话里，或不是用户消息",
		};
	}

	// 这条消息及其后的一切（旧回答、旧工具结果）都不再进入模型上下文与回读。
	// 标记条目自己不带 model，不会成为一条消息；后续 chatStream 的新输入排在它之后，
	// 不在 omit 名单里。
	await chat.conversation.submit(
		{
			type: "write",
			entry: {
				kind: EDIT_CUT_ENTRY_KIND,
				edits: view.entries.slice(index).map((entry) => ({
					target: entry.id,
					action: "omit" as const,
				})),
				data: { messageId, at: Date.now() },
			},
		},
		CTX,
	);
	return { ok: true };
}

export { compactModelIgnoredWarned, ensureConversationModel, warnCompactModelIgnored };
