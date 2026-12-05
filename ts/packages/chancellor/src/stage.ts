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

export function classifyRun(run: TaskRun): RunStage {
  if (run.aborted) return "aborted";
  if (run.timedOut) return "person/blocked";
  if (!run.processOk) return "failed";
  if (run.exitCode !== 0) return "failed";
  if (!run.reportExists) return "failed";

  const report = run.report;
  // 契约解析失败不是 worker 的最终结论，交给验收读原文判断。
  if (!report) return "ready";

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
