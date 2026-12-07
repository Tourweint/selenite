import test from "node:test";
import assert from "node:assert/strict";
import { parseDuration } from "../src/duration.mjs";

test("hours and minutes", () => {
  assert.equal(parseDuration("1h30m"), 5400);
});

test("seconds", () => {
  assert.equal(parseDuration("45s"), 45);
});

test("hours only", () => {
  assert.equal(parseDuration("2h"), 7200);
});

test("zero", () => {
  assert.equal(parseDuration("0s"), 0);
});

test("minutes may exceed 59", () => {
  assert.equal(parseDuration("90m"), 5400);
});

test("invalid input throws", () => {
  assert.throws(() => parseDuration("abc"), /invalid|duration|parse/i);
});
