/**
 * keyword grader：`expect.facts` 的命中比例 ≥ `expect.minHit`（默认 0.67）。
 *
 * 命中 = 事实文本（trim + casefold 后）是输出文本的子串。空 facts 判失败（fail-closed），
 * 避免没有断言的 case 永远通过。`detail.missing` 列出未命中的事实，便于看报告定位。
 */

import { outputText, type GradeInput, type GradeResult } from "./exact.ts";

export const DEFAULT_MIN_HIT = 0.67;

export function grade({ expect, output }: GradeInput): GradeResult {
  const rawFacts: any[] = Array.isArray(expect?.facts) ? expect.facts : [];
  const facts = rawFacts.map((f) => String(f)).filter((f) => f.trim().length > 0);
  const rawMin = expect?.minHit;
  const minHit = typeof rawMin === "number" && Number.isFinite(rawMin) ? rawMin : DEFAULT_MIN_HIT;

  if (facts.length === 0) {
    return { passed: false, detail: { reason: "expect.facts is empty", minHit } };
  }

  const text = outputText(output).toLowerCase();
  const hitSet = new Set(facts.filter((fact) => text.includes(fact.trim().toLowerCase())));
  const ratio = hitSet.size / facts.length;
  const missing = facts.filter((fact) => !hitSet.has(fact));

  return {
    passed: ratio >= minHit,
    detail: {
      hitRatio: round(ratio),
      hits: hitSet.size,
      total: facts.length,
      minHit,
      missing,
    },
  };
}

function round(value: number, digits = 4): number {
  const base = 10 ** digits;
  return Math.round(value * base) / base;
}
