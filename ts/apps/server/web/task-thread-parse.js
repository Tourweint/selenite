/**
 * 任务线程（工人专线）镜像消息的判型（2026-11-30 用户拍板）。
 *
 * 服务端把派单镜像写成多条 assistant 正文（事实源不改）：
 *   `[[keyed:task:acceptance]] 【验收标准·键控基线】…`（压缩补回用的内部块）
 *   `【留言】<派单人>：<需求原文>`（总管 / 执事说的话）
 *   `【进度】<阶段>：<文案>`
 *   `【汇报】<结果>`
 * 这里只做纯解析，渲染交给 task-thread.js。
 */

export const TASK_PROGRESS_PREFIX = "【进度】";
export const TASK_NOTE_PREFIX = "【留言】";
export const TASK_REPORT_PREFIX = "【汇报】";
export const TASK_KEYED_ACCEPTANCE = "[[keyed:task:acceptance]]";

/** baseline | note | progress | report | other */
export function taskEventKind(text) {
	if (typeof text !== "string") return "other";
	const body = text.trimStart();
	if (body.startsWith(TASK_KEYED_ACCEPTANCE)) return "baseline";
	if (body.startsWith(TASK_NOTE_PREFIX)) return "note";
	if (body.startsWith(TASK_PROGRESS_PREFIX)) return "progress";
	if (body.startsWith(TASK_REPORT_PREFIX)) return "report";
	return "other";
}

/** `【留言】test：正文` → { sender: "test", body: "正文" }；没有冒号时 sender 为空。 */
export function parseTaskNote(text) {
		const body = String(text ?? "").trimStart();
	if (!body.startsWith(TASK_NOTE_PREFIX)) return null;
	const rest = body.slice(TASK_NOTE_PREFIX.length);
	const match = rest.match(/^\s*([^：:\n]{0,40})[：:]\s*([\s\S]*)$/u);
	if (!match) return { sender: "", body: rest.trim() };
	return { sender: (match[1] || "").trim(), body: (match[2] || "").trim() };
}

/** `【进度】进行中：拆好了` → { phase: "进行中", body: "拆好了" }。 */
export function parseTaskProgress(text) {
	const body = String(text ?? "").trimStart();
	if (!body.startsWith(TASK_PROGRESS_PREFIX)) return null;
	const rest = body.slice(TASK_PROGRESS_PREFIX.length);
	const match = rest.match(/^\s*([^：:\n]{0,24})[：:]\s*([\s\S]*)$/u);
	if (!match) return { phase: "", body: rest.trim() };
	return { phase: (match[1] || "").trim(), body: (match[2] || "").trim() };
}

/** `【汇报】正文` → 正文。 */
export function parseTaskReport(text) {
	const body = String(text ?? "").trimStart();
	if (!body.startsWith(TASK_REPORT_PREFIX)) return null;
	return body.slice(TASK_REPORT_PREFIX.length).trim();
}

/* ── 展示用纯函数（2026-11-30 工人专线改普通对话渲染）────────────
   渲染层只调用这几条，单测直接覆盖；不碰 DOM，也不猜服务端格式。 */

/** 来信抬头是谁：`【留言】` 里没写发件人时按「总管」。 */
export function taskNoteSender(parsed) {
	const sender = String(parsed?.sender || "").trim();
	return sender || "总管";
}

/**
 * 系统拼进 requirement 的内部段（2026-12-01）：目前只有派活时追加的「项目记忆」。
 * 只认已知标题——任务正文自己也可能用 `##`，不能见标题就切。
 */
const TASK_INTERNAL_HEADINGS = ["## 项目记忆（"];

/**
 * 把留言正文拆成「总管真正写的」与「系统注入」两段。
 * 注入段默认不进来信卡片（内联展开也不露），只在「打开整页」里折叠显示。
 */
export function splitTaskNoteBody(text) {
	const source = String(text ?? "");
	let cut = -1;
	for (const heading of TASK_INTERNAL_HEADINGS) {
		const index = source.indexOf(heading);
		if (index >= 0 && (cut < 0 || index < cut)) cut = index;
	}
	if (cut < 0) return { body: source.trim(), injected: "" };
	return {
		body: source.slice(0, cut).trim(),
		injected: source.slice(cut).trim(),
	};
}

/** 注入段的标题与条数（给「内部注入 · 项目记忆（N 条）」那行摘要用）。 */
export function taskInjectedSummary(injected) {
	const source = String(injected ?? "").trim();
	if (!source) return { title: "", count: 0 };
	const heading = /^##\s*([^（(\n]+)[（(]/.exec(source);
	const count = source.split("\n").filter((line) => /^\s*-\s*\[/.test(line)).length;
	return { title: (heading?.[1] || "内部注入").trim(), count };
}

/**
 * 来信 meta 行后补的一小段「派给谁」：优先用服务端算好的一行 `worker.text`
 * （`执行器池 · 模型 X · 全权`）；拿不到就按 label / model 拼；都没有返回空串。
 */
export function taskWorkerLine(worker) {
	if (!worker) return "";
	const text = String(worker.text || "").trim();
	if (text) return text;
	const label = String(worker.label || "").trim();
	const model = String(worker.model || "").trim();
	if (!label && !model) return "";
	return [label, model ? `模型 ${model}` : ""].filter(Boolean).join(" · ");
}
