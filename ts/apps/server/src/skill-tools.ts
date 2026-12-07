/**
 * 技能类工具工厂（2026-12-07 C 批：tools.ts 拆分 / agent::skill 域）。
 * skill / save_skill_advice 原文逐字搬来；由 tools.ts 在原注册位置调用。
 */
import { Type } from "@earendil-works/pi-ai";
import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import { err, ok } from "@lifediary/tools";
import { textToolResult } from "./tool-handler-common.ts";

import { CHIEF_PARTNER_ID, COMPANIONS_ENABLED } from "@lifediary/agent/partner-contract.ts";
import { effectivePartnerIdOfSession, partnersStore } from "@lifediary/agent/partner-rows.ts";
import { recordSkillUse, type SkillStore, type SkillAdviceSaveResult } from "@lifediary/skills";

export interface SkillToolDeps {
	skills?: SkillStore | null;
	skillOwnerOf?: (conversationId: number) => string | null | Promise<string | null>;
	skillAdviceSave?: ((items: Record<string, string[]>) => SkillAdviceSaveResult) | null;
}


/** skill */
export function createSkillTool(deps: SkillToolDeps): ToolRegistration {
	const skills = deps.skills!;
	const skillTool = defineTool({
					name: "skill",
					description:
						"取一份技能手册（完整流程）。会话的 skills 索引里列出了可用技能；" +
						"要按某个流程引导对方时，先调它拿到手册，再照着做。",
					parameters: Type.Object({
						name: Type.String({ description: "技能名，必须是索引里列出的名字" }),
					}),
					execute: async (args, context) => {
						// 2026-11-15 按人可见：执事会话用真实 uuid；主对话用 effective（= chief）。
						// 2026-11-21：worker 会话由装配层给保留键 `worker`，普通助手有自己的技能勾选。
						// 读不到就当无 partner（只走全局启停位），别让技能工具把整轮弄哑。
						let partnerId: string | null = null;
						try {
							partnerId = deps.skillOwnerOf
								? await deps.skillOwnerOf(Number(context.conversationId))
								: COMPANIONS_ENABLED
									? effectivePartnerIdOfSession(partnersStore(), Number(context.conversationId))
									: null;
						} catch {
							partnerId = null;
						}
						// 2026-11-30 P6：按**本会话首轮冻结的索引**取手册（列了就能取、没列就取不到），
						// 与 system 里的技能索引同一份过滤；启停位 / 按人开关的变化只影响新会话。
						const manual = skills.manual(args.name, partnerId, Number(context.conversationId));
						if (!manual) {
							// 2026-11-26：失败就只回失败。不再列可用技能（索引每轮都在 system 里），
							// 也不带下一步提示——技能名对不上时模型自己看索引。
							return textToolResult(
								err("skill_not_found", `没有叫「${args.name}」的技能。`),
							);
						}
						// 取到才计数（2026-11-10 批 17 §四）：拿不到手册不算使用。
						recordSkillUse(args.name);
						return textToolResult(ok({ name: args.name, message: manual }));
					},
				})
	return skillTool;
}

/** save_skill_advice */
export function createSaveSkillAdviceTool(deps: SkillToolDeps): ToolRegistration {
	const saveAdvice = deps.skillAdviceSave!;
	const saveSkillAdviceTool = defineTool({
					name: "save_skill_advice",
					description:
						"把技能分类评估的结果一次性写进建议快照（设置页的三栏与频率就是读它）。" +
						"只在主人让你评估技能库、并且你已经逐条判断完之后调用一次。" +
						"清单里没评估到的技能不会被覆盖——快照会保留它们原来的建议。" +
						"它不改变任何技能的开关：主人会回设置页自己决定采纳哪些。",
					parameters: Type.Object({
						items: Type.Record(
							Type.String(),
							Type.Array(Type.String(), { maxItems: 3, minItems: 3 }),
							{
								description:
									"技能名 → [bucket, frequency, reason] 三元素数组。" +
									"bucket: keep(建议开启)|scene(按场景)|skip(建议不开)；" +
									"frequency: daily|weekly|monthly|rare（rare 应配 skip）；reason ≤20 字",
							},
						),
					}),
					execute: async (args) => {
						const result = saveAdvice(args.items);
						if (!result.ok) {
							return textToolResult(err(result.error, result.message, result.hint));
						}
						const { saved, kept } = result;
						return textToolResult(
							ok({
								saved,
								kept,
								message:
									`已存 ${saved} 条建议${kept ? `（另保留快照里原有 ${kept} 条未被本次清单覆盖）` : ""}。` +
									"主人可以回设置页技能页查看分栏并采纳。",
							}),
						);
					},
				})
	return saveSkillAdviceTool;
}
