/**
 * ACP（Agent Client Protocol）传输层帧编解码（2026-12-07 协议型工人 P1）。
 *
 * 线格式是 NDJSON：一行一个 JSON-RPC 2.0 对象。**不是** LSP 的
 * `Content-Length` 头格式；实测 OpenCode 2.1.1 / CodeBuddy 2.179.3 /
 * Qoder CN 1.1.81 都是 NDJSON。
 *
 * 这里只做四件事：
 * - 跨 chunk 缓冲（一个 JSON 对象可能被拆到两个 data 事件里）；
 * - 一行超过上限时丢弃到下一个换行，回调只报字节数（不把超长内容带进日志）；
 * - 解析出 request / notification / response 三类消息，坏 JSON 返回错误而非抛出；
 * - 编码出站帧。
 *
 * 编解码思路参考 Paseo 的 `provider-line-reader.ts`（Apache-2.0）的
 * "按字节缓冲、按换行切帧、超长行丢弃后重新同步"做法，按本仓形状重写，
 * 未拷贝原文件。
 */

export const DEFAULT_MAX_FRAME_BYTES = 8 * 1024 * 1024;

export type JsonRpcId = number | string;

export interface JsonRpcErrorObject {
  code: number;
  message: string;
  data?: unknown;
}

export type JsonRpcMessage =
  | {
      kind: "request";
      id: JsonRpcId;
      method: string;
      params?: unknown;
    }
  | {
      kind: "notification";
      method: string;
      params?: unknown;
    }
  | {
      kind: "response";
      id: JsonRpcId | null;
      result?: unknown;
      error?: JsonRpcErrorObject;
    };

export type FrameParseResult =
  | { ok: true; message: JsonRpcMessage; raw: unknown }
  | { ok: false; error: string };

/**
 * 解析一行（不含换行符）。形状不对不算致命错误：调用方记一条噪声继续读下一行。
 * `id` 可能是数字 0，所有判断都不许用真值判断。
 */
export function parseFrame(line: string): FrameParseResult {
  const text = line.trim();
  if (text === "") return { ok: false, error: "空帧" };

  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    return { ok: false, error: `JSON 解析失败：${messageOf(error)}` };
  }
  if (!isRecord(value)) return { ok: false, error: "帧不是 JSON 对象" };

  const method = value.method;
  const id = value.id;
  const hasId = typeof id === "number" || typeof id === "string";
  const idIsNull = id === null;

  if (typeof method === "string") {
    if (hasId) {
      return {
        ok: true,
        message: withParams({ kind: "request", id: id as JsonRpcId, method }, value.params),
        raw: value,
      };
    }
    // id:null 在 JSON-RPC 2.0 里只用于错误响应；带 method 的仍按通知处理。
    return {
      ok: true,
      message: withParams({ kind: "notification", method }, value.params),
      raw: value,
    };
  }

  if (!hasId && !idIsNull) {
    return { ok: false, error: "帧既没有 method，也没有 id" };
  }

  if (value.error !== undefined) {
    const error = normalizeError(value.error);
    if (!error) return { ok: false, error: "错误帧的 error 不是 {code,message}" };
    return {
      ok: true,
      message: { kind: "response", id: idIsNull ? null : (id as JsonRpcId), error },
      raw: value,
    };
  }

  if (!("result" in value)) return { ok: false, error: "响应帧缺少 result" };
  return {
    ok: true,
    message: {
      kind: "response",
      id: idIsNull ? null : (id as JsonRpcId),
      result: value.result,
    },
    raw: value,
  };
}

/** 编码一行出站帧；JSON.stringify 会把换行转义，帧内不会出现裸换行。 */
export function encodeFrame(frame: Record<string, unknown>): string {
  return `${JSON.stringify(frame)}\n`;
}

export interface NdjsonDecoderOptions {
  /** 单帧字节上限；超过后丢弃到下一个换行。默认 8 MiB。 */
  maxLineBytes?: number;
  onLine: (line: string) => void;
  /** 超长行被丢弃时回调；只给字节数，不带内容。 */
  onOverflow?: (bytes: number) => void;
}

/**
 * 流式 NDJSON 解码器。stdout 的 data 事件按原始 Buffer 喂进来；
 * 内部按 0x0a 切行、去掉行尾 0x0d，再交给 onLine。
 */
export class NdjsonDecoder {
  private buffer: Buffer = Buffer.alloc(0);
  private discarding = false;
  private readonly maxLineBytes: number;

  constructor(private readonly options: NdjsonDecoderOptions) {
    this.maxLineBytes = options.maxLineBytes ?? DEFAULT_MAX_FRAME_BYTES;
  }

  push(chunk: Buffer | string): void {
    let data = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    if (data.length === 0) return;

    // 处于丢弃态：只找下一个换行，找到后从换行之后重新同步。
    if (this.discarding) {
      const newline = data.indexOf(0x0a);
      if (newline < 0) return;
      this.discarding = false;
      data = data.subarray(newline + 1);
      if (data.length === 0) return;
    }

    this.buffer =
      this.buffer.length === 0 ? data : Buffer.concat([this.buffer, data]);

    let index = this.buffer.indexOf(0x0a);
    while (index >= 0) {
      let line = this.buffer.subarray(0, index);
      this.buffer = this.buffer.subarray(index + 1);
      if (line.length > 0 && line[line.length - 1] === 0x0d) {
        line = line.subarray(0, line.length - 1);
      }
      if (line.length > this.maxLineBytes) {
        // 单个 chunk 里就带完整换行的超长帧也要丢，不能因为"已经切出一行"就放过。
        this.options.onOverflow?.(line.length);
      } else {
        this.options.onLine(line.toString("utf8"));
      }
      index = this.buffer.indexOf(0x0a);
    }

    if (this.buffer.length > this.maxLineBytes) {
      const bytes = this.buffer.length;
      this.buffer = Buffer.alloc(0);
      this.discarding = true;
      this.options.onOverflow?.(bytes);
    }
  }

  /** 进程退出时把最后一段没有换行结尾的帧交出去。 */
  end(): void {
    if (this.discarding) {
      this.discarding = false;
      this.buffer = Buffer.alloc(0);
      return;
    }
    if (this.buffer.length === 0) return;
    let line = this.buffer;
    this.buffer = Buffer.alloc(0);
    if (line.length > 0 && line[line.length - 1] === 0x0d) {
      line = line.subarray(0, line.length - 1);
    }
    if (line.length > this.maxLineBytes) {
      this.options.onOverflow?.(line.length);
      return;
    }
    this.options.onLine(line.toString("utf8"));
  }
}

export function makeErrorResponse(
  id: JsonRpcId | null,
  code: number,
  message: string,
): Record<string, unknown> {
  return {
    jsonrpc: "2.0",
    id,
    error: { code, message },
  };
}

export function makeResultResponse(
  id: JsonRpcId,
  result: unknown,
): Record<string, unknown> {
  return { jsonrpc: "2.0", id, result };
}

/** JSON-RPC 标准错误码。 */
export const RPC_PARSE_ERROR = -32700;
export const RPC_INVALID_REQUEST = -32600;
export const RPC_METHOD_NOT_FOUND = -32601;
export const RPC_INTERNAL_ERROR = -32603;

function withParams<T extends object>(
  message: T,
  params: unknown,
): T & { params?: unknown } {
  return params === undefined ? message : { ...message, params };
}

function normalizeError(value: unknown): JsonRpcErrorObject | null {
  if (!isRecord(value)) return null;
  if (typeof value.code !== "number") return null;
  if (typeof value.message !== "string") return null;
  return {
    code: value.code,
    message: value.message,
    ...(value.data !== undefined ? { data: value.data } : {}),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
