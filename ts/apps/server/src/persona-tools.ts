/**
 * 人设读写工具（2026-12-01，系统工具面扩展 §2）
 *
 * 为什么单独成模块而不是塞进 tools.ts：人设是「看不见但到处生效」的提示词，
 * 读写口径必须窄、可审计——只碰 SOUL / 岗位契约 / 纪律覆盖 / 全局「关于我」四份正文，
 * 不把任意设置面暴露给模型（方案 §2 末尾的取舍）。
 *
 * 为什么无 deps、直接用 partnersStore()：三件工具都只依赖存储与开关，没有会话 / Harness
 * 语义；保持无参工厂，装配层（tools.ts）接线时不用为它造依赖，测试也能直接调 execute。
 *
 * 依赖方向：本模块不 import tools.ts（会绕成 tools → persona-tools → tools 的环），
 * 工具结果编码用 tool-result.ts 的同一份契约，`textToolResult` 三行自写。
 */
import { Type } from "@earendil-works/pi-ai";
import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import { CHIEF_PARTNER_ID, PARTNER_SLOT_LIMIT, partnerContractEnabled, partnerDisciplineEditEnabled } from "@lifediary/agent/partner-contract.ts";
import { partnersStore } from "@lifediary/agent/partner-rows.ts";
import type { PartnerRow } from "@lifediary/agent/partner-types.ts";
import { encodeToolResult, err, ok, type ToolResult } from "@lifediary/tools";
import {
	USER_PROFILE_LIMIT,
	readUserProfile,
	userProfileEnabled,
	writeUserProfile,
} from "@lifediary/agent/user-profile.ts";

/** 与 tools.ts / query-tools.ts 的同名局部 helper 同形（3 行，不值得反向 import 造环）。 */
function textToolResult<T>(value: ToolResult<T>) {
	return { output: [{ type: "text" as const, text: encodeToolResult(value) }] };
}

type PersonaReadField = "soul" | "contract" | "discipline" | "profile" | "all";
type PersonaWriteField = "soul" | "contract" | "discipline";

const READ_FIELDS: readonly PersonaReadField[] = [
	"soul",
	"contract",
	"discipline",
	"profile",
	"all",
];
const WRITE_FIELDS: readonly PersonaWriteField[] = ["soul", "contract", "discipline"];

/**
 * 目标解析：id 优先，其次名字（大小写不敏感、整名相等）。
 *
 * 为什么不用模糊匹配：名字只差一个字（「小记」/「小记二号」）时，模糊匹配会把正文写错人；
 * 人设写错是不可逆的（整段替换），宁可报 not_found 让模型改用 id。
 *
 * 省略 target = 当前会话归属人；没有归属（主对话 / worker / 群）回落总管——
 * 与方案 §2 的「总管回落 chief」一致，不用 effectivePartnerIdOfSession 是因为后者
 * 还受 CHIEF_PARTNER 开关影响，而这里要的是存储层的确定答案（查不到再报 not_found）。
 */
function targetOf(target: string | undefined, conversationId: number): PartnerRow | null {
	const store = partnersStore();
	const wanted = (target ?? "").trim();
	if (wanted) {
		const byId = store.get(wanted);
		if (byId) return byId;
		const lower = wanted.toLowerCase();
		return store.list().find((row) => row.name.toLowerCase() === lower) ?? null;
	}
	const owner = store.partnerIdOfSession(conversationId) ?? CHIEF_PARTNER_ID;
	return store.get(owner);
}

/** 只读摘要：给人设页同款的关键字段，不含正文（正文按 field 单独取）。 */
function partnerSummary(partner: PartnerRow) {
	return {
		id: partner.id,
		name: partner.name,
		domain: partner.domain,
		preset: partner.personaPreset,
		switches: partner.personaSwitches,
	};
}

function notFoundResult(target: string | undefined) {
	return textToolResult(
		err(
			"persona_not_found",
			target?.trim()
				? `没有找到执事「${target.trim()}」。`
				: "当前会话没有归属的执事，总管也未就位。",
			target?.trim() ? "用执事 id 或完整名字；先 persona_read 确认目标。" : undefined,
		),
	);
}

/** UTF-8 字节数：人设槽位与「关于我」都按字节限长，不是按字符。 */
function byteLength(content: string): number {
	return Buffer.byteLength(content, "utf8");
}

export function createPersonaTools(): ToolRegistration[] {
	const personaRead = defineTool({
		name: "persona_read",
		description:
			"读某个执事的人设正文：SOUL（性格与说话方式）、岗位契约、纪律覆盖，以及全局「关于我」。" +
			"target 省略 = 当前会话归属的执事（主对话 = 总管），也可用 id 或完整名字指定。" +
			"要改人设先用它看清现状；profile 是全局一份，与 target 无关。",
		parameters: Type.Object({
			target: Type.Optional(
				Type.String({
					description: "执事 id 或完整名字；省略 = 当前会话归属人（主对话 = 总管）",
				}),
			),
			field: Type.Optional(
				// 注意：typebox 的 Union 只认字面量元组；传 map 出来的数组会把静态类型收成 never。
				Type.Union(
					[
						Type.Literal("soul"),
						Type.Literal("contract"),
						Type.Literal("discipline"),
						Type.Literal("profile"),
						Type.Literal("all"),
					],
					{ description: "读哪一段，默认 all；profile = 全局「关于我」" },
				),
			),
		}),
		execute: async (args, api) => {
			const field = args.field ?? "all";
			if (!READ_FIELDS.includes(field)) {
				return textToolResult(
					err("bad_request", "field 只能是 soul / contract / discipline / profile / all。"),
				);
			}
			const partner = targetOf(args.target, Number(api.conversationId));
			if (!partner) return notFoundResult(args.target);

			const store = partnersStore();
			// profile 是全局一份（.data/user-profile.md），不随 target 变；其余三段读目标人家目录。
			const data: Record<string, unknown> = { partner: partnerSummary(partner) };
			if (field === "soul" || field === "all") data.soul = store.readSoulFromHome(partner.id);
			if (field === "contract" || field === "all") {
				data.contract = store.readContractFromHome(partner.id);
			}
			if (field === "discipline" || field === "all") {
				data.discipline = store.readDisciplineFromHome(partner.id);
			}
			if (field === "profile" || field === "all") data.profile = readUserProfile();
			return textToolResult(ok(data));
		},
	});

	const personaEdit = defineTool({
		name: "persona_edit",
		description:
			"整段替换某个执事的一类人设正文：soul / contract / discipline（不是追加）。" +
			"target 省略 = 当前会话归属的执事（主对话 = 总管）。只改目标执事的家目录文件，" +
			"不动别人的、也不动全局配置；下一轮生效。写前先 persona_read。",
		parameters: Type.Object({
			target: Type.Optional(
				Type.String({
					description: "执事 id 或完整名字；省略 = 当前会话归属人（主对话 = 总管）",
				}),
			),
			field: Type.Union(
				// 同上：字面量元组，别用 map 出来的数组（静态类型会塌成 never）。
				[Type.Literal("soul"), Type.Literal("contract"), Type.Literal("discipline")],
				{ description: "soul=身份正文 / contract=岗位契约 / discipline=纪律覆盖" },
			),
			content: Type.String({
				description: `新正文（整段替换），1–${PARTNER_SLOT_LIMIT} 字节（UTF-8）`,
			}),
		}),
		execute: async (args, api) => {
			const field = args.field;
			if (!WRITE_FIELDS.includes(field)) {
				return textToolResult(
					err("bad_request", "field 只能是 soul / contract / discipline。"),
				);
			}
			if (typeof args.content !== "string") {
				return textToolResult(err("bad_request", "content 必须是字符串。"));
			}
			// 空正文对三份文件都等于「删内容」：SOUL / 契约会变成空文件，纪律会直接删文件。
			// 清空是界面上的显式动作，不走模型工具（方案 §2「清空另说」）。
			if (!args.content.trim()) {
				return textToolResult(
					err("bad_request", "content 不能为空；清空人设文件请在界面上操作。"),
				);
			}
			if (byteLength(args.content) > PARTNER_SLOT_LIMIT) {
				return textToolResult(
					err("bad_request", `content 超过 ${PARTNER_SLOT_LIMIT} 字节上限（UTF-8）。`),
				);
			}
			// 开关先判：关着时不必再解析目标，错误码直接说明「这个能力没开」。
			if (field === "contract" && !partnerContractEnabled()) {
				return textToolResult(
					err("contract_disabled", "岗位契约功能已关闭（PARTNER_CONTRACT=false）。"),
				);
			}
			if (field === "discipline" && !partnerDisciplineEditEnabled()) {
				return textToolResult(
					err("discipline_disabled", "纪律覆盖功能已关闭（PARTNER_DISCIPLINE_EDIT=false）。"),
				);
			}
			const partner = targetOf(args.target, Number(api.conversationId));
			if (!partner) return notFoundResult(args.target);

			try {
				const store = partnersStore();
				if (field === "soul") {
					const version = store.bumpSoul(partner.id, args.content);
					return textToolResult(ok({ partnerId: partner.id, field, version }));
				}
				if (field === "contract") {
					const version = store.bumpContract(partner.id, args.content);
					return textToolResult(ok({ partnerId: partner.id, field, version }));
				}
				// 纪律覆盖不是身份：只写文件，不 bump 身份计数（与档案页同口径）。
				store.writeDisciplineToHome(partner.id, args.content);
				return textToolResult(ok({ partnerId: partner.id, field }));
			} catch (error) {
				const detail = error instanceof Error ? error.message : String(error);
				return textToolResult(err("write_failed", `写入失败：${detail}`));
			}
		},
	});

	const userProfileWrite = defineTool({
		name: "user_profile_write",
		description:
			"整段替换全局「关于我」（.data/user-profile.md）：所有会读它的 Agent 每轮固定注入。" +
			`content 是整段正文，0–${USER_PROFILE_LIMIT} 字节；空串 = 清空。只在主人明确要求更新长期背景时用，` +
			"不要把临时对话内容写进去。",
		parameters: Type.Object({
			content: Type.String({
				description: `整段正文，0–${USER_PROFILE_LIMIT} 字节（UTF-8）；空串 = 清空`,
			}),
		}),
		execute: async (args) => {
			if (!userProfileEnabled()) {
				return textToolResult(
					err("user_profile_disabled", "「关于我」已关闭（USER_PROFILE_ENABLED=false）。"),
				);
			}
			if (typeof args.content !== "string") {
				return textToolResult(err("bad_request", "content 必须是字符串。"));
			}
			// 与 PUT 端点同一口径：trim 后落盘，空串 = 删文件。
			const content = args.content.trim();
			if (byteLength(content) > USER_PROFILE_LIMIT) {
				return textToolResult(
					err("bad_request", `content 超过 ${USER_PROFILE_LIMIT} 字节上限。`),
				);
			}
			try {
				writeUserProfile(content);
			} catch (error) {
				const detail = error instanceof Error ? error.message : String(error);
				return textToolResult(err("write_failed", `写入失败：${detail}`));
			}
			return textToolResult(ok({ chars: content.length }));
		},
	});

	return [personaRead, personaEdit, userProfileWrite];
}
