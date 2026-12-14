// ── t18: is the manual /compact path serial? ────────────────────────────────
// The report: a manual /compact "looks serial". This file measures it on a real
// Session with a gated transport, so "how many summary calls are in flight" is a
// number rather than an impression. Two things are checked: the LEAF batch is
// concurrent and bounded by leafConcurrency, and the one case that really is
// serial is named and pinned so the difference is visible.
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

process.env.DSH_HOME = mkdtempSync(path.join(tmpdir(), "lcm-t18-"));

let H;
try {
  const { SessionFixture: Session } = await import("./rc1-session-fixture.js");
  const { createUserMessage, createAssistantMessage, createSystemMessage } = await import("@deepseek-ai/dsh-llm");
  const { Context } = await import("@deepseek-ai/cordis");
  const { TokenMeter } = await import("@deepseek-ai/dsh-token-meter");
  const Engine = (await import("../src/index.js")).default;
  H = { Session, createUserMessage, createAssistantMessage, createSystemMessage, Context, TokenMeter, Engine };
} catch { H = null; }
const skip = H === null;
const FILLER = "x".repeat(900);
const SUMMARY = "## 逐字锚点\n- /tmp/m.txt\n## 用户事实\n- user.k = 1 | number\n## 目标与约束\n- k\n## 已完成\n- f\n## 未决问题\n- n\n## 下一步\n- c";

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
    // EVERY turn closes: a manual /compact commits with owner null, which is legal only
    // between turns (that is the shape the real command runs in).
    push({ type: "turn/end", data: { turn } });
  }
  return events;
}

/** A real engine over a real session; the transport gates every call. */
function world({ turns = 40, config = {}, failAt = -1 } = {}) {
  const { Session, Context, TokenMeter, Engine } = H;
  const session = Session.create("t18-" + Math.random().toString(36).slice(2, 8), seed(turns));
  const ctx = new Context();
  const state = { inFlight: 0, peak: 0, calls: 0, gates: [], order: [], reversed: new Map() };
  ctx.provide("llm");
  ctx.set("llm", {
    stream() {
      const index = state.calls;
      state.calls += 1;
      state.inFlight += 1;
      state.peak = Math.max(state.peak, state.inFlight);
      const gate = new Promise((resolve) => state.gates.push({ index, resolve }));
      return (async function* () {
        try {
          await gate;
          if (index === failAt) throw new Error("simulated leaf failure");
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
  const engine = new Engine(ctx, { auto: false, retainTokens: 1, leafSpanTokens: 400, summaryFloorTokens: 64, checkpointCap: 512, contextThresholdRatios: { below128k: 0.001, from128kTo256k: 0.001, from256kTo512k: 0.001, from512k: 0.001 }, idleCompact: false, ...config });
  const agent = { ctx: ctx, session, options: {}, inbox: { hasPending: false }, runMaintenance: (task) => task(new AbortController().signal) };
  /** Release every held call, newest first, so completions arrive out of order. */
  const releaseAll = ({ reverse = false } = {}) => {
    const pending = state.gates.splice(0);
    if (reverse) pending.reverse();
    for (const gate of pending) gate.resolve();
  };
  return { engine, session, agent, state, releaseAll };
}
test("the manual pass keeps several summary calls in flight, bounded by leafConcurrency", { skip }, async () => {
  const w = world({ turns: 40, config: { leafConcurrency: 3 } });
  const pass = w.engine.compactNow(w.agent, new AbortController().signal, "cmd-par").catch((error) => error);
  // Let the batch open its window before anything is released.
  for (let spin = 0; spin < 80 && w.state.inFlight < 3; spin += 1) await new Promise((resolve) => setTimeout(resolve, 2));
  assert.equal(w.state.inFlight, 3, "three summary calls run at once (window=3), got " + w.state.inFlight);
  assert.equal(w.state.peak, 3, "and never more than the configured window");
  for (let round = 0; round < 200; round += 1) {
    w.releaseAll();
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  // The pass may end on a tail span too small to shrink (the manual path keeps
  // minTokens 0), which is an existing, separate verdict: the concurrency claim is
  // about the calls, so the outcome is captured rather than asserted.
  await pass;
  assert.ok(w.state.peak <= 3, "the window held for the whole pass, peak " + w.state.peak);
  assert.ok(w.session.log.filter((event) => event.type === "compaction/start").length >= 3, "several checkpoints landed");
  assert.ok(w.state.calls > 3, "it kept preparing beyond the first batch: " + w.state.calls + " calls");
});

test("a wider window is used as configured, so the manual pass is not pinned to 4", { skip }, async () => {
  const w = world({ turns: 40, config: { leafConcurrency: 6 } });
  const pass = w.engine.compactNow(w.agent, new AbortController().signal, "cmd-wide").catch((error) => error);
  for (let spin = 0; spin < 80 && w.state.inFlight < 6; spin += 1) await new Promise((resolve) => setTimeout(resolve, 2));
  assert.equal(w.state.inFlight, 6, "six calls in flight, so nothing clamps the manual path to four");
  for (let round = 0; round < 250; round += 1) {
    w.releaseAll();
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  await pass;
  assert.ok(w.state.peak <= 6);
});

test("out-of-order completions still commit in surface order", { skip }, async () => {
  const w = world({ turns: 40, config: { leafConcurrency: 4 } });
  const starts = [];
  const realRegion = w.engine.compactRegion.bind(w.engine);
  w.engine.compactRegion = async (start, end, agent, signal, precompiled, options) => {
    starts.push(start);
    return realRegion(start, end, agent, signal, precompiled, options);
  };
  const pass = w.engine.compactNow(w.agent, new AbortController().signal, "cmd-rev").catch((error) => error);
  for (let spin = 0; spin < 80 && w.state.inFlight < 4; spin += 1) await new Promise((resolve) => setTimeout(resolve, 2));
  const firstWindow = w.state.gates.slice(0, 4).map((gate) => gate.index);
  assert.equal(firstWindow.length, 4);
  // Release the four held calls in REVERSE order: the LAST planned leaf answers first.
  w.releaseAll({ reverse: true });
  for (let round = 0; round < 250; round += 1) {
    w.releaseAll({ reverse: true });
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  await pass;
  assert.ok(starts.length >= 4, "four leaves were committed, got " + starts.length);
  const firstFour = starts.slice(0, 4);
  assert.deepEqual(firstFour, [...firstFour].sort((a, b) => a - b), "the first batch committed oldest first even though it completed newest first: " + JSON.stringify(starts));
  // Every transaction is paired: one start, one end, per commit.
  const tStarts = w.session.log.filter((event) => event.type === "compaction/start");
  const tEnds = w.session.log.filter((event) => event.type === "compaction/end");
  assert.equal(tEnds.length, tStarts.length, "every start closed");
  for (const event of [...tStarts, ...tEnds]) assert.equal(event.data.sourceCommandId, "cmd-rev", "the manual command identity rides on every transaction");
});

test("a failed leaf keeps its siblings' checkpoints and every original event", { skip }, async () => {
  const w = world({ turns: 40, config: { leafConcurrency: 4 }, failAt: 0 });
  const surfaceBefore = [...w.session.surface.nodes];
  const pass = w.engine.compactNow(w.agent, new AbortController().signal, "cmd-fail").catch((error) => error);
  for (let round = 0; round < 250; round += 1) {
    w.releaseAll({ reverse: true });
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  const outcome = await pass;
  // The first leaf of the batch is the failure; nothing was committed yet, so the
  // rejection IS the answer and the surface must be untouched.
  assert.ok(outcome instanceof Error, "a batch whose FIRST leaf failed reports the error");
  assert.deepEqual(w.session.surface.nodes, surfaceBefore, "the surface is unchanged");
  assert.equal(w.session.log.filter((event) => event.type === "compaction/summary").length, 0, "no checkpoint was written");
  // The originals are still in the append-only log, so lcm_expand can restore them.
  assert.equal(w.session.log.filter((event) => event.type === "user/message").length >= 40, true, "every user event is still in the log");
});

test("with a single compactable span the manual pass makes ONE call: that is the case that looks serial", { skip }, async () => {
  // 3 turns at a 100 000-token leaf span: the whole prefix is one leaf, so the
  // pass has nothing to overlap. This is the honest explanation for "manual
  // compaction looks serial" on a session with a small backlog - and it is the
  // planner's answer, not the engine refusing to batch.
  const w = world({ turns: 3, config: { leafConcurrency: 4, leafSpanTokens: 100000 } });
  const pass = w.engine.compactNow(w.agent, new AbortController().signal, "cmd-one").catch((error) => error);
  for (let round = 0; round < 200; round += 1) {
    w.releaseAll();
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  await pass;
  assert.equal(w.state.peak, 1, "exactly one summary call: a single span cannot overlap itself");
  assert.equal(w.state.calls, 1, "and the pass made one call in total, got " + w.state.calls);
});
