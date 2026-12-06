/**
 * run 身份键的旧入口（B7）。
 *
 * 实现已下沉 `delegation-vocab.ts`：agent 域（回合上限计数）与 delegation 域都要用，
 * 放在任一侧都会造成反向依赖。本文件只做再导出，保持既有引用路径不变。
 */

export { runIdentityKey } from "./delegation-vocab.ts";
