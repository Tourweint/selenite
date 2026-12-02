/**
 * 斜杠命令注册表（2026-12-01）
 *
 * 为什么需要单独的注册表：原来加号菜单的 submit 只硬编码认 /compact 一个命令
 * （注释写着「刻意不做通用命令系统」），技能斜杠又只负责把名字填进输入框。
 * 两条路各自一套解析，加一个命令就要再改一处。这里把「命令 -> 动作」收成一张表，
 * 输入框面板（skill-picker.js）和 submit 都只读这张表。
 *
 * 依赖约定：顶层只 import 纯工具（state / net / ui-atoms）。所有会碰别的模块的 UI 动作
 * 一律在 run 里动态 import——这些模块（plus-menu / chat-open / hover-tip …）反过来也会
 * 间接依赖本文件，静态 import 会绕成顶层环。
 */

import { request } from "./net.js";
import { state } from "./state.js";
import { closeModal, openModal, toast } from "./ui-atoms.js";

/* /compact：把这条会话的上下文压成摘要（原 plus-menu.js 的 runCompactCommand 原样搬来）。
 * rest 作为 instructions 交给服务端，wait=1 等结果回来再用 toast 报告。 */
async function runCompact(rest) {
  const conversationId = state.conversationId;
  if (!conversationId) {
    toast("先打开一条对话再压缩上下文");
    return;
  }
  try {
    const response = await request(
      `/api/v1/agent/chat/${encodeURIComponent(conversationId)}/compact?wait=1`,
      { method: "POST", body: JSON.stringify({ instructions: rest || undefined }) },
    );
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      toast(
        data?.reason === "llm_not_configured"
          ? "还没配置模型，压缩不可用"
          : data?.message || `压缩没成功：HTTP ${response.status}`,
      );
      return;
    }
    toast(data.waited === false ? "压缩已受理，仍在进行中" : "上下文已压缩");
  } catch (error) {
    if (error.message !== "forbidden") toast(`压缩没成功：${error.message}`);
  }
}

/* /goal：复用加号菜单的目标弹层；rest 作为初始目标文本，空则仍读输入框。 */
async function runGoal(rest) {
  const plus = await import("./plus-menu.js");
  await plus.openGoalDialog(rest || undefined);
}

/* /init：让模型读一遍仓库、创建或更新根目录 AGENTS.md。
 * 通过 send() 作为一条普通用户消息发出——复用会话、流式、历史与错误提示，不额外造端点。 */
async function runInit(rest) {
  if (state.sending) {
    toast("等这一轮跑完再初始化");
    return;
  }
  const lines = [
    "通读仓库结构与关键文档，创建或更新仓库根目录的 AGENTS.md。",
    "已有 AGENTS.md 时只补充缺失的内容，不重写无关部分。",
    "写清构建与测试命令、目录边界与依赖方向、硬约束（密钥 / 日志 / 契约 / 鉴权等）与验证方式。",
  ];
  if (rest) lines.push("", `补充说明：${rest}`);
  const composer = await import("./composer-send.js");
  await composer.send(lines.join("\n"));
}

/* /reload：技能 30s 缓存清掉后重拉；能力投影同步刷新。
 * 面板的候选在下次输入时重建；已开会话里冻结的技能索引不在这里动（服务端按会话装载）。 */
async function runReload() {
  const picker = await import("./skill-picker.js");
  picker.skillSuggest.cacheAt = 0;
  await picker.skillSuggestItems();
  const plus = await import("./plus-menu.js");
  await plus.loadCapabilities();
  toast("技能与能力清单已重新加载");
}

/* /model：等同点顶栏模型 pill。 */
async function runModel() {
  const tip = await import("./hover-tip.js");
  await tip.toggleModelMenu();
}

/* /new：回对话路由并起一条新的总管会话。 */
async function runNew() {
  const [route, open] = await Promise.all([import("./route.js"), import("./chat-open.js")]);
  route.go("chat");
  open.startNewChat("chief");
}

/** 帮助弹层里的一行：/name + 灰色参数提示 + 右侧摘要。复用选择器的单行样式。 */
function helpRow(command) {
  const row = document.createElement("div");
  row.className = "skill-suggest-item";
  const name = document.createElement("span");
  name.className = "s-name";
  name.textContent = `/${command.name}`;
  if (command.arg) {
    const arg = document.createElement("span");
    arg.className = "s-arg";
    arg.textContent = command.arg;
    name.append(arg);
  }
  const summary = document.createElement("span");
  summary.className = "s-sum";
  summary.textContent = command.summary;
  row.append(name, summary);
  return row;
}

/* /help：从注册表直接生成清单。技能不在这里全量列（可能很多），只提示怎么筛。 */
function runHelp() {
  openModal("斜杠命令", (body) => {
    const list = document.createElement("div");
    list.style.cssText = "display:flex;flex-direction:column;gap:2px;max-height:52vh;overflow:auto";
    for (const command of SLASH_COMMANDS) list.append(helpRow(command));
    body.append(list);
    const hint = document.createElement("p");
    hint.className = "modal-hint";
    hint.textContent = "技能：输入 / 后继续打字筛选（只列已开启的技能）。";
    body.append(hint);
    const actions = document.createElement("div");
    actions.className = "modal-actions";
    const close = document.createElement("button");
    close.type = "button";
    close.className = "ghost";
    close.setAttribute("data-modal-cancel", "");
    close.textContent = "关闭";
    close.addEventListener("click", closeModal);
    actions.append(close);
    body.append(actions);
  });
}

/* 注册顺序 = 面板里命令组的顺序，也是 help 清单的顺序。 */
const SLASH_COMMANDS = [
  { name: "compact", arg: "[补充说明]", summary: "把这条会话的上下文压成摘要", run: runCompact },
  { name: "goal", arg: "", summary: "设置或查看当前目标", run: runGoal },
  { name: "init", arg: "[补充说明]", summary: "初始化或更新项目 AGENTS.md", run: runInit },
  { name: "reload", arg: "", summary: "重新加载技能与能力清单", run: runReload },
  { name: "model", arg: "", summary: "切换这条会话的模型", run: runModel },
  { name: "new", arg: "", summary: "开始一条新的总管对话", run: runNew },
  { name: "help", arg: "", summary: "查看全部命令与技能", run: runHelp },
];

function findSlashCommand(name) {
  const key = String(name || "").toLowerCase();
  return SLASH_COMMANDS.find((command) => command.name === key) || null;
}

/** 执行一条命令。名字不在表里返回 false，调用方据此走普通消息路径。 */
async function runSlashCommand(name, rest) {
  const command = findSlashCommand(name);
  if (!command) return false;
  await command.run(String(rest || "").trim());
  return true;
}

export { SLASH_COMMANDS, findSlashCommand, runSlashCommand };
