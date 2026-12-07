/**
 * 执事 / 群组类工具工厂（2026-12-07 C 批：tools.ts 拆分 / partners 域）。
 *
 * 四个 handler 从 tools.ts 原文逐字搬来，不改 schema / 描述 / 行为。
 * 各自导出独立工厂，由 tools.ts 在原注册位置调用——顺序是缓存前缀资产。
 */
import { Type } from "@earendil-works/pi-ai";
import { join } from "node:path";
import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import { CHIEF_PARTNER_ID } from "@lifediary/agent/partner-contract.ts";
import { effectivePartnerIdOfSession, partnersStore } from "@lifediary/agent/partner-rows.ts";
import {
	createMinisterPartner,
	defaultMinisterContext,
	listMinisterPartners,
	setMinisterDispatchAuthority,
	stopMinisterPartner,
	type MinisterContext,
} from "@lifediary/agent/partner-manage.ts";
import {
	createGroupChecked,
	defaultGroupContext,
	resolvePartnerByName,
	resolvePartnersByName,
	type GroupContext,
} from "@lifediary/agent/group-manage.ts";
import { SELF_SESSION_MESSAGE_LIMIT, selfSessionHandoffBody, titleFromMessage } from "./tool-handler-support.ts";
import { encodeToolResult, err, ok, type ToolResult } from "@lifediary/tools";
import { textToolResult, writeToolResult } from "./tool-handler-common.ts";

export interface PartnerToolDeps {
	/** 实现所需注入；能力总闸 / 回滚开关留在 tools.ts 调用点。 */
	ministerContext?: () => MinisterContext;
	groupContext?: () => GroupContext;
	partnerSelfSession?: ((input: {
		partnerId: string;
		title?: string;
		message?: string;
	}) => Promise<{
		conversationId: string;
		messageError?: { code: string; message: string };
	} | null>) | null;
}


/** partner_skill_write */
export function createPartnerSkillWriteTool(deps: PartnerToolDeps): ToolRegistration {
	const partnerSkillWrite = defineTool({
					name: "partner_skill_write",
					description:
						"把一份技能手册写进当前执事的技能库（skills/<slug>.md，首行 = 索引用的一句话摘要）。" +
						"执事会话写各自的技能库，主对话写总管技能库；写盘即生效，下一轮进身份提示词的技能索引。" +
						// 2026-11-08 员工人格化刀三 E3：被教新方法 / 自己总结出可复用做法时主动沉淀。
						"被主人教了新方法、或自己总结出可复用的做法时，写成技能文件" +
						"（文件名 = 活的名字，第一行 = 一句索引用摘要），下次同类任务书可直接引用。",
					parameters: Type.Object({
						slug: Type.String({
							description: "技能名，小写字母/数字/短横线，1-64 字符，如 daily-brief",
						}),
						content: Type.String({ description: "技能手册全文（Markdown）；第一行是索引用摘要" }),
					}),
					execute: async (args, context) => {
						// effectivePartnerIdOfSession：执事会话 → 真实 uuid；主对话 → "chief"（CHIEF 开时）。
						// 用 chief 感知的解析而非裸 partnerIdOfSession，是为了让主对话也能写总管技能；
						// 裸函数仍被 routines 当"是否主人会话"用，语义不能改。
						const partnerId = effectivePartnerIdOfSession(
							partnersStore(),
							Number(context.conversationId),
						);
						if (!partnerId) {
							return textToolResult(
								err(
									"not_partner_session",
									"这个会话不属于任何执事，不能写执事技能。",
									"在执事自己的会话里再写；主对话写的是总管技能库，不是执事技能。",
								),
							);
						}
						if (!/^[a-z0-9][a-z0-9-_]{0,63}$/.test(args.slug)) {
							return textToolResult(
								err(
									"invalid_slug",
									"slug 只能是小写字母/数字/短横线，1-64 字符。",
									"用 daily-brief 这种短横线名字。",
								),
							);
						}
						if (!args.content.trim() || !args.content.trim().split("\n")[0]?.trim()) {
							return textToolResult(
								err("empty_summary", "技能手册第一行是索引摘要，不能为空。"),
							);
						}
						try {
							partnersStore().atomicWrite(
								join(partnersStore().skillsDirOf(partnerId), `${args.slug}.md`),
								args.content,
							);
							return writeToolResult(`技能 ${args.slug} 已写入执事技能库，下一轮进索引。`);
						} catch (error) {
							const detail = error instanceof Error ? error.message : String(error);
							return textToolResult(err("write_failed", `写入失败：${detail}`));
						}
					},
				})
	return partnerSkillWrite;
}

/** partner_manage */
export function createPartnerManageTool(deps: PartnerToolDeps): ToolRegistration {
	const ministerContext = deps.ministerContext ?? defaultMinisterContext;
	const partnerManage = defineTool({
					name: "partner_manage",
					description:
						"总管管理执事：create 建一个、stop 停一个、list 列出全部、set_dispatch 切某个执事的派发权（保留为数据，派活不再按它分流）。" +
						"只有总管 / 主对话能用。" +
						"建好后直接用 delegate 把活派给它（领域只是标签，不需要 domain 参数）。",
					parameters: Type.Object({
						action: Type.Unsafe<"create" | "stop" | "list" | "set_dispatch">({
							type: "string",
							enum: ["create", "stop", "list", "set_dispatch"],
							description: "create=建执事 / stop=停执事 / list=列出执事 / set_dispatch=切派发权",
						}),
						name: Type.Optional(Type.String({ description: "create 必填，展示名，≤40 字" })),
						domain: Type.Optional(
							Type.String({
								description:
									"create 可选，小写 ASCII 的领域标签（备注用，不是路由键）。" +
									"不确定填什么就留空——留空照样能建执事、照样能派活。",
							}),
						),
						soul: Type.Optional(Type.String({ description: "create 可选，一句话身份；缺省用默认播种" })),
					enabled: Type.Optional(
						Type.Boolean({ description: "set_dispatch 必填：true=开派发权 / false=关" }),
					),
						partnerId: Type.Optional(
							Type.String({ description: "stop/set_dispatch 必填（执事 id）；list 可选按 id 过滤" }),
						),
					}),
					execute: async (args, api) => {
						const ctx = ministerContext();
						const conversationId = Number(api.conversationId);
						// 只有总管 / 主对话能管理执事：effectivePartnerIdOfSession 落到非 chief 的真实
						// uuid（某执事的专线会话）一律拒；owner 会话解析为 chief / null，放行。
						const effective = effectivePartnerIdOfSession(ctx.store, conversationId);
						if (effective !== null && effective !== CHIEF_PARTNER_ID) {
							return textToolResult(err("forbidden", "只有总管可以管理执事"));
						}
						if (args.action === "create") {
							const name = (args.name ?? "").trim();
							const domain = (args.domain ?? "").trim();
							if (!name) return textToolResult(err("invalid_name", "name 必填且不超过 40 字"));
							if (args.soul && args.soul.length > 4000) {
								return textToolResult(err("soul_too_long", "soul 太长，一句话身份即可"));
							}
							const result = createMinisterPartner(
								{ name, ...(domain ? { domain } : {}), soul: args.soul },
								ctx,
							);
							if (!result.ok) {
								// 核心层只回一句中文；这里把它归到三个稳定码，模型据此决定改 domain 还是改名字。
								const code = result.error.includes("已被其他执事占用")
									? "domain_taken"
									: result.error.includes("domain 必须")
										? "invalid_domain"
										: "create_failed";
								return textToolResult(err(code, result.error));
							}
							// 领域只是标签（2026-11-07）：留空也要说清"照样能派活"，
							// 否则模型会以为建了个残缺的执事。
							if (result.value.domain) {
								return writeToolResult(
									`执事 ${result.value.name} 已就位（领域标签：${result.value.domain}）。之后直接用 delegate 派给它就行。`,
								);
							}
							return writeToolResult(
								`执事 ${result.value.name} 已就位（没有领域标签，不影响派活）。之后用 delegate 派给它就行。`,
							);
						}
						if (args.action === "stop") {
							const partnerId = (args.partnerId ?? "").trim();
							if (!partnerId) {
								return textToolResult(err("missing_partner_id", "stop 需要 partnerId（执事 id）"));
							}
							if (partnerId === CHIEF_PARTNER_ID) {
								return textToolResult(
									err(
										"forbidden",
										"不能停总管自己：总管是主对话本体，不在可停用的执事里。",
									),
								);
							}
							const partner = ctx.store.get(partnerId);
							if (!partner || !partner.domain) {
								return textToolResult(
									err(
										"not_found",
										`找不到 id 为 ${partnerId} 的执事（只能停带 domain 的执事）。`,
									),
								);
							}
							const result = stopMinisterPartner(partnerId, ctx);
							if (!result.ok) {
								return textToolResult(err("not_found", "执事不存在或已被停用。"));
							}
							return writeToolResult(
								`执事 ${partner.name}（domain=${partner.domain}）已停用，之后派活不要再指向它。`,
							);
						}
						if (args.action === "list") {
							const rows = listMinisterPartners(ctx, (args.partnerId ?? "").trim() || undefined);
							if (rows.length === 0) return writeToolResult("（暂无执事；用 create 建一个）");
							return writeToolResult(
								rows.map(
									(row) =>
										`${row.name} · ${row.domain} · ${row.status} · 派发权${row.dispatchAuthority ? "开" : "关"}`,
								).join("\n"),
							);
						}
						if (args.action === "set_dispatch") {
							const dispatchId = (args.partnerId ?? "").trim();
							if (!dispatchId) {
								return textToolResult(
									err("missing_partner_id", "set_dispatch 需要 partnerId（执事 id）"),
								);
							}
							if (typeof args.enabled !== "boolean") {
								return textToolResult(
									err(
										"invalid_argument",
										"set_dispatch 需要 enabled（true=开 / false=关）",
									),
								);
							}
							const result = setMinisterDispatchAuthority(dispatchId, args.enabled, ctx);
							if (!result.ok) return textToolResult(err("not_found", result.error));
							// 分管已撤（2026-12-05）：派发权只保留为数据，派活不再经过它。
							const dispatchText = args.enabled
								? "记录为开（分管已撤，派活仍走直派 worker）"
								: "记录为关（分管已撤，派活本来就不经过它）";
							return writeToolResult(
								`执事 ${result.value.name}（domain=${result.value.domain}）的派发权已${dispatchText}。`,
							);
						}
						return textToolResult(
							err("invalid_action", "action 只能是 create / stop / list / set_dispatch"),
						);
					},
				})
	return partnerManage;
}

/** group_manage */
export function createGroupManageTool(deps: PartnerToolDeps): ToolRegistration {
	const groupContext = deps.groupContext ?? defaultGroupContext;
	const groupManage = defineTool({
					name: "group_manage",
					description:
						"总管管理群组（执事群聊）：create 建一个群、list 列出全部群；只有总管 / 主对话能用。" +
						"成员用**名字**指定（个数与值日缺省见参数）。建好后说话不 @ 就发给值日，@名字 就点名。",
					parameters: Type.Object({
						action: Type.Unsafe<"create" | "list">({
							type: "string",
							enum: ["create", "list"],
							description: "create=建群 / list=列出群",
						}),
						name: Type.Optional(Type.String({ description: "create 必填，群名，≤40 字" })),
						members: Type.Optional(
							Type.Array(Type.String(), {
								description: "create 必填，2–6 位执事的名字（不是 id）",
							}),
						),
						responder: Type.Optional(
							Type.String({
								description: "create 可选，值日执事的名字（必须是成员）；不填取第一位成员",
							}),
						),
						notice: Type.Optional(
							Type.String({ description: "create 可选，群公告 ≤500 字（这个群是干什么的）" }),
						),
					}),
					execute: async (args, api) => {
						const ctx = groupContext();
						const conversationId = Number(api.conversationId);
						// 权限判据与 partner_manage 逐字一致：只有总管 / 主对话能建群。
						// effectivePartnerIdOfSession 落到非 chief 的真实 uuid = 某执事的会话 → 拒。
						const effective = effectivePartnerIdOfSession(ctx.store, conversationId);
						if (effective !== null && effective !== CHIEF_PARTNER_ID) {
							return textToolResult(err("forbidden", "只有总管可以建群"));
						}
						if (args.action === "list") {
							const rows = ctx.store.listGroups();
							if (rows.length === 0) return writeToolResult("（暂无群组；用 create 建一个）");
							return writeToolResult(
								rows
									.map((row) => {
										const duty = row.members.find(
											(member) => member.partnerId === row.responderPartnerId,
										);
										const who = row.members.map((member) => member.name).join("、");
										const reply =
											row.responderKind === "everyone"
												? "不 @ 全员回"
												: row.responderKind === "mentions"
													? "只回点名"
													: duty
														? `值日 ${duty.name}`
														: "值日未设";
										return `${row.name} · ${row.members.length} 人（${who}）· ${reply}`;
									})
									.join("\n"),
							);
						}
						if (args.action === "create") {
							const name = (args.name ?? "").trim();
							if (!name) {
								return textToolResult(err("invalid_name", "create 需要 name（群名，≤40 字）"));
							}
							if (name.length > 40) {
								return textToolResult(err("invalid_name", "群名不超过 40 字"));
							}
							const memberNames = (args.members ?? []).map((value) => String(value));
							const resolved = resolvePartnersByName(memberNames, ctx.store);
							// 成员名解析失败是参数非法（重名 / 查无此人），文案里已经带可用清单，
							// 不塞进 data：data 是成功后的结构化结果，不是错误容器。
							if (!resolved.ok) {
								return textToolResult(
									err(
										resolved.error.includes("不止一位") ? "ambiguous_member" : "member_not_found",
										resolved.error,
									),
								);
							}
							const duty = resolvePartnerByName(args.responder, ctx.store);
							if (!duty.ok) {
								return textToolResult(
									err(
										duty.error.includes("不止一位") ? "ambiguous_responder" : "member_not_found",
										duty.error,
									),
								);
							}
							// 缺省值日 = 第一位成员（模型最常这么建：拉两个人，让先说的那位接话）
							const dutyId = duty.value?.id ?? resolved.value[0]?.id ?? "";
							const created = createGroupChecked(
								{
									name,
									memberIds: resolved.value.map((partner) => partner.id),
									responderKind: "member",
									responderPartnerId: dutyId,
									notice: args.notice ?? "",
								},
								ctx.store,
							);
							if (!created.ok) return textToolResult(err("bad_request", created.error));
							const who = created.value.members.map((member) => member.name).join("、");
							const dutyName =
								created.value.members.find(
									(member) => member.partnerId === created.value.responderPartnerId,
								)?.name ?? "第一位成员";
							return writeToolResult(
								`群组 ${created.value.name} 已建好：${who}；不 @ 时 ${dutyName} 回。` +
									"在群组页打开它就能说话（@名字 点名，@所有人 全员按顺序回）。",
							);
						}
						return textToolResult(err("invalid_action", "action 只能是 create / list"));
					},
				})
	return groupManage;
}

/** partner_self_session */
export function createPartnerSelfSessionTool(deps: PartnerToolDeps): ToolRegistration {
	const openSelfSession = deps.partnerSelfSession!;
	const partnerSelfSessionTool = defineTool({
					name: "partner_self_session",
					description:
						"给自己（当前会话所属的执事）另开一条新会话线：新线会出现在主人的会话选择器里，" +
						"人设、记忆、项目照旧共用，本线和其它线都不受影响。适合：当前这条线太长想另起一段、" +
						"或想开一段不带旧上下文的对话、或者要把一段话交给新线接着做。" +
						"不适合：只是普通追问（直接在这条线里说）、想换执事（用 partner_manage）、" +
						"在群聊 / 任务线程里（那里没有「自己的执事」，调用会被拒）。" +
						"新线开好后不会自动写任何话；可选 message 是你给新线的第一段交接话（≤2000 字），" +
						"会立刻投递进新线（带「[来自 X 的另一条线]」来源标记，不会看起来像主人说的）。" +
						"可选 title 给新线起名（≤80 字）。",
					parameters: Type.Object({
						title: Type.Optional(
							Type.String({
								description: "可选：新会话在会话选择器里的名字，≤80 字；不传就用首条消息自动命名",
							}),
						),
						message: Type.Optional(
							Type.String({
								description: `可选：开线后立刻投递进新线的第一段话，≤${SELF_SESSION_MESSAGE_LIMIT} 字；只是交接内容，不是主人说的话`,
							}),
						),
					}),
					execute: async (args, api) => {
						const internalId = Number(api.conversationId);
						const store = partnersStore();
						const link = (() => {
							try {
								return store.linkOfSession(internalId);
							} catch {
								return null;
							}
						})();
						if (!link) {
							return textToolResult(
								err(
									"not_partner_session",
									"这个会话不属于任何执事，不能给自己开新线（只有执事能给自己开）。",
									"让执事在自己的会话里开；主对话不代开。",
								),
							);
						}
						if (link.partnerId === CHIEF_PARTNER_ID) {
							return textToolResult(
								err(
									"not_partner_session",
									"这是总管，不是执事；这个工具只给执事开自己的会话线。",
									"总管要开副会话，在界面的会话选择器里新建。",
								),
							);
						}
						const isGroup = link.role === "group" || store.isGroupSession(internalId);
						if (isGroup) {
							return textToolResult(
								err(
									"not_partner_session",
									"这是群会话，不能从群里给某个成员开新线。",
									"回到这个执事自己的会话里再开。",
								),
							);
						}
						if (link.role !== "canonical" && link.role !== "side") {
							return textToolResult(
								err(
									"not_partner_session",
									"这是任务线程（例行 / 课题专线），不能从这里开新会话线。",
									"回到这个执事的主会话或副会话里再开。",
								),
							);
						}
						const title = args.title?.trim();
						if (title && [...title].length > 80) {
							return textToolResult(err("bad_request", "新会话标题最多 80 字。", "把标题改短，或干脆不传。"));
						}
						const message = args.message?.trim();
						if (message && [...message].length > SELF_SESSION_MESSAGE_LIMIT) {
							return textToolResult(
								err(
									"bad_request",
									`交接话最多 ${SELF_SESSION_MESSAGE_LIMIT} 字。`,
									"压成要点，或者先把长文写进文件再让新线去读。",
								),
							);
						}
						// 交接话给了、标题没给：用首行当标题（≤40 字，与 renameChat 的 80 字口径同一把尺）。
						const resolvedTitle = title || (message ? titleFromMessage(message) : "");
						const partnerName = store.get(link.partnerId)?.name?.trim() || "执事";
						let created: { conversationId: string; messageError?: { code: string; message: string } } | null = null;
						try {
							created = await openSelfSession({
								partnerId: link.partnerId,
								...(resolvedTitle ? { title: resolvedTitle } : {}),
								...(message
									? { message: selfSessionHandoffBody(partnerName, message) }
									: {}),
							});
						} catch (error) {
							const detail = error instanceof Error ? error.message : String(error);
							return textToolResult(err("failed", `开会话失败：${detail.slice(0, 200)}`));
						}
						if (!created) {
							return textToolResult(
								err(
									"session_create_failed",
									"没开成新会话：副会话开关可能关着，或这个执事已停用。",
									"让主人在 设置 → 插件 里确认「执事体系」和「副会话」都开着；执事停用的话先在执事页启用。",
								),
							);
						}
						const failed = created.messageError;
						return writeToolResult(
							`新会话线已开好（${created.conversationId}）。主人在会话选择器里能看到它；本线不受影响。` +
								(message
									? failed
										? `但那句交接话没投递进去（message_failed：${failed.message}）——新线本身开好了，那句话可以在这条新线里重新说。`
										: "那段交接话已投递进新线，前面带着来源标记，不像主人说的。"
									: "新线里现在还没有任何话。"),
							{
								conversationId: created.conversationId,
								...(message && !failed ? { messageDelivered: true } : {}),
								...(failed ? { message_failed: failed } : {}),
							},
						);
					},
				})
	return partnerSelfSessionTool;
}
