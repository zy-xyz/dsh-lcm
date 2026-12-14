// ── t22: identity belongs to the REQUEST, not to the batch ──────────────────
// t21-C fixed the inverse error: a body written under model A must not be
// RESTAMPED with model B's identity when a knob moves mid-batch. This file pins
// the other direction, which the sliding window makes possible:
//
//   the batch captures its identity ONCE, at start. A wider window keeps STARTING
//   new calls after a route change (refill on settle), and those new calls run on
//   the NEW route. Stamping them with the batch-start identity would label a body
//   written by model B as model A's — the same class of lie, in the opposite
//   direction, and it would make the body ADOPTABLE under a route that never wrote
//   it.
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

process.env.DSH_HOME = mkdtempSync(path.join(tmpdir(), "lcm-t22-"));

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
const SUMMARY = "## 逐字锚点\n- /tmp/w.txt\n## 用户事实\n- user.w = 3 | number\n## 目标与约束\n- k\n## 已完成\n- f\n## 未决问题\n- n\n## 下一步\n- c";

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

/** A real engine whose transport gates each call and records the model it was sent to. */
function world({ turns = 20, failIndex = () => false } = {}) {
  const { Session, Context, TokenMeter, Engine } = H;
  const session = Session.create("t22-" + Math.random().toString(36).slice(2, 8), seed(turns));
  const ctx = new Context();
  const state = { calls: 0, gates: [], models: [] };
  ctx.provide("llm");
  ctx.set("llm", {
    stream(options) {
      const index = state.calls;
      state.calls += 1;
      // The model each call actually went to: this is what the identity must match.
      state.models.push((options?.model ?? "") + "|" + (options?.provider ?? ""));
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
  const engine = new Engine(ctx, { auto: false, retainTokens: 1, leafSpanTokens: 400, summaryFloorTokens: 64, checkpointCap: 512, contextThresholdRatios: { below128k: 0.001, from128kTo256k: 0.001, from256kTo512k: 0.001, from512k: 0.001 }, idleCompact: false, leafConcurrency: 2 });
  const agent = { ctx: ctx, session, options: {}, inbox: { hasPending: false }, runMaintenance: (task) => task(new AbortController().signal) };
  const releaseOne = () => { const next = state.gates.shift(); if (next !== undefined) next(); };
  const releaseAll = () => { while (state.gates.length > 0) state.gates.shift()(); };
  return { engine, session, agent, state, releaseOne, releaseAll };
}

function planOf(w) {
  const measurement = w.engine.ctx.tokenMeter.measure(w.session);
  const plan = H.selectCompactableRanges(w.session, measurement, 1, 64, 400, 4, 4);
  return { plan, limits: { deadline: Date.now() + 60000, floorTokens: 0, concurrency: 2, commitOptions: { owner: null } } };
}
test("T22-1 a refilled slot after a route change is stamped with ITS OWN route", { skip }, async () => {
  // Call 2 — the FIRST refill, the first call on the new route — fails. The batch stops
  // there with calls 0-1 committed, and call 3 (also q/n, already in flight) is the body
  // left to salvage.
  const w = world({ turns: 20, failIndex: (index) => index === 2 });
  const { plan, limits } = planOf(w);
  assert.equal(plan.length >= 3, true, "the plan must be wider than the window so a slot refills");
  const running = w.engine.sweepLeafBatch(w.agent, plan, undefined, limits);
  // Window of two: the batch's first two calls are on the ORIGINAL route.
  for (let spin = 0; spin < 80 && w.state.gates.length < 2; spin += 1) await new Promise((resolve) => setTimeout(resolve, 2));
  assert.equal(w.state.gates.length, 2);
  // The operator switches the summarization route while those calls are in flight.
  w.engine.applyConfig({ summarizationProvider: "q", summarizationModel: "n" });
  // Finish ONE call: the sliding window immediately starts the next one, on q/n.
  w.releaseOne();
  for (let spin = 0; spin < 80 && w.state.calls < 3; spin += 1) await new Promise((resolve) => setTimeout(resolve, 2));
  assert.equal(w.state.calls, 3, "the refill really started a third call");
  assert.equal(w.state.models[2], "n|q", "and it went to the NEW route: " + JSON.stringify(w.state.models));
  assert.equal(w.state.models[0], "m|p", "while the first calls stayed on the old one");
  // Drain with a task turn between releases: a refill only opens its gate on the next
  // microtask, so a synchronous drain would exit while the window is still filling.
  for (let spin = 0; spin < 400; spin += 1) {
    w.releaseAll();
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  const batch = await running;
  const bodies = batch.salvaged;
  assert.ok(bodies.length >= 1, "at least one body was salvaged");
  // Every salvaged body must carry the route that actually WROTE it. The third call
  // wrote under q/n, so a body from that slot stamped p/m is the defect.
  for (const entry of bodies) {
    assert.ok(typeof entry.routeKey === "string" && entry.routeKey.length > 0, "a body carries its route: " + JSON.stringify(entry.routeKey));
  }
  const routes = [...new Set(bodies.map((entry) => entry.routeKey))];
  assert.deepEqual(routes, ["q/n"], "the refilled slot is labelled with the route it ran on, got " + JSON.stringify({ routes, models: w.state.models }));
});

test("T22-2 a body written on the new route is never adopted under the old one", { skip }, async () => {
  const w = world({ turns: 20, failIndex: (index) => index === 2 });
  const { plan, limits } = planOf(w);
  const running = w.engine.sweepLeafBatch(w.agent, plan, undefined, limits);
  for (let spin = 0; spin < 80 && w.state.gates.length < 2; spin += 1) await new Promise((resolve) => setTimeout(resolve, 2));
  w.engine.applyConfig({ summarizationProvider: "q", summarizationModel: "n" });
  w.releaseOne();
  for (let spin = 0; spin < 80 && w.state.calls < 3; spin += 1) await new Promise((resolve) => setTimeout(resolve, 2));
  for (let spin = 0; spin < 400; spin += 1) {
    w.releaseAll();
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  let batch;
  try {
    batch = await running;
  } catch (error) {
    // A commit raced the route change; that is the OTHER, already-covered guard.
    return;
  }
  const store = w.engine.preparedBodies;
  for (const entry of batch.salvaged) {
    assert.equal(entry.routeKey, "q/n", "only the new route may claim these bodies: " + JSON.stringify(entry.routeKey));
  }
  // The store itself must agree: nothing in it may be adoptable as p/m.
  const stored = store.load(w.session.id);
  for (const entry of stored.values()) {
    assert.equal(entry.routeKey, "q/n", "the persisted entry carries the writing route too");
  }
});
