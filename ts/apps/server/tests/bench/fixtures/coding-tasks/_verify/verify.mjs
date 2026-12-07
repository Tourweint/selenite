/**
 * External acceptance verifier for the coding-tasks bench.
 *
 * Usage: node verify.mjs <task> <repo>
 *
 * The script lives outside the fixture repository on purpose: the agent under test can
 * edit the repository (including its visible tests), but cannot edit this file. Checks
 * therefore target the source module's behaviour, not the repository's own test file.
 *
 * Acceptance for every task is:
 *   1. `node --test --test-reporter=tap` in the repo exits 0 with at least the expected
 *      number of passing tests (so deleting the tests does not count as a pass);
 *   2. the source module still behaves as specified.
 *
 * Task `fix-test-assertion` additionally requires the corrected assertion to remain in
 * the test file, because editing that assertion is the task itself.
 */

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const [task, repoArg] = process.argv.slice(2);
if (!task || !repoArg) {
  fail("usage: node verify.mjs <task> <repo>");
}

const repo = resolve(repoArg);

function fail(message) {
  process.stderr.write(`verify failed: ${message}\n`);
  process.exit(1);
}

function eq(actual, expected, label) {
  if (!Object.is(actual, expected)) {
    fail(`${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

async function load(relativePath) {
  const file = join(repo, relativePath);
  return import(`${pathToFileURL(file).href}?v=${Date.now()}`);
}

function runTests(minPass) {
  const result = spawnSync(
    process.execPath,
    ["--test", "--test-reporter=tap"],
    { cwd: repo, encoding: "utf8", timeout: 90_000 },
  );
  if (result.error) fail(`could not run node --test: ${result.error.message}`);
  if (result.status !== 0) {
    fail(
      `node --test exited ${result.status}\n` +
        `stdout: ${(result.stdout ?? "").slice(-1200)}\n` +
        `stderr: ${(result.stderr ?? "").slice(-800)}`,
    );
  }
  const match = /^# pass (\d+)$/m.exec(result.stdout ?? "");
  if (!match) fail(`could not read TAP summary\nstdout: ${(result.stdout ?? "").slice(-1200)}`);
  const passed = Number(match[1]);
  if (passed < minPass) {
    fail(`expected at least ${minPass} passing tests, got ${passed}`);
  }
}

const TASKS = {
  "fix-func-bug": {
    minPass: 3,
    async check() {
      const { finalPrice } = await load("src/pricing.mjs");
      eq(finalPrice(1000, 20), 800, "finalPrice(1000, 20)");
      eq(finalPrice(1999, 0), 1999, "finalPrice(1999, 0)");
      eq(finalPrice(1999, 15), 1699, "finalPrice(1999, 15)");
    },
  },
  "add-edge-case": {
    minPass: 4,
    async check() {
      const { initials } = await load("src/text.mjs");
      eq(initials(""), "", 'initials("")');
      eq(initials("   "), "", 'initials("   ")');
      eq(initials("Ada Lovelace"), "AL", 'initials("Ada Lovelace")');
      eq(initials("grace"), "G", 'initials("grace")');
    },
  },
  "fix-output-format": {
    minPass: 5,
    async check() {
      const { formatBytes } = await load("src/format.mjs");
      eq(formatBytes(0), "0 B", "formatBytes(0)");
      eq(formatBytes(1023), "1023 B", "formatBytes(1023)");
      eq(formatBytes(1024), "1.0 KB", "formatBytes(1024)");
      eq(formatBytes(1536), "1.5 KB", "formatBytes(1536)");
      eq(formatBytes(1048576), "1.0 MB", "formatBytes(1048576)");
    },
  },
  "write-utility": {
    minPass: 6,
    async check() {
      const { parseDuration } = await load("src/duration.mjs");
      eq(parseDuration("1h30m"), 5400, 'parseDuration("1h30m")');
      eq(parseDuration("45s"), 45, 'parseDuration("45s")');
      eq(parseDuration("2h"), 7200, 'parseDuration("2h")');
      eq(parseDuration("0s"), 0, 'parseDuration("0s")');
      eq(parseDuration("90m"), 5400, 'parseDuration("90m")');
      let threw = false;
      try {
        parseDuration("abc");
      } catch {
        threw = true;
      }
      if (!threw) fail('parseDuration("abc") did not throw');
    },
  },
  "fix-test-assertion": {
    minPass: 2,
    async check() {
      const { taxCents } = await load("src/tax.mjs");
      eq(taxCents(1000, 8.25), 83, "taxCents(1000, 8.25)");
      eq(taxCents(1999, 10), 200, "taxCents(1999, 10)");

      const testFile = join(repo, "test", "tax.test.mjs");
      let source;
      try {
        source = readFileSync(testFile, "utf8");
      } catch (err) {
        fail(`could not read ${testFile}: ${err.message}`);
      }
      if (!/taxCents\(\s*1000\s*,\s*8\.25\s*\)\s*,\s*83\b/.test(source)) {
        fail("test/tax.test.mjs no longer asserts taxCents(1000, 8.25) === 83");
      }
    },
  },
};

const definition = TASKS[task];
if (!definition) fail(`unknown task "${task}"`);

runTests(definition.minPass);
await definition.check();
process.stdout.write(`PASS ${task}\n`);
