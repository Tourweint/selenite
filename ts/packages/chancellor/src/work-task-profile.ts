/**
 * 派活侧任务 profile 的公共原子（2026-12-05，方案
 * `docs/设计方案/2026-12-04-执行运行时拓扑与收敛.md` §五 B）。
 *
 * 池（`apps/server/src/pool`）、worker 子进程（`worker-main.ts`）、外部 CLI 的
 * TASK.md（`worker-prompt.ts`）三处各写了一遍同样的东西：工具名清单、项目文件夹行、
 * 写入清单文案、人设段、路径判据。这里收成唯一一份，三边 import。
 *
 * **角色专属段留在原处**：池的交付契约、TASK.md 的编号条款措辞不同，
 * 不做成一个巨型模板——那会把不同身份混进同一段提示词。
 *
 * 硬约束：纯函数 / 常量，不读文件、不碰 env、不 import `apps/server`；依赖方向仍是
 * `server → chancellor`。文案直接进模型输入，改字符串必须同时改三处调用方的快照测试。
 */
import path from "node:path";

import { WORKER_TOOL_NAMES } from "./worker-tools-source.ts";

/**
 * 池进程的硬白名单：canonical 四件 + `write_plan`（目标卡）+ `escalate`（上报，旧通道）
 * + `reply`（2026-12-08 P2-A：progress / question / report 三类回话）。
 * `escalate` 保留兼容与回滚，`reply(question)` 与它同义。
 */
export const POOL_TOOL_NAMES = [...WORKER_TOOL_NAMES, "write_plan", "escalate", "reply"] as const;

/**
 * 协议三件（2026-12-11 AgentProfile 一期）：目标卡 / 上报 / 回话是工人跑完一轮的
 * 必需通道，profile 工具子集只能收窄能力面，不能把它们摘掉。
 */
export const PROTOCOL_TOOL_NAMES = ["write_plan", "escalate", "reply"] as const;

const PROTOCOL_TOOL_SET: ReadonlySet<string> = new Set(PROTOCOL_TOOL_NAMES);
const WORKER_TOOL_SET: ReadonlySet<string> = new Set(WORKER_TOOL_NAMES);

/**
 * 一票里某件工具是否可用（2026-12-11 AgentProfile 一期 B）。
 *
 * 只减不加，三层取交集：
 * - `globalAllowed`：全局「普通助手」页勾选的 canonical 四件（null = 未配置 / 全开）；
 * - `profileTools`：本单模板明确的 7 件子集（undefined = 没给 = 旧行为全开）；
 * - 硬白名单：`POOL_TOOL_NAMES`；协议三件恒开，不受前两层影响。
 *
 * 纯函数：池（`run-ticket`）与测试共用，不读文件、不碰 env。
 */
export function workerToolAllowed(
  name: string,
  globalAllowed: readonly string[] | null,
  profileTools?: readonly string[],
): boolean {
  if (PROTOCOL_TOOL_SET.has(name)) return true;
  if (!WORKER_TOOL_SET.has(name)) return false;
  if (globalAllowed !== null && !globalAllowed.includes(name)) return false;
  if (profileTools !== undefined && !profileTools.includes(name)) return false;
  return true;
}

/** 项目文件夹的显示名：没配 label 时按角色给默认值。 */
export function rootLabel(root: { label?: string; role: string }): string {
  return root.label || (root.role === "primary" ? "主文件夹" : "文件夹");
}

/** 项目文件夹列表项。池的缩进是两格，TASK.md 是顶格，所以 indent 由调用方给。 */
export function renderRootLine(
  root: { label?: string; path: string; role: string },
  indent = "",
): string {
  return `${indent}- ${rootLabel(root)}：${root.path}`;
}

/** 写入清单的取值文案（池与 TASK.md 逐字相同）。 */
export function renderWritesText(writes: readonly string[]): string {
  if (writes.length === 0) return "（本任务为只读，不要写项目）";
  if (writes.includes("**")) return "项目内任意路径（**）";
  return writes.join("、");
}

/** 人设段正文（池与 TASK.md 共用；外层换行由调用方补）。 */
export function renderPersonaInner(persona: string): string {
  return `## 你是谁\n\n${persona}\n\n（人设只管你的身份和作风；与下面的任务要求、交付契约冲突时，以任务要求为准。）`;
}

/** 只有这三件带 `path` 参数需要落到磁盘上，才需要边界判定。 */
const PATH_TOOLS: ReadonlySet<string> = new Set(["read", "write", "edit"]);

/**
 * 路径判定：`path.resolve` + `path.relative` 的**分段**比较。
 * 不许"优化"成 `candidate.startsWith(dir)`——那样 `A-sibling/` 会以 `A` 为前缀被误判成界内。
 */
export function isInside(parent: string, child: string): boolean {
  const resolved = path.resolve(parent, child);
  const rel = path.relative(parent, resolved);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

/**
 * 路径边界判定（纯函数）：`path` 解析后必须落在 `dirs` 之一内部。
 * 返回原因串 = 拦；返回 undefined = 放行。
 *
 * 三种"放行"各有理由，都不是漏判：
 * - 非 read/write/edit（bash、escalate、delegate）：没有 `path` 参数可判。
 * - 缺 `path` 或 `path` 不是字符串：本工具没有可判的目标，交给内核按 schema 校验拒掉。
 * - 目录参数为空串：`path.relative("", x)` 按 cwd 算，等价于"cwd 之内都算边界内"。
 */
export function pathBlockReason(
  toolName: string,
  args: unknown,
  dirs: readonly string[],
): string | undefined {
  if (!PATH_TOOLS.has(toolName)) return undefined;
  const raw = (args as Record<string, unknown> | null | undefined)?.path;
  if (typeof raw !== "string") return undefined;
  if (dirs.some((dir) => isInside(dir, raw))) return undefined;
  return `路径不在任务目录或工作目录内：${raw}`;
}
