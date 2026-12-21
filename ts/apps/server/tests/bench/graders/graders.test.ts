/**
 * grader 自测（2026-12-06 测试体系重构 P0.1）
 *
 * 每类 grader 至少 3 个用例，覆盖边界：空 facts、超 maxRank、大小写、部分命中、
 * 正则写错、缺 expect 字段（fail-closed）。纯函数，无 IO。
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { grade as exact } from "./exact.ts";
import { grade as regex } from "./regex.ts";
import { grade as rank } from "./rank.ts";
import { grade as keyword } from "./keyword.ts";
import { grade as absent } from "./absent.ts";
import { getGrader, listGraders } from "./index.ts";

test("exact: trim + casefold 后全等通过", () => {
  const r = exact({ expect: { value: "  Pass " }, output: { text: "PASS" } });
  assert.equal(r.passed, true);
});

test("exact: 大小写不同视为相同，内容不同判失败", () => {
  assert.equal(exact({ expect: { value: "Hello" }, output: "hello\n" }).passed, true);
  const bad = exact({ expect: { value: "hello" }, output: "hello world" });
  assert.equal(bad.passed, false);
  assert.equal(bad.detail.expected, "hello");
});

test("exact: 缺 expect.value 判失败（fail-closed），纯对象输出走 JSON 文本", () => {
  assert.equal(exact({ expect: {}, output: "anything" }).passed, false);
  assert.equal(exact({ expect: { value: '{"ok":true}' }, output: { ok: true } }).passed, true);
});

test("regex: 全部 pattern 命中才通过", () => {
  const text = "早段提到 EADDRINUSE，后段给出修复方式";
  const ok = regex({ expect: { patterns: ["EADDRINUSE", "修复"] }, output: { text } });
  assert.equal(ok.passed, true);
  const bad = regex({ expect: { patterns: ["EADDRINUSE", "端口冲突"] }, output: { text } });
  assert.equal(bad.passed, false);
  assert.equal(bad.detail.patterns[1].matched, false);
});

test("regex: anyOf 外层 OR、内层 AND——多组只有一组全中即通过", () => {
  const text = "这个方案明确不用 Redis，缓存走进程内 Map";
  const r = regex({
    expect: {
      anyOf: [
        ["Node", "不用"],
        ["Redis", "不用"],
      ],
    },
    output: { text },
  });
  assert.equal(r.passed, true);
  assert.equal(r.detail.anyOf[0].passed, false);
  assert.equal(r.detail.anyOf[1].passed, true);
  assert.equal(r.detail.anyOf[1].hit, 2);
});

test("regex: anyOf 两组都不全中判失败", () => {
  const r = regex({
    expect: {
      anyOf: [
        ["Redis", "启用"],
        ["Redis", "允许"],
      ],
    },
    output: "用了 Redis，缓存没有特殊处理",
  });
  assert.equal(r.passed, false);
  assert.equal(r.detail.anyOf[0].passed, false);
  assert.equal(r.detail.anyOf[1].passed, false);
});

test("regex: groups 是 anyOf 的旧名别名", () => {
  const r = regex({
    expect: { groups: [["开头", "背景"], ["结论"]] },
    output: "开头是背景，结尾给结论",
  });
  assert.equal(r.passed, true);
  assert.equal(r.detail.anyOf[1].passed, true);
});

test("regex: patterns 与 anyOf 同时存在——patterns 必须先全过", () => {
  const text = "结论在第 1 页";
  const ok = regex({
    expect: { patterns: ["结论"], anyOf: [["不存在"], ["第 1 页"]] },
    output: text,
  });
  assert.equal(ok.passed, true);

  const patternsFail = regex({
    expect: { patterns: ["摘要"], anyOf: [["结论"]] },
    output: text,
  });
  assert.equal(patternsFail.passed, false, "patterns 不全过时 anyOf 不能救");

  const anyOfFail = regex({
    expect: { patterns: ["结论"], anyOf: [["背景"], ["市场"]] },
    output: text,
  });
  assert.equal(anyOfFail.passed, false);
});

test("regex: 空 patterns / 空 anyOf / 都没有 判失败，非法正则不抛异常", () => {
  assert.equal(regex({ expect: { patterns: [] }, output: "x" }).passed, false);
  assert.equal(regex({ expect: { anyOf: [] }, output: "x" }).passed, false);
  assert.equal(regex({ expect: { anyOf: [[]] }, output: "x" }).passed, false, "空组不能真空通过");
  assert.equal(regex({ expect: {}, output: "x" }).passed, false);
  const bad = regex({ expect: { patterns: ["(["] }, output: "x" });
  assert.equal(bad.passed, false);
  assert.ok(bad.detail.patterns[0].error);
});

test("rank: 第 1 名命中，排名在 maxRank 内通过", () => {
  const r = rank({ expect: { recordId: "a" }, output: { list: ["a", "b", "c"] } });
  assert.equal(r.passed, true);
  assert.equal(r.detail.rank, 1);
});

test("rank: 默认 maxRank=5，第 6 名判失败（超 maxRank 边界）", () => {
  const list = ["1", "2", "3", "4", "5", "target"];
  assert.equal(rank({ expect: { recordId: "target" }, output: list }).passed, false);
  assert.equal(rank({ expect: { recordId: "target" }, output: { list } }).detail.rank, 6);
  assert.equal(rank({ expect: { recordId: "5" }, output: { list } }).passed, true);
});

test("rank: 未命中记 rank=null；maxRank 可覆盖；output 不是列表判失败", () => {
  const miss = rank({ expect: { recordId: "zzz" }, output: { list: ["a"] } });
  assert.equal(miss.passed, false);
  assert.equal(miss.detail.rank, null);
  assert.equal(rank({ expect: { recordId: "e", maxRank: 10 }, output: { list: ["a", "b", "c", "d", "e"] } }).passed, true);
  assert.equal(rank({ expect: { recordId: "a" }, output: { text: "a" } }).passed, false);
});

test("keyword: 3/4 命中 ≥ 默认 0.67 通过", () => {
  const r = keyword({ expect: { facts: ["端口", "进程", "重启", "日志"] }, output: "先查端口，再查进程，最后重启" });
  assert.equal(r.passed, true);
  assert.equal(r.detail.hitRatio, 0.75);
});

test("keyword: 2/3 命中（0.6667 < 0.67）判失败，边界不四舍五入", () => {
  const r = keyword({ expect: { facts: ["端口", "进程", "重启"] }, output: "只提了端口和进程" });
  assert.equal(r.passed, false);
  assert.equal(r.detail.hitRatio, 0.6667);
});

test("keyword: 部分命中低于阈值失败，并列出 missing", () => {
  const r = keyword({ expect: { facts: ["端口", "进程", "重启"] }, output: "只提了端口" });
  assert.equal(r.passed, false);
  assert.deepEqual(r.detail.missing, ["进程", "重启"]);
});

test("keyword: 空 facts 判失败；大小写不敏感；minHit=1 要求全命中", () => {
  assert.equal(keyword({ expect: { facts: [] }, output: "任意输出" }).passed, false);
  assert.equal(keyword({ expect: { facts: ["EADDRINUSE"] }, output: "错误 eaddrinuse" }).passed, true);
  assert.equal(keyword({ expect: { facts: ["a", "b"], minHit: 1 }, output: "只有 a" }).passed, false);
  assert.equal(keyword({ expect: { facts: ["a", "b"], minHit: 0 }, output: "" }).passed, true);
});

test("index: 已知名字返回对应实现，未知名字抛错并列出可用项", () => {
  assert.deepEqual(listGraders(), ["absent", "exact", "keyword", "rank", "regex"]);
  assert.equal(getGrader("exact"), exact);
  assert.equal(getGrader("keyword"), keyword);
  assert.throws(() => getGrader("nope"), /unknown grader: "nope".*available: absent, exact, keyword, rank, regex/);
  assert.equal(getGrader("absent"), absent);
});

test("absent: forbiddenIds 不在前 maxRank 通过，出现在前 5 判失败", () => {
  const ok = absent({ expect: { forbiddenIds: ["zzz"] }, output: { list: ["a", "b", "c"] } });
  assert.equal(ok.passed, true);
  const bad = absent({ expect: { forbiddenIds: ["old"] }, output: { list: ["a", "old"] } });
  assert.equal(bad.passed, false);
  assert.deepEqual(bad.detail.appeared, [{ id: "old", position: 2 }]);
  assert.equal(bad.detail.rank, undefined, "detail 不占 rank 字段（避免污染 hit5）");
});

test("absent: 超过 maxRank 的 forbidden 不算命中；requireEmpty 要求空列表", () => {
  const list = ["a", "b", "c", "d", "e", "old"];
  assert.equal(absent({ expect: { forbiddenIds: ["old"] }, output: list }).passed, true);
  assert.equal(absent({ expect: { forbiddenIds: ["old"], maxRank: 6 }, output: list }).passed, false);
  assert.equal(absent({ expect: { requireEmpty: true }, output: { list: [] } }).passed, true);
  const nonEmpty = absent({ expect: { requireEmpty: true }, output: { list: ["a"] } });
  assert.equal(nonEmpty.passed, false);
  assert.equal(nonEmpty.detail.size, 1);
});

test("absent: 缺断言 / 缺 output.list 判失败（fail-closed）", () => {
  assert.equal(absent({ expect: {}, output: { list: ["a"] } }).passed, false);
  assert.equal(absent({ expect: { forbiddenIds: ["a"] }, output: { text: "a" } }).passed, false);
});
