import type { FailureClass } from "./failure-class.ts";
import type { CliStepEvent, ToolStats } from "./employee/steps.ts";

export type TicketStatus =
  | "received"
  | "planning"
  | "planned"
  | "dispatching"
  | "done"
  | "needs_you"
  | "idle"
  | "failed"
  | "aborted";

/** 对外 5 态：按「在等谁」分，不按内部进度。 */
export type TicketOutcomeStatus = "done" | "needs_you" | "failed" | "idle" | "aborted";

/** 内部 stage：第一个匹配生效；只落在 ticket.json 里，不对外。 */
export type TicketStage =
  | "person/answer"
  | "person/blocked"
  | "idle"
  | "failed"
  | "done"
  | "aborted";

export type TaskStatus =
  | "pending"
  | "running"
  | "reported"
  | "passed"
  | "failed"
  | "blocked"
  | "waiting"
  | "dropped";

export type WorkerStatus = "ready" | "waiting" | "blocked" | "failed" | "dropped" | "progress";

/** worker 要人做的事：给信息、拍板、或动手（登录/付款等）。 */
export type AttentionKind = "need_input" | "need_decision" | "need_action";

export interface WorkerAttention {
  question: string;
  kind: AttentionKind;
}

/**
 * worker 跑动中的决策上报（2026-11-19 批2：worker→总管→用户上报链）。
 * 形状与 escalate 工具参数同构；序列化 / 解析在 escalation-payload.ts，
 * 这里放类型是因为 ChancellorEvent / EmployeeTask 都要引用它。
 */
/**
 * 这次首条输入 / 续跑输入是谁说的（2026-12-15 档 1，内部 run 载荷）。
 * 只影响执行会话首条 `pi.user` 的来源前缀与展示作者；缺省 = 旧「总管」口径。
 */
export interface RunInputAuthor {
  kind: "human" | "chief" | "partner";
  name: string;
  id?: string;
}

export interface WorkerEscalation {
  escalationId: string;
  question: string;
  context: string;
  options?: string[];
  urgency: "low" | "normal" | "high";
  /**
   * 2026-12-15 档 1：工人在自己的执行会话里已写入的 question `agent.message` id
   * （两侧共享同一个 messageId）；外部 CLI 旧上报没有这个键。
   */
  messageId?: string;
  /**
   * 2026-12-10 收敛：true = worker 发完这条提问就结束本轮（池 / host 运行时），
   * 宿主答复时应走「续跑同一会话」而不是往还在跑的进程里插话。
   * 外部 CLI 的旧上报没有这个键 = 旧语义（挂起等插话）。
   */
  endsTurn?: boolean;
}

/**
 * 内置雇员档（2026-12-05 自定义 CLI 执行器）：只有这些值有代码内的适配器分支；
 * 其余 id 一律来自用户定义的自定义执行器（`CustomEmployeeSpec.id`）。
 */
export const BUILTIN_EMPLOYEE_KINDS = [
  "pool",
  "host",
  "mercenary",
  "codebuddy",
  "qoder-intl",
  "qoder-cn",
  "claude-code",
  "codex",
  "opencode",
  // 2026-12-09 ACP：三个实测通过的协议档（只走 ACP，没有一次性实现）。
  "qwen",
  "kimi",
  "minimax",
  "doubao",
  // 2026-12-09 一次性外部 CLI：Copilot 与 PI 都走非交互 + 会话续接，没有 ACP 形态。
  "copilot",
  "pi",
  // 2026-12-09 一次性外部 CLI：Amp 的 `-x` 不回传 thread id，只能重派（没有续接）。
  "amp",
  "mcp",
  "phone",
] as const;

export type BuiltinEmployeeKind = (typeof BUILTIN_EMPLOYEE_KINDS)[number];

/**
 * 干活的是谁：本机执行器池（pi-durable 常驻进程）、外部 CLI（qoder / CodeBuddy /
 * Claude Code / Codex / OpenCode / 豆包）、MCP 服务器或手机。
 *
 * 2026-12-05 起从闭集放宽为 `string`：自定义 CLI 执行器的 id 也是合法雇员，
 * 编译期不再拦未知 id，靠 `workerKindOf()` / `createEmployee()` 的运行时校验兜底。
 * 内置分支用 `BUILTIN_EMPLOYEE_KINDS` 判别。
 *
 * 2026-11-23 起旧的「每票一个裸子进程」（native）退役；历史 ticket.json 里的
 * `employee:"native"` 由 `workerKindOf()` 映射到 pool。
 * 2026-12-05 C2-2：分管宰相（manager）已删除；老 ticket.json 里的 `"manager"`
 * 不再被识别，按当前 `CHANCELLOR_EMPLOYEE` 兜底。
 */
export type EmployeeKind = string;

/** 真正动手的雇员。 */
export type WorkerKind = EmployeeKind;

/** 外部 CLI 的权限档；各适配器映射到自己的参数。 */
export type EmployeePermission = "read" | "edit" | "full";

/**
 * 思考档（2026-12-12 子智能体建设 一期 C）：七档，与 shared `ThinkingLevel` /
 * pi-ai `ModelThinkingLevel` 逐字对齐。只对能表达的 runtime（pool / host）生效；
 * 外部 CLI 没有原生参数时由宿主明确拒绝，不传假参数。
 */
export type WorkerThinkingLevel =
  | "off"
  | "minimal"
  | "low"
  | "medium"
  | "high"
  | "xhigh"
  | "max";

/**
 * 一次派单的雇员参数（2026-11-16 多 CLI 适配；2026-11-19 加本机模型路由）。
 * 模型留空 = 不传参数，跟随 CLI 自己的配置；权限缺省 = full。
 * 2026-11-23 起 CodeBuddy / Qoder 也吃 permission（映射到各自 `--permission-mode`）。
 */
export interface EmployeeProfile {
  model?: string;
  /**
   * 模型所属供应商 id（2026-12-08 建单选模型）：pool/host 清单选择时带，用于消歧；
   * 纯增量可选字段，续跑按票面快照走。chancellor 不解读它，只随 employeeProfile 落盘。
   */
  providerId?: string;
  permission?: EmployeePermission;
  /**
   * 命令路径覆盖（2026-12-05 可插拔执行器）：给内置外部 CLI 换非标准安装路径。
   * 优先级：profile.bin > 该适配器的 env / PATH 缺省；pool / host / mcp / phone 忽略。
   */
  bin?: string;
  /**
   * 本机池工人的模型路由（2026-11-19 模型分工）：
   * 从宿主已连接供应商解析出的 baseUrl + key 环境变量名；外部 CLI 不读。
   * `keyEnv` 只是变量名，密钥值仍只在宿主 env 里，池进程按名自取。
   */
  modelRoute?: { baseUrl: string; keyEnv: string };
  /**
   * 思考档（2026-12-12）：只对 pool / host 生效；外部 CLI 适配器没有原生参数时
   * 宿主在建单前就明确拒绝（`profile_not_supported`），不会到这里。
   * 不传 = 关闭（旧行为，不向上游发 reasoning 参数）。
   */
  reasoning?: WorkerThinkingLevel;
}

/**
 * 自定义 CLI 执行器的完整定义（2026-12-05）。
 *
 * 用户定义、服务端校验后下发；建单时整份快照进 `ticket.options.customEmployee`，
 * 之后改配置不影响老票。argv 数组直传、不用 shell；占位符只做字面替换：
 * - `{prompt}`：任务书（TASK.md 原文）；`promptMode:"stdin"` 时不进 argv，改走 stdin；
 * - `{model}`：本次派单的模型；模型为空时，整项丢弃。
 */
export interface CustomEmployeeSpec {
  /** 稳定 id，同时也是 ticket / 任务行里的 `employee` 值。 */
  id: string;
  /** 展示名（任务中心用）。 */
  label: string;
  /** 可执行文件；绝对路径或 PATH 上的命令名（Windows 走 launcher 解析 .cmd shim）。 */
  command: string;
  /** 基础参数；每项可含 `{prompt}` / `{model}` 占位符。 */
  args: string[];
  /** 提示词交付方式：arg = 进 argv；stdin = 写标准输入。 */
  promptMode: "arg" | "stdin";
  /** 模型参数组；模型非空才拼，`{model}` 字面替换。 */
  modelArgs?: string[];
  /** 权限档 → 追加参数；未命中不追加。 */
  permissions?: Partial<Record<EmployeePermission, string[]>>;
  /** 输出解析：text = stdout 原文；json = 取最后一个 JSON 对象里的字段。 */
  output: { format: "text" } | { format: "json"; field: string };
  /** 单票超时（秒）；缺省 = CHANCELLOR_WORKER_TIMEOUT_MS。 */
  timeoutS?: number;
  /**
   * stdout 采集方式（2026-11-23 豆包同款兜底）：`file` = 落临时文件再读，
   * 绕开 Windows 上 CLI 往匿名管道写得报 internal_error 的那类问题。
   */
  stdout?: "pipe" | "file";
}

/** 雇员的产物形态；规划器据此写 done_when，验收仍只认任务目录。 */
export interface EmployeeCapabilities {
  /** 产物落在哪：任务目录 / 外部设备（手机）。 */
  artifacts: "taskDir" | "device";
  /** 能不能写文件到任务目录。 */
  canWriteFiles: boolean;
  /** 一句话，直接进规划器提示词；能写文件的雇员不给。 */
  note?: string;
  /**
   * 是否支持带会话号续接（外部 CLI 的 `-r <session_id>`，2026-11-08 扫尾批 8f）。
   * 只是能力声明：怎么续由雇员自己的 `resume` 实现决定；不支持的一律重派新单。
   */
  resumeWithSession?: boolean;
  /**
   * 是否支持运行中步骤流（2026-12-07 ACP）：ACP 为 true；一次性 CLI 缺省 false。
   * 只给调度 / 测试 / 文档看，不改变现有调用方行为。
   */
  liveSteps?: boolean;
  /**
   * 是否支持运行中取消（2026-12-07 ACP）：ACP 走 `session/cancel`；
   * 一次性 CLI 只能杀进程，缺省 false。
   */
  interactiveCancel?: boolean;
  /**
   * 是否支持原生 reasoning 档（2026-12-12）：目前只有 pool / host 为 true。
   * 外部 CLI 适配器没有统一的 reasoning 参数，缺省 false；宿主据此明确拒绝
   * 而不是传一个假参数。将来某 CLI 真有原生参数，再由它自己的能力表打开。
   */
  reasoning?: boolean;
}

export interface PlannedTask {
  title: string;
  slug: string;
  instruction: string;
  done_when: string;
  /** 只能依赖 seq 更小的任务；省略等价于空数组。 */
  dependsOn: number[];
  /**
   * 本任务会写入项目的相对路径（2026-11-03 方案 §5.4）。
   * 不声明 = 只读任务；一旦检出未声明的写入即判失败。
   */
  writes: string[];
}

export interface DroppedDep {
  seq: number;
  value: unknown;
  reason: string;
}

export interface DependencyReport {
  seq: number;
  slug: string;
  dirName: string;
  reportRaw: string;
  /** 上游 artifacts 的文本内容（已按 2 KB 截断，二进制只留路径）。 */
  artifactsText: string;
  /**
   * 上游已验收落盘的实际产物（相对项目根，posix）；与验收快照同源。
   * 只给路径不给内容：下游用 read 工具自己看。空数组 = 不注入这一段。
   */
  artifactPaths: string[];
}

/** 项目里的一个文件夹（2026-11-24 派活按项目下发）。 */
export interface ProjectRootRef {
  id?: string;
  label: string;
  /** realpath 归一后的绝对路径。 */
  path: string;
  role: "primary" | "extra";
}

/** 已登记项目的最小引用；由总管（harness）校验并下发，chancellor 只记录与透传。 */
export interface ProjectRef {
  id: string;
  name: string;
  /** realpath 归一后的项目根；任务落点 */
  rootPath: string;
  vcs?: "git" | "none";
  /** 项目登记时的基线提交；worktree 从这里拉副本，合并也以它为基线。 */
  head?: string | null;
  /** 总管给这个项目留的数据目录（租约、worktree）；chancellor 只往里写。 */
  dataDir?: string;
  /**
   * 项目全部文件夹（2026-11-24）：主文件夹仍走 worktree / 合并，其他文件夹共享读写真实目录。
   * 旧调用方不传 = 只有 rootPath，行为不变。
   */
  roots?: ProjectRootRef[];
}

/**
 * 按单隔离（2026-11-23）：worktree = 改在副本里、按租约合并；
 * direct = 直接写项目目录。缺省 = 跟随 `CHANCELLOR_TASK_ISOLATION`。
 * 内部只存这两个值；宿主传 "auto" 等于不写快照。
 */
export type TaskIsolation = "worktree" | "direct";

/**
 * 这张单派给了谁（2026-11-30）：宿主解析好的执行器快照，落在 `ticket.options.worker`。
 * `employee` 只说"池"，说不到具体执行器与模型；界面要那一句「派给 执行器池 · 模型 X」。
 */
export interface TicketWorker {
  /** 执行器 id（pool / claude-code / codebuddy …），与 `ticket.employee` 同值 */
  kind: string;
  /** 展示名（执行器池 / Claude Code …）；服务端解析，前端不再维护第二份名字表 */
  label: string;
  /** 干活模型；缺省 = 跟随该执行器自己的缺省 */
  model?: string;
  /** 权限档；执行器不支持权限档（pool / 手机 / MCP）时不落这一键 */
  permission?: EmployeePermission;
  /** 用的哪个命名模板（2026-12-12）；没套模板不落键。 */
  profileName?: string;
  /** 思考档（2026-12-12）；只对能表达的 runtime 落键，没有就不落。 */
  reasoning?: WorkerThinkingLevel;
}

/**
 * 命名工人模板（AgentProfile）的一次派单快照（2026-12-11 子智能体建设 一期 A+B）。
 *
 * 只落**新单**；续跑 / 崩溃恢复按这张快照走，不重读 `.data/worker-profiles/*.md`。
 * 是「建会话时用哪套参数」的模板，不是工人身份：不注册工人、不跨单复用、不做记忆。
 */
export interface WorkerProfileSnapshot {
  /** 模板名（= profile 文件名去掉 .md）。 */
  name: string;
  /** 给列表 / 任务详情看的一句话。 */
  description: string;
  /**
   * 追加在全局工人人设之后的人设正文（2026-12-11 一期只对 pool / host 生效）。
   * 空串 = 只靠全局人设。
   */
  persona: string;
  /**
   * 本单明确的工具子集（7 件固定名单，canonical 顺序）。没有写 `tools` 时 = 全 7 件。
   * 只减不加：执行时仍与全局工具面取交集，协议三件恒开。
   */
  tools: string[];
  /** 只对 CLI 执行器生效的权限档；pool / host 不读。 */
  permission?: EmployeePermission;
  /**
   * 模板钉的模型（2026-12-12 一期 C）：宿主已按优先级解析并校验过；
   * 续跑只读快照，不重读模板文件。
   */
  model?: string;
  /** 模型所属供应商 id（同一次解析的结果；只用于展示与消歧）。 */
  providerId?: string;
  /** 模板钉的思考档；只对 pool / host 生效。 */
  reasoning?: WorkerThinkingLevel;
}

export interface TicketOptions {
  dry: boolean;
  maxTasks: number;
  workRoot: string;
  /** 领域标签（C2-2 后只存不路由）；没有就不落键。 */
  domain?: string;
  /**
   * 派给谁（2026-11-30）：宿主派单时解析好的执行器快照。
   * **只给人看**，不参与路由（路由仍看 `ticket.employee`）；旧 ticket.json 没有这个键，
   * 读的一方按 `ticket.employee` 兜底。子单不继承——子单走同一条链路，自己落自己的。
   */
  worker?: TicketWorker;
  /** 这张单落在哪个项目里（2026-11-03 方案 §5.5）。 */
  project?: ProjectRef;
  /**
   * 建单时的雇员参数快照（2026-11-16 多 CLI 适配）。
   * 续跑 / 崩溃恢复沿用原单快照，改默认只影响新单。
   */
  employeeProfile?: EmployeeProfile;
  /**
   * 自定义 CLI 执行器的完整定义快照（2026-12-05）。
   * 存在即表示这单跑的是用户定义的外部 CLI；续跑 / 崩溃恢复按快照走，
   * 不依赖当前执行器配置。内置雇员不落这个键。
   */
  customEmployee?: CustomEmployeeSpec;
  /**
   * 这张单在哪个目录里干活（2026-11-17 跨仓契约，宿主已校验绝对路径 + 落在登记根内）。
   * 不传 = 项目主文件夹；gitIsolated 走 worktree 时本字段不生效。
   */
  workDir?: string;
  /**
   * 按单隔离快照（2026-11-23）：worktree / direct 才落键；
   * 缺省 = 跟随 `CHANCELLOR_TASK_ISOLATION`（续跑 / 崩溃恢复按快照走）。
   */
  isolation?: TaskIsolation;
  /**
   * 命名工人模板快照（2026-12-11）：新单才落键；续跑按快照走。
   * 旧 ticket.json 没有这个键 = 全局人设 + 固定 7 件（旧行为）。
   */
  workerProfile?: WorkerProfileSnapshot;
}

export interface Ticket {
  id: string;
  prompt: string;
  /**
   * 任务标题（2026-12-17）：派新单后由宿主杂活模型从派活消息概括，补写进 ticket.json。
   * 纯展示字段：旧票 / 没配模型 / 生成失败时没有这个键，读方回落 prompt 首行。
   */
  title?: string;
  status: TicketStatus;
  created_at: string;
  updated_at: string;
  options: TicketOptions;
  /** 这单用的雇员；v0.3 之前的老 ticket.json 没有这个字段。 */
  employee?: EmployeeKind;
  error?: string;
  /** 内部 stage；v1.0 之前的老 ticket.json 没有这个字段。 */
  stage?: TicketStage;
  /** 收单幂等 key；没带 key 的老 ticket.json 没有这个字段。 */
  idempotencyKey?: string;
  /** 父任务单；子任务全部终态前，父单不得进完成、不得汇报。 */
  parentTicketId?: string;
  /**
   * 来源宿主的对话标识（2026-11-05，跨仓契约）。只透传：本单原样落盘，
   * 子单从父单继承，chancellor 不解读格式与语义。老 ticket.json 没有这个字段。
   */
  originConversationId?: string | null;
  /**
   * 最近一次动作（事件里那句话，2026-11-04）：落盘给看板与重启后的详情用。
   * 事件本身仍走 SSE，这两个出口同源。
   */
  lastAction?: string;
  /** 最近一次活动时间（ISO）；状态变化与进度落盘都会刷新，用于判断「还活着」。 */
  lastHeartbeat?: string;
  /** 最近卡在哪个文件租约上；任务重新开始或状态变化后仍保留最后一次。 */
  waitingOn?: string;
  /**
   * 计划附件（2026-11-09 保证实现纵深 §2）：这条要求拆成的可核对动作序列。
   * 宿主校验后透传（≤12 条、每条 ≤200 字）；没有就是旧行为。
   * 只落 ticket.json 并进规划器提示词，不参与验收判定。
   */
  steps?: string[];
  /** E 批 O1：编排批次 id；同一次父派活下的全部子票共享，便于一次查全树。 */
  groupId?: string;
  /** E 批 O1：依赖的兄弟票 id；全部 done 前这张票不启动（blockedReason="deps"）。 */
  dependsOn?: string[];
  /** E 批 O2：每票预算快照。落库为 TEXT，读出时容错坏数据。 */
  budgetJson?: TicketBudget;
  /** E 批 O2：实时消耗快照。落库为 TEXT，读出时容错坏数据。 */
  spentJson?: TicketSpent;
  /** E 批 O1/O2：阻塞原因（deps / queue / budget）；缺省 = 不阻塞。 */
  blockedReason?: string;
}

/** E 批 O2：每票预算。缺省见 orchestrate 的 defaultBudget。 */
export interface TicketBudget {
  maxTokens: number;
  maxMinutes: number;
  maxToolCalls: number;
  onExceed: "pause" | "degrade" | "escalate";
}

/** E 批 O2：每票实时消耗；由既有结算路径累加。 */
export interface TicketSpent {
  tokens: number;
  minutes: number;
  toolCalls: number;
}

export interface Task {
  ticket_id: string;
  seq: number;
  slug: string;
  title: string;
  dir: string;
  status: TaskStatus;
  /** 老库迁移后可能是 null；新任务一定写。 */
  employee: EmployeeKind | null;
  updated_at: string;
  /**
   * 最近一次 attempt 的序号（2026-11-22 M3，只用于详情投影）。
   * sqlite 不存这一列：投影时从任务目录的 attempt-<n>.json 读，老库没有 = 不出现。
   */
  attempt?: number;
}

export interface WorkerReport {
  status: WorkerStatus;
  summary: string;
  artifacts: string[];
  /** 只有 blocked 时用来结构化说明「我在等你什么」。 */
  attention?: WorkerAttention;
  raw: string;
}

export interface QoderResult {
  ok: boolean;
  result: string;
  sessionId: string | null;
  isError: boolean;
  /** permission_denials 的条数；0 才算真干成了。 */
  permissionDenials: number;
  exitCode: number | null;
  timedOut: boolean;
  aborted: boolean;
  stderrTail: string;
  error: string | null;
}

/** CodeBuddy 的结果；与 QoderResult 同一套字段（拒绝数必须为空）。 */
export interface CodeBuddyResult {
  ok: boolean;
  result: string;
  sessionId: string | null;
  isError: boolean;
  /** permission_denials 的条数；0 才算真干成了。 */
  permissionDenials: number;
  exitCode: number | null;
  timedOut: boolean;
  aborted: boolean;
  stderrTail: string;
  error: string | null;
}

/**
 * 外部 CLI 的统一结果（2026-11-16 多 CLI 适配）。
 * Claude 走 `type=result`，Codex / OpenCode 走 JSONL；字段够 EmployeeOutcome 用即可。
 */
export interface ExternalCliResult {
  ok: boolean;
  result: string;
  sessionId: string | null;
  isError: boolean;
  /** permission_denials 的条数；0 才算真干成了。 */
  permissionDenials: number;
  exitCode: number | null;
  timedOut: boolean;
  aborted: boolean;
  stderrTail: string;
  error: string | null;
}

/** 豆包 CLI 的结果（2026-11-23）：字段与外部 CLI 同一套；豆包没有 permission_denials，按 0 记。 */
export type DoubaoResult = ExternalCliResult;

export interface TaskRun {
  ticketId: string;
  seq: number;
  task: PlannedTask;
  dir: string;
  dirName: string;
  employee: EmployeeKind;
  exitCode: number | null;
  timedOut: boolean;
  aborted: boolean;
  processOk: boolean;
  processError: string | null;
  sessionId: string | null;
  reportExists: boolean;
  report: WorkerReport | null;
  reportError: string | null;
  stderrTail: string;
  /** 实际执行的工作目录（worktree 或项目根）；老数据没有。 */
  workDir?: string;
  /** 执行后 worktree 里实际变更的路径（相对项目根，posix）；供下游依赖任务参考。 */
  changedPaths?: string[];
  /** 隔离/合并阶段判失败的原因；有值即视为 processOk=false。 */
  failure?: string | null;
  /**
   * 这是第几次尝试（2026-11-22 M3）：1 起；重试后是最后一轮实际跑的序号。
   * 纯增量，老数据没有 = 当 1 次看。
   */
  attempt?: number;
  /**
   * 失败分类（2026-11-22 M3）。成功执行也填 unknown——"unknown" 同时兼作
   * 「没认出发败因」，调用方不能拿它当失败去重试。
   */
  failureClass?: FailureClass;
  /**
   * 外部 CLI 的步骤统计（2026-11-23 流式事件）：只有采集到事件才出现。
   * 用于结果回写时补一行统计；不参与任何成败判定。
   */
  toolStats?: ToolStats;
}

export interface PlanAttempt {
  attempt: number;
  ok: boolean;
  error: string | null;
}

export interface PlanResult {
  ok: boolean;
  tasks: PlannedTask[];
  droppedDeps: DroppedDep[];
  attempts: PlanAttempt[];
  error: string | null;
  raw: string;
}

// ---- 对外挂载契约（src/index.ts 的公开接口） ----

export interface ChancellorRequest {
  /** 正常收单时必填；resume 时可以省略。 */
  requirement?: string;
  /**
   * 预分配单号（2026-11-22 前端直派任务）：宿主先按这个号建任务专线，再落单。
   * 只对新单生效；形状不合法 / 目录已存在时 chancellor 回落自生成（不拒单）。
   */
  ticketId?: string;
  maxTasks?: number;
  dry?: boolean;
  workRoot?: string;
  /** 领域标签（C2-2 后只存不路由）；原样落进 ticket.options.domain。 */
  domain?: string;
  /**
   * 已登记项目（总管校验后下发）。
   * 没有项目时总管就不该派单；chancellor 只把它记进 ticket，并透传给负责人和子任务。
   */
  project?: ProjectRef;
  /** 可选收单幂等 key：同一个 key 只产生一张单；不带时每次新建。 */
  idempotencyKey?: string;
  /** 这张单是哪个父单派出来的；子单会被父单的完成闸门收口。 */
  parentTicketId?: string;
  /** E 批 O1：编排批次 id；同一次父派活的全部子票共享。 */
  groupId?: string;
  /** E 批 O1：依赖的兄弟票 id；全部 done 前不启动。 */
  dependsOn?: string[];
  /** E 批 O2：每票预算；缺省由 chancellor 按 env 默认值填。 */
  budgetJson?: TicketBudget;
  /** 接着一张停在 needs_you 的单往下跑；不会新建 ticket。 */
  resumeTicketId?: string;
  /**
   * E 批 O1：唤醒一张被依赖阻塞（blockedReason="deps"/"queue"）的票，复用原单号从
   * ticket.json 重跑，不新建 ticket。requirement 传原票 prompt。
   */
  wakeTicketId?: string;
  /**
   * 续跑一张已经到终态的单（2026-12-02 返工）：不再要求有 blocked 的任务，
   * 取最后一个 task 再用同一个 worker 会话跑一轮。只由宿主 `/say` 在 done 单上带。
   */
  continueDone?: boolean;
  /** resume 时给人回答的内容；交给 task 自己的 resume 实现。 */
  answer?: string;
  /**
   * 发起这次派活的宿主对话标识（2026-11-05，跨仓契约）。chancellor **只透传不解读**：
   * 原文落进 ticket.json，子单创建时从父单继承；不解析格式、不查库、不改语义。
   * 没有值时与改动前完全一致（兼容旧 ticket.json）。
   */
  originConversationId?: string;
  /**
   * 这张单在 ticket 准入队列里的优先级（2026-11-22 M1b）：0 最高，缺省 5。
   * 由宿主按触发来源推导（human 0 / device 1 / routine 2 / script 3 / test 9），
   * 不暴露给模型；chancellor 内部类型，不是 shared / 手机契约。纯增量，老调用方无感。
   */
  priority?: number;
  /**
   * 计划附件（2026-11-09 保证实现纵深 §2）：宿主校验后的可核对动作序列。
   * 原样落进 ticket.json.steps，并交给规划器；不传 = 旧行为。
   */
  steps?: string[];
  /** 总管直接拆好的任务（2026-11-23）；不传 = 整单一个任务。 */
  tasks?: unknown;
  /**
   * 用哪个 worker 雇员（2026-11-16 多 CLI 适配）。不传 = 全局 `CHANCELLOR_EMPLOYEE`。
   * 只影响新单；续跑按 ticket.employee 原样走。
   */
  employee?: WorkerKind;
  /**
   * 这次派单的模型 / 权限参数（2026-11-16）。不传 = 各 CLI 的 env 缺省。
   * 新单落进 ticket.options.employeeProfile，续跑与崩溃恢复沿用快照。
   */
  employeeProfile?: EmployeeProfile;
  /**
   * 自定义 CLI 执行器定义（2026-12-05）：不传 = 内置雇员。
   * 新单整份落进 ticket.options.customEmployee；续跑按票面快照走，不读当前配置。
   */
  customEmployee?: CustomEmployeeSpec;
  /**
   * 派给谁（2026-11-30）：宿主已解析好的执行器快照（kind / label / model / permission）。
   * **只落盘给人看**，不参与路由；不传 = 旧 ticket 形状（读的一方按 employee 兜底）。
   */
  worker?: TicketWorker;
  /**
   * 这张单在哪个目录里干活（2026-11-17）。宿主已校验：绝对路径、落在登记根内。
   * 只影响新单；不传 = 项目主文件夹；gitIsolated 时仍以 worktree 为准。
   */
  workDir?: string;
  /**
   * 按单隔离（2026-11-23）：worktree = 这张单强制隔离（非 git 项目回落 direct）；
   * direct = 直接在项目目录干；auto / 不传 = 跟随 `CHANCELLOR_TASK_ISOLATION`。
   * 只有 worktree / direct 落进 ticket.options 快照；续跑 / 崩溃恢复按快照走。
   */
  isolation?: TaskIsolation | "auto";
  /**
   * 命名工人模板快照（2026-12-11）：宿主已解析好，chancellor 不重读 profile 文件，
   * 只原样落进 `ticket.options.workerProfile`。只影响新单；续跑按票面快照走。
   */
  workerProfile?: WorkerProfileSnapshot;
  /** 首条输入 / 续跑输入的作者（2026-12-15 档 1）；不传 = 旧「总管」文案。 */
  inputAuthor?: RunInputAuthor;
  resumeAuthor?: RunInputAuthor;
}

export type ChancellorEventType =
  | "ticket"
  | "planned"
  | "task-start"
  | "task-done"
  | "task-waiting"
  /** 外部 CLI 的一步（2026-11-23 流式事件）：只给任务中心看，不进模型上下文。 */
  | "step"
  | "finished"
  /** worker 跑动中的决策上报（2026-11-19 批2）：escalation 专用类型。 */
  | "escalation"
  /** worker 主动发回的一条消息（2026-12-08 P2-A `reply`）：chancellor 只透传。 */
  | "agent_message"
  /** 任务账单事件（2026-12-20）：池/宿主执行器的用量与工具调用，只含数字与枚举。 */
  | "bill";

/**
 * 任务账单事件（2026-12-20，方案：2026-12-20-任务账单）。
 *
 * 只带数字 / 工具名 / 布尔，**不带**对话正文、工具参数或输出。
 * `eventId` 由产生处生成（UUID），宿主按它唯一键幂等落库，防 SSE 重放重复计数。
 */
export interface ChancellorBillUsageEvent {
  kind: "usage";
  eventId: string;
  at: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface ChancellorBillToolEvent {
  kind: "tool";
  eventId: string;
  at: number;
  /** 工具名（读/写/命令/管理工具），不是参数或输出。 */
  tool?: string;
  ok: boolean;
}

export type ChancellorBillEvent = ChancellorBillUsageEvent | ChancellorBillToolEvent;

export interface ChancellorEvent {
  type: ChancellorEventType;
  ticketId: string;
  seq?: number;
  slug?: string;
  message?: string;
  /** 只有 planned 事件带：这次拆出几件活。宿主拿它显示「正在办 · 2/3」。 */
  total?: number;
  /** 任务在等哪个文件租约（task-waiting 事件带）。 */
  waitingOn?: string;
  /** 只有 escalation 事件带：上报的原始载荷（2026-11-19 批2，宿主照搬进对外事件）。 */
  escalation?: WorkerEscalation;
  /** 只有 step 事件带：统一的 CLI 步骤（2026-11-23）。 */
  step?: CliStepEvent;
  /**
   * 只有 agent_message 事件带：工人发回的消息原样透传（2026-12-08 P2-A）。
   * **刻意是 `unknown`**：消息契约只有 `@lifediary/shared` 一份，chancellor 不依赖 shared、
   * 也不解读正文；宿主收口时按 `AgentMessageSchema` 校验，形状不对只忽略。
   */
  agentMessage?: unknown;
  /** 只有 bill 事件带：任务账单的用量 / 工具调用（2026-12-20）。 */
  bill?: ChancellorBillEvent;
}

export interface ChancellorTaskResult {
  status: "passed" | "failed" | "blocked" | "waiting" | "dropped";
  dir: string;
  /** worker 卡住时提的具体问题；宿主拿它出「需要你」卡片，不用从 reason 里猜。 */
  attention?: WorkerAttention;
}

export interface PlannedTaskInfo {
  seq: number;
  slug: string;
  title: string;
  done_when: string;
  dependsOn: number[];
}

export interface TicketFailure {
  /** FailureClass 的字符串形式；types 不反向 import failure-class，避免循环。 */
  class: string;
  retryable: boolean;
  canceled?: boolean;
  timedOut?: boolean;
}

export interface TicketResult {
  ticketId: string;
  status: TicketOutcomeStatus;
  line: string;
  tasks: ChancellorTaskResult[];
  /** 整单第一个还没人回答的问题；没有就是 undefined。宿主据此出卡片。 */
  attention?: WorkerAttention;
  /** 终止回执（2026-11-23）：失败/中止的结构化信息，宿主转给派活人。 */
  failure?: TicketFailure;
  /** 只有 --dry 时有值：拆出但尚未执行的任务。 */
  plannedTasks?: PlannedTaskInfo[];
}

export interface ChancellorOptions {
  onEvent?: (event: ChancellorEvent) => void;
  signal?: AbortSignal;
}

export type EventSink = (event: ChancellorEvent) => void;
