/**
 * 压缩摘要硬约束账本 P2 单测（P2a 2026-12-05，P2b 同日补注入 / 补建）。
 *
 * 覆盖方案 §「验证」P2：抽取（端口 / 路径 / 禁止 / 偏好 / 其它、`(none)` 跳过、段边界、
 * Critical Context 只收命中行、稳定 key、≤120 字）、账本（同键同值不新增、同键不同值
 * supersede、倒序查询、12 条上限、跨会话隔离、删会话连账本一起清、`archiveEntry` 的
 * ledger 开关）、P2b 尾部注入文本（整行截断 / 400 字 / 8 条 / 空账本不注）、provider
 * （开关 / 未注入 / 非数字会话 / 空账本）与旧归档补建 `rebuildConstraints`。
 *
 * HTTP 尾部注入探针在 `scripts/compaction-archive-probe.ts`，本文件不起服务。
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { Conversation, EntryRecord } from "@earendil-works/pi-durable";
import { CompactionArchiveStore } from "./compaction-archive.ts";
import {
	CONSTRAINT_LEDGER_HEADER,
	MAX_ACTIVE_CONSTRAINTS,
	MAX_CONSTRAINT_VALUE_CHARS,
	MAX_LEDGER_INJECTION_CHARS,
	MAX_LEDGER_INJECTION_ITEMS,
	extractConstraints,
	formatConstraintLedger,
} from "./constraint-ledger.ts";
import { CONSTRAINT_LEDGER_INJECTION_ID, constraintLedgerProvider } from "./agent/constraint-ledger-provider.ts";
import {
	getCompactionArchiveStore,
	setCompactionArchiveStore,
} from "./agent/compaction-archive-registry.ts";

const CTX = {} as never;

const SUMMARY_PREFIX =
	"The conversation history before this point was compacted into the following summary:\n\n<summary>\n";
const SUMMARY_SUFFIX = "\n</summary>";

function tempStore(): { dir: string; store: CompactionArchiveStore; cleanup: () => void } {
	const dir = mkdtempSync(join(tmpdir(), "constraint-ledger-"));
	const store = new CompactionArchiveStore(join(dir, "archive.sqlite"));
	return {
		dir,
		store,
		cleanup: () => {
			store.close();
			try {
				rmSync(dir, { recursive: true, force: true });
			} catch {
				/* Windows 上偶发文件占用：留临时目录给系统清理 */
			}
		},
	};
}

function compactionEntry(
	options: { id: number; conversationId: number; summary: string; head?: number; timestamp?: number },
): EntryRecord {
	return {
		id: options.id,
		conversationId: options.conversationId,
		kind: "pi.compaction",
		model: [
			{
				role: "user",
				content: [{ type: "text", text: `${SUMMARY_PREFIX}${options.summary}${SUMMARY_SUFFIX}` }],
				timestamp: options.timestamp ?? 1_760_000_000_000,
			},
		],
		data: { reason: "threshold" },
		head: options.head,
	} as unknown as EntryRecord;
}

/** 回填只用到 `{ id, entries }`；分页口径与 compaction-archive.test.ts 一致。 */
function fakeConversation(
	id: number,
	entries: readonly EntryRecord[],
): Pick<Conversation, "id" | "entries"> {
	const rows = [...entries].sort((left, right) => left.id - right.id);
	return {
		id,
		entries: async (
			query: { minEntryId?: number },
			limit: number,
			cursor?: { afterId?: number },
		) => {
			const filtered = rows.filter((entry) => entry.id >= (query.minEntryId ?? 0));
			let start = 0;
			if (cursor?.afterId !== undefined) {
				const index = filtered.findIndex((entry) => entry.id > Number(cursor.afterId));
				start = index === -1 ? filtered.length : index;
			}
			const items = filtered.slice(start, start + limit);
			const next =
				start + limit < filtered.length && items.length > 0
					? { afterId: Number(items.at(-1)?.id) }
					: undefined;
			return { items, next };
		},
	} as unknown as Pick<Conversation, "id" | "entries">;
}

/* ────────────────────────────────────────────────────────────────────────────
 * 抽取
 * ──────────────────────────────────────────────────────────────────────────── */

test("抽取：端口 / 路径 / 禁止 / 偏好 / 其它各自归键，value 保留原句或归一形态", () => {
	const summary = [
		"## Constraints & Preferences",
		"- 端口固定 8120",
		"- 文件路径 D:\\Projects\\lifediary-harness\\ts\\apps\\server\\src\\compaction-settings.ts",
		"- 部署配置在 /etc/nginx/nginx.conf",
		"- 禁止 Redis",
		"- 汇报用中文",
		"- 报告用 PDF 格式",
		"- 普通一句说明",
		"- (none)",
		"- 无",
		"",
		"## Progress",
		"- 不要改这里",
	].join("\n");
	const candidates = extractConstraints(summary);
	assert.equal(candidates.length, 7, "Progress 段不抽；(none) 与纯「无」被跳过");
	assert.equal(candidates[0]?.key, "port");
	assert.equal(candidates[1]?.key, "path:compaction-settings");
	assert.equal(candidates[2]?.key, "path:nginx");
	assert.match(candidates[3]?.key ?? "", /^forbid:[0-9a-f]{8}$/);
	assert.match(candidates[4]?.key ?? "", /^pref:[0-9a-f]{8}$/);
	assert.match(candidates[5]?.key ?? "", /^pref:[0-9a-f]{8}$/);
	assert.match(candidates[6]?.key ?? "", /^clause:[0-9a-f]{8}$/);
	assert.notEqual(candidates[4]?.key, candidates[5]?.key, "两个偏好各自一句，key 不同");
	assert.equal(candidates[0]?.value, "端口 8120", "端口 value 归一为 `端口 <n>`");
	assert.equal(
		candidates[1]?.value,
		"D:\\Projects\\lifediary-harness\\ts\\apps\\server\\src\\compaction-settings.ts",
		"路径 value 保留原路径",
	);
	assert.equal(candidates[2]?.value, "/etc/nginx/nginx.conf");
	assert.equal(candidates[3]?.value, "禁止 Redis");
	assert.equal(candidates[4]?.value, "汇报用中文");
	assert.equal(candidates[5]?.value, "报告用 PDF 格式");
	assert.equal(candidates[6]?.value, "普通一句说明");
});

test("抽取：Critical Context 只收命中端口 / 路径 / 禁止词的行，参考数据不进账本", () => {
	const summary = [
		"## Constraints & Preferences",
		"- 禁止 Redis",
		"",
		"## Critical Context",
		"- 参考数据：只是普通参考",
		"- 端口 9000",
		"- 部署在 /usr/local/share/app",
		"- 不要动 .env",
		"- ### 子标题不是 bullet",
		"",
		"## Next Steps",
		"- 端口 9999 不该被抽到",
	].join("\n");
	const candidates = extractConstraints(summary);
	assert.deepEqual(
		candidates.map((candidate) => candidate.value),
		["禁止 Redis", "端口 9000", "/usr/local/share/app", "不要动 .env"],
		"Constraints 全收；Critical Context 只收命中行；下一个二级段截断",
	);
	assert.equal(candidates[1]?.key, "port");
	assert.equal(candidates[2]?.key, "path:app");
});

test("抽取：同句归一化后 key 稳定，不同句不同 key；同段同 key 只留第一条", () => {
	const first = extractConstraints("## Constraints & Preferences\n- 不要用 Redis");
	const second = extractConstraints("## Constraints & Preferences\n-   不要用   Redis   ");
	assert.deepEqual(first, second, "空白差异不影响 value / key");
	assert.equal(first.length, 1);
	assert.match(first[0]?.key ?? "", /^forbid:[0-9a-f]{8}$/);

	const other = extractConstraints("## Constraints & Preferences\n- 不要用 Memcached");
	assert.notEqual(other[0]?.key, first[0]?.key, "不同句子不同 key");

	const duplicated = extractConstraints(
		"## Constraints & Preferences\n- 用中文汇报\n- 用中文汇报",
	);
	assert.equal(duplicated.length, 1, "同一次抽取同 key 只留第一条");
});

test("抽取：单条 ≤120 字（按码点截断），英文 port 也归一", () => {
	const long = extractConstraints(`## Constraints & Preferences\n- ${"长".repeat(200)}`);
	assert.equal([...(long[0]?.value ?? "")].length, MAX_CONSTRAINT_VALUE_CHARS);

	const english = extractConstraints("## Constraints & Preferences\n- the server port 3000 must stay");
	assert.equal(english[0]?.key, "port");
	assert.equal(english[0]?.value, "端口 3000");
});

test("抽取：没有 Constraints 段 / 空摘要返回空数组", () => {
	assert.deepEqual(extractConstraints(""), []);
	assert.deepEqual(extractConstraints("## Goal\n- 端口 8120 只在 Goal 段"), []);
	assert.deepEqual(extractConstraints("## Constraints & Preferences\n\n## Progress\n- x"), []);
});

/* ────────────────────────────────────────────────────────────────────────────
 * 账本存储
 * ──────────────────────────────────────────────────────────────────────────── */

test("账本：同 key 同值不新增、不刷新 updated_at；同 key 不同值 supersede 旧行", () => {
	const { dir, store, cleanup } = tempStore();
	try {
		const first = store.recordConstraints(
			1,
			[{ key: "port", value: "端口 8120" }],
			{ entryId: 10, seq: 1, at: 1_000 },
		);
		assert.equal(first, 1);
		assert.equal(store.countConstraints(1), 1);
		const rows = store.activeConstraints(1);
		assert.equal(rows[0]?.value, "端口 8120");
		assert.equal(rows[0]?.sourceEntryId, 10);
		assert.equal(rows[0]?.sourceSeq, 1);
		assert.equal(rows[0]?.updatedAt, 1_000);
		assert.equal(rows[0]?.supersededAt, null);

		const same = store.recordConstraints(
			1,
			[{ key: "port", value: "端口 8120" }],
			{ entryId: 20, seq: 2, at: 2_000 },
		);
		assert.equal(same, 0, "同值不新增");
		assert.equal(store.countConstraints(1), 1);
		assert.equal(store.activeConstraints(1)[0]?.updatedAt, 1_000, "同值不刷新时间");

		const changed = store.recordConstraints(
			1,
			[{ key: "port", value: "端口 9000" }],
			{ entryId: 30, seq: 3, at: 3_000 },
		);
		assert.equal(changed, 1, "新值插一行");
		assert.equal(store.countConstraints(1), 1, "同 key 只剩一条 active");
		const active = store.activeConstraints(1);
		assert.equal(active[0]?.value, "端口 9000");
		assert.equal(active[0]?.updatedAt, 3_000);

		const side = new DatabaseSync(join(dir, "archive.sqlite"));
		const all = side
			.prepare("SELECT value, superseded_at FROM constraint_ledger WHERE conversation_id = 1 ORDER BY id ASC")
			.all() as Array<{ value: string; superseded_at: number | null }>;
		side.close();
		assert.equal(all.length, 2, "旧行保留、不物理删");
		assert.equal(all[0]?.value, "端口 8120");
		assert.equal(all[0]?.superseded_at, 3_000, "旧行按新值的更新时间置位");
		assert.equal(all[1]?.superseded_at, null);
	} finally {
		cleanup();
	}
});

test("账本：active 按 updated_at 倒序、跨会话隔离", () => {
	const { store, cleanup } = tempStore();
	try {
		store.recordConstraints(1, [{ key: "clause:a", value: "甲" }], { entryId: 1, seq: 1, at: 1_000 });
		store.recordConstraints(1, [{ key: "clause:b", value: "丙" }], { entryId: 3, seq: 3, at: 3_000 });
		store.recordConstraints(1, [{ key: "clause:c", value: "乙" }], { entryId: 2, seq: 2, at: 2_000 });
		assert.deepEqual(
			store.activeConstraints(1).map((row) => row.value),
			["丙", "乙", "甲"],
		);
		assert.equal(store.activeConstraints(1, 2).length, 2, "limit 生效");

		store.recordConstraints(2, [{ key: "clause:a", value: "另一个会话" }], {
			entryId: 9,
			seq: 1,
			at: 5_000,
		});
		assert.deepEqual(store.activeConstraints(2).map((row) => row.value), ["另一个会话"]);
		assert.equal(store.activeConstraints(1).length, 3, "会话 2 不挤占会话 1");
	} finally {
		cleanup();
	}
});

test(`账本：单会话 active 最多 ${MAX_ACTIVE_CONSTRAINTS} 条，超出淘汰最旧`, () => {
	const { store, cleanup } = tempStore();
	try {
		const candidates = Array.from({ length: MAX_ACTIVE_CONSTRAINTS + 2 }, (_, index) => ({
			key: `clause:k${index + 1}`,
			value: `约束 ${index + 1}`,
		}));
		const changed = store.recordConstraints(1, candidates, { entryId: 1, seq: 1, at: 1_000 });
		assert.equal(changed, MAX_ACTIVE_CONSTRAINTS + 2, "插入计数不含淘汰");
		assert.equal(store.countConstraints(1), MAX_ACTIVE_CONSTRAINTS);

		const active = store.activeConstraints(1, MAX_ACTIVE_CONSTRAINTS + 5);
		assert.equal(active.length, MAX_ACTIVE_CONSTRAINTS);
		assert.deepEqual(
			active.map((row) => row.value),
			Array.from({ length: MAX_ACTIVE_CONSTRAINTS }, (_, index) => `约束 ${MAX_ACTIVE_CONSTRAINTS + 2 - index}`),
			"保留最后 12 条，最近的排最前",
		);
	} finally {
		cleanup();
	}
});

test("账本：删会话连账本一起清，别的会话不受牵连", () => {
	const { dir, store, cleanup } = tempStore();
	try {
		store.archiveEntry(compactionEntry({ id: 1, conversationId: 1, summary: "会话一" }));
		store.archiveEntry(compactionEntry({ id: 2, conversationId: 2, summary: "会话二" }));
		store.recordConstraints(1, [{ key: "port", value: "端口 8120" }], {
			entryId: 1,
			seq: 1,
			at: 1_000,
		});
		store.recordConstraints(1, [{ key: "forbid:x", value: "禁止 Redis" }], {
			entryId: 2,
			seq: 2,
			at: 2_000,
		});
		store.recordConstraints(2, [{ key: "port", value: "端口 9000" }], {
			entryId: 2,
			seq: 1,
			at: 2_000,
		});
		// 制造一条 superseded 行，确认物理删除而不是只清 active。
		store.recordConstraints(1, [{ key: "port", value: "端口 9001" }], {
			entryId: 3,
			seq: 3,
			at: 3_000,
		});

		const deleted = store.deleteByConversationIds([1]);
		assert.equal(deleted, 1);
		assert.equal(store.countConstraints(1), 0);
		assert.equal(store.countConstraints(2), 1, "别的会话账本保留");

		const side = new DatabaseSync(join(dir, "archive.sqlite"));
		const remaining = side
			.prepare("SELECT COUNT(*) AS n FROM constraint_ledger WHERE conversation_id = 1")
			.get() as { n: number };
		side.close();
		assert.equal(Number(remaining.n), 0, "superseded 行也一起删");
	} finally {
		cleanup();
	}
});

/* ────────────────────────────────────────────────────────────────────────────
 * archiveEntry 接线
 * ──────────────────────────────────────────────────────────────────────────── */

const LEDGER_SUMMARY = [
	"## Goal",
	"守约束账本。",
	"",
	"## Constraints & Preferences",
	"- 端口固定 8120",
	"- 禁止 Redis",
].join("\n");

test("archiveEntry：ledger:true 写入、ledger:false 不写、默认写；普通摘要不写", () => {
	const { store, cleanup } = tempStore();
	try {
		store.archiveEntry(
			compactionEntry({ id: 1, conversationId: 1, summary: LEDGER_SUMMARY }),
			{ ledger: false },
		);
		assert.equal(store.countConstraints(1), 0, "显式 false 只归档摘要");
		assert.equal(store.countOf(1), 1);

		store.archiveEntry(
			compactionEntry({ id: 2, conversationId: 2, summary: LEDGER_SUMMARY }),
			{ ledger: true },
		);
		assert.equal(store.countConstraints(2), 2, "显式 true 抽两条");
		const rows = store.activeConstraints(2);
		assert.deepEqual(rows.map((row) => row.value).sort(), ["端口 8120", "禁止 Redis"].sort());
		assert.ok(rows.every((row) => row.sourceEntryId === 2));
		assert.equal(rows[0]?.sourceSeq, 1);

		// 默认（不传 ledger）= 写，与生产默认一致。
		store.archiveEntry(compactionEntry({ id: 3, conversationId: 3, summary: LEDGER_SUMMARY }));
		assert.equal(store.countConstraints(3), 2);

		store.archiveEntry(
			compactionEntry({ id: 4, conversationId: 4, summary: "没有约束段的普通摘要" }),
		);
		assert.equal(store.countConstraints(4), 0);
	} finally {
		cleanup();
	}
});

test("archiveEntry：同一约束再次压缩不重复记账（同 key 同值）", () => {
	const { store, cleanup } = tempStore();
	try {
		store.archiveEntry(compactionEntry({ id: 5, conversationId: 1, summary: LEDGER_SUMMARY, head: 4 }));
		store.archiveEntry(compactionEntry({ id: 10, conversationId: 1, summary: LEDGER_SUMMARY, head: 9 }));
		assert.equal(store.countOf(1), 2);
		assert.equal(store.countConstraints(1), 2, "账本不因压缩次数增长");
	} finally {
		cleanup();
	}
});

test("回填：ledger 选项透传；false 只归档、true 写账本", async () => {
	const { store, cleanup } = tempStore();
	try {
		const entries = [
			compactionEntry({ id: 1, conversationId: 1, summary: LEDGER_SUMMARY, head: 0 }),
		];
		const conversation = fakeConversation(1, entries);
		const withoutLedger = await store.backfillConversation(conversation, CTX, { ledger: false });
		assert.equal(withoutLedger.archived, 1);
		assert.equal(store.countConstraints(1), 0);

		const other = fakeConversation(2, [
			compactionEntry({ id: 1, conversationId: 2, summary: LEDGER_SUMMARY, head: 0 }),
		]);
		const withLedger = await store.backfillConversation(other, CTX, { ledger: true });
		assert.equal(withLedger.archived, 1);
		assert.equal(store.countConstraints(2), 2);
	} finally {
		cleanup();
	}
});

/* ────────────────────────────────────────────────────────────────────────────
 * 注入文本（P2b）
 * ──────────────────────────────────────────────────────────────────────────── */

function charCount(text: string): number {
	return [...text].length;
}

test("注入文本：抬头 + 每行 value（第 N 次压缩前），来源序号缺失不带括注", () => {
	const text = formatConstraintLedger([
		{ value: "端口 8120", sourceSeq: 3 },
		{ value: "禁止 Redis", sourceSeq: 2 },
		{ value: "禁止提交", sourceSeq: null },
	]);
	assert.equal(
		text,
		[
			CONSTRAINT_LEDGER_HEADER,
			"- 端口 8120（第 3 次压缩前）",
			"- 禁止 Redis（第 2 次压缩前）",
			"- 禁止提交",
		].join("\n"),
	);
});

test("注入文本：空账本 / 全空值返回 undefined（不注空块）", () => {
	assert.equal(formatConstraintLedger([]), undefined);
	assert.equal(formatConstraintLedger([{ value: "", sourceSeq: 1 }]), undefined);
	assert.equal(formatConstraintLedger([{ value: "   ", sourceSeq: 1 }]), undefined);
});

test(`注入文本：总长 ≤${MAX_LEDGER_INJECTION_CHARS} 字，按整行截断不截半行`, () => {
	const values = Array.from({ length: 8 }, (_, index) => `约束${index + 1}${"长".repeat(120)}`);
	const text = formatConstraintLedger(
		values.map((value, index) => ({ value, sourceSeq: index + 1 })),
	);
	assert.ok(text, "有可放下的行");
	assert.ok(charCount(text!) <= MAX_LEDGER_INJECTION_CHARS, `总长 ${charCount(text!)} 超上限`);
	const lines = text!.split("\n");
	assert.ok(lines.length >= 2, "抬头 + 至少一行");
	// 每一行都是完整的 `- value（第 N 次压缩前）`，没有半行。
	for (const line of lines.slice(1)) {
		assert.match(line, /^- .+（第 \d+ 次压缩前）$/, `半行：${line.slice(0, 40)}…`);
	}
});

test(`注入文本：最多 ${MAX_LEDGER_INJECTION_ITEMS} 条，超出的不带`, () => {
	const rows = Array.from({ length: MAX_LEDGER_INJECTION_ITEMS + 4 }, (_, index) => ({
		value: `约束 ${index + 1}`,
		sourceSeq: index + 1,
	}));
	const text = formatConstraintLedger(rows);
	assert.ok(text);
	assert.equal(text!.split("\n").length, 1 + MAX_LEDGER_INJECTION_ITEMS);
	assert.equal(text!.includes("约束 9"), false, "第 9 条起不带");
});

test("注入文本：给定 maxChars 时第一行刚好放下、第二行整行丢弃", () => {
	const firstLine = "- 端口 8120（第 3 次压缩前）";
	const maxChars = charCount(CONSTRAINT_LEDGER_HEADER) + 1 + charCount(firstLine);
	const text = formatConstraintLedger(
		[
			{ value: "端口 8120", sourceSeq: 3 },
			{ value: "禁止 Redis", sourceSeq: 2 },
		],
		{ maxChars },
	);
	assert.equal(text, [CONSTRAINT_LEDGER_HEADER, firstLine].join("\n"));
	assert.equal(charCount(text!), maxChars, "没有超出，也没有截断第一行");
});

/* ────────────────────────────────────────────────────────────────────────────
 * provider（P2b）
 * ──────────────────────────────────────────────────────────────────────────── */

test("注入 provider：开关注入判定（未注入 / 空账本 / 非数字会话 / 开关关都不注）", () => {
	const { dir, store, cleanup } = tempStore();
	const saved = {
		flags: process.env.AGENT_FLAGS_PATH,
		ledger: process.env.CONSTRAINT_LEDGER_ENABLED,
		archive: process.env.COMPACTION_ARCHIVE_ENABLED,
	};
	const restore = (key: string, value: string | undefined): void => {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	};
	try {
		// 隔离开发机真实 .data：插件覆盖文件指向临时空路径，值只从下面显式 env 来。
		process.env.AGENT_FLAGS_PATH = join(dir, "flags.json");
		process.env.CONSTRAINT_LEDGER_ENABLED = "true";
		process.env.COMPACTION_ARCHIVE_ENABLED = "true";

		assert.equal(getCompactionArchiveStore(), null, "测试起点没有注入 store");
		assert.equal(constraintLedgerProvider({ conversationId: 1 }), undefined, "没 store 不注");

		setCompactionArchiveStore(store);
		assert.equal(constraintLedgerProvider({ conversationId: 1 }), undefined, "空账本不注");

		store.recordConstraints(1, [{ key: "port", value: "端口 8120" }], {
			entryId: 7,
			seq: 3,
			at: 1_000,
		});
		const item = constraintLedgerProvider({ conversationId: 1 });
		assert.ok(item && !Array.isArray(item), "有账本要注");
		if (item && !Array.isArray(item)) {
			assert.equal(item.id, CONSTRAINT_LEDGER_INJECTION_ID);
			assert.equal(item.channel, "message");
			assert.equal(item.scope, "turn");
			assert.equal(item.order, 106);
			assert.equal(item.text, [CONSTRAINT_LEDGER_HEADER, "- 端口 8120（第 3 次压缩前）"].join("\n"));
		}

		assert.equal(constraintLedgerProvider({ conversationId: 2 }), undefined, "别的会话不注");
		assert.equal(constraintLedgerProvider({ conversationId: "abc" }), undefined, "非数字会话不注");

		process.env.CONSTRAINT_LEDGER_ENABLED = "false";
		assert.equal(constraintLedgerProvider({ conversationId: 1 }), undefined, "开关关不注");
	} finally {
		setCompactionArchiveStore(null);
		restore("AGENT_FLAGS_PATH", saved.flags);
		restore("CONSTRAINT_LEDGER_ENABLED", saved.ledger);
		restore("COMPACTION_ARCHIVE_ENABLED", saved.archive);
		cleanup();
	}
});

/* ────────────────────────────────────────────────────────────────────────────
 * 旧归档补建（P2b）
 * ──────────────────────────────────────────────────────────────────────────── */

test("补建：旧归档（当时没写账本）按 entry_id 顺序抽，同键新值 supersede、同值跳过", () => {
	const { store, cleanup } = tempStore();
	try {
		const older = [
			"## Constraints & Preferences",
			"- 端口固定 8120",
			"- 禁止 Redis",
		].join("\n");
		const newer = [
			"## Constraints & Preferences",
			"- 端口固定 9000",
			"- 禁止 Redis",
		].join("\n");
		store.archiveEntry(
			compactionEntry({ id: 10, conversationId: 1, summary: older, timestamp: 1_000 }),
			{ ledger: false },
		);
		store.archiveEntry(
			compactionEntry({ id: 20, conversationId: 1, summary: newer, timestamp: 2_000 }),
			{ ledger: false },
		);
		assert.equal(store.countConstraints(1), 0, "当时开关关着 = 账本为空");

		const added = store.rebuildConstraints(1);
		assert.equal(added, 3, "先插两条，端口换值再插一条（禁止 Redis 同值跳过）");
		const rows = store.activeConstraints(1);
		assert.equal(rows.length, 2);
		const port = rows.find((row) => row.key === "port");
		assert.equal(port?.value, "端口 9000", "最终 active 是最新一次压缩的值");
		assert.equal(port?.sourceEntryId, 20);
		assert.equal(port?.sourceSeq, 2, "来源序号取归档行自己的 seq");
		assert.equal(port?.updatedAt, 2_000, "时间取归档行的 created_at");
		assert.equal(
			rows.find((row) => row.key.startsWith("forbid:"))?.value,
			"禁止 Redis",
			"同值不重复记账、保留首条来源",
		);

		// 生产调用方只在账本为空时补建（count === 0）；重复调用会把历史再放一遍，
		// 中间会短暂 supersede+回插，但最终 active 仍是历史最后的值。
		store.rebuildConstraints(1);
		assert.equal(store.countConstraints(1), 2, "再补一次 active 仍是两条（不重复堆行）");
		assert.equal(
			store.activeConstraints(1).find((row) => row.key === "port")?.value,
			"端口 9000",
			"再补一次最终值不变",
		);
	} finally {
		cleanup();
	}
});

test("补建：只补指定会话、没归档的会话返回 0", () => {
	const { dir, store, cleanup } = tempStore();
	try {
		store.archiveEntry(
			compactionEntry({ id: 1, conversationId: 1, summary: LEDGER_SUMMARY, timestamp: 1_000 }),
		);
		store.archiveEntry(
			compactionEntry({ id: 2, conversationId: 2, summary: LEDGER_SUMMARY, timestamp: 2_000 }),
		);
		assert.equal(store.countConstraints(2), 2, "archiveEntry 默认写账本：会话 2 已有");
		assert.equal(store.countConstraints(1), 2);

		// 手工清空会话 1 的账本，模拟"P2a 之前的旧归档"。
		const side = new DatabaseSync(join(dir, "archive.sqlite"));
		side.prepare("DELETE FROM constraint_ledger WHERE conversation_id = 1").run();
		side.close();
		assert.equal(store.countConstraints(1), 0);
		assert.equal(store.rebuildConstraints(1), 2, "按归档补回两条");
		assert.equal(store.countConstraints(1), 2);
		assert.equal(store.countConstraints(2), 2, "会话 2 不动");
		assert.equal(store.rebuildConstraints(999), 0, "没有归档的会话返回 0");
	} finally {
		cleanup();
	}
});
