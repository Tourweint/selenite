/**
 * P3 界面层探针（2026-12-06 测试体系重构）：CDP 截图基线 + 5 条主路径点击断言。
 *
 * 做法：
 *   1. 真起两个隔离服务（faux 模型）：A 跑普通对话 / 设置 / 任务；B 用
 *      LLM_FAUX_TOOL=recall 钉出工具调用，专门验「工作 N 步」灰块。
 *   2. headless Chrome/Edge 走 CDP：不用 --dump-dom 静态快照，点击是真实鼠标事件。
 *   3. 每条路径只判 DOM 存在，截图落临时目录；默认与 fixtures/ui-baseline 比
 *      PNG 尺寸与文件大小（不做像素 diff，见文末 TODO）。
 *
 * 跑法：
 *   pnpm --filter @lifediary/server ui
 *   UI_BASELINE_UPDATE=1 pnpm --filter @lifediary/server ui   # 重新生成基线
 *
 * 隔离：临时目录里放全部 sqlite / json 落点，绝不碰真实 .data；端口动态分配。
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { copyFile, mkdir, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { launchBrowser, readPngInfo, type CdpPage, type ScreenshotInfo } from "./cdp.ts";

const HERE = import.meta.dirname;
const SERVER_DIR = resolve(HERE, "../../..");
const BASELINE_DIR = join(HERE, "fixtures", "ui-baseline");
const TSX_CLI = resolve(SERVER_DIR, "../../node_modules/tsx/dist/cli.mjs");
const UPDATE_BASELINE = process.env.UI_BASELINE_UPDATE === "1";
const SHOT_TIMEOUT = Number(process.env.UI_SHOT_TIMEOUT ?? 30_000);

let failures = 0;
function check(ok: boolean, label: string, detail = ""): void {
	if (ok) console.log(`  ✓ ${label}${detail ? ` — ${detail}` : ""}`);
	else {
		failures += 1;
		console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ""}`);
	}
}

function kb(bytes: number): string {
	return `${(bytes / 1024).toFixed(1)}KB`;
}

/** 从 .env 里只取 AGENT_TOKEN，不打印、不改写其它配置。 */
function resolveToken(): string {
	const explicit = process.env.UI_PROBE_TOKEN?.trim();
	if (explicit) return explicit;
	const fromEnv = process.env.AGENT_TOKEN?.trim();
	if (fromEnv) return fromEnv;
	try {
		const text = readFileSync(join(SERVER_DIR, ".env"), "utf8");
		const match = /^[ \t]*AGENT_TOKEN[ \t]*=[ \t]*(.*)$/m.exec(text);
		if (match) {
			let value = match[1].trim();
			if (
				(value.startsWith('"') && value.endsWith('"')) ||
				(value.startsWith("'") && value.endsWith("'"))
			) {
				value = value.slice(1, -1);
			}
			if (value) return value;
		}
	} catch {
		/* .env 不存在：退回一次性随机令牌 */
	}
	return `ui-probe-${randomBytes(8).toString("hex")}`;
}

async function freePort(): Promise<number> {
	return new Promise((resolvePort, reject) => {
		const server = createServer();
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			const address = server.address();
			const port = typeof address === "object" && address ? address.port : 0;
			server.close(() => (port ? resolvePort(port) : reject(new Error("拿不到空闲端口"))));
		});
	});
}

interface ServerPaths {
	agentDb: string;
	memoryDb: string;
	projectsDb: string;
	chatEventsDb: string;
}

/**
 * 起一个隔离服务。所有可覆盖的落点都写临时目录；.env 仍会被服务自己加载，
 * 但关键项（PORT / LLM_PROVIDER / AGENT_TOKEN / 各 DB 路径）由这里显式覆盖。
 */
function startServer(options: {
	port: number;
	token: string;
	paths: ServerPaths;
	tag: string;
	extraEnv?: NodeJS.ProcessEnv;
}): ChildProcess {
	const baseEnv: NodeJS.ProcessEnv = { ...process.env };
	// 开发机上的 faux 工具钉死必须清掉，否则 A 服务（普通对话）也会永远调工具不收尾。
	delete baseEnv.LLM_FAUX_TOOL;
	delete baseEnv.LLM_FAUX_ARGS;
	const { port, token, paths, tag } = options;
	const p = (name: string): string => join(dirname(paths.agentDb), `${tag}-${name}`);
	const child = spawn(process.execPath, [TSX_CLI, "src/index.ts"], {
		cwd: SERVER_DIR,
		env: {
			...baseEnv,
			PORT: String(port),
			LLM_PROVIDER: "faux",
			LLM_API_KEY: "",
			AGENT_TOKEN: token,
			AGENT_DB_PATH: paths.agentDb,
			MEMORY_DB_PATH: paths.memoryDb,
			PROJECTS_DB_PATH: paths.projectsDb,
			AGENT_SSE_SEQ_DB_PATH: paths.chatEventsDb,
			// 2026-12-06 补：P0 本地库迁移默认 .data/lifediary.sqlite；不覆盖会碰真实库
			// （首跑实测两个服务争抢同一文件 → database is locked）。
			LIFEDIARY_DB_PATH: p("lifediary.sqlite"),
			AGENT_SKILLS_DIR: p("skills"),
			AGENT_CHAT_META_PATH: p("chat-meta.json"),
			PROVIDERS_PATH: p("providers.json"),
			PROVIDER_KEYS_PATH: p("provider-keys.json"),
			PARTNERS_DB_PATH: p("partners.sqlite"),
			PARTNER_HOMES_ROOT: p("partner-homes"),
			AGENT_POLICY_PATH: p("policy.json"),
			AGENT_LOCAL_SECRET_PATH: p("local-secret"),
			ATTACHMENTS_DIR: p("attachments"),
			AGENT_FLAGS_PATH: p("flags.json"),
			AGENT_SKILLS_STATE_PATH: p("skill-state.json"),
			AGENT_SKILL_USAGE_PATH: p("skill-usage.json"),
			AGENT_TOOL_POOL_PATH: p("tool-pool.json"),
			AGENT_APPROVALS_PATH: p("approvals.json"),
			AGENT_GATE_AUDIT_PATH: p("gate-audit.jsonl"),
			AGENT_TOOL_USAGE_PATH: p("tool-usage.json"),
			AGENT_TURN_TIMELINE_PATH: p("turn-timeline.jsonl"),
			AGENT_WAKE_PENDING_PATH: p("wake-pending.json"),
			PAIRING_STORE_PATH: p("pairing.json"),
			USER_PROFILE_PATH: p("user-profile.md"),
			MODEL_RUNTIME_PATH: p("runtime.json"),
			EXECUTOR_CONFIG_PATH: p("executor.json"),
			DELEGATIONS_DB_PATH: p("delegations.sqlite"),
			COMPACTION_ARCHIVE_DB_PATH: p("compaction-archive.sqlite"),
			COMPANION_HOMES_PATH: p("companion-homes.json"),
			MCP_CONFIG_PATH: p("mcp.json"),
			MEMORY_BANK_PATH: p("memory-bank.json"),
			MEMORY_PROPOSALS_PATH: p("memory-proposals.json"),
			MEMORY_CONSOLIDATE_DIFF_PATH: p("memory-consolidate-diff.json"),
			ROUTINES_STATE_PATH: p("routines.json"),
			ROUTINE_WATCH_PATH: p("routine-watch.json"),
			REMINDER_RUNS_STATE_PATH: p("reminder-runs.json"),
			REMOTE_DELEGATIONS_PATH: p("remote-delegations.json"),
			SEARCH_CONFIG_PATH: p("search.json"),
			WORKER_POOL_DB_DIR: p("worker-pool"),
			WORKER_PERSONA_PATH: p("worker-persona.md"),
			WORKER_PERSONA_HOST_PATH: p("worker-persona-host.md"),
			WORKER_TOOLS_PATH: p("worker-tools.json"),
			WORKER_TOOLS_HOST_PATH: p("worker-tools-host.json"),
			TASK_WORK_DIR: p("task-work"),
			AGENT_BG_JOBS_DIR: p("bg-jobs"),
			CHANCELLOR_WORK_ROOT: p("chancellor"),
			AGENT_ERROR_LOG: p("server-errors.log"),
			CURRENT_PROJECT: "",
			CHAT_PROJECT_LABEL: "",
			WORKER_CHAT_ENABLED: "true",
			MEMORY_ENABLED: "true",
			CHANCELLOR_ENABLED: "false",
			RELAY_ENABLED: "0",
			COMPANION_HOME_ENABLED: "0",
			NODE_OPTIONS: "",
			...options.extraEnv,
		},
		stdio: ["ignore", "pipe", "pipe"],
	});
	child.stdout?.on("data", (chunk: Buffer) => {
		const text = chunk.toString();
		if (process.env.UI_PROBE_VERBOSE === "1") process.stdout.write(`  [${tag}] ${text}`);
	});
	child.stderr?.on("data", (chunk: Buffer) => {
		const text = chunk.toString();
		// ExperimentalWarning 每条启动都有；faux 工具钉死会触发 loop-guard 反复刷屏——
		// 这是探针自己的构造产物，不是被测行为。要看全量就 UI_PROBE_VERBOSE=1。
		const noise =
			text.includes("ExperimentalWarning") ||
			(process.env.UI_PROBE_VERBOSE !== "1" && text.includes("[loop-guard]"));
		if (!noise) process.stderr.write(`  [${tag}] ${text}`);
	});
	return child;
}

async function waitReady(base: string): Promise<void> {
	for (let attempt = 0; attempt < 120; attempt += 1) {
		try {
			const response = await fetch(`${base}/healthz`);
			if (response.ok || response.status === 401 || response.status === 403) return;
		} catch {
			/* not up yet */
		}
		await sleep(250);
	}
	throw new Error(`服务没能启动：${base}/healthz`);
}

function killTree(child: ChildProcess): void {
	const pid = child.pid;
	if (pid === undefined) return;
	if (process.platform === "win32") {
		try {
			spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore" });
		} catch {
			/* already gone */
		}
		return;
	}
	try {
		process.kill(-pid, "SIGKILL");
	} catch {
		try {
			child.kill("SIGKILL");
		} catch {
			/* already gone */
		}
	}
}

async function selectorExists(page: CdpPage, selector: string): Promise<boolean> {
	return page.eval<boolean>(`!!document.querySelector(${JSON.stringify(selector)})`);
}

async function textOf(page: CdpPage, selector: string): Promise<string> {
	return page.eval<string>(
		`(document.querySelector(${JSON.stringify(selector)})?.textContent || "").trim()`,
	);
}

/** 截图 + 与基线比 PNG 尺寸/文件大小；像素级 diff 是 TODO。 */
async function recordShot(shot: ScreenshotInfo, name: string): Promise<void> {
	const baseline = join(BASELINE_DIR, `${name}.png`);
	if (UPDATE_BASELINE) {
		await mkdir(BASELINE_DIR, { recursive: true });
		await copyFile(shot.path, baseline);
		const info = await readPngInfo(baseline);
		check(info.bytes > 10 * 1024, `基线 ${name}.png 已生成且非空`, `${info.width}x${info.height} · ${kb(info.bytes)}`);
		return;
	}
	if (!existsSync(baseline)) {
		check(false, `基线 ${name}.png 存在`, "缺失；先跑 UI_BASELINE_UPDATE=1 pnpm --filter @lifediary/server ui");
		return;
	}
	const base = await readPngInfo(baseline);
	check(base.bytes > 10 * 1024, `基线 ${name}.png 非空`, `${base.width}x${base.height} · ${kb(base.bytes)}`);
	const sameSize = base.width === shot.width && base.height === shot.height;
	check(
		sameSize,
		`${name}.png 像素尺寸与基线一致`,
		`本次 ${shot.width}x${shot.height} / 基线 ${base.width}x${base.height}`,
	);
	const delta = base.bytes ? ((shot.bytes - base.bytes) / base.bytes) * 100 : 0;
	console.log(
		`    · 文件大小：本次 ${kb(shot.bytes)} / 基线 ${kb(base.bytes)}（${
			delta >= 0 ? "+" : ""
		}${delta.toFixed(1)}%，仅记录，不判失败）`,
	);
}

async function main(): Promise<void> {
	if (!existsSync(TSX_CLI)) throw new Error(`找不到 tsx：${TSX_CLI}`);
	const token = resolveToken();
	const tmpRoot = mkdtempSync(join(tmpdir(), "lifediary-ui-probe-"));
	const shotsDir = join(tmpRoot, "shots");
	await mkdir(shotsDir, { recursive: true });
	const children: ChildProcess[] = [];
	let browser: Awaited<ReturnType<typeof launchBrowser>> | null = null;

	try {
		const portA = Number(process.env.UI_PROBE_PORT_A ?? 0) || (await freePort());
		const portB = Number(process.env.UI_PROBE_PORT_B ?? 0) || (await freePort());
		if (portA === portB) throw new Error("A/B 两个服务端口撞了，重跑一次即可");
		const baseA = `http://127.0.0.1:${portA}`;
		const baseB = `http://127.0.0.1:${portB}`;
		const common = {
			agentDb: join(tmpRoot, "agent.sqlite"),
			memoryDb: join(tmpRoot, "memory.db"),
			projectsDb: join(tmpRoot, "projects.sqlite"),
			chatEventsDb: join(tmpRoot, "chat-events.sqlite"),
		};

		console.log(`\nP3 界面探针 · 基线模式=${UPDATE_BASELINE ? "更新" : "比对"} · 截图目录=${shotsDir}`);
		console.log(`  服务 A ${baseA}（普通 faux） / 服务 B ${baseB}（LLM_FAUX_TOOL=recall）`);
		const childA = startServer({ port: portA, token, tag: "a", paths: common });
		const childB = startServer({
			port: portB,
			token,
			tag: "b",
			paths: {
				agentDb: join(tmpRoot, "b-agent.sqlite"),
				memoryDb: join(tmpRoot, "b-memory.db"),
				projectsDb: join(tmpRoot, "b-projects.sqlite"),
				chatEventsDb: join(tmpRoot, "b-chat-events.sqlite"),
			},
			extraEnv: {
				LLM_FAUX_TOOL: "recall",
				LLM_FAUX_ARGS: '{"query":"faux"}',
				// faux 永远调工具不收尾；上限压到 4 轮，够出灰块又不跑满 100 轮。
				AGENT_MAX_TURNS: "4",
			},
		});
		children.push(childA, childB);
		await Promise.all([waitReady(baseA), waitReady(baseB)]);

		browser = await launchBrowser({ userDataDir: join(tmpRoot, "chrome-profile") });
		console.log(`  浏览器：${browser.info.kind} · ${browser.info.path} · CDP websocket`);
		const page = browser.page;
		const deep = (base: string, hash: string): string =>
			`${base}/?token=${encodeURIComponent(token)}${hash}`;

		/* ── a. 首页加载 ───────────────────────────────────── */
		console.log("\na. 首页加载");
		await page.navigate(deep(baseA, "#/"));
		await page.waitFor("document.documentElement.dataset.route === 'chat'", 30_000, "首页路由 chat");
		await page.waitFor(
			"!!document.querySelector('#side-rail') && !!document.querySelector('#thread') && !!document.querySelector('#composer')",
			15_000,
			"侧栏 / 会话主体 / 输入卡",
		);
		check(await selectorExists(page, "#side-rail"), "侧栏 #side-rail 存在");
		check(await selectorExists(page, "#view-chat:not([hidden])"), "主对话容器 #view-chat 可见");
		check(await selectorExists(page, "#thread"), "消息容器 #thread 存在");
		check(await selectorExists(page, "#composer"), "输入卡 #composer 存在");
		await recordShot(await page.screenshot(join(shotsDir, "a-home.png")), "a-home");

		/* ── b. 新建对话并发送一条 faux 消息 ───────────────── */
		console.log("\nb. 发送消息（faux 回复）");
		const userText = "界面探针：你好";
		await page.fill("#input", userText);
		check(await page.eval<boolean>("!document.querySelector('#send').disabled"), "填值后发送按钮可点");
		await page.click("#send");
		await page.waitFor(
			`(() => [...document.querySelectorAll('.msg.user .body')].some((el) => el.textContent.trim() === ${JSON.stringify(
				userText,
			)}))()`,
			SHOT_TIMEOUT,
			"用户气泡出现",
		);
		check(true, "用户气泡 .msg.user .body 出现");
		await page.waitFor(
			"(() => [...document.querySelectorAll('.msg.assistant .body')].some((el) => el.textContent.includes('faux')))()",
			SHOT_TIMEOUT,
			"assistant 气泡出现",
		);
		await page.waitFor(
			"!document.querySelector('#send').classList.contains('streaming')",
			SHOT_TIMEOUT,
			"流式结束",
		);
		const assistantCount = await page.eval<number>(
			"document.querySelectorAll('.msg.assistant .body').length",
		);
		check(assistantCount > 0, "assistant 气泡存在", `${assistantCount} 条`);
		await recordShot(await page.screenshot(join(shotsDir, "b-send.png")), "b-send");

		/* ── c. 设置页：工具 tab → 记忆 tab ────────────────── */
		console.log("\nc. 设置页切 tab");
		// 同源 SPA：走 hash 切路由（真实点击侧栏也是这一条），不重新加载丢会话。
		await page.eval("location.hash = '#/settings/tools'; true");
		await page.waitFor("document.documentElement.dataset.route === 'settings'", 30_000, "设置路由");
		await page.waitFor("!!document.querySelector('#tool-pool-card')", 20_000, "工具页容器");
		check(await selectorExists(page, "#settings-inner #tool-pool-card"), "工具页容器 #tool-pool-card 存在");
		check(
			await page.eval<boolean>(
				"document.querySelector('[data-inject-tab=\"tools\"]')?.getAttribute('aria-selected') === 'true'",
			),
			"工具 tab 处于选中态",
		);
		await page.click('[data-inject-tab="memory"]');
		await page.waitFor("location.hash === '#/settings/memory'", 10_000, "hash 切到 #/settings/memory");
		await page.waitFor(
			"!!document.querySelector('.mem-a-layout') && !!document.querySelector('#mem-a-people')",
			20_000,
			"记忆页容器",
		);
		check(await selectorExists(page, ".mem-a-layout"), "记忆页容器 .mem-a-layout 存在");
		check(await selectorExists(page, "#mem-a-people"), "记忆范围栏 #mem-a-people 存在");
		await recordShot(await page.screenshot(join(shotsDir, "c-settings.png")), "c-settings");

		/* ── d. 任务页 ─────────────────────────────────────── */
		console.log("\nd. 任务页");
		await page.eval("location.hash = '#/tasks'; true");
		await page.waitFor("document.documentElement.dataset.route === 'tasks'", 30_000, "任务路由");
		await page.waitFor(
			"!!document.querySelector('#view-tasks:not([hidden])') && !!document.querySelector('#tasks-redesign:not([hidden])')",
			20_000,
			"任务列表容器",
		);
		check(await selectorExists(page, "#view-tasks:not([hidden])"), "任务页 #view-tasks 可见");
		check(await selectorExists(page, "#tasks-redesign:not([hidden])"), "任务列表容器 #tasks-redesign 可见");
		await page.waitFor("!!document.querySelector('.tk2-sessions')", 10_000, "任务会话列表 .tk2-sessions");
		const emptyText = await textOf(page, ".tk2-sessions-empty");
		const cardCount = await page.eval<number>("document.querySelectorAll('.tk2-session-row').length");
		check(
			emptyText.length > 0 || cardCount > 0,
			"任务空态文案或会话行出现",
			emptyText || `${cardCount} 条会话`,
		);
		await recordShot(await page.screenshot(join(shotsDir, "d-tasks.png")), "d-tasks");

		/* ── e. 工作面板（工具灰块）展开 / 收起 ───────────── */
		console.log("\ne. 工作面板展开/收起（LLM_FAUX_TOOL=recall）");
		await page.navigate(deep(baseB, "#/"));
		await page.waitFor("document.documentElement.dataset.route === 'chat'", 30_000, "B 服务首页");
		await page.fill("#input", "界面探针：随便记一下");
		await page.click("#send");
		await page.waitFor(
			"!!document.querySelector('.tchips-wrap') && !!document.querySelector('.tchips-fold:not([hidden])')",
			SHOT_TIMEOUT,
			"工具灰块与折叠条出现",
		);
		const foldText = await textOf(page, ".tchips-fold");
		check(/工作/.test(foldText), "折叠条文案含「工作」", foldText);
		const chipCount = await page.eval<number>("document.querySelectorAll('.tchips-wrap .tchip').length");
		check(chipCount > 0, "工具灰块 .tchip 存在", `${chipCount} 枚`);
		// faux 被 LLM_FAUX_TOOL 钉成"只调工具不收尾"：先按停止让这一轮收尾，
		// 回合结束会走 finish 自动收起，之后才是稳定的开合断言。
		if (await page.eval<boolean>("document.querySelector('#send').classList.contains('streaming')")) {
			await page.click("#send");
		}
		await page.waitFor(
			"!document.querySelector('#send').classList.contains('streaming')",
			SHOT_TIMEOUT,
			"回合结束",
		);
		await page.waitFor(
			"document.querySelectorAll('.tchips-wrap .tchip:not([hidden])').length === 0",
			15_000,
			"回合结束后自动收起",
		);
		check(true, "回合结束后工作面板收进折叠条");
		await page.click(".tchips-fold");
		await page.waitFor(
			"document.querySelector('.tchips-fold')?.getAttribute('aria-expanded') === 'true'",
			10_000,
			"工作面板展开",
		);
		const visibleChips = await page.eval<number>(
			"document.querySelectorAll('.tchips-wrap .tchip:not([hidden])').length",
		);
		check(visibleChips > 0, "点击折叠条后灰块可见", `${visibleChips} 枚`);
		await recordShot(await page.screenshot(join(shotsDir, "e-work-panel.png")), "e-work-panel");
		await page.click(".tchips-fold");
		await page.waitFor(
			"document.querySelector('.tchips-fold')?.getAttribute('aria-expanded') === 'false' && document.querySelectorAll('.tchips-wrap .tchip:not([hidden])').length === 0",
			10_000,
			"工作面板收起",
		);
		check(true, "再次点击后 aria-expanded=false 且灰块隐藏");

		console.log(
			`\n结论：${failures === 0 ? "全部通过" : `${failures} 条失败`}${UPDATE_BASELINE ? "（基线已更新）" : ""}\n`,
		);
		if (failures > 0) process.exitCode = 1;
	} finally {
		await browser?.close().catch(() => undefined);
		for (const child of children) killTree(child);
		// 服务进程退出后 DB 句柄可能还占一小会；删不掉不影响结论。
		for (let attempt = 0; attempt < 6; attempt += 1) {
			try {
				await rm(tmpRoot, { recursive: true, force: true });
				break;
			} catch {
				await sleep(250);
			}
		}
	}
}

main().catch((error: unknown) => {
	console.error(`\n界面探针异常退出：${error instanceof Error ? error.stack || error.message : String(error)}\n`);
	process.exitCode = 1;
});
