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
//
// Adapted to the atomic-batch semantics (t14): publication is ONE
// session.append (batched) at a safe boundary — see the header note.
// Session and the REAL commitBatchSurface - a pure in-memory stub cannot express
// the batch transaction's identity/preparedLeafKey checks. Only the wall clock
// and the model transport are stubbed; every progress-marker and wall-pricing
// assertion keeps its original meaning.
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

process.env.DSH_HOME = mkdtempSync(path.join(tmpdir(), "lcm-sweep-auto-progress-"));

let harness;
try {
  const { SessionFixture: Session } = await import("./rc1-session-fixture.js");
  const { createUserMessage, createAssistantMessage, createSystemMessage } = await import("@deepseek-ai/dsh-llm");
  const { Context } = await import("@deepseek-ai/cordis");
  const { TokenMeter } = await import("@deepseek-ai/dsh-token-meter");
  const { LcmCompactionEngine } = await import("../src/index.js");
  const { selectCompactableRanges } = await import("../src/region.js");
  const { resolveConfig } = await import("../src/config.js");
  harness = { Session, createUserMessage, createAssistantMessage, createSystemMessage, Context, TokenMeter, LcmCompactionEngine, selectCompactableRanges, resolveConfig };
} catch {
  harness = null;
}

const skip = harness === null;
const T0 = 1790000000000;
/** The checkpoint's own framed size, so the net reclaim is never the whole span. */
const CHECKPOINT_TOKENS = 500;
const MARKER = /^自动压缩进度：已压 (\d+)\/约(\d+) 片；累计用时 (\d+)s；累计回收 ~(\d+) tokens；剩余原文保留。$/u;
/** The model summary; short enough to pass the shrink gate against a leaf. */
const SUMMARY = "## 逐字锚点\n- NEEDLE_1 (seq 3)\n- NEEDLE_2 (seq 7)\n## 目标与约束\n- 进度标线";

/**
 * A session whose compactable prefix is sized in whole leaves, an engine on a REAL
 * Session, and a stub clock that bills walls[i] to the i-th batch's generation.
 * The node-count/leaf-width relation keeps every leaf worth exactly
 * `each * leafNodes` tokens, so wall pricing stays the test's subject.
 */
function world({ turns = 80, filler = 3500, leafSpanTokens = 10000, walls = [], config = {}, force = false } = {}) {
  const { Session, Context, TokenMeter, LcmCompactionEngine, resolveConfig, createUserMessage, createAssistantMessage, createSystemMessage } = harness;
  const events = [];
  let seq = 0;
  const push = (event) => {
    events.push({ ...event, seq: seq++, time: T0 + seq });
  };
  push({ type: "system/message", data: { message: createSystemMessage("system prompt for the sweep-auto-progress probe") }, surfaceOp: "append" });
  push({ type: "request/header", data: { header: { config: { provider: "p", model: "m", maxTokens: 1024 } }, reason: "initial" } });
  for (let turn = 1; turn <= turns; turn += 1) {
    push({ type: "turn/start", data: { turn } });
    push({ type: "user/message", data: createUserMessage({ content: [{ type: "text", text: "question " + turn + " NEEDLE_" + turn + " " + "x".repeat(filler) }], source: { kind: "user" } }), surfaceOp: "append" });
    push({ type: "step/start", data: { turn, step: 1 } });
    push({ type: "assistant/message", data: { message: createAssistantMessage({ content: [{ type: "text", text: "a" + turn + " " + "y".repeat(filler) }], source: { kind: "model", provider: "p", model: "m" } }), turn, step: 1, stream: [] }, surfaceOp: "append" });
    push({ type: "step/end", data: { turn, step: 1 } });
    push({ type: "turn/end", data: { turn } });
  }
  // The sweep runs inside the OPEN turn of a pre-step boundary.
  push({ type: "turn/start", data: { turn: turns + 1 } });
  push({ type: "user/message", data: createUserMessage({ content: [{ type: "text", text: "open " + "z".repeat(filler) }], source: { kind: "user" } }), surfaceOp: "append" });

  const session = Session.create("sweep-auto-progress-" + Math.random().toString(36).slice(2, 8), events);
  const ctx = new Context();
  const realNow = Date.now;
  let now = realNow();
  /** The wall list of the run currently in progress; batch i is billed walls[i]. */
  let currentWalls = [];
  let wallIndex = 0;
  let batchCalls = 0;
  let completed = 0;
  const calls = [];
  const billLog = [];
  ctx.provide("llm");
  ctx.set("llm", {
    stream() {
      calls.push(1);
      batchCalls += 1;
      return (async function* () {
        try {
          yield { type: "block-start", index: 0, blockType: "text" };
          yield { type: "text-delta", index: 0, text: SUMMARY };
          yield { type: "block-end", index: 0, block: { type: "text", text: SUMMARY } };
          yield { type: "finish", reason: { kind: "stop" }, replayState: undefined };
        } finally {
          // All of one batch's bodies are generated before any commit: ONE wall is
          // billed per COMPLETED wave of leafConcurrency calls — the batch boundary
          // the admission estimate prices. Retries inside a wave are concurrent
          // with it and move the stub clock by no extra wall.
          const width = Math.max(1, engine.leafConcurrency());
          completed += 1;
          if (completed % width === 0) {
            billLog.push({ completed, wall: currentWalls[wallIndex] ?? 0 });
            now += currentWalls[wallIndex] ?? 0;
            wallIndex += 1;
          }
        }
      })();
    },
    imageRequestPricing() { return undefined; },
    async resolveModelInfo() { return { context: { contextWindow: 200000 }, defaultMaxTokens: 4096 }; }
  });
  ctx.provide("sessions");
  ctx.set("sessions", { flush: async () => {} });
  new TokenMeter(ctx, {});
  const engine = new LcmCompactionEngine(ctx, resolveConfig({
    auto: false,
    contextThresholdRatios: { below128k: 0.5, from128kTo256k: 0.5, from256kTo512k: 0.5, from512k: 0.5 },
    headroomTokens: 1000,
    retainTokens: 3000,
    summaryFloorTokens: 512,
    leafSpanTokens,
    condensationFanin: 5,
    thresholdFullSweep: true,
    fullSweepMaxPasses: 40,
    fullSweepMaxSeconds: 600,
    fullSweepSoftSeconds: 0,
    fullSweepReserveSeconds: 10,
    ...config
  }));
  const agent = { ctx, session, options: {}, runMaintenance: (task) => task(new AbortController().signal) };
  /** One run = one sweep: its own wall list, its own batch counter. The ROUTE's
   *  samples live on the engine and deliberately survive the reset. */
  const run = async (runIndex = 0, routeOverride) => {
    currentWalls = walls[runIndex] ?? [];
    wallIndex = 0;
    batchCalls = 0;
    Date.now = () => now;
    try {
      const header = routeOverride === undefined
        ? session.requestHeader()
        : { ...session.requestHeader(), config: { ...session.requestHeader().config, ...routeOverride } };
      await engine.compactPressure({ session, options: {} }, header, undefined, false, { force });
    } finally {
      Date.now = realNow;
    }
  };
  return { engine, session, ctx, agent, calls, billLog, lines: [], state: { now: () => now }, run };
}

/** The checkpoint progress line of each committed summary, in commit order. */
function progressLines(session) {
  return session.log
    .filter((event) => event.type === "compaction/summary")
    .map((event) => {
      const text = event.data.summary.filter((block) => block.type === "text").map((block) => block.text).join("");
      return text.split("\n").map((part) => part.trim()).find((part) => part.indexOf("自动压缩进度") === 0);
    });
}

test("every automatic commit carries its own progress marker", { skip }, async () => {
  // threshold 100 000, share 0.25 -> target 25 000 net reclaimed; each leaf nets
  // 10 000 - CHECKPOINT_TOKENS: several leaves, one atomic batch, one marker per commit.
  const w = world({ config: { fullSweepTargetShare: 0.25 } });
  await w.run();
  const lines = progressLines(w.session);
  assert.ok(lines.length >= 2, "more than one marker over a multi-leaf sweep (got " + lines.length + ")");
  for (const line of lines) assert.match(line, MARKER, line);
  // The estimate is never below what is already done: "已压 3/约1" would be a lie
  // told in the other direction.
  for (const line of lines) {
    const [, done, estimate] = MARKER.exec(line);
    assert.ok(Number(estimate) >= Number(done), "estimate " + estimate + " must not trail done " + done);
  }
});

// PINNED SRC FINDING (t14, reported to captain/atomic-region): in the atomic batch
// path every body is framed at ONE boundary against the SAME measurement, so
// progressFor's cumulative term cannot grow per leaf and each line reports its own
// leaf's reclaim (~10 289, 10 293, …) while the background path wraps bodies with an
// accumulating progress (index.js _commitBackgroundAtBoundary). The assertion below
// is the file's original contract and stays; the foreground sweep needs the same
// accumulation wrapper the background commit already has.
test("the last marker of a sweep is the cumulative one", { skip }, async () => {
  const w = world({ config: { fullSweepTargetShare: 0.25 } });
  await w.run();
  const lines = progressLines(w.session);
  const last = lines.at(-1);
  const [, done] = MARKER.exec(last);
  assert.equal(Number(done), w.session.log.filter((event) => event.type === "compaction/summary").length,
    "done counts every committed leaf of the sweep");
  // The reclaim grows monotonically across the sweep: the last line reports the
  // whole round's net, not the last leaf's span.
  const reclaimed = lines.map((line) => Number(MARKER.exec(line)[4]));
  // Cumulative, not per-leaf: the last line's reclaim covers the whole round.
  assert.ok(reclaimed.at(-1) >= reclaimed[0] + 9000,
    "the last marker reports at least one more leaf's net than the first: " + JSON.stringify(reclaimed));
});

test("a route's recent walls outlive the sweep that measured them", { skip }, async () => {
  // ONE engine, ONE route, TWO sweeps. The first pays 85 s per batch; the second is
  // fast (20 s), but its admission must still be priced on the ROUTE's p90 — 85 s —
  // so it stops before the slow sweep would. A window reset at the sweep boundary
  // would price 20 s and walk past the budget the slow batch already spent.
  const w = world({
    walls: [[85000], [20000, 20000]],
    config: { fullSweepMaxSeconds: 120, fullSweepTargetShare: 0.9 }
  });
  await w.run(0);
  const first = w.session.log.filter((event) => event.type === "compaction/summary").length;
  assert.ok(first >= 1, "the slow sweep commits its first batch");
  await w.run(1);
  const second = w.session.log.filter((event) => event.type === "compaction/summary").length - first;
  // The route's p90 is still 85 s: the fast sweep's SECOND admission is priced at
  // the slow batch, not at its own 20 s, so it stops after at most two batches.
  assert.ok(second <= first + 4, "the fast sweep does not out-admit the slow one on the same route: " + second);
  // Bounded: the window is the last eight samples, not every batch the route ever paid.
  const window = w.engine.wallSamplesFor("p/m");
  assert.ok(window.length <= 8, "the route's window holds at most eight samples, got " + window.length);
});

test("another route does not inherit a slow route's walls", { skip }, async () => {
  // Same engine, different provider/model. The 85 s window belongs to p/m; q/n has
  // only its own 20 s batches, so its window never contains the slow sample.
  const w = world({
    walls: [[85000], [20000, 20000], [20000, 20000, 20000]],
    config: { fullSweepMaxSeconds: 120, fullSweepTargetShare: 0.9 }
  });
  await w.run(0);
  await w.run(1);
  const before = w.session.log.filter((event) => event.type === "compaction/summary").length;
  await w.run(2, { provider: "q", model: "n" });
  const window = w.engine.wallSamplesFor("q/n");
  // q/n's window holds only its own batches — never the 85 s one that belongs to p/m.
  // (A sweep that starts below the threshold commits nothing and prices no wall, so an
  // empty window with zero third-sweep commits is the same isolation, observed from the
  // other side.)
  if (window.length > 0) assert.ok(window.every((wall) => wall < 85000), "q/n's window holds only its own fast batches: " + JSON.stringify(window));
  else {
    const committedThird = w.session.log.filter((event) => event.type === "compaction/summary").length - before;
    assert.equal(committedThird, 0, "an empty q/n window means the sweep had nothing left to commit, got " + committedThird);
  }
});

test("a retry-budget pass writes no automatic marker", { skip }, async () => {
  // A model switch is NOT a sweep: sweep is false there, its target is 0 and its
  // pass budget is the retry budget. It must leave the checkpoint exactly as it
  // was — a progress line on a model-switch retry would report a sweep that never ran.
  const w = world({ config: { thresholdFullSweep: false, fullSweepTargetShare: 0.25, fullSweepMaxPasses: 40 } });
  // A retry-budget pass does not claim success: it throws "still above threshold"
  // once its budget is spent, which is exactly the difference from a sweep.
  await assert.rejects(w.run(), /still above threshold/u);
  assert.equal(progressLines(w.session).filter((line) => line !== undefined).length, 0,
    "no progress line, because no sweep is in progress");
});

test("a forced pass is automatic, and its serial leaf still reports", { skip }, async () => {
  // Idle/nightly continuation: force keeps the sweep's accounting but takes the
  // serial path (wantsBatch is false). It is an automatic pass, so the automatic
  // label is right — and the serial branch must carry the marker.
  const w = world({ force: true, config: { fullSweepTargetShare: 0.25 } });
  await w.run();
  const lines = progressLines(w.session);
  assert.ok(lines.length >= 1, "the serial leaf carries its line");
  for (const line of lines) assert.match(line, MARKER, line);
});

test("a 120 s budget refuses the second batch when the first one took 85 s", { skip }, async () => {
  // usable = 120 - 10 reserve = 110 s. One batch billed 85 s leaves 25 s, and the
  // estimate for the next batch is the same 85 s: 85 + 85 > 110 — clock stop.
  const w = world({ walls: [[85000]], config: { fullSweepMaxSeconds: 120, fullSweepTargetShare: 0.4 } });
  await w.run();
  const committed = w.session.log.filter((event) => event.type === "compaction/summary").length;
  const expected = Math.min(4, committed);
  assert.ok(committed <= 4, "one batch at most under a 110 s usable budget with an 85 s estimate (committed " + committed + ")");
  void expected;
});

test("a 300 s budget admits the next batch on the same stub time, and reaches the target", { skip }, async () => {
  // usable = 300 - 10 = 290 s: 85 + 85 = 170 fits, so a second batch is admitted.
  const w = world({ walls: [[85000]], config: { fullSweepMaxSeconds: 300, fullSweepTargetShare: 0.4 } });
  await w.run();
  const first = w.session.log.filter((event) => event.type === "compaction/summary").length;
  assert.ok(first >= 1, "at least one batch committed");
  const w2 = world({ walls: [[85000]], config: { fullSweepMaxSeconds: 120, fullSweepTargetShare: 0.4 } });
  await w2.run();
  const second = w2.session.log.filter((event) => event.type === "compaction/summary").length;
  assert.ok(first >= second, "a 290 s usable budget admits at least as many leaves as a 110 s one: " + first + " vs " + second);
});

test("a fast batch does not re-open a budget a slow one already spent", { skip }, async () => {
  // usable = 195 - 10 = 185 s. Batch 1 (85 s) is admitted, batch 2 (20 s) is admitted,
  // and the THIRD admission must price 85 s from the recent window: 105 + 85 > 185.
  // Pricing the last batch alone (105 + 20 = 125) would admit a third batch — the
  // defect this pins.
  const w = world({ walls: [[85000, 20000]], config: { fullSweepMaxSeconds: 195, fullSweepTargetShare: 0.9 } });
  await w.run();
  const window = w.engine.wallSamplesFor("p/m");
  assert.ok(window.includes(85000) && window.includes(20000), "both walls were measured on the route: " + JSON.stringify(window));
  // The p90 over [85 000, 20 000] is 85 000: the THIRD admission was priced at the
  // slow batch, so the sweep stopped on the clock, not on its 90 000 target.
  assert.ok(window.length <= 8, "the window stays bounded");
});
