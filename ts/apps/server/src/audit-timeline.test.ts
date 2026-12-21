import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	mergeAuditLines,
	parseAuditTime,
	readArchiveAuditLines,
} from "./audit-timeline.ts";
import type { AuditLine } from "./event-log.ts";

const root = mkdtempSync(join(tmpdir(), "lifediary-audit-timeline-"));

test.after(() => {
	rmSync(root, { recursive: true, force: true });
});

test("parseAuditTime：epoch ms / ISO 8601，非法 / 负数 / 空返回 null", () => {
	assert.equal(parseAuditTime("1734652800000"), 1_734_652_800_000);
	assert.equal(parseAuditTime(" 1734652800000 "), 1_734_652_800_000);
	assert.equal(parseAuditTime("2026-12-20T00:00:00.000Z"), Date.parse("2026-12-20T00:00:00.000Z"));
	assert.equal(parseAuditTime("2026-12-20"), Date.parse("2026-12-20T00:00:00.000Z"));
	assert.equal(parseAuditTime(""), null);
	assert.equal(parseAuditTime("   "), null);
	assert.equal(parseAuditTime("not-a-time"), null);
	assert.equal(parseAuditTime("-1"), null);
	assert.equal(parseAuditTime("-2026-12-20"), null);
});

test("readArchiveAuditLines：目录不存在 = 0 行；忽略无关文件；按行内 at 过滤", () => {
	assert.deepEqual(readArchiveAuditLines(join(root, "missing-dir"), 0, Date.now()), []);

	const dir = join(root, "archive-ok");
	mkdirSync(dir, { recursive: true });
	// 文件名月份是「删除当月」，与事件 at 的月份可以不同（2026-12 文件里放 2026-10 的事件）。
	writeFileSync(
		join(dir, "event_log-2026-12.jsonl"),
		[
			JSON.stringify({
				id: 11,
				at: "2026-10-01T00:00:00.000Z",
				scope: "autonomy",
				scopeId: "P-1",
				kind: "state",
				actor: "system",
				data: { source: "goal" },
				turnId: "turn-1",
			}),
			JSON.stringify({
				id: 12,
				at: "2026-09-01T00:00:00.000Z",
				scope: "ticket",
				scopeId: "T-old",
				kind: "created",
				actor: "system",
				data: null,
			}),
		].join("\n") + "\n",
		"utf8",
	);
	writeFileSync(
		join(dir, "event_log-2026-10.jsonl"),
		`${JSON.stringify({
			id: 13,
			at: Date.parse("2026-10-02T00:00:00.000Z"),
			scope: "tool",
			scopeId: "write",
			kind: "tool_call",
			actor: "agent",
			data: { tool: "write", auto: true },
		})}\n`,
		"utf8",
	);
	// 无关文件不读、不报错。
	writeFileSync(join(dir, "turn_timeline-2026-12.jsonl"), "not json at all\n", "utf8");
	writeFileSync(join(dir, "notes.txt"), "ignored\n", "utf8");

	const from = Date.parse("2026-10-01T00:00:00.000Z");
	const to = Date.parse("2026-10-31T23:59:59.000Z");
	const lines = readArchiveAuditLines(dir, from, to);
	assert.equal(lines.length, 2);
	assert.deepEqual(lines.map((line) => line.scope).sort(), ["autonomy", "tool"]);
	for (const line of lines) {
		assert.equal("id" in line, false);
		assert.equal("scopeId" in line, false);
		assert.equal(JSON.stringify(line).includes("scopeId"), false);
	}
	const autonomyLine = lines.find((line) => line.scope === "autonomy");
	assert.equal(autonomyLine?.turnId, "turn-1");
	assert.equal(autonomyLine?.at, "2026-10-01T00:00:00.000Z");
});

test("readArchiveAuditLines：坏行 / 缺字段 / 读失败一律抛错（不静默缺行）", () => {
	const dir = join(root, "archive-bad");
	mkdirSync(dir, { recursive: true });
	const file = join(dir, "event_log-2026-12.jsonl");
	writeFileSync(file, "{not-json}\n", "utf8");
	assert.throws(() => readArchiveAuditLines(dir, 0, Date.now()), /不是合法 JSON/);

	writeFileSync(file, `${JSON.stringify({ at: "not-a-time", scope: "tool", kind: "state" })}\n`, "utf8");
	assert.throws(() => readArchiveAuditLines(dir, 0, Date.now()), /at 非法/);

	writeFileSync(file, `${JSON.stringify({ at: "2026-12-20T00:00:00.000Z", kind: "state" })}\n`, "utf8");
	assert.throws(() => readArchiveAuditLines(dir, 0, Date.now()), /缺 scope/);

	writeFileSync(file, `${JSON.stringify({ at: "2026-12-20T00:00:00.000Z", scope: "tool" })}\n`, "utf8");
	assert.throws(() => readArchiveAuditLines(dir, 0, Date.now()), /缺 kind/);

	writeFileSync(file, `${JSON.stringify({ at: "2026-12-20T00:00:00.000Z", scope: "tool", kind: "state" })}\n`, "utf8");
	assert.throws(
		() =>
			readArchiveAuditLines(dir, 0, Date.now(), {
				readFileSync: () => {
					throw new Error("boom");
				},
			}),
		/读取失败/,
	);
});

test("mergeAuditLines：按 at 升序；同毫秒保持来源内原顺序（live 在前）", () => {
	const line = (at: string, scope: AuditLine["scope"], kind: string): AuditLine => ({
		at,
		scope,
		kind: kind as AuditLine["kind"],
		actor: null,
		data: null,
	});
	const live = [
		line("2026-12-20T00:00:02.000Z", "ticket", "live-2"),
		line("2026-12-20T00:00:01.000Z", "ticket", "live-1"),
	];
	const archive = [
		line("2026-12-20T00:00:01.000Z", "tool", "arch-1"),
		line("2026-12-20T00:00:03.000Z", "autonomy", "arch-3"),
	];
	const merged = mergeAuditLines(live, archive);
	assert.deepEqual(
		merged.map((item) => item.kind),
		["live-1", "arch-1", "live-2", "arch-3"],
	);
	// 纯同毫秒：live 内部顺序保留，且在 archive 前。
	const tie = mergeAuditLines(
		[line("2026-12-20T00:00:01.000Z", "ticket", "l1"), line("2026-12-20T00:00:01.000Z", "ticket", "l2")],
		[line("2026-12-20T00:00:01.000Z", "tool", "a1")],
	);
	assert.deepEqual(tie.map((item) => item.kind), ["l1", "l2", "a1"]);
});
