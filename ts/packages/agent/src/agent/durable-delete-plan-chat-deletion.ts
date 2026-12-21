/**
 * durable-delete-plan-chat-deletion
 *
 * 2026-11-14 从 durable-delete.ts 的 L332–L583 整段切出；正文原文搬运，未改一行实现。
 * 内含：planChatDeletion / previewOf / failureOf / deletionGuard …
 */

import { readLlmConfig } from "@lifediary/llm";
import { partnersStore } from "../partner-rows.ts";
import { closeHarnessForMaintenance, deleteCompactionArchives, getHarness, getHarnessForMaintenance, runExclusiveMaintenance } from "./lifecycle.ts";
import { chatKindOfInternal, purgeChatMetaEntries, readChatMeta, readChatStats } from "./session.ts";
import { CTX, ChatErrors, ChatKinds, ChatOrigins, ChatProjects, Chats, DB_PATH, TASK_CONVERSATION_PREFIX } from "./shared.ts";
import { openNodeSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/node";
import { Harness, LiveDoc } from "@earendil-works/pi-durable";
import { KIND_LABEL, buildForkChildrenIndex, chatHardDeleteEnabled, chatHardDeletePurgeEnabled, deleteSubtreeRows, estimateSubtree, forkSubtreeOf } from "./durable-delete-delete-subtree-rows.ts";
import { collectAttachmentCandidates, purgeAttachmentCandidates, purgeErrorSummary, purgeSessionScopeMemories } from "./durable-delete-purge.ts";
import type { ConversationRow, DeletionBlocked, DeletionEstimate, DeletionFailure, DeletionPlan, DeletionPreview, DeletionPreviewNode, PlanResult } from "./durable-delete-delete-subtree-rows.ts";
import { getTaskChatDeletePort } from "./task-chat-delete-port.ts";
import type { TaskTicketDeleteState, TaskTicketRemoval } from "./task-chat-delete-port.ts";

/**
 * 任务会话删除的回滚开关（2026-12-11 方案 B）：默认开，只有显式 false / 0 / off 才关。
 * 关掉后任务会话回到原 kind 拒绝——与 2026-11-18 的行为逐字节一致。
 * 函数内懒读 env，单测可在同一进程里切换。
 */
function taskChatDeleteEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	const raw = String(env.TASK_CHAT_DELETE ?? "").trim().toLowerCase();
	return raw !== "false" && raw !== "0" && raw !== "off";
}

/**
 * 任务票据的删除闸门：只有 done / failed / aborted / 作废 / 票据不存在可删。
 * 不直接用 TERMINAL_TICKET_STATUS——那里含 needs_you / idle（留快照续跑的口径），
 * 这两种状态的任务仍可能继续跑，删掉会留下还会写消息的孤儿会话。
 */
function taskDeletionBlockOf(ticketId: string): DeletionBlocked | null {
	const id = ticketId.trim();
	if (!id) return { reason: "task_unavailable", detail: "任务会话 id 不完整，暂时不能删除" };
	const port = getTaskChatDeletePort();
	if (!port) return { reason: "task_unavailable", detail: "服务端未装配任务单清理能力，暂时不能删除" };
	let state: TaskTicketDeleteState;
	try {
		state = port.ticketState(id);
	} catch {
		state = "unknown";
	}
	if (state === "terminal" || state === "missing") return null;
	if (state === "active") {
		return { reason: "task_active", detail: "任务还在执行或等你回复，先取消或等它结束再删除" };
	}
	return { reason: "task_unavailable", detail: "读不出任务单状态，暂时不能删除" };
}

/** 会话删除前先隐藏票据；非任务 / 开关关返回 null。失败由调用方转成 503。 */
function beginTaskTicketRemoval(externalId: string): TaskTicketRemoval | null {
	if (!taskChatDeleteEnabled() || !externalId.startsWith(TASK_CONVERSATION_PREFIX)) return null;
	const ticketId = externalId.slice(TASK_CONVERSATION_PREFIX.length).trim();
	const port = getTaskChatDeletePort();
	if (!port || !ticketId) return null;
	return port.beginTicketRemoval(ticketId);
}

async function planChatDeletion(harness: Harness, externalId: string): Promise<PlanResult> {
	const chats = await harness.snapshot(Chats, CTX);
	const byExternal = chats?.byExternal ?? {};
	const targetInternal = byExternal[externalId];
	if (targetInternal === undefined) {
		return { ok: false, status: 404, error: "unknown_chat", message: "没有这个会话" };
	}
	const target = Number(targetInternal);

	const externalByInternal = new Map<number, string>();
	for (const [external, internal] of Object.entries(byExternal)) {
		externalByInternal.set(Number(internal), external);
	}

	const meta = readChatMeta();
	const targetStats = await readChatStats(harness, target);

	// 子树 BFS 与 estimate 走临时裸连接（WAL 下与 Harness 的连接互不阻塞）；
	// 预检结束立刻关掉，不占句柄。
	const db = await openNodeSqliteDatabase(DB_PATH);
	let subtreeIds: number[];
	let estimate: DeletionEstimate;
	try {
		const rows = await db.all<ConversationRow>("SELECT id, record FROM conversations ORDER BY id");
		subtreeIds = forkSubtreeOf(buildForkChildrenIndex(rows), target);
		estimate = await estimateSubtree(db, subtreeIds);
	} finally {
		await db.close();
	}

	// not-archived：门槛第一（ZCode 同款：未归档拒绝）
	if (!meta.archived.includes(externalId)) {
		return {
			ok: true,
			plan: {
				targetExternalId: externalId,
				targetInternal: target,
				subtreeIds,
				nodes: [],
				targetStats,
				estimate,
				blocked: {
					reason: "not-archived",
					detail: "会话不在归档里；只有已归档的会话才能永久删除",
				},
			},
		};
	}

	// 分支关系只存 ChatOrigins（durable 没有 parent）：还有未归档子分支就先拦下，
	// 否则会留下来源已删的孤儿。2026-11-18 起归档页也守这一条。
	const origins = (await harness.snapshot(ChatOrigins, CTX))?.byExternal ?? {};
	const liveChildren = Object.entries(origins).filter(
		([childId, origin]) => origin?.source === externalId && !meta.archived.includes(childId),
	);
	if (liveChildren.length > 0) {
		return {
			ok: true,
			plan: {
				targetExternalId: externalId,
				targetInternal: target,
				subtreeIds,
				nodes: [],
				targetStats,
				estimate,
				blocked: {
					reason: "has-branches",
					detail: `这条会话下面还有 ${liveChildren.length} 条分支，先把下面这些删掉再删它`,
				},
			},
		};
	}

	// kind：普通 worker 会话；2026-11-18 起额外放行执事 side 副会话（canonical / 群仍拒绝）。
	// 2026-12-11 任务会话可删除（方案 B）：task- 目标先过票据闸门（已结束 / 无票才放行）；
	// TASK_CHAT_DELETE=false 时 task 前缀仍走原 kind 拒绝——回滚逐字节一致。
	// 子树里的非目标节点仍只许 worker；任务专线的编辑分叉子会话也是 worker。
	const kinds = (await harness.snapshot(ChatKinds, CTX))?.byInternal ?? {};
	const targetLink = partnersStore().linkOfSession(target);
	const allowPartnerSide = targetLink?.role === "side";
	const targetIsTask = externalId.startsWith(TASK_CONVERSATION_PREFIX);
	const taskDeleteOn = targetIsTask && taskChatDeleteEnabled();
	if (taskDeleteOn) {
		const taskBlocked = taskDeletionBlockOf(externalId.slice(TASK_CONVERSATION_PREFIX.length));
		if (taskBlocked) {
			return {
				ok: true,
				plan: {
					targetExternalId: externalId,
					targetInternal: target,
					subtreeIds,
					nodes: [],
					targetStats,
					estimate,
					blocked: taskBlocked,
				},
			};
		}
		for (const id of subtreeIds) {
			if (id === target) continue;
			const external = externalByInternal.get(id);
			const kind = external?.startsWith(TASK_CONVERSATION_PREFIX)
				? "task"
				: chatKindOfInternal(id, kinds);
			if (kind !== "worker") {
				return {
					ok: true,
					plan: {
						targetExternalId: externalId,
						targetInternal: target,
						subtreeIds,
						nodes: [],
						targetStats,
						estimate,
						blocked: {
							reason: "kind",
							detail: `只能永久删除普通会话或执事副会话；子树里有${KIND_LABEL[kind] ?? "非普通会话"}，不能删`,
						},
					},
				};
			}
		}
	} else {
		let kindHit: { kind: "chief" | "partner" | "task"; isTarget: boolean } | null = null;
		for (const id of subtreeIds) {
			const external = externalByInternal.get(id);
			if (external?.startsWith(TASK_CONVERSATION_PREFIX)) {
				kindHit = { kind: "task", isTarget: id === target };
				break;
			}
			const kind = chatKindOfInternal(id, kinds);
			const allowed = kind === "worker" || (allowPartnerSide && id === target && kind === "partner");
			if (!allowed) {
				kindHit = { kind, isTarget: id === target };
				break;
			}
		}
		if (kindHit) {
			const scope = kindHit.isTarget ? "目标是" : "子树里有";
			return {
				ok: true,
				plan: {
					targetExternalId: externalId,
					targetInternal: target,
					subtreeIds,
					nodes: [],
					targetStats,
					estimate,
					blocked: {
						reason: "kind",
						detail: `只能永久删除普通会话或执事副会话；${scope}${KIND_LABEL[kindHit.kind] ?? "非普通会话"}，不能删`,
					},
				},
			};
		}
	}

	// busy：子树任一会话在跑（读 pi.live.run，与 conversationIsBusy 同口径）
	const busy: number[] = [];
	for (const id of subtreeIds) {
		try {
			const live = await harness.snapshot(LiveDoc, id as never, CTX);
			if (live?.run) busy.push(id);
		} catch {
			/* live 读不出来按空闲处理（与 conversationIsBusy 同口径） */
		}
	}
	if (busy.length > 0) {
		return {
			ok: true,
			plan: {
				targetExternalId: externalId,
				targetInternal: target,
				subtreeIds,
				nodes: [],
				targetStats,
				estimate,
				blocked: {
					reason: "busy",
					detail: `子树里有 ${busy.length} 个会话正在运行，请先停止再删`,
				},
			},
		};
	}

	// 名单：只列有对外映射的节点（内部 id 不外泄）；标题 = chat-meta 标题 ?? 首句
	const nodes: DeletionPreviewNode[] = [];
	for (const id of subtreeIds) {
		const external = externalByInternal.get(id);
		if (external === undefined) continue;
		const stats = id === target ? targetStats : await readChatStats(harness, id).catch(() => null);
		nodes.push({
			conversationId: external,
			title: meta.titles[external] ?? stats?.firstText ?? "",
			rounds: stats?.turns ?? 0,
			lastAt: stats?.lastAt ?? 0,
		});
	}

	return {
		ok: true,
		plan: {
			targetExternalId: externalId,
			targetInternal: target,
			subtreeIds,
			nodes,
			targetStats,
			estimate,
		},
	};
}

function previewOf(plan: DeletionPlan): DeletionPreview {
	const targetNode = plan.nodes.find((node) => node.conversationId === plan.targetExternalId);
	const archivedAt = readChatMeta().archivedAt[plan.targetExternalId];
	return {
		conversationId: plan.targetExternalId,
		title: targetNode?.title ?? (plan.targetStats ? plan.targetStats.firstText : ""),
		rounds: plan.targetStats?.turns ?? 0,
		lastAt: plan.targetStats?.lastAt ?? 0,
		...(archivedAt !== undefined ? { archivedAt } : {}),
		...(plan.blocked ? { blocked: plan.blocked } : {}),
		// blocked 时子树名单为空数组（方案口径：不给名单）
		subtree: plan.blocked ? [] : plan.nodes,
		estimate: plan.estimate,
	};
}

function failureOf(blocked: DeletionBlocked): DeletionFailure {
	return {
		ok: false,
		status: 400,
		error: "delete_blocked",
		message: blocked.detail,
		blocked,
	};
}

function deletionGuard(): DeletionFailure | null {
	if (!chatHardDeleteEnabled()) {
		return { ok: false, status: 400, error: "chat_hard_delete_disabled", message: "永久删除已关闭" };
	}
	if (!readLlmConfig()) {
		return { ok: false, status: 503, error: "llm_unconfigured", message: "LLM 未配置" };
	}
	return null;
}

/**
 * 2026-12-15 档 2：主库没有 `task-<id>` 会话的票（pool / 旧 host / external）也允许
 * 归档 / 删除。删除只清票据目录 + 回执 + chat-meta，不动 pool / 旧 host 执行库历史
 * （已知边界：跨进程删执行库会话不安全）。
 */
type NoSessionTaskCheck =
	| { applicable: false }
	| { applicable: true; blocked: DeletionBlocked }
	| { applicable: true; ticketId: string };

function checkNoSessionTask(externalId: string): NoSessionTaskCheck {
	if (!externalId.startsWith(TASK_CONVERSATION_PREFIX)) return { applicable: false };
	if (!taskChatDeleteEnabled()) return { applicable: false };
	const ticketId = externalId.slice(TASK_CONVERSATION_PREFIX.length).trim();
	if (!ticketId) return { applicable: false };
	const meta = readChatMeta();
	// not-archived：门槛第一（与有会话任务同口径：先归档才允许永久删除）
	if (!meta.archived.includes(externalId)) {
		return {
			applicable: true,
			blocked: {
				reason: "not-archived",
				detail: "会话不在归档里；只有已归档的会话才能永久删除",
			},
		};
	}
	const port = getTaskChatDeletePort();
	if (!port) {
		return {
			applicable: true,
			blocked: {
				reason: "task_unavailable",
				detail: "服务端未装配任务单清理能力，暂时不能删除",
			},
		};
	}
	let state: TaskTicketDeleteState;
	try {
		state = port.ticketState(ticketId);
	} catch {
		state = "unknown";
	}
	if (state === "active") {
		return {
			applicable: true,
			blocked: {
				reason: "task_active",
				detail: "任务还在执行或等你回复，先取消或等它结束再删除",
			},
		};
	}
	if (state === "unknown") {
		return {
			applicable: true,
			blocked: {
				reason: "task_unavailable",
				detail: "读不出任务单状态，暂时不能删除",
			},
		};
	}
	return { applicable: true, ticketId };
}

function previewNoSessionTask(
	externalId: string,
): { ok: true; preview: DeletionPreview } | null {
	const check = checkNoSessionTask(externalId);
	if (!check.applicable) return null;
	const meta = readChatMeta();
	const archivedAt = meta.archivedAt[externalId];
	const base = {
		conversationId: externalId,
		title: meta.titles[externalId] ?? "",
		rounds: 0,
		lastAt: 0,
		...(archivedAt !== undefined ? { archivedAt } : {}),
	};
	if ("blocked" in check) {
		return {
			ok: true,
			preview: {
				...base,
				blocked: check.blocked,
				subtree: [],
				estimate: { conversations: 0, entries: 0, tasks: 0, submissions: 0 },
			},
		};
	}
	return {
		ok: true,
		preview: {
			...base,
			subtree: [],
			estimate: { conversations: 0, entries: 0, tasks: 0, submissions: 0 },
		},
	};
}

function deleteNoSessionTask(
	externalId: string,
): { ok: true; deleted: DeletionEstimate } | DeletionFailure | null {
	const check = checkNoSessionTask(externalId);
	if (!check.applicable) return null;
	if ("blocked" in check) return failureOf(check.blocked);
	const port = getTaskChatDeletePort();
	if (!port) {
		return failureOf({
			reason: "task_unavailable",
			detail: "服务端未装配任务单清理能力，暂时不能删除",
		});
	}
	let removal: TaskTicketRemoval | null;
	try {
		removal = port.beginTicketRemoval(check.ticketId);
	} catch (error) {
		console.warn(
			`[chat-delete] 任务单隐藏失败，未删除: ${
				error instanceof Error ? error.message.slice(0, 120) : "unknown"
			}`,
		);
		return {
			ok: false,
			status: 503,
			error: "task_ticket_delete_failed",
			message: "任务单记录清理失败，未删除",
		};
	}
	if (!removal) {
		return {
			ok: false,
			status: 503,
			error: "task_ticket_delete_failed",
			message: "任务单记录清理失败，未删除",
		};
	}
	try {
		removal.commit();
	} catch (error) {
		removal.rollback();
		console.warn(
			`[chat-delete] 任务单清理失败: ${
				error instanceof Error ? error.message.slice(0, 120) : "unknown"
			}`,
		);
		return {
			ok: false,
			status: 503,
			error: "task_ticket_delete_failed",
			message: "任务单记录清理失败，未删除",
		};
	}
	purgeChatMetaEntries([externalId]);
	console.log(
		`[chat-delete] 已删除无主库会话任务：ticket=${check.ticketId.slice(0, 12)}（执行库历史保留）`,
	);
	return {
		ok: true,
		deleted: { conversations: 0, entries: 0, tasks: 0, submissions: 0 },
	};
}

export async function previewChatDeletion(
	externalId: string,
): Promise<{ ok: true; preview: DeletionPreview } | DeletionFailure> {
	const guard = deletionGuard();
	if (guard) return guard;
	const harness = await getHarness();
	const result = await planChatDeletion(harness, externalId);
	if (!result.ok) {
		if (result.status === 404) {
			const preview = previewNoSessionTask(externalId);
			if (preview) return preview;
		}
		return result;
	}
	return { ok: true, preview: previewOf(result.plan) };
}

export async function deleteChatForever(
	externalId: string,
): Promise<{ ok: true; deleted: DeletionEstimate } | DeletionFailure> {
	const guard = deletionGuard();
	if (guard) return guard;

	// 预检 #1（普通 getHarness；此时维护闸还没合）
	const harness = await getHarness();
	const pre = await planChatDeletion(harness, externalId);
	if (!pre.ok) {
		if (pre.status === 404) {
			const result = deleteNoSessionTask(externalId);
			if (result) return result;
		}
		return pre;
	}
	if (pre.plan.blocked) return failureOf(pre.plan.blocked);

	// 排他维护段：并发删除在这里串行；getHarness() 对其他调用方合闸排队
	return runExclusiveMaintenance(async () => {
		// 预检 #2（闸内）：被恢复、变忙、多了分叉、已被先到的并发删除删掉，都在这里挡下
		const harnessForRecheck = await getHarnessForMaintenance();
		const recheck = await planChatDeletion(harnessForRecheck, externalId);
		if (!recheck.ok) return recheck;
		if (recheck.plan.blocked) return failureOf(recheck.plan.blocked);
		const plan = recheck.plan;
		const externalIds = [...new Set(plan.nodes.map((node) => node.conversationId))];
		const purgeHardDelete = chatHardDeletePurgeEnabled();

		// 任务会话（2026-12-11 方案 B）：先把票 rename 成墓碑，让任务中心 / findTicket 立即看不到；
		// 会话没删成再回滚。这一步失败就整单不删——票还在、会话没了是最坏的中间态。
		let taskRemoval: TaskTicketRemoval | null = null;
		try {
			taskRemoval = beginTaskTicketRemoval(externalId);
		} catch (error) {
			console.warn(
				`[chat-delete] 任务单隐藏失败，会话未删除: ${
					error instanceof Error ? error.message.slice(0, 120) : "unknown"
				}`,
			);
			return {
				ok: false,
				status: 503,
				error: "task_ticket_delete_failed",
				message: "任务单记录清理失败，会话没有删除",
			};
		}

		// 关门：SQLite 句柄交出，手术期间进程内无 Harness（闸挡住重开）。
		// 从关闸到会话行删完的任何一步失败，都把票据恢复原样——下一次重试还能看见它。
		let deleted: DeletionEstimate;
		let attachmentCandidates: string[] = [];
		try {
			await closeHarnessForMaintenance();
			const db = await openNodeSqliteDatabase(DB_PATH);
			try {
				if (purgeHardDelete) {
					// 2026-12-21 永久删除真删：删 entries 前先收集待删会话的附件路径候选；
					// 收集失败不挡会话删除（best-effort）。
					try {
						attachmentCandidates = await collectAttachmentCandidates(db, plan.subtreeIds);
					} catch (error) {
						console.warn(
							`[chat-delete] 附件引用收集失败（继续删会话）：code=${purgeErrorSummary(error)}`,
						);
					}
				}
				deleted = await deleteSubtreeRows(db, plan.subtreeIds, { purgeHardDelete });
				if (purgeHardDelete) {
					try {
						const purged = await purgeAttachmentCandidates(db, attachmentCandidates);
						if (purged.failed > 0) {
							console.warn(
								`[chat-delete] 附件清理部分失败：removed=${purged.removed} failed=${purged.failed}`,
							);
						}
					} catch (error) {
						console.warn(
							`[chat-delete] 附件清理失败（会话已删）：candidates=${attachmentCandidates.length} code=${purgeErrorSummary(error)}`,
						);
					}
				}
			} finally {
				await db.close();
			}
		} catch (error) {
			taskRemoval?.rollback();
			throw error;
		}
		// 会话已删：票据行 / 目录 / 回执 / 进程内缓存进入 best-effort 收尾（实现方内部兜错）。
		taskRemoval?.commit();
		// 压缩摘要归档（2026-12-04 P0）：独立库，不能和 durable 删除同事务；
		// best-effort，漏了允许留孤儿（P1 再加维护入口按 conversations 清理）。
		deleteCompactionArchives(plan.subtreeIds);
		if (purgeHardDelete) {
			try {
				const purgedMemories = purgeSessionScopeMemories(plan.subtreeIds);
				if (
					purgedMemories.scopes > 0 ||
					purgedMemories.records > 0 ||
					purgedMemories.documents > 0 ||
					purgedMemories.promotionRows > 0
				) {
					console.log(
						`[chat-delete] 已清理会话记忆：scopes=${purgedMemories.scopes} records=${purgedMemories.records} ` +
							`documents=${purgedMemories.documents} promotions=${purgedMemories.promotionRows}`,
					);
				}
			} catch (error) {
				console.warn(
					`[chat-delete] 会话记忆清理失败（会话已删）：scopes=${plan.subtreeIds.length} code=${purgeErrorSummary(error)}`,
				);
			}
		}
		console.log(
			`[chat-delete] 已永久删除会话子树：conversations=${deleted.conversations} entries=${deleted.entries} ` +
				`tasks=${deleted.tasks} submissions=${deleted.submissions} ids=${plan.subtreeIds.length}`,
		);

		// 清三张映射文档：走既有文档写路径（重开 Harness 由维护闸挡住并发）
		const harnessAfter = await getHarnessForMaintenance();
		await purgeChatMappings(harnessAfter, plan.subtreeIds);

		// 清 chat-meta 痕迹（titles/archived/archivedAt/pins；原子写在 session.ts）
		purgeChatMetaEntries(externalIds);
		// 副会话链接（2026-11-18）：只删 role='side'，canonical / 群 / 例行不动。
		for (const id of plan.subtreeIds) {
			try {
				partnersStore().deleteSideLinkBySessionId(id);
			} catch (error) {
				console.warn(
					`[chat-delete] 清副会话链接失败（会话已删）: ${
						error instanceof Error ? error.message : String(error)
					}`,
				);
			}
		}
		return { ok: true, deleted };
	});
}

async function purgeChatMappings(harness: Harness, internalIds: readonly number[]): Promise<void> {
	const idSet = new Set(internalIds.map(Number));
	await harness.commit(async (tx) => {
		const chats = await tx.doc(Chats);
		// 2026-11-18：同事务清 ChatOrigins。分支副本的父引用只存这里（durable 没有 parent），
		// 不删就等于给画板留一个指向已删会话的幽灵节点。
		const origins = await tx.doc(ChatOrigins);
		for (const [externalId, internal] of Object.entries(chats.byExternal ?? {})) {
			if (idSet.has(Number(internal))) {
				delete chats.byExternal[externalId];
				delete origins.byExternal[externalId];
			}
		}
		const kinds = await tx.doc(ChatKinds);
		for (const id of internalIds) delete kinds.byInternal[String(id)];
		const projects = await tx.doc(ChatProjects);
		for (const id of internalIds) delete projects.byInternal[String(id)];
		// 2026-12-08 错误持久化：会话没了，最后一条错误也没有意义（否则留孤儿条目）。
		const errors = await tx.doc(ChatErrors);
		for (const id of internalIds) delete errors.byInternal[String(id)];
	}, CTX);
}

export { deletionGuard, failureOf, planChatDeletion, previewOf, purgeChatMappings };
