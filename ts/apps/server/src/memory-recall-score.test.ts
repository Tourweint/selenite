import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import {
	InMemoryStore,
	MemoryEngine,
	SqliteMemoryStore,
	type MemoryKind,
	type MemoryRecord,
} from "@lifediary/memory";
import { MEMORY_SCORE_DEFAULT, memoryScoreProfile } from "@lifediary/agent/memory-score.ts";

/**
 * 召回打分权重 W4 定向回归（2026-12-05，方案 `docs/设计方案/2026-12-05-记忆召回打分权重.md`）。
 *
 *   1. v2 / legacy 两档的分数数值；
 *   2. scope boost 只作用于 `boostScopes` 点名的记录，global / session / 其它项目不加成；
 *   3. `MEMORY_SCORE_PROFILE` 缺省 v2、`legacy` 回滚、非法值回落 v2；
 *   4. 20 条真实评测集通过产品 engine 复现 Hit@5（这组应 18/20 量级）。
 *
 * 前三条用内存夹具，不落盘；第 4 条需要本机 `.data/memory.db` 与两份评测夹具，
 * 缺任何一份就跳过（评测集是本机快照，不入库）。
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const SERVER_DIR = resolve(HERE, "..");
const EVAL_FIXTURE = join(SERVER_DIR, "scripts", "fixtures", "memory-recall-ab-20261205.json");
const EVAL_RESULT = join(SERVER_DIR, "scripts", "fixtures", "memory-catalog-ab-result-20261205.json");
const EVAL_DB = join(SERVER_DIR, ".data", "memory.db");

function seed(
	id: string,
	scope: string,
	content: string,
	createdAt: string,
	overrides: Partial<MemoryRecord> = {},
): MemoryRecord {
	return {
		id,
		kind: "fact" as MemoryKind,
		scope,
		content,
		importance: 0.6,
		veracity: "stated",
		source: "test",
		createdAt,
		validUntil: null,
		supersededBy: null,
		recallCount: 0,
		lastRecalledAt: null,
		...overrides,
	};
}

/** 单条记忆的确定性分值：importance 0.8、recency 1、keyword 1、timesRecalled 0。 */
const at = new Date("2026-12-05T00:00:00.000Z");
const query = { text: "部署 探针 记忆", scopes: ["global"], limit: 5 };

function scoreOf(profile: "v2" | "legacy"): number {
	const store = new InMemoryStore();
	store.put(
		seed("r", "global", "部署前先跑探针记忆确认", at.toISOString(), { importance: 0.8 }),
	);
	const hits = new MemoryEngine({ store, now: () => at, scoreProfile: profile }).recall(query);
	assert.equal(hits.length, 1);
	return hits[0]!.score;
}

const { installRealAgentRuntimePorts } = await import("./agent-runtime-port.test-support.ts");
installRealAgentRuntimePorts();
test("打分档：v2 = 0.30/0.15/0.50/0.05，legacy 回滚到 0.45/0.30/0.20/0.05", () => {
	// v2 = 0.8*0.30 + 1*0.15 + 1*0.50 = 0.89
	// legacy = 0.8*0.45 + 1*0.30 + 1*0.20 = 0.86
	assert.ok(Math.abs(scoreOf("v2") - 0.89) < 1e-9, `v2 应为 0.89，实际 ${scoreOf("v2")}`);
	assert.ok(
		Math.abs(scoreOf("legacy") - 0.86) < 1e-9,
		`legacy 应为 0.86，实际 ${scoreOf("legacy")}`,
	);
});

test("scope boost：只乘 boostScopes 点名的 scope，global / session / 其它项目不加成", () => {
	const store = new InMemoryStore();
	const content = "部署前先跑探针记忆确认";
	const createdAt = at.toISOString();
	const boundScope = "project:bound";
	store.put(seed("project-bound", boundScope, content, createdAt));
	store.put(seed("project-other", "project:other", content, createdAt));
	store.put(seed("global", "global", content, createdAt));
	store.put(seed("session", "session:42", content, createdAt));

	const engine = new MemoryEngine({ store, now: () => at });
	const hits = engine.recall(
		{
			text: query.text,
			scopes: [boundScope, "project:other", "global", "session:42"],
			limit: 10,
		},
		[boundScope],
	);
	const byId = new Map(hits.map((hit) => [hit.record.id, hit.score]));
	const base = 0.6 * 0.3 + 1 * 0.15 + 1 * 0.5;
	const boosted = base * 1.2;
	assert.ok(
		Math.abs(byId.get("project-bound")! - boosted) < 1e-9,
		`绑定项目应 ×1.2，实际 ${byId.get("project-bound")}`,
	);
	for (const id of ["project-other", "global", "session"]) {
		assert.ok(
			Math.abs(byId.get(id)! - base) < 1e-9,
			`${id} 不应加成，实际 ${byId.get(id)}`,
		);
	}
	assert.equal(hits[0]?.record.id, "project-bound", "同分时绑定项目应排第一");
});

test("touchRecall：只给实际返回的 limit 条写回，候选池其余不动", () => {
	const store = new InMemoryStore();
	for (let index = 0; index < 6; index += 1) {
		store.put(seed(`r${index}`, "global", `部署前先跑探针记忆确认 ${index}`, at.toISOString()));
	}
	const engine = new MemoryEngine({ store, now: () => at });
	const hits = engine.recall({ text: query.text, scopes: ["global"], limit: 2 });
	assert.equal(hits.length, 2);
	const returned = new Set(hits.map((hit) => hit.record.id));
	for (let index = 0; index < 6; index += 1) {
		const id = `r${index}`;
		const record = store.get(id)!;
		if (returned.has(id)) assert.equal(record.recallCount, 1, `${id} 返回过应 +1`);
		else assert.equal(record.recallCount, 0, `${id} 没返回不该被强化`);
	}
});

test("MEMORY_SCORE_PROFILE：缺省 v2，legacy 回滚，非法值回落 v2", () => {
	assert.equal(MEMORY_SCORE_DEFAULT, "v2");
	assert.equal(memoryScoreProfile({}), "v2", "不设 = v2");
	assert.equal(memoryScoreProfile({ MEMORY_SCORE_PROFILE: "" }), "v2", "空串 = v2");
	assert.equal(memoryScoreProfile({ MEMORY_SCORE_PROFILE: "v2" }), "v2");
	assert.equal(memoryScoreProfile({ MEMORY_SCORE_PROFILE: "legacy" }), "legacy", "legacy = 回滚");
	assert.equal(memoryScoreProfile({ MEMORY_SCORE_PROFILE: " LEGACY " }), "legacy", "大小写 / 空白不敏感");
	assert.equal(memoryScoreProfile({ MEMORY_SCORE_PROFILE: "nonsense" }), "v2", "坏值回落缺省");
});

test("MEMORY_SCORE_PROFILE 经装配层生效：legacy 改变排序，非法值回落 v2", async () => {
	const dir = mkdtempSync(join(tmpdir(), "lifediary-memory-score-wiring-"));
	const keys = [
		"AGENT_DB_PATH",
		"PARTNERS_DB_PATH",
		"PARTNER_HOMES_ROOT",
		"PROJECTS_DB_PATH",
		"AGENT_FLAGS_PATH",
		"AGENT_SKILLS_DIR",
		"MEMORY_DB_PATH",
		"MEMORY_ENABLED",
		"MEMORY_EXTRACT",
		"MEMORY_DECAY_DAILY",
		"MEMORY_SCORE_PROFILE",
		"CHANCELLOR_ENABLED",
		"COMPANIONS_ENABLED",
	] as const;
	const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
	mkdirSync(join(dir, "skills"), { recursive: true });
	Object.assign(process.env, {
		AGENT_DB_PATH: join(dir, "agent.sqlite"),
		PARTNERS_DB_PATH: join(dir, "partners.sqlite"),
		PARTNER_HOMES_ROOT: join(dir, "homes"),
		PROJECTS_DB_PATH: join(dir, "projects.sqlite"),
		AGENT_FLAGS_PATH: join(dir, "agent-flags.json"),
		AGENT_SKILLS_DIR: join(dir, "skills"),
		MEMORY_ENABLED: "true",
		// 抽取器关掉：这条只验召回装配，不碰模型 / 规则抽取。
		MEMORY_EXTRACT: "off",
		MEMORY_DECAY_DAILY: "0",
		CHANCELLOR_ENABLED: "false",
		COMPANIONS_ENABLED: "false",
	});

	/** 动态 import 带 query：每个档位一份独立 assist 模块实例，memoryEngine 按当时的 env 建库。 */
	const load = async (tag: string, profile: string): Promise<MemoryEngine> => {
		process.env.MEMORY_DB_PATH = join(dir, `${tag}.db`);
		process.env.MEMORY_SCORE_PROFILE = profile;
		const module = (await import(`@lifediary/agent/agent/assist.ts?score-profile=${tag}`)) as {
			memoryEngine: MemoryEngine | null;
		};
		assert.ok(module.memoryEngine, `${tag} 应建出记忆引擎`);
		return module.memoryEngine;
	};

	/** 两条都命中 query：高重要度 / 低关键词 vs 低重要度 / 满关键词。 */
	const orderOf = (engine: MemoryEngine): string[] => {
		engine.remember({ kind: "fact", scope: { type: "global" }, content: "部署探针全命中", importance: 0.1 });
		engine.remember({ kind: "fact", scope: { type: "global" }, content: "部署", importance: 1 });
		return engine.recall({ text: "部署探针", scopes: ["global"], limit: 5 }).map((hit) => hit.record.content);
	};

	try {
		const legacy = await load("legacy", "legacy");
		assert.equal(orderOf(legacy)[0], "部署", "legacy 下 importance 权重高，高重要度应排第一");

		const invalid = await load("invalid", "nonsense");
		assert.equal(orderOf(invalid)[0], "部署探针全命中", "非法值回落 v2：关键词权重高，满命中排第一");

		delete process.env.MEMORY_SCORE_PROFILE;
		const fallback = await load("default", "");
		assert.equal(orderOf(fallback)[0], "部署探针全命中", "缺省也是 v2");
	} finally {
		for (const key of keys) {
			const value = saved[key];
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		try {
			rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
		} catch {
			/* Windows 上 SQLite 句柄可能还握着临时目录，交给系统清理 */
		}
	}
});

test("20 条评测集：v2 + 绑定项目 boost 通过产品 engine 复现 Hit@5 18/20 量级", (t) => {
	if (!existsSync(EVAL_DB) || !existsSync(EVAL_FIXTURE) || !existsSync(EVAL_RESULT)) {
		t.skip("本机缺少 .data/memory.db 或评测夹具，跳过（评测集不入库）");
		return;
	}
	const fixture = JSON.parse(readFileSync(EVAL_FIXTURE, "utf8")) as {
		cases: Array<{ id: string; scope: string; recordId: string }>;
	};
	const main = JSON.parse(readFileSync(EVAL_RESULT, "utf8")) as {
		cases: Array<{ id: string; queryA: string }>;
	};
	const queryA = new Map(main.cases.map((entry) => [entry.id, entry.queryA]));
	// 冻结到主实验当天：recency 随真实时间漂移，回归用例不该越放越松。
	const pinned = new Date("2026-12-04T18:25:42.026Z");
	const tempDir = mkdtempSync(join(tmpdir(), "lifediary-memory-score-eval-"));
	const ranks: number[] = [];
	try {
		for (const entry of fixture.cases) {
			// 每条用例一份独立快照：recall 会 touchRecall 回写，共用会污染后续用例。
			const snapshot = join(tempDir, `${entry.id}.db`);
			copyFileSync(EVAL_DB, snapshot);
			const store = new SqliteMemoryStore(snapshot);
			try {
				const engine = new MemoryEngine({ store, now: () => pinned });
				const hits = engine.recall(
					{ text: queryA.get(entry.id)!, scopes: ["global", entry.scope], limit: 5 },
					[entry.scope],
				);
				ranks.push(hits.findIndex((hit) => hit.record.id === entry.recordId) + 1);
			} finally {
				store.close();
			}
		}
	} finally {
		rmSync(tempDir, { recursive: true, force: true });
	}
	const hitAt5 = ranks.filter((rank) => rank > 0).length;
	console.log(`[评测] v2 + boost Hit@5 ${hitAt5}/${ranks.length}，名次 ${ranks.join(",")}`);
	// W0 现状 0/20、W1 16/20、W4 18/20；留 1 条漂移余量，别让一条记录把回归钉死。
	assert.ok(hitAt5 >= 17, `Hit@5 应维持 18/20 量级，实际 ${hitAt5}/${ranks.length}（名次 ${ranks.join(",")}）`);
});
