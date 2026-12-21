/**
 * host 运行时端到端探针（2026-12-05 双运行时方案 §七）：`LLM_PROVIDER=faux` 真跑一票。
 *
 * 不经过宿主 HTTP：直接实例化 `HostWorkerSupervisor`（与 index.ts 同一份装配），
 * 真开 Harness + 真 SQLite（临时目录），faux 模型写 REPORT。断言：
 *   1. REPORT.md 落盘；
 *   2. session.json 有 `runtime:"host"` 与 conversationId；
 *   3. 事件流里有 work（工具步）、bill（任务账单用量/工具事件）与 report。
 *
 * 用法：`pnpm --filter @lifediary/server host-probe`
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.LLM_PROVIDER = "faux";
process.env.LLM_API_KEY = "";

const { HostWorkerSupervisor } = await import("../../../src/host-worker/host-worker.ts");

const root = mkdtempSync(join(tmpdir(), "lifediary-host-probe-"));
const taskDir = join(root, "ticket", "01-task");
const workDir = join(root, "repo");

let failures = 0;
function check(ok: boolean, label: string, detail = ""): void {
	if (ok) console.log(`  ✓ ${label}${detail ? ` — ${detail}` : ""}`);
	else {
		failures += 1;
		console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ""}`);
	}
}

async function main(): Promise<void> {
	const { mkdirSync, writeFileSync } = await import("node:fs");
	mkdirSync(taskDir, { recursive: true });
	mkdirSync(workDir, { recursive: true });
	writeFileSync(join(taskDir, "TASK.md"), "# 探针任务\n\n写一份 REPORT.md。\n", "utf8");

	const supervisor = new HostWorkerSupervisor({
		size: 1,
		dbDir: join(root, "worker-host"),
	});

	const events: Array<Record<string, unknown>> = [];
	const result = await supervisor.run(
		{
			ticketId: "t-host-probe",
			dir: taskDir,
			workDir,
			instruction: "写一份 REPORT.md",
			doneWhen: "REPORT.md 存在",
		},
		(event) => events.push(event as unknown as Record<string, unknown>),
	);
	const eventTypes = events.map((event) => String(event.type ?? ""));

	console.log(`  结果：${JSON.stringify(result)}；事件 ${eventTypes.join(",")}`);
	check(result.ok, "run 返回成功", result.reason);

	let report = "";
	try {
		report = readFileSync(join(taskDir, "REPORT.md"), "utf8");
	} catch {
		report = "";
	}
	check(report.includes("status"), "REPORT.md 落盘且含 status", `${report.length} 字`);

	let session: Record<string, unknown> | null = null;
	try {
		session = JSON.parse(readFileSync(join(taskDir, "session.json"), "utf8")) as Record<
			string,
			unknown
		>;
	} catch {
		session = null;
	}
	check(session?.runtime === "host", "session.json 的 runtime 是 host");
	check(session?.store === "host", "session.json 的 store 是 host（2026-12-12 切片 B 铺路）");
	check(
		typeof session?.conversationId === "number" && (session?.conversationId as number) > 0,
		"session.json 落了 conversationId",
	);
	check(eventTypes.includes("work"), "事件流里有 work（工具步）");
	check(eventTypes.includes("report"), "事件流里有 report");
	check(eventTypes.at(-1) === "settled", "事件流以 settled 收尾");
	// 任务账单（2026-12-20）：host 执行器 afterTool / afterResponse 上报 bill 事件。
	const bills = events.filter((event) => event.type === "bill") as Array<{
		bill?: Record<string, unknown>;
	}>;
	const toolBill = bills.find((event) => event.bill?.kind === "tool");
	const usageBill = bills.find((event) => event.bill?.kind === "usage");
	check(
		toolBill?.bill?.tool === "write" && toolBill?.bill?.ok === true,
		"bill 事件有顶层工具调用（write, ok）",
	);
	const usageNumbers = usageBill
		? ["input", "output", "cacheRead", "cacheWrite"].map((key) => usageBill.bill?.[key])
		: [];
	check(
		usageNumbers.length === 4 && usageNumbers.every((value) => typeof value === "number" && Number.isFinite(value)),
		"bill 事件有模型用量（四项 token 数值）",
	);
	check(
		bills.every((event) => typeof event.bill?.eventId === "string" && event.bill.eventId.length > 0),
		"每条 bill 事件都有 eventId（幂等键）",
	);
	await supervisor.close();
}

try {
	await main();
} finally {
	// Windows 上 SQLite 句柄释放有延迟：删不掉不挡探针结论。
	try {
		rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
	} catch {
		// 临时目录留给系统清理
	}
}

console.log(failures === 0 ? "[host-probe] 全部通过" : `[host-probe] ${failures} 项失败`);
process.exitCode = failures === 0 ? 0 : 1;
