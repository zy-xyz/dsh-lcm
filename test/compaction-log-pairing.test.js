// ── every compaction start has exactly one terminal ────────────────────────
// A start with no terminal is a dangling pair: a reader cannot tell "still running"
// from "died", and the panel has to guess. These tests drive EVERY exit the engine has
// — finish, partial, no-range, exhausted, error, aborted, and the manual entry — and
// read the session log back to prove the pair.
import assert from "node:assert/strict";
import test from "node:test";

import LcmCompactionEngine from "../src/index.js";
import { resolveConfig } from "../src/config.js";
import { readLogs } from "../src/log-store.js";

const TERMINALS = ["compaction/finish", "compaction/partial", "compaction/error", "compaction/aborted"];

/**
 * A session of `nodes` messages of `each` tokens with a compacting stub.
 * @param options - node count, per-node tokens, config overrides, and whether the
 *   pass should abort mid-flight.
 */
let worlds = 0;
function world({ nodes = 20, each = 1000, config = {}, abortDuring = false, failDuring = false } = {}) {
  // A unique id per world: every test shares one DSH_HOME, so a reused id would read
  // the previous test's entries and report extra starts.
  const id = "session-pairing-" + (++worlds);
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
    contextThresholdRatios: { below128k: 0.05, from128kTo256k: 0.05, from256kTo512k: 0.05, from512k: 0.05 },
    headroomTokens: 1000,
    retainTokens: 1000,
    summaryFloorTokens: 100,
    leafSpanTokens: 10000,
    thresholdFullSweep: true,
    fullSweepMaxPasses: 8,
    fullSweepMaxSeconds: 600,
    fullSweepReserveSeconds: 0,
    fullSweepSoftSeconds: 0,
    fullSweepTargetShare: 1,
    leafEstimateFloorSeconds: 1,
    ...config
  });
  engine.stallBySession = new Map();
  engine.pressureConfigFaults = new Map();
  const controller = new AbortController();
  engine.ctx = {
    tokenMeter: {
      measure: () => ({ nodes: state.live.map((seq) => ({ seq, tokens: each, heuristicTokens: each })), totalTokens: state.total, baseline: { kind: "estimated", tokens: 0 }, surfaceDeltaTokens: 0 }),
      estimateMessage: () => 10
    },
    llm: { resolveModelInfo: async () => ({ context: { contextWindow: 200000 }, defaultMaxTokens: 1000 }) },
    get: () => undefined,
    logger: { info() {}, warn() {} }
  };
  engine.summarizeLeafAhead = async (_agent, start, end) => {
    // The cancellation point: a real abort lands while a body is being generated.
    if (abortDuring) controller.abort();
    if (failDuring) throw new Error("upstream exploded");
    return { start, end, shadowedSeqs: state.live.filter((q) => q >= start && q <= end), prepared: undefined, compiled: {} };
  };
  engine.sweepAtomicBatch = engine.sweepLeafBatch.bind(engine);
  engine.compactRegion = async (start, end) => {
    if (abortDuring) controller.abort();
    const cut = state.live.findIndex((seq) => seq === start);
    const stop = state.live.findIndex((seq) => seq === end);
    if (cut >= 0 && stop >= cut) state.live = [...state.live.slice(0, cut), ...state.live.slice(stop + 1)];
    state.total = Math.max(0, state.total - 9500);
    return { shadowedSeqs: [start], shadowedRange: { start, end }, shadowedTokenCount: 10000 };
  };
  const entries = () => readLogs({ scope: "session", sessionId: id, limit: 100 }).entries;
  const auto = (requireBelowThreshold = false) => engine.compactPressure({ session, options: {} }, session.requestHeader(), controller.signal, requireBelowThreshold);
  return { engine, session, state, entries, auto, controller };
}

/**
 * Assert the pair: one start, one terminal, in that order.
 * @param entries - the session log, newest first.
 * @param expected - the terminal event the exit must report.
 */
function assertPaired(entries, expected) {
  const starts = entries.filter((entry) => entry.event === "compaction/start");
  const terminals = entries.filter((entry) => TERMINALS.includes(entry.event));
  assert.equal(starts.length, 1, "exactly one start, got " + starts.length);
  assert.equal(terminals.length, 1, "exactly one terminal, got " + JSON.stringify(terminals.map((entry) => entry.event)));
  assert.equal(terminals[0].event, expected, "terminal was " + terminals[0].event + " (" + JSON.stringify(terminals[0].details) + ")");
  // Order: the terminal is NEWER than the start, i.e. earlier in the newest-first list.
  assert.ok(entries.indexOf(terminals[0]) < entries.indexOf(starts[0]), "the terminal follows its start");
}

test("a sweep that reaches its target settles as FINISH", async () => {
  const w = world();
  await w.auto();
  assertPaired(w.entries(), "compaction/finish");
});

test("a sweep stopped by its clock settles as PARTIAL", async () => {
  // 60 000 tokens against a 50 000 threshold, target 50 000: one batch of four leaves
  // reclaims 38 000 and leaves the target unmet, and the 1 s clock refuses the next one.
  const w = world({ nodes: 60, config: { contextThresholdRatios: { below128k: 0.25, from128kTo256k: 0.25, from256kTo512k: 0.25, from512k: 0.25 }, fullSweepMaxSeconds: 1, fullSweepTargetShare: 1 } });
  await w.auto();
  assertPaired(w.entries(), "compaction/partial");
});

test("a sweep with nothing compactable settles as PARTIAL, not as silence", async () => {
  // The exit that used to leave a dangling start: the loop found no range and returned
  // null with no terminal event at all.
  // 4 000 tokens against a 4 000 threshold, with 3 600 retained: 400 compactable is
  // below the 512 span floor, so the planner returns nothing.
  const w = world({ nodes: 4, config: { retainTokens: 3600, contextThresholdRatios: { below128k: 0.02, from128kTo256k: 0.02, from256kTo512k: 0.02, from512k: 0.02 }} });
  await w.auto();
  assertPaired(w.entries(), "compaction/partial");
});

test("a sweep that runs out of budget with nothing left settles too", async () => {
  // passBudget 1 plus a plan that consumes everything: the loop ends through
  // onExhausted with `remaining === null`.
  const w = world({ nodes: 20, config: { fullSweepMaxPasses: 1, leafSpanTokens: 19000, retainTokens: 1000 } });
  await w.auto();
  const entries = w.entries();
  assert.equal(entries.filter((entry) => entry.event === "compaction/start").length, 1);
  assert.equal(entries.filter((entry) => TERMINALS.includes(entry.event)).length, 1);
});

test("a refusal that throws settles as ERROR", async () => {
  const w = world({ config: { thresholdFullSweep: false }, nodes: 60 });
  await assert.rejects(w.auto(true), /still above threshold|no safe compaction range/u);
  assertPaired(w.entries(), "compaction/error");
});

test("a pass cancelled mid-flight settles as ABORTED, not as error", async () => {
  const w = world({ abortDuring: true });
  await assert.rejects(w.auto(), (error) => error?.name === "AbortError" || /abort/iu.test(String(error?.message)));
  assertPaired(w.entries(), "compaction/aborted");
});

test("a failed leaf settles as ERROR and still closes the start", async () => {
  const w = world({ failDuring: true });
  await assert.rejects(w.auto(), /upstream exploded/u);
  assertPaired(w.entries(), "compaction/error");
});

test("a manual /compact with nothing to compact settles as FINISH", async () => {
  const w = world({ nodes: 4, config: { retainTokens: 3600, contextThresholdRatios: { below128k: 0.02, from128kTo256k: 0.02, from256kTo512k: 0.02, from512k: 0.02 }} });
  const agent = {
    session: w.session,
    options: {},
    runMaintenance: (task) => task(new AbortController().signal)
  };
  const result = await w.engine.compactNow(agent, undefined, "cmd-pairing");
  assert.equal(result, null, "nothing to compact is an answer, not a failure");
  assertPaired(w.entries(), "compaction/finish");
});

test("a manual /compact cancelled mid-pass settles as ABORTED", async () => {
  // The cancellation lands AFTER the start is written, which is the only interesting
  // case: before it, there is nothing to close.
  const w = world({ nodes: 60, config: { contextThresholdRatios: { below128k: 0.25, from128kTo256k: 0.25, from256kTo512k: 0.25, from512k: 0.25 }} });
  const controller = new AbortController();
  const begin = w.engine.beginCompactionLog.bind(w.engine);
  w.engine.beginCompactionLog = (...args) => {
    const trace = begin(...args);
    controller.abort();
    return trace;
  };
  const agent = {
    session: w.session,
    options: {},
    runMaintenance: (task) => task(controller.signal)
  };
  await assert.rejects(w.engine.compactNow(agent, undefined, "cmd-cancel"), (error) => error?.code === "cancelled" || /cancel/iu.test(String(error?.message)));
  assertPaired(w.entries(), "compaction/aborted");
});

// ── the diagnostic chain never impersonates a pass pair ────────────────────
// t70/t74 added side-channel events (pressure, leaf, job, latch, tool-rejected). They
// exist to explain a decision, not to open or close a compaction pass: if one of them
// were ever counted as a start or a terminal, every reader that pairs events would
// report two passes for one.
const DIAGNOSTIC_EVENTS = [
  "compaction/pressure",
  "compaction/job",
  "compaction/leaf",
  "compaction/latch",
  "compaction/tool-rejected"
];

test("the diagnostic events never count as a start or a terminal", async () => {
  const w = world();
  await w.auto();
  const entries = w.entries();
  assertPaired(entries, "compaction/finish");
  for (const entry of entries) {
    if (!String(entry.event).startsWith("compaction/")) continue;
    assert.equal(
      entry.event === "compaction/start" || TERMINALS.includes(entry.event) || DIAGNOSTIC_EVENTS.includes(entry.event),
      true,
      "unexpected session-scope event in the compaction vocabulary: " + entry.event
    );
  }
  const sideChannel = entries.filter((entry) => DIAGNOSTIC_EVENTS.includes(entry.event));
  for (const entry of sideChannel) {
    assert.notEqual(entry.details?.terminal, true, "a side-channel row must never claim a terminal");
  }
});
