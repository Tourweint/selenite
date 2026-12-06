/**
 * 压缩摘要归档 store 的进程内登记（2026-12-05 P2b）。
 *
 * 为什么单独一层：注入 provider 在 `lifecycle-injections.ts` 注册表里，而 store 的装配 /
 * 关闭在 `lifecycle-harness.ts`；后者已经 import 前者（`lifecycleMessageProviders`），
 * 反向 import 会成环。这里只存一个引用，不 import harness，也不 import 任何注入模块。
 *
 * 约定：
 *  - 生产由 `index.ts` 建 store 后经 harness 的 `setCompactionArchiveStore` 注入；
 *  - 测试 / 探针传 `null` 卸载（`close` 由持有方负责，本层不关库）；
 *  - 读取方必须按"可能为 null"处理，拿不到就整块不启用（fail-open）。
 */

import type { CompactionArchiveStore } from "../compaction-archive.ts";

let current: CompactionArchiveStore | null = null;

/** 注入 / 卸载 store（不关库；关库仍由 `closeCompactionArchiveStore` 负责）。 */
export function setCompactionArchiveStore(store: CompactionArchiveStore | null): void {
	current = store;
}

/** 当前已注入的 store；未注入 / 已关闭返回 null。 */
export function getCompactionArchiveStore(): CompactionArchiveStore | null {
	return current;
}
