import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { firstStackFrame } from "@lifediary/agent/agent/error-log.ts";

/**
 * pi-durable safeReport 兜底回归（2026-12-08）。
 *
 * 背景：safeReport 在 onReport 之后无条件读 `info.kind`；调用方只传 error 时
 * info 是 undefined，抛 "Cannot read properties of undefined (reading 'kind')"，
 * 把一次可报告的失败变成崩溃（live 日志里被记成 model_error）。
 *
 * 补丁在 `ts/patches/@earendil-works__pi-durable@1.8.0.patch`：`const report = info ?? {}`，
 * 并把 safeReport 导出给这份测试。直接 import 发布版 dist 的 harness.js（file URL，
 * 不经过包 exports），测的就是 node_modules 里实际生效的代码。
 */

type ReportInfo = Record<string, unknown> & { error?: unknown };
/** `safeReport()` 返回的那支上报函数。 */
type ReportFn = (
	error: unknown,
	info?: Record<string, unknown>,
	context?: { telemetry?: { addEvent?: (...args: unknown[]) => void } },
) => void;
/** `safeReport(onReport, telemetry)` 本身（工厂）。 */
type SafeReportFactory = (onReport: (info: ReportInfo) => void, telemetry: unknown) => ReportFn;

async function loadSafeReport(): Promise<SafeReportFactory> {
	const entry = createRequire(import.meta.url).resolve("@earendil-works/pi-durable");
	const url = new URL("./harness/harness.js", pathToFileURL(entry)).href;
	const mod = (await import(url)) as { safeReport?: SafeReportFactory };
	const fn = mod.safeReport;
	assert.equal(typeof fn, "function", "补丁应导出 safeReport 供回归测试");
	if (typeof fn !== "function") throw new Error("unreachable");
	return fn;
}

function telemetry() {
	const counts: Array<{ value: number; attributes: Record<string, unknown> }> = [];
	return {
		counts,
		ctx: {
			metrics: {
				counter: () => ({
					add: (value: number, attributes: Record<string, unknown>) => counts.push({ value, attributes }),
				}),
			},
		},
	};
}

test("safeReport(error, undefined) 不抛，onReport 仍收到 error", async () => {
	const safeReport = await loadSafeReport();
	const reports: ReportInfo[] = [];
	const t = telemetry();
	const report = safeReport((info) => reports.push(info as ReportInfo), t.ctx);

	assert.doesNotThrow(() => report(new Error("upstream failed"), undefined));
	assert.equal(reports.length, 1);
	assert.equal((reports[0]?.error as Error).message, "upstream failed");
	assert.equal(reports[0]?.kind, undefined, "没有 info 时 kind 保持 undefined，不伪造枚举");
	assert.equal(t.counts.length, 1);
	assert.deepEqual(t.counts[0]?.attributes, { type: undefined });
});

test("safeReport(error, { kind }) 的既有报告路径不回归", async () => {
	const safeReport = await loadSafeReport();
	const reports: ReportInfo[] = [];
	const t = telemetry();
	const report = safeReport((info) => reports.push(info as ReportInfo), t.ctx);

	assert.doesNotThrow(() =>
		report(new Error("tool broke"), { kind: "task_error", extension: "x", task: { id: 7 } }),
	);
	assert.equal(reports[0]?.kind, "task_error");
	assert.equal(t.counts[0]?.attributes.type, "task_error");
});

test("firstStackFrame 取第一帧且不带消息正文", () => {
	const error = new Error("secret conversation text");
	assert.match(firstStackFrame(error), /:\d+:\d+\)?$/, "应是 file:line:col 形态");
	assert.equal(firstStackFrame("not an error"), "");
});
