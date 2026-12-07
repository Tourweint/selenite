/**
 * 会话考古工具工厂（2026-12-07 C 批：tools.ts 拆分 / agent::session 域）。
 * recall_sessions 原文逐字搬来；由 tools.ts 在原注册位置调用。
 */
import { Type } from "@earendil-works/pi-ai";
import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import { err, ok } from "@lifediary/tools";
import { textToolResult } from "./tool-handler-common.ts";

import type { SessionSearchHit } from "@lifediary/agent/agent/session-search.ts";

export interface SessionToolDeps {
	recallSessions?: ((query: string, options: { days?: number; limit?: number; excludeInternalId?: number }) => Promise<SessionSearchHit[]>) | null;
}


/** recall_sessions */
export function createRecallSessionsTool(deps: SessionToolDeps): ToolRegistration {
	const searchSessions = deps.recallSessions!;
	const recallSessionsTool = defineTool({
					name: "recall_sessions",
					description:
						"在**以前所有对话的原文**里找一句话（含执事会话、群聊、任务专线）。" +
						"记忆想不起来、或者要确认「上次是不是聊过这件事」时用它；只读，不改任何东西。" +
						"返回会话标题、时间和命中处前后各约 100 字；查不到就返回空。",
					parameters: Type.Object({
						query: Type.String({ description: "要找的内容，至少 2 个字；用关键词或一句话" }),
						days: Type.Optional(
							Type.Number({
								description: "只搜最近多少天，默认 30",
								minimum: 1,
								maximum: 365,
							}),
						),
						limit: Type.Optional(
							Type.Number({ description: "最多返回几条，默认 5", minimum: 1, maximum: 20 }),
						),
					}),
					execute: async (args, api) => {
						let hits: SessionSearchHit[];
						try {
							hits = await searchSessions(args.query, {
								...(args.days === undefined ? {} : { days: args.days }),
								...(args.limit === undefined ? {} : { limit: args.limit }),
								// 当前会话不搜：内容已在本轮上下文里，命中自己的话只是回声（2026-11-26）
								excludeInternalId: Number(api.conversationId),
							});
						} catch (error) {
							// 只记原因，不记 query 原文（日志纪律）
							const detail = error instanceof Error ? error.message : String(error);
							console.warn(`[recall_sessions] 检索失败: ${detail.slice(0, 200)}`);
							return textToolResult(
								err("recall_failed", "会话检索这次没跑成。", "换个关键词再试；还不行就明说查不了，不要编。"),
							);
						}
						// 只记字数与条数，不记 query 原文与正文（D8 / 日志纪律）
						console.log(`[recall_sessions] q=${args.query.length}字 hits=${hits.length}`);
						if (hits.length === 0) {
							return textToolResult(
								ok({ count: 0, hits, message: "没有找到相关的对话记录。" }),
							);
						}
						return textToolResult(
							ok({
								count: hits.length,
								hits,
								message: hits
									.map((hit) => {
										const when = hit.at
											? new Date(hit.at).toISOString().slice(0, 10)
											: "日期未知";
										return `- ${when}｜${hit.title || "（无标题）"}（${hit.conversationId}）\n  …${hit.snippet}…`;
									})
									.join("\n"),
							}),
						);
					},
				})
	return recallSessionsTool;
}
