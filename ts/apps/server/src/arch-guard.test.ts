import assert from "node:assert/strict";
import { test } from "node:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { MemoryScope } from "@lifediary/memory";
import { WRITE_TOOLS } from "@lifediary/tools";
import type { SkillStore } from "@lifediary/skills";
// 只取类型：`import type` 会被擦除，不会在设 env 之前触发模块图加载。
import type { CompactionArchiveStore } from "@lifediary/agent/compaction-archive.ts";
// 只取类型：`import type` 会被擦除，不会在设 env 之前触发 tools.ts 的模块图加载。
import type { ToolDeps } from "./tools.ts";

/**
 * 架构守卫：把 AGENTS.md 的硬约束从「人肉审查」变成测试断言。
 *
 * 2026-11-04 核对：提醒工具的注册名是 `set_reminder`（tools.ts 里变量叫 remind、
 * 但 name 字段是 set_reminder）。任务书写的 `remind` 是变量名不是工具名 —— 以代码为准。
 * `readOnlyBlockReason` 实际定义在 agent/policy.ts，不在 approval-policy.ts，下面按真实位置加载。
 */

// ── 路径 ────────────────────────────────────────────────
const HERE = dirname(fileURLToPath(import.meta.url)); // ts/apps/server/src
const TS_ROOT = resolve(HERE, "../../../"); // ts/
const SHARED_INDEX = join(TS_ROOT, "packages/shared/src/index.ts");
const MEMORY_ROOT = join(TS_ROOT, "packages/memory");
const MEMORY_SRC = join(MEMORY_ROOT, "src");

// ── 闸门清单 ────────────────────────────────────────────
/** 读 / 记忆类：注册了但不需要进闸门（不写文件、不起进程、不派活）。 */
const READ_TOOLS = new Set([
	"remember",
	"recall",
	"set_reminder",
	"skill",
	"read",
	// 2026-11-08 扫尾批 8d：执事间递话只往对方会话提交一条输入，不写盘、不起进程；
	// 它的边界不在只读闸门，而在 lifecycle 的通道闸（执事会话 / 非自主轮 / hop=1）。
	"send_to_agent",
	// 2026-11-09 保证实现纵深 §3.3：ask_user 不写盘、不起进程；它本来就必然等一个人答复，
	// 再套审批是套娃，所以只登记进这张"不需要进闸门"的名单，不进 WRITE_TOOLS / 高危清单。
	"ask_user",
	// 2026-11-10 批 13 §三：中途播报只发一个 notice 帧，不写盘、不起进程；
	// 它的边界是 beforeTool 的"只在执事轮 / 任务专线"范围闸，不在只读闸门。
	"report_progress",
	// 2026-11-21：两个默认在架的非写工具——respond_escalation 只经 steer 通道投一条答复 /
	// 挂 ask_user 卡，tool_search 只查本地工具索引；都不写盘、不起进程、不派活。
	// 闸门完整性断言要求「注册全集 ⊆ WRITE_TOOLS ∪ READ_TOOLS」，故按语义登记在这里。
	"respond_escalation",
	// 2026-12-01 查询类直注册工具（批次 1）：只读盘点会话 / 项目 / 任务 / 提醒 / 记忆，
	// 不写盘、不起进程、不派活；同样登记在"不需要进闸门"的名单里。
	"session_list",
	"session_read",
	"project_list",
	"task_list",
	"task_get",
	"reminder_list",
	"memory_list",
	"memory_get",
	"context_usage",
	"usage_summary",
	"bgjob_list",
	"bgjob_log",
	// 2026-12-05 P1：压缩摘要检索只读本会话归档，不写盘、不起进程、不派活。
	"history_recall",
	"ls",
	"glob",
	"grep",
	"persona_read",
	"context_compact",
	"session_update",
	"reminder_update",
	"reminder_delete",
	"reminder_run_now",
	"project_update",
	"tool_search",
	// 2026-12-05 执行器与 MCP 管理：executor_scan / mcp_list 只解析路径 / 读掩码配置，
	// 不写盘、不起进程、不派活；5 个写工具进 WRITE_TOOLS（能力声明 destructive）。
	"executor_scan",
	"mcp_list",
]);
/** 内核五件：pi-durable 的 CodingTools（read/write/edit/bash/powershell）。 */
const KERNEL_TOOLS = new Set(["read", "write", "edit", "bash", "powershell"]);
/** 已知写类：WRITE_TOOLS 至少得有这六个，防误删。 */
const KNOWN_WRITE_TOOLS = [
	"write",
	"edit",
	"bash",
	"powershell",
	"delegate",
	"propose_project",
];

// ── createTools 的最小合法 deps ─────────────────────────
const GLOBAL_SCOPE: MemoryScope = { type: "global" };
const MOCK_SKILLS: SkillStore = {
	names: () => [],
	manual: () => undefined,
	indexFor: () => undefined,
};
function makeDeps(over: Partial<ToolDeps> = {}): ToolDeps {
	// scopeOf 只在工具「执行」时才被调到，构造期用不到；给个合法值只为过类型检查。
	return { memory: null, scopeOf: () => GLOBAL_SCOPE, ...over };
}

// ── 文件扫描 / import 抽取 ──────────────────────────────
function specifiersOf(source: string): string[] {
	const found = new Set<string>();
	const patterns = [
		/\bfrom\s+["']([^"']+)["']/g,
		/\bimport\s+["']([^"']+)["']/g,
		/\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
	];
	for (const re of patterns) {
		let m: RegExpExecArray | null;
		while ((m = re.exec(source)) !== null) found.add(m[1]);
	}
	return [...found];
}

function tsFiles(dir: string): string[] {
	const out: string[] = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const full = join(dir, entry.name);
		if (entry.isDirectory()) out.push(...tsFiles(full));
		else if (entry.isFile() && entry.name.endsWith(".ts")) out.push(full);
	}
	return out;
}

/** target 是否逃出了 root（用于识别 ../../apps/... 这类反向依赖）。 */
function escapes(root: string, target: string): boolean {
	const rel = relative(root, target);
	return rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel);
}

/** 扫源码时跳过的目录：.data 里是运行时 worktree 副本，不是本仓源码。 */
const SKIP_DIRS = new Set([".data", "node_modules", "web", ".git"]);

function sourceFiles(dir: string, exts: string[] = [".ts"]): string[] {
	const out: string[] = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const full = join(dir, entry.name);
		if (entry.isDirectory()) {
			if (SKIP_DIRS.has(entry.name)) continue;
			out.push(...sourceFiles(full, exts));
		} else if (entry.isFile() && exts.some((x) => entry.name.endsWith(x))) out.push(full);
	}
	return out;
}

/** 逐行抽 import 说明符并带行号：违规信息要能定位到 file:line。 */
function specifierLines(source: string): { spec: string; line: number }[] {
	const out: { spec: string; line: number }[] = [];
	const patterns = [
		/\bfrom\s+["']([^"']+)["']/g,
		/\bimport\s+["']([^"']+)["']/g,
		/\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
	];
	source.split("\n").forEach((text, i) => {
		for (const re of patterns) {
			re.lastIndex = 0;
			let m: RegExpExecArray | null;
			while ((m = re.exec(text)) !== null) out.push({ spec: m[1], line: i + 1 });
		}
	});
	return out;
}

/**
 * 逐条抽 import 语句（含跨行），并标出是否 `import type`。
 * 跨行 import 的 `from` 行看不出类型，必须按整条语句判。
 */
function importStatements(source: string): { spec: string; line: number; typeOnly: boolean }[] {
	const out: { spec: string; line: number; typeOnly: boolean }[] = [];
	const lineOf = (i: number): number => source.slice(0, i).split("\n").length;
	const fromRe = /\bimport\s+(type\s+)?(?:[\s\S]*?\bfrom\s*)?["']([^"']+)["']/g;
	let m: RegExpExecArray | null;
	while ((m = fromRe.exec(source)) !== null) {
		out.push({ spec: m[2], line: lineOf(m.index), typeOnly: Boolean(m[1]) });
	}
	const dynamicRe = /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g;
	while ((m = dynamicRe.exec(source)) !== null) {
		out.push({ spec: m[1], line: lineOf(m.index), typeOnly: false });
	}
	return out;
}

// ── readOnlyBlockReason 的加载 ──────────────────────────
// 它实际在 agent.ts，模块加载即读 policy、建 memoryEngine。先把 env 设好再动态 import：
//  - MEMORY_ENABLED=false：不建记忆库，避免单测写盘（红线：不碰 .data/）
//  - AGENT_TOOL_POLICY=read-only：走 env 初值策略，不写 policy.json（delegate-gate-probe.ts 同款）
//  - AGENT_BLOCKED_TOOLS：放一个哨兵名，用来断言 blocked 分支的优先级
//  - AGENT_POLICY_PATH 指向不存在的文件：loadPolicy 回落 env，不受残留 policy.json 影响
process.env.MEMORY_ENABLED = "false";
process.env.AGENT_TOOL_POLICY = "read-only";
process.env.AGENT_POLICY_PATH = fileURLToPath(
	new URL("./.arch-guard-no-policy.json", import.meta.url),
);
process.env.AGENT_BLOCKED_TOOLS = "ghost_blocked";
process.env.LLM_PROVIDER = "faux";
// 2026-12-12 delegate_batch：注册全集要覆盖它；显式开，避免开发机 env 关掉导致
// 「WRITE_TOOLS 里有却没注册」的假红。
process.env.DELEGATE_BATCH = "true";
// 2026-11-25：按需池默认空 → tool_search 不注册；本测试的"注册全集"要覆盖它，
// 用临时 tool-pool.json 显式开启一个按需工具（不碰真实 .data/）。
const poolRoot = mkdtempSync(join(tmpdir(), "lifediary-arch-guard-"));
const poolPath = join(poolRoot, "tool-pool.json");
writeFileSync(poolPath, JSON.stringify({ deferred: ["routine_manage"] }), "utf8");
process.env.AGENT_TOOL_POOL_PATH = poolPath;
test.after(() => rmSync(poolRoot, { recursive: true, force: true }));
// tools.ts 的静态模块图经 task-conversation → … → agent.ts 可达 agent/policy.ts；
// 静态 import 会在上面设 env 之前就把 policy 读成 full（2026-11-20 变更记录已登记）。
// 这里改成设完 env 再动态加载，只读闸门断言才真的验的是 read-only。
const { createTools } = await import("./tools.ts");
const agentModule = import("@lifediary/agent/agent/policy.ts");

// ===== 1.1 闸门完整性 =====

test("闸门完整性：基础三件是纯读，都不在 WRITE_TOOLS 里", () => {
	const base = createTools(makeDeps({ delegate: false }));
	const names = base.map((t) => t.name);
	for (const name of ["remember", "recall", "set_reminder"]) {
		assert.ok(names.includes(name), `createTools 少了基础工具 ${name}`);
		assert.ok(!WRITE_TOOLS.has(name), `${name} 不该在 WRITE_TOOLS 里`);
	}
});

test("闸门完整性：实际注册全集 = WRITE_TOOLS ∪ READ_TOOLS", () => {
	const full = createTools(
		makeDeps({
			delegate: true,
			skills: MOCK_SKILLS,
			partners: true,
			// 执事间递话（2026-11-08 扫尾批 8d）：装配层显式传 relay 才注册；
			// 这里给个不落盘的桩，只为让"注册全集"把 send_to_agent 也覆盖进来。
			relay: { deliver: async () => ({ ok: false, error: "stub" }) },
			// 自建巡逻（2026-11-08 刀二 E4）：装配层显式传 routineSelfService 才注册；
			// 只验工具全集，排链桩不落盘。
			routineSelfService: true,
			scheduleRoutine: async () => undefined,
			// 执事自开新线（2026-11-30）：条件注册，桩只为让"注册全集"把它覆盖进来。
			partnerSelfSession: async () => ({ conversationId: "partner-x-side-stub" }),
			// 中途播报（2026-11-10 批 13）：条件注册，显式开才上架。
			progressReport: true,
			// 压缩摘要检索（2026-12-05 P1）：条件注册，store 注入才上架；只验全集，桩不会被执行。
			compactionArchive: {} as unknown as CompactionArchiveStore,
		}),
	);
	const registered = new Set(full.map((t) => t.name));
	for (const name of KERNEL_TOOLS) registered.add(name);
	const covered = new Set<string>([...WRITE_TOOLS, ...READ_TOOLS]);

	// 注册了却没被闸门/白名单覆盖 —— 这就是「加了新工具没进闸门」，直接红。
	const uncovered = [...registered].filter((n) => !covered.has(n)).sort();
	// 闸门/白名单里有却没实际注册 —— 误删工具或加了多余条目，也红。
	const extra = [...covered].filter((n) => !registered.has(n)).sort();
	assert.deepEqual(
		uncovered,
		[],
		`这些工具注册了却没被闸门/白名单覆盖（新工具要进闸门）：${uncovered.join(", ")}`,
	);
	assert.deepEqual(
		extra,
		[],
		`WRITE_TOOLS/READ_TOOLS 里有没实际注册的名字：${extra.join(", ")}`,
	);
});

test("闸门完整性：WRITE_TOOLS 至少含六个已知写类工具", () => {
	for (const name of KNOWN_WRITE_TOOLS) {
		assert.ok(WRITE_TOOLS.has(name), `WRITE_TOOLS 少了 ${name}`);
	}
});

// ===== 1.2 依赖方向 =====

test("依赖方向：shared 契约单文件不许有相对 / @lifediary 导入", () => {
	const specs = specifiersOf(readFileSync(SHARED_INDEX, "utf8"));
	assert.ok(specs.length > 0, "没抽到 import，正则可能失效");
	for (const spec of specs) {
		assert.ok(
			!spec.startsWith(".") && !spec.startsWith("/"),
			`shared 不许有相对导入：${spec}`,
		);
		assert.ok(
			!spec.startsWith("@lifediary/"),
			`shared 不许依赖 @lifediary/*：${spec}`,
		);
	}
	assert.deepEqual(
		[...new Set(specs)].sort(),
		["zod"],
		"shared 当前只应依赖 zod（新增外部依赖需过 review）",
	);
});

test("依赖方向：memory 包不许反向依赖 server / 逃出包", () => {
	const files = tsFiles(MEMORY_SRC);
	assert.ok(files.length > 0, "没扫到 memory/src 的 .ts 文件");
	const bad: string[] = [];
	for (const file of files) {
		for (const spec of specifiersOf(readFileSync(file, "utf8"))) {
			const where = relative(TS_ROOT, file);
			if (spec.includes("@lifediary/server") || spec.includes("apps/server")) {
				bad.push(`${where} -> ${spec}`);
			} else if (spec.startsWith(".") && escapes(MEMORY_ROOT, resolve(dirname(file), spec))) {
				bad.push(`${where} -> ${spec}（逃出包）`);
			}
		}
	}
	assert.deepEqual(bad, [], `发现反向 / 逃包导入：\n${bad.join("\n")}`);
});

// ===== 1.2b 包边界 =====

const SERVER_ROOT = resolve(HERE, "..");
const PACKAGES_ROOT = join(TS_ROOT, "packages");

test("边界：apps/server 不许用 .. 相对路径穿透到 packages/", () => {
	const bad: string[] = [];
	for (const file of sourceFiles(SERVER_ROOT, [".ts", ".mjs"])) {
		for (const { spec, line } of specifierLines(readFileSync(file, "utf8"))) {
			if (/^(\.\.\/)+packages\//.test(spec)) {
				bad.push(`${relative(TS_ROOT, file)}:${line} -> ${spec}`);
			}
		}
	}
	assert.deepEqual(
		bad,
		[],
		`apps/server 还有穿透到 packages/ 的相对导入（应改包名导入）：\n${bad.join("\n")}`,
	);
});

test("边界：packages/* 不许反向依赖 apps/", () => {
	const bad: string[] = [];
	for (const file of sourceFiles(PACKAGES_ROOT)) {
		const name = relative(PACKAGES_ROOT, file).split(sep)[0];
		for (const { spec, line } of specifierLines(readFileSync(file, "utf8"))) {
			const where = `${relative(TS_ROOT, file)}:${line}`;
			if (spec.startsWith("@lifediary/server") || /(^|\/)apps\//.test(spec)) {
				bad.push(`${where} -> ${spec}`);
			} else if (spec.startsWith(".") && escapes(join(PACKAGES_ROOT, name), resolve(dirname(file), spec))) {
				bad.push(`${where} -> ${spec}（逃出包）`);
			}
		}
	}
	assert.deepEqual(bad, [], `packages/* 有反向 / 逃包导入：\n${bad.join("\n")}`);
});

/** 各包允许依赖的工作区包（每搬出一个包加一行；后续批次只加白名单，不改断言）。 */
const WORKSPACE_DEP_ALLOWLIST: Record<string, readonly string[]> = {
	agent: [
		"@lifediary/chancellor",
		// 2026-12-12 工人扩展搬进 agent 包：工具步骤构造 + 任务工具白名单 / 路径判据。
		"@lifediary/chancellor/employee/steps",
		"@lifediary/chancellor/manager/registry",
		"@lifediary/chancellor/store",
		"@lifediary/chancellor/types",
		"@lifediary/chancellor/work-task-profile",
		"@lifediary/core",
		"@lifediary/llm",
		"@lifediary/memory",
		"@lifediary/shared",
		"@lifediary/skills",
		"@lifediary/tools",
	],
	tools: ["@lifediary/core", "@lifediary/shared"],
	llm: [
		"@lifediary/chancellor",
		"@lifediary/chancellor/dispatch",
		"@lifediary/chancellor/types",
		"@lifediary/core",
		"@lifediary/shared",
	],
	memory: ["@lifediary/core"],
	skills: ["@lifediary/core", "@lifediary/memory", "@lifediary/shared"],
};

test("边界：工作区包只许依赖白名单内的包", () => {
	const bad: string[] = [];
	for (const [pkg, allowed] of Object.entries(WORKSPACE_DEP_ALLOWLIST)) {
		for (const file of sourceFiles(join(PACKAGES_ROOT, pkg))) {
			for (const { spec, line } of specifierLines(readFileSync(file, "utf8"))) {
				if (!spec.startsWith("@lifediary/")) continue;
				if (allowed.some((base) => spec === base || spec.startsWith(`${base}/`))) continue;
				bad.push(`${relative(TS_ROOT, file)}:${line} -> ${spec}`);
			}
		}
	}
	assert.deepEqual(bad, [], `包依赖超出自名单：\n${bad.join("\n")}`);
});

// 2026-12-20：@lifediary/core 改为显式子路径入口，不再暴露整桶 index。
test("边界：core 只暴露子路径入口，不得恢复整桶 index", () => {
	const coreRoot = join(PACKAGES_ROOT, "core");
	const pkg = JSON.parse(readFileSync(join(coreRoot, "package.json"), "utf8")) as { exports?: Record<string, string> };
	assert.equal(pkg.exports?.["."], undefined, "core 不得暴露整桶 '.' 入口");
	assert.equal(existsSync(join(coreRoot, "src", "index.ts")), false, "core/src/index.ts 整桶文件不得重新出现");
	const bad: string[] = [];
	const files = [
		...sourceFiles(PACKAGES_ROOT, [".ts", ".mjs"]),
		...sourceFiles(SERVER_ROOT, [".ts", ".mjs"]),
	];
	for (const file of files) {
		for (const { spec, line } of specifierLines(readFileSync(file, "utf8"))) {
			if (spec === "@lifediary/core" || spec === "@lifediary/core/") {
				bad.push(`${relative(TS_ROOT, file)}:${line} -> ${spec}`);
			}
		}
	}
	assert.deepEqual(bad, [], `@lifediary/core 根入口已删除，应改子路径：\n${bad.join("\n")}`);
});

// B5a（2026-12-05）：三个纯再导出桶已删除，引用方直连真实模块；不得回头再长出桶。
test("边界：agent.ts / partners.ts / delegation.ts 三个桶不得重新出现", () => {
	const buckets = ["agent.ts", "partners.ts", "delegation.ts"].map((name) =>
		join(SERVER_ROOT, "src", name),
	);
	const bad: string[] = [];
	for (const file of buckets) {
		if (existsSync(file)) bad.push(`${relative(TS_ROOT, file)}（文件重新出现）`);
	}
	for (const file of sourceFiles(SERVER_ROOT, [".ts", ".mjs"])) {
		for (const { spec, line } of specifierLines(readFileSync(file, "utf8"))) {
			if (!spec.startsWith(".")) continue;
			if (buckets.includes(resolve(dirname(file), spec))) {
				bad.push(`${relative(TS_ROOT, file)}:${line} -> ${spec}`);
			}
		}
	}
	assert.deepEqual(bad, [], `桶文件 / 桶导入不得重新出现：\n${bad.join("\n")}`);
});

// B7（2026-12-06）：agent 域对 delegation 域的依赖已倒置。实现只能走两个中立出口：
//   - delegation-vocab.ts（纯常量 / 纯类型 / 纯函数）
//   - agent-delegation-port.ts（有行为 / 状态的依赖，装配层注入）
// `import type` 编译期擦除，不构成运行期反向依赖，放行。
test("边界：agent 域不得直接 import delegation 域实现（B7）", () => {
	// agent 域的根目录文件（其余都在 src/agent/ 下）；这是域定义，不是"被禁文件清单"。
	const AGENT_DOMAIN_ROOT = [
		"autonomy-state",
		"autonomy-risk",
		"goal-mode",
		"goal-settlement",
		"unattended",
		"constraint-ledger",
		"loop-guard",
		"chat-context",
		"chat-events",
		"compaction-settings",
		"context-defaults",
		"ask-user",
		"user-input",
	];
	// 按命名规则判 delegation 域；delegation-vocab.ts 是允许的中立词汇层。
	const DELEGATION_MODULE =
		/^(?:delegation-(?!vocab\.).+|worker-persona|task-conversation|run-key|executor-config)\.ts$/;

	const files = sourceFiles(join(TS_ROOT, "packages", "agent", "src")).filter(
		(file) => !file.endsWith(".test.ts"),
	);
	// 第 1 步之后 server 侧仍留少量 agent 域文件（第 2 步再搬）；一并扫。
	files.push(
		...sourceFiles(join(SERVER_ROOT, "src", "agent")).filter(
			(file) => !file.endsWith(".test.ts"),
		),
	);
	for (const name of AGENT_DOMAIN_ROOT) {
		const file = join(SERVER_ROOT, "src", `${name}.ts`);
		if (existsSync(file)) files.push(file);
	}

	const bad: string[] = [];
	for (const file of files) {
		for (const { spec, line, typeOnly } of importStatements(readFileSync(file, "utf8"))) {
			if (typeOnly || !spec.startsWith(".")) continue;
			if (!DELEGATION_MODULE.test(basename(resolve(dirname(file), spec)))) continue;
			bad.push(`${relative(TS_ROOT, file)}:${line} -> ${spec}`);
		}
	}
	assert.deepEqual(
		bad,
		[],
		`agent 域不得直接 import delegation 域实现（应走 delegation-vocab.ts 或 agent-delegation-port.ts）：\n${bad.join("\n")}`,
	);
});

// ===== 1.3 只读闸门行为回归 =====

test("只读闸门：WRITE_TOOLS 全量在只读档都被拦，READ_TOOLS 全量放行", async () => {
	const { readOnlyBlockReason } = await agentModule;
	for (const name of WRITE_TOOLS) {
		assert.notEqual(readOnlyBlockReason(name), undefined, `${name} 在只读档应被拦`);
	}
	for (const name of READ_TOOLS) {
		assert.equal(readOnlyBlockReason(name), undefined, `${name} 在只读档应放行`);
	}
});

test("只读闸门：policy.blocked 命中的名字优先返回禁用理由", async () => {
	const { readOnlyBlockReason } = await agentModule;
	// ghost_blocked 是哨兵：既非读类也非写类，只因在 blocked 名单里就被禁，
	// 证明 blocked 分支优先于 read-only / 放行判断。
	assert.match(readOnlyBlockReason("ghost_blocked") ?? "", /已被禁用/);
});
