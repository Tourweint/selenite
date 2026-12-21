import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import type { ChancellorBillEvent, EmployeeCapabilities, WorkerEscalation } from "../types.ts";
import { effectiveWorkerTools, workerAllowedTools } from "../worker-tools-source.ts";
import type { CliStepEvent } from "./steps.ts";
import type { Employee, EmployeeOutcome, EmployeeTask } from "./index.ts";
import type { PoolClient } from "./pool.ts";
import { POOL_CAPABILITIES } from "./pool.ts";
import { sessionStoreOwnedBy } from "./session-store.ts";

/**
 * host 运行时执行器（2026-12-05 双运行时方案 §4）。
 *
 * 与池是同一个形状：宿主在启动时通过 `setHostClient()` 注入一个客户端，
 * chancellor 不 import 宿主。接口直接复用 `PoolClient`——两条运行时的
 * `run / say / abort` 与事件流本来就同形（`TicketEvent`），另立第二套接口只会漂移。
 *
 * 差别只在语义：host 与宿主同进程，`session.json` 只落 `conversationId`（没有 poolIndex），
 * 续跑忽略槽位。没注入 = 这一档不可用，`run()` 返回结构化失败。
 */

export type HostClient = PoolClient;

export const HOST_CAPABILITIES: EmployeeCapabilities = POOL_CAPABILITIES;

let client: HostClient | null = null;

export function setHostClient(next: HostClient | null): void {
  client = next;
}

export function hostAvailable(): boolean {
  return client !== null;
}

function selectedHostTools(): string[] | undefined {
  const allowed = workerAllowedTools("host");
  if (allowed === null) return undefined;
  // 与池同一份口径：canonical 四件按勾选过滤；escalate / reply / write_plan 恒开。
  return [...effectiveWorkerTools(allowed), "write_plan", "escalate", "reply"];
}

function routeFromEnv(): { baseUrl: string; keyEnv: string } | undefined {
  const baseUrl = process.env.CHANCELLOR_LLM_BASE_URL?.trim() ?? "";
  const keyEnv = process.env.CHANCELLOR_LLM_KEY_ENV?.trim() ?? "";
  return baseUrl && keyEnv ? { baseUrl, keyEnv } : undefined;
}

/** `<runsRoot>/<ticketId>/<NN>-<slug>` 布局 → 单号（与池同一份布局）。 */
function ticketIdOfTask(task: EmployeeTask): string {
  return path.basename(path.dirname(path.resolve(task.dir))) || "";
}

function reportRawOf(task: EmployeeTask): string | null {
  try {
    return fs.readFileSync(path.join(task.dir, "REPORT.md"), "utf8");
  } catch {
    return null;
  }
}

/** host 会话落盘：只有 conversationId（没有槽位——host 的槽位不跨重启）。 */
interface HostWorkerSession {
  conversationId?: number;
}

function readHostSession(dir: string): HostWorkerSession | null {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(dir, "session.json"), "utf8")) as {
      conversationId?: unknown;
      store?: unknown;
      runtime?: unknown;
    };
    // 会话必须属于 host 库（2026-12-12 切片 B 铺路）：显式 store 优先，旧票按
    // runtime 推断；两者都没有的老单按 host 旧路径认领。写了 pool / main / 未知 store
    // 的一律不在这里续跑——数字 id 在别的库里可能撞上无关会话。`main` 的会话号由
    // host-worker 按同一份 session.json 自己读（它才知道主 Harness 的库）。
    if (!sessionStoreOwnedBy(raw, "host", { legacy: true })) return null;
    const conversationId =
      typeof raw.conversationId === "number" &&
      Number.isInteger(raw.conversationId) &&
      raw.conversationId > 0
        ? raw.conversationId
        : undefined;
    return conversationId === undefined ? null : { conversationId };
  } catch {
    return null;
  }
}

export function createHostEmployee(): Employee {
  const execute = async (
    task: EmployeeTask,
    signal?: AbortSignal,
    resume?: { answer: string; session: HostWorkerSession | null },
  ): Promise<EmployeeOutcome> => {
    const active = client;
    if (!active) {
      return {
        processOk: false,
        exitCode: null,
        timedOut: false,
        aborted: false,
        reportRaw: reportRawOf(task),
        stderrTail: "",
        error: "host 执行器未接线：宿主启动时没有注入 HostClient（检查 index.ts 的接线）",
      };
    }
    const ticketId = ticketIdOfTask(task);
    const model = task.settings?.model?.trim() || process.env.CHANCELLOR_LLM_MODEL?.trim() || "";
    const route = task.settings?.modelRoute ?? routeFromEnv();
    const tools = selectedHostTools();
    try {
      const result = await active.run(
        {
          ticketId,
          dir: task.dir,
          workDir: task.workDir ?? task.dir,
          instruction: task.instruction,
          doneWhen: task.doneWhen,
          ...(task.upstream ? { upstream: task.upstream } : {}),
          ...(model ? { model } : {}),
          ...(route ? { modelRoute: route } : {}),
          ...(task.settings?.reasoning ? { reasoning: task.settings.reasoning } : {}),
          ...(tools ? { tools } : {}),
          ...(task.writes ? { writes: [...task.writes] } : {}),
          ...(task.profilePersona ? { profilePersona: task.profilePersona } : {}),
          ...(task.profileTools ? { profileTools: [...task.profileTools] } : {}),
          ...(task.projectRoots?.length
            ? {
                // 与池同一条载荷契约：运行时只认 `QueuedRun.roots`（2026-12-12 修断链）。
                roots: task.projectRoots.map((root) => ({
                  label: root.label,
                  path: root.path,
                  role: root.role,
                })),
              }
            : {}),
          // 续跑：只带上一轮真的落下来的会话号；host 没有槽位，忽略 poolIndex。
          ...(resume?.session?.conversationId !== undefined
            ? { resumeConversationId: resume.session.conversationId }
            : {}),
          ...(resume ? { resumeText: resume.answer } : {}),
          // 2026-12-15 档 1：首条 / 续跑输入的作者（缺省保持旧「总管」文案）。
          ...(resume
            ? task.resumeAuthor
              ? { resumeAuthor: task.resumeAuthor }
              : {}
            : task.inputAuthor
              ? { inputAuthor: task.inputAuthor }
              : {}),
          // 2026-12-08 P2-A：新跑的首条输入是总管发来的消息正文；续跑不覆盖 resumeText。
          ...(resume ? {} : { messageBody: task.instruction }),
        },
        (event) => {
          if (event.type === "escalation") {
            const escalation = (event as { escalation?: WorkerEscalation }).escalation;
            if (escalation) task.onEscalation?.(escalation);
            return;
          }
          // 工人主动回话（2026-12-08 P2-A）：只透传，落点由宿主决定。
          if (event.type === "agent_message") {
            task.onAgentMessage?.((event as { message?: unknown }).message);
            return;
          }
          if (event.type === "work") {
            const step = (event as { work?: CliStepEvent }).work;
            if (step) task.onStep?.(step);
            return;
          }
          // 任务账单（2026-12-20）：池/host 执行器的用量与工具调用，只透传数字/枚举。
          if (event.type === "bill") {
            const bill = (event as { bill?: ChancellorBillEvent }).bill;
            if (bill) task.onBill?.(bill);
          }
        },
        signal,
      );
      return {
        processOk: result.ok,
        exitCode: result.ok ? 0 : 1,
        timedOut: result.reason === "timeout",
        aborted: signal?.aborted === true || result.reason === "aborted",
        reportRaw: reportRawOf(task),
        stderrTail: result.reason.slice(0, 2000),
        sessionId: null,
        error: result.ok ? null : result.reason,
      };
    } catch (error) {
      return {
        processOk: false,
        exitCode: null,
        timedOut: false,
        aborted: signal?.aborted === true,
        reportRaw: reportRawOf(task),
        stderrTail: "",
        error: error instanceof Error ? error.message : String(error),
      };
    }
  };
  return {
    kind: "host",
    capabilities: HOST_CAPABILITIES,
    run: (task, signal) => execute(task, signal),
    resume: (task, answer, signal) =>
      execute(task, signal, { answer, session: readHostSession(task.dir) }),
  };
}
