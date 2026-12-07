/**
 * coding-tasks 效果 suite（2026-12-06 P2b：内置池 vs 外部 CLI 执行编码任务）
 *
 * 目的：同一批最小编码任务，比较三种执行条件：
 *   - `pool`：本仓内置池。真正的产品 Harness 需要 durable store / 会话 / 闸门 / 工具注册，
 *     bench 的 `RunContext` 里没有可复用的 Harness 会话，无法直接套用。这里用**等价代理**：
 *     直接调产品同一网关（`resolveModelConfig()` 读 `.env` / `LLM_BASE_URL`）+ 一个最小
 *     tool loop（list_files / read_file / write_file / run_tests / finish）。
 *     **它不是产品池链路，报告必须按等价代理标注。**
 *   - `cli-claude`：`claude -p`，`--permission-mode acceptEdits` + 白名单（Bash/Read/Edit/Write/Glob/Grep），
 *     prompt 走 stdin，单次 180s 超时。
 *   - `cli-codex`：`codex exec`，`-s workspace-write --ephemeral --json`，prompt 走 stdin，
 *     单次 180s 超时。
 *
 * 每个 case 的隔离：把 `fixtures/coding-tasks/<fixture>` 复制到 runner 的 workDir 下，
 * `git init` + 初始 commit；条件只在这份临时仓库里读写。验收由仓库外的
 * `_verify/verify.mjs` 执行：直接 import 源码断言行为，并要求 `node --test` 通过，
 * 因此改/删仓库内测试不能把错误实现变成通过。
 *
 * 判分：`exact`，`expect.value = "pass"`；失败文本写 `fail: timeout` / `fail: no-action` /
 * `fail: wrong-change` / `fail: verifier-timeout`，便于报告做失败分类。
 *
 * 纪律：不打印 key；CLI 的完整 stdout 不进报告（`textPreview` 只保留失败分类短文本）；
 * 临时仓库由 runner 的 teardown 删除（`BENCH_KEEP_WORKDIR=1` 可保留排查）。
 */

import { spawn, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { BenchCase, BenchSuite, CaseOutput, Condition, RunContext } from "../runners/types.ts";
import { resolveModelConfig, type ModelConfig } from "./_memory-bench-lib.ts";

const HERE = import.meta.dirname;
const BENCH_DIR = resolve(HERE, "..");
const DATASET = join(BENCH_DIR, "cases", "coding-tasks", "v1.json");
const FIXTURES_DIR = join(BENCH_DIR, "fixtures", "coding-tasks");
const VERIFIER = join(FIXTURES_DIR, "_verify", "verify.mjs");

/** 单次 CLI 调用上限；suite 超时留出验收时间。 */
const AGENT_TIMEOUT_MS = 180_000;
const VERIFY_TIMEOUT_MS = 60_000;
const SUITE_TIMEOUT_MS = 260_000;
const MAX_POOL_STEPS = 16;
const MAX_CAPTURE = 1_000_000;

const CONDITIONS: Condition[] = [
  { name: "pool", env: {} },
  { name: "cli-claude", env: {} },
  { name: "cli-codex", env: {} },
];

interface RunState {
  condition: string;
  model?: ModelConfig;
  /** 非空表示该条件整体不可用（缺二进制 / 版本探测失败）。 */
  unavailable?: string;
}

const stateByWorkDir = new Map<string, RunState>();

const POOL_SYSTEM_PROMPT = [
  "You are a careful coding agent working in an isolated git repository.",
  "The repository root is the current working directory. Work only inside it; never touch .git or paths outside it.",
  "Use the provided tools to inspect files, edit files, and run the tests.",
  "Do not ask the user questions. The acceptance command is run outside your session after you finish.",
  "When the task is complete, reply with a short summary and make no further tool calls.",
].join("\n");

const POOL_TOOLS = [
  {
    type: "function",
    function: {
      name: "list_files",
      description: "List files in the repository. Path is relative to the repository root; omit for root.",
      parameters: {
        type: "object",
        properties: { path: { type: "string" } },
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "read_file",
      description: "Read a UTF-8 text file. Path is relative to the repository root.",
      parameters: {
        type: "object",
        properties: { path: { type: "string" } },
        required: ["path"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "write_file",
      description: "Create or overwrite a UTF-8 text file with the given content. Path is relative to the repository root.",
      parameters: {
        type: "object",
        properties: { path: { type: "string" }, content: { type: "string" } },
        required: ["path", "content"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "run_tests",
      description: "Run `node --test` in the repository (or on a relative path) and return the exit code and output tail.",
      parameters: {
        type: "object",
        properties: { path: { type: "string" } },
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "finish",
      description: "Signal that the task is complete. Use only after all edits are written.",
      parameters: { type: "object", properties: {}, additionalProperties: false },
    },
  },
];

interface CommandResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  spawnError?: string;
}

interface AgentRun {
  timedOut: boolean;
  code: number | null;
  tokens: number | null;
}

const suite: BenchSuite = {
  name: "coding-tasks",
  datasetPath: DATASET,
  conditions: CONDITIONS,
  timeoutMs: SUITE_TIMEOUT_MS,

  async setup(ctx: RunContext): Promise<void> {
    if (ctx.condition === "pool") {
      const model = resolveModelConfig();
      console.log(`[config] pool baseUrl=${model.baseUrl} (${model.baseUrlSource}) model=${model.model}`);
      stateByWorkDir.set(ctx.workDir, { condition: ctx.condition, model });
      return;
    }

    const cli = ctx.condition === "cli-claude" ? "claude" : ctx.condition === "cli-codex" ? "codex" : "";
    if (!cli) throw new Error(`unknown condition: ${ctx.condition}`);
    const probe = await runCli(cli, ["--version"], ctx.workDir, "", 20_000);
    const version = (probe.stdout || probe.stderr).trim().split(/\r?\n/)[0] ?? "";
    if (probe.timedOut || probe.code !== 0 || probe.spawnError) {
      const reason = probe.timedOut
        ? "version probe timed out"
        : probe.spawnError ?? `version probe exited ${probe.code}`;
      console.warn(`[coding-tasks] ${ctx.condition} unavailable: ${reason}`);
      stateByWorkDir.set(ctx.workDir, { condition: ctx.condition, unavailable: reason });
      return;
    }
    console.log(`[config] ${ctx.condition} version=${version || "unknown"}`);
    stateByWorkDir.set(ctx.workDir, { condition: ctx.condition });
  },

  async runCase(c: BenchCase, ctx: RunContext): Promise<CaseOutput> {
    const state = stateByWorkDir.get(ctx.workDir);
    if (!state) throw new Error("setup did not run for this workDir");

    const task = requireString(c.input, "task", c.id);
    const fixture = optionalString(c.input, "fixture") ?? c.id;
    const verifierTask = optionalString(c.input, "verifier") ?? fixture;
    const acceptance = optionalString(c.input, "acceptance") ?? `node verify.mjs ${verifierTask} <repo>`;

    // `mkdtemp` 在 Windows 上可能返回 8.3 短路径（TOURWE~1）；Claude Code 的权限层
    // 会把短路径当成 suspicious path，拒绝 Edit/Write。统一换成真实长路径。
    const repo = join(canonicalPath(ctx.workDir), `repo-${slug(c.id)}`);
    prepareRepo(fixture, repo);
    const started = Date.now();

    if (state.unavailable) {
      return {
        text: "unavailable",
        error: `unavailable: ${state.unavailable}`,
        latencyMs: Date.now() - started,
      };
    }

    const agent = await runAgent(state, task, acceptance, repo);
    if (agent.timedOut) {
      return { text: "fail: timeout", ...tokenField(agent.tokens), latencyMs: Date.now() - started };
    }

    const changed = hasWorkingTreeChanges(repo);
    const verified = await runCommand(process.execPath, [VERIFIER, verifierTask, repo], {
      cwd: repo,
      timeoutMs: VERIFY_TIMEOUT_MS,
    });

    let text: string;
    if (verified.timedOut) text = "fail: verifier-timeout";
    else if (verified.code === 0) text = "pass";
    else if (!changed) text = "fail: no-action";
    else text = "fail: wrong-change";

    return { text, ...tokenField(agent.tokens), latencyMs: Date.now() - started };
  },

  async teardown(ctx: RunContext): Promise<void> {
    stateByWorkDir.delete(ctx.workDir);
  },
};

async function runAgent(
  state: RunState,
  task: string,
  acceptance: string,
  repo: string,
): Promise<AgentRun> {
  const prompt = promptFor(task, acceptance);
  if (state.condition === "pool") {
    if (!state.model) throw new Error("pool condition has no model config");
    return runPoolAgent(repo, prompt, state.model);
  }
  if (state.condition === "cli-claude") return runClaude(repo, prompt);
  if (state.condition === "cli-codex") return runCodex(repo, prompt);
  throw new Error(`unknown condition: ${state.condition}`);
}

function promptFor(task: string, acceptance: string): string {
  return [
    "You are working inside an isolated git repository. The current working directory is the repository root.",
    "Edit files in this repository only; do not touch anything outside it.",
    "Do not ask questions. Complete the task in one pass, then stop.",
    "",
    "TASK:",
    task,
    "",
    "The grader runs this acceptance command outside your session:",
    acceptance,
  ].join("\n");
}

// ── pool：产品网关 + 最小 tool loop（等价代理，不是产品池）────────────────

async function runPoolAgent(repo: string, prompt: string, model: ModelConfig): Promise<AgentRun> {
  const messages: any[] = [
    { role: "system", content: POOL_SYSTEM_PROMPT },
    { role: "user", content: prompt },
  ];
  const deadline = Date.now() + AGENT_TIMEOUT_MS;
  let tokens = 0;
  let sawUsage = false;

  for (let step = 0; step < MAX_POOL_STEPS; step += 1) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return { timedOut: true, code: null, tokens: sawUsage ? tokens : null };

    let response: PoolChatResponse;
    try {
      response = await requestChat(model, messages, Math.min(remaining, 60_000));
    } catch (error) {
      if (Date.now() >= deadline) return { timedOut: true, code: null, tokens: sawUsage ? tokens : null };
      throw error;
    }

    if (response.usage?.total_tokens !== undefined) {
      tokens += response.usage.total_tokens;
      sawUsage = true;
    }
    if (response.error?.message) throw new Error(`model error: ${response.error.message}`);

    const message = response.choices?.[0]?.message;
    if (!message) throw new Error("model response missing choices[0].message");
    messages.push(message);

    const calls = message.tool_calls ?? [];
    if (calls.length === 0) break;

    let finished = false;
    for (const call of calls) {
      const result = executePoolTool(repo, call.function?.name ?? "", call.function?.arguments ?? "");
      messages.push({
        role: "tool",
        tool_call_id: call.id,
        content: result.output,
      });
      if (result.done) finished = true;
    }
    if (finished) break;
  }

  return { timedOut: false, code: 0, tokens: sawUsage ? tokens : null };
}

interface PoolChatResponse {
  choices?: Array<{
    message?: {
      role?: string;
      content?: string | null;
      tool_calls?: Array<{
        id: string;
        type?: string;
        function?: { name?: string; arguments?: string };
      }>;
    };
  }>;
  usage?: { total_tokens?: number };
  error?: { message?: string };
}

async function requestChat(
  model: ModelConfig,
  messages: any[],
  timeoutMs: number,
): Promise<PoolChatResponse> {
  const response = await fetch(`${model.baseUrl}/chat/completions`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${model.apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: model.model,
      messages,
      tools: POOL_TOOLS,
      tool_choice: "auto",
      temperature: 0,
      max_tokens: 4096,
      enable_thinking: false,
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw new Error(`model request failed HTTP ${response.status}: ${body.slice(0, 300)}`);
  }
  return (await response.json()) as PoolChatResponse;
}

function executePoolTool(repo: string, name: string, rawArgs: string): { output: string; done?: boolean } {
  let args: Record<string, any> = {};
  if (rawArgs.trim()) {
    try {
      const parsed = JSON.parse(rawArgs);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) args = parsed;
    } catch {
      return { output: `error: tool arguments are not valid JSON: ${rawArgs.slice(0, 200)}` };
    }
  }

  try {
    switch (name) {
      case "list_files": {
        const root = safePath(repo, typeof args.path === "string" && args.path.trim() ? args.path : ".");
        const files: string[] = [];
        walkFiles(repo, root, files);
        return { output: files.length > 0 ? files.join("\n") : "(empty)" };
      }
      case "read_file": {
        const abs = safePath(repo, requireArg(args, "path"));
        const text = readFileSync(abs, "utf8");
        const capped = text.length > 40_000 ? `${text.slice(0, 40_000)}\n…(truncated)` : text;
        return { output: capped };
      }
      case "write_file": {
        const abs = safePath(repo, requireArg(args, "path"), { mustExist: false });
        const content = args.content;
        if (typeof content !== "string") return { output: "error: content must be a string" };
        mkdirSync(dirname(abs), { recursive: true });
        writeFileSync(abs, content, "utf8");
        return { output: `wrote ${relative(repo, abs).replaceAll("\\", "/")} (${content.length} chars)` };
      }
      case "run_tests": {
        const target =
          typeof args.path === "string" && args.path.trim() ? [safePath(repo, args.path)] : [];
        const result = spawnSync(process.execPath, ["--test", ...target], {
          cwd: repo,
          encoding: "utf8",
          timeout: 30_000,
        });
        const combined = `${result.stdout ?? ""}\n${result.stderr ?? ""}`.trim();
        const tail = combined.length > 4000 ? combined.slice(-4000) : combined;
        return { output: `exit=${result.status ?? "null"}\n${tail}` };
      }
      case "finish":
        return { output: "done", done: true };
      default:
        return { output: `error: unknown tool "${name}"` };
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { output: `error: ${message}` };
  }
}

function walkFiles(repo: string, dir: string, out: string[]): void {
  if (out.length >= 200) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === ".git" || entry.name === "node_modules") continue;
    const abs = join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(repo, abs, out);
    } else {
      out.push(relative(repo, abs).replaceAll("\\", "/"));
    }
    if (out.length >= 200) return;
  }
}

function safePath(repo: string, path: string, options: { mustExist?: boolean } = {}): string {
  const abs = resolve(repo, path);
  const rel = relative(repo, abs);
  if (rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error(`path escapes the repository: ${path}`);
  }
  if (rel.split(/[\\/]/).includes(".git")) {
    throw new Error("refusing to access .git");
  }
  if (options.mustExist !== false && !existsSync(abs)) {
    throw new Error(`path does not exist: ${path}`);
  }
  return abs;
}

function requireArg(args: Record<string, any>, key: string): string {
  const value = args[key];
  if (typeof value !== "string" || value.length === 0) throw new Error(`${key} is required`);
  return value;
}

// ── CLI 条件 ────────────────────────────────────────────────────────────────

async function runClaude(repo: string, prompt: string): Promise<AgentRun> {
  const args = [
    "-p",
    "--permission-mode",
    "acceptEdits",
    "--permission-prompts",
    "none",
    "--output-format",
    "json",
    "--allowedTools",
    "Bash",
    "Read",
    "Edit",
    "Write",
    "Glob",
    "Grep",
  ];
  const result = await runCli("claude", args, repo, prompt, AGENT_TIMEOUT_MS);
  const parsed = parseLastJsonObject(result.stdout);
  return {
    timedOut: result.timedOut,
    code: result.code,
    tokens: claudeTotalTokens(parsed),
  };
}

function claudeTotalTokens(parsed: any): number | null {
  const usage = parsed?.usage;
  if (!usage || typeof usage !== "object") return null;
  const parts = [
    usage.input_tokens,
    usage.cache_creation_input_tokens,
    usage.cache_read_input_tokens,
    usage.output_tokens,
  ].filter((value): value is number => typeof value === "number");
  return parts.length > 0 ? parts.reduce((sum, value) => sum + value, 0) : null;
}

async function runCodex(repo: string, prompt: string): Promise<AgentRun> {
  const args = [
    "exec",
    "-s",
    "workspace-write",
    "--skip-git-repo-check",
    "--ephemeral",
    "--json",
    "-",
  ];
  const result = await runCli("codex", args, repo, prompt, AGENT_TIMEOUT_MS);
  return {
    timedOut: result.timedOut,
    code: result.code,
    tokens: codexTotalTokens(result.stdout),
  };
}

function codexTotalTokens(stdout: string): number | null {
  let total = 0;
  let saw = false;
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.trim().startsWith("{")) continue;
    try {
      const event = JSON.parse(line);
      if (event?.type === "turn.completed" && event.usage) {
        const input = Number(event.usage.input_tokens ?? 0);
        const output = Number(event.usage.output_tokens ?? 0);
        total += (Number.isFinite(input) ? input : 0) + (Number.isFinite(output) ? output : 0);
        saw = true;
      }
    } catch {
      // 非 JSON 行忽略
    }
  }
  return saw ? total : null;
}

/**
 * 调 CLI。Windows 上 npm 全局 bin 是 `.cmd`，Node 的 spawn 不能直接执行，
 * 所以经 `cmd.exe /d /s /c` 跑固定的命令行；prompt 一律走 stdin，避免引号/换行注入。
 */
async function runCli(
  name: string,
  args: string[],
  repo: string,
  prompt: string,
  timeoutMs: number,
): Promise<CommandResult> {
  if (process.platform === "win32") {
    const commandLine = [name, ...args.map(quoteForCmd)].join(" ");
    return runCommand(process.env.ComSpec ?? "cmd.exe", ["/d", "/s", "/c", commandLine], {
      cwd: repo,
      timeoutMs,
      stdin: prompt,
    });
  }
  return runCommand(name, args, { cwd: repo, timeoutMs, stdin: prompt });
}

function quoteForCmd(arg: string): string {
  return /[\s"&|<>^()]/.test(arg) ? `"${arg.replaceAll('"', '""')}"` : arg;
}

// ── 进程执行 ────────────────────────────────────────────────────────────────

interface RunCommandOptions {
  cwd: string;
  timeoutMs: number;
  stdin?: string;
}

function runCommand(command: string, args: string[], options: RunCommandOptions): Promise<CommandResult> {
  return new Promise((resolvePromise) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: process.env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      detached: process.platform !== "win32",
    });

    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let killFallback: ReturnType<typeof setTimeout> | undefined;

    const finish = (code: number | null, spawnError?: string): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (killFallback) clearTimeout(killFallback);
      resolvePromise({ code, stdout, stderr, timedOut, ...(spawnError ? { spawnError } : {}) });
    };

    timer = setTimeout(() => {
      timedOut = true;
      killTree(child.pid);
      killFallback = setTimeout(() => finish(null), 5_000);
    }, options.timeoutMs);

    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdout.length < MAX_CAPTURE) stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < MAX_CAPTURE) stderr += chunk.toString("utf8");
    });
    child.on("error", (error) => {
      finish(null, error.message);
    });
    child.on("close", (code) => {
      finish(code);
    });

    if (options.stdin !== undefined) {
      child.stdin?.end(options.stdin);
    } else {
      child.stdin?.end();
    }
  });
}

function killTree(pid: number | undefined): void {
  if (!pid) return;
  if (process.platform === "win32") {
    spawn("taskkill", ["/pid", String(pid), "/T", "/F"], {
      stdio: "ignore",
      windowsHide: true,
    });
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // 已退出
    }
  }
}

function parseLastJsonObject(text: string): any | null {
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index];
    if (!line.startsWith("{")) continue;
    try {
      return JSON.parse(line);
    } catch {
      // 继续找上一行
    }
  }
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

// ── 仓库准备与状态 ──────────────────────────────────────────────────────────

function prepareRepo(fixture: string, repo: string): void {
  const source = join(FIXTURES_DIR, fixture);
  if (!existsSync(source)) throw new Error(`fixture not found: ${source}`);
  rmSync(repo, { recursive: true, force: true });
  cpSync(source, repo, { recursive: true });
  git(repo, ["init", "-q"]);
  git(repo, ["config", "user.email", "bench@local"]);
  git(repo, ["config", "user.name", "bench"]);
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-qm", "fixture: initial state"]);
}

function git(repo: string, args: string[]): void {
  const result = spawnSync("git", args, { cwd: repo, encoding: "utf8", timeout: 30_000 });
  if (result.status !== 0) {
    const detail = (result.stderr || result.error?.message || "").trim();
    throw new Error(`git ${args.join(" ")} failed: ${detail}`);
  }
}

function hasWorkingTreeChanges(repo: string): boolean {
  const result = spawnSync("git", ["status", "--porcelain", "--untracked-files=all"], {
    cwd: repo,
    encoding: "utf8",
    timeout: 30_000,
  });
  if (result.status !== 0) return false;
  return result.stdout.trim().length > 0;
}

function requireString(input: Record<string, any>, key: string, caseId: string): string {
  const value = input?.[key];
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`case ${caseId}: input.${key} must be a non-empty string`);
  }
  return value;
}

function optionalString(input: Record<string, any>, key: string): string | undefined {
  const value = input?.[key];
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

function tokenField(tokens: number | null): { tokens?: number } {
  return tokens === null ? {} : { tokens };
}

function slug(value: string): string {
  return value.replace(/[^A-Za-z0-9._+-]+/g, "_") || "x";
}

function canonicalPath(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return path;
  }
}

export default suite;
