/**
 * 外部运行时终态合成（2026-12-12 F 第 3 档）。
 *
 * 外部 CLI / ACP 没有宿主可读的真实执行 transcript：能作为终态事实的只有
 * `REPORT.md`——ACP 在没有文件时会把聚合后的 `agent_message_chunk` 文本落盘，
 * 一次性 CLI 由 worker 自己写（自定义 CLI 的最终回答也由适配器落盘）。
 * 这里把最终 runs 的报告正文合成一条 `report` 消息，入口层再用既有的
 * `onAgentMessage` 事件口把它送进 `agent.message` → owner + task 投影。
 *
 * 口径：
 * - **一票一条**：只在 ticket 终态（finishRuns）调用一次，不按 attempt / task 重复；
 * - **不伪造过程**：只取终态报告正文，不生成 progress / 步骤消息；
 * - **可标记**：消息对象带纯增量 `synthesized: true`，写入端把它放进
 *   `agent.message` 条目的 data；`AgentMessage` schema 本身不新增必填字段。
 *
 * 开关：`EXTERNAL_REPORT_SYNTH`（缺省开；false / 0 / off 回滚到“只有 settle 汇报”）。
 */

import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { TaskRun } from "./types.ts";

/** 与 settle 的汇报正文同一上限（20k）：防止一份超长报告顶爆消息 / 上下文。 */
export const SYNTH_REPORT_MAX_CHARS = 20_000;

/** 合成出来的终态 report；比 `AgentMessage` 多一个 `synthesized` 标记。 */
export interface SynthesizedReportMessage {
  messageId: string;
  threadId: string;
  from: { kind: "worker"; id: string; name: string };
  to: { kind: "chief"; id: string; name: string };
  messageKind: "report";
  body: string;
  status: "delivered";
  createdAt: string;
  synthesized: true;
}

/**
 * 一条 run 的终态正文：优先用已解析报告保留的原文，没有再读任务目录里的
 * `REPORT.md`（ACP 的纯文本终态解析不成 JSON，但文件仍然是最终输出）。
 */
export function terminalReportBodyOf(run: TaskRun): string | null {
  const raw = run.report?.raw;
  if (typeof raw === "string" && raw.trim() !== "") return raw;
  try {
    const text = fs.readFileSync(path.join(run.dir, "REPORT.md"), "utf8");
    return text.trim() === "" ? null : text;
  } catch {
    return null;
  }
}

/**
 * 一张票的终态正文：单 task 原样返回；多 task 按 seq 分段，仍合成**一条**消息。
 * 没有可读报告的 run（进程失败 / 没写 REPORT.md）跳过；全部跳过返回 null。
 */
export function synthesizedTerminalReportBodyOf(runs: readonly TaskRun[]): string | null {
  const parts: Array<{ seq: number; slug: string; body: string }> = [];
  for (const run of runs) {
    if (run.aborted) continue;
    const body = terminalReportBodyOf(run);
    if (body === null) continue;
    parts.push({ seq: run.seq, slug: run.task.slug, body });
  }
  if (parts.length === 0) return null;
  const body =
    parts.length === 1
      ? parts[0]!.body
      : parts
          .map((part) => `## ${String(part.seq).padStart(2, "0")} ${part.slug}\n\n${part.body}`)
          .join("\n\n---\n\n");
  return body.length > SYNTH_REPORT_MAX_CHARS ? body.slice(0, SYNTH_REPORT_MAX_CHARS) : body;
}

/**
 * 造一条合成终态 report（worker → 总管占位；宿主写入时会按真实派活方改写 `to`）。
 *
 * `messageId` 只在这里生成一次；settle 复用同一个对象，不再另造 id。
 */
export function synthesizedReportMessageOf(input: {
  ticketId: string;
  body: string;
  createdAt?: string;
}): SynthesizedReportMessage {
  return {
    messageId: randomUUID(),
    threadId: input.ticketId,
    from: { kind: "worker", id: input.ticketId, name: "工人" },
    to: { kind: "chief", id: "chief", name: "总管" },
    messageKind: "report",
    body: input.body,
    status: "delivered",
    createdAt: input.createdAt ?? new Date().toISOString(),
    synthesized: true,
  };
}
