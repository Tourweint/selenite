/**
 * 项目顺序（2026-11-29 拖动排序）：position 列的口径与老库迁移。
 */

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { ProjectsStore } from "@lifediary/agent/projects.ts";

function tempDir(prefix: string): string {
	return mkdtempSync(join(tmpdir(), `lifediary-${prefix}-`));
}

test("拖动排序：按给定 id 顺序写 position，重开库仍是同一顺序；漏送的条目排到后面", () => {
	const root = tempDir("project-order");
	const dbPath = join(root, "projects.sqlite");
	const workspace = join(root, "ws");
	mkdirSync(workspace, { recursive: true });
	const store = new ProjectsStore(dbPath);
	try {
		store.setWorkspace(workspace);
		const ids = ["甲", "乙", "丙"].map((name) => {
			const folder = join(workspace, name);
			mkdirSync(folder, { recursive: true });
			return store.confirmProposal(store.proposeProject(name, folder).id).id;
		});
		assert.deepEqual(store.listProjects().map((project) => project.name), ["甲", "乙", "丙"]);
		assert.deepEqual(store.listProjects().map((project) => project.position), [0, 1, 2]);

		// 只送两条：第三条保持原相对顺序、排到后面（另一台设备刚建的项目不能因此丢）
		store.reorderProjects([ids[2], ids[0]]);
		assert.deepEqual(store.listProjects().map((project) => project.name), ["丙", "甲", "乙"]);

		// 重复 / 空串 / 不认识的 id 一律忽略，不卡住整次排序
		store.reorderProjects([ids[1], ids[1], "", "no-such-project"]);
		assert.deepEqual(store.listProjects().map((project) => project.name), ["乙", "丙", "甲"]);
		assert.deepEqual(store.listProjects().map((project) => project.position), [0, 1, 2]);
	} finally {
		store.close();
	}

	const reopened = new ProjectsStore(dbPath);
	try {
		// position 落盘：不是只活在内存里的排序
		assert.deepEqual(reopened.listProjects().map((project) => project.name), ["乙", "丙", "甲"]);
	} finally {
		reopened.close();
		rmSync(root, { recursive: true, force: true });
	}
});

test("拖动排序：旧库（没有 position 列）自动补列并按 created_at 播种初始顺序", () => {
	const root = tempDir("project-order-migrate");
	const dbPath = join(root, "projects.sqlite");
	// 手搓 2026-11-29 之前的 projects 表：没有 position 列
	const raw = new DatabaseSync(dbPath);
	raw.exec(`CREATE TABLE projects (
		id            TEXT PRIMARY KEY,
		workspace_id  TEXT NOT NULL,
		name          TEXT NOT NULL,
		root_path     TEXT NOT NULL,
		vcs           TEXT NOT NULL DEFAULT 'none',
		head          TEXT,
		created_at    TEXT NOT NULL,
		archived      INTEGER NOT NULL DEFAULT 0
	)`);
	const insert = raw.prepare(
		"INSERT INTO projects (id, workspace_id, name, root_path, vcs, head, created_at, archived) VALUES (?, ?, ?, ?, 'none', NULL, ?, 0)",
	);
	// 建库时间与名字字母序故意相反：顺序必须是 created_at，不是名字
	insert.run("p-old-late", "ws", "乙项目", "C:/no/such/b", "2021-01-01T00:00:00.000Z");
	insert.run("p-old-early", "ws", "甲项目", "C:/no/such/a", "2020-01-01T00:00:00.000Z");
	raw.close();

	const store = new ProjectsStore(dbPath);
	try {
		assert.deepEqual(store.listProjects().map((project) => project.name), ["甲项目", "乙项目"]);
		assert.deepEqual(store.listProjects().map((project) => project.position), [0, 1]);
	} finally {
		store.close();
		rmSync(root, { recursive: true, force: true });
	}
});
