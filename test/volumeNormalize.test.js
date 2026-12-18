import test from "node:test";
import assert from "node:assert/strict";
import { sizesEquivalent, toCanonicalMl } from "../products-skus/import/volumeNormalize.js";

test("canonical ml: 750 ML equals 0.75 L", () => {
  assert.equal(toCanonicalMl("750", "ML"), 750);
  assert.equal(toCanonicalMl("0.75", "L"), 750);
  assert.ok(sizesEquivalent("750", "ML", "0.75", "L"));
});

test("canonical ml: 75 CL equals 750 ML", () => {
  assert.ok(sizesEquivalent("75", "CL", "750", "ML"));
});