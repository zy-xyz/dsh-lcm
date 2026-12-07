import test from "node:test";
import assert from "node:assert/strict";
import { manualBudget } from "../src/manual-budget.js";

test("remaining work is priced after spent wall, never against the original start", () => {
  const next = manualBudget({ startedAt: 0, now: 1000000, remainingLeaves: 3,
    batchWidth: 3, leafWallMs: 25000, floorMs: 120000, reserveMs: 10000 });
  assert.equal(next, 1085000);
  assert.ok(next > 1000000, "a late fast batch cannot declare all earlier slow work out of budget");
});

test("a faster batch cannot move a previously derived deadline backwards", () => {
  const next = manualBudget({ startedAt: 0, now: 200000, remainingLeaves: 4,
    batchWidth: 4, leafWallMs: 1000, floorMs: 120000, reserveMs: 10000, previousDeadline: 500000 });
  assert.equal(next, 500000);
});

test("the estimate always covers the next admitted batch and finalize reserve", () => {
  const next = manualBudget({ startedAt: 0, now: 400000, remainingLeaves: 1,
    batchWidth: 4, leafWallMs: 30000, floorMs: 120000, reserveMs: 10000 });
  assert.equal(next, 530000);
});
