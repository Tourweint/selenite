import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { taskChatTitle } from "./task-chat-owner.ts";
import {
	sanitizeTaskTitle,
	saveTaskTitle,
	scheduleTaskTitle,
	taskTitleAutoEnabled,
	TASK_TITLE_MAX,
} from "./task-title.ts";

/**
 * 派活任务自动标题（2026-12-17）：测纯函数（清洗 / 落盘 / 读取优先）与两条不调模型的路径
 * （开关关、faux）。真模型调用不在单测里跑。
 */

function tempWorkRoot(): string {
	return mkdtempSync(join(tmpdir(), "lifediary-task-title-"));
}

function writeTicket(workRoot: string, id: string, extra: Record<string, unknown> = {}): string {
	const dir = join(workRoot, id);
	mkdirSync(dir, { recursive: true });
	const file = join(dir, "ticket.json");
	writeFileSync(
		file,
		JSON.stringify(
			{
				id,
				prompt: "【目标】\n把登录页按钮对齐",
				status: "received",
				created_at: "2026-12-17T00:00:00.000Z",
				updated_at: "2026-12-17T00:00:00.000Z",
				options: {},
				...extra,
			},
			null,
			2,
		),
		"utf8",
	);
	return file;
}

test("标题清洗：取第一行、压空格、去包裹符号与「标题：」前缀、去句尾标点、超长截断", () => {
	assert.equal(sanitizeTaskTitle("把登录页按钮对齐"), "把登录页按钮对齐");
	assert.equal(sanitizeTaskTitle("「重做简历」\n第二行不要"), "重做简历");
	assert.equal(sanitizeTaskTitle('**"整理纪要。"**'), "整理纪要");
	assert.equal(sanitizeTaskTitle("标题：修复首页滑动"), "修复首页滑动");
	assert.equal(sanitizeTaskTitle("  多个   空格\t压掉  "), "多个 空格 压掉");
	assert.equal(sanitizeTaskTitle(`- 列表符号开头${String.fromCharCode(10)}第二行`), "列表符号开头");
	assert.equal(sanitizeTaskTitle(""), null);
	assert.equal(sanitizeTaskTitle("   \n  "), null);
	assert.equal(sanitizeTaskTitle("「」"), null);
	const long = sanitizeTaskTitle("甲".repeat(100));
	assert.equal(long, "甲".repeat(TASK_TITLE_MAX), "超长按上限截断，不带省略号");
});

test("落盘：只补 title，保留其余字段；已有 title 不覆盖；票不存在返回 false", () => {
	const workRoot = tempWorkRoot();
	try {
		const file = writeTicket(workRoot, "t-fresh");
		assert.equal(saveTaskTitle("t-fresh", "修复首页滑动", workRoot), true);
		const saved = JSON.parse(readFileSync(file, "utf8"));
		assert.equal(saved.title, "修复首页滑动");
		assert.equal(saved.prompt, "【目标】\n把登录页按钮对齐", "其余字段原样保留");
		assert.equal(saved.updated_at, "2026-12-17T00:00:00.000Z", "不刷新 updated_at");

		assert.equal(saveTaskTitle("t-fresh", "新标题", workRoot), false, "已有标题不覆盖");
		const again = JSON.parse(readFileSync(file, "utf8"));
		assert.equal(again.title, "修复首页滑动");

		assert.equal(saveTaskTitle("t-missing", "标题", workRoot), false);
		assert.equal(saveTaskTitle("../escape", "标题", workRoot), false, "非法票号拒绝");
		assert.equal(saveTaskTitle("t-fresh", "   ", workRoot), false, "空标题不写");
	} finally {
		rmSync(workRoot, { recursive: true, force: true });
	}
});

test("读取：ticket.title 优先于 prompt 首行；没有 / 空白 / 都空时回落旧规则", () => {
	assert.equal(
		taskChatTitle("【目标】\n把登录页按钮对齐", "重做简历"),
		"重做简历",
	);
	assert.equal(taskChatTitle("把登录页按钮对齐", ""), "把登录页按钮对齐");
	assert.equal(taskChatTitle("把登录页按钮对齐", "   "), "把登录页按钮对齐");
	assert.equal(taskChatTitle("", null), "（没有说明）");
	const long = taskChatTitle("旧需求", "甲".repeat(100));
	assert.equal(long.length, 61, "自动标题也走 60 字截断 + 省略号");
});

test("开关：默认开，只有显式 false 才关", () => {
	assert.equal(taskTitleAutoEnabled({}), true);
	assert.equal(taskTitleAutoEnabled({ TASK_TITLE_AUTO: "" }), true);
	assert.equal(taskTitleAutoEnabled({ TASK_TITLE_AUTO: "0" }), true);
	assert.equal(taskTitleAutoEnabled({ TASK_TITLE_AUTO: "FALSE" }), false);
});

test("调度：TASK_TITLE_AUTO=false 不调模型、不写 title", async () => {
	const workRoot = tempWorkRoot();
	const prev = process.env.TASK_TITLE_AUTO;
	try {
		const file = writeTicket(workRoot, "t-off");
		process.env.TASK_TITLE_AUTO = "false";
		scheduleTaskTitle("t-off", "把登录页按钮对齐", { workRoot });
		await new Promise((resolve) => setTimeout(resolve, 30));
		const after = JSON.parse(readFileSync(file, "utf8"));
		assert.equal(after.title, undefined);
	} finally {
		if (prev === undefined) delete process.env.TASK_TITLE_AUTO;
		else process.env.TASK_TITLE_AUTO = prev;
		rmSync(workRoot, { recursive: true, force: true });
	}
});

test("调度：faux 模式不调真模型、不写 title", async () => {
	const workRoot = tempWorkRoot();
	const prevProvider = process.env.LLM_PROVIDER;
	const prevAuto = process.env.TASK_TITLE_AUTO;
	try {
		const file = writeTicket(workRoot, "t-faux");
		process.env.LLM_PROVIDER = "faux";
		delete process.env.TASK_TITLE_AUTO;
		scheduleTaskTitle("t-faux", "把登录页按钮对齐", { workRoot });
		await new Promise((resolve) => setTimeout(resolve, 30));
		const after = JSON.parse(readFileSync(file, "utf8"));
		assert.equal(after.title, undefined);
	} finally {
		if (prevProvider === undefined) delete process.env.LLM_PROVIDER;
		else process.env.LLM_PROVIDER = prevProvider;
		if (prevAuto === undefined) delete process.env.TASK_TITLE_AUTO;
		else process.env.TASK_TITLE_AUTO = prevAuto;
		rmSync(workRoot, { recursive: true, force: true });
	}
});