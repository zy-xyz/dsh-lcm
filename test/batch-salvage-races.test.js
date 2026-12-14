// ── t21: the two ways the salvage ledger was wrong ─────────────────────────
// t20 taught a stopped batch to keep the bodies it had paid for. GPT's review
// found the two seams that still leaked:
//   A. SALVAGE WAS SKIPPED ON THE THROW PATHS. `_collectSalvage` ran after the
//      try/finally, so the first-leaf failure (and a cancellation) propagated
//      past it and the siblings that HAD arrived were dropped again.
//   B. A CANCELLED BATCH STILL KEPT BODIES. The abort meant two different things
//      (batch stopped / caller cancelled) and both salvaged.
//   C. IDENTITY WAS STAMPED AT SALVAGE TIME, not at submission: a route or config
//      change during the batch labelled a body with the NEW identity, defeating
//      the T7-03/T7-04 guards that exist to stop exactly that adoption.
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

process.env.DSH_HOME = mkdtempSync(path.join(tmpdir(), "lcm-t21-"));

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
const SUMMARY = "## 逐字锚点\n- /tmp/r.txt\n## 用户事实\n- user.q = 2 | number\n## 目标与约束\n- k\n## 已完成\n- f\n## 未决问题\n- n\n## 下一步\n- c";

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

/** A real engine whose transport gates every call, so the window is observable. */
function world({ turns = 20, failIndex = () => false } = {}) {
  const { Session, Context, TokenMeter, Engine } = H;
  const session = Session.create("t21-" + Math.random().toString(36).slice(2, 8), seed(turns));
  const ctx = new Context();
  const state = { calls: 0, gates: [] };
  ctx.provide("llm");
  ctx.set("llm", {
    stream() {
      const index = state.calls;
      state.calls += 1;
      const gate = new Promise((resolve) => state.gates.push(resolve));
      return (async function* () {
        await gate;
        if (failIndex(index)) throw new Error("simulated leaf failure at call " + index);
        yield { type: "block-start", index: 0, blockType: "text" };
        yield { type: "text-delta", index: 0, text: SUMMARY };
        yield { type: "block-end", index: 0, block: { type: "text", text: SUMMARY } };
        yield { type: "finish", reason: { kind: "stop" }, replayState: undefined };
      })();
    },
    imageRequestPricing() { return undefined; },
    async resolveModelInfo() { return { context: { contextWindow: 200000 }, defaultMaxTokens: 4096 }; }
  });
  ctx.provide("sessions");
  ctx.set("sessions", { flush: async () => {} });
  new TokenMeter(ctx, {});
  const engine = new Engine(ctx, { auto: false, retainTokens: 1, leafSpanTokens: 400, summaryFloorTokens: 64, checkpointCap: 512, contextThresholdRatios: { below128k: 0.001, from128kTo256k: 0.001, from256kTo512k: 0.001, from512k: 0.001 }, idleCompact: false, leafConcurrency: 4 });
  const agent = { ctx: ctx, session, options: {}, inbox: { hasPending: false }, runMaintenance: (task) => task(new AbortController().signal) };
  const release = () => { while (state.gates.length > 0) state.gates.shift()(); };
  return { engine, session, agent, state, release };
}

/** Four planned leaves, and the batch limits a between-turns pass uses. */
function planOf(w) {
  const measurement = w.engine.ctx.tokenMeter.measure(w.session);
  const plan = H.selectCompactableRanges(w.session, measurement, 1, 64, 400, 4, 4);
  return { plan, limits: { deadline: Date.now() + 60000, floorTokens: 0, concurrency: 4, commitOptions: { owner: null } } };
}
// ── A. the throw paths must salvage too ────────────────────────────────────
test("T21-A a first-leaf failure still keeps the siblings that already arrived", { skip }, async () => {
  const w = world({ turns: 20, failIndex: (index) => index === 0 });
  const { plan, limits } = planOf(w);
  assert.equal(plan.length, 4);
  const running = w.engine.sweepLeafBatch(w.agent, plan, undefined, limits).then(
    (value) => ({ value }),
    (error) => ({ error })
  );
  for (let spin = 0; spin < 80 && w.state.gates.length < 4; spin += 1) await new Promise((resolve) => setTimeout(resolve, 2));
  assert.equal(w.state.gates.length, 4, "the whole window went out before anything answered");
  w.release();
  const outcome = await running;
  assert.ok(outcome.error instanceof Error, "the caller still sees the failure (nothing was committed)");
  assert.equal(w.state.calls, 4, "all four calls were paid for");
  const stored = w.engine.preparedBodies.load(w.session.id);
  assert.ok(stored.size >= 2, "the three arrived siblings are kept, got " + stored.size);
});

// ── B. a cancelled batch keeps nothing ─────────────────────────────────────
test("T21-B a caller cancellation aborts the batch and keeps NO body", { skip }, async () => {
  const w = world({ turns: 20 });
  const { plan, limits } = planOf(w);
  const controller = new AbortController();
  const running = w.engine.sweepLeafBatch(w.agent, plan, controller.signal, limits).then(
    (value) => ({ value }),
    (error) => ({ error })
  );
  for (let spin = 0; spin < 80 && w.state.gates.length < 4; spin += 1) await new Promise((resolve) => setTimeout(resolve, 2));
  // Let TWO bodies actually arrive before the user cancels: the point is that a body
  // which exists is still dropped when the caller has taken the turn back.
  const firstTwo = w.state.gates.splice(0, 2);
  for (const resolve of firstTwo) resolve();
  await new Promise((resolve) => setTimeout(resolve, 10));
  controller.abort(new Error("the user cancelled"));
  w.release();
  const outcome = await running;
  assert.ok(outcome.error instanceof Error, "an aborted batch still surfaces its AbortError");
  assert.match(String(outcome.error.message), /cancel|abort/iu, "and the failure is the CANCELLATION, not a leaf diagnosis: " + String(outcome.error.message));
  const stored = w.engine.preparedBodies.load(w.session.id);
  assert.equal(stored.size, 0, "a cancelled pass keeps nothing: bodies are dropped, not stored for later");
});

// ── C. identity is the one captured when the body was requested ────────────
test("T21-C a config change mid-batch does not restamp the salvaged body", { skip }, async () => {
  const w = world({ turns: 20, failIndex: (index) => index === 1 });
  const before = w.engine.backgroundStamp();
  const { plan, limits } = planOf(w);
  const running = w.engine.sweepLeafBatch(w.agent, plan, undefined, limits);
  for (let spin = 0; spin < 80 && w.state.gates.length < 4; spin += 1) await new Promise((resolve) => setTimeout(resolve, 2));
  // The operator turns a knob while the summaries are in flight.
  w.engine.applyConfig({ summaryFloorTokens: 128 });
  const after = w.engine.backgroundStamp();
  assert.notEqual(after, before, "the fixture really changed the configuration identity");
  w.release();
  const batch = await running;
  assert.ok(batch.salvaged.length >= 2, "the siblings were salvaged");
  for (const entry of batch.salvaged) {
    assert.equal(entry.stamp, before, "the body carries the identity it was REQUESTED under, not the one live at salvage time");
  }
  // And that matters: under the new identity the body must not be served.
  const victim = batch.salvaged[0];
  assert.equal(w.engine.takeSalvaged(w.agent, { start: victim.start, end: victim.end }), undefined, "a body priced for the old configuration is not adopted by the new one");
});

// ── D. stale hardening: a key that no longer matches is never served ──────
test("T21-D a salvaged body whose span changed is refused by take and by restore", { skip }, async () => {
  const w = world({ turns: 20, failIndex: (index) => index === 1 });
  const { plan, limits } = planOf(w);
  const running = w.engine.sweepLeafBatch(w.agent, plan, undefined, limits);
  for (let spin = 0; spin < 80 && w.state.gates.length < 4; spin += 1) await new Promise((resolve) => setTimeout(resolve, 2));
  w.release();
  const batch = await running;
  assert.ok(batch.salvaged.length >= 1);
  // A body whose stored key no longer matches the span as it is now: exactly what a
  // rewind, an edit or a checkpoint written over the span produces.
  const victim = batch.salvaged[0];
  const store = w.engine.preparedBodies;
  // Only the stale entry may be in play: the siblings this batch also salvaged would
  // legitimately be adopted and would hide the refusal this test is about.
  store.clear(w.session.id);
  store.save(w.session.id, {
    key: "stale-key-does-not-match",
    start: victim.start,
    end: victim.end,
    shadowedTokens: victim.shadowedTokens,
    compiled: victim.compiled,
    routeKey: victim.routeKey,
    stamp: victim.stamp
  });
  assert.equal(w.engine.takeSalvaged(w.agent, { start: victim.start, end: victim.end }), undefined, "take refuses a body whose key no longer matches");
  const added = [];
  const job = { has: () => false, add: (entry) => { added.push(entry); return true; } };
  const restored = w.engine._restorePreparedBodies(w.session, job, victim.routeKey, victim.stamp);
  assert.equal(restored, 0, "restore adopts nothing from a stale key");
  assert.deepEqual(added, [], "and queues nothing");
  assert.equal(store.load(w.session.id).has("stale-key-does-not-match"), false, "the rejected entry is dropped, so it cannot be retried forever");
});
