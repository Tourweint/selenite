/**
 * 记忆 · 每晚自动整理（2026-11-14；2026-11-16 合并"拆分 + 对账"）
 *
 * 用户口径：每天像手动点一次"整理"那样泡一遍。**机械拆分自动做，语义对账只出建议**：
 *   - 先拆：把 ≥200 字的长记忆拆成原子，原文进档案（无模型、无损、可回退）；
 *   - 再对账：重复 / 过时 / 说法冲突只出建议，早上人来点（D18 不变）。
 * 与手动共用同一条 `startReview` 路径（同提示词、同证据、同审计），区别只有触发者：
 *   - global（总管 + 我的记忆）一次；
 *   - 每个在职执事各一次（他们的记忆互不可见，不能混在一个 scope 里整理）。
 *
 * 2026-12-24 闭环：库里实际存在的 `project:*` / `topic:*` 也纳入整理（`MEMORY_NIGHTLY_ALL_SCOPES=false` 回滚）。
 * 这些 scope 默认只跑不需要模型的机械几步（拆分 / 审计 / 收口 / 四层派生 / 派生校验），
 * 语义对账要 `MEMORY_NIGHTLY_PROJECT_REVIEW=true` 才开——避免一晚上刷出几十条待人点击的建议。
 *
 * 三个硬约束：
 * 1. 语义改动不自动应用、不自动删除。D18 不变：应用永远是人逐条点。
 * 2. 串行跑（一次一个 scope）。同时打 N 个模型请求既浪费、又容易触发上游限流。
 * 3. 跨重启不重复：当天跑过的日期落 `.data/memory-nightly.json`；服务 03:30 没开着的日子，
 *    启动后补跑一次（`MEMORY_NIGHTLY_REVIEW=false` 可整体关掉）。
 *
 * 日志只记 scope / 条数 / 耗时（D8），不记正文。
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { memoryEngine } from "@lifediary/agent/agent/assist.ts";
import { flagEnabled } from "@lifediary/core/flags";
import { consolidateLlmEnabled, reviewModelAvailable, startReview } from "./memory-consolidate.ts";
import { runConsolidatePass } from "./memory-consolidate-pass.ts";
import { applySplitPlan, buildSplitPlan, memorySplitEnabled } from "./memory-split.ts";
import { rebuildMemoryLayers } from "./memory-layers.ts";
import { applyAgingProposals, applyDeterministicMerges } from "./memory-proposal-closure.ts";
import { checkPromotionOrphans, layerVerifyEnabled, promotionOrphanCleanupEnabled, verifyLayersOnDisk } from "./memory-consistency.ts";
import { readJsonCursor, writeJsonCursor } from "./memory-json-cursor.ts";
import { CHIEF_PARTNER_ID, COMPANIONS_ENABLED } from "@lifediary/agent/partner-contract.ts";
import { CHIEF_MEMORY_SCOPE_KEY, chiefMemoryPrivateEnabled } from "@lifediary/agent/memory-ownership.ts";
import { partnersStore } from "@lifediary/agent/partner-rows.ts";
import { projectsStore } from "@lifediary/agent/projects.ts";

const DEFAULT_AT = "03:30";
/** 启动补跑延迟：让服务先完成恢复（恢复扫描/会话自愈）再打模型。 */
const CATCH_UP_DELAY_MS = 90_000;

interface NightlySplitResult {
	documents: number;
	atoms: number;
	archived: number;
	skipped: number;
	failed: number;
}

interface NightlyState {
	lastRunDay: string;
	lastFinishedAt: string | null;
	lastScopes: Array<{
		scope: string;
		ok: boolean;
		proposals: number;
		error?: string;
		/** 2026-11-16：当晚这个 scope 的机械拆分结果（0 = 没有长记忆可拆）。 */
		split?: NightlySplitResult;
		/** 2026-12-24：确定性合并 / 超期收口结果。 */
		closure?: { merged: number; aged: number };
	}>;
	/** 2026-12-24：跨库孤儿晋升建议与派生不一致计数。 */
	orphans?: { source: number; result: number; cleaned: number };
	layerMismatches?: number;
	staleOverrides?: number;
}

interface TimerHandle {
	unref?: () => void;
}

let timer: ReturnType<typeof setTimeout> | null = null;
let running = false;

/** 每晚拆分开关（2026-11-16）：默认开；`MEMORY_NIGHTLY_SPLIT=false/0/off` = 只对账、不拆。 */
export function memoryNightlySplitEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	return flagEnabled("MEMORY_NIGHTLY_SPLIT", env);
}

function atOverridePath(): string {
	const dbPath = process.env.MEMORY_DB_PATH ?? ".data/memory.db";
	return join(dirname(dbPath), "memory-nightly-at.json");
}

function readAtOverride(): string | null {
	try {
		const parsed = JSON.parse(readFileSync(atOverridePath(), "utf8")) as { at?: unknown };
		if (typeof parsed.at !== "string") return null;
		const match = /^(\d{1,2}):(\d{2})$/.exec(parsed.at.trim());
		if (!match) return null;
		const hour = Number(match[1]);
		const minute = Number(match[2]);
		if (!Number.isInteger(hour) || !Number.isInteger(minute) || hour > 23 || minute > 59) return null;
		return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
	} catch {
		return null;
	}
}

/** 页面改时间：落盘；重启调度器后生效。 */
export function setMemoryNightlyAt(at: string): boolean {
	const match = /^(\d{1,2}):(\d{2})$/.exec((at || "").trim());
	if (!match) return false;
	const hour = Number(match[1]);
	const minute = Number(match[2]);
	if (!Number.isInteger(hour) || !Number.isInteger(minute) || hour > 23 || minute > 59) return false;
	const path = atOverridePath();
	const tmp = `${path}.tmp`;
	try {
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(tmp, JSON.stringify({ at: `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}` }, null, 2), "utf8");
		renameSync(tmp, path);
		return true;
	} catch (error) {
		console.warn(`[memory] 每晚整理时间落盘失败: ${error instanceof Error ? error.message : String(error)}`);
		return false;
	}
}

export function memoryNightlyEnabled(): boolean {
	return flagEnabled("MEMORY_NIGHTLY_REVIEW");
}

export function memoryNightlyAt(): string {
	return readAtOverride() ?? memoryNightlyEnvAt();
}

function memoryNightlyEnvAt(): string {
	const raw = (process.env.MEMORY_NIGHTLY_AT ?? "").trim();
	const match = /^(\d{1,2}):(\d{2})$/.exec(raw);
	if (!match) return DEFAULT_AT;
	const hour = Number(match[1]);
	const minute = Number(match[2]);
	if (!Number.isInteger(hour) || !Number.isInteger(minute) || hour > 23 || minute > 59) return DEFAULT_AT;
	return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
}

function statePath(): string {
	const dbPath = process.env.MEMORY_DB_PATH ?? ".data/memory.db";
	return join(dirname(dbPath), "memory-nightly.json");
}

interface NightlyTaskOverride {
	enabled: boolean;
	deleted: boolean;
}

type NightlyTaskOverrides = Record<string, NightlyTaskOverride>;

function tasksPath(): string {
	const dbPath = process.env.MEMORY_DB_PATH ?? ".data/memory.db";
	return join(dirname(dbPath), "memory-nightly-tasks.json");
}

function readTaskOverrides(): NightlyTaskOverrides {
	const fallback: NightlyTaskOverrides = {};
	const { data } = readJsonCursor<NightlyTaskOverrides>(tasksPath(), fallback, (parsed) => {
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
		const out: NightlyTaskOverrides = {};
		for (const [scope, value] of Object.entries(parsed as Record<string, unknown>)) {
			if (!value || typeof value !== "object") continue;
			const row = value as Partial<NightlyTaskOverride>;
			out[scope] = { enabled: row.enabled !== false, deleted: row.deleted === true };
		}
		return out;
	}, "nightly-tasks");
	return data;
}

function writeTaskOverrides(value: NightlyTaskOverrides): void {
	writeJsonCursor(tasksPath(), value);
}

function taskState(scope: string, overrides = readTaskOverrides()): NightlyTaskOverride {
	return overrides[scope] ?? { enabled: true, deleted: false };
}

function localDayKey(date: Date): string {
	return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

function readState(): NightlyState {
	const fallback: NightlyState = { lastRunDay: "", lastFinishedAt: null, lastScopes: [] };
	const { data } = readJsonCursor<NightlyState>(statePath(), fallback, (parsed) => {
		if (!parsed || typeof parsed !== "object") return null;
		const p = parsed as Partial<NightlyState>;
		return {
			lastRunDay: typeof p.lastRunDay === "string" ? p.lastRunDay : "",
			lastFinishedAt: typeof p.lastFinishedAt === "string" ? p.lastFinishedAt : null,
			lastScopes: Array.isArray(p.lastScopes) ? p.lastScopes : [],
			...(p.orphans ? { orphans: p.orphans } : {}),
			...(typeof p.layerMismatches === "number" ? { layerMismatches: p.layerMismatches } : {}),
			...(typeof p.staleOverrides === "number" ? { staleOverrides: p.staleOverrides } : {}),
		};
	}, "nightly-state");
	return data;
}

function writeState(state: NightlyState): void {
	writeJsonCursor(statePath(), state);
}

/** 本次要整理的范围：共享 + 总管私有 + 每个在职执事（与 /memory/scopes 同一口径）。 */
function nightlyScopes(): Array<{ scope: string; label: string; review: boolean }> {
	// 2026-12-23 P0 归属正名：global 是共享的「关于我」，不是「我的记忆」。
	const scopes = [{ scope: "global", label: "共享记忆（关于我）", review: true }];
	// 总管私有（2026-12-23 总管记忆拆分）：与执事同口径参与每晚整理；`CHIEF_MEMORY_PRIVATE=false` 不列。
	// 放在 COMPANIONS_ENABLED 判断之前：总管私有不依赖执事功能开关。
	if (chiefMemoryPrivateEnabled()) scopes.push({ scope: CHIEF_MEMORY_SCOPE_KEY, label: "总管", review: true });
	if (COMPANIONS_ENABLED) {
		try {
			for (const partner of partnersStore().list()) {
				if (!partner.id || partner.id === CHIEF_PARTNER_ID) continue;
				if (partner.status === "archived") continue;
				scopes.push({ scope: `partner:${partner.id}`, label: partner.name || partner.id, review: true });
			}
		} catch (error) {
			console.warn(`[memory] 每晚整理读执事失败: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	// 2026-12-24 闭环：项目 / 主题 scope 以前完全不在整理范围内（库里 350 + 18 条长期没人管），
	// 现在按库里实际存在的 scope 补进来；语义对账默认不做（见 memoryNightlyProjectReviewEnabled）。
	for (const item of extraNightlyScopes()) scopes.push({ ...item, review: memoryNightlyProjectReviewEnabled() });
	return scopes;
}

/** 主题 scope 的人话标签（与 memory-ownership 的 MEMORY_TOPIC_SCOPES 对齐）。 */
const TOPIC_SCOPE_LABELS: Record<string, string> = {
	"topic:local-env": "主题 · 本机环境",
	"topic:unclassified-project": "主题 · 未归类项目",
};

/**
 * 项目 / 主题 scope 也纳入每晚整理（2026-12-24）。
 * 默认开；`MEMORY_NIGHTLY_ALL_SCOPES=false|0|off` 回到「只有 global + 总管 + 执事」的旧范围。
 */
export function memoryNightlyAllScopesEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	const raw = (env.MEMORY_NIGHTLY_ALL_SCOPES ?? "").trim().toLowerCase();
	if (!raw) return true;
	return !["0", "false", "off", "no"].includes(raw);
}

/**
 * 项目 / 主题 scope 要不要也跑语义对账（2026-12-24）。
 *
 * 默认**关**：这些 scope 只做不需要模型的那几步（机械拆分 / 确定性审计 / 建议收口 / 四层派生 / 派生校验），
 * 不打模型、不出待人点击的建议——避免一晚上给十几个项目刷出几十条建议淹掉「早上人来点」。
 * `MEMORY_NIGHTLY_PROJECT_REVIEW=true|1|on` 打开后与其它 scope 同口径。
 */
export function memoryNightlyProjectReviewEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	const raw = (env.MEMORY_NIGHTLY_PROJECT_REVIEW ?? "").trim().toLowerCase();
	if (!raw) return false;
	return ["1", "true", "on", "yes"].includes(raw);
}

/** 库里实际存在的项目 / 主题 scope（读不到就当没有，不影响原有范围）。 */
function extraNightlyScopes(): Array<{ scope: string; label: string }> {
	if (!memoryNightlyAllScopesEnabled()) return [];
	const names = new Map<string, string>();
	try {
		for (const project of projectsStore().listProjects(true)) {
			names.set(project.id, project.name || project.id);
		}
	} catch (error) {
		console.warn(`[memory] 每晚整理读项目失败: ${error instanceof Error ? error.message : String(error)}`);
	}
	let scopes: string[] = [];
	try {
		scopes = memoryEngine?.listScopes() ?? [];
	} catch (error) {
		console.warn(`[memory] 每晚整理列 scope 失败: ${error instanceof Error ? error.message : String(error)}`);
		return [];
	}
	const out: Array<{ scope: string; label: string }> = [];
	for (const scope of scopes) {
		if (scope.startsWith("project:")) {
			const id = scope.slice("project:".length);
			out.push({ scope, label: `项目 · ${names.get(id) ?? id.slice(0, 8)}` });
		} else if (scope.startsWith("topic:")) {
			out.push({ scope, label: TOPIC_SCOPE_LABELS[scope] ?? `主题 · ${scope.slice("topic:".length)}` });
		}
	}
	out.sort((a, b) => a.label.localeCompare(b.label, "zh-Hans-CN"));
	return out;
}

/** 供定时任务页展示：每晚整理会覆盖哪些人（只读，跳过已删除的）。 */
export function memoryNightlyScopes(): Array<{ scope: string; label: string; enabled: boolean; review: boolean }> {
	const overrides = readTaskOverrides();
	return nightlyScopes()
		.map((item) => ({ ...item, enabled: taskState(item.scope, overrides).enabled }))
		.filter((item) => !taskState(item.scope, overrides).deleted);
}

/** 页面能不能操作这个范围（防止拿一个不存在的 scope 改状态）。 */
export function memoryNightlyTaskExists(scope: string): boolean {
	return nightlyScopes().some((item) => item.scope === scope);
}

/** 暂停 / 启用一个人的整理任务；返回是否找到。 */
export function setMemoryNightlyTaskEnabled(scope: string, enabled: boolean): boolean {
	if (!memoryNightlyTaskExists(scope)) return false;
	const overrides = readTaskOverrides();
	const current = taskState(scope, overrides);
	overrides[scope] = { enabled, deleted: current.deleted };
	writeTaskOverrides(overrides);
	return true;
}

/** 删除一个人的整理任务；只停调度，不动这个人的记忆。 */
export function deleteMemoryNightlyTask(scope: string): boolean {
	if (!memoryNightlyTaskExists(scope)) return false;
	const overrides = readTaskOverrides();
	overrides[scope] = { enabled: false, deleted: true };
	writeTaskOverrides(overrides);
	return true;
}

/** 跑一遍。导出供探针/测试直接调用；正常由定时器触发。 */
export async function runMemoryNightlyReview(now = new Date()): Promise<void> {
	if (running) return;
	if (!memoryNightlyEnabled()) return;
	if (!memoryEngine) return;
	// 拆分不需要模型：没有可用模型也照拆，只是跳过对账。
	const canReview = consolidateLlmEnabled() && reviewModelAvailable();
	if (!canReview) {
		console.log("[memory] 每晚对账跳过：没有可用模型；机械拆分照常跑");
	}
	const day = localDayKey(now);
	const state = readState();
	if (state.lastRunDay === day) return;

	running = true;
	const started = Date.now();
	const results: NightlyState["lastScopes"] = [];
	const knownScopes = new Set(nightlyScopes().map((item) => item.scope));
	const overrides = readTaskOverrides();
	const staleOverrides = Object.keys(overrides).filter((scope) => !knownScopes.has(scope)).length;
	let layerMismatches = 0;
	let orphans: NightlyState["orphans"] = undefined;
	try {
		for (const item of nightlyScopes()) {
			const task = taskState(item.scope, overrides);
			if (task.deleted || !task.enabled) continue;

			// 1) 机械拆分：长记忆 → 原子 + 原文档案；无模型、无损、幂等。
			let split: NightlySplitResult | undefined;
			if (memorySplitEnabled() && memoryNightlySplitEnabled()) {
				try {
					const preview = buildSplitPlan(memoryEngine, item.scope);
					if (preview.plans.length > 0) {
						split = applySplitPlan(memoryEngine, preview);
						console.log(
							`[memory] 每晚拆分 ${item.label} 文档=${split.documents} 原子=${split.atoms} 归档=${split.archived} 跳过=${split.skipped} 失败=${split.failed}`,
						);
					}
				} catch (error) {
					const detail = error instanceof Error ? error.message : String(error);
					console.warn(`[memory] 每晚拆分 ${item.label} 失败: ${detail.slice(0, 200)}`);
				}
			}

			// 2) 确定性审计：总是跑（不需要模型），只写 diff 建议。
			let auditOk = true;
			try {
				runConsolidatePass(item.scope);
			} catch (error) {
				auditOk = false;
				const detail = error instanceof Error ? error.message : String(error);
				console.warn(`[memory] 每晚审计 ${item.label} 失败: ${detail.slice(0, 200)}`);
			}

			// 2.5) 建议收口（2026-12-24）：全等重复自动合并 + 超期 pending 收口；开关可回滚。
			let merged = 0;
			let aged = 0;
			try {
				const mergedResult = applyDeterministicMerges(memoryEngine, item.scope);
				const agingResult = applyAgingProposals(memoryEngine, item.scope);
				merged = mergedResult.archived.length;
				aged = agingResult.archived.length;
			} catch (error) {
				const detail = error instanceof Error ? error.message : String(error);
				console.warn(`[memory] 每晚收口 ${item.label} 失败: ${detail.slice(0, 200)}`);
			}

			// 2.6) 四层派生渲染（2026-12-23）：模板拼装快照 / 画像，并落只读 md 到 .data/memory/rendered/。
			// 零模型、幂等；失败只记摘要，不影响后面的对账建议。
			try {
				const rebuilt = rebuildMemoryLayers(item.scope);
				console.log(
					`[memory] 每晚渲染 ${item.label} 快照=${rebuilt.snapshotCount} 画像=${rebuilt.profileCount} 每日=${rebuilt.dailyFiles}`,
				);
			} catch (error) {
				const detail = error instanceof Error ? error.message : String(error);
				console.warn(`[memory] 每晚渲染 ${item.label} 失败: ${detail.slice(0, 200)}`);
			}

			// 2.7) 派生一致性校验（2026-12-24）：磁盘 md 与库内快照 hash 比对；不一致只计数登记，重算已在上一步。
			if (layerVerifyEnabled()) {
				try {
					const verify = verifyLayersOnDisk(item.scope, memoryEngine);
					layerMismatches += verify.mismatches.length;
				} catch (error) {
					const detail = error instanceof Error ? error.message : String(error);
					console.warn(`[memory] 每晚派生校验 ${item.label} 失败: ${detail.slice(0, 200)}`);
				}
			}

			// 3) 语义对账：只出建议，人逐条应用（D18）。
			//    项目 / 主题 scope 默认只做上面几步机械整理（review=false），不打模型、不出建议。
			if (!canReview || !item.review) {
				results.push({
					scope: item.scope,
					ok: auditOk,
					proposals: 0,
					...(auditOk ? {} : { error: "audit_failed" }),
					...(split ? { split } : {}),
					...(merged || aged ? { closure: { merged, aged } } : {}),
				});
				continue;
			}
			const job = startReview(item.scope);
			if (job.alreadyRunning || !job.promise) {
				results.push({
					scope: item.scope,
					ok: false,
					proposals: 0,
					error: "already_running",
					...(split ? { split } : {}),
					...(merged || aged ? { closure: { merged, aged } } : {}),
				});
				continue;
			}
			const result = await job.promise;
			const proposals = result.ok ? result.proposals.length : 0;
			results.push({
				scope: item.scope,
				ok: result.ok,
				proposals,
				...(result.ok ? {} : { error: result.error }),
				...(split ? { split } : {}),
				...(merged || aged ? { closure: { merged, aged } } : {}),
			});
			console.log(
				`[memory] 每晚整理 ${item.label} ${result.ok ? `建议=${proposals}` : `失败=${result.error}`} ${Date.now() - started}ms`,
			);
		}

		// 4) 跨库引用一致性（2026-12-24）：扫晋升建议孤儿引用；默认只报告，清理由开关打开。
		try {
			const orphanReport = checkPromotionOrphans(memoryEngine, { cleanup: promotionOrphanCleanupEnabled() });
			orphans = {
				source: orphanReport.orphanSource.length,
				result: orphanReport.orphanResult.length,
				cleaned: orphanReport.cleaned,
			};
		} catch (error) {
			const detail = error instanceof Error ? error.message : String(error);
			console.warn(`[memory] 每晚跨库引用校验失败: ${detail.slice(0, 200)}`);
		}
	} finally {
		running = false;
		writeState({
			lastRunDay: day,
			lastFinishedAt: new Date().toISOString(),
			lastScopes: results,
			...(orphans ? { orphans } : {}),
			layerMismatches,
			staleOverrides,
		});
		// 兜底：模型异常时 startReview 会自己记错误，这里只留一行总数
		const total = results.reduce((sum, item) => sum + item.proposals, 0);
		const splitAtoms = results.reduce((sum, item) => sum + (item.split?.atoms ?? 0), 0);
		console.log(
			`[memory] 每晚整理结束：${results.length} 个范围，拆出 ${splitAtoms} 条原子，共 ${total} 条建议`,
		);
	}
}

/** 下一次触发时刻（本地时区）。 */
export function nextNightlyAt(now: Date, at = memoryNightlyAt()): Date {
	const [hourText, minuteText] = at.split(":");
	const next = new Date(now);
	next.setHours(Number(hourText), Number(minuteText), 0, 0);
	if (next.getTime() <= now.getTime()) next.setDate(next.getDate() + 1);
	return next;
}

function schedule(delayMs: number): void {
	if (timer) clearTimeout(timer);
	timer = setTimeout(() => {
		void runMemoryNightlyReview()
			.catch((error: unknown) => {
				console.warn(`[memory] 每晚整理异常: ${error instanceof Error ? error.message : String(error)}`);
			})
			.finally(() => {
				schedule(Math.max(1000, nextNightlyAt(new Date()).getTime() - Date.now()));
			});
	}, Math.max(1000, delayMs));
	timer.unref?.();
}

/**
 * 启动调度。幂等：重复调用不会叠出第二个定时器。
 * - 今天 03:30 还没过 → 等到 03:30；
 * - 已经过了、今天还没跑 → 90 秒后补跑，然后接明天 03:30。
 */
export function startMemoryNightlyScheduler(): void {
	if (!memoryNightlyEnabled()) return;
	if (!memoryEngine) return;
	if (timer) return;

	const now = new Date();
	const at = memoryNightlyAt();
	const todayAt = nextNightlyAt(new Date(now.getTime() - 24 * 60 * 60 * 1000), at);
	const ranToday = readState().lastRunDay === localDayKey(now);
	const delay = ranToday
		? Math.max(1000, nextNightlyAt(now, at).getTime() - now.getTime())
		: todayAt.getTime() <= now.getTime()
			? CATCH_UP_DELAY_MS
			: Math.max(1000, todayAt.getTime() - now.getTime());
	schedule(delay);
	console.log(
		`[memory] 每晚整理已挂：每天 ${at}，${ranToday ? "今天已跑过" : "今天待补跑"}，下次 ${new Date(Date.now() + delay).toISOString()}`,
	);
}

/** 测试用：停掉定时器 / 重置运行标记。生产不调用。 */
export function stopMemoryNightlyScheduler(): void {
	if (timer) clearTimeout(timer);
	timer = null;
	running = false;
}

/** 页面上改完时间后重排下一次；不影响正在跑的那一轮。 */
export function restartMemoryNightlyScheduler(): void {
	stopMemoryNightlyScheduler();
	startMemoryNightlyScheduler();
}
