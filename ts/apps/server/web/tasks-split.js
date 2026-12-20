/**
 * 阶段 2.7 自动拆解（半自动）前端入口（2026-12-20）。
 *
 * 唯一入口：新建任务草稿页的「拆解」chip（默认关）。
 * - 关（默认）= 原行为逐字节不变（composer-send 直走 submitDraftTask）；
 * - 开 = 发送走「生成拆解建议 → 渲染建议卡 → 人确认后建票」，不建票、不切会话；
 * - 建议卡渲染在对话区线程位置，复用现有卡片语言；勾选 / 编辑 / 依赖 / 确认 / 取消都在卡上；
 * - 取消恢复原文到输入框（保留 splitMode）；刷新按草稿 splitSuggestionId 恢复；
 * - 纯函数在 split-suggest-view.js（node --test 覆盖）。
 */

import { addError } from "./chat-notice.js";
import { discardDraftTask, openConversation, setDraftTaskSplit } from "./chat-open.js";
import { mainDrafts } from "./composer-drafts.js";
import { syncSendEnabled } from "./composer-send.js";
import { el } from "./dom.js";
import { request } from "./net.js";
import { resize } from "./plus-menu.js";
import { updateHomeMode } from "./shell.js";
import { go } from "./route.js";
import { state } from "./state.js";
import { toast } from "./ui-atoms.js";
import {
	applySuggestionEdit,
	applySuggestionToggle,
	cancelRestoreRequirement,
	createEditItems,
	normalizeSuggestionForCommit,
	restoreDraftAction,
	suggestionCardView,
	validateEditedSuggestion,
} from "./split-suggest-view.js";

const CARD_ID = "split-suggest-card";

let currentSuggestion = null;
let editItems = [];
let cardBusy = false;
let requestBusy = false;

function splitDisabled() {
	return state.capabilities.splitSuggest === false;
}

function errorTextOf(data, status) {
	const error = typeof data?.error === "string" ? data.error : "";
	if (error === "model_unavailable") return "没有可用模型：先到设置里配置供应商与模型，再拆解。";
	if (error === "suggestion_generation_failed") return "拆解建议没生成出来，请稍后再试。";
	if (error === "split_suggest_disabled") return "自动拆解未开启。";
	if (error === "suggestion_expired") return "拆解建议已过期，请重新生成。";
	if (error === "suggestion_already_committed") return "这条建议已经确认建票。";
	if (error === "suggestion_not_pending") return "这条建议已取消或已失败，请重新拆解。";
	if (error === "ticket_creation_failed") return "建票失败，请稍后重新拆解。";
	if (error === "dispatch_disabled") return "派活未开启。";
	if (error === "storage_unavailable") return "本地存储不可用，请稍后再试。";
	if (typeof data?.message === "string" && data.message.trim()) return data.message.trim();
	if (status === 403) return "鉴权失败";
	return `请求失败（HTTP ${status}）`;
}

function restoreInput(text) {
	if (!el.input) return;
	const value = typeof text === "string" ? text : "";
	if (value) el.input.value = value;
	resize();
	syncSendEnabled();
	mainDrafts.saveNow();
}

function removeCard() {
	const card = document.getElementById(CARD_ID);
	if (card) card.remove();
	if (el.empty) el.empty.hidden = false;
	if (card) updateHomeMode({ animate: false });
}

function clearCurrentSuggestion() {
	removeCard();
	currentSuggestion = null;
	editItems = [];
	cardBusy = false;
}

function setCardError(text) {
	const card = document.getElementById(CARD_ID);
	if (!card) return;
	const node = card.querySelector(".ss-error");
	if (!node) return;
	node.textContent = text || "";
	node.hidden = !text;
}

function updateCardBusy() {
	const card = document.getElementById(CARD_ID);
	if (!card) return;
	for (const button of card.querySelectorAll("button, input, textarea")) {
		if (button.dataset) button.disabled = cardBusy;
	}
}

function buildItemEditor(viewItem, index) {
	const article = document.createElement("article");
	article.className = "ss-item";
	if (!viewItem.checked) article.classList.add("is-off");

	const head = document.createElement("label");
	head.className = "ss-check";
	const checkbox = document.createElement("input");
	checkbox.type = "checkbox";
	checkbox.checked = viewItem.checked !== false;
	checkbox.addEventListener("change", () => {
		if (cardBusy) return;
		editItems = applySuggestionToggle(editItems, viewItem.draftId, checkbox.checked);
		renderCard();
	});
	const checkLabel = document.createElement("span");
	checkLabel.textContent = `纳入本次建票（子任务 ${index + 1}）`;
	head.append(checkbox, checkLabel);
	article.append(head);

	const field = (labelText, key, element) => {
		const label = document.createElement("label");
		label.className = "ss-field";
		const span = document.createElement("span");
		span.textContent = labelText;
		element.value = viewItem[key] || "";
		element.disabled = cardBusy;
		element.addEventListener("input", () => {
			editItems = applySuggestionEdit(editItems, viewItem.draftId, {
				[key]: element.value,
			});
		});
		label.append(span, element);
		return label;
	};

	const titleInput = document.createElement("input");
	titleInput.type = "text";
	titleInput.className = "ss-input";
	titleInput.maxLength = 80;
	article.append(field("标题", "title", titleInput));

	const instructionArea = document.createElement("textarea");
	instructionArea.className = "ss-textarea";
	instructionArea.rows = 2;
	instructionArea.maxLength = 4000;
	article.append(field("执行要求", "instruction", instructionArea));

	const doneInput = document.createElement("input");
	doneInput.type = "text";
	doneInput.className = "ss-input";
	doneInput.maxLength = 500;
	article.append(field("完成标准", "doneWhen", doneInput));

	const writes = document.createElement("div");
	writes.className = "ss-writes";
	writes.textContent = viewItem.writes?.length ? `预计写入：${viewItem.writes.join("、")}` : "预计写入：无";
	article.append(writes);

	const deps = document.createElement("div");
	deps.className = "ss-deps";
	const depsLabel = document.createElement("span");
	depsLabel.className = "ss-deps-label";
	depsLabel.textContent = "依赖（只能选排在前面且已勾选的）";
	deps.append(depsLabel);
	const candidates = Array.isArray(viewItem.dependencyCandidates) ? viewItem.dependencyCandidates : [];
	if (candidates.length === 0) {
		const none = document.createElement("span");
		none.className = "ss-deps-none";
		none.textContent = "无可选前置项";
		deps.append(none);
	} else {
		for (const candidate of candidates) {
			const label = document.createElement("label");
			label.className = "ss-dep-option";
			const box = document.createElement("input");
			box.type = "checkbox";
			box.checked = (viewItem.dependsOn || []).includes(candidate.draftId);
			box.disabled = cardBusy;
			box.addEventListener("change", () => {
				const current = new Set(
					(editItems.find((item) => item.draftId === viewItem.draftId)?.dependsOn || []),
				);
				if (box.checked) current.add(candidate.draftId);
				else current.delete(candidate.draftId);
				editItems = applySuggestionEdit(editItems, viewItem.draftId, {
					dependsOn: [...current],
				});
			});
			const text = document.createElement("span");
			text.textContent = candidate.title || candidate.draftId.slice(0, 8);
			label.append(box, text);
			deps.append(label);
		}
	}
	article.append(deps);
	return article;
}

function renderCard() {
	if (!currentSuggestion) return;
	const view = suggestionCardView(currentSuggestion, editItems);
	let card = document.getElementById(CARD_ID);
	if (!card) {
		card = document.createElement("section");
		card.id = CARD_ID;
		card.className = "split-suggest-card";
		card.setAttribute("aria-label", "拆解建议");
		el.thread.append(card);
	}
	card.replaceChildren();
	if (el.empty) el.empty.hidden = true;
	updateHomeMode({ animate: false });

	const head = document.createElement("header");
	head.className = "ss-head";
	const title = document.createElement("div");
	title.className = "ss-title";
	const titleText = document.createElement("span");
	titleText.textContent = "拆解建议";
	const badge = document.createElement("span");
	badge.className = "ss-badge";
	badge.textContent = `建议并发 ${view.estimatedConcurrency}`;
	title.append(titleText, badge);
	const req = document.createElement("p");
	req.className = "ss-req";
	req.textContent = `原始需求：${view.requirement}`;
	head.append(title, req);
	card.append(head);

	if (view.risks.length > 0) {
		const risks = document.createElement("ul");
		risks.className = "ss-risks";
		for (const risk of view.risks) {
			const li = document.createElement("li");
			li.textContent = risk;
			risks.append(li);
		}
		card.append(risks);
	}

	const itemsHost = document.createElement("div");
	itemsHost.className = "ss-items";
	view.items.forEach((item, index) => {
		itemsHost.append(buildItemEditor(item, index));
	});
	card.append(itemsHost);

	const error = document.createElement("p");
	error.className = "ss-error";
	error.hidden = true;
	card.append(error);

	const actions = document.createElement("footer");
	actions.className = "ss-actions";
	const commitButton = document.createElement("button");
	commitButton.type = "button";
	commitButton.className = "btn-primary ss-commit";
	commitButton.textContent = "确认建票";
	commitButton.addEventListener("click", () => void commitCurrentSuggestion());
	const cancelButton = document.createElement("button");
	cancelButton.type = "button";
	cancelButton.className = "ghost";
	cancelButton.textContent = "取消";
	cancelButton.addEventListener("click", () => void cancelCurrentSuggestion());
	actions.append(commitButton, cancelButton);
	card.append(actions);
	updateCardBusy();
}

function clearSuggestionDraftBits(requirement = "") {
	if (!state.draftTask) return;
	setDraftTaskSplit({
		splitSuggestionId: "",
		splitRequirement: requirement,
	});
}

async function commitCurrentSuggestion() {
	if (cardBusy || !currentSuggestion || splitDisabled()) return;
	const validation = validateEditedSuggestion(editItems);
	if (!validation.ok) {
		setCardError(validation.error);
		return;
	}
	setCardError("");
	cardBusy = true;
	updateCardBusy();
	const suggestion = currentSuggestion;
	const requirement =
		cancelRestoreRequirement(suggestion) || state.draftTask?.splitRequirement || "";
	try {
		const response = await request(
			`/api/v1/agent/orchestration/suggestions/${encodeURIComponent(suggestion.suggestionId)}/commit`,
			{
				method: "POST",
				body: JSON.stringify({ items: normalizeSuggestionForCommit(editItems) }),
				timeoutMs: 30000,
			},
		);
		const data = await response.json().catch(() => ({}));
		if (response.ok && data?.ok) {
			clearCurrentSuggestion();
			state.ticketsFetchedAt = 0;
			discardDraftTask();
			toast("已确认建票");
			if (data.conversationId) {
				void openConversation(data.conversationId, { force: true });
			} else {
				go("tasks");
			}
			return;
		}
		const error = typeof data?.error === "string" ? data.error : "";
		if (response.status === 410 || error === "suggestion_expired") {
			clearCurrentSuggestion();
			clearSuggestionDraftBits(requirement);
			restoreInput(requirement);
			addError("拆解建议已过期，请重新生成。");
			return;
		}
		if (error === "suggestion_already_committed") {
			clearCurrentSuggestion();
			if (state.draftTask) discardDraftTask();
			state.ticketsFetchedAt = 0;
			toast("这条建议已经确认建票");
			go("tasks");
			return;
		}
		if (error === "suggestion_not_pending") {
			clearCurrentSuggestion();
			clearSuggestionDraftBits(requirement);
			restoreInput(requirement);
			addError("这条建议已取消或已失败，请重新拆解。");
			return;
		}
		if (error === "ticket_creation_failed") {
			clearCurrentSuggestion();
			clearSuggestionDraftBits(requirement);
			restoreInput(requirement);
			addError(errorTextOf(data, response.status));
			return;
		}
		if (response.status === 400) {
			setCardError(errorTextOf(data, response.status));
			return;
		}
		addError(errorTextOf(data, response.status));
	} catch (caught) {
		addError(
			`建票失败：${caught?.message === "forbidden" ? "鉴权失败" : caught?.message || "网络错误"}`,
		);
	} finally {
		cardBusy = false;
		updateCardBusy();
	}
}

async function cancelCurrentSuggestion({ restore = true, keepDraftBits = false } = {}) {
	if (cardBusy || !currentSuggestion) return;
	const suggestion = currentSuggestion;
	const requirement =
		cancelRestoreRequirement(suggestion) || state.draftTask?.splitRequirement || "";
	cardBusy = true;
	updateCardBusy();
	try {
		// best-effort：网络失败也继续本地收口（关闭卡片、恢复原文）。
		await request(
			`/api/v1/agent/orchestration/suggestions/${encodeURIComponent(suggestion.suggestionId)}/cancel`,
			{ method: "POST" },
		).catch(() => undefined);
	} finally {
		clearCurrentSuggestion();
		if (!keepDraftBits) clearSuggestionDraftBits(requirement);
		if (restore) restoreInput(requirement);
		cardBusy = false;
	}
}

/**
 * 生成拆解建议（composer-send 的 draftTask 分支在 splitMode 开启时调）：
 * 成功渲染建议卡并写 splitSuggestionId；失败返回 false（调用方把原文放回输入框）。
 */
export async function requestSplitSuggestion(requirement) {
	const text = String(requirement ?? "").trim();
	if (!text || requestBusy || splitDisabled()) return false;
	const draft = state.draftTask;
	if (!draft) return false;
	requestBusy = true;
	toast("正在拆解…");
	try {
		const override = draft.override || {};
		const pickerOn = state.capabilities.taskExecutorPicker !== false;
		const body = {
			requirement: text,
			...(draft.projectId ? { project: draft.projectId } : {}),
			...(pickerOn
				? {
						...(override.executor ? { executor: override.executor } : {}),
						...(override.model ? { model: override.model } : {}),
						...(override.providerId ? { providerId: override.providerId } : {}),
					}
				: {}),
		};
		const response = await request("/api/v1/agent/orchestration/suggestions", {
			method: "POST",
			body: JSON.stringify(body),
			timeoutMs: 35000,
		});
		// 等待期间草稿被切走 / 丢弃：不要把结果渲染到新状态。
		if (!state.draftTask || state.draftTask !== draft) return false;
		const data = await response.json().catch(() => ({}));
		if (!response.ok || !data?.ok || !data?.suggestion) {
			addError(errorTextOf(data, response.status));
			return false;
		}
		const suggestion = data.suggestion;
		if (!Array.isArray(suggestion.items) || suggestion.items.length === 0) {
			addError("拆解建议没有可用子任务，请稍后再试。");
			return false;
		}
		currentSuggestion = suggestion;
		editItems = createEditItems(suggestion);
		setDraftTaskSplit({
			splitSuggestionId: suggestion.suggestionId,
			splitRequirement: text,
		});
		renderCard();
		return true;
	} catch (caught) {
		if (!state.draftTask || state.draftTask !== draft) return false;
		addError(
			`拆解失败：${caught?.message === "forbidden" ? "鉴权失败" : caught?.message || "网络错误"}`,
		);
		return false;
	} finally {
		requestBusy = false;
	}
}

/**
 * 刷新恢复：草稿带 splitSuggestionId 时 GET 建议；按状态走 show-card / restore-input /
 * navigate / clear（404 / 410 清掉 splitSuggestionId 并尽量恢复原文）。
 */
export async function resumeDraftSplitSuggestion() {
	const draft = state.draftTask;
	if (!draft || !draft.splitSuggestionId) return;
	if (splitDisabled()) {
		setDraftTaskSplit({ splitMode: false, splitSuggestionId: "", splitRequirement: "" });
		clearCurrentSuggestion();
		return;
	}
	const suggestionId = draft.splitSuggestionId;
	const fallbackRequirement = draft.splitRequirement || "";
	try {
		const response = await request(
			`/api/v1/agent/orchestration/suggestions/${encodeURIComponent(suggestionId)}`,
		);
		const data = await response.json().catch(() => ({}));
		if (response.ok && data?.ok && data?.suggestion) {
			const action = restoreDraftAction(data.suggestion);
			if (action.action === "show-card") {
				currentSuggestion = data.suggestion;
				editItems = createEditItems(data.suggestion);
				setDraftTaskSplit({
					splitRequirement: data.suggestion.requirement || fallbackRequirement,
				});
				renderCard();
				return;
			}
			if (action.action === "restore-input") {
				const requirement = action.requirement || fallbackRequirement;
				clearCurrentSuggestion();
				clearSuggestionDraftBits(requirement);
				restoreInput(requirement);
				return;
			}
			if (action.action === "navigate") {
				clearCurrentSuggestion();
				const ticketId = action.ticketId;
				if (state.draftTask) discardDraftTask();
				state.ticketsFetchedAt = 0;
				if (ticketId) void openConversation(`task-${ticketId}`, { force: true });
				else go("tasks");
				return;
			}
			clearCurrentSuggestion();
			setDraftTaskSplit({ splitSuggestionId: "" });
			return;
		}
		if (response.status === 404 || response.status === 410) {
			clearCurrentSuggestion();
			clearSuggestionDraftBits(fallbackRequirement);
			if (fallbackRequirement) restoreInput(fallbackRequirement);
			return;
		}
		// 网络 / 5xx：保留草稿里的 suggestionId，下次刷新再试。
	} catch {
		/* 网络错误：同上，保留草稿 */
	}
}

function syncChip() {
	const wrap = document.getElementById("draft-split-chip");
	const trigger = document.getElementById("draft-split-trigger");
	if (!wrap || !trigger) return;
	const visible = Boolean(state.draftTask) && !splitDisabled();
	wrap.hidden = !visible;
	const on = state.draftTask?.splitMode === true && !splitDisabled();
	trigger.setAttribute("aria-pressed", on ? "true" : "false");
	trigger.classList.toggle("is-on", on);
	trigger.disabled = splitDisabled();
}

function cleanupWhenDisabled() {
	if (!splitDisabled()) return;
	clearCurrentSuggestion();
	const draft = state.draftTask;
	if (
		draft &&
		(draft.splitMode || draft.splitSuggestionId || draft.splitRequirement)
	) {
		setDraftTaskSplit({ splitMode: false, splitSuggestionId: "", splitRequirement: "" });
	}
}

/** 挂「拆解」chip（app.js 启动调一次）：绑定触发按钮 + 草稿/能力变化同步。 */
export function mountDraftSplitChip() {
	const trigger = document.getElementById("draft-split-trigger");
	if (!trigger) return;
	trigger.addEventListener("click", () => {
		if (!state.draftTask || splitDisabled()) return;
		const next = state.draftTask.splitMode !== true;
		setDraftTaskSplit({ splitMode: next });
	});
	window.addEventListener("drafttaskchange", () => {
		if (!state.draftTask) clearCurrentSuggestion();
		cleanupWhenDisabled();
		syncChip();
	});
	window.addEventListener("capabilitieschange", () => {
		cleanupWhenDisabled();
		syncChip();
	});
	cleanupWhenDisabled();
	syncChip();
}
