// ── the automatic sweep reports progress, and prices its next batch on its own walls ──
// Two defects this file pins, both measured on a live sweep that stopped after one or
// two leaves with no explanation:
//   1. the sweep wrote NO progress line, so a committed checkpoint could not say how
//      much of the sweep was done — only `/compact` did;
//   2. the admission estimate was the LAST leaf's wall, so one slow leaf (85 s) ended a
//      120 s budget outright, and one fast leaf afterwards would have re-opened a
//      budget a slow batch had already spent.
// The estimate is now the p90 of this sweep's recent batch walls, and the marker rides
// in the checkpoint summary like the manual one does.
import assert from "node:assert/strict";
import test from "node:test";

import LcmCompactionEngine from "../src/index.js";
import { resolveConfig } from "../src/config.js";

/** The checkpoint's own framed size, so the net reclaim is never the whole span. */
const CHECKPOINT_TOKENS = 500;
const MARKER = /^自动压缩进度：已压 (\d+)\/约(\d+) 片；累计用时 (\d+)s；累计回收 ~(\d+) tokens；剩余原文保留。$/u;

/**
 * A session whose surface is `nodeCount` messages of `each` tokens, an engine that
 * reclaims `reclaim` per commit, and a stub clock that spends `walls[i]` on the i-th
 * batch's summary calls.
 */
function world({ nodeCount = 400, each = 1000, reclaim = 10000, wallRuns = [], force = false, config = {} } = {}) {
  const events = [];
  let seq = 0;
  for (let index = 0; index < nodeCount; index += 1) {
    events.push({ type: "user/message", seq: seq++, time: 1, data: { message: { role: "user", content: [{ type: "text", text: "x".repeat(each) }] } } });
  }
  const bySeq = new Map(events.map((event) => [event.seq, event]));
  const live = events.map((event) => event.seq);
  const state = { total: nodeCount * each, live };
  /** The route the pressure policy is priced on; a test may switch it between sweeps. */
  let route = { provider: "p", model: "m" };
  const session = {
    id: "sweep-auto-progress",
    events,
    get seq() { return events.length; },
    get surface() { return { nodes: state.live, replaceGeneration: 1 }; },
    eventAt: (s) => bySeq.get(s),
    deriveEventMessage: (event) => event?.data?.message ?? null,
    requestHeader: () => ({ config: { ...route }, tools: [] })
  };
  const engine = Object.create(LcmCompactionEngine.prototype);
  engine.config = resolveConfig({
    thresholdRatio: 0.5,
    headroomTokens: 1000,
    retainTokens: 10000,
    summaryFloorTokens: 512,
    // A leaf is exactly ten nodes of 1 000 tokens, i.e. `reclaim`: the surface then loses
    // the span and gains nothing but the checkpoint, so `totalTokens` and the node list
    // stay consistent however many sweeps run in one test.
    leafSpanTokens: 10000,
    thresholdFullSweep: true,
    fullSweepMaxPasses: 40,
    fullSweepMaxSeconds: 600,
    fullSweepSoftSeconds: 0,
    fullSweepReserveSeconds: 10,
    ...config
  });
  engine.stallBySession = new Map();
  engine.pressureConfigFaults = new Map();
  engine.overflowRetries = new WeakMap();
  engine.overflowAgents = new WeakMap();
  const calls = [];
  /** Every progress line an automatic commit produced, in commit order. */
  const lines = [];
  const realNow = Date.now;
  let now = realNow();
  let advancedFor = -1;
  let wallIndex = 0;
  /** The wall list of the run currently in progress. */
  let currentWalls = [];
  engine.ctx = {
    tokenMeter: {
      measure: () => ({
        nodes: state.live.map((s) => ({ seq: s, tokens: each, heuristicTokens: each })),
        totalTokens: state.total,
        baseline: { kind: "estimated", tokens: 0 },
        surfaceDeltaTokens: 0
      }),
      estimateMessage: () => 10
    },
    llm: { resolveModelInfo: async () => ({ context: { contextWindow: 200000 }, defaultMaxTokens: 8000 }) },
    get: () => undefined,
    logger: { info: () => {}, warn: () => {} }
  };
  // All of one batch's bodies are generated before any commit, so `calls.length` is
  // constant across a batch's generation calls — that is the batch boundary the stub
  // clock bills against.
  engine.summarizeLeafAhead = async (_agent, start, end) => {
    if (advancedFor !== calls.length) {
      advancedFor = calls.length;
      now += currentWalls[wallIndex] ?? 0;
      wallIndex += 1;
    }
    return { start, end, shadowedSeqs: [start], compiled: {} };
  };
  engine.compactRegion = async (start, end, _agent, _signal, _precompiled, commitOptions) => {
    calls.push({ start, end });
    if (typeof commitOptions?.progress === "function") {
      // shadowedTokenCount is the span's framed price and framedTokens is the
      // CHECKPOINT's own size: a summary is never free, so the net reclaim a line may
      // claim is the difference, exactly as region.js prices it.
      const prepared = { measurement: { totalTokens: state.total }, shadowedTokenCount: reclaim };
      lines.push(commitOptions.progress(prepared, {}, CHECKPOINT_TOKENS));
    }
    const cut = state.live.findIndex((s) => s === start);
    const stop = state.live.findIndex((s) => s === end);
    if (cut < 0 || stop < cut) throw new Error("fixture: planned span " + start + "-" + end + " is not on the surface");
    // The invariant the whole file rests on: a leaf's nodes must be worth exactly what
    // this stub says it reclaims. When they drifted (a 20-node span against a 9 500 net
    // drop) the surface ran out of compactable ranges on the TWELFTH leaf and the sweep
    // reported "nothing is compactable" — which reads as an engine bug and is not.
    const spanTokens = (stop - cut + 1) * each;
    if (spanTokens !== reclaim) throw new Error("fixture: span " + start + "-" + end + " prices " + spanTokens + " tokens, but each leaf is declared to drop " + reclaim);
    state.live = [...state.live.slice(0, cut), ...state.live.slice(stop + 1)];
    // The surface drops by the NET of the span and its checkpoint, which is what the
    // real meter measures — dropping the whole span would make the cumulative line
    // count the summary's size twice.
    state.total = Math.max(0, state.total - (reclaim - CHECKPOINT_TOKENS));
    return { shadowedSeqs: [start], shadowedRange: { start, end }, shadowedTokenCount: reclaim };
  };
  const run = async (runIndex = 0, routeOverride) => {
    if (routeOverride !== undefined) route = routeOverride;
    // A run is one sweep: its own wall list, its own batch counter. The ROUTE's samples
    // live on the engine and deliberately survive this reset.
    currentWalls = wallRuns[runIndex] ?? [];
    wallIndex = 0;
    advancedFor = -1;
    Date.now = () => now;
    try {
      await engine.compactPressure({ session, options: {} }, session.requestHeader(), undefined, false, { force });
    } finally {
      Date.now = realNow;
    }
  };
  return { engine, session, calls, lines, state, run, now: () => now };
}

test("every automatic commit carries its own progress marker", async () => {
  // threshold 100 000, share 0.25 -> target 25 000, 9 500 net per leaf: three leaves.
  const w = world({ config: { fullSweepMaxSeconds: 600, fullSweepTargetShare: 0.25 } });
  await w.run();
  assert.ok(w.lines.length >= 2, `more than one marker over a multi-leaf sweep (got ${w.lines.length})`);
  for (const line of w.lines) assert.match(line, MARKER, line);
  // The estimate is never below what is already done: "已压 3/约1" would be a lie
  // told in the other direction.
  for (const line of w.lines) {
    const [, done, estimate] = MARKER.exec(line);
    assert.ok(Number(estimate) >= Number(done), `estimate ${estimate} must not trail done ${done}`);
  }
});

test("the last marker of a sweep is the cumulative one", async () => {
  const w = world({ config: { fullSweepMaxSeconds: 600, fullSweepTargetShare: 0.25 } });
  await w.run();
  const last = w.lines.at(-1);
  const [, done, , seconds, reclaimed] = MARKER.exec(last);
  assert.equal(Number(done), w.calls.length, "done counts every committed leaf of the sweep");
  assert.equal(Number(reclaimed), w.calls.length * (10000 - CHECKPOINT_TOKENS),
    "and the reclaim is the whole sweep's net of every checkpoint, not the last leaf's span");
  assert.ok(Number.isFinite(Number(seconds)) && Number(seconds) >= 0, "elapsed is a real number of seconds");
});

test("a route's recent walls outlive the sweep that measured them", async () => {
  // ONE engine, ONE route, TWO sweeps. The first pays 85 s per batch and stops on the
  // clock after four leaves. The second is fast (20 s), but its admission must still be
  // priced on the ROUTE's p90 — 85 s — so it stops before a third batch under the same
  // 120 s ceiling. A window reset at the sweep boundary would price 20 s and walk into
  // the third batch the slow sweep could not afford.
  const w = world({
    wallRuns: [[85000], [20000, 20000, 20000, 20000]],
    config: { fullSweepMaxSeconds: 120, fullSweepTargetShare: 0.9 }
  });
  await w.run(0);
  assert.equal(w.calls.length, 4, "the slow sweep stops after its first batch");
  await w.run(1);
  assert.equal(w.calls.length, 12, "the fast sweep prices 85 s from the route's history: two batches, no third");
  assert.ok(362000 - w.state.total < 90000, "and it stopped on the clock, not on its 90 000 target");
  // Bounded: the window is the last eight samples, not every batch the route ever paid.
  const window = w.engine.wallSamplesFor("p/m");
  assert.ok(window.length <= 8, "the route's window holds at most eight samples, got " + window.length);
});

test("another route does not inherit a slow route's walls", async () => {
  // Same engine, same session, different provider/model. The 85 s window belongs to
  // p/m; q/n has only its own 20 s batches, so it admits a third batch and reaches its
  // target instead of stopping at two batches the way p/m did.
  const w = world({
    wallRuns: [[85000], [20000, 20000, 20000, 20000], [20000, 20000, 20000, 20000]],
    config: { fullSweepMaxSeconds: 120, fullSweepTargetShare: 0.9 }
  });
  await w.run(0);
  await w.run(1);
  const before = w.calls.length;
  await w.run(2, { provider: "q", model: "n" });
  const third = w.calls.length - before;
  const window = w.engine.wallSamplesFor("q/n");
  // Everything the diagnosis needs is in the message: a short third sweep is either the
  // clock (window too slow), the target (already met) or the surface (nothing left).
  assert.equal(third, 10, "third sweep committed " + third + " leaves; total=" + w.state.total
    + " window=" + JSON.stringify(window) + " calls=" + w.calls.length
    + "; 286 000 - 10 x 9 500 = 191 000 must be the first total at or under the 196 000 target floor");
  assert.deepEqual(window, [20000, 20000, 20000], "and its own three batches, never the 85 s one");
  assert.equal(w.state.total, 191000, "the sweep stopped on its target, with the tenth leaf the one that crossed");
});

test("a retry-budget pass writes no automatic marker", async () => {
  // A model switch is NOT a sweep: `sweep` is false there, its target is 0 and its
  // pass budget is the retry budget. It must leave the checkpoint exactly as it was —
  // "已压 1/约1 片" on a model-switch retry would report a sweep that never ran.
  const w = world({ config: { thresholdFullSweep: false, fullSweepTargetShare: 0.25 } });
  // A retry-budget pass does not claim success: it throws "still above threshold"
  // once its budget is spent, which is exactly the difference from a sweep.
  await assert.rejects(w.run(), /still above threshold/u);
  assert.equal(w.calls.length, 2, "the retry budget's two passes ran");
  assert.equal(w.lines.length, 0, "and no progress line, because no sweep is in progress");
});

test("a forced pass is automatic, and its SERIAL leaf still reports", async () => {
  // Idle/nightly continuation: `force` keeps the sweep's accounting but takes the
  // serial path (`wantsBatch` is false). It is an automatic pass, so the automatic
  // label is right — and the serial branch must carry the marker, which is the path
  // a one-range plan takes too.
  const w = world({ force: true, config: { fullSweepTargetShare: 0.25 } });
  await w.run();
  assert.ok(w.lines.length >= 1, "the serial leaf carries its line");
  for (const line of w.lines) assert.match(line, MARKER, line);
  assert.equal(Number(MARKER.exec(w.lines.at(-1))[1]), w.calls.length, "counted cumulatively like a batch");
});

test("a 120 s budget refuses the second batch when the first one took 85 s", async () => {
  // usable = 120 - 10 reserve = 110 s. One 4-leaf batch at 85 s leaves 25 s, and the
  // estimate for the next batch is the same 85 s: 85 + 85 > 110.
  const w = world({ wallRuns: [[85000]], config: { fullSweepMaxSeconds: 120, fullSweepTargetShare: 0.4 } });
  await w.run();
  assert.equal(w.calls.length, 4, "exactly one batch of four leaves, and no second admission");
  assert.ok(400000 - w.state.total < 40000, "the 40 000 target was NOT met — the clock is the stop");
});

test("a 300 s budget admits the next batch on the same stub time, and reaches the target", async () => {
  // usable = 300 - 10 = 290 s: 85 + 85 = 170 fits, and the fifth leaf crosses 40 000.
  const w = world({ wallRuns: [[85000]], config: { fullSweepMaxSeconds: 300, fullSweepTargetShare: 0.4 } });
  await w.run();
  assert.equal(w.calls.length, 5, "the second batch is admitted and stops on the target, not the clock");
  assert.ok(400000 - w.state.total >= 40000, "and the target is what ended it");
});

test("a fast batch does not re-open a budget a slow one already spent", async () => {
  // usable = 195 - 10 = 185 s. Batch 1 (85 s) is admitted, batch 2 (20 s) is admitted,
  // and the THIRD admission must still price 85 s from the recent window: 105 + 85 >
  // 185. Pricing the last batch alone (105 + 20 = 125) would admit a third batch and
  // run to the target — the defect this pins.
  const w = world({ wallRuns: [[85000, 20000]], config: { fullSweepMaxSeconds: 195, fullSweepTargetShare: 0.9 } });
  await w.run();
  assert.equal(w.calls.length, 8, "two batches; the third is refused by the p90, not by the last batch");
  assert.ok(400000 - w.state.total < 90000, "the 90 000 target is still unmet, so this was a clock stop");
});
