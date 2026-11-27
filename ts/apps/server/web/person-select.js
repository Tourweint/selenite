/**
 * 人员选择器（2026-11-26）：注入 → 技能 / 工具共用。
 *
 * 空值 = 所有人（全局）；其余值 = 总管 id `chief` 或某个执事 id。
 * 样式复用上下文页的 `.ctx-select`（200px 胶囊、右缘下拉箭头），不另造一套。
 * 名单取 `GET /api/v1/partners` 的活跃行；取不到就只留「所有人」，不挡整页。
 */
import { request } from "./net.js";
import { esc } from "./markdown.js";

let peopleCache = null;

export async function loadPeople({ fresh = false } = {}) {
  if (peopleCache && !fresh) return peopleCache;
  try {
    const response = await request("/api/v1/partners", { cache: "no-store" });
    const data = await response.json().catch(() => ({}));
    const list = Array.isArray(data.partners) ? data.partners : [];
    peopleCache = list
      .filter((person) => person && person.status === "active")
      .map((person) => ({ id: String(person.id), name: String(person.name || person.id) }))
      .sort((a, b) =>
        a.id === "chief" ? -1 : b.id === "chief" ? 1 : a.name.localeCompare(b.name),
      );
  } catch {
    peopleCache = [];
  }
  return peopleCache;
}

/** 选择器骨架：选项由 `fillPersonSelect` 异步补。 */
export function personSelectMarkup(
  id,
  { allLabel = "所有人（全局）", ariaLabel = "选择按谁查看" } = {},
) {
  return `<select class="set-input ctx-select person-select" id="${esc(id)}" aria-label="${esc(
    ariaLabel,
  )}"><option value="">${esc(allLabel)}</option></select>`;
}

export async function fillPersonSelect(select, current) {
  if (!select) return;
  const allText = select.options[0]?.textContent || "所有人（全局）";
  const people = await loadPeople();
  select.innerHTML = [
    `<option value="">${esc(allText)}</option>`,
    ...people.map((person) => `<option value="${esc(person.id)}">${esc(person.name)}</option>`),
  ].join("");
  select.value = people.some((person) => person.id === current) ? current : "";
}

/** 挂 change（同一节点只挂一次；页面重渲染会换节点，dataset 标记跟着新节点走）。 */
export function wirePersonSelect(select, onChange) {
  if (!select || select.dataset.wired === "1") return;
  select.dataset.wired = "1";
  select.addEventListener("change", () => {
    onChange(select.value, select.selectedOptions[0]?.textContent || "");
  });
}
