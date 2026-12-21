import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { GenerationTask, ToolTask, type ToolHookCall } from "@earendil-works/pi-durable";
import { WORKER_EXTENSION_NAME } from "@lifediary/agent/agent/worker-extension.ts";
import { buildPoolRegistry, POOL_ALLOWED_TOOLS, pathBlockReason, poolBoundaryDirs, poolToolCatalog, resetPoolTurnCalls, type EscalationInput, type PoolToolDeps } from "./pool-tools.ts";
import { POOL_TOOL_NAMES } from "./task-profile.ts";

/**
 * 池工具面的单测：白名单常量 + 路径边界纯函数 + 一条经真实 registry 取出的 beforeTool 用例。
 *
 * 不起 Harness、不连模型、不起真进程：registry 是纯内存结构，`beforeTool` 是纯函数
 * （读 `dirsOf`、看 call），所以"换票后边界跟着换"可以在单测里直接执行钩子验证；
 * 完整工具循环（模型 → 工具 → 回写）仍属探针（接上 pool-main 后真跑一轮）。
 *
 * 路径一律用 path.join / path.resolve 构造，不写死分隔符——Windows 与 POSIX 都要绿。
 * 全程不落盘：那些路径只是字符串，没有 mkdir / writeFile，也不 import 任何会碰 `.data/` 的模块。
 */

const TASK_DIR = path.resolve("pool-test-root", "qoder-tasks", "p2-pool-skeleton");
const WORK_DIR = path.resolve("pool-test-root", "repo");
const DIRS = [TASK_DIR, WORK_DIR] as const;

test("POOL_ALLOWED_TOOLS 恰好七件，且与 profile 那份同源", () => {
	assert.deepEqual([...POOL_ALLOWED_TOOLS].sort(), [
		"bash",
		"edit",
		"escalate",
		"read",
		"reply",
		"write",
		"write_plan",
	]);
	assert.equal(POOL_ALLOWED_TOOLS.size, 7);
	// 定义层与执行层不许是两张表
	assert.deepEqual([...POOL_ALLOWED_TOOLS].sort(), [...POOL_TOOL_NAMES].sort());
	// 池里没有的东西：派活、跨会话、reminder 类工具一律不该在白名单上
	for (const name of ["delegate", "task", "todo", "tool_search", "remember", "recall", "set_reminder", "grep"]) {
		assert.ok(!POOL_ALLOWED_TOOLS.has(name), `${name} 不该在池白名单里`);
	}
});

test("read 落在任务目录内：放行", () => {
	assert.equal(pathBlockReason("read", { path: "REPORT.md" }, DIRS), undefined);
	assert.equal(pathBlockReason("read", { path: path.join(TASK_DIR, "TASK.md") }, DIRS), undefined);
	// 中途绕出去再绕回来，解析后仍在界内 → 放行（判的是解析结果，不是字符串形状）
	assert.equal(
		pathBlockReason("read", { path: path.join(TASK_DIR, "sub", "..", "notes.md") }, DIRS),
		undefined,
	);
});

test("write 用 ../ 逃出两个目录：拦，且消息带上原路径", () => {
	// 相对路径按"每个候选目录"解析（isInside 的 resolve(parent, child)），
	// 往上跳出两个目录之外就是越界——这一条与进程 cwd 无关，判据不依赖 cwd。
	const escape = path.join("..", "..", "..", "outside.env");
	const reason = pathBlockReason("write", { path: escape }, DIRS);
	assert.ok(reason, "../ 逃逸必须被拦下");
	assert.ok(reason.startsWith("路径不在任务目录或工作目录内："), `消息口径不对：${reason}`);
	// 消息里带模型原样写出的路径，方便它自己改对（这条只回给模型，不进日志）
	assert.ok(reason.includes(escape));
});

test("read 指向两目录之外的绝对路径：拦（读也算越界）", () => {
	const outside = path.resolve("pool-test-root", "other-user", "secret.txt");
	assert.ok(!DIRS.some((dir) => outside.startsWith(dir)), "夹具本身要真的在界外");
	for (const tool of ["read", "write", "edit"]) {
		assert.ok(pathBlockReason(tool, { path: outside }, DIRS), `${tool} 读界外绝对路径必须被拦`);
	}
});

test("bash 与 escalate 不参与路径判定", () => {
	// bash 的越界在命令文本里，没有 path 参数可判；这一层不假装能拦住
	assert.equal(pathBlockReason("bash", { command: "cat ../../../etc/passwd" }, DIRS), undefined);
	assert.equal(pathBlockReason("bash", { path: path.resolve("..", "x") }, DIRS), undefined);
	assert.equal(pathBlockReason("escalate", { question: "选 A 还是 B" }, DIRS), undefined);
});

test("项目其他文件夹进边界（2026-11-24）：额外根可读写，界外仍拦", () => {
	const extra = path.resolve("pool-test-root", "repo-phone");
	const dirs = poolBoundaryDirs(TASK_DIR, WORK_DIR, [{ path: extra }]);
	assert.deepEqual(dirs, [TASK_DIR, WORK_DIR, extra]);
	assert.equal(pathBlockReason("write", { path: path.join(extra, "app.kt") }, dirs), undefined);
	assert.equal(pathBlockReason("edit", { path: path.join(extra, "build.gradle") }, dirs), undefined);
	const outside = path.resolve("pool-test-root", "other-user", "secret.txt");
	assert.ok(pathBlockReason("write", { path: outside }, dirs), "额外根之外仍必须拦");
});

test("边界目录去重：roots 与 workDir 重合不重复", () => {
	const dirs = poolBoundaryDirs(TASK_DIR, WORK_DIR, [{ path: WORK_DIR }, { path: WORK_DIR }]);
	assert.deepEqual(dirs, [TASK_DIR, WORK_DIR]);
});

test("没有 path 参数 / path 不是字符串：放行，交给内核 schema 校验", () => {
	for (const args of [{}, { file: "REPORT.md" }, { path: 42 }, { path: null }, undefined, null]) {
		assert.equal(pathBlockReason("read", args, DIRS), undefined, `args=${JSON.stringify(args)} 不该在这里被拦`);
	}
});

test("两目录都算边界：工作目录内的写入放行", () => {
	assert.equal(
		pathBlockReason("write", { path: path.join(WORK_DIR, "ts", "apps", "server", "src", "pool", "pool-main.ts") }, DIRS),
		undefined,
	);
	assert.equal(pathBlockReason("edit", { path: "src/index.ts" }, [WORK_DIR]), undefined);
});

test("path 正好等于目录本身：拦（不能把目录当文件读写）", () => {
	assert.ok(pathBlockReason("read", { path: TASK_DIR }, DIRS));
	assert.ok(pathBlockReason("write", { path: WORK_DIR }, DIRS));
});

test("空目录列表：一律拦（没有允许的落点就没有界内）", () => {
	assert.ok(pathBlockReason("read", { path: path.join(TASK_DIR, "REPORT.md") }, []));
	assert.ok(pathBlockReason("read", { path: "REPORT.md" }, []));
});

test("同名前缀的兄弟目录不算界内（防有人改成 startsWith 字符串比较）", () => {
	// 判据必须是 path.relative 的**分段**比较。若哪天有人"优化"成
	// `candidate.startsWith(dir)`，`p2-pool-skeleton-sibling\` 会以 `p2-pool-skeleton`
	// 为前缀被误判成界内——那才是真越界。这条钉住它不是那样的。
	const sibling = `${TASK_DIR}-sibling${path.sep}secret.env`;
	const reason = pathBlockReason("read", { path: sibling }, [TASK_DIR]);
	assert.ok(reason, "兄弟目录不能被算进任务目录内");
	assert.ok(reason.includes(sibling));
});

test("任务目录往上跳但落回工作目录：放行（两个目录都是边界）", () => {
	const insideWorkViaTask = path.join(TASK_DIR, "..", "..", "repo", "ts", "x.ts");
	assert.equal(path.resolve(insideWorkViaTask), path.join(WORK_DIR, "ts", "x.ts"));
	assert.equal(pathBlockReason("write", { path: insideWorkViaTask }, DIRS), undefined);
});

test("dirsOf 每票现取：换票后旧票目录立刻不再放行（走真实 beforeTool）", () => {
	// registry 是进程级单例、池跨票串行复用：边界若被闭包成快照，第二票会继续用第一票的
	// 目录（能写上一票的 worktree）。因此不只断言 getter 语义，而是从 registry 快照里取出
	// 真的 beforeTool 调——否则"buildPoolRegistry 里提前调一次 dirsOf()"这种回退照样能过。
	// 这不需要 Harness / 模型：registry 是纯内存结构，钩子是纯函数（读 getter、看 call）。
	let dirs: readonly string[] = [TASK_DIR, WORK_DIR];
	const deps: PoolToolDeps = {
		dirsOf: () => dirs,
		bashTimeoutSeconds: 0,
		submitEscalation: (_conversationId, _input) => ({ ok: true }),
		submitReply: () => ({ ok: true }),
		emitWork: (_conversationId, _step) => undefined,
	};
	const beforeTool = beforeToolOf(deps);
	const read = (target: string): ToolHookCall => ({
		type: "toolCall",
		id: "call-1",
		name: "read",
		arguments: { path: target },
	});

	// 第一票：本票 taskDir 内放行
	assert.equal(beforeTool(read(path.join(TASK_DIR, "a.md"))), undefined);

	// 换第二票：边界换成另一个目录（workDir 不变，第一个目录换掉）
	const OTHER = path.resolve("pool-test-root", "other-ticket");
	dirs = [OTHER, WORK_DIR];
	const blocked = beforeTool(read(path.join(TASK_DIR, "a.md")));
	assert.ok(blocked?.block?.startsWith("路径不在任务目录或工作目录内："), "换票后旧票 taskDir 必须被拦");
	assert.equal(beforeTool(read(path.join(OTHER, "a.md"))), undefined, "第二票自己的目录应放行");

	// 空闲（没有当前票）：getter 返回空数组 → 一律拦，正好是"空闲时不该有工具调用"
	dirs = [];
	assert.ok(beforeTool(read("REPORT.md"))?.block, "空闲时路径工具必须全拦");
});

test("工具额度：每轮独立；额度用尽后仍允许写 REPORT.md（2026-12-10）", () => {
	const deps: PoolToolDeps = {
		dirsOf: () => [TASK_DIR, WORK_DIR],
		bashTimeoutSeconds: 0,
		submitEscalation: () => ({ ok: true }),
		submitReply: () => ({ ok: true }),
		emitWork: () => undefined,
		maxTurns: 2,
	};
	const registry = buildPoolRegistry(deps);
	const before = beforeToolOfRegistry(registry);
	const api = { conversationId: 7 };
	const call = (name: string, args: ToolHookCall["arguments"], id: string): ToolHookCall => ({
		type: "toolCall",
		id,
		name,
		arguments: args,
	});

	assert.equal(before(call("read", { path: path.join(TASK_DIR, "a.md") }, "c1"), api), undefined);
	assert.equal(before(call("read", { path: path.join(TASK_DIR, "b.md") }, "c2"), api), undefined);
	const blocked = before(call("read", { path: path.join(TASK_DIR, "c.md") }, "c3"), api);
	assert.match(blocked?.block ?? "", /工具调用已达上限（2 次）/);

	// 收尾通道：额度用尽也不能拦 REPORT——否则「收尾并写 REPORT」是句空话。
	assert.equal(
		before(call("write", { path: path.join(TASK_DIR, "REPORT.md"), content: "{}" }, "c4"), api),
		undefined,
	);

	// 新一轮重置：续行轮 / 答复后的提交各自有独立额度。
	resetPoolTurnCalls(registry, 7);
	assert.equal(before(call("read", { path: path.join(TASK_DIR, "d.md") }, "c5"), api), undefined);
});

test("dirsOf 按 conversationId 路由：同一 registry 两个会话各用各的边界", () => {
	// host 运行时并发多票：registry 只建一次，边界必须由会话号决定，不能取"进程当前票"。
	// 直接从真实 registry 取 beforeTool 调，假 deps 按会话号返回不同目录（不起 Harness）。
	const A = path.resolve("pool-test-root", "ticket-a");
	const B = path.resolve("pool-test-root", "ticket-b");
	const dirsByConversation = new Map<number, readonly string[]>([
		[7, [A, WORK_DIR]],
		[8, [B, WORK_DIR]],
	]);
	const deps: PoolToolDeps = {
		dirsOf: (conversationId) =>
			conversationId === undefined ? [] : (dirsByConversation.get(conversationId) ?? []),
		bashTimeoutSeconds: 0,
		submitEscalation: () => ({ ok: true }),
		submitReply: () => ({ ok: true }),
		emitWork: () => undefined,
	};
	const beforeTool = beforeToolOf(deps);
	const read = (target: string): ToolHookCall => ({
		type: "toolCall",
		id: "call-1",
		name: "read",
		arguments: { path: target },
	});

	assert.equal(beforeTool(read(path.join(A, "a.md")), { conversationId: 7 }), undefined);
	assert.ok(
		beforeTool(read(path.join(A, "a.md")), { conversationId: 8 })?.block,
		"8 号会话不该被放行到 7 号的目录",
	);
	assert.equal(beforeTool(read(path.join(B, "b.md")), { conversationId: 8 }), undefined);
	// 拿不到会话号：交给 dirsOf(undefined)，不猜某个会话的目录
	assert.ok(beforeTool(read(path.join(A, "a.md")))?.block);
});

/** 从真实 registry 快照里取出 `beforeTool`（`pool-tools.ts` 里 `hook(ToolTask, …)` 注册的那条）。 */
function beforeToolOf(
	deps: PoolToolDeps,
): (call: ToolHookCall, api?: { conversationId?: number }) => { block?: string } | undefined {
	return beforeToolOfRegistry(buildPoolRegistry(deps));
}

function beforeToolOfRegistry(
	registry: ReturnType<typeof buildPoolRegistry>,
): (call: ToolHookCall, api?: { conversationId?: number }) => { block?: string } | undefined {
	const extension = registry.snapshot().extension(WORKER_EXTENSION_NAME);
	assert.ok(extension, `registry 里缺 ${WORKER_EXTENSION_NAME} 扩展`);
	const registration = extension.hooks?.find((entry) => entry.task === ToolTask.definition.name);
	assert.ok(registration, "pi.tool 上缺钩子注册");
	const handlers = registration.handlers as {
		beforeTool?: (
			call: ToolHookCall,
			api?: { conversationId?: number },
		) => { block?: string } | undefined;
	};
	assert.ok(handlers.beforeTool, "钩子上缺 beforeTool");
	return handlers.beforeTool;
}

test("poolToolCatalog：七件与 POOL_TOOL_NAMES 同序，escalate / reply 描述可读", () => {
	const catalog = poolToolCatalog();
	assert.deepEqual(
		catalog.map((tool) => tool.name),
		[...POOL_TOOL_NAMES],
	);
	const escalate = catalog.find((tool) => tool.name === "escalate");
	assert.ok(escalate, "目录缺 escalate");
	assert.match(escalate?.description ?? "", /上报/);
	const writePlan = catalog.find((tool) => tool.name === "write_plan");
	assert.ok(writePlan, "目录缺 write_plan");
	assert.match(writePlan?.description ?? "", /目标卡|步骤/);
	const reply = catalog.find((tool) => tool.name === "reply");
	assert.ok(reply, "目录缺 reply");
	assert.match(reply?.description ?? "", /progress|进度/);
});

test("工作事件：afterTool / afterResponse / write_plan 都走 emitWork", async () => {
	const emitted: Array<{ type: string; id?: string; state?: string; name?: string; detail?: string; steps?: unknown }> = [];
	const deps: PoolToolDeps = {
		dirsOf: () => [TASK_DIR, WORK_DIR],
		bashTimeoutSeconds: 0,
		submitEscalation: () => ({ ok: true }),
		submitReply: () => ({ ok: true }),
		emitWork: (_conversationId, step) => emitted.push(step),
	};
	const registry = buildPoolRegistry(deps);
	const extension = registry.snapshot().extension(WORKER_EXTENSION_NAME);
	assert.ok(extension);
	const toolHook = extension.hooks?.find((entry) => entry.task === ToolTask.definition.name);
	const genHook = extension.hooks?.find((entry) => entry.task === GenerationTask.definition.name);
	assert.ok(toolHook && genHook, "缺工作事件钩子");

	const afterTool = (toolHook.handlers as unknown as {
		afterTool?: (call: ToolHookCall, result: { isError?: boolean }) => unknown;
	}).afterTool;
	assert.ok(afterTool);
	afterTool({ type: "toolCall", id: "c1", name: "read", arguments: { path: "a.ts" } }, { isError: false });
	afterTool({ type: "toolCall", id: "c2", name: "write_plan", arguments: {} }, { isError: false });
	assert.deepEqual(
		emitted.map((item) => [item.type, item.name, item.id, item.state]),
		[["tool", "read", "c1", "done"]],
		"write_plan 不该再占一条工具行；终态带调用 id 与 state",
	);

	const afterResponse = (genHook.handlers as unknown as {
		afterResponse?: (message: {
			content: Array<{ type: string; thinking?: string; text?: string; id?: string; name?: string; arguments?: unknown }>;
		}) => unknown;
	}).afterResponse;
	assert.ok(afterResponse);
	afterResponse({
		content: [
			{ type: "thinking", thinking: "先看入口" },
			{ type: "text", text: "定位到了" },
			{ type: "toolCall", id: "c3", name: "read", arguments: {} },
		],
	});
	assert.deepEqual(
		emitted.slice(1).map((item) => [item.type, item.detail]),
		[
			["thinking", "先看入口"],
			["text", "定位到了"],
		],
	);

	const planTool = registry.snapshot().tools().find((entry) => entry.tool.name === "write_plan")?.tool;
	assert.ok(planTool);
	const bad = await planTool.execute({ steps: [] }, {} as never, {} as never);
	assert.equal((bad as { isError?: boolean }).isError, true);
	const ok = await planTool.execute(
		{ steps: [{ text: "改去重键" }, { text: "跑测试", status: "doing" }] },
		{} as never,
		{} as never,
	);
	assert.notEqual((ok as { isError?: boolean }).isError, true);
	const plan = emitted.at(-1);
	assert.equal(plan?.type, "plan");
	assert.deepEqual(plan?.steps, [
		{ text: "改去重键", status: "todo" },
		{ text: "跑测试", status: "doing" },
	]);
});

test("步骤起点：beforeTool 发 run，afterTool 发同一 id 的终态；被拦 / 嵌套 / 排除工具不发", () => {
	const emitted: Array<{
		type: string;
		id?: string;
		state?: string;
		name?: string;
		detail?: string;
		failed?: boolean;
	}> = [];
	const deps: PoolToolDeps = {
		dirsOf: () => [TASK_DIR, WORK_DIR],
		bashTimeoutSeconds: 0,
		submitEscalation: () => ({ ok: true }),
		submitReply: () => ({ ok: true }),
		emitWork: (_conversationId, step) => emitted.push(step),
	};
	const registry = buildPoolRegistry(deps);
	const extension = registry.snapshot().extension(WORKER_EXTENSION_NAME);
	assert.ok(extension);
	const toolHook = extension.hooks?.find((entry) => entry.task === ToolTask.definition.name);
	assert.ok(toolHook);
	const handlers = toolHook.handlers as unknown as {
		beforeTool?: (
			call: ToolHookCall,
			api?: { conversationId?: number; taskId?: number },
		) => unknown;
		afterTool?: (
			call: ToolHookCall,
			result: { isError?: boolean },
			api?: { conversationId?: number; taskId?: number },
		) => unknown;
	};
	const beforeTool = handlers.beforeTool;
	const afterTool = handlers.afterTool;
	assert.ok(beforeTool && afterTool, "工作事件钩子缺 beforeTool / afterTool");
	const summary = () =>
		emitted.map((item) => [item.type, item.id, item.state, item.name]);
	const read = (target: string, id = "call-1"): ToolHookCall => ({
		type: "toolCall",
		id,
		name: "read",
		arguments: { path: target },
	});

	// 被拦下的调用不报开始（路径界外）：被拦 = 根本没跑，界面不该出现方块。
	assert.ok(beforeTool(read(path.resolve("pool-test-root", "outside", "x.txt")), { conversationId: 9, taskId: 40 }));
	assert.equal(emitted.length, 0, "被拦的调用不发 run");

	// 嵌套 / write_plan / escalate / reply：与 afterTool 同一套排除规则，不发 run。
	beforeTool(
		{ ...read(path.join(TASK_DIR, "a.ts")), parent: { taskId: 1 as never, callId: "p" } },
		{ conversationId: 9, taskId: 41 },
	);
	for (const name of ["write_plan", "escalate", "reply"]) {
		beforeTool(
			{ type: "toolCall", id: `skip-${name}`, name, arguments: {} },
			{ conversationId: 9, taskId: 41 },
		);
	}
	assert.equal(emitted.length, 0, "嵌套与 write_plan / escalate / reply 不报开始");

	// 正常一次调用：run → done 用同一个 id（优先 HookApi.taskId）。
	const call = read(path.join(TASK_DIR, "a.ts"));
	beforeTool(call, { conversationId: 9, taskId: 42 });
	afterTool(call, { isError: false }, { conversationId: 9, taskId: 42 });
	assert.deepEqual(summary(), [
		["tool", "t42", "run", "read"],
		["tool", "t42", "done", "read"],
	]);

	// 失败终态：同 id，state=failed + failed:true。
	const failedCall = read(path.join(TASK_DIR, "b.ts"), "call-2");
	beforeTool(failedCall, { conversationId: 9, taskId: 43 });
	afterTool(failedCall, { isError: true }, { conversationId: 9, taskId: 43 });
	assert.deepEqual(summary().slice(2), [
		["tool", "t43", "run", "read"],
		["tool", "t43", "failed", "read"],
	]);
	assert.equal(emitted.at(-1)?.failed, true);

	// 拿不到 taskId（单测 / 旧内核）：退回模型下发的 ToolCall.id，仍能配对。
	const fallbackCall = read(path.join(TASK_DIR, "c.ts"), "call-3");
	beforeTool(fallbackCall, { conversationId: 9 });
	afterTool(fallbackCall, { isError: false }, { conversationId: 9 });
	assert.deepEqual(summary().slice(4), [
		["tool", "call-3", "run", "read"],
		["tool", "call-3", "done", "read"],
	]);

	// 回滚开关：关 = 不发 run，终态照常（读端 / 前端自动回到旧口径）。
	const previous = process.env.WORK_STEP_RUN_EVENTS;
	process.env.WORK_STEP_RUN_EVENTS = "false";
	try {
		const offCall = read(path.join(TASK_DIR, "d.ts"), "call-4");
		beforeTool(offCall, { conversationId: 9, taskId: 44 });
		afterTool(offCall, { isError: false }, { conversationId: 9, taskId: 44 });
		assert.deepEqual(summary().slice(6), [["tool", "t44", "done", "read"]]);
	} finally {
		if (previous === undefined) delete process.env.WORK_STEP_RUN_EVENTS;
		else process.env.WORK_STEP_RUN_EVENTS = previous;
	}
});

test("reply：progress / report 走 submitReply，question 走既有 escalation（不另写状态机）", async () => {
	const previous = process.env.AGENT_MESSAGE_ENABLED;
	process.env.AGENT_MESSAGE_ENABLED = "true";
	try {
		const replies: Array<{
			conversationId: number | undefined;
			input: { messageKind: "progress" | "report"; body: string };
		}> = [];
		const escalations: Array<{ conversationId: number | undefined; input: EscalationInput }> = [];
		const deps: PoolToolDeps = {
			dirsOf: () => [TASK_DIR, WORK_DIR],
			bashTimeoutSeconds: 0,
			submitEscalation: (conversationId, input) => {
				escalations.push({ conversationId, input });
				// 2026-12-10 收敛：默认「发消息 + 结束本轮」，工具据此带 control.terminate。
				return { ok: true, endsTurn: true };
			},
			submitReply: (conversationId, input) => {
				replies.push({ conversationId, input });
				return { ok: true };
			},
			emitWork: () => undefined,
		};
		const registry = buildPoolRegistry(deps);
		const reply = registry.snapshot().tools().find((entry) => entry.tool.name === "reply")?.tool;
		assert.ok(reply, "registry 缺 reply 工具");
		const api = { conversationId: 7 } as never;
		const ctx = {} as never;
		const textOf = (result: unknown): string =>
			((result as { output?: Array<{ text?: string }> }).output ?? [])[0]?.text ?? "";

		const progress = await reply.execute(
			{ messageKind: "progress", body: "  已改完一半  " },
			api,
			ctx,
		);
		assert.notEqual((progress as { isError?: boolean }).isError, true);
		assert.deepEqual(replies, [
			{ conversationId: 7, input: { messageKind: "progress", body: "已改完一半" } },
		]);
		assert.equal(escalations.length, 0, "progress 不该走上报");

		const report = await reply.execute({ messageKind: "report", body: "第一步完成" }, api, ctx);
		assert.notEqual((report as { isError?: boolean }).isError, true);
		assert.deepEqual(replies[1], {
			conversationId: 7,
			input: { messageKind: "report", body: "第一步完成" },
		});

		// messageKind 可省（2026-12-10）：缺省 progress，worker 只发文字也能走。
		const plain = await reply.execute({ body: "顺手说一句" }, api, ctx);
		assert.notEqual((plain as { isError?: boolean }).isError, true);
		assert.deepEqual(replies[2], {
			conversationId: 7,
			input: { messageKind: "progress", body: "顺手说一句" },
		});

		const question = await reply.execute(
			{ messageKind: "question", body: "选 A 还是 B", options: ["A", "B"], urgency: "high" },
			api,
			ctx,
		);
		assert.equal(escalations.length, 1, "question 必须复用 escalation");
		assert.deepEqual(escalations[0], {
			conversationId: 7,
			input: { question: "选 A 还是 B", context: "", urgency: "high", options: ["A", "B"] },
		});
		assert.match(textOf(question), /已上报/);
		assert.deepEqual(
			(question as { control?: unknown }).control,
			{ terminate: true },
			"endsTurn 的提问必须结束本轮（不等模型自觉）",
		);
		assert.equal(replies.length, 3, "question 只走 escalation，不重复写消息");

		// urgency 缺省 = normal；options 空数组不进上报载荷。
		await reply.execute({ messageKind: "question", body: "要不要现在发版？" }, api, ctx);
		assert.deepEqual(escalations[1]?.input, {
			question: "要不要现在发版？",
			context: "",
			urgency: "normal",
		});

		// 旧 escalate 工具同语义：成功即结束本轮。
		const escalate = registry
			.snapshot()
			.tools()
			.find((entry) => entry.tool.name === "escalate")?.tool;
		assert.ok(escalate);
		const escalated = await escalate.execute(
			{ question: "选 A 还是 B", context: "两路都可行" },
			api,
			ctx,
		);
		assert.deepEqual((escalated as { control?: unknown }).control, { terminate: true });

		const empty = await reply.execute({ messageKind: "progress", body: "   " }, api, ctx);
		assert.equal((empty as { isError?: boolean }).isError, true, "空正文必须拒");
	} finally {
		if (previous === undefined) delete process.env.AGENT_MESSAGE_ENABLED;
		else process.env.AGENT_MESSAGE_ENABLED = previous;
	}
});

test("reply：submitReply 失败时返回 isError 与原因，不假装已发送", async () => {
	const previous = process.env.AGENT_MESSAGE_ENABLED;
	process.env.AGENT_MESSAGE_ENABLED = "true";
	try {
		const deps: PoolToolDeps = {
			dirsOf: () => [TASK_DIR, WORK_DIR],
			bashTimeoutSeconds: 0,
			submitEscalation: () => ({ ok: true }),
			submitReply: () => ({ ok: false, message: "消息通道已关闭" }),
			emitWork: () => undefined,
		};
		const registry = buildPoolRegistry(deps);
		const reply = registry.snapshot().tools().find((entry) => entry.tool.name === "reply")?.tool;
		assert.ok(reply);
		const result = await reply.execute({ messageKind: "progress", body: "进展" }, {} as never, {} as never);
		assert.equal((result as { isError?: boolean }).isError, true);
		const text = ((result as { output?: Array<{ text?: string }> }).output ?? [])[0]?.text ?? "";
		assert.match(text, /消息通道已关闭/);
	} finally {
		if (previous === undefined) delete process.env.AGENT_MESSAGE_ENABLED;
		else process.env.AGENT_MESSAGE_ENABLED = previous;
	}
});

test("任务账单：afterResponse 报 usage、afterTool 报顶层工具调用；嵌套不计；TASK_BILL=false 不报", () => {
	const previous = process.env.TASK_BILL;
	const bills: Array<{
		kind: string;
		eventId?: string;
		at?: number;
		input?: number;
		output?: number;
		cacheRead?: number;
		cacheWrite?: number;
		tool?: string;
		ok?: boolean;
	}> = [];
	const deps: PoolToolDeps = {
		dirsOf: () => [TASK_DIR, WORK_DIR],
		bashTimeoutSeconds: 0,
		submitEscalation: () => ({ ok: true }),
		submitReply: () => ({ ok: true }),
		emitWork: () => undefined,
		emitBill: (_conversationId, bill) => bills.push(bill),
	};
	try {
		delete process.env.TASK_BILL;
		const registry = buildPoolRegistry(deps);
		const extension = registry.snapshot().extension("lifediary-worker");
		assert.ok(extension);
		const toolHook = extension.hooks?.find((entry) => entry.task === ToolTask.definition.name);
		const genHook = extension.hooks?.find((entry) => entry.task === GenerationTask.definition.name);
		assert.ok(toolHook && genHook);
		const afterTool = (toolHook.handlers as unknown as {
			afterTool?: (call: ToolHookCall, result: { isError?: boolean }, api?: { conversationId?: number }) => unknown;
		}).afterTool;
		const afterResponse = (genHook.handlers as unknown as {
			afterResponse?: (message: unknown, api?: { conversationId?: number }) => unknown;
		}).afterResponse;
		assert.ok(afterTool && afterResponse);

		afterTool({ type: "toolCall", id: "c1", name: "read", arguments: { path: "a.ts" } }, { isError: false }, { conversationId: 7 });
		afterTool({ type: "toolCall", id: "c2", name: "bash", arguments: { command: "false" } }, { isError: true }, { conversationId: 7 });
		afterTool(
			{ type: "toolCall", id: "c3", name: "read", arguments: { path: "a.ts" }, parent: { taskId: 1 as never, callId: "p" } },
			{ isError: false },
			{ conversationId: 7 },
		);
		afterResponse(
			{
				content: [],
				usage: { input: 10, output: 5, cacheRead: 20, cacheWrite: 2 },
			},
			{ conversationId: 7 },
		);
		// usage 缺失 = 不记事件（不能编 0）。
		afterResponse({ content: [] }, { conversationId: 7 });

		const toolBills = bills.filter((bill) => bill.kind === "tool");
		assert.equal(toolBills.length, 2, "只记顶层调用；嵌套不计");
		assert.deepEqual(
			toolBills.map((bill) => [bill.tool, bill.ok]),
			[
				["read", true],
				["bash", false],
			],
		);
		assert.ok(toolBills.every((bill) => typeof bill.eventId === "string" && bill.eventId.length > 0));
		assert.ok(toolBills.every((bill) => typeof bill.at === "number"));
		const usageBills = bills.filter((bill) => bill.kind === "usage");
		assert.equal(usageBills.length, 1);
		assert.deepEqual(
			[usageBills[0]?.input, usageBills[0]?.output, usageBills[0]?.cacheRead, usageBills[0]?.cacheWrite],
			[10, 5, 20, 2],
		);

		// 回滚开关：关 = 不再产生账单事件，也不影响工具/工作事件主链路。
		process.env.TASK_BILL = "false";
		const before = bills.length;
		afterTool({ type: "toolCall", id: "c4", name: "read", arguments: {} }, { isError: false }, { conversationId: 7 });
		afterResponse(
			{ content: [], usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } },
			{ conversationId: 7 },
		);
		assert.equal(bills.length, before);
	} finally {
		if (previous === undefined) delete process.env.TASK_BILL;
		else process.env.TASK_BILL = previous;
	}
});
