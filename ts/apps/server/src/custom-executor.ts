/**
 * 自定义 CLI 执行器（2026-12-05 可插拔执行器方案 §六.1 / §六.2）。
 *
 * 只做三件事：校验用户定义、把文件里的坏条目归一掉、以及 `loaded` / `custom`
 * 的不可变增删辅助。这里不碰文件、不起进程、不认识 env 开关：
 * - 写盘统一走 `executor-config.ts` 的原子写（保留 mtime+size 缓存）；
 * - 开关（EXECUTOR_PLUGINS / EXECUTOR_CUSTOM）与 HTTP 形状在端点层；
 * - 校验失败的文案由端点原样 400，不静默改值。
 *
 * 归一与严格校验共用同一个解析器，区别只在调用方：
 * - 写端点：解析失败 → 400；
 * - 读文件：解析失败 → 丢弃该条并 console.warn（坏文件不拖垮派活）。
 */

import type { EmployeePermission } from "../../../packages/chancellor/src/types.ts";
import type {
  CustomExecutorDef,
  ExecutorConfig,
  ExecutorProfile,
} from "./executor-config.ts";

/** 自定义执行器 id：小写字母开头，之后小写字母 / 数字 / 连字符，最长 32。 */
export const CUSTOM_EXECUTOR_ID_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;

const MAX_LABEL = 40;
const MAX_COMMAND = 512;
const MAX_BIN = 512;
const MAX_ARGS = 32;
const MAX_ARG_LENGTH = 2_000;
const MAX_ARGS_TOTAL = 8_000;
const MAX_MODEL_ARGS = 8;
const MAX_MODEL_ARG_LENGTH = 500;
const MAX_PERMISSION_ARGS = 8;
const MAX_PERMISSION_ARG_LENGTH = 500;
const MAX_OUTPUT_FIELD = 100;
const MAX_MODELS = 50;
const MAX_MODEL_LENGTH = 100;
const MAX_DOCTOR_ARGS = 8;
const MAX_DOCTOR_ARG_LENGTH = 500;

const PROMPT_TOKEN = "{prompt}";
const MODEL_TOKEN = "{model}";
const PERMISSION_KEYS: EmployeePermission[] = ["read", "edit", "full"];

export interface CustomValidationOptions {
  /** 不能使用的 id（内置清单 + 其它已存在的自定义 id）。 */
  reservedIds: readonly string[];
  /** 更新场景：id 由 URL 固定，body 里若带 id 必须一致。 */
  fixedId?: string;
}

export type CustomValidationResult =
  | { ok: true; value: CustomExecutorDef }
  | { ok: false; message: string };

/**
 * 校验一份自定义执行器定义。
 *
 * `options.fixedId` 给定时 id 不可改；否则 body 里显式 `id` 采用之（形状 + 冲突校验），
 * 没给 id 就按 label 生成（`label` slug，冲突加 `-2`）。
 */
export function parseCustomExecutorInput(
  input: unknown,
  options: CustomValidationOptions,
): CustomValidationResult {
  if (!isRecord(input)) return fail("请求体必须是对象");

  const label = typeof input.label === "string" ? input.label.trim() : "";
  if (!label) return fail("label 不能为空");
  if (label.length > MAX_LABEL) return fail(`label 太长（≤${MAX_LABEL} 字符）`);

  const command = typeof input.command === "string" ? input.command.trim() : "";
  if (!command) return fail("command 不能为空");
  if (command.length > MAX_COMMAND) return fail(`command 太长（≤${MAX_COMMAND} 字符）`);
  if (hasNul(command)) return fail("command 不能包含 NUL");

  const argsResult = readStringArray(input.args, "args", MAX_ARGS, MAX_ARG_LENGTH, MAX_ARGS_TOTAL);
  if ("message" in argsResult) return fail(argsResult.message);
  const args = argsResult.values;

  let promptMode: "arg" | "stdin" = "arg";
  if (input.promptMode !== undefined) {
    if (input.promptMode !== "arg" && input.promptMode !== "stdin") {
      return fail("promptMode 必须是 arg 或 stdin");
    }
    promptMode = input.promptMode;
  }
  const promptArgs = args.filter((arg) => arg.includes(PROMPT_TOKEN));
  if (promptMode === "arg") {
    if (promptArgs.length !== 1) {
      return fail(`promptMode=arg 时 args 里必须恰好有一项包含 ${PROMPT_TOKEN}`);
    }
  } else if (promptArgs.length > 0) {
    return fail(`promptMode=stdin 时 args 不能出现 ${PROMPT_TOKEN}`);
  }

  let modelArgs: string[] | undefined;
  if (input.modelArgs !== undefined) {
    const result = readStringArray(
      input.modelArgs,
      "modelArgs",
      MAX_MODEL_ARGS,
      MAX_MODEL_ARG_LENGTH,
    );
    if ("message" in result) return fail(result.message);
    if (result.values.length > 0) {
      if (!result.values.some((arg) => arg.includes(MODEL_TOKEN))) {
        return fail(`modelArgs 里必须有一项包含 ${MODEL_TOKEN}`);
      }
      modelArgs = result.values;
    }
  }

  let permissions: Partial<Record<EmployeePermission, string[]>> | undefined;
  if (input.permissions !== undefined) {
    if (!isRecord(input.permissions)) return fail("permissions 必须是对象");
    const parsed: Partial<Record<EmployeePermission, string[]>> = {};
    for (const [key, raw] of Object.entries(input.permissions)) {
      if (!(PERMISSION_KEYS as readonly string[]).includes(key)) {
        return fail("permissions 的键只能是 read / edit / full");
      }
      const result = readStringArray(
        raw,
        `permissions.${key}`,
        MAX_PERMISSION_ARGS,
        MAX_PERMISSION_ARG_LENGTH,
      );
      if ("message" in result) return fail(result.message);
      parsed[key as EmployeePermission] = result.values;
    }
    if (Object.keys(parsed).length > 0) permissions = parsed;
  }

  const output = readOutput(input.output);
  if ("message" in output) return fail(output.message);

  let models: string[] | undefined;
  if (input.models !== undefined) {
    const result = readStringArray(input.models, "models", MAX_MODELS, MAX_MODEL_LENGTH);
    if ("message" in result) return fail(result.message);
    if (result.values.length > 0) {
      if (result.values.some((item) => item.length === 0)) {
        return fail("models 里有空项");
      }
      models = result.values;
    }
  }

  let doctorArgs: string[] | undefined;
  if (input.doctorArgs !== undefined) {
    const result = readStringArray(
      input.doctorArgs,
      "doctorArgs",
      MAX_DOCTOR_ARGS,
      MAX_DOCTOR_ARG_LENGTH,
    );
    if ("message" in result) return fail(result.message);
    if (result.values.length > 0) doctorArgs = result.values;
  }

  let timeoutS: number | undefined;
  if (input.timeoutS !== undefined) {
    if (
      typeof input.timeoutS !== "number" ||
      !Number.isInteger(input.timeoutS) ||
      input.timeoutS < 30 ||
      input.timeoutS > 7_200
    ) {
      return fail("timeoutS 必须是 30–7200 之间的整数");
    }
    timeoutS = input.timeoutS;
  }

  let stdout: "pipe" | "file" | undefined;
  if (input.stdout !== undefined) {
    if (input.stdout !== "pipe" && input.stdout !== "file") {
      return fail("stdout 必须是 pipe 或 file");
    }
    stdout = input.stdout;
  }

  const idResult = resolveId(input.id, label, options);
  if ("message" in idResult) return fail(idResult.message);

  return {
    ok: true,
    value: {
      id: idResult.id,
      label,
      command,
      args,
      promptMode,
      output: output.value,
      ...(modelArgs ? { modelArgs } : {}),
      ...(permissions ? { permissions } : {}),
      ...(models ? { models } : {}),
      ...(doctorArgs ? { doctorArgs } : {}),
      ...(timeoutS !== undefined ? { timeoutS } : {}),
      ...(stdout ? { stdout } : {}),
    },
  };
}

/**
 * 读文件时的归一：坏条目丢弃并告警，合法条目保留顺序。
 * 重复 id 视为后者冲突（保留先出现的）。
 */
export function normalizeCustomExecutors(
  raw: unknown,
  reservedIds: readonly string[],
): CustomExecutorDef[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    console.warn("[executor] custom 不是数组，按空清单处理");
    return [];
  }
  const out: CustomExecutorDef[] = [];
  const taken = [...reservedIds];
  for (let index = 0; index < raw.length; index++) {
    const parsed = parseCustomExecutorInput(raw[index], { reservedIds: taken });
    if (!parsed.ok) {
      console.warn(
        `[executor] 自定义执行器第 ${index + 1} 项无效（${parsed.message}），已忽略`,
      );
      continue;
    }
    out.push(parsed.value);
    taken.push(parsed.value.id);
  }
  return out;
}

/** `bin`（命令路径覆盖）：去空白、≤512、不含 NUL；非法返回 undefined。 */
export function normalizeExecutorBin(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const bin = raw.trim();
  if (!bin || bin.length > MAX_BIN || hasNul(bin)) return undefined;
  return bin;
}

/** 由 label 生成 id：`My CLI` → `my-cli`；冲突加 `-2`、`-3`… */
export function generateCustomId(label: string, takenIds: readonly string[]): string {
  const slug = label
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  let base = slug.slice(0, 32);
  if (!/^[a-z]/.test(base)) {
    base = `cli${base ? `-${base}` : ""}`.slice(0, 32);
  }
  if (!base) base = "cli";
  if (!takenIds.includes(base)) return base;
  for (let n = 2; n <= 999; n++) {
    const suffix = `-${n}`;
    const candidate = `${base.slice(0, 32 - suffix.length)}${suffix}`;
    if (!takenIds.includes(candidate)) return candidate;
  }
  return `cli-${Date.now().toString(36).slice(-6)}`;
}

/* ── loaded / custom 的不可变增删（端点读改写用） ──────────────── */

function copyConfig(config: ExecutorConfig): ExecutorConfig {
  return {
    employee: config.employee,
    loaded: [...config.loaded],
    profiles: { ...config.profiles },
    custom: [...config.custom],
  };
}

/** 把条目加入 loaded；`bin` 有值则写进 profile（profile 其余字段保留）。 */
export function withLoadedExecutor(
  config: ExecutorConfig,
  id: string,
  bin?: string,
): ExecutorConfig {
  const next = copyConfig(config);
  if (!next.loaded.includes(id)) next.loaded.push(id);
  const profile: ExecutorProfile = { ...(next.profiles[id] ?? {}) };
  const normalizedBin = normalizeExecutorBin(bin);
  if (normalizedBin) profile.bin = normalizedBin;
  next.profiles[id] = profile;
  return next;
}

/** 从 loaded 移除；profile 保留；默认是它则回 pool；pool 始终保留。 */
export function withoutLoadedExecutor(config: ExecutorConfig, id: string): ExecutorConfig {
  const next = copyConfig(config);
  next.loaded = next.loaded.filter((item) => item !== id);
  if (!next.loaded.includes("pool")) next.loaded.unshift("pool");
  if (next.employee === id) next.employee = "pool";
  return next;
}

/** 创建自定义条目：加入 custom + loaded，profile 保留已有值（通常是空的）。 */
export function withCustomExecutor(
  config: ExecutorConfig,
  def: CustomExecutorDef,
): ExecutorConfig {
  const next = copyConfig(config);
  next.custom.push(def);
  if (!next.loaded.includes(def.id)) next.loaded.push(def.id);
  next.profiles[def.id] = { ...(next.profiles[def.id] ?? {}) };
  return next;
}

/** 更新定义：id 不变，loaded 与 profile 原样保留。 */
export function withUpdatedCustomExecutor(
  config: ExecutorConfig,
  def: CustomExecutorDef,
): ExecutorConfig {
  const next = copyConfig(config);
  next.custom = next.custom.map((item) => (item.id === def.id ? def : item));
  return next;
}

/** 删除定义：custom + loaded + profile 全删；默认是它则回 pool。 */
export function withoutCustomExecutor(config: ExecutorConfig, id: string): ExecutorConfig {
  const next = copyConfig(config);
  next.custom = next.custom.filter((item) => item.id !== id);
  next.loaded = next.loaded.filter((item) => item !== id);
  if (!next.loaded.includes("pool")) next.loaded.unshift("pool");
  const profiles = { ...next.profiles };
  delete profiles[id];
  next.profiles = profiles;
  if (next.employee === id) next.employee = "pool";
  return next;
}

/* ── 内部 ──────────────────────────────────────────────────────── */

function fail(message: string): { ok: false; message: string } {
  return { ok: false, message };
}

function resolveId(
  rawId: unknown,
  label: string,
  options: CustomValidationOptions,
): { id: string } | { message: string } {
  if (options.fixedId !== undefined) {
    if (rawId !== undefined) {
      if (typeof rawId !== "string" || rawId.trim().toLowerCase() !== options.fixedId) {
        return { message: "id 不可修改" };
      }
    }
    return { id: options.fixedId };
  }
  if (rawId !== undefined) {
    if (typeof rawId !== "string") return { message: "id 必须是字符串" };
    const id = rawId.trim().toLowerCase();
    if (!CUSTOM_EXECUTOR_ID_PATTERN.test(id)) {
      return { message: "id 必须是 1–32 位小写字母开头，之后只能是小写字母 / 数字 / 连字符" };
    }
    if (options.reservedIds.includes(id)) {
      return { message: `id ${id} 已被内置执行器或已有自定义占用` };
    }
    return { id };
  }
  return { id: generateCustomId(label, options.reservedIds) };
}

function readOutput(
  raw: unknown,
): { value: CustomExecutorDef["output"] } | { message: string } {
  if (!isRecord(raw)) return { message: "output 必须是对象" };
  if (raw.format === "text") return { value: { format: "text" } };
  if (raw.format === "json") {
    const field = typeof raw.field === "string" ? raw.field.trim() : "";
    if (!field) return { message: "output.field 不能为空" };
    if (field.length > MAX_OUTPUT_FIELD) {
      return { message: `output.field 太长（≤${MAX_OUTPUT_FIELD} 字符）` };
    }
    return { value: { format: "json", field } };
  }
  return { message: "output.format 必须是 text 或 json" };
}

function readStringArray(
  raw: unknown,
  field: string,
  maxItems: number,
  maxItemLength: number,
  maxTotal?: number,
): { values: string[] } | { message: string } {
  if (raw === undefined) return { values: [] };
  if (!Array.isArray(raw)) return { message: `${field} 必须是字符串数组` };
  if (raw.length > maxItems) return { message: `${field} 最多 ${maxItems} 项` };
  const values: string[] = [];
  let total = 0;
  for (let index = 0; index < raw.length; index++) {
    const item = raw[index];
    if (typeof item !== "string") return { message: `${field}[${index}] 必须是字符串` };
    if (hasNul(item)) return { message: `${field}[${index}] 不能包含 NUL` };
    if (item.length > maxItemLength) {
      return { message: `${field}[${index}] 太长（≤${maxItemLength} 字符）` };
    }
    total += item.length;
    if (maxTotal !== undefined && total > maxTotal) {
      return { message: `${field} 总长度太长（≤${maxTotal} 字符）` };
    }
    // models 这类"名字清单"去空白；args 保持原样（空格可能是参数的一部分）。
    values.push(field === "models" ? item.trim() : item);
  }
  return { values };
}

function hasNul(value: string): boolean {
  return value.includes("\u0000");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
