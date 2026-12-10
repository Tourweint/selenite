/**
 * 合成上下文消息的判型与清理（2026-11-30 最终口径）。
 *
 * 后台唤醒 / 定时轮会把一段内部指令当作 user 消息落库（服务端事实源不改）。
 * 新口径：**不要再做成胶囊**，而是当成"工人/后台任务发来的一条普通来信"：
 *   - 作者：能认出工单时写「工人 · <ticketId>」，否则「后台任务」；
 *   - 正文：只留清理过的汇报，去掉所有 `[Scheduled run context]` /
 *     `[Delegation wake context]` 等中括号前缀，不展示原文；
 *   - 没有汇报的唤醒不显示（不制造空白消息）。
 *
 * 这里只做纯判型 / 清理，DOM 合并（把上面那条 assistant 汇报镜像吃进来）
 * 在 chat-thread 里做。刻意只认"以……开头"：正文中间出现同样字样（比如主人
 * 贴了一段日志）不算；`[插话]` 是真实用户内容，不在本规则里。
 */

const CONTEXT_HEADER =
	/^\s*\[(Scheduled run|Delegation wake|Background job wake|Agent message wake|Escalation wake) context\]\s*$/;

const CONTEXT_PREFIXES = [
	"[Scheduled run context]",
	"[Delegation wake context]",
	"[Background job wake context]",
	"[Agent message wake context]",
	"[Escalation wake context]",
];

/** 唤醒正文里"从这里开始是给主人看的汇报"的分节标题。 */
const REPORT_MARKERS = ["本批终态：", "本批消息：", "本批任务：", "来信：", "本批上报："];

const KIND_BY_HEADER = {
	"Scheduled run": "scheduled",
	"Delegation wake": "delegation",
	"Background job wake": "background",
	"Agent message wake": "agent",
	"Escalation wake": "escalation",
};

/** 这条 user 正文是不是合成的后台任务上下文。 */
export function isSyntheticContextText(text) {
	if (typeof text !== "string") return false;
	const body = text.trimStart();
	return CONTEXT_PREFIXES.some((prefix) => body.startsWith(prefix));
}

/**
 * 清理唤醒正文。返回 `{ kind, body, ticketIds }`；不是合成上下文返回 null。
 * `body` 为空 = 这次唤醒没有汇报，调用方应完全不渲染（不要空白气泡）。
 */
export function syntheticContextClean(text) {
	if (!isSyntheticContextText(text)) return null;
	const blocks = splitContextBlocks(text);
	if (blocks.length === 0) return null;

	const reportBodies = [];
	const plainBodies = [];
	for (const block of blocks) {
		const lines = block.lines.filter((line) => line.trim() && !isTurnAuthority(line));
		const markerIndex = lines.findIndex((line) =>
			REPORT_MARKERS.some((marker) => line.trim() === marker),
		);
		if (markerIndex >= 0) {
			const report = cleanReportLines(lines.slice(markerIndex + 1)).join("\n");
			if (report) reportBodies.push(report);
		} else if (block.kind === "scheduled") {
			// 定时轮到点让模型做事的正文：没有工单汇报，也要让主人看见"后台任务发来"。
			const plain = cleanBracketMarkers(lines.join("\n")).trim();
			if (plain) plainBodies.push(plain);
		}
	}

	const body = reportBodies.length > 0 ? reportBodies.join("\n\n") : plainBodies.join("\n");
	return {
		kind: blocks[0].kind,
		body,
		ticketIds: taskTicketIdsOfText(text),
	};
}

/**
 * `【任务 t-2026... · 前端】已完成：…` 这种 assistant 汇报镜像 → 正文。
 * 不是镜像返回 null；正文为空也返回 null。
 */
export function taskReportMirrorBody(text) {
	if (typeof text !== "string") return null;
	const trimmed = text.trimStart();
	if (!trimmed.startsWith("【任务")) return null;
	const body = cleanBracketMarkers(trimmed.replace(/^【任务[^】]*】\s*/, "")).trim();
	return body || null;
}

/**
 * 汇报正文：在 `taskReportMirrorBody()` 之上再剥掉终态前缀
 * （`已完成：` / `未完成：` / `派单失败：` / `已中止：` …）。
 * 页面所有 `【任务 …】` 的 assistant 镜像都走这里，不再按普通回答渲染。
 */
export function taskReportBody(text) {
	const body = taskReportMirrorBody(text);
	if (!body) return null;
	const cleaned = body
		.replace(/^(已完成|未完成|派单失败|已中止|已取消|失败|中止|取消)\s*[：:]\s*/, "")
		.trim();
	return cleaned || null;
}

/** 从 `【任务 t-2026...】` / `- 单 3f2a91（done）` 里抽工单 id（可能出现多个，按出现顺序去重）。 */
export function taskTicketIdsOfText(text) {
	if (typeof text !== "string") return [];
	const ids = [];
	const push = (raw) => {
		const id = String(raw || "").trim();
		if (id && !ids.includes(id)) ids.push(id);
	};
	for (const match of text.matchAll(/【任务\s+([^】\s·]+)/g)) {
		push(match[1]);
	}
	// buildWakePrompt 的单行是 `- 会话 3f2a91（done）：…`（旧版 `- 单 3f2a91` 仍认），
	// 不是 `【任务 …】`；只认"单 / 会话 + 至少 6 位十六进制 / t- 开头"，
	// 避免把 `- 单 5 块钱` 这种正文当工单。
	for (const match of text.matchAll(/^\s*-\s*(?:单|会话)\s+(t-[\w-]+|[0-9a-f]{6,})/gm)) {
		push(match[1]);
	}
	// 同一条单可能同时出现短号（唤醒头 `- 会话 3f2a91`）与全号（`【任务 t-3f2a91ffffff】`）：
	// 有全号就不要短号，author 才能显示完整 ticketId。
	const fullIds = ids.filter((id) => !/^[0-9a-f]{6,}$/.test(id));
	return ids.filter((id) => !/^[0-9a-f]{6,}$/.test(id) || !fullIds.some((full) => full.startsWith(`t-${id}`)));
}

function splitContextBlocks(text) {
	const blocks = [];
	let current = null;
	for (const line of String(text).replace(/\r\n/g, "\n").split("\n")) {
		const match = line.match(CONTEXT_HEADER);
		if (match) {
			current = { kind: KIND_BY_HEADER[match[1]] || "background", lines: [] };
			blocks.push(current);
			continue;
		}
		if (current) current.lines.push(line);
	}
	return blocks;
}

function isTurnAuthority(line) {
	return line.trim().toLowerCase() === "turnauthority: autonomous";
}

function cleanReportLines(lines) {
	const out = [];
	for (const line of lines) {
		const cleaned = cleanReportLine(line);
		if (!cleaned) continue;
		// 汇报行下面的「落点：」「续接：」「终止：」不是"汇报"本身，去掉；
		// 但保留上一行，免得把可读结果也吞掉。
		if (/^(落点|续接|终止)[：:]/.test(cleaned)) continue;
		out.push(cleaned);
	}
	return out;
}

function cleanReportLine(line) {
	return cleanBracketMarkers(String(line || "").replace(/^[-*\s]+/, ""))
		.replace(/^(?:单|会话|任务|来自执事)\s+[^：:]*[：:]\s*/, "")
		.trim();
}

function cleanBracketMarkers(text) {
	return String(text || "")
		.replace(/【[^】]*】/g, "")
		.replace(/\[[^\]]*\]/g, "")
		.replace(/[ \t]+\n/g, "\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}
