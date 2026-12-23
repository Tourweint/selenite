/**
 * 维护类工具（2026-12-01，系统工具面扩展 §4）
 *
 * 三个会改变状态、但不需要写文件 / 起进程的维护动作：
 * - `memory_delete`：硬删一条记忆；
 * - `memory_supersede`：把一条记忆标为过时（不删，退出默认召回）；
 * - `context_compact`：手动压缩当前会话上下文（受理即回任务 id）。
 *
 * 依赖方向：本模块不静态 import agent/（会绕成 tools → 维护工具 → agent → lifecycle → tools
 * 的环）。`context_compact` 需要的 agent 侧实现放在 execute 里**动态 import**，调用时模块早已
 * 加载，不存在顶层循环。
 *
 * 记忆写操作用注入的 `deps.memory`，不动态 import `agent/session-index.ts` 的
 * `forgetMemory` / `supersedeMemory`：生产装配里两者是同一个引擎实例
 * （`agent/lifecycle-harness.ts` 的 `createTools({ memory: memoryEngine, ... })`），
 * 行为逐字节等价；而单测注入替身时，封装读到的是模块级引擎（`MEMORY_ENABLED=false` → null），
 * 删除 / 取代永远失败，没法验证 scope 内成功路径。
 *
 * 权限（destructive / critical / WRITE_TOOLS / DEFAULT_CRITICAL_TOOLS）由装配层的
 * `tool-capability.ts` 声明，本模块只管工具定义与执行。
 */
import { Type } from "typebox";
import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import { type MemoryEngine, type MemoryScope } from "@lifediary/memory";
// 纯函数模块（只依赖 memory + partner-contract 的常量），静态 import 不会绕出
// tools → 维护工具 → agent → lifecycle → tools 的环。
import { readScopeKeysOf } from "@lifediary/agent/memory-ownership.ts";
import { encodeToolResult, err, ok, type ToolResult } from "@lifediary/tools";

/** 工具输出统一一行 JSON；与 tools.ts / query-tools.ts 的同名局部 helper 同形（3 行，不值得反向 import 造环）。 */
function textToolResult<T>(value: ToolResult<T>) {
	return { output: [{ type: "text" as const, text: encodeToolResult(value) }] };
}

export interface MaintenanceToolDeps {
	memory: MemoryEngine | null;
	scopeOf: (conversationId: number) => MemoryScope;
	/**
	 * 记忆归属（2026-12-23 总管记忆拆分）：总管 / 主对话 → `partner:chief`，真执事 → `partner:<id>`。
	 * 不传或返回 null = 旧口径（global + 本会话）。
	 */
	ownerScopeOf?: (conversationId: number) => MemoryScope | null;
}

/**
 * 当前会话可见的记忆范围（与 memory_list / memory_get 同口径；2026-12-23 归属）：
 * 真执事 = global + partner:<id>；总管 = global + partner:chief + 本会话；未注入归属 = global + 本会话。
 */
function visibleScopesOf(owner: MemoryScope | null, conversationId: number): Set<string> {
	return new Set(readScopeKeysOf(owner, conversationId));
}

/** 取一条记忆并校验它在可见范围内；不存在或越界都返回 null（调用方统一按 memory_not_found 处理）。 */
function recordInScope(
	memory: MemoryEngine,
	id: string,
	visible: Set<string>,
) {
	const record = memory.getRecord(id);
	return record && visible.has(record.scope) ? record : null;
}

export function createMaintenanceTools(deps: MaintenanceToolDeps): ToolRegistration[] {
	const { memory } = deps;

	const memoryDelete = defineTool({
		name: "memory_delete",
		description:
			"删除一条长期记忆（硬删，不可恢复），只作用于本机内置记忆库。确认某条记忆记错了、不该继续留下时用；" +
			"只是过时、有新内容替代时用 memory_supersede，不要删。只能删当前会话可见范围" +
			"（全局 + 当前执事/会话）内的条目。外部接入库当前没有暴露删改工具。",
		parameters: Type.Object({
			id: Type.String({ description: "memory_list / memory_get 返回的记忆 id" }),
		}),
		execute: async (args, api) => {
			if (!memory) {
				return textToolResult(
					err("memory_disabled", "记忆库未启用（MEMORY_ENABLED=false 或初始化失败）。"),
				);
			}
			const id = String(args.id ?? "").trim();
			if (!id) return textToolResult(err("bad_request", "id 不能为空。"));
			const visible = visibleScopesOf(
				deps.ownerScopeOf?.(Number(api.conversationId)) ?? null,
				Number(api.conversationId),
			);
			const target = recordInScope(memory, id, visible);
			if (!target) {
				return textToolResult(
					err(
						"memory_not_found",
						`没有找到记忆「${id}」（或不在当前会话可见范围）。`,
						"先用 memory_list 确认 id 和范围。",
					),
				);
			}
			if (target.kind === "contract") {
				return textToolResult(
					err(
						"contract_locked",
						"契约级记忆只能由人在记忆页作废 / 恢复，模型不能删除。",
						"告诉主人去 设置 → 注入 → 记忆索引 里处理这条契约。",
					),
				);
			}
			if (!memory.forget(id)) {
				return textToolResult(
					err(
						"memory_not_found",
						`记忆「${id}」已经不存在（可能刚被别处删掉）。`,
						"重新 memory_list 确认当前还有哪些条目。",
					),
				);
			}
			return textToolResult(ok({ id, deleted: true }));
		},
	});

	const memorySupersede = defineTool({
		name: "memory_supersede",
		description:
			"把一条记忆标记为过时（不删除，只是退出默认召回，历史链仍可查），只作用于本机内置记忆库。被新事实取代时用；" +
			"有替代条目就传 byId，只是单纯下线就省略。只能操作当前会话可见范围" +
			"（全局 + 当前执事/会话）内的条目，byId 也必须在该范围内。外部接入库当前没有暴露删改工具。",
		parameters: Type.Object({
			id: Type.String({ description: "要标为过时的记忆 id" }),
			byId: Type.Optional(
				Type.String({ description: "取代它的新记忆 id；省略 = 只下线，没有替代者" }),
			),
		}),
		execute: async (args, api) => {
			if (!memory) {
				return textToolResult(
					err("memory_disabled", "记忆库未启用（MEMORY_ENABLED=false 或初始化失败）。"),
				);
			}
			const id = String(args.id ?? "").trim();
			if (!id) return textToolResult(err("bad_request", "id 不能为空。"));
			const byId =
				typeof args.byId === "string" && args.byId.trim() ? args.byId.trim() : null;
			const visible = visibleScopesOf(
				deps.ownerScopeOf?.(Number(api.conversationId)) ?? null,
				Number(api.conversationId),
			);
			const target = recordInScope(memory, id, visible);
			if (!target) {
				return textToolResult(
					err(
						"memory_not_found",
						`没有找到记忆「${id}」（或不在当前会话可见范围）。`,
						"先用 memory_list 确认 id 和范围。",
					),
				);
			}
			if (target.kind === "contract") {
				return textToolResult(
					err(
						"contract_locked",
						"契约级记忆只能由人在记忆页作废 / 恢复，模型不能标为过时。",
						"告诉主人去 设置 → 注入 → 记忆索引 里处理这条契约。",
					),
				);
			}
			if (byId !== null) {
				if (byId === id || !recordInScope(memory, byId, visible)) {
					return textToolResult(
						err(
							"memory_not_found",
							`没有找到替代记忆「${byId}」（或不在当前会话可见范围）。`,
							"byId 不能指向自己；只想下线就省略 byId。",
						),
					);
				}
			}
			if (!memory.supersede(id, byId)) {
				return textToolResult(
					err(
						"memory_not_found",
						`记忆或替代者「${byId ?? id}」已经不存在（可能刚被删掉）。`,
						"重新 memory_list 确认当前还有哪些条目。",
					),
				);
			}
			return textToolResult(ok({ id, byId }));
		},
	});

	const contextCompact = defineTool({
		name: "context_compact",
		description:
			"手动压缩当前会话的上下文：把较早的对话压成摘要、释放窗口，之后还能继续聊。" +
			"上下文快满了、或主人明确要求现在整理时用；受理即返回任务 id，不等压缩完成。",
		parameters: Type.Object({
			instructions: Type.Optional(
				Type.String({ description: "可选：压缩时保留什么的简短指令，最多 2000 字" }),
			),
		}),
		execute: async (args, api) => {
			const instructions =
				typeof args.instructions === "string" ? args.instructions.trim() : "";
			// 长度在 execute 里校验：既给模型可行动的中文错误，也不依赖装配层的 schema 校验。
			if (instructions.length > 2_000) {
				return textToolResult(
					err(
						"bad_request",
						`instructions 最多 2000 字（当前 ${instructions.length} 字）。`,
						"压成一句简短指令，比如「保留决定和未完成事项」。",
					),
				);
			}
			const [{ getHarness }, { CTX }] = await Promise.all([
				import("@lifediary/agent/agent/lifecycle.ts"),
				import("@lifediary/agent/agent/shared.ts"),
			]);
			const conversation = await (await getHarness()).conversation(
				Number(api.conversationId) as never,
				CTX,
			);
			if (!conversation) {
				return textToolResult(
					err(
						"context_unavailable",
						"当前会话还读不到上下文（会话可能不存在或尚未打开）。",
					),
				);
			}
			const taskId = await conversation.compact(instructions || undefined, CTX);
			return textToolResult(ok({ taskId }));
		},
	});

	return [memoryDelete, memorySupersede, contextCompact];
}
