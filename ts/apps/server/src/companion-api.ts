import type { Hono } from "hono";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { extname, join } from "node:path";
import { inflateSync } from "node:zlib";
import {
	PARTNER_AVATAR_MAX_DIMENSION,
	PARTNER_AVATAR_PREFIX,
	PARTNER_LIVING_LIMITS,
	PARTNER_PROFILE_LIMITS,
	PARTNER_VOICE_LIMITS,
	PartnerAvatarPatchSchema,
	PARTNER_PERSONA_LIMITS,
	PartnerPersonaPatchSchema,
	type PartnerPersonaModule,
	type PartnerPersonaView,
} from "@lifediary/shared";
import { COMPANIONS_ENABLED, PARTNER_SLOT_LIMIT, partnerContractEnabled, partnerDisciplineEditEnabled } from "@lifediary/agent/partner-contract.ts";
import { partnersStore } from "@lifediary/agent/partner-rows.ts";
import type { PartnerRow, PartnerStatus, RoutineTrigger } from "@lifediary/agent/partner-types.ts";
// 项目记忆归属（2026-11-15 跟人走方案）：PATCH 校验 uuid 要命中已登记的项目。
import { projectsStore } from "@lifediary/agent/project-api.ts";
// 人格模块（2026-11-14 批1）：开关算法 / 静态内容读写都在这一层，端点只做形状映射。
import {
	defaultPersonaModules,
	derivePresetFromModules,
	effectivePersonaModules,
	personaModulesEnabled,
	readPersonaContents,
	writePersonaContents,
} from "@lifediary/agent/partner-persona.ts";
// 活模块（2026-11-15 批2）：印象 / 心情 / 日记的读写与手改都在 partner-living.ts。
import { applyLivingPatch, livingView } from "@lifediary/agent/partner-living.ts";
// 学习 / 主动性 / 人设库（2026-11-15 批3）
import { voiceView } from "@lifediary/agent/partner-learning.ts";
import { proactivityView } from "@lifediary/agent/partner-proactive.ts";
import { applyProfile, profilesView, removeProfile, saveProfile } from "@lifediary/agent/partner-profiles.ts";
// 建/停执事的唯一核心实现（批次D D3）：端点与 partner_manage 工具共用，端点只做形状映射。
import { createMinisterPartner, stopMinisterPartner } from "@lifediary/agent/partner-manage.ts";
// 注入预览（2026-11-15 人设页打磨）：与真实轮次同一装配函数，不另抄拼装逻辑。
import {
	buildPartnerDisciplineDefault,
	buildPartnerDisciplineRedLine,
	buildPartnerDisciplineSection,
	buildPartnerStatusSection,
	validateDisciplineSource,
} from "@lifediary/agent/agent/partner-context.ts";
import { workSummaryFor } from "@lifediary/agent/work-record.ts";
import { findSkillInDir, resolveSkillsDir } from "@lifediary/skills";
import { getSkillState, skillStateEnabled } from "@lifediary/skills";
import {
	runPartnerTurn,
	openPartnerConversation,
	partnerGreetingEnabled,
	partnerGreetingPromptEditEnabled,
	GREETING_PROMPT_LIMIT,
	GREETING_REQUIREMENTS,
	GREETING_REQUEST,
	resolvePartnerGreetingPrompt,
} from "@lifediary/agent/partner-runtime.ts";
import { routineEngine } from "./routines.ts";
// 目标模式（2026-11-25，默认关 GOAL_MODE）：状态行与用户动作的业务都在 goal-mode.ts，端点只做形状映射。
import { applyGoalAction, goalModeEnabled, goalView, onGoalTextChanged } from "@lifediary/agent/goal-mode.ts";
import { goalExecutionChecksEnabled } from "@lifediary/core/flags";
import { validateExecutionChecks } from "./execution-checks.ts";
// triggers 校验上移到 routine-manage.ts：HTTP 端点与 routine_manage 工具共用一份。
import { validateTriggers } from "./routine-manage.ts";
import { validateModelChain, type ModelChainItem } from "@lifediary/llm";
import {
	exportPartnerBundle,
	importPartnerBundle,
	partnerBundleEnabled,
} from "@lifediary/agent/partner-bundle.ts";
// 人设页工具勾选（2026-11-16 工具裁剪 B）：目录 / 校验 / 视图都收在 partner-tools.ts。
import { getHarness } from "@lifediary/agent/agent/lifecycle.ts";
// 副会话选择器（2026-11-17 批1）：列/建会话只在这里做 HTTP 形状映射，
// 真正的身份对齐与链接登记在 partner-runtime 一侧。
import { externalChatIds, listChats, openChat } from "@lifediary/agent/agent/session.ts";
import type { ResolvedChat } from "@lifediary/agent/agent/shared.ts";
import { chatIndexEntriesOf } from "@lifediary/agent/agent/session-index.ts";
import { renameChat, readChatMeta } from "@lifediary/agent/agent/session-meta.ts";
import {
	chiefSideDeleteEnabled,
	sessionArchivable,
	sideSessionsEnabled,
} from "@lifediary/agent/partner-session-role.ts";
import { deletePartnerSession } from "@lifediary/agent/agent/partner-session-delete.ts";
import { CTX, ChatOrigins, Chats } from "@lifediary/agent/agent/shared.ts";
import { chatContextInspectEnabled } from "@lifediary/agent/context-inspect.ts";
import { createPartnerSideSession } from "@lifediary/agent/partner-runtime-run-partner-turn.ts";
import {
	modelToolCatalog,
	partnerToolsEnabled,
	partnerToolsView,
	promotedConflictError,
	sanitizeDisabledTools,
	sanitizePromotedTools,
	toolDependencyError,
} from "@lifediary/agent/partner-tools.ts";

/**
 * 执事管理接口（2026-11-05 批次B B2）。
 *
 * 档案的改（改名 / 暂停 / SOUL / 模型链）是**用户操作**，身份的编辑权在人手里。
 * 执事的建 / 停（批次D D3）另有模型侧入口 `partner_manage`，
 * 但核心逻辑与这里的端点共用 partner-manage.ts，本模块只做 HTTP 形状映射。
 * `COMPANIONS_ENABLED=false` 时本模块一个路由都不挂：404 语义 = 未启用
 * （鉴权失败才是 403 空体；业务拒绝才 400 带说明）。
 */

/** 档案名上限：建（POST）与改（PATCH）同一口径。 */
const PARTNER_NAME_LIMIT = 40;
/** 当前目标上限（2026-11-08 刀二 E4）：不版本化、现取现用，仍给个护栏防无界正文。 */
const PARTNER_GOAL_LIMIT = 1000;
/** 口头禅上限（2026-11-12 手机对话身份方案 §四）：按 Unicode code point 计，trim 后判。 */
const PARTNER_TAGLINE_LIMIT = 40;

/**
 * `tagline` 槽位校验（POST 建档与 PATCH 共用，口径必须一致）：
 * 省略 = 不改（undefined）；`null` / 空串（含全空白）= 清除（null）；
 * 字符串 = trim 后设置，按 Unicode code point ≤40 字（不是 UTF-16 `length`）。
 * 非法返回中文说明，调用方统一映射 400。
 */
function parseTagline(
	value: unknown,
): { ok: true; value: string | null | undefined } | { ok: false; message: string } {
	if (value === undefined) return { ok: true, value: undefined };
	if (value === null) return { ok: true, value: null };
	if (typeof value !== "string") return { ok: false, message: "tagline 必须是字符串或 null" };
	const trimmed = value.trim();
	if ([...trimmed].length > PARTNER_TAGLINE_LIMIT) {
		return { ok: false, message: `tagline 不超过 ${PARTNER_TAGLINE_LIMIT} 字` };
	}
	return { ok: true, value: trimmed || null };
}

/** 技能名白名单（与 skills-api.ts / partner_skill_write 同一条正则）。 */
const PARTNER_SKILL_NAME = /^[a-z0-9][a-z0-9-_]{0,63}$/;

/** 分支来源（ChatOrigins.byExternal 的值）；给选择器展示用，不派生 branchFrom（那要算回合，列表不付）。 */
interface SessionOriginView {
	source: string;
	sourceTitle?: string;
	at: number;
	atMessageId?: string;
}

/** 读不到（未配模型 / 存储抖动）就按"没有分支"处理：列表照常出，缩进退化成平铺。 */
async function readChatOriginsSafe(): Promise<Record<string, SessionOriginView>> {
	try {
		const snapshot = await (await getHarness()).snapshot(ChatOrigins, CTX);
		return snapshot?.byExternal ?? {};
	} catch {
		return {};
	}
}

/**
 * 沿 ChatOrigins 往下收集分支后代（2026-11-18）：side 列表原本只认链接表，
 * 万一某条老分支没有 side 链接，它会出现在画板里、却不出现在选择器里——删除时
 * 又会以"有子分支"挡住母会话，变成隐形死结。这里把可达的后代一并带上。
 */
function originDescendants(
	roots: readonly string[],
	origins: Record<string, SessionOriginView>,
): string[] {
	const known = new Set(roots);
	const extra: string[] = [];
	let frontier = [...roots];
	while (frontier.length > 0) {
		const next: string[] = [];
		for (const id of frontier) {
			for (const [childId, origin] of Object.entries(origins)) {
				if (origin.source !== id || known.has(childId)) continue;
				known.add(childId);
				extra.push(childId);
				next.push(childId);
			}
		}
		frontier = next;
	}
	return extra;
}

/**
 * 新建总管会话的分支来源（2026-12-01）。
 *
 * 主对话 = 会话清单里第一条没有 `origin` 的 chief 会话（与 GET /partners/chief/sessions 同一口径）。
 * 不记来源时，新建的会话一旦有了消息，就会以「最新且无来源」的身份被认成主对话——
 * 用户点一次「新建会话」就把主对话换掉了（2026-12-01 真机验收抓到，需求方：
 * 「主会话咋还能变呢」）。这里在新建那一刻把来源钉成当前主对话，新会话永久是副的。
 * 失败只告警、不让新建失败：退化成旧行为，GET 仍能工作。
 */
async function recordNewChiefSessionOrigin(chat: ResolvedChat): Promise<void> {
	try {
		const origins = await readChatOriginsSafe();
		const main = (await listChats(200, true))
			.filter((item) => item.chatKind === "chief" && !item.conversationId.startsWith("partner-"))
			.filter((item) => item.turns > 0 || Boolean(item.title))
			.sort((a, b) => b.lastAt - a.lastAt)
			.find((item) => item.conversationId !== chat.externalId && !origins[item.conversationId]);
		if (!main) return;
		await chat.conversation.commit(async (tx) => {
			const doc = await tx.doc(ChatOrigins);
			doc.byExternal[chat.externalId] = { source: main.conversationId, at: Date.now() };
		}, CTX);
	} catch (error) {
		console.warn(
			`[sessions] 新建总管会话记来源失败: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

/**
 * 选择器会话补派生字段：
 * - `origin`（2026-11-18）：分支副本的来源，前端据此缩进挂在母会话下面；
 * - `deletable`（2026-11-18，2026-12-08 扩充总管副会话）：这里能不能走 `/delete` 永久删除
 *   （执事 side / 总管带来源的副本，且没有**未归档**子分支）。2026-12-08 起总管列表在
 *   `CHIEF_SIDE_DELETE` 开启时，非主会话一律标 true（旧数据没有来源也能清掉）；
 *   关掉该开关时总管行全部 false（选择器不出现删除按钮）。主对话恒 false。
 * - `archivable`（2026-11-30）：这里能不能移除（归档）——除主对话外全部可归档。
 *   主对话 = 执事 canonical / 总管第一条没有 `origin` 的会话；没有主对话时全部可归档。
 */
function decorateSessionBranchInfo<T extends { conversationId: string; role: string }>(
	sessions: readonly T[],
	origins: Record<string, SessionOriginView>,
	archived: readonly string[] = [],
	mainId?: string,
	options: { chiefSideDelete?: boolean } = {},
): Array<T & { origin?: SessionOriginView; deletable: boolean; archivable: boolean }> {
	const archivedSet = new Set(archived);
	const childCount = new Map<string, number>();
	for (const [childId, origin] of Object.entries(origins)) {
		// 已归档的子分支不挡删除：它已经从选择器消失，留着只会在恢复后变成一条独立副会话。
		if (archivedSet.has(childId)) continue;
		childCount.set(origin.source, (childCount.get(origin.source) ?? 0) + 1);
	}
	return sessions.map((session) => {
		const origin = origins[session.conversationId];
		const hasBranches = childCount.has(session.conversationId);
		// 分支会话管理开关 2026-11-21 退役：缩进与删除标记恒生效。
		// 2026-12-08：总管列表的 deletable 完全由 CHIEF_SIDE_DELETE 决定——开时非主会话 true，
		// 主对话 / 有子分支 / 关开关一律 false（关 = 选择器不出现删除按钮）。
		// 执事/其他角色维持既有语义：side 或带 origin 且无子分支。
		const deletable =
			session.role === "chief"
				? Boolean(options.chiefSideDelete) &&
					session.conversationId !== mainId &&
					!hasBranches
				: session.role !== "canonical" &&
					(session.role === "side" || Boolean(origin)) &&
					!hasBranches;
		const archivable = sessionArchivable(session, mainId);
		return {
			...session,
			...(origin ? { origin } : {}),
			deletable,
			archivable,
		};
	});
}

export function mountCompanions(app: Hono): void {
	if (!COMPANIONS_ENABLED) return;
	const store = () => partnersStore();

	// 建执事：只必填 name。带 domain = 建执事（批次D D2），不带 = 普通执事（行为不变）。
	// soul（E2 #0）：可选一句话身份，建档成功后落一次自定义版本；纯增量，老客户端不带即用原行为。
	app.post("/api/v1/partners", async (c) => {
		const body = (await c.req.json().catch(() => null)) as
			| { name?: string; domain?: string; soul?: string; tagline?: unknown }
			| null;
		const name = body?.name?.trim() ?? "";
		if (!name || name.length > PARTNER_NAME_LIMIT) {
			return c.json(
				{ error: "bad_request", message: `name 必填且不超过 ${PARTNER_NAME_LIMIT} 字` },
				400,
			);
		}
		const soul = typeof body?.soul === "string" ? body.soul : "";
		// 400 校验照 PATCH 的槽位上限（64KB）：在建档之前拦，避免不合格的 soul 留下半建的档案。
		if (soul && Buffer.byteLength(soul, "utf8") > PARTNER_SLOT_LIMIT) {
			return c.json(
				{ error: "bad_request", message: `内容超过 ${PARTNER_SLOT_LIMIT} 字节上限（槽位护栏）` },
				400,
			);
		}
		// 口头禅（2026-11-12 手机对话身份方案 §四）：与 PATCH 同一份校验；
		// 非法在建档之前拦，不留半建的档案（建完再 PATCH 会让新建时填的口头禅丢失）。
		const taglineParsed = parseTagline(body?.tagline);
		if (!taglineParsed.ok) {
			return c.json({ error: "bad_request", message: taglineParsed.message }, 400);
		}
		const tagline = taglineParsed.value;
		const domain = body?.domain?.trim() ?? "";
		// 2026-11-07：domain 是**可选标签**。不带 domain 也要能建"可派活的执事"，
		// 不再退化成"普通执事、不参与派单"——这是用户明确反馈的坑：
		// 他建了执事却不知道领域填什么、填完也没有任何可见作用。
		// 折中：仍然走 createMinisterPartner（同一份校验与播种），只是不建分管目录。
		const result = createMinisterPartner({ name, ...(domain ? { domain } : {}) });
		if (!result.ok) {
			return c.json({ error: "bad_request", message: result.error }, 400);
		}
		let partner: PartnerRow = result.value;
		// 带 soul 时直接覆盖播种正文（把 E1 前端「建完补 PATCH」的两段式收敛成一段）；
		// bumpSoul 自带同一份上限校验，这里再兜住其它写盘错误，400 口径与 PATCH 一致。
		if (soul.trim()) {
			try {
				store().bumpSoul(partner.id, soul);
			} catch (error) {
				const detail = error instanceof Error ? error.message : String(error);
				return c.json({ error: "bad_request", message: detail }, 400);
			}
		}
		// 口头禅：新建行本就是 null；只有给了非空字符串才补一条 UPDATE，不碰身份版本。
		if (tagline) {
			partner = store().setTagline(partner.id, tagline) ?? partner;
		}
		return c.json({ ok: true, partner: projection(partner) }, 201);
	});

	app.get("/api/v1/partners", (c) => {
		return c.json({ ok: true, partners: store().list().map(projection) });
	});

	/**
	 * 员工档案 · 技能清单（2026-11-09）：**只读**，不写状态、不进闸门。
	 * 数据来自执事家目录 skills/ 的 *.md：name = 文件名去扩展、summary = 第一行
	 * （技能手册既有口径：第 1 行 = 索引用摘要）、updatedAt = 文件 mtime。
	 * 目录不存在 / 为空 / 单个文件读不了都按「没有技能」处理，不让整页 500。
	 * 放在 `/:id` 之前注册：更具体的路径先命中，不依赖路由匹配顺序的巧合。
	 */
	app.get("/api/v1/partners/:id/skills", (c) => {
		const id = c.req.param("id");
		if (!store().get(id)) return c.json({ ok: false, error: "not_found" }, 404);
		const dir = store().skillsDirOf(id);
		const skills: { name: string; summary: string; updatedAt: string }[] = [];
		try {
			for (const entry of readdirSync(dir, { withFileTypes: true })) {
				// 只认普通文件：符号链接 isFile() 为 false，顺带不把家目录外的文件端出去
				if (!entry.isFile() || extname(entry.name).toLowerCase() !== ".md") continue;
				const path = join(dir, entry.name);
				try {
					const firstLine = readFileSync(path, "utf8").split(/\r?\n/, 1)[0]?.trim() ?? "";
					skills.push({
						name: entry.name.replace(/\.md$/i, ""),
						summary: firstLine,
						updatedAt: statSync(path).mtime.toISOString(),
					});
				} catch {
					// 单个文件读不了不该让整页列表 500（同 skills-api.ts 口径）
				}
			}
		} catch {
			// 目录不存在 / 读不到 = 空列表
		}
		skills.sort((a, b) => a.name.localeCompare(b.name));
		return c.json({ ok: true, skills });
	});

	/**
	 * 个人技能可见性（2026-11-15）：全局没开的技能，可以只给某个执事开/关。
	 * - 全局开 → 409 锁死（所有人都有，个人页不能关）；
	 * - 只写 `.data/skills-state.json` 的 partners 覆盖层，不改技能文件；
	 * - 技能不存在 → 404，防止状态里堆无效名字。
	 * 放在 `/:id` 之前注册：更具体的路径先命中。
	 */
	app.put("/api/v1/partners/:id/skills/:name/enabled", async (c) => {
		const id = c.req.param("id");
		if (!store().get(id)) return c.json({ ok: false, error: "not_found" }, 404);
		const name = c.req.param("name");
		if (!PARTNER_SKILL_NAME.test(name)) {
			return c.json({ ok: false, error: "bad_request", message: "技能名不合法" }, 400);
		}
		const body = (await c.req.json().catch(() => null)) as { enabled?: unknown } | null;
		if (typeof body?.enabled !== "boolean") {
			return c.json({ ok: false, error: "bad_request", message: "enabled 必须是布尔值" }, 400);
		}
		const state = getSkillState();
		if (!skillStateEnabled()) {
			return c.json(
				{
					ok: false,
					error: "locked",
					message: "技能过滤已关闭，所有人都有；个人不能开关",
				},
				409,
			);
		}
		if (state.isEnabled(name)) {
			return c.json(
				{
					ok: false,
					error: "locked",
					message: "全局已开启，所有人都有；个人不能关",
				},
				409,
			);
		}
		const exists = resolveSkillsDir().dirs.some((source) => findSkillInDir(source.dir, name));
		if (!exists) return c.json({ ok: false, error: "not_found" }, 404);
		state.setEnabledFor(id, name, body.enabled);
		return c.json({ ok: true, partnerId: id, name, enabled: body.enabled });
	});

	/**
	 * 人设页工具勾选 · 读目录（2026-11-16 工具裁剪 B）：当前可见性 + 固定分组 + 一行摘要。
	 * 只读：getHarness() 确保真实 extension 已装（lifediaryExt 由它赋值），没装好 → 503。
	 * PARTNER_TOOLS_ENABLED=false → 200 空形状（页面据此隐藏整段），不是 404 / 503。
	 * 放在 `/:id` 之前注册：更具体的路径先命中。
	 */
	app.get("/api/v1/partners/:id/tools", async (c) => {
		const partner = store().get(c.req.param("id"));
		if (!partner) return c.json({ ok: false, error: "not_found" }, 404);
		c.header("cache-control", "no-store");
		if (!partnerToolsEnabled()) {
			return c.json({ ok: true, enabled: false, disabled: [], promoted: [], groups: [], tools: [] });
		}
		try {
			await getHarness();
		} catch {
			return c.json({ error: "tools_unavailable" }, 503);
		}
		return c.json({ ok: true, ...partnerToolsView(partner) });
	});

	/**
	 * 人设页工具勾选 · 写（2026-11-16 工具裁剪 B；2026-11-17 扩常驻名单）：
	 * body `{disabled: string[], promoted?: string[]}`。
	 *   - `disabled` = 被取消的工具名（必填，空数组 = 全开 = 恢复默认）；
	 *   - `promoted` = 被提升成常驻的**按需**工具名（可选；**不带这个字段 = 不改原名单**，
	 *     旧客户端保存勾选时不会顺手清掉提升）。带 = 全量替换，空数组 = 全部收回按需。
	 * 校验：sanitizeDisabledTools / sanitizePromotedTools（未知名 400、非按需工具 400、去重、≤64）；
	 * 取消与提升冲突 → 400；依赖收口见 toolDependencyError。
	 * 只写 partners 的 disabled_tools / promoted_tools 两列 + updated_at，**不 bump 身份版本、
	 * 不重启会话、不影响正在跑的这一轮（下一轮生效）**；成功返回**同 GET 的形状**供前端回填。
	 * 放在 `/:id` 之前注册。
	 */
	app.put("/api/v1/partners/:id/tools", async (c) => {
		const partner = store().get(c.req.param("id"));
		if (!partner) return c.json({ ok: false, error: "not_found" }, 404);
		if (!partnerToolsEnabled()) {
			return c.json(
				{ error: "bad_request", message: "工具选择未启用（PARTNER_TOOLS_ENABLED=false）" },
				400,
			);
		}
		try {
			await getHarness();
		} catch {
			return c.json({ error: "tools_unavailable" }, 503);
		}
		const body = (await c.req.json().catch(() => null)) as
			| { disabled?: unknown; promoted?: unknown }
			| null;
		const catalog = modelToolCatalog();
		const known = new Set(catalog.map((tool) => tool.name));
		const deferred = new Set(catalog.filter((tool) => tool.deferred === true).map((tool) => tool.name));
		const result = sanitizeDisabledTools(body?.disabled, known);
		if (!result.ok) {
			return c.json(
				{ error: "bad_request", message: result.message, ...(result.unknown ? { unknown: result.unknown } : {}) },
				400,
			);
		}
		// 不带 promoted 字段 = 不改原名单（旧客户端 / 只改勾选的场景）。
		const hasPromoted = body !== null && Object.prototype.hasOwnProperty.call(body, "promoted");
		let promoted: string[] | null = null;
		if (hasPromoted) {
			const promotedResult = sanitizePromotedTools(body?.promoted, deferred, known);
			if (!promotedResult.ok) {
				return c.json(
					{
						error: "bad_request",
						message: promotedResult.message,
						...(promotedResult.unknown ? { unknown: promotedResult.unknown } : {}),
					},
					400,
				);
			}
			promoted = promotedResult.promoted;
			const conflict = promotedConflictError(promoted, result.disabled);
			if (conflict) return c.json({ error: "bad_request", message: conflict }, 400);
		}
		// delegate 的描述依赖 skill 读派活手册：只关 skill 不关 delegate 会留下一个坏组合。
		const dependency = toolDependencyError(result.disabled, known);
		if (dependency) {
			return c.json({ error: "bad_request", message: dependency }, 400);
		}
		let updated = store().setDisabledTools(partner.id, result.disabled);
		if (promoted !== null) updated = store().setPromotedTools(partner.id, promoted);
		if (!updated) return c.json({ ok: false, error: "not_found" }, 404);
		return c.json({ ok: true, ...partnerToolsView(updated) });
	});

	/**
	 * 团队包导出 / 导入（2026-11-10 批 25 §二）。
	 *
	 * 都是**只搬运内容、不迁移运行态**：导出是只读的，导入落成 paused（见 partner-bundle.ts
	 * 的 SAFE_ARRIVAL）。`PARTNER_BUNDLE=false` → 两个端点 404（能力未启用，不是业务拒绝）。
	 * 导入放在 `/:id` 之前注册：路径段不同本不冲突，放前面只是让"包"的入口一眼可见。
	 */
	app.get("/api/v1/partners/:id/bundle", (c) => {
		if (!partnerBundleEnabled()) return c.json({ ok: false, error: "not_found" }, 404);
		const bundle = exportPartnerBundle(c.req.param("id"));
		if (!bundle) return c.json({ ok: false, error: "not_found" }, 404);
		// RFC 5987：中文文件名走 filename*，filename 留 ASCII 兜底。
		const ascii = bundle.filename.replace(/[^\x20-\x7e]/g, "_").replace(/"/g, "");
		c.header("Content-Type", "application/json; charset=utf-8");
		c.header(
			"Content-Disposition",
			`attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(bundle.filename)}`,
		);
		return c.body(bundle.content, 200);
	});

	app.post("/api/v1/partners/import-bundle", async (c) => {
		if (!partnerBundleEnabled()) return c.json({ ok: false, error: "not_found" }, 404);
		const body = await c.req.json().catch(() => null);
		const result = importPartnerBundle(body);
		if (!result.ok) {
			// 重名 / 包不合法都是 400 带说明；不覆盖现有执事（团队包不是恢复备份）。
			return c.json({ error: "bad_request", code: result.code, message: result.message }, 400);
		}
		return c.json(
			{
				ok: true,
				partner: projection(result.partner),
				imported: result.imported,
				safety: result.safety,
				warnings: result.warnings,
			},
			201,
		);
	});

	app.get("/api/v1/partners/:id", (c) => {
		const partner = store().get(c.req.param("id"));
		if (!partner) return c.json({ ok: false, error: "not_found" }, 404);
		return c.json({
			ok: true,
			partner: projection(partner),
			// SOUL 当前值（磁盘）与保存计数一起给：界面编辑 SOUL 改的是磁盘，生效在下一轮。
			// 2026-11-15 快照退役：soulVersion 只是保存计数 + 下一轮生效记账，不再对应存档。
			soul: store().readSoulFromHome(partner.id) ?? "",
			soulVersion: partner.currentVersion,
			// 岗位契约（2026-11-08 员工人格化刀一 E1）：纯增量字段，关掉开关时两列都不出现；
			// **列表端点形状不变**（手机端只读列表，不需要正文）。
			...(partnerContractEnabled()
				? {
						contract: store().readContractFromHome(partner.id) ?? "",
						contractVersion: partner.currentVersion,
					}
				: {}),
			// 模型候选链（B4）：只含 keyEnv 名，绝不回显任何密钥值
			modelChain: store().getModelChain(partner.id),
			// 当前目标（2026-11-08 刀二 E4）：纯增量、不版本化、现取现用。
			// **列表端点形状不变**（手机端只读列表，字段经 shared 暴露在刀三）。
			currentGoal: partner.currentGoal,
			// 目标状态（2026-11-25 目标模式）：开关关时整个字段不出现；有文本没推过 = null。列表端点不带。
			...(goalModeEnabled() ? { goal: goalView(store().goals.get(partner.id), partner.id) } : {}),
		});
	});

	/**
	 * 岗位契约编辑（2026-11-08 员工人格化刀一 E1）。
	 *
	 * 形态照 SOUL 的编辑口径（磁盘当前值 + 新版本快照，**下一轮生效**），但独立成一个端点：
	 * 调岗与改人格是两件事，放同一个 PATCH 里会让"我只想改职责"顺手带上人格 diff。
	 * 契约与 SOUL 共用版本号（一个身份版本 = 当时的 SOUL + CONTRACT 对）。
	 *
	 * `PARTNER_CONTRACT=false` → 400 带说明（不是 404：端点还在，只是功能关着，
	 * 与"执事能力整体未启用"的 404 语义区分开）。
	 */
	app.put("/api/v1/partners/:id/contract", async (c) => {
		if (!partnerContractEnabled()) {
			return c.json(
				{
					error: "bad_request",
					message: "岗位契约未启用（PARTNER_CONTRACT=false）",
				},
				400,
			);
		}
		const body = (await c.req.json().catch(() => null)) as { contract?: unknown } | null;
		if (typeof body?.contract !== "string") {
			return c.json({ error: "bad_request", message: "contract 必须是字符串" }, 400);
		}
		// 与 SOUL 同一个槽位护栏：在写盘之前拦，避免半写状态。
		if (Buffer.byteLength(body.contract, "utf8") > PARTNER_SLOT_LIMIT) {
			return c.json(
				{ error: "bad_request", message: `内容超过 ${PARTNER_SLOT_LIMIT} 字节上限（槽位护栏）` },
				400,
			);
		}
		const id = c.req.param("id");
		if (!store().get(id)) return c.json({ ok: false, error: "not_found" }, 404);
		try {
			const contractVersion = store().bumpContract(id, body.contract);
			return c.json({
				ok: true,
				contract: store().readContractFromHome(id) ?? body.contract,
				contractVersion,
			});
		} catch (error) {
			const detail = error instanceof Error ? error.message : String(error);
			return c.json({ error: "bad_request", message: detail }, 400);
		}
	});

	/**
	 * 执事纪律覆盖（2026-11-16）：每执事 `DISCIPLINE.md`，人写、下一轮生效。
	 * 可改的是行为纪律（验证 / 裁决 / 干活安静 / 答案接地 / 产物交接 / 汇报卡 / 提问）；
	 * 主人数据红线始终由宿主注入，不在可覆盖清单里。模型工具没有写这个文件的通道。
	 */
	app.get("/api/v1/partners/:id/discipline", (c) => {
		if (!partnerDisciplineEditEnabled()) {
			return c.json(
				{ error: "bad_request", message: "纪律覆盖未启用（PARTNER_DISCIPLINE_EDIT=false）" },
				400,
			);
		}
		const id = c.req.param("id");
		if (!store().get(id)) return c.json({ ok: false, error: "not_found" }, 404);
		return c.json({
			ok: true,
			editable: true,
			defaultDiscipline: buildPartnerDisciplineDefault(id),
			override: store().readDisciplineFromHome(id) ?? null,
			redLine: buildPartnerDisciplineRedLine(),
		});
	});

	app.put("/api/v1/partners/:id/discipline", async (c) => {
		if (!partnerDisciplineEditEnabled()) {
			return c.json(
				{ error: "bad_request", message: "纪律覆盖未启用（PARTNER_DISCIPLINE_EDIT=false）" },
				400,
			);
		}
		const body = (await c.req.json().catch(() => null)) as { discipline?: unknown } | null;
		if (typeof body?.discipline !== "string") {
			return c.json({ error: "bad_request", message: "discipline 必须是字符串" }, 400);
		}
		if (Buffer.byteLength(body.discipline, "utf8") > PARTNER_SLOT_LIMIT) {
			return c.json(
				{ error: "bad_request", message: `内容超过 ${PARTNER_SLOT_LIMIT} 字节上限（槽位护栏）` },
				400,
			);
		}
		const id = c.req.param("id");
		if (!store().get(id)) return c.json({ ok: false, error: "not_found" }, 404);
		// 清空 textarea = 恢复宿主默认，与 DELETE 同义；不能因为“没有二级标题”被拒。
		if (!body.discipline.trim()) {
			try {
				store().writeDisciplineToHome(id, "");
				return c.json({
					ok: true,
					override: null,
					defaultDiscipline: buildPartnerDisciplineDefault(id),
					discipline: buildPartnerDisciplineSection(id),
				});
			} catch (error) {
				const detail = error instanceof Error ? error.message : String(error);
				return c.json({ error: "bad_request", message: detail }, 400);
			}
		}
		const invalid = validateDisciplineSource(body.discipline);
		if (invalid) return c.json({ error: "bad_request", message: invalid }, 400);
		try {
			store().writeDisciplineToHome(id, body.discipline);
			return c.json({
				ok: true,
				override: store().readDisciplineFromHome(id),
				defaultDiscipline: buildPartnerDisciplineDefault(id),
				discipline: buildPartnerDisciplineSection(id),
			});
		} catch (error) {
			const detail = error instanceof Error ? error.message : String(error);
			return c.json({ error: "bad_request", message: detail }, 400);
		}
	});

	app.delete("/api/v1/partners/:id/discipline", (c) => {
		if (!partnerDisciplineEditEnabled()) {
			return c.json(
				{ error: "bad_request", message: "纪律覆盖未启用（PARTNER_DISCIPLINE_EDIT=false）" },
				400,
			);
		}
		const id = c.req.param("id");
		if (!store().get(id)) return c.json({ ok: false, error: "not_found" }, 404);
		try {
			store().writeDisciplineToHome(id, "");
			return c.json({
				ok: true,
				override: null,
				defaultDiscipline: buildPartnerDisciplineDefault(id),
				discipline: buildPartnerDisciplineSection(id),
			});
		} catch (error) {
			const detail = error instanceof Error ? error.message : String(error);
			return c.json({ error: "bad_request", message: detail }, 400);
		}
	});

	/**
	 * 员工人格模块（2026-11-14 方案 §四，批1）：读预设 + 有效开关 + 三份静态内容 + 字段上限。
	 *
	 * `modules` 永远是**完整有效表**（预设默认 + 行上显式值），前端不用自己算默认。
	 * `enabled=false`（`PARTNER_PERSONA_MODULES=false`）时模块字段回默认值（work 预设），
	 * 静态模块也不注入——前端见这一位就整块隐藏（方案 §八）。
	 * 鉴权同本节其它端点（失败 403 空体）；不存在 → 404。
	 */
	app.get("/api/v1/partners/:id/persona", (c) => {
		const partner = store().get(c.req.param("id"));
		if (!partner) return c.json({ ok: false, error: "not_found" }, 404);
		return c.json(personaView(partner));
	});

	/**
	 * 写人格模块：body 形状同 GET（`{preset?, modules?, contents?}`），**按模块部分更新**。
	 *
	 * - 只给 `preset` → 开关重置成该预设的默认表（换预设 = 一键填开关）；
	 * - 给了 `modules` → 在当前有效表上逐键覆盖；同时给 `preset` 时先铺预设默认再覆盖；
	 * - `contents.style/values/scenario` 按**字段**合并（省略字段不动，空串 = 清空该字段）。
	 *
	 * 全部过 shared 的 zod（字段上限都在那）；任何一项不合法 → 400 且一个字节都不写。
	 * `PARTNER_PERSONA_MODULES=false` → 400 带说明（端点还在，功能关着，同 `PARTNER_CONTRACT`）。
	 * **不版本化**：人格模块不是身份，不动 SOUL / 契约、不推身份计数
	 * （有自己的内容签名记账，见 personaRefreshNeeded）。
	 */
	app.put("/api/v1/partners/:id/persona", async (c) => {
		if (!personaModulesEnabled()) {
			return c.json(
				{ error: "bad_request", message: "人格模块未启用（PARTNER_PERSONA_MODULES=false）" },
				400,
			);
		}
		const id = c.req.param("id");
		const partner = store().get(id);
		if (!partner) return c.json({ ok: false, error: "not_found" }, 404);
		const body = await c.req.json().catch(() => null);
		const parsed = PartnerPersonaPatchSchema.safeParse(body);
		if (!parsed.success) {
			return c.json(
				{
					error: "bad_request",
					message: parsed.error.issues[0]?.message ?? "人格模块内容不合法",
				},
				400,
			);
		}
		const patch = parsed.data;

		// 人设库（2026-11-15 批3）：一次只做一个动作，且**不与其它人格字段混批**。
		// 混批会让"保存快照"拍到半新半旧的状态，也会让动作失败时留下已写入的 preset / contents。
		// UI 也是分开提交的；这里把顺序问题在入口上消掉。
		if (patch.profiles) {
			if (
				patch.preset !== undefined ||
				patch.modules ||
				patch.switches ||
				patch.contents ||
				patch.living
			) {
				return c.json(
					{
						error: "bad_request",
						message: "人设库动作请单独提交（不要和其它人格修改混在一起）",
					},
					400,
				);
			}
			const action = patch.profiles;
			const result = action.save
				? saveProfile(id, action.save.name, store())
				: action.apply
					? applyProfile(id, action.apply.id, store())
					: removeProfile(id, action.remove?.id ?? "", store());
			if (!result.ok) {
				return c.json({ error: "bad_request", message: result.message }, 400);
			}
			return c.json(personaView(store().get(id) ?? partner));
		}

		let modules: Record<PartnerPersonaModule, boolean> = effectivePersonaModules(partner);
		if (patch.modules || (patch.preset && patch.preset !== partner.personaPreset)) {
			// 换预设（不给模块）= 直接铺默认表；给了模块 = 在默认表（换预设时）或当前表上逐键覆盖。
			const base =
				patch.preset && patch.preset !== partner.personaPreset
					? defaultPersonaModules(patch.preset)
					: modules;
			modules = { ...base, ...(patch.modules ?? {}) };
		}
		// 预设名由最终开关表推导（2026-11-15 人设页打磨）：与某张预设表一致就标该预设，
		// 否则「自定义」。请求里显式给的 preset 只决定"铺哪张默认表"，名字以推导为准——
		// 预设名从此是开关表的真话（改一个开关自动跳自定义，改回来自动跳回预设）。
		const preset = derivePresetFromModules(modules);
		const switches = { ...partner.personaSwitches, ...(patch.switches ?? {}) };

		// 先落静态内容（每个文件独立原子写），再落活状态，最后落库：
		// 写盘失败时预设置不动，不留"开关变了内容没变"。
		try {
			if (patch.contents) writePersonaContents(store(), id, patch.contents);
		} catch (error) {
			const detail = error instanceof Error ? error.message : String(error);
			return c.json({ error: "bad_request", message: detail }, 400);
		}
		// 活状态手改（2026-11-15 批2）：走 partner-living 的同一条路径，写前已过 shared 的 zod。
		if (patch.living) {
			const applied = applyLivingPatch(id, patch.living, store());
			if (!applied.ok) {
				return c.json({ error: "bad_request", message: applied.message }, 400);
			}
		}
		// 先落请求里的 preset / modules / switches。人设库动作已在上面单独处理并提前返回。
		const updated = store().setPersona(id, { preset, modules, switches }) ?? partner;
		return c.json(personaView(updated));
	});

	app.patch("/api/v1/partners/:id", async (c) => {
		const id = c.req.param("id");
		const body = (await c.req.json().catch(() => null)) as
			| {
					name?: unknown;
					status?: unknown;
					soul?: unknown;
					modelChain?: unknown;
					domain?: unknown;
					avatar?: unknown;
					dispatchAuthority?: unknown;
				tool_projection?: unknown;
					currentGoal?: unknown;
					tagline?: unknown;
					projectIds?: unknown;
			  }
			| null;
		const partner = store().get(id);
		if (!partner) return c.json({ ok: false, error: "not_found" }, 404);

		// ── 先校验整个 PATCH 对象；任何一项不合法都在写入之前返回 400 ──
		// 头像（2026-11-06 侧栏调整 B1）：语义 = 字段省略不改 / null 清除 / 字符串设置。
		// shared 只验 PNG 结构、块边界与 CRC；CRC 正确但 deflate 流坏掉的图交给下面的 zlib 复核。
		let avatar: string | null | undefined;
		if (body?.avatar !== undefined) {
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
				const problem = avatarPngDataProblem(avatar);
				if (problem) return c.json({ error: "bad_request", message: problem }, 400);
			}
		}
		// domain 现在是**可选标签**（2026-11-07），建后可改：
		// 它不再承载派活路由（路由按执事 id / 会话链接），所以改名不会让旧单找不到负责人。
		// 只做形状校验：小写 ASCII，与创建时同一套规则；空串 = 清掉标签。
		if (body?.domain !== undefined) {
			const next = typeof body.domain === "string" ? body.domain.trim() : null;
			if (next === null) {
				return c.json({ error: "bad_request", message: "domain 必须是字符串" }, 400);
			}
			if (next && !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(next)) {
				return c.json(
					{
						error: "bad_request",
						message: "domain 必须是小写 ASCII（小写字母、数字、连字符，不能以连字符开头或结尾）",
					},
					400,
				);
			}
			const occupied = next ? store().partnerIdByDomain(next) : null;
			if (occupied && occupied !== id) {
				return c.json({ error: "bad_request", message: `domain「${next}」已被其他执事占用` }, 400);
			}
			if (!store().setDomain(id, next || null)) {
				return c.json({ error: "not_found" }, 404);
			}
		}
		// name：省略 / 全空白 = 不改（既有语义）；类型不对或超长 400——别让 update() 里的 trim 抛 500。
		if (body?.name !== undefined) {
			if (typeof body.name !== "string") {
				return c.json({ error: "bad_request", message: "name 必须是字符串" }, 400);
			}
			const name = body.name.trim();
			if (name && name.length > PARTNER_NAME_LIMIT) {
				return c.json(
					{ error: "bad_request", message: `name 不超过 ${PARTNER_NAME_LIMIT} 字` },
					400,
				);
			}
		}
		// status：原枚举校验，保持「省略 = 不改」。
		if (
			body?.status !== undefined &&
			(typeof body.status !== "string" ||
				!["active", "paused", "archived"].includes(body.status))
		) {
			return c.json(
				{ error: "bad_request", message: "status 只能是 active / paused / archived" },
				400,
			);
		}
		// soul：省略 / 空串 = 不改（既有语义）；先按 64KB 槽位上限拦下，避免写完头像/名字后 bumpSoul 才拒绝。
		if (body?.soul !== undefined) {
			if (typeof body.soul !== "string") {
				return c.json({ error: "bad_request", message: "soul 必须是字符串" }, 400);
			}
			if (body.soul.trim() && Buffer.byteLength(body.soul, "utf8") > PARTNER_SLOT_LIMIT) {
				return c.json(
					{ error: "bad_request", message: `内容超过 ${PARTNER_SLOT_LIMIT} 字节上限（槽位护栏）` },
					400,
				);
			}
		}
		// modelChain：省略 = 不改；非法链项在写入之前拒绝（原实现排在所有写入之后）。
		if (body?.modelChain !== undefined) {
			const invalid = validateModelChain(body.modelChain);
			if (invalid) return c.json({ error: "bad_request", message: invalid }, 400);
		}
		// 派发权（2026-11-06 执事派发权开关）：省略 = 不改；类型在写入前拦，避免部分写入。
		if (body?.dispatchAuthority !== undefined && typeof body.dispatchAuthority !== "boolean") {
			return c.json({ error: "bad_request", message: "dispatchAuthority 必须是布尔值" }, 400);
		}
		// 工具结果投影三态（2026-11-13 工具层结果契约化 §5.2）：省略 = 不改；null = 恢复跟随默认；
		// 1 = 强制开；0 = 强制关。只收这三个值，不认字符串/布尔——避免「false」这种假值把三态搞乱。
		if (
			body?.tool_projection !== undefined &&
			body.tool_projection !== null &&
			body.tool_projection !== 0 &&
			body.tool_projection !== 1
		) {
			return c.json({ error: "bad_request", message: "tool_projection 必须是 0、1 或 null" }, 400);
		}
		// 当前目标（2026-11-08 刀二 E4）：省略 = 不改；null / 空串（含全空白）= 清除；
		// 字符串 = 设置（trim 后存）。不版本化——目标不是身份，不 bump 版本、不动 SOUL / 契约。
		let currentGoal: string | null | undefined;
		if (body?.currentGoal !== undefined) {
			if (body.currentGoal === null) {
				currentGoal = null;
			} else if (typeof body.currentGoal === "string") {
				const trimmed = body.currentGoal.trim();
				if (trimmed.length > PARTNER_GOAL_LIMIT) {
					return c.json(
						{ error: "bad_request", message: `currentGoal 不超过 ${PARTNER_GOAL_LIMIT} 字` },
						400,
					);
				}
				currentGoal = trimmed || null;
			} else {
				return c.json({ error: "bad_request", message: "currentGoal 必须是字符串或 null" }, 400);
			}
		}
		// 口头禅（2026-11-12 手机对话身份方案 §四）：省略 = 不改；null / 空串（含全空白）= 清除；
		// 字符串 = 设置（trim 后存，按 Unicode code point ≤40 字，不用 UTF-16 length）。
		// 不版本化——口头禅不是身份，不 bump 版本、不动 SOUL / 契约。
		const taglineParsed = parseTagline(body?.tagline);
		if (!taglineParsed.ok) {
			return c.json({ error: "bad_request", message: taglineParsed.message }, 400);
		}
		const tagline = taglineParsed.value;
		// 项目记忆挂载（2026-11-15 跟人走立项、同日多挂载方案扩化）：省略 = 不改；
		// 数组 = 整体替换（去重，每个都必须命中已登记项目（含归档——记忆还在，只是项目
		// 不再活跃））；空数组 = 清空。不版本化（不是身份，同 currentGoal / tagline 口径）。
		// 校验在写前拦，防半写。
		let projectIds: string[] | undefined;
		if (body?.projectIds !== undefined) {
			if (!Array.isArray(body.projectIds) || body.projectIds.some((item) => typeof item !== "string")) {
				return c.json({ error: "bad_request", message: "projectIds 必须是字符串数组" }, 400);
			}
			const knownProjects = new Set(projectsStore().listProjects(true).map((project) => project.id));
			const unknown = body.projectIds.filter((item) => !knownProjects.has(item as string));
			if (unknown.length > 0) {
				return c.json(
					{ error: "bad_request", message: "projectIds 里有不是已登记的项目" },
					400,
				);
			}
			projectIds = [...new Set(body.projectIds as string[])];
		}

		// ── 全部合法，开始写 ──
		if (avatar !== undefined) store().setAvatar(id, avatar);
		const patch: { name?: string; status?: PartnerStatus } = {};
		if (typeof body?.name === "string") patch.name = body.name;
		if (typeof body?.status === "string") patch.status = body.status as PartnerStatus;
		const updated = store().update(id, patch);
		if (!updated) return c.json({ ok: false, error: "not_found" }, 404);
		// 派发权（2026-11-06；2026-11-15 放宽）：原先只对带 domain 的执事有意义——那时派活按
		// domain 找人。现在派活路由按执事 id / 会话链接走（2026-11-07），领域标签退役，
		// 任何执事都可接派单；minister dispatch 老链路（按 domain）不在此检查内。
		let refreshed = updated;
		if (body?.tool_projection !== undefined) {
			refreshed =
				store().setToolProjection(id, body.tool_projection as 1 | 0 | null) ?? refreshed;
		}
		if (body?.dispatchAuthority !== undefined) {
			refreshed = store().setDispatchAuthority(id, body.dispatchAuthority) ?? updated;
		}

		// SOUL 修改 = 磁盘当前值 + 新版本快照（不覆盖旧版本：演化链可追溯）
		let soulVersion: number | null = null;
		if (typeof body?.soul === "string" && body.soul.trim()) {
			try {
				soulVersion = store().bumpSoul(id, body.soul);
			} catch (error) {
				const detail = error instanceof Error ? error.message : String(error);
				return c.json({ error: "bad_request", message: detail }, 400);
			}
		}

		// 模型候选链（B4）：只存 keyEnv 名（密钥纪律），写进新版本快照
		if (body?.modelChain !== undefined) {
			soulVersion = store().setModelChain(id, body.modelChain as ModelChainItem[]);
		}

		// 当前目标（刀二 E4）：一条 UPDATE，不碰身份版本。省略就完全不写。
		if (currentGoal !== undefined) {
			refreshed = store().setCurrentGoal(id, currentGoal) ?? refreshed;
			// 目标状态行（2026-11-25 目标模式）：新设正文 = 建一行 paused/not_started 或清零连击；
			// 清除 = 状态行已在上一步同一事务里删掉。开关关 = 不建行。
			onGoalTextChanged(id, refreshed.currentGoal ?? null);
		}

		// 口头禅（2026-11-12）：一条 UPDATE，不碰身份版本。省略就完全不写。
		if (tagline !== undefined) {
			refreshed = store().setTagline(id, tagline) ?? refreshed;
		}

		// 项目记忆挂载（2026-11-15 多挂载方案）：一条 UPDATE，不碰身份版本。省略就完全不写。
		if (projectIds !== undefined) {
			refreshed = store().setProjectIds(id, projectIds) ?? refreshed;
		}

		return c.json({
			ok: true,
			partner: projection(refreshed),
			// currentGoal 纯增量回显（不进列表投影）：PATCH 后能直接读回设成什么 / 是否清除。
			currentGoal: refreshed.currentGoal,
			// 目标状态（2026-11-25 目标模式）：与详情同一个形状；开关关时整个字段不出现。
			...(goalModeEnabled() ? { goal: goalView(store().goals.get(id), id) } : {}),
			// tagline 已进 projection（列表与详情都带），这里回显一份，形状与 currentGoal 对齐。
			tagline: refreshed.tagline,
			// projectIds 同上（PARTNER_PROJECT_MEMORY 回滚开关 2026-11-21 退役，恒投影）。
			projectIds: refreshed.projectIds,
			...(soulVersion !== null ? { soulVersion } : {}),
		});
	});

	/**
	 * 目标动作（2026-11-25 目标模式，`GOAL_MODE` 默认关）：start / pause / resume / clear / reopen。
	 * 开关关 = 404（"功能不在"，与执事能力未启用同一个语义）。
	 * 业务拒绝一律 400 带说明、状态一行不动（鉴权在 /api/v1 那一层，失败 403 空体）。
	 */
	app.post("/api/v1/partners/:id/goal", async (c) => {
		if (!goalModeEnabled()) return c.json({ ok: false, error: "not_found" }, 404);
		const id = c.req.param("id");
		if (!store().get(id)) return c.json({ ok: false, error: "not_found" }, 404);
		const body = (await c.req.json().catch(() => null)) as
			| {
					action?: unknown;
					maxRounds?: unknown;
					tokenBudget?: unknown;
					checks?: unknown;
					project?: unknown;
				}
			| null;
		const action = typeof body?.action === "string" ? body.action : "";
		let checksInput: ReturnType<typeof validateExecutionChecks> | null = null;
		let projectRoot = "";
		if (
			goalExecutionChecksEnabled() &&
			body?.checks !== undefined &&
			(action === "start" || action === "resume" || action === "reopen")
		) {
			const validated = validateExecutionChecks(body.checks);
			if (!validated.ok) return c.json({ error: "bad_request", message: validated.message }, 400);
			checksInput = validated;
			if (validated.checks.length > 0) {
				const ref = typeof body?.project === "string" ? body.project.trim() : "";
				if (!ref) {
					return c.json(
						{ error: "bad_request", message: "配置 checks 时必须同时指定已登记项目 project" },
						400,
					);
				}
				const resolved = projectsStore().resolveForUse(ref);
				if (!resolved.ok) {
					return c.json({ error: "bad_request", message: resolved.message }, 400);
				}
				projectRoot = resolved.project.rootPath;
			}
		}
		const result = applyGoalAction(id, {
			action: body?.action,
			maxRounds: body?.maxRounds,
			tokenBudget: body?.tokenBudget,
			...(checksInput ? { checks: checksInput.checks, projectRoot } : {}),
		});
		if (!result.ok) return c.json({ error: "bad_request", message: result.message }, 400);
		// 与详情 / PATCH 同一个六字段投影：不带 partnerId 与 updatedAt（后者兼作续跑任务的 token）
		// 配置了检查时附 checks（否则保持旧六字段形状）。
		return c.json({ ok: true, goal: goalView(result.goal, id) });
	});

	app.post("/api/v1/partners/:id/soul/rollback", (c) => {
		const id = c.req.param("id");
		if (!store().get(id)) return c.json({ ok: false, error: "not_found" }, 404);
		// 回滚到上一份 SOUL（2026-11-15 人设停存版本快照方案）：
		// 单槽交换（SOUL.md ↔ SOUL.prev.md），再按一次 = 撤销回滚；计数 +1 维持下一轮生效。
		// 没有上一份（从未保存过）= 业务拒绝，400 带说明。
		const restored = store().rollbackSoul(id);
		if (restored == null) {
			return c.json({ error: "bad_request", message: "没有上一份可回退：保存过一次才有时" }, 400);
		}
		return c.json({
			ok: true,
			soul: restored,
			soulVersion: store().get(id)?.currentVersion ?? null,
		});
	});

	app.delete("/api/v1/partners/:id", (c) => {
		// 停执事：执事归档 chancellor 领域目录后再删档案，普通执事直接删（行为不变）。
		// 核心逻辑与 partner_manage 的 stop 共用，见 partner-manage.ts。
		const result = stopMinisterPartner(c.req.param("id"));
		if (!result.ok) return c.json({ ok: false, error: "not_found" }, 404);
		return c.json({ ok: true });
	});

	// 手动跑一轮（试跑入口；例行任务引擎走 runPartnerTurn 同一条路）
	app.post("/api/v1/partners/:id/run", async (c) => {
		const body = (await c.req.json().catch(() => null)) as { text?: string } | null;
		const result = await runPartnerTurn(c.req.param("id"), body?.text?.trim() ?? "");
		if (!result.ok && result.error === "执事不存在") {
			return c.json({ ok: false, error: "not_found" }, 404);
		}
		return c.json(result, result.ok ? 200 : 400);
	});

	/**
	 * 注入预览（2026-11-15 人设页打磨，只读）：纪律 / 在办 / 履历三段"现在每轮实际注入什么"。
	 * 与真实轮次走**同一装配函数**（agent/partner-context），不另抄一份拼装逻辑；
	 * 预览没有会话上下文，在办段的「等你批的」按会话算，这里天然为空（前端弹层里有说明）。
	 * 读端点不该付审计代价的口径照旧：两段现查现拼（扫 runs + 开 SQLite），点开弹层才调一次。
	 */
	app.get("/api/v1/partners/:id/injection-preview", async (c) => {
		const id = c.req.param("id");
		const partner = partnersStore().get(id);
		if (!partner) return c.json({ ok: false, error: "not_found" }, 404);
		const modules = personaModulesEnabled() ? effectivePersonaModules(partner) : null;
		const disciplineOn = modules === null || modules.discipline === true;
		const safe = (fn: () => string | undefined): string | null => {
			try {
				return fn() ?? null;
			} catch {
				// 预览不许把页面打断：读不出（runs 目录缺失 / 库锁住）就如实说"没有"，不 500。
				return null;
			}
		};
		return c.json({
			ok: true,
			discipline: disciplineOn ? safe(() => buildPartnerDisciplineSection(id)) : null,
			currentWork: safe(() =>
				buildPartnerStatusSection(id, 0, { persona: { currentWork: true, workHistory: false } }),
			),
			workHistory: safe(() =>
				buildPartnerStatusSection(id, 0, {
					persona: { currentWork: false, workHistory: true },
					workSummary: workSummaryFor,
				}),
			),
		});
	});

	/**
	 * 首次打开执事专线（2026-11-06 侧栏调整 B3）。
	 *
	 * 空历史：生成一次身份化问候并写进 canonical（助手消息）；已有历史：直接返回 existing。
	 * 幂等由 durable doc + canonical 事务保证（并发 / 刷新 / 重启都只有一条）。
	 * 错误只给通用中文，不回传上游原文；鉴权失败仍是 403 空体。
	 */
	app.post("/api/v1/partners/:id/open", async (c) => {
		const result = await openPartnerConversation(c.req.param("id"));
		if (result.ok) {
			return c.json({
				ok: true,
				conversationId: result.chat.externalId,
				greeting: result.greeting,
			});
		}
		switch (result.reason) {
			case "chief":
				return c.json({ error: "bad_request", message: "总管不走这个入口" }, 400);
			case "not_found":
				return c.json({ ok: false, error: "not_found" }, 404);
			case "inactive":
				return c.json(
					{ ok: false, error: "partner_inactive", message: "执事当前是暂停或归档状态，先恢复再打开" },
					409,
				);
			case "unavailable":
				return c.json(
					{ ok: false, error: "model_unavailable", message: "模型暂时不可用，稍后再试" },
					503,
				);
			case "failed":
				return c.json(
					{ ok: false, error: "greeting_failed", message: "问候没有生成成功，稍后再试" },
					503,
				);
		}
		return c.json({ ok: false, error: "greeting_failed" }, 503);
	});

	/**
	 * 开场问候那次请求在哪条隐藏会话里（2026-11-24）。
	 *
	 * 问候生成跑在 `task-greeting-<canonical内部id>-<attempt>`：
	 * 侧栏与设置 → 上下文的会话下拉都不列 `task-`，所以那次请求（含系统提示词）
	 * 在界面上本来无处可看。这里只回「那次请求的会话 id」，正文走已有的
	 * context-inspect / requests 只读链路，不复制第二份记录。
	 *
	 * 无 canonical 会话 / 没生成过 → `conversationId: null`；同一 attempt 重试会复用同一会话，
	 * 多 attempt 取最大（最后一次生成的那条）。只读：不建会话、不动 doc、不触发模型。
	 * 回滚：`CHAT_CONTEXT_INSPECT=false` → 404（与上下文页同一行）。
	 */
	app.get("/api/v1/partners/:id/greeting", async (c) => {
		if (!chatContextInspectEnabled()) return c.json({ error: "not_found" }, 404);
		const id = c.req.param("id");
		if (!partnersStore().get(id)) return c.json({ ok: false, error: "not_found" }, 404);

		let conversationId: string | null = null;
		const internalId = partnersStore().sessionIdOfPartner(id);
		if (internalId !== null) {
			const harness = await getHarness();
			const byExternal = (await harness.snapshot(Chats, CTX))?.byExternal ?? {};
			const prefix = `task-greeting-${internalId}-`;
			let latest = 0;
			for (const [key, internal] of Object.entries(byExternal)) {
				if (!key.startsWith(prefix)) continue;
				const attempt = Number(key.slice(prefix.length));
				if (!Number.isInteger(attempt) || attempt <= latest) continue;
				// 映射还在、会话行已被删（维护手术 / 回收残留）：跳过，别把死会话指给界面。
				const chat = await harness
					.conversation(Number(internal) as never, CTX)
					.catch(() => null);
				if (!chat) continue;
				latest = attempt;
				conversationId = key;
			}
		}
		c.header("cache-control", "no-store");
		return c.json({ ok: true, enabled: partnerGreetingEnabled(), conversationId });
	});

	/**
	 * 开场问候提示词（2026-12-17）：按执事（含总管）编辑家目录 `GREETING.md`。
	 *
	 * 与 `/greeting`（定位隐藏生成会话）是两件事，不挂 `CHAT_CONTEXT_INSPECT`；
	 * 空 / 空白 / 缺文件 = 回内置 `GREETING_REQUIREMENTS`；上限 8192 字节（trim 后比较）。
	 * 两档运行时无区别（按 partnerId 读家目录）；改完下一单问候生效。
	 */
	app.get("/api/v1/partners/:id/greeting-prompt", (c) => {
		const id = c.req.param("id");
		if (!store().get(id)) return c.json({ ok: false, error: "not_found" }, 404);
		const prompt = resolvePartnerGreetingPrompt(store().readGreetingPromptFromHome(id));
		c.header("cache-control", "no-store");
		return c.json({
			ok: true,
			prompt,
			defaultPrompt: GREETING_REQUIREMENTS,
			isDefault: prompt === GREETING_REQUIREMENTS,
			editable: partnerGreetingPromptEditEnabled(),
			request: GREETING_REQUEST,
			limit: GREETING_PROMPT_LIMIT,
		});
	});

	app.put("/api/v1/partners/:id/greeting-prompt", async (c) => {
		const body = (await c.req.json().catch(() => null)) as { prompt?: unknown } | null;
		if (typeof body?.prompt !== "string") {
			return c.json(
				{ ok: false, error: "bad_request", message: "prompt 必须是字符串" },
				400,
			);
		}
		if (!partnerGreetingPromptEditEnabled()) {
			return c.json(
				{
					ok: false,
					error: "bad_request",
					message: "开场问候提示编辑未启用（PARTNER_GREETING_PROMPT_EDIT=false）",
				},
				400,
			);
		}
		const id = c.req.param("id");
		if (!store().get(id)) return c.json({ ok: false, error: "not_found" }, 404);
		const prompt = body.prompt.trim();
		const bytes = Buffer.byteLength(prompt, "utf8");
		if (bytes > GREETING_PROMPT_LIMIT) {
			return c.json(
				{
					ok: false,
					error: "bad_request",
					message: `prompt 超过 ${GREETING_PROMPT_LIMIT} 字节上限（当前 ${bytes}）`,
				},
				400,
			);
		}
		try {
			store().writeGreetingPromptToHome(id, prompt);
		} catch (error) {
			const detail = error instanceof Error ? error.message : String(error);
			return c.json({ ok: false, error: "bad_request", message: detail }, 400);
		}
		const effective = resolvePartnerGreetingPrompt(store().readGreetingPromptFromHome(id));
		c.header("cache-control", "no-store");
		return c.json({
			ok: true,
			prompt: effective,
			defaultPrompt: GREETING_REQUIREMENTS,
			isDefault: effective === GREETING_REQUIREMENTS,
			editable: partnerGreetingPromptEditEnabled(),
			request: GREETING_REQUEST,
			limit: GREETING_PROMPT_LIMIT,
		});
	});

	/**
	 * 一人多会话 · 列会话（2026-11-17 批1，给选择器用）。
	 *
	 * 执事：canonical（sessionIdOfPartner → 对外 id）+ 所有 side 链接的 routeKey，
	 * 用 chatIndexEntriesOf 一次取标题 / 时间 / 轮数，canonical 永远第一，其余按 lastAt 倒序；
	 * 已归档的不返回。总管：没有链接，直接列 chatKind=chief 且非 partner- 前缀的会话。
	 * 每行带 `archivable`（2026-11-30）：选择器里的移除动作是归档，除主对话外全部可归档。
	 * 2026-12-08：总管非主会话在 `CHIEF_SIDE_DELETE` 开启时另标 `deletable`（选择器内永久删除）。
	 * 开关关 → 400（不列、不建；已存在的仍可按 id 从 /agent/chat 续）。
	 */
	app.get("/api/v1/partners/:id/sessions", async (c) => {
		if (!sideSessionsEnabled()) return c.json({ error: "side_sessions_disabled" }, 400);
		const origins = await readChatOriginsSafe();
		const archived = readChatMeta().archived;
		const id = c.req.param("id");
		if (id === "chief") {
			// includeEmpty=true：只为拿到「刚建且命名过」的空会话；无名空壳仍不进选择器，
			// 否则历史里 21 条 turns=0 的会话会刷成一片「新会话」（2026-11-17 浏览器验收修正）。
			const sessions = (await listChats(200, true))
				.filter((chat) => chat.chatKind === "chief" && !chat.conversationId.startsWith("partner-"))
				.filter((chat) => chat.turns > 0 || Boolean(chat.title))
				.sort((a, b) => b.lastAt - a.lastAt)
				.map((chat) => ({
					conversationId: chat.conversationId,
					role: "chief" as const,
					...(chat.title ? { title: chat.title } : {}),
					firstText: chat.firstText,
					lastAt: chat.lastAt,
					turns: chat.turns,
					...(chat.pinned ? { pinned: true } : {}),
				}));
			// 主对话 = 第一条没有来源的会话（2026-11-30）；没有就交给调用方：全部可归档。
			const chiefMainId = sessions.find((session) => !origins[session.conversationId])
				?.conversationId;
			return c.json({
				ok: true,
				partnerId: "chief",
				kind: "chief",
				// 分支会话管理开关 2026-11-21 退役：sessionManage 恒 true（字段留给旧客户端）。
				sessionManage: true,
				sessions: decorateSessionBranchInfo(sessions, origins, archived, chiefMainId, {
					chiefSideDelete: chiefSideDeleteEnabled(),
				}),
			});
		}
		const partner = store().get(id);
		if (!partner) return c.json({ error: "not_found" }, 404);
		if (partner.status !== "active") return c.json({ error: "partner_inactive" }, 409);
		const canonicalInternalId = store().sessionIdOfPartner(id);
		const externalById = await externalChatIds();
		const canonicalId =
			canonicalInternalId != null ? externalById.get(canonicalInternalId) : undefined;
		const sideIds = store()
			.sideLinksOf(id)
			.map((link) => link.routeKey)
			.filter((routeKey): routeKey is string => Boolean(routeKey));
		// 链接表之外再沿 ChatOrigins 补可达后代：老分支缺链接时也能在选择器里被看到/删掉。
		const baseIds = [...(canonicalId ? [canonicalId] : []), ...sideIds];
		const entries = await chatIndexEntriesOf([...baseIds, ...originDescendants(baseIds, origins)]);
		const canonicalEntry = canonicalId ? entries.find((e) => e.conversationId === canonicalId) : undefined;
		const ordered = [
			...(canonicalEntry ? [canonicalEntry] : []),
			...entries
				.filter((entry) => entry.conversationId !== canonicalId)
				.sort((a, b) => b.lastAt - a.lastAt),
		];
		const sessions = ordered.map((entry) => ({
			conversationId: entry.conversationId,
			role: entry.conversationId === canonicalId ? ("canonical" as const) : ("side" as const),
			...(entry.title ? { title: entry.title } : {}),
			firstText: entry.firstText,
			lastAt: entry.lastAt,
			turns: entry.turns,
			...(entry.pinned ? { pinned: true } : {}),
		}));
		return c.json({
			ok: true,
			partnerId: id,
			kind: "partner",
			// 分支会话管理开关 2026-11-21 退役：sessionManage 恒 true（字段留给旧客户端）。
			sessionManage: true,
			sessions: decorateSessionBranchInfo(sessions, origins, archived, canonicalId),
		});
	});

	/**
	 * 一人多会话 · 新建会话（2026-11-17 批1）。**不发送问候语、不写任何消息**。
	 * 执事建 `partner-<id>-side-<token>` 并登记 side 链接；总管建普通 chief 会话、不建链接。
	 * body `{title?}`（≤80 字）写进 chat-meta.titles（改名走 session-meta 的 renameChat）。
	 */
	app.post("/api/v1/partners/:id/sessions", async (c) => {
		if (!sideSessionsEnabled()) return c.json({ error: "side_sessions_disabled" }, 400);
		const body = (await c.req.json().catch(() => null)) as { title?: unknown } | null;
		const title = typeof body?.title === "string" ? body.title.trim() : undefined;
		if (title !== undefined && [...title].length > 80) {
			return c.json({ error: "bad_title" }, 400);
		}
		const id = c.req.param("id");
		let chat: ResolvedChat | null;
		let role: "chief" | "side";
		if (id === "chief") {
			chat = await openChat(undefined, undefined, "chief");
			// 2026-12-01：新会话记来源，保住「主对话不随新建而变」（见 recordNewChiefSessionOrigin）。
			if (chat) await recordNewChiefSessionOrigin(chat);
			role = "chief";
		} else {
			const partner = store().get(id);
			if (!partner) return c.json({ error: "not_found" }, 404);
			if (partner.status !== "active") return c.json({ error: "partner_inactive" }, 409);
			chat = await createPartnerSideSession(id);
			role = "side";
		}
		if (!chat) return c.json({ error: "session_unavailable" }, 503);
		if (title) renameChat(chat.externalId, title);
		return c.json({ ok: true, conversationId: chat.externalId, role });
	});

	/**
	 * 一人多会话 · 删除分支/副会话（2026-11-18，方案 docs/设计方案/2026-11-18-分支会话删除与选择器二级菜单.md）。
	 *
	 * 永久删除，不走归档。只允许执事 `role=side` 与总管带 ChatOrigins 的分支副本；
	 * canonical / 总管第一行 / 普通 worker 仍走归档页那条两段式链路。
	 * 有子分支先拦下（400 has_branches），不做级联。
	 *
	 * 2026-11-30：选择器的移除动作已改为归档（走 POST /agent/chat/:id/archive），
	 * 本端点保留给旧客户端与需要永久删除的调用方，界面不再调用。
	 */
	app.post("/api/v1/partners/:id/sessions/:conversationId/delete", async (c) => {
		if (!sideSessionsEnabled()) return c.json({ error: "side_sessions_disabled" }, 400);
		const result = await deletePartnerSession(
			c.req.param("id"),
			c.req.param("conversationId"),
		);
		if (!result.ok) {
			return c.json({ error: result.error, message: result.message }, result.status);
		}
		return c.json({ ok: true, conversationId: result.conversationId, deleted: result.deleted });
	});

	// ── 例行任务（批次B B3）──────────────────────────────
	app.post("/api/v1/routines", async (c) => {
		const body = (await c.req.json().catch(() => null)) as
			| {
					partnerId?: string;
					name?: string;
					prompt?: string;
					triggers?: RoutineTrigger[];
					sessionMode?: string;
					enabled?: boolean;
			  }
			| null;
		const error = validateRoutineInput(body);
		if (error) return c.json({ error: "bad_request", message: error }, 400);
		const routine = store().createRoutine({
			partnerId: body?.partnerId as string,
			name: body?.name as string,
			prompt: body?.prompt as string,
			triggers: body?.triggers as RoutineTrigger[],
			sessionMode: body?.sessionMode === "fresh" ? "fresh" : "persistent",
			enabled: body?.enabled !== false,
		});
		// 排定时链：失败（会话取不到）不挡创建，任务状态照实返回
		let scheduleError: string | undefined;
		try {
			await routineEngine().ensureScheduled(routine.id);
		} catch (e) {
			scheduleError = e instanceof Error ? e.message : String(e);
		}
		return c.json({ ok: true, routine, ...(scheduleError ? { scheduleError } : {}) }, 201);
	});

	app.get("/api/v1/routines", (c) => {
		const partnerId = c.req.query("partnerId");
		return c.json({
			ok: true,
			routines: store().listRoutines(partnerId || undefined).map(routineProjection),
		});
	});

	app.get("/api/v1/routines/:id/runs", (c) => {
		const routine = store().getRoutine(c.req.param("id"));
		if (!routine) return c.json({ ok: false, error: "not_found" }, 404);
		return c.json({ ok: true, runs: routineEngine().runsOf(routine.id) });
	});

	app.patch("/api/v1/routines/:id", async (c) => {
		const id = c.req.param("id");
		const body = (await c.req.json().catch(() => null)) as
			| { name?: string; prompt?: string; triggers?: RoutineTrigger[]; sessionMode?: string; enabled?: boolean }
			| null;
		// 2026-11-17 定时任务重做：内容现在能从界面改，长度/空值按 POST 同口径先拦一道。
		if (body?.name !== undefined && (typeof body.name !== "string" || !body.name.trim() || body.name.trim().length > 40)) {
			return c.json({ error: "bad_request", message: "name 必填且不超过 40 字" }, 400);
		}
		if (
			body?.prompt !== undefined &&
			(typeof body.prompt !== "string" || !body.prompt.trim() || body.prompt.length > 100_000)
		) {
			return c.json({ error: "bad_request", message: "prompt 必填且不超过 100k" }, 400);
		}
		if (body?.triggers !== undefined && validateTriggers(body.triggers)) {
			return c.json({ error: "bad_request", message: validateTriggers(body.triggers) }, 400);
		}
		const routine = store().updateRoutine(id, {
			...(body?.name !== undefined ? { name: body.name.trim() } : {}),
			...(body?.prompt !== undefined ? { prompt: body.prompt } : {}),
			...(body?.triggers !== undefined ? { triggers: body.triggers } : {}),
			...(body?.sessionMode !== undefined ? { sessionMode: body.sessionMode === "fresh" ? "fresh" : "persistent" } : {}),
			...(body?.enabled !== undefined ? { enabled: body.enabled } : {}),
		});
		if (!routine) return c.json({ ok: false, error: "not_found" }, 404);
		// 改动 = revision+1：旧任务醒来作废；还开着就按新触发器重排
		if (routine.enabled) {
			try {
				await routineEngine().ensureScheduled(routine.id);
			} catch (e) {
				return c.json(
					{ ok: true, routine: routineProjection(routine), scheduleError: e instanceof Error ? e.message : String(e) },
				);
			}
		}
		return c.json({ ok: true, routine: routineProjection(routine) });
	});

	app.delete("/api/v1/routines/:id", (c) => {
		const removed = store().deleteRoutine(c.req.param("id"));
		if (!removed) return c.json({ ok: false, error: "not_found" }, 404);
		// 在飞的 durable 任务醒来对不上规则 → 自动作废（revision 机制），无取消 API 也不残留
		return c.json({ ok: true });
	});

	app.post("/api/v1/routines/:id/run_now", async (c) => {
		const result = await routineEngine().runNow(c.req.param("id"));
		if (!result.ok && result.error === "例行任务不存在") {
			return c.json({ ok: false, error: "not_found" }, 404);
		}
		return c.json(result, result.ok ? 200 : 400);
	});
}

/** 解压输出上限：256×256 RGBA 16-bit 的扫描线约 525KiB；给足但不无限。 */
const PARTNER_AVATAR_MAX_INFLATED_BYTES = 1024 * 1024;

function channelsOfColorType(colorType: number): number | null {
	switch (colorType) {
		case 0:
			return 1;
		case 2:
			return 3;
		case 3:
			return 1;
		case 4:
			return 2;
		case 6:
			return 4;
		default:
			return null;
	}
}

/** 解压后每个扫描行的首字节必须是 PNG 规定的 0–4 过滤类型；否则图即使 CRC 对也渲染不了。 */
function pngFilterBytesValid(
	raw: Buffer,
	width: number,
	height: number,
	bitDepth: number,
	colorType: number,
	interlace: number,
): boolean {
	const channels = channelsOfColorType(colorType);
	if (!channels) return false;
	const bitsPerPixel = bitDepth * channels;
	const rowBytes = (w: number) => 1 + Math.ceil((w * bitsPerPixel) / 8);
	let offset = 0;
	const checkRows = (w: number, h: number): boolean => {
		const row = rowBytes(w);
		for (let y = 0; y < h; y += 1) {
			if (offset >= raw.length || raw[offset] > 4) return false;
			offset += row;
		}
		return true;
	};
	if (interlace === 0) {
		if (!checkRows(width, height)) return false;
		return offset === raw.length;
	}
	const startX = [0, 4, 0, 2, 0, 1, 0];
	const startY = [0, 0, 4, 0, 2, 0, 1];
	const stepX = [8, 8, 4, 4, 2, 2, 1];
	const stepY = [8, 8, 8, 4, 4, 2, 2];
	for (let pass = 0; pass < 7; pass += 1) {
		const passWidth = Math.ceil((width - startX[pass]) / stepX[pass]);
		const passHeight = Math.ceil((height - startY[pass]) / stepY[pass]);
		if (passWidth > 0 && passHeight > 0 && !checkRows(passWidth, passHeight)) return false;
	}
	return offset === raw.length;
}

/** 该 IHDR 应该解出多少字节（每行 1 字节 filter + 像素数据；Adam7 按 7 趟累加）。 */
function pngInflatedBytes(
	width: number,
	height: number,
	bitDepth: number,
	colorType: number,
	interlace: number,
): number {
	const channels = channelsOfColorType(colorType);
	if (!channels) return -1;
	const bitsPerPixel = bitDepth * channels;
	const rowBytes = (w: number) => 1 + Math.ceil((w * bitsPerPixel) / 8);
	if (interlace === 0) return height * rowBytes(width);
	if (interlace !== 1) return -1;
	const startX = [0, 4, 0, 2, 0, 1, 0];
	const startY = [0, 0, 4, 0, 2, 0, 1];
	const stepX = [8, 8, 4, 4, 2, 2, 1];
	const stepY = [8, 8, 8, 4, 4, 2, 2];
	let total = 0;
	for (let pass = 0; pass < 7; pass += 1) {
		const passWidth = Math.ceil((width - startX[pass]) / stepX[pass]);
		const passHeight = Math.ceil((height - startY[pass]) / stepY[pass]);
		if (passWidth > 0 && passHeight > 0) total += passHeight * rowBytes(passWidth);
	}
	return total;
}

/**
 * 服务端专用的压缩数据复核：shared 已经验完 PNG 结构 / 块边界 / CRC，
 * 但 CRC 正确不代表 IDAT 的 deflate 流真能解开（重新编码一份 CRC 正确的坏流即可骗过结构校验）。
 * 这里用 Node 内置 zlib 解压，长度必须等于 IHDR 推出来的扫描线字节数；输出上限现算，不信任声明值。
 */
function avatarPngDataProblem(value: string): string | null {
	const bytes = Buffer.from(value.slice(PARTNER_AVATAR_PREFIX.length), "base64");
	if (bytes.length < 45) return "头像不是完整的 PNG";
	let width = 0;
	let height = 0;
	let bitDepth = 0;
	let colorType = 0;
	let interlace = 0;
	const idat: Buffer[] = [];
	let offset = 8;
	let first = true;
	while (offset + 12 <= bytes.length) {
		const length = bytes.readUInt32BE(offset);
		const dataStart = offset + 8;
		const crcStart = dataStart + length;
		if (length > bytes.length || crcStart + 4 > bytes.length) return "PNG 数据不完整";
		const type = bytes.subarray(offset + 4, offset + 8).toString("ascii");
		if (first) {
			if (type !== "IHDR" || length !== 13) return "PNG 缺少 IHDR 块";
			width = bytes.readUInt32BE(dataStart);
			height = bytes.readUInt32BE(dataStart + 4);
			bitDepth = bytes[dataStart + 8];
			colorType = bytes[dataStart + 9];
			interlace = bytes[dataStart + 12];
			first = false;
		} else if (type === "IDAT") {
			idat.push(bytes.subarray(dataStart, crcStart));
		} else if (type === "IEND") {
			break;
		}
		offset = crcStart + 4;
	}
	if (idat.length === 0) return "PNG 缺少 IDAT 块";
	if (
		width < 1 ||
		height < 1 ||
		width > PARTNER_AVATAR_MAX_DIMENSION ||
		height > PARTNER_AVATAR_MAX_DIMENSION
	) {
		return "头像尺寸不合法";
	}
	const expected = pngInflatedBytes(width, height, bitDepth, colorType, interlace);
	if (expected <= 0 || expected > PARTNER_AVATAR_MAX_INFLATED_BYTES) {
		return "头像 IHDR 参数不合法";
	}
	let raw: Buffer;
	try {
		raw = inflateSync(Buffer.concat(idat), { maxOutputLength: expected });
	} catch {
		return "头像 PNG 压缩数据无效";
	}
	if (raw.length !== expected) return "头像 PNG 压缩数据与尺寸不匹配";
	if (!pngFilterBytesValid(raw, width, height, bitDepth, colorType, interlace)) {
		return "头像 PNG 像素数据无效";
	}
	return null;
}

function validateRoutineInput(body: {
	partnerId?: string;
	name?: string;
	prompt?: string;
	triggers?: RoutineTrigger[];
} | null): string | null {
	if (!body?.partnerId || !partnersStore().get(body.partnerId)) return "partnerId 必须指向已存在的执事";
	if (!body.name?.trim() || body.name.length > 40) return "name 必填且不超过 40 字";
	if (!body.prompt?.trim()) return "prompt 必填";
	if (body.prompt.length > 100_000) return "prompt 超过 100k 上限";
	return validateTriggers(body.triggers);
}

function routineProjection(routine: {
	id: string;
	partnerId: string;
	name: string;
	/** 2026-11-17 定时任务重做：列表回指令全文，前端才能编辑内容（≤100k，按人规则数有上限） */
	prompt: string;
	triggers: RoutineTrigger[];
	sessionMode: string;
	enabled: boolean;
	revision: number;
	createdAt: string;
	updatedAt: string;
}) {
	return {
		id: routine.id,
		partnerId: routine.partnerId,
		name: routine.name,
		prompt: routine.prompt,
		triggers: routine.triggers,
		sessionMode: routine.sessionMode,
		enabled: routine.enabled,
		revision: routine.revision,
		createdAt: routine.createdAt,
		updatedAt: routine.updatedAt,
	};
}

/**
 * persona 端点的响应投影（GET / PUT 同一份形状）。
 * 开关关着（`PARTNER_PERSONA_MODULES=false`）时模块字段回默认值：`preset="work"` +
 * work 预设的开关表——即"没启用过人格模块"的样子，前端据 `enabled=false` 整块隐藏。
 */
function personaView(partner: PartnerRow): PartnerPersonaView {
	const enabled = personaModulesEnabled();
	return {
		ok: true,
		enabled,
		preset: enabled ? partner.personaPreset : "work",
		modules: enabled ? effectivePersonaModules(partner) : defaultPersonaModules("work"),
		// 子开关（批2 / 批3 / 2026-11-15）：总开关关着时回默认（口吻影响 / 挂念全关），与模块表同一口径。
		// 记忆召回默认开（未写 = 开），所以这里回的是"当前生效值"。
		switches: {
			moodAffectTone: enabled && partner.personaSwitches.moodAffectTone === true,
			nudgeEnabled: enabled && partner.personaSwitches.nudgeEnabled === true,
			memoryRecallEnabled: enabled && partner.personaSwitches.memoryRecallEnabled !== false,
		},
		contents: readPersonaContents(partnersStore(), partner.id),
		// 活状态（批2）：总开关关着整段为 null —— 前端整块隐藏，不假装有状态。
		living: enabled ? livingView(partner, partnersStore()) : null,
		// 学习 / 主动性 / 人设库（批3）：总开关关着整段为 null；模块关 = 内容保留、仍回读。
		voice: enabled ? voiceView(partner, partnersStore()) : null,
		proactivity: enabled ? proactivityView(partner, partnersStore()) : null,
		profiles: enabled ? profilesView(partner, partnersStore()) : null,
		limits: {
			...PARTNER_PERSONA_LIMITS,
			living: PARTNER_LIVING_LIMITS,
			voice: PARTNER_VOICE_LIMITS,
			profiles: PARTNER_PROFILE_LIMITS,
		},
	};
}

/** 对外投影：只给对外字段。canonical 会话的内部自增 id 不出网（对外 id 一律 uuid）。 */
function projection(partner: { id: string; name: string; status: string; currentVersion: number | null; createdAt: string; updatedAt: string; domain?: string | null; avatar?: string | null; dispatchAuthority?: boolean; toolProjection?: 1 | 0 | null; tagline?: string | null; projectIds?: string[] }) {
	return {
		id: partner.id,
		name: partner.name,
		status: partner.status,
		soulVersion: partner.currentVersion,
		createdAt: partner.createdAt,
		updatedAt: partner.updatedAt,
		// 纯增量：普通执事不带这个字段（行为零变化），执事带 domain。
		...(partner.domain ? { domain: partner.domain } : {}),
		// 派发权（2026-11-06 执事派发权开关，纯增量；2026-11-15 起不再依赖 domain——
		// 派活路由按执事 id 走，领域标签退役）：默认关。
		...(typeof partner.dispatchAuthority === "boolean"
			? { dispatchAuthority: partner.dispatchAuthority }
			: {}),
		// 工具结果投影三态（2026-11-13 工具层结果契约化 §5.2，纯增量）：null = 跟随默认；旧客户端忽略即可。
		toolProjection: partner.toolProjection ?? null,
		// 纯增量（2026-11-06 B1）：未设置给 null，前端据此回落名字首字。
		avatar: partner.avatar ?? null,
		// 纯增量（2026-11-12 手机对话身份方案 §四）：列表与详情都带；未设置给 null。
		tagline: partner.tagline ?? null,
		// 项目记忆挂载（2026-11-15 跟人走立项、同日多挂载方案扩化，纯增量）。
		//（PARTNER_PROJECT_MEMORY 回滚开关 2026-11-21 退役，字段恒投影。）
		projectIds: partner.projectIds ?? [],
	};
}
