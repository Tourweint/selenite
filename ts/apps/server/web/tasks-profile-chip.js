/**
 * 新建任务选工人模板（2026-12-12 AgentProfile 一期第三批）。
 *
 * 与 tasks-executor-chip 同一形态：只在空白任务草稿态出现，点开是一个小面板，
 * 选中只写 `state.draftTask.override.profile`（落 localStorage，刷新保留），
 * 建单 body 由 tasks-create.js 带上；服务端 AGENT_PROFILE=false 时忽略。
 *
 * 模板不是执行器：这里只选“用哪套人设 / 工具子集 / 权限档”，执行器仍由旁边
 * 的执行器 chip 决定。没有模板时面板里只列「跟随默认」；端点 404（回滚）时整枚 chip 隐藏。
 */

import { setDraftTaskOverride } from "./chat-open.js";
import { state } from "./state.js";
import { closePopover, openPopover } from "./ui-atoms.js";
import { request } from "./net.js";

const CHIP = "draft-profile-chip";
const TRIGGER = "draft-profile-trigger";
const MENU = "draft-profile-menu";
const LABEL = "draft-profile-label";

let profiles = [];
let enabled = true;
let loaded = false;
let pending = false;

function chipEl() {
  return document.getElementById(CHIP);
}

function triggerEl() {
  return document.getElementById(TRIGGER);
}

function menuEl() {
  return document.getElementById(MENU);
}

function currentProfile() {
  const value = state.draftTask?.override?.profile;
  return typeof value === "string" ? value.trim() : "";
}

function syncLabel() {
  const label = document.getElementById(LABEL);
  const trigger = triggerEl();
  if (!label || !trigger) return;
  const chosen = currentProfile();
  label.textContent = chosen ? `工人配置 · ${chosen}` : "跟随默认";
  trigger.setAttribute(
    "aria-label",
    chosen ? `本次任务的工人配置：${chosen}` : "本次任务的工人配置：跟随默认",
  );
}

function setProfile(name) {
  const override = { ...(state.draftTask?.override || {}) };
  if (name) override.profile = name;
  else delete override.profile;
  setDraftTaskOverride(override);
  syncLabel();
}

const THINKING_LABELS = {
  off: "关",
  minimal: "极低",
  low: "低",
  medium: "中",
  high: "高",
  xhigh: "极高",
  max: "最多",
};

/** 模板自己钉了模型 / 档位时写进悬停说明：旁边执行器 chip 的显式选择仍优先。 */
function profileHint(profile, description) {
  const parts = [description].filter(Boolean);
  const model = String(profile?.model || "").trim();
  if (model) parts.push(`模型 ${model}`);
  const level = String(profile?.reasoning || "").trim();
  if (level) parts.push(`档位 ${THINKING_LABELS[level] || level}`);
  return parts.join(" · ");
}

function rowMarkup(name, description, profile) {
  const chosen = currentProfile();
  const row = document.createElement("div");
  row.className = "model-row";
  const item = document.createElement("button");
  item.type = "button";
  item.className = "model-item";
  item.setAttribute("role", "option");
  item.setAttribute("aria-checked", String(chosen === name));
  const title = document.createElement("span");
  title.className = "model-name";
  title.textContent = name ? `工人配置 · ${name}` : "跟随默认";
  item.append(title);
  const hint = name ? profileHint(profile, description) : description;
  if (hint) item.title = hint;
  item.addEventListener("click", () => {
    const next = chosen === name ? "" : name;
    setProfile(next);
    closePopover(menuEl(), triggerEl());
  });
  row.append(item);
  return row;
}

function renderMenu() {
  const menu = menuEl();
  if (!menu) return;
  menu.replaceChildren();
  menu.append(rowMarkup("", "不套配置，使用全局工人人设与工具面"));
  for (const profile of profiles) {
    const name = typeof profile?.name === "string" ? profile.name : "";
    if (!name) continue;
    menu.append(
      rowMarkup(
        name,
        typeof profile.description === "string" ? profile.description : "",
        profile,
      ),
    );
  }
}

async function loadProfiles({ force = false } = {}) {
  if (pending) return;
  if (loaded && !force) return;
  pending = true;
  try {
    const response = await request("/api/v1/agent/worker-profiles", { cache: "no-store" });
    if (response.status === 404) {
      // AGENT_PROFILE=false 的回滚形态：模板不参与派活，整枚 chip 不出现。
      enabled = false;
      profiles = [];
      loaded = true;
      const chip = chipEl();
      if (chip) chip.hidden = true;
      if (menuEl() && !menuEl().hidden) closePopover(menuEl(), triggerEl());
      return;
    }
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(String(response.status));
    enabled = true;
    profiles = Array.isArray(data.profiles) ? data.profiles : [];
    loaded = true;
    const chip = chipEl();
    if (chip) chip.hidden = false;
    syncLabel();
    if (menuEl() && !menuEl().hidden) renderMenu();
  } catch (error) {
    // 读不到不占位；下一次进入草稿页再试（不把一次网络抖动变成空面板）。
    if (error.message === "forbidden") {
      const chip = chipEl();
      if (chip) chip.hidden = true;
    }
  } finally {
    pending = false;
  }
}

export function mountDraftProfileChip() {
  const chip = chipEl();
  const trigger = triggerEl();
  const menu = menuEl();
  if (!chip || !trigger || !menu) return;

  const refresh = () => {
    syncLabel();
    if (state.draftTask) void loadProfiles({ force: true });
  };
  window.addEventListener("drafttaskchange", refresh);
  window.addEventListener("capabilitieschange", refresh);
  if (state.draftTask) void loadProfiles({ force: true });
  syncLabel();

  trigger.addEventListener("click", () => {
    if (chip.hidden || !enabled) return;
    if (!menu.hidden) {
      closePopover(menu, trigger);
      return;
    }
    renderMenu();
    openPopover(menu, trigger);
    void loadProfiles();
  });

  document.addEventListener("click", (event) => {
    const path = event.composedPath();
    if (!menu.hidden && !path.includes(menu) && !path.includes(trigger)) {
      closePopover(menu, trigger);
    }
  });
}
