import test from "node:test";
import assert from "node:assert/strict";
import { formatBytes } from "../src/format.mjs";

test("zero bytes has no decimals", () => {
  assert.equal(formatBytes(0), "0 B");
});

test("1023 bytes stays in bytes", () => {
  assert.equal(formatBytes(1023), "1023 B");
});

test("1024 bytes is 1.0 KB", () => {
  assert.equal(formatBytes(1024), "1.0 KB");
});

test("1536 bytes is 1.5 KB", () => {
  assert.equal(formatBytes(1536), "1.5 KB");
});

test("1048576 bytes is 1.0 MB", () => {
  assert.equal(formatBytes(1048576), "1.0 MB");
});
