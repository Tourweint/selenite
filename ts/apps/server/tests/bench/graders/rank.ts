/**
 * rank grader：`expect.recordId` 在有序结果里的排名（index + 1）≤ `expect.maxRank`。
 *
 * 结果取 `output.list`（数组，按相关度降序）；没找到记 `detail.rank = null` 并判失败。
 * `maxRank` 缺省 5（方案 §3.2：5/16 两档）。
 */

import type { GradeInput, GradeResult } from "./exact.ts";

export const DEFAULT_MAX_RANK = 5;

function toList(output: any): string[] | null {
  if (Array.isArray(output)) return output.map((v) => String(v));
  if (output && typeof output === "object" && Array.isArray(output.list)) {
    return output.list.map((v: any) => String(v));
  }
  return null;
}

export function grade({ expect, output }: GradeInput): GradeResult {
  const recordId = expect?.recordId;
  const rawMax = expect?.maxRank;
  const maxRank = typeof rawMax === "number" && Number.isFinite(rawMax) ? rawMax : DEFAULT_MAX_RANK;

  if (typeof recordId !== "string" || recordId.length === 0) {
    return { passed: false, detail: { reason: "expect.recordId is required", maxRank } };
  }

  const list = toList(output);
  if (!list) {
    return { passed: false, detail: { reason: "output.list (ordered ids) is required", recordId, maxRank } };
  }

  const index = list.indexOf(recordId);
  const rank = index >= 0 ? index + 1 : null;
  return {
    passed: rank !== null && rank <= maxRank,
    detail: { recordId, rank, maxRank, size: list.length },
  };
}
