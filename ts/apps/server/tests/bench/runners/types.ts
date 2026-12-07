/**
 * 效果测试（bench）契约（2026-12-06 测试体系重构 P0.1）
 *
 * 口径：docs/设计方案/2026-12-06-测试体系重构与效果测试扩充.md §3.1–§3.3。
 * 分工：suite 只负责「跑出一个 CaseOutput」，判分交给 graders/，执行/环境/超时/报告由 runners/ 统一。
 */

export interface BenchCase {
  id: string;
  input: Record<string, any>;
  expect: Record<string, any>;
  grader: string;
  tags?: string[];
  difficulty?: string;
  kind?: string;
}

export interface Dataset {
  datasetVersion: number;
  suite: string;
  cases: BenchCase[];
}

export interface Condition {
  name: string;
  env: Record<string, string>;
}

export interface RunContext {
  condition: string;
  runIndex: number;
  workDir: string;
}

export interface CaseOutput {
  text?: string;
  list?: string[];
  latencyMs?: number;
  tokens?: number;
  error?: string;
}

export interface CaseResult extends CaseOutput {
  id: string;
  passed: boolean;
  detail?: any;
  /** `text` 的前 800 字（控制报告体积；完整文本不进报告）。 */
  textPreview?: string;
}

export interface BenchSuite {
  name: string;
  datasetPath: string;
  conditions: Condition[];
  /** 单个 case 的超时（毫秒），缺省用 runner 的 120s */
  timeoutMs?: number;
  setup?(ctx: RunContext): Promise<void>;
  runCase(c: BenchCase, ctx: RunContext): Promise<CaseOutput>;
  teardown?(ctx: RunContext): Promise<void>;
}
