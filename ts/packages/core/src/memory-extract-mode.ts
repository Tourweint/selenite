/**
 * 记忆抽取档位（2026-12-06 从 apps/server/src/memory-extract.ts 抽出）。
 *
 * 纯 env 读取：agent 的 memoryEngine 在模块初始化时就要取档，不能依赖端口注入。
 */

import { flagValue } from "./flags.ts";

export type MemoryExtractMode = "auto" | "llm" | "rule" | "off";

export function memoryExtractMode(env: NodeJS.ProcessEnv = process.env): MemoryExtractMode {
	const raw = flagValue("MEMORY_EXTRACT", env).trim().toLowerCase();
	if (raw === "off") return "off";
	return raw === "rule" || raw === "llm" ? raw : "auto";
}
