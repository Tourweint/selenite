/**
 * absent grader：**不该被想起来**的记录不得出现在前 `maxRank` 名（“该忘的 / 无关的”效果指标）。
 *
 * 与 `rank` 同一套输出口径（`output.list` 有序 id 列表），断言方向相反：
 * - `expect.forbiddenIds?: string[]`：这些 id（已 superseded / archived / 过期 / 噪声）不能进前 maxRank；
 * - `expect.requireEmpty?: boolean`：列表必须为空（无关问题不该召回任何记忆）。
 * 两个断言至少给一个；都不给判失败（fail-closed）。`maxRank` 缺省 5。
 * `detail` 不放顶层 `rank` 字段：报告 `metrics.hit5/hit16` 只统计 `rank` grader 的排名。
 */

import type { GradeInput, GradeResult } from "./exact.ts";
import { DEFAULT_MAX_RANK } from "./rank.ts";

function toList(output: any): string[] | null {
  if (Array.isArray(output)) return output.map((v) => String(v));
  if (output && typeof output === "object" && Array.isArray(output.list)) {
    return output.list.map((v: any) => String(v));
  }
  return null;
}

export function grade({ expect, output }: GradeInput): GradeResult {
  const rawMax = expect?.maxRank;
  const maxRank = typeof rawMax === "number" && Number.isFinite(rawMax) ? rawMax : DEFAULT_MAX_RANK;
  const forbidRaw: any[] = Array.isArray(expect?.forbiddenIds) ? expect.forbiddenIds : [];
  const forbiddenIds = forbidRaw.map((id) => String(id)).filter((id) => id.length > 0);
  const requireEmpty = expect?.requireEmpty === true;
  const hasAssertion = forbiddenIds.length > 0 || requireEmpty;

  if (!hasAssertion) {
    return { passed: false, detail: { reason: "expect.forbiddenIds or expect.requireEmpty is required", maxRank } };
  }

  const list = toList(output);
  if (!list) {
    return { passed: false, detail: { reason: "output.list (ordered ids) is required", maxRank } };
  }

  const top = list.slice(0, Math.max(0, Math.floor(maxRank)));
  const forbidden = new Set(forbiddenIds);
  const appeared = top
    .map((id, index) => ({ id, position: index + 1 }))
    .filter((entry) => forbidden.has(entry.id));

  const forbiddenPassed = appeared.length === 0;
  const emptyPassed = !requireEmpty || list.length === 0;

  return {
    passed: forbiddenPassed && emptyPassed,
    detail: {
      maxRank,
      size: list.length,
      ...(forbiddenIds.length > 0 ? { forbiddenIds, appeared } : {}),
      ...(requireEmpty ? { requireEmpty: true, top: top.slice(0, 5) } : {}),
    },
  };
}
