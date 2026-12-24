/**
 * 记忆框架自测：把四层串起来跑一遍，验证边界是否成立。
 * 前半段用内存存储（不落盘、不污染开发数据）；FTS 相关用例挂在 Sqlite 夹具上
 * （`:memory:`，迁移对账那条用临时目录文件）。
 *
 *   pnpm --filter @lifediary/memory selftest
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
	BasicConsolidator,
	HeuristicExtractor,
	collectPromotionCandidates,
	evaluatePromotionEvidence,
	IMPORTANCE_CEIL,
	InMemoryStore,
	MAX_EXPERIENCES_PER_TURN,
	MAX_PREFERENCES_PER_TURN,
	MemoryEngine,
	MIN_PREFERENCE_CONFIDENCE,
	NoopExtractor,
	DialogueExtractor,
	PREFERENCE_PROMPT,
	REDACTED,
	SqliteMemoryStore,
	decayedImportance,
	dedupeRecallHits,
	findSimilarMemories,
	experienceExtractionEnabled,
	extractionPrompt,
	groundedInUserText,
	isSyntheticUserText,
	idCardValid,
	luhnValid,
	memoryRedactEnabled,
	preferenceQuoteCheckEnabled,
	normalizeContent,
	consolidateScope,
	cosineSimilarity,
	vectorToBytes,
	bytesToVector,
	embeddingContentHash,
	createOpenAiEmbeddingProvider,
	type EmbeddingProvider,
	locateEvidence,
	normalizeForGroundingWithMap,
	parseExtractionJson,
	parsePreferenceJson,
	redactSecrets,
	reinforcedImportance,
	renderPreference,
	scopeKey,
	type ExtractMessage,
	type MemoryCandidate,
	type MemoryRecord,
	type MemoryScope,
} from "../src/index.ts";
import { MAX_FTS_GRAMS, buildFtsMatch } from "../src/store-memory-store.ts";

function assert(condition: unknown, message: string): void {
	if (!condition) {
		console.error(`✗ ${message}`);
		process.exit(1);
	}
}

const store = new InMemoryStore();
const engine = new MemoryEngine({ store });
const scope: MemoryScope = { type: "session", id: "selftest" };

const turn1: ExtractMessage[] = [
	{ role: "user", content: "我养了一只猫叫豆豆，它今年三岁。最近它老是半夜叫，我睡不好。" },
	{ role: "assistant", content: "听起来挺影响睡眠的，要不要看看是不是发情或者环境变化？" },
];

// ── 1. 抽取 + 巩固 ──────────────────────────────
const result = await engine.ingestTurn(turn1, scope);
assert(result.added.length >= 2, `应当抽出至少 2 条记忆，实际 ${result.added.length}`);
console.log(`✓ 抽取入库 ${result.added.length} 条`);

// 助手说的话不该被记下来
assert(
	result.added.every((r) => !r.content.includes("睡眠") || r.content.includes("我")),
	"助手的话不应入库",
);

// ── 2. 重复入库应转为强化，而不是新增 ──────────
const before = store.count();
const again = await engine.ingestTurn(turn1, scope);
assert(again.added.length === 0, `重复内容不应新增，实际新增 ${again.added.length}`);
assert(again.reinforced.length > 0, "重复内容应当被强化");
assert(store.count() === before, "记录总数不应变化");
console.log(`✓ 重复内容转为强化 ${again.reinforced.length} 条（总数仍为 ${store.count()}）`);

// ── 3. 召回 ────────────────────────────────────
const hits = engine.recall({ text: "豆豆 猫", scopes: ["session:selftest"], limit: 5 });
assert(hits.length > 0, "召回结果不应为空");
assert(
	hits.some((h) => h.record.content.includes("豆豆")),
	"含关键词的记忆应当被召回",
);
console.log(`✓ 召回 ${hits.length} 条，首条: ${hits[0]?.record.content.slice(0, 24)}…`);

// ── 4. 召回会强化 ──────────────────────────────
const reinforced = store.get(hits[0]!.record.id);
assert((reinforced?.recallCount ?? 0) > 0, "召回后 recallCount 应当 +1");
console.log(`✓ 召回强化生效（recallCount=${reinforced?.recallCount}）`);

// ── 5. 注入层 ──────────────────────────────────
const context = engine.buildContext(
	{ text: "豆豆 猫", scopes: ["session:selftest"] },
	{ maxChars: 400 },
);
assert(context.length > 0, "注入上下文不应为空");
assert(context.length <= 400 + 120, "注入上下文应当受预算约束");
console.log(`✓ 注入上下文 ${context.length} 字`);
console.log(`\n${context}\n`);

// ── 6. 空记忆时不该返回任何东西 ────────────────
const emptyEngine = new MemoryEngine({ store: new InMemoryStore() });
assert(emptyEngine.buildContext({ text: "随便", scopes: ["global"] }) === "", "空库应返回空串");
console.log("✓ 空库注入返回空串（调用方无需判断）");

// ── 7. 召回候选窗口（2026-11-04 批次一 A2-S）────
// 120 条按 createdAt 严格递增（同毫秒并列会让排序不稳定，测不出真问题）；
// 最老一条含查询关键词、importance 平平。
// 注意 limit 取 20：候选窗口是 `max(limit*5, floor)`，limit 取 ≥120 时 120*5=600
// 会把 floor 完全盖住，测不出窗口差异；20*5=100 正好落在 floor=50 与 200 之间。
// 老记录靠关键词排到第 1，不会被 `slice(0, limit)` 切掉（测的是窗口，不是截断）。
const windowScope = "session:selftest-window";
const windowStore = new InMemoryStore();
const windowBase = Date.now() - 120_000;
for (let index = 0; index < 120; index += 1) {
	const record: MemoryRecord = {
		id: `w-${index}`,
		kind: "fact",
		scope: windowScope,
		content: index === 0 ? "海边有一座灯塔，晚上会亮" : `第 ${index} 条普通记录`,
		importance: 0.3,
		veracity: "stated",
		source: "user",
		createdAt: new Date(windowBase + index * 1000).toISOString(),
		validUntil: null,
		supersededBy: null,
		recallCount: 0,
		lastRecalledAt: null,
	};
	windowStore.put(record);
}
const oldWindow = new MemoryEngine({ store: windowStore, candidateFloor: 50 });
const wideWindow = new MemoryEngine({ store: windowStore, candidateFloor: 200 });
const windowQuery = { text: "灯塔", scopes: [windowScope], limit: 20 };
const narrowHits = oldWindow.recall(windowQuery);
const wideHits = wideWindow.recall(windowQuery);
assert(
	!narrowHits.some((hit) => hit.record.id === "w-0"),
	"floor=50 时最老一条应落在候选窗口外",
);
assert(
	wideHits.some((hit) => hit.record.id === "w-0"),
	"floor=200 时最老一条应进入候选窗口",
);
console.log(
	`✓ 候选窗口：floor=50 召回 ${narrowHits.length} 条（不含最老），floor=200 召回 ${wideHits.length} 条（含最老）`,
);

// ── 7b. 召回关键词闸门（2026-11-26）────────────
// 「最近窗口」那一路与 query 无关：不闸门时，无关但重要的记忆也会被带回；
// 闸门在候选集这一层过滤，所以被挡下的不占名额、也不触发 touchRecall 强化。
// InMemoryStore 不建索引、text 一律忽略，正好模拟"FTS 捞不到 → 窗口兜底"的真路径。
const gateScope: MemoryScope = { type: "session", id: "selftest-gate" };
const gateStore = new InMemoryStore();
const gateEngine = new MemoryEngine({ store: gateStore });
const keptRecord = gateEngine.remember({
	kind: "fact",
	scope: gateScope,
	content: "豆豆是只三岁的橘猫",
	importance: 0.9,
});
const droppedRecord = gateEngine.remember({
	kind: "fact",
	scope: gateScope,
	content: "周末喜欢去海边爬山",
	importance: 0.9,
});
const gateQuery = { text: "豆豆 猫", scopes: ["session:selftest-gate"], limit: 5 };

const gatedHits = gateEngine.recall({ ...gateQuery, requireKeyword: true });
assert(
	!gatedHits.some((hit) => hit.record.id === droppedRecord.id),
	"闸门应挡掉零关键词命中的记忆",
);
assert(
	gateStore.get(droppedRecord.id)?.recallCount === 0,
	"被闸门挡下的记忆不应被 touchRecall 强化",
);
assert(gateStore.get(keptRecord.id)?.recallCount === 1, "命中的记忆照旧 +1 次召回");
assert(
	gateEngine.recall({ ...gateQuery, text: "量子计算", requireKeyword: true }).length === 0,
	"关键词全不命中时应如实回空",
);
assert(gateEngine.recall(gateQuery).length === 2, "不开闸 = 旧行为：无关记忆也会被带回");
assert(
	gateEngine.recall({ ...gateQuery, text: "猫", requireKeyword: true }).length === 2,
	"切不出关键词的短查询应放行，不造新的假阴性",
);
console.log("✓ 关键词闸门：无关记忆被挡住（含强化写回），短查询放行");

// ── 8. FTS 文本检索（2026-11-04 批次三 A2-F）────
// 夹具是 Sqlite（`:memory:`），构造支持内存库，不落盘。
// 120 条严格递增 createdAt + 最老一条含关键词，和批次一窗口用例同构；
// floor=50 时窗口只装最新 100 条，最老一条必须靠 3-gram 候选集才捞得回来。
function seedRecord(
	id: string,
	scope: string,
	content: string,
	createdAt: string,
	overrides: Partial<MemoryRecord> = {},
): MemoryRecord {
	return {
		id,
		kind: "fact",
		scope,
		content,
		importance: 0.3,
		veracity: "stated",
		source: "user",
		createdAt,
		validUntil: null,
		supersededBy: null,
		recallCount: 0,
		lastRecalledAt: null,
		...overrides,
	};
}

const ftsScope = "session:selftest-fts";
const ftsStore = new SqliteMemoryStore(":memory:");
assert(ftsStore.ftsAvailable(), "SqliteMemoryStore 应能启用 FTS5 trigram（本机 node:sqlite 支持）");
const ftsBase = Date.now() - 120_000;
for (let index = 0; index < 120; index += 1) {
	ftsStore.put(
		seedRecord(
			`f-${index}`,
			ftsScope,
			index === 0 ? "我最爱吃红烧狮子头，妈妈也喜欢" : `第 ${index} 条普通记录`,
			new Date(ftsBase + index * 1000).toISOString(),
		),
	);
}

// 8.1 真实长句破窗：整句短语匹配恒 0 命中，必须靠 3-gram 词袋 OR
const longSentence = "我今天想吃红烧狮子头，你能帮我找找附近的餐馆吗？";
const longTexts = ftsStore.search({ text: longSentence, scopes: [ftsScope], limit: 50 });
assert(
	longTexts.some((record) => record.id === "f-0"),
	"3-gram 词袋应把长句命中的老记录捞进候选",
);
const longHits = new MemoryEngine({ store: ftsStore, candidateFloor: 50 }).recall({
	text: longSentence,
	scopes: [ftsScope],
	limit: 20,
});
assert(
	longHits.some((hit) => hit.record.id === "f-0"),
	"floor=50（窗口外）时完整长句仍必须召回最老一条",
);
// 候选集是"文本命中 ∪ 最近窗口"（2026-11-04 验收修订）：捞回老条目的同时不许丢掉最近的上下文
assert(
	longHits.length > 1 && longHits.some((hit) => hit.record.id !== "f-0"),
	"FTS 命中老记录时，窗口内的新记忆也必须还在候选里",
);
console.log(`✓ 长句破窗：候选 ${longTexts.length} 条，召回含最老一条`);

// 8.2 2 字查询回落：切不出 3-gram → 窗口路径，行为同批次一
const momQuery = { text: "妈妈", scopes: [ftsScope], limit: 20 };
const narrowMom = new MemoryEngine({ store: ftsStore, candidateFloor: 50 }).recall(momQuery);
const wideMom = new MemoryEngine({ store: ftsStore, candidateFloor: 200 }).recall(momQuery);
assert(
	!narrowMom.some((hit) => hit.record.id === "f-0"),
	"2 字查询应走窗口路径：floor=50 不含最老",
);
assert(
	wideMom.some((hit) => hit.record.id === "f-0"),
	"2 字查询应走窗口路径：floor=200 含最老",
);
console.log(`✓ 2 字查询回落：floor=50 召回 ${narrowMom.length} 条，floor=200 召回 ${wideMom.length} 条`);

// 8.3 中英混排：不抛错、正常返回
const mixedHits = new MemoryEngine({ store: ftsStore, candidateFloor: 50 }).recall({
	text: "最近在用 Python 学做饭，红烧狮子头 OK 吗？",
	scopes: [ftsScope],
	limit: 20,
});
assert(Array.isArray(mixedHits) && mixedHits.length > 0, "中英混排应正常返回非空结果");
assert(
	mixedHits.some((hit) => hit.record.id === "f-0"),
	"中英混排里的中文 3-gram 仍应命中",
);
console.log(`✓ 中英混排：返回 ${mixedHits.length} 条`);

// 8.4 FTS 关闭（回滚开关）：忽略 text、行为同批次一
const jsStore = new SqliteMemoryStore(":memory:", { fts: false });
assert(!jsStore.ftsAvailable(), "fts:false 时能力位应为 false");
for (let index = 0; index < 120; index += 1) {
	jsStore.put(
		seedRecord(
			`j-${index}`,
			ftsScope,
			index === 0 ? "我最爱吃红烧狮子头，妈妈也喜欢" : `第 ${index} 条普通记录`,
			new Date(ftsBase + index * 1000).toISOString(),
		),
	);
}
const jsHits = new MemoryEngine({ store: jsStore, candidateFloor: 50 }).recall({
	text: longSentence,
	scopes: [ftsScope],
	limit: 20,
});
assert(
	!jsHits.some((hit) => hit.record.id === "j-0"),
	"fts:false 时 text 必须被忽略：floor=50 不含最老一条",
);
console.log(`✓ FTS 关闭：忽略 text，召回 ${jsHits.length} 条（不含最老）`);

// 8.5 0 命中回落：词袋与库内无交集 → 返回窗口兜底，不是空
const zeroQueryText = "量子纠缠光谱仪";
assert(
	ftsStore.search({ text: zeroQueryText, scopes: [ftsScope], limit: 50 }).length === 0,
	"0 命中场景应先用 FTS 查出空候选",
);
const zeroHits = new MemoryEngine({ store: ftsStore, candidateFloor: 50 }).recall({
	text: zeroQueryText,
	scopes: [ftsScope],
	limit: 20,
});
assert(zeroHits.length > 0, "FTS 0 命中必须回落窗口路径，不能让记忆注入整体消失");
console.log(`✓ 0 命中回落：窗口兜底 ${zeroHits.length} 条`);

// 8.6 镜像维护：put 换内容、patch 换内容、superseded 不入候选
const mirrorStore = new SqliteMemoryStore(":memory:");
mirrorStore.put(seedRecord("m-1", ftsScope, "旧内容只讲海边的猫", new Date().toISOString()));
assert(mirrorStore.search({ text: "旧内容", limit: 5 }).length === 1, "put 后应能检索到");
mirrorStore.put(seedRecord("m-1", ftsScope, "新内容改成讲山里的狗", new Date().toISOString()));
assert(mirrorStore.search({ text: "旧内容", limit: 5 }).length === 0, "put 换内容后旧词不应命中");
assert(mirrorStore.search({ text: "新内容", limit: 5 }).length === 1, "put 换内容后新词应命中");
mirrorStore.patch("m-1", { content: "第三次改成讲屋顶的鸟" });
assert(mirrorStore.search({ text: "新内容", limit: 5 }).length === 0, "patch 换内容后旧词不应命中");
assert(mirrorStore.search({ text: "第三次", limit: 5 }).length === 1, "patch 换内容后新词应命中");
mirrorStore.put(
	seedRecord("m-2", ftsScope, "山里的狗被取代的记录", new Date().toISOString(), {
		supersededBy: "m-1",
	}),
);
assert(mirrorStore.search({ text: "山里的狗", limit: 5 }).length === 0, "superseded 记录不应进候选");
assert(
	mirrorStore.search({ text: "山里的狗", includeSuperseded: true, limit: 5 }).length === 1,
	"显式 includeSuperseded 时仍应能查到",
);
console.log("✓ 镜像维护：put / patch / superseded 口径成立");

// 8.7 迁移对账：旧库（无镜像）与镜像被破坏，都在 init 时重建
const tempDir = mkdtempSync(join(tmpdir(), "lifediary-mem-"));
const tempDb = join(tempDir, "memory.db");
try {
	const legacyStore = new SqliteMemoryStore(tempDb, { fts: false });
	legacyStore.put(seedRecord("t-1", ftsScope, "旧库里的红烧狮子头", new Date().toISOString()));
	legacyStore.put(seedRecord("t-2", ftsScope, "另一条普通记录", new Date().toISOString()));
	legacyStore.close();

	const upgraded = new SqliteMemoryStore(tempDb);
	assert(upgraded.ftsAvailable(), "重开旧库应启用 FTS");
	assert(upgraded.search({ text: "红烧狮子头", limit: 5 }).length === 1, "旧库应在 init 时补建镜像");
	upgraded.close();

	const raw = new DatabaseSync(tempDb);
	raw.exec("DELETE FROM memory_fts");
	raw.close();

	const repaired = new SqliteMemoryStore(tempDb);
	assert(repaired.search({ text: "红烧狮子头", limit: 5 }).length === 1, "镜像行数被破坏后应重建");
	repaired.close();
	console.log("✓ 迁移对账：旧库补建、坏镜像重建");
} finally {
	rmSync(tempDir, { recursive: true, force: true });
}

// 8.8 老库补列：CREATE TABLE IF NOT EXISTS 不会给已有库长列，ensureColumns 必须补上
// expires_at / usage_count / last_used_at / doc_id / quote* / archived_at，老行按默认值读。
{
	const oldDir = mkdtempSync(join(tmpdir(), "lifediary-mem-old-schema-"));
	const oldDb = join(oldDir, "memory.db");
	try {
		const raw = new DatabaseSync(oldDb);
		raw.exec(`
CREATE TABLE memories (
	id               TEXT PRIMARY KEY,
	kind             TEXT NOT NULL,
	scope            TEXT NOT NULL,
	content          TEXT NOT NULL,
	importance       REAL NOT NULL,
	veracity         TEXT NOT NULL,
	source           TEXT NOT NULL,
	created_at       TEXT NOT NULL,
	valid_until      TEXT,
	superseded_by    TEXT,
	recall_count     INTEGER NOT NULL DEFAULT 0,
	last_recalled_at TEXT
)`);
		raw.prepare(
			"INSERT INTO memories (id, kind, scope, content, importance, veracity, source, created_at, valid_until, superseded_by, recall_count, last_recalled_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
		).run("old-1", "fact", "global", "老库里的记忆", 0.5, "stated", "user", new Date().toISOString(), null, null, 0, null);
		raw.close();

		const upgraded = new SqliteMemoryStore(oldDb);
		const record = upgraded.get("old-1");
		assert(record !== undefined, "老库已有记录应能读出来");
		assert(record!.content === "老库里的记忆", "老行正文不应被迁移弄丢");
		assert(record!.usageCount === 0, "新增 usage_count 列按默认 0 读");
		assert(record!.archivedAt == null, "新增 archived_at 列按 null 读");
		assert(record!.mentionCount === 0, "新增 mention_count 列按默认 0 读");
		assert(record!.promotedFrom == null, "新增 promoted_from 列按 null 读");
		assert(record!.promotionEvidence == null, "新增 promotion_evidence 列按 null 读");
		const probe = new DatabaseSync(oldDb);
		const names = new Set(
			(probe.prepare("PRAGMA table_info(memories)").all() as Array<{ name?: unknown }>).map((column) =>
				String(column.name),
			),
		);
		probe.close();
		for (const column of [
			"expires_at",
			"usage_count",
			"last_used_at",
			"doc_id",
			"quote",
			"quote_start",
			"quote_end",
			"archived_at",
			"mention_count",
			"promoted_from",
			"promotion_evidence",
		]) {
			assert(names.has(column), `老库应补出 ${column} 列`);
		}
		upgraded.close();
		console.log("✓ 老库补列：11 个新列补齐，老行按默认值可读");

		// mention_count SQLite 往返：patch 写入后重开存储，计数可读回。
		{
			const mentionAt = new Date("2026-12-24T00:00:00.000Z");
			const sqliteDir = mkdtempSync(join(tmpdir(), "lifediary-mention-sqlite-"));
			const sqliteDb = join(sqliteDir, "memory.db");
			const sqlite = new SqliteMemoryStore(sqliteDb);
			try {
				const consolidator = new BasicConsolidator();
				const first = consolidator.consolidate(
					[{ kind: "preference", scope: "global", content: "重复提及的偏好", importance: 0.5, veracity: "stated", source: "user" }],
					sqlite,
					mentionAt,
				);
				sqlite.patch(first.added[0]!.id, { mentionCount: 2 });
				const reopened = new SqliteMemoryStore(sqliteDb);
				try {
					assert(reopened.get(first.added[0]!.id)!.mentionCount === 2, "mention_count 重开 SQLite 后可读回");
				} finally {
					reopened.close();
				}
			} finally {
				sqlite.close();
				rmSync(sqliteDir, { recursive: true, force: true });
			}
		}
	} finally {
		rmSync(oldDir, { recursive: true, force: true });
	}
}

// 8.9 FTS 候选截断：查询再长也只取前 MAX_FTS_GRAMS 个 trigram；切不出词项就返回 null。
// 截断是 `buildFtsMatch` 的硬边界（避免超长 query 让 FTS 表达式无限膨胀）。
{
	// 用 60 个不重复汉字构造 >24 个唯一 trigram（重复短语会被 Set 去重，测不到截断）。
	const longQuery = Array.from({ length: 60 }, (_, index) => String.fromCharCode(0x4e00 + index)).join("");
	const longMatch = buildFtsMatch(longQuery);
	assert(longMatch !== null, "长查询应能切出词项");
	const terms = longMatch!.split(" OR ");
	assert(terms.length === MAX_FTS_GRAMS, `应截断到 ${MAX_FTS_GRAMS} 个词项，实际 ${terms.length}`);
	assert(terms.every((term) => term.startsWith('"') && term.endsWith('"')), "每个词项应是 FTS 字符串字面量");
	assert(buildFtsMatch("ab 端") === null, "全部短于 3 字时没有可用词项");
	assert(buildFtsMatch("，。！？") === null, "纯标点没有可用词项");
	console.log(`✓ FTS 候选截断：长查询截到 ${MAX_FTS_GRAMS} 个 trigram，无词项返回 null`);
}

// ── 9. partner 作用域隔离（2026-11-05 批次B B1）──────────────
// 伙伴记忆与主人记忆键空间完全隔离：同一套存储/召回，scope key 不同互不可见。
// 写入走 remember()（它内部用 scopeKey 换算，等价于生产链路）。
{
	const partnerEngine = new MemoryEngine({ store: new InMemoryStore() });
	const partnerA: MemoryScope = { type: "partner", id: "11111111-1111-4111-8111-111111111111" };
	const partnerB: MemoryScope = { type: "partner", id: "22222222-2222-4222-8222-222222222222" };

	partnerEngine.remember({ kind: "preference", scope: partnerA, content: "伙伴A记的：主人喜欢简洁的汇报" });
	partnerEngine.remember({ kind: "fact", scope: partnerB, content: "伙伴B记的：主人在筹备搬家" });
	partnerEngine.remember({ kind: "fact", scope: { type: "global" }, content: "全局记忆：主人名字写在配置里" });

	const keyA = scopeKey(partnerA);
	const keyB = scopeKey(partnerB);

	const hitsA = partnerEngine.recall({ text: "汇报 搬家 简洁", scopes: [keyA], limit: 10 });
	assert(hitsA.every((hit) => hit.record.scope === keyA), "partner A 的召回不得跨出自己键空间");
	assert(hitsA.some((hit) => hit.record.content.includes("简洁")), "partner A 应召回自己的记录");
	assert(!hitsA.some((hit) => hit.record.content.includes("搬家")), "partner A 不得召回 partner B 的记录");

	// recall 语义是"给上下文挑相关记忆"（近因+重要度打分），不是文本搜索：
	// A 键空间查"搬家"可以带回 A 自己的近条目，但**绝不允许出现别的键空间的记录**——
	// 这才是隔离性质（键空间过滤在 store.search 的 scope IN 上，硬过滤）。
	const crossSearch = partnerEngine.recall({ text: "搬家", scopes: [keyA], limit: 10 });
	assert(
		crossSearch.every((hit) => hit.record.scope === keyA),
		"partner A 键空间查「搬家」绝不带出 partner B / global 的记录",
	);
	const ownB = partnerEngine.recall({ text: "搬家", scopes: [keyB], limit: 10 });
	assert(
		ownB.some((hit) => hit.record.content.includes("搬家")) && ownB.every((hit) => hit.record.scope === keyB),
		"partner B 键空间内能召回自己的，且不带别人的",
	);

	// 全局与 partner 互不串（伙伴能读 global 是 server 注入口的取舍，存储层不做特判）
	const globalOnly = partnerEngine.recall({ text: "配置", scopes: ["global"], limit: 10 });
	assert(globalOnly.length === 1, "global 键空间照常可用");
	console.log(`✓ partner 作用域：键空间隔离成立（key=${keyA.slice(0, 16)}…）`);
}

// ── 10. 偏好抽取（2026-11-06）───────────────────────────
// 抽取器本身不碰模型：模型调用是注入的，这里注入一个假函数就能测全部分支。
{
	// 10.1 解析：模型最常犯的三种毛病（围栏 / 前后解释 / 字段名写错）都要能活
	const fenced = parsePreferenceJson(
		'好的，我提取到：\n```json\n[{"content":"用户不喜欢被追问太多","why":"说过会累","howToApply":"需要澄清时一次只问一个","confidence":0.9}]\n```',
	);
	assert(fenced.length === 1, `围栏 + 前后解释应解析出 1 条，实际 ${fenced.length}`);
	assert(fenced[0]!.content.includes("追问"), "正文应保留");
	assert(fenced[0]!.why === "说过会累" && fenced[0]!.howToApply.includes("一次只问一个"), "why/how 应保留");

	const wrapped = parsePreferenceJson('{"preferences":[{"content":"以后都用中文","confidence":0.8}]}');
	assert(wrapped.length === 1 && wrapped[0]!.content === "以后都用中文", "{preferences:[…]} 形状应支持");

	// 10.2 阈值与上限
	assert(
		parsePreferenceJson(`[{"content":"低置信","confidence":${MIN_PREFERENCE_CONFIDENCE - 0.1}}]`).length === 0,
		"低于阈值的应丢弃",
	);
	const many = parsePreferenceJson(
		JSON.stringify(
			Array.from({ length: MAX_PREFERENCES_PER_TURN + 3 }, (_, index) => ({
				content: `偏好 ${index}`,
				confidence: 0.9,
			})),
		),
	);
	assert(many.length === MAX_PREFERENCES_PER_TURN, `最多取 ${MAX_PREFERENCES_PER_TURN} 条，实际 ${many.length}`);

	// 10.3 坏输入永不抛
	for (const bad of ["", "   ", "不是 JSON", "[{", "null", "{}", "[1,2,3]"]) {
		assert(parsePreferenceJson(bad).length === 0, `坏输入应返回空数组：${JSON.stringify(bad)}`);
	}

	// 10.4 渲染形状：Why/How 各占一行，超长截断
	const rendered = renderPreference({
		content: "  用户  偏好简洁  ",
		why: "说过两次",
		howToApply: "汇报时先给结论",
		confidence: 0.9,
	});
	assert(rendered.startsWith("用户 偏好简洁\n"), "正文应压空白并换行");
	assert(rendered.includes("Why: 说过两次") && rendered.includes("How: 汇报时先给结论"), "Why/How 段应在");
	const long = renderPreference({ content: "很长".repeat(400), why: "", howToApply: "", confidence: 1 });
	assert(long.length <= 400, `超长应截断到 400 内，实际 ${long.length}`);

	// 10.5 DialogueExtractor（只抽偏好档）：模型给了就落 preference，模型挂了就返回空（绝不抛）
	const engineWithModel = new MemoryEngine({
		store: new InMemoryStore(),
		extractor: new DialogueExtractor(async () =>
			JSON.stringify([{ content: "用户要求以后都先给结论", why: "不喜欢铺垫", howToApply: "回答开头", confidence: 0.95 }]),
		),
	});
	const modelScope: MemoryScope = { type: "session", id: "pref-model" };
	const prefResult = await engineWithModel.ingestTurn(
		[{ role: "user", content: "以后都先给结论，别铺垫了，我不喜欢" }],
		modelScope,
		{ preferenceScope: { type: "global" } },
	);
	assert(prefResult.added.length === 1, `应落 1 条偏好，实际 ${prefResult.added.length}`);
	assert(prefResult.added[0]!.kind === "preference", "kind 应为 preference");
	assert(prefResult.added[0]!.scope === "global", `偏好应重挂到 global，实际 ${prefResult.added[0]!.scope}`);
	assert(prefResult.added[0]!.source === "extract:preference", "来源应可辨认");

	const engineNoModel = new MemoryEngine({
		store: new InMemoryStore(),
		extractor: new DialogueExtractor(async () => {
			throw new Error("上游 500");
		}),
	});
	const failed = await engineNoModel.ingestTurn([{ role: "user", content: "随便说点什么内容" }], modelScope);
	assert(failed.added.length === 0, "模型失败时应静默返回空，不得抛错");

	// 10.6 不传 preferenceScope = 全部落本会话（旧行为）
	const enginePlain = new MemoryEngine({ store: new InMemoryStore() });
	const plain = await enginePlain.ingestTurn(turn1, scope);
	assert(plain.added.every((r) => r.scope === scopeKey(scope)), "不传时 scope 不变");
	assert(plain.added.every((r) => r.kind === "episode"), "不传时仍是旧行为：一律 episode");

	// 10.7 NoopExtractor 仍是"什么都不抽"
	const noopEngine = new MemoryEngine({ store: new InMemoryStore(), extractor: new NoopExtractor() });
	const noop = await noopEngine.ingestTurn(turn1, scope);
	assert(noop.added.length === 0, "Noop 应一条都不抽");

	// 10.8 注入分组：偏好排在前、单独成段；没有偏好时逐字节等同旧形状
	const injectEngine = new MemoryEngine({ store: new InMemoryStore() });
	injectEngine.remember({ kind: "preference", scope: { type: "global" }, content: "用户不喜欢被追问太多" });
	injectEngine.remember({ kind: "episode", scope: { type: "global" }, content: "今天面试挂了" });
	const ctx = injectEngine.buildContext({ text: "追问 面试", scopes: ["global"], limit: 5 });
	assert(ctx.includes("【用户偏好】"), "有偏好时应出现偏好段");
	assert(ctx.indexOf("【用户偏好】") < ctx.indexOf("不喜欢被追问"), "偏好段应在条目之前");
	assert(ctx.indexOf("【用户偏好】") < ctx.indexOf("【其它】"), "偏好段应排在其它之前");

	const onlyEpisode = new MemoryEngine({ store: new InMemoryStore() });
	onlyEpisode.remember({ kind: "episode", scope: { type: "global" }, content: "今天面试挂了" });
	const plainCtx = onlyEpisode.buildContext({ text: "面试", scopes: ["global"] });
	assert(!plainCtx.includes("【"), "没有偏好时不应出现分组标题（保持旧形状）");
	assert(plainCtx.includes("- [episode] 今天面试挂了"), "旧形状的条目行不变");

	// 10.9 取代与删除
	const lifeEngine = new MemoryEngine({ store: new InMemoryStore() });
	const old = lifeEngine.remember({ kind: "fact", scope: { type: "global" }, content: "我住在北京" });
	const fresh = lifeEngine.remember({ kind: "fact", scope: { type: "global" }, content: "我搬到上海了" });
	assert(lifeEngine.supersede(old.id, fresh.id)?.supersededBy === fresh.id, "取代应写回 supersededBy");
	assert(
		!lifeEngine.recall({ text: "北京 上海", scopes: ["global"], limit: 10 }).some((h) => h.record.id === old.id),
		"被取代的记录不应再进召回",
	);
	const withHistory = lifeEngine.list({ scopes: ["global"], includeSuperseded: true });
	assert(withHistory.some((r) => r.id === old.id), "历史链仍可查（includeSuperseded）");
	assert(lifeEngine.supersede(old.id, "不存在的-id") === null, "替代者不存在时应拒绝");
	assert(lifeEngine.supersede(old.id, old.id) === null, "不能取代自己");
	assert(lifeEngine.forget(fresh.id), "删除应返回 true");
	assert(!lifeEngine.forget(fresh.id), "重复删除应返回 false");
	assert(!lifeEngine.recall({ text: "上海", scopes: ["global"] }).some((h) => h.record.id === fresh.id), "删除后不再召回");

	// 10.10 list 分组：偏好最前，组内按时间倒序
	const listEngine = new MemoryEngine({ store: new InMemoryStore() });
	listEngine.remember({ kind: "episode", scope: { type: "global" }, content: "较早的经历" });
	listEngine.remember({ kind: "fact", scope: { type: "global" }, content: "一个事实" });
	listEngine.remember({ kind: "preference", scope: { type: "global" }, content: "一个偏好" });
	const listed = listEngine.list({ scopes: ["global"] });
	assert(listed[0]!.kind === "preference", `列表首条应是偏好，实际 ${listed[0]!.kind}`);
	assert(listed.map((r) => r.kind).join(",") === "preference,fact,episode", `分组顺序不对：${listed.map((r) => r.kind)}`);

	console.log("✓ 偏好抽取 / 注入分组 / 取代删除 / 列表分组 全部通过");
}

// ── 11. 会话记忆封顶修剪（2026-11-07，扫尾批 1 §四）────────
// 策略：session / partner: 前缀的 scope 按 cap 封顶，最旧优先删；
// 保护 preference 与被 supersededBy 引用的行；global 永不自动删；cap=0 一行回滚。
// 两种 store 都跑一遍，保证内存夹具与生产 SQLite 行为一致。
{
  const base = Date.now() - 300_000;
  const at = (index: number) => new Date(base + index * 1000).toISOString();

  function seed(
    store: InMemoryStore | SqliteMemoryStore,
    scope: string,
    count: number,
    overrides: (index: number) => Partial<MemoryRecord> = () => ({}),
  ): string[] {
    const ids: string[] = [];
    for (let index = 0; index < count; index += 1) {
      const id = `${scope}-${index}`;
      ids.push(id);
      store.put(seedRecord(id, scope, `第 ${index} 条记录`, at(index), overrides(index)));
    }
    return ids;
  }

  function suite(name: string, make: () => InMemoryStore | SqliteMemoryStore): void {
    const store = make();
    const engine = new MemoryEngine({ store });

    // 11.1 超限删旧：10 条剪到 4，删掉的必须是最旧 6 条
    const old = seed(store, "session:prune-old", 10);
    const removed = store.pruneOldest("session:prune-old", 4, {
      protectKinds: ["preference"],
      protectReferenced: true,
    });
    assert(removed === 6, `超限应删 6 条，实际 ${removed}`);
    assert(store.countByScope("session:prune-old") === 4, `剪完应剩 4 条，实际 ${store.countByScope("session:prune-old")}`);
    for (let i = 0; i < 6; i += 1) assert(store.get(old[i]) === undefined, `最旧第 ${i} 条应被删`);
    for (let i = 6; i < 10; i += 1) assert(store.get(old[i]), `较新第 ${i} 条应保留`);

    // 11.2 偏好不删：最旧一条是 preference，必须留下
    const pref = seed(store, "session:prune-pref", 10, (index) =>
      index === 0 ? { kind: "preference" } : {},
    );
    store.pruneOldest("session:prune-pref", 4, {
      protectKinds: ["preference"],
      protectReferenced: true,
    });
    assert(store.get(pref[0]) !== undefined, "preference 不能被修剪");
    assert(store.countByScope("session:prune-pref") === 4, "偏好占名额后仍剪到 4 条");

    // 11.3 被引用不删：最新一条 supersededBy 指向最旧一条 → 最旧那条要留
    const ref = seed(store, "session:prune-ref", 10);
    store.patch(ref[9], { supersededBy: ref[0] });
    store.pruneOldest("session:prune-ref", 4, {
      protectKinds: ["preference"],
      protectReferenced: true,
    });
    assert(store.get(ref[0]) !== undefined, "被 supersededBy 引用的行不能被删");

    // 11.4 cap=0 不动（engine 层一行回滚）
    const before = store.count();
    assert(engine.pruneSessionScopes(0) === 0, "cap=0 应返回 0（完全不修剪）");
    assert(store.count() === before, "cap=0 后总条数不变");

    // 11.5 global 不动：store 拒绝修剪（抛错）+ engine 修剪时 global 一条不删
    const globalIds = seed(store, "global", 3);
    let globalRejected = false;
    try {
      store.pruneOldest("global", 4, { protectKinds: ["preference"] });
    } catch {
      globalRejected = true;
    }
    assert(globalRejected, "pruneOldest('global') 应拒绝修剪（断言抛错）");
    engine.pruneSessionScopes(4);
    assert(store.countByScope("global") === 3, "global 三条一条不删");
    for (const id of globalIds) assert(store.get(id), "global 记录仍在");

    // 11.6 engine 装配确实修剪 session / partner: 前缀 scope
    const wired = seed(store, "session:prune-engine", 9);
    const enginePruned = engine.pruneSessionScopes(4);
    assert(enginePruned >= 5, `engine 应至少删 5 条，实际 ${enginePruned}`);
    assert(store.countByScope("session:prune-engine") === 4, "engine 把 9 条剪到 4");
    assert(store.get(wired[0]) === undefined, "engine 同样按最旧优先");
    seed(store, "partner:abc", 7);
    engine.pruneSessionScopes(4);
    assert(store.countByScope("partner:abc") === 4, "partner: 前缀 scope 也纳入修剪");

    store.close();
    console.log(`✓ 会话记忆封顶修剪（${name}）：删旧 / 保偏好 / 保被引用 / cap=0 不动 / global 不动`);
  }

  suite("InMemoryStore", () => new InMemoryStore());
  suite("SqliteMemoryStore", () => new SqliteMemoryStore(":memory:"));
}

// ── 12. 确定性巩固升级（2026-11-08 扫尾批 6 §一）──────────────
// 规则 1 从"原始全等"升级为"规范化全等"：trim / 空白折叠 / 全半角统一 / 句末标点剥除。
// 边界也要一起测：kind 不同不合并（那是两种用途），措辞不同不合并（那是模型建议的事）。
{
	const store = new InMemoryStore();
	const consolidator = new BasicConsolidator();
	const at = new Date("2026-11-08T00:00:00.000Z");
	const candidate = (content: string, kind: MemoryCandidate["kind"] = "fact"): MemoryCandidate => ({
		kind,
		scope: "global",
		content,
		importance: 0.5,
		veracity: "stated",
		source: "user",
	});

	assert(
		normalizeContent("  今天 在上海\n吃了小笼包。  ") === "今天 在上海 吃了小笼包",
		`规范化应折叠空白并剥句末标点，实际 ${JSON.stringify(normalizeContent("  今天 在上海\n吃了小笼包。  "))}`,
	);
	assert(normalizeContent("ＯＫ　１２，１３。") === "OK 12,13", "全角应收成半角");

	const first = consolidator.consolidate([candidate("今天在上海吃了小笼包")], store, at);
	assert(first.added.length === 1, `首条应入库，实际 ${first.added.length}`);

	const variants = [
		"今天在上海吃了小笼包。",
		"今天在上海吃了小笼包！",
		"  今天在上海吃了小笼包  ",
		"今天在上海吃了小笼包\n",
	];
	const merged = consolidator.consolidate(variants.map((text) => candidate(text)), store, at);
	assert(merged.added.length === 0, `规范化等价的变体不应新增，实际新增 ${merged.added.length}`);
	assert(merged.reinforced.length === variants.length, "规范化等价的变体都该转为强化");
	assert(
		Math.abs(store.get(first.added[0]!.id)!.importance - 0.5 - 0.1 * variants.length) < 1e-9,
		"每次强化 importance +0.1",
	);

	// kind 不同 → 不是同一条（偏好 vs 经历，正文撞车也不合并）
	const otherKind = consolidator.consolidate(
		[candidate("今天在上海吃了小笼包", "episode")],
		store,
		at,
	);
	assert(otherKind.added.length === 1, "kind 不同应各自入库");

	// 措辞不同 → 不合并（语义交给模型建议制，D18）
	const rephrased = consolidator.consolidate(
		[candidate("我在上海吃了小笼包")],
		store,
		at,
	);
	assert(rephrased.added.length === 1, "措辞不同不应被确定性规则合并");

	console.log(
		`✓ 确定性巩固：规范化变体 ${variants.length} 条转强化；kind / 措辞不同不合并`,
	);
}

// ── 13. 时间衰减与使用强化（2026-11-08 扫尾批 6 §一）──────────
// 日期推进用注入时钟（不 sleep）。两个性质最关键：
//   1. 衰减从 lastRecallAt ?? createdAt 起算，且写回时锚点跟着值走 —— 不重复衰减；
//   2. 下限 0.1 永不归零、永不删除；daily=0 一行回滚。
{
	const DAY = 86_400_000;
	const base = new Date("2026-01-01T00:00:00.000Z");
	const later = new Date(base.getTime() + 100 * DAY);

	// 13.1 纯函数：100 天、0.99 → 0.8 * 0.99^100
	const expected = 0.8 * Math.pow(0.99, 100);
	const decayed = decayedImportance(0.8, base.toISOString(), later, 0.99);
	assert(Math.abs(decayed - expected) < 1e-9, `衰减应等于 0.8*0.99^100，实际 ${decayed}`);

	// 13.2 下限 0.1：再怎么久也不归零
	const floor = decayedImportance(1, base.toISOString(), new Date(base.getTime() + 100_000 * DAY), 0.99);
	assert(floor === 0.1, `衰减下限应为 0.1，实际 ${floor}`);
	assert(decayedImportance(0.0001, base.toISOString(), later, 0.5) === 0.1, "初始就低于下限的值也抬到 0.1");

	// 13.3 关闭：daily=0 原值返回（不衰减也不改数）
	assert(decayedImportance(0.8, base.toISOString(), later, 0) === 0.8, "daily=0 不衰减");
	assert(decayedImportance(0.8, null, later, 0.99) === 0.8, "锚点解析不了时原值返回");

	// 13.4 使用强化封顶
	assert(reinforcedImportance(0.5) === 0.55, "命中一次 +0.05");
	assert(reinforcedImportance(IMPORTANCE_CEIL - 0.01) === IMPORTANCE_CEIL, "强化封顶 10");

	// 13.5 引擎链路：读时衰减 + 写回 + 不重复衰减
	const store = new InMemoryStore();
	let clock = base;
	const engine = new MemoryEngine({ store, decayDaily: 0.99, now: () => clock });
	const record = engine.remember({
		kind: "fact",
		scope: { type: "global" },
		content: "很久以前说过的一件事",
		importance: 0.8,
	});

	clock = later;
	engine.recall({ text: "很久以前 一件事", scopes: ["global"], limit: 5 });
	const afterFirst = store.get(record.id)!;
	assert(
		Math.abs(afterFirst.importance - (expected + 0.05)) < 1e-9,
		`100 天后召回应先衰减再 +0.05，实际 ${afterFirst.importance}`,
	);
	assert(afterFirst.lastRecalledAt === later.toISOString(), "写回时锚点应推到 now");
	assert(afterFirst.recallCount === 1, "召回次数照旧 +1");

	// 同一时刻再召回：从新锚点（now）起算，近似只加 0.05，而不是再乘一次 0.99^100
	engine.recall({ text: "很久以前 一件事", scopes: ["global"], limit: 5 });
	const afterSecond = store.get(record.id)!;
	assert(
		Math.abs(afterSecond.importance - (expected + 0.1)) < 1e-6,
		`连续召回不应重复衰减，实际 ${afterSecond.importance}`,
	);

	// 13.6 daily=0（回滚）：只强化、不衰减
	const rollbackStore = new InMemoryStore();
	let rollbackClock = base;
	const rollback = new MemoryEngine({
		store: rollbackStore,
		decayDaily: 0,
		now: () => rollbackClock,
	});
	const kept = rollback.remember({
		kind: "fact",
		scope: { type: "global" },
		content: "回滚档下的一条记忆",
		importance: 0.6,
	});
	rollbackClock = later;
	rollback.recall({ text: "回滚档", scopes: ["global"], limit: 5 });
	assert(
		Math.abs(rollbackStore.get(kept.id)!.importance - 0.65) < 1e-9,
		"daily=0 时只做 +0.05，不衰减",
	);

	console.log("✓ 时间衰减 / 使用强化：下限 0.1、封顶 10、daily=0 回滚、不重复衰减");
}

// ── 14. 已存记忆导入（2026-11-08 扫尾批 6 §三）──────────────
// 只增不改：规范化等价跳过并计数，已有记录一个字段都不动。
{
	const store = new InMemoryStore();
	const at = new Date("2026-11-08T00:00:00.000Z");
	const engine = new MemoryEngine({ store, now: () => at });
	const existing = engine.remember({
		kind: "fact",
		scope: { type: "global" },
		content: "我住在上海",
		importance: 0.7,
	});

	const result = engine.importItems({
		scope: { type: "global" },
		items: [
			{ text: "我住在上海。" }, // 规范化等价 → 跳过
			{ text: "我养了一只猫" }, // 新增
			{ text: "我养了一只猫！" }, // 批内重复 → 跳过
			{ text: "   " }, // 空文本 → 跳过
			{ text: "认不出的类型", kind: "nonsense" }, // 坏 kind → 跳过
			{
				text: "有一次去了杭州",
				kind: "episode",
				createdAt: "2023-05-01T00:00:00.000Z",
				importance: 0.9,
			},
		],
	});

	assert(result.total === 6, `total 应为 6，实际 ${result.total}`);
	assert(result.added.length === 2, `应新增 2 条，实际 ${result.added.length}`);
	assert(result.skipped === 4, `应跳过 4 条，实际 ${result.skipped}`);
	assert(
		result.added.every((row) => row.source === "imported" && row.veracity === "imported"),
		"导入记录 source / veracity 应标记为 imported",
	);
	const cat = result.added.find((row) => row.content === "我养了一只猫")!;
	assert(cat.importance === 0.5, `缺省 importance 应为 0.5，实际 ${cat.importance}`);
	const trip = result.added.find((row) => row.kind === "episode")!;
	assert(trip.createdAt === "2023-05-01T00:00:00.000Z", "合法 createdAt 应保留");
	assert(trip.importance === 0.9, "显式 importance 应保留");

	// 只增不改：已有那行一个字段都没动
	const untouched = store.get(existing.id)!;
	assert(untouched.importance === 0.7, "导入不得提升已有记录的 importance");
	assert(untouched.content === "我住在上海", "导入不得改写已有正文");

	// 未来时间裁到 now（2099 的记忆会把新近度打爆）
	const future = engine.importItems({
		scope: { type: "global" },
		items: [{ text: "来自未来的记忆", createdAt: "2099-01-01T00:00:00.000Z" }],
	});
	assert(future.added[0]!.createdAt === at.toISOString(), "未来 createdAt 应裁到 now");

	// 已取代的记录也算"已经存在"：不把用户标过时的内容重新捞回来
	const stale = engine.remember({
		kind: "fact",
		scope: { type: "global" },
		content: "这条已经被标过时",
	});
	engine.supersede(stale.id, null);
	const resurrect = engine.importItems({
		scope: { type: "global" },
		items: [{ text: "这条已经被标过时。" }],
	});
	assert(resurrect.added.length === 0 && resurrect.skipped === 1, "被取代的内容不应被导入复活");

	console.log("✓ 导入：只增不改、规范化跳过 / 批内去重 / 坏 kind 跳过 / source=imported");
}

// ── 15. work 履历（2026-11-08 刀二 E2）────────────────
// work = append-only 台账：不合并、不衰减、召回默认排除、按 scope 封顶、
// 只走结构化查询。两种 store 都跑一遍（与 §11 同款）。
{
	const at = new Date("2026-11-08T00:00:00.000Z");
	const workScope = scopeKey({ type: "partner", id: "11111111-1111-4111-8111-111111111111" });

	function seedWork(
		store: InMemoryStore | SqliteMemoryStore,
		scope: string,
		kind: MemoryRecord["kind"],
		content: string,
		createdAt: string,
		importance = 0.5,
	): MemoryRecord {
		const record: MemoryRecord = {
			id: `work-${scope}-${content}-${createdAt}`,
			kind,
			scope,
			content,
			importance,
			veracity: "stated",
			source: "work",
			createdAt,
			validUntil: null,
			supersededBy: null,
			recallCount: 0,
			lastRecalledAt: null,
		};
		store.put(record);
		return record;
	}

	// 15.1 写入 + 不合并：work 候选一律 append（同正文也不强化）；非 work 撞 work 正文也不合并。
	{
		const store = new InMemoryStore();
		const consolidator = new BasicConsolidator();
		const candidate = (
			content: string,
			kind: MemoryCandidate["kind"] = "work",
		): MemoryCandidate => ({
			kind,
			scope: workScope,
			content,
			importance: 0.5,
			veracity: "stated",
			source: "work",
		});
		const first = consolidator.consolidate([candidate("整理纪要")], store, at);
		assert(first.added.length === 1 && first.added[0]!.kind === "work", "work 候选应直接入库");
		const second = consolidator.consolidate(
			[candidate("整理纪要。"), candidate("整理纪要！")],
			store,
			at,
		);
		assert(second.added.length === 2, `work 同正文也各记一条，实际新增 ${second.added.length}`);
		assert(second.reinforced.length === 0, "work 不强化");
		assert(store.countByScope(workScope) === 3, "三条履历都在");
		const cross = consolidator.consolidate([candidate("整理纪要", "episode")], store, at);
		assert(cross.added.length === 1, "非 work 撞 work 正文照常入库（kind 不同）");
	}

	// 15.2 不衰减 + 召回排除：衰减开着、推进 100 天，work 不进召回且一个字段都不动。
	{
		const store = new InMemoryStore();
		let clock = at;
		const engine = new MemoryEngine({ store, decayDaily: 0.99, now: () => clock });
		const work = seedWork(
			store,
			workScope,
			"work",
			"T-1｜整理纪要｜终态=done｜完成",
			at.toISOString(),
			0.8,
		);
		seedWork(store, workScope, "fact", "普通事实", at.toISOString(), 0.8);
		clock = new Date(at.getTime() + 100 * 86_400_000);
		const hits = engine.recall({ text: "整理纪要 普通事实", scopes: [workScope], limit: 10 });
		assert(hits.every((hit) => hit.record.kind !== "work"), "work 不进召回");
		assert(hits.some((hit) => hit.record.kind === "fact"), "普通记忆照常召回");
		const untouched = store.get(work.id)!;
		assert(untouched.importance === 0.8, "work importance 不被衰减 / 强化");
		assert(
			untouched.recallCount === 0 && untouched.lastRecalledAt === null,
			"work 不写回召回信息",
		);
	}

	// 15.3 结构化查询：按 scope+kind 取最近 N 条，created_at 倒序。
	{
		const store = new InMemoryStore();
		for (let index = 0; index < 5; index += 1) {
			seedWork(
				store,
				workScope,
				"work",
				`T-${index}｜任务｜终态=done｜完成`,
				new Date(at.getTime() + index * 1000).toISOString(),
			);
		}
		seedWork(store, workScope, "fact", "不是履历", new Date(at.getTime() + 9999 * 1000).toISOString());
		const rows = store.search({ scopes: [workScope], kinds: ["work"], limit: 3 });
		assert(rows.length === 3, "limit 生效");
		assert(rows.every((row) => row.kind === "work"), "只返回 work");
		assert(
			rows[0]!.content.includes("T-4") && rows[2]!.content.includes("T-2"),
			"按时间倒序",
		);
	}

	// 15.4 cap 修剪：work 按 scope 封顶、超出删最旧；非 work 一条不动；不传 kinds 回到旧行为。
	function capSuite(name: string, make: () => InMemoryStore | SqliteMemoryStore): void {
		const store = make();
		const base = at.getTime();
		for (let index = 0; index < 5; index += 1) {
			seedWork(
				store,
				"session:work-cap",
				"work",
				`第 ${index} 单`,
				new Date(base + index * 1000).toISOString(),
			);
		}
		// 最旧的一条，但不是 work：kind 专属修剪绝不能碰它。
		seedWork(store, "session:work-cap", "fact", "普通事实", new Date(base - 1000).toISOString());
		const removed = store.pruneOldest("session:work-cap", 3, { kinds: ["work"] });
		assert(removed === 2, `${name}: 5 条 work 剪到 3 应删 2，实际 ${removed}`);
		const rows = store.search({
			scopes: ["session:work-cap"],
			includeSuperseded: true,
			limit: 100,
		});
		assert(rows.filter((row) => row.kind === "work").length === 3, `${name}: 剩 3 条 work`);
		assert(
			rows.some((row) => row.kind === "fact" && row.content === "普通事实"),
			`${name}: 非 work 一条不删`,
		);
		assert(
			rows
				.filter((row) => row.kind === "work")
				.every((row) => row.content !== "第 0 单" && row.content !== "第 1 单"),
			`${name}: 删的是最旧`,
		);
		// 不传 kinds = 改动前行为：按整个 scope 计数（4 条剪到 2 → 删 2）。
		assert(store.pruneOldest("session:work-cap", 2) === 2, `${name}: 不传 kinds 回到整体封顶`);
		store.close();
		console.log(`✓ work cap 修剪（${name}）：kind 专属删旧 / 非 work 不动 / 不传 kinds 旧行为`);
	}
	capSuite("InMemoryStore", () => new InMemoryStore());
	capSuite("SqliteMemoryStore", () => new SqliteMemoryStore(":memory:"));

	// 15.5 导入跳过 work：IMPORT_KINDS 不含 work，导入通道不许伪造履历。
	{
		const store = new InMemoryStore();
		const engine = new MemoryEngine({ store, now: () => at });
		const outcome = engine.importItems({
			scope: { type: "partner", id: "22222222-2222-4222-8222-222222222222" },
			items: [
				{ text: "伪造的履历", kind: "work" },
				{ text: "正常事实", kind: "fact" },
			],
		});
		assert(
			outcome.added.length === 1 && outcome.added[0]!.kind === "fact",
			"work 导入应被跳过",
		);
		assert(outcome.skipped === 1, "work 导入计入 skipped");
	}

	console.log("✓ work 履历：写入 / 不合并不衰减 / cap 修剪 / 召回排除 / 结构化查询 / 导入跳过");
}

// ── 16. 凭据打码（2026-11-09 T4 §2）──────────────────────
// 纯函数正反例 + 唯一收口点（store.put）+ 开关旁路。
{
	const positives: Array<[string, string]> = [
		["sk- 形态", "我的 key 是 sk-abcdefgh12345678，别外传"],
		["Bearer", "Authorization: Bearer abcdefgh12345678"],
		["api_key=", "配置里 api_key=abcdef123456"],
		["api-key:", "api-key: abcdef123456"],
		["token:", "token: abcdef123456"],
		["password=", "password=abc12345"],
		["passwd:", "passwd: abc12345"],
		["中文密码", "密码：abc12345"],
		["中文密钥", "密钥=abc12345"],
		["JWT", "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U"],
		["长 hex", "编号 550e8400e29b41d4a716446655440000550e8400e29b41d4a716446655440000"],
		["长 base64", "凭条 QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo5ODc2NTQ="],
		["github_pat", "github_pat_11ABCDEFG0123456789"],
		["ghp_", "ghp_abcdefgh12345678"],
	];
	for (const [label, text] of positives) {
		const out = redactSecrets(text);
		assert(out.includes(REDACTED), `${label} 应被打码：${out}`);
	}
	// 值本身必须消失，不能只加一个占位符
	assert(
		!redactSecrets("我的 key 是 sk-abcdefgh12345678").includes("abcdefgh12345678"),
		"sk- 的值不应残留",
	);
	assert(
		!redactSecrets("密码：abc12345，别告诉别人").includes("abc12345"),
		"中文密码的值不应残留",
	);
	assert(redactSecrets("密码：abc12345，别告诉别人").includes("密码："), "字段名应保留（读得懂）");

	// ── 校验位规则（2026-11-10 批 21 §五）──────────────────
	// 银行卡：16 位连续数字 + Luhn（≥8 个正例，含首尾边界与大小写/标点）
	const cardPositives: Array<[string, string]> = [
		["Visa 测试卡", "卡号 4111111111111111，请记一下"],
		["Mastercard 测试卡", "5500005555555559"],
		["普通 Luhn 通过的 16 位", "账号是 1234567890123452 谢谢"],
		["文本开头", "4539578763621486 是我的卡"],
		["文本结尾", "备用卡 6011000990139424"],
		["句中标点包围", "付款用（5500005555555559）。"],
		["身份证 18 位（末位数字）", "身份证 440524188001010014"],
		["身份证 18 位（末位 X）", "身份证 11010519491231002X"],
		["身份证 18 位（小写 x）", "身份证号 11010519491231002x。"],
		["卡号与身份证同段", "4111111111111111 / 310101198505050056"],
	];
	for (const [label, text] of cardPositives) {
		assert(redactSecrets(text).includes(REDACTED), `${label} 应被打码：${redactSecrets(text)}`);
	}
	assert(
		!redactSecrets("卡号 4111111111111111，请记一下").includes("4111111111111111"),
		"银行卡号不应残留",
	);
	assert(
		!redactSecrets("身份证 11010519491231002X").includes("11010519491231002X"),
		"身份证号不应残留",
	);
	// 校验函数本身：正例 / 边界
	assert(luhnValid("4111111111111111"), "Visa 测试卡应通过 Luhn");
	assert(luhnValid("5500005555555559"), "Mastercard 测试卡应通过 Luhn");
	assert(luhnValid("0000000000000000") === false, "全 0 虽然数学上过 Luhn，但不是卡号（不当敏感物）");
	assert(!luhnValid("4111111111111112"), "改一位应不通过");
	assert(!luhnValid("411111111111111"), "15 位不是银行卡口径");
	assert(idCardValid("11010519491231002X"), "身份证校验位（X）");
	assert(idCardValid("11010519491231002x"), "小写 x 同样是合法校验位");
	assert(idCardValid("510104199212120031"), "身份证校验位（数字）");
	assert(!idCardValid("110105194912310021"), "校验位错一位应拒绝");

	const negatives = [
		"我的手机号是 13800138000，随时联系",
		"我的生日是 1990-01-01",
		"我住在上海市徐汇区某路 123 号",
		"豆豆是我养的猫，今年三岁",
		"今天整理了三箱旧照片，按年份分好了",
		"这周打算每天走八千步",
		// 校验位规则的"故意放行"（§5.2 / §5.3 反例）
		"生日 19900101 那天拍的",
		"邮编 200030，寄到这个地址",
		"流水号 2026010112304567（16 位，不过 Luhn）",
		"订单 12345678901234567（17 位）",
		"订单 1234567890123456789（19 位）",
		"身份证 110105194912310021（校验位错）",
		"占位数字 0000000000000000 不是卡号",
		"旧卡号 30569309025904（14 位）",
	];
	for (const text of negatives) {
		assert(redactSecrets(text) === text, `不该误伤：${text} → ${redactSecrets(text)}`);
	}

	// 幂等：已打码的内容再过一次不变
	const once = redactSecrets("token: abcdef123456");
	assert(redactSecrets(once) === once, "打码应幂等");

	// 收口点：所有写入方都走 put —— 引擎 remember / 直接 put 一样被打码
	const engine = new MemoryEngine({ store: new InMemoryStore() });
	const remembered = engine.remember({
		kind: "fact",
		scope: { type: "global" },
		content: "我的 api_key=abcdef123456",
	});
	assert(remembered.content.includes(REDACTED), "remember 返回的应是入库后的打码内容");
	assert(engine.getRecord(remembered.id)!.content.includes(REDACTED), "库里应是打码内容");

	// patch 换 content 也打码
	const store = new InMemoryStore();
	store.put(seedRecord("r-1", "global", "普通内容", new Date().toISOString()));
	store.patch("r-1", { content: "token=abcdef123456" });
	assert(store.get("r-1")!.content.includes(REDACTED), "patch 改 content 同样打码");

	// 开关旁路（一行回滚）
	const raw = new InMemoryStore({ redact: false });
	raw.put(seedRecord("r-2", "global", "我的 token=abcdef123456", new Date().toISOString()));
	assert(raw.get("r-2")!.content.includes("abcdef123456"), "redact:false 时应直通");
	assert(memoryRedactEnabled({ MEMORY_REDACT: "false" }) === false, "MEMORY_REDACT=false 关");
	assert(memoryRedactEnabled({ MEMORY_REDACT: "0" }) === false, "MEMORY_REDACT=0 关");
	assert(memoryRedactEnabled({}) === true, "缺省开");

	// ── 校验位敏感号（批 21 §四）：真卡号/真证号必打，普通长数字不误杀 ──
	assert(luhnValid("4111111111111111") === true, "Luhn：标准测试卡应通过");
	assert(luhnValid("1234567812345678") === false, "Luhn：连号应不通过");
	assert(idCardValid("11010519491231002X") === true, "身份证：校验位 X 的样例应通过");
	assert(idCardValid("110105194912310021") === false, "身份证：末位错应不通过");
	assert(
		redactSecrets("卡号 4111111111111111 记一下").includes(REDACTED),
		"Luhn 通过的卡号应被打码",
	);
	assert(
		redactSecrets("身份证 11010519491231002X").includes(REDACTED),
		"校验位通过的身份证应被打码",
	);
	assert(
		redactSecrets("快递单号 1234567812345678 明天到") === "快递单号 1234567812345678 明天到",
		"Luhn 不通过的单号不应误伤",
	);
	assert(
		redactSecrets("旧证号 110105194912310021 是笔误") === "旧证号 110105194912310021 是笔误",
		"校验位不通过的 18 位数字不应误伤",
	);
	assert(
		redactSecrets("我的手机号是 13800138000") === "我的手机号是 13800138000",
		"手机号（11 位）依旧放行",
	);

	console.log(`✓ 凭据打码：${positives.length} 个正例 / ${negatives.length} 个反例 / 校验位敏感号 / 写入收口 / 开关旁路`);
}

// ── 16.5 偏好引文校验（2026-11-10 批 21 §四，七 #31 差半）────────
// 偏好必须能在用户原话里找到依据片段；找不到 = 模型在编，拒收。
{
	// 接地判定的纯函数层
	assert(
		groundedInUserText("用户不喜欢被追问太多", "我真的不喜欢被追问太多，别老问我") === true,
		"转述共享关键短语 → 有依据",
	);
	assert(
		groundedInUserText("用户偏好深色主题", "以后都用中文回复我") === false,
		"原话里没有依据片段 → 编造，拒收",
	);
	assert(
		groundedInUserText("use concise answers", "please give concise answers from now on") === true,
		"西文按整词匹配",
	);
	assert(groundedInUserText("用户喜欢简洁", "") === false, "空原话 = 无从谈起");
	assert(preferenceQuoteCheckEnabled({}) === true, "引文校验缺省开");
	assert(preferenceQuoteCheckEnabled({ MEMORY_EXTRACT_QUOTE_CHECK: "false" }) === false, "开关可关");

	// 抽取器集成：一条接地、一条编造 → 只留接地那条；开关关掉后两条都留
	const messages: ExtractMessage[] = [
		{ role: "user", content: "我真的不喜欢被追问太多，别老问我。以后都用中文回复我。" },
	];
	const generator = async () =>
		JSON.stringify([
			{ content: "用户不喜欢被追问太多", why: "用户明说", howToApply: "汇报一次说清", confidence: 0.9 },
			{ content: "用户偏好深色主题", why: "", howToApply: "", confidence: 0.9 },
		]);
	const groundedOnly = await new DialogueExtractor(generator).extract({
		messages,
		scope: { type: "global" },
		now: new Date(),
	});
	assert(groundedOnly.length === 1, `编造偏好应被拒收（实际 ${groundedOnly.length} 条）`);
	assert(groundedOnly[0]!.content.includes("不喜欢被追问"), "留下的应是接地那条");
	const unfiltered = await new DialogueExtractor(generator).extract({
		messages,
		scope: { type: "global" },
		now: new Date(),
	});
	assert(unfiltered.length >= 1, "开关旁路路径可达");

	console.log("✓ 偏好引文校验：接地判定 / 集成拒收 / 开关旁路");
}

// ── 17. intention 前瞻意图（2026-11-09 T4 §3）────────────
// 三个性质：过期降级不删、未过期优先注入、巩固 / 衰减不碰。
{
	const DAY = 86_400_000;
	const base = new Date("2026-01-01T00:00:00.000Z");
	let clock = base;
	const store = new InMemoryStore();
	const engine = new MemoryEngine({ store, decayDaily: 0.99, now: () => clock });

	const plan = engine.remember({
		kind: "intention",
		scope: { type: "global" },
		content: "我打算下周开始跑步",
		importance: 0.6,
		expiresAt: new Date(base.getTime() + 7 * DAY).toISOString(),
	});
	assert(store.get(plan.id)!.kind === "intention", "写入应是 intention");
	assert(
		store.get(plan.id)!.expiresAt === new Date(base.getTime() + 7 * DAY).toISOString(),
		"expiresAt 应原样落库",
	);

	// 未过期：单独成组，排在普通事实之前
	engine.remember({ kind: "fact", scope: { type: "global" }, content: "今天面试挂了" });
	clock = new Date(base.getTime() + 3 * DAY);
	const freshCtx = engine.buildContext({ text: "跑步 面试", scopes: ["global"], limit: 5 });
	assert(freshCtx.includes("【打算】"), `未过期意图应单独成组：${freshCtx}`);
	assert(
		freshCtx.indexOf("【打算】") < freshCtx.indexOf("【其它】"),
		"意图组应排在其它之前（紧随偏好）",
	);

	// 过期：读时原地降级成 fact，不删记录
	clock = new Date(base.getTime() + 8 * DAY);
	const expiredHits = engine.recall({ text: "跑步 面试", scopes: ["global"], limit: 5 });
	const demoted = expiredHits.find((hit) => hit.record.id === plan.id);
	assert(demoted?.record.kind === "fact", "过期后召回里应是 fact");
	assert(store.get(plan.id)!.kind === "fact", "过期降级应落库（原地改 kind）");
	assert(store.get(plan.id)!.content === "我打算下周开始跑步", "降级不删、不改正文");
	const expiredCtx = engine.buildContext({ text: "跑步 面试", scopes: ["global"], limit: 5 });
	assert(!expiredCtx.includes("【打算】"), "过期后不应再出现在意图组");

	// 无 expiresAt 的 intent 不会自己过期；且不参与时间衰减（100 天后只 +0.05）
	const permanent = engine.remember({
		kind: "intention",
		scope: { type: "global" },
		content: "我打算一直学下去",
		importance: 0.6,
	});
	clock = new Date(base.getTime() + 100 * DAY);
	engine.recall({ text: "学下去", scopes: ["global"], limit: 5 });
	const kept = store.get(permanent.id)!;
	assert(kept.kind === "intention", "没有 expiresAt 的意图不过期");
	assert(
		Math.abs(kept.importance - 0.65) < 1e-9,
		`意图不参与衰减，只 +0.05，实际 ${kept.importance}`,
	);

	// 巩固：同正文的意图不合并、不强化（各自有各自的时间与承诺）
	const cStore = new InMemoryStore();
	const consolidator = new BasicConsolidator();
	const candidate = (content: string): MemoryCandidate => ({
		kind: "intention",
		scope: "global",
		content,
		importance: 0.5,
		veracity: "stated",
		source: "user",
		expiresAt: new Date(base.getTime() + 7 * DAY).toISOString(),
	});
	const first = consolidator.consolidate([candidate("我打算学游泳")], cStore, base);
	const second = consolidator.consolidate([candidate("我打算学游泳")], cStore, base);
	assert(first.added.length === 1 && second.added.length === 1, "同正文意图应各记一条");
	assert(second.reinforced.length === 0, "意图不参与合并 / 强化");
	assert(cStore.countByScope("global") === 2, "两条意图都在");
	assert(
		first.added[0]!.expiresAt === new Date(base.getTime() + 7 * DAY).toISOString(),
		"巩固写入应保留 expiresAt",
	);

	console.log("✓ intention：过期降级 / 未过期优先注入 / 不衰减 / 巩固不合并");
}

// ── 18. 经验层 experience（2026-11-10 批 17 §一）────────────
// 四个性质：进召回且权重略高、不参与时间衰减、参与合并、封顶修剪受保护。
{
	const DAY = 86_400_000;
	const base = new Date("2026-01-01T00:00:00.000Z");
	const later = new Date(base.getTime() + 100 * DAY);
	const scope = "partner:eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
	const store = new InMemoryStore();

	// 18.1 不衰减：100 天后只 +0.05（与 intention 同待遇）
	store.put(
		seedRecord("x-1", scope, "整理纪要时先读原文件再改，最后跑一遍探针确认", base.toISOString(), {
			kind: "experience",
			importance: 0.8,
		}),
	);
	let clock = later;
	const engine = new MemoryEngine({ store, decayDaily: 0.99, now: () => clock });
	const hits = engine.recall({ text: "整理纪要 探针", scopes: [scope], limit: 5 });
	assert(hits.some((hit) => hit.record.kind === "experience"), "experience 应进召回");
	assert(
		Math.abs(store.get("x-1")!.importance - 0.85) < 1e-9,
		`experience 不参与衰减，只 +0.05，实际 ${store.get("x-1")!.importance}`,
	);

	// 18.2 权重略高于 fact：同正文同重要度同时刻，experience 排前
	const rankStore = new InMemoryStore();
	const at = base.toISOString();
	rankStore.put(seedRecord("r-fact", scope, "同一句话的做法", at, { kind: "fact", importance: 0.6 }));
	rankStore.put(
		seedRecord("r-exp", scope, "同一句话的做法", at, { kind: "experience", importance: 0.6 }),
	);
	const rankHits = new MemoryEngine({ store: rankStore, now: () => base }).recall({
		text: "做法",
		scopes: [scope],
		limit: 5,
	});
	assert(
		rankHits[0]?.record.kind === "experience",
		`同分时 experience 应略高（实际首条 ${rankHits[0]?.record.kind}）`,
	);

	// 18.3 参与合并：同 scope 规范化等价的经验 → 第二条转强化
	const cStore = new InMemoryStore();
	const consolidator = new BasicConsolidator();
	const candidate = (content: string): MemoryCandidate => ({
		kind: "experience",
		scope,
		content,
		importance: 0.6,
		veracity: "tool",
		source: "work",
	});
	const first = consolidator.consolidate([candidate("先读原文件再改，最后跑探针")], cStore, base);
	const second = consolidator.consolidate([candidate("先读原文件再改，最后跑探针。")], cStore, base);
	assert(first.added.length === 1 && second.added.length === 0, "经验重复应合并而不是新增");
	assert(second.reinforced.length === 1, "经验重复应转为强化");

	// 18.4 会话封顶修剪保护 experience
	const pruneStore = new InMemoryStore();
	for (let index = 0; index < 10; index += 1) {
		pruneStore.put(
			seedRecord(`p-${index}`, "session:exp-cap", `第 ${index} 条`, new Date(base.getTime() + index * 1000).toISOString(), {
				kind: index === 0 ? "experience" : "fact",
			}),
		);
	}
	new MemoryEngine({ store: pruneStore }).pruneSessionScopes(4);
	assert(pruneStore.get("p-0") !== undefined, "experience 不应被会话封顶静默删掉");

	console.log("✓ experience：进召回（权重略高）/ 不衰减 / 参与合并 / 封顶受保护");
}

// ── 19. 主动提起分组（2026-11-10 批 17 §二）──────────────
// 高重要度 + 超 7 天未召回 + 与当前话题无关键词交集 → 「也许值得提起」；
// 最多 2 条、每条 ≤80 字、默认不渲染（开关旁路）。
{
	const DAY = 86_400_000;
	const at = new Date("2026-06-01T00:00:00.000Z");
	const ago = (days: number) => new Date(at.getTime() - days * DAY).toISOString();
	const store = new InMemoryStore();
	store.put(
		seedRecord("h-1", "global", "去年在青岛看过一次日出，风很大但很值", ago(30), {
			importance: 0.8,
		}),
	);
	store.put(
		seedRecord("h-2", "global", "小时候住的老院子有一棵石榴树", ago(60), { importance: 0.9 }),
	);
	store.put(
		seedRecord("h-3", "global", "那次修车师傅说电瓶该换了，后来果然打不着火", ago(90), {
			importance: 0.75,
		}),
	);
	store.put(
		seedRecord("h-new", "global", "今天刚记下的一件事，跟话题无关", ago(0), { importance: 0.95 }),
	);
	store.put(
		seedRecord("h-low", "global", "很久以前的一条低重要度记录", ago(120), { importance: 0.3 }),
	);
	store.put(
		seedRecord("h-rel", "global", "跑步膝盖疼的时候先歇两天再拉伸", ago(30), { importance: 0.8 }),
	);
	store.put(
		seedRecord("h-long", "global", `这是一条很长的旧记忆${"补充".repeat(60)}`, ago(45), {
			importance: 0.85,
		}),
	);
	const engine = new MemoryEngine({ store, now: () => at });

	const ctx = engine.buildContext(
		{ text: "跑步 拉伸", scopes: ["global"], limit: 20 },
		{ proactive: true, maxChars: 4000 },
	);
	const group = ctx.split("【也许值得提起】")[1] ?? "";
	assert(group.length > 0, `主动提起组应出现：${ctx}`);
	const items = group
		.split("\n")
		.filter((line) => line.startsWith("- "))
		.slice(0, 10);
	assert(items.length === 2, `主动提起组最多 2 条，实际 ${items.length}`);
	assert(!group.includes("今天刚记下"), "新记忆不进主动提起组");
	assert(
		group.split("\n").filter((line) => line.startsWith("- ")).every((line) => line.length <= 90),
		"每条主动提起应 ≤80 字（加 kind 前缀不超过 90）",
	);
	assert(!group.includes("跑步膝盖疼"), "与当前话题直接相关的记忆不该进主动提起组");

	// 默认不渲染（开关旁路）：不传 proactive 时逐字节回到三组形状
	const plain = engine.buildContext({ text: "跑步 拉伸", scopes: ["global"], limit: 20 });
	assert(!plain.includes("【也许值得提起】"), "默认关闭：不出现主动提起组");

	console.log("✓ 主动提起：旧高重要度进组 / 新记忆不进 / 最多 2 条 / 每条 ≤80 字 / 默认关闭");
}

// ── 20. 巩固审计（2026-11-10 批 17 §三）──────────────────
// usage 排序决定保留优先级；未用淘汰只列不删；usageRanking=false 一行回滚。
{
	const DAY = 86_400_000;
	const now = new Date("2026-06-01T00:00:00.000Z");
	const ago = (days: number) => new Date(now.getTime() - days * DAY).toISOString();
	const store = new InMemoryStore();
	store.put(
		seedRecord("c-keep", "global", "同一句重复的事实", ago(10), {
			usageCount: 5,
			lastUsedAt: ago(1),
		}),
	);
	store.put(
		seedRecord("c-drop", "global", "同一句重复的事实。", ago(1), {
			usageCount: 1,
			lastUsedAt: ago(20),
		}),
	);
	store.put(
		seedRecord("c-stale", "global", "很久以前的一条低价值记录", ago(200), {
			importance: 0.3,
			usageCount: 0,
			lastUsedAt: null,
		}),
	);
	store.put(
		seedRecord("c-pref", "global", "低重要度偏好", ago(200), {
			kind: "preference",
			importance: 0.2,
		}),
	);
	store.put(
		seedRecord("c-exp", "global", "低重要度经验", ago(200), {
			kind: "experience",
			importance: 0.2,
		}),
	);
	store.put(
		seedRecord("c-work", "global", "低重要度履历", ago(200), {
			kind: "work",
			importance: 0.2,
		}),
	);
	const total = store.count();

	const diff = consolidateScope(store, "global", { now });
	assert(diff.merged.length === 1, `应给出一条合并建议，实际 ${diff.merged.length}`);
	assert(diff.merged[0]!.keepId === "c-keep", "合并应保留 usage 更高的那条");
	assert(diff.merged[0]!.dropId === "c-drop", "usage 低的进 drop");
	assert(diff.retired.length === 1 && diff.retired[0]!.id === "c-stale", "只建议淘汰久未使用的低重要度条目");
	assert(diff.retired.every((entry) => entry.kind !== "preference"), "偏好不进淘汰建议");
	assert(diff.kept === total - 2, `kept 应为 ${total - 2}，实际 ${diff.kept}`);

	// 只出建议：库一个字段都不动
	assert(store.count() === total, "审计不得删任何一条");
	assert(store.get("c-drop")!.supersededBy === null, "审计不得自动 supersede");

	// usageRanking=false：按创建时间决定保留；不给淘汰建议
	const legacy = consolidateScope(store, "global", { now, usageRanking: false });
	assert(legacy.retired.length === 0, "关掉 usage 排序后不出淘汰建议");
	assert(legacy.merged[0]!.keepId === "c-drop", "关掉 usage 排序后按创建时间保留最新一条");

	// 召回命中即记使用账（usageCount +1）
	const uStore = new InMemoryStore();
	uStore.put(seedRecord("u-1", "global", "一条会被召回的记忆", ago(1), { importance: 0.7 }));
	const uEngine = new MemoryEngine({ store: uStore, now: () => now });
	uEngine.recall({ text: "会 被 召回", scopes: ["global"], limit: 5 });
	assert(uStore.get("u-1")!.usageCount === 1, "召回命中应 usageCount +1");
	assert(uStore.get("u-1")!.lastUsedAt === now.toISOString(), "召回命中应记 lastUsedAt");

	console.log("✓ 巩固审计：usage 排序 / 淘汰只列不删 / usageRanking 回滚 / 使用账 +1");
}

// ── 18. 经验抽取与证据引文（2026-11-10 对标 Anthropic「做梦」）────────
// 两个动作：①对话里"用户纠正过/验证过的做法"落成 experience（与偏好同一管线）；
// ②整理建议回原始对话找证据引文（locateEvidence 纯函数部分在包内测）。
{
	// 18.1 合并解析：{preferences, experiences} 新形状；旧形状逐字节兼容
	const combined = parseExtractionJson(
		'```json\n{"preferences":[{"content":"以后都用中文","confidence":0.9}],"experiences":[{"content":"写周报先给结论","why":"上次被打回来","howToApply":"汇报开头一行结论","confidence":0.85}]}\n```',
	);
	assert(
		combined.preferences.length === 1 && combined.experiences.length === 1,
		"合并形状应两类各解析出 1 条",
	);
	assert(parseExtractionJson('[{"content":"旧形状","confidence":0.9}]').experiences.length === 0, "裸数组 = 只有偏好");
	assert(
		parseExtractionJson('{"preferences":[{"content":"旧形状","confidence":0.9}]}').experiences.length === 0,
		"旧对象形状无经验",
	);
	const solo = parseExtractionJson('{"experiences":[{"content":"只有经验栏也能活","confidence":0.9}]}');
	assert(solo.preferences.length === 0 && solo.experiences.length === 1, "只给经验栏也要能解析");
	for (const bad of ["", "   ", "不是 JSON", "[{", "null", "{}", "[1,2,3]"]) {
		const parsed = parseExtractionJson(bad);
		assert(
			parsed.preferences.length === 0 && parsed.experiences.length === 0,
			`坏输入应返回两类皆空：${JSON.stringify(bad)}`,
		);
	}

	// 18.2 DialogueExtractor：一次调用出两类、偏好在前、经验与偏好同样重挂宽 scope
	const expMessages: ExtractMessage[] = [
		{ role: "user", content: "上次那样汇报被打回来，这回先给结论就过了。以后都这么干，我不喜欢铺垫。" },
	];
	const expGenerator = async () =>
		JSON.stringify({
			preferences: [{ content: "用户要求以后都先给结论", why: "不喜欢铺垫", howToApply: "回答开头", confidence: 0.9 }],
			experiences: [{ content: "汇报先给结论", why: "上次被打回", howToApply: "回答开头一行", confidence: 0.85 }],
		});
	const expEngine = new MemoryEngine({
		store: new InMemoryStore(),
		extractor: new DialogueExtractor(expGenerator, { experience: true }),
	});
	const expResult = await expEngine.ingestTurn(expMessages, { type: "session", id: "exp" }, {
		preferenceScope: { type: "global" },
	});
	const kinds = expResult.added.map((record) => record.kind);
	assert(kinds.includes("preference") && kinds.includes("experience"), `应两类都落库，实际 ${kinds.join("/")}`);
	assert(kinds[0] === "preference", "偏好应排在经验前面（巩固层同段话偏好优先占位）");
	const experience = expResult.added.find((record) => record.kind === "experience")!;
	assert(experience.scope === "global", `经验应与偏好同样重挂 global，实际 ${experience.scope}`);
	assert(experience.source === "extract:experience", "经验来源应可辨认");
	assert(experience.veracity === "stated", "经验是用户自己说的");
	assert(experience.content.includes("Why: ") && experience.content.includes("How: "), "经验正文应带 Why/How 段");

	// 18.3 关掉经验：提示词逐字节回旧形态，解析出的经验栏整段丢弃
	assert(extractionPrompt(false) === PREFERENCE_PROMPT, "关经验 = 发旧偏好提示词（逐字节）");
	assert(extractionPrompt(true) !== PREFERENCE_PROMPT, "开经验 = 发合并提示词");
	const noExp = await new DialogueExtractor(expGenerator, { experience: false }).extract({
		messages: expMessages,
		scope: { type: "global" },
		now: new Date(),
	});
	assert(noExp.every((candidate) => candidate.kind === "preference"), "关掉后经验栏整段丢弃");
	assert(noExp.length === 1, `偏好照抽，实际 ${noExp.length} 条`);

	// 18.4 经验同样过引文校验：用户原话里找不到依据的"经验"不入库（宁拒勿收）
	const fabricated = await new DialogueExtractor(
		async () =>
			JSON.stringify({ preferences: [], experiences: [{ content: "用户偏好深色主题", confidence: 0.9 }] }),
		{ experience: true },
	).extract({ messages: expMessages, scope: { type: "global" }, now: new Date() });
	assert(fabricated.length === 0, "编造的经验应被引文校验拒收");

	// 18.5 经验上限与开关
	const capped = parseExtractionJson(
		JSON.stringify({
			experiences: Array.from({ length: MAX_EXPERIENCES_PER_TURN + 2 }, (_, index) => ({
				content: `经验 ${index}`,
				confidence: 0.9,
			})),
		}),
	);
	assert(capped.experiences.length === MAX_EXPERIENCES_PER_TURN, `经验最多 ${MAX_EXPERIENCES_PER_TURN} 条`);
	assert(experienceExtractionEnabled({} as NodeJS.ProcessEnv) === true, "缺省 = 开");
	assert(
		experienceExtractionEnabled({ MEMORY_EXTRACT_EXPERIENCE: "false" } as unknown as NodeJS.ProcessEnv) === false,
		"MEMORY_EXTRACT_EXPERIENCE=false = 关",
	);

	console.log("✓ 经验抽取：合并解析 / 一次调用两类 / 重挂 / 开关回滚 / 引文校验 / 上限");

	// 18.6 locateEvidence：逐字命中（episode）、转述命中（4 字锚点）、未命中、截断、标点容忍
	const dialogue =
		"用户：我今天把周报改成先写结论了，上次那样被领导打回来过，先给结论之后一次就过了。";
	const verbatim = locateEvidence(dialogue, "今天把周报改成先写结论了");
	assert(verbatim !== null && verbatim.includes("先写结论"), "episode 逐字句应命中");
	const paraphrase = locateEvidence(dialogue, "周报汇报先给结论，避免被打回\nWhy: 上次被打回\nHow: 回答开头");
	assert(paraphrase !== null && paraphrase.includes("周报"), "转述应通过 4 字锚点命中（Why/How 不参与匹配）");
	assert(locateEvidence(dialogue, "用户喜欢深色主题") === null, "毫无依据的找不到");
	const longText = "甲".repeat(60) + "我要记的关键证据在这里" + "乙".repeat(120);
	const clipped = locateEvidence(longText, "我要记的关键证据在这里");
	assert(clipped !== null && clipped.startsWith("…") && clipped.endsWith("…"), "命中在长文本中段应两头带省略号");
	assert(locateEvidence("我要 记的，关键证据在这里。", "我要记的关键证据在这里") !== null, "标点/空白差异应容忍");
	assert(locateEvidence("Why: 上次被打回", "正 文\nWhy: 上次被打回") === null, "锚点不足 4 字（首行）= null");

	// 18.7 附：emoji（代理对）文本 —— norm / map / 原文三者必须同在 UTF-16 下标域，引文才不错位
	const mapped = normalizeForGroundingWithMap("😀a，İb");
	assert(mapped.norm.length === mapped.map.length, "map 与归一化串应同长（UTF-16 域不变式）");
	const emojiText = "😀".repeat(60) + "你好，" + "关键证据在这里";
	const emojiHit = locateEvidence(emojiText, "关键证据在这里");
	assert(emojiHit !== null && emojiHit.includes("关键证据在这里"), `emoji 文本引文应摘到命中处：${emojiHit}`);
	const farEmoji = "😀".repeat(200) + "，".repeat(200) + "关键证据在这里";
	const farHit = locateEvidence(farEmoji, "关键证据在这里");
	assert(farHit !== null && farHit.includes("关键证据在这里"), "超长 emoji 前缀的引文也应摘到命中处");

	console.log("✓ 证据引文：逐字/转述命中 / 未命中 / 截断 / 标点容忍 / emoji 下标域");
}

	// 19. 2026-11-13：规则抽取噪声过滤 / 列表真实计数与搜索分页
	const filteredMessages: ExtractMessage[] = [
		{ role: "user", content: "用户已批准 `write`：{\"path\":\"x\"}。" },
		{
			role: "user",
			content:
				"今天和同事把方案定了。请不要改成别的工具。我打算下周开始跑步。今天天气怎么样？家里有两只猫。",
		},
	];
	const filtered = await new HeuristicExtractor({ filterNoise: true }).extract({
		messages: filteredMessages,
		scope: { type: "global" },
		now: new Date(),
	});
	const filteredText = filtered.map((candidate) => candidate.content);
	assert(filtered.length === 3, `噪声过滤后应只留 3 句，实际 ${filtered.length}：${filteredText.join(" / ")}`);
	assert(
		filteredText.some((text) => text.includes("今天和同事把方案定了")),
		"真人经历应保留",
	);
	assert(filteredText.some((text) => text.includes("我打算下周开始跑步")), "打算类陈述应保留");
	assert(!filteredText.some((text) => text.includes("用户已批准")), "合成指令整条跳过");
	assert(!filteredText.some((text) => text.startsWith("请")), "命令句跳过");
	assert(!filteredText.some((text) => text.endsWith("？")), "问句跳过");
	assert(isSyntheticUserText("用户已批准 `write`：{…}"), "合成前缀判定");
	assert(!isSyntheticUserText("今天和同事把方案定了"), "真人陈述不误判");

	const legacy = await new HeuristicExtractor().extract({
		messages: filteredMessages,
		scope: { type: "global" },
		now: new Date(),
	});
	assert(legacy.length > filtered.length, "不传 filterNoise = 旧行为（不过滤）");

	// 19.1 2026-11-30 P3：问句不产 candidate，两档（rule 旧行为 / filterNoise）都生效
	const questionMessages: ExtractMessage[] = [
		{ role: "user", content: "平心而论，你现在得到的这个上下文，你觉得哪些没有什么必要？" },
		{ role: "user", content: "还记得我刚才说什么吗？" },
		{ role: "user", content: "为什么你总是这样" },
		{ role: "user", content: "我今天把周报改成先写结论了。" },
		{ role: "user", content: "Do you think this context is too long? I keep my notes in D:/notes." },
		{ role: "user", content: "把这段翻译成英文" },
	];
	for (const [label, options] of [
		["rule 旧行为", {}],
		["filterNoise", { filterNoise: true }],
	] as const) {
		const out = await new HeuristicExtractor(options).extract({
			messages: questionMessages,
			scope: { type: "global" },
			now: new Date(),
		});
		const texts = out.map((candidate) => candidate.content);
		for (const asked of ["平心而论", "还记得我刚才说什么吗", "为什么你总是这样", "Do you think"]) {
			assert(
				!texts.some((text) => text.includes(asked)),
				`${label}：问句不该落 episode（${asked}），实际：${texts.join(" / ")}`,
			);
		}
		assert(
			texts.some((text) => text.includes("我今天把周报改成先写结论了")),
			`${label}：陈述句照记`,
		);
		if (label === "rule 旧行为") {
			assert(
				texts.some((text) => text.includes("I keep my notes")),
				"rule 档：英文陈述照记（? 结尾那句才拦）",
			);
		}
	}
	{
		// 祈使句不在这道问句闸口的拦截范围里（filterNoise 自己的命令句规则照旧）
		const rule = await new HeuristicExtractor().extract({
			messages: [{ role: "user", content: "把这段翻译成英文" }],
			scope: { type: "global" },
			now: new Date(),
		});
		assert(rule.length === 1, "rule 档：祈使句不因问句闸口被误杀");
	}
	console.log("✓ 规则抽取：问句（中/英、问号 / 问句词起手）两档都不落 episode，陈述与祈使不误杀");

	const browseEngine = new MemoryEngine({ store: new InMemoryStore() });
	const cat = browseEngine.remember({
		kind: "fact",
		scope: { type: "global" },
		content: "搜索分页：家里有两只猫",
	});
	browseEngine.remember({ kind: "fact", scope: { type: "global" }, content: "搜索分页：猫叫豆豆" });
	browseEngine.remember({ kind: "preference", scope: { type: "global" }, content: "搜索分页：汇报先给结论" });
	browseEngine.remember({ kind: "episode", scope: { type: "global" }, content: "搜索分页：上周去了杭州" });
	const allCounts = browseEngine.counts({ scopes: ["global"], q: "搜索分页" });
	assert(allCounts.all === 4, `counts.all 应为 4，实际 ${allCounts.all}`);
	assert(allCounts.byKind.fact === 2 && allCounts.byKind.preference === 1, "byKind 真实计数");
	assert(allCounts.superseded === 0, "未取代时 superseded=0");
	browseEngine.supersede(cat.id, null);
	const afterSupersede = browseEngine.counts({ scopes: ["global"], q: "搜索分页" });
	assert(afterSupersede.all === 3 && afterSupersede.superseded === 1, "已被取代只计数、不进 all");
	const page = browseEngine.browse({
		scopes: ["global"],
		kinds: ["fact"],
		q: "搜索分页",
		limit: 1,
		offset: 0,
	});
	assert(page.total === 1, "fact 过滤后只剩 1 条活跃（另一条已取代）");
	assert(page.items.length === 1 && page.items[0]!.kind === "fact", "分页项应为 fact");
	const emptyPage = browseEngine.browse({ scopes: ["global"], limit: 0 });
	assert(emptyPage.items.length === 0 && emptyPage.total === 3, "limit=0 只回计数");

	console.log("✓ 噪声过滤：合成指令/命令句/问句不落经历；列表真实计数/搜索/分页");

// ── 21. 项目记忆闸门（2026-11-15 项目记忆多挂载）──────────────
// gated scopes 只从「字面命中」路径进候选、不吃最近窗口："聊到才注入"由这层
// 保证，不靠打分巧合。四个性质：命中进 / 不命中不出 / 空 text 不出 / 重复 key
// 以更严的 gated 为准；另测窗口不被 gated 挤占 + 项目归属标注。
{
	const DAY = 86_400_000;
	const at = new Date("2026-06-01T00:00:00.000Z");
	const ago = (days: number) => new Date(at.getTime() - days * DAY).toISOString();
	const mainScope = "session:gate-main";
	const gateScope = scopeKey({ type: "project", id: "33333333-3333-4333-8333-333333333333" });
	const store = new InMemoryStore();
	// 主 scope 一条普通记录（走窗口）；gated 两条：一条与查询字面相关、一条无关但
	// 重要（0.95）且最新（ago(0)）——闸门的意义就是它俩都拦得住后者。
	store.put(seedRecord("g-main", mainScope, "今天把看板整理了一遍", ago(1), { importance: 0.6 }));
	store.put(seedRecord("g-hit", gateScope, "atlas 的部署口径是先跑探针", ago(30), { importance: 0.9 }));
	store.put(seedRecord("g-miss", gateScope, "完全无关的长句子讲的是别的事", ago(0), { importance: 0.95 }));
	const engine = new MemoryEngine({ store, now: () => at });

	// 查询用 ≥3 字的词块：2 字块切不出 3-gram（FTS 兜底局限，与闸门无关），
	// 相关性判定本身是 2-gram，两条路径都要真实走通。
	const hits = engine.recall({
		text: "部署口径 探针",
		scopes: [mainScope],
		gatedScopes: [gateScope],
		limit: 20,
	});
	assert(hits.some((hit) => hit.record.id === "g-hit"), "字面命中的 gated 记录应进候选");
	assert(
		!hits.some((hit) => hit.record.id === "g-miss"),
		"不命中的 gated 记录不许出（再重要再新也不行）",
	);

	// 对照组：同一条不命中的记录，全权进池（挂载进 scopes = 跟人走当日形态）就出得来
	const ungated = engine.recall({
		text: "部署口径 探针",
		scopes: [mainScope, gateScope],
		limit: 20,
	});
	assert(ungated.some((hit) => hit.record.id === "g-miss"), "对照组：全权进池时出得来（证明是闸门拦的）");

	// 空 text / 切不出关键词：gated 一律不贡献，主 scope 照常走窗口
	const noKw = engine.recall({
		text: "。",
		scopes: [mainScope],
		gatedScopes: [gateScope],
		limit: 20,
	});
	assert(!noKw.some((hit) => hit.record.scope === gateScope), "切不出关键词时 gated 不贡献");
	assert(noKw.some((hit) => hit.record.id === "g-main"), "主 scope 照常走窗口");

	// scopes 与 gated 重复 key：以更严的 gated 为准
	const dup = engine.recall({
		text: "看板",
		scopes: [mainScope, gateScope],
		gatedScopes: [gateScope],
		limit: 20,
	});
	assert(dup.some((hit) => hit.record.id === "g-main"), "主 scope 记录照常召回");
	assert(!dup.some((hit) => hit.record.id === "g-miss"), "重复 key 以更严的 gated 为准");

	// 窗口不被挤占：主 scope 120 条占满候选窗口（floor=50 只装最新 100 条），
	// gated 命中的老记录照样进候选——它走文本命中路径，不抢窗口名额。
	// 夹具用 Sqlite：InMemoryStore 刻意无索引（filter.text 一律忽略），
	// 文本命中路径只有 FTS 夹具测得出（生产装配就是 SqliteMemoryStore）。
	const windowStore = new SqliteMemoryStore(":memory:");
	const wBase = at.getTime() - 200_000;
	for (let index = 0; index < 120; index += 1) {
		windowStore.put(
			seedRecord(
				`gw-${index}`,
				mainScope,
				`第 ${index} 条普通记录`,
				new Date(wBase + index * 1000).toISOString(),
				{ importance: 0.3 },
			),
		);
	}
	windowStore.put(
		seedRecord("gw-old", gateScope, "部署口径要跑探针再验收", new Date(wBase - 60_000).toISOString(), {
			importance: 0.9,
		}),
	);
	const wEngine = new MemoryEngine({ store: windowStore, candidateFloor: 50, now: () => at });
	const wHits = wEngine.recall({
		text: "部署口径 探针",
		scopes: [mainScope],
		gatedScopes: [gateScope],
		limit: 20,
	});
	assert(wHits.some((hit) => hit.record.id === "gw-old"), "gated 命中的窗口外老记录应经文本命中进候选");
	windowStore.close();

	// 项目归属标注：project 来源的行带项目名；不传 resolver 逐字节回旧格式
	const labelEngine = new MemoryEngine({ store, now: () => at });
	const labeledCtx = labelEngine.buildContext(
		{ text: "部署口径 探针", scopes: [mainScope], gatedScopes: [gateScope], limit: 20 },
		{ scopeLabel: (key) => (key === gateScope ? "atlas" : null), maxChars: 4000 },
	);
	assert(
		labeledCtx.includes("- [atlas · fact] atlas 的部署口径是先跑探针"),
		`project 来源的行应带项目标注：${labeledCtx}`,
	);
	assert(labeledCtx.includes("- [fact] 今天把看板整理了一遍"), "非 project 来源的行不加标注");
	const plainCtx = labelEngine.buildContext({
		text: "部署口径 探针",
		scopes: [mainScope],
		gatedScopes: [gateScope],
		limit: 20,
	});
	assert(
		plainCtx.includes("- [fact] atlas 的部署口径是先跑探针"),
		"不传 resolver 时逐字节回旧格式",
	);

	console.log("✓ 项目记忆闸门：命中进 / 不命中不出 / 空 text 不出 / 重复 key 从严 / 窗口不挤占 / 归属标注");
}

// ── 22. 召回后去重（2026-11-15 上下文预算批）──────────────
// 同一件事的多种说法在注入前合并成一条；判重是纯规则的（规范化全等 / 包含 / Jaccard），
// 阈值保守 0.85 —— 宁可漏合并，也不要把两条不同的事合并掉。库一条都不动。
{
	const at = new Date("2026-06-01T00:00:00.000Z");
	const hit = (id: string, content: string, score: number, kind: MemoryRecord["kind"] = "fact") => ({
		record: seedRecord(id, "global", content, at.toISOString(), { kind }),
		score,
	});

	// 22.1 规范化全等（只差句号）→ 合并，保留分高的
	{
		const kept = dedupeRecallHits([
			hit("d1", "部署前要跑探针", 0.9),
			hit("d2", "部署前要跑探针。", 0.8),
		]);
		assert(kept.length === 1 && kept[0]!.record.id === "d1", "规范化全等应合并、保留高分那条");
	}

	// 22.2 包含关系（短的是长的摘要）→ 合并，保留分高的长条目
	{
		const kept = dedupeRecallHits([
			hit("d3", "atlas 项目的部署口径是：部署前必须先跑探针，再验收", 0.9),
			hit("d4", "部署前必须先跑探针，再验收", 0.85),
		]);
		assert(kept.length === 1 && kept[0]!.record.id === "d3", "整段被包含应判重复");
	}

	// 22.3 措辞近似（Jaccard ≥ 0.85）→ 合并
	{
		const kept = dedupeRecallHits([
			hit("d5", "整理纪要时先读原文件再改，最后跑一遍探针确认", 0.9),
			hit("d6", "整理纪要时先读原文件再改，最后跑一遍探针验证", 0.8),
		]);
		assert(kept.length === 1, "近似重述应合并");
	}

	// 22.4 相关但不是同一件事 → 都留
	{
		const kept = dedupeRecallHits([
			hit("d7", "部署前要跑探针", 0.9),
			hit("d8", "部署脚本要用 node 20 跑", 0.8),
		]);
		assert(kept.length === 2, "不同事实不许合并");
	}

	// 22.5 跨 kind 撞正文 → 都留（一条是结论、一条是做法）
	{
		const kept = dedupeRecallHits([
			hit("d9", "部署前要跑探针再验收", 0.9, "fact"),
			hit("d10", "部署前要跑探针再验收", 0.8, "experience"),
		]);
		assert(kept.length === 2, "跨 kind 不合并");
	}

	// 22.6 太短的正文不做近似判重（误杀率高）
	{
		const kept = dedupeRecallHits([
			hit("d11", "跑探针", 0.9),
			hit("d12", "跑探针啊", 0.8),
		]);
		assert(kept.length === 2, "短正文不判重");
	}

	// 22.7 阈值可调：调低后会合并得更多
	{
		const pair = [
			hit("d13", "这个项目的部署流程是先构建再跑探针最后验收", 0.9),
			hit("d14", "这个项目的部署流程是先构建再跑测试最后验收", 0.8),
		];
		assert(dedupeRecallHits(pair).length === 2, "默认 0.85 时这对应保留");
		assert(dedupeRecallHits(pair, { similarity: 0.6 }).length === 1, "阈值调低后应合并");
	}

	// 22.8 buildContext 开关：dedupe 关 = 旧行为（两条都出现）；开 = 只出现一条
	{
		const store = new InMemoryStore();
		store.put(seedRecord("b1", "global", "部署前要跑探针", at.toISOString(), { importance: 0.8 }));
		store.put(seedRecord("b2", "global", "部署前要跑探针。", at.toISOString(), { importance: 0.7 }));
		const engine = new MemoryEngine({ store, now: () => at });
		const off = engine.buildContext({ text: "部署 探针", scopes: ["global"] });
		const on = engine.buildContext({ text: "部署 探针", scopes: ["global"] }, { dedupe: true });
		assert(
			(off.match(/部署前要跑探针/g) ?? []).length === 2,
			"dedupe 关闭时两条都注入（库层旧行为）",
		);
		assert(
			(on.match(/部署前要跑探针/g) ?? []).length === 1,
			"dedupe 打开后只注入一条",
		);
	}

	console.log("✓ 召回后去重：全等 / 包含 / 近似合并，跨 kind 与不同事实保留，阈值可调，开关生效");
}

// ── 23. 偏好注入单列上限（2026-12-06）──────────────────────
// 前 6 条偏好全文（含 Why/How）；第 7 条起只留一行标题（第一段/首句，≤24 字）。
// prefMax=0 = 不限，逐字节回到旧行为（全部全文）。
{
	const at = new Date("2026-12-06T00:00:00.000Z");
	const store = new InMemoryStore();
	const engine = new MemoryEngine({ store, now: () => at });
	for (let index = 0; index < 7; index += 1) {
		engine.remember({
			kind: "preference",
			scope: { type: "global" },
			content: `偏好第 ${index} 条正文：这是一段刻意超过二十四个字符的说明，用来确保标题被截断\nWhy: 原因 ${index}\nHow: 做法 ${index}`,
			// 同一时钟下按 importance 稳定排序：第 6 条（index=6）最低，必落标题行。
			importance: 0.9 - index * 0.05,
		});
	}

	const render = (options: { prefMax?: number }) => {
		const text = engine.buildContext(
			{ text: "偏好 正文", scopes: ["global"], limit: 10 },
			{ maxChars: 4000, ...options },
		);
		const section = text.split("【用户偏好】")[1]?.split("【")[0] ?? "";
		return section.split("\n").filter((line) => line.startsWith("- "));
	};

	const capped = render({});
	assert(capped.length === 7, `7 条偏好都应出现在注入里，实际 ${capped.length}`);
	const full = capped.filter((line) => line.includes("Why:"));
	const titles = capped.filter((line) => !line.includes("Why:"));
	assert(full.length === 6, `前 6 条应全文展开（含 Why），实际 ${full.length}`);
	assert(titles.length === 1, `第 7 条应只有标题行，实际 ${titles.length}`);
	assert(!titles[0]!.includes("How:"), "标题行不应带 How");
	assert(titles[0]!.includes("偏好第 6 条正文"), `标题应取第一段：${titles[0]}`);
	assert(titles[0]!.endsWith("…"), `超长标题应以省略号收尾：${titles[0]}`);
	assert(
		titles[0]!.replace("- ", "").replace(/^\[.*?\] /, "").length <= 24,
		`标题（含省略号）应 ≤24 字：${titles[0]}`,
	);
	assert(
		capped[6] === titles[0],
		"标题行应排在第 7 条（段末），不改召回顺序",
	);

	const unlimited = render({ prefMax: 0 });
	assert(unlimited.length === 7, "prefMax=0 时 7 条都在");
	assert(
		unlimited.every((line) => line.includes("Why:")),
		"prefMax=0 = 不限：全部偏好全文展开（旧行为）",
	);
	assert(
		render({ prefMax: -1 }).every((line) => line.includes("Why:")),
		"prefMax 负数同样等于不限",
	);

	console.log("✓ 偏好单列上限：前 6 条全文 / 第 7 条标题行 / prefMax=0 旧行为");
}

// ── 24. 注入可溯源：buildContextDetailed 的 records（2026-12-20 阶段3.3）──
// records 只收真正渲染成功的条目（顺序=渲染顺序）：预算截断的半截 / break / 未进分组不算，
// prefMax 压成标题行仍算注入；buildContext 文本行为不变。
{
	const at = new Date("2026-12-20T00:00:00.000Z");
	const put = (store: InMemoryStore, id: string, kind: MemoryRecord["kind"], content: string, importance: number, source = "test") => {
		store.put({
			id,
			kind,
			scope: "global",
			content,
			importance,
			veracity: "stated",
			source,
			createdAt: at.toISOString(),
			validUntil: null,
			supersededBy: null,
			recallCount: 0,
			lastRecalledAt: null,
		});
	};

	// (1) 预算截断不算：超长第一条被截断 + 第二条完整 + 第三条放不下 break。
	const budgetStore = new InMemoryStore();
	put(budgetStore, "long", "fact", "长".repeat(600), 0.9);
	put(budgetStore, "second", "fact", "第二条", 0.5);
	put(budgetStore, "third", "fact", "第三条", 0.4);
	const budgetEngine = new MemoryEngine({ store: budgetStore, now: () => at });
	const detailed = budgetEngine.buildContextDetailed(
		{ text: "测试", scopes: ["global"], limit: 10 },
		{ maxChars: 200 },
	);
	assert(detailed.text.includes("长"), "超长条目仍按预算渲染前缀");
	assert(detailed.records.length === 1, `预算截断/break 不算：records 应只 1 条，实际 ${detailed.records.length}`);
	assert(detailed.records[0]!.id === "second", `records 应是完整放下的第二条，实际 ${detailed.records[0]?.id}`);
	assert(detailed.records[0]!.content === "第二条", "records 保存完整正文");
	assert(
		detailed.text === budgetEngine.buildContext({ text: "测试", scopes: ["global"], limit: 10 }, { maxChars: 200 }),
		"buildContext 只取 text，文本拼接逐字节不变",
	);

	// (2) 偏好 prefMax 压成标题行仍算注入（记录里保留完整正文）。
	const prefEngine = new MemoryEngine({ store: new InMemoryStore(), now: () => at });
	const prefIds: string[] = [];
	for (let index = 0; index < 7; index += 1) {
		const row = prefEngine.remember({
			kind: "preference",
			scope: { type: "global" },
			content: `偏好第 ${index} 条正文：这是一段刻意超过二十四个字符的说明，用来确保标题被截断\nWhy: 原因 ${index}\nHow: 做法 ${index}`,
			importance: 0.9 - index * 0.05,
		});
		prefIds.push(row.id);
	}
	const prefDetailed = prefEngine.buildContextDetailed(
		{ text: "偏好 正文", scopes: ["global"], limit: 10 },
		{ maxChars: 4000 },
	);
	assert(prefDetailed.records.length === 7, `prefMax 标题行也算注入：应有 7 条，实际 ${prefDetailed.records.length}`);
	assert(
		prefDetailed.records.map((record) => record.id).join(",") === prefIds.join(","),
		"records 顺序 = 渲染顺序（偏好按命中顺序）",
	);
	assert(prefDetailed.records[6]!.content.includes("Why: 原因 6"), "标题行对应记录保留完整正文");

	// (3) 渲染顺序 = 分组顺序：偏好 → 打算 → 其它，元信息完整。
	const orderStore = new InMemoryStore();
	put(orderStore, "p", "preference", "注入顺序 偏好", 0.9, "user");
	put(orderStore, "i", "intention", "注入顺序 打算", 0.8, "extract");
	put(orderStore, "f", "fact", "注入顺序 事实", 0.7, "user");
	const orderEngine = new MemoryEngine({ store: orderStore, now: () => at });
	const orderDetailed = orderEngine.buildContextDetailed(
		{ text: "注入顺序", scopes: ["global"], limit: 10 },
		{ maxChars: 4000 },
	);
	assert(
		orderDetailed.records.map((record) => record.kind).join(",") === "preference,intention,fact",
		`records 顺序应与渲染分组一致，实际 ${orderDetailed.records.map((record) => record.kind).join(",")}`,
	);
	assert(
		orderDetailed.records[0]!.source === "user" && orderDetailed.records[0]!.scope === "global" && orderDetailed.records[0]!.createdAt === at.toISOString(),
		"records 携带 id / kind / source / createdAt / scope",
	);

	// (4) 空库：text / records 都为空。
	const emptyDetailed = new MemoryEngine({ store: new InMemoryStore() }).buildContextDetailed({
		text: "随便",
		scopes: ["global"],
	});
	assert(emptyDetailed.text === "" && emptyDetailed.records.length === 0, "空库 detailed 返回空文本与空 records");

	console.log("✓ 注入可溯源：records 只含真注入 / 预算截断不算 / prefMax 标题行算 / 顺序=渲染顺序");
}

// ── 25. 记忆纠错闭环（2026-12-20 阶段3.2）──────────────────
// restore 清 supersededBy / browse supersededOnly / findSimilarMemories 只出建议。
{
	const at = new Date("2026-12-20T00:00:00.000Z");
	for (const [label, store] of [
		["内存", new InMemoryStore()],
		["SQLite", new SqliteMemoryStore(":memory:")],
	] as const) {
		const engine = new MemoryEngine({ store, now: () => at });
		const old = engine.remember({ kind: "preference", scope: { type: "global" }, content: "用户喜欢喝咖啡，早上一定要来一杯" });
		const fresh = engine.remember({ kind: "preference", scope: { type: "global" }, content: "用户不喜欢喝咖啡，早上只喝茶" });
		const other = engine.remember({ kind: "fact", scope: { type: "global" }, content: "用户住在上海" });

		// browse(supersededOnly) 只回作废行，counts 仍按活跃口径。
		engine.supersede(old.id, fresh.id);
		const active = engine.browse({ scopes: ["global"] });
		const voidPage = engine.browse({ scopes: ["global"], supersededOnly: true });
		assert(active.total === 2 && !active.items.some((row) => row.id === old.id), `${label}：默认列表不含作废行`);
		assert(voidPage.total === 1 && voidPage.items.length === 1 && voidPage.items[0]!.id === old.id, `${label}：supersededOnly 只回作废行`);
		const counts = engine.counts({ scopes: ["global"] });
		assert(counts.all === 2 && counts.superseded === 1, `${label}：counts 仍按活跃口径 + 作废计数`);

		// restore 清 supersededBy、可重新召回、幂等、不存在回 null。
		const restored = engine.restore(old.id);
		assert(restored?.supersededBy === null, `${label}：restore 清掉 supersededBy`);
		assert(engine.restore(old.id)?.supersededBy === null, `${label}：已 active 的 restore 幂等`);
		assert(engine.restore("不存在的-id") === null, `${label}：restore 不存在返回 null`);
		const recalled = engine.recall({ text: "喝咖啡", scopes: ["global"], limit: 10 });
		assert(recalled.some((hit) => hit.record.id === old.id), `${label}：restore 后可重新召回`);
		assert(engine.browse({ scopes: ["global"], supersededOnly: true }).total === 0, `${label}：恢复后不再列在作废行`);

		// findSimilarMemories：同 scope 同 kind 高相似命中；跨 scope / 跨 kind / 已作废 / 低相似不命中。
		const a = engine.remember({ kind: "preference", scope: { type: "global" }, content: "用户偏好汇报先给结论" });
		const b = engine.remember({ kind: "preference", scope: { type: "global" }, content: "用户偏好汇报先给结论，不要铺垫" });
		const low = engine.remember({ kind: "preference", scope: { type: "global" }, content: "用户喜欢周末去爬山" });
		const differentKind = engine.remember({ kind: "fact", scope: { type: "global" }, content: "用户偏好汇报先给结论" });
		const differentScope = engine.remember({ kind: "preference", scope: { type: "session", id: "s-1" }, content: "用户偏好汇报先给结论" });
		const candidates = engine.list({ scopes: ["global", "session:s-1"], limit: 50 });
		const matches = findSimilarMemories(a, candidates);
		assert(matches.some((match) => match.record.id === b.id), `${label}：同 scope 同 kind 包含关系命中`);
		assert(!matches.some((match) => match.record.id === low.id), `${label}：低相似不命中`);
		assert(!matches.some((match) => match.record.id === differentKind.id), `${label}：跨 kind 不命中`);
		assert(!matches.some((match) => match.record.id === differentScope.id), `${label}：跨 scope 不命中`);
		engine.supersede(b.id, null);
		assert(
			!findSimilarMemories(a, engine.list({ scopes: ["global"], includeSuperseded: true, limit: 50 })).some(
				(match) => match.record.id === b.id,
			),
			`${label}：已作废候选不参与建议`,
		);
		assert(other.id, `${label}：夹具记录 id 正常`);
		store.close();
	}
	console.log("✓ 记忆纠错闭环：restore / supersededOnly / 相似建议只出线索不自动改库");
}

// ── 26. 记忆晋升（2026-12-20 阶段3.1 最小第一批：偏好 → 契约）────────
{
	const at = new Date("2026-12-20T00:00:00.000Z");
	const seed = (id: string, overrides: Partial<MemoryRecord> = {}): MemoryRecord => ({
		id,
		kind: "preference",
		scope: "global",
		content: `晋升夹具正文 ${id}`,
		importance: 0.8,
		veracity: "stated",
		source: "user",
		createdAt: at.toISOString(),
		validUntil: null,
		supersededBy: null,
		recallCount: 0,
		lastRecalledAt: null,
		...overrides,
	});

	// (1) mentionCount：同 scope+同 kind 规范化全等 +1；跨 scope / 跨 kind 不 +1。
	{
		const store = new InMemoryStore();
		const consolidator = new BasicConsolidator();
		const candidate = (content: string, kind: MemoryCandidate["kind"], scope: string): MemoryCandidate => ({
			kind,
			scope,
			content,
			importance: 0.5,
			veracity: "stated",
			source: "user",
		});
		const first = consolidator.consolidate([candidate("重复提及的偏好", "preference", "global")], store, at);
		assert(first.added.length === 1 && (first.added[0]!.mentionCount ?? 0) === 0, "首次写入 mentionCount=0");
		const second = consolidator.consolidate([candidate("  重复提及的偏好。 ", "preference", "global")], store, at);
		assert(second.reinforced.length === 1 && second.reinforced[0]!.mentionCount === 1, "第二次规范化全等提及 mentionCount=1");
		const again = store.get(first.added[0]!.id)!;
		assert(again.mentionCount === 1, "库内 mentionCount 落盘为 1");
		const third = consolidator.consolidate([candidate("重复提及的偏好！", "preference", "global")], store, at);
		assert(third.reinforced[0]!.mentionCount === 2, "第三次提及 mentionCount=2");
		// 跨 scope / 跨 kind 是新条目，不涨原条计数。
		consolidator.consolidate([candidate("重复提及的偏好", "preference", "session:other")], store, at);
		consolidator.consolidate([candidate("重复提及的偏好", "fact", "global")], store, at);
		assert(store.get(first.added[0]!.id)!.mentionCount === 2, "跨 scope / 跨 kind 不增加 mentionCount");
		console.log("✓ 晋升证据：重复提及独立计数（mentionCount），跨 scope / 跨 kind 不误加");
	}

	// (2) 确定性判定：taught 1 次 / recallCount 3 / usageCount 3 / mentionCount 2 命中；其余不命中。
	{
		const eligibleCases: Array<[string, Partial<MemoryRecord>]> = [
			["taught 1 次", { source: "taught" }],
			["recallCount=3", { recallCount: 3 }],
			["usageCount=3", { usageCount: 3 }],
			["mentionCount=2", { mentionCount: 2 }],
		];
		for (const [label, overrides] of eligibleCases) {
			const evaluation = evaluatePromotionEvidence(seed(`eligible-${label}`, overrides));
			assert(evaluation.eligible, `${label} 应满足偏好→契约晋升`);
		}
		const notEligibleCases: Array<[string, Partial<MemoryRecord>]> = [
			["recall=2 且 mention=1", { recallCount: 2, mentionCount: 1 }],
			["veracity=inferred", { source: "taught", veracity: "inferred" }],
			["已 superseded", { source: "taught", supersededBy: "other" }],
			["已 archived", { source: "taught", archivedAt: at.toISOString() }],
			["非 preference", { source: "taught", kind: "fact" }],
			["跨 scope", { source: "taught", scope: "session:s1" }],
		];
		for (const [label, overrides] of notEligibleCases) {
			const evaluation = evaluatePromotionEvidence(seed(`no-${label}`, overrides));
			assert(!evaluation.eligible, `${label} 不应命中偏好→契约晋升`);
		}
		const records = [
			seed("c-taught", { source: "taught" }),
			seed("c-recall", { recallCount: 3 }),
			seed("c-low", { recallCount: 2, mentionCount: 1 }),
			seed("c-inferred", { source: "taught", veracity: "inferred" }),
		];
		const candidates = collectPromotionCandidates(records);
		assert(
			candidates.map((item) => item.source.id).sort().join(",") === "c-recall,c-taught",
			`候选应只含命中项，实际 ${candidates.map((item) => item.source.id).join(",")}`,
		);
		console.log("✓ 晋升判定：taught / recall / usage / mention 门槛命中，结构不符与低证据不命中");
	}

	// (2b) 情节/事实/人事物 → 偏好：确定性门槛与结构边界（S2）。
	{
		const eligibleCases: Array<[string, Partial<MemoryRecord>]> = [
			["fact recallCount=3", { kind: "fact", recallCount: 3 }],
			["episode usageCount=3", { kind: "episode", usageCount: 3 }],
			["entity mentionCount=2", { kind: "entity", mentionCount: 2 }],
			// 2026-12-23：显式立规矩的源（user / taught）不看 veracity
			["fact source=taught 但 veracity=inferred", { kind: "fact", source: "taught", veracity: "inferred", recallCount: 3 }],
		];
		for (const [label, overrides] of eligibleCases) {
			const evaluation = evaluatePromotionEvidence(seed(`to-pref-${label}`, overrides), {
				targetKind: "preference",
			});
			assert(evaluation.eligible, `${label} 应满足情节→偏好晋升`);
		}
		const notEligibleCases: Array<[string, Partial<MemoryRecord>]> = [
			["taught 但无计数", { kind: "fact", source: "taught" }],
			["fact recall=2 且 mention=1", { kind: "fact", recallCount: 2, mentionCount: 1 }],
			["preference 不能升偏好", { kind: "preference", recallCount: 3 }],
			["experience 不收", { kind: "experience", recallCount: 3 }],
			["work 不收", { kind: "work", recallCount: 3 }],
			["intention 不收", { kind: "intention", recallCount: 3 }],
			["impression 不收", { kind: "impression", recallCount: 3 }],
			["contract 不收", { kind: "contract", recallCount: 3 }],
			// 2026-12-23 公共语义闸门：推断 / 导入的源不再升成偏好（当天 8 条环境事实就是这么错的）
			["fact inferred recallCount=3", { kind: "fact", veracity: "inferred", source: "extract:heuristic", recallCount: 3 }],
			[
				"fact imported recallCount=3",
				{ kind: "fact", veracity: "imported", source: "import:zcode-projects", recallCount: 3 },
			],
			["跨 scope", { kind: "fact", scope: "session:s1", recallCount: 3 }],
			["已 superseded", { kind: "fact", supersededBy: "other", recallCount: 3 }],
			["已 archived", { kind: "fact", archivedAt: at.toISOString(), recallCount: 3 }],
		];
		for (const [label, overrides] of notEligibleCases) {
			const evaluation = evaluatePromotionEvidence(seed(`to-pref-no-${label}`, overrides), {
				targetKind: "preference",
			});
			assert(!evaluation.eligible, `${label} 不应命中情节→偏好晋升`);
		}
		// 回滚开关：requireSharedSource=false 逐字节回到 2026-12-23 之前（导入事实可升偏好）
		assert(
			evaluatePromotionEvidence(
				seed("to-pref-rollback", { kind: "fact", veracity: "imported", source: "import:x", recallCount: 3 }),
				{ targetKind: "preference", requireSharedSource: false },
			).eligible,
			"requireSharedSource=false 应回到旧口径",
		);
		const toPrefRecords = [
			seed("p-fact", { kind: "fact", recallCount: 3 }),
			seed("p-episode", { kind: "episode", mentionCount: 2 }),
			seed("p-low", { kind: "fact", recallCount: 2 }),
			seed("p-experience", { kind: "experience", recallCount: 3 }),
		];
		const toPrefCandidates = collectPromotionCandidates(toPrefRecords, { targetKind: "preference" });
		assert(
			toPrefCandidates.map((item) => item.source.id).sort().join(",") === "p-episode,p-fact",
			`情节→偏好候选应只含 fact/episode 命中项，实际 ${toPrefCandidates.map((item) => item.source.id).join(",")}`,
		);
		assert(toPrefCandidates.every((item) => item.targetKind === "preference"), "候选目标应为 preference");
		assert(
			collectPromotionCandidates(toPrefRecords).length === 0,
			"默认方向仍是偏好→契约，不把事实/情节收进契约候选",
		);
		console.log("✓ 情节→偏好判定：fact/episode/entity 的 recall/usage/mention 命中，taught 与其它 kind / 跨 scope 不命中");
	}

	// (3) contract 保护：不进合并 / 淘汰建议；会话修剪不删；衰减系数 0（命中强化照常）。
	{
		const store = new InMemoryStore();
		const old = new Date(at.getTime() - 200 * 86_400_000).toISOString();
		store.put(seed("c1", { kind: "contract", content: "同一句规矩", importance: 0.2, createdAt: old, source: "promoted" }));
		store.put(seed("c2", { kind: "contract", content: "同一句规矩。", importance: 0.2, createdAt: old, source: "promoted" }));
		const diff = consolidateScope(store, "global", { now: at });
		assert(!diff.merged.some((m) => m.keepId.startsWith("c") || m.dropId.startsWith("c")), "契约不参与合并建议");
		assert(!diff.retired.some((r) => r.kind === "contract"), "契约不进淘汰建议");

		// BasicConsolidator 重复 contract 同样不合并 / 不强化（不改原记录，独立追加）。
		const mergeStore = new InMemoryStore();
		mergeStore.put(seed("m-c1", { kind: "contract", content: "同一句规矩", importance: 0.2, source: "promoted" }));
		mergeStore.put(seed("m-c2", { kind: "contract", content: "同一句规矩。", importance: 0.2, source: "promoted" }));
		const mergeOutcome = new BasicConsolidator().consolidate(
			[{ kind: "contract", scope: "global", content: "同一句规矩", importance: 0.8, veracity: "stated", source: "user" }],
			mergeStore,
			at,
		);
		assert(mergeOutcome.reinforced.length === 0, "重复 contract 不参与确定性合并强化");
		assert(mergeOutcome.added.length === 1, "重复 contract 独立追加而不是并进旧记录");
		assert((mergeStore.get("m-c1")!.mentionCount ?? 0) === 0, "contract 不被强化累加 mentionCount");
		assert(mergeStore.get("m-c1")!.importance === 0.2, "contract importance 不被强化上浮");

		const pruneStore = new InMemoryStore();
		const pruneEngine = new MemoryEngine({ store: pruneStore, now: () => at });
		pruneStore.put(seed("p-contract", { kind: "contract", scope: "session:s1", createdAt: new Date(at.getTime() - 3000).toISOString() }));
		pruneStore.put(seed("p-fact-1", { kind: "fact", scope: "session:s1", createdAt: new Date(at.getTime() - 2000).toISOString() }));
		pruneStore.put(seed("p-fact-2", { kind: "fact", scope: "session:s1", createdAt: new Date(at.getTime() - 1000).toISOString() }));
		pruneEngine.pruneSessionScopes(1);
		assert(pruneStore.get("p-contract") !== undefined, "契约不被会话封顶修剪删除");

		const decayStore = new InMemoryStore();
		decayStore.put(seed("decay-contract", {
			kind: "contract",
			content: "衰减测试 规矩每天汇报进度",
			importance: 0.8,
			createdAt: old,
			source: "promoted",
		}));
		const decayEngine = new MemoryEngine({ store: decayStore, decayDaily: 0.5, now: () => at });
		const hits = decayEngine.recall({ text: "规矩 每天 汇报 进度", scopes: ["global"], limit: 5 });
		assert(hits.some((hit) => hit.record.id === "decay-contract"), "契约仍可召回");
		const after = decayStore.get("decay-contract")!;
		assert(Math.abs(after.importance - 0.85) < 1e-9, `契约不衰减，只加召回强化（期望 0.85，实际 ${after.importance}）`);
		console.log("✓ 契约保护：不合并 / 不淘汰 / 修剪不删 / 不衰减（召回强化照常）");
	}

	// (4) promote：新建目标 + 显式 supersede 源；证据快照落库；失败补偿不半写。
	{
		const store = new InMemoryStore();
		const engine = new MemoryEngine({ store, now: () => at });
		const source = engine.remember({
			kind: "preference",
			scope: { type: "global" },
			content: "汇报先给结论，再展开依据",
			source: "taught",
		});
		const promoted = engine.promote(source.id, "contract");
		assert(promoted.ok, "满足条件的偏好应能晋升为契约");
		if (promoted.ok) {
			const target = promoted.record;
			assert(target.kind === "contract" && target.source === "promoted", "目标为 contract / promoted");
			assert(target.promotedFrom === source.id, "目标带 promotedFrom 指回源记录");
			assert(target.content === source.content, "晋升正文不改写");
			assert(store.get(source.id)?.supersededBy === target.id, "源偏好被显式 supersede 到契约");
			assert(store.get(source.id) !== undefined, "源记录保留（不物理删）");
			const payload = JSON.parse(target.promotionEvidence ?? "{}") as {
				from?: string;
				to?: string;
				sourceId?: string;
				confirmedBy?: string;
				evidence?: { taught?: boolean };
				sourceIds?: string[];
			};
			assert(payload.from === "preference" && payload.to === "contract", "证据快照含 from/to");
			assert(payload.sourceId === source.id && payload.evidence?.taught === true, "证据快照含源 id 与 taught 证据");
			assert(payload.sourceIds?.length === 1 && payload.sourceIds[0] === source.id, "证据快照含 sourceIds");
			assert(payload.confirmedBy === "user", "证据快照标 confirmedBy=user");
		}
		assert(!engine.promote(source.id, "contract").ok, "已 superseded 的源不再可晋升");
		assert(!engine.promote("不存在", "contract").ok, "不存在的源返回失败");

		// 失败补偿：supersede 源记录时抛错 → 新目标归档（不物理删）、源记录保持 active。
		const failStore = new InMemoryStore();
		const failEngine = new MemoryEngine({ store: failStore, now: () => at });
		const failSource = failEngine.remember({
			kind: "preference",
			scope: { type: "global" },
			content: "失败补偿测试偏好",
			source: "taught",
		});
		const originalPatch = failStore.patch.bind(failStore);
		let failOnceId = failSource.id;
		failStore.patch = ((id: string, patch: Parameters<InMemoryStore["patch"]>[1]) => {
			if (id === failOnceId) {
				failOnceId = "";
				throw new Error("injected supersede failure");
			}
			originalPatch(id, patch);
		}) as InMemoryStore["patch"];
		const failed = failEngine.promote(failSource.id, "contract");
		assert(!failed.ok && failed.error === "write_failed", "supersede 失败应返回 write_failed");
		assert(failStore.get(failSource.id)?.supersededBy === null, "失败后源记录保持 active");
		const leftover = failStore
			.search({ scopes: ["global"], includeSuperseded: true, includeArchived: true, limit: 100 })
			.find((row) => row.promotedFrom === failSource.id);
		assert(leftover !== undefined && Boolean(leftover.archivedAt), "失败后新目标归档而非悬空 active");
		console.log("✓ 晋升 promote：新建 + supersede 源 + 证据快照；失败补偿不半写");

		// 情节/事实/人事物 → 偏好（S2）：同样新建目标 + 显式 supersede 源，正文不改写。
		const epStore = new InMemoryStore();
		const epEngine = new MemoryEngine({ store: epStore, now: () => at });
		const epSource = epEngine.remember({
			kind: "episode",
			scope: { type: "global" },
			content: "上次说过以后每天早上先看邮件",
		});
		epStore.patch(epSource.id, { recallCount: 3 });
		const epPromoted = epEngine.promote(epSource.id, "preference");
		assert(epPromoted.ok, "满足条件的情节应能晋升为偏好");
		if (epPromoted.ok) {
			const target = epPromoted.record;
			assert(target.kind === "preference" && target.source === "promoted", "目标为 preference / promoted");
			assert(target.promotedFrom === epSource.id, "目标带 promotedFrom 指回源情节");
			assert(target.content === epSource.content, "晋升正文不改写");
			assert(epStore.get(epSource.id)?.supersededBy === target.id, "源情节被显式 supersede 到偏好");
			const payload = JSON.parse(target.promotionEvidence ?? "{}") as {
				from?: string;
				to?: string;
				evidence?: { recallCount?: number };
			};
			assert(payload.from === "episode" && payload.to === "preference", "证据快照含 episode→preference");
			assert(payload.evidence?.recallCount === 3, "证据快照含 recallCount");
		}
		assert(!epEngine.promote(epSource.id, "preference").ok, "已 superseded 的源情节不再可晋升");
		const poorFact = epEngine.remember({
			kind: "fact",
			scope: { type: "global" },
			content: "证据不足的事实",
		});
		assert(!epEngine.promote(poorFact.id, "preference").ok, "证据不足的事实不可晋升");
		console.log("✓ 情节→偏好 promote：新建 preference + supersede 源 + 证据快照；低证据 / 已作废拒绝");
	}

	// (5) 注入：契约置顶全文（在偏好前、不吃 prefMax）；无契约逐字节不变；开关关跳过。
	{
		const header =
			"以下是你记得的关于这个人的信息（按相关度排序）。自然使用，不要逐条复述，也不要提及「记忆」这个词。这一段是本轮已经自动想起来的，里面的条目不必再检索一遍：";
		const baseStore = new InMemoryStore();
		baseStore.put(seed("pref", { kind: "preference", content: "用户偏好：深夜写代码", importance: 0.9 }));
		baseStore.put(seed("fact", { kind: "fact", content: "用户住在上海", importance: 0.6 }));
		const baseEngine = new MemoryEngine({ store: baseStore, now: () => at });
		const baseText = baseEngine.buildContext(
			{ text: "深夜写代码 上海", scopes: ["global"], limit: 10 },
			{ maxChars: 4000 },
		);
		assert(
			baseText === `${header}\n【用户偏好】\n- 用户偏好：深夜写代码\n【其它】\n- [fact] 用户住在上海`,
			`无契约注入文本应与改动前逐字节一致，实际：${baseText}`,
		);

		const contractText = "定下的规矩：每天先汇报进度再展开细节（这条契约足够长，不能压成标题行）";
		baseStore.put(seed("contract", { kind: "contract", content: contractText, importance: 0.95, source: "promoted" }));
		const withContract = baseEngine.buildContextDetailed(
			{ text: "深夜写代码 上海 规矩 汇报", scopes: ["global"], limit: 10 },
			{ maxChars: 4000, prefMax: 1 },
		);
		const contractIndex = withContract.text.indexOf("【定下的规矩】");
		const prefIndex = withContract.text.indexOf("【用户偏好】");
		assert(contractIndex >= 0 && prefIndex > contractIndex, "【定下的规矩】应排在【用户偏好】之前");
		assert(withContract.text.includes(`- ${contractText}`), "契约正文全文注入，不压标题行");
		assert(withContract.records[0]?.kind === "contract" && withContract.records[0]?.source === "promoted", "records 首条为契约记录");

		const off = baseEngine.buildContext(
			{ text: "深夜写代码 上海 规矩 汇报", scopes: ["global"], limit: 10 },
			{ maxChars: 4000, promotionEnabled: false },
		);
		assert(!off.includes("【定下的规矩】"), "promotionEnabled=false 时不注契约");
		assert(off === baseText, `关掉晋升注入后文本回到无契约旧形态，实际：${off}`);
		console.log("✓ 契约注入：置顶全文在偏好前；无契约逐字节不变；开关关跳过");
	}

	console.log("✓ 记忆晋升：mentionCount / 两级判定 / 契约保护 / promote / 情节→偏好 / 置顶注入");
}

// ── 26. 记忆出处链（2026-12-23）：quote / sourceRef / supersededAt ─────────────
{
	const at = new Date("2026-12-23T10:00:00.000Z");
	const messages: ExtractMessage[] = [
		{ role: "user", content: "我真的不喜欢被追问太多，别老问我。以后都用中文回复我。" },
	];
	const generator = async () =>
		JSON.stringify([
			{ content: "用户不喜欢被追问太多", why: "用户明说", howToApply: "汇报一次说清", confidence: 0.9 },
		]);

	// 26.1 抽取时带出用户原话引文（quote）：逐字片段，没有首尾省略号。
	const candidates = await new DialogueExtractor(generator).extract({
		messages,
		scope: { type: "global" },
		now: at,
	});
	assert(candidates.length === 1, "抽取出 1 条偏好");
	const quote = candidates[0]?.quote ?? null;
	assert(typeof quote === "string" && quote.includes("不喜欢被追问太多"), "抽取候选应带原话 quote");
	assert(!quote!.startsWith("…") && !quote!.endsWith("…"), "quote 去掉首尾省略号，是逐字片段");

	// 26.2 ingestTurn 透传 sourceRef，落库记录带 quote + sourceRef。
	const store = new InMemoryStore();
	const engine = new MemoryEngine({ store, now: () => at, extractor: new DialogueExtractor(generator) });
	const res = await engine.ingestTurn(messages, { type: "session", id: "s1" }, {
		preferenceScope: { type: "global" },
		sourceRef: "conversation:conv-1#turn:42",
	});
	const pref = res.added.find((record) => record.kind === "preference")!;
	assert(Boolean(pref.quote && pref.quote.includes("不喜欢被追问")), "落库记录带 quote");
	assert(pref.sourceRef === "conversation:conv-1#turn:42", "落库记录带 sourceRef");

	// 26.3 重复提及补全出处、已有出处不被后续覆盖。
	const cstore = new InMemoryStore();
	const consolidator = new BasicConsolidator();
	const baseCandidate = (extra: Partial<MemoryCandidate> = {}): MemoryCandidate => ({
		kind: "preference",
		scope: "global",
		content: "用户偏好：汇报先给结论",
		importance: 0.8,
		veracity: "stated",
		source: "extract:preference",
		...extra,
	});
	const first = consolidator.consolidate([baseCandidate()], cstore, at);
	assert(first.added.length === 1 && (first.added[0]?.quote ?? null) === null, "首次候选没有 quote 不硬造");
	const second = consolidator.consolidate(
		[baseCandidate({ quote: "以后汇报先给结论", sourceRef: "conversation:c#turn:1" })],
		cstore,
		at,
	);
	assert(second.reinforced.length === 1, "同文二次命中走强化");
	const filled = cstore.get(first.added[0]!.id)!;
	assert(filled.quote === "以后汇报先给结论" && filled.sourceRef === "conversation:c#turn:1", "重复提及补全 quote / sourceRef");
	consolidator.consolidate(
		[baseCandidate({ quote: "另一段原话", sourceRef: "conversation:c#turn:2" })],
		cstore,
		at,
	);
	const kept = cstore.get(first.added[0]!.id)!;
	assert(kept.quote === "以后汇报先给结论" && kept.sourceRef === "conversation:c#turn:1", "已有出处不被后续覆盖");

	// 26.4 remember 透传 · supersede 写 supersededAt · restore 清戳 · promote 沿用出处。
	const sstore = new InMemoryStore();
	const sengine = new MemoryEngine({ store: sstore, now: () => at });
	const oldRec = sengine.remember({
		kind: "fact",
		scope: { type: "global" },
		content: "旧说法",
		quote: "我不住北京",
		sourceRef: "conversation:c#turn:1",
	});
	assert(oldRec.quote === "我不住北京" && oldRec.sourceRef === "conversation:c#turn:1", "remember 透传 quote / sourceRef");
	const newRec = sengine.remember({ kind: "fact", scope: { type: "global" }, content: "新说法" });
	const sup = sengine.supersede(oldRec.id, newRec.id);
	assert(sup?.supersededAt === at.toISOString(), "supersede 返回 supersededAt");
	assert(sstore.get(oldRec.id)?.supersededAt === at.toISOString(), "supersededAt 落库");
	sengine.restore(oldRec.id);
	assert((sstore.get(oldRec.id)?.supersededAt ?? null) === null, "restore 清掉 supersededAt");

	const pstore = new InMemoryStore();
	const pengine = new MemoryEngine({ store: pstore, now: () => at });
	const prefRec = pengine.remember({
		kind: "preference",
		scope: { type: "global" },
		content: "以后先给结论再展开",
		quote: "以后都先给结论",
		sourceRef: "conversation:c#turn:9",
		source: "taught",
	});
	const promoted = pengine.promote(prefRec.id, "contract");
	assert(promoted.ok, "taught 偏好可晋升契约");
	if (promoted.ok) {
		assert(promoted.record.quote === "以后都先给结论", "晋升记录沿用 quote");
		assert(promoted.record.sourceRef === "conversation:c#turn:9", "晋升记录沿用 sourceRef");
		assert(pstore.get(prefRec.id)?.supersededAt === at.toISOString(), "晋升时源记录写 supersededAt");
	}

	// 26.5 SQLite 存储往返：新列 put / get / patch / rowToRecord 都通。
	const sqlite = new SqliteMemoryStore(":memory:");
	try {
		sqlite.put({
			...oldRec,
			id: "sqlite-chain",
			supersededBy: null,
			supersededAt: null,
		});
		const got = sqlite.get("sqlite-chain");
		assert(got?.sourceRef === "conversation:c#turn:1" && got?.quote === "我不住北京", "SQLite 往返保留 quote / sourceRef");
		sqlite.patch("sqlite-chain", { supersededAt: at.toISOString(), supersededBy: "next" });
		const patched = sqlite.get("sqlite-chain");
		assert(patched?.supersededAt === at.toISOString() && patched?.supersededBy === "next", "SQLite patch 可写 supersededAt");
	} finally {
		sqlite.close();
	}

	console.log("✓ 记忆出处链：抽取 quote / sourceRef 落库 / 重复补全 / supersede 时间戳与 restore / promote 沿用 / SQLite 往返");
}

// ── 27. 记忆四层派生（2026-12-23）：注入快照 / 每日层 / 画像 / 提升共享 ──
{
	const now = new Date("2026-12-23T10:00:00");
	const store = new InMemoryStore();
	const engine = new MemoryEngine({ store, now: () => now });
	const contract = engine.remember({
		kind: "contract",
		scope: { type: "global" },
		content: "先给结论再展开",
		source: "promoted",
	});
	const pref = engine.remember({
		kind: "preference",
		scope: { type: "global" },
		content: "一次只问一个问题",
	});
	const fact = engine.remember({
		kind: "fact",
		scope: { type: "global" },
		content: "住在呼和浩特",
	});
	const entity = engine.remember({
		kind: "entity",
		scope: { type: "global" },
		content: "豆豆是一只猫",
	});
	const episode = engine.remember({
		kind: "episode",
		scope: { type: "global" },
		content: "今天修好了记忆派生",
	});
	const impression = engine.remember({
		kind: "impression",
		scope: { type: "global" },
		content: JSON.stringify({ subject: "owner", text: "今天心情不错", at: now.toISOString() }),
	});
	const privateRec = engine.remember({
		kind: "preference",
		scope: { type: "partner", id: "p1" },
		content: "不喜欢被追问太多",
		quote: "别一直问",
		sourceRef: "conversation:c1#turn:2",
	});

	const derived = engine.rebuildLayers("global", { userProfile: "我是测试用户", now });
	assert(derived.snapshots.length === 5, "注入快照 5 个 section");
	const memorySnap = derived.snapshots.find((item) => item.section === "memory")!;
	assert(memorySnap.contentMd.includes("## 定下的规矩") && memorySnap.contentMd.includes("先给结论再展开"), "MEMORY.md 含定下的规矩");
	assert(memorySnap.contentMd.includes("## 长期事实") && memorySnap.contentMd.includes("住在呼和浩特"), "MEMORY.md 含长期事实");
	// 2026-12-24：偏好段统一由 alignment 快照承载，MEMORY 快照不再单列偏好（避免重复）。
	assert(!memorySnap.contentMd.includes("## 偏好") && !memorySnap.contentMd.includes("一次只问一个问题"), "MEMORY.md 不再单列偏好");
	assert(memorySnap.contentMd.includes("## 人物关系") && memorySnap.contentMd.includes("豆豆是一只猫"), "MEMORY.md 含人物关系");
	assert(memorySnap.contentMd.includes("## 近期") && memorySnap.contentMd.includes("今天修好了记忆派生"), "MEMORY.md 含近期");
	assert(memorySnap.sourceClaimIds.length >= 4 && memorySnap.hash.length === 16, "快照带来源 id 与 hash");
	const userSnap = derived.snapshots.find((item) => item.section === "user")!;
	assert(userSnap.contentMd.includes("我是测试用户"), "USER.md 用关于我原文");
	const alignSnap = derived.snapshots.find((item) => item.section === "alignment")!;
	assert(alignSnap.contentMd.includes("一次只问一个问题"), "alignment.md 拼沟通与相处偏好");
	const peopleSnap = derived.snapshots.find((item) => item.section === "people")!;
	assert(peopleSnap.contentMd.includes("主人") || peopleSnap.contentMd.includes("豆豆"), "人物索引列出人物");
	assert(engine.listInjectSnapshots("global").length === 5, "快照可从 store 读回");
	const profiles = engine.listProfiles("global");
	assert(profiles.some((item) => item.category === "people" && item.subjectKey === "owner"), "画像 people 从 impression 派生");
	assert(profiles.some((item) => item.category === "people" && item.derivedFrom.includes(entity.id)), "画像带 derivedFrom");

	// 作废源 claim → 画像标 stale；重算后清除 stale。
	engine.supersede(entity.id, null);
	assert(
		engine.listProfiles("global").some((item) => item.derivedFrom.includes(entity.id) && item.status === "stale"),
		"源 claim 作废后画像标 stale",
	);
	engine.rebuildLayers("global", { userProfile: "我是测试用户", now });
	assert(
		!engine.listProfiles("global").some((item) => item.derivedFrom.includes(entity.id)),
		"重算只从 active claim 生成，stale 画像被清掉",
	);

	// 每日层按本地日期分桶，一天一个文件内容。
	const buckets = engine.dailyBuckets("global");
	assert(buckets.length === 1 && buckets[0]!.date === "2026-12-23", "每日层按 createdAt 本地日期分桶");
	const dayClaims = engine.listDailyClaims("global", "2026-12-23");
	assert(dayClaims.length >= 6, "每日层取出当天全部 claim（含已作废）");
	const dailyMd = engine.renderDaily("global", "2026-12-23", now);
	assert(dailyMd.includes("只读派生快照") && dailyMd.includes("今天修好了记忆派生"), "每日层 md 带只读头与正文");

	// 统计。
	const stats = engine.layerStats("global");
	assert(stats.claims.total >= 6 && stats.claims.active >= 5 && stats.claims.superseded >= 1, "统计区分 active / superseded");
	assert(Boolean(stats.lastSnapshotAt) && profiles.length > 0, "统计带派生时间");

	// 提升共享：私有 → global 新 claim，保留原记录；幂等。
	const shared = engine.shareFromPrivate(privateRec.id, { confirmedAt: now });
	assert(shared.ok && !shared.existing && shared.record.scope === "global", "执事私有可提升为共享");
	if (shared.ok) {
		assert(shared.record.source === "shared-promoted" && shared.record.veracity === "stated", "提升后 source/veracity 正确");
		assert(shared.record.promotedFrom === privateRec.id && shared.record.quote === "别一直问", "提升保留原出处与原话");
	}
	assert(engine.getRecord(privateRec.id)?.scope === "partner:p1", "原执事私有记录不删不搬");
	const again = engine.shareFromPrivate(privateRec.id, { confirmedAt: now });
	assert(again.ok && again.existing, "重复提升幂等返回已有共享条");
	assert(!engine.shareFromPrivate(contract.id).ok, "global 记录不能再提升共享");

	// 记忆来源不得是“共享”之外的脏数据：SQLite 两张新表往返。
	const sqlite = new SqliteMemoryStore(":memory:");
	try {
		sqlite.replaceInjectSnapshots("global", derived.snapshots);
		const gotSnaps = sqlite.listInjectSnapshots("global");
		assert(gotSnaps.length === 5 && gotSnaps.find((item) => item.section === "memory")?.sourceClaimIds.length === memorySnap.sourceClaimIds.length, "SQLite 快照往返");
		const prof = { ...profiles[0]!, status: "active" as const };
		sqlite.replaceProfiles("global", [prof]);
		assert(sqlite.listProfiles("global").length === 1, "SQLite 画像往返");
		assert(sqlite.markProfilesStaleByClaims("global", [prof.derivedFrom[0]!]) === 1, "SQLite 标 stale");
		assert(sqlite.listProfiles("global")[0]?.status === "stale", "SQLite stale 落库");
	} finally {
		sqlite.close();
	}

	console.log("✓ 记忆四层派生：注入快照 / USER / alignment / 人物索引 / 画像 stale / 每日分桶 / 统计 / 提升共享 / SQLite 往返");
}

// ── 28. 语义召回 / 稳定类必进 / 强化顺序 / 注入留痕 / 事务（2026-12-24）──
{
	// 28.1 向量零件：余弦 / 字节往返 / 哈希。
	assert(Math.abs(cosineSimilarity([1, 0], [1, 0]) - 1) < 1e-6, "余弦：同向 = 1");
	assert(cosineSimilarity([1, 0], [0, 1]) === 0, "余弦：正交 = 0");
	assert(cosineSimilarity([1, 0], [1, 0, 0]) === 0, "余弦：维度不等回 0（不当相关、不抛错）");
	assert(cosineSimilarity([], [1]) === 0, "余弦：空向量回 0");
	const roundTrip = bytesToVector(vectorToBytes([0.5, -0.25, 1]));
	assert(roundTrip.length === 3 && Math.abs((roundTrip[0] as number) - 0.5) < 1e-6, "向量字节往返");
	assert(bytesToVector(new Uint8Array(3)).length === 0, "坏字节（不是 4 的倍数）回空向量");
	assert(
		embeddingContentHash("同一句", "m1") !== embeddingContentHash("同一句", "m2"),
		"换模型必须换哈希（否则旧向量会被当新的用）",
	);
	assert(
		embeddingContentHash(" a  b ", "m1") === embeddingContentHash("a b", "m1"),
		"规范化只压空白",
	);

	// 28.2 上游客户端：按 10 条一批切分；失败必须抛错（调用方负责 failopen）。
	const batchSizes: number[] = [];
	const okProvider = createOpenAiEmbeddingProvider({
		baseUrl: "https://example.invalid/v1/",
		apiKey: "test-key-not-real",
		model: "fake-embed",
		dimensions: 2,
		fetchImpl: (async (_url: unknown, init?: { body?: unknown }) => {
			const body = JSON.parse(String(init?.body ?? "{}")) as { input: string[] };
			batchSizes.push(body.input.length);
			return new Response(
				JSON.stringify({ data: body.input.map((_, index) => ({ index, embedding: [1, 0] })) }),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			);
		}) as unknown as typeof fetch,
	});
	const batched = await okProvider.embed(Array.from({ length: 23 }, (_, index) => `t${index}`));
	assert(batched.length === 23 && batchSizes.join(",") === "10,10,3", "上游按 10 条一批切分");
	const failProvider = createOpenAiEmbeddingProvider({
		baseUrl: "https://example.invalid/v1",
		apiKey: "test-key-not-real",
		model: "fake-embed",
		fetchImpl: (async () =>
			new Response("boom", { status: 500 })) as unknown as typeof fetch,
	});
	let upstreamThrew = false;
	try {
		await failProvider.embed(["x"]);
	} catch {
		upstreamThrew = true;
	}
	assert(upstreamThrew, "上游失败必须抛错（客户端不吞错，failopen 由调用方做）");

	// 28.3 语义召回调回字面零命中的记录；语义无关的不带进来。
	const VECTORS = new Map<string, number[]>([
		["部署前要先跑探针", [1, 0, 0, 0]],
		["上线之前的检查步骤", [0.98, 0.2, 0, 0]],
		["周末喜欢去海边爬山", [0, 1, 0, 0]],
	]);
	const fakeProvider: EmbeddingProvider = {
		model: "fake-embed-4",
		dimensions: 4,
		async embed(texts: string[]): Promise<number[][]> {
			return texts.map((text) => VECTORS.get(text) ?? [0, 0, 1, 0]);
		},
	};
	const semScope: MemoryScope = { type: "session", id: "sem" };
	const semStore = new InMemoryStore();
	const semEngine = new MemoryEngine({
		store: semStore,
		embedding: { enabled: true, provider: fakeProvider },
	});
	const probe = semEngine.remember({
		kind: "fact",
		scope: semScope,
		content: "部署前要先跑探针",
		importance: 0.5,
	});
	const beach = semEngine.remember({
		kind: "fact",
		scope: semScope,
		content: "周末喜欢去海边爬山",
		importance: 0.5,
	});
	const semQuery = {
		text: "上线之前的检查步骤",
		scopes: ["session:sem"],
		limit: 5,
		requireKeyword: true,
	};
	// 记录侧向量要先回填（写入路径不双写向量，见设计稿 §3.2）。
	const semBackfill = await semEngine.backfillEmbeddings({});
	assert(semBackfill.embedded === 2, "回填给两条记录都补上向量");
	assert(semEngine.recall(semQuery).length === 0, "没准备 query 向量时走纯字面，闸门照旧挡住");
	assert(await semEngine.prepareRecallQuery(semQuery.text), "prepareRecallQuery 应成功");
	const semHits = semEngine.recall(semQuery);
	assert(
		semHits.some((hit) => hit.record.id === probe.id),
		"语义相关应召回字面零命中的记录",
	);
	assert(
		!semHits.some((hit) => hit.record.id === beach.id),
		"语义无关不该被带进来",
	);
	assert((semHits[0]?.semantic ?? 0) > 0.5, "命中带语义余弦（留痕 / 诊断用）");

	// 28.4 failopen：provider 抛错 / 开关关 → 纯字面，不抛给调用方。
	const brokenEngine = new MemoryEngine({
		store: new InMemoryStore(),
		embedding: {
			enabled: true,
			provider: {
				model: "broken",
				dimensions: 4,
				async embed(): Promise<number[][]> {
					throw new Error("上游炸了");
				},
			},
		},
	});
	assert(
		(await brokenEngine.prepareRecallQuery("上线之前的检查步骤")) === false,
		"provider 失败应静默回字面",
	);
	const offEngine = new MemoryEngine({
		store: new InMemoryStore(),
		embedding: { enabled: false, provider: fakeProvider },
	});
	assert((await offEngine.prepareRecallQuery("x")) === false, "开关关 = 不走语义路");

	// 28.5 稳定类常驻（2026-12-24 修订）：召回层**不再**放行稳定类，"常驻"只剩注入层 top-up。
	// 旧版在召回层放行，实测把无关问题各塞回 9 条偏好（bench50 检索层 0.9524 → 0.8571）。
	const stableStore = new InMemoryStore();
	const stableEngine = new MemoryEngine({
		store: stableStore,
		embedding: { enabled: true, provider: fakeProvider },
	});
	const pref = stableEngine.remember({
		kind: "preference",
		scope: semScope,
		content: "回答先给结论再给理由",
		importance: 0.6,
	});
	const noise = stableEngine.remember({
		kind: "fact",
		scope: semScope,
		content: "周末喜欢去海边爬山",
		importance: 0.9,
	});
	const stableHits = stableEngine.recall({
		text: "量子计算",
		scopes: ["session:sem"],
		limit: 1,
		requireKeyword: true,
	});
	assert(
		!stableHits.some((hit) => hit.record.id === pref.id),
		"召回层不再放行稳定类：无关问题的偏好照样被闸门挡下",
	);
	assert(
		!stableHits.some((hit) => hit.record.id === noise.id),
		"普通事实照旧被闸门挡下",
	);
	stableEngine.remember({
		kind: "preference",
		scope: semScope,
		content: "不要用 emoji",
		importance: 0.55,
	});
	const stableBuilt = stableEngine.buildContextDetailed(
		{ text: "量子计算", scopes: ["session:sem"], limit: 1, requireKeyword: true },
		{ stableLimit: 2 },
	);
	assert(
		stableBuilt.records.filter((record) => record.kind === "preference").length === 2,
		"注入层按 stableLimit 从库里补足偏好（常驻只留这一处）",
	);
	// 回滚位：stableAlwaysInject=false（= 装配层传 stableLimit: 0 / env 关）回到 12-20 口径——无关问题注入为空。
	const rollbackEngine = new MemoryEngine({
		store: new InMemoryStore(),
		stableAlwaysInject: false,
	});
	const rollbackPref = rollbackEngine.remember({
		kind: "preference",
		scope: semScope,
		content: "回答先给结论再给理由",
		importance: 0.6,
	});
	const rollbackBuilt = rollbackEngine.buildContextDetailed({
		text: "量子计算",
		scopes: ["session:sem"],
		limit: 5,
		requireKeyword: true,
	});
	assert(
		rollbackBuilt.records.filter((record) => record.kind === "preference").length === 0,
		"stableAlwaysInject=false 时不做注入层补足（回滚位）",
	);
	assert(Boolean(rollbackPref.id), "回滚用例记录已写入");

	// 28.6 强化顺序：召回 → 去重 → 只对真正注入的写回。
	const orderStore = new InMemoryStore();
	const orderEngine = new MemoryEngine({ store: orderStore });
	const dupA = orderEngine.remember({
		kind: "fact",
		scope: semScope,
		content: "豆豆是只三岁的橘猫",
		importance: 0.9,
	});
	const dupB = orderEngine.remember({
		kind: "fact",
		scope: semScope,
		content: "豆豆是只三岁的橘猫！",
		importance: 0.8,
	});
	const orderBuilt = orderEngine.buildContextDetailed(
		{ text: "豆豆 猫", scopes: ["session:sem"], limit: 5 },
		{ dedupe: true },
	);
	assert(orderBuilt.records.length === 1, "去重后只注入一条");
	assert(
		orderStore.get(dupA.id)?.recallCount === 1 && orderStore.get(dupB.id)?.recallCount === 0,
		"只强化真正注入的那条（被去重掉的不再被强化）",
	);
	orderEngine.recall({ text: "豆豆 猫", scopes: ["session:sem"], limit: 5 });
	assert(
		orderStore.get(dupB.id)?.recallCount === 1,
		"recall 工具路径仍是「命中即写回」旧语义（touch 缺省 true）",
	);

	// 28.7 注入留痕：不存原话、可回放。
	const traces = orderEngine.listInjectTraces();
	assert(traces.length === 1, "注入留痕已落库（每轮一行）");
	const trace = traces[0]!;
	assert(
		trace.queryHash.length === 64 && trace.queryChars === "豆豆 猫".length,
		"留痕只存 query 哈希与字数，不存原话",
	);
	assert(trace.entries.length === 1 && trace.entries[0]?.id === dupA.id, "留痕记的是真正注入的条目");
	const replay = orderEngine.replayInjectTrace(trace.id);
	assert(
		replay && replay.records.length === 1 && replay.missing.length === 0,
		"留痕可回放",
	);
	orderStore.patch(dupA.id, { archivedAt: new Date().toISOString() });
	const replayAfter = orderEngine.replayInjectTrace(trace.id);
	assert(replayAfter && replayAfter.missing.length === 1, "回放时已下线条目进 missing");

	// 28.8 事务：失败整体回滚；嵌套用 SAVEPOINT。
	const txStore = new SqliteMemoryStore(":memory:");
	try {
		const base = orderStore.get(dupB.id)!;
		let outerFailed = false;
		try {
			txStore.transaction(() => {
				txStore.put({ ...base, id: "tx-1" });
				txStore.put({ ...base, id: "tx-2" });
				throw new Error("boom");
			});
		} catch {
			outerFailed = true;
		}
		assert(
			outerFailed && !txStore.get("tx-1") && !txStore.get("tx-2"),
			"事务失败整体回滚",
		);
		txStore.transaction(() => {
			txStore.put({ ...base, id: "tx-3" });
		});
		assert(Boolean(txStore.get("tx-3")), "事务提交");
		let innerFailed = false;
		txStore.transaction(() => {
			txStore.put({ ...base, id: "tx-outer" });
			try {
				txStore.transaction(() => {
					txStore.put({ ...base, id: "tx-inner" });
					throw new Error("inner");
				});
			} catch {
				innerFailed = true;
			}
		});
		assert(
			innerFailed && Boolean(txStore.get("tx-outer")) && !txStore.get("tx-inner"),
			"嵌套事务：内层回滚不影响外层",
		);
	} finally {
		txStore.close();
	}

	// 28.9 向量随正文作废 + 回填。
	const vecStore = new InMemoryStore();
	const vecEngine = new MemoryEngine({
		store: vecStore,
		embedding: { enabled: true, provider: fakeProvider },
	});
	const vecRecord = vecEngine.remember({
		kind: "fact",
		scope: semScope,
		content: "部署前要先跑探针",
		importance: 0.5,
	});
	const backfill = await vecEngine.backfillEmbeddings({});
	assert(backfill.embedded === 1 && backfill.failed === 0, "回填给缺向量的记录补上");
	assert(vecStore.countEmbeddings("fake-embed-4") === 1, "向量落库");
	vecStore.patch(vecRecord.id, { content: "部署前要先跑探针（新口径）" });
	assert(vecStore.countEmbeddings() === 0, "正文改了旧向量作废");
	const backfillAgain = await vecEngine.backfillEmbeddings({});
	assert(backfillAgain.embedded === 1, "改完正文能重算");

	console.log(
		"✓ 语义召回：向量零件 / 上游分批 / 语义命中 / failopen / 稳定类常驻（注入层）/ 去重后写回 / 注入留痕 / 事务 / 回填",
	);
}

console.log("✓ 记忆框架自测通过");
