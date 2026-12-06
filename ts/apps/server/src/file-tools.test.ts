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
// 工作区外的独立目录（2026-12-06 access 用例）：不属于任何根。
const outsideRoot = mkdtempSync(join(tmpdir(), "lifediary-file-tools-outside-"));
const aText = "Hello World\nsecond line\n";

mkdirSync(join(root, "sub"), { recursive: true });
mkdirSync(join(root, "node_modules"), { recursive: true });
writeFileSync(join(root, "a.txt"), aText);
writeFileSync(join(root, "sub", "b.md"), "# Title\nneedle here\n");
writeFileSync(join(root, "node_modules", "x.js"), "module.exports = 'needle';\n");
writeFileSync(join(outsideRoot, "outside.txt"), "outside needle\n");

const tools = createFileTools({ roots: () => [root], cwd: () => root });

after(() => {
	rmSync(root, { recursive: true, force: true });
	rmSync(outsideRoot, { recursive: true, force: true });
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

async function runWith<T>(
	instance: ReturnType<typeof createFileTools>,
	name: string,
	args: Record<string, unknown>,
): Promise<Envelope<T>> {
	const found = instance.find((item) => item.name === name);
	assert.ok(found, `缺少工具 ${name}`);
	const result = await found.execute(args as never, {} as never, {} as never);
	const text = (result.output ?? [])
		.map((item) => (item.type === "text" ? item.text : ""))
		.join("");
	return JSON.parse(text) as Envelope<T>;
}

async function run<T>(name: string, args: Record<string, unknown>): Promise<Envelope<T>> {
	return runWith<T>(tools, name, args);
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

test("access=full：工作区外的 ls / glob / grep 放行，存在性校验照旧", async () => {
	const full = createFileTools({
		roots: () => [root],
		cwd: () => root,
		access: () => "full",
	});

	const listed = await runWith<LsData>(full, "ls", { path: outsideRoot });
	assert.equal(listed.ok, true);
	assert.deepEqual(
		(listed.data as LsData).entries.map((entry) => entry.name),
		["outside.txt"],
	);

	const globbed = await runWith<GlobData>(full, "glob", { pattern: "*.txt", path: outsideRoot });
	assert.equal(globbed.ok, true);
	assert.deepEqual((globbed.data as GlobData).paths, ["outside.txt"]);

	const grepped = await runWith<GrepData>(full, "grep", { pattern: "needle", path: outsideRoot });
	assert.equal(grepped.ok, true);
	assert.deepEqual((grepped.data as GrepData).hits, [
		{ path: "outside.txt", line: 1, text: "outside needle" },
	]);

	// full 只跳过根目录边界，不跳过路径归一 / 存在性校验。
	const missing = await runWith<LsData>(full, "ls", { path: join(outsideRoot, "missing") });
	assert.equal(missing.ok, false);
	assert.equal(missing.error?.code, "path_not_found");
});

test("access=read-only / 未提供 access：工作区外仍回 path_outside_workspace", async () => {
	const readOnly = createFileTools({
		roots: () => [root],
		cwd: () => root,
		access: () => "read-only",
	});
	for (const name of ["ls", "glob", "grep"] as const) {
		const args =
			name === "ls" ? { path: outsideRoot } : { pattern: "needle", path: outsideRoot };
		const result = await runWith(readOnly, name, args);
		assert.equal(result.ok, false, `${name} 在只读档应拒绝工作区外路径`);
		assert.equal(result.error?.code, "path_outside_workspace");
	}
	// 未提供 access 的旧装配保持原来的限根行为。
	const legacy = await run("ls", { path: outsideRoot });
	assert.equal(legacy.ok, false);
	assert.equal(legacy.error?.code, "path_outside_workspace");
});

test("access 读取函数运行期生效：切档后同一个工具实例立即换行为", async () => {
	let access: "full" | "read-only" = "read-only";
	const dynamic = createFileTools({
		roots: () => [root],
		cwd: () => root,
		access: () => access,
	});
	const denied = await runWith<LsData>(dynamic, "ls", { path: outsideRoot });
	assert.equal(denied.ok, false);
	assert.equal(denied.error?.code, "path_outside_workspace");

	access = "full";
	const allowed = await runWith<LsData>(dynamic, "ls", { path: outsideRoot });
	assert.equal(allowed.ok, true);
	assert.deepEqual(
		(allowed.data as LsData).entries.map((entry) => entry.name),
		["outside.txt"],
	);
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
