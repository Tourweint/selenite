/**
 * pool 读穿 Batch 3：`TASK_SESSION_UNIFY` × `TASK_SESSION_POOL_READ` 开关矩阵。
 *
 * 覆盖用户给的四组组合：
 *   1. 缺省（host-main）+ pool on：新 host main、旧 host host 投影、pool pool 投影；
 *   2. off + pool on：全部不投影（总开关优先）；
 *   3. host-read + pool on：host + pool 投影，无 main；
 *   4. host-main + pool off：既有行为不变，pool 票按配置回退。
 *
 * 另验：非法 / 空串按 off；大小写 / 空白归一化；每请求现读 env（改完立即生效）。
 * 全部用临时目录 seed 的真 durable 库，不碰真实 `.data`。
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
import {
	hostMainExecutionEnabled,
	hostTaskTranscriptEnabled,
	poolSessionReadEnabled,
	taskSessionUnifyMode,
} from "./task-session-unify.ts";
import { ticketRunsOnMainHarness } from "./task-execution-route.ts";

const MAIN_TICKET = "t-20261212-000000-sw-main";
const HOST_TICKET = "t-20261212-000000-sw-host";
const POOL_TICKET = "t-20261212-000000-sw-pool";
const NEW_HOST_TICKET = "t-20261212-000000-sw-new";

// ── 纯开关判定 ────────────────────────────────────────────────────────────

test("开关矩阵（纯判定）：缺省 host-main；off / 空串 / 拼错回退 off；pool 缺省 on", () => {
	const none = {} as NodeJS.ProcessEnv;
	assert.equal(taskSessionUnifyMode(none), "host-main");
	assert.equal(hostMainExecutionEnabled(none), true);
	assert.equal(hostTaskTranscriptEnabled(none), true);
	assert.equal(poolSessionReadEnabled(none), true, "pool 读穿缺省 on（2026-12-12 拍板）");
	assert.equal(
		poolSessionReadEnabled({ TASK_SESSION_POOL_READ: "off" } as NodeJS.ProcessEnv),
		false,
		"显式 off 是回滚值",
	);
	assert.equal(
		poolSessionReadEnabled({ TASK_SESSION_POOL_READ: "" } as NodeJS.ProcessEnv),
		false,
		"显式空串按 off",
	);

	assert.equal(taskSessionUnifyMode({ TASK_SESSION_UNIFY: "off" } as NodeJS.ProcessEnv), "off");
	assert.equal(taskSessionUnifyMode({ TASK_SESSION_UNIFY: "" } as NodeJS.ProcessEnv), "off");
	assert.equal(taskSessionUnifyMode({ TASK_SESSION_UNIFY: "  " } as NodeJS.ProcessEnv), "off");
	assert.equal(taskSessionUnifyMode({ TASK_SESSION_UNIFY: "bogus" } as NodeJS.ProcessEnv), "off");
	assert.equal(
		taskSessionUnifyMode({ TASK_SESSION_UNIFY: "host-read" } as NodeJS.ProcessEnv),
		"host-read",
	);
	assert.equal(
		taskSessionUnifyMode({ TASK_SESSION_UNIFY: "host-main" } as NodeJS.ProcessEnv),
		"host-main",
	);
	assert.equal(
		taskSessionUnifyMode({ TASK_SESSION_UNIFY: " HOST-MAIN " } as NodeJS.ProcessEnv),
		"host-main",
		"trim + 小写归一化",
	);
	assert.equal(
		taskSessionUnifyMode({ TASK_SESSION_UNIFY: "host_read" } as NodeJS.ProcessEnv),
		"off",
		"拼错不偷偷启用",
	);

	for (const value of ["on", "1", "true", "ON", " True "]) {
		assert.equal(
			poolSessionReadEnabled({
				TASK_SESSION_UNIFY: "host-main",
				TASK_SESSION_POOL_READ: value,
			} as NodeJS.ProcessEnv),
			true,
			`${value} 应开`,
		);
	}
	for (const value of ["off", "", "no", "2", "enabled"]) {
		assert.equal(
			poolSessionReadEnabled({
				TASK_SESSION_UNIFY: "host-main",
				TASK_SESSION_POOL_READ: value,
			} as NodeJS.ProcessEnv),
			false,
			`${value || "(空)"} 应关`,
		);
	}
	assert.equal(
		poolSessionReadEnabled({
			TASK_SESSION_UNIFY: "off",
			TASK_SESSION_POOL_READ: "on",
		} as NodeJS.ProcessEnv),
		false,
		"总开关 off 优先于 pool on",
	);
	assert.equal(
		hostTaskTranscriptEnabled({ TASK_SESSION_UNIFY: "host-read" } as NodeJS.ProcessEnv),
		true,
		"host-read 有 host 投影",
	);
	assert.equal(
		hostMainExecutionEnabled({ TASK_SESSION_UNIFY: "host-read" } as NodeJS.ProcessEnv),
		false,
		"host-read 不改执行路径",
	);
});

// ── 四组组合的项目级路由 ──────────────────────────────────────────────────

test("四组组合：投影开关、路由与回退原因码", async () => {
	await withTempDir(async (dir) => {
		const hostDbDir = join(dir, "worker-host");
		const poolDbDir = join(dir, "worker-pool");
		mkdirSync(hostDbDir, { recursive: true });
		mkdirSync(poolDbDir, { recursive: true });
		const hostIds = await seedDurableDb(join(hostDbDir, "host.sqlite"), [
			[
				{ kind: "user", text: "host 开始", at: 1000 },
				{ kind: "assistant", text: "host 完成", at: 2000 },
			],
		]);
		const poolIds = await seedDurableDb(join(poolDbDir, "pool-0.sqlite"), [
			[{ kind: "assistant", text: "pool 完成", at: 1500 }],
		]);

		const workRoot = join(dir, "runs");
		seedTicket(workRoot, MAIN_TICKET, {
			employee: "host",
			tasks: [{ dir: "01-task", session: { conversationId: 7, store: "main" } }],
		});
		seedTicket(workRoot, HOST_TICKET, {
			employee: "host",
			tasks: [{ dir: "01-task", session: { conversationId: hostIds[0], store: "host" } }],
		});
		seedTicket(workRoot, POOL_TICKET, {
			employee: "pool",
			tasks: [{ dir: "01-task", session: { conversationId: poolIds[0], poolIndex: 0 } }],
		});
		// 单 task 新 host 票：还没落 session.json，host-main 下即将进主 Harness。
		seedTicket(workRoot, NEW_HOST_TICKET, {
			employee: "host",
			tasks: [{ dir: "01-task", taskMd: false }],
		});

		const project = (ticketId: string) =>
			projectTaskTranscript({
				workRoot,
				ticketId,
				hostDbDir,
				poolDbDir,
				displayMessages: [],
				limit: 50,
			});

		resetHostTranscriptWarningsForTest();
		let hostUnderDefault: Awaited<ReturnType<typeof project>> | null = null;

		// 1. 缺省（host-main）+ pool on：三档各走各的。
		await withEnv(
			{ TASK_SESSION_UNIFY: undefined, TASK_SESSION_POOL_READ: "on" },
			async () => {
				assert.equal(taskSessionUnifyMode(), "host-main");
				assert.equal(hostMainExecutionEnabled(), true);
				assert.equal(hostTaskTranscriptEnabled(), true);
				assert.equal(poolSessionReadEnabled(), true);
				assert.equal(ticketRunsOnMainHarness(NEW_HOST_TICKET, { workRoot }), true);
				assert.deepEqual(await project(MAIN_TICKET), {
					ok: false,
					reason: "main_store",
					tasks: 0,
				});
				hostUnderDefault = await project(HOST_TICKET);
				assert.ok(hostUnderDefault.ok);
				assert.deepEqual(
					hostUnderDefault.messages.map((message) => message.text),
					["host 开始", "host 完成"],
				);
				const pool = await project(POOL_TICKET);
				assert.ok(pool.ok);
				assert.deepEqual(
					pool.messages.map((message) => message.text),
					["pool 完成"],
				);
			},
		);

		// 2. off + pool on：总开关优先，三档全部不投影。
		await withEnv(
			{ TASK_SESSION_UNIFY: "off", TASK_SESSION_POOL_READ: "on" },
			async () => {
				assert.equal(taskSessionUnifyMode(), "off");
				assert.equal(hostMainExecutionEnabled(), false);
				assert.equal(hostTaskTranscriptEnabled(), false);
				assert.equal(poolSessionReadEnabled(), false);
				assert.equal(ticketRunsOnMainHarness(NEW_HOST_TICKET, { workRoot }), false);
				for (const ticketId of [MAIN_TICKET, HOST_TICKET, POOL_TICKET]) {
					assert.deepEqual(await project(ticketId), {
						ok: false,
						reason: "switch_off",
						tasks: 0,
					});
				}
			},
		);

		// 3. host-read + pool on：host / pool 都投影，但没有主 Harness 执行。
		await withEnv(
			{ TASK_SESSION_UNIFY: "host-read", TASK_SESSION_POOL_READ: "on" },
			async () => {
				assert.equal(taskSessionUnifyMode(), "host-read");
				assert.equal(hostMainExecutionEnabled(), false, "host-read 不改执行路径");
				assert.equal(hostTaskTranscriptEnabled(), true);
				assert.equal(poolSessionReadEnabled(), true);
				assert.equal(ticketRunsOnMainHarness(NEW_HOST_TICKET, { workRoot }), false);
				const host = await project(HOST_TICKET);
				assert.ok(host.ok);
				assert.deepEqual(
					host.messages.map((message) => message.text),
					["host 开始", "host 完成"],
				);
				const pool = await project(POOL_TICKET);
				assert.ok(pool.ok);
				assert.deepEqual(
					pool.messages.map((message) => message.text),
					["pool 完成"],
				);
				// 已有显式 store:"main" 的票仍返回 main_store（投影不适用），与开关无关。
				assert.deepEqual(await project(MAIN_TICKET), {
					ok: false,
					reason: "main_store",
					tasks: 0,
				});
			},
		);

		// 4. host-main + pool off：host 投影逐字不变；pool 票按配置回退。
		await withEnv(
			{ TASK_SESSION_UNIFY: "host-main", TASK_SESSION_POOL_READ: "off" },
			async () => {
				assert.equal(taskSessionUnifyMode(), "host-main");
				assert.equal(hostMainExecutionEnabled(), true);
				assert.equal(hostTaskTranscriptEnabled(), true);
				assert.equal(poolSessionReadEnabled(), false);
				assert.equal(ticketRunsOnMainHarness(NEW_HOST_TICKET, { workRoot }), true);
				const host = await project(HOST_TICKET);
				assert.deepEqual(host, hostUnderDefault, "host 投影与 pool 开关无关");
				assert.deepEqual(await project(POOL_TICKET), {
					ok: false,
					reason: "pool_read_disabled",
					tasks: 1,
				});
				assert.deepEqual(await project(MAIN_TICKET), {
					ok: false,
					reason: "main_store",
					tasks: 0,
				});
			},
		);

		// 每请求现读：同一个进程里改 env，下一次调用立即换行为。
		await withEnv(
			{ TASK_SESSION_UNIFY: "off", TASK_SESSION_POOL_READ: "on" },
			async () => {
				assert.equal((await project(POOL_TICKET)).ok, false);
				process.env.TASK_SESSION_UNIFY = "host-main";
				const pool = await project(POOL_TICKET);
				assert.ok(pool.ok, "改 env 后不用重启");
				process.env.TASK_SESSION_UNIFY = "";
				assert.deepEqual(await project(POOL_TICKET), {
					ok: false,
					reason: "switch_off",
					tasks: 0,
				});
			},
		);
	});
});

// ── 非法值在项目层也按 off ────────────────────────────────────────────────

test("非法 / 空串在项目层按 off：host 票 switch_off、pool 票不读", async () => {
	await withTempDir(async (dir) => {
		const hostDbDir = join(dir, "worker-host");
		const poolDbDir = join(dir, "worker-pool");
		mkdirSync(hostDbDir, { recursive: true });
		mkdirSync(poolDbDir, { recursive: true });
		const hostIds = await seedDurableDb(join(hostDbDir, "host.sqlite"), [
			[{ kind: "user", text: "host", at: 1000 }],
		]);
		const poolIds = await seedDurableDb(join(poolDbDir, "pool-0.sqlite"), [
			[{ kind: "assistant", text: "pool", at: 1000 }],
		]);
		const workRoot = join(dir, "runs");
		seedTicket(workRoot, HOST_TICKET, {
			employee: "host",
			tasks: [{ dir: "01-task", session: { conversationId: hostIds[0], store: "host" } }],
		});
		seedTicket(workRoot, POOL_TICKET, {
			employee: "pool",
			tasks: [{ dir: "01-task", session: { conversationId: poolIds[0], poolIndex: 0 } }],
		});

		for (const bad of ["", "  ", "junk", "host_read"]) {
			await withEnv(
				{ TASK_SESSION_UNIFY: bad, TASK_SESSION_POOL_READ: "on" },
				async () => {
					assert.deepEqual(
						await projectTaskTranscript({
							workRoot,
							ticketId: HOST_TICKET,
							hostDbDir,
							poolDbDir,
							displayMessages: [],
						}),
						{ ok: false, reason: "switch_off", tasks: 0 },
						`${JSON.stringify(bad)} 应按 off`,
					);
				},
			);
		}

		// pool 开关非法值 = 关；host 票不受影响。
		await withEnv(
			{ TASK_SESSION_UNIFY: "host-main", TASK_SESSION_POOL_READ: "junk" },
			async () => {
				const host = await projectTaskTranscript({
					workRoot,
					ticketId: HOST_TICKET,
					hostDbDir,
					poolDbDir,
					displayMessages: [],
				});
				assert.ok(host.ok);
				assert.deepEqual(
					await projectTaskTranscript({
						workRoot,
						ticketId: POOL_TICKET,
						hostDbDir,
						poolDbDir,
						displayMessages: [],
					}),
					{ ok: false, reason: "pool_read_disabled", tasks: 1 },
				);
			},
		);
	});
});
