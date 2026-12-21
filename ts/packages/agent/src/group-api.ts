import type { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import {
	GROUP_MEMBER_MAX,
	GROUP_MEMBER_MIN,
	GROUP_MESSAGE_LIMIT,
	GroupAttachmentSchema,
	PartnerAvatarPatchSchema,
	partnerAvatarProblem,
	type ChatEvent,
	type FinishReason,
	type GroupAttachment,
	type GroupSender,
} from "@lifediary/shared";
import { partnersStore } from "./partner-rows.ts";
import type { GroupRow } from "./partner-types.ts";
import { readLlmConfig } from "@lifediary/llm";
import { GroupRouteError, resolveGroupSpeakers } from "./group-routing.ts";
import { groupRoundRunning, groupRoundStatus, startGroupRound, stopGroupRound, type GroupStreamEvent } from "./group-runtime.ts";
import { assembleGroupMessage, groupAttachmentsEnabled, groupFileAttachmentsEnabled } from "@lifediary/core/attachments";
import { flagEnabled, groupAvatarEnabled } from "@lifediary/core/flags";
import { stallWatchdog } from "@lifediary/core/watchdog";
import type { GroupMessageRow } from "./partner-types.ts";
// 建群校验与落库的唯一实现在 group-manage（模型侧 group_manage 工具共用同一份）。
// 开关也从那里 re-export：工具装配要按同一个开关决定注不注册，不能再各写一份。
import {
	createGroupChecked,
	groupsAvailable,
	normalizeResponderKind,
} from "./group-manage.ts";

export { GROUPS_ENABLED, groupsAvailable } from "./group-manage.ts";

/**
 * 群组接口（2026-11-06 群组方案，接口文档 §2.14）。
 *
 * `GROUPS_ENABLED=false` 或 `COMPANIONS_ENABLED=false`（成员都没了）：一个路由都不挂，
 * 404 语义 = 未启用（同 COMPANIONS 口径；鉴权失败才是 403 空体，业务拒绝才 400 带说明）。
 * 本模块只做 HTTP 形状映射与校验：路由与回合在 group-routing / group-runtime，
 * 建群校验在 group-manage（与模型侧 group_manage 工具共用），存储在 partners.ts
 * ——和 companion-api 同一条分层纪律。
 */

export function mountGroups(app: Hono): void {
	if (!groupsAvailable()) return;
	const store = () => partnersStore();

	// ── 建群 ─────────────────────────────────────────────
	app.post("/api/v1/groups", async (c) => {
		const body = (await c.req.json().catch(() => null)) as
			| {
					name?: string;
					memberIds?: string[];
					responderKind?: string;
					responderPartnerId?: string;
					notice?: string;
			  }
			| null;
		// 校验 + 落库走 group-manage 的唯一实现（模型侧 group_manage 同一份）；这里只映射 HTTP 形状。
		const created = createGroupChecked(body ?? {}, store());
		if (!created.ok) {
			return c.json({ error: "bad_request", message: created.error }, 400);
		}
		return c.json({ ok: true, group: groupProjection(created.value) }, 201);
	});

	// ── 查 ───────────────────────────────────────────────
	app.get("/api/v1/groups", (c) => {
		return c.json({ ok: true, groups: store().listGroups().map(groupProjection) });
	});

	app.get("/api/v1/groups/:id", (c) => {
		const group = store().getGroup(c.req.param("id"));
		if (!group) return c.json({ ok: false, error: "not_found" }, 404);
		return c.json({ ok: true, group: groupProjection(group) });
	});

	// ── 改（改名/公告/应答口径/加减成员）──────────────────
	app.patch("/api/v1/groups/:id", async (c) => {
		const id = c.req.param("id");
		const body = (await c.req.json().catch(() => null)) as
			| {
					name?: string;
					avatar?: unknown;
					notice?: string;
					responderKind?: string;
					responderPartnerId?: string | null;
					addMemberIds?: string[];
					removeMemberIds?: string[];
			  }
			| null;
		const existing = store().getGroup(id);
		if (!existing) return c.json({ ok: false, error: "not_found" }, 404);

		if (body?.name !== undefined && (!body.name.trim() || body.name.length > 40)) {
			return c.json({ error: "bad_request", message: "name 必填且不超过 40 字" }, 400);
		}
		if (body?.notice !== undefined && body.notice.length > 500) {
			return c.json({ error: "bad_request", message: "公告不超过 500 字" }, 400);
		}
		// 群头像（2026-12-07）：省略 = 不改 / null = 清除 / 字符串 = 设置。
		// 与执事头像同一套校验；任何一项非法都在写入之前 400（不落半个 PATCH）。
		let avatar: string | null | undefined;
		if (body?.avatar !== undefined) {
			if (!groupAvatarEnabled()) {
				return c.json(
					{ error: "bad_request", message: "群头像未启用（GROUP_AVATAR_ENABLED=false）" },
					400,
				);
			}
			const parsed = PartnerAvatarPatchSchema.safeParse(body.avatar);
			if (!parsed.success) {
				return c.json(
					{
						error: "bad_request",
						message: parsed.error.issues[0]?.message ?? "avatar 不合法",
					},
					400,
				);
			}
			avatar = parsed.data;
			if (avatar !== null) {
				const problem = partnerAvatarProblem(avatar);
				if (problem) return c.json({ error: "bad_request", message: problem }, 400);
			}
		}
		// 成员数校验看改后的最终名单：先在内存里演算一遍，不过就不落库。
		// 演练口径与 updateGroup 落库一致：先删 remove，add 只加「原本不在群里」的 id
		//（updateGroup 收到的 addMemberIds 已按此过滤）。
		const beforeIds = new Set(existing.members.map((m) => m.partnerId));
		const beforeCount = existing.members.length;
		const after = new Set(beforeIds);
		for (const pid of body?.removeMemberIds ?? []) after.delete(pid);
		for (const pid of body?.addMemberIds ?? []) {
			if (!beforeIds.has(pid)) after.add(pid);
		}
		// 人数边界只拦「往边界外走」的方向（2026-12-20 D6）：不改成员永不因当前人数被拦，
		// 超员群改名/公告/头像照常，减员也能逐步回到上限内；历史 0 人群 0→1 拦、0→2 放行。
		if (
			(after.size > GROUP_MEMBER_MAX && after.size > Math.max(beforeCount, GROUP_MEMBER_MAX)) ||
			(after.size < GROUP_MEMBER_MIN && after.size < Math.max(beforeCount, GROUP_MEMBER_MIN))
		) {
			return c.json(
				{ error: "bad_request", message: `成员要 ${GROUP_MEMBER_MIN}–${GROUP_MEMBER_MAX} 名执事` },
				400,
			);
		}
		const addMemberIds = [
			...new Set((body?.addMemberIds ?? []).filter((pid) => !beforeIds.has(pid))),
		];
		const addedPartners = addMemberIds.map((pid) => store().get(pid));
		if (addMemberIds.length && addedPartners.some((p) => !p)) {
			return c.json({ error: "bad_request", message: "有执事不存在，刷新后再试" }, 400);
		}
		// 改后的最终名单里不许有重名（@ 歧义拒绝不猜）：现有成员（减去被移除的）+ 新增成员合起来查
		const finalNames = [
			...existing.members
				.filter((m) => after.has(m.partnerId))
				.map((m) => m.name),
			...addedPartners.filter((p) => p).map((p) => p!.name),
		];
		if (new Set(finalNames).size !== finalNames.length) {
			return c.json({ error: "bad_request", message: "群里有重名执事，@ 会分不清人，请先改名" }, 400);
		}

		const kind = body?.responderKind !== undefined ? normalizeResponderKind(body.responderKind) : existing.responderKind;
		let duty: string | null | undefined;
		if (body?.responderPartnerId !== undefined) {
			duty = body.responderPartnerId?.trim() || null;
		}
		const effectiveKind = kind;
		const effectiveDuty = duty !== undefined ? duty : existing.responderPartnerId;
		if (effectiveKind === "member") {
			if (!effectiveDuty || !after.has(effectiveDuty)) {
				return c.json(
					{ error: "bad_request", message: "值日执事必须是群成员（先把值日换成在群里的人）" },
					400,
				);
			}
		}
		const updated = store().updateGroup(id, {
			...(body?.name !== undefined ? { name: body.name } : {}),
			...(avatar !== undefined ? { avatar } : {}),
			...(body?.notice !== undefined ? { notice: body.notice } : {}),
			...(body?.responderKind !== undefined ? { responderKind: kind } : {}),
			...(duty !== undefined ? { responderPartnerId: duty } : {}),
			...(addMemberIds.length ? { addMemberIds } : {}),
			...(body?.removeMemberIds?.length ? { removeMemberIds: body.removeMemberIds } : {}),
		});
		if (!updated) return c.json({ ok: false, error: "not_found" }, 404);
		return c.json({ ok: true, group: groupProjection(updated) });
	});

	// ── 删（硬删：群 + 成员 + 消息）──────────────────────
	app.delete("/api/v1/groups/:id", (c) => {
		const removed = store().deleteGroup(c.req.param("id"));
		if (!removed) return c.json({ ok: false, error: "not_found" }, 404);
		return c.json({ ok: true });
	});

	// ── 时间线回读 ───────────────────────────────────────
	app.get("/api/v1/groups/:id/messages", (c) => {
		const group = store().getGroup(c.req.param("id"));
		if (!group) return c.json({ ok: false, error: "not_found" }, 404);
		const beforeSeq = numberQuery(c.req.query("beforeSeq"));
		const limit = numberQuery(c.req.query("limit")) ?? 100;
		const messages = store()
			.listGroupMessages(group.id, {
				...(beforeSeq !== undefined ? { beforeSeq } : {}),
				limit,
			})
			.map(projectGroupMessage);
		return c.json({ ok: true, messages, lastSeq: store().lastGroupSeq(group.id) });
	});

	// ── 发言（SSE 回合）──────────────────────────────────
	app.post("/api/v1/groups/:id/chat", async (c) => {
		const group = store().getGroup(c.req.param("id"));
		if (!group) return c.json({ ok: false, error: "not_found" }, 404);
		const body = (await c.req.json().catch(() => null)) as
			| { text?: unknown; attachments?: unknown }
			| null;
		const rawText = typeof body?.text === "string" ? body.text : "";
		let text = rawText.trim();
		// 群附件（2026-12-07）：形状复用 shared 的 GroupAttachmentSchema，限制复用 core 的
		// assembleGroupMessage（4 图 / 8 文件 / 8MB / 绝对路径 / stat）；不把整个端点改成
		// GroupChatRequestSchema.safeParse（方案 §0.2③，后续另立小批收口）。
		let attachments: GroupAttachment[] | undefined;
		if (body?.attachments !== undefined) {
			// 空数组 = 没附件：不触发开关，也不改变老 `{text}` 行为
			if (!Array.isArray(body.attachments) || body.attachments.length > 0) {
				if (!groupAttachmentsEnabled()) {
					return c.json(
						{
							error: "bad_request",
							message: flagEnabled("AGENT_ATTACHMENTS")
								? "群附件未启用（GROUP_ATTACHMENTS_ENABLED=false）"
								: "群附件未启用（AGENT_ATTACHMENTS=false）",
						},
						400,
					);
				}
				const parsed = parseGroupAttachments(body.attachments);
				if (!parsed.ok) return c.json({ error: "bad_request", message: parsed.message }, 400);
				attachments = parsed.value;
				if (attachments.some((item) => item.type === "file") && !groupFileAttachmentsEnabled()) {
					return c.json(
						{ error: "bad_request", message: "文件附件未启用（AGENT_FILE_ATTACHMENTS=false）" },
						400,
					);
				}
			}
		}
		if (!text && !attachments?.length) {
			return c.json({ error: "bad_request", message: "需要 text 或附件" }, 400);
		}
		if (text.length > GROUP_MESSAGE_LIMIT) {
			return c.json({ error: "bad_request", message: `消息不超过 ${GROUP_MESSAGE_LIMIT} 字` }, 400);
		}
		if (attachments?.length) {
			const assembled = assembleGroupMessage(text, attachments);
			if (!assembled.ok) {
				return c.json({ error: "bad_request", message: assembled.message }, 400);
			}
			text = assembled.value.text;
			attachments = assembled.value.attachments;
		}
		// @ 歧义在发消息时就 400 拒绝（不猜）；这里先解一次，回合内部还会解一次（幂等）
		try {
			resolveGroupSpeakers(
				text,
				{ responderKind: group.responderKind, responderPartnerId: group.responderPartnerId },
				group.members,
			);
		} catch (error) {
			if (error instanceof GroupRouteError) {
				// 重名时带候选清单（名字 + 领域）：前端据此拼唯一长标签 @名字·domain。
				// 这仍是"拒绝不猜"——只是把"能写对的形式"告诉用户，不让后端替你选人。
				return c.json(
					{
						error: "bad_request",
						message: error.message,
						...(error.candidates ? { candidates: error.candidates } : {}),
					},
					400,
				);
			}
			throw error;
		}
		if (groupRoundRunning(group.id)) {
			return c.json(
				{ error: "busy", message: "这个群上一轮还在跑，等它说完再发（或点停止）" },
				409,
			);
		}
		if (!readLlmConfig()) {
			return c.json({ ok: false, reason: "llm_not_configured" }, 503);
		}

		const { roundId, channel } = startGroupRound(group, { text, attachments });
		return streamSSE(c, async (stream) => {
			// 看门狗（2026-11-12 扩面，watchdog.ts 头注释有清点口径）：成员轮走同一
			// chatStream，回合卡住 = 这条 SSE 无帧。键用群 uuid（同群并发已被 409 闸住）。
			// 首帧前先记账一次：会话懒建/身份对齐卡住时这条流同样静默，不能漏记。
			const stallWatch = stallWatchdog();
			stallWatch.note(group.id, "subscribe");
			try {
				// 只推送。客户端断开这里会抛——回合照跑完落库（断线 ≠ 取消，方案 §2.4）
				for await (const event of channel.subscribe()) {
					const frame = toChatEvent(event, roundId);
					stallWatch.note(group.id, frame.type);
					await stream.writeSSE({ data: JSON.stringify(frame) });
				}
			} catch {
				// 断开属正常路径：吞掉，落库由 group-runtime 负责
			} finally {
				stallWatch.finish(group.id);
			}
		});
	});

	// ── 停止 ─────────────────────────────────────────────
	app.post("/api/v1/groups/:id/stop", async (c) => {
		const group = store().getGroup(c.req.param("id"));
		if (!group) return c.json({ ok: false, error: "not_found" }, 404);
		await stopGroupRound(group.id);
		return c.json({ ok: true, conversationId: group.id });
	});
}

function numberQuery(raw: string | undefined): number | undefined {
	if (raw === undefined || raw === "") return undefined;
	const value = Number(raw);
	return Number.isFinite(value) && value >= 0 ? Math.floor(value) : undefined;
}

/** 群附件形状校验：逐项复用 shared 的 GroupAttachmentSchema；上限先按 4 图 + 8 文件口径拒。 */
function parseGroupAttachments(
	raw: unknown,
): { ok: true; value: GroupAttachment[] } | { ok: false; message: string } {
	if (!Array.isArray(raw) || raw.length === 0) {
		return { ok: false, message: "attachments 必须是非空数组" };
	}
	if (raw.length > 12) {
		return { ok: false, message: "一条消息最多 4 张图片 + 8 个文件" };
	}
	const attachments: GroupAttachment[] = [];
	for (const item of raw) {
		const parsed = GroupAttachmentSchema.safeParse(item);
		if (!parsed.success) {
			return { ok: false, message: parsed.error.issues[0]?.message ?? "attachments 不合法" };
		}
		attachments.push(parsed.data);
	}
	return { ok: true, value: attachments };
}

/** 附件开关关时回读不投影 attachments（历史值仍留在库里，重开即恢复）。 */
function projectGroupMessage(message: GroupMessageRow): GroupMessageRow {
	if (groupAttachmentsEnabled()) return message;
	const { attachments: _attachments, ...rest } = message;
	return rest;
}

/** 回合事件 → 共享契约的 ChatEvent（接口文档 §2.14：纯增量帧） */
function toChatEvent(event: GroupStreamEvent, roundId: string): ChatEvent {
	switch (event.type) {
		case "start":
			return { type: "start", id: roundId, conversationId: event.conversationId, sender: event.sender };
		case "delta":
			return { type: "delta", text: event.text };
		case "thinking":
			return { type: "thinking", text: event.text };
		case "progress":
			return { type: "progress", phase: event.phase };
		case "tool":
			return {
				type: "tool",
				name: event.name,
				status: event.status,
				...(event.label !== undefined ? { label: event.label } : {}),
				...(event.ok !== undefined ? { ok: event.ok } : {}),
				...(event.output !== undefined ? { output: event.output } : {}),
				...(event.args !== undefined ? { args: event.args } : {}),
			};
		case "notice":
			return { type: "notice", text: event.text };
		case "done":
			return { type: "done", id: event.id, finishReason: event.finishReason as FinishReason };
	}
}

/** 对外投影：群行 + 成员（成员只给 id/名/在群状态，内部自增 id 不出网） */
function groupProjection(group: GroupRow) {
	const round = groupRoundStatus(group.id);
	return {
		id: group.id,
		name: group.name,
		// 群头像（2026-12-07，纯增量）：开关关时整个字段不输出（回到改动前投影）。
		...(groupAvatarEnabled() ? { avatar: group.avatar ?? null } : {}),
		notice: group.notice,
		responderKind: group.responderKind,
		responderPartnerId: group.responderPartnerId,
		// 成员投影（2026-11-08 批三纯增量）：
		// avatar = 复合头像用；domain = @名字·domain 长标签消歧用（对外只给领域标签，不给 uuid 以外的内部料）。
		members: group.members.map((m) => ({
			partnerId: m.partnerId,
			name: m.name,
			status: m.status,
			avatar: m.avatar,
			domain: m.domain,
		})),
		// 轮次状态（2026-11-08 批三）：群会话「谁在忙」胶囊轮询这一段；成员间隙 speaker=null。
		round: { running: round.running, speaker: round.speaker },
		createdAt: group.createdAt,
		updatedAt: group.updatedAt,
	};
}
