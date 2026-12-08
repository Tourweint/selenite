/**
 * 行映射（项目路径解析 / VCS 探测 / 提案与根目录行转换）
 *
 * 2026-11-13 从 projects.ts 的 L344–L431 整段切出；正文原文搬运，未改一行实现。
 */

import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { isAbsolute, join, normalize, parse, resolve } from "node:path";
import { ProjectError, isInside, text } from "./project-types.ts";
import type { Project, ProjectProposal, ProjectRoot, ProposalStatus, Row, Vcs } from "./project-types.ts";

export function resolveProjectPath(workspaceRoot: string, relativePath: string): string {
	const raw = relativePath.trim();
	if (!raw) throw new ProjectError("bad_path", "项目路径不能为空");
	if (isAbsolute(raw)) throw new ProjectError("bad_path", "项目路径必须是工作区内的相对路径");
	// 必须在 normalize 之前查：normalize 会把 "a/../b" 折成 "b"，`..` 就看不见了。
	const segments = raw.split(/[\\/]+/).filter(Boolean);
	if (segments.some((segment) => segment === "..")) {
		throw new ProjectError("outside_workspace", "项目路径不能包含 ..");
	}
	const abs = resolve(workspaceRoot, normalize(raw));
	if (!isInside(workspaceRoot, abs)) {
		throw new ProjectError("outside_workspace", "项目必须建在工作区内");
	}
	return abs;
}

function detectVcs(rootPath: string): { vcs: Vcs; head: string | null } {
	if (!existsSync(join(rootPath, ".git"))) return { vcs: "none", head: null };
	try {
		const head = execFileSync("git", ["-C", rootPath, "rev-parse", "HEAD"], {
			timeout: 5000,
			stdio: ["ignore", "pipe", "ignore"],
			encoding: "utf8",
		}).trim();
		return { vcs: "git", head: head || null };
	} catch {
		// 有 .git 但 HEAD 读不出来（空仓库/损坏）：仍按 git 记，head 留空。
		return { vcs: "git", head: null };
	}
}

export interface GitPathInspection {
	isRepo: boolean;
	head: string | null;
	/** 传入非空 recordedHead 时才有 boolean；没传 / 空串为 null（无材料可核对）。 */
	recordedHeadFound: boolean | null;
}

/** 只读跑一条 git 命令：5s 超时、不把 stderr 带进日志；失败（非仓库 / 没装 git / 超时）一律 null。 */
function gitOutput(path: string, args: string[]): string | null {
	try {
		return execFileSync("git", ["-C", path, ...args], {
			timeout: 5000,
			stdio: ["ignore", "pipe", "ignore"],
			encoding: "utf8",
		});
	} catch {
		return null;
	}
}

/**
 * 核对某路径与登记时的 Git 记录（2026-12-08 项目重新定位）：
 * - 仓库探测：`rev-parse --show-toplevel` 成功即仓库内（子目录也算）；
 * - 当前 HEAD：`rev-parse HEAD`，读不到（空仓库 / 非仓库）为 null；
 * - `recordedHeadFound`：`cat-file -e <sha>^{commit}` 成功说明登记的提交仍在历史里。
 * 非 git 目录、命令不存在、路径不存在都吞成 false/null，不抛。
 */
export function inspectGitPath(path: string, recordedHead: string | null): GitPathInspection {
	const isRepo = gitOutput(path, ["rev-parse", "--show-toplevel"]) !== null;
	const head = isRepo ? gitOutput(path, ["rev-parse", "HEAD"])?.trim() || null : null;
	const recorded = recordedHead?.trim() ?? "";
	const recordedHeadFound = recorded
		? gitOutput(path, ["cat-file", "-e", `${recorded}^{commit}`]) !== null
		: null;
	return { isRepo, head, recordedHeadFound };
}

function proposalFromRow(row: Row): ProjectProposal {
	return {
		id: text(row.id),
		workspaceId: text(row.workspace_id),
		name: text(row.name),
		relativePath: text(row.relative_path),
		rootPath: text(row.root_path),
		folders: parseFolders(row.folders),
		status: text(row.status) as ProposalStatus,
		createdAt: text(row.created_at),
		decidedAt: row.decided_at === null ? null : text(row.decided_at),
	};
}

function parseFolders(value: unknown): string[] {
	if (typeof value !== "string" || !value.trim()) return [];
	try {
		const parsed = JSON.parse(value) as unknown;
		if (!Array.isArray(parsed)) return [];
		return parsed.filter((item): item is string => typeof item === "string");
	} catch {
		return [];
	}
}

function rootFromRow(row: Row): ProjectRoot {
	return {
		id: text(row.id),
		projectId: text(row.project_id),
		label: text(row.label),
		path: text(row.path),
		role: text(row.role) === "primary" ? "primary" : "extra",
		vcs: text(row.vcs) === "git" ? "git" : "none",
		head: row.head === null || row.head === undefined ? null : text(row.head),
		createdAt: text(row.created_at),
	};
}

function projectFromRow(row: Row): Omit<Project, "roots"> {
	return {
		id: text(row.id),
		workspaceId: text(row.workspace_id),
		name: text(row.name),
		rootPath: text(row.root_path),
		vcs: text(row.vcs) === "git" ? "git" : "none",
		head: row.head === null || row.head === undefined ? null : text(row.head),
		createdAt: text(row.created_at),
		archived: Number(row.archived ?? 0) !== 0,
		position: Number(row.position ?? 0),
	};
}

export { detectVcs, parseFolders, projectFromRow, proposalFromRow, rootFromRow };
