import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import type { EmployeeCapabilities, WorkerEscalation } from "../types.ts";
import { effectiveWorkerTools, workerAllowedTools } from "../worker-tools-source.ts";
import type { CliStepEvent } from "./steps.ts";
import type { Employee, EmployeeOutcome, EmployeeTask } from "./index.ts";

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
      /**
       * 这一票可用的工具（2026-11-22 工具面统一）：canonical 四件的补集 + escalate。
       * 不传 = 池默认五件全开（旧行为）。
       */
      tools?: string[];
      /** 本任务声明的可写路径（项目内相对路径）；不传 = 池按只读渲染边界。 */
      writes?: string[];
      /**
       * 项目其他文件夹（2026-11-24）：主文件夹之外的根，共享读写真实目录。
       * 隔离形态下不含 primary（primary 以 workDir 副本呈现）。
       */
      projectRoots?: { label: string; path: string; role: "primary" | "extra" }[];
      /** 续跑同一个池会话（2026-12-02）：上一轮落盘的 conversation id。 */
      resumeConversationId?: number;
      /** 续跑时第一条输入（主人的返工说明）；缺省 = "开始"。 */
      resumeText?: string;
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
};

let client: PoolClient | null = null;

export function setPoolClient(next: PoolClient | null): void {
  client = next;
}

/**
 * 宿主池桥（2026-11-22）：manager 子进程里没有 `setPoolClient` 注入口，
 * 只能靠宿主 spawn 时带下来的 endpoint + token。token 只进这一条 env，不落盘。
 */
export interface ManagerPoolBridge {
  endpoint: string;
  token: string;
}

let managerBridge: ManagerPoolBridge | null = null;

export function setManagerPoolBridge(next: ManagerPoolBridge | null): void {
  managerBridge = next;
}

export function getManagerPoolBridge(): ManagerPoolBridge | null {
  return managerBridge;
}

let envClient: PoolClient | null = null;
let envClientKey = "";

/** manager 子进程：从 env 建一个指向宿主池桥的 HTTP 客户端（幂等）。 */
function bridgeClientFromEnv(): PoolClient | null {
  const endpoint = process.env.CHANCELLOR_POOL_ENDPOINT?.trim() ?? "";
  if (!endpoint) return null;
  const token = process.env.CHANCELLOR_POOL_TOKEN?.trim() ?? "";
  const key = `${endpoint}\n${token}`;
  if (envClient && envClientKey === key) return envClient;
  envClient = createHttpPoolClient(endpoint, token);
  envClientKey = key;
  return envClient;
}

export function poolAvailable(): boolean {
  return client !== null || bridgeClientFromEnv() !== null;
}

function selectedPoolTools(): string[] | undefined {
  const allowed = workerAllowedTools();
  if (allowed === null) return undefined;
  // canonical 四件按勾选过滤；escalate / write_plan 是池工人的通信与目标卡通道，恒开。
  return [...effectiveWorkerTools(allowed), "write_plan", "escalate"];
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
    };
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
      const active = client ?? bridgeClientFromEnv();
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
            ...(tools ? { tools } : {}),
            ...(task.writes ? { writes: [...task.writes] } : {}),
            ...(task.projectRoots?.length
              ? {
                  projectRoots: task.projectRoots.map((root) => ({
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
            ...(resume?.session?.poolIndex !== undefined ? { poolIndex: resume.session.poolIndex } : {}),
          },
          (event) => {
            if (event.type === "escalation") {
              const escalation = (event as { escalation?: WorkerEscalation }).escalation;
              if (escalation) task.onEscalation?.(escalation);
              return;
            }
            // 工人的真实工作过程（2026-12-01）：池进程的 work 事件统一映射成 CliStepEvent，
            // 沿用外部 CLI 的 onStep 通道；宿主决定落盘与展示，chancellor 不进模型上下文。
            if (event.type === "work") {
              const step = (event as { work?: CliStepEvent }).work;
              if (step) task.onStep?.(step);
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

/**
 * 宿主池桥的 HTTP 客户端（manager 子进程用）。
 *
 * 为什么在 chancellor 里再写一份：宿主 supervisor 在 `apps/server`，chancellor 不能
 * 反向 import 宿主；而两边对池的契约本来就同形（方案 §5.2）。这里只实现
 * `run / say / abort` 三件事，SSE 解析与 supervisor 同口径：`data:` 行、`\n\n` 分帧。
 */
function createHttpPoolClient(endpoint: string, token: string): PoolClient {
  const base = endpoint.trim().replace(/\/+$/, "");
  const auth = { authorization: `Bearer ${token}` };

  const postJson = async (
    path: string,
    body: unknown,
    signal?: AbortSignal,
  ): Promise<{ status: number; data: Record<string, unknown> | null }> => {
    const res = await fetch(`${base}${path}`, {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify(body),
      ...(signal ? { signal } : {}),
    });
    let data: Record<string, unknown> | null = null;
    try {
      const parsed = (await res.json()) as unknown;
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
        data = parsed as Record<string, unknown>;
      }
    } catch {
      data = null;
    }
    return { status: res.status, data };
  };

  const abortTicket = async (ticketId: string): Promise<{ ok: boolean; message?: string }> => {
    try {
      const { status, data } = await postJson(
        `/run/${encodeURIComponent(ticketId)}/abort`,
        { ticketId },
      );
      if (status !== 200) {
        const message = typeof data?.message === "string" ? data.message : `http_${status}`;
        return { ok: false, message };
      }
      return { ok: true };
    } catch {
      return { ok: false, message: "请求失败" };
    }
  };

  return {
    async run(run, onEvent, signal) {
      const ticketId = run.ticketId;
      if (signal?.aborted) return { ok: false, reason: "aborted" };
      try {
        const { status, data } = await postJson("/run", run, signal);
        if (status === 409) return { ok: false, reason: "duplicate" };
        if (status === 429) return { ok: false, reason: "busy" };
        if (status !== 202 && status !== 200) {
          const message = typeof data?.message === "string" ? data.message : `http_${status}`;
          return { ok: false, reason: message };
        }
      } catch {
        return { ok: false, reason: signal?.aborted ? "aborted" : "run_post_failed" };
      }

      const controller = new AbortController();
      let sentAbort = false;
      const onAbort = (): void => {
        if (sentAbort) return;
        sentAbort = true;
        void abortTicket(ticketId);
        controller.abort();
      };
      if (signal?.aborted) onAbort();
      else signal?.addEventListener("abort", onAbort, { once: true });

      let settled: { ok: boolean; reason: string } | null = null;
      let cancelReader: (() => void) | null = null;
      try {
        const res = await fetch(`${base}/run/${encodeURIComponent(ticketId)}/events`, {
          headers: { ...auth, accept: "text/event-stream" },
          signal: controller.signal,
        });
        if (!res.ok || res.body === null) {
          return { ok: false, reason: signal?.aborted ? "aborted" : "stream_closed" };
        }
        const reader = res.body.getReader();
        cancelReader = () => {
          void reader.cancel().catch(() => undefined);
        };
        const decoder = new TextDecoder();
        let buffer = "";
        while (settled === null) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let boundary: number;
          while ((boundary = buffer.indexOf("\n\n")) >= 0) {
            const frame = buffer.slice(0, boundary);
            buffer = buffer.slice(boundary + 2);
            const event = parseEventFrame(frame);
            if (event === null) continue;
            try {
              onEvent(event);
            } catch {
              // 订阅者异常不能反噬执行器
            }
            if (event.type === "settled") {
              settled = {
                ok: (event as { ok?: unknown }).ok === true,
                reason:
                  typeof (event as unknown as { reason?: unknown }).reason === "string"
                    ? ((event as unknown as { reason: string }).reason)
                    : "settled",
              };
              break;
            }
          }
        }
        if (settled === null && buffer.trim() !== "") {
          const event = parseEventFrame(buffer);
          if (event !== null) {
            try {
              onEvent(event);
            } catch {
              // 同上
            }
            if (event.type === "settled") {
              settled = {
                ok: (event as { ok?: unknown }).ok === true,
                reason:
                  typeof (event as unknown as { reason?: unknown }).reason === "string"
                    ? ((event as unknown as { reason: string }).reason)
                    : "settled",
              };
            }
          }
        }
      } catch {
        // 传输层失败：落到下面的断流收尾
      } finally {
        cancelReader?.();
        signal?.removeEventListener("abort", onAbort);
      }

      if (settled !== null) return settled;
      return { ok: false, reason: signal?.aborted ? "aborted" : "stream_closed" };
    },

    async say(ticketId, text, mode = "steer") {
      try {
        const { status, data } = await postJson(
          `/run/${encodeURIComponent(ticketId)}/say`,
          { ticketId, text, mode },
        );
        if (status !== 200) {
          const message = typeof data?.message === "string" ? data.message : `http_${status}`;
          return { ok: false, message };
        }
        return { ok: data?.ok !== false, ...(typeof data?.message === "string" ? { message: data.message } : {}) };
      } catch {
        return { ok: false, message: "请求失败" };
      }
    },

    abort: abortTicket,
  };
}

function parseEventFrame(frame: string): PoolClientEvent | null {
  let data = "";
  for (const line of frame.split("\n")) {
    if (!line.startsWith("data:")) continue;
    const value = line.slice(5).replace(/^ /, "");
    data = data === "" ? value : `${data}\n${value}`;
  }
  if (data === "") return null;
  try {
    const parsed = JSON.parse(data) as unknown;
    if (parsed === null || typeof parsed !== "object") return null;
    if (typeof (parsed as { type?: unknown }).type !== "string") return null;
    return parsed as PoolClientEvent;
  } catch {
    return null;
  }
}