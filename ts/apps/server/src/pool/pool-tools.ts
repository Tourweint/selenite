import { createRegistry, type ToolRegistration } from "@earendil-works/pi-durable";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import {
	buildEscalateTool,
	buildReplyTool,
	buildWritePlanTool,
	createWorkerExtension,
	installedWorkerExtension,
	type WorkerExtensionHandle,
	type WorkerToolDeps,
} from "@lifediary/agent/agent/worker-extension.ts";
import { POOL_MAX_TURNS } from "./pool-settings.ts";
import { POOL_TOOL_NAMES } from "./task-profile.ts";
import { releaseWorkerConversation } from "./worker-expanded.ts";

/**
 * 池进程的工具面与写入边界（设计文档 §5.6 / §5.7，P2 骨架）。
 *
 * 2026-12-12 切片 B 铺路：工人协议工具与钩子已抽到
 * `@lifediary/agent/agent/worker-extension.ts`，池 / host 只是把它装进自己的
 * registry（`buildPoolRegistry`）。本文件保留池侧装配与按票生命周期：
 * 1. `buildPoolRegistry`：内核 `CodingTools`（read/write/edit/bash）+ 工人扩展
 *    （`write_plan` / `escalate` / `reply` + 白名单 / 路径 / 回合上限 / 防打转 /
 *    工作过程上报）+ bash 默认超时。池与 host 行为与抽离前一致。
 * 2. `pathBlockReason`：纯函数，(b) 的判据。单测只测它和白名单常量本身——
 *    起 registry 要真 Harness 和真模型，那不属于单测（任务书：单测不许起真进程）。
 *
 * 与 chancellor 的 `worker-main.ts` 的关系：判据**照抄**，不另发明一套。
 * 两边各写一份"看起来差不多"的路径守卫，等于两个执行器有两种边界语义，
 * 出问题时没法用"宿主也是这么判的"互相印证。要改判据就连 chancellor 一起改。
 *
 * 工人扩展刻意**不带 `sections`**：系统提示词由装配层（pool-main）经会话 profile 传
 * （`buildTaskProfile` 的产物），不是 registry 闭包里的固定文本——一个池进程串行跑多票，
 * 每票的人设与任务都不同，registry 是进程级单例，塞不进去。同一个理由适用于目录边界：
 * `PoolToolDeps.dirsOf(conversationId)` 每次现取，不烘焙进 registry，
 * 否则第二票会继续用第一票的 `taskDir` / `workDir`。池串行、可以无视会话号；
 * host 运行时并发多票，必须按会话号路由（2026-12-05 双运行时方案 §4.3）。
 */

/** 池 / host 侧沿用旧名字；字段语义见工人扩展的 `WorkerToolDeps`。 */
export type PoolToolDeps = WorkerToolDeps;
export type { EscalationInput } from "@lifediary/agent/agent/worker-extension.ts";
export { POOL_ALLOWED_TOOLS } from "@lifediary/agent/agent/worker-extension.ts";
export { pathBlockReason } from "@lifediary/chancellor/work-task-profile";

/**
 * 一票的边界目录（2026-11-24）：任务目录 + 工作目录 + 项目文件夹，按首次出现去重。
 * 抽成纯函数给单测直接断言"roots 真的进了边界"；装配层（pool-main）每票现取。
 */
export function poolBoundaryDirs(
	taskDir: string,
	workDir: string,
	roots: readonly { path: string }[] = [],
): string[] {
	return [...new Set([taskDir, workDir, ...roots.map((root) => root.path)])];
}

/** 每个 registry 的按会话状态；`releasePoolConversation` 靠它找到该清的表。 */
interface PoolRegistryState {
	worker: WorkerExtensionHandle;
}
const registryStates = new WeakMap<object, PoolRegistryState>();

/** 装配层的形状：`Harness.open(..., { registry: buildPoolRegistry(deps), ... }, CTX)`。 */
export function buildPoolRegistry(deps: PoolToolDeps): ReturnType<typeof createRegistry> {
	const registry = createRegistry();
	// 每会话已用工具回合数（仅在显式设了 `WORKER_POOL_MAX_TURNS` 上限时计数）。
	// 池进程每 N 票回收一次，天然有界；host Harness 长活，票结束由
	// releasePoolConversation 删条目，否则按会话泄漏（2026-12-05 双运行时方案 §4.3）。
	const worker = createWorkerExtension({
		...deps,
		// 池的缺省上限只认 `WORKER_POOL_MAX_TURNS`（缺省 0 = 不限）；扩展本身缺省 0。
		maxTurns: deps.maxTurns ?? POOL_MAX_TURNS,
		// 旧日志前缀是 `[pool][loop-guard]`，抽取后保持可 grep。
		logPrefix: deps.logPrefix ?? "pool",
	});
	registryStates.set(registry, { worker });
	registry.install(CodingTools);
	registry.install(worker.extension);
	return registry;
}

/**
 * 票结束时由装配层调用（host：每票 settled / abort 之后）：清该会话的回合计数，
 * 并通知 `deps.releaseConversation` 清装配层自己的按会话表（目录表等）。
 * 池不主动调——进程回收天然有界；host Harness 长活，不调就是按会话泄漏
 * （2026-12-05 双运行时方案 §4.3）。
 */
export function releasePoolConversation(
	registry: ReturnType<typeof createRegistry>,
	conversationId: number,
): void {
	const state = registryStates.get(registry);
	if (state) {
		state.worker.releaseConversation(conversationId);
	} else {
		// 主 Harness 的 registry 不走 `buildPoolRegistry`：按 registry 反查装过的工人扩展。
		installedWorkerExtension(registry)?.releaseConversation(conversationId);
	}
	// 清本会话技能冻结（2026-12-22 扩容 §五）：进程级技能目录 / 宿主 MCP 连接不清。
	releaseWorkerConversation(conversationId);
}

/**
 * 新一轮开始：清零该会话的工具回合计数（2026-12-10）。
 *
 * 口径修正：这里的 `budget` 是**每轮**工具调用上限（宿主 `AGENT_MAX_TURNS` 同义），
 * 不是每票总量。此前只在票结束时清，续行轮与后续 submit 都继承上一轮的计数，
 * 一张长票用满 100 次后连 `write REPORT.md` 都被拦，最终 report_missing 失败
 * （2026-12-10 真跑踩到）。每轮 submit 前重置；被拦的调用不计数，重置只发生在轮边界。
 */
export function resetPoolTurnCalls(
	registry: ReturnType<typeof createRegistry>,
	conversationId: number,
): void {
	const state = registryStates.get(registry);
	if (state) {
		state.worker.resetTurnCalls(conversationId);
		return;
	}
	// 主 Harness 的 registry：同一份工人扩展，按 registry 反查。
	installedWorkerExtension(registry)?.resetTurnCalls(conversationId);
}

/**
 * 只读工具目录（2026-11-22 注入页预览）：与真实池会话同源（`POOL_TOOL_NAMES` 全量）。
 *
 * 不注册、不执行；escalate 的 submitEscalation 用永不成功的桩，只为了让
 * 设置页能看到与池进程一致的描述与参数。名字/顺序跟 `POOL_TOOL_NAMES` 一致。
 */
export function poolToolCatalog(): ToolRegistration[] {
	const coding = new Map((CodingTools.tools ?? []).map((tool) => [tool.name, tool]));
	const escalate = buildEscalateTool(() => ({ ok: false, message: "preview only" }));
	const writePlan = buildWritePlanTool(() => undefined);
	// 预览目录恒列 reply（能力说明），真实注册才看 `AGENT_MESSAGE_ENABLED`。
	const reply = buildReplyTool({
		submitEscalation: () => ({ ok: false, message: "preview only" }),
		submitReply: () => ({ ok: false, message: "preview only" }),
	});
	const byName = new Map<string, ToolRegistration>();
	for (const name of POOL_TOOL_NAMES) {
		const tool =
			name === "escalate"
				? escalate
				: name === "write_plan"
					? writePlan
					: name === "reply"
						? reply
						: coding.get(name);
		if (tool) byName.set(name, tool);
	}
	return [...byName.values()];
}
