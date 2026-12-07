/**
 * 极简 CDP 驱动（2026-12-06 P3 界面层测试）。
 *
 * 刻意不引新依赖：websocket 用 workspace 里已有的 `ws`（pnpm 提升到 ts/node_modules），
 * 协议只有 Runtime.evaluate / Page.navigate / Page.captureScreenshot / Input.* 这几条。
 *
 * 用法见 ui.probe.ts：
 *   const browser = await launchBrowser({ userDataDir });
 *   await browser.page.navigate(url);
 *   await browser.page.waitFor(expression, timeoutMs, label);
 *   const shot = await browser.page.screenshot(file);
 *   await browser.close();
 *
 * 选择器断言一律走 Runtime.evaluate（只判 DOM 是否存在），不从截图里认像素。
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import WebSocket, { type RawData } from "ws";

/** 窗口与截图尺寸固定，基线尺寸才可比（不依赖系统 DPI / 窗口记忆）。 */
export const VIEWPORT = { width: 1440, height: 1000 } as const;

const BROWSER_CANDIDATES = [
	process.env.UI_BROWSER_PATH?.trim() || "",
	"C:/Program Files/Google/Chrome/Application/chrome.exe",
	"C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
	"C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
	"C:/Program Files/Microsoft/Edge/Application/msedge.exe",
];

export interface BrowserInfo {
	path: string;
	kind: "chrome" | "edge";
}

export function findBrowser(): BrowserInfo {
	for (const candidate of BROWSER_CANDIDATES) {
		if (candidate && existsSync(candidate)) {
			return { path: candidate, kind: /msedge\.exe$/i.test(candidate) ? "edge" : "chrome" };
		}
	}
	throw new Error(
		"没找到 Chrome / Edge。可用 UI_BROWSER_PATH 指定可执行文件（必须是带 CDP 的 Chromium 内核）。",
	);
}

interface PendingCall {
	resolve: (value: unknown) => void;
	reject: (error: Error) => void;
}

class CdpConnection {
	private readonly ws: WebSocket;
	private lastId = 0;
	private readonly pending = new Map<number, PendingCall>();

	private constructor(ws: WebSocket) {
		this.ws = ws;
		this.ws.on("message", (data: RawData) => this.onMessage(data));
		this.ws.on("close", () => this.rejectAll(new Error("CDP websocket 已关闭")));
		this.ws.on("error", (error: Error) => this.rejectAll(error));
	}

	static async connect(webSocketDebuggerUrl: string): Promise<CdpConnection> {
		const ws = new WebSocket(webSocketDebuggerUrl, { perMessageDeflate: false });
		await new Promise<void>((resolve, reject) => {
			const onOpen = () => {
				ws.off("error", onError);
				resolve();
			};
			const onError = (error: Error) => {
				ws.off("open", onOpen);
				reject(error);
			};
			ws.once("open", onOpen);
			ws.once("error", onError);
		});
		return new CdpConnection(ws);
	}

	private onMessage(data: RawData): void {
		let message: { id?: number; result?: unknown; error?: { message?: string } };
		try {
			message = JSON.parse(data.toString()) as typeof message;
		} catch {
			return;
		}
		if (typeof message.id !== "number") return; // 事件帧（Page.loadEventFired 等）本驱动不用
		const call = this.pending.get(message.id);
		if (!call) return;
		this.pending.delete(message.id);
		if (message.error) call.reject(new Error(message.error.message || "CDP error"));
		else call.resolve(message.result);
	}

	send(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
		if (this.ws.readyState !== WebSocket.OPEN) {
			return Promise.reject(new Error(`CDP 未连接（${method}）`));
		}
		const id = ++this.lastId;
		return new Promise((resolve, reject) => {
			this.pending.set(id, { resolve, reject });
			this.ws.send(JSON.stringify({ id, method, params }), (error) => {
				if (!error) return;
				this.pending.delete(id);
				reject(error);
			});
		});
	}

	close(): void {
		try {
			this.ws.close();
		} catch {
			/* already closed */
		}
		this.rejectAll(new Error("CDP 已关闭"));
	}

	private rejectAll(error: Error): void {
		for (const call of this.pending.values()) call.reject(error);
		this.pending.clear();
	}
}

interface RuntimeEvaluateResult {
	result?: { value?: unknown; description?: string };
	exceptionDetails?: { text?: string; exception?: { description?: string } };
}

export interface ScreenshotInfo {
	/** 截图落盘路径 */
	path: string;
	/** PNG 像素尺寸（从 IHDR 读，不信截图返回值） */
	width: number;
	height: number;
	/** 文件字节数 */
	bytes: number;
}

/** 从 PNG 头读宽高（IHDR 固定在第 8..24 字节）。 */
export function pngSize(buffer: Buffer): { width: number; height: number } {
	const signature = buffer.subarray(1, 4).toString("ascii");
	if (buffer.length < 24 || signature !== "PNG") throw new Error("不是合法 PNG");
	return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

export class CdpPage {
	private constructor(private readonly conn: CdpConnection) {}

	static async attach(webSocketDebuggerUrl: string): Promise<CdpPage> {
		const conn = await CdpConnection.connect(webSocketDebuggerUrl);
		const page = new CdpPage(conn);
		await conn.send("Page.enable");
		await conn.send("Runtime.enable");
		await conn.send("Emulation.setDeviceMetricsOverride", {
			width: VIEWPORT.width,
			height: VIEWPORT.height,
			deviceScaleFactor: 1,
			mobile: false,
		});
		return page;
	}

	/** 只用于整页加载；hash 路由变化不会触发 load，事件条件由 waitFor 自己轮询。 */
	async navigate(url: string): Promise<void> {
		await this.conn.send("Page.navigate", { url });
	}

	async eval<T>(expression: string): Promise<T> {
		const raw = (await this.conn.send("Runtime.evaluate", {
			expression,
			returnByValue: true,
			awaitPromise: true,
		})) as RuntimeEvaluateResult;
		if (raw.exceptionDetails) {
			const detail =
				raw.exceptionDetails.exception?.description ||
				raw.exceptionDetails.text ||
				"页面脚本抛错";
			throw new Error(`evaluate 失败：${detail}`);
		}
		return raw.result?.value as T;
	}

	/** 轮询一个返回真值的表达式。异常（节点还没建、页面正在换路由）按 false 重试。 */
	async waitFor(expression: string, timeoutMs: number, label: string): Promise<void> {
		const deadline = Date.now() + timeoutMs;
		let lastValue: unknown = null;
		let lastError = "";
		while (Date.now() < deadline) {
			try {
				lastValue = await this.eval<unknown>(expression);
				if (lastValue) return;
				lastError = "";
			} catch (error) {
				lastError = error instanceof Error ? error.message : String(error);
			}
			await sleep(120);
		}
		throw new Error(
			`等待超时：${label}（${timeoutMs}ms）\n  表达式：${expression}\n  最后值：${JSON.stringify(
				lastValue,
			)}${lastError ? `\n  最后错误：${lastError}` : ""}`,
		);
	}

	/** 真实鼠标事件（不是 el.click()）：先滚进视口，再按元素中心点按一次。 */
	async click(selector: string): Promise<void> {
		const box = await this.eval<{ x: number; y: number; width: number; height: number } | null>(`(() => {
			const el = document.querySelector(${JSON.stringify(selector)});
			if (!el) return null;
			el.scrollIntoView({ block: "center", inline: "center" });
			const rect = el.getBoundingClientRect();
			const style = getComputedStyle(el);
			if (style.display === "none" || style.visibility === "hidden") return null;
			if (rect.width <= 0 || rect.height <= 0) return null;
			return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2, width: rect.width, height: rect.height };
		})()`);
		if (!box) throw new Error(`点击目标不存在或不可见：${selector}`);
		await this.conn.send("Input.dispatchMouseEvent", {
			type: "mouseMoved",
			x: box.x,
			y: box.y,
			button: "none",
		});
		await this.conn.send("Input.dispatchMouseEvent", {
			type: "mousePressed",
			x: box.x,
			y: box.y,
			button: "left",
			buttons: 1,
			clickCount: 1,
		});
		await this.conn.send("Input.dispatchMouseEvent", {
			type: "mouseReleased",
			x: box.x,
			y: box.y,
			button: "left",
			buttons: 0,
			clickCount: 1,
		});
		await sleep(80);
	}

	/** 填 textarea / input：走原型 setter + input 事件，页面自己的启用态判断会跟着跑。 */
	async fill(selector: string, text: string): Promise<void> {
		const value = await this.eval<string | null>(`(() => {
			const el = document.querySelector(${JSON.stringify(selector)});
			if (!el) return null;
			const proto = el instanceof HTMLTextAreaElement
				? HTMLTextAreaElement.prototype
				: HTMLInputElement.prototype;
			const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
			if (!setter) return null;
			setter.call(el, ${JSON.stringify(text)});
			el.dispatchEvent(new Event("input", { bubbles: true }));
			el.dispatchEvent(new Event("change", { bubbles: true }));
			el.focus();
			return el.value;
		})()`);
		if (value === null) throw new Error(`输入框不存在：${selector}`);
		if (value !== text) throw new Error(`输入框赋值失败：${selector}`);
	}

	async screenshot(path: string): Promise<ScreenshotInfo> {
		await mkdir(dirname(path), { recursive: true });
		// 字体没加载完就截图会抖：能等就等，等不到也不拦断言。
		try {
			await this.eval("document.fonts && document.fonts.ready ? document.fonts.ready.then(() => true) : true");
		} catch {
			/* font loading API 不可用：继续截图 */
		}
		await sleep(250); // 让入场动画 / 滚动稳定，截图不作为像素基线比较
		const raw = (await this.conn.send("Page.captureScreenshot", {
			format: "png",
			fromSurface: true,
			captureBeyondViewport: false,
		})) as { data?: string };
		if (!raw.data) throw new Error("截图返回空数据");
		const buffer = Buffer.from(raw.data, "base64");
		await writeFile(path, buffer);
		const size = pngSize(buffer);
		return { path, width: size.width, height: size.height, bytes: buffer.length };
	}

	close(): void {
		this.conn.close();
	}
}

export interface LaunchedBrowser {
	page: CdpPage;
	info: BrowserInfo;
	close: () => Promise<void>;
}

interface DevToolsTarget {
	type?: string;
	webSocketDebuggerUrl?: string;
}

async function waitForDevTools(portFile: string, child: ChildProcess): Promise<number> {
	const deadline = Date.now() + 20_000;
	while (Date.now() < deadline) {
		if (child.exitCode !== null) {
			throw new Error(`浏览器进程提前退出（code=${child.exitCode}）`);
		}
		try {
			const text = readFileSync(portFile, "utf8").trim();
			const port = Number.parseInt(text.split(/\r?\n/)[0] || "", 10);
			if (Number.isFinite(port) && port > 0) return port;
		} catch {
			/* 文件还没写出来 */
		}
		await sleep(100);
	}
	throw new Error("浏览器没有写出 DevToolsActivePort");
}

async function findPageTarget(port: number): Promise<DevToolsTarget> {
	const base = `http://127.0.0.1:${port}`;
	for (let attempt = 0; attempt < 50; attempt += 1) {
		try {
			const response = await fetch(`${base}/json/list`);
			if (response.ok) {
				const targets = (await response.json()) as DevToolsTarget[];
				const page = targets.find((target) => target.type === "page" && target.webSocketDebuggerUrl);
				if (page) return page;
			}
			// 没有页面目标时主动开一个（headless=new 正常会自带 about:blank）
			await fetch(`${base}/json/new?about:blank`, { method: "PUT" });
		} catch {
			/* debugger 端口还没监听 */
		}
		await sleep(150);
	}
	throw new Error("DevTools 没有可用的 page target");
}

function killTree(child: ChildProcess): void {
	const pid = child.pid;
	if (pid === undefined) return;
	if (process.platform === "win32") {
		try {
			spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore" });
		} catch {
			/* 已经退出 */
		}
		return;
	}
	try {
		process.kill(-pid, "SIGKILL");
	} catch {
		try {
			child.kill("SIGKILL");
		} catch {
			/* 已经退出 */
		}
	}
}

/**
 * 起一个 headless Chromium 并连上第一个页面 target。
 * 截图尺寸由 Emulation.setDeviceMetricsOverride 固定，不跟随窗口大小。
 */
export async function launchBrowser(options: {
	userDataDir: string;
	timeoutMs?: number;
}): Promise<LaunchedBrowser> {
	const info = findBrowser();
	const stderrChunks: string[] = [];
	const child = spawn(
		info.path,
		[
			"--headless=new",
			"--remote-debugging-port=0",
			`--user-data-dir=${options.userDataDir}`,
			"--no-first-run",
			"--no-default-browser-check",
			"--disable-gpu",
			"--disable-extensions",
			"--disable-background-networking",
			"--disable-component-update",
			"--disable-default-apps",
			"--disable-sync",
			"--metrics-recording-only",
			"--mute-audio",
			`--window-size=${VIEWPORT.width},${VIEWPORT.height}`,
			"--force-device-scale-factor=1",
			"about:blank",
		],
		{ stdio: ["ignore", "ignore", "pipe"], detached: process.platform !== "win32" },
	);
	child.stderr?.on("data", (chunk: Buffer) => {
		stderrChunks.push(chunk.toString());
		if (stderrChunks.length > 40) stderrChunks.shift();
	});

	let page: CdpPage | null = null;
	const close = async (): Promise<void> => {
		page?.close();
		killTree(child);
		await sleep(300);
		// Windows 上 chrome.exe 退出后文件句柄可能还占着一小会；删不掉不阻塞验收。
		for (let attempt = 0; attempt < 5; attempt += 1) {
			try {
				await rm(options.userDataDir, { recursive: true, force: true });
				return;
			} catch {
				await sleep(200);
			}
		}
	};

	try {
		const port = await waitForDevTools(join(options.userDataDir, "DevToolsActivePort"), child);
		const target = await findPageTarget(port);
		if (!target.webSocketDebuggerUrl) throw new Error("page target 没有 webSocketDebuggerUrl");
		page = await CdpPage.attach(target.webSocketDebuggerUrl);
		return { page, info, close };
	} catch (error) {
		await close();
		const tail = stderrChunks.join("").trim().slice(-2000);
		throw new Error(
			`启动 headless 浏览器失败：${error instanceof Error ? error.message : String(error)}${
				tail ? `\n浏览器 stderr 末尾：\n${tail}` : ""
			}`,
		);
	}
}

/** 读取 PNG 文件尺寸（基线比对用）。 */
export async function readPngInfo(path: string): Promise<{ width: number; height: number; bytes: number }> {
	const buffer = await readFile(path);
	const size = pngSize(buffer);
	return { ...size, bytes: buffer.length };
}
