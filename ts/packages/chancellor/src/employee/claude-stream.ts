import { compact, makeStep, toolDetail, type CliStepEvent } from "./steps.ts";

/**
 * Claude Code 风格 `stream-json` 行的共享解析（2026-12-17 外部 CLI 实时流式接入）。
 *
 * 形状（Claude Code / CodeBuddy / Qoder / 豆包 / Amp 实测或同形）：
 * - `assistant` 的 `message.content[].tool_use` → 工具开始（`id` + `state:"run"`）；
 * - `user` 的 `message.content[].tool_result` → 同 id 终态（成功 `done` / 失败 `failed`）；
 * - text / thinking / system / result 一律不产生步骤（过程全文不进步骤）。
 *
 * 默认口径带 `id` + `state`，起点与终态由读端 / 前端按 id 合成一步。
 * Claude 适配器自身保持旧口径，直接消费 `claudeStyleItemsOf` 映射（见 claude.ts）。
 */

export interface ToolCallState {
  /** tool_use_id → 工具名与可读细节，供同 id 的终态事件点名。 */
  tools: Map<string, { name: string; detail: string }>;
  /** 已发过 state:"run" 的 id（重复 assistant 事件不重复发起点）。 */
  started: Set<string>;
  /** 已发过终态的 id（重复 tool_result 不重复发终态）。 */
  finished: Set<string>;
}

export function createToolCallState(): ToolCallState {
  return {
    tools: new Map(),
    started: new Set(),
    finished: new Set(),
  };
}

export type ClaudeStyleItem =
  | {
      kind: "tool_use";
      id: string;
      name: string;
      input: unknown;
      detail: string;
    }
  | {
      kind: "tool_result";
      toolUseId: string;
      failed: boolean;
    };

/** 从一行 Claude 风格事件里取出 tool_use / tool_result；其余内容忽略。 */
export function claudeStyleItemsOf(line: string): ClaudeStyleItem[] {
  const event = parseJsonObject(line);
  if (!event) return [];
  const type = event.type;
  if (type !== "assistant" && type !== "user") return [];
  const message = isRecord(event.message) ? event.message : event;
  const content = Array.isArray(message.content) ? message.content : [];
  const items: ClaudeStyleItem[] = [];
  for (const item of content) {
    if (!isRecord(item)) continue;
    if (type === "assistant") {
      if (item.type !== "tool_use" || typeof item.name !== "string") continue;
      items.push({
        kind: "tool_use",
        id: typeof item.id === "string" ? item.id : "",
        name: item.name,
        input: item.input,
        detail: toolDetail(item.name, item.input),
      });
      continue;
    }
    if (item.type !== "tool_result") continue;
    const toolUseId =
      typeof item.tool_use_id === "string"
        ? item.tool_use_id
        : typeof item.toolUseId === "string"
          ? item.toolUseId
          : "";
    items.push({
      kind: "tool_result",
      toolUseId,
      failed: item.is_error === true,
    });
  }
  return items;
}

export function parseClaudeStyleStepLine(
  line: string,
  state: ToolCallState = createToolCallState(),
): CliStepEvent[] {
  const steps: CliStepEvent[] = [];
  for (const item of claudeStyleItemsOf(line)) {
    if (item.kind === "tool_use") {
      steps.push(...toolStartEvents(state, item.id, item.name, item.detail));
      continue;
    }
    steps.push(...toolFinishEvents(state, item.toolUseId, item.failed));
  }
  return steps;
}

/** 发起一步工具调用：有 id 发 run（同 id 只发一次）；无 id 保持旧的单条终态事件。 */
export function toolStartEvents(
  state: ToolCallState,
  id: string | null | undefined,
  name: string,
  detail: string,
): CliStepEvent[] {
  const key = typeof id === "string" ? id : "";
  if (key === "") {
    return [makeStep({ type: "tool", name, ...(detail ? { detail } : {}) })];
  }
  state.tools.set(key, { name, detail });
  if (state.started.has(key)) return [];
  state.started.add(key);
  return [
    makeStep({
      type: "tool",
      id: key,
      state: "run",
      name,
      ...(detail ? { detail } : {}),
    }),
  ];
}

/**
 * 收束一步工具调用：同一 id 先有 tool_use 才发 done/failed；
 * 解析不到对应的开始事件时保持旧行为（只有失败发 status）。
 */
export function toolFinishEvents(
  state: ToolCallState,
  id: string | null | undefined,
  failed: boolean,
  fallback: { name?: string; detail?: string } = {},
): CliStepEvent[] {
  const key = typeof id === "string" ? id : "";
  const cached = key !== "" ? state.tools.get(key) : undefined;
  if (key !== "" && cached) {
    if (state.finished.has(key)) return [];
    state.finished.add(key);
    const detail = cached.detail || fallback.detail || (failed ? "工具失败" : "");
    return [
      makeStep({
        type: "tool",
        id: key,
        state: failed ? "failed" : "done",
        name: cached.name,
        ...(detail ? { detail } : {}),
        ...(failed ? { failed: true } : {}),
      }),
    ];
  }
  if (failed) {
    return [
      makeStep({
        type: "status",
        name: cached?.name ?? fallback.name ?? "工具",
        detail: fallback.detail ?? "工具失败",
        failed: true,
      }),
    ];
  }
  return [];
}

/**
 * 工具参数可能是对象，也可能是 JSON 字符串（Copilot / Pi 的 start 事件）：
 * 对象照常走 `toolDetail`，JSON 字符串先解析再取摘要，其余字符串截成一行。
 */
export function toolInputDetail(name: string | undefined, input: unknown): string {
  if (typeof input === "string") {
    const trimmed = input.trim();
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (isRecord(parsed)) return toolDetail(name, parsed);
      } catch {
        // 不是 JSON：按普通文本截断
      }
    }
    return compact(trimmed, 80);
  }
  return toolDetail(name, input);
}

function parseJsonObject(line: string): Record<string, unknown> | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return null;
  try {
    const value: unknown = JSON.parse(trimmed);
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
