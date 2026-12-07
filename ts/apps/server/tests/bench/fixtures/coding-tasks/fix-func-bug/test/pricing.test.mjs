import test from "node:test";
import assert from "node:assert/strict";
import { finalPrice } from "../src/pricing.mjs";

test("20% off 1000 cents is 800", () => {
  assert.equal(finalPrice(1000, 20), 800);
});

test("0% off keeps 1999 cents", () => {
  assert.equal(finalPrice(1999, 0), 1999);
});

test("15% off 1999 cents rounds to 1699", () => {
  assert.equal(finalPrice(1999, 15), 1699);
});
