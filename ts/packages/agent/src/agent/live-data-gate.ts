/**
 * 测试进程不许打开仓库真实的会话库（2026-12-07，方案《会话库编号冲突》D1）。
 *
 * 为什么：单测没隔离会话库时，`pnpm test` 的 cwd 是 `ts/apps/server`，默认相对路径
 * `.data/agent.sqlite` 就是 live 库——每跑一遍都在测试进程里往 live 库写。pi-durable 的
 * 记录编号是「每个存储实例一份内存计数器」，两个进程共用一个库就会撞号
 * （`ID N already belongs to entry`），live 服务的下一条消息直接失败。
 * 2026-12-06 实测：`delegation-api.test.ts` 的回话用例每跑一遍写 3 笔（live 会话 5535 / 5616）。
 *
 * 规则：三条同时成立才拦——
 *   ① 是测试进程：`NODE_TEST_CONTEXT` 非空（`node --test` 的子进程自带，2026-12-06 实测 `child-v8`）；
 *   ② 要打开的是默认相对路径：`AGENT_DB_PATH` 没显式设，**或者**实际库路径仍是默认值
 *      （`shared.ts` 的 `DB_PATH` 是模块加载时捕获的常量，事后才改 env 改不了它，照样会打开
 *      live 库；显式把 `AGENT_DB_PATH` 指回默认值同理，要访问真实数据请走 ③ 的豁免）；
 *   ③ 没有豁免：`LIFEDIARY_ALLOW_LIVE_DATA` 不是 true / 1 / on。
 *
 * 开关只认 env、不进插件清单：这是机制 / 回滚微开关，不是「用户认得出的功能有没有」
 * （口径见 `docs/基线文档/接口-端点7-权限技能与开关.md` §2.20）。也刻意不用
 * `flagEnabled()`——它只认 plugins.json 里登记过的键，未登记的键一律回 false，
 * 豁免开关会永远打不开（同 `chatRetryEnabled()` 的读法）。
 *
 * 纯函数、零 IO：`openHarness()` 把 `process.env` / `DB_PATH` / cwd 传进来，单测直接喂入参。
 * 文案只含路径与开关名，不含任何密钥。
 */

import { resolve } from "node:path";

type Env = Record<string, string | undefined>;

/** 与 `shared.ts` 里 `DB_PATH` 的默认值同字面量（相对 cwd；cwd 是 `ts/apps/server` 时就是 live 库）。 */
export const DEFAULT_AGENT_DB_PATH = ".data/agent.sqlite";

/** 豁免开关名。 */
export const ALLOW_LIVE_DATA_ENV = "LIFEDIARY_ALLOW_LIVE_DATA";

/** 拦下时错误文案的稳定前缀（日志 / 单测按它认）。 */
export const LIVE_DATA_GATE_ERROR_PREFIX = "test_live_data_blocked:";

export interface LiveDataGateInput {
	env: Env;
	/** 实际要打开的库路径（`shared.ts` 导出的 `DB_PATH`，模块加载时捕获）。 */
	dbPath: string;
	/** 解析相对路径用的工作目录（只进文案）。 */
	cwd: string;
}

export type LiveDataGateVerdict = { ok: true } | { ok: false; reason: string };

/** 是不是 `node --test` 起的测试进程。 */
export function isTestProcess(env: Env): boolean {
	return Boolean((env.NODE_TEST_CONTEXT ?? "").trim());
}

/** `LIFEDIARY_ALLOW_LIVE_DATA`：只有 true / 1 / on 才算豁免（观望型 opt-in，拼错不豁免）。 */
export function liveDataAllowed(env: Env): boolean {
	const raw = (env[ALLOW_LIVE_DATA_ENV] ?? "").trim().toLowerCase();
	return raw === "true" || raw === "1" || raw === "on";
}

/**
 * 判定：放行回 `{ ok: true }`；拦下回 `{ ok: false, reason }`（`reason` 是完整文案）。
 * 不抛、不读盘，同类输入永远同类输出。
 */
export function liveDataGateVerdict(input: LiveDataGateInput): LiveDataGateVerdict {
	if (!isTestProcess(input.env)) return { ok: true };
	if (liveDataAllowed(input.env)) return { ok: true };
	const raw = (input.env.AGENT_DB_PATH ?? "").trim();
	const explicit = raw !== "";
	const onDefaultPath = input.dbPath === DEFAULT_AGENT_DB_PATH;
	if (explicit && !onDefaultPath) return { ok: true };
	return { ok: false, reason: renderReason(input, explicit ? raw : null) };
}

/** `openHarness()` 第一行调用：拦下就抛，库、MCP 子进程什么都还没拉起。 */
export function assertLiveDataAllowed(input: LiveDataGateInput): void {
	const verdict = liveDataGateVerdict(input);
	if (!verdict.ok) throw new Error(verdict.reason);
}

function renderReason(input: LiveDataGateInput, explicitPath: string | null): string {
	const absolute = resolve(input.cwd, input.dbPath);
	let where: string;
	if (explicitPath === null) {
		where =
			`要打开的库：${absolute}（AGENT_DB_PATH 没设，用的是默认相对路径 ${DEFAULT_AGENT_DB_PATH}，` +
			`相对工作目录 ${input.cwd}）`;
	} else {
		where =
			`要打开的库：${absolute}（AGENT_DB_PATH=${explicitPath}，但实际库路径仍是默认的 ${DEFAULT_AGENT_DB_PATH}` +
			`——要么显式指回了它，要么 env 是在被测模块加载之后才改的，库路径在加载时就定了）`;
	}
	const fix =
		"把 AGENT_DB_PATH 指到临时目录下的库文件（例如系统临时目录里的 agent.sqlite），并在被测模块加载之前设好";
	return (
		`${LIVE_DATA_GATE_ERROR_PREFIX} 测试进程不许打开仓库真实的会话库。${where}。` +
		`处置：${fix}；确实需要访问真实数据时设 ${ALLOW_LIVE_DATA_ENV}=1。`
	);
}
