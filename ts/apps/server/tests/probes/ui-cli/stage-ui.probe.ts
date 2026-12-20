/**
 * 阶段 2.7 拆解 / 2.6 任务模板 / 3.1 记忆晋升 —— 新建任务页与记忆页的真实浏览器回归（2026-12-20）。
 *
 * 做法沿用 ui.probe.ts / cdp.ts：
 *   - 真起一个隔离服务（临时目录全部落点、faux 模型、不碰 .data）；
 *   - 按真接口先建工作区 + 项目、建单步 / 多步模板、往临时记忆库种晋升候选；
 *   - headless Chrome 走 CDP 真实点击 / 输入 / 截图；
 *   - 只判 DOM 与真实接口结果，不比较截图像素。
 *
 * 跑法：pnpm --filter @lifediary/server exec tsx tests/probes/ui-cli/stage-ui.probe.ts
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { SqliteMemoryStore } from "@lifediary/memory";
import { launchBrowser, type CdpPage, type ScreenshotInfo } from "./cdp.ts";

const HERE = import.meta.dirname;
const SERVER_DIR = resolve(HERE, "../../..");
const TSX_CLI = resolve(SERVER_DIR, "../../node_modules/tsx/dist/cli.mjs");
const SHOT_TIMEOUT = Number(process.env.UI_SHOT_TIMEOUT ?? 30_000);

let failures = 0;
function check(ok: boolean, label: string, detail = ""): void {
	if (ok) console.log(`  ✓ ${label}${detail ? ` — ${detail}` : ""}`);
	else {
		failures += 1;
		console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ""}`);
	}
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

interface ServerSpec {
	port: number;
	token: string;
	root: string;
	workspace: string;
	paths: Record<string, string>;
}

function buildSpec(port: number, token: string, root: string): ServerSpec {
	const p = (name: string): string => join(root, name);
	const workspace = p("workspace");
	mkdirSync(workspace, { recursive: true });
	return {
		port,
		token,
		root,
		workspace,
		paths: {
			AGENT_DB_PATH: p("agent.sqlite"),
			MEMORY_DB_PATH: p("memory.db"),
			PROJECTS_DB_PATH: p("projects.sqlite"),
			AGENT_SSE_SEQ_DB_PATH: p("chat-events.sqlite"),
			LIFEDIARY_DB_PATH: p("lifediary.sqlite"),
			AGENT_CHAT_META_PATH: p("chat-meta.json"),
			AGENT_SKILLS_DIR: p("skills"),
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
			CHANCELLOR_WORK_ROOT: p("runs"),
			AGENT_ERROR_LOG: p("server-errors.log"),
		},
	};
}

function startServer(spec: ServerSpec): ChildProcess {
	const baseEnv: NodeJS.ProcessEnv = { ...process.env };
	delete baseEnv.LLM_FAUX_TOOL;
	delete baseEnv.LLM_FAUX_ARGS;
	const child = spawn(process.execPath, [TSX_CLI, "src/index.ts"], {
		cwd: SERVER_DIR,
		env: {
			...baseEnv,
			...spec.paths,
			PORT: String(spec.port),
			LLM_PROVIDER: "faux",
			LLM_API_KEY: "",
			AGENT_TOKEN: spec.token,
			CURRENT_PROJECT: "",
			CHAT_PROJECT_LABEL: "",
			WORKER_CHAT_ENABLED: "true",
			MEMORY_ENABLED: "true",
			MEMORY_EXTRACT: "rule",
			MEMORY_PROMOTION_ENABLED: "true",
			CHANCELLOR_ENABLED: "true",
			ORCHESTRATION_ENABLED: "true",
			SPLIT_SUGGEST_ENABLED: "true",
			TASK_TEMPLATES: "true",
			WORKER_RUNTIME: "host",
			DIRECT_TASK_POOL: "true",
			LIFEDIARY_DEFAULT_WORKSPACE: spec.workspace,
			PROVIDERS_CONFIG: "false",
			RELAY_ENABLED: "0",
			COMPANIONS_ENABLED: "false",
			COMPANION_HOME_ENABLED: "0",
			DEVICE_MATRIX_ENABLED: "false",
			MODEL_PROBE_LEVELS: "false",
			DELEGATION_RECOVER_REPORT: "false",
			NODE_OPTIONS: "",
		},
		stdio: ["ignore", "pipe", "pipe"],
	});
	child.stdout?.on("data", (chunk: Buffer) => {
		if (process.env.UI_PROBE_VERBOSE === "1") process.stdout.write(`  [server] ${chunk.toString()}`);
	});
	child.stderr?.on("data", (chunk: Buffer) => {
		const text = chunk.toString();
		if (process.env.UI_PROBE_VERBOSE === "1" && !text.includes("ExperimentalWarning")) {
			process.stderr.write(`  [server!] ${text}`);
		}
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

async function api(
	base: string,
	token: string,
	method: string,
	path: string,
	body?: unknown,
): Promise<{ status: number; body: any; text: string }> {
	const response = await fetch(`${base}${path}`, {
		method,
		headers: {
			Authorization: `Bearer ${token}`,
			...(body === undefined ? {} : { "Content-Type": "application/json" }),
		},
		...(body === undefined ? {} : { body: JSON.stringify(body) }),
	});
	const text = await response.text();
	let parsed: any = null;
	try {
		parsed = text ? JSON.parse(text) : null;
	} catch {
		parsed = null;
	}
	return { status: response.status, body: parsed, text };
}

async function selectorExists(page: CdpPage, selector: string): Promise<boolean> {
	return page.eval<boolean>(`!!document.querySelector(${JSON.stringify(selector)})`);
}

async function textOf(page: CdpPage, selector: string): Promise<string> {
	return page.eval<string>(
		`(document.querySelector(${JSON.stringify(selector)})?.textContent || "").trim()`,
	);
}

async function visible(page: CdpPage, selector: string): Promise<boolean> {
	return page.eval<boolean>(`(() => {
		const el = document.querySelector(${JSON.stringify(selector)});
		if (!el) return false;
		const rect = el.getBoundingClientRect();
		const style = getComputedStyle(el);
		return style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0;
	})()`);
}

/** 一组元素在不滚动的前提下是否都在视口内且中心点命中自己（未被 composer 等浮层遮住）。 */
async function allUnobstructed(page: CdpPage, selectors: string[]): Promise<{ ok: boolean; detail: string }> {
	return page.eval<{ ok: boolean; detail: string }>(`(() => {
		const selectors = ${JSON.stringify(selectors)};
		const bad = [];
		for (const selector of selectors) {
			const el = document.querySelector(selector);
			if (!el) { bad.push(selector + " 不存在"); continue; }
			const r = el.getBoundingClientRect();
			if (r.width <= 0 || r.height <= 0) { bad.push(selector + " 不可见"); continue; }
			if (r.top < 0 || r.left < 0 || r.bottom > innerHeight || r.right > innerWidth) {
				bad.push(selector + " 超出视口");
				continue;
			}
			const at = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
			if (!at || !(at === el || el.contains(at))) {
				const by = at?.closest?.("#composer") ? "#composer" : (at?.id ? "#" + at.id : at?.tagName || "未知");
				bad.push(selector + " 被 " + String(by) + " 遮挡");
			}
		}
		return { ok: bad.length === 0, detail: bad.join("; ") };
	})()`);
}

async function clickByText(page: CdpPage, rootSelector: string, text: string, tagId: string): Promise<void> {
	const selector = await page.eval<string>(`(() => {
		const root = document.querySelector(${JSON.stringify(rootSelector)});
		if (!root) return "";
		const el = [...root.querySelectorAll("button")].find((b) => (b.textContent || "").includes(${JSON.stringify(text)}));
		if (!el) return "";
		el.id = ${JSON.stringify(tagId)};
		return ${JSON.stringify(`#${tagId}`)};
	})()`);
	if (!selector) throw new Error(`找不到按钮：${rootSelector} 里文本含「${text}」`);
	await page.click(selector);
}

/** 真实鼠标点击；元素被草稿页居中 composer 等遮住时先把滚动区滚到它露在顶部安全区，再按真实坐标点击。 */
async function clickEl(page: CdpPage, selector: string): Promise<void> {
	const hitExpr = `(() => {
		const el = document.querySelector(${JSON.stringify(selector)});
		if (!el) return false;
		const r = el.getBoundingClientRect();
		if (r.width <= 0 || r.height <= 0) return false;
		if (r.top < 0 || r.left < 0 || r.bottom > innerHeight || r.right > innerWidth) return false;
		const at = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
		return !!at && (at === el || el.contains(at));
	})()`;
	let hittable = await page.eval<boolean>(hitExpr);
	if (!hittable) {
		const scrolled = await page.eval<boolean>(`(() => {
			const el = document.querySelector(${JSON.stringify(selector)});
			if (!el) return false;
			const sc = el.closest('#scroll');
			if (!sc) return false;
			const r = el.getBoundingClientRect();
			sc.scrollTop += r.top - 150;
			return true;
		})()`);
		if (scrolled) await sleep(160);
		hittable = await page.eval<boolean>(hitExpr);
	}
	if (!hittable) {
		await page.click(selector);
		return;
	}
	await page.eval("window.__uiProbeOrigSiv = Element.prototype.scrollIntoView; Element.prototype.scrollIntoView = function () {}; true");
	try {
		await page.click(selector);
	} finally {
		await page.eval("Element.prototype.scrollIntoView = window.__uiProbeOrigSiv; delete window.__uiProbeOrigSiv; true");
	}
}

async function recordShot(shot: ScreenshotInfo, name: string): Promise<void> {
	check(shot.bytes > 10 * 1024, `截图 ${name}.png 非空`, `${shot.width}x${shot.height} · ${(shot.bytes / 1024).toFixed(1)}KB`);
}

async function tickets(base: string, token: string): Promise<any[]> {
	const res = await api(base, token, "GET", "/api/v1/tickets?limit=100");
	return Array.isArray(res.body?.tickets) ? res.body.tickets : [];
}

async function waitTickets(
	base: string,
	token: string,
	predicate: (rows: any[]) => boolean,
	timeoutMs = 20_000,
): Promise<any[]> {
	const deadline = Date.now() + timeoutMs;
	let rows: any[] = [];
	while (Date.now() < deadline) {
		rows = await tickets(base, token);
		if (predicate(rows)) return rows;
		await sleep(300);
	}
	return rows;
}

async function openNewTaskFromSidebar(page: CdpPage): Promise<void> {
	let opened = false;
	for (let attempt = 0; attempt < 3 && !opened; attempt += 1) {
		await page.waitFor("!!document.querySelector('#sec-chats-more')", 10_000, "任务分区 ⋯ 存在");
		await clickEl(page, "#sec-chats-more");
		for (let i = 0; i < 15 && !opened; i += 1) {
			opened = await selectorExists(page, "#sec-menu");
			if (!opened) await sleep(120);
		}
	}
	await page.waitFor("!!document.querySelector('#sec-menu')", 5_000, "任务分区菜单打开");
	await clickByText(page, "#sec-menu", "新建任务", "__probe_new_task");
	await page.waitFor("document.querySelector('#view-chat')?.dataset.draftTask === '1'", 20_000, "进入空白任务草稿页");
	await page.waitFor(
		"!document.querySelector('#draft-split-chip')?.hidden && !document.querySelector('#draft-template-chip')?.hidden",
		20_000,
		"拆解 / 模板 chip 可见",
	);
	// 新任务页会把 composer 从贴底 / 居中切态（CSS bottom 过渡 ~0.3s）；等过渡完再点，否则命中坐标还停在旧帧。
	await sleep(450);
}

function seedMemory(memoryDbPath: string): void {
	const store = new SqliteMemoryStore(memoryDbPath, { fts: false, redact: false });
	const nowIso = new Date().toISOString();
	store.put({
		id: "11111111-1111-4111-8111-111111111111",
		kind: "preference",
		scope: "global",
		content: "阶段3.1界面探针：汇报先给结论，不要铺垫",
		importance: 0.9,
		veracity: "stated",
		source: "taught",
		createdAt: nowIso,
		validUntil: null,
		supersededBy: null,
		recallCount: 0,
		lastRecalledAt: null,
	} as any);
	store.put({
		id: "33333333-3333-4333-8333-333333333333",
		kind: "fact",
		scope: "global",
		content: "阶段3.1界面探针：喜欢早上喝美式",
		importance: 0.8,
		veracity: "stated",
		source: "extract:fact",
		createdAt: new Date(Date.now() - 2000).toISOString(),
		validUntil: null,
		supersededBy: null,
		recallCount: 3,
		lastRecalledAt: null,
	} as any);
	store.close();
}

async function main(): Promise<void> {
	if (!existsSync(TSX_CLI)) throw new Error(`找不到 tsx：${TSX_CLI}`);
	const token = process.env.UI_PROBE_TOKEN?.trim() || process.env.AGENT_TOKEN?.trim() || `stage-ui-${randomBytes(8).toString("hex")}`;
	const tmpRoot = mkdtempSync(join(tmpdir(), "lifediary-stage-ui-probe-"));
	const shotsDir = process.env.UI_PROBE_SHOTS_DIR?.trim() || join(tmpRoot, "shots");
	mkdirSync(shotsDir, { recursive: true });
	const port = await freePort();
	const spec = buildSpec(port, token, tmpRoot);
	seedMemory(spec.paths.MEMORY_DB_PATH);
	const base = `http://127.0.0.1:${port}`;
	const deep = (hash: string): string => `${base}/?token=${encodeURIComponent(token)}${hash}`;
	let server: ChildProcess | null = null;
	let browser: Awaited<ReturnType<typeof launchBrowser>> | null = null;

	try {
		console.log(`\n阶段 2.7 / 2.6 / 3.1 新界面浏览器回归 · 隔离服务 ${base} · 截图目录 ${shotsDir}`);
		server = startServer(spec);
		await waitReady(base);

		// ── 摆现场：工作区 + 项目（真接口，与界面同一链路）──
		const ws = await api(base, token, "POST", "/api/v1/workspaces", { rootPath: spec.workspace });
		check(ws.status === 200, "登记临时工作区", `HTTP ${ws.status}`);
		const proposal = await api(base, token, "POST", "/api/v1/projects", { name: "演示项目", path: "demo" });
		check(proposal.status === 202 && Boolean(proposal.body?.proposal?.id), "提交项目 proposal", `HTTP ${proposal.status}`);
		const proposalId = String(proposal.body?.proposal?.id ?? "");
		const confirmed = await api(base, token, "POST", `/api/v1/projects/${encodeURIComponent(proposalId)}/confirm`);
		const project = confirmed.body?.project ?? {};
		const projectId = String(project.id ?? "");
		check(confirmed.status === 200 && Boolean(projectId), "确认项目", `HTTP ${confirmed.status} id=${projectId}`);

		// 建两个模板：单步（预填）+ 多步（套用建票树）
		const singleTpl = await api(base, token, "POST", "/api/v1/agent/task-templates", {
			name: "单步：改文档",
			description: "只预填输入框",
			project: projectId,
			steps: [
				{
					ref: "a",
					title: "改文档",
					instruction: "把 README 的过期命令改掉",
					doneWhen: "命令与实际一致",
					writes: ["README.md"],
				},
			],
			source: "manual",
		});
		const singleId = String(singleTpl.body?.template?.templateId ?? "");
		check(singleTpl.status === 201 && Boolean(singleId), "建单步模板", `HTTP ${singleTpl.status} id=${singleId.slice(0, 8)}`);
		const multiTpl = await api(base, token, "POST", "/api/v1/agent/task-templates", {
			name: "多步：调研到实现",
			description: "界面模板卡确认建票",
			project: projectId,
			steps: [
				{ ref: "a", title: "调研", instruction: "梳理需求与约束", doneWhen: "列出要点" },
				{ ref: "b", title: "实现", instruction: "按约束完成修改", doneWhen: "改动完成", dependsOn: ["a"] },
				{ ref: "c", title: "验证", instruction: "运行相关验证", doneWhen: "验证通过", dependsOn: ["b"] },
			],
			source: "manual",
		});
		const multiId = String(multiTpl.body?.template?.templateId ?? "");
		check(multiTpl.status === 201 && Boolean(multiId), "建多步模板", `HTTP ${multiTpl.status} id=${multiId.slice(0, 8)}`);

		const policy = await api(base, token, "GET", "/api/v1/agent/policy");
		check(
			policy.body?.splitSuggest === true && policy.body?.taskTemplates === true,
			"policy 投影 splitSuggest / taskTemplates 为开",
			JSON.stringify({ splitSuggest: policy.body?.splitSuggest, taskTemplates: policy.body?.taskTemplates }),
		);

		browser = await launchBrowser({ userDataDir: join(tmpRoot, "chrome-profile") });
		console.log(`  浏览器：${browser.info.kind} · ${browser.info.path}`);
		const page = browser.page;
		await page.navigate(deep("#/"));
		await page.waitFor("document.documentElement.dataset.route === 'chat'", 30_000, "首页路由 chat");
		await page.waitFor("!!document.querySelector('#side-rail') && !!document.querySelector('#composer')", 15_000, "侧栏 / 输入卡");
		await page.waitFor("(document.querySelector('#status-text')?.textContent || '').includes('已连接')", 20_000, "状态灯已连接");
		await page.eval(`(() => {
			window.__uiProbeErrors = [];
			window.addEventListener("error", (e) => window.__uiProbeErrors.push(String(e.message || e.error || "error")));
			window.addEventListener("unhandledrejection", (e) => window.__uiProbeErrors.push("unhandledrejection: " + String(e.reason?.message || e.reason || "")));
			return true;
		})()`);

		/* ── 1. 阶段 2.7 拆解：草稿页 chip → 建议卡 → 改依赖/标题 → 确认建票进父票 → 新建再取消恢复原文 ── */
		console.log("\n1. 阶段 2.7 自动拆解（草稿页）");
		await openNewTaskFromSidebar(page);
		check((await textOf(page, "#title")).startsWith("新建任务"), "空白任务页标题", await textOf(page, "#title"));
		check(await visible(page, "#draft-split-trigger"), "「拆解」chip 可见");
		check((await textOf(page, "#draft-split-trigger")).includes("拆解"), "chip 文案为「拆解」");
		check((await page.eval<string>("document.querySelector('#draft-split-trigger')?.getAttribute('aria-pressed') || ''")) === "false", "拆解默认关（aria-pressed=false）");

		// 先验取消恢复原文（不建票）
		await clickEl(page, "#draft-split-trigger");
		await page.waitFor("document.querySelector('#draft-split-trigger')?.getAttribute('aria-pressed') === 'true'", 5_000, "拆解 chip 开启");
		const cancelReq = "界面探针：取消后恢复这句原文";
		await page.fill("#input", cancelReq);
		await clickEl(page, "#send");
		await page.waitFor("!!document.querySelector('#split-suggest-card')", SHOT_TIMEOUT, "拆解建议卡出现");
		check((await page.eval<number>("document.querySelectorAll('#split-suggest-card .ss-item').length")) === 2, "faux 确定性两步建议卡");
		await clickEl(page, "#split-suggest-card .ss-actions .ghost");
		await page.waitFor("!document.querySelector('#split-suggest-card')", 10_000, "取消后建议卡关闭");
		await page.waitFor("document.querySelector('#input')?.value === " + JSON.stringify(cancelReq), 5_000, "取消后原文回填输入框");
		check(true, "取消建议卡恢复原文");

		// 再生成一次，验证勾选 / 改依赖 / 改标题 / 确认建票
		const requirement = "把 README 过一遍并修掉过期命令";
		await page.fill("#input", requirement);
		await clickEl(page, "#send");
		await page.waitFor("!!document.querySelector('#split-suggest-card') && document.querySelectorAll('#split-suggest-card .ss-item').length === 2", SHOT_TIMEOUT, "第二次建议卡出现");
		check((await page.eval<string>("document.querySelector('#split-suggest-card .ss-item:nth-child(1) .ss-field input')?.value || ''")).includes("调研与方案"), "建议 1 标题「调研与方案」");
		check((await page.eval<string>("document.querySelector('#split-suggest-card .ss-item:nth-child(2) .ss-field input')?.value || ''")).includes("实现与验证"), "建议 2 标题「实现与验证」");
		check(
			await page.eval<boolean>("document.querySelector('#split-suggest-card .ss-item:nth-child(2) .ss-dep-option input')?.checked === true"),
			"默认依赖：建议 2 勾选依赖建议 1",
		);
		check((await textOf(page, "#split-suggest-card .ss-risks")).includes("faux"), "风险行显示 faux 占位建议");
		const splitHit = await allUnobstructed(page, [
			"#split-suggest-card .ss-item:nth-child(2) label.ss-field:last-of-type input",
			"#split-suggest-card .ss-commit",
		]);
		check(splitHit.ok, "拆解建议卡不被输入卡遮挡（不滚动即可命中）", splitHit.detail);
		await recordShot(await page.screenshot(join(shotsDir, "a-split-card.png")), "a-split-card");

		// 取消勾选建议 1 → 建议 2 依赖候选清空
		await clickEl(page, "#split-suggest-card .ss-item:nth-child(1) .ss-check input");
		await page.waitFor(
			"document.querySelector('#split-suggest-card .ss-item:nth-child(1)')?.classList.contains('is-off') && !document.querySelector('#split-suggest-card .ss-item:nth-child(2) .ss-dep-option')",
			5_000,
			"取消勾选 1 后 2 的依赖被清掉",
		);
		check(true, "可勾选：取消建议 1 后自动清掉后续依赖");
		// 重新勾选建议 1，再手动改建议 2 依赖
		await clickEl(page, "#split-suggest-card .ss-item:nth-child(1) .ss-check input");
		await page.waitFor(
			"!document.querySelector('#split-suggest-card .ss-item:nth-child(1)')?.classList.contains('is-off') && !!document.querySelector('#split-suggest-card .ss-item:nth-child(2) .ss-dep-option input')",
			5_000,
			"重新勾选 1 后依赖候选回来",
		);
		await clickEl(page, "#split-suggest-card .ss-item:nth-child(2) .ss-dep-option input");
		await page.waitFor(
			"document.querySelector('#split-suggest-card .ss-item:nth-child(2) .ss-dep-option input')?.checked === true",
			5_000,
			"手动勾选建议 2 依赖建议 1",
		);
		check(true, "可改依赖：手动重新勾选建议 2 → 建议 1");
		// 改标题
		await page.fill("#split-suggest-card .ss-item:nth-child(1) .ss-field input", "调研与方案（界面已改）");
		check(
			(await page.eval<string>("document.querySelector('#split-suggest-card .ss-item:nth-child(1) .ss-field input')?.value || ''")) === "调研与方案（界面已改）",
			"可改建议标题",
		);
		const beforeSplitTickets = (await tickets(base, token)).length;
		await clickEl(page, "#split-suggest-card .ss-commit");
		await page.waitFor("!document.querySelector('#split-suggest-card')", 20_000, "确认建票后建议卡关闭");
		const afterSplitRows = await waitTickets(base, token, (rows) => rows.length >= beforeSplitTickets + 3);
		check(afterSplitRows.length >= beforeSplitTickets + 3, "确认建票后新增父票 + 2 子票", `${beforeSplitTickets} → ${afterSplitRows.length}`);
		// 找到新组（2 张子票）
		const groups = new Map<string, any[]>();
		for (const row of afterSplitRows) {
			if (!row.parentTicketId) continue;
			const list = groups.get(row.parentTicketId) ?? [];
			list.push(row);
			groups.set(row.parentTicketId, list);
		}
		const splitGroup = [...groups.entries()].find(([, children]) => children.length === 2);
		check(Boolean(splitGroup), "可找到 3 票编排组（父 + 2 子）");
		const splitParentId = splitGroup?.[0] ?? "";
		if (splitGroup) {
			const children = splitGroup[1];
			const parentRow = afterSplitRows.find((row) => row.id === splitParentId);
			check(String(parentRow?.prompt || "").includes("调研与方案（界面已改）"), "父票汇总锚点引用界面改过的标题", String(parentRow?.prompt || "").slice(0, 80));
			const firstChild = children.find((c) => String(c.prompt || "").includes("先梳理需求范围"));
			check(Boolean(firstChild), "子票 1 落盘使用建议 1 的执行要求", String(children.map((c) => String(c.prompt || "").slice(0, 30))));
			const secondChild = children.find((c) => String(c.prompt || "").includes("按方案完成修改"));
			check(Boolean(secondChild), "子票 2 落盘存在");
			if (firstChild && secondChild) {
				const orch = await api(base, token, "GET", `/api/v1/agent/orchestration?group=${encodeURIComponent(splitParentId)}`);
				const nodes = Array.isArray(orch.body?.nodes) ? orch.body.nodes : [];
				const child2Node = nodes.find((node: any) => node.ticketId === secondChild.id);
				check(
					nodes.length >= 3 && Array.isArray(child2Node?.dependsOn) && child2Node.dependsOn.includes(firstChild.id),
					"依赖关系落盘：子票 2 dependsOn 子票 1",
					JSON.stringify(child2Node?.dependsOn ?? []),
				);
			}
			await page.waitFor(
				`localStorage.getItem('lifediary.conversationId') === ${JSON.stringify(`task-${splitParentId}`)}`,
				15_000,
				"建票后进入父票会话",
			);
			check(true, "确认建票后进入父票 task-<parentTicketId>", `task-${splitParentId}`);
		}
		check(
			!(await page.eval<string>("localStorage.getItem('lifediary.draftTask') || ''")),
			"建票后任务草稿清理",
		);

		/* ── 2. 阶段 2.6 任务模板：草稿页 chip / 弹层 / 单步预填 / 多步套用 / 存为模板入口 ── */
		console.log("\n2. 阶段 2.6 任务模板（草稿页）");
		await openNewTaskFromSidebar(page);
		check(await visible(page, "#draft-template-trigger"), "「模板」chip 可见");
		check((await textOf(page, "#draft-template-trigger")).includes("模板"), "chip 文案为「模板」");
		await page.fill("#input", "界面探针：把当前输入存为模板");
		await clickEl(page, "#draft-template-trigger");
		await page.waitFor("!document.querySelector('#draft-template-menu')?.hidden", 5_000, "模板弹层打开");
		await page.waitFor(
			"document.querySelectorAll('#draft-template-menu .tt-menu-item').length >= 2",
			10_000,
			"模板弹层列出 2 个模板",
		);
		const menuText = await textOf(page, "#draft-template-menu");
		check(menuText.includes("单步：改文档") && menuText.includes("多步：调研到实现"), "弹层列出单步 / 多步模板", menuText.replace(/\s+/g, " ").slice(0, 120));
		const saveEntry = await page.eval<{ visible: boolean; disabled: boolean; text: string }>(`(() => {
			const btn = [...document.querySelectorAll('#draft-template-menu button')].find((b) => (b.textContent || '').includes('把当前输入存为模板'));
			if (!btn) return { visible: false, disabled: true, text: '' };
			const r = btn.getBoundingClientRect();
			return { visible: r.width > 0 && r.height > 0, disabled: btn.disabled, text: btn.textContent.trim() };
		})()`);
		check(saveEntry.visible && !saveEntry.disabled, "「把当前输入存为模板」入口可见且可点", saveEntry.text);
		check(menuText.includes("管理模板"), "「管理模板」入口可见");

		// 点存为模板 → 编辑弹层出现 → 取消
		await clickByText(page, "#draft-template-menu", "把当前输入存为模板", "__probe_save_tpl");
		await page.waitFor("!!document.querySelector('#tt-name') && document.querySelector('#tt-name').value.length > 0", 5_000, "存为模板弹层出现并预填");
		check((await page.eval<string>("document.querySelector('#tt-name')?.value || ''")).includes("界面探针"), "存为模板弹层预填名称", await page.eval<string>("document.querySelector('#tt-name')?.value || ''"));
		await clickEl(page, "[data-tt-cancel]");
		await page.waitFor("!document.querySelector('#tt-name')", 5_000, "模板弹层关闭");

		// 重新打开弹层，选单步模板 → 预填输入框
		await clickEl(page, "#draft-template-trigger");
		await page.waitFor("document.querySelectorAll('#draft-template-menu .tt-menu-item').length >= 2", 10_000, "模板菜单重新打开");
		await clickEl(page, `#draft-template-menu .tt-menu-item[data-template-id="${singleId}"]`);
		await page.waitFor(
			"(document.querySelector('#input')?.value || '').includes('把 README 的过期命令改掉')",
			10_000,
			"单步模板预填输入框",
		);
		const prefilled = await page.eval<string>("document.querySelector('#input')?.value || ''");
		check(prefilled.includes("完成标准：命令与实际一致") && prefilled.includes("预计写入范围：README.md"), "单步模板预填 instruction + 完成标准 + 写入范围", prefilled.replace(/\n/g, " / "));
		const savedDraft = await page.eval<any>("JSON.parse(localStorage.getItem('lifediary.draftTask') || '{}')");
		check(savedDraft?.templateId === singleId, "单步模板 id 落草稿", String(savedDraft?.templateId || ""));
		await recordShot(await page.screenshot(join(shotsDir, "b-template-prefill.png")), "b-template-prefill");

		// 选多步模板 → 模板卡 → 确认套用建票
		const beforeTemplateTickets = afterSplitRows.length;
		await clickEl(page, "#draft-template-trigger");
		await page.waitFor("document.querySelectorAll('#draft-template-menu .tt-menu-item').length >= 2", 10_000, "模板菜单再次打开");
		await clickEl(page, `#draft-template-menu .tt-menu-item[data-template-id="${multiId}"]`);
		await page.waitFor("!!document.querySelector('#task-template-card') && document.querySelectorAll('#task-template-card .tt-step').length === 3", 10_000, "多步模板卡出现（3 步）");
		const cardTitle = await textOf(page, "#task-template-card .tt-title");
		check(cardTitle.includes("多步：调研到实现") && cardTitle.includes("3 步"), "多步模板卡标题 / 步数", cardTitle);
		const depText = await textOf(page, "#task-template-card .tt-step:nth-child(2) .tt-deps");
		check(depText.includes("调研"), "模板卡步骤依赖标签", depText);
		check(
			(await page.eval<string>("document.querySelector('#input')?.value || ''")) === "",
			"选多步模板时清掉单步模板旧预填",
			await page.eval<string>("document.querySelector('#input')?.value || ''"),
		);
		const tplHit = await allUnobstructed(page, [
			"#task-template-card .tt-step:nth-child(3)",
			"#task-template-card .tt-confirm",
		]);
		check(tplHit.ok, "多步模板卡不被输入卡遮挡（不滚动即可命中）", tplHit.detail);
		await recordShot(await page.screenshot(join(shotsDir, "c-template-card.png")), "c-template-card");
		await clickEl(page, "#task-template-card .tt-confirm");
		await page.waitFor("!document.querySelector('#task-template-card')", 20_000, "确认套用后模板卡关闭");
		const afterTemplateRows = await waitTickets(base, token, (rows) => rows.length >= beforeTemplateTickets + 4);
		check(afterTemplateRows.length >= beforeTemplateTickets + 4, "按模板建票新增父票 + 3 子票", `${beforeTemplateTickets} → ${afterTemplateRows.length}`);
		const tplGroups = new Map<string, any[]>();
		for (const row of afterTemplateRows) {
			if (!row.parentTicketId) continue;
			const list = tplGroups.get(row.parentTicketId) ?? [];
			list.push(row);
			tplGroups.set(row.parentTicketId, list);
		}
		const tplGroup = [...tplGroups.entries()].find(([parentId, children]) => parentId !== splitParentId && children.length === 3);
		check(Boolean(tplGroup), "可找到 4 票编排组（父 + 3 子）");
		if (tplGroup) {
			const tplParentId = tplGroup[0];
			await page.waitFor(
				`localStorage.getItem('lifediary.conversationId') === ${JSON.stringify(`task-${tplParentId}`)}`,
				15_000,
				"模板建票后进入父票会话",
			);
			check(true, "确认套用模板后进入父票 task-<parentTicketId>", `task-${tplParentId}`);
		}

		/* ── 3. 阶段 3.1 记忆晋升：记忆页晋升卡 + 确认 / 暂不按钮可用且不报错 ── */
		console.log("\n3. 阶段 3.1 记忆晋升（记忆页）");
		await page.eval("location.hash = '#/settings/memory'; true");
		await page.waitFor("document.documentElement.dataset.route === 'settings'", 20_000, "设置路由");
		await page.waitFor("!!document.querySelector('.mem-a-layout') && !!document.querySelector('#mem-a-promo-list')", 20_000, "记忆页容器");
		await page.waitFor(
			"!document.querySelector('#mem-a-promocard')?.hidden && document.querySelectorAll('#mem-a-promo-list .mem-prop').length >= 2",
			20_000,
			"晋升建议卡出现（≥2 条）",
		);
		const promoCards = await page.eval<number>("document.querySelectorAll('#mem-a-promo-list .mem-prop').length");
		check(promoCards >= 2, "记忆页显示晋升建议卡", `${promoCards} 条`);
		check(
			(await textOf(page, "#mem-a-promocard .mem-a-props-title")).includes("晋升建议"),
			"卡片标题为「晋升建议」",
		);
		const promoText = await textOf(page, "#mem-a-promo-list");
		check(promoText.includes("偏好 → 契约") && promoText.includes("事实 → 偏好"), "两类晋升建议（偏好→契约 / 事实→偏好）均出现");
		check(
			(await page.eval<number>("document.querySelectorAll('#mem-a-promo-list .mem-prop [data-promo-confirm]').length")) >= 2 &&
				(await page.eval<number>("document.querySelectorAll('#mem-a-promo-list .mem-prop [data-promo-reject]').length")) >= 2,
			"每条均有「确认晋升」/「暂不」按钮",
		);
		await recordShot(await page.screenshot(join(shotsDir, "d-memory-promotions.png")), "d-memory-promotions");

		// 点「暂不」→ 卡片消失不报错
		await clickEl(page, '#mem-a-promo-list .mem-prop[data-promo-target="preference"] [data-promo-reject]');
		await page.waitFor(
			"!document.querySelector('#mem-a-promo-list .mem-prop[data-promo-target=\"preference\"]')",
			10_000,
			"点暂不后该晋升卡消失",
		);
		check(true, "点「暂不」：建议卡移除且无错误提示");
		const toastAfterReject = await page.eval<string>("document.querySelector('#toast')?.hidden ? '' : (document.querySelector('#toast')?.textContent || '')");
		check(!/失败|错误|forbidden|HTTP/i.test(toastAfterReject), "暂不后没有错误 toast", toastAfterReject);

		// 点「确认晋升」→ 二次确认框 → 确认 → 状态「已晋升」
		await clickEl(page, '#mem-a-promo-list .mem-prop[data-promo-target="contract"] [data-promo-confirm]');
		await page.waitFor("!!document.querySelector('[data-modal-confirm]')", 5_000, "确认晋升二次确认框出现");
		check((await textOf(page, ".modal-confirm-copy")).includes("升为契约"), "二次确认框文案", await textOf(page, ".modal-confirm-copy"));
		await clickEl(page, "[data-modal-confirm]");
		await page.waitFor(
			"!!document.querySelector('#mem-a-promo-list .mem-prop[data-promo-target=\"contract\"]')?.classList.contains('is-done')",
			10_000,
			"确认后晋升卡置为已晋升",
		);
		const statusText = await textOf(page, '#mem-a-promo-list .mem-prop[data-promo-target="contract"] .mem-prop-status');
		check(statusText.includes("已晋升"), "确认晋升后卡片状态", statusText);
		const toastAfterConfirm = await page.eval<string>("document.querySelector('#toast')?.hidden ? '' : (document.querySelector('#toast')?.textContent || '')");
		check(toastAfterConfirm.includes("已晋升"), "确认晋升后成功 toast", toastAfterConfirm);
		check(!/失败|错误|forbidden|HTTP/i.test(toastAfterConfirm), "确认晋升后没有错误 toast", toastAfterConfirm);
		await recordShot(await page.screenshot(join(shotsDir, "e-memory-promoted.png")), "e-memory-promoted");

		// 浏览器内未捕获异常
		const pageErrors = await page.eval<string[]>("window.__uiProbeErrors || []");
		check(pageErrors.length === 0, "浏览器内无未捕获异常", pageErrors.join(" | ").slice(0, 300));

		console.log(`\n结论：${failures === 0 ? "全部通过" : `${failures} 条失败`}`);
		if (failures > 0) process.exitCode = 1;
	} finally {
		await browser?.close().catch(() => undefined);
		if (server) killTree(server);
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
	console.error(`\n浏览器回归异常退出：${error instanceof Error ? error.stack || error.message : String(error)}\n`);
	process.exitCode = 1;
});
