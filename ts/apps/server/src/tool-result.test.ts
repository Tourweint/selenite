import assert from "node:assert/strict";
import { test } from "node:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MemoryScope } from "@lifediary/memory";
import { encodeToolResult, err, ok } from "@lifediary/tools";

/**
 * 工具返回统一契约（2026-11-10 批 16 §1.4）：形状正确、`hint` 可选。
 *
 * 断言的是**逐字节形状**而不是"包含这些字段"：这份契约要给手机端 / 未来的
 * 浏览器自动化消费，多一个键少一个键都算契约变化。
 */

test("ok：成功只带 ok + data，不夹带 error", () => {
	const result = ok({ count: 2, message: "找到了" });
	assert.deepEqual(result, { ok: true, data: { count: 2, message: "找到了" } });
	assert.equal(Object.keys(result).length, 2);
	assert.equal("error" in result, false);
});

test("err：给 hint 时三件齐全，不给时 error 里不许出现 hint 键", () => {
	const withHint = err("progress_too_long", "超长了", "压成一句");
	assert.deepEqual(withHint, {
		ok: false,
		error: { code: "progress_too_long", message: "超长了", hint: "压成一句" },
	});

	const withoutHint = err("progress_empty", "不能为空");
	assert.deepEqual(withoutHint, {
		ok: false,
		error: { code: "progress_empty", message: "不能为空" },
	});
	assert.equal("hint" in withoutHint.error, false, "没给 hint 时不该写 undefined 进去");
});

test("encodeToolResult：同输入逐字节相同，且能原样解回来", () => {
	const success = ok({ status: "waiting", callId: "call-1" });
	const encoded = encodeToolResult(success);
	assert.equal(encoded, encodeToolResult(ok({ status: "waiting", callId: "call-1" })));
	assert.deepEqual(JSON.parse(encoded), success);

	const failure = encodeToolResult(err("recall_failed", "没跑成"));
	assert.deepEqual(JSON.parse(failure), {
		ok: false,
		error: { code: "recall_failed", message: "没跑成" },
	});
});

/**
 * 迁移后的三个只读工具（2026-11-10 批 18 §五）：`recall` / `web_search` / `skill`
 * 的外层必须是 `ToolResult`，人读的 `message` 逐字不变（`web_search` 的命中结果
 * 2026-11-25 起只回结构化 `hits`，空结果仍回 `message`）。
 * 这里断言"包对了 + 文案没动"，工具自身的业务规则仍由各自模块负责。
 */

// 落点隔离：别让这组用例在仓库 `.data/` 里留执事库与技能用量账。
process.env.PARTNERS_DB_PATH = join(tmpdir(), `lifediary-tool-contract-${process.pid}.sqlite`);
process.env.AGENT_SKILL_USAGE_PATH = join(tmpdir(), `lifediary-tool-contract-${process.pid}.json`);
// 开关隔离（2026-11-26）：召回闸门的默认值不能被开发机 .data/agent-flags.json 左右。
process.env.AGENT_FLAGS_PATH = join(tmpdir(), `lifediary-tool-contract-flags-${process.pid}.json`);

const { createTools } = await import("./tools.ts");

const GLOBAL_SCOPE: MemoryScope = { type: "global" };

type Tools = ReturnType<typeof createTools>;

function toolNamed(tools: Tools, name: string) {
	const tool = tools.find((item) => item.name === name);
	assert.ok(tool, `${name} 应该上架`);
	return tool;
}

/** 跑一次工具并把输出文本解回对象（编码格式是契约的一部分） */
async function runTool(
	tool: Tools[number],
	args: Record<string, unknown>,
): Promise<{ ok: boolean; data?: any; error?: { code: string; message: string; hint?: string } }> {
	const result = (await tool.execute(args as never, { conversationId: 7 } as never, {} as never)) as {
		output?: Array<{ type: string; text?: string }>;
	};
	const text = (result.output ?? [])
		.map((item) => (item.type === "text" ? item.text ?? "" : ""))
		.join("");
	return JSON.parse(text);
}

const MEMORY_HIT = {
	record: {
		kind: "fact",
		content: "喜欢喝乌龙茶",
		createdAt: "2026-01-02T03:04:05.000Z",
	},
	score: 1,
};

function deps(memory: unknown): Parameters<typeof createTools>[0] {
	return {
		memory: memory as never,
		scopeOf: () => GLOBAL_SCOPE,
		delegate: false,
		skills: {
			names: () => ["daily-brief"],
			manual: (name: string) => (name === "daily-brief" ? "# 日报\n按顺序做。" : undefined),
			indexFor: () => undefined,
		},
		search: {
			searchConfigured: () => true,
			searchKeyEnv: () => "DEEPSEEK_SEARCH_API_KEY" as const,
			webSearch: async (query: string) =>
				query === "空的"
					? { ok: true as const, hits: [], attempts: [] }
					: {
							ok: true as const,
							hits: [{ title: "标题", url: "https://example.com/a", summary: "摘要" }],
							attempts: [],
						},
		},
	};
}

test("recall：命中包成 ok + message，末尾带相关性口径提示（可回滚）", async () => {
	const tools = createTools(deps({ recall: () => [MEMORY_HIT] }));
	const out = await runTool(toolNamed(tools, "recall"), { query: "茶" });
	assert.equal(out.ok, true);
	assert.equal(out.data.count, 1);
	assert.equal(
		out.data.message,
		"- [fact] 喜欢喝乌龙茶（2026-01-02）\n以上是可能相关的记忆：与当前问题无关就忽略；如果记忆里没有相关信息，就如实说记忆里没有，不要用通识冒充记忆。",
	);
	assert.equal("hits" in out.data, false, "不把带 scope 的原始 record 端给模型");

	process.env.MEMORY_RELEVANCE_HINT = "false";
	try {
		const legacy = await runTool(toolNamed(tools, "recall"), { query: "茶" });
		assert.equal(legacy.data.message, "- [fact] 喜欢喝乌龙茶（2026-01-02）", "关掉开关回到旧文案");
	} finally {
		delete process.env.MEMORY_RELEVANCE_HINT;
	}
});

test("recall：没有命中仍是 ok（count 0），不是错误", async () => {
	const tools = createTools(deps({ recall: () => [] }));
	const out = await runTool(toolNamed(tools, "recall"), { query: "茶" });
	assert.deepEqual(out, { ok: true, data: { count: 0, message: "没有找到相关记忆。" } });
});

test("recall：关键词闸门默认开，MEMORY_RECALL_KEYWORD_GATE=false 逐字节回滚", async () => {
	const calls: Array<{ requireKeyword?: boolean }> = [];
	const tools = createTools(
		deps({
			recall: (query: { requireKeyword?: boolean }) => {
				calls.push(query);
				return [MEMORY_HIT];
			},
		}),
	);
	await runTool(toolNamed(tools, "recall"), { query: "茶" });
	assert.equal(calls[0]?.requireKeyword, true, "默认应当开闸门");

	process.env.MEMORY_RECALL_KEYWORD_GATE = "false";
	try {
		await runTool(toolNamed(tools, "recall"), { query: "茶" });
		assert.equal(calls[1]?.requireKeyword, false, "关掉开关应回到旧行为");
	} finally {
		delete process.env.MEMORY_RECALL_KEYWORD_GATE;
	}
});

test("web_search：命中包 ok + 结构化 hits（2026-11-25 起不再重复 message）", async () => {
	const tools = createTools(deps({ recall: () => [] }));
	const hit = await runTool(toolNamed(tools, "web_search"), { query: "茶" });
	assert.equal(hit.ok, true);
	assert.equal(hit.data.count, 1);
	assert.deepEqual(hit.data.hits, [{ title: "标题", url: "https://example.com/a", summary: "摘要" }]);
	assert.equal("message" in hit.data, false);

	const empty = await runTool(toolNamed(tools, "web_search"), { query: "空的" });
	assert.deepEqual(empty, { ok: true, data: { count: 0, message: "没有找到相关结果。" } });
});

test("web_search：上游错误走 err，code 用适配层的稳定枚举", async () => {
	const base = deps({ recall: () => [] });
	const tools = createTools({
		...base,
		search: {
			searchConfigured: () => false,
			searchKeyEnv: () => "DEEPSEEK_SEARCH_API_KEY" as const,
			webSearch: async () => ({
				ok: false as const,
				error: "search_not_configured" as const,
				message: "搜索还没配置：去 设置 → 服务页 填 DEEPSEEK_SEARCH_API_KEY（可在 .env 直接写）。",
				attempts: [],
			}),
		},
	});
	const out = await runTool(toolNamed(tools, "web_search"), { query: "茶" });
	assert.equal(out.ok, false);
	assert.equal(out.error?.code, "search_not_configured");
	assert.match(out.error?.message ?? "", /^搜索还没配置：/);
	assert.ok(out.error?.hint, "没配搜索要告诉模型下一步");
});

/**
 * 写类工具契约迁移（2026-11-10 批 25 §一）：`propose_project` / `partner_skill_write`。
 * 与 delegate 同口径——成功包 `ok`，业务分支留在 `data`，真失败才走 `err`。
 */
test("propose_project：成功保留结构化字段，needs_project 是业务分支不是错误", async () => {
	const base = deps({ recall: () => [] });
	const tools = createTools({
		...base,
		delegate: true,
		projects: {
			proposeProject: (name: string, path: string) => ({
				id: "proposal-9",
				name,
				relativePath: path,
			}),
		},
	} as never);
	const out = await runTool(toolNamed(tools, "propose_project"), { name: "新项目", path: "new" });
	assert.deepEqual(out, {
		ok: true,
		data: {
			message:
				"已提交待确认：用户在项目设置里确认后才会创建目录并登记。" +
				"确认之前不要派工到它，也不要自己建这个目录。",
			proposalId: "proposal-9",
			name: "新项目",
			path: "new",
		},
	});

	// 没有登记表：旧代码用 ok:false + error:needs_project 表达；现在外层 ok，
	// 字段名与文案原样留在 data（模型照样能据此先去建项目）。
	const noProjects = createTools({ ...base, delegate: true } as never);
	const branch = await runTool(toolNamed(noProjects, "propose_project"), { name: "x", path: "y" });
	assert.deepEqual(branch, {
		ok: true,
		data: { message: "项目登记表不可用", error: "needs_project" },
	});
});

test("partner_skill_write：成功是 ok + data.message；越权/非法 slug 走 err", async () => {
	const { partnersStore } = await import("@lifediary/agent/partner-rows.ts");
	const store = partnersStore();
	// 工具按会话反查执事：把会话 7 挂到一位临时执事上（库在 tmp，不碰 .env）。
	const partner = store.create("写技能的执事");
	store.linkSession({
		partnerId: partner.id,
		role: "canonical",
		routeKey: "canonical",
		sessionId: 7,
	});
	const tools = createTools(deps({ recall: () => [] }));
	const written = await runTool(toolNamed(tools, "partner_skill_write"), {
		slug: "daily-brief",
		content: "# 日报\n按顺序做。",
	});
	assert.deepEqual(written, {
		ok: true,
		data: { message: "技能 daily-brief 已写入执事技能库，下一轮进索引。" },
	});

	const badSlug = await runTool(toolNamed(tools, "partner_skill_write"), {
		slug: "日报",
		content: "# 日报",
	});
	assert.equal(badSlug.ok, false);
	assert.equal(badSlug.error?.code, "invalid_slug");
	assert.equal(badSlug.error?.message, "slug 只能是小写字母/数字/短横线，1-64 字符。");

	const noSummary = await runTool(toolNamed(tools, "partner_skill_write"), {
		slug: "empty",
		content: "   ",
	});
	assert.equal(noSummary.ok, false);
	assert.equal(noSummary.error?.code, "empty_summary");
	assert.equal(noSummary.error?.message, "技能手册第一行是索引摘要，不能为空。");
});

test("skill：取到手册包 ok，手册正文就在 message 里（内容逐字不变）", async () => {
	const tools = createTools(deps({ recall: () => [] }));
	const okOut = await runTool(toolNamed(tools, "skill"), { name: "daily-brief" });
	assert.equal(okOut.ok, true);
	assert.equal(okOut.data.name, "daily-brief");
	assert.equal(okOut.data.message, "# 日报\n按顺序做。");

	const miss = await runTool(toolNamed(tools, "skill"), { name: "没有这个" });
	assert.equal(miss.ok, false);
	assert.equal(miss.error?.code, "skill_not_found");
	// 2026-11-26：失败就只回失败——不再列可用技能，也不带下一步提示。
	assert.equal(miss.error?.message, "没有叫「没有这个」的技能。");
	assert.equal(miss.error?.hint, undefined);
});

/**
 * delegate 契约迁移（2026-11-10 批 23b 五§八#1）：只包外层，不碰文案与业务分支。
 *
 * 回执用替身：真实 `DelegationReceipts` 会落 sqlite，这里只验证工具返回形状；
 * 回执自身的行为在 `delegation-receipts.test.ts`。
 */
const stubReceipts = {
	begin: () => ({ kind: "begun" }),
	accept: () => undefined,
	markFailed: () => undefined,
	recordResume: () => undefined,
	isCanceled: () => false,
	lookupByTicket: () => undefined,
} as never;

function delegateDeps(run: unknown, projects: unknown = null) {
	return {
		memory: null,
		scopeOf: () => GLOBAL_SCOPE,
		projects,
		receipts: stubReceipts,
		delegateRun: run,
	} as never;
}

test("delegate：成功外层是 ok，message 带执行器与消息 id，ticketId 在 data", async () => {
	const previous = process.env.DELEGATION_PROJECT_REQUIRED;
	const previousFollow = process.env.EXECUTOR_NATIVE_FOLLOW_DEFAULT;
	const previousEmployee = process.env.CHANCELLOR_EMPLOYEE;
	process.env.DELEGATION_PROJECT_REQUIRED = "false";
	// 2026-11-19 模型分工：测试不依赖宿主机已连接的模型；回到旧的 env 缺省形态。
	process.env.EXECUTOR_NATIVE_FOLLOW_DEFAULT = "false";
	// 2026-11-22 宿主默认执行器已切 pool；2026-11-23 native 退役后本机只剩 pool。
	// 这条测试钉的是"message 带执行器名"，显式选 pool 才稳定。
	process.env.CHANCELLOR_EMPLOYEE = "pool";
	try {
		const tools = createTools(
			delegateDeps(async (_request: unknown, options: { onEvent?: (event: unknown) => void }) => {
				options.onEvent?.({ type: "ticket", ticketId: "T-9", message: "已受理" });
				return { ticketId: "T-9", status: "done", line: "完成", tasks: [] };
			}),
		);
		const out = await runTool(toolNamed(tools, "delegate"), { requirement: "写一个文件" });
		assert.equal(out.ok, true);
		// 2026-12-08 双向消息 P1：消息语气，但第一句仍是「派活成功」。
		assert.match(
			String(out.data.message),
			/^派活成功：已发给「进程外运行时」：任务单 T-9（消息 [0-9a-f-]{36}，已送达）。它在后台执行/,
		);
		assert.equal(typeof out.data.messageId, "string", "工具结果带 messageId");
		assert.equal(out.data.ticketId, "T-9");
	} finally {
		if (previous === undefined) delete process.env.DELEGATION_PROJECT_REQUIRED;
		else process.env.DELEGATION_PROJECT_REQUIRED = previous;
		if (previousFollow === undefined) delete process.env.EXECUTOR_NATIVE_FOLLOW_DEFAULT;
		else process.env.EXECUTOR_NATIVE_FOLLOW_DEFAULT = previousFollow;
		if (previousEmployee === undefined) delete process.env.CHANCELLOR_EMPLOYEE;
		else process.env.CHANCELLOR_EMPLOYEE = previousEmployee;
	}
});

test("delegate：body 与 requirement 至少给一个；空则 missing_body", async () => {
	const previous = process.env.DELEGATION_PROJECT_REQUIRED;
	process.env.DELEGATION_PROJECT_REQUIRED = "false";
	try {
		const tools = createTools(
			delegateDeps(async () => {
				throw new Error("不该跑到执行");
			}),
		);
		const out = await runTool(toolNamed(tools, "delegate"), {});
		assert.equal(out.ok, false, "没有正文是失败，不建单");
		assert.equal(out.error?.code, "missing_body");
		assert.match(out.error?.message ?? "", /派活失败/);
	} finally {
		if (previous === undefined) delete process.env.DELEGATION_PROJECT_REQUIRED;
		else process.env.DELEGATION_PROJECT_REQUIRED = previous;
	}
});

test("delegate：只给 body 也能派（body 优先于旧 requirement）", async () => {
	const previous = process.env.DELEGATION_PROJECT_REQUIRED;
	const previousEmployee = process.env.CHANCELLOR_EMPLOYEE;
	process.env.DELEGATION_PROJECT_REQUIRED = "false";
	process.env.CHANCELLOR_EMPLOYEE = "pool";
	try {
		let seen: { requirement?: string } | undefined;
		const tools = createTools(
			delegateDeps(async (request: { requirement?: string }, options: { onEvent?: (event: unknown) => void }) => {
				seen = request;
				options.onEvent?.({ type: "ticket", ticketId: "T-BODY", message: "已受理" });
				return { ticketId: "T-BODY", status: "done", line: "完成", tasks: [] };
			}),
		);
		const out = await runTool(toolNamed(tools, "delegate"), { body: "只给正文的活" });
		assert.equal(out.ok, true);
		assert.equal(seen?.requirement, "只给正文的活", "body 升格成执行要求");
	} finally {
		if (previous === undefined) delete process.env.DELEGATION_PROJECT_REQUIRED;
		else process.env.DELEGATION_PROJECT_REQUIRED = previous;
		if (previousEmployee === undefined) delete process.env.CHANCELLOR_EMPLOYEE;
		else process.env.CHANCELLOR_EMPLOYEE = previousEmployee;
	}
});

test("delegate：needs_project 仍在 data（不是 error），候选清单不丢", async () => {
	const previous = process.env.DELEGATION_PROJECT_REQUIRED;
	process.env.DELEGATION_PROJECT_REQUIRED = "true";
	try {
		let called = 0;
		const tools = createTools(
			delegateDeps(async () => {
				called += 1;
				throw new Error("不该跑到执行");
			}),
		);
		const out = await runTool(toolNamed(tools, "delegate"), { requirement: "写一个文件" });
		assert.equal(out.ok, true, "needs_project 是业务分支，不是工具调用失败");
		assert.equal(out.data.error, "needs_project");
		assert.deepEqual(out.data.projects, []);
		assert.match(out.data.message, /项目/);
		assert.equal(called, 0, "没有项目不能起 worker");
	} finally {
		if (previous === undefined) delete process.env.DELEGATION_PROJECT_REQUIRED;
		else process.env.DELEGATION_PROJECT_REQUIRED = previous;
	}
});

test("delegate：没派成（needs_project）在工具层标 isError，聊天不再画成成功", async () => {
	const previous = process.env.DELEGATION_PROJECT_REQUIRED;
	process.env.DELEGATION_PROJECT_REQUIRED = "true";
	try {
		const tools = createTools(
			delegateDeps(async () => {
				throw new Error("不该跑到执行");
			}),
		);
		const result = (await toolNamed(tools, "delegate").execute(
			{ requirement: "写一个文件" } as never,
			{ conversationId: 7 } as never,
			{} as never,
		)) as { isError?: boolean };
		// JSON 仍是业务分支形状（供模型拿 projects），但工具层必须标失败：
		// 聊天灰块 / 同类失败连击都读这个字段（2026-11-25 用户口径）。
		assert.equal(result.isError, true);
	} finally {
		if (previous === undefined) delete process.env.DELEGATION_PROJECT_REQUIRED;
		else process.env.DELEGATION_PROJECT_REQUIRED = previous;
	}
});

// ── 批次三（2026-11-13 工具层结果契约化）：最后 4 个工具迁 ToolResult ──

/** 同 runTool，但允许自定义 api（set_reminder 要 commit / now）。 */
async function runToolWithApi(
	tool: Tools[number],
	args: Record<string, unknown>,
	api: Record<string, unknown>,
) {
	const result = (await tool.execute(args as never, api as never, {} as never)) as {
		output?: Array<{ type: string; text?: string }>;
	};
	const text = (result.output ?? [])
		.map((item) => (item.type === "text" ? item.text ?? "" : ""))
		.join("");
	return JSON.parse(text) as { ok: boolean; data?: any; error?: { code: string; message: string; hint?: string } };
}

const REMEMBER_ENGINE = {
	remember: (input: { content: string }) => ({ content: input.content, createdAt: "2026-01-02T03:04:05.000Z" }),
	recall: () => [MEMORY_HIT],
} as never;

test("remember：成功包成 ok + message，文案与迁移前逐字一致", async () => {
	const tools = createTools(deps(REMEMBER_ENGINE));
	const out = await runToolWithApi(toolNamed(tools, "remember"), { content: "喜欢乌龙茶" }, { conversationId: 7 });
	assert.equal(out.ok, true);
	assert.equal(out.data.message, "已记住：喜欢乌龙茶");
});

test("remember：不可挂项目走 err + hint，code 是稳定枚举", async () => {
	const tools = createTools(deps(REMEMBER_ENGINE));
	const out = await runToolWithApi(
		toolNamed(tools, "remember"),
		{ content: "构建口径", scope: "project" },
		{ conversationId: 7 },
	);
	assert.equal(out.ok, false);
	assert.equal(out.error?.code, "no_project_scope");
	assert.ok(out.error?.hint?.includes("普通记忆"), "hint 指下一步");
});

test("set_reminder：成功包成 ok + message；非法参数走 err 带 hint，不再抛栈", async () => {
	const tools = createTools(deps({}));
	const commits: unknown[] = [];
	const api = { conversationId: 7, now: () => 1_800_000_000_000, commit: async (change: unknown) => { commits.push(change); } };
	const okOut = await runToolWithApi(
		toolNamed(tools, "set_reminder"),
		{ text: "喝茶", at: "2030-01-01T08:00:00+08:00" },
		api,
	);
	assert.equal(okOut.ok, true);
	assert.match(okOut.data.message, /提醒你：喝茶/);
	assert.equal(commits.length, 1, "成功路径照旧建 durable 任务");

	const badAt = await runToolWithApi(
		toolNamed(tools, "set_reminder"),
		{ text: "喝茶", at: "明早八点" },
		api,
	);
	assert.equal(badAt.ok, false);
	assert.equal(badAt.error?.code, "bad_at");
	assert.ok(badAt.error?.hint?.includes("ISO 8601"));

	const past = await runToolWithApi(
		toolNamed(tools, "set_reminder"),
		{ text: "喝茶", at: "2001-01-01T08:00:00+08:00" },
		api,
	);
	assert.equal(past.ok, false);
	assert.equal(past.error?.code, "time_in_past");
});

test("send_to_agent：校验失败走 err 稳定枚举", async () => {
	const base = deps({}) as unknown as Record<string, unknown>;
	const tools = createTools({
		...base,
		relay: { deliver: async () => ({ ok: true as const, busy: false }) },
	} as never);
	const relayTool = toolNamed(tools, "send_to_agent");
	const empty = await runToolWithApi(relayTool, { target: "小账", message: "  " }, { conversationId: 7 });
	assert.equal(empty.ok, false);
	assert.equal(empty.error?.code, "empty_message");

	// 测试环境执事库状态不定（无链接 → not_agent；有链接但没这个执事 → target_not_found）：
	// 两条都应是 ok:false 的稳定枚举，送达本身在探针里验。
	const refused = await runToolWithApi(
		relayTool,
		{ target: "小账", message: "查好了" },
		{ conversationId: 7, snapshot: async () => undefined },
	);
	assert.equal(refused.ok, false);
	assert.ok(
		refused.error?.code === "not_agent" || refused.error?.code === "target_not_found",
		`实际 ${refused.error?.code}`,
	);
});
