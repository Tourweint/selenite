/**
 * memory-mcp 效果 suite（2026-12-06 测试体系重构 P0.2）。
 *
 * 来源：`scripts/memory-mcp-bench.ts` 的 53 个样本（recall/light/write/catalog 各 N 次）。
 * - 数据集：`cases/memory-mcp/v1.json`，`input.op` = recall | light | write | catalog。
 * - 起真实 MCP fixture：直接引用 `scripts/fixtures/memory-bank-fixture.mjs`（**不搬**，
 *   探针与单测还在用同一文件），配置 / 数据 / 日志全放 runner 给的临时 workDir。
 * - 每 case 经真实 `src/memory-bank.ts` 槽位模块走 MCP 工具调用，记录 latency / failure；
 *   判分：recall/light 命中 `fixture 命中正文`（keyword）、write 返回固定 proposal_id
 *   `prop-fixture-1`（exact）、catalog 非空（keyword `fixture 记忆库边界`）。
 *   方案 §3.1 写的 memory-mcp `expect:{ok,maxLatencyMs?}` 无法用现有 `exact` grader 表达
 *   （exact 只比 `expect.value`，不读 `ok`），故按原脚本实际判分点落成 facts/value；
 *   latency 不设阈值，只进报告 `metrics.p50` / `perCase.latencyMs`。
 * - 首连（进程启动 / tools/list）在 setup 里预热一次，不计入 case 延迟（原脚本同口径）。
 *
 * 约束：不启动 HTTP 服务、不写真实 `.data`、不调真实模型。
 * 并发 >1 时多个 case 共享同一 MCP 连接；默认并发 1，与原脚本串行口径一致。
 */

import { existsSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  bankAsk,
  bankAskLight,
  bankCatalog,
  bankWrite,
  closeMemoryBankMcp,
  resetMemoryBankCacheForTests,
  setActiveBank,
  setExternalBank,
} from "../../../src/memory-bank.ts";
import type { BenchCase, BenchSuite, CaseOutput, Condition, RunContext } from "../runners/types.ts";

// 2026-12-20：拆包后 agent 侧记忆库能力走注入端口（setAgentMemoryBankPort），
// 本 suite 不经过 index.ts，需要在加载后装上真实实现（同其它 memory-* 单测的写法）。
const { installRealAgentRuntimePorts } = await import("../../../src/agent-runtime-port.test-support.ts");
installRealAgentRuntimePorts();

const HERE = import.meta.dirname;
const DATASET = resolve(HERE, "../cases/memory-mcp/v1.json");
const FIXTURE = resolve(HERE, "../../../scripts/fixtures/memory-bank-fixture.mjs");

/**
 * 条件只有一套：本 suite 测的是"当前 MCP 槽位路径本身"，旧 ask/repair 路径已删除，没有可比对象。
 * env 里列的是与 fixture 隔离相关的**产品真 env**；动态路径（MEMORY_BANK_PATH 等）在
 * setup 里指向 workDir，因此不在 condition.env 里（无法在模块加载期知道 workDir）。
 */
const CONDITIONS: Condition[] = [
  {
    name: "fixture",
    env: {
      MEMORY_BANK_MCP: "",
      MEMORY_ENABLED: "true",
      PERSONA_MEMORY_ENABLED: "true",
      PERSONA_MEMORY_INJECT: "true",
      PERSONA_WRITE_ENABLED: "true",
    },
  },
];

/** setup 里临时改写的 env（只在 setup/teardown 之间有效，结束后原样恢复）。 */
const DYNAMIC_ENV_KEYS = ["MEMORY_BANK_PATH", "MEMORY_DB_PATH", "TOOL_POLICY_PATH", "AGENT_FLAGS_PATH"];

interface RunState {
  savedEnv: Record<string, string | undefined>;
}

const stateByWorkDir = new Map<string, RunState>();

const suite: BenchSuite = {
  name: "memory-mcp",
  datasetPath: DATASET,
  conditions: CONDITIONS,

  async setup(ctx: RunContext): Promise<void> {
    if (!existsSync(FIXTURE)) throw new Error(`MCP fixture 不存在: ${FIXTURE}`);

    const data = join(ctx.workDir, "data");
    mkdirSync(data, { recursive: true });

    const savedEnv: Record<string, string | undefined> = {};
    for (const key of DYNAMIC_ENV_KEYS) savedEnv[key] = process.env[key];
    process.env.MEMORY_BANK_PATH = join(ctx.workDir, "memory-bank.json");
    process.env.MEMORY_DB_PATH = join(data, "memory.db");
    process.env.TOOL_POLICY_PATH = join(data, "tool-policy.json");
    process.env.AGENT_FLAGS_PATH = join(data, "agent-flags.json");
    stateByWorkDir.set(ctx.workDir, { savedEnv });
    resetMemoryBankCacheForTests();

    try {
      const saved = await setExternalBank({
        server: {
          id: "memory_lab",
          name: "memory-lab",
          transport: "stdio",
          command: process.execPath,
          args: [FIXTURE],
          env: { MEMORY_BANK_FIXTURE_LOG: join(ctx.workDir, "fixture.log") },
          headers: {},
        },
        name: "bench-mcp",
        vector: false,
      });
      if (!saved.ok) throw new Error(`接入 fixture MCP 失败: ${saved.message ?? saved.error}`);

      const switched = setActiveBank("external");
      if (!switched.ok) throw new Error(`切 external 失败: ${switched.error ?? switched.message}`);

      // 首连不计入稳态：连接 / 进程启动 / tools/list 只发生一次。
      const warmup = await bankAsk("旧事", { limit: 5 });
      if (!warmup.ok) throw new Error(`fixture 预热召回失败: ${warmup.error ?? "unknown"}`);
    } catch (error) {
      closeMemoryBankMcp();
      resetMemoryBankCacheForTests();
      restoreDynamicEnv(savedEnv);
      stateByWorkDir.delete(ctx.workDir);
      throw error;
    }
  },

  async runCase(c: BenchCase, ctx: RunContext): Promise<CaseOutput> {
    const op = c.input?.op;
    const args = (c.input?.args ?? {}) as Record<string, unknown>;
    if (typeof op !== "string") throw new Error(`case ${c.id}: input.op 必须是字符串`);
    const startedAt = performance.now();

    switch (op) {
      case "recall": {
        const result = await bankAsk(String(args.question ?? "旧事"), {
          limit: Number(args.limit ?? 5),
        });
        if (!result.ok) return { error: result.error ?? "recall failed", latencyMs: elapsed(startedAt) };
        return { text: (result.hits ?? []).map((hit) => hit.text ?? "").join("\n"), latencyMs: elapsed(startedAt) };
      }
      case "light": {
        const result = await bankAskLight(String(args.text ?? "旧事"));
        if (!result.ok) return { error: result.error ?? "light recall failed", latencyMs: elapsed(startedAt) };
        return { text: (result.hits ?? []).map((hit) => hit.text ?? "").join("\n"), latencyMs: elapsed(startedAt) };
      }
      case "catalog": {
        const result = await bankCatalog();
        if (!result.ok) return { error: result.error ?? "catalog failed", latencyMs: elapsed(startedAt) };
        return { text: result.lines.join("\n"), latencyMs: elapsed(startedAt) };
      }
      case "write": {
        const result = await bankWrite({
          body: String(args.body ?? ""),
          why: String(args.why ?? ""),
        });
        if (!result.ok) return { error: result.error ?? "write failed", latencyMs: elapsed(startedAt) };
        return { text: result.statementId ?? "", latencyMs: elapsed(startedAt) };
      }
      default:
        throw new Error(`case ${c.id}: 未知 input.op "${op}"（recall|light|catalog|write）`);
    }
  },

  async teardown(ctx: RunContext): Promise<void> {
    closeMemoryBankMcp();
    resetMemoryBankCacheForTests();
    const state = stateByWorkDir.get(ctx.workDir);
    stateByWorkDir.delete(ctx.workDir);
    if (state) restoreDynamicEnv(state.savedEnv);
  },
};

function elapsed(startedAt: number): number {
  return performance.now() - startedAt;
}

function restoreDynamicEnv(saved: Record<string, string | undefined>): void {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

export default suite;
