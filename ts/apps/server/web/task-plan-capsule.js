/**
 * 目标卡胶囊（2026-12-15，ZCode 式：输入框上方胶囊 + 点开任务列表）。
 *
 * 数据来自 `GET /api/v1/agent/chat/task-*\/messages` 响应顶层可选 `taskPlan`
 * （`{ steps: [{ text, status: "todo|doing|done" }] }`，由服务端从执行 transcript
 * 原始 entries 的最新合法 `write_plan` 提取）；chat-open 在首屏与每次 live watch
 * 响应里调用 `applyTaskTranscriptState()` 喂进来，不再读 `/work`。
 * - 只在 `task-*` 会话且 `steps` 非空时出现；离开 task-* / 切会话清掉。
 * - 胶囊显示「待办 · 已完成/总数」+ 状态词（有 doing → 处理中；全 done → 已完成；
 *   否则 → 待处理）；点开向上弹出步骤列表，done 打勾加删除线、doing 进行中转圈、
 *   todo 空心圆，打开时自动滚到进行中项。
 * - 回滚：`localStorage["lifediary.taskPlanCapsule"] = "0"` → 胶囊隐藏（不再有
 *   旧消息流目标卡；旧工作视图已删，回滚只关闭胶囊显示）。
 */

import { el } from "./dom.js";
import { state } from "./state.js";

const KEY_PLAN_CAPSULE = "lifediary.taskPlanCapsule";

/** 目标卡胶囊是否开启（默认开；`"0"` 回滚到不显示胶囊，也不画旧消息流目标卡）。 */
export function taskPlanCapsuleEnabled() {
	try {
		return globalThis.localStorage?.getItem(KEY_PLAN_CAPSULE) !== "0";
	} catch {
		return true;
	}
}

function normalizeSteps(plan) {
	const steps = Array.isArray(plan?.steps) ? plan.steps : [];
	return steps.map((step) => {
		const status = step?.status === "done" || step?.status === "doing" ? step.status : "todo";
		return { text: String(step?.text || ""), status };
	});
}

/** 胶囊展示所需的纯模型（单测直接测）。 */
export function planCapsuleModel(plan) {
	const steps = normalizeSteps(plan);
	const total = steps.length;
	const done = steps.filter((step) => step.status === "done").length;
	const hasDoing = steps.some((step) => step.status === "doing");
	const statusWord = total === 0 ? "" : hasDoing ? "处理中" : done === total ? "已完成" : "待处理";
	return {
		steps,
		total,
		done,
		statusWord,
		label: total === 0 ? "" : `待办 · ${done}/${total}`,
	};
}

/** `{ conversationId, signature, model, open }`；null = 无 plan / 离开 task 会话。 */
let capsule = null;

const DONE_SVG =
	'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m20 6-11 11-5-5"/></svg>';

function popItemOf(step) {
	const item = document.createElement("div");
	item.className = `task-plan-pop-item is-${step.status}`;
	item.dataset.status = step.status;
	item.setAttribute("role", "option");
	const icon = document.createElement("span");
	icon.className = "task-plan-pop-icon";
	if (step.status === "done") {
		icon.innerHTML = DONE_SVG;
	} else if (step.status === "doing") {
		const spin = document.createElement("span");
		spin.className = "task-plan-pop-spin";
		spin.setAttribute("aria-hidden", "true");
		icon.append(spin);
	} else {
		const circle = document.createElement("span");
		circle.className = "task-plan-pop-circle";
		circle.setAttribute("aria-hidden", "true");
		icon.append(circle);
	}
	const text = document.createElement("span");
	text.className = "task-plan-pop-text";
	text.textContent = step.text;
	item.append(icon, text);
	return item;
}

function scrollDoingIntoView() {
	const pop = el.taskPlanCapsulePop;
	if (!pop || !capsule) return;
	if (!capsule.model.steps.some((step) => step.status === "doing")) return;
	const doing = typeof pop.querySelector === "function" ? pop.querySelector(".task-plan-pop-item.is-doing") : null;
	if (!doing) return;
	const run = () => {
		if (typeof doing.scrollIntoView === "function") {
			doing.scrollIntoView({ block: "nearest" });
		} else if (typeof pop.clientHeight === "number" && typeof doing.offsetTop === "number") {
			pop.scrollTop = Math.max(0, doing.offsetTop - pop.clientHeight / 2);
		}
	};
	if (typeof globalThis.requestAnimationFrame === "function") globalThis.requestAnimationFrame(run);
	else run();
}

function renderPopContent() {
	const pop = el.taskPlanCapsulePop;
	if (!pop || !capsule) return;
	pop.replaceChildren(...capsule.model.steps.map((step) => popItemOf(step)));
}

function syncCapsuleDom() {
	const wrap = el.taskPlanCapsuleWrap;
	const button = el.taskPlanCapsule;
	const label = el.taskPlanCapsuleLabel;
	const statusEl = el.taskPlanCapsuleState;
	const pop = el.taskPlanCapsulePop;
	if (!wrap || !button) return;
	const visible =
		Boolean(capsule) &&
		taskPlanCapsuleEnabled() &&
		String(state.conversationId || "") === capsule.conversationId &&
		capsule.model.total > 0;
	if (!visible) {
		wrap.hidden = true;
		button.setAttribute("aria-expanded", "false");
		if (pop) {
			pop.hidden = true;
			pop.classList.remove("pop-open");
		}
		if (capsule) capsule.open = false;
		return;
	}
	wrap.hidden = false;
	if (label) label.textContent = capsule.model.label;
	if (statusEl) statusEl.textContent = capsule.model.statusWord;
	button.setAttribute("aria-expanded", String(capsule.open));
	if (pop) {
		pop.hidden = !capsule.open;
		if (capsule.open) pop.classList.add("pop-open");
		else pop.classList.remove("pop-open");
	}
}

function setOpen(open) {
	if (!capsule) return;
	capsule.open = Boolean(open) && taskPlanCapsuleEnabled();
	syncCapsuleDom();
	if (capsule.open) scrollDoingIntoView();
}

/**
 * plan 到达 / 更新：存下当前会话的 plan 并刷新胶囊；空 plan 或非 task 会话隐藏。
 * @param {string} conversationId 当前会话 id（应形如 `task-...`）
 * @param {{ steps?: { text?: string, status?: string }[] } | null} plan
 */
export function updateTaskPlanCapsule(conversationId, plan) {
	const conv = String(conversationId || "");
	const model = planCapsuleModel(plan);
	if (!taskPlanCapsuleEnabled() || !conv.startsWith("task-") || model.total === 0) {
		capsule = null;
		syncCapsuleDom();
		return;
	}
	const signature = JSON.stringify(model.steps);
	if (capsule && capsule.conversationId === conv && capsule.signature === signature) {
		capsule.model = model;
		syncCapsuleDom();
		return;
	}
	const keepOpen = Boolean(capsule && capsule.conversationId === conv && capsule.open);
	capsule = { conversationId: conv, signature, model, open: keepOpen };
	renderPopContent();
	syncCapsuleDom();
	if (capsule.open) scrollDoingIntoView();
}

/** 切会话 / 新建 / 回滚：清掉胶囊状态并隐藏。 */
export function clearTaskPlanCapsule() {
	capsule = null;
	syncCapsuleDom();
}

/* ── 事件 ───────────────────────────────────────────────── */

el.taskPlanCapsule?.addEventListener("click", (event) => {
	event?.stopPropagation?.();
	if (!capsule) return;
	setOpen(!capsule.open);
});

el.taskPlanCapsulePop?.addEventListener("click", (event) => {
	event?.stopPropagation?.();
});

document.addEventListener?.("pointerdown", (event) => {
	if (!capsule?.open) return;
	const wrap = el.taskPlanCapsuleWrap;
	const target = event?.target;
	if (wrap && target && typeof wrap.contains === "function" && wrap.contains(target)) return;
	setOpen(false);
});

document.addEventListener?.("keydown", (event) => {
	if (event?.key === "Escape" && capsule?.open) setOpen(false);
});
