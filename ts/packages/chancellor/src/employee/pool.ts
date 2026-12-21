import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import type { ChancellorBillEvent, EmployeeCapabilities, WorkerEscalation, WorkerThinkingLevel } from "../types.ts";
import { effectiveWorkerTools, workerAllowedTools } from "../worker-tools-source.ts";
import type { CliStepEvent } from "./steps.ts";
import type { Employee, EmployeeOutcome, EmployeeTask } from "./index.ts";
import { sessionStoreOwnedBy } from "./session-store.ts";

/**
 * 池执行器（2026-11-22 执行器池方案 §5.4）。
 *
 * chancellor 不许 import 宿主：宿主在启动时通过 `setPoolClient()` 把 supervisor 注入进来
 * （同 `setWorkerPersonaSource` / `setInternalAsk` 先例）。没注入 = 这一档不可用，
 * `run()` 返回结构化失败（2026-11-23 起不再静默退回已退役的 native）。
 */

export interface PoolClientRunResult {
  ok: boolean;
  reason: string;
}

export interface PoolClientEvent {
  type: string;
  [key: string]: unknown;
}

/** 宿主注入的接口（实现见 apps/server/src/pool/supervisor.ts 的 WorkerPoolSupervisor）。 */
export interface PoolClient {
  run(
    run: {
      ticketId: string;
      dir: string;
      workDir: string;
      instruction: string;
      doneWhen: string;
      upstream?: string;
      model?: string;
      /** 供应商端点（baseUrl + keyEnv 变量名）；密钥值不经这条通道。 */
      modelRoute?: { baseUrl: string; keyEnv: string };
      /** 思考档（2026-12-12）：只对 pool / host 生效；缺省 = 关。 */
      reasoning?: WorkerThinkingLevel;
      /**
       * 这一票可用的工具（2026-11-22 工具面统一）：canonical 四件的补集 + escalate。
       * 不传 = 池默认全开（含 write_plan / escalate / reply；旧行为）。
       */
      tools?: string[];
      /** 本任务声明的可写路径（项目内相对路径）；不传 = 池按只读渲染边界。 */
      writes?: string[];
      /**
       * 命名工人模板（2026-12-11 一期）：人设正文追加在全局人设之后；
       * `profileTools` 是 7 件精确子集，池再按全局工具面收窄（只减不加）。
       */
      profilePersona?: string;
      profileTools?: string[];
      /**
       * 项目其他文件夹（2026-11-24）：主文件夹之外的根，共享读写真实目录。
       * 隔离形态下不含 primary（primary 以 workDir 副本呈现）。
       * 键名跟运行时实际消费的 `QueuedRun.roots` 一致（`EmployeeTask.projectRoots`
       * 是任务层名字，进 run 载荷时映射成 `roots`；2026-12-12 修断链）。
       */
      roots?: { label: string; path: string; role: "primary" | "extra" }[];
      /** 续跑同一个池会话（2026-12-02）：上一轮落盘的 conversation id。 */
      resumeConversationId?: number;
      /** 续跑时第一条输入（主人的返工说明）；缺省 = "开始"。 */
      resumeText?: string;
      /**
       * 总管发来的消息正文（2026-12-08 P2-A）：新跑的首条输入用它。
       * 只在非续跑时带；续跑的首条输入是 resumeText。
       */
      messageBody?: string;
      /** 工人回话的收件人（`reply` 工具）；缺省 = 总管。 */
      messageOwner?: {
        kind: "human" | "chief" | "partner" | "worker" | "system";
        id: string;
        name: string;
      };
      /** 上一轮的池槽位：supervisor 优先等它，保证读到同一个 sqlite。 */
      poolIndex?: number;
    },
    onEvent: (event: PoolClientEvent) => void,
    signal?: AbortSignal,
  ): Promise<PoolClientRunResult>;
  say(ticketId: string, text: string, mode?: "steer" | "followUp"): Promise<{ ok: boolean; message?: string }>;
  abort(ticketId: string): Promise<{ ok: boolean; message?: string }>;
}

export const POOL_CAPABILITIES: EmployeeCapabilities = {
  artifacts: "taskDir",
  canWriteFiles: true,
  // 2026-12-12 一期 C：本机池走 pi-ai 模型变体，能表达七档（上游支持域由宿主校验）。
  reasoning: true,
};

let client: PoolClient | null = null;

export function setPoolClient(next: PoolClient | null): void {
  client = next;
}

export function poolAvailable(): boolean {
  return client !== null;
}

function selectedPoolTools(): string[] | undefined {
  const allowed = workerAllowedTools("pool");
  if (allowed === null) return undefined;
  // canonical 四件按勾选过滤；escalate / reply / write_plan 是池工人的通信与目标卡通道，恒开。
  // reply 与 escalate 同义（question），保留 escalate 兼容旧会话与回滚。
  return [...effectiveWorkerTools(allowed), "write_plan", "escalate", "reply"];
}

function routeFromEnv(): { baseUrl: string; keyEnv: string } | undefined {
  const baseUrl = process.env.CHANCELLOR_LLM_BASE_URL?.trim() ?? "";
  const keyEnv = process.env.CHANCELLOR_LLM_KEY_ENV?.trim() ?? "";
  return baseUrl && keyEnv ? { baseUrl, keyEnv } : undefined;
}

/** `<runsRoot>/<ticketId>/<NN>-<slug>` 布局 → 单号（任务目录的固定布局）。 */
export function ticketIdOfTask(task: EmployeeTask): string {
  return path.basename(path.dirname(path.resolve(task.dir))) || "";
}

export function reportRawOf(task: EmployeeTask): string | null {
  try {
    return fs.readFileSync(path.join(task.dir, "REPORT.md"), "utf8");
  } catch {
    return null;
  }
}

/** 池会话落盘：上一轮跑完时给下一轮续跑用的 conversation id 与槽位。 */
interface PoolWorkerSession {
  conversationId?: number;
  poolIndex?: number;
}

function readPoolSession(dir: string): PoolWorkerSession | null {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(dir, "session.json"), "utf8")) as {
      conversationId?: unknown;
      poolIndex?: unknown;
      store?: unknown;
      runtime?: unknown;
    };
    // 会话必须属于池库（2026-12-12 切片 B 铺路）：显式 store 优先，旧票按 runtime
    // 推断；老池票两者都没有，按池旧路径认领。写了 host / 未知 store 的一律不
    // 续跑——数字 id 在别的库里可能撞上无关会话。
    if (!sessionStoreOwnedBy(raw, "pool", { legacy: true })) return null;
    const conversationId =
      typeof raw.conversationId === "number" && Number.isInteger(raw.conversationId) && raw.conversationId > 0
        ? raw.conversationId
        : undefined;
    const poolIndex =
      typeof raw.poolIndex === "number" && Number.isInteger(raw.poolIndex) && raw.poolIndex >= 0
        ? raw.poolIndex
        : undefined;
    if (conversationId === undefined && poolIndex === undefined) return null;
    return { ...(conversationId !== undefined ? { conversationId } : {}), ...(poolIndex !== undefined ? { poolIndex } : {}) };
  } catch {
    return null;
  }
}

export function createPoolEmployee(): Employee {
  const execute = async (
    task: EmployeeTask,
    signal?: AbortSignal,
    resume?: { answer: string; session: PoolWorkerSession | null },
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
          error: "池执行器未接线：宿主启动时没有注入 PoolClient（检查 supervisor 是否启动）",
        };
      }
      const ticketId = ticketIdOfTask(task);
      // 模型：建单快照优先；manager 子进程没有快照时从 profileEnv 继承的 env 兜底。
      const model = task.settings?.model?.trim() || process.env.CHANCELLOR_LLM_MODEL?.trim() || "";
      const route = task.settings?.modelRoute ?? routeFromEnv();
      const tools = selectedPoolTools();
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
                  roots: task.projectRoots.map((root) => ({
                    label: root.label,
                    path: root.path,
                    role: root.role,
                  })),
                }
              : {}),
            // 续跑：只带上一轮真的落下来的会话号与槽位；没有就是新会话（重派语义）。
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
            ...(resume?.session?.poolIndex !== undefined ? { poolIndex: resume.session.poolIndex } : {}),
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
            // 工人的真实工作过程（2026-12-01）：池进程的 work 事件统一映射成 CliStepEvent，
            // 沿用外部 CLI 的 onStep 通道；宿主决定落盘与展示，chancellor 不进模型上下文。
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
          // M2a（2026-11-22）：池的单票超时由 supervisor 判定并回 reason="timeout"，
          // 本地没有 signal、也没有进程级 timeout，只能认这个 reason。
          timedOut: result.reason === "timeout",
          // M0（2026-11-22）：supervisor 收 callerSignal 后返回 reason="aborted"，
          // 即使本地 signal 还没翻，也要把这次执行记成中止（调度层据此不合并）。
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
    kind: "pool",
    capabilities: POOL_CAPABILITIES,
    run: (task, signal) => execute(task, signal),
    // 续跑同一个工人（2026-12-02）：读上一轮落盘的 conversation id + 槽位；
    // 没落盘（老单 / 池重启丢了会话）就按新会话跑，首条输入仍是主人的返工说明。
    resume: (task, answer, signal) =>
      execute(task, signal, { answer, session: readPoolSession(task.dir) }),
  };
}
