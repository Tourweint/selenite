/**
 * 服务端错误日志的小工具（2026-12-08 kind 崩溃修复配套）。
 *
 * 只取 `Error.stack` 的第一条 `at ...` 帧，用来把崩溃钉到文件:行号。
 * 只进服务端日志：不落库、不下发客户端，也不含对话正文。
 */
export function firstStackFrame(error: unknown): string {
	if (!(error instanceof Error)) return "";
	const line = error.stack?.split("\n").find((row) => /^\s+at\s/.test(row));
	return line?.trim().replace(/^at\s+/, "") ?? "";
}
