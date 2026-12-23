/**
 * 派活工人扩容装配（2026-12-22 设计 §三 / §四 / §3.3）。
 *
 * 池 / host 共用的扩展工具装配：只读探索（ls/glob/grep）、技能（skill + 索引冻结）、
 * 联网搜索（web_search）、白名单 MCP 代理工具。纯层（开关、三层交集、目录白名单）
 * 在 chancellor / core；本模块只做进程装配接线，不读真模型、不建 MCP 连接。
 *
 * 边界：
 * - 池进程不 import / 构造 McpManager、不读 MCP server 配置；MCP 调用要么 host 同进程
 *   直调宿主执行函数，要么经 HTTP 回调宿主内部 API（方案 A）。
 * - 技能集 = 全局启用 ∩ worker 覆盖键（`WORKER_SKILL_OWNER`），排除 6 份总管 / 对话专用
 *   内置技能；票开工冻结 names + 索引摘要，续跑只读快照。
 * - 释放链：会话级技能冻结表由 `releaseWorkerConversation` 清；MCP 定义表 / 扩展工具集
 *   是进程级静态，不在按会话释放里清。
 */

import type { ToolRegistration, ToolExecutionResult } from "@earendil-works/pi-durable";
import {
  createSkillStore,
  getSkillState,
  resolveSkillsDir,
  skillStateEnabled,
  skillsIndexSummaryChars,
  WORKER_SKILL_OWNER,
  type SkillStore,
} from "@lifediary/skills";
import { searchModule } from "@lifediary/llm";
import {
  workerMcpEnabled,
  workerReadToolsEnabled,
  workerSkillsEnabled,
  workerWebSearchEnabled,
} from "@lifediary/core/flags";

import { createFileTools } from "../file-tools.ts";
import { createSkillTool } from "../skill-tools.ts";
import { createWebSearchTool } from "../search-tools.ts";
import { filterWorkerMcpDefs, type WorkerMcpToolDef } from "../mcp-tools.ts";

/**
 * 6 份总管 / 对话专用内置技能（设计 §4.3）：依赖记忆 / recall / routine 等工人没有的
 * 工具或主对话交互，固定名单排除，不进工人索引、取不到全文。
 */
export const WORKER_EXCLUDED_SKILLS: ReadonlySet<string> = new Set([
  "delegate",
  "meeting_guide",
  "recall_guide",
  "persona_memory",
  "memory_import",
  "work_review",
]);

/** 票开工冻结的技能快照：名字集 + 索引摘要文本（随会话落 session.json）。 */
export interface WorkerSkillSnapshot {
  names: string[];
  indexText: string;
}

/** 按会话号挂的技能冻结表；续跑回收后按 session.json 回读恢复。 */
const frozenSnapshots = new Map<number, WorkerSkillSnapshot>();

let cachedStore: SkillStore | null = null;

/** 测试隔离出口：清进程级 store 缓存与会话冻结表（进程级宿主 MCP 连接不在此清）。 */
export function resetWorkerExpandedForTests(): void {
  cachedStore = null;
  frozenSnapshots.clear();
}

/**
 * 工人技能读取链：与主对话同源（`resolveSkillsDir` 全链），可见性 = 全局启用 ∩ worker
 * 覆盖键；6 份专用内置在 `visibleFor` / `visible` 层直接排除。store 进程级复用，
 * 按会话冻结由本模块的快照表承担。
 */
function workerSkillStore(env: NodeJS.ProcessEnv): SkillStore | null {
  if (cachedStore) return cachedStore;
  const visible = (name: string): boolean => {
    if (WORKER_EXCLUDED_SKILLS.has(name)) return false;
    return !skillStateEnabled() || getSkillState().isEnabled(name);
  };
  const visibleFor = (partnerId: string, name: string): boolean => {
    if (WORKER_EXCLUDED_SKILLS.has(name)) return false;
    return !skillStateEnabled() || getSkillState().isEnabledFor(partnerId, name);
  };
  // 目录解析按调用 env 现读（resolveSkillsDir 内部按 env 取路径），模块导入不触发解析。
  const dirs = resolveSkillsDir({ env }).dirs.map((source) => source.dir);
  try {
    cachedStore = createSkillStore(dirs, {
      visible,
      visibleFor,
      // 工人侧不跳过启停位：内置专用技能已在上面按名单排除，其余受启停位管辖。
      isCore: () => false,
      indexSummaryChars: skillsIndexSummaryChars(env),
    });
  } catch {
    cachedStore = null;
  }
  return cachedStore;
}

/**
 * 票开工前算技能快照（不绑会话号）：names = 本票可用技能，indexText = 索引摘要。
 * 空集返回 `{ names: [], indexText: "" }`——装配层据此决定不注册 `skill` 工具。
 */
export function prepareWorkerSkillSnapshot(env: NodeJS.ProcessEnv): WorkerSkillSnapshot {
  const store = workerSkillStore(env);
  if (!store) return { names: [], indexText: "" };
  const names = store.names(WORKER_SKILL_OWNER);
  const indexText = store.previewIndex?.(WORKER_SKILL_OWNER) ?? "";
  return { names, indexText };
}

/** 会话号确定后把快照挂到冻结表；同一会话重复绑定沿用旧快照（不重读目录 / 开关）。 */
export function bindWorkerSkillSnapshot(
  conversationId: number,
  snapshot: WorkerSkillSnapshot,
): WorkerSkillSnapshot {
  const existing = frozenSnapshots.get(conversationId);
  if (existing) return existing;
  const next: WorkerSkillSnapshot = {
    names: snapshot.names.filter((name) => typeof name === "string"),
    indexText: typeof snapshot.indexText === "string" ? snapshot.indexText : "",
  };
  frozenSnapshots.set(conversationId, next);
  return next;
}

/** 续跑：从 session.json 回读快照并恢复冻结；坏形状回 undefined（按无技能跑）。 */
export function restoreWorkerSkillSnapshot(
  conversationId: number,
  snapshot: WorkerSkillSnapshot | undefined,
): WorkerSkillSnapshot | undefined {
  if (!snapshot || !Array.isArray(snapshot.names)) return undefined;
  return bindWorkerSkillSnapshot(conversationId, {
    names: snapshot.names.filter((name) => typeof name === "string"),
    indexText: typeof snapshot.indexText === "string" ? snapshot.indexText : "",
  });
}

/** 取某会话的冻结快照（skill 工具校验名字用）；没冻结过 = undefined。 */
export function workerSkillSnapshotOf(conversationId: number): WorkerSkillSnapshot | undefined {
  return frozenSnapshots.get(conversationId);
}

/** 票结束释放：清该会话的技能冻结；进程级 store / 宿主 MCP 连接不在此清。 */
export function releaseWorkerConversation(conversationId: number): void {
  frozenSnapshots.delete(conversationId);
}

/**
 * 包一层 SkillStore：`manual` 只认本票冻结 names（找不到回 undefined → skill_not_found），
 * 不随启停位 / 目录变化追新；索引文本直接取冻结快照。
 */
function workerSkillAdapter(store: SkillStore): SkillStore {
  return {
    names: () => store.names(WORKER_SKILL_OWNER),
    manual(name, _partnerId, conversationId) {
      const snapshot =
        conversationId === undefined || conversationId === null
          ? undefined
          : frozenSnapshots.get(conversationId);
      // 没有本票冻结快照 = 没有可取的技能（不能退回进程级可见名单，否则绕过按票冻结）。
      if (!snapshot || !snapshot.names.includes(name)) return undefined;
      return store.manual(name, WORKER_SKILL_OWNER);
    },
    indexFor(conversationId) {
      return frozenSnapshots.get(conversationId)?.indexText;
    },
    previewIndex: store.previewIndex ? () => store.previewIndex!(WORKER_SKILL_OWNER) : undefined,
    reload: store.reload,
  };
}

/** MCP 调用器：host 同进程直调 `callWorkerMcpTool`；pool 进程走 HTTP 回调。 */
export type WorkerMcpCall = (
  name: string,
  args: Record<string, unknown>,
) => Promise<ToolExecutionResult>;

/**
 * 把 MCP 定义表注册成工人代理工具：同名同 schema，execute 回调注入的调用器。
 * 代理工具不做审批、不持有连接；失败由调用器回失败结果。
 */
export function createWorkerMcpProxyTools(
  defs: readonly WorkerMcpToolDef[],
  call: WorkerMcpCall,
): ToolRegistration[] {
  return defs.map((def) => ({
    name: def.name,
    description: def.description,
    parameters: def.parameters,
    replay: "unsafe",
    execute: async (args) => {
      const argument = args && typeof args === "object" ? (args as Record<string, unknown>) : {};
      return call(def.name, argument);
    },
  }));
}

/**
 * 池进程 MCP HTTP 回调（方案 A）：POST 宿主内部 API `/api/v1/agent/worker-mcp/call`，
 * Bearer `AGENT_TOKEN`。池进程不持 MCP 配置 / 连接；宿主超时 / 重启时调用失败，
 * 语义与池内工具失败一致。
 */
export function createWorkerMcpHttpClient(
  baseUrl: string,
  token: string,
  runtime: "pool" | "host" = "pool",
): WorkerMcpCall {
  const endpoint = `${baseUrl.replace(/\/$/, "")}/api/v1/agent/worker-mcp/call`;
  return async (name, args) => {
    let response: Response;
    try {
      response = await fetch(endpoint, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: token ? `Bearer ${token}` : "",
        },
        body: JSON.stringify({ name, args, runtime }),
      });
    } catch {
      return { output: [{ type: "text", text: "MCP 调用失败：宿主不可达" }], isError: true };
    }
    if (!response.ok) {
      return {
        output: [{ type: "text", text: `MCP 调用被拒绝（HTTP ${response.status}）` }],
        isError: true,
      };
    }
    const body = (await response.json().catch(() => null)) as
      | { ok?: boolean; result?: ToolExecutionResult }
      | null;
    if (!body?.ok || !body.result) {
      return { output: [{ type: "text", text: "MCP 调用返回异常结果" }], isError: true };
    }
    return body.result;
  };
}

export interface WorkerExtraToolsDeps {
  env: NodeJS.ProcessEnv;
  /** 本票边界目录（按会话号现取）：任务目录 / 工作目录 / 项目根。 */
  rootsOf: (conversationId?: number) => readonly string[];
  /** 本票工作目录（按会话号现取）：glob / grep 缺省根，不回落主工作区。 */
  workDirOf: (conversationId?: number) => string;
  /** 本票冻结技能名（工单快照）；不传 = 进程级 store.names。空集时不注册 skill。 */
  skillNames?: readonly string[];
  /** 本票白名单内的 MCP 定义；不传 / 空 = 不挂 MCP。 */
  mcpDefs?: readonly WorkerMcpToolDef[];
  /** MCP 调用器；与 `mcpDefs` 配套。 */
  mcpCall?: WorkerMcpCall;
}

export interface WorkerExtraTools {
  extraTools: ToolRegistration[];
  extraToolNames: string[];
}

/**
 * 装配层追加工具集合（进程级 registry 只建一次，闭包按"当前票"现取目录）。
 * 各分项开关在装配层生效；总闸 `WORKER_EXPANDED` 关着时各分项函数已回 false。
 */
export function buildWorkerExtraTools(deps: WorkerExtraToolsDeps): WorkerExtraTools {
  const env = deps.env;
  const extraTools: ToolRegistration[] = [];

  if (workerReadToolsEnabled(env)) {
    extraTools.push(
      ...createFileTools({
        // 工人侧以本票 workDir 为默认根（省略/相对 path 落在这里）；边界仍包含全部
        // 任务目录 / 工作目录 / 项目根。主进程的 file-tools 不受影响。
        roots: (conversationId) => [deps.workDirOf(conversationId), ...deps.rootsOf(conversationId)],
        cwd: deps.workDirOf,
        access: () => "read-only",
      }),
    );
  }

  if (workerSkillsEnabled(env)) {
    const store = workerSkillStore(env);
    const names = deps.skillNames ?? (store ? store.names(WORKER_SKILL_OWNER) : []);
    // 空技能集：本票工具面不注册 skill（续跑快照为空同口径）。
    if (store && names.length > 0) {
      extraTools.push(
        createSkillTool({
          skills: workerSkillAdapter(store),
          skillOwnerOf: () => WORKER_SKILL_OWNER,
        }),
      );
    }
  }

  if (workerWebSearchEnabled(env)) {
    extraTools.push(createWebSearchTool({ search: searchModule }));
  }

  if (workerMcpEnabled(env) && deps.mcpDefs && deps.mcpCall) {
    extraTools.push(...createWorkerMcpProxyTools(deps.mcpDefs, deps.mcpCall));
  }

  return { extraTools, extraToolNames: extraTools.map((tool) => tool.name) };
}
