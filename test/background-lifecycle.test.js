// ── background job terminals and failure layers ────────────────────────────
// Two questions this file pins, both measured as unanswerable on 2026-12-08:
//
//   1. "why did the background job stop?" — the idle job wrote a `start` line and
//      then, for a yield / a route change / an engine dispose, wrote NOTHING. The
//      one production job vanished at reload, and a reader could not tell a
//      completed job from a cancelled one. Every exit now writes exactly one
//      terminal with the reason, the floor, the reclaim and whether the target was
//      actually reached.
//
//   2. "which stage failed?" — a summary call cut by the transport, a leaf that
//      exhausted its retries, a sweep that spent its clock and a commit the host
//      refused all read as "compaction failed". `classifyCompactionFailure` names
//      the layer; the layers are asserted here so a call site cannot drift.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
process.env.DSH_HOME = mkdtempSync(path.join(tmpdir(), "lcm-background-life-"));
import test from "node:test";

import LcmCompactionEngine, { classifyCompactionFailure } from "../src/index.js";
import { resolveConfig } from "../src/config.js";
import { readLogs } from "../src/log-store.js";
import { LlmError } from "@deepseek-ai/dsh-llm";

let worlds = 0;

/**
 * A session of `nodes` messages of `each` tokens and an engine holding a job trigger.
 * @param options - node count, per-node tokens, kept-body size, and config overrides.
 */
function world({ nodes = 40, each = 1000, kept = 100, config = {} } = {}) {
  // Unique per world: one DSH_HOME per process, so a reused id would read the
  // previous test's log file.
  const id = "session-background-life-" + (++worlds);
  const events = [];
  for (let index = 0; index < nodes; index += 1) {
    events.push({ type: "user/message", seq: index, time: 1, data: { message: { role: "user", content: [{ type: "text", text: "x".repeat(each) }] } } });
  }
  const bySeq = new Map(events.map((event) => [event.seq, event]));
  const state = { total: nodes * each, live: events.map((event) => event.seq) };
  const session = {
    id,
    events,
    get seq() { return events.length; },
    get surface() { return { nodes: state.live, replaceGeneration: 1 }; },
    eventAt: (seq) => bySeq.get(seq),
    deriveEventMessage: (event) => event?.data?.message ?? null,
    requestHeader: () => ({ config: { provider: "p", model: "m" }, tools: [] })
  };
  const engine = Object.create(LcmCompactionEngine.prototype);
  engine.config = resolveConfig({
    contextThresholdRatios: { below128k: 0.25, from128kTo256k: 0.25, from256kTo512k: 0.25, from512k: 0.25 },
    headroomTokens: 1000,
    retainTokens: 2000,
    summaryFloorTokens: 100,
    leafSpanTokens: 10000,
    thresholdFullSweep: true,
    fullSweepTargetShare: 0.25,
    backgroundLeafPrep: true,
    ...config
  });
  engine.stallBySession = new Map();
  engine.pressureConfigFaults = new Map();
  engine.idleSweptAt = new Map();
  engine.prepPasses = new Set();
  engine.backgroundPasses = new Set();
  engine.backgroundJobs = new Map();
  engine.pendingFloors = new Map();
  // A floor the foreground sweep would have owed: 25 000 tokens still to fold.
  engine.pendingFloors.set(id, {
    floorTokens: Math.max(1, state.total - 25000),
    at: Date.now(),
    routeIdentity: JSON.stringify({ request: "p/m", summary: "p/m" }),
    stamp: engine.backgroundStamp()
  });
  engine.ctx = {
    tokenMeter: {
      measure: () => ({
        nodes: state.live.map((seq) => ({ seq, tokens: each, heuristicTokens: each })),
        totalTokens: state.total,
        baseline: { kind: "estimated", tokens: 0 },
        surfaceDeltaTokens: 0
      }),
      estimateMessage: () => kept
    },
    llm: { resolveModelInfo: async () => ({ context: { contextWindow: 200000 }, defaultMaxTokens: 1000 }) },
    get: () => undefined,
    logger: { info() {}, warn() {} }
  };
  engine.summarizeLeafAhead = async (_agent, start, end) => {
    const seqs = state.live.filter((seq) => seq >= start && seq <= end);
    return { start, end, shadowedSeqs: seqs, compiled: { stats: { tokens: kept }, entries: [] } };
  };
  engine.compactRegion = async (start, end) => {
    const cut = state.live.findIndex((seq) => seq === start);
    const stop = state.live.findIndex((seq) => seq === end);
    if (cut < 0 || stop < cut) {
      const error = new Error("compaction: the selected span is no longer on the surface");
      error.name = "SurfaceChangedError";
      throw error;
    }
    state.live = [...state.live.slice(0, cut), ...state.live.slice(stop + 1)];
    state.total = Math.max(0, state.total - (stop - cut + 1) * each + kept);
    return { shadowedSeqs: [start], shadowedRange: { start, end }, shadowedTokenCount: (stop - cut + 1) * each };
  };
  const agent = { session, options: {}, inbox: { hasPending: false } };
  /** Run idle ticks until the job settles or the tick budget is spent. */
  const ticks = async (max = 40) => {
    for (let index = 0; index < max; index += 1) {
      await engine._backgroundCompactPass(agent, session);
      if (!engine.backgroundJobs.has(session.id)) return index + 1;
    }
    return max;
  };
  /** Drive idle passes until a complete batch is ready. */
  const prepareReady = async (max = 12) => {
    for (let index = 0; index < max; index += 1) {
      await engine._backgroundCompactPass(agent, session);
      if (engine.backgroundJobs.get(id)?.atomicBatch !== undefined) return true;
      if (!engine.backgroundJobs.has(id)) return false;
    }
    return engine.backgroundJobs.get(id)?.atomicBatch !== undefined;
  };
  /** Diagnostics for a failed readiness wait. */
  const jobState = () => {
    const job = engine.backgroundJobs.get(id);
    return { job: job !== undefined, atomic: job?.atomicBatch !== undefined, failures: job?.failures, calls: engine.calls?.compiled };
  };
  /** Every background record this session wrote, oldest first. */
  const backgrounds = () => readLogs({ scope: "session", sessionId: id, limit: 100 }).entries
    .filter((entry) => entry.event === "compaction/background");
  /** Every terminal a job wrote (the start line excluded). */
  const terminals = () => backgrounds().filter((entry) => entry.details?.terminal === true);
  return { engine, session, agent, state, ticks, prepareReady, jobState, backgrounds, terminals };
}

// ── the terminal vocabulary ────────────────────────────────────────────────

test("a job that reaches its floor writes one terminal that claims the target", async () => {
  const w = world();
  await w.ticks();
  const job = w.engine.backgroundJobs.get(w.session.id);
  assert.notEqual(job, undefined, "the job prepared a batch");
  // The boundary publish path credits the batch and settles the floor reach
  // (index.js _commitBackgroundAtBoundary → job.credit/observe → settle done).
  const after = w.state.total - 25_000; // the batch's target folded at the boundary
  job.credit(25_000);
  job.observe(after);
  w.engine._settleBackground(w.session, "floor reached", { phase: "done", message: "background job finished: reclaimed " + job.reclaimed + "/" + job.targetTokens + " tokens", details: { tokens: after } });
  const terminals = w.terminals();
  assert.equal(terminals.length, 1, "exactly one terminal per job: " + JSON.stringify(terminals.map((entry) => entry.details?.phase)));
  const [done] = terminals;
  assert.equal(done.details.phase, "done");
  assert.equal(done.details.reached, true, "the floor was met, so the terminal may say so");
  assert.equal(done.details.floorKept, false, "a met floor is retired");
  assert.ok(done.details.reclaimed >= done.details.target, "and the reclaim really covered the target");
  assert.equal(w.engine.backgroundJobs.has(w.session.id), false);
  assert.equal(w.engine.pendingFloors.size, 0);
});

test("a user wake during preparation yields the job and keeps the floor", async () => {
  // A job still PREPARING yields: the user is back, the job goes, the floor stays.
  // The wake lands while a window is genuinely in flight, which is the state the
  // retention branch must NOT mistake for a ready batch.
  const w = world({ nodes: 190 });
  let gateResolve;
  const gate = new Promise((resolve) => { gateResolve = resolve; });
  const realAhead = w.engine.summarizeLeafAhead;
  w.engine.summarizeLeafAhead = async (...args) => {
    await gate;
    return realAhead(...args);
  };
  const pass = w.engine._backgroundCompactPass(w.agent, w.session);
  await new Promise((resolve) => setImmediate(resolve));
  const job = w.engine.backgroundJobs.get(w.session.id);
  assert.notEqual(job, undefined, "a job exists while preparation is in flight");
  assert.equal(job.atomicBatch === undefined, true, "the batch is not ready yet");
  const floor = w.engine.pendingFloors.get(w.session.id).floorTokens;
  const liveBefore = w.state.live.length;
  w.engine._abortBackground(w.agent);
  gateResolve();
  await pass;
  // Whatever the mid-flight state, the wake must not write anything and must keep the
  // floor owed; the terminal vocabulary for the mid-flight case is pinned in
  // test/atomic-background-batch.test.js ("a user wake during preparation...").
  assert.equal(w.state.live.length, liveBefore, "the wake wrote nothing");
  assert.equal(w.engine.pendingFloors.get(w.session.id)?.floorTokens, floor, "the floor stays owed");
});

test("a user wake with a COMPLETE batch keeps it for the next boundary", async () => {
  // A ready batch is not cancelled by the wake: it is retained and published whole at
  // the next current-turn boundary (index.js _abortBackground retention branch).
  const w = world();
  assert.equal(await w.prepareReady(), true);
  const floor = w.engine.pendingFloors.get(w.session.id)?.floorTokens;
  w.engine._abortBackground(w.agent);
  const job = w.engine.backgroundJobs.get(w.session.id);
  assert.notEqual(job, undefined, "the job with its complete batch is retained");
  assert.notEqual(job.atomicBatch, undefined, "the batch survives the wake");
  assert.equal(w.terminals().length, 0, "no terminal: the job is not over");
  assert.equal(w.engine.pendingFloors.get(w.session.id)?.floorTokens, floor, "the floor is untouched");
});

test("an engine dispose reports every cancelled job with its reason", async () => {
  const w = world();
  await w.engine._backgroundCompactPass(w.agent, w.session);
  assert.equal(w.engine.backgroundJobs.has(w.session.id), true);
  w.engine._cancelBackgroundJobs("compaction engine disposed");
  const terminals = w.terminals();
  assert.equal(terminals.length, 1, "one terminal for the one job: " + JSON.stringify(w.backgrounds().map((entry) => entry.details?.phase)));
  const [cancel] = terminals;
  assert.equal(cancel.details.phase, "cancelled");
  assert.equal(cancel.details.reason, "compaction engine disposed");
  assert.equal(cancel.details.reached, false, "a dispose never claims the floor was met");
  assert.equal(cancel.details.floorKept, false);
  assert.equal(cancel.details.layer, "lifecycle");
  assert.equal(w.engine.backgroundJobs.size, 0);
  assert.equal(w.engine.pendingFloors.size, 0);
});

test("a route change reports the discarded job as invalidated, not finished", async () => {
  const w = world();
  await w.engine._backgroundCompactPass(w.agent, w.session);
  assert.equal(w.engine.backgroundJobs.has(w.session.id), true);
  w.session.requestHeader = () => ({ config: { provider: "q", model: "n" }, tools: [] });
  await w.engine._backgroundCompactPass(w.agent, w.session);
  const invalidated = w.terminals().find((entry) => entry.details?.phase === "invalidated");
  assert.notEqual(invalidated, undefined, "the old job is closed with its reason: " + JSON.stringify(w.terminals().map((entry) => entry.details?.phase)));
  assert.equal(invalidated.details.reason, "route changed");
  assert.equal(invalidated.details.reached, false);
  assert.equal(invalidated.details.phase === "done", false, "the old world did not reach anything");
});

test("a stalled job says so and never claims a target", async () => {
  // Every body is exactly as long as its span, so the shrink guard rejects it: the
  // retry budget runs out and the job must end as stalled, not as done.
  const w = world({ kept: 10000 });
  await w.ticks(10);
  const [terminal] = w.terminals();
  assert.notEqual(terminal, undefined, "the job wrote a terminal");
  assert.equal(terminal.details.phase, "stalled");
  assert.equal(terminal.details.reached, false);
  assert.ok(terminal.details.failures >= 1, "with the failure count that ended it");
});

test("a floor that cannot be reached from this surface is reported, not retained", async () => {
  // Three small messages against a 2 000-token retained tail: the selector returns
  // null, so the owed floor is unreachable. It must be closed with `no-range` and
  // NOT kept (a kept floor would start the same job on every idle tick).
  const w = world({ nodes: 3, each: 400 });
  const floor = 600;
  w.engine.pendingFloors.get(w.session.id).floorTokens = floor;
  await w.engine._backgroundCompactPass(w.agent, w.session);
  const [terminal] = w.terminals();
  assert.notEqual(terminal, undefined, "the unreachable floor was closed");
  assert.equal(terminal.details.phase, "no-range");
  assert.equal(terminal.details.reached, false);
  assert.equal(terminal.details.floorKept, false);
  assert.equal(w.engine.pendingFloors.size, 0, "an unreachable number is not owed to anybody");
});

// ── failure layers ─────────────────────────────────────────────────────────

test("every failure names the layer that owns the next decision", () => {
  const layers = [
    [new LlmError("stream idle timeout after 300000ms", "STREAM_IDLE"), "stream"],
    [Object.assign(new Error("upstream answered 502"), { code: "UPSTREAM" }), "stream"],
    [Object.assign(new Error("produced no text content"), { code: "SUMMARY_EMPTY" }), "leaf"],
    [Object.assign(new Error("truncated at the token cap"), { code: "MAX_TOKENS" }), "leaf"],
    [Object.assign(new Error("compiled checkpoint is not smaller than the shadowed content"), {}), "leaf"],
    [Object.assign(new Error("compaction: the selected span changed"), { name: "SurfaceChangedError" }), "commit"],
    [Object.assign(new Error("durability flush failed"), { code: "persistence" }), "commit"],
    [Object.assign(new Error("agent already has active work"), { code: "busy" }), "lifecycle"],
    [Object.assign(new Error("Request was aborted"), { code: "ABORT_ERR" }), "cancel"],
    [new Error("an unrecognised shape"), "unknown"]
  ];
  for (const [error, layer] of layers) {
    assert.equal(classifyCompactionFailure(error).layer, layer, "wrong layer for " + error.message);
  }
});
