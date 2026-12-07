/**
 * exact grader：输出文本 trim + casefold 后与 `expect.value` 全等。
 *
 * 纯函数、无 IO（设计口径：docs/设计方案/2026-12-06-测试体系重构与效果测试扩充.md §3.2）。
 * 缺 `expect.value` 一律判失败（fail-closed）：没有断言的 case 不允许冒充通过。
 */

export interface GradeInput {
  expect: any;
  output: any;
}

export interface GradeResult {
  passed: boolean;
  detail?: any;
}

/** 把 CaseOutput / 纯文本 / 数组统一成可比较的文本。 */
export function outputText(output: any): string {
  if (output === null || output === undefined) return "";
  if (typeof output === "string") return output;
  if (Array.isArray(output)) return output.map((v) => String(v)).join("\n");
  if (typeof output === "object") {
    if (typeof output.text === "string") return output.text;
    if (typeof output.value === "string") return output.value;
    if (Array.isArray(output.list)) return output.list.map((v: any) => String(v)).join("\n");
    return JSON.stringify(output);
  }
  return String(output);
}

export function grade({ expect, output }: GradeInput): GradeResult {
  const expected = expect?.value;
  if (expected === undefined || expected === null) {
    return { passed: false, detail: { reason: "expect.value is required" } };
  }
  const want = String(expected).trim().toLowerCase();
  const actual = outputText(output).trim().toLowerCase();
  return {
    passed: actual === want,
    detail: { expected: want, actual: truncate(actual) },
  };
}

function truncate(text: string, max = 500): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}
