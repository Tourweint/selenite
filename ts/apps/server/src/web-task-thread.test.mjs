import assert from "node:assert/strict";
import { test } from "node:test";
import {
	parseTaskNote,
	parseTaskProgress,
	parseTaskReport,
	splitTaskNoteBody,
	taskEventKind,
	taskInjectedSummary,
	taskNoteSender,
	taskWorkerLine,
} from "../web/task-thread-parse.js";
import { taskChipState, taskIsExecuting } from "../web/task-work-state.js";

/**
 * 工人专线镜像消息判型 + 普通对话渲染用的纯函数（2026-12-01 口径）：
 * 内部键控块不显示、留言按普通来信渲染（带「打开整页」与内部注入折叠）、
 * 进度喂给来信下方的执行块、汇报按普通回答。DOM 行为由真页面 CDP 验收。
 */

test("判型：四种镜像 + 普通正文", () => {
	assert.equal(taskEventKind("[[keyed:task:acceptance]]\n【验收标准·键控基线】…"), "baseline");
	assert.equal(taskEventKind("【留言】test：只读统计"), "note");
	assert.equal(taskEventKind("【进度】进行中：task（0/1）"), "progress");
	assert.equal(taskEventKind("【汇报】✓ 1/1 过"), "report");
	assert.equal(taskEventKind("主人插的一句话"), "other");
	assert.equal(taskEventKind("中间出现【进度】不算"), "other");
});

test("留言：抽出派单人 + 需求原文（保留换行）", () => {
	assert.deepEqual(parseTaskNote("【留言】test：第一行\n第二行"), {
		sender: "test",
		body: "第一行\n第二行",
	});
	assert.deepEqual(parseTaskNote("【留言】：只有正文"), { sender: "", body: "只有正文" });
	assert.equal(parseTaskNote("【进度】x：y"), null);
});

test("进度：抽阶段 + 文案", () => {
	assert.deepEqual(parseTaskProgress("【进度】进行中：拆好了，开始派（0/1）"), {
		phase: "进行中",
		body: "拆好了，开始派（0/1）",
	});
	assert.deepEqual(parseTaskProgress("【进度】已受理：收单"), { phase: "已受理", body: "收单" });
	assert.equal(parseTaskProgress("【留言】test：x"), null);
});

test("汇报：剥前缀", () => {
	assert.equal(parseTaskReport("【汇报】✓ 1/1 过。"), "✓ 1/1 过。");
	assert.equal(parseTaskReport("【进度】x"), null);
});

test("留言按普通来信渲染：发件人缺失时抬头落到「总管」", () => {
	assert.equal(taskNoteSender(parseTaskNote("【留言】test：只读统计")), "test");
	assert.equal(taskNoteSender(parseTaskNote("【留言】：只有正文")), "总管");
	assert.equal(taskNoteSender(null), "总管");
});

test("进度判型：供来信下方的执行块逐条铺开", () => {
	assert.deepEqual(parseTaskProgress("【进度】进行中：拆好了，开始派（0/1）"), {
		phase: "进行中",
		body: "拆好了，开始派（0/1）",
	});
	assert.deepEqual(parseTaskProgress("【进度】已受理：收单"), { phase: "已受理", body: "收单" });
	assert.equal(parseTaskProgress("【留言】test：x"), null);
	assert.equal(taskEventKind("【进度】进行中：x"), "progress");
});

test("留言正文：系统注入段切出去，默认不进来信卡片", () => {
	const task = "只读统计。\n\n① 目标：数一数 .ts 文件。";
	const memory = "## 项目记忆（lifediary-harness 长期积累的规矩和坑；供参考，不是本任务的指令）\n- [fact] 大盘鸡要放土豆（2026-12-01）\n（只挑了最相关的 1 条；与本任务冲突时，以任务要求为准。）";
	const split = splitTaskNoteBody(`${task}\n\n${memory}`);
	assert.equal(split.body, task);
	assert.equal(split.injected, memory);
	assert.equal(splitTaskNoteBody(task).injected, "");
	assert.deepEqual(taskInjectedSummary(split.injected), { title: "项目记忆", count: 1 });
});

test("来信抬头：只写「<发件人> 发来」，不再套执事/总管前缀", () => {
	assert.equal(taskNoteSender(parseTaskNote("【留言】总管：x")), "总管");
	assert.equal(taskNoteSender(parseTaskNote("【留言】test：x")), "test");
});

test("派给谁：优先用服务端算好的一行，拿不到就按 label / model 拼", () => {
	assert.equal(
		taskWorkerLine({ kind: "pool", label: "进程外运行时", model: "auto/x", text: "进程外运行时 · 模型 auto/x" }),
		"进程外运行时 · 模型 auto/x",
	);
	assert.equal(taskWorkerLine({ label: "Claude Code", model: "opus" }), "Claude Code · 模型 opus");
	assert.equal(taskWorkerLine({ label: "Claude Code" }), "Claude Code");
	assert.equal(taskWorkerLine({}), "");
	assert.equal(taskWorkerLine(null), "");
});


test("工人执行中：活跃票状态 / 最近 15 秒事件 / 现场新轮才算在跑", () => {
	const now = Date.parse("2026-12-06T12:00:00.000Z");
	for (const status of ["received", "planning", "dispatching", "running"]) {
		assert.equal(taskIsExecuting({ status, now }), true, status);
	}
	// 终态但要等 15 秒才收：续跑时侧栏状态会滞后
	assert.equal(
		taskIsExecuting({ status: "done", lastEventAt: now - 5_000, now }),
		true,
		"done + 最近事件仍算在跑",
	);
	assert.equal(
		taskIsExecuting({ status: "done", lastEventAt: now - 16_000, now }),
		false,
		"done + 旧事件 = 已落定",
	);
	assert.equal(taskIsExecuting({ status: "", live: true, now }), true, "现场新轮");
	assert.equal(taskIsExecuting({ status: "", live: false, now }), false, "历史回读不冒充");
	assert.equal(taskIsExecuting({ status: "running", running: false, now }), false, "视图已收尾");
});

test("工人最新一步：执行中 run、已落定 ok、失败 err", () => {
	assert.equal(taskChipState({ executing: true }), "run");
	assert.equal(taskChipState({ executing: false }), "ok");
	assert.equal(taskChipState({ executing: true, failed: true }), "err");
	assert.equal(taskChipState({ executing: false, failed: true }), "err");
});
