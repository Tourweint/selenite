/**
 * 探针进程的环境前置：必须在任何 src 模块求值前设好 durable 库路径。
 *
 * `src/agent/shared.ts` 的 `DB_PATH` 是模块级常量；本探针在 §18 直接 import
 * lifecycle/session 做内→外 id 映射。若等到 §18 才设 AGENT_DB_PATH，顶部静态
 * import 早已把 DB_PATH 固化成默认的 .data/agent.sqlite（读到真实库且映射为空）。
 * 本文件由 http.probe.ts 在 test-support import 之前静态引入。
 *
 * 2026-12-06 P2：探针库落 os.tmpdir()，不碰仓库 `.data/`。
 */
import { join } from "node:path";
import { probeTempDir } from "../probe-temp.ts";

export const HTTP_PROBE_TMP = probeTempDir("http");
process.env.AGENT_DB_PATH = join(HTTP_PROBE_TMP, "probe-http.sqlite");
