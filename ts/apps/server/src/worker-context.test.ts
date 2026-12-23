/**
 * 派活工人注入九段（persona 之外 8 段）存储 / 端点单测（2026-12-17）。
 *
 * 临时目录 + env 显式传路径，不碰真实 .data / .env / 活服务。
 * 钉住：路径缺省与覆盖 / GET 形状与段序 / PUT 往返与清除删文件 / 未知 key 与变量 400 /
 * 16KB 上限 / 坏 JSON 回默认 / 两档隔离 / 编辑开关关闭 / HTTP 路由与非法 runtime。
 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { Hono } from "hono";
import {
	WORKER_CONTEXT_LIMIT,
	mountWorkerContextRoutes,
	readWorkerContextDisabled,
	readWorkerContextOverrides,
	workerContextEditEnabled,
	workerContextPath,
	workerContextPayload,
} from "./worker-context.ts";
import { EDITABLE_TASK_PROFILE_SECTION_KEYS } from "./pool/task-profile-templates.ts";

const root = mkdtempSync(join(tmpdir(), "lifediary-worker-context-"));
const POOL_FILE = join(root, "worker-context.json");
const HOST_FILE = join(root, "worker-context-host.json");
const env = { WORKER_CONTEXT_PATH: POOL_FILE, WORKER_CONTEXT_HOST_PATH: HOST_FILE };

function freshApp(targetEnv: NodeJS.ProcessEnv = env): Hono {
	const app = new Hono();
	mountWorkerContextRoutes(app, targetEnv);
	return app;
}

function clearFiles(): void {
	rmSync(POOL_FILE, { force: true });
	rmSync(HOST_FILE, { force: true });
}

after(() => {
	try {
		rmSync(root, { recursive: true, force: true });
	} catch {
		/* 临时目录留系统清理 */
	}
});

test("路径：env 覆盖 / 缺省落点", () => {
	assert.equal(workerContextPath(env), POOL_FILE);
	assert.equal(workerContextPath(env, "host"), HOST_FILE);
	assert.equal(workerContextPath({}), ".data/worker-context.json");
	assert.equal(workerContextPath({}, "host"), ".data/worker-context-host.json");
});

test("GET 形状：9 段固定顺序、标签、占位符；缺文件 = 全默认", () => {
	clearFiles();
	const payload = workerContextPayload(env);
	assert.equal(payload.ok, true);
	assert.equal(payload.runtime, "pool");
	assert.equal(payload.editable, true);
	assert.equal(payload.limit, WORKER_CONTEXT_LIMIT);
	assert.equal(WORKER_CONTEXT_LIMIT, 16384);
	assert.deepEqual(
		payload.sections.map((section) => section.key),
		[
			"worker_rules",
			"injection_guard",
			"verification_iron_law",
			"task",
			"project_memory",
			"upstream",
			"project_agents",
			"delivery_contract",
			"boundary",
		],
	);
	assert.deepEqual(
		payload.sections.map((section) => section.label),
		["工人纪律", "注入防线", "验证铁律", "任务 / 完成标准", "项目记忆", "前置任务结果", "项目约定（AGENTS.md）", "交付契约", "工作边界"],
	);
	assert.deepEqual(payload.sections.map((section) => section.placeholders), [
		["reply_hint"],
		[],
		[],
		["task", "done_when"],
		["project_memory"],
		["upstream"],
		["agents_md"],
		[],
		["task_dir", "work_dir", "roots_block", "roots_write_note", "writes"],
	]);
	for (const section of payload.sections) {
		assert.equal(section.text, section.defaultText, `${section.key} 默认 text 应等于 defaultText`);
		assert.equal(section.isDefault, true);
		assert.equal(section.chars, section.text.length);
		assert.equal(section.enabled, true, `${section.key} 默认全开`);
	}
	assert.ok(payload.sections[0]!.text.includes("{{reply_hint}}"), "worker_rules 默认模板带占位符");
});

test("GET 端点：200、cache-control no-store、非法 runtime 400", async () => {
	const app = freshApp();
	const res = await app.request("/api/v1/agent/worker-context");
	assert.equal(res.status, 200);
	assert.equal(res.headers.get("cache-control"), "no-store");
	const body = (await res.json()) as { ok: boolean; runtime: string; sections: unknown[] };
	assert.equal(body.ok, true);
	assert.equal(body.runtime, "pool");
	assert.equal(body.sections.length, 9);

	for (const bad of ["worker", "", "POOL"]) {
		const res2 = await app.request(`/api/v1/agent/worker-context?runtime=${bad}`);
		assert.equal(res2.status, 400, `runtime=${bad} 应 400`);
		assert.deepEqual(await res2.json(), {
			error: "bad_request",
			message: "runtime 只能是 pool / host",
		});
	}
});

test("PUT 覆盖 + 读回；只存覆盖的段；原子写不留临时文件", async () => {
	clearFiles();
	const app = freshApp();
	const put = await app.request("/api/v1/agent/worker-context", {
		method: "PUT",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			sections: {
				worker_rules: "自定义纪律：{{reply_hint}}",
				boundary: "自定义边界：{{writes}}",
			},
		}),
	});
	assert.equal(put.status, 200);
	assert.equal(put.headers.get("cache-control"), "no-store");
	const body = (await put.json()) as {
		ok: boolean;
		editable: boolean;
		sections: Array<{ key: string; text: string; isDefault: boolean }>;
	};
	assert.equal(body.ok, true);
	assert.equal(body.editable, true);
	const rules = body.sections.find((section) => section.key === "worker_rules");
	assert.equal(rules?.text, "自定义纪律：{{reply_hint}}");
	assert.equal(rules?.isDefault, false);
	const boundary = body.sections.find((section) => section.key === "boundary");
	assert.equal(boundary?.text, "自定义边界：{{writes}}");
	assert.equal(body.sections.find((section) => section.key === "task")?.isDefault, true);

	assert.equal(existsSync(POOL_FILE), true);
	const stored = JSON.parse(readFileSync(POOL_FILE, "utf8")) as {
		sections: Record<string, string>;
	};
	assert.deepEqual(stored.sections, {
		worker_rules: "自定义纪律：{{reply_hint}}",
		boundary: "自定义边界：{{writes}}",
	});
	assert.equal(existsSync(`${POOL_FILE}.${process.pid}.tmp`), false);

	const got = await app.request("/api/v1/agent/worker-context");
	const gotBody = (await got.json()) as typeof body;
	assert.equal(gotBody.sections.find((section) => section.key === "worker_rules")?.text, "自定义纪律：{{reply_hint}}");
	assert.equal(gotBody.sections.find((section) => section.key === "worker_rules")?.isDefault, false);
});

test("PUT 空串 / null 清除覆盖；全部清空后删文件", async () => {
	clearFiles();
	const app = freshApp();
	const put = (sections: Record<string, string | null>) =>
		app.request("/api/v1/agent/worker-context", {
			method: "PUT",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ sections }),
		});

	await put({ task: "覆盖任务", upstream: "覆盖前置" });
	assert.equal(existsSync(POOL_FILE), true);

	const partial = await put({ task: "   " });
	assert.equal(partial.status, 200);
	assert.equal(existsSync(POOL_FILE), true);
	const partialBody = (await partial.json()) as {
		sections: Array<{ key: string; isDefault: boolean }>;
	};
	assert.equal(partialBody.sections.find((section) => section.key === "task")?.isDefault, true);
	assert.equal(partialBody.sections.find((section) => section.key === "upstream")?.isDefault, false);

	const cleared = await put({ upstream: null });
	assert.equal(cleared.status, 200);
	assert.equal(existsSync(POOL_FILE), false, "全部覆盖清空后删除文件");
	const clearedBody = (await cleared.json()) as typeof partialBody;
	assert.ok(clearedBody.sections.every((section) => section.isDefault));
});

test("PUT 校验：两者都没给 / sections 非对象 / 值类型错 → 400", async () => {
	const app = freshApp();
	const put = (body: unknown) =>
		app.request("/api/v1/agent/worker-context", {
			method: "PUT",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(body),
		});

	for (const body of [null, {}, []]) {
		const res = await put(body);
		assert.equal(res.status, 400);
		assert.deepEqual(await res.json(), {
			error: "bad_request",
			message: "sections 或 disabled 至少给一个",
		});
	}
	for (const body of [{ sections: null }, { sections: [] }, { sections: "x" }]) {
		const res = await put(body);
		assert.equal(res.status, 400);
		assert.deepEqual(await res.json(), {
			error: "bad_request",
			message: "sections 必须是对象",
		});
	}
	const badValue = await put({ sections: { task: 123 } });
	assert.equal(badValue.status, 400);
	assert.equal(((await badValue.json()) as { error: string }).error, "bad_request");
	const badArrayValue = await put({ sections: { task: ["x"] } });
	assert.equal(badArrayValue.status, 400);
});

test("PUT 未知 key → 400 带未知名；未知变量 → 400 带可用变量", async () => {
	const app = freshApp();
	const put = (sections: Record<string, unknown>) =>
		app.request("/api/v1/agent/worker-context", {
			method: "PUT",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ sections }),
		});

	const unknownKey = await put({ persona: "不在这里编辑", nope: "x" });
	assert.equal(unknownKey.status, 400);
	const unknownBody = (await unknownKey.json()) as {
		error: string;
		message: string;
		unknown: string[];
	};
	assert.equal(unknownBody.error, "bad_request");
	assert.deepEqual(unknownBody.unknown, ["persona", "nope"]);
	assert.ok(unknownBody.message.includes("persona"));
	assert.ok(unknownBody.message.includes("nope"));

	const badVar = await put({ worker_rules: "规则 {{nope}} 与 {{reply_hint}}" });
	assert.equal(badVar.status, 400);
	const badVarBody = (await badVar.json()) as { error: string; message: string };
	assert.equal(badVarBody.error, "bad_request");
	assert.ok(badVarBody.message.includes("{{nope}}"));
	assert.ok(badVarBody.message.includes("{{reply_hint}}"), "提示可用变量");
	assert.equal(existsSync(POOL_FILE), false, "校验失败不落盘");

	const noVar = await put({ injection_guard: "防线 {{task}}" });
	assert.equal(noVar.status, 400);
	assert.ok(((await noVar.json()) as { message: string }).message.includes("无"));
});

test("PUT 超 16384 字节 → 400 带上限与当前字节；不落盘", async () => {
	clearFiles();
	const app = freshApp();
	const big = "a".repeat(WORKER_CONTEXT_LIMIT + 1);
	const res = await app.request("/api/v1/agent/worker-context", {
		method: "PUT",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ sections: { task: big } }),
	});
	assert.equal(res.status, 400);
	const body = (await res.json()) as { error: string; message: string };
	assert.equal(body.error, "bad_request");
	assert.ok(body.message.includes("16384"));
	assert.ok(body.message.includes(String(WORKER_CONTEXT_LIMIT + 1)));
	assert.equal(existsSync(POOL_FILE), false);

	const exact = await app.request("/api/v1/agent/worker-context", {
		method: "PUT",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ sections: { task: "a".repeat(WORKER_CONTEXT_LIMIT) } }),
	});
	assert.equal(exact.status, 200);
	clearFiles();
});

test("坏 JSON / 半截文件 → 无覆盖回默认；PUT 可覆盖坏文件", async () => {
	try {
		writeFileSync(POOL_FILE, "{oops", "utf8");
		assert.deepEqual(readWorkerContextOverrides(env), {});
		const payload = workerContextPayload(env);
		assert.ok(payload.sections.every((section) => section.isDefault));
		const app = freshApp();
		const put = await app.request("/api/v1/agent/worker-context", {
			method: "PUT",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ sections: { task: "覆盖后正常" } }),
		});
		assert.equal(put.status, 200);
		const stored = JSON.parse(readFileSync(POOL_FILE, "utf8")) as {
			sections: Record<string, string>;
		};
		assert.deepEqual(stored.sections, { task: "覆盖后正常" });
	} finally {
		clearFiles();
	}
});

test("两档隔离：PUT host 不动池文件；GET 带 runtime；缺文件回默认", async () => {
	clearFiles();
	const app = freshApp();
	const putHost = await app.request("/api/v1/agent/worker-context?runtime=host", {
		method: "PUT",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ sections: { injection_guard: "host 防线" } }),
	});
	assert.equal(putHost.status, 200);
	const hostBody = (await putHost.json()) as {
		runtime: string;
		sections: Array<{ key: string; text: string; isDefault: boolean }>;
	};
	assert.equal(hostBody.runtime, "host");
	assert.equal(hostBody.sections.find((section) => section.key === "injection_guard")?.text, "host 防线");
	assert.equal(existsSync(HOST_FILE), true);
	assert.equal(existsSync(POOL_FILE), false, "写 host 不动池文件");

	const pool = await app.request("/api/v1/agent/worker-context");
	const poolBody = (await pool.json()) as typeof hostBody;
	assert.equal(poolBody.runtime, "pool");
	assert.equal(poolBody.sections.find((section) => section.key === "injection_guard")?.isDefault, true);

	const host = await app.request("/api/v1/agent/worker-context?runtime=host");
	const hostGot = (await host.json()) as typeof hostBody;
	assert.equal(hostGot.sections.find((section) => section.key === "injection_guard")?.text, "host 防线");

	const putPool = await app.request("/api/v1/agent/worker-context", {
		method: "PUT",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ sections: { injection_guard: "pool 防线" } }),
	});
	assert.equal(putPool.status, 200);
	const hostAgain = await app.request("/api/v1/agent/worker-context?runtime=host");
	const hostAgainBody = (await hostAgain.json()) as typeof hostBody;
	assert.equal(
		hostAgainBody.sections.find((section) => section.key === "injection_guard")?.text,
		"host 防线",
		"写池不影响已存的 host",
	);
	clearFiles();
});

test("编辑开关：缺省开；false / 0 / off（含大小写与空白）关", () => {
	assert.equal(workerContextEditEnabled({}), true);
	assert.equal(workerContextEditEnabled({ WORKER_CONTEXT_EDIT: "true" }), true);
	assert.equal(workerContextEditEnabled({ WORKER_CONTEXT_EDIT: " FALSE " }), false);
	assert.equal(workerContextEditEnabled({ WORKER_CONTEXT_EDIT: "0" }), false);
	assert.equal(workerContextEditEnabled({ WORKER_CONTEXT_EDIT: "off" }), false);
	assert.equal(workerContextPayload({ WORKER_CONTEXT_EDIT: "false" }).editable, false);
});

test("WORKER_CONTEXT_EDIT=false：PUT 400、GET editable:false 且 text 回默认、enabled 全 true（忽略覆盖与 disabled）", async () => {
	clearFiles();
	try {
		const onApp = freshApp();
		const put = await onApp.request("/api/v1/agent/worker-context", {
			method: "PUT",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ sections: { task: "已存覆盖" }, disabled: ["upstream", "boundary"] }),
		});
		assert.equal(put.status, 200);
		const putBody = (await put.json()) as {
			sections: Array<{ key: string; enabled: boolean }>;
		};
		assert.equal(putBody.sections.find((section) => section.key === "upstream")?.enabled, false);
		assert.equal(putBody.sections.find((section) => section.key === "boundary")?.enabled, false);

		const offEnv = { ...env, WORKER_CONTEXT_EDIT: "false" };
		const offApp = freshApp(offEnv);
		const got = await offApp.request("/api/v1/agent/worker-context");
		assert.equal(got.status, 200);
		const gotBody = (await got.json()) as {
			editable: boolean;
			sections: Array<{
				key: string;
				text: string;
				defaultText: string;
				isDefault: boolean;
				enabled: boolean;
			}>;
		};
		assert.equal(gotBody.editable, false);
		for (const section of gotBody.sections) {
			assert.equal(section.text, section.defaultText, `${section.key} 关闭编辑时给默认模板`);
			assert.equal(section.isDefault, true);
			assert.equal(section.enabled, true, `${section.key} 关闭编辑时 enabled 全 true`);
		}

		const putOff = await offApp.request("/api/v1/agent/worker-context", {
			method: "PUT",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ disabled: ["worker_rules"] }),
		});
		assert.equal(putOff.status, 400);
		assert.deepEqual(await putOff.json(), {
			error: "bad_request",
			message: "注入段编辑未启用（WORKER_CONTEXT_EDIT=false）",
		});
		assert.equal(
			(readWorkerContextOverrides(env).task),
			"已存覆盖",
			"关闭编辑不删已存覆盖（重新打开即恢复）",
		);
		const stored = JSON.parse(readFileSync(POOL_FILE, "utf8")) as {
			disabled: string[];
		};
		assert.deepEqual(stored.disabled, ["upstream", "boundary"], "关闭编辑不删已存 disabled");
	} finally {
		clearFiles();
	}
});

test("段 key 常量覆盖 9 段（persona 不在其中）", () => {
	assert.deepEqual([...EDITABLE_TASK_PROFILE_SECTION_KEYS], [
		"worker_rules",
		"injection_guard",
		"verification_iron_law",
		"task",
		"project_memory",
		"upstream",
		"project_agents",
		"delivery_contract",
		"boundary",
	]);
});

// ── 2026-12-17 段开关（disabled）───────────────────────────────────────────

test("PUT disabled：落盘 + GET 对应 enabled=false、其它 true + host 不受影响", async () => {
	clearFiles();
	const app = freshApp();
	const put = await app.request("/api/v1/agent/worker-context", {
		method: "PUT",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ disabled: ["upstream", "worker_rules"] }),
	});
	assert.equal(put.status, 200);
	const body = (await put.json()) as {
		sections: Array<{ key: string; enabled: boolean; isDefault: boolean }>;
	};
	const byKey = new Map(body.sections.map((section) => [section.key, section]));
	assert.equal(byKey.get("upstream")?.enabled, false);
	assert.equal(byKey.get("worker_rules")?.enabled, false);
	for (const key of [
		"injection_guard",
		"verification_iron_law",
		"task",
		"project_memory",
		"project_agents",
		"delivery_contract",
		"boundary",
	]) {
		assert.equal(byKey.get(key)?.enabled, true, `${key} 仍启用`);
	}
	assert.ok(body.sections.every((section) => section.isDefault), "只关段不改模板");

	const stored = JSON.parse(readFileSync(POOL_FILE, "utf8")) as {
		sections: Record<string, string>;
		disabled: string[];
	};
	assert.deepEqual(stored, { sections: {}, disabled: ["upstream", "worker_rules"] });

	const got = await app.request("/api/v1/agent/worker-context");
	const gotBody = (await got.json()) as typeof body;
	assert.equal(gotBody.sections.find((section) => section.key === "upstream")?.enabled, false);
	assert.equal(gotBody.sections.find((section) => section.key === "boundary")?.enabled, true);

	const host = await app.request("/api/v1/agent/worker-context?runtime=host");
	const hostBody = (await host.json()) as typeof body;
	assert.ok(hostBody.sections.every((section) => section.enabled), "host 不受池 disabled 影响");
	assert.equal(existsSync(HOST_FILE), false);
	clearFiles();
});

test("PUT 部分更新：只给 disabled 保留 sections 覆盖；只给 sections 保留 disabled；全空删文件", async () => {
	clearFiles();
	const app = freshApp();
	const put = (body: unknown) =>
		app.request("/api/v1/agent/worker-context", {
			method: "PUT",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(body),
		});
	type Payload = {
		sections: Array<{ key: string; text: string; isDefault: boolean; enabled: boolean }>;
	};

	assert.equal((await put({ sections: { task: "保留的覆盖" } })).status, 200);

	const withDisabled = await put({ disabled: ["delivery_contract"] });
	assert.equal(withDisabled.status, 200);
	const withDisabledBody = (await withDisabled.json()) as Payload;
	assert.equal(withDisabledBody.sections.find((s) => s.key === "task")?.text, "保留的覆盖");
	assert.equal(withDisabledBody.sections.find((s) => s.key === "task")?.enabled, true);
	assert.equal(
		withDisabledBody.sections.find((s) => s.key === "delivery_contract")?.enabled,
		false,
	);
	assert.deepEqual(JSON.parse(readFileSync(POOL_FILE, "utf8")), {
		sections: { task: "保留的覆盖" },
		disabled: ["delivery_contract"],
	});

	const withSections = await put({ sections: { task: null } });
	assert.equal(withSections.status, 200);
	const withSectionsBody = (await withSections.json()) as Payload;
	assert.equal(withSectionsBody.sections.find((s) => s.key === "task")?.isDefault, true);
	assert.equal(
		withSectionsBody.sections.find((s) => s.key === "delivery_contract")?.enabled,
		false,
		"不给 disabled 保留原值",
	);
	assert.deepEqual(JSON.parse(readFileSync(POOL_FILE, "utf8")), {
		sections: {},
		disabled: ["delivery_contract"],
	});

	const cleared = await put({ disabled: [] });
	assert.equal(cleared.status, 200);
	const clearedBody = (await cleared.json()) as Payload;
	assert.ok(clearedBody.sections.every((section) => section.enabled && section.isDefault));
	assert.equal(existsSync(POOL_FILE), false, "无覆盖且 disabled 空删除文件");
	clearFiles();
});

test("PUT disabled 校验：非数组 / 未知段（含 persona）→ 400；不落盘", async () => {
	clearFiles();
	const app = freshApp();
	const put = (body: unknown) =>
		app.request("/api/v1/agent/worker-context", {
			method: "PUT",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(body),
		});

	for (const bad of ["upstream", [1], null, {}, 3]) {
		const res = await put({ disabled: bad });
		assert.equal(res.status, 400, `disabled=${JSON.stringify(bad)} 应 400`);
		assert.deepEqual(await res.json(), {
			error: "bad_request",
			message: "disabled 必须是字符串数组",
		});
	}

	const persona = await put({ disabled: ["persona"] });
	assert.equal(persona.status, 400);
	const personaBody = (await persona.json()) as { error: string; message: string };
	assert.equal(personaBody.error, "bad_request");
	assert.ok(personaBody.message.includes("persona"));
	assert.ok(personaBody.message.includes("可用段"));

	const multi = await put({ disabled: ["upstream", "persona", "nope"] });
	assert.equal(multi.status, 400);
	const multiBody = (await multi.json()) as { message: string };
	assert.ok(multiBody.message.includes("persona"));
	assert.ok(multiBody.message.includes("nope"));
	assert.equal(existsSync(POOL_FILE), false, "校验失败不落盘");
	clearFiles();
});

test("老文件兼容：缺 disabled = 全启用；未知项 / 非字符串丢弃", () => {
	clearFiles();
	try {
		writeFileSync(POOL_FILE, JSON.stringify({ sections: { task: "老覆盖" } }), "utf8");
		const oldPayload = workerContextPayload(env);
		assert.equal(oldPayload.sections.find((s) => s.key === "task")?.text, "老覆盖");
		assert.ok(oldPayload.sections.every((section) => section.enabled === true));

		writeFileSync(
			POOL_FILE,
			JSON.stringify({ sections: {}, disabled: ["upstream", "persona", 5, "upstream"] }),
			"utf8",
		);
		const payload = workerContextPayload(env);
		assert.equal(payload.sections.find((s) => s.key === "upstream")?.enabled, false);
		assert.ok(
			payload.sections.filter((s) => s.key !== "upstream").every((s) => s.enabled === true),
		);
		assert.deepEqual(readWorkerContextDisabled(env), ["upstream"], "未知项与非字符串被丢弃、去重");
	} finally {
		clearFiles();
	}
});
