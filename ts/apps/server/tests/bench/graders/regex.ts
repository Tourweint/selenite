/**
 * regex grader（2026-12-06 P0 收口：恢复原压缩基准的 OR-of-AND 语义）。
 *
 * - `expect.patterns?: string[]`：每条正则都要命中（全 AND）。
 * - `expect.anyOf?: string[][]`：外层 `some`、内层每组正则 `every`（任一组全命中即通过）。
 *   `expect.groups` 是同形状的旧名别名（数组的数组），为兼容旧数据集保留。
 * - 两者同时存在：`patterns` 必须先全过，`anyOf` 再任一组成立。
 * - 两者都没有：判 false（fail-closed）。
 * - 正则写错不抛异常，记该条未命中并带 `error`（数据问题在报告里可见，不炸整批）。
 */

import { outputText, type GradeInput, type GradeResult } from "./exact.ts";

interface PatternResult {
  pattern: string;
  matched: boolean;
  error?: string;
}

function matchOne(pattern: string, text: string): PatternResult {
  try {
    const re = new RegExp(pattern);
    return { pattern, matched: re.test(text) };
  } catch (err: any) {
    return { pattern, matched: false, error: err?.message ?? String(err) };
  }
}

function toStringList(value: unknown): string[] {
  return Array.isArray(value) ? value.map((p) => String(p)) : [];
}

export function grade({ expect, output }: GradeInput): GradeResult {
  const patterns = toStringList(expect?.patterns);
  const rawAnyOf = Array.isArray(expect?.anyOf)
    ? expect.anyOf
    : Array.isArray(expect?.groups)
      ? expect.groups
      : undefined;

  if (patterns.length === 0 && rawAnyOf === undefined) {
    return { passed: false, detail: { reason: "expect.patterns or expect.anyOf is required" } };
  }

  const text = outputText(output);
  const matches = patterns.map((p) => matchOne(p, text));

  let anyOf: Array<{ passed: boolean; hit: number; total: number; patterns: PatternResult[] }> | undefined;
  if (rawAnyOf !== undefined) {
    anyOf = rawAnyOf.map((group: unknown) => {
      const groupPatterns = toStringList(group);
      const results = groupPatterns.map((p) => matchOne(p, text));
      return {
        passed: results.length > 0 && results.every((r) => r.matched),
        hit: results.filter((r) => r.matched).length,
        total: results.length,
        patterns: results,
      };
    });
  }

  const patternsPassed = patterns.length === 0 || matches.every((m) => m.matched);
  const anyOfPassed = anyOf === undefined || anyOf.some((g) => g.passed);
  const passed = patternsPassed && anyOfPassed && (patterns.length > 0 || anyOf !== undefined);

  return {
    passed,
    detail: {
      ...(patterns.length > 0 ? { patterns: matches } : {}),
      ...(anyOf !== undefined ? { anyOf } : {}),
    },
  };
}
