import { test } from "node:test";
import assert from "node:assert/strict";
import { discountFor, shippingFor } from "../src/discount.mjs";

// Deliberately weak tests: happy paths only, no boundary values.
// Run Test the Tests against this folder and watch breaks survive:
//   node ../../test-the-tests.mjs . --all
test("big member order gets a discount", () => {
  assert.equal(discountFor(150, true), 20);
});

test("small order gets no discount", () => {
  assert.equal(discountFor(10, false), 0);
});

test("shipping is positive", () => {
  assert.ok(shippingFor(2) > 0);
});
