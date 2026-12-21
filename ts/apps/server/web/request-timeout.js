/**
 * request() 的可选超时参数解析（2026-12-20）。
 *
 * init 里的 timeoutMs 只给 request() 自己用，不透传给 fetch；缺省 5000ms。
 * 抽成纯函数便于 node --test 直接断言。
 */

export const DEFAULT_REQUEST_TIMEOUT_MS = 5000;

export function parseRequestInit(init = {}) {
  const { timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS, ...fetchInit } = init ?? {};
  return { timeoutMs, fetchInit };
}
