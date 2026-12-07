/**
 * 搜索工具工厂（2026-12-07 C 批：tools.ts 拆分 / agent::search 域）。
 * web_search 原文逐字搬来；由 tools.ts 在原注册位置调用。
 */
import { Type } from "@earendil-works/pi-ai";
import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import { err, ok } from "@lifediary/tools";
import { textToolResult } from "./tool-handler-common.ts";

import type { SearchModule } from "@lifediary/llm";
import { shapeWebSearchHits } from "./tool-handler-support.ts";

export interface SearchToolDeps {
	search?: SearchModule | null;
}


/** web_search */
export function createWebSearchTool(deps: SearchToolDeps): ToolRegistration {
	const search = deps.search!;
	const webSearchTool = defineTool({
					name: "web_search",
					description:
						"查公开网络资料拿事实（新闻、行情、论文、文档、政策），适合需要实时性或外部资料的问题。" +
						"不适合：内部文件（用 read）、闲聊、以及一次搜索就能答完却反复搜；一次能答就别多搜。" +
						"结果和问题对不上就如实说没查到，不要拿形似页面凑答案。",
					parameters: Type.Object({
						query: Type.String({ description: "搜索关键词或一句话问题" }),
						count: Type.Optional(
							Type.Number({ description: "返回条数 1..10，默认 5", minimum: 1, maximum: 10 }),
						),
					}),
					execute: async (args) => {
						const result = await search.webSearch(args.query, args.count);
						if (!result.ok) {
							// code 直接用适配层的稳定枚举（search_not_configured / upstream_error / bad_response）
							return textToolResult(
								err(
									result.error,
									result.message,
									result.error === "search_not_configured"
										? "告诉主人去 设置 → 模型 → 搜索 添加搜索源，别用推理冒充搜索。"
										: undefined,
								),
							);
						}
						if (result.hits.length === 0) {
							return textToolResult(ok({ count: 0, message: "没有找到相关结果。" }));
						}
						// 正常命中只回结构化的 hits（2026-11-25 起不再拼重复的 message）；
						// count 取裁剪后的条数，与 hits.length 始终一致。
						const hits = shapeWebSearchHits(result.hits);
						return textToolResult(ok({ count: hits.length, hits }));
					},
				})
	return webSearchTool;
}
