/**
 * 文件检索只读工具（2026-12-01 系统工具面扩展 §5）
 *
 * 只做三件事：列目录（ls）、按通配符找文件（glob）、按正则搜内容（grep）。
 * 为什么自己写 glob 而不引第三方：规则只有 `*` / `**` / `?` 三种，多一个依赖就多一份
 * 供应链与打包负担；为什么不用 durable 的 CodingTools：那四个是「读写改跑」，没有检索面。
 *
 * 路径边界与 path-guard.ts 同口径：目标先按「绝对路径 / 首个根」解析，再用 realTargetOf()
 * 取真实落点（不存在的路径用最近的已存在祖先接回尾段），最后必须落在 roots 任一根内
 * （根自身也算）。roots 缺省取 workspaceRootsReal()，为空时回落 cwd。
 * access=full 时不做这层根目录边界判定（path-guard 对 read 类同样不限根），
 * 路径归一与存在性校验照旧。
 *
 * 依赖方向：只 import 工具契约、路径工具与项目根解析，不直接 import agent/
 * （避免 tools → file-tools → agent → lifecycle → tools 的环）。
 */

import { Type } from "typebox";
import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, isAbsolute, join, resolve } from "node:path";
import { realTargetOf } from "@lifediary/core/path-guard";
import { isInside, samePath } from "@lifediary/agent/project-types.ts";
import { workspaceRootsReal } from "@lifediary/agent/projects.ts";
import { encodeToolResult, err, ok, type ToolErr, type ToolResult } from "@lifediary/tools";

/** ls 一次最多列多少项（超出只截断展示，不报错）。 */
const LS_MAX_ENTRIES = 500;
/** glob 最多返回多少条（多收一条用于判断是否截断）。 */
const GLOB_MAX_RESULTS = 200;
/** grep 最多返回多少条命中。 */
const GREP_MAX_HITS = 50;
/** grep 跳过的单文件大小上限：1MB。 */
const GREP_MAX_FILE_BYTES = 1_048_576;
/** 二进制嗅探窗口：前 8KB 出现 NUL 即视为二进制。 */
const GREP_SNIFF_BYTES = 8_192;
/** grep 单行文本上限（含省略号）。 */
const GREP_TEXT_MAX = 300;
/** 递归遍历的目录项总上限，防病态目录树把工具拖死。 */
const WALK_MAX_ENTRIES = 20_000;
/** grep 最多扫多少个文件（命中上限之外的第二道刹车）。 */
const GREP_MAX_FILES = 5_000;

/**
 * glob / grep 的递归遍历跳过这些目录：体积大、几乎不可能有要找的内容。
 * ls 不跳过——它只列用户点名的这一层，跳过反而会让结果对不上。
 */
const SKIP_DIRS = new Set([
	"node_modules",
	".git",
	".data",
	".next",
	".nuxt",
	".output",
	".turbo",
	".cache",
	".parcel-cache",
	".venv",
	"venv",
	"__pycache__",
	"dist",
	"build",
	"out",
	"coverage",
	"target",
]);

/** 工具输出统一一行 JSON；与 query-tools.ts 的同名局部 helper 同形（3 行，不值得反向 import 造环）。 */
function textToolResult<T>(value: ToolResult<T>) {
	return { output: [{ type: "text" as const, text: encodeToolResult(value) }] };
}

/** 截到 max 字以内（省略号计入长度），去掉首尾空白。 */
function clip(text: string, max: number): string {
	const value = text.trim();
	return value.length > max ? `${value.slice(0, Math.max(0, max - 1))}…` : value;
}

const REGEX_SPECIALS = /[.+^${}()|[\]\\]/g;

/**
 * glob → 正则（口径：`**` → `.*`，`*` → `[^/]*`，`?` → `.`）。
 * Windows 下用户可能写反斜杠，先统一成 `/`；`./` 前缀没有语义，去掉。
 */
function globToRegExp(pattern: string): RegExp {
	const normalized = pattern.replace(/\\/g, "/").replace(/^\.\//, "");
	let source = "";
	for (let index = 0; index < normalized.length; index += 1) {
		const char = normalized[index] as string;
		if (char === "*") {
			if (normalized[index + 1] === "*") {
				// `**/` 匹配零层或多层目录：`**/*.md` 也要命中根目录下的 a.md。
				if (normalized[index + 2] === "/") {
					source += "(?:.*/)?";
					index += 2;
				} else {
					source += ".*";
					index += 1;
				}
			} else {
				source += "[^/]*";
			}
		} else if (char === "?") {
			source += ".";
		} else {
			source += char.replace(REGEX_SPECIALS, "\\$&");
		}
	}
	return new RegExp(`^${source}$`);
}

/** 不抛错的 stat：不存在 / 无权限都回 undefined，由调用方决定报什么错。 */
function statOf(path: string) {
	try {
		return statSync(path, { throwIfNoEntry: false });
	} catch {
		return undefined;
	}
}

/**
 * 广度优先遍历目录下的普通文件，顺序稳定（每层按名字排序）。
 * 符号链接不跟：既防目录环，也避免顺着链接搜到根外的目标。
 * visit 返回 false 表示提前停止。
 */
function walkFiles(
	rootAbs: string,
	visit: (relativePath: string, absolutePath: string) => boolean,
): void {
	const queue: Array<{ absolute: string; relative: string }> = [
		{ absolute: rootAbs, relative: "" },
	];
	let seen = 0;
	for (let index = 0; index < queue.length; index += 1) {
		const dir = queue[index];
		if (!dir) continue;
		let entries;
		try {
			entries = readdirSync(dir.absolute, { withFileTypes: true });
		} catch {
			// 某个子目录读不了（权限 / 竞态删除）不该拖垮整次检索。
			continue;
		}
		entries.sort((left, right) => left.name.localeCompare(right.name));
		for (const entry of entries) {
			seen += 1;
			if (seen > WALK_MAX_ENTRIES) return;
			const relativePath = dir.relative ? `${dir.relative}/${entry.name}` : entry.name;
			const absolutePath = join(dir.absolute, entry.name);
			if (entry.isDirectory()) {
				if (SKIP_DIRS.has(entry.name)) continue;
				queue.push({ absolute: absolutePath, relative: relativePath });
			} else if (entry.isFile()) {
				if (visit(relativePath, absolutePath) === false) return;
			}
		}
	}
}

export interface FileToolDeps {
	/**
	 * 可读根目录。给原始路径即可，内部统一 realpath；空数组 = 没有根，
	 * 按方案回落 cwd。缺省取 workspaceRootsReal()（主工作区 + 已登记项目根）。
	 */
	roots?: (conversationId?: number) => readonly string[];
	/** 相对路径的基准、以及根为空时的回落目录；缺省 process.cwd()。 */
	cwd?: (conversationId?: number) => string;
	/**
	 * 运行期权限档（2026-12-06）。`full` 时不做根目录边界判定，只保留路径归一与
	 * 存在性校验——与 path-guard 同口径（full 下 read 类不限根）。
	 * 传函数而不是值：档位可以在设置里随时切换，装配时快照会读到旧档。
	 */
	access?: () => "full" | "read-only" | "no-shell";
}

export function createFileTools(deps: FileToolDeps = {}): ToolRegistration[] {
	const cwdOf = (conversationId?: number): string => {
		const value = deps.cwd ? deps.cwd(conversationId)?.trim() ?? "" : "";
		return value || process.cwd();
	};

	const realRoot = (path: string): string => {
		try {
			return realpathSync(path);
		} catch {
			return resolve(path);
		}
	};

	/** 生效根集合（realpath 归一、去重）；一个都没有时只认 cwd，绝不放大范围。 */
	const effectiveRoots = (conversationId?: number): string[] => {
		const raw = deps.roots ? deps.roots(conversationId) : workspaceRootsReal();
		const roots: string[] = [];
		for (const item of raw) {
			if (typeof item !== "string" || !item.trim()) continue;
			const real = realRoot(item.trim());
			if (!roots.some((root) => samePath(root, real))) roots.push(real);
		}
		return roots.length ? roots : [realRoot(cwdOf())];
	};

	/**
	 * 把工具参数里的 path 解成真实落点并做边界检查。
	 * 省略 path = 首个根（根为空时 cwd）；相对路径按同一个基准解析。
	 */
	const resolveTarget = (
		raw: unknown,
		conversationId?: number,
	): { ok: true; target: string } | { ok: false; error: ToolErr } => {
		const roots = effectiveRoots(conversationId);
		const base = roots[0] as string;
		const requested = typeof raw === "string" ? raw.trim() : "";
		const candidate = requested ? (isAbsolute(requested) ? requested : resolve(base, requested)) : base;
		const target = realTargetOf(candidate);
		// 完全访问档与 path-guard 同口径：read 类工具不限根（2026-12-06）。
		// 回滚开关 AGENT_FULL_ACCESS_PATH_GUARD 只管 write/edit，read 类在 full 下始终放行。
		if (deps.access?.() !== "full" && !roots.some((root) => samePath(root, target) || isInside(root, target))) {
			return {
				ok: false,
				error: err(
					"path_outside_workspace",
					`路径不在可读的工作区 / 项目目录内：${requested || candidate}`,
					"省略 path 用默认根目录；要临时读工作区外，请主人切「完全访问」档；" +
						"要登记目录，先 tool_search 加载 propose_project（工作区内新建项目）或 project_update 的 add_root（已有项目加根）。",
				),
			};
		}
		return { ok: true, target };
	};

	const ls = defineTool({
		name: "ls",
		description:
			"列出一个目录的直接子项：名称、类型（file / dir）、字节数。默认列首个工作区根目录；" +
			"想看某个目录里有什么、确认路径是否存在时用。只读，最多返回 500 项。",
		parameters: Type.Object({
			path: Type.Optional(
				Type.String({
					description:
						"目录路径：绝对路径，或相对首个根目录的相对路径；省略 = 首个工作区根（没有根时用当前目录）",
				}),
			),
		}),
		execute: async (args, context) => {
			const cid = Number(context.conversationId);
			const resolved = resolveTarget(args.path, cid);
			if (!resolved.ok) return textToolResult(resolved.error);
			const stat = statOf(resolved.target);
			if (!stat) {
				return textToolResult(err("path_not_found", `目录不存在：${resolved.target}。`));
			}
			if (!stat.isDirectory()) {
				return textToolResult(err("not_a_directory", `不是目录：${resolved.target}。`));
			}
			let dirents;
			try {
				dirents = readdirSync(resolved.target, { withFileTypes: true });
			} catch {
				return textToolResult(err("read_failed", `目录读不了（权限或磁盘错误）：${resolved.target}。`));
			}
			const rows = dirents.map((entry) => {
				const entryStat = statOf(join(resolved.target, entry.name));
				const type: "file" | "dir" = entryStat?.isDirectory() ? "dir" : "file";
				return {
					name: entry.name,
					type,
					size: type === "file" ? (entryStat?.size ?? 0) : 0,
				};
			});
			rows.sort((left, right) =>
				left.type === right.type
					? left.name.localeCompare(right.name)
					: left.type === "dir"
						? -1
						: 1,
			);
			const entries = rows.slice(0, LS_MAX_ENTRIES);
			return textToolResult(
				ok({
					path: resolved.target,
					count: entries.length,
					total: rows.length,
					truncated: rows.length > entries.length,
					entries,
				}),
			);
		},
	});

	const glob = defineTool({
		name: "glob",
		description:
			"按通配符递归查找文件：* 匹配单层任意字符，** 匹配任意层，? 匹配一个字符。" +
			"pattern 必填，会同时按文件名和相对路径匹配，结果相对搜索目录；node_modules、.git、.data 等重目录会跳过。" +
			"只读，最多返回 200 条。",
		parameters: Type.Object({
			pattern: Type.String({ description: "通配符，如 *.md 或 src/**/*.ts；* 单层、** 任意层、? 一个字符" }),
			path: Type.Optional(
				Type.String({
					description: "从哪个目录开始找：绝对路径或相对首个根目录；省略 = 首个工作区根（没有根时用当前目录）",
				}),
			),
		}),
		execute: async (args, context) => {
			const pattern = typeof args.pattern === "string" ? args.pattern.trim() : "";
			if (!pattern) return textToolResult(err("bad_request", "pattern 不能为空。"));
			const resolved = resolveTarget(args.path, Number(context.conversationId));
			if (!resolved.ok) return textToolResult(resolved.error);
			const stat = statOf(resolved.target);
			if (!stat) {
				return textToolResult(err("path_not_found", `目录不存在：${resolved.target}。`));
			}
			if (!stat.isDirectory()) {
				return textToolResult(err("not_a_directory", `不是目录：${resolved.target}。`));
			}
			const matcher = globToRegExp(pattern);
			const paths: string[] = [];
			walkFiles(resolved.target, (relativePath) => {
				if (matcher.test(relativePath) || matcher.test(basename(relativePath))) {
					paths.push(relativePath);
					// 多收一条，用来判断"刚好 200 条"和"被截断"的区别。
					return paths.length <= GLOB_MAX_RESULTS;
				}
				return true;
			});
			const truncated = paths.length > GLOB_MAX_RESULTS;
			const shown = truncated ? paths.slice(0, GLOB_MAX_RESULTS) : paths;
			return textToolResult(
				ok({
					path: resolved.target,
					pattern,
					count: shown.length,
					truncated,
					paths: shown,
				}),
			);
		},
	});

	const grep = defineTool({
		name: "grep",
		description:
			"在文件内容里按正则找文本，返回命中的文件、行号和该行内容（每行最多 300 字）。" +
			"pattern 必填，可用 glob 限定文件名、ignoreCase 忽略大小写；超过 1MB 或前 8KB 含 NUL 的二进制文件会跳过。" +
			"只读，最多返回 50 条命中。",
		parameters: Type.Object({
			pattern: Type.String({ description: "JS 正则，如 TODO|FIXME；只搜单行，不跨行" }),
			path: Type.Optional(
				Type.String({
					description: "搜索起点：目录或单个文件；绝对路径或相对首个根目录；省略 = 首个工作区根（没有根时用当前目录）",
				}),
			),
			glob: Type.Optional(Type.String({ description: "可选文件名过滤，如 *.ts 或 **/*.md" })),
			ignoreCase: Type.Optional(Type.Boolean({ description: "true = 忽略大小写，默认 false" })),
		}),
		execute: async (args, context) => {
			const pattern = typeof args.pattern === "string" ? args.pattern : "";
			if (!pattern.trim()) return textToolResult(err("bad_request", "pattern 不能为空。"));
			let regex: RegExp;
			try {
				regex = new RegExp(pattern, args.ignoreCase === true ? "i" : "");
			} catch {
				return textToolResult(
					err(
						"bad_pattern",
						`正则写法不合法：${clip(pattern, 120)}`,
						"检查括号 / 方括号 / 转义是否配对，或先用普通文字搜。",
					),
				);
			}
			const resolved = resolveTarget(args.path, Number(context.conversationId));
			if (!resolved.ok) return textToolResult(resolved.error);
			const stat = statOf(resolved.target);
			if (!stat) {
				return textToolResult(err("path_not_found", `路径不存在：${resolved.target}。`));
			}
			const globFilter =
				typeof args.glob === "string" && args.glob.trim()
					? globToRegExp(args.glob.trim())
					: null;

			const hits: Array<{ path: string; line: number; text: string }> = [];
			let filesScanned = 0;
			let truncated = false;

			const scan = (relativePath: string, absolutePath: string): boolean => {
				filesScanned += 1;
				if (filesScanned > GREP_MAX_FILES) {
					truncated = true;
					return false;
				}
				const fileStat = statOf(absolutePath);
				if (!fileStat || !fileStat.isFile() || fileStat.size > GREP_MAX_FILE_BYTES) return true;
				let buffer: Buffer;
				try {
					buffer = readFileSync(absolutePath);
				} catch {
					return true;
				}
				// 二进制嗅探：前 8KB 有 NUL 就跳过（UTF-16 文本也会被当成二进制，按方案接受）。
				if (buffer.subarray(0, GREP_SNIFF_BYTES).includes(0)) return true;
				const lines = buffer.toString("utf8").split(/\r\n|\r|\n/);
				for (let index = 0; index < lines.length; index += 1) {
					const line = lines[index] ?? "";
					if (!regex.test(line)) continue;
					hits.push({ path: relativePath, line: index + 1, text: clip(line, GREP_TEXT_MAX) });
					if (hits.length > GREP_MAX_HITS) {
						truncated = true;
						return false;
					}
				}
				return true;
			};

			if (stat.isFile()) {
				scan(basename(resolved.target), resolved.target);
			} else if (stat.isDirectory()) {
				walkFiles(resolved.target, (relativePath, absolutePath) => {
					if (
						globFilter &&
						!globFilter.test(relativePath) &&
						!globFilter.test(basename(relativePath))
					) {
						return true;
					}
					return scan(relativePath, absolutePath);
				});
			} else {
				return textToolResult(err("path_not_found", `路径不是普通文件或目录：${resolved.target}。`));
			}

			const shown = hits.slice(0, GREP_MAX_HITS);
			return textToolResult(
				ok({
					path: resolved.target,
					pattern,
					count: shown.length,
					truncated: truncated || hits.length > shown.length,
					filesScanned: Math.min(filesScanned, GREP_MAX_FILES),
					hits: shown,
				}),
			);
		},
	});

	return [ls, glob, grep];
}
