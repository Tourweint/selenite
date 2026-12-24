/**
 * 记忆存量盘点与处置预演 · 只读干跑（2026-12-24）
 *
 * 对应「票3 · 存量盘点与治理预演」：只对库副本做只读查询，默认 **dry-run**，
 * 不加 `--apply` 绝不写主库。判据与票2一致（参照 `ts/packages/memory/src/recall.ts`
 * 的 `findSimilarMemories` / `dedupeRecallHits` 与 `consolidate.ts` 的 `normalizeContent`，
 * 本脚本内联复刻，只读参考、不改源文件）：
 *
 *   - 必须**同 scope + 同 kind** 才进候选；
 *   - 相似度：规范化全等 = 1；短串（≥4 字）被长串包含 = 0.9；否则字符二元组 Jaccard ≥ 阈值（默认 0.5）；
 *   - 候选只认 active（未归档、未被取代）；长度比 > 2.5 直接跳过；
 *   - 豁免类（`work` / `intention` / `impression` / `contract`，见 consolidate.ts MERGE_EXEMPT）
 *     不参与确定性合并 / 强化，只列人工裁决。
 *
 * 输出分组：
 *   - `exact`：同 scope+kind 规范化全等（可确定性归档冗余条）；
 *   - `near` ：同 scope+kind 近似（Jaccard ≥ 阈值，人工复核后再定）；
 *   - `cross-kind`：正文全等但 kind 不同（晋升镜像对，人工裁决，不自动归档）；
 *   - `exempt-near`：豁免类近对（履历 / 印象 / 规矩 / 承诺，append-only，保留全部）；
 *   - `proposals`：`.data/memory-proposals.json` 积压建议逐条对账；
 *   - `render`：注入快照 / 画像 / 日账磁盘渲染与库内差异。
 *
 * 用法（在 `ts/apps/server` 下）：
 *   node ../../node_modules/tsx/dist/cli.mjs scripts/memory-triage-20261224.ts              # dry-run 盘点
 *   node ../../node_modules/tsx/dist/cli.mjs scripts/memory-triage-20261224.ts --apply      # 真改（本票不执行）
 * 可选：`--db <memory.db>`、`--threshold <0..1>`、`--proposals <file>`、`--rendered-root <dir>`、`--json`。
 *
 * 写库口径（`--apply` 才生效）：写前 `VACUUM INTO` 一致性快照；`BEGIN IMMEDIATE` + `busy_timeout`；
 * 已归档 / 已被取代的行跳过（幂等）；只归档被取代条（`archived_at` + `superseded_by`），不删行；
 * 派生层刷新不在本脚本做，改完由人工后续跑 `rebuildLayers`。
 */
import { copyFileSync, existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

const argv = process.argv.slice(2);
const apply = argv.includes("--apply");
function argOf(name: string): string | undefined {
	const index = argv.indexOf(name);
	return index >= 0 ? argv[index + 1] : undefined;
}
const threshold = Number(argOf("--threshold") ?? 0.5);

const serverRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const memoryPath = resolve(argOf("--db") ?? process.env.MEMORY_DB_PATH ?? join(serverRoot, ".data", "memory.db"));
const proposalsPath = resolve(argOf("--proposals") ?? join(serverRoot, ".data", "memory-proposals.json"));
const renderedRoot = resolve(argOf("--rendered-root") ?? join(serverRoot, ".data", "memory", "rendered"));

if (!existsSync(memoryPath)) {
	console.error(`[triage] 找不到记忆库：${memoryPath}`);
	process.exit(1);
}

// ── 判据（内联自 memory 包，只读参考）──────────────────────────────

/** 与 consolidate.ts normalizeContent 同口径：全角→半角、空白折叠、剥句末标点。 */
function normalizeContent(text: string): string {
	const halfWidth = String(text || "")
		.replace(/[\uFF01-\uFF5E]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
		.replace(/\u3000/g, " ");
	return halfWidth
		.replace(/\s+/g, " ")
		.trim()
		.replace(/[。．.！!？?；;，,、…~～]+$/u, "")
		.trim();
}

function bigrams(text: string): Set<string> {
	const set = new Set<string>();
	for (let i = 0; i < text.length - 1; i += 1) set.add(text.slice(i, i + 2));
	return set;
}

function jaccard(left: Set<string>, right: Set<string>): number {
	if (left.size === 0 || right.size === 0) return 0;
	let shared = 0;
	const [small, large] = left.size <= right.size ? [left, right] : [right, left];
	for (const gram of small) if (large.has(gram)) shared += 1;
	return shared / (left.size + right.size - shared);
}

/** 与 recall.ts 同口径：短于 12 字不做包含 / Jaccard；长度比 > 2.5 跳过。 */
const MIN_CHARS = 12;
const MAX_RATIO = 2.5;

function similarity(a: string, b: string): number {
	const an = normalizeContent(a);
	const bn = normalizeContent(b);
	if (!an || !bn) return 0;
	if (an === bn) return 1;
	const [shorter, longer] = an.length <= bn.length ? [an, bn] : [bn, an];
	if (shorter.length < MIN_CHARS) return 0;
	if (longer.length / shorter.length > MAX_RATIO) return 0;
	if (shorter.length >= 4 && longer.includes(shorter)) return 0.9;
	return jaccard(bigrams(an), bigrams(bn));
}

/** consolidate.ts MERGE_EXEMPT：履历 / 印象 / 规矩 / 承诺不参与确定性合并。 */
const MERGE_EXEMPT = new Set(["work", "intention", "impression", "contract"]);

interface MemoryRow {
	id: string;
	kind: string;
	scope: string;
	content: string;
	importance: number;
	veracity: string;
	source: string;
	created_at: string;
	archived_at: string | null;
	superseded_by: string | null;
	recall_count: number;
	usage_count: number;
}

const statusOf = (row: MemoryRow): "active" | "archived" | "superseded" =>
	row.archived_at ? "archived" : row.superseded_by ? "superseded" : "active";

const db = new DatabaseSync(memoryPath, apply ? undefined : { readOnly: true });
db.exec("PRAGMA busy_timeout = 5000");

const rows = db
	.prepare(
		`SELECT id, kind, scope, content, importance, veracity, source, created_at, archived_at, superseded_by,
		        recall_count, usage_count
		 FROM memories`,
	)
	.all() as unknown as MemoryRow[];

const live = rows.filter((row) => statusOf(row) === "active");
const byId = new Map(rows.map((row) => [row.id, row]));

// ── 分组：全等（同 scope+kind / 跨 kind）与近似 ─────────────────────

interface Pair {
	kind: "exact" | "near" | "cross-kind" | "exempt-near";
	scope: string;
	kindName: string;
	similarity: number;
	keep: MemoryRow;
	drop: MemoryRow;
	basis: string;
	action: "archive" | "manual";
}

const pairs: Pair[] = [];
const exactByNorm = new Map<string, MemoryRow[]>();

for (const row of live) {
	const norm = normalizeContent(row.content);
	if (!norm) continue;
	const key = `${row.scope}￿${row.kind}￿${norm}`;
	const group = exactByNorm.get(key) ?? [];
	group.push(row);
	exactByNorm.set(key, group);
}

// 跨 kind 全等（不限 kind，按 scope + 规范化正文归集）
const crossByNorm = new Map<string, MemoryRow[]>();
for (const row of live) {
	const norm = normalizeContent(row.content);
	if (!norm) continue;
	const key = `${row.scope}￿${norm}`;
	const group = crossByNorm.get(key) ?? [];
	group.push(row);
	crossByNorm.set(key, group);
}

function pickKeep(group: MemoryRow[]): MemoryRow {
	// 与 recall.ts 排序同向：相似度高者优先，其次 created_at 新者优先。
	return [...group].sort((x, y) => {
		if (Number(y.importance) !== Number(x.importance)) return Number(y.importance) - Number(x.importance);
		return y.created_at < x.created_at ? -1 : 1;
	})[0]!;
}

const seen = new Set<string>();
const pairKey = (a: string, b: string) => [a, b].sort().join("￿");

for (const group of exactByNorm.values()) {
	if (group.length < 2) continue;
	const keep = pickKeep(group);
	for (const drop of group) {
		if (drop.id === keep.id) continue;
		const key = pairKey(keep.id, drop.id);
		if (seen.has(key)) continue;
		seen.add(key);
		pairs.push({
			kind: "exact",
			scope: keep.scope,
			kindName: keep.kind,
			similarity: 1,
			keep,
			drop,
			basis: "规范化全等",
			action: "archive",
		});
	}
}

// 近似对（同 scope+kind，active）
for (let i = 0; i < live.length; i += 1) {
	const a = live[i]!;
	for (let j = i + 1; j < live.length; j += 1) {
		const b = live[j]!;
		if (a.scope !== b.scope || a.kind !== b.kind) continue;
		const sim = similarity(a.content, b.content);
		if (sim < threshold) continue;
		const key = pairKey(a.id, b.id);
		if (seen.has(key)) continue;
		seen.add(key);
		const exempt = MERGE_EXEMPT.has(a.kind);
		const basis =
			sim === 1 ? "规范化全等" : sim === 0.9 ? "短串被包含" : `二元组 Jaccard=${sim.toFixed(3)}`;
		pairs.push({
			kind: exempt ? "exempt-near" : "near",
			scope: a.scope,
			kindName: a.kind,
			similarity: sim,
			keep: pickKeep([a, b]),
			drop: a.id === pickKeep([a, b]).id ? b : a,
			basis: basis,
			action: exempt ? "manual" : "archive",
		});
	}
}

// 跨 kind 全等镜像（已进 exact 的不再重复）
for (const group of crossByNorm.values()) {
	if (group.length < 2) continue;
	const kinds = new Set(group.map((r) => r.kind));
	if (kinds.size < 2) continue;
	const keep = pickKeep(group);
	for (const drop of group) {
		if (drop.id === keep.id) continue;
		const key = pairKey(keep.id, drop.id);
		if (seen.has(key)) continue;
		seen.add(key);
		pairs.push({
			kind: "cross-kind",
			scope: keep.scope,
			kindName: `${keep.kind} ↔ ${drop.kind}`,
			similarity: 1,
			keep,
			drop,
			basis: "正文全等 · 跨 kind（晋升镜像）",
			action: "manual",
		});
	}
}

// ── proposals 积压对账 ────────────────────────────────────────────

interface ProposalBlock { generatedAt?: string; proposals?: Array<{ keepId: string; dropId: string; reason: string }> }
interface ProposalRow {
	scope: string;
	generatedAt: string | null;
	ageDays: string;
	keepId: string;
	dropId: string;
	keepStatus: string;
	dropStatus: string;
	kindMatch: boolean;
	bothExist: boolean;
	reason: string;
	action: "applyable" | "cross-kind" | "missing";
}

const proposalRows: ProposalRow[] = [];
if (existsSync(proposalsPath)) {
	const blocks = JSON.parse(readFileSync(proposalsPath, "utf8")) as Record<string, ProposalBlock>;
	const now = new Date();
	for (const [scope, block] of Object.entries(blocks)) {
		const gen = block.generatedAt ? new Date(block.generatedAt) : null;
		const ageDays = gen ? ((now.getTime() - gen.getTime()) / 86400000).toFixed(1) : "?";
		for (const p of block.proposals ?? []) {
			const keep = byId.get(p.keepId);
			const drop = byId.get(p.dropId);
			const bothExist = !!keep && !!drop;
			const kindMatch = !!keep && !!drop && keep.kind === drop.kind;
			const action: ProposalRow["action"] = !bothExist ? "missing" : kindMatch ? "applyable" : "cross-kind";
			proposalRows.push({
				scope,
				generatedAt: block.generatedAt ?? null,
				ageDays,
				keepId: p.keepId,
				dropId: p.dropId,
				keepStatus: keep ? statusOf(keep) : "缺失",
				dropStatus: drop ? statusOf(drop) : "缺失",
				kindMatch,
				bothExist,
				reason: p.reason,
				action,
			});
		}
	}
}

// ── 磁盘渲染对账 ──────────────────────────────────────────────────

function listMd(dir: string): string[] {
	if (!existsSync(dir)) return [];
	const walk = (d: string, prefix: string): string[] => {
		const out: string[] = [];
		for (const name of readdirSync(d)) {
			const p = join(d, name);
			if (statSync(p).isDirectory()) out.push(...walk(p, `${prefix}${name}/`));
			else if (name.endsWith(".md")) out.push(prefix + name);
		}
		return out;
	};
	return walk(dir, "");
}
const safeScope = (scope: string) => scope.replace(/[^a-zA-Z0-9._-]+/g, "_");
const INJECT_FILE: Record<string, string> = {
	memory: "MEMORY.md",
	user: "USER.md",
	alignment: "alignment.md",
	people: "people.md",
	groups: "groups.md",
};

const snapRows = db.prepare("SELECT owner_scope, section FROM memory_inject_snapshots").all() as Array<{
	owner_scope: string;
	section: string;
}>;
const profileRows = db
	.prepare("SELECT owner_scope, category, subject_key, status FROM memory_profiles WHERE status = 'active'")
	.all() as Array<{ owner_scope: string; category: string; subject_key: string; status: string }>;
const dailyBuckets = db
	.prepare(
		"SELECT scope, date(created_at) AS d FROM memories WHERE archived_at IS NULL AND superseded_by IS NULL GROUP BY scope, d",
	)
	.all() as Array<{ scope: string; d: string }>;

const renderReport: { missingInject: string[]; missingProfiles: string[]; dailyGap: Array<{ scope: string; missingOnDisk: string[]; staleOnDisk: string[] }> } = {
	missingInject: [],
	missingProfiles: [],
	dailyGap: [],
};

const diskInject = new Map<string, string[]>();
const scopesDir = join(renderedRoot, "scopes");
if (existsSync(scopesDir)) {
	for (const sd of readdirSync(scopesDir)) diskInject.set(sd, listMd(join(scopesDir, sd, "inject")));
}
diskInject.set("global", listMd(join(renderedRoot, "inject")));

for (const snap of snapRows) {
	const dir = snap.owner_scope === "global" ? "global" : safeScope(snap.owner_scope);
	const disk = diskInject.get(dir) ?? [];
	if (!disk.includes(INJECT_FILE[snap.section])) {
		renderReport.missingInject.push(`${snap.owner_scope} · ${snap.section}`);
	}
}

const diskProfiles = new Map<string, string[]>();
if (existsSync(scopesDir)) {
	for (const sd of readdirSync(scopesDir)) diskProfiles.set(sd, listMd(join(scopesDir, sd, "profiles")));
}
diskProfiles.set("global", listMd(join(renderedRoot, "profiles")));
for (const p of profileRows) {
	const dir = p.owner_scope === "global" ? "global" : safeScope(p.owner_scope);
	const disk = diskProfiles.get(dir) ?? [];
	if (disk.length === 0) renderReport.missingProfiles.push(`${p.owner_scope} · ${p.category}/${p.subject_key.slice(0, 24)}`);
}

const diskDaily = new Map<string, string[]>();
if (existsSync(scopesDir)) {
	for (const sd of readdirSync(scopesDir)) diskDaily.set(sd, listMd(join(scopesDir, sd, "daily")).map((f) => f.replace(/\.md$/, "")));
}
diskDaily.set("global", listMd(join(renderedRoot, "daily")).map((f) => f.replace(/\.md$/, "")));
const bucketsByScope = new Map<string, string[]>();
for (const b of dailyBuckets) {
	const g = bucketsByScope.get(b.scope) ?? [];
	g.push(b.d);
	bucketsByScope.set(b.scope, g);
}
for (const [scope, ds] of bucketsByScope) {
	const dir = scope === "global" ? "global" : safeScope(scope);
	const disk = diskDaily.get(dir) ?? [];
	const missingOnDisk = ds.filter((d) => !disk.includes(d));
	const staleOnDisk = disk.filter((d) => !ds.includes(d));
	if (missingOnDisk.length || staleOnDisk.length) {
		renderReport.dailyGap.push({ scope, missingOnDisk, staleOnDisk });
	}
}

// ── 汇总输出 ───────────────────────────────────────────────────────

const short = (text: string, n = 70) => {
	const flat = String(text || "").replace(/\s+/g, " ").trim();
	return flat.length > n ? `${flat.slice(0, n)}…` : flat;
};

const byKind = (key: Pair["kind"]) => pairs.filter((p) => p.kind === key);
const counts = {
	exact: byKind("exact").length,
	near: byKind("near").length,
	"cross-kind": byKind("cross-kind").length,
	"exempt-near": byKind("exempt-near").length,
};

console.log(`[triage] 记忆库：${memoryPath}`);
console.log(`[triage] 模式：${apply ? "真改（--apply）" : "dry-run（未写库）"}；Jaccard 阈值=${threshold}`);
console.log(`[triage] 条目总数=${rows.length} active=${live.length} archived=${rows.filter((r) => statusOf(r) === "archived").length} superseded=${rows.filter((r) => statusOf(r) === "superseded").length}`);
console.log(`[triage] 候选：exact=${counts.exact} near=${counts.near} cross-kind=${counts["cross-kind"]} exempt-near=${counts["exempt-near"]}`);

const printPair = (p: Pair) => {
	console.log(`  [${p.kind}] ${p.scope} · ${p.kindName} · ${p.basis} · 动作=${p.action}`);
	console.log(`      keep ${p.keep.id.slice(0, 13)} imp=${p.keep.importance.toFixed(2)} :: ${short(p.keep.content)}`);
	console.log(`      drop ${p.drop.id.slice(0, 13)} imp=${p.drop.importance.toFixed(2)} :: ${short(p.drop.content)}`);
};

for (const key of ["exact", "near", "cross-kind", "exempt-near"] as const) {
	const list = byKind(key);
	if (!list.length) continue;
	console.log(`\n── ${key}（${list.length}）──`);
	for (const p of list) printPair(p);
}

console.log(`\n── proposals 积压（${proposalRows.length}）──`);
for (const p of proposalRows) {
	console.log(`  [${p.action}] ${p.scope} 滞留=${p.ageDays}天 生成=${p.generatedAt ?? "-"}`);
	console.log(`      keep ${p.keepId.slice(0, 13)}(${p.keepStatus}) ↔ drop ${p.dropId.slice(0, 13)}(${p.dropStatus}) 同kind=${p.kindMatch}`);
	console.log(`      理由：${short(p.reason, 90)}`);
}

console.log(`\n── 磁盘渲染差异 ──`);
console.log(`  inject 缺盘（库内有 / 磁盘无）：${renderReport.missingInject.length} 处`);
for (const item of renderReport.missingInject.slice(0, 30)) console.log(`    ${item}`);
console.log(`  profiles 缺盘：${renderReport.missingProfiles.length} 条`);
for (const item of renderReport.missingProfiles.slice(0, 30)) console.log(`    ${item}`);
console.log(`  daily 差异 scope：${renderReport.dailyGap.length} 个`);
for (const g of renderReport.dailyGap.slice(0, 30)) {
	console.log(`    ${g.scope} 库内缺盘=[${g.missingOnDisk.join(", ")}] 盘内陈旧=[${g.staleOnDisk.join(", ")}]`);
}

// ── 写库（仅 --apply）─────────────────────────────────────────────

const actionable = pairs.filter((p) => p.action === "archive");
console.log(`\n[triage] 可确定性归档动作 ${actionable.length} 条；人工裁决 ${pairs.length - actionable.length} 条。`);

if (!apply) {
	console.log("[triage] dry-run：没有写任何东西。确认判据后加 --apply 真改。");
	db.close();
	process.exit(0);
}

if (actionable.length === 0) {
	console.log("[triage] 没有可执行动作，结束（幂等）。");
	db.close();
	process.exit(0);
}

// 一致性快照（VACUUM INTO，失败退回文件拷贝）
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const backupPath = `${memoryPath}.bak-${stamp}`;
try {
	db.exec(`VACUUM INTO '${backupPath.replace(/'/g, "''")}'`);
	console.log(`[triage] 已备份（一致性快照）：${backupPath}`);
} catch (error) {
	copyFileSync(memoryPath, backupPath);
	for (const suffix of ["-wal", "-shm"]) {
		if (existsSync(`${memoryPath}${suffix}`)) copyFileSync(`${memoryPath}${suffix}`, `${backupPath}${suffix}`);
	}
	console.log(`[triage] VACUUM INTO 失败，退回文件拷贝：${backupPath}（${error instanceof Error ? error.message : String(error)}）`);
}

const nowIso = new Date().toISOString();
db.exec("BEGIN IMMEDIATE");
try {
	const archive = db.prepare("UPDATE memories SET archived_at = ?, superseded_by = ?, superseded_at = ? WHERE id = ?");
	let applied = 0;
	for (const p of actionable) {
		const drop = byId.get(p.drop.id);
		if (!drop || statusOf(drop) !== "active") continue; // 幂等：已非 active 跳过
		archive.run(nowIso, p.keep.id, nowIso, p.drop.id);
		applied += 1;
	}
	db.exec("COMMIT");
	console.log(`[triage] 已归档 ${applied} 条；派生层刷新请后续人工跑 rebuildLayers。`);
} catch (error) {
	db.exec("ROLLBACK");
	console.error(`[triage] 写入失败，已回滚：${error instanceof Error ? error.message : String(error)}`);
	db.close();
	process.exit(1);
}

const memories = (db.prepare("SELECT COUNT(*) AS n FROM memories").get() as { n: number }).n;
const fts = (db.prepare("SELECT COUNT(*) AS n FROM memory_fts").get() as { n: number }).n;
console.log(`[triage] 校验：memories=${memories} / memory_fts=${fts}（行数应一致）。`);
db.close();
