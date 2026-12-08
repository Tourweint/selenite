import assert from "node:assert/strict";
import { register } from "node:module";
import { test } from "node:test";

/**
 * 字体设置的口径（2026-12-07）：汉字 10 项 / 默认等线，代码字体 7 项 / 默认 Commit Mono，
 * 旧存储自动补默认值，apply 落 --font / --mono / 三个分区 zoom。
 *
 * theme.js 的四个兄弟模块会把整个 UI 图（route → 各页面、project-modal …）拉进来，
 * Node 直接 import 会触发浏览器副作用与循环依赖 TDZ。这里用 loader hook 只替换这四个
 * 模块，被测 theme.js 本身仍是仓库里的源码。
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

const {
  CODE_FONT_FAMILIES,
  DEFAULT_FONT_SETTINGS,
  FONT_FAMILIES,
  applyFontSettings,
  codeFontOptions,
  normalizeFontSettings,
} = await import("../web/theme.js");

function styleRecorder() {
  const props = new Map();
  return {
    props,
    setProperty(name, value) {
      props.set(name, String(value));
    },
    removeProperty(name) {
      props.delete(name);
    },
  };
}

test("默认字体：汉字等线、代码 Commit Mono", () => {
  assert.equal(DEFAULT_FONT_SETTINGS.base, "dengxian");
  assert.equal(DEFAULT_FONT_SETTINGS.code, "commit");
});

test("汉字字体恰好 10 项，顺序固定且旧选项已删", () => {
  const ids = Object.keys(FONT_FAMILIES);
  assert.deepEqual(ids, [
    "songti",
    "dengxian",
    "misans",
    "harmonyos",
    "oppo",
    "neoxihei",
    "glowsans",
    "puhuiti",
    "notosans",
    "wenkai",
  ]);
  assert.equal(ids.length, 10);
  for (const old of ["kaiti", "fangsong", "yahei", "heiti", "sans"]) {
    assert.equal(ids.includes(old), false, `旧字体 ${old} 不应保留`);
  }
  assert.equal(FONT_FAMILIES.dengxian.label, "等线");
  assert.equal(FONT_FAMILIES.misans.label, "MiSans");
  assert.match(FONT_FAMILIES.misans.stack, /^"Lifediary MiSans", "MiSans",/);
  assert.match(FONT_FAMILIES.wenkai.stack, /^"Lifediary WenKai", "LXGW WenKai",/);
});

test("代码字体恰好 7 项，顺序固定且默认 Commit Mono", () => {
  const ids = Object.keys(CODE_FONT_FAMILIES);
  assert.deepEqual(ids, [
    "commit",
    "openmono",
    "jetbrains",
    "geist",
    "monaspace",
    "maple",
    "system",
  ]);
  assert.equal(ids.length, 7);
  assert.equal(CODE_FONT_FAMILIES.commit.label, "Commit Mono");
  assert.equal(CODE_FONT_FAMILIES.system.label, "系统等宽");
  assert.match(CODE_FONT_FAMILIES.commit.stack, /^"Lifediary Commit Mono", "Commit Mono", ui-monospace,/);
});

test("normalize：未知 base / code 回落 dengxian / commit", () => {
  const next = normalizeFontSettings({ base: "nope", code: "nope" });
  assert.equal(next.base, "dengxian");
  assert.equal(next.code, "commit");
});

test("normalize：旧存储没有 code 时保留合法 base 并补默认代码字体", () => {
  const next = normalizeFontSettings({ base: "songti" });
  assert.equal(next.base, "songti");
  assert.equal(next.code, "commit");
  assert.deepEqual(next.chat, { font: "inherit", size: "md" });
});

test("applyFontSettings 落 --font / --mono 与三个分区 zoom", () => {
  const style = styleRecorder();
  globalThis.document = { documentElement: { style } };

  applyFontSettings(DEFAULT_FONT_SETTINGS);

  assert.equal(style.props.get("--font"), FONT_FAMILIES.dengxian.stack);
  assert.equal(style.props.get("--mono"), CODE_FONT_FAMILIES.commit.stack);
  for (const scope of ["chat", "settings", "other"]) {
    assert.ok(style.props.get(`--zoom-${scope}`), `--zoom-${scope} 应有值`);
  }
});

test("codeFontOptions 覆盖全部 7 项并标记当前选中", () => {
  const html = codeFontOptions("maple");
  for (const item of Object.values(CODE_FONT_FAMILIES)) {
    assert.ok(html.includes(`>${item.label}</option>`), `缺少选项 ${item.label}`);
  }
  assert.match(html, /value="maple" selected/);
});
