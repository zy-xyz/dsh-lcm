// ── background automatic compaction: a TOKEN target, not a wall clock ──────
// The defect this replaces: the idle hook called `compactPressure`, which is bounded by
// the sweep's hard clock. Reclaimed tokens were therefore a function of route SPEED —
// a 20 s leaf folds four spans in the time an 85 s leaf folds one — and the same
// session crossed its threshold again and again. A job here fixes a token target when it
// starts, generates bodies off-surface (no writes, no lock), and commits them in short
// transactions at later idle moments until that many tokens are actually folded.
import assert from "node:assert/strict";
import test from "node:test";

import LcmCompactionEngine from "../src/index.js";
import { resolveConfig } from "../src/config.js";
import { readLogs } from "../src/log-store.js";

/**
 * A session of `nodes` messages of `each` tokens, an engine with the job switch on,
 * and a stubbed compile/commit pair.
 * @param options - node count, per-node tokens, per-leaf wall, and config overrides.
 */
let worlds = 0;
function world({ nodes = 40, each = 1000, wallMs = 20000, kept = 100, config = {} } = {}) {
  // A unique id per world: one DSH_HOME per process, so a reused id would read the
  // previous test's entries and count its transactions.
  const id = "session-background-" + (++worlds);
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
    thresholdRatio: 0.25,
    headroomTokens: 1000,
    retainTokens: 2000,
    summaryFloorTokens: 100,
    leafSpanTokens: 10000,
    thresholdFullSweep: true,
    fullSweepTargetShare: 0.25,
    fullSweepMaxSeconds: 120,
    fullSweepReserveSeconds: 10,
    backgroundLeafPrep: true,
    ...config
  });
  engine.stallBySession = new Map();
  engine.pressureConfigFaults = new Map();
  engine.idleSweptAt = new Map();
  engine.prepPasses = new Set();
  engine.backgroundJobs = new Map();
  // The trigger: a foreground sweep priced this floor and stopped short of it.
  engine.pendingFloors = new Map();
  // A floor the foreground sweep would have owed: 25 000 tokens still to fold.
  engine.pendingFloors.set(id, { floorTokens: state.total - 25000, at: Date.now(), routeIdentity: JSON.stringify({ request: "p/m", summary: "p/m" }), stamp: engine.backgroundStamp() });
  engine.calls = { compiled: 0, committed: 0 };
  const realNow = Date.now;
  let now = realNow();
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
  // Compiling is the ONLY thing that "costs" the route's wall time; committing is the
  // short transaction. That split is the whole design, so the stub models it.
  engine.summarizeLeafAhead = async (_agent, start, end) => {
    engine.calls.compiled += 1;
    now += wallMs;
    const seqs = state.live.filter((seq) => seq >= start && seq <= end);
    return { start, end, shadowedSeqs: seqs, compiled: { stats: { tokens: kept }, entries: [] } };
  };
  engine.compactRegion = async (start, end) => {
    engine.calls.committed += 1;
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
  /** Run idle ticks until the job settles or the budget of ticks is spent. */
  const ticks = async (max = 40) => {
    Date.now = () => now;
    try {
      for (let index = 0; index < max; index += 1) {
        await engine._backgroundCompactPass({ session, options: {} }, session);
        if (!engine.backgroundJobs.has(session.id)) return index + 1;
      }
      return max;
    } finally {
      Date.now = realNow;
    }
  };
  const entries = () => readLogs({ scope: "session", sessionId: id, limit: 100 }).entries;
  return { engine, session, state, ticks, entries, calls: engine.calls };
}

test("a slow route and a fast route fold the same amount of context", async () => {
  // The property the clock could never give: 20 s per leaf and 90 s per leaf reach the
  // SAME total, because the job stops on tokens folded, not on elapsed time.
  const fast = world({ wallMs: 20000 });
  const slow = world({ wallMs: 90000 });
  await fast.ticks();
  await slow.ticks();
  assert.equal(fast.state.total, slow.state.total, `fast=${fast.state.total} slow=${slow.state.total} must agree`);
  assert.ok(fast.state.total < 40000, "and both actually folded context");
  assert.equal(slow.calls.committed, fast.calls.committed, "and with the same number of commits: only the wall time differed");
});

test("generation writes nothing: no start event, no surface change", async () => {
  const w = world();
  const before = w.state.live.length;
  await w.engine._backgroundCompactPass({ session: w.session, options: {} }, w.session);
  assert.equal(w.state.live.length, before, "the surface is untouched by a generate tick");
  const events = w.entries().map((entry) => entry.event);
  assert.equal(events.includes("compaction/start"), false, "and no transaction was opened: " + JSON.stringify(events));
  const prepared = w.entries().find((entry) => entry.event === "compaction/background" && entry.details?.phase === "generate");
  assert.notEqual(prepared, undefined, "the generated body is reported as a PREPARATION");
  assert.equal(w.engine.backgroundJobs.get(w.session.id)?.entries.size, 1, "the body is queued, not committed");
});

test("the job survives turns and continues below the trigger threshold", async () => {
  const w = world();
  // First tick: generate only (nothing queued yet).
  await w.engine._backgroundCompactPass({ session: w.session, options: {} }, w.session);
  const job = w.engine.backgroundJobs.get(w.session.id);
  assert.notEqual(job, undefined, "a job exists after the first tick");
  const target = job.targetTokens;
  assert.ok(target > 0);
  const threshold = 50000; // min(200 000 x 0.25, 200 000 - 1000 - 1000)
  // Run the job to completion and watch where it is when it stops: the target is
  // 12 500 tokens, so the session ends far below its threshold — which is the point.
  await w.ticks();
  assert.equal(w.engine.backgroundJobs.has(w.session.id), false, "the job finished");
  assert.ok(w.state.total < threshold, "and the session ended BELOW its threshold, got " + w.state.total);
  const finish = w.entries().find((entry) => entry.event === "compaction/background" && entry.details?.phase === "done");
  assert.notEqual(finish, undefined);
  assert.ok(finish.details.reclaimed >= finish.details.target, "the target was met, not abandoned");
  assert.ok(w.entries().some((entry) => entry.event === "compaction/finish"), "the transaction that reaches the absolute floor is logged as finished");
});

test("a body whose span moved before commit is discarded, not committed", async () => {
  const w = world();
  await w.engine._backgroundCompactPass({ session: w.session, options: {} }, w.session);
  const job = w.engine.backgroundJobs.get(w.session.id);
  const queued = job.next();
  assert.notEqual(queued, undefined);
  // The surface moved under the queued body: its span is gone.
  w.state.live = w.state.live.filter((seq) => seq < queued.start || seq > queued.end);
  await w.engine._backgroundCompactPass({ session: w.session, options: {} }, w.session);
  const discard = w.entries().find((entry) => entry.details?.stale === true);
  assert.notEqual(discard, undefined, "the discard is reported as stale, not as a failure");
  assert.equal(job.failures, 0, "and it does not count against the job");
});

test("a job that cannot shrink anything stops instead of spinning", async () => {
  // Every body is as long as its span: the guard rejects it, and two fruitless
  // attempts end the job — otherwise every idle tick would pay for a model call.
  const w = world({ kept: 10000 });
  await w.ticks(10);
  assert.equal(w.engine.backgroundJobs.has(w.session.id), false, "the job gave up");
  assert.ok(w.calls.compiled <= 3, "after at most a couple of attempts, got " + w.calls.compiled);
  const stalled = w.entries().find((entry) => entry.event === "compaction/background" && entry.details?.phase === "stalled");
  assert.notEqual(stalled, undefined, "and said so");
});

test("a route change throws away everything the old route paid for", async () => {
  const w = world();
  await w.engine._backgroundCompactPass({ session: w.session, options: {} }, w.session);
  assert.equal(w.engine.backgroundJobs.has(w.session.id), true);
  // Same session, different model: the queued body belongs to the old one.
  w.session.requestHeader = () => ({ config: { provider: "q", model: "n" }, tools: [] });
  await w.engine._backgroundCompactPass({ session: w.session, options: {} }, w.session);
  const job = w.engine.backgroundJobs.get(w.session.id);
  assert.equal(job === undefined || job.routeKey === "q/n", true, "the old job is gone or replaced");
  const note = w.entries().find((entry) => entry.event === "compaction/background" && entry.details?.phase === "start" && entry.message.includes("target"));
  assert.notEqual(note, undefined);
});

test("commits are paired: every background start has one terminal", async () => {
  const w = world();
  await w.ticks();
  const entries = w.entries();
  const starts = entries.filter((entry) => entry.event === "compaction/start");
  const terminals = entries.filter((entry) => ["compaction/finish", "compaction/partial", "compaction/error"].includes(entry.event));
  assert.ok(starts.length > 0, "the job committed something");
  assert.equal(terminals.length, starts.length, "one terminal per start: " + starts.length + " vs " + terminals.length);
  for (const start of starts) {
    assert.equal(start.details?.mode, "background", "and it is labelled as the background path");
  }
});

test("the foreground still compacts, spends a prepared body, and reaches the floor", async () => {
  // The job is an OPTIMISATION, not a replacement: a threshold crossing, an overflow and
  // a model switch still run the foreground path. What it must NOT do is pay a model
  // call for a span the job already paid for, and it must stop at the floor — the same
  // one the job was working to, not a fresh share.
  // 60 000 tokens against a 50 000 threshold, floor 15 000 away: 45 000 to fold, and a
  // leaf drops ~9 000, so this is several commits and never exactly one.
  const w = world({ nodes: 60 });
  const floor = w.engine.pendingFloors.get(w.session.id).floorTokens;
  // One generate tick: a body is queued that the foreground can spend.
  await w.engine._backgroundCompactPass({ session: w.session, options: {} }, w.session);
  const callsBefore = w.calls.compiled;
  const result = await w.engine.compactPressure({ session: w.session, options: {} }, w.session.requestHeader(), undefined, false);
  assert.notEqual(result, null, "the foreground sweep still compacts");
  assert.ok(w.calls.committed >= 1, "and it commits");
  assert.ok(w.state.total <= floor, "and it reaches the FLOOR, not a fresh share: " + w.state.total + " vs " + floor);
  // The prepared body was spent: the sweep did not pay for that span a second time.
  assert.ok((w.engine.backgroundTaken ?? 0) >= 1, "the queued body was consumed by the foreground");
  assert.ok(w.calls.compiled - callsBefore < w.calls.committed + 1, "no leaf was paid for twice");
  // Meeting the floor retires the background attempt: no stale job, no stale floor.
  assert.equal(w.engine.pendingFloors.size, 0, "the floor is settled once the sweep reaches it");
  assert.equal(w.engine.backgroundJobs.size, 0, "and the job with it");
});

test("an inbox wake during model metadata lookup prevents a late job start", async () => {
  const w = world();
  let resolveInfo;
  w.engine.ctx.llm.resolveModelInfo = () => new Promise((resolve) => { resolveInfo = resolve; });
  const agent = { session: w.session, inbox: { hasPending: false }, options: {} };
  const pass = w.engine._backgroundCompactPass(agent, w.session);
  await new Promise((resolve) => setImmediate(resolve));
  agent.inbox.hasPending = true;
  resolveInfo({ context: { contextWindow: 200000 }, defaultMaxTokens: 1000 });
  await pass;
  assert.equal(w.engine.backgroundJobs.has(w.session.id), false, "no work starts after the inbox wakes");
  assert.equal(w.engine.pendingFloors.has(w.session.id), true, "the owed floor remains for foreground handling");
});

test("a prepared body is rejected when same-seq source text changes", async () => {
  const w = world();
  await w.engine._backgroundCompactPass({ session: w.session, options: {} }, w.session);
  const job = w.engine.backgroundJobs.get(w.session.id);
  const entry = job.next();
  assert.notEqual(entry, undefined);
  const source = w.session.eventAt(entry.start).data.message.content[0];
  const original = source.text;
  source.text = original.replaceAll("x", "z");
  const agent = { session: w.session, options: {} };
  assert.equal(w.engine._takeBackgroundBody(agent, entry), undefined, "same seqs and token counts do not authorize old text");
  assert.equal(job.entries.size, 0, "the stale paid body is retired so it cannot block fresh preparation");
});

test("a request-route change invalidates a job even when the summary route stays fixed", async () => {
  const w = world({ nodes: 80 });
  w.engine.config = resolveConfig({ ...w.engine.config, summarizationProvider: "fixed", summarizationModel: "summary" });
  w.engine.pendingFloors.clear();
  await w.engine._backgroundCompactPass({ session: w.session, options: {} }, w.session);
  const oldJob = w.engine.backgroundJobs.get(w.session.id);
  assert.notEqual(oldJob, undefined);
  assert.equal(oldJob.routeKey, "fixed/summary");
  w.session.requestHeader = () => ({ config: { provider: "q", model: "n" }, tools: [] });
  await w.engine._backgroundCompactPass({ session: w.session, options: {} }, w.session);
  const nextJob = w.engine.backgroundJobs.get(w.session.id);
  assert.notEqual(nextJob, oldJob, "a job priced for another request context is retired");
  assert.equal(nextJob.requestRouteKey, "q/n");
  assert.equal(nextJob.routeKey, "fixed/summary");
});

test("a stale floor is repriced after compaction configuration changes", async () => {
  const w = world({ nodes: 190 });
  // First obtain the exact route/config identity through the engine itself, then
  // model a foreground partial carrying that stamped floor.
  w.engine.pendingFloors.clear();
  await w.engine._backgroundCompactPass({ session: w.session, options: {} }, w.session);
  const initial = w.engine.backgroundJobs.get(w.session.id);
  assert.notEqual(initial, undefined);
  const oldFloor = initial.floorTokens;
  const routeIdentity = JSON.stringify({ request: "p/m", summary: initial.routeKey });
  const oldStamp = initial.stamp;
  w.engine._settleBackground(w.session, "test handoff", { keepFloor: true });
  w.engine.pendingFloors.set(w.session.id, { floorTokens: oldFloor, routeIdentity, stamp: oldStamp, at: Date.now() });
  w.engine.declared = { ...w.engine.config, auto: true };
  w.engine._autoActive = true;
  w.engine._autoDisposer = () => {};
  const commitConfig = w.engine.applyConfig({ fullSweepTargetShare: 0.1 }, { dryRun: true });
  commitConfig();
  assert.equal(w.engine.config.auto, true, "the hot config update preserves enabled auto policy");
  assert.equal(w.engine.config.fullSweepTargetShare, 0.1, "the requested target-share patch was applied");
  assert.equal(w.engine.config.thresholdFullSweep, true, "the sweep gate remains enabled");
  await w.engine._backgroundCompactPass({ session: w.session, options: {} }, w.session);
  const job = w.engine.backgroundJobs.get(w.session.id);
  assert.notEqual(job, undefined, "the still-over-threshold session gets a current-config job");
  assert.notEqual(job.floorTokens, oldFloor, "the old absolute target is not revived after config identity changed");
  const owed = w.engine.pendingFloors.get(w.session.id);
  assert.equal(owed.stamp, w.engine.backgroundStamp(), "the replacement handoff is stamped with the current config");
});

test("turning automatic compaction off drops outstanding background work", async () => {
  const w = world();
  await w.engine._backgroundCompactPass({ session: w.session, options: {} }, w.session);
  assert.equal(w.engine.backgroundJobs.size, 1);
  // The fields the constructor sets; this test builds the engine without one.
  w.engine._autoActive = true;
  w.engine._autoDisposer = () => {};
  w.engine.config = { ...w.engine.config, auto: false };
  w.engine._syncAuto();
  assert.equal(w.engine.backgroundJobs.size, 0, "a job is automatic compaction by another name");
  assert.equal(w.engine.pendingFloors.size, 0, "the disabled automatic policy drops the old continuation target");
});
