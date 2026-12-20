import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { register } from "node:module";
import { test } from "node:test";

/**
 * 强调字重变量化的口径（2026-12-08）：theme.js 导出 FONT_WEIGHT_PRESETS（当前全空），
 * 按所选 base 字体写 --fw-emphasis / --fw-emphasis-sm；没配就 removeProperty 回落
 * style-01-tokens.css 的 CSS 默认。
 *
 * 与 font-settings.test.mjs 同一套 loader hook：只替换 theme.js 的四个兄弟模块，
 * 避免 Node 直接 import 时把整个 UI 图（route → 各页面）拉进来触发浏览器副作用。
 */

const STUBS = {
  "./dom.js":
    'export const el = { settingsInner: { querySelector() { return null; }, querySelectorAll() { return []; } } };',
  "./markdown.js":
    'export const esc = (text) => String(text).replace(/[&<>]/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[char]));',
  "./settings-base.js": 'export const ACCENTS = [{ id: "indigo" }];',
  "./ui-atoms.js": "export const openModal = () => {}; export const closeModal = () => {};",
};

const hooks = `
const STUBS = ${JSON.stringify(STUBS)};
export async function resolve(specifier, context, nextResolve) {
  const parent = context.parentURL || "";
  if (parent.indexOf("/web/theme.js") !== -1 && Object.hasOwn(STUBS, specifier)) {
    return {
      url: "data:text/javascript," + encodeURIComponent(STUBS[specifier]),
      shortCircuit: true,
    };
  }
  return nextResolve(specifier, context);
}
`;
register(`data:text/javascript,${encodeURIComponent(hooks)}`);

const { DEFAULT_FONT_SETTINGS, FONT_WEIGHT_PRESETS, applyFontSettings, applyFontWeights } =
  await import("../web/theme.js");

function styleRecorder() {
  const props = new Map();
  const calls = [];
  return {
    props,
    calls,
    setProperty(name, value) {
      props.set(name, String(value));
      calls.push(["set", name, String(value)]);
    },
    removeProperty(name) {
      props.delete(name);
      calls.push(["remove", name]);
    },
  };
}

test("FONT_WEIGHT_PRESETS 是对象（本轮为空，走 CSS 默认）", () => {
  assert.equal(typeof FONT_WEIGHT_PRESETS, "object");
  assert.notEqual(FONT_WEIGHT_PRESETS, null);
  assert.equal(Array.isArray(FONT_WEIGHT_PRESETS), false);
  assert.deepEqual(FONT_WEIGHT_PRESETS, {});
});

test("applyFontWeights：有 preset 时写入数值字符串", () => {
  const style = styleRecorder();
  applyFontWeights({ style }, { emphasis: 500, emphasisSm: 400 });

  assert.equal(style.props.get("--fw-emphasis"), "500");
  assert.equal(style.props.get("--fw-emphasis-sm"), "400");
});

test("applyFontWeights：缺项 / 无 preset 时 removeProperty 回落 CSS", () => {
  const style = styleRecorder();
  style.props.set("--fw-emphasis", "500");
  style.props.set("--fw-emphasis-sm", "400");

  applyFontWeights({ style }, { emphasis: 450 });
  assert.equal(style.props.get("--fw-emphasis"), "450");
  assert.equal(style.props.has("--fw-emphasis-sm"), false);

  applyFontWeights({ style }, undefined);
  assert.equal(style.props.has("--fw-emphasis"), false);
  assert.deepEqual(style.calls.filter((c) => c[0] === "remove").map((c) => c[1]), [
    "--fw-emphasis-sm",
    "--fw-emphasis",
    "--fw-emphasis-sm",
  ]);
});

test("applyFontSettings：当前没有 preset 时两个字重变量都 removeProperty", () => {
  const style = styleRecorder();
  globalThis.document = { documentElement: { style } };

  applyFontSettings(DEFAULT_FONT_SETTINGS);

  assert.equal(style.props.has("--fw-emphasis"), false);
  assert.equal(style.props.has("--fw-emphasis-sm"), false);
  assert.ok(
    style.calls.some((c) => c[0] === "remove" && c[1] === "--fw-emphasis"),
    "应调用 removeProperty(--fw-emphasis)",
  );
  assert.ok(
    style.calls.some((c) => c[0] === "remove" && c[1] === "--fw-emphasis-sm"),
    "应调用 removeProperty(--fw-emphasis-sm)",
  );
});

/* ── P5（2026-12-08）：小字强调降为常规，靠颜色分层 ─────────────────── */

const WEB_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "web");

test("P5 CSS 默认：--fw-emphasis-sm=400、--fw-emphasis 仍是 600", () => {
  const css = readFileSync(join(WEB_DIR, "style-01-tokens.css"), "utf8");

  assert.match(
    css,
    /--fw-emphasis-sm:\s*400\s*;/,
    "--fw-emphasis-sm 的 CSS 默认值应为 400（小字不加粗）",
  );

  const emphasisMatch = /--fw-emphasis:\s*(\d+)\s*;/.exec(css);
  assert.ok(emphasisMatch, "应能读到 --fw-emphasis 的数值默认值");
  const emphasis = Number(emphasisMatch[1]);
  assert.ok(
    emphasis >= 600,
    `--fw-emphasis 应保持 600 或更高（大字仍加粗），实测 ${emphasis}`,
  );
});

test("P5 守护：style-*.css 里 var(--fw-emphasis-sm) 至少 42 处", () => {
  const files = readdirSync(WEB_DIR).filter((name) => /^style-.*\.css$/.test(name));
  assert.ok(files.length > 0, "应找到 style-*.css 文件");
  let count = 0;
  for (const name of files) {
    const source = readFileSync(join(WEB_DIR, name), "utf8");
    count += (source.match(/var\(--fw-emphasis-sm\)/g) ?? []).length;
  }
  assert.ok(
    count >= 42,
    `var(--fw-emphasis-sm) 引用应至少 42 处（原阈值 45；2026-12-20 删除记忆库旧槽位卡死样式 4 处后下调，实测 ${count}）`,
  );
});
