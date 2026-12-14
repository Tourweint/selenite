import assert from "node:assert/strict";
import { register } from "node:module";
import { test } from "node:test";

/**
 * 字体设置的口径（2026-12-07）：汉字 10 项 / 默认等线，代码字体 7 项 / 默认 Commit Mono，
 * 旧存储自动补默认值，apply 落 --font / --mono / 三个分区 zoom。
 * 2026-12-12：新增全局拉丁槽 `latin`（默认 inherit），Allo 只前置到生效栈，不进汉字清单。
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
  FONT_LATIN_FAMILIES,
  applyFontSettings,
  codeFontOptions,
  latinFontOptions,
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

test("默认字体：汉字等线、拉丁跟随中文字体、代码 Commit Mono", () => {
  assert.equal(DEFAULT_FONT_SETTINGS.base, "dengxian");
  assert.equal(DEFAULT_FONT_SETTINGS.latin, "inherit");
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

test("拉丁槽恰好 2 项：inherit 默认、allo 只前置家族名", () => {
  const ids = Object.keys(FONT_LATIN_FAMILIES);
  assert.deepEqual(ids, ["inherit", "allo"]);
  assert.equal(FONT_LATIN_FAMILIES.inherit.label, "跟随中文字体");
  assert.equal(FONT_LATIN_FAMILIES.allo.label, "Allo");
  assert.equal(FONT_LATIN_FAMILIES.allo.stack, '"Lifediary Allo"');
  assert.equal(FONT_LATIN_FAMILIES.inherit.stack, undefined);
});

test("latinFontOptions 覆盖两项并标记当前选中", () => {
  const html = latinFontOptions("allo");
  assert.match(html, /value="inherit">跟随中文字体<\/option>/);
  assert.match(html, /value="allo" selected>Allo<\/option>/);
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

test("normalize：未知 base / latin / code 回落 dengxian / inherit / commit", () => {
  const next = normalizeFontSettings({ base: "nope", latin: "nope", code: "nope" });
  assert.equal(next.base, "dengxian");
  assert.equal(next.latin, "inherit");
  assert.equal(next.code, "commit");
});

test("normalize：旧存储没有 latin / code 时保留合法 base 并补默认值", () => {
  const next = normalizeFontSettings({ base: "songti" });
  assert.equal(next.base, "songti");
  assert.equal(next.latin, "inherit");
  assert.equal(next.code, "commit");
  assert.deepEqual(next.chat, { font: "inherit", size: "md" });
});

test("applyFontSettings 落 --font / --mono 与三个分区 zoom", () => {
  const style = styleRecorder();
  globalThis.document = { documentElement: { style } };

  applyFontSettings(DEFAULT_FONT_SETTINGS);

  assert.equal(style.props.get("--font"), FONT_FAMILIES.dengxian.stack);
  assert.equal(style.props.get("--mono"), CODE_FONT_FAMILIES.commit.stack);
  assert.equal(style.props.has("--font-chat"), false);
  for (const scope of ["chat", "settings", "other"]) {
    assert.ok(style.props.get(`--zoom-${scope}`), `--zoom-${scope} 应有值`);
  }
});

test("applyFontSettings：latin=inherit 时各分区栈与旧版逐字节一致", () => {
  const style = styleRecorder();
  globalThis.document = { documentElement: { style } };

  applyFontSettings({
    base: "dengxian",
    latin: "inherit",
    code: "commit",
    chat: { font: "misans", size: "lg" },
    settings: { font: "inherit", size: "md" },
    other: { font: "wenkai", size: "xl" },
  });

  assert.equal(style.props.get("--font"), FONT_FAMILIES.dengxian.stack);
  assert.equal(style.props.get("--font-chat"), FONT_FAMILIES.misans.stack);
  assert.equal(style.props.get("--font-other"), FONT_FAMILIES.wenkai.stack);
  assert.equal(style.props.has("--font-settings"), false);
});

test("applyFontSettings：latin=allo 前置到全站与具体分区，跟随全站的分区不写覆盖", () => {
  const style = styleRecorder();
  globalThis.document = { documentElement: { style } };

  applyFontSettings({
    base: "misans",
    latin: "allo",
    code: "commit",
    chat: { font: "wenkai", size: "md" },
    settings: { font: "inherit", size: "md" },
    other: { font: "inherit", size: "md" },
  });

  assert.equal(style.props.get("--font"), `"Lifediary Allo", ${FONT_FAMILIES.misans.stack}`);
  assert.equal(style.props.get("--font-chat"), `"Lifediary Allo", ${FONT_FAMILIES.wenkai.stack}`);
  assert.equal(style.props.has("--font-settings"), false);
  assert.equal(style.props.has("--font-other"), false);
  assert.equal(style.props.get("--mono"), CODE_FONT_FAMILIES.commit.stack);
});

test("codeFontOptions 覆盖全部 7 项并标记当前选中", () => {
  const html = codeFontOptions("maple");
  for (const item of Object.values(CODE_FONT_FAMILIES)) {
    assert.ok(html.includes(`>${item.label}</option>`), `缺少选项 ${item.label}`);
  }
  assert.match(html, /value="maple" selected/);
});
