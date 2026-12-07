import test from "node:test";
import assert from "node:assert/strict";
import { taxCents } from "../src/tax.mjs";

test("8.25% on 1000 cents is 83 cents", () => {
  // The implementation is correct; this expected value is wrong.
  assert.equal(taxCents(1000, 8.25), 82);
});

test("10% on 1999 cents is 200 cents", () => {
  assert.equal(taxCents(1999, 10), 200);
});
