/**
 * 命名工人模板（AgentProfile）的扫描 / 解析（2026-12-11 子智能体建设 一期 A）。
 *
 * 落点 `.data/worker-profiles/<name>.md`（`WORKER_PROFILES_DIR` 可覆盖；测试用临时目录）。
 * 文件名 = profile 名，与技能手册同规；frontmatter 只复用 `memory-frontmatter.ts` 的
 * 有限语法（单行 key + 块标量），不做完整 YAML。
 *
 * 文件形状：
 * ```md
 * ---
 * name: reviewer            # 可省；写了就必须与文件名一致
 * description: 只读审查
 * system: 你是只读审查员      # 可省；单行且像路径（无空格、.md/.txt）时读文件
 * tools: read, reply        # 可省 = 全 7 件；[] = 只要协议三件
 * permission: read          # 可省；只对 CLI 执行器生效
 * model: deepseek-v4.1-flash  # 可省；必须在本机已配置模型清单里
 * providerId: bailian       # 可省；必须和 model 一起写
 * reasoning: high           # 可省；七档，且必须在模型支持域内
 * ---
 * 正文：作为人设补充（追加在 system 之后）。
 * ```
 *
 * 硬边界（2026-12-11 用户拍板）：
 * - tools 只允许固定 7 件（`POOL_TOOL_NAMES`），`delegate` / `delegate_batch` 不能授予；
 * - 未知 profile 明确报 `unknown_profile` + 候选，不静默回退全局人设；
 * - 同名冲突 / 非法工具 / 不支持的 YAML 列表一律报错，宁可不出单也不悄悄放宽；
 * - 只是「建会话时用哪套参数」的模板：不注册工人、不建表、不做跨单记忆。
 *
 * 回滚：`AGENT_PROFILE=false/0/off` → `delegate` 忽略 profile 参数（新单回到全局人设 +
 * 固定 7 件）。**只影响新单**：老单仍按 `ticket.options.workerProfile` 快照跑完。
 */

import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

import { POOL_TOOL_NAMES } from "@lifediary/chancellor/work-task-profile";
import {
	WORKER_CHECKABLE_TOOL_NAMES,
	WORKER_EXTENDED_TOOL_NAMES,
} from "@lifediary/chancellor/worker-tools-source";
import type {
	EmployeePermission,
	WorkerProfileSnapshot,
	WorkerThinkingLevel,
} from "@lifediary/chancellor/types";
import { ThinkingLevelSchema } from "@lifediary/shared";

import { stripFrontmatter } from "./memory-frontmatter.ts";
import { lookupConfiguredModel } from "./executor-config.ts";

/** 人设正文（system + 正文）字节上限：与全局 worker 人设同档，防止把提示词撑爆。 */
export const WORKER_PROFILE_PERSONA_LIMIT = 8192;

/** profile 名：文件名去掉 `.md`；只允许字母数字与 `._-`，禁止路径分隔符。 */
const PROFILE_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

const PERMISSIONS: ReadonlySet<string> = new Set(["read", "edit", "full"]);

/**
 * profile `tools:` 可写的工具名：协议三件 + 基础四件 + 扩展可勾选工具
 * （ls/glob/grep/skill/web_search，2026-12-22 扩容）。`delegate` / `delegate_batch` 不在内。
 */
const PROFILE_TOOL_KNOWN: ReadonlySet<string> = new Set([
	...POOL_TOOL_NAMES,
	...WORKER_CHECKABLE_TOOL_NAMES,
]);

/** 按固定顺序输出：POOL_TOOL_NAMES 在前，扩展工具按可勾选序在后。 */
function orderProfileTools(selected: ReadonlySet<string>): string[] {
	return [
		...POOL_TOOL_NAMES.filter((name) => selected.has(name)),
		...WORKER_EXTENDED_TOOL_NAMES.filter((name) => selected.has(name)),
	];
}

export interface WorkerProfile extends WorkerProfileSnapshot {
  /** 文件绝对路径（只给服务端用，不落票面快照）。 */
  path: string;
}

/** 解析选项：单测注入临时模型目录；`env` 决定两个回滚开关是否生效。 */
export interface WorkerProfileParseOptions {
  env?: NodeJS.ProcessEnv;
  lookup?: ProfileModelLookup;
}

export type WorkerProfileFailureCode =
	| "unknown_profile"
	| "invalid_profile"
	| "profile_conflict"
	| "profile_write_failed"
	/** 2026-12-12 一期 C：模型不在本机已配置清单 / 供应商不匹配 / 读不到清单。 */
	| "unknown_model"
	| "model_provider_mismatch"
	| "catalog_unavailable"
	/** 推理档不在该模型的支持域（不 clamp、不假装成功）。 */
	| "reasoning_not_supported";

export type WorkerProfileResult =
  | { ok: true; profile: WorkerProfile }
  | {
      ok: false;
      code: WorkerProfileFailureCode;
      message: string;
      /** 当前目录里能看到的 profile 名（未知 / 冲突时给模型选，不猜）。 */
      candidates?: string[];
    };

/** 缺省开；`false` / `0` / `off`（大小写不敏感）→ 关。 */
export function agentProfileEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = (env.AGENT_PROFILE ?? "").trim().toLowerCase();
  return raw !== "false" && raw !== "0" && raw !== "off";
}

/** 2026-12-12 一期 C 回滚：关 = profile / 派单里的 model、providerId 回到旧行为。 */
export function workerProfileModelEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = (env.WORKER_PROFILE_MODEL ?? "").trim().toLowerCase();
  return raw !== "false" && raw !== "0" && raw !== "off";
}

/** 2026-12-12 一期 C 回滚：关 = profile / 派单里的 reasoning 一律忽略。 */
export function workerProfileReasoningEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = (env.WORKER_PROFILE_REASONING ?? "").trim().toLowerCase();
  return raw !== "false" && raw !== "0" && raw !== "off";
}

/** 本机已配置模型清单的查询口；单测可注入，生产走 `providers.json`。 */
export type ProfileModelLookup = (
  modelId: string,
  providerId?: string,
) =>
  | { ok: true; model: { providerId: string; thinkingLevels: string[] } }
  | { ok: false; reason: "unknown_model" | "provider_mismatch" | "catalog_unavailable"; candidates: string[] };

function defaultProfileModelLookup(
  modelId: string,
  providerId?: string,
): ReturnType<ProfileModelLookup> {
  const found = lookupConfiguredModel(modelId, providerId);
  if (!found.ok) {
    return { ok: false, reason: found.reason, candidates: found.candidates };
  }
  return {
    ok: true,
    model: { providerId: found.providerId, thinkingLevels: found.thinkingLevels },
  };
}

export function workerProfilesDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.WORKER_PROFILES_DIR?.trim() || ".data/worker-profiles";
}

/** 只从票面快照取可下发字段：文件路径不外泄；回滚开关关时对应字段一律不落。 */
export function workerProfileSnapshot(
  profile: WorkerProfile,
  env: NodeJS.ProcessEnv = process.env,
): WorkerProfileSnapshot {
  const modelOn = workerProfileModelEnabled(env);
  const reasoningOn = workerProfileReasoningEnabled(env);
  return {
    name: profile.name,
    description: profile.description,
    persona: profile.persona,
    tools: [...profile.tools],
    ...(profile.permission ? { permission: profile.permission } : {}),
    ...(modelOn && profile.model ? { model: profile.model } : {}),
    ...(modelOn && profile.providerId ? { providerId: profile.providerId } : {}),
    ...(reasoningOn && profile.reasoning ? { reasoning: profile.reasoning } : {}),
  };
}

/** 目录里的 profile 名（排序；读不到目录 = 空，不当失败）。 */
export function listWorkerProfileNames(
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  return profileFiles(workerProfilesDir(env))
    .map((file) => file.slice(0, -3))
    .sort((a, b) => a.localeCompare(b));
}

/**
 * 按名读取并解析。未知 / 非法 / 同名冲突都返回结构化错误；
 * 调用方（delegate）据此明确失败，不静默回落。
 */
export function readWorkerProfile(
  name: string,
  env: NodeJS.ProcessEnv = process.env,
  options: Omit<WorkerProfileParseOptions, "env"> = {},
): WorkerProfileResult {
  const dir = workerProfilesDir(env);
  const wanted = String(name ?? "").trim();
  if (!wanted || !PROFILE_NAME_PATTERN.test(wanted)) {
    return {
      ok: false,
      code: "invalid_profile",
      message: `profile 名不合法：${wanted || "(空)"}（只允许字母数字与 . _ -）`,
      candidates: listWorkerProfileNames(env),
    };
  }
  const files = profileFiles(dir);
  const matches = files.filter(
    (file) => file.slice(0, -3).toLowerCase() === wanted.toLowerCase(),
  );
  if (matches.length === 0) {
    const candidates = files.map((file) => file.slice(0, -3)).sort((a, b) => a.localeCompare(b));
    return {
      ok: false,
      code: "unknown_profile",
      message:
        `未知 profile「${wanted}」${candidates.length > 0 ? `。可用：${candidates.join("、")}` : "。还没有任何 profile"}` +
        `（落点在 ${dir}/<name>.md）`,
      candidates,
    };
  }
  if (matches.length > 1) {
    return {
      ok: false,
      code: "profile_conflict",
      message: `profile「${wanted}」同名冲突：${matches.join("、")}`,
      candidates: matches.map((file) => file.slice(0, -3)),
    };
  }
  const file = matches[0]!;
  const filePath = path.join(dir, file);
  let raw: string;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch (error) {
    return {
      ok: false,
      code: "invalid_profile",
      message: `profile 文件读不出来：${file}（${error instanceof Error ? error.message : String(error)}）`,
    };
  }
  const parsed = parseWorkerProfileText(raw, file.slice(0, -3), dir, {
    ...options,
    env,
  });
  if (!parsed.ok) return parsed;
  return { ok: true, profile: { ...parsed.profile, path: filePath } };
}

/** 目录里的 `*.md` 文件名（不递归；读不到目录 = 空）。 */
function profileFiles(dir: string): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith(".md"))
      .map((entry) => entry.name)
      .sort((a, b) => a.localeCompare(b));
  } catch {
    return [];
  }
}

/**
 * 纯解析（单测直接喂）：`fileName` 是文件名去掉 `.md` 的 profile 名。
 *
 * `dir` 只用于解析 `system:` 的相对文件路径；测试可传临时目录。
 */
export function parseWorkerProfileText(
  raw: string,
  fileName: string,
  dir: string,
  options: WorkerProfileParseOptions = {},
): WorkerProfileResult {
  const text = String(raw ?? "");
  const front = frontmatterLines(text);
  if (!front.ok) {
    return { ok: false, code: "invalid_profile", message: front.message };
  }
  // 有限语法：不接 YAML 列表（`tools:\n  - read`）。静默忽略会变成「全 7 件」，
  // 对只读模板是危险的反向放宽，所以明确报错。
  const yamlList = front.lines.some((line) => /^\s*-\s+/.test(line));
  if (yamlList) {
    return {
      ok: false,
      code: "invalid_profile",
      message: "不支持 YAML 列表写法；tools 写成 `tools: read, reply` 或 `tools: []`",
    };
  }
  const emptyTools = front.lines.some((line) => /^tools\s*:\s*$/i.test(line));
  if (emptyTools) {
    return {
      ok: false,
      code: "invalid_profile",
      message: "tools 不能留空；全开请省略这一行，零工具请写 `tools: []`",
    };
  }

  const { meta, body } = stripFrontmatter(text);
  const declared = (meta.name ?? "").trim();
  if (declared && declared !== fileName) {
    return {
      ok: false,
      code: "profile_conflict",
      message: `profile 名冲突：文件名是「${fileName}」，frontmatter name 却是「${declared}」`,
      candidates: [fileName],
    };
  }

  const description = (meta.description ?? "").trim();
  const systemResult = resolveSystemText(meta.system, dir);
  if (!systemResult.ok) {
    return { ok: false, code: "invalid_profile", message: systemResult.message };
  }
  const persona = [systemResult.text, body.trim()].filter(Boolean).join("\n\n");
  const personaBytes = Buffer.byteLength(persona, "utf8");
  if (personaBytes > WORKER_PROFILE_PERSONA_LIMIT) {
    return {
      ok: false,
      code: "invalid_profile",
      message: `profile 人设超过 ${WORKER_PROFILE_PERSONA_LIMIT} 字节上限（当前 ${personaBytes}）`,
    };
  }

  const toolResult = parseTools(meta.tools);
  if (!toolResult.ok) {
    return { ok: false, code: "invalid_profile", message: toolResult.message };
  }

  const permissionRaw = (meta.permission ?? "").trim().toLowerCase();
  if (permissionRaw && !PERMISSIONS.has(permissionRaw)) {
    return {
      ok: false,
      code: "invalid_profile",
      message: `permission 只能是 read / edit / full（当前 ${permissionRaw}）`,
    };
  }

  // ── 模型 / 推理档（2026-12-12 一期 C）──────────────────────
  // 两个回滚开关各自忽略对应字段，不把「关掉」变成「报错」。
  const env = options.env ?? process.env;
  const modelOn = workerProfileModelEnabled(env);
  const reasoningOn = workerProfileReasoningEnabled(env);

  let reasoning: WorkerThinkingLevel | undefined;
  if (reasoningOn) {
    const reasoningRaw = (meta.reasoning ?? "").trim().toLowerCase();
    if (reasoningRaw) {
      const parsed = ThinkingLevelSchema.safeParse(reasoningRaw);
      if (!parsed.success) {
        return {
          ok: false,
          code: "invalid_profile",
          message:
            `reasoning 只能是 off / minimal / low / medium / high / xhigh / max（当前 ${reasoningRaw}）`,
        };
      }
      reasoning = parsed.data as WorkerThinkingLevel;
    }
  }

  let model: string | undefined;
  let providerId: string | undefined;
  if (modelOn) {
    const modelRaw = (meta.model ?? "").trim();
    // frontmatter 解析器统一把键名小写（`memory-frontmatter.ts:93`），所以读 `providerid`。
    const providerRaw = (meta.providerid ?? "").trim();
    if (!modelRaw && providerRaw) {
      return {
        ok: false,
        code: "invalid_profile",
        message: "providerId 必须和 model 一起写；只写供应商无法确定用哪个模型",
      };
    }
    if (modelRaw) {
      const lookup = options.lookup ?? defaultProfileModelLookup;
      const found = lookup(modelRaw, providerRaw || undefined);
      if (!found.ok) {
        if (found.reason === "unknown_model") {
          return {
            ok: false,
            code: "unknown_model",
            message:
              `未知模型「${modelRaw}」：不在本机已配置模型清单里` +
              (found.candidates.length > 0 ? `。可用：${found.candidates.join("、")}` : "") +
              "（到设置 → 模型里添加，或去掉 model 行）",
            candidates: found.candidates,
          };
        }
        if (found.reason === "provider_mismatch") {
          return {
            ok: false,
            code: "model_provider_mismatch",
            message:
              `模型「${modelRaw}」不在供应商「${providerRaw}」下。` +
              `含该模型的供应商：${found.candidates.join("、") || "（无）"}`,
            candidates: found.candidates,
          };
        }
        return {
          ok: false,
          code: "catalog_unavailable",
          message: `读不到本机模型清单（providers.json），暂时不能校验模型「${modelRaw}」`,
        };
      }
      model = modelRaw;
      providerId = providerRaw || found.model.providerId;
      // 推理档按该模型的实际支持域校验：不在域里就明确拒绝，不 clamp、不假装成功。
      if (reasoning && !found.model.thinkingLevels.includes(reasoning)) {
        return {
          ok: false,
          code: "reasoning_not_supported",
          message:
            `模型「${modelRaw}」不支持思考档「${reasoning}」。` +
            `该模型可用：${found.model.thinkingLevels.join(" / ") || "（无）"}`,
        };
      }
    }
  }

  return {
    ok: true,
    profile: {
      name: fileName,
      description,
      persona,
      tools: toolResult.tools,
      ...(permissionRaw ? { permission: permissionRaw as EmployeePermission } : {}),
      ...(model ? { model } : {}),
      ...(providerId ? { providerId } : {}),
      ...(reasoning ? { reasoning } : {}),
      path: "",
    },
  };
}

/** frontmatter 必须是文件开头的一段 `---` … `---`；返回内部行做有限语法检查。 */
function frontmatterLines(raw: string): { ok: true; lines: string[] } | { ok: false; message: string } {
  const lines = raw.split(/\r?\n/);
  if ((lines[0] ?? "").trim() !== "---") {
    return { ok: false, message: "profile 必须以 `---` frontmatter 开头" };
  }
  const end = lines.findIndex((line, index) => index > 0 && line.trim() === "---");
  if (end < 0) {
    return { ok: false, message: "profile frontmatter 缺少收尾的 `---`" };
  }
  return { ok: true, lines: lines.slice(1, end) };
}

/**
 * `system`：单行、无空格、以 `.md` / `.txt` 结尾时当文件路径（相对 profile 目录，
 * 且不许用 `..` 逃出目录）；其余当内联人设正文。
 */
function resolveSystemText(
  raw: string | undefined,
  dir: string,
): { ok: true; text: string } | { ok: false; message: string } {
  const value = (raw ?? "").trim();
  if (!value) return { ok: true, text: "" };
  const looksLikePath = !value.includes("\n") && !/\s/.test(value) && /\.(md|txt)$/i.test(value);
  if (!looksLikePath) return { ok: true, text: value };

  const target = path.isAbsolute(value) ? value : path.resolve(dir, value);
  if (!path.isAbsolute(value)) {
    const rel = path.relative(path.resolve(dir), target);
    if (rel.startsWith("..") || path.isAbsolute(rel)) {
      return { ok: false, message: `system 路径不能逃出 profile 目录：${value}` };
    }
  }
  try {
    return { ok: true, text: readFileSync(target, "utf8").trim() };
  } catch {
    return { ok: false, message: `system 指定的文件读不出来：${value}` };
  }
}

/** profile 名是否合法（文件名形态；路径分隔符 / 前导点一律拒绝）。 */
export function workerProfileNameValid(name: string): boolean {
	return PROFILE_NAME_PATTERN.test(String(name ?? "").trim());
}

export interface WorkerProfileDraft {
	/** 文件名（不含 `.md`） */
	name: string;
	description?: string;
	/** 人设正文（写进文件正文；frontmatter 的 system 与正文在这里合并成一份） */
	system?: string;
	/** 7 件子集；undefined = 全开（省略 tools 行），空数组 = `tools: []` */
	tools?: readonly string[];
	permission?: string;
	/** 2026-12-12 一期 C：钉模型 / 供应商 / 思考档；空 = 跟随执行器。 */
	model?: string;
	providerId?: string;
	reasoning?: string;
}

/**
 * 把编辑表单渲染成 profile 文件文本（2026-12-12 设置页模板管理）。
 *
 * 只负责形状：非法值交给 `parseWorkerProfileText` 统一报错，避免两套校验。
 * 正文统一写在 frontmatter 之后，不再回写 `system:`（读接口返回的是合并后的人设）。
 */
export function renderWorkerProfileText(
	draft: WorkerProfileDraft,
	options: WorkerProfileParseOptions = {},
): {
	ok: true;
	text: string;
} | {
	ok: false;
	code?: WorkerProfileFailureCode;
	message: string;
	candidates?: string[];
} {
	const name = String(draft.name ?? "").trim();
	if (!workerProfileNameValid(name)) {
		return {
			ok: false,
			message: `profile 名不合法：${name || "(空)"}（只允许字母数字与 . _ -，且不能以点开头）`,
		};
	}
	// 单行字段：折叠空白，避免把换行写成 YAML 续行。
	const description = String(draft.description ?? "").replace(/\s+/g, " ").trim();
	if (/^[>|][+-]?$/.test(description)) {
		return { ok: false, message: "description 不能只写 > 或 |（会被当成 YAML 块标量）" };
	}

	const lines = ["---", `name: ${name}`];
	if (description) lines.push(`description: ${description}`);

	// 模型 / 供应商 / 思考档（2026-12-12 一期 C）：只写非空值，空 = 跟随执行器。
	const model = String(draft.model ?? "").trim();
	const providerId = String(draft.providerId ?? "").trim();
	const reasoning = String(draft.reasoning ?? "").trim().toLowerCase();
	if (model) lines.push(`model: ${model}`);
	if (providerId) lines.push(`providerId: ${providerId}`);
	if (reasoning) lines.push(`reasoning: ${reasoning}`);

	if (draft.tools !== undefined) {
		const wanted = draft.tools.map((item) => String(item ?? "").trim()).filter(Boolean);
		const unknown = [...new Set(wanted.filter((item) => !PROFILE_TOOL_KNOWN.has(item)))];
		if (unknown.length > 0) {
			return {
				ok: false,
				message:
					`非法工具：${unknown.join("、")}（只允许 ${[...PROFILE_TOOL_KNOWN].join(" / ")}；` +
					"delegate / delegate_batch 不能授予）",
			};
		}
		const selected = new Set(wanted);
		const tools = orderProfileTools(selected);
		// 全 7 件与「省略 tools」同义：不写冗余行；零件写 `tools: []`。
		if (tools.length !== POOL_TOOL_NAMES.length) {
			lines.push(`tools: ${tools.length > 0 ? tools.join(", ") : "[]"}`);
		}
	}

	const permission = String(draft.permission ?? "").trim().toLowerCase();
	if (permission) lines.push(`permission: ${permission}`);
	lines.push("---", "", String(draft.system ?? "").trim(), "");

	const text = lines.join("\n");
	// 真值校验交给唯一解析器：形状非法在这里就返回，不落盘。
	const parsed = parseWorkerProfileText(text, name, "", options);
	if (!parsed.ok) {
		return {
			ok: false,
			code: parsed.code,
			message: parsed.message,
			...(parsed.candidates ? { candidates: parsed.candidates } : {}),
		};
	}
	return { ok: true, text };
}

/**
 * 保存一个 profile（临时文件 + rename 原子替换）。校验与解析复用同一份。
 * `profile_write_failed` = 磁盘问题；其余错误与 `readWorkerProfile` 同码。
 */
export function saveWorkerProfile(
	draft: WorkerProfileDraft,
	env: NodeJS.ProcessEnv = process.env,
	options: Omit<WorkerProfileParseOptions, "env"> = {},
): WorkerProfileResult {
	const rendered = renderWorkerProfileText(draft, { ...options, env });
	if (!rendered.ok) {
		return {
			ok: false,
			code: rendered.code ?? "invalid_profile",
			message: rendered.message,
			candidates: rendered.candidates ?? listWorkerProfileNames(env),
		};
	}
	const name = String(draft.name ?? "").trim();
	const existing = listWorkerProfileNames(env).find(
		(candidate) => candidate.toLowerCase() === name.toLowerCase(),
	);
	if (existing && existing !== name) {
		return {
			ok: false,
			code: "profile_conflict",
			message: `同名配置已存在：${existing}.md（大小写不同也算同名）`,
			candidates: [existing],
		};
	}
	const dir = workerProfilesDir(env);
	const target = path.join(dir, `${name}.md`);
	const temp = path.join(dir, `.${name}.${process.pid}.${Date.now()}.tmp`);
	try {
		mkdirSync(dir, { recursive: true });
		writeFileSync(temp, rendered.text, "utf8");
		renameSync(temp, target);
	} catch (error) {
		try {
			rmSync(temp, { force: true });
		} catch {
			/* 临时文件清不掉不掩盖真实错误 */
		}
		return {
			ok: false,
			code: "profile_write_failed",
			message: `配置没写成：${error instanceof Error ? error.message : String(error)}`,
		};
	}
	const parsed = parseWorkerProfileText(rendered.text, name, dir, { ...options, env });
	if (!parsed.ok) return parsed;
	return { ok: true, profile: { ...parsed.profile, path: target } };
}

/** 删除 profile 文件；未知 / 非法名与读接口同码。 */
export function deleteWorkerProfile(
	name: string,
	env: NodeJS.ProcessEnv = process.env,
): { ok: true; name: string } | { ok: false; code: WorkerProfileFailureCode; message: string } {
	const wanted = String(name ?? "").trim();
	if (!workerProfileNameValid(wanted)) {
		return {
			ok: false,
			code: "invalid_profile",
			message: `profile 名不合法：${wanted || "(空)"}（只允许字母数字与 . _ -）`,
		};
	}
	const dir = workerProfilesDir(env);
	const file = profileFiles(dir).find(
		(candidate) => candidate.slice(0, -3).toLowerCase() === wanted.toLowerCase(),
	);
	if (!file) {
		return {
			ok: false,
			code: "unknown_profile",
			message: `未知 profile「${wanted}」（落点在 ${dir}/<name>.md）`,
		};
	}
	try {
		rmSync(path.join(dir, file));
	} catch (error) {
		return {
			ok: false,
			code: "profile_write_failed",
			message: `配置没删掉：${error instanceof Error ? error.message : String(error)}`,
		};
	}
	return { ok: true, name: file.slice(0, -3) };
}

/**
 * tools：逗号 / 空白 / 方括号分隔；缺省 = 全 7 件；`[]` = 零件（协议三件执行时恒开）。
 * 只认固定 7 件，未知 / `delegate` / `delegate_batch` 一律报错。
 */
function parseTools(
	raw: string | undefined,
): { ok: true; tools: string[] } | { ok: false; message: string } {
  if (raw === undefined) return { ok: true, tools: [...POOL_TOOL_NAMES] };
  const text = raw.trim();
  const inner =
    text.startsWith("[") && text.endsWith("]")
      ? text.slice(1, -1)
      : text.replace(/^\[/, "").replace(/\]$/, "");
  const wanted = inner
    .split(/[\s,]+/)
    .map((item) => item.trim())
    .filter(Boolean);
  const unknown = [...new Set(wanted.filter((item) => !PROFILE_TOOL_KNOWN.has(item)))];
  if (unknown.length > 0) {
    return {
      ok: false,
      message:
        `非法工具：${unknown.join("、")}（只允许 ${[...PROFILE_TOOL_KNOWN].join(" / ")}；` +
        "delegate / delegate_batch 不能授予）",
    };
  }
  const selected = new Set(wanted);
  return { ok: true, tools: orderProfileTools(selected) };
}
