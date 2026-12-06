import assert from "node:assert/strict";
import { test } from "node:test";
import {
	LayeredExtractor,
	NOOP_EXTRACTOR,
	episodeExtractionEnabled,
	memoryFallbackExtractor,
} from "./memory-extract.ts";
import type { ExtractInput } from "@lifediary/memory";

/**
 * 规则版 episode 开关（2026-11-30 用户拍板，默认关）：
 * 关掉时 HeuristicExtractor 不再跑，但必须返回 NOOP 而不是 null——
 * null 会让装配层回落到老引擎，episode 又回来了。
 */

const input: ExtractInput = {
	messages: [{ role: "user", content: "我最近在准备考研，每天晚上都去图书馆。" }],
	scope: { type: "global" } as const,
	now: new Date("2026-11-30T12:00:00+08:00"),
};

function withEnv(patch: Record<string, string | undefined>, run: () => Promise<void> | void) {
	return async () => {
		const previous: Record<string, string | undefined> = {};
		for (const [key, value] of Object.entries(patch)) {
			previous[key] = process.env[key];
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		try {
			await run();
		} finally {
			for (const [key, value] of Object.entries(previous)) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
		}
	};
}

test(
	"默认关：episodeExtractionEnabled=false，规则兜底返回 NOOP 而不是 null",
	withEnv(
		{ MEMORY_EXTRACT_EPISODE: undefined, MEMORY_EXTRACT: undefined },
		() => {
			assert.equal(episodeExtractionEnabled(), false);
			// 关键回归：null 会让 assist 回落老引擎，episode 又回来了。
			assert.equal(memoryFallbackExtractor(), NOOP_EXTRACTOR);
		},
	),
);

test(
	"关：LayeredExtractor 不跑 fallback，产不出规则版 episode",
	withEnv({ MEMORY_EXTRACT_EPISODE: "false", MEMORY_EXTRACT: "llm" }, async () => {
		const candidates = await new LayeredExtractor().extract(input);
		assert.deepEqual(
			candidates.filter((item) => item.kind === "episode"),
			[],
			"关掉后不该再写 extract:heuristic 经历",
		);
	}),
);

test(
	"开=true：回滚到现状，规则兜底仍能产 episode",
	withEnv({ MEMORY_EXTRACT_EPISODE: "true", MEMORY_EXTRACT: "auto" }, async () => {
		const fallback = memoryFallbackExtractor();
		assert.ok(fallback, "开关打开时必须返回规则兜底抽取器");
		assert.notEqual(fallback, NOOP_EXTRACTOR);
		const candidates = await fallback.extract(input);
		assert.equal(candidates.length > 0, true);
		assert.equal(candidates[0].kind, "episode");
		assert.equal(candidates[0].source, "extract:heuristic");
	}),
);
