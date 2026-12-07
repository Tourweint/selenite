/**
 * 探针临时目录（2026-12-06 P2）。
 *
 * 探针自己的库 / JSON / 工作区一律落 `os.tmpdir()`，不再往仓库 `.data/` 里堆
 * `probe-*` 残留。进程退出时尽力递归删除；Windows 上句柄未释放会删不掉，
 * 此时留给系统临时目录清理（不影响探针结论）。
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const created: string[] = [];

/** 建一个本次探针专用的临时目录（已存在则不会重复使用）。 */
export function probeTempDir(name: string): string {
	const dir = mkdtempSync(join(tmpdir(), `lifediary-${name}-`));
	created.push(dir);
	return dir;
}

/** 显式清理（可选）；退出钩子也会再兜一次。 */
export function cleanupProbeTempDirs(): void {
	for (const dir of created.splice(0)) {
		try {
			rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
		} catch {
			/* Windows 上可能还有子进程持有句柄；留给系统清理 */
		}
	}
}

process.once("exit", cleanupProbeTempDirs);
