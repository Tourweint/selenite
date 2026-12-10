import type { RecoveredTicket } from "@lifediary/chancellor";
import { readLlmConfig } from "@lifediary/llm";
import { sayInConversation } from "@lifediary/agent/agent/lifecycle.ts";
import { DelegationReceipts } from "./delegation-receipts.ts";
import { chancellorWorkRoot } from "./delegation-delegation-kickoff.ts";
import { restoreDelegationWakeQueue } from "./delegation-wake.ts";
import { markRecoverResume, recoverNoteEnabled } from "@lifediary/agent/agent/recover-note.ts";
import {
  collectDeadLetters,
  recoverReportEnabled,
  reportRecoveredTickets,
  type DeadLetterChild,
} from "./recovery-report.ts";
import { Store } from "@lifediary/chancellor/store";
import { listManagers } from "@lifediary/chancellor/manager/registry";

/**
 * 把启动恢复的逐单结算结果回灌原对话（2026-11-04 批次四 A3b）。
 *
 * 只写一行状态：恢复手里没有任务结果正文。失败只 warn —— 汇总已经进日志，
 * 回灌不是启动的必要条件。开关关或没有模型配置时连回执库都不打开。
 */
export async function reportRecoveries(entries: RecoveredTicket[]): Promise<void> {
  if (entries.length === 0 || !readLlmConfig()) return;

  const receipts = new DelegationReceipts();
  try {
    // 恢复注记（2026-11-09 任务书 T3 §5）：自动续跑（still_running）的单，
    // 在原会话下一次模型请求前注入一次「先查再动」。记账与 resumeCount 同族（进程内），
    // 不新建存储；`DELEGATION_RECOVER_REPORT=false` 只关状态行回灌，不关这条。
    if (recoverNoteEnabled()) {
      for (const entry of entries) {
        if (entry.status !== "still_running") continue;
        const conversationId = receipts.lookupByTicket(entry.ticketId)?.conversationId;
        if (typeof conversationId === "number") markRecoverResume(conversationId);
      }
    }
    if (!recoverReportEnabled()) return;
    const sent = await reportRecoveredTickets(entries, {
      receipts,
      say: async (conversationId, text) => {
        await sayInConversation(conversationId, text);
      },
      log: (line) => console.warn(line),
    });
    if (sent > 0) console.log(`[恢复] 已回灌 ${sent} 条状态行`);
  } catch (error) {
    console.warn(
      `[恢复] 回灌失败（不影响服务）: ${error instanceof Error ? error.message : error}`,
    );
  } finally {
    receipts.close();
  }
}

/**
 * 迟到子单死信扫描（2026-11-05 批次A A2）。
 *
 * 父单收口那一刻 chancellor 只读一次子单；父单中止后子单才跑完的，结果没人看。
 * 这里只记账（delegations.sqlite 的死信表）：不丢、不自动并入、可查。
 * 与回灌不同，死信是纯记账，不依赖 LLM 配置。
 */
export async function recordDeadLetters(entries: RecoveredTicket[]): Promise<void> {
  if (entries.length === 0 || !recoverReportEnabled()) return;
  const receipts = new DelegationReceipts();
  try {
    const recorded = collectDeadLetters(entries, {
      childrenOf: childrenLookup(chancellorWorkRoot()),
      record: (entry) => receipts.recordDeadLetter(entry),
      log: (line) => console.log(line),
    });
    if (recorded > 0) console.log(`[恢复] 迟到子单死信 ${recorded} 条`);
  } catch (error) {
    console.warn(
      `[恢复] 死信扫描失败（不影响服务）: ${error instanceof Error ? error.message : error}`,
    );
  } finally {
    receipts.close();
  }
}

/**
 * 唤醒队列启动恢复（2026-11-15 送达兜底 §C）：读回上一次进程没送完的唤醒队列。
 * 文件不存在 / 坏了当空队列；开关关着时 flush 的守卫链会自行清空。
 */
export function restoreWakeQueue(): void {
  try {
    restoreDelegationWakeQueue();
  } catch (error) {
    console.warn(
      `[wake] 唤醒队列恢复失败（不影响服务）: ${error instanceof Error ? error.message : error}`,
    );
  }
}

/** 父单的子单查询：顶层 runs_dir + 各分管自己的 runs_dir 都要翻（子单记 parentTicketId）。 */
export function childrenLookup(workRoot: string): (parentTicketId: string) => DeadLetterChild[] {
  const dirs = new Set<string>([workRoot]);
  try {
    for (const entry of listManagers(workRoot)) {
      const runsDir = entry.meta?.runs_dir;
      if (runsDir) dirs.add(runsDir);
    }
  } catch {
    // 列不出分管就用顶层目录：查不到子单顶多漏记，不能让恢复失败
  }
  return (parentTicketId) => {
    const out: DeadLetterChild[] = [];
    for (const dir of dirs) {
      const store = new Store(dir);
      try {
        for (const child of store.childrenOf(parentTicketId)) {
          out.push({ id: child.id, status: child.status });
        }
      } catch {
        // 单目录读失败不挡别的目录
      } finally {
        store.close();
      }
    }
    return out;
  };
}
