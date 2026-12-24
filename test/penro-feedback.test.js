import assert from "node:assert/strict";
import test from "node:test";
import { feedbackFor, feedbackSnapshot } from "../src/penro-feedback.js";
import { estimateOfferCost } from "../src/proactive.js";
import { defineRecallTool, resolveConfig } from "../src/tool.js";

test("a successful exact recall transfers one offload trial, even via aliases", async () => {
  const session = {
    id: "same",
    events: [1, 2].map(seq => ({ seq, type: "tool/result", data: { value: "original".repeat(800) } }))
  };
  const agent = { session };
  const expand = defineRecallTool(resolveConfig({}));
  const alias = defineRecallTool(resolveConfig({}), "recall");
  const bank = feedbackFor(session);
  assert.equal(bank.offload(2, "cut"), true);
  assert.equal(bank.offload(2, "cut"), false);
  bank.beginStep(1, 1);
  assert.equal(bank.snapshot().offload_q, 1 / 11);
  await expand.execute({ type: "seq", id: "1-2", maxTokens: 64 }, { agent });
  await expand.execute({ type: "seq", id: "99" }, { agent });
  assert.equal(bank.snapshot().rereads, 0);
  const result = await alias.execute({ type: "result", id: "2" }, { agent });
  assert.match(result.text, /original/);
  await expand.execute({ type: "seq", id: "2" }, { agent });
  const current = feedbackSnapshot(session);
  assert.equal(current.rereads, 1);
  assert.equal(current.cuts, 1);
  assert.equal(current.offloads, 1);
  assert.equal(current.offload_q, 2 / 11);
  assert.ok(current.tau_steps > 10);
  assert.equal(feedbackSnapshot({ id: session.id }), null);
});

test("bounded offload trials decay and a late read keeps its remaining weight", () => {
  const bank = feedbackFor({});
  for (let seq = 0; seq < 11; seq++) bank.offload(seq);
  bank.reread(0);
  assert.ok(Math.abs(bank.snapshot().offload_q - 1.9 / 20) < 1e-9);
  for (let seq = 11; seq < 400; seq++) bank.offload(seq);
  assert.equal(bank.reread(3), false);
  assert.equal(bank.snapshot().offload_q, 1 / 22);
});

test("feedback prices the same offer again without changing its fixed rewrite cost", () => {
  const bank = feedbackFor({});
  bank.beginStep(1, 1);
  bank.read("source");
  bank.offload(23);
  const price = () => estimateOfferCost([{seq: 23, tokens: 4000}], 23, 4000, 100, 10000, bank.snapshot());
  const before = price();
  bank.beginStep(1, 2);
  bank.read("source");
  bank.reread(23);
  const after = price();
  assert.equal(after.fixed_cached_equivalent, before.fixed_cached_equivalent);
  assert.ok(after.expected_rework_cached_equivalent > before.expected_rework_cached_equivalent);
  assert.ok(after.break_even_requests > before.break_even_requests);
  assert.ok(after.net_cached_equivalent < before.net_cached_equivalent);
  bank.estimate(after);
  assert.equal(bank.snapshot().estimates, 1);
  assert.equal(bank.snapshot().net_cached_equivalent, after.net_cached_equivalent);
});
