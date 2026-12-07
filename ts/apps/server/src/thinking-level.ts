import { ThinkingLevelSchema, type ThinkingLevel } from "@lifediary/shared";

/** 新体 `{thinking}` 优先；没有就按旧体 `{mode}` 映射（2026-11-04 思考档位 D4） */
export function parseThinkingLevel(body: { thinking?: unknown; mode?: unknown } | null): ThinkingLevel | null {
  if (typeof body?.thinking === "string") {
    const parsed = ThinkingLevelSchema.safeParse(body.thinking.trim().toLowerCase());
    return parsed.success ? parsed.data : null;
  }
  const legacy = typeof body?.mode === "string" ? body.mode.trim().toLowerCase() : "";
  if (legacy === "fast") return "off";
  if (legacy === "deep") return "high";
  return null;
}
