/**
 * 记忆四层 · 派生渲染与项目记忆只读（2026-12-23）。
 *
 * 落盘位置（已拍板）：`.data/memory/rendered/`（`MEMORY_RENDERED_DIR` 可覆盖，测试用）。
 * - global：`inject/MEMORY.md|USER.md|alignment.md|people.md|groups.md`、`profiles/<category>/<key>.md`、`daily/YYYY-MM-DD.md`
 * - 其它 scope：`scopes/<safe-scope>/` 下同结构
 *
 * 这些文件全是**只读派生快照**：以数据库为准，重算会覆盖，不从文件反解回库。
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { MemoryEngine, MemoryInjectSnapshot, MemoryProfile } from "@lifediary/memory";
import { renderDailyMarkdown, renderReadonlyMarkdown, shortHash, type InjectSection } from "@lifediary/memory";
import { memoryEngine } from "@lifediary/agent/agent/assist.ts";
import { readUserProfile } from "@lifediary/agent/user-profile.ts";
import { projectsStore } from "@lifediary/agent/projects.ts";

const INJECT_FILE: Record<InjectSection, string> = {
	memory: "MEMORY.md",
	user: "USER.md",
	alignment: "alignment.md",
	people: "people.md",
	groups: "groups.md",
};

export { INJECT_FILE };

export function memoryRenderedRoot(env: NodeJS.ProcessEnv = process.env): string {
	const override = env.MEMORY_RENDERED_DIR?.trim();
	if (override) return override;
	const dbPath = env.MEMORY_DB_PATH ?? ".data/memory.db";
	return join(dirname(dbPath), "memory", "rendered");
}

function safeScopeDirName(scope: string): string {
	return scope.replace(/[^a-zA-Z0-9._-]+/g, "_");
}

export function memoryScopeRenderDir(scope: string, env: NodeJS.ProcessEnv = process.env): string {
	const root = memoryRenderedRoot(env);
	return scope === "global" ? root : join(root, "scopes", safeScopeDirName(scope));
}

function safeFilePart(text: string): string {
	return (text || "unknown").replace(/[\\/:*?"<>|]+/g, "_").replace(/\s+/g, " ").trim().slice(0, 80) || "unknown";
}

function writeAtomic(path: string, content: string): void {
	mkdirSync(dirname(path), { recursive: true });
	const tmp = `${path}.${process.pid}.tmp`;
	writeFileSync(tmp, content, "utf8");
	renameSync(tmp, path);
}

function renderSnapshot(scope: string, snapshot: MemoryInjectSnapshot): string {
	return renderReadonlyMarkdown({
		body: snapshot.contentMd,
		generatedAt: new Date(snapshot.generatedAt),
		hash: snapshot.hash,
		sourceCount: snapshot.sourceClaimIds.length,
		scope,
	});
}

function renderProfile(scope: string, profile: MemoryProfile): string {
	return renderReadonlyMarkdown({
		body: profile.contentMd,
		generatedAt: new Date(profile.generatedAt),
		hash: shortHash(profile.contentMd),
		sourceCount: profile.derivedFrom.length,
		scope,
	});
}

export interface RebuildLayersResult {
	scope: string;
	generatedAt: string;
	snapshotCount: number;
	profileCount: number;
	dailyFiles: number;
	dir: string;
	files: string[];
}

export function rebuildMemoryLayers(
	scope: string,
	options: { engine?: MemoryEngine | null; env?: NodeJS.ProcessEnv; now?: Date; userProfile?: string } = {},
): RebuildLayersResult {
	const env = options.env ?? process.env;
	const engine = options.engine === undefined ? memoryEngine : options.engine;
	if (!engine) throw new Error("memory_disabled");
	const now = options.now ?? new Date();
	const userProfile = options.userProfile ?? (scope === "global" ? readUserProfile(env) : "");
	const derived = engine.rebuildLayers(scope, { userProfile, now });
	const dir = memoryScopeRenderDir(scope, env);

	// 重算幂等：清掉这个 scope 的旧派生目录再写（不碰数据库与 .data 其它文件）。
	for (const child of ["inject", "profiles", "daily"]) {
		rmSync(join(dir, child), { recursive: true, force: true });
	}
	mkdirSync(dir, { recursive: true });

	const files: string[] = [];
	for (const snapshot of derived.snapshots) {
		const name = INJECT_FILE[snapshot.section];
		const path = join(dir, "inject", name);
		writeAtomic(path, renderSnapshot(scope, snapshot));
		files.push(join("inject", name));
	}
	for (const profile of derived.profiles) {
		const path = join(dir, "profiles", profile.category, `${safeFilePart(profile.subjectKey)}.md`);
		writeAtomic(path, renderProfile(scope, profile));
		files.push(join("profiles", profile.category, `${safeFilePart(profile.subjectKey)}.md`));
	}
	const buckets = engine.dailyBuckets(scope);
	for (const bucket of buckets) {
		const records = engine.listDailyClaims(scope, bucket.date);
		const path = join(dir, "daily", `${bucket.date}.md`);
		writeAtomic(path, renderDailyMarkdown(scope, bucket.date, records, now));
		files.push(join("daily", `${bucket.date}.md`));
	}

	return {
		scope,
		generatedAt: now.toISOString(),
		snapshotCount: derived.snapshots.length,
		profileCount: derived.profiles.length,
		dailyFiles: buckets.length,
		dir,
		files,
	};
}

// ── 项目记忆只读页（与「人的记忆」分开）──────────────────────

export interface ProjectMemoryDocSummary {
	id: string;
	title: string;
	path: string;
	chars: number;
}

export interface ProjectMemoryDocs {
	id: string;
	name: string;
	archived: boolean;
	rootPath: string;
	docs: ProjectMemoryDocSummary[];
}

function fileChars(path: string): number | null {
	try {
		const info = statSync(path);
		if (!info.isFile()) return null;
		return readFileSync(path, "utf8").length;
	} catch {
		return null;
	}
}

function agentsDocPath(rootPath: string): string | null {
	for (const name of ["AGENTS.md", "Agent.md", "agents.md"]) {
		const candidate = join(rootPath, name);
		if (existsSync(candidate)) return candidate;
	}
	return null;
}

export function listProjectMemoryDocs(): ProjectMemoryDocs[] {
	const out: ProjectMemoryDocs[] = [];
	let projects: Array<{ id: string; name: string; archived: boolean; rootPath: string }> = [];
	try {
		projects = projectsStore().listProjects(true).map((project) => ({
			id: project.id,
			name: project.name,
			archived: project.archived,
			rootPath: project.rootPath,
		}));
	} catch {
		return [];
	}
	for (const project of projects) {
		const docs: ProjectMemoryDocSummary[] = [];
		const agents = agentsDocPath(project.rootPath);
		if (agents) {
			const chars = fileChars(agents);
			if (chars !== null) {
				docs.push({ id: "agents", title: basename(agents), path: basename(agents), chars });
			}
		}
		const baselineDir = join(project.rootPath, "docs", "基线文档");
		if (existsSync(baselineDir)) {
			try {
				const names = readdirSync(baselineDir)
					.filter((name) => name.toLowerCase().endsWith(".md"))
					.sort();
				for (const name of names) {
					const chars = fileChars(join(baselineDir, name));
					if (chars === null) continue;
					docs.push({
						id: `baseline:${name}`,
						title: name.replace(/\.md$/i, ""),
						path: `docs/基线文档/${name}`,
						chars,
					});
				}
			} catch {
				// 读目录失败就当这个项目没有基线文档
			}
		}
		out.push({ ...project, docs });
	}
	return out;
}

export interface ProjectMemoryDocContent {
	projectId: string;
	projectName: string;
	docId: string;
	title: string;
	path: string;
	content: string;
}

export function readProjectMemoryDoc(projectId: string, docId: string): ProjectMemoryDocContent | null {
	let project: { id: string; name: string; rootPath: string } | undefined;
	try {
		project = projectsStore()
			.listProjects(true)
			.find((item) => item.id === projectId);
	} catch {
		return null;
	}
	if (!project) return null;
	if (docId === "agents") {
		const path = agentsDocPath(project.rootPath);
		if (!path) return null;
		return {
			projectId: project.id,
			projectName: project.name,
			docId,
			title: basename(path),
			path: basename(path),
			content: readFileSync(path, "utf8"),
		};
	}
	if (docId.startsWith("baseline:")) {
		const name = docId.slice("baseline:".length);
		// 防路径穿越：只认单段文件名，且必须以 .md 结尾。
		if (!name || name !== basename(name) || name.includes("..") || !name.toLowerCase().endsWith(".md")) {
			return null;
		}
		const path = join(project.rootPath, "docs", "基线文档", name);
		if (!existsSync(path)) return null;
		return {
			projectId: project.id,
			projectName: project.name,
			docId,
			title: name.replace(/\.md$/i, ""),
			path: `docs/基线文档/${name}`,
			content: readFileSync(path, "utf8"),
		};
	}
	return null;
}