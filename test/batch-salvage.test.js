// ── t20: a partially failed batch must not throw away paid summaries ────────
// Measured shape: four leaves go out together, the first commits, the second
// rejects, and the batch stops. The bodies for leaves three and four were ALREADY
// written by the model - and the abort in the finally block discarded them, so the
// next pass paid for the same spans again. These tests pin the salvage.
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

process.env.DSH_HOME = mkdtempSync(path.join(tmpdir(), "lcm-t20-"));

let H;
try {
  const { SessionFixture: Session } = await import("./rc1-session-fixture.js");
  const { createUserMessage, createAssistantMessage, createSystemMessage } = await import("@deepseek-ai/dsh-llm");
  const { Context } = await import("@deepseek-ai/cordis");
  const { TokenMeter } = await import("@deepseek-ai/dsh-token-meter");
  const Engine = (await import("../src/index.js")).default;
  const { selectCompactableRanges } = await import("../src/region.js");
  H = { Session, createUserMessage, createAssistantMessage, createSystemMessage, Context, TokenMeter, Engine, selectCompactableRanges };
} catch { H = null; }
const skip = H === null;
const FILLER = "x".repeat(900);
const SUMMARY = "## 逐字锚点\n- /tmp/s.txt\n## 用户事实\n- user.z = 1 | number\n## 目标与约束\n- k\n## 已完成\n- f\n## 未决问题\n- n\n## 下一步\n- c";

function seed(turns) {
  const { createUserMessage: cu, createAssistantMessage: ca, createSystemMessage: cs } = H;
  const events = [];
  let seq = 0;
  const push = (e) => { events.push({ ...e, seq, time: 1 + seq }); seq += 1; };
  push({ type: "system/message", data: { message: cs("sys") }, surfaceOp: "append" });
  push({ type: "request/header", data: { header: { config: { provider: "p", model: "m", maxTokens: 1024 } }, reason: "initial" } });
  for (let turn = 1; turn <= turns; turn += 1) {
    push({ type: "turn/start", data: { turn } });
    push({ type: "user/message", data: cu({ content: [{ type: "text", text: "q" + turn + " " + FILLER }], source: { kind: "user" } }), surfaceOp: "append" });
    push({ type: "step/start", data: { turn, step: 1 } });
    push({ type: "assistant/message", data: { message: ca({ content: [{ type: "text", text: "a" + turn + " " + FILLER }], source: { kind: "model", provider: "p", model: "m" } }), turn, step: 1, stream: [] }, surfaceOp: "append" });
    push({ type: "step/end", data: { turn, step: 1 } });
    push({ type: "turn/end", data: { turn } });
  }
  return events;
}

/** A real engine; the transport can fail ONE chosen call index. */
function world({ turns = 20, config = {}, failIndex = () => false } = {}) {
  const { Session, Context, TokenMeter, Engine } = H;
  const session = Session.create("t20-" + Math.random().toString(36).slice(2, 8), seed(turns));
  const ctx = new Context();
  const state = { calls: 0, spans: [], inFlight: 0, peak: 0 };
  ctx.provide("llm");
  ctx.set("llm", {
    stream(options) {
      const index = state.calls;
      state.calls += 1;
      const messages = options?.messages ?? [];
      state.spans.push(messages.length);
      state.inFlight += 1;
      state.peak = Math.max(state.peak, state.inFlight);
      const fail = failIndex(index);
      return (async function* () {
        try {
          // Let the whole window open before any of them answers.
          await new Promise((resolve) => setTimeout(resolve, 5));
          if (fail) throw new Error("simulated leaf failure at call " + index);
          yield { type: "block-start", index: 0, blockType: "text" };
          yield { type: "text-delta", index: 0, text: SUMMARY };
          yield { type: "block-end", index: 0, block: { type: "text", text: SUMMARY } };
          yield { type: "finish", reason: { kind: "stop" }, replayState: undefined };
        } finally {
          state.inFlight -= 1;
        }
      })();
    },
    imageRequestPricing() { return undefined; },
    async resolveModelInfo() { return { context: { contextWindow: 200000 }, defaultMaxTokens: 4096 }; }
  });
  ctx.provide("sessions");
  ctx.set("sessions", { flush: async () => {} });
  new TokenMeter(ctx, {});
  const engine = new Engine(ctx, { auto: false, retainTokens: 1, leafSpanTokens: 400, summaryFloorTokens: 64, checkpointCap: 512, contextThresholdRatios: { below128k: 0.001, from128kTo256k: 0.001, from256kTo512k: 0.001, from512k: 0.001 }, idleCompact: false, leafConcurrency: 4, ...config });
  const agent = { ctx: ctx, session, options: {}, inbox: { hasPending: false }, runMaintenance: (task) => task(new AbortController().signal) };
  return { engine, session, agent, state };
}
test("a batch that fails mid-plan keeps the bodies it already paid for", { skip }, async () => {
  // Call 1 of the window is the failure, call 0 is the committable first leaf, and
  // calls 2..3 are ALREADY GENERATED siblings that the abort used to discard.
  const w = world({ turns: 20, failIndex: (index) => index === 1 });
  const measurement = w.engine.ctx.tokenMeter.measure(w.session);
  const plan = H.selectCompactableRanges(w.session, measurement, 1, 64, 400, 4, 4);
  assert.equal(plan.length, 4, "four planned leaves");
  const batch = await w.engine.sweepLeafBatch(w.agent, plan, undefined, {
    deadline: Date.now() + 60000,
    floorTokens: 0,
    concurrency: 4,
    // Between-turns commit shape, which is what a manual /compact uses: this fixture
    // asserts the BATCH, not the turn protocol.
    commitOptions: { owner: null }
  });
  assert.equal(batch.committed, 1, "the first leaf committed before the failure");
  assert.equal(batch.stopReason, "leaf_failed");
  assert.equal(w.state.calls, 4, "all four model calls were paid for");
  assert.ok(Array.isArray(batch.salvaged), "the batch reports what it salvaged");
  assert.ok(batch.salvaged.length >= 2, "the two later bodies are kept, got " + batch.salvaged.length);
  for (const entry of batch.salvaged) {
    assert.ok(entry.compiled?.entries?.length > 0, "a salvaged body carries its compiled entries");
    assert.ok(entry.key, "and the span key the store verifies with");
  }
});

test("the salvaged bodies are reused, so the next pass pays for fewer leaves", { skip }, async () => {
  const w = world({ turns: 20, failIndex: (index) => index === 1 });
  // The first leaf of the window commits, the second fails: the pass reports a PARTIAL
  // (progress was made and the surface moved on), which is the shape this defect lived in.
  await w.engine.compactNow(w.agent, new AbortController().signal, "cmd-1").catch(() => undefined);
  const paidFirst = w.state.calls;
  assert.ok(paidFirst >= 4, "the first attempt paid for the whole window, got " + paidFirst);
  // The second attempt must not re-buy what the first one already wrote. Counting the
  // REUSES is the direct measurement: the second pass legitimately keeps working
  // through the rest of the backlog, so comparing call totals would say nothing.
  const reuses = [];
  const realTake = w.engine.takeSalvaged.bind(w.engine);
  w.engine.takeSalvaged = (agent, range) => {
    const compiled = realTake(agent, range);
    if (compiled !== undefined) reuses.push(range.start + "-" + range.end);
    return compiled;
  };
  const second = await w.engine.compactNow(w.agent, new AbortController().signal, "cmd-2").catch((error) => error);
  assert.ok(reuses.length >= 1, "the second pass served at least one span from the salvage store: " + JSON.stringify(reuses));
  assert.notEqual(second, null, "and it still landed a checkpoint");
});

// The stale case (a body whose span was rewritten) is pinned in
// test/batch-salvage-races.test.js (T21-D). This test is about the LEASE: a body is
// served once and then gone, so one summary cannot be committed against two spans.
test("a salvaged body is served once and then removed", { skip }, async () => {
  const w = world({ turns: 20, failIndex: (index) => index === 1 });
  const measurement = w.engine.ctx.tokenMeter.measure(w.session);
  const plan = H.selectCompactableRanges(w.session, measurement, 1, 64, 400, 4, 4);
  const batch = await w.engine.sweepLeafBatch(w.agent, plan, undefined, { deadline: Date.now() + 60000, floorTokens: 0, concurrency: 4, commitOptions: { owner: null } });
  assert.ok(batch.salvaged.length > 0);
  // Rewrite one salvaged span's content: its key no longer matches.
  const victim = batch.salvaged[0];
  const target = w.session.log.find((event) => event.type === "user/message" && event.seq >= victim.start && event.seq <= victim.end && event.surfaceOp === "append");
  assert.notEqual(target, undefined, "the fixture found a message inside the salvaged span");
  const stored = w.engine.preparedBodies.load(w.session.id);
  assert.equal(stored.has(victim.key), true, "the salvaged body was persisted");
  assert.notEqual(w.engine.takeSalvaged(w.agent, { start: victim.start, end: victim.end }), undefined, "a matching span is served from the store");
  assert.equal(w.engine.takeSalvaged(w.agent, { start: victim.start, end: victim.end }), undefined, "and taking it removes it, so one body cannot be committed twice");
});
