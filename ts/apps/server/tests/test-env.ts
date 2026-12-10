/**
 * 全量单测的 live 数据隔离（2026-12-09）。
 *
 * 用法：`tsx --test --import ./tests/test-env.ts ...`（`package.json` 的 `test` 脚本已带上）。
 * `--import` 在测试文件里任何被测模块加载之前执行，并且会被 `node --test` 的子进程继承——
 * 每个测试文件一个独立进程、一个独立临时目录，互不串写。
 *
 * 只补「没设」的：测试文件自己把路径指到别处的，不覆盖（它们在自己文件里赋值，晚于本文件）。
 * 目录不清理：里面全是本进程产物，留着便于失败后翻库，重启自然回收。
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = mkdtempSync(join(tmpdir(), "lifediary-test-"));

/** env 名 → 临时目录里的落点。列的都是默认落在仓库 `.data/` 的存储。 */
const ISOLATED: Record<string, string> = {
	LIFEDIARY_DB_PATH: "lifediary.sqlite",
	DELEGATIONS_DB_PATH: "delegations.sqlite",
	MEMORY_DB_PATH: "memory.db",
	COMPACTION_ARCHIVE_DB_PATH: "compaction-archive.sqlite",
	AGENT_SKILL_USAGE_PATH: "skill-usage.json",
	ROUTINES_STATE_PATH: "routines.json",
	PARTNER_HOMES_ROOT: "partner-homes",
	AGENT_DB_PATH: "agent.sqlite",
	PARTNERS_DB_PATH: "partners.sqlite",
	PAIRING_STORE_PATH: "pairing.json",
	// 同类的旁路目录：默认也落在 `.data/`，跑全量时会追加写。
	TASK_WORK_DIR: "task-work",
	PERSONA_EXPORT_DIR: "persona-export",
};

for (const [key, name] of Object.entries(ISOLATED)) {
	// 空串等价于没设（源码里都是 `env?.trim() || 默认值`）。
	if (!process.env[key]?.trim()) process.env[key] = join(ROOT, name);
}
