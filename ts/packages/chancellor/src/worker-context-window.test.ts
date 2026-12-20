import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { PROVIDER_CATALOG_CANDIDATES, contextWindowOf } from "./worker-context-window.ts";

function tempDir(): string {
	return fs.mkdtempSync(path.join(os.tmpdir(), "chancellor-context-window-"));
}

function writeCatalog(dir: string, name: string, content: unknown): string {
	const file = path.join(dir, name);
	fs.writeFileSync(file, JSON.stringify(content), "utf8");
	return file;
}

test("候选用与池同一组相对落点、同一顺序", () => {
	assert.deepEqual([...PROVIDER_CATALOG_CANDIDATES], [
		".data/providers.json",
		"apps/server/.data/providers.json",
		"../.data/providers.json",
	]);
});

test("读到 modelMeta[modelId].contextWindow → 用它", () => {
	const dir = tempDir();
	try {
		const file = writeCatalog(dir, "providers.json", [
			{
				id: "bailian",
				modelMeta: {
					"qwen-long": { contextWindow: 1_000_000 },
					"deepseek-v4.1-flash": { contextWindow: 131_072 },
				},
			},
		]);
		assert.equal(contextWindowOf("deepseek-v4.1-flash", [file]), 131_072);
		assert.equal(contextWindowOf("qwen-long", [file]), 1_000_000);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("providers 包一层的形状也认", () => {
	const dir = tempDir();
	try {
		const file = writeCatalog(dir, "providers.json", {
			providers: [{ modelMeta: { m: { contextWindow: 65_536 } } }],
		});
		assert.equal(contextWindowOf("m", [file]), 65_536);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("文件缺 / 非 JSON / 缺字段 → 回落 200000", () => {
	const dir = tempDir();
	try {
		const missing = path.join(dir, "missing.json");
		const bad = path.join(dir, "bad.json");
		fs.writeFileSync(bad, "{not-json", "utf8");
		const noMeta = writeCatalog(dir, "no-meta.json", [{ id: "p" }]);
		const noWindow = writeCatalog(dir, "no-window.json", [
			{ modelMeta: { m: { maxTokens: 4096 } } },
		]);
		const unknownModel = writeCatalog(dir, "other-model.json", [
			{ modelMeta: { other: { contextWindow: 99_999 } } },
		]);

		assert.equal(contextWindowOf("m", [missing]), 200_000);
		assert.equal(contextWindowOf("m", [bad]), 200_000);
		assert.equal(contextWindowOf("m", [noMeta]), 200_000);
		assert.equal(contextWindowOf("m", [noWindow]), 200_000);
		assert.equal(contextWindowOf("m", [unknownModel]), 200_000);
		assert.equal(contextWindowOf("m", []), 200_000);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("非正 / 非有限 / 非数字 → 回落 200000", () => {
	const dir = tempDir();
	try {
		for (const [index, value] of [0, -1, -0.5, "200000", null, true].entries()) {
			const file = writeCatalog(dir, `bad-window-${index}.json`, [
				{ modelMeta: { m: { contextWindow: value } } },
			]);
			assert.equal(contextWindowOf("m", [file]), 200_000, `value=${String(value)}`);
		}
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("候选按序：靠前的缺文件/坏文件跳过，用第一个有效目录", () => {
	const dir = tempDir();
	try {
		const missing = path.join(dir, "missing.json");
		const bad = path.join(dir, "bad.json");
		fs.writeFileSync(bad, "oops", "utf8");
		const good = writeCatalog(dir, "good.json", [
			{ modelMeta: { m: { contextWindow: 262_144 } } },
		]);
		const later = writeCatalog(dir, "later.json", [
			{ modelMeta: { m: { contextWindow: 999_999 } } },
		]);
		assert.equal(contextWindowOf("m", [missing, bad, good, later]), 262_144);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("第一个有效目录里没有该模型 → 回落 200000（不再查后面的目录，与池同口径）", () => {
	const dir = tempDir();
	try {
		const first = writeCatalog(dir, "first.json", [
			{ modelMeta: { other: { contextWindow: 99_999 } } },
		]);
		const second = writeCatalog(dir, "second.json", [
			{ modelMeta: { m: { contextWindow: 262_144 } } },
		]);
		assert.equal(contextWindowOf("m", [first, second]), 200_000);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
