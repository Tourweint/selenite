import { scopeKey, type MemoryKind, type MemoryScope, type Veracity } from "@lifediary/memory";
import { CHIEF_PARTNER_ID } from "./partner-contract.ts";

/**
 * 记忆归属（2026-12-23 总管记忆拆分）——纯函数，不碰任何库。
 *
 * 参照人的记忆把「归谁」和「是什么」分开：
 * - 公共语义（共享事实层 `global`）：用户明说、长期成立的事实 / 人事物 / 偏好 / 规矩 / 经验，
 *   总管和所有执事都该知道；
 * - 个人心智模型（总管私有 `partner:chief`）：总管自己经历、观察、推断、形成的印象，
 *   只总管读得到、召回到；
 * - 执事私有 `partner:<id>`：该执事自己的经历与印象（口径不变）。
 *
 * 刻意复用 `partner:chief` 键空间（`partners` 表里本来就有 chief 这一行，四层 / 每晚整理 /
 * 提升共享 / FTS 全线已认 `partner:<id>`），但**不改** `resolvePartnerScope`：
 * 它还被人格开关、proactive、结算钩子等「是不是执事会话」的判断共用。
 *
 * 回滚开关：`CHIEF_MEMORY_PRIVATE=false|0|off` → 总管回到旧口径（读写 `global` + `session`）。
 */

/** 总管私有记忆的 scope（键空间复用执事格式）。 */
export const CHIEF_MEMORY_SCOPE: MemoryScope = { type: "partner", id: CHIEF_PARTNER_ID };
export const CHIEF_MEMORY_SCOPE_KEY = `partner:${CHIEF_PARTNER_ID}`;

/** 总管私有记忆是否启用（纯 env 活读，默认开）。 */
export function chiefMemoryPrivateEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	const raw = (env.CHIEF_MEMORY_PRIVATE ?? "").trim().toLowerCase();
	return raw !== "false" && raw !== "0" && raw !== "off";
}

/** 这个归属 scope 是不是总管私有。 */
export function isChiefOwner(scope: MemoryScope | null | undefined): boolean {
	return scope?.type === "partner" && scope.id === CHIEF_PARTNER_ID;
}

/** 一条待写入记忆的归属判据（抽取候选 / 显式 remember / 答案沉淀共用）。 */
export interface MemoryCandidate {
	kind: MemoryKind;
	veracity: Veracity;
	source: string;
}

/** 长期成立的种类（换一次对话仍然成立）。episode / intention / work / impression 不算。 */
function isStableKind(kind: MemoryKind): boolean {
	return (
		kind === "preference" ||
		kind === "experience" ||
		kind === "contract" ||
		kind === "fact" ||
		kind === "entity"
	);
}

/**
 * 这条是不是「公共语义」：用户明说（stated）且长期成立。
 *
 * - `source` 为 `user` / `taught`（显式 remember、用户立规矩）→ 一律算明说；
 * - 抽取候选（`extract:*`）与答案沉淀（`verified_answer`）看 `veracity === "stated"`；
 * - 推断（inferred）永远不算：总管的猜测不进共享层。
 */
export function isSharedFact(candidate: MemoryCandidate): boolean {
	if (candidate.source === "user" || candidate.source === "taught") return true;
	return candidate.veracity === "stated" && isStableKind(candidate.kind);
}

/** 总管会话的写入归属：公共语义 → `global`；其余 → 总管私有。 */
export function routeChiefWrite(candidate: MemoryCandidate): MemoryScope {
	return isSharedFact(candidate) ? { type: "global" } : CHIEF_MEMORY_SCOPE;
}

/**
 * 主题范围（2026-12-23 记忆原料分类处置）：本机环境与工具、还没登记进项目库的项目事实。
 *
 * 为什么用 `topic:<name>`：框架层早就有这个 scope 类型（`scopeKey` 直接支持），但一直没人用；
 * 借它承载「不是关于我、也不是某个已登记项目」的两类知识，既不用新增 scope 类型，
 * 也不会被项目逻辑（`project:` 的登记校验 / 孤儿扫描）误伤。
 *
 * 落在这两个范围里的条目**不进晋升池**（晋升只吃 `global`），也不会被当成「关于我」注入。
 * 回滚开关：`MEMORY_TOPIC_SCOPES=false|0|off` → 读写口径回到只有 global / 私有 / 项目。
 */
export const MEMORY_TOPIC_SCOPES = ["topic:local-env", "topic:unclassified-project"] as const;

/** 主题范围是否启用（纯 env 活读，默认开）。 */
export function memoryTopicScopesEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	const raw = (env.MEMORY_TOPIC_SCOPES ?? "").trim().toLowerCase();
	return raw !== "false" && raw !== "0" && raw !== "off";
}

/**
 * 一次会话能读到的记忆范围（scope key 列表）。
 *
 * - 真执事：`global` + `partner:<id>`（与改动前逐字一致，不加 session）；
 * - 总管：`global` + `partner:chief` + 本会话（会话键保留：存量未迁移的条目与回滚形态都还读得到）；
 * - `owner = null`（开关关 / 执事库读失败）：`global` + 本会话（改动前形态）；
 * - 主题范围（2026-12-23）：本机环境与未归类项目对所有会话可读（工具侧全权，注入侧另走 gated）。
 */
export function readScopeKeysOf(
	owner: MemoryScope | null,
	conversationId: number,
	env: NodeJS.ProcessEnv = process.env,
): string[] {
	const keys = ["global"];
	if (owner) keys.push(scopeKey(owner));
	if (!owner || isChiefOwner(owner)) keys.push(scopeKey({ type: "session", id: String(conversationId) }));
	if (memoryTopicScopesEnabled(env)) keys.push(...MEMORY_TOPIC_SCOPES);
	return keys;
}
