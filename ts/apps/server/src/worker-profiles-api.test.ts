import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Hono } from "hono";

import { POOL_TOOL_NAMES } from "@lifediary/chancellor/work-task-profile";
import { mountWorkerProfilesApi } from "./worker-profiles-api.ts";

/**
 * 工人模板管理端点（2026-12-12 AgentProfile 一期第三批 UI）。
 * 覆盖：列表 / 新建 / 读取 / 校验失败 / 同名冲突 / 删除 / AGENT_PROFILE=false 整组 404。
 * 全部落临时目录，不碰真实 `.data/worker-profiles`。
 */

const root = mkdtempSync(join(tmpdir(), "worker-profiles-api-"));
const env = {
	...process.env,
	WORKER_PROFILES_DIR: root,
	AGENT_PROFILE: "true",
} as NodeJS.ProcessEnv;

test.after(() => {
	rmSync(root, { recursive: true, force: true });
});

function makeApp() {
	const app = new Hono();
	// 模型清单注入空数组：模板端点单测不读真实 `.data/providers.json`。
	mountWorkerProfilesApi(app, { env, models: () => [] });
	return app;
}

function jsonRequest(app: Hono, path: string, method: string, body?: unknown) {
	return app.request(path, {
		method,
		headers: { "content-type": "application/json" },
		...(body === undefined ? {} : { body: JSON.stringify(body) }),
	});
}

test("列表：空目录返回工具目录；新建后能列出；读取回填人设", async () => {
	const app = makeApp();
	const empty = await app.request("/api/v1/agent/worker-profiles");
	assert.equal(empty.status, 200);
	const emptyBody = (await empty.json()) as {
		ok: boolean;
		tools: string[];
		protocolTools: string[];
		profiles: unknown[];
		invalid: unknown[];
	};
	assert.equal(emptyBody.ok, true);
	assert.deepEqual(emptyBody.tools, [...POOL_TOOL_NAMES]);
	assert.deepEqual(emptyBody.protocolTools, ["write_plan", "escalate", "reply"]);
	assert.deepEqual(emptyBody.profiles, []);
	assert.deepEqual(emptyBody.invalid, []);

	const created = await jsonRequest(app, "/api/v1/agent/worker-profiles/reviewer", "PUT", {
		description: "只读审查：只给结论",
		system: "你是严格的只读审查员。\n先读再判。",
		tools: ["reply", "read"],
		permission: "read",
	});
	assert.equal(created.status, 200);
	const createdBody = (await created.json()) as {
		ok: boolean;
		profile: { name: string; description: string; system: string; tools: string[]; permission: string };
	};
	assert.equal(createdBody.ok, true);
	assert.equal(createdBody.profile.name, "reviewer");
	assert.equal(createdBody.profile.description, "只读审查：只给结论");
	assert.deepEqual(createdBody.profile.tools, ["read", "reply"]);
	assert.equal(createdBody.profile.permission, "read");
	assert.match(createdBody.profile.system, /先读再判/);

	const file = join(root, "reviewer.md");
	assert.equal(existsSync(file), true);
	const text = readFileSync(file, "utf8");
	assert.match(text, /name: reviewer/);
	assert.match(text, /tools: read, reply/);
	assert.match(text, /permission: read/);
	assert.match(text, /先读再判/);
	// 原子写的临时文件不残留
	assert.deepEqual(readdirSync(root).filter((name) => name.endsWith(".tmp")), []);

	const list = await app.request("/api/v1/agent/worker-profiles");
	const listBody = (await list.json()) as {
		profiles: Array<{ name: string; tools: string[]; permission?: string }>;
	};
	assert.deepEqual(
		listBody.profiles.map((item) => item.name),
		["reviewer"],
	);
	assert.deepEqual(listBody.profiles[0]?.tools, ["read", "reply"]);
	assert.equal(listBody.profiles[0]?.permission, "read");

	const one = await app.request("/api/v1/agent/worker-profiles/reviewer");
	assert.equal(one.status, 200);
	const oneBody = (await one.json()) as { profile: { system: string } };
	assert.match(oneBody.profile.system, /严格的只读审查员/);
});

test("校验失败：非法工具 / 非法权限 / 非法名都不落文件", async () => {
	const app = makeApp();
	const before = readdirSync(root).sort();

	const badTool = await jsonRequest(app, "/api/v1/agent/worker-profiles/bad-tool", "PUT", {
		tools: ["read", "delegate"],
	});
	assert.equal(badTool.status, 400);
	const badToolBody = (await badTool.json()) as { error: string; message: string };
	assert.equal(badToolBody.error, "invalid_profile");
	assert.match(badToolBody.message, /delegate/);
	assert.equal(existsSync(join(root, "bad-tool.md")), false);

	const badPermission = await jsonRequest(app, "/api/v1/agent/worker-profiles/bad-perm", "PUT", {
		tools: ["read"],
		permission: "admin",
	});
	assert.equal(badPermission.status, 400);
	assert.equal(
		((await badPermission.json()) as { error: string }).error,
		"invalid_profile",
	);
	assert.equal(existsSync(join(root, "bad-perm.md")), false);

	const badName = await jsonRequest(app, "/api/v1/agent/worker-profiles/bad%20name", "PUT", {
		tools: ["read"],
	});
	assert.equal(badName.status, 400);
	assert.equal(
		((await badName.json()) as { error: string }).error,
		"invalid_profile",
	);

	// 类型错不能静默当成“没给 = 全开”
	const badShape = await jsonRequest(app, "/api/v1/agent/worker-profiles/bad-shape", "PUT", {
		tools: "read",
	});
	assert.equal(badShape.status, 400);
	assert.equal(
		((await badShape.json()) as { error: string }).error,
		"invalid_profile",
	);
	assert.equal(existsSync(join(root, "bad-shape.md")), false);

	assert.deepEqual(readdirSync(root).sort(), before);
});

test("同名冲突：大小写不同也算同名；未知读取 / 删除回 404", async () => {
	const app = makeApp();
	const created = await jsonRequest(app, "/api/v1/agent/worker-profiles/reviewer", "PUT", {
		tools: ["read"],
	});
	assert.equal(created.status, 200);

	const conflict = await jsonRequest(app, "/api/v1/agent/worker-profiles/Reviewer", "PUT", {
		tools: ["read"],
	});
	assert.equal(conflict.status, 400);
	const conflictBody = (await conflict.json()) as { error: string; message: string };
	assert.equal(conflictBody.error, "profile_conflict");
	assert.match(conflictBody.message, /reviewer/);

	const missing = await app.request("/api/v1/agent/worker-profiles/nope");
	assert.equal(missing.status, 404);
	const missingBody = (await missing.json()) as { error: string };
	assert.equal(missingBody.error, "unknown_profile");

	const removed = await jsonRequest(app, "/api/v1/agent/worker-profiles/reviewer", "DELETE");
	assert.equal(removed.status, 200);
	assert.equal(existsSync(join(root, "reviewer.md")), false);

	const again = await jsonRequest(app, "/api/v1/agent/worker-profiles/reviewer", "DELETE");
	assert.equal(again.status, 404);
});

test("AGENT_PROFILE=false：列表 / 读取 / 保存 / 删除一律 404", async () => {
	const app = makeApp();
	env.AGENT_PROFILE = "false";
	try {
		assert.equal((await app.request("/api/v1/agent/worker-profiles")).status, 404);
		assert.equal((await app.request("/api/v1/agent/worker-profiles/reviewer")).status, 404);
		assert.equal(
			(
				await jsonRequest(app, "/api/v1/agent/worker-profiles/reviewer", "PUT", {
					tools: ["read"],
				})
			).status,
			404,
		);
		assert.equal(
			(await jsonRequest(app, "/api/v1/agent/worker-profiles/reviewer", "DELETE")).status,
			404,
		);
		assert.equal(existsSync(join(root, "reviewer.md")), false);
	} finally {
		env.AGENT_PROFILE = "true";
	}
});
