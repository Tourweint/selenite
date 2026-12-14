/**
 * pool 读穿 Batch 3：新 host / 旧 host / 多 task / pool 新旧 / external / unknown /
 * main 的共存路由矩阵。
 *
 * 只读 `ticket.json` + 各任务目录 `session.json`；项目级断言同时证明 `store:"main"`
 * 不会打开 host / pool 库、混合 / 外部 / 未知来源整单回退。
 */

import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
	projectTaskTranscript,
	resetHostTranscriptWarningsForTest,
} from "./host-transcript.ts";
import {
	seedDurableDb,
	seedTicket,
	withEnv,
	withTempDir,
} from "./pool-read.test-support.ts";
import { locateTaskSessions } from "./task-transcript-route.ts";
import { ticketRunsOnMainHarness } from "./task-execution-route.ts";

// ── 定位矩阵（不打开执行端库）─────────────────────────────────────────────

test("locate 矩阵：host / 多 task host / pool 新旧 / external / unknown / mixed / main", async () => {
	await withTempDir(async (dir) => {
		const workRoot = join(dir, "runs");

		const oldHost = "t-20261212-000000-co-host";
		seedTicket(workRoot, oldHost, {
			employee: "host",
			tasks: [{ dir: "01-task", session: { conversationId: 11, store: "host" } }],
		});
		assert.deepEqual(locateTaskSessions(workRoot, oldHost), {
			ok: true,
			store: "host",
			sessions: [{ store: "host", conversationId: 11, dir: "01-task" }],
		});

		const multiHost = "t-20261212-000000-co-multi";
		seedTicket(workRoot, multiHost, {
			employee: "host",
			taskCount: 2,
			tasks: [
				{ dir: "01-task", session: { conversationId: 21, store: "host" } },
				{ dir: "02-task", session: { conversationId: 22, runtime: "host" } },
			],
		});
		assert.deepEqual(locateTaskSessions(workRoot, multiHost), {
			ok: true,
			store: "host",
			sessions: [
				{ store: "host", conversationId: 21, dir: "01-task" },
				{ store: "host", conversationId: 22, dir: "02-task" },
			],
		});

		const poolNew = "t-20261212-000000-co-pool-new";
		seedTicket(workRoot, poolNew, {
			employee: "pool",
			tasks: [
				{ dir: "01-task", session: { conversationId: 31, poolIndex: 0, store: "pool" } },
			],
		});
		assert.deepEqual(locateTaskSessions(workRoot, poolNew), {
			ok: true,
			store: "pool",
			sessions: [{ store: "pool", conversationId: 31, poolIndex: 0, dir: "01-task" }],
		});

		// 真实旧 pool 票：只有 conversationId + poolIndex。
		const poolLegacy = "t-20261212-000000-co-pool-old";
		seedTicket(workRoot, poolLegacy, {
			employee: "pool",
			tasks: [{ dir: "01-task", session: { conversationId: 32, poolIndex: 1 } }],
		});
		assert.deepEqual(locateTaskSessions(workRoot, poolLegacy), {
			ok: true,
			store: "pool",
			sessions: [{ store: "pool", conversationId: 32, poolIndex: 1, dir: "01-task" }],
		});

		const external = "t-20261212-000000-co-ext";
		seedTicket(workRoot, external, {
			employee: "codex",
			tasks: [{ dir: "01-task", session: { session_id: "sess-abc" } }],
		});
		assert.deepEqual(locateTaskSessions(workRoot, external), {
			ok: false,
			reason: "external_session",
		});

		const foreign = "t-20261212-000000-co-foreign";
		seedTicket(workRoot, foreign, {
			employee: "other",
			tasks: [
				{ dir: "01-task", session: { conversationId: 41, poolIndex: 0, store: "quantum" } },
			],
		});
		assert.deepEqual(locateTaskSessions(workRoot, foreign), {
			ok: false,
			reason: "foreign_store",
		});

		// 裸旧票只有 conversationId：不猜 host / pool。
		const legacyBare = "t-20261212-000000-co-legacy";
		seedTicket(workRoot, legacyBare, {
			employee: "host",
			tasks: [{ dir: "01-task", session: { conversationId: 42 } }],
		});
		assert.deepEqual(locateTaskSessions(workRoot, legacyBare), {
			ok: false,
			reason: "unknown_store",
		});

		const mixed = "t-20261212-000000-co-mixed";
		seedTicket(workRoot, mixed, {
			employee: "host",
			taskCount: 2,
			tasks: [
				{ dir: "01-task", session: { conversationId: 51, store: "host" } },
				{ dir: "02-task", session: { conversationId: 52, poolIndex: 0, store: "pool" } },
			],
		});
		assert.deepEqual(locateTaskSessions(workRoot, mixed), {
			ok: false,
			reason: "mixed_store",
		});

		const main = "t-20261212-000000-co-main";
		seedTicket(workRoot, main, {
			employee: "host",
			tasks: [{ dir: "01-task", session: { conversationId: 61, store: "main" } }],
		});
		assert.deepEqual(locateTaskSessions(workRoot, main), {
			ok: false,
			reason: "main_store",
		});

		const hostAndMain = "t-20261212-000000-co-host-main";
		seedTicket(workRoot, hostAndMain, {
			employee: "host",
			taskCount: 2,
			tasks: [
				{ dir: "01-task", session: { conversationId: 62, store: "host" } },
				{ dir: "02-task", session: { conversationId: 63, store: "main" } },
			],
		});
		assert.deepEqual(locateTaskSessions(workRoot, hostAndMain), {
			ok: false,
			reason: "mixed_store",
		});

		assert.deepEqual(locateTaskSessions(workRoot, "t-20261212-000000-co-none"), {
			ok: false,
			reason: "no_ticket",
		});
	});
});

// ── 项目级共存：谁走哪条投影 ──────────────────────────────────────────────

test("project 共存：旧 host / 多 task host / pool 新旧都投影；main 不打开执行端库", async () => {
	await withTempDir(async (dir) => {
		const hostDbDir = join(dir, "worker-host");
		const poolDbDir = join(dir, "worker-pool");
		mkdirSync(hostDbDir, { recursive: true });
		mkdirSync(poolDbDir, { recursive: true });
		const hostIds = await seedDurableDb(join(hostDbDir, "host.sqlite"), [
			[
				{ kind: "user", text: "host-1 开始", at: 1000 },
				{ kind: "assistant", text: "host-1 完成", at: 4000 },
			],
			[
				{ kind: "user", text: "host-2 开始", at: 2000 },
				{ kind: "assistant", text: "host-2 完成", at: 3000 },
			],
		]);
		const poolIds = await seedDurableDb(join(poolDbDir, "pool-0.sqlite"), [
			[{ kind: "assistant", text: "pool 完成", at: 2500 }],
		]);

		const workRoot = join(dir, "runs");
		const hostTicket = "t-20261212-000000-cp-host";
		seedTicket(workRoot, hostTicket, {
			employee: "host",
			tasks: [{ dir: "01-task", session: { conversationId: hostIds[0], store: "host" } }],
		});
		const multiHostTicket = "t-20261212-000000-cp-multi";
		seedTicket(workRoot, multiHostTicket, {
			employee: "host",
			taskCount: 2,
			tasks: [
				{ dir: "01-task", session: { conversationId: hostIds[0], store: "host" } },
				{ dir: "02-task", session: { conversationId: hostIds[1], store: "host" } },
			],
		});
		const poolNewTicket = "t-20261212-000000-cp-pool-new";
		seedTicket(workRoot, poolNewTicket, {
			employee: "pool",
			tasks: [
				{ dir: "01-task", session: { conversationId: poolIds[0], poolIndex: 0, store: "pool" } },
			],
		});
		const poolLegacyTicket = "t-20261212-000000-cp-pool-old";
		seedTicket(workRoot, poolLegacyTicket, {
			employee: "pool",
			tasks: [{ dir: "01-task", session: { conversationId: poolIds[0], poolIndex: 0 } }],
		});
		const mainTicket = "t-20261212-000000-cp-main";
		seedTicket(workRoot, mainTicket, {
			employee: "host",
			tasks: [{ dir: "01-task", session: { conversationId: 71, store: "main" } }],
		});
		const externalTicket = "t-20261212-000000-cp-ext";
		seedTicket(workRoot, externalTicket, {
			employee: "codex",
			tasks: [{ dir: "01-task", session: { session_id: "sess-xyz" } }],
		});
		const unknownTicket = "t-20261212-000000-cp-unknown";
		seedTicket(workRoot, unknownTicket, {
			employee: "host",
			tasks: [{ dir: "01-task", session: { conversationId: 72 } }],
		});
		const mixedTicket = "t-20261212-000000-cp-mixed";
		seedTicket(workRoot, mixedTicket, {
			employee: "host",
			taskCount: 2,
			tasks: [
				{ dir: "01-task", session: { conversationId: hostIds[0], store: "host" } },
				{ dir: "02-task", session: { conversationId: poolIds[0], poolIndex: 0 } },
			],
		});

		resetHostTranscriptWarningsForTest();
		await withEnv(
			{ TASK_SESSION_UNIFY: undefined, TASK_SESSION_POOL_READ: "on" },
			async () => {
				const project = (ticketId: string) =>
					projectTaskTranscript({
						workRoot,
						ticketId,
						hostDbDir,
						poolDbDir,
						displayMessages: [],
						limit: 50,
					});

				const host = await project(hostTicket);
				assert.ok(host.ok);
				assert.deepEqual(
					host.messages.map((message) => message.text),
					["host-1 开始", "host-1 完成"],
				);

				const multi = await project(multiHostTicket);
				assert.ok(multi.ok);
				assert.equal(multi.tasks, 2);
				assert.deepEqual(
					multi.messages.map((message) => message.text),
					["host-1 开始", "host-2 开始", "host-2 完成", "host-1 完成"],
					"多 task 按 at 合并",
				);

				const poolNew = await project(poolNewTicket);
				assert.ok(poolNew.ok);
				assert.deepEqual(
					poolNew.messages.map((message) => message.text),
					["pool 完成"],
				);
				const poolOld = await project(poolLegacyTicket);
				assert.ok(poolOld.ok);
				assert.deepEqual(poolOld, poolNew, "旧票 / 新票同一条 pool 读取路径");

				// main：投影不适用，且不能打开 host / pool 库。
				let opened = 0;
				const main = await projectTaskTranscript({
					workRoot,
					ticketId: mainTicket,
					hostDbDir,
					poolDbDir,
					displayMessages: [],
					deps: {
						openStorage: async () => {
							opened += 1;
							throw new Error("main_store 不应打开执行端库");
						},
					},
				});
				assert.deepEqual(main, { ok: false, reason: "main_store", tasks: 0 });
				assert.equal(opened, 0);

				for (const [ticketId, reason] of [
					[externalTicket, "external_session"],
					[unknownTicket, "unknown_store"],
					[mixedTicket, "mixed_store"],
				] as const) {
					let calls = 0;
					const result = await projectTaskTranscript({
						workRoot,
						ticketId,
						hostDbDir,
						poolDbDir,
						displayMessages: [],
						deps: {
							openStorage: async () => {
								calls += 1;
								throw new Error("整单回退不应打开执行端库");
							},
						},
					});
					assert.deepEqual(result, { ok: false, reason, tasks: 0 });
					assert.equal(calls, 0, `${reason} 不应打开执行端库`);
				}
			},
		);
	});
});

// ── 新 host 单 task：执行前 / 执行后 ──────────────────────────────────────

test("新 host 单 task：执行前不投影半份；执行后 store:main 不走 host / pool 投影", async () => {
	await withTempDir(async (dir) => {
		const workRoot = join(dir, "runs");
		const before = "t-20261212-000000-cp-new-before";
		seedTicket(workRoot, before, {
			employee: "host",
			tasks: [{ dir: "01-task", taskMd: false }],
		});
		const after = "t-20261212-000000-cp-new-after";
		seedTicket(workRoot, after, {
			employee: "host",
			tasks: [{ dir: "01-task", session: { conversationId: 81, store: "main" } }],
		});
		const multi = "t-20261212-000000-cp-new-multi";
		seedTicket(workRoot, multi, {
			employee: "host",
			taskCount: 2,
			tasks: [
				{ dir: "01-task", session: { conversationId: 82, store: "host" } },
				{ dir: "02-task", session: { conversationId: 83, store: "host" } },
			],
		});

		await withEnv(
			{ TASK_SESSION_UNIFY: undefined, TASK_SESSION_POOL_READ: "on" },
			async () => {
				assert.equal(ticketRunsOnMainHarness(before, { workRoot }), true);
				assert.equal(ticketRunsOnMainHarness(multi, { workRoot }), false, "多 task 硬规则");
				const pending = await projectTaskTranscript({
					workRoot,
					ticketId: before,
					displayMessages: [],
				});
				assert.deepEqual(pending, { ok: false, reason: "no_task_session", tasks: 0 });
				assert.deepEqual(locateTaskSessions(workRoot, after), {
					ok: false,
					reason: "main_store",
				});
				assert.deepEqual(
					await projectTaskTranscript({
						workRoot,
						ticketId: after,
						displayMessages: [],
					}),
					{ ok: false, reason: "main_store", tasks: 0 },
				);
			},
		);

		await withEnv(
			{ TASK_SESSION_UNIFY: "host-read", TASK_SESSION_POOL_READ: "on" },
			async () => {
				assert.equal(
					ticketRunsOnMainHarness(before, { workRoot }),
					false,
					"host-read 下新票仍走旧库",
				);
				assert.deepEqual(locateTaskSessions(workRoot, multi), {
					ok: true,
					store: "host",
					sessions: [
						{ store: "host", conversationId: 82, dir: "01-task" },
						{ store: "host", conversationId: 83, dir: "02-task" },
					],
				});
			},
		);
	});
});
