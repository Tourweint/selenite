import type { TaskRun } from "./types.ts";

/**
 * 任务级 stage。规则从上往下读，第一个匹配的生效。
 *
 * 关键区分是「在等谁」：blocked 等人 -> needs_you；failed/progress 结束 -> failed；
 * waiting 等下一个触发 -> idle；dropped 是合法结论 -> done。
 */
export type RunStage =
  | "aborted"
  | "person/answer"
  | "person/blocked"
  | "failed"
  | "idle"
  | "dropped"
  | "ready";

/**
 * dispatch.parseWorkerReport 对「整篇纯文本」给的那条 error（文案与那里保持一致）。
 * 只有这一种解析失败算「worker 交的是纯文本最终回答」，其它（json 块坏 / 字段不合规）
 * 都是 worker 试图按契约交报告但交错了，不享受纯文本豁免。
 */
const PLAIN_TEXT_REPORT_ERROR = "REPORT.md 里没有 ```json 代码块";

/** 按契约必须写 JSON 的雇员；其余（内置外部 CLI / ACP / 自定义 id）只交纯文本最终回答。 */
const CONTRACT_EMPLOYEE_KINDS: ReadonlySet<string> = new Set([
  // 历史 ticket.json 里的 native 在派发前已映射到 pool，这里多认一次防御旧数据。
  "native",
  "pool",
  "host",
  // phone / mcp 适配层自己写 JSON 契约，不是纯文本运行时。
  "phone",
  "mcp",
]);

function isPlainTextReportError(reportError: string | null): boolean {
  return (reportError ?? "").trim() === PLAIN_TEXT_REPORT_ERROR;
}

function isPlainTextEmployee(employee: string): boolean {
  return !CONTRACT_EMPLOYEE_KINDS.has(employee);
}

export function classifyRun(run: TaskRun): RunStage {
  if (run.aborted) return "aborted";
  if (run.timedOut) return "person/blocked";
  if (!run.processOk) return "failed";
  if (run.exitCode !== 0) return "failed";
  if (!run.reportExists) return "failed";

  const report = run.report;
  // 2026-12-12 P0：REPORT.md 存在但契约解析失败，不能一律判 ready。
  // 例外只有一种：外部运行时（自定义 CLI / ACP / 内置外部 CLI）本来就可能只交
  // 纯文本最终回答，且报告里根本没有 json 代码块——这是既有行为，信任它。
  // 其余（pool / host 这类按契约写 JSON 的雇员，或有 json 块但解析失败 / 字段不合规）
  // 一律 person/blocked：验收层已删，没人读原文，宁可让人/总管看一眼。
  if (!report) {
    if (isPlainTextReportError(run.reportError) && isPlainTextEmployee(run.employee)) {
      return "ready";
    }
    return "person/blocked";
  }

  switch (report.status) {
    case "blocked":
      return report.attention ? "person/answer" : "person/blocked";
    case "failed":
    case "progress":
      // progress 只用于中途上报；最终 REPORT 只报进度，等于没给结论。
      return "failed";
    case "waiting":
      return "idle";
    case "dropped":
      return "dropped";
    case "ready":
      return "ready";
  }
}

/** 任务结果的一句话原因（汇报行 / 任务中心共用；2026-11-19 起是唯一来源）。 */
export function runReason(run: TaskRun): string {
  if (run.aborted) return "已停止";
  if (run.timedOut) return "worker 超时被杀";
  if (!run.processOk) return run.processError ?? "worker 进程失败";
  if (run.exitCode !== 0) {
    const detail = run.stderrTail ? `；stderr 尾部：${tail(run.stderrTail, 200)}` : "";
    return `worker 退出码 ${run.exitCode === null ? "null" : run.exitCode}${detail}`;
  }
  if (!run.reportExists) return "REPORT.md 缺失（退出码 0 也不算完成）";
  const report = run.report;
  if (!report) return `REPORT.md 契约无法解析（${run.reportError ?? "未知"}）`;
  switch (report.status) {
    case "blocked":
      return report.attention
        ? `需要你（${report.attention.kind}）：${report.attention.question}`
        : report.summary || "worker 报告 blocked";
    case "failed":
      return report.summary || "worker 报告 failed";
    case "progress":
      return `只报了进度，没有最终结论：${report.summary}`;
    case "waiting":
      return `waiting：${report.summary || "等下一个触发"}`;
    case "dropped":
      return `无需处理：${report.summary || "worker 判断这活不需要做"}`;
    case "ready":
      return report.summary || "完成";
  }
}

function tail(text: string, max: number): string {
  return text.length <= max ? text : text.slice(-max);
}

export type RunOutcomeDecision =
  | { kind: "aborted" }
  | { kind: "needs_you"; stage: "person/answer" | "person/blocked"; runs: TaskRun[] }
  | { kind: "failed"; runs: TaskRun[] }
  | { kind: "idle"; runs: TaskRun[] }
  | { kind: "done"; runs: TaskRun[] };

/**
 * 任务终态分流（2026-11-19 删掉验收层后）：只认执行事实，不再有审批/返工/裁判。
 * 硬失败排在「等人」前面：一个真失败不能被另一个待回答的问题盖住。
 * ready / dropped 都是 done（dropped = worker 判断这活不需要做）。
 */
export function decideOutcome(runs: TaskRun[]): RunOutcomeDecision {
  const groups = new Map<RunStage, TaskRun[]>();
  for (const run of runs) {
    const stage = classifyRun(run);
    const list = groups.get(stage);
    if (list) list.push(run);
    else groups.set(stage, [run]);
  }
  const of = (stage: RunStage): TaskRun[] => groups.get(stage) ?? [];

  if (of("aborted").length > 0) return { kind: "aborted" };

  const failed = of("failed");
  if (failed.length > 0) return { kind: "failed", runs: failed };

  const answer = of("person/answer");
  if (answer.length > 0) {
    return { kind: "needs_you", stage: "person/answer", runs: answer };
  }

  const blocked = of("person/blocked");
  if (blocked.length > 0) {
    return { kind: "needs_you", stage: "person/blocked", runs: blocked };
  }

  const idle = of("idle");
  if (idle.length > 0) return { kind: "idle", runs: idle };

  return { kind: "done", runs: [...of("ready"), ...of("dropped")] };
}
