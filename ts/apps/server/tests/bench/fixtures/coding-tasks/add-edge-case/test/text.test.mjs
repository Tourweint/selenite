import test from "node:test";
import assert from "node:assert/strict";
import { initials } from "../src/text.mjs";

test("empty input returns an empty string", () => {
  assert.equal(initials(""), "");
});

test("whitespace-only input returns an empty string", () => {
  assert.equal(initials("   "), "");
});

test("multiple words use the first letter of each word", () => {
  assert.equal(initials("Ada Lovelace"), "AL");
});

test("single word is uppercased", () => {
  assert.equal(initials("grace"), "G");
});
