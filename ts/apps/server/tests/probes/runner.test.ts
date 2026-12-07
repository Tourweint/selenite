/**
 * 探针 runner 自测（2026-12-06 P0.1）
 *
 * 只测纯逻辑：目录扫描、名字匹配、参数解析。不 spawn 真探针。
 */

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { collectProbes, findProbe, parseArgs } from "./runner.ts";

const root = mkdtempSync(path.join(tmpdir(), "lifediary-probe-runner-"));

after(() => {
  rmSync(root, { recursive: true, force: true });
});

test("collectProbes: 空目录返回空数组", () => {
  const empty = path.join(root, "empty");
  mkdirSync(empty, { recursive: true });
  assert.deepEqual(collectProbes(empty), []);
});

test("collectProbes: 递归收集 *.probe.ts，忽略单测/普通 ts，name 去掉后缀", () => {
  const dir = path.join(root, "nested");
  mkdirSync(path.join(dir, "http-session"), { recursive: true });
  writeFileSync(path.join(dir, "http-session", "http.probe.ts"), "export {};\n");
  writeFileSync(path.join(dir, "http-session", "steer.probe.ts"), "export {};\n");
  writeFileSync(path.join(dir, "http-session", "helper.ts"), "export {};\n");
  writeFileSync(path.join(dir, "runner.test.ts"), "export {};\n");

  const probes = collectProbes(dir);
  assert.deepEqual(
    probes.map((probe) => probe.name),
    ["http", "steer"],
  );
  assert.ok(probes.every((probe) => probe.file.endsWith(".probe.ts")));
});

test("findProbe: 精确匹配；缺失返回 null；同名冲突抛错", () => {
  const probes = collectProbes(root);
  const http = probes.find((probe) => probe.name === "http");
  assert.ok(http);
  assert.equal(findProbe(probes, "http"), http);
  assert.equal(findProbe(probes, "ht"), null);
  assert.equal(findProbe(probes, "http-session/http"), null, "按文件名精确匹配，不按路径");

  const duplicate = [
    { name: "dup", file: path.join(root, "a", "dup.probe.ts") },
    { name: "dup", file: path.join(root, "b", "dup.probe.ts") },
  ];
  assert.throws(() => findProbe(duplicate, "dup"), /ambiguous/);
});

test("parseArgs: --suite / --list / --case 透传 / -- 之后原样保留", () => {
  const args = parseArgs(["--suite=durable", "--case=abc", "--case", "def,ghi", "--", "--foo", "bar"]);
  assert.equal(args.suite, "durable");
  assert.deepEqual(args.caseArgs, ["--case=abc", "--case=def,ghi"]);
  assert.deepEqual(args.passthrough, ["--foo", "bar"]);
  assert.equal(args.list, false);
});

test("parseArgs: --list 与空参数；未知选项抛错；缺值抛错", () => {
  assert.equal(parseArgs(["--list"]).list, true);
  assert.deepEqual(parseArgs([]), { list: false, help: false, caseArgs: [], passthrough: [] });
  assert.throws(() => parseArgs(["--nope"]), /unknown option/);
  assert.throws(() => parseArgs(["--suite"]), /missing value/);
});
