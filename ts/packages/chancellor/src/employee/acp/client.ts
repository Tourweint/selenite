/**
 * 可注入 spawn 的 ACP 客户端（2026-12-07 协议型工人 P1）。
 *
 * 流程与实测口径见 `docs/设计方案/2026-12-07-协议型工人（ACP）.md` §5：
 * spawn → initialize（protocolVersion 1，fs/terminal 都不声明）→
 * session/new 或 session/load → session/prompt → 消费 session/update →
 * session/cancel → session/close / stdin EOF（不支持的杀进程树）。
 *
 * 关键约束：
 * - JSON-RPC id 可能是 0，回复 server→client 请求必须原样带回原 id；
 * - 请求 pending 表按 String(id) 索引，数字 0 与 "0" 不会混；
 * - 进程退出 / 写 stdin 失败时，所有 pending 立即 reject，不留下永远挂起的 Promise；
 * - 解码器的超长行只丢字节并重新同步，不把内容写日志。
 */

import { spawn as spawnProcess, type ChildProcess } from "node:child_process";
import process from "node:process";
import { killTree } from "../kill.ts";
import {
  encodeFrame,
  NdjsonDecoder,
  parseFrame,
  RPC_INVALID_REQUEST,
  RPC_METHOD_NOT_FOUND,
  type JsonRpcId,
} from "./protocol.ts";
import type { AcpLaunchSpec } from "./targets.ts";

export interface AcpSpawnOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  windowsHide: boolean;
  stdio: ["pipe", "pipe", "pipe"];
}

export interface AcpReadable {
  on(event: "data", listener: (chunk: Buffer | string) => void): unknown;
  setEncoding?(encoding: BufferEncoding): unknown;
}

export interface AcpWritable {
  write(chunk: string): boolean;
  end(chunk?: string): void;
  on(event: "error", listener: (error: Error) => void): unknown;
}

/** 只依赖真正用到的成员；测试用假进程实现这层即可，不必伪造整个 ChildProcess。 */
export interface AcpChildProcess {
  readonly pid?: number;
  readonly stdin: AcpWritable | null;
  readonly stdout: AcpReadable | null;
  readonly stderr: AcpReadable | null;
  on(event: "error", listener: (error: Error) => void): unknown;
  on(
    event: "close",
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): unknown;
  kill(): boolean;
}

export type AcpSpawn = (
  command: string,
  args: string[],
  options: AcpSpawnOptions,
) => AcpChildProcess;

export type AcpKillTree = (child: AcpChildProcess) => void;

const defaultSpawn: AcpSpawn = (command, args, options) =>
  spawnProcess(command, args, options) as unknown as AcpChildProcess;

const defaultKillTree: AcpKillTree = (child) =>
  killTree(child as unknown as ChildProcess);

export interface AcpPermissionOption {
  optionId: string;
  kind: string;
  name: string;
}

export interface AcpPermissionToolCall {
  toolCallId?: string;
  name?: string;
  title?: string;
  kind?: string;
  rawInput?: unknown;
}

export interface AcpPermissionRequest {
  sessionId: string;
  toolCall: AcpPermissionToolCall;
  options: AcpPermissionOption[];
  raw: unknown;
}

/**
 * 审批结论：true=允许，false=拒绝（回 reject 选项），
 * "cancelled"=拿不到答复（超时 / 无上报通道 / 本轮已取消）。
 */
export type AcpPermissionDecision = boolean | "cancelled";

export interface AcpSessionUpdate {
  sessionId: string;
  update: Record<string, unknown>;
}

export interface AcpInitializeResult {
  protocolVersion: number;
  agentCapabilities?: Record<string, unknown>;
  raw: Record<string, unknown>;
}

export interface AcpSessionResult {
  sessionId: string;
  configOptions: unknown[];
  raw: unknown;
}

export interface AcpPromptResult {
  stopReason: string;
  usage: unknown;
  meta: unknown;
  raw: unknown;
}

export interface AcpClientOptions {
  launch: AcpLaunchSpec;
  cwd: string;
  onUpdate?: (update: AcpSessionUpdate) => void;
  /** 审批：true=允许，false=拒绝，"cancelled"=拿不到答复；抛错按 cancelled。 */
  onPermission?: (
    request: AcpPermissionRequest,
  ) => Promise<AcpPermissionDecision> | AcpPermissionDecision;
  /** 逐帧调试钩子（探针用）；生产路径不传，不落任何对话内容。 */
  onFrame?: (direction: "in" | "out", frame: unknown) => void;
  onExit?: (info: { code: number | null; signal: NodeJS.Signals | null }) => void;
  spawn?: AcpSpawn;
  killTree?: AcpKillTree;
  /** initialize / session/new / load / close 的单请求超时；默认 120s。 */
  requestTimeoutMs?: number;
  /** 正常关闭时等进程退出的宽限；默认 8s（OpenCode 实测 EOF 后约 6s 才退）。 */
  exitGraceMs?: number;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  cleanup: () => void;
}

export class AcpError extends Error {
  constructor(
    message: string,
    readonly code?: number,
    readonly data?: unknown,
  ) {
    super(message);
    this.name = "AcpError";
  }
}

export class AcpClient {
  private child: AcpChildProcess | null = null;
  private decoder: NdjsonDecoder | null = null;
  private pending = new Map<string, PendingRequest>();
  private nextId = 1;
  private sessionId: string | null = null;
  private exitInfo: { code: number | null; signal: NodeJS.Signals | null } | null = null;
  private exitResolvers: Array<() => void> = [];
  private stderrTail = "";
  private started = false;
  private closed = false;
  private noiseCount = 0;

  constructor(private readonly options: AcpClientOptions) {}

  get pid(): number | null {
    return typeof this.child?.pid === "number" ? this.child.pid : null;
  }

  get session(): string | null {
    return this.sessionId;
  }

  get exitCode(): number | null {
    return this.exitInfo?.code ?? null;
  }

  get stderr(): string {
    return this.stderrTail;
  }

  get noise(): number {
    return this.noiseCount;
  }

  start(): void {
    if (this.started) return;
    this.started = true;

    this.decoder = new NdjsonDecoder({
      onLine: (line) => this.handleLine(line),
      onOverflow: () => {
        this.noiseCount += 1;
      },
    });

    const launch = this.options.launch;
    const env: NodeJS.ProcessEnv = { ...launch.env };
    // Windows 上 Git Bash / MSYS 留的 PWD 会被部分 CLI 当成工作目录；统一对齐 spawn 的 cwd。
    env.PWD = this.options.cwd;

    const spawnFn = this.options.spawn ?? defaultSpawn;
    const child = spawnFn(launch.command, launch.args, {
      cwd: this.options.cwd,
      env,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child = child;

    child.stdout?.on("data", (chunk) => this.decoder?.push(chunk));
    child.stderr?.setEncoding?.("utf8");
    child.stderr?.on("data", (chunk) => {
      this.stderrTail = tail(this.stderrTail + String(chunk), 8000);
    });
    child.stdin?.on("error", (error) => {
      this.failPending(`ACP stdin 出错：${error.message}`);
    });
    child.on("error", (error) => {
      this.failPending(`ACP 进程出错：${error.message}`);
      this.settleExit(null, null);
    });
    child.on("close", (code, signal) => {
      this.settleExit(code, signal);
    });
  }

  async initialize(): Promise<AcpInitializeResult> {
    const result = await this.request(
      "initialize",
      {
        protocolVersion: 1,
        // fs 发布成对象而不是 false：ACP schema 要求 readTextFile/writeTextFile 两个布尔。
        // 两个都 false = 不接反向文件请求；terminal:false = 不接终端请求。
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
        },
        clientInfo: { name: "lifediary-chancellor", version: "0.1.0" },
      },
      this.options.requestTimeoutMs,
    );
    if (!isRecord(result)) throw new AcpError("initialize 响应不是对象");
    if (result.protocolVersion !== 1) {
      throw new AcpError(`不支持的 ACP 协议版本：${String(result.protocolVersion)}`);
    }
    return {
      protocolVersion: 1,
      ...(isRecord(result.agentCapabilities)
        ? { agentCapabilities: result.agentCapabilities }
        : {}),
      raw: result,
    };
  }

  async newSession(cwd: string): Promise<AcpSessionResult> {
    const result = await this.request(
      "session/new",
      { cwd, mcpServers: [] },
      this.options.requestTimeoutMs,
    );
    if (!isRecord(result)) throw new AcpError("session/new 响应不是对象");
    if (typeof result.sessionId !== "string" || result.sessionId.trim() === "") {
      throw new AcpError("session/new 没有返回 sessionId");
    }
    this.sessionId = result.sessionId;
    return {
      sessionId: result.sessionId,
      configOptions: Array.isArray(result.configOptions) ? result.configOptions : [],
      raw: result,
    };
  }

  async loadSession(sessionId: string, cwd: string): Promise<AcpSessionResult> {
    const result = await this.request(
      "session/load",
      { sessionId, cwd, mcpServers: [] },
      this.options.requestTimeoutMs,
    );
    const returned =
      isRecord(result) && typeof result.sessionId === "string" && result.sessionId.trim() !== ""
        ? result.sessionId
        : sessionId;
    this.sessionId = returned;
    return { sessionId: returned, configOptions: [], raw: result };
  }

  /**
   * 发一轮提示。请求本身不设超时（由雇员的每轮 watchdog 管），进程退出会 reject。
   * 响应只有 stopReason / usage；最终文本要从 session/update 聚合。
   */
  async prompt(text: string): Promise<AcpPromptResult> {
    if (!this.sessionId) throw new AcpError("ACP 会话尚未建立");
    const result = await this.request(
      "session/prompt",
      {
        sessionId: this.sessionId,
        prompt: [{ type: "text", text }],
      },
      0,
    );
    return normalizePromptResult(result);
  }

  /** 取消当前轮次；通知没有响应，取消结果体现在 prompt 的 stopReason=cancelled。 */
  cancel(): void {
    if (!this.sessionId || !this.child || this.exitInfo) return;
    try {
      this.notify("session/cancel", { sessionId: this.sessionId });
    } catch {
      // 进程已经没了：取消没有意义，收尾由 shutdown/kill 负责。
    }
  }

  async closeSession(): Promise<void> {
    if (!this.sessionId || !this.options.launch.supportsClose) return;
    if (this.exitInfo) return;
    try {
      await this.request("session/close", { sessionId: this.sessionId }, 5000);
    } catch {
      // close 失败不影响收尾：后面还有 stdin EOF / 杀树。
    }
  }

  /** 正常收尾：close（若支持）→ stdin EOF → 等退出；不退就杀树。 */
  async shutdown(graceMs = this.options.exitGraceMs ?? 8000): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (!this.child) return;

    if (this.options.launch.killProcessTreeOnClose) {
      // CodeBuddy 没有 close、EOF 也不退；保留 PID 直接杀树。
      this.kill();
      return;
    }

    await this.closeSession();
    if (this.exitInfo) return;

    try {
      this.child.stdin?.end();
    } catch {
      // stdin 已经关了 / 进程已经退出。
    }

    const exited = await this.waitForExit(graceMs);
    if (!exited) {
      this.kill();
      await this.waitForExit(2000);
    }
  }

  /** 强制终止进程树；pending 立即 reject，避免调用方永远挂起。 */
  kill(): void {
    if (!this.child) return;
    try {
      (this.options.killTree ?? defaultKillTree)(this.child);
    } catch {
      try {
        this.child.kill();
      } catch {
        // 进程可能已经退出。
      }
    }
    this.failPending("ACP 进程已被终止");
    this.settleExit(null, null);
  }

  request<T = unknown>(
    method: string,
    params?: unknown,
    timeoutMs = this.options.requestTimeoutMs ?? 120_000,
  ): Promise<T> {
    if (!this.child) return Promise.reject(new AcpError("ACP 进程尚未启动"));
    if (this.exitInfo) return Promise.reject(new AcpError("ACP 进程已退出"));

    const id = this.nextId++;
    const frame: Record<string, unknown> = { jsonrpc: "2.0", id, method };
    if (params !== undefined) frame.params = params;

    return new Promise<T>((resolve, reject) => {
      let timer: NodeJS.Timeout | null = null;
      const cleanup = (): void => {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
      };
      if (typeof timeoutMs === "number" && timeoutMs > 0) {
        timer = setTimeout(() => {
          this.pending.delete(String(id));
          cleanup();
          reject(new AcpError(`等待 ${method} 响应超时（${timeoutMs}ms）`));
        }, timeoutMs);
      }
      this.pending.set(String(id), {
        resolve: (value) => {
          cleanup();
          resolve(value as T);
        },
        reject: (error) => {
          cleanup();
          reject(error);
        },
        cleanup,
      });
      try {
        this.writeFrame(frame);
      } catch (error) {
        this.pending.delete(String(id));
        cleanup();
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  notify(method: string, params?: unknown): void {
    const frame: Record<string, unknown> = { jsonrpc: "2.0", method };
    if (params !== undefined) frame.params = params;
    this.writeFrame(frame);
  }

  private writeFrame(frame: Record<string, unknown>): void {
    if (!this.child) throw new AcpError("ACP 进程尚未启动");
    if (this.exitInfo) throw new AcpError("ACP 进程已退出");
    if (!this.child.stdin) throw new AcpError("ACP 进程没有 stdin");
    this.options.onFrame?.("out", frame);
    this.child.stdin.write(encodeFrame(frame));
  }

  private handleLine(line: string): void {
    const parsed = parseFrame(line);
    if (!parsed.ok) {
      this.noiseCount += 1;
      return;
    }
    this.options.onFrame?.("in", parsed.raw);
    const message = parsed.message;
    if (message.kind === "response") {
      this.handleResponse(message);
      return;
    }
    if (message.kind === "request") {
      void this.handleRequest(message.id, message.method, message.params);
      return;
    }
    this.handleNotification(message.method, message.params);
  }

  private handleResponse(message: {
    id: JsonRpcId | null;
    result?: unknown;
    error?: { code: number; message: string; data?: unknown };
  }): void {
    if (message.id === null) return;
    const pending = this.pending.get(String(message.id));
    if (!pending) return;
    this.pending.delete(String(message.id));
    if (message.error) {
      pending.reject(
        new AcpError(message.error.message, message.error.code, message.error.data),
      );
      return;
    }
    pending.resolve(message.result);
  }

  private async handleRequest(
    id: JsonRpcId,
    method: string,
    params: unknown,
  ): Promise<void> {
    if (method === "session/request_permission") {
      const request = normalizePermissionRequest(params);
      if (!request) {
        this.writeError(id, RPC_INVALID_REQUEST, "session/request_permission 参数不完整");
        return;
      }
      let decision: AcpPermissionDecision = "cancelled";
      try {
        decision = this.options.onPermission
          ? await this.options.onPermission(request)
          : "cancelled";
      } catch {
        decision = "cancelled";
      }
      if (decision === "cancelled") {
        this.writeResult(id, { outcome: { outcome: "cancelled" } });
        return;
      }
      const optionId = selectPermissionOption(request.options, decision);
      // 没有匹配选项 / 拿不到授权 = cancelled（fail-closed），不硬编码 optionId。
      this.writeResult(
        id,
        optionId === null
          ? { outcome: { outcome: "cancelled" } }
          : { outcome: { outcome: "selected", optionId } },
      );
      return;
    }
    this.writeError(id, RPC_METHOD_NOT_FOUND, `不支持的 ACP 客户端方法：${method}`);
  }

  private handleNotification(method: string, params: unknown): void {
    if (method !== "session/update") return;
    if (!isRecord(params)) {
      this.noiseCount += 1;
      return;
    }
    const update = params.update;
    const sessionId = params.sessionId;
    if (!isRecord(update) || typeof sessionId !== "string") {
      this.noiseCount += 1;
      return;
    }
    try {
      this.options.onUpdate?.({ sessionId, update });
    } catch {
      // 步骤映射是旁路：映射失败不能把协议读循环带崩。
    }
  }

  private writeResult(id: JsonRpcId, result: unknown): void {
    try {
      this.writeFrame({ jsonrpc: "2.0", id, result });
    } catch {
      // 进程已经退出：请求方会收到 close / 超时。
    }
  }

  private writeError(id: JsonRpcId, code: number, message: string): void {
    try {
      this.writeFrame({ jsonrpc: "2.0", id, error: { code, message } });
    } catch {
      // 同上。
    }
  }

  private failPending(message: string): void {
    const entries = [...this.pending.values()];
    this.pending.clear();
    for (const entry of entries) entry.reject(new AcpError(message));
  }

  private settleExit(
    code: number | null,
    signal: NodeJS.Signals | null,
  ): void {
    if (this.exitInfo) return;
    this.exitInfo = { code, signal };
    this.decoder?.end();
    this.failPending(
      `ACP 进程已退出（code=${code === null ? "null" : code}${
        signal ? `, signal=${signal}` : ""
      }）`,
    );
    for (const resolve of this.exitResolvers.splice(0)) resolve();
    try {
      this.options.onExit?.({ code, signal });
    } catch {
      // 退出回调是旁路。
    }
  }

  private waitForExit(ms: number): Promise<boolean> {
    if (this.exitInfo) return Promise.resolve(true);
    if (ms <= 0) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        resolve(false);
      }, ms);
      this.exitResolvers.push(() => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(true);
      });
    });
  }
}

export function normalizePromptResult(result: unknown): AcpPromptResult {
  if (!isRecord(result)) throw new AcpError("session/prompt 响应不是对象");
  const stopReason =
    typeof result.stopReason === "string" && result.stopReason.trim() !== ""
      ? result.stopReason.trim()
      : "unknown";
  return {
    stopReason,
    usage: result.usage,
    meta: result._meta,
    raw: result,
  };
}

/**
 * `stopReason` / `_meta` 检查：refusal 不是 JSON-RPC error，真实错误常塞在 `_meta`。
 * 只认键名带 error 的字段，避免把正常元数据（requestId 等）误判成失败。
 */
export function promptErrorOf(result: AcpPromptResult): string | null {
  const metaError = errorFromMeta(result.meta, 0);
  if (metaError) return metaError;
  if (result.stopReason === "refusal") return "模型拒绝执行（stopReason=refusal）";
  return null;
}

export function errorFromMeta(value: unknown, depth = 0): string | null {
  if (depth > 3 || !isRecord(value)) return null;
  for (const [key, item] of Object.entries(value)) {
    if (/error/i.test(key)) {
      if (typeof item === "string" && item.trim() !== "") return oneLine(item, 300);
      if (isRecord(item)) {
        const message =
          stringOf(item.message) ?? stringOf(item.reason) ?? stringOf(item.code);
        if (message) return oneLine(message, 300);
      }
    }
    if (isRecord(item)) {
      const nested = errorFromMeta(item, depth + 1);
      if (nested) return nested;
    }
  }
  return null;
}

/**
 * 把 allow/deny 映射到 agent 提供的 optionId：optionId 是服务端自定义的，
 * 只按 ACP 定义的 kind 选（allow_once → allow_always；reject_once → reject_always）。
 * 没有对应选项返回 null（调用方回 cancelled）。
 */
export function selectPermissionOption(
  options: readonly AcpPermissionOption[],
  allow: boolean,
): string | null {
  const preferred = allow
    ? ["allow_once", "allow_always"]
    : ["reject_once", "reject_always"];
  for (const kind of preferred) {
    const found = options.find((option) => option.kind === kind);
    if (found) return found.optionId;
  }
  const pattern = allow ? /allow/i : /reject|deny/i;
  for (const option of options) {
    if (pattern.test(option.kind) || pattern.test(option.name)) return option.optionId;
  }
  return null;
}

function normalizePermissionRequest(params: unknown): AcpPermissionRequest | null {
  if (!isRecord(params)) return null;
  if (typeof params.sessionId !== "string") return null;
  const toolCallRaw = params.toolCall;
  const toolCall: AcpPermissionToolCall =
    isRecord(toolCallRaw)
      ? {
          ...(typeof toolCallRaw.toolCallId === "string"
            ? { toolCallId: toolCallRaw.toolCallId }
            : {}),
          ...(typeof toolCallRaw.name === "string" ? { name: toolCallRaw.name } : {}),
          ...(typeof toolCallRaw.title === "string" ? { title: toolCallRaw.title } : {}),
          ...(typeof toolCallRaw.kind === "string" ? { kind: toolCallRaw.kind } : {}),
          ...(toolCallRaw.rawInput !== undefined ? { rawInput: toolCallRaw.rawInput } : {}),
        }
      : {};
  const options: AcpPermissionOption[] = Array.isArray(params.options)
    ? params.options.flatMap((item) => {
        if (!isRecord(item) || typeof item.optionId !== "string") return [];
        return [
          {
            optionId: item.optionId,
            kind: typeof item.kind === "string" ? item.kind : "",
            name: typeof item.name === "string" ? item.name : "",
          },
        ];
      })
    : [];
  return { sessionId: params.sessionId, toolCall, options, raw: params };
}

function stringOf(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

function oneLine(value: string, max: number): string {
  const text = value.replace(/\s+/g, " ").trim();
  return text.length <= max ? text : `${text.slice(0, max)}…`;
}

function tail(text: string, max: number): string {
  return text.length <= max ? text : text.slice(-max);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
