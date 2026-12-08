import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { after, test } from "node:test";
import { Hono } from "hono";
import { mountWeb } from "./web.ts";

/**
 * /assets/fonts/* 路由（2026-12-07）：字体文件不入 git，CI 里没有真字体，
 * 所以这里用临时目录造最小的 web/ 结构，只验证路由、MIME 与路径穿越防护。
 */

const root = await mkdtemp(join(tmpdir(), "lifediary-web-fonts-"));
const webDir = pathToFileURL(root + sep);
await mkdir(join(root, "fonts", "maple-mono-cn"), { recursive: true });
await writeFile(join(root, "index.html"), "<!doctype html><title>t</title>");
await writeFile(join(root, "fonts", "test.woff2"), Buffer.from([0x77, 0x4f, 0x46, 0x32, 0, 1, 2, 3]));
await writeFile(join(root, "fonts", "maple-mono-cn", "a.woff2"), Buffer.from([0x77, 0x4f, 0x46, 0x32]));
await writeFile(join(root, "secret.txt"), "should never be served");

const app = new Hono();
mountWeb(app, webDir);

after(async () => {
	await rm(root, { recursive: true, force: true });
});

test("单层字体：200 + font/woff2", async () => {
	const res = await app.request("/assets/fonts/test.woff2");
	assert.equal(res.status, 200);
	assert.match(res.headers.get("content-type") ?? "", /font\/woff2/);
	assert.equal(res.headers.get("cache-control"), "no-store");
});

test("maple-mono-cn 子目录一层：200", async () => {
	const res = await app.request("/assets/fonts/maple-mono-cn/a.woff2");
	assert.equal(res.status, 200);
	assert.match(res.headers.get("content-type") ?? "", /font\/woff2/);
});

test("不存在的字体：404", async () => {
	const res = await app.request("/assets/fonts/nope.woff2");
	assert.equal(res.status, 404);
});

test("未知扩展名：404", async () => {
	const res = await app.request("/assets/fonts/secret.txt");
	assert.equal(res.status, 404);
});

test("编码的路径穿越 ..%2f：404", async () => {
	const res = await app.request("/assets/fonts/..%2fsecret.txt");
	assert.equal(res.status, 404);
});

test("路径里的 ..（编码斜杠绕过分段归一化）：404", async () => {
	// 未编码的 `a/../b` 会被 URL 归一化成 `b`，到不了处理函数；用 %2f 让 `..` 原样进入参数。
	const res = await app.request("/assets/fonts/maple-mono-cn%2f..%2ftest.woff2");
	assert.equal(res.status, 404);
});

test("反斜杠路径：404", async () => {
	const res = await app.request("/assets/fonts/..%5csecret.txt");
	assert.equal(res.status, 404);
});
