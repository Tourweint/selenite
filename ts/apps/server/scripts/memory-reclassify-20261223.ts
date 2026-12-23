/**
 * 记忆原料分类处置 · 存量迁移（2026-12-23）
 *
 * 依据 `docs/设计方案/2026-12-23-记忆原料盘点与分类处置.md`。分两相：
 *
 * **相 1（不依赖新范围）**
 * - R1 撤回错误晋升：`source=promoted` 且源是导入事实的偏好行归档，源事实恢复（清 superseded）。
 * - R4 总管私有层改判：4 条已被覆盖的归档，1 条用户自述转 `global`。
 * - R6 溯源回填：原子 `source_ref` ← 原文档案 `source_ref`。
 * - R8 删指向「已无记忆行」scope 的注入快照。
 *
 * **相 2（`--phase2`，依赖 topic 范围在代码里可读）**
 * - R2 `global` 里 25 条导入原子 + R1 恢复的 8 条源事实，按内容逐条归位：
 *   留 `global`（关于用户本人）/ 搬项目 / 落 `topic:local-env` / 落 `topic:unclassified-project`。
 *
 * 幂等：每一步都按当前库状态判定，搬完再跑没有可搬的行。`memory_fts` 只镜像 content、
 * 不含 scope / archived_at / source_ref → 本脚本不改 content，不需要重灌 FTS，末尾仍校验行数。
 *
 * 用法（在 `ts/apps/server` 下）：
 *   node ../../node_modules/tsx/dist/cli.mjs scripts/memory-reclassify-20261223.ts              # 相 1 计划
 *   node ../../node_modules/tsx/dist/cli.mjs scripts/memory-reclassify-20261223.ts --apply      # 相 1 真改
 *   node ../../node_modules/tsx/dist/cli.mjs scripts/memory-reclassify-20261223.ts --phase2     # 相 2 计划
 *   node ../../node_modules/tsx/dist/cli.mjs scripts/memory-reclassify-20261223.ts --phase2 --apply
 * 可选：`--db <memory.db>`。运行中的服务照常可用：写在 `BEGIN IMMEDIATE` 里，配 `busy_timeout`。
 */
import { copyFileSync, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { MemoryEngine, SqliteMemoryStore } from "@lifediary/memory";
import { readUserProfile } from "@lifediary/agent/user-profile.ts";

const argv = process.argv.slice(2);
const apply = argv.includes("--apply");
const phase2 = argv.includes("--phase2");
function argOf(name: string): string | undefined {
	const index = argv.indexOf(name);
	return index >= 0 ? argv[index + 1] : undefined;
}

const serverRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const memoryPath = resolve(argOf("--db") ?? process.env.MEMORY_DB_PATH ?? join(serverRoot, ".data", "memory.db"));
if (!existsSync(memoryPath)) {
	console.error(`[reclassify] 找不到记忆库：${memoryPath}`);
	process.exit(1);
}

/**
 * 只刷派生层：`--layers-only --scopes=a,b,c`（不写任何 memories 行）。
 * 相 2 落位后补刷目标范围用，避免页面「四层」对搬过去的条目显示为空。
 */
if (argv.includes("--layers-only")) {
	const scopes = (argOf("--scopes") ?? "")
		.split(",")
		.map((item) => item.trim())
		.filter(Boolean);
	if (scopes.length === 0) {
		console.error("[reclassify] --layers-only 需要 --scopes=a,b,c");
		process.exit(1);
	}
	const engine = new MemoryEngine({ store: new SqliteMemoryStore(memoryPath) });
	for (const scope of scopes) {
		try {
			engine.rebuildLayers(scope, { userProfile: scope === "global" ? readUserProfile(process.env) : "" });
			console.log(`[reclassify] 派生层已刷新：${scope}`);
		} catch (error) {
			console.warn(`[reclassify] 派生层刷新失败（${scope}）：${error instanceof Error ? error.message : String(error)}`);
		}
	}
	process.exit(0);
}

/** 两个新范围（相 2 才会写；代码侧的可读性由 `MEMORY_TOPIC_SCOPES` 开关控制）。 */
const ENV_SCOPE = "topic:local-env";
const UNCLASSIFIED_SCOPE = "topic:unclassified-project";
const MILK_PROJECT = "project:660d77f3-6a46-4af7-825a-95dc375dacae";
const VOICEVAULT_PROJECT = "project:a5179eb3-ed05-468d-952f-f1748d6c5ecc";

interface Row {
	id: string;
	kind: string;
	scope: string;
	veracity: string;
	source: string;
	content: string;
	doc_id: string | null;
	superseded_by: string | null;
	superseded_at: string | null;
	archived_at: string | null;
	source_ref: string | null;
	promoted_from: string | null;
}

const db = new DatabaseSync(memoryPath);
db.exec("PRAGMA busy_timeout = 5000");

const rows = db
	.prepare(
		"SELECT id, kind, scope, veracity, source, content, doc_id, superseded_by, superseded_at, archived_at, source_ref, promoted_from FROM memories",
	)
	.all() as unknown as Row[];
const byId = new Map(rows.map((row) => [row.id, row]));
const isLive = (row: Row) => !row.superseded_by && !row.archived_at;
const short = (text: string, n = 60) => {
	const flat = String(text || "").replace(/\s+/g, " ").trim();
	return flat.length > n ? `${flat.slice(0, n)}…` : flat;
};

interface Action {
	kind: "archive" | "restore" | "move" | "backfill" | "drop-snapshot";
	id: string;
	detail: string;
	sql: string;
	params: (string | null)[];
}

const actions: Action[] = [];
const nowIso = new Date().toISOString();

// ── 相 1：R1 撤回错误晋升 ────────────────────────────────
for (const row of rows) {
	if (row.source !== "promoted" || row.kind !== "preference" || !row.promoted_from) continue;
	if (row.archived_at) continue;
	const source = byId.get(row.promoted_from);
	if (!source || source.kind !== "fact" || source.veracity !== "imported") continue;
	if (!String(source.source).startsWith("import:")) continue;
	actions.push({
		kind: "archive",
		id: row.id,
		detail: `R1 归档错误晋升的偏好行（源 ${source.id.slice(0, 8)} 是导入事实）：${short(row.content)}`,
		sql: "UPDATE memories SET archived_at = ? WHERE id = ?",
		params: [nowIso, row.id],
	});
	if (source.superseded_by === row.id) {
		actions.push({
			kind: "restore",
			id: source.id,
			detail: `R1 恢复被晋升取代的源事实：${short(source.content)}`,
			sql: "UPDATE memories SET superseded_by = NULL, superseded_at = NULL WHERE id = ?",
			params: [source.id],
		});
	}
}

// ── 相 1：R4 总管私有层改判 ──────────────────────────────
const CHIEF_ARCHIVE: Array<{ match: string; coveredBy: string }> = [
	{ match: "我其实有一些大想法", coveredBy: "课题「记忆外化成权重」已建（global fact）" },
	{ match: "第二点，这个时间太阴间了", coveredBy: "契约「执行时间安排在晚上」（global contract）" },
	{ match: "1. 我要填一下简历", coveredBy: "简历已处理（global fact）" },
	{ match: "2. 还需要我的毕业设计题目", coveredBy: "毕设题目已记在项目层（project:660d77f3 preference）" },
];
for (const item of CHIEF_ARCHIVE) {
	const hit = rows.filter((row) => row.scope === "partner:chief" && row.content.startsWith(item.match));
	if (hit.length !== 1) {
		console.error(`[reclassify] R4 匹配「${item.match}」命中 ${hit.length} 条，预期 1 条 —— 中止。`);
		db.close();
		process.exit(1);
	}
	if (hit[0]!.archived_at) continue;
	actions.push({
		kind: "archive",
		id: hit[0]!.id,
		detail: `R4 归档（已被覆盖：${item.coveredBy}）：${short(hit[0]!.content)}`,
		sql: "UPDATE memories SET archived_at = ? WHERE id = ?",
		params: [nowIso, hit[0]!.id],
	});
}
const chiefKeep = rows.filter((row) => row.scope === "partner:chief" && row.content.startsWith("然后我的实习经历"));
if (chiefKeep.length === 1 && chiefKeep[0]!.scope === "partner:chief") {
	actions.push({
		kind: "move",
		id: chiefKeep[0]!.id,
		detail: `R4 用户自述转共享层（kind episode → fact）：${short(chiefKeep[0]!.content)}`,
		sql: "UPDATE memories SET scope = 'global', kind = 'fact' WHERE id = ?",
		params: [chiefKeep[0]!.id],
	});
}

// ── 相 1：R6 溯源回填 ───────────────────────────────────
const docRefs = new Map<string, string>();
for (const doc of db.prepare("SELECT id, source_ref FROM memory_documents WHERE source_ref IS NOT NULL AND source_ref != ''").all() as unknown as Array<{
	id: string;
	source_ref: string;
}>) {
	docRefs.set(doc.id, doc.source_ref);
}
for (const row of rows) {
	if (!row.doc_id || (row.source_ref && row.source_ref.trim())) continue;
	const ref = docRefs.get(row.doc_id);
	if (!ref) continue;
	actions.push({
		kind: "backfill",
		id: row.id,
		detail: `R6 source_ref ← ${short(ref, 70)}`,
		sql: "UPDATE memories SET source_ref = ? WHERE id = ?",
		params: [ref, row.id],
	});
}

// ── 相 1：R8 删废快照 ───────────────────────────────────
const liveScopes = new Set(rows.map((row) => row.scope));
const snapshotScopes = (
	db.prepare("SELECT DISTINCT owner_scope FROM memory_inject_snapshots").all() as unknown as Array<{ owner_scope: string }>
).map((item) => item.owner_scope);
for (const scope of snapshotScopes) {
	if (liveScopes.has(scope)) continue;
	actions.push({
		kind: "drop-snapshot",
		id: scope,
		detail: `R8 删指向已无记忆行的快照：${scope}`,
		sql: "DELETE FROM memory_inject_snapshots WHERE owner_scope = ?",
		params: [scope],
	});
}

// ── 相 2：R2 归位 ───────────────────────────────────────
const MOVES: Array<{ match: string; to: string; why: string }> = [
	// 环境 / 工具 / 框架坑 → topic:local-env
	{ match: "ZCode 内置浏览器 Playwright", to: ENV_SCOPE, why: "工具坑" },
	{ match: "D:\\Projects\\docs 存放本机环境使用说明", to: ENV_SCOPE, why: "本机环境" },
	{ match: "在 .astro 文件的注释/字符串里写字面量", to: ENV_SCOPE, why: "框架坑" },
	{ match: "本机图片压缩可用工具与坑", to: ENV_SCOPE, why: "本机工具" },
	{ match: "How network/GitHub access works on this machine", to: ENV_SCOPE, why: "本机网络" },
	{ match: "可复用的 GPU OCR 环境", to: ENV_SCOPE, why: "本机环境" },
	{ match: "Map of Doubao PC desktop app", to: ENV_SCOPE, why: "本机软件结构" },
	{ match: "本机 Everything/es.exe 用法与坑", to: ENV_SCOPE, why: "本机工具（R1 恢复的源事实）" },
	{ match: "liferecorder 环境坑", to: ENV_SCOPE, why: "本机环境坑（R1 恢复的源事实）" },
	{ match: "User has Qoder (Alibaba AI IDE)", to: ENV_SCOPE, why: "本机软件（R1 恢复的源事实）" },
	{ match: "reference 目录库 catalog.db", to: ENV_SCOPE, why: "本机工具（R1 恢复的源事实）" },
	// 项目事实但项目不在本地项目库 → topic:unclassified-project
	{ match: "博客部署链路：Vercel", to: UNCLASSIFIED_SCOPE, why: "博客项目不在项目库" },
	{ match: "用户在 D:\\Workspace\\新建文件夹 新建的「计算机底座的发展」", to: UNCLASSIFIED_SCOPE, why: "该知识库项目不在项目库" },
	{ match: "In-progress teardown of user's Cloudflare todo app", to: UNCLASSIFIED_SCOPE, why: "todo 项目不在项目库" },
	{ match: "博客迁移状态——Astro 版(blog)", to: UNCLASSIFIED_SCOPE, why: "博客项目不在项目库" },
	{ match: "User's football-tactics-board fork", to: UNCLASSIFIED_SCOPE, why: "该仓库不在项目库" },
	{ match: "《最新时代的 Agent：多 Agent 协作与许愿式编程》一书落盘", to: UNCLASSIFIED_SCOPE, why: "书稿项目不在项目库（R1 恢复的源事实）" },
	{ match: "摘录（/excerpts）板块的 UI 改版方向已定", to: UNCLASSIFIED_SCOPE, why: "博客项目不在项目库（R1 恢复的源事实）" },
	// 项目在库 → 搬进项目
	{ match: "Working on a school lunch delivery management system", to: MILK_PROJECT, why: "学生奶订购系统" },
	{ match: "VoiceVault (D:\\Projects\\projects\\voicevault)", to: VOICEVAULT_PROJECT, why: "VoiceVault 项目（R1 恢复的源事实）" },
];
if (phase2) {
	for (const item of MOVES) {
		// 只搬未归档、且不是晋升产物的行：同一份原文档案常留一条「完整描述」归档行，
		// 前缀相同但不该动；promoted 行由相 1 归档，归位只认它们的源事实。
		const hits = rows.filter(
			(row) =>
				row.scope === "global" &&
				!row.archived_at &&
				row.source !== "promoted" &&
				row.content.startsWith(item.match),
		);
		if (hits.length !== 1) {
			console.error(`[reclassify] R2 匹配「${item.match}」命中 ${hits.length} 条（global），预期 1 条 —— 中止。`);
			db.close();
			process.exit(1);
		}
		const row = hits[0]!;
		actions.push({
			kind: "move",
			id: row.id,
			detail: `R2 global → ${item.to}（${item.why}）：${short(row.content)}`,
			sql: "UPDATE memories SET scope = ? WHERE id = ?",
			params: [item.to, row.id],
		});
	}
}

// ── 计划 ────────────────────────────────────────────────
const counts = new Map<string, number>();
for (const action of actions) counts.set(action.kind, (counts.get(action.kind) ?? 0) + 1);
console.log(`[reclassify] 记忆库：${memoryPath}`);
console.log(`[reclassify] 相：${phase2 ? "2（归位）" : "1（撤回晋升 / 总管层 / 溯源 / 废快照）"}；模式：${apply ? "真改" : "dry-run"}`);
console.log(`[reclassify] 待执行动作 ${actions.length} 条：`);
for (const [kind, count] of counts) console.log(`  ${kind}：${count}`);

if (actions.length === 0) {
	console.log("[reclassify] 没有可做的事，结束（幂等）。");
	db.close();
	process.exit(0);
}
if (!apply) {
	console.log("[reclassify] dry-run：没有写任何东西。确认后加 --apply。");
	for (const action of actions) console.log(`  [${action.kind}] ${action.id.slice(0, 8)}  ${action.detail}`);
	db.close();
	process.exit(0);
}

// ── 备份 ────────────────────────────────────────────────
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const backupPath = `${memoryPath}.bak-${stamp}`;
try {
	db.exec(`VACUUM INTO '${backupPath.replace(/'/g, "''")}'`);
	console.log(`[reclassify] 已备份（一致性快照）：${backupPath}`);
} catch (error) {
	copyFileSync(memoryPath, backupPath);
	for (const suffix of ["-wal", "-shm"]) {
		if (existsSync(`${memoryPath}${suffix}`)) copyFileSync(`${memoryPath}${suffix}`, `${backupPath}${suffix}`);
	}
	console.log(`[reclassify] VACUUM INTO 失败（${error instanceof Error ? error.message : String(error)}），已退回文件拷贝`);
}

// ── 写 ──────────────────────────────────────────────────
db.exec("BEGIN IMMEDIATE");
try {
	const prepared = new Map<string, ReturnType<typeof db.prepare>>();
	for (const action of actions) {
		let statement = prepared.get(action.sql);
		if (!statement) {
			statement = db.prepare(action.sql);
			prepared.set(action.sql, statement);
		}
		statement.run(...action.params);
	}
	db.exec("COMMIT");
} catch (error) {
	db.exec("ROLLBACK");
	console.error(`[reclassify] 写入失败，已回滚：${error instanceof Error ? error.message : String(error)}`);
	db.close();
	process.exit(1);
}

// ── 校验 ────────────────────────────────────────────────
const memories = (db.prepare("SELECT COUNT(*) AS n FROM memories").get() as { n: number }).n;
const fts = (db.prepare("SELECT COUNT(*) AS n FROM memory_fts").get() as { n: number }).n;
const snapshots = (db.prepare("SELECT COUNT(*) AS n FROM memory_inject_snapshots").get() as { n: number }).n;
console.log(`[reclassify] 已执行 ${actions.length} 条动作。`);
console.log(`[reclassify] 校验：memories=${memories} / memory_fts=${fts} / 快照=${snapshots}`);
if (memories !== fts) {
	console.error("[reclassify] FTS 行数与主表不一致 —— 需要重灌 FTS 后再继续。");
	db.close();
	process.exit(1);
}

// ── 派生层刷新（源范围与搬入范围都要刷；topic 范围同样是普通 scope）──
const touched = new Set<string>();
for (const action of actions) {
	if (action.kind === "drop-snapshot") continue;
	const row = byId.get(action.id);
	if (row) touched.add(row.scope);
	if (action.kind === "move" && action.params[0]) touched.add(String(action.params[0]));
}
db.close();
const engine = new MemoryEngine({ store: new SqliteMemoryStore(memoryPath) });
for (const scope of touched) {
	try {
		engine.rebuildLayers(scope, { userProfile: scope === "global" ? readUserProfile(process.env) : "" });
		console.log(`[reclassify] 派生层已刷新：${scope}`);
	} catch (error) {
		console.warn(`[reclassify] 派生层刷新失败（${scope}）：${error instanceof Error ? error.message : String(error)}`);
	}
}
console.log("[reclassify] 完成。运行中的服务要重启才吃到新代码。");
