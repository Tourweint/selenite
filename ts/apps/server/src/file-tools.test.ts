/**
 * 文件检索只读工具的单测（2026-12-01 系统工具面扩展 §5）。
 *
 * 只碰临时目录：roots / cwd 全部注入，不读真实工作区、不跑模型。
 * 覆盖 ls 列表、glob 命中、grep 命中 / 大小写 / 非法正则、越界拒绝、
 * node_modules 跳过、根为空回落 cwd。
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { createFileTools } from "./file-tools.ts";

const root = mkdtempSync(join(tmpdir(), "lifediary-file-tools-"));
const aText = "Hello World\nsecond line\n";

mkdirSync(join(root, "sub"), { recursive: true });
mkdirSync(join(root, "node_modules"), { recursive: true });
writeFileSync(join(root, "a.txt"), aText);
writeFileSync(join(root, "sub", "b.md"), "# Title\nneedle here\n");
writeFileSync(join(root, "node_modules", "x.js"), "module.exports = 'needle';\n");

const tools = createFileTools({ roots: () => [root], cwd: () => root });

after(() => {
	rmSync(root, { recursive: true, force: true });
});

interface Envelope<T> {
	ok: boolean;
	data?: T;
	error?: { code: string; message: string; hint?: string };
}

interface LsData {
	path: string;
	count: number;
	total: number;
	truncated: boolean;
	entries: Array<{ name: string; type: "file" | "dir"; size: number }>;
}

interface GlobData {
	path: string;
	pattern: string;
	count: number;
	truncated: boolean;
	paths: string[];
}

interface GrepData {
	path: string;
	pattern: string;
	count: number;
	truncated: boolean;
	filesScanned: number;
	hits: Array<{ path: string; line: number; text: string }>;
}

function toolOf(name: string) {
	const found = tools.find((item) => item.name === name);
	assert.ok(found, `缺少工具 ${name}`);
	return found;
}

async function run<T>(name: string, args: Record<string, unknown>): Promise<Envelope<T>> {
	const result = await toolOf(name).execute(args as never, {} as never, {} as never);
	const text = (result.output ?? [])
		.map((item) => (item.type === "text" ? item.text : ""))
		.join("");
	return JSON.parse(text) as Envelope<T>;
}

test("ls 默认列首个根，区分 file / dir 并给出文件大小", async () => {
	const result = await run<LsData>("ls", {});
	assert.equal(result.ok, true);
	const data = result.data as LsData;
	assert.equal(data.path, realpathSync(root));
	// 目录在前、同类按名字排序。
	assert.deepEqual(
		data.entries.map((entry) => entry.name),
		["node_modules", "sub", "a.txt"],
	);
	const file = data.entries.find((entry) => entry.name === "a.txt");
	assert.ok(file);
	assert.equal(file.type, "file");
	assert.equal(file.size, Buffer.byteLength(aText, "utf8"));
	const dir = data.entries.find((entry) => entry.name === "sub");
	assert.ok(dir);
	assert.equal(dir.type, "dir");
	assert.equal(dir.size, 0);
});

test("ls 接受相对 path", async () => {
	const result = await run<LsData>("ls", { path: "sub" });
	assert.equal(result.ok, true);
	assert.deepEqual(
		(result.data as LsData).entries.map((entry) => entry.name),
		["b.md"],
	);
});

test("glob 按文件名与相对路径匹配", async () => {
	const byName = await run<GlobData>("glob", { pattern: "*.md" });
	assert.equal(byName.ok, true);
	assert.deepEqual((byName.data as GlobData).paths, ["sub/b.md"]);

	const byPath = await run<GlobData>("glob", { pattern: "sub/*.md" });
	assert.deepEqual((byPath.data as GlobData).paths, ["sub/b.md"]);

	const deep = await run<GlobData>("glob", { pattern: "**/*.md" });
	assert.deepEqual((deep.data as GlobData).paths, ["sub/b.md"]);

	// `**/` 必须匹配零层目录（根目录文件也要命中）。
	const rootFile = await run<GlobData>("glob", { pattern: "**/*.txt" });
	assert.deepEqual((rootFile.data as GlobData).paths, ["a.txt"]);
});

test("glob 跳过 node_modules", async () => {
	const result = await run<GlobData>("glob", { pattern: "*.js" });
	assert.equal(result.ok, true);
	assert.deepEqual((result.data as GlobData).paths, []);
});

test("grep 命中内容，且不搜 node_modules", async () => {
	const result = await run<GrepData>("grep", { pattern: "needle" });
	assert.equal(result.ok, true);
	assert.deepEqual((result.data as GrepData).hits, [
		{ path: "sub/b.md", line: 2, text: "needle here" },
	]);
	// a.txt + sub/b.md；node_modules/x.js 不计数。
	assert.equal((result.data as GrepData).filesScanned, 2);
});

test("grep 默认区分大小写，ignoreCase 可放开", async () => {
	const sensitive = await run<GrepData>("grep", { pattern: "hello" });
	assert.equal(sensitive.ok, true);
	assert.deepEqual((sensitive.data as GrepData).hits, []);

	const insensitive = await run<GrepData>("grep", { pattern: "hello", ignoreCase: true });
	assert.deepEqual((insensitive.data as GrepData).hits, [
		{ path: "a.txt", line: 1, text: "Hello World" },
	]);
});

test("grep 的 glob 只筛文件名", async () => {
	const result = await run<GrepData>("grep", { pattern: "e", glob: "*.txt" });
	assert.equal(result.ok, true);
	const hits = (result.data as GrepData).hits;
	assert.ok(hits.length > 0);
	assert.ok(hits.every((hit) => hit.path === "a.txt"));
});

test("grep 非法正则回 bad_pattern", async () => {
	const result = await run<GrepData>("grep", { pattern: "(" });
	assert.equal(result.ok, false);
	assert.equal(result.error?.code, "bad_pattern");
});

test("越界路径一律回 path_outside_workspace", async () => {
	const outsideAbsolute = join(tmpdir(), "lifediary-file-tools-outside");
	const cases: Array<[string, Record<string, unknown>]> = [
		["ls", { path: ".." }],
		["glob", { pattern: "*", path: ".." }],
		["grep", { pattern: "x", path: ".." }],
		["ls", { path: outsideAbsolute }],
	];
	for (const [name, args] of cases) {
		const result = await run(name, args);
		assert.equal(result.ok, false, `${name} 应拒绝越界路径`);
		assert.equal(result.error?.code, "path_outside_workspace");
	}
});

test("根为空时回落 cwd", async () => {
	const fallback = createFileTools({ roots: () => [], cwd: () => root });
	const lsTool = fallback.find((item) => item.name === "ls");
	assert.ok(lsTool);
	const result = await lsTool.execute({} as never, {} as never, {} as never);
	const text = (result.output ?? [])
		.map((item) => (item.type === "text" ? item.text : ""))
		.join("");
	const parsed = JSON.parse(text) as Envelope<LsData>;
	assert.equal(parsed.ok, true);
	assert.deepEqual(
		(parsed.data as LsData).entries.map((entry) => entry.name),
		["node_modules", "sub", "a.txt"],
	);
});
