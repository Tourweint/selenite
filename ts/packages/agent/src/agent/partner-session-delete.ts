/**
 * 分支会话删除（2026-11-18，方案 docs/设计方案/2026-11-18-分支会话删除与选择器二级菜单.md；
 * 2026-12-08 总管副会话放开，方案 docs/设计方案/2026-12-08-总管副会话永久删除.md）。
 *
 * 只删「选择器里的分支/副会话」：
 * - 执事的 `role='side'` 副会话；
 * - 总管的非主会话（2026-12-08 起不论有没有 `ChatOrigins` 来源；主对话永远拒绝）。
 *
 * canonical 主对话、普通 worker 会话都不走这里（worker 仍走归档 → 永久删除）。
 * 有子分支的先拦下：分支关系只存 `ChatOrigins`（durable 没有 parent），直接删会留下孤儿。
 *
 * 清理范围与 durable-delete 对齐：会话行 / entries / tasks / submissions / documents、
 * Chats / ChatKinds / ChatProjects / ChatOrigins、chat-meta 痕迹、partner_session_links；
 * 2026-12-21 起 `CHAT_HARD_DELETE_PURGE` 开时同样清 `record_ids`、会话作用域记忆与
 * `attachmentsDir()` 内不再被引用的附件（开关关回到旧行为）。磁盘目录 / 执行库历史不碰。
 */

import { partnersStore } from "../partner-rows.ts";
import { chiefSideDeleteEnabled } from "../partner-session-role.ts";
import {
	closeHarnessForMaintenance,
	deleteCompactionArchives,
	getHarness,
	getHarnessForMaintenance,
	runExclusiveMaintenance,
} from "./lifecycle.ts";
import { deletionGuard, purgeChatMappings } from "./durable-delete-plan-chat-deletion.ts";
import {
	buildForkChildrenIndex,
	chatHardDeletePurgeEnabled,
	deleteSubtreeRows,
	forkSubtreeOf,
	type ConversationRow,
	type DeletionEstimate,
} from "./durable-delete-delete-subtree-rows.ts";
import {
	collectAttachmentCandidates,
	purgeAttachmentCandidates,
	purgeErrorSummary,
	purgeSessionScopeMemories,
} from "./durable-delete-purge.ts";
import { chatKindOfInternal } from "./session-open.ts";
import { readChatStats } from "./session-index.ts";
import { purgeChatMetaEntries, readChatMeta } from "./session-meta.ts";
import {
	CTX,
	ChatKinds,
	ChatOrigins,
	Chats,
	DB_PATH,
	TASK_CONVERSATION_PREFIX,
} from "./shared.ts";
import type { PartnerSessionLinkRow } from "../partner-types.ts";
import { openNodeSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/node";
import { type Harness, LiveDoc } from "@earendil-works/pi-durable";

export interface PartnerSessionDeleteResult {
	ok: true;
	conversationId: string;
	deleted: DeletionEstimate;
}

export interface PartnerSessionDeleteFailure {
	ok: false;
	status: 400 | 404 | 409 | 503;
	error: string;
	message: string;
}

type OriginMap = Record<
	string,
	{ source: string; sourceTitle?: string; at: number; atMessageId?: string }
>;

interface InspectedTarget {
	internalId: number;
	externalId: string;
	origins: OriginMap;
	link: PartnerSessionLinkRow | null;
}

type InspectResult =
	| { ok: true; target: InspectedTarget }
	| { ok: false; status: 400 | 404 | 409 | 503; error: string; message: string };

function fail(
	status: 400 | 404 | 409 | 503,
	error: string,
	message: string,
): { ok: false; status: 400 | 404 | 409 | 503; error: string; message: string } {
	return { ok: false, status, error, message };
}

/** 沿 ChatOrigins 往上找根：根会话属于这个执事的 canonical/side 才算他的分支。
 *  给"老分支缺 side 链接、但选择器沿 ChatOrigins 补出来了"的那类副本用。 */
function partnerOwnsOriginChain(
	externalId: string,
	origins: OriginMap,
	byExternal: Record<string, number>,
	partnerId: string,
): boolean {
	let current = externalId;
	const seen = new Set<string>();
	for (let depth = 0; depth < 64; depth += 1) {
		const origin = origins[current];
		if (!origin?.source || seen.has(current)) break;
		seen.add(current);
		current = origin.source;
	}
	const rootInternal = byExternal[current];
	if (rootInternal === undefined) return false;
	const rootLink = partnersStore().linkOfSession(Number(rootInternal));
	return Boolean(
		rootLink &&
			rootLink.partnerId === partnerId &&
			(rootLink.role === "canonical" || rootLink.role === "side"),
	);
}

/** 总管主会话 id（2026-12-08，与 `companion-api.ts` 的 `GET /partners/chief/sessions` 完全同口径）：
 *  listChats(200,true) → 只留 chatKind==="chief" 且非 partner- 前缀 → turns>0 或已有标题
 *  → lastAt 倒序 → 第一条没有 ChatOrigins 来源的会话。存在性判定与列表共用一份口径，
 *  避免「列表说不是主对话、删除端点说是」的两套规则。
 *  这里不能直接调 listChats：维护窗口内它内部的 getHarness() 会等维护结束（自锁），
 *  所以用调用方给的 harness 复刻同一套筛选；字段来源与 listChats 一致。 */
async function chiefMainConversationId(
	harness: Harness,
	origins: OriginMap,
): Promise<string | undefined> {
	const chats = (await harness.snapshot(Chats, CTX))?.byExternal ?? {};
	const meta = readChatMeta();
	const archived = new Set(meta.archived);
	const kinds = (await harness.snapshot(ChatKinds, CTX))?.byInternal ?? {};
	// 先按 listChats 的顺序排除任务专线 / 已归档，再取最后 200 条（同一截断口径）。
	const pairs = Object.entries(chats)
		.filter(([externalId]) => !externalId.startsWith(TASK_CONVERSATION_PREFIX))
		.filter(([externalId]) => !archived.has(externalId))
		.slice(-200);
	const sessions: Array<{ conversationId: string; lastAt: number }> = [];
	for (const [externalId, internalId] of pairs) {
		if (externalId.startsWith("partner-")) continue;
		if (chatKindOfInternal(Number(internalId), kinds) !== "chief") continue;
		let stats: Awaited<ReturnType<typeof readChatStats>>;
		try {
			stats = await readChatStats(harness, Number(internalId));
		} catch {
			continue; // 与 listChats 一致：单条读失败不该让整张索引失败
		}
		const turns = stats?.turns ?? 0;
		const title = meta.titles[externalId];
		if (turns <= 0 && !title) continue;
		sessions.push({ conversationId: externalId, lastAt: stats?.lastAt ?? 0 });
	}
	sessions.sort((a, b) => b.lastAt - a.lastAt);
	return sessions.find((session) => !origins[session.conversationId])?.conversationId;
}

/** 目标校验：存在 / 是这个执事的 side（或总管的副会话）/ 没有子分支 / 不忙。 */
async function inspectTarget(
	harness: Harness,
	partnerId: string,
	externalId: string,
): Promise<InspectResult> {
	const chats = await harness.snapshot(Chats, CTX);
	const internalId = chats?.byExternal?.[externalId];
	if (internalId === undefined) return fail(404, "unknown_session", "没有这条会话");

	const origins = (await harness.snapshot(ChatOrigins, CTX))?.byExternal ?? {};
	const origin = origins[externalId];
	const link = partnersStore().linkOfSession(Number(internalId));

	if (partnerId === "chief") {
		const kinds = (await harness.snapshot(ChatKinds, CTX))?.byInternal ?? {};
		if (chatKindOfInternal(Number(internalId), kinds) !== "chief") {
			return fail(409, "not_side_session", "这条不是总管的分支副本，不能在这里删除");
		}
		if (chiefSideDeleteEnabled()) {
			// 2026-12-08：非主会话一律放行（旧数据没有 ChatOrigins 来源也能清掉）；
			// 主会话仍拒绝——判定与列表端点同一份。
			const mainId = await chiefMainConversationId(harness, origins);
			if (mainId === externalId) {
				return fail(409, "not_side_session", "总管的主对话不能删；副会话可以删");
			}
		} else if (!origin) {
			// 回滚形态：总管无来源的会话一律按主对话处理。
			return fail(409, "not_side_session", "总管的主对话不能删；只有分叉出来的副本可以删");
		}
	} else {
		const ownedByPartner =
			Boolean(link && link.partnerId === partnerId && link.role === "side") ||
			Boolean(
				origin &&
					partnerOwnsOriginChain(
						externalId,
						origins,
						chats?.byExternal ?? {},
						partnerId,
					),
			);
		if (!ownedByPartner) {
			return fail(409, "not_side_session", "这条不是该执事的副会话，不能在这里删除");
		}
	}

	// 有子分支先拦下：ChatOrigins 里还有以它为 source 的会话。
	// 已归档的子分支不算：它已经从选择器消失，不该变成看不见的死结（恢复后就是一条独立副会话）。
	const archived = new Set(readChatMeta().archived);
	const children = Object.entries(origins).filter(
		([childId, value]) => value?.source === externalId && !archived.has(childId),
	);
	if (children.length > 0) {
		return fail(
			400,
			"has_branches",
			`这条会话下面还有 ${children.length} 条分支，先把下面这些删掉再删它`,
		);
	}

	// busy 与现有永久删除同口径：LiveDoc.run 存在即正在跑。
	const live = await harness.snapshot(LiveDoc, Number(internalId) as never, CTX);
	if (live?.run) return fail(400, "conversation_busy", "会话正在运行，请先停止再删除");

	return { ok: true, target: { internalId: Number(internalId), externalId, origins, link } };
}

/** 子树 = 目标 + durable 编辑分叉（parent 链）；分支副本的 ChatOrigins 子会话已被拦下。 */
async function durableSubtree(internalId: number): Promise<number[]> {
	const db = await openNodeSqliteDatabase(DB_PATH);
	try {
		const rows = await db.all<ConversationRow>("SELECT id, record FROM conversations ORDER BY id");
		return forkSubtreeOf(buildForkChildrenIndex(rows), internalId);
	} finally {
		await db.close();
	}
}

export async function deletePartnerSession(
	partnerId: string,
	externalId: string,
): Promise<PartnerSessionDeleteResult | PartnerSessionDeleteFailure> {
	// 与归档页「永久删除」共用总闸（CHAT_HARD_DELETE）与 LLM 配置守卫。
	//（分支会话管理开关 2026-11-21 退役，删除恒可用。）
	const guard = deletionGuard();
	if (guard) return guard;

	const harness = await getHarness();
	const first = await inspectTarget(harness, partnerId, externalId);
	if (!first.ok) return first;

	return runExclusiveMaintenance(async () => {
		// 闸内重检：删除前可能被恢复、变忙、多了子分支，或已被并发删除。
		const harnessForRecheck = await getHarnessForMaintenance();
		const recheck = await inspectTarget(harnessForRecheck, partnerId, externalId);
		if (!recheck.ok) return recheck;

		const internalId = recheck.target.internalId;
		const subtreeIds = await durableSubtree(internalId);
		const externalIds = await externalIdsOf(harnessForRecheck, subtreeIds);
		const purgeHardDelete = chatHardDeletePurgeEnabled();

		await closeHarnessForMaintenance();
		const db = await openNodeSqliteDatabase(DB_PATH);
		let deleted: DeletionEstimate;
		let attachmentCandidates: string[] = [];
		try {
			if (purgeHardDelete) {
				try {
					attachmentCandidates = await collectAttachmentCandidates(db, subtreeIds);
				} catch (error) {
					console.warn(
						`[partner-session-delete] 附件引用收集失败（继续删会话）：code=${purgeErrorSummary(error)}`,
					);
				}
			}
			deleted = await deleteSubtreeRows(db, subtreeIds, { purgeHardDelete });
			if (purgeHardDelete) {
				try {
					const purged = await purgeAttachmentCandidates(db, attachmentCandidates);
					if (purged.failed > 0) {
						console.warn(
							`[partner-session-delete] 附件清理部分失败：removed=${purged.removed} failed=${purged.failed}`,
						);
					}
				} catch (error) {
					console.warn(
						`[partner-session-delete] 附件清理失败（会话已删）：candidates=${attachmentCandidates.length} code=${purgeErrorSummary(error)}`,
					);
				}
			}
		} finally {
			await db.close();
		}
		// 压缩摘要归档（2026-12-04 P0）：独立库，删会话后 best-effort 清；失败只留孤儿。
		deleteCompactionArchives(subtreeIds);
		if (purgeHardDelete) {
			try {
				const purgedMemories = purgeSessionScopeMemories(subtreeIds);
				if (
					purgedMemories.scopes > 0 ||
					purgedMemories.records > 0 ||
					purgedMemories.documents > 0 ||
					purgedMemories.promotionRows > 0
				) {
					console.log(
						`[partner-session-delete] 已清理会话记忆：scopes=${purgedMemories.scopes} records=${purgedMemories.records} ` +
							`documents=${purgedMemories.documents} promotions=${purgedMemories.promotionRows}`,
					);
				}
			} catch (error) {
				console.warn(
					`[partner-session-delete] 会话记忆清理失败（会话已删）：scopes=${subtreeIds.length} code=${purgeErrorSummary(error)}`,
				);
			}
		}
		console.log(
			`[partner-session-delete] 已删除分支会话：conversations=${deleted.conversations} entries=${deleted.entries} ` +
				`tasks=${deleted.tasks} submissions=${deleted.submissions} root=${externalId}`,
		);

		const harnessAfter = await getHarnessForMaintenance();
		await purgeChatMappings(harnessAfter, subtreeIds);
		purgeChatMetaEntries(externalIds);

		// 链接最后清：失败只 warn——列表本身按 Chats 过滤，孤儿 link 不会让已删会话重新出现。
		try {
			const changed = partnersStore().deleteSideLinkBySessionId(internalId);
			if (changed > 0) console.log(`[partner-session-delete] 已清副会话链接 ${externalId}`);
		} catch (error) {
			console.warn(
				`[partner-session-delete] 清副会话链接失败（会话已删）: ${
					error instanceof Error ? error.message : String(error)
				}`,
			);
		}

		return { ok: true as const, conversationId: externalId, deleted };
	});
}

/** 子树里的对外 id（给 chat-meta / ChatOrigins 清理用）。 */
async function externalIdsOf(harness: Harness, internalIds: readonly number[]): Promise<string[]> {
	const chats = await harness.snapshot(Chats, CTX);
	const wanted = new Set(internalIds.map(Number));
	return Object.entries(chats?.byExternal ?? {})
		.filter(([, internal]) => wanted.has(Number(internal)))
		.map(([externalId]) => externalId);
}
