/**
 * ACP 单测用的假进程 / 假 agent（只在 *.test.ts 里 import）。
 *
 * 假 stdout/stderr 是 EventEmitter 包一层，假 stdin 记录写出的帧；
 * 假 agent 把 stdin 的每一行解析成 JSON，按 method 回包，测试可以换掉任意
 * handler 来模拟"prompt 不结束""load 失败""server 反向请求"等场景。
 */

import { EventEmitter } from "node:events";
import type {
  AcpChildProcess,
  AcpSpawn,
  AcpSpawnOptions,
} from "./client.ts";

export class FakeReadable extends EventEmitter {
  setEncoding(_encoding: BufferEncoding): this {
    return this;
  }

  push(chunk: string): void {
    this.emit("data", chunk);
  }
}

export class FakeWritable extends EventEmitter {
  readonly written: string[] = [];
  ended = false;

  write(chunk: string): boolean {
    this.written.push(chunk);
    this.emit("write", chunk);
    return true;
  }

  end(chunk?: string): void {
    if (chunk !== undefined) this.write(chunk);
    this.ended = true;
    this.emit("end");
  }
}

export class FakeChild extends EventEmitter {
  readonly pid = 4242;
  readonly stdin = new FakeWritable();
  readonly stdout = new FakeReadable();
  readonly stderr = new FakeReadable();
  killed = false;

  kill(): boolean {
    this.killed = true;
    return true;
  }

  emitClose(code: number | null = 0, signal: NodeJS.Signals | null = null): void {
    this.emit("close", code, signal);
  }
}

export interface FakeMessage {
  jsonrpc?: string;
  id?: number | string;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code: number; message: string };
}

export interface FakeAcpOptions {
  sessionId?: string;
  /** false = 不自动回 session/prompt，由测试手动回。 */
  autoPrompt?: boolean;
}

/** 假 ACP agent；实现 spawn 签名，可直接塞给 AcpClient / createAcpEmployee。 */
export class FakeAcp {
  readonly child = new FakeChild();
  readonly frames: FakeMessage[] = [];
  command = "";
  args: string[] = [];
  spawnOptions: AcpSpawnOptions | null = null;
  private buffer = "";
  private readonly handlers = new Map<string, (message: FakeMessage) => void>();

  constructor(options: FakeAcpOptions = {}) {
    this.child.stdin.on("write", (chunk: string) => this.ingest(chunk));
    this.on("initialize", (message) => {
      this.respond(idOf(message), {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: { close: {} },
        },
      });
    });
    this.on("session/new", (message) => {
      this.respond(idOf(message), { sessionId: options.sessionId ?? "sess-1" });
    });
    this.on("session/load", (message) => {
      this.respond(idOf(message), {});
    });
    this.on("session/close", (message) => {
      this.respond(idOf(message), {});
    });
    if (options.autoPrompt !== false) {
      this.on("session/prompt", (message) => {
        this.respond(idOf(message), { stopReason: "end_turn" });
      });
    }
  }

  get spawn(): AcpSpawn {
    return (
      command: string,
      args: string[],
      options: AcpSpawnOptions,
    ): AcpChildProcess => {
      this.command = command;
      this.args = args;
      this.spawnOptions = options;
      return this.child;
    };
  }

  on(method: string, handler: (message: FakeMessage) => void): void {
    this.handlers.set(method, handler);
  }

  respond(id: number | string, result: unknown): void {
    this.push({ jsonrpc: "2.0", id, result });
  }

  respondError(id: number | string, code: number, message: string): void {
    this.push({ jsonrpc: "2.0", id, error: { code, message } });
  }

  notify(method: string, params: unknown): void {
    this.push({ jsonrpc: "2.0", method, params });
  }

  /** server → client 请求（例如 session/request_permission）；id 可以是 0。 */
  requestFromServer(id: number | string, method: string, params: unknown): void {
    this.push({ jsonrpc: "2.0", id, method, params });
  }

  push(message: FakeMessage): void {
    this.child.stdout.push(`${JSON.stringify(message)}\n`);
  }

  requestsOf(method: string): FakeMessage[] {
    return this.frames.filter(
      (frame) => frame.method === method && frame.id !== undefined,
    );
  }

  notificationsOf(method: string): FakeMessage[] {
    return this.frames.filter(
      (frame) => frame.method === method && frame.id === undefined,
    );
  }

  responsesTo(id: number | string): FakeMessage[] {
    const key = String(id);
    return this.frames.filter(
      (frame) => frame.id !== undefined && String(frame.id) === key && frame.result !== undefined,
    );
  }

  update(sessionId: string, update: Record<string, unknown>): void {
    this.notify("session/update", { sessionId, update });
  }

  private ingest(chunk: string): void {
    this.buffer += chunk;
    let index = this.buffer.indexOf("\n");
    while (index >= 0) {
      const line = this.buffer.slice(0, index).replace(/\r$/, "");
      this.buffer = this.buffer.slice(index + 1);
      index = this.buffer.indexOf("\n");
      if (line.trim() === "") continue;
      const message = JSON.parse(line) as FakeMessage;
      this.frames.push(message);
      if (message.method === undefined) continue;
      const handler = this.handlers.get(message.method);
      if (handler) handler(message);
    }
  }
}

function idOf(message: FakeMessage): number | string {
  if (message.id === undefined) throw new Error(`${message.method} 请求没有 id`);
  return message.id;
}

/** 轮询等一个条件成立；超时抛错，避免测试永远挂着。 */
export async function waitFor(
  predicate: () => boolean,
  label: string,
  timeoutMs = 2000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`等待超时：${label}`);
}

export function promptTextOf(message: FakeMessage): string {
  const params = message.params;
  if (params === null || typeof params !== "object") return "";
  const prompt = (params as Record<string, unknown>).prompt;
  if (!Array.isArray(prompt) || prompt.length === 0) return "";
  const first = prompt[0];
  if (first === null || typeof first !== "object") return "";
  const text = (first as Record<string, unknown>).text;
  return typeof text === "string" ? text : "";
}
