import assert from "node:assert/strict";
import test from "node:test";
import { isSurfaceEligibleType } from "@deepseek-ai/dsh-session";

test("session eligibility is imported from the public package root", () => {
  assert.equal(typeof isSurfaceEligibleType, "function");
  assert.equal(isSurfaceEligibleType("user/message"), true);
  assert.equal(isSurfaceEligibleType("assistant/message"), true);
  assert.equal(isSurfaceEligibleType("step/start"), false);
});
