/**
 * 执行器与 MCP 管理工具（2026-12-05 方案「执行器与 MCP 管理工具」§三 / §五）。
 *
 * 用户口径是「对话工具优先」：扫描 / 添加 / 移除 / 测试都做成总管可调用的工具，
 * 用户在对话里说一句，模型去列候选、确认后写入。设置页只保留列表与确认。
 *
 * 三条边界（别在调用方另抄一份）：
 *   - **执行器只做浅检测**：`executor_scan` 只解析可执行文件路径（profile / env / PATH /
 *     已知安装目录），不跑 `--version`、不起进程；版本与模型探测仍在设置页。
 *   - **MCP 不做扫描**：只管理已配置的服务，不扫安装包 / 端口 / 进程，不自动读客户端配置。
 *   - **校验复用后端同一份函数**：执行器走 `parseCustomExecutorInput` / `with*Executor` /
 *     `writeExecutorConfigFull`；MCP 走 `validateMcpServerEntry` / `writeMcpConfig` /
 *     `resolveMcpServerValues`。工具层不另写一套，模型绕不过校验。
 *
 * 安全口径（方案 §七）：5 个写工具都会新增可执行命令定义或外部连接 / 本机子进程，
 * 因此能力声明为 destructive + external + critical，由 `approval-policy.ts` / `agent/policy.ts`
 * 统一拦 / 问；本模块不做权限判定。
 *
 * 依赖方向：本模块不 import tools.ts（避免环），也不 import agent/。需要装配期才知道的
 * 状态（MCP 已挂工具）通过 `mcpPayload()` 读取，它是 HTTP GET 的同一份投影。
 */
import { Type } from "@earendil-works/pi-ai";
import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import {
	parseCustomExecutorInput,
	withCustomExecutor,
	withLoadedExecutor,
	withoutCustomExecutor,
	withoutLoadedExecutor,
} from "./custom-executor.ts";
import {
	EXECUTOR_KINDS,
	executorConfigEnabled,
	executorCustomEnabled,
	executorPluginsEnabled,
	executorView,
	isKnownExecutorId,
	readExecutorConfig,
	writeExecutorConfigFull,
	type ExecutorConfig,
} from "./executor-config.ts";
import { detectLocalClis, type LocalCliDetection } from "./executor-doctor.ts";
import { mcpPayload } from "./mcp-api.ts";
import { probeMcpServer, type McpProbeResult } from "./mcp-client.ts";
import {
	mcpEnabled,
	readMcpConfig,
	resolveMcpServerValues,
	validateMcpServerEntry,
	writeMcpConfig,
	type McpServerConfig,
	type McpValidationError,
} from "./mcp-config.ts";
import { encodeToolResult, err, ok, type ToolResult } from "@lifediary/tools";

/** 与 tools.ts / admin-tools.ts 的同名局部 helper 同形（3 行，不值得反向 import 造环）。 */
function textToolResult<T>(value: ToolResult<T>) {
	return { output: [{ type: "text" as const, text: encodeToolResult(value) }] };
}

/** 工具工厂注入点：测试用假探测，生产走真实实现。 */
export interface SettingsToolDeps {
	/** 测试注入：缺省 `detectLocalClis`。 */
	detect?: typeof detectLocalClis;
	/** 测试注入：缺省 `probeMcpServer`。 */
	probeMcp?: typeof probeMcpServer;
	/** 显式 env（测试 / 多实例）；缺省执行期读 `process.env`。 */
	env?: NodeJS.ProcessEnv;
	/** 装配过滤：执行器工具是否上架（缺省 true；tools.ts 按 EXECUTOR_CONFIG 传）。 */
	includeExecutor?: boolean;
	/** 装配过滤：MCP 工具是否上架（缺省 true；tools.ts 按 MCP_ENABLED 传）。 */
	includeMcp?: boolean;
}

/** 运行时 / 部署形态：不能通过加载 / 卸载改。 */
const FIXED_EXECUTOR_IDS = new Set(["pool", "host", "phone", "mcp"]);

const MCP_FIELDS = [
	"command",
	"args",
	"cwd",
	"env",
	"url",
	"headers",
	"enabled",
	"access",
	"connectTimeoutMs",
	"callTimeoutMs",
	"includeTools",
	"appendTools",
	"criticalTools",
] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function asId(raw: unknown): string {
	return typeof raw === "string" ? raw.trim().toLowerCase() : "";
}

/** 工具层与端点同一句文案（端点原样 400）。 */
function configDisabled() {
	return textToolResult(
		err("executor_disabled", "派活设置已关闭（EXECUTOR_CONFIG=false），当前值由 .env 决定。"),
	);
}

function pluginsDisabled() {
	return textToolResult(
		err("plugins_disabled", "执行器插件已关闭（EXECUTOR_PLUGINS=false），回到静态清单。"),
	);
}

function customDisabled() {
	return textToolResult(err("custom_disabled", "自定义执行器已关闭（EXECUTOR_CUSTOM=false）。"));
}

function mcpDisabled() {
	return textToolResult(err("mcp_disabled", "MCP 已关闭（MCP_ENABLED=false）。"));
}

/** `bin` 校验：≤512、不含 NUL（与 `parseExecutorInput` / load 端点同一把尺子）。 */
function readBin(raw: unknown): { ok: true; bin?: string } | { ok: false; message: string } {
	if (raw === undefined || raw === null) return { ok: true };
	if (typeof raw !== "string") return { ok: false, message: "bin 必须是字符串。" };
	const bin = raw.trim();
	if (!bin) return { ok: true };
	if (bin.length > 512) return { ok: false, message: "bin 太长（≤512 字符）。" };
	if (bin.includes("\u0000")) return { ok: false, message: "bin 不能包含 NUL。" };
	return { ok: true, bin };
}

/** 写盘后的执行器摘要：employee / loaded + 目标项（自定义项带完整定义）。 */
function executorSummary(config: ExecutorConfig, targetId: string | undefined, env: NodeJS.ProcessEnv) {
	const view = executorView(env);
	const target = targetId ? view.kinds.find((kind) => kind.id === targetId) : undefined;
	return {
		employee: config.employee,
		loaded: [...config.loaded],
		...(target ? { target } : {}),
	};
}

/** 自定义 id 的保留集：内置清单 + 现有自定义 id（与 HTTP 创建端点同源）。 */
function reservedCustomIds(config: ExecutorConfig): string[] {
	return [...EXECUTOR_KINDS, ...config.custom.map((def) => def.id)];
}

/** 读已保存配置并为 mcp_add / mcp_remove 的整份写准备 `{id: raw}`。 */
function savedMcpServers(env: NodeJS.ProcessEnv): Record<string, unknown> {
	const config = readMcpConfig(env);
	const out: Record<string, unknown> = {};
	for (const server of config.servers) out[server.id] = { ...server };
	return out;
}

/** 校验错误拼成可读 message：只回字段名与说明，不回 env / headers 的值。 */
function mcpValidationMessage(errors: McpValidationError[]): string {
	const parts = errors.map((entry) => `${entry.field}：${entry.message}`);
	return parts.length > 0 ? `配置不合法：${parts.join("；")}` : "配置不合法。";
}

/** 草稿里是否出现了掩码 `***`（无法还原，工具层直接拒绝）。 */
function hasMaskedValues(raw: unknown): boolean {
	if (!isRecord(raw)) return false;
	for (const field of ["env", "headers"] as const) {
		const values = raw[field];
		if (isRecord(values) && Object.values(values).some((value) => value === "***")) {
			return true;
		}
	}
	return false;
}

/** 探测结果统一成工具 data（连接失败也是可预期的测试结果，不走 err）。 */
function probeData(result: McpProbeResult) {
	return {
		ok: result.ok,
		toolCount: result.toolCount,
		tools: result.tools.map((tool) => ({ name: tool.name, description: tool.description })),
		durationMs: result.durationMs,
		...(result.error === null ? {} : { error: result.error }),
	};
}

export function createSettingsTools(deps: SettingsToolDeps = {}): ToolRegistration[] {
	const tools: ToolRegistration[] = [];
	const useEnv = () => deps.env ?? process.env;

	const scanner: typeof detectLocalClis = deps.detect ?? detectLocalClis;
	const probe: typeof probeMcpServer = deps.probeMcp ?? probeMcpServer;

	/* ── 执行器 ─────────────────────────────────────────────── */

	if (deps.includeExecutor !== false) {
		tools.push(
			defineTool({
				name: "executor_scan",
				description:
					"扫描本机可用的派活执行器（CLI）。只做浅检测：解析可执行文件路径与已加载状态，" +
					"不跑 --version、不起进程、不探测模型。pool / host 是本机运行时，不在扫描结果里。" +
					"scope=unloaded 只列还没加载的条目。问「本机有哪些 CLI / 哪个还没加进来」时先调它。",
				parameters: Type.Object({
					scope: Type.Optional(
						Type.Union([Type.Literal("all"), Type.Literal("unloaded")], {
							description: "all（默认）= 全部；unloaded = 只列未加载的条目",
						}),
					),
				}),
				execute: async (args) => {
					const env = useEnv();
					const scope = args.scope ?? "all";
					if (scope !== "all" && scope !== "unloaded") {
						return textToolResult(err("bad_request", "scope 只能是 all 或 unloaded。"));
					}
					const config = readExecutorConfig(env);
					const view = executorView(env);
					let detected: LocalCliDetection[];
					try {
						detected = scanner(env, { config });
					} catch (error) {
						const detail = error instanceof Error ? error.message : String(error);
						return textToolResult(
							err("scan_failed", `扫描失败：${detail.slice(0, 200)}`, "可稍后重试，或去设置页手动扫描。"),
						);
					}
					const kinds = detected
						.filter((entry) => scope === "all" || !entry.loaded)
						.map((entry) => {
							const info = view.kinds.find((kind) => kind.id === entry.id);
							const custom =
								entry.origin === "custom"
									? config.custom.find((def) => def.id === entry.id)
									: undefined;
							return {
								id: entry.id,
								label: entry.label,
								origin: entry.origin,
								loaded: entry.loaded,
								selectable: info?.selectable ?? false,
								detected: entry.detected,
								path: entry.path,
								source: entry.source,
								requiresBin: entry.requiresBin,
								...(custom ? { custom } : {}),
							};
						});
					return textToolResult(
						ok({
							enabled: executorConfigEnabled(env),
							employee: view.employee,
							plugins: executorPluginsEnabled(env),
							customEnabled: executorCustomEnabled(env),
							kinds,
							customs: executorCustomEnabled(env) ? config.custom : [],
						}),
					);
				},
			}),
		);

		tools.push(
			defineTool({
				name: "executor_add",
				description:
					"把一个执行器加入「已加载」并可选设为派活默认。两种用法：" +
					"① 给 id（内置 CLI 或已存在的自定义 id）→ 加载它，Qoder 可带 bin 指定可执行路径；" +
					"② 给 custom 定义 → 校验后创建自定义 CLI 并自动加载（形状与设置页「自定义 CLI」一致：" +
					"label / command / args / promptMode / modelArgs / permissions / output / models / doctorArgs / timeoutS / stdout）。" +
					"setDefault=true 顺带把派活默认切到它。pool / host / phone / mcp 是运行时或部署形态，不能这样添加。" +
					"这是特权操作，会新增可执行命令定义；确认用户确实要加再调用，别替用户猜。",
				parameters: Type.Object({
					id: Type.Optional(
						Type.String({ description: "执行器 id（内置 CLI 或已存在的自定义 id）；给 custom 时忽略" }),
					),
					bin: Type.Optional(
						Type.String({ description: "可执行文件路径覆盖（主要给 Qoder）；≤512 字符，不含 NUL" }),
					),
					custom: Type.Optional(
						Type.Record(Type.String(), Type.Unknown(), {
							description: "自定义 CLI 定义对象；与 POST /api/v1/agent/executor/custom 的请求体一致",
						}),
					),
					setDefault: Type.Optional(
						Type.Boolean({ description: "true = 同时把派活默认切到这个执行器" }),
					),
				}),
				execute: async (args) => {
					const env = useEnv();
					if (!executorConfigEnabled(env)) return configDisabled();
					if (!executorPluginsEnabled(env)) return pluginsDisabled();
					const config = readExecutorConfig(env);
					const setDefault = args.setDefault === true;
					const rawCustom = args.custom;

					if (rawCustom !== undefined && rawCustom !== null) {
						if (!executorCustomEnabled(env)) return customDisabled();
						const parsed = parseCustomExecutorInput(rawCustom, {
							reservedIds: reservedCustomIds(config),
						});
						if (!parsed.ok) {
							return textToolResult(
								err("bad_request", `自定义执行器不合法：${parsed.message}`),
							);
						}
						let next = withCustomExecutor(config, parsed.value);
						if (setDefault) next = { ...next, employee: parsed.value.id };
						let saved: ExecutorConfig;
						try {
							saved = writeExecutorConfigFull(next, env);
						} catch (error) {
							const detail = error instanceof Error ? error.message : String(error);
							return textToolResult(err("write_failed", `执行器配置没存成：${detail}`));
						}
						return textToolResult(ok(executorSummary(saved, parsed.value.id, env)));
					}

					const id = asId(args.id);
					if (!id) {
						return textToolResult(
							err("bad_request", "id 不能为空。", "给内置执行器 id，或用 custom 定义一个新 CLI。"),
						);
					}
					if (FIXED_EXECUTOR_IDS.has(id)) {
						return textToolResult(
							err("bad_request", `${id} 是运行时或部署形态，不能这样添加。`),
						);
					}
					if (!isKnownExecutorId(id, env, config)) {
						return textToolResult(
							err("unknown_executor", `未知执行器 ${id}。`, "先用 executor_scan 看有哪些可选，或用 custom 新建。"),
						);
					}
					if (
						!executorCustomEnabled(env) &&
						config.custom.some((def) => def.id === id)
					) {
						return customDisabled();
					}
					const binResult = readBin(args.bin);
					if (!binResult.ok) {
						return textToolResult(err("bad_request", binResult.message));
					}
					let next = withLoadedExecutor(config, id, binResult.bin);
					if (setDefault) next = { ...next, employee: id };
					let saved: ExecutorConfig;
					try {
						saved = writeExecutorConfigFull(next, env);
					} catch (error) {
						const detail = error instanceof Error ? error.message : String(error);
						return textToolResult(err("write_failed", `执行器配置没存成：${detail}`));
					}
					return textToolResult(ok(executorSummary(saved, id, env)));
				},
			}),
		);

		tools.push(
			defineTool({
				name: "executor_remove",
				description:
					"把一个执行器从「已加载」移除，或删除自定义 CLI 的定义。" +
					"默认只卸载：profile（模型 / 权限 / 路径）保留，下次加回来不用重填；" +
					"若它正是派活默认，自动回落到执行器池。自定义条目加 deleteCustom=true 才连定义一起删。" +
					"pool / host / phone / mcp 不能移除。会改派活设置，确认用户确实要删再调用。",
				parameters: Type.Object({
					id: Type.String({ description: "要移除的执行器 id" }),
					deleteCustom: Type.Optional(
						Type.Boolean({
							description: "仅对自定义执行器有效：true = 连定义一起删；默认 false 只卸载",
						}),
					),
				}),
				execute: async (args) => {
					const env = useEnv();
					if (!executorConfigEnabled(env)) return configDisabled();
					if (!executorPluginsEnabled(env)) return pluginsDisabled();
					const id = asId(args.id);
					if (!id) return textToolResult(err("bad_request", "id 不能为空。"));
					if (FIXED_EXECUTOR_IDS.has(id)) {
						return textToolResult(
							err("bad_request", `${id} 是运行时或部署形态，不能移除。`),
						);
					}
					const config = readExecutorConfig(env);
					if (!isKnownExecutorId(id, env, config)) {
						return textToolResult(
							err("unknown_executor", `未知执行器 ${id}。`, "先用 executor_scan 确认 id。"),
						);
					}
					const isCustom = config.custom.some((def) => def.id === id);
					const deleteCustom = args.deleteCustom === true && isCustom;
					if (deleteCustom && !executorCustomEnabled(env)) return customDisabled();
					const next = deleteCustom
						? withoutCustomExecutor(config, id)
						: withoutLoadedExecutor(config, id);
					let saved: ExecutorConfig;
					try {
						saved = writeExecutorConfigFull(next, env);
					} catch (error) {
						const detail = error instanceof Error ? error.message : String(error);
						return textToolResult(err("write_failed", `执行器配置没存成：${detail}`));
					}
					return textToolResult(
						ok({
							employee: saved.employee,
							loaded: [...saved.loaded],
							removed: id,
							deletedCustom: deleteCustom,
						}),
					);
				},
			}),
		);
	}

	/* ── MCP ────────────────────────────────────────────────── */

	if (deps.includeMcp !== false) {
		tools.push(
			defineTool({
				name: "mcp_list",
				description:
					"列出已配置的 MCP 服务及其状态：是否启用、读写权限档、连接状态、挂上的工具数。" +
					"只回配置与状态，不回 env / headers 的真实值（密钥不下发）。" +
					"MCP 不做扫描：这里只列已经保存的服务；要加新服务用 mcp_add 或让用户在设置页填。",
				parameters: Type.Object({}),
				execute: async () => {
					const env = useEnv();
					const payload = mcpPayload({ env });
					return textToolResult(
						ok({
							enabled: payload.enabled,
							restartPending: payload.restartPending,
							applied: payload.applied,
							servers: payload.servers.map((server) => ({
								id: server.id,
								transport: server.transport,
								enabled: server.enabled,
								access: server.access,
								status: server.status,
								toolCount: server.toolCount,
								tools: server.tools.map((tool) => ({
									name: tool.name,
									description: tool.description,
								})),
								error: server.error,
								...(server.command ? { command: server.command } : {}),
								...(server.url ? { url: server.url } : {}),
							})),
						}),
					);
				},
			}),
		);

		tools.push(
			defineTool({
				name: "mcp_add",
				description:
					"新增或整体替换一条 MCP 服务配置（按 id upsert），保存后需重启服务生效。" +
					"transport=stdio 要 command（可带 args / cwd / env），transport=http 要 url（可带 headers）。" +
					"敏感值优先写 ${ENV_VAR} 占位符（连接时从服务端环境变量展开），不要把明文密钥写进工具参数；" +
					"必须给明文时，它和设置页一样会落在 .data/mcp.json。access=read 表示只读工具，" +
					"write 表示写类工具（会进审批）。appendTools 里的工具按「只追加」对待：非只读、非破坏、免审批。" +
					"已有同 id 会被整体替换；env / headers 的值给 *** 表示保留旧值。" +
					"这是特权操作（新增外部连接 / 本机子进程），确认用户确实要加再调用。",
				parameters: Type.Object({
					id: Type.String({
						description: "服务 id：小写字母 / 数字开头，可含 _ -，最多 32 字符",
					}),
					transport: Type.Union([Type.Literal("stdio"), Type.Literal("http")], {
						description: "stdio = 本机子进程；http = 远程 HTTP 服务",
					}),
					command: Type.Optional(Type.String({ description: "stdio：启动命令（文件名或绝对路径）" })),
					args: Type.Optional(Type.Array(Type.String(), { description: "stdio：命令参数" })),
					cwd: Type.Optional(Type.String({ description: "stdio：工作目录（必须是已存在的目录）" })),
					env: Type.Optional(
						Type.Record(Type.String(), Type.String(), {
							description: "stdio：追加环境变量；值支持 ${VAR}；*** 表示保留旧值",
						}),
					),
					url: Type.Optional(Type.String({ description: "http：服务 URL（http: / https:）" })),
					headers: Type.Optional(
						Type.Record(Type.String(), Type.String(), {
							description: "http：请求头；值支持 ${VAR}；*** 表示保留旧值",
						}),
					),
					enabled: Type.Optional(Type.Boolean({ description: "默认 true；false = 保存但不加载" })),
					access: Type.Optional(
						Type.Union([Type.Literal("read"), Type.Literal("write")], {
							description: "默认 write；read = 按只读工具对待",
						}),
					),
					connectTimeoutMs: Type.Optional(
						Type.Number({ description: "连接超时毫秒，3000–60000，默认 15000" }),
					),
					callTimeoutMs: Type.Optional(
						Type.Number({ description: "调用超时毫秒，1000–600000，默认 120000" }),
					),
					includeTools: Type.Optional(
						Type.Array(Type.String(), { description: "只挂列出的原工具名；空 = 全部" }),
					),
					appendTools: Type.Optional(
						Type.Array(Type.String(), {
							description:
								"按「只追加」对待的原工具名：非只读、非破坏、免审批（写外部库但不可撤销性低）；不参与过滤",
						}),
					),
					criticalTools: Type.Optional(
						Type.Array(Type.String(), {
							description:
								"按「高危」对待的原工具名：命中后标为破坏性 + critical，审批档为 ask-critical / ask-all 时会询问；不参与过滤",
						}),
					),
				}),
				execute: async (args) => {
					const env = useEnv();
					if (!mcpEnabled(env)) return mcpDisabled();
					const id = asId(args.id);
					if (!id) return textToolResult(err("bad_request", "id 不能为空。"));

					// 只把调用方显式给的字段交给校验；缺省值由 validateMcpServerEntry 补。
					const raw: Record<string, unknown> = { transport: args.transport };
					for (const field of MCP_FIELDS) {
						const value = args[field];
						if (value !== undefined) raw[field] = value;
					}
					const validated = validateMcpServerEntry(id, raw);
					if (!validated.server) {
						return textToolResult(
							err("bad_request", mcpValidationMessage(validated.errors)),
						);
					}

					const servers = savedMcpServers(env);
					servers[id] = raw;
					const written = writeMcpConfig({ servers }, env);
					if (!written.ok) {
						return textToolResult(err("bad_request", mcpValidationMessage(written.errors)));
					}
					return textToolResult(
						ok({ id, restartPending: true, message: "保存后需重启服务生效。" }),
					);
				},
			}),
		);

		tools.push(
			defineTool({
				name: "mcp_remove",
				description:
					"删除一条已保存的 MCP 服务配置，保存后需重启服务生效。" +
					"只删配置文件里的这一条，不碰其它服务；找不到 id 时回错误码、不改文件。" +
					"这是特权操作（移除外部连接 / 本机子进程），确认用户确实要删再调用。",
				parameters: Type.Object({
					id: Type.String({ description: "要删除的 MCP 服务 id" }),
				}),
				execute: async (args) => {
					const env = useEnv();
					if (!mcpEnabled(env)) return mcpDisabled();
					const id = asId(args.id);
					if (!id) return textToolResult(err("bad_request", "id 不能为空。"));
					const config = readMcpConfig(env);
					if (!config.servers.some((server) => server.id === id)) {
						return textToolResult(
							err("mcp_not_found", `没有找到 MCP 服务 ${id}。`, "先用 mcp_list 确认已保存的服务。"),
						);
					}
					const servers = savedMcpServers(env);
					delete servers[id];
					const written = writeMcpConfig({ servers }, env);
					if (!written.ok) {
						return textToolResult(err("bad_request", mcpValidationMessage(written.errors)));
					}
					return textToolResult(ok({ id, restartPending: true }));
				},
			}),
		);

		tools.push(
			defineTool({
				name: "mcp_test",
				description:
					"临时连接一条 MCP 服务并列出它会暴露的工具：不落盘、不注册工具，最多约 15 秒。" +
					"用 id 测已保存的服务（env / headers 里的 ${VAR} 会从服务端环境变量展开）；" +
					"或用 draft 测一条还没保存的配置。draft 里不能出现 *** 掩码（无法还原）——" +
					"要测已有服务请用 id。连接失败属于测试结果的一部分（回 ok=false + error），不是工具错误。" +
					"这会起子进程或出网，属于写类操作，确认用户要测再调用。",
				parameters: Type.Object({
					id: Type.Optional(Type.String({ description: "已保存的 MCP 服务 id" })),
					draft: Type.Optional(
						Type.Record(Type.String(), Type.Unknown(), {
							description: "还没保存的一条配置（形状同 mcp_add 的参数，不含 id）；与 id 二选一",
						}),
					),
				}),
				execute: async (args) => {
					const env = useEnv();
					if (!mcpEnabled(env)) return mcpDisabled();
					const id = asId(args.id);
					const draft = args.draft;
					if (!id && draft === undefined) {
						return textToolResult(
							err("bad_request", "要测什么？给 id（已保存服务）或 draft（草稿配置）。"),
						);
					}
					if (id && draft !== undefined) {
						return textToolResult(
							err("bad_request", "id 与 draft 只能给一个。", "测已保存的服务用 id，测草稿用 draft。"),
						);
					}

					let server: McpServerConfig;
					if (draft !== undefined) {
						if (!isRecord(draft)) {
							return textToolResult(err("bad_request", "draft 必须是对象。"));
						}
						if (hasMaskedValues(draft)) {
							return textToolResult(
								err(
									"bad_request",
									"草稿里的 *** 掩码无法还原，不能拿它起进程。",
									"要测已保存的服务请用 id；草稿请填真实值或 ${ENV_VAR} 占位符。",
								),
							);
						}
						const validated = validateMcpServerEntry("draft", draft);
						if (!validated.server) {
							return textToolResult(
								err("bad_request", mcpValidationMessage(validated.errors)),
							);
						}
						server = validated.server;
					} else {
						const config = readMcpConfig(env);
						const saved = config.servers.find((entry) => entry.id === id);
						if (!saved) {
							return textToolResult(
								err("mcp_not_found", `没有找到 MCP 服务 ${id}。`, "先用 mcp_list 确认。"),
							);
						}
						server = saved;
					}

					const resolved = resolveMcpServerValues(server, env);
					if (resolved.missing.length > 0) {
						return textToolResult(
							err(
								"mcp_missing_env",
								`缺少环境变量：${resolved.missing.join("、")}。`,
								"在服务端环境变量里补上，或把配置改成已存在的变量名。",
							),
						);
					}
					const withValues: McpServerConfig = {
						...server,
						env: resolved.env,
						headers: resolved.headers,
					};
					let result: McpProbeResult;
					try {
						result = await probe(withValues);
					} catch (error) {
						const detail = error instanceof Error ? error.message : String(error);
						return textToolResult(
							err("probe_failed", `连接测试失败：${detail.slice(0, 200)}`, "可稍后重试。"),
						);
					}
					return textToolResult(ok(probeData(result)));
				},
			}),
		);
	}

	return tools;
}
