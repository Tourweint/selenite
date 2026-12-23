/**
 * 总管记忆拆分 · 存量迁移（2026-12-23）
 *
 * 把总管会话里散落的存量记忆按新归属口径重新分类：
 * - `session:<id>`：先按 `partner_session_links` 认会话归属——真执事会话 → `partner:<id>`；
 *   其余（总管 / 未链接）按「公共语义」判：明说 + 长期成立 → `global`，情景 / 推断 → `partner:chief`。
 * - `global`：只搬「既不是公共语义、也不是导入 / 提升来的」条目（推断类不该躺在共享层）。
 * - `memory_documents`：跟着它的原子记忆走（多数派），没有原子时按会话归属。
 *
 * 幂等：搬完再跑一遍没有可搬的行。`memory_fts` 只镜像 content，不含 scope → 不需要重灌。
 *
 * 用法（在 `ts/apps/server` 下）：
 *   node ../../node_modules/tsx/dist/cli.mjs scripts/memory-chief-split.ts            # 只看计划
 *   node ../../node_modules/tsx/dist/cli.mjs scripts/memory-chief-split.ts --apply    # 真搬（先备份）
 * 可选：`--db <memory.db>`、`--partners <partners.sqlite>`（默认取 .data/ 下的运行库）。
 *
 * 运行中的服务照常可用：写操作在 `BEGIN IMMEDIATE` 里，配 `busy_timeout`；
 * 备份用 `VACUUM INTO`（一致性快照，失败则退回文件拷贝）。
 */
import { copyFileSync, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { MemoryEngine, SqliteMemoryStore, type MemoryKind, type Veracity } from "@lifediary/memory";
import { isSharedFact } from "@lifediary/agent/memory-ownership.ts";
import { readUserProfile } from "@lifediary/agent/user-profile.ts";

const CHIEF_SCOPE = "partner:chief";
const CHIEF_PARTNER_ID = "chief";

const argv = process.argv.slice(2);
const apply = argv.includes("--apply");
function argOf(name: string): string | undefined {
	const index = argv.indexOf(name);
	return index >= 0 ? argv[index + 1] : undefined;
}

const serverRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const memoryPath = resolve(argOf("--db") ?? process.env.MEMORY_DB_PATH ?? join(serverRoot, ".data", "memory.db"));
const partnersPath = resolve(
	argOf("--partners") ?? process.env.PARTNERS_DB_PATH ?? join(serverRoot, ".data", "partners.sqlite"),
);

if (!existsSync(memoryPath)) {
	console.error(`[split] 找不到记忆库：${memoryPath}`);
	process.exit(1);
}

/** session id → 链接的执事 id（与 `PartnersStore.partnerIdOfSession` 同一句 SQL）。 */
function loadLinks(path: string): Map<number, string> {
	const links = new Map<number, string>();
	if (!existsSync(path)) {
		console.warn(`[split] 找不到执事库（按无链接处理）：${path}`);
		return links;
	}
	const db = new DatabaseSync(path);
	try {
		const rows = db
			.prepare(
				"SELECT partner_id, session_id FROM partner_session_links WHERE session_id > 0 ORDER BY created_at",
			)
			.all() as Array<{ partner_id?: unknown; session_id?: unknown }>;
		for (const row of rows) {
			const sessionId = Number(row.session_id);
			if (!Number.isFinite(sessionId) || links.has(sessionId)) continue;
			links.set(sessionId, String(row.partner_id));
		}
	} finally {
		db.close();
	}
	return links;
}

interface MemoryRow {
	id: string;
	kind: string;
	veracity: string;
	source: string;
	scope: string;
	doc_id: string | null;
}

interface Move {
	id: string;
	from: string;
	to: string;
	why: string;
}

const links = loadLinks(partnersPath);
const db = new DatabaseSync(memoryPath);
db.exec("PRAGMA busy_timeout = 5000");

const rows = db
	.prepare("SELECT id, kind, veracity, source, scope, doc_id FROM memories WHERE scope LIKE 'session:%' OR scope = 'global'")
	.all() as unknown as MemoryRow[];

function candidateOf(row: MemoryRow) {
	return { kind: row.kind as MemoryKind, veracity: row.veracity as Veracity, source: row.source };
}

function targetOf(row: MemoryRow): { to: string; why: string } | null {
	if (row.scope === "global") {
		// 共享层：只搬「既非公共语义、也不是导入 / 提升来的」。
		if (isSharedFact(candidateOf(row))) return null;
		if (row.veracity === "imported") return null;
		if (row.source.startsWith("import") || row.source === "promoted" || row.source.startsWith("shared-promoted")) {
			return null;
		}
		return { to: CHIEF_SCOPE, why: "共享层里既非公共语义、也不是导入 / 提升来的 → 总管私有" };
	}
	const sessionId = Number(row.scope.slice("session:".length));
	const linked = Number.isFinite(sessionId) ? links.get(sessionId) : undefined;
	if (linked && linked !== CHIEF_PARTNER_ID) {
		return { to: `partner:${linked}`, why: `会话 ${sessionId} 已链接执事 ${linked}` };
	}
	if (isSharedFact(candidateOf(row))) {
		return { to: "global", why: `总管会话 ${sessionId}：明说且长期成立 → 公共语义` };
	}
	return { to: CHIEF_SCOPE, why: `总管会话 ${sessionId}：情景 / 推断 → 总管私有` };
}

const moves: Move[] = [];
for (const row of rows) {
	const target = targetOf(row);
	if (!target || target.to === row.scope) continue;
	moves.push({ id: row.id, from: row.scope, to: target.to, why: target.why });
}

// 原文档案跟着原子记忆走（多数派）；没有原子时按会话归属。
const finalScopeOf = new Map<string, string>();
for (const row of rows) finalScopeOf.set(row.id, row.scope);
for (const move of moves) finalScopeOf.set(move.id, move.to);

const docMoves: Move[] = [];
const docs = db.prepare("SELECT id, scope FROM memory_documents WHERE scope LIKE 'session:%'").all() as unknown as Array<{
	id: string;
	scope: string;
}>;
const atomsByDoc = new Map<string, string[]>();
for (const row of db.prepare("SELECT id, doc_id FROM memories WHERE doc_id IS NOT NULL").all() as unknown as Array<{
	id: string;
	doc_id: string;
}>) {
	const list = atomsByDoc.get(row.doc_id) ?? [];
	list.push(finalScopeOf.get(row.id) ?? "session:unknown");
	atomsByDoc.set(row.doc_id, list);
}
for (const doc of docs) {
	const atoms = atomsByDoc.get(doc.id) ?? [];
	let to: string | null = null;
	if (atoms.length > 0) {
		const tally = new Map<string, number>();
		for (const scope of atoms) tally.set(scope, (tally.get(scope) ?? 0) + 1);
		to = [...tally.entries()].sort((a, b) => b[1] - a[1])[0]![0];
		if (to.startsWith("session:")) to = null;
	} else {
		const sessionId = Number(doc.scope.slice("session:".length));
		const linked = Number.isFinite(sessionId) ? links.get(sessionId) : undefined;
		to = linked && linked !== CHIEF_PARTNER_ID ? `partner:${linked}` : CHIEF_SCOPE;
	}
	if (to && to !== doc.scope) {
		docMoves.push({ id: doc.id, from: doc.scope, to, why: atoms.length > 0 ? "跟着原子记忆走" : "按会话归属" });
	}
}

// ── 计划 ────────────────────────────────────────────────
function tally(list: Move[]): Map<string, number> {
	const map = new Map<string, number>();
	for (const item of list) {
		const key = `${item.from} → ${item.to}`;
		map.set(key, (map.get(key) ?? 0) + 1);
	}
	return map;
}

console.log(`[split] 记忆库：${memoryPath}`);
console.log(`[split] 执事库：${partnersPath}（链接 ${links.size} 条）`);
console.log(`[split] 候选行：${rows.length}（session:* + global）`);
console.log(`[split] 待搬记忆：${moves.length} 条；待搬原文档案：${docMoves.length} 份`);
for (const [key, count] of tally(moves)) console.log(`  ${key}：${count}`);
for (const [key, count] of tally(docMoves)) console.log(`  档案 ${key}：${count}`);

if (moves.length === 0 && docMoves.length === 0) {
	console.log("[split] 没有可搬的存量，结束（幂等）。");
	db.close();
	process.exit(0);
}

if (!apply) {
	console.log("[split] dry-run：没有写任何东西。确认后加 --apply 真搬。");
	for (const move of moves.slice(0, 20)) console.log(`  ${move.id}  ${move.from} → ${move.to}  （${move.why}）`);
	db.close();
	process.exit(0);
}

// ── 备份 ────────────────────────────────────────────────
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const backupPath = `${memoryPath}.bak-${stamp}`;
try {
	db.exec(`VACUUM INTO '${backupPath.replace(/'/g, "''")}'`);
	console.log(`[split] 已备份（一致性快照）：${backupPath}`);
} catch (error) {
	copyFileSync(memoryPath, backupPath);
	for (const suffix of ["-wal", "-shm"]) {
		if (existsSync(`${memoryPath}${suffix}`)) copyFileSync(`${memoryPath}${suffix}`, `${backupPath}${suffix}`);
	}
	console.log(
		`[split] VACUUM INTO 失败（${error instanceof Error ? error.message : String(error)}），已退回文件拷贝：${backupPath}`,
	);
}

// ── 写 ──────────────────────────────────────────────────
db.exec("BEGIN IMMEDIATE");
try {
	const updateMemory = db.prepare("UPDATE memories SET scope = ? WHERE id = ?");
	for (const move of moves) updateMemory.run(move.to, move.id);
	const updateDoc = db.prepare("UPDATE memory_documents SET scope = ? WHERE id = ?");
	for (const move of docMoves) updateDoc.run(move.to, move.id);
	db.exec("COMMIT");
} catch (error) {
	db.exec("ROLLBACK");
	console.error(`[split] 写入失败，已回滚：${error instanceof Error ? error.message : String(error)}`);
	db.close();
	process.exit(1);
}
db.close();
console.log(`[split] 已搬记忆 ${moves.length} 条、原文档案 ${docMoves.length} 份。`);

// ── 派生层刷新 ──────────────────────────────────────────
const touched = new Set<string>();
for (const move of [...moves, ...docMoves]) {
	touched.add(move.from);
	touched.add(move.to);
}
const engine = new MemoryEngine({ store: new SqliteMemoryStore(memoryPath) });
for (const scope of touched) {
	try {
		engine.rebuildLayers(scope, { userProfile: scope === "global" ? readUserProfile(process.env) : "" });
		console.log(`[split] 派生层已刷新：${scope}`);
	} catch (error) {
		console.warn(`[split] 派生层刷新失败（${scope}）：${error instanceof Error ? error.message : String(error)}`);
	}
}
console.log("[split] 完成。运行中的服务要重启才吃到新代码的归属口径。");
