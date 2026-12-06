#!/usr/bin/env node
/**
 * 本地数据体检 / 清理（2026-12-06 P2）。
 *
 * 默认只读：
 *   1. `.data/` 体积 Top 20（文件级，递归 stat 汇总）；
 *   2. 所有 `*.sqlite`，标出「生产库 / 探针 QA 残留 / 其它」；
 *   3. 已迁移旧文件的 `*.migrated.bak`（说明原 JSON 已导入库）；
 *   4. `lifediary.sqlite` 的 `schema_migrations` 最大版本 vs 迁移目录最大版本。
 *
 * `--prune`：只删「探针 / QA 残留库」与 `*.migrated.bak`；
 * 不删生产库、不删 JSON。删前打印清单，必须再加 `--yes` 才动手。
 *
 * 退出码：0 正常；1 发现问题（schema 版本落后 / 读库失败）；2 参数错误。
 *
 * 用法（在 ts/apps/server 下）：
 *   pnpm exec tsx scripts/data-doctor.ts
 *   pnpm exec tsx scripts/data-doctor.ts --prune
 *   pnpm exec tsx scripts/data-doctor.ts --prune --yes
 */

import { existsSync, readdirSync, rmSync, statSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

const DEFAULT_DATA_DIR = resolve(import.meta.dirname, "..", ".data");
const MIGRATIONS_DIR = resolve(import.meta.dirname, "..", "migrations");

/** 探针 / QA 残留库的文件名前缀（按任务口径，只认前缀）。 */
const PROBE_PREFIXES = ["probe-", "qa-", "verify-", "ui-smoke", "ui-verify", "manual-probe"];

/** 已知生产 / 业务库；不在名单里的标「其它」，--prune 也不碰。 */
const PRODUCTION_DBS = new Set([
	"lifediary.sqlite",
	"agent.sqlite",
	"chat-events.sqlite",
	"projects.sqlite",
	"partners.sqlite",
	"delegations.sqlite",
	"compaction-archive.sqlite",
	"diary.sqlite",
	"memory.db",
	"memory.sqlite",
]);

const BACKUP_SUFFIX = ".migrated.bak";
/** 「可人工清理」的大文件门槛（只提示，不删）。 */
const LARGE_FILE_BYTES = 5 * 1024 * 1024;

interface Options {
	prune: boolean;
	yes: boolean;
	help: boolean;
	dataDir?: string;
}

interface FileEntry {
	path: string;
	rel: string;
	size: number;
	mtimeMs: number;
}

interface SqliteEntry extends FileEntry {
	kind: SqliteKind;
}

type SqliteKind = "生产库" | "备份/测试产物" | "探针/QA 残留" | "其它";

interface PruneCandidate {
	path: string;
	rel: string;
	size: number;
	/** 展示用来源：残留库 / 残留库副文件 / 迁移备份。 */
	source: string;
}

function parseArgs(argv: string[]): Options {
	const options: Options = { prune: false, yes: false, help: false };
	for (let i = 0; i < argv.length; i += 1) {
		const token = argv[i];
		const eq = token.indexOf("=");
		const flag = token.startsWith("--") && eq >= 0 ? token.slice(0, eq) : token;
		const inline = eq >= 0 ? token.slice(eq + 1) : undefined;
		const value = (): string => {
			if (inline !== undefined) return inline;
			const next = argv[i + 1];
			if (next === undefined || next.startsWith("--")) throw new Error(`缺少 ${flag} 的值`);
			i += 1;
			return next;
		};
		switch (flag) {
			case "--prune":
				options.prune = true;
				break;
			case "--yes":
			case "-y":
				options.yes = true;
				break;
			case "--help":
			case "-h":
				options.help = true;
				break;
			case "--data-dir":
				options.dataDir = resolve(value());
				break;
			default:
				throw new Error(`未知参数：${token}`);
		}
	}
	return options;
}

function printUsage(): void {
	console.log(`本地数据体检（data-doctor）

用法：
  tsx scripts/data-doctor.ts [--data-dir <目录>]
  tsx scripts/data-doctor.ts --prune [--yes]

  --prune        只删探针 / QA 残留库与 *.migrated.bak（不删生产库、不删 JSON）
  --yes, -y      与 --prune 连用；没有它只打印清单，不删除
  --data-dir     数据目录，默认 <apps/server>/.data
  --help, -h     显示本帮助

退出码：0 正常；1 发现问题（schema 版本落后 / 读库失败）；2 参数错误。`);
}

function errorLine(error: unknown): string {
	return (error instanceof Error ? error.message : String(error))
		.replace(/\s+/g, " ")
		.slice(0, 200);
}

function humanSize(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	const units = ["KB", "MB", "GB", "TB"];
	let value = bytes / 1024;
	let unit = 0;
	while (value >= 1024 && unit < units.length - 1) {
		value /= 1024;
		unit += 1;
	}
	return `${value >= 10 ? value.toFixed(0) : value.toFixed(1)} ${units[unit]}`;
}

/** 中文按 2 列宽算，保证表格在终端里大致对齐。 */
function displayWidth(text: string): number {
	let width = 0;
	for (const char of text) {
		const code = char.codePointAt(0) ?? 0;
		const wide =
			code >= 0x1100 &&
			(code <= 0x115f ||
				code === 0x2329 ||
				code === 0x232a ||
				(code >= 0x2e80 && code <= 0xa4cf) ||
				(code >= 0xac00 && code <= 0xd7a3) ||
				(code >= 0xf900 && code <= 0xfaff) ||
				(code >= 0xfe10 && code <= 0xfe19) ||
				(code >= 0xfe30 && code <= 0xfe6f) ||
				(code >= 0xff00 && code <= 0xff60) ||
				(code >= 0xffe0 && code <= 0xffe6));
		width += wide ? 2 : 1;
	}
	return width;
}

function pad(text: string, width: number): string {
	return text + " ".repeat(Math.max(0, width - displayWidth(text)));
}

function printTable(headers: string[], rows: string[][]): void {
	const widths = headers.map((header, index) =>
		Math.max(displayWidth(header), ...rows.map((row) => displayWidth(row[index] ?? ""))),
	);
	const line = (row: string[]): string =>
		row.map((cell, index) => pad(cell, widths[index] ?? 0)).join("  ").trimEnd();
	console.log(`  ${line(headers)}`);
	console.log(`  ${widths.map((width) => "─".repeat(width)).join("  ")}`);
	for (const row of rows) console.log(`  ${line(row)}`);
}

function walkFiles(dir: string): FileEntry[] {
	const files: FileEntry[] = [];
	const walk = (current: string): void => {
		let entries;
		try {
			entries = readdirSync(current, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			const full = join(current, entry.name);
			if (entry.isDirectory()) {
				walk(full);
				continue;
			}
			if (!entry.isFile()) continue;
			let stat;
			try {
				stat = statSync(full);
			} catch {
				continue;
			}
			files.push({
				path: full,
				rel: relative(dir, full),
				size: stat.size,
				mtimeMs: stat.mtimeMs,
			});
		}
	};
	walk(dir);
	return files;
}

function pathSegments(rel: string): string[] {
	return rel.split(/[\\/]+/).filter((part) => part.length > 0);
}

/**
 * 备份 / 测试产物：备份目录、显式备份后缀、快照文件。
 * 这些一律不参与 --prune，单独列给人工判断。
 */
function isBackupOrTestPath(rel: string): boolean {
	const segments = pathSegments(rel);
	const dirs = segments.slice(0, -1).map((part) => part.toLowerCase());
	const base = (segments.at(-1) ?? "").toLowerCase();
	if (dirs.some((dir) => /^backup(-|$)/.test(dir) || dir === "ui-verify" || dir === "e1-browser")) {
		return true;
	}
	if (/\.bak(-|$|\.)/.test(base) || base.includes(".original-bytes") || base.includes("vacuum-snapshot")) {
		return true;
	}
	return false;
}

function classifySqlite(rel: string): SqliteKind {
	if (isBackupOrTestPath(rel)) return "备份/测试产物";
	const segments = pathSegments(rel);
	const base = (segments.at(-1) ?? "").toLowerCase();
	const inProbeDir = segments
		.slice(0, -1)
		.some((dir) => PROBE_PREFIXES.some((prefix) => dir.toLowerCase().startsWith(prefix)));
	if (inProbeDir || PROBE_PREFIXES.some((prefix) => base.startsWith(prefix)) || /-probe-/.test(base)) {
		return "探针/QA 残留";
	}
	if (PRODUCTION_DBS.has(base)) return "生产库";
	// 本机执行器池：pool-0..3.sqlite 是生产数据，不是探针残留。
	if (segments.length === 2 && segments[0].toLowerCase() === "worker-pool" && /^pool-\d+\.sqlite$/.test(base)) {
		return "生产库";
	}
	// 根目录 ctx-*.sqlite 是上下文探针留下的生产口径库，按生产处理（人工确认后再动）。
	if (segments.length === 1 && base.startsWith("ctx-")) return "生产库";
	return "其它";
}

function maxMigrationVersion(dir: string): number | null {
	let entries: string[];
	try {
		entries = readdirSync(dir);
	} catch (error) {
		console.warn(`[doctor] 迁移目录不可读：${dir}: ${errorLine(error)}`);
		return null;
	}
	let max = 0;
	for (const name of entries) {
		const match = /^(\d+)-.+\.sql$/i.exec(name);
		if (!match) continue;
		const version = Number(match[1]);
		if (Number.isSafeInteger(version) && version > max) max = version;
	}
	return max;
}

interface DbVersion {
	version: number | null;
	error?: string;
}

function readDbVersion(path: string): DbVersion {
	try {
		const db = new DatabaseSync(path, { readOnly: true });
		try {
			const table = db
				.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'")
				.get() as { name?: string } | undefined;
			if (!table) return { version: 0 };
			const row = db
				.prepare("SELECT MAX(version) AS version FROM schema_migrations")
				.get() as { version?: number | null } | undefined;
			return { version: Number(row?.version ?? 0) };
		} finally {
			db.close();
		}
	} catch (error) {
		return { version: null, error: errorLine(error) };
	}
}

function collectPruneCandidates(files: FileEntry[]): PruneCandidate[] {
	const candidates = new Map<string, PruneCandidate>();
	const add = (path: string, rel: string, size: number, source: string): void => {
		if (candidates.has(path)) return;
		candidates.set(path, { path, rel, size, source });
	};

	for (const file of files) {
		const lower = basename(file.path).toLowerCase();
		const kind = classifySqlite(file.rel);
		if (kind === "探针/QA 残留" && lower.endsWith(".sqlite")) {
			add(file.path, file.rel, file.size, "残留库");
			// 主库删了，WAL / SHM 没有保留意义；存在就一起删。
			for (const suffix of ["-wal", "-shm"]) {
				const sidecar = `${file.path}${suffix}`;
				if (!existsSync(sidecar)) continue;
				try {
					const stat = statSync(sidecar);
					add(sidecar, `${file.rel}${suffix}`, stat.size, "残留库副文件");
				} catch {
					/* 读不到就不列，不挡主库 */
				}
			}
		}
		if (file.rel.endsWith(BACKUP_SUFFIX)) {
			add(file.path, file.rel, file.size, "迁移备份");
		}
	}
	return [...candidates.values()].sort((a, b) => b.size - a.size || a.rel.localeCompare(b.rel));
}

function formatTime(ms: number): string {
	return new Date(ms).toISOString().replace("T", " ").slice(0, 16);
}

function main(): number {
	let options: Options;
	try {
		options = parseArgs(process.argv.slice(2));
	} catch (error) {
		console.error(`[doctor] ${errorLine(error)}`);
		printUsage();
		return 2;
	}
	if (options.help) {
		printUsage();
		return 0;
	}

	const dataDir = options.dataDir ?? DEFAULT_DATA_DIR;
	if (!existsSync(dataDir)) {
		console.log(`数据目录不存在：${dataDir}`);
		console.log("（首次启动服务后会创建；现在没有可体检的内容。）");
		return 0;
	}

	console.log("本地数据体检（data-doctor）");
	console.log(`  数据目录：${dataDir}`);
	console.log(`  体检时间：${formatTime(Date.now())}`);
	console.log("");

	const files = walkFiles(dataDir);
	const totalBytes = files.reduce((sum, file) => sum + file.size, 0);

	console.log(`== .data 体积 Top 20（文件级，共 ${files.length} 个文件 / ${humanSize(totalBytes)}）==`);
	const top = [...files].sort((a, b) => b.size - a.size || a.rel.localeCompare(b.rel)).slice(0, 20);
	if (top.length === 0) {
		console.log("  （空）");
	} else {
		printTable(
			["#", "大小", "文件"],
			top.map((file, index) => [String(index + 1), humanSize(file.size), file.rel]),
		);
	}
	console.log("");

	const sqlites: SqliteEntry[] = files
		.filter((file) => file.rel.toLowerCase().endsWith(".sqlite"))
		.map((file) => ({ ...file, kind: classifySqlite(file.rel) }))
		.sort((a, b) => b.size - a.size || a.rel.localeCompare(b.rel));

	console.log(`== SQLite 库（${sqlites.length} 个）==`);
	if (sqlites.length === 0) {
		console.log("  （无）");
	} else {
		printTable(
			["大小", "分类", "文件"],
			sqlites.map((file) => [humanSize(file.size), file.kind, file.rel]),
		);
		const residue = sqlites.filter((file) => file.kind === "探针/QA 残留");
		const residueBytes = residue.reduce((sum, file) => sum + file.size, 0);
		console.log(
			`  生产库 / 备份不会被 --prune 删除；探针/QA 残留 ${residue.length} 个（${humanSize(residueBytes)}）按文件名前缀识别。`,
		);
	}
	const walFiles = files.filter((file) => file.rel.toLowerCase().endsWith("-wal"));
	const walBytes = walFiles.reduce((sum, file) => sum + file.size, 0);
	console.log(
		`  WAL 合计：${humanSize(walBytes)} / ${walFiles.length} 个文件；异常退出会留下大 WAL，建议服务正常关闭或定期 checkpoint。`,
	);
	// 阶段 1.1 A：大结果落盘目录（模型可再生成，保留 7 天）。
	const toolResultFiles = files.filter((file) => pathSegments(file.rel)[0]?.toLowerCase() === "tool-results");
	const toolResultBytes = toolResultFiles.reduce((sum, file) => sum + file.size, 0);
	console.log(
		`  工具结果落盘（tool-results）：${toolResultFiles.length} 个文件 / ${humanSize(toolResultBytes)}（保留 7 天，storage-retention 清理）`,
	);
	console.log("");

	const backups = files.filter((file) => file.rel.endsWith(BACKUP_SUFFIX));
	console.log(`== 已迁移旧文件（*.migrated.bak，${backups.length} 个）==`);
	if (backups.length === 0) {
		console.log("  （无）");
	} else {
		printTable(
			["大小", "状态", "文件"],
			backups.map((file) => {
				const original = file.path.slice(0, -BACKUP_SUFFIX.length);
				return [
					humanSize(file.size),
					existsSync(original) ? "原文件仍在" : "已改名（仅备份）",
					file.rel,
				];
			}),
		);
	}
	console.log("");

	console.log("== 可人工清理（只提示，不删）==");
	const largeDirs: Array<{ rel: string; size: number }> = [];
	try {
		for (const entry of readdirSync(dataDir, { withFileTypes: true })) {
			if (!entry.isDirectory() || !/^backup/i.test(entry.name)) continue;
			const dir = join(dataDir, entry.name);
			const size = walkFiles(dir).reduce((sum, file) => sum + file.size, 0);
			largeDirs.push({ rel: entry.name, size });
		}
	} catch {
		/* 目录不可读就不列 */
	}
	const largeFiles = files
		.filter(
			(file) =>
				file.size >= LARGE_FILE_BYTES &&
				!isBackupOrTestPath(file.rel) &&
				!/\.(sqlite|db)(-wal|-shm)?$/i.test(file.rel),
		)
		.sort((a, b) => b.size - a.size)
		.slice(0, 10);
	const cleanupRows: string[][] = [
		...largeDirs.map((dir) => [humanSize(dir.size), "备份目录", dir.rel]),
		...largeFiles.map((file) => [humanSize(file.size), "大文件", file.rel]),
	];
	if (cleanupRows.length === 0) {
		console.log("  （没有超过阈值的备份目录 / 大文件）");
	} else {
		printTable(["大小", "类型", "路径"], cleanupRows);
		console.log("  只提示，不删；确认后可手动处理。");
	}
	console.log("");

	console.log("== schema 版本 ==");
	const dbPath = join(dataDir, "lifediary.sqlite");
	const dirVersion = maxMigrationVersion(MIGRATIONS_DIR);
	let versionProblem = false;
	if (!existsSync(dbPath)) {
		console.log(`  库：${dbPath}`);
		console.log("  未找到本地库（首次启动服务会创建并完成迁移）。");
		if (dirVersion !== null && dirVersion > 0) {
			console.log(`  迁移目录最大版本：${dirVersion}`);
		}
	} else {
		const dbVersion = readDbVersion(dbPath);
		console.log(`  库：${dbPath}`);
		if (dirVersion === null) {
			console.log("  ⚠ 迁移目录不可读，无法核对版本。");
			versionProblem = true;
		} else if (dbVersion.version === null) {
			console.log(`  ⚠ 读库失败：${dbVersion.error ?? "未知错误"}`);
			versionProblem = true;
		} else {
			console.log(`  库版本：${dbVersion.version}；迁移目录最大版本：${dirVersion}`);
			if (dbVersion.version < dirVersion) {
				console.log(
					`  ⚠ 版本落后（库 ${dbVersion.version} < 目录 ${dirVersion}）：启动一次服务完成迁移。`,
				);
				versionProblem = true;
			} else if (dbVersion.version > dirVersion) {
				console.log(
					`  ⚠ 库版本高于迁移目录（库 ${dbVersion.version} > 目录 ${dirVersion}）：代码可能比库旧，请核对部署。`,
				);
				versionProblem = true;
			} else {
				console.log("  ✓ 一致");
			}
		}
	}
	console.log("");

	if (options.prune) {
		const candidates = collectPruneCandidates(files);
		const bytes = candidates.reduce((sum, item) => sum + item.size, 0);
		console.log(`== --prune 候选（${candidates.length} 个文件 / ${humanSize(bytes)}）==`);
		if (candidates.length === 0) {
			console.log("  （没有可清理的探针/QA 残留库或迁移备份）");
		} else {
			printTable(
				["大小", "来源", "文件"],
				candidates.map((item) => [humanSize(item.size), item.source, item.rel]),
			);
			console.log(`  将删除 ${candidates.length} 个文件 / 共 ${humanSize(bytes)}。`);
		}
		// 自检：删除集里只要混进生产库、备份目录或备份/测试产物，就整批中止。
		const protectedHits = candidates.filter((item) => {
			const segments = pathSegments(item.rel);
			const dirs = segments.slice(0, -1).map((part) => part.toLowerCase());
			if (dirs.some((dir) => /^backup(-|$)/.test(dir) || dir === "ui-verify" || dir === "e1-browser")) {
				return true;
			}
			if (item.rel.toLowerCase().endsWith(".sqlite")) {
				return classifySqlite(item.rel) !== "探针/QA 残留";
			}
			return false;
		});
		if (protectedHits.length > 0) {
			console.log(`  ⚠ 自检失败：删除集包含生产/备份项 ${protectedHits.length} 个，已中止，未删除任何文件。`);
			for (const item of protectedHits) console.log(`    - ${item.rel}`);
			versionProblem = true;
		} else if (!options.yes) {
			console.log("  未删除。确认无误后追加 --yes 重跑：tsx scripts/data-doctor.ts --prune --yes");
		} else if (candidates.length > 0) {
			let deleted = 0;
			let freed = 0;
			let failed = 0;
			for (const item of candidates) {
				try {
					rmSync(item.path, { force: true });
					deleted += 1;
					freed += item.size;
				} catch (error) {
					failed += 1;
					console.warn(`[doctor] 删除失败：${item.rel}: ${errorLine(error)}`);
				}
			}
			console.log(`  已删除 ${deleted} 项，释放 ${humanSize(freed)}${failed > 0 ? `；失败 ${failed} 项` : ""}。`);
			if (failed > 0) versionProblem = true;
		}
	} else {
		console.log("只读模式：未做任何删除。要清理探针/QA 残留库与迁移备份，加 --prune（再加 --yes 才动手）。");
	}

	return versionProblem ? 1 : 0;
}

process.exit(main());
