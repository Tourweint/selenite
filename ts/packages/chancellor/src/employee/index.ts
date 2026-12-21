import type {
  ChancellorBillEvent,
  CustomEmployeeSpec,
  EmployeeCapabilities,
  EmployeeKind,
  EmployeeProfile,
  ProjectRootRef,
  RunInputAuthor,
  WorkerEscalation,
  WorkerKind,
} from "../types.ts";
import type { CliStepEvent } from "./steps.ts";
import { acpEnabledFor, assertMcpConfigured } from "../config.ts";
import { createAcpEmployee, ACP_CAPABILITIES } from "./acp/employee.ts";
import { isAcpTargetKind, type AcpTargetKind } from "./acp/targets.ts";
import { AMP_CAPABILITIES, createAmpEmployee } from "./amp.ts";
import { CODEBUDDY_CAPABILITIES, createCodeBuddyEmployee } from "./codebuddy.ts";
import { CLAUDE_CAPABILITIES, createClaudeEmployee } from "./claude.ts";
import { CODEX_CAPABILITIES, createCodexEmployee } from "./codex.ts";
import { COPILOT_CAPABILITIES, createCopilotEmployee } from "./copilot.ts";
import { createCustomEmployee, CUSTOM_CAPABILITIES } from "./custom.ts";
import { DOUBAO_CAPABILITIES, createDoubaoEmployee } from "./doubao.ts";
import { createMcpEmployee, MCP_CAPABILITIES } from "./mcp.ts";
import { createMercenaryEmployee, MERCENARY_CAPABILITIES } from "./mercenary.ts";
import { OPENCODE_CAPABILITIES, createOpencodeEmployee } from "./opencode.ts";
import { createPiEmployee, PI_CAPABILITIES } from "./pi.ts";
import { createQoderCnEmployee, createQoderIntlEmployee, QODER_CAPABILITIES } from "./qoder.ts";
import { createPhoneEmployee, PHONE_CAPABILITIES, phoneTransport } from "./phone.ts";
import { createPoolEmployee, POOL_CAPABILITIES } from "./pool.ts";
import { createHostEmployee, HOST_CAPABILITIES } from "./host.ts";

export type { EmployeeKind } from "../types.ts";

export interface EmployeeTask {
  instruction: string;
  /** 新派首条输入的作者（2026-12-15 档 1）；缺省 = 旧「总管」文案。 */
  inputAuthor?: RunInputAuthor;
  /** 续跑输入（resume）的作者；缺省 = 旧「总管回话」文案。 */
  resumeAuthor?: RunInputAuthor;
  doneWhen: string;
  /** 前置任务的结果，已拼好的文本（可能为空）。 */
  upstream: string;
  /** 任务目录，绝对路径；REPORT.md 与 artifacts 落在这里。 */
  dir: string;
  /**
   * 所属任务单号（2026-12-07 ACP）：控制面按 ticketId 找运行中会话，
   * 审批答复（sayWorker）靠它投递。旧调用方 / 一次性 CLI 不读，不传等于没有控制面。
   */
  ticketId?: string;
  /** 实际执行 cwd（项目副本 / 项目根）；不传等于 dir。 */
  workDir?: string;
  /**
   * 项目其他文件夹（2026-11-24）：主文件夹之外的根，共享读写真实目录，不进 worktree。
   * 隔离形态下不含 primary。外部 CLI 只在 TASK.md 里看到路径；池用于 profile 与路径边界。
   */
  projectRoots?: readonly ProjectRootRef[];
  /**
   * 上次执行留下的会话号（2026-11-08 扫尾批 8f）。只有声明
   * `resumeWithSession` 的雇员会读它；没有就是重派新单。
   */
  sessionId?: string | null;
  /**
   * 这次执行的模型 / 权限（2026-11-16 多 CLI 适配）。
   * 只有外部 CLI 读；缺省 = 各 CLI 的 env 缺省。
   */
  settings?: EmployeeProfile;
  /**
   * worker 跑动中的决策上报回调（2026-11-19 批2：worker→总管→用户上报链）。
   *
   * 本机池（pool）走 SSE 事件把上报送回来（2026-11-22）；外部 CLI / MCP / 手机
   * 没有实时通道，缺省不传 = 旧行为。上报链的路由 / 限流都在宿主侧，
   * chancellor 只透传。
   */
  onEscalation?: (escalation: WorkerEscalation) => void;
  /**
   * 工人的流式步骤回调（2026-11-23 外部 CLI；2026-12-01 本机池也接）。
   * 外部 CLI 的四档会调用；本机池把工作事件映射成同一形状后也调用。
   * 调用方决定是否落 `steps.jsonl` / `work.jsonl` 与发 UI 事件，雇员层只负责映射。
   */
  onStep?: (step: CliStepEvent) => void;
  /**
   * 任务账单事件（2026-12-20）：池 / host 运行时的用量与工具调用，只含数字与枚举。
   * 外部 CLI 没有这条回传；宿主据此落单票账单，不参与 prompt。
   */
  onBill?: (bill: ChancellorBillEvent) => void;
  /**
   * 工人主动发回的消息（2026-12-08 P2-A `reply` 工具）。
   *
   * 只有池 / host 运行时能调用（SSE 事件上送）；外部 CLI 没有工具注入口，不传。
   * 载荷形状由宿主按 shared 的 `AgentMessage` 校验，chancellor 只透传、不解读。
   */
  onAgentMessage?: (message: unknown) => void;
  /**
   * 本任务声明的可写路径（项目内相对路径，只读任务为空数组）。
   * 本机池用它渲染「工作边界」；外部 CLI 走 TASK.md，不读这个字段。
   */
  writes?: readonly string[];
  /**
   * 命名工人模板的人设正文（2026-12-11 一期）：追加在全局工人人设之后。
   * 只对 pool / host 生效；外部 CLI 仍走 TASK.md 的全局人设。
   */
  profilePersona?: string;
  /**
   * 命名工人模板的工具子集（2026-12-11 一期，7 件精确列表）：本机池按它再收窄。
   * 不传 = 旧行为（全局四件 + 协议三件）；只减不加。
   */
  profileTools?: readonly string[];
}

export interface EmployeeOutcome {
  processOk: boolean;
  exitCode: number | null;
  timedOut: boolean;
  aborted: boolean;
  /** worker 写的 REPORT.md 原文；没写就是 null。 */
  reportRaw: string | null;
  stderrTail: string;
  /** CLI 输出里带的会话号，落盘后供下次 resume；没有就是 null。 */
  sessionId?: string | null;
  /** 起进程/解析失败时的说明；成功时为 null。 */
  error?: string | null;
  /**
   * 非致命提醒（2026-12-07 ACP）：例如 session/load 失败已重派新单。
   * 只在 ACP 雇员上出现；旧实现不填。
   */
  notice?: string | null;
}

export interface Employee {
  readonly kind: EmployeeKind;
  readonly capabilities: EmployeeCapabilities;
  run(task: EmployeeTask, signal?: AbortSignal): Promise<EmployeeOutcome>;
  /**
   * 接着上次跑。默认实现 = 重新 run（原生/雇佣兵没有中间态，重跑就是对的）。
   * MCP 雇员覆写：读任务目录里的 task_id，先回答再继续轮询。
   */
  resume?(task: EmployeeTask, answer: string, signal?: AbortSignal): Promise<EmployeeOutcome>;
}

/** 没有覆写 resume 的雇员，续跑就是重跑。 */
export function resumeEmployee(
  employee: Employee,
  task: EmployeeTask,
  answer: string,
  signal?: AbortSignal,
): Promise<EmployeeOutcome> {
  return employee.resume
    ? employee.resume(task, answer, signal)
    : employee.run(task, signal);
}

/** ACP 档判定：总开关 + 允许列表 + 已知目标三闸都过才算。 */
function acpKindFor(kind: WorkerKind): AcpTargetKind | null {
  if (!isAcpTargetKind(kind)) return null;
  return acpEnabledFor(kind) ? kind : null;
}

/** 只读能力声明，不连 MCP；doctor 缺配置时也能打印。 */
export function capabilitiesOf(
  kind: WorkerKind,
  custom?: CustomEmployeeSpec,
): EmployeeCapabilities {
  // 2026-12-05 自定义 CLI：命中自定义定义才走通用适配器；未知 id 仍然报错。
  if (custom && custom.id === kind) return CUSTOM_CAPABILITIES;
  // 2026-12-07 ACP：开关关闭 / 不在允许列表时，下面全部走旧能力表。
  if (acpKindFor(kind)) return ACP_CAPABILITIES;
  // 2026-12-09 ACP-only 三档：ACP 关着也让设置页读到能力声明，不抛未知雇员。
  if (kind === "qwen" || kind === "kimi" || kind === "minimax") return ACP_CAPABILITIES;
  if (kind === "mcp") return MCP_CAPABILITIES;
  if (kind === "phone") return PHONE_CAPABILITIES;
  if (kind === "mercenary") return MERCENARY_CAPABILITIES;
  if (kind === "codebuddy") return CODEBUDDY_CAPABILITIES;
  if (kind === "doubao") return DOUBAO_CAPABILITIES;
  if (kind === "copilot") return COPILOT_CAPABILITIES;
  if (kind === "pi") return PI_CAPABILITIES;
  if (kind === "amp") return AMP_CAPABILITIES;
  if (kind === "claude-code") return CLAUDE_CAPABILITIES;
  if (kind === "codex") return CODEX_CAPABILITIES;
  if (kind === "opencode") return OPENCODE_CAPABILITIES;
  if (kind === "qoder-intl" || kind === "qoder-cn") return QODER_CAPABILITIES;
  if (kind === "pool") return POOL_CAPABILITIES;
  if (kind === "host") return HOST_CAPABILITIES;
  throw new Error(`未知雇员：${kind}`);
}

/** 按配置挑一个 worker 雇员；所有实现产出同一个契约：干完有 REPORT.md。 */
export function createEmployee(kind: WorkerKind): Employee {
  // 2026-12-07 ACP：只有开关打开且档位在允许列表里才换实现；否则与旧行为完全一致。
  const acpKind = acpKindFor(kind);
  if (acpKind) return createAcpEmployee(acpKind);
  // 2026-12-09 ACP-only 三档：没有一次性实现，ACP 没开就必须报清楚，不许静默走错实现。
  if (kind === "qwen" || kind === "kimi" || kind === "minimax") {
    throw new Error(
      `${kind} 只支持 ACP：请设 EXECUTOR_ACP=true，并把 ${kind} 加入 EXECUTOR_ACP_KINDS`,
    );
  }
  if (kind === "pool") return createPoolEmployee();
  if (kind === "host") return createHostEmployee();
  if (kind === "mcp") {
    assertMcpConfigured();
    return createMcpEmployee();
  }
  if (kind === "phone") return createPhoneEmployee(phoneTransport());
  if (kind === "codebuddy") return createCodeBuddyEmployee();
  if (kind === "doubao") return createDoubaoEmployee();
  if (kind === "copilot") return createCopilotEmployee();
  if (kind === "pi") return createPiEmployee();
  if (kind === "amp") return createAmpEmployee();
  if (kind === "claude-code") return createClaudeEmployee();
  if (kind === "codex") return createCodexEmployee();
  if (kind === "opencode") return createOpencodeEmployee();
  if (kind === "qoder-cn") return createQoderCnEmployee();
  if (kind === "qoder-intl") return createQoderIntlEmployee();
  if (kind === "mercenary") return createMercenaryEmployee();
  throw new Error(`未知雇员：${kind}`);
}

export {
  createMcpEmployee,
  listMcpTools,
  openMcpSession,
  resolveMikaTools,
  selectMcpTool,
  type McpSession,
  type McpTool,
  type MikaLifecycleTools,
} from "./mcp.ts";
export {
  buildCodeBuddyEnv,
  buildCodeBuddyInvocation,
  CODEBUDDY_CAPABILITIES,
  createCodeBuddyEmployee,
  isCodeBuddySuccess,
  parseCodeBuddyStepLine,
  parseCodeBuddyStdout,
  runCodeBuddy,
  type CodeBuddyCall,
  type CodeBuddyInvocation,
  type ParsedCodeBuddyStdout,
} from "./codebuddy.ts";
export {
  appendStep,
  compact as compactStepText,
  emptyToolStats,
  formatStatsLine,
  makeStep,
  mergeToolStats,
  readSteps,
  STEPS_FILE,
  stepLineOf,
  summarizeSteps,
  toolCategory,
  toolDetail,
  type CliStepEvent,
  type CliStepType,
  type ToolCategory,
  type ToolStats,
} from "./steps.ts";
export {
  buildClaudeInvocation,
  CLAUDE_CAPABILITIES,
  createClaudeEmployee,
  isClaudeSuccess,
  parseClaudeStepLine,
  parseClaudeStdout,
  runClaude,
  type ClaudeCall,
  type ClaudeInvocation,
} from "./claude.ts";
export {
  buildCodexInvocation,
  codexSandbox,
  CODEX_CAPABILITIES,
  createCodexEmployee,
  parseCodexStepLine,
  parseCodexStdout,
  runCodex,
  type CodexCall,
  type CodexInvocation,
  type CodexReading,
} from "./codex.ts";
export {
  buildCustomInvocation,
  createCustomEmployee,
  CUSTOM_CAPABILITIES,
  interpretCustomOutput,
  runCustom,
  type CustomCall,
  type CustomInvocation,
} from "./custom.ts";
export {
  buildDoubaoInvocation,
  createDoubaoEmployee,
  createDoubaoStreamContext,
  DOUBAO_CAPABILITIES,
  doubaoPermissionMode,
  doubaoStepEvents,
  interpretDoubao,
  parseDoubaoStepLine,
  parseDoubaoStdout,
  runDoubao,
  trackDoubaoStreamStep,
  type DoubaoCall,
  type DoubaoInvocation,
  type DoubaoStreamContext,
  type ParsedDoubaoToolCall,
  type ParsedDoubaoStdout,
} from "./doubao.ts";
export {
  buildCopilotInvocation,
  COPILOT_CAPABILITIES,
  copilotPermissionArgs,
  createCopilotEmployee,
  parseCopilotStepLine,
  parseCopilotStdout,
  runCopilot,
  type CopilotCall,
  type CopilotInvocation,
  type CopilotReading,
} from "./copilot.ts";
export {
  buildPiInvocation,
  createPiEmployee,
  parsePiStepLine,
  parsePiStdout,
  PI_CAPABILITIES,
  PI_EDIT_TOOLS,
  piPermissionArgs,
  runPi,
  type PiCall,
  type PiInvocation,
  type PiReading,
} from "./pi.ts";
export {
  AMP_CAPABILITIES,
  buildAmpInvocation,
  createAmpEmployee,
  lastTextBlock,
  parseAmpStepLine,
  parseAmpStreamStdout,
  parseAmpStdout,
  runAmp,
  stripAnsi,
  type AmpCall,
  type AmpInvocation,
  type AmpReading,
} from "./amp.ts";
export {
  buildOpencodeInvocation,
  createOpencodeEmployee,
  OPENCODE_CAPABILITIES,
  parseOpencodeStepLine,
  parseOpencodeStdout,
  runOpencode,
  type OpencodeCall,
  type OpencodeInvocation,
  type OpencodeReading,
} from "./opencode.ts";
export { createMercenaryEmployee, runQoder, type QoderCall } from "./mercenary.ts";
export {
  buildQoderInvocation,
  createQoderCnEmployee,
  createQoderIntlEmployee,
  parseQoderStepLine,
  QODER_CAPABILITIES,
  resolveQoderBinary,
  runQoderCn,
  runQoderIntl,
  type QoderInvocation,
} from "./qoder.ts";
export {
  claudeStyleItemsOf,
  createToolCallState,
  parseClaudeStyleStepLine,
  toolFinishEvents,
  toolInputDetail,
  toolStartEvents,
  type ClaudeStyleItem,
  type ToolCallState,
} from "./claude-stream.ts";
export {
  assertPhoneConfigured,
  createPhoneEmployee,
  PhoneTaskTimeoutError,
  registerPhoneTransport,
  type PhoneResult,
  type PhoneTask,
  type PhoneTransport,
} from "./phone.ts";
export {
  createPoolEmployee,
  poolAvailable,
  POOL_CAPABILITIES,
  setPoolClient,
  ticketIdOfTask,
  type PoolClient,
} from "./pool.ts";
export {
  createHostEmployee,
  hostAvailable,
  HOST_CAPABILITIES,
  setHostClient,
  type HostClient,
} from "./host.ts";
export {
  ACP_CAPABILITIES,
  createAcpEmployee,
  type AcpEmployeeDeps,
} from "./acp/employee.ts";
export {
  acpControlFor,
  cancel as cancelAcpSession,
  deliverAnswer as deliverAcpAnswer,
  hasAcpSession,
  parsePermissionAnswer,
  registerAcpControl,
  type AcpSessionControl,
} from "./acp/control.ts";
export {
  acpTargetFor,
  acpTargetKinds,
  isAcpTargetKind,
  resolveAcpLaunch,
  type AcpTarget,
  type AcpTargetKind,
} from "./acp/targets.ts";
