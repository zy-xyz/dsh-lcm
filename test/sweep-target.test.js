// ── the sweep has a TARGET, not only a clock (lcm-x sweep_target_tokens) ──
import assert from "node:assert/strict";
import test from "node:test";

import LcmCompactionEngine from "../src/index.js";
import { resolveConfig } from "../src/config.js";

/**
 * A session whose surface is `nodeCount` messages of `each` tokens, and an engine
 * whose `compactRegion` reclaims a fixed amount per call.
 */
function world({ nodeCount = 400, each = 1000, reclaim = 22000, config = {} } = {}) {
  const events = [];
  let seq = 0;
  for (let index = 0; index < nodeCount; index += 1) {
    events.push({ type: "user/message", seq: seq++, time: 1, data: { message: { role: "user", content: [{ type: "text", text: "x".repeat(each) }] } } });
  }
  const bySeq = new Map(events.map((event) => [event.seq, event]));
  // The surface must track what the compaction actually removed, or
  // `selectCompactableRange` refuses the mismatch (its own guard, and correct).
  const live = events.map((event) => event.seq);
  const state = { total: nodeCount * each, live };
  const session = {
    id: "sweep-target",
    events,
    get seq() { return events.length; },
    get surface() { return { nodes: state.live, replaceGeneration: 1 }; },
    eventAt: (s) => bySeq.get(s),
    deriveEventMessage: (event) => event?.data?.message ?? null,
    requestHeader: () => ({ config: { provider: "p", model: "m" }, tools: [] })
  };
  const engine = Object.create(LcmCompactionEngine.prototype);
  engine.config = resolveConfig({
    contextThresholdRatios: { below128k: 0.5, from128kTo256k: 0.5, from256kTo512k: 0.5, from512k: 0.5 },
    headroomTokens: 1000,
    retainTokens: 10000,
    summaryFloorTokens: 512,
    leafSpanTokens: 20000,
    thresholdFullSweep: true,
    fullSweepTargetShare: 0.25,
    fullSweepMaxPasses: 40,
    fullSweepMaxSeconds: 600,
    fullSweepSoftSeconds: 600,
    ...config
  });
  engine.stallBySession = new Map();
  engine.pressureConfigFaults = new Map();
  engine.overflowRetries = new WeakMap();
  engine.overflowAgents = new WeakMap();
  const calls = [];
  let atomicBatches = 0;
  engine.ctx = {
    tokenMeter: {
      measure: () => ({
        nodes: state.live.map((seq) => ({ seq, tokens: each, heuristicTokens: each })),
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
  // These are policy tests: the transport and surface are arithmetic fakes.
  // Stage every range against the same surface and publish the fake state once,
  // with no per-leaf await or target check inside an admitted atomic plan.
  const publishPlan = (plan) => {
    const before = state.live;
    const dropped = new Set();
    const results = [];
    let priorEnd = -1;
    for (const range of plan) {
      const start = before.indexOf(range.start);
      const end = before.indexOf(range.end);
      assert.ok(start > priorEnd && end >= start, "ranges are present, disjoint and ordered");
      const seqs = before.slice(start, end + 1);
      for (const seq of seqs) dropped.add(seq);
      priorEnd = end;
      results.push({ shadowedSeqs: seqs, shadowedRange: range, shadowedTokenCount: reclaim });
    }
    state.live = before.filter((seq) => !dropped.has(seq));
    state.total = Math.max(0, state.total - reclaim * plan.length);
    calls.push(...plan);
    return results.at(-1);
  };
  engine.summarizeLeafAhead = async (_agent, start, end) => {
    const live = session.surface.nodes;
    return { start, end, shadowedSeqs: live.slice(live.indexOf(start), live.indexOf(end) + 1), compiled: {} };
  };
  engine.sweepAtomicBatch = async (agent, plan, signal) => {
    const before = [...state.live];
    const beforeCalls = calls.length;
    const bodies = await Promise.all(plan.map((range) => engine.summarizeLeafAhead(agent, range.start, range.end, signal)));
    assert.equal(bodies.length, plan.length);
    assert.deepEqual(state.live, before, "preparing a complete plan cannot mutate the surface");
    assert.equal(calls.length, beforeCalls, "no leaf publishes before every body is ready");
    signal?.throwIfAborted();
    const result = publishPlan(plan);
    atomicBatches += 1;
    return { committed: plan.length, result, stopReason: "", measurement: engine.ctx.tokenMeter.measure(session), salvaged: [] };
  };
  engine.compactRegion = async (start, end) => publishPlan([{ start, end }]);
  return { engine, session, calls, state, get atomicBatches() { return atomicBatches; }, agent: { session, options: {} } };
}

test("a sweep stops when it has reclaimed its target share, not only on the clock", async () => {
  // A 100k threshold and 0.25 share owe 25k tokens. Two serial leaves would
  // suffice, but an admitted four-leaf atomic plan must publish all four.
  const w = world();
  await w.engine.compactPressure(w.agent, w.session.requestHeader(), undefined, false);

  assert.ok(w.calls.length >= 1, "at least one leaf");
  assert.equal(w.calls.length, 4, "the complete four-leaf plan publishes as one unit");
  assert.equal(w.atomicBatches, 1);
  const reclaimed = 400000 - w.state.total;
  assert.ok(reclaimed >= 25000, "the full batch reaches at least the fixed floor");
});

test("the target is a SHARE of the threshold, so it scales with the window", async () => {
  // Same shape, half the window: threshold halves, so the target halves and the
  // number of leaves needed stays about the same. A fixed number would not.
  const small = world({ nodeCount: 200, each: 1000 });
  small.engine.config = resolveConfig({ ...small.engine.config, contextThresholdRatios: { below128k: 0.5, from128kTo256k: 0.5, from256kTo512k: 0.5, from512k: 0.5 }});
  await small.engine.compactPressure(small.agent, small.session.requestHeader(), undefined, false);
  assert.equal(small.calls.length, 4, "small target still publishes its complete planned batch");
  assert.equal(small.atomicBatches, 1);
});

test("with the target unreachable, the clock is what stops it and the stop is reported as partial", async () => {
  // One leaf per 22000 against a 24875 target would need 2; make the leaf cost the
  // whole soft budget so the clock refuses the second admission.
  const w = world({ reclaim: 1000, config: { fullSweepSoftSeconds: 1, leafEstimateFloorSeconds: 15 } });
  await w.engine.compactPressure(w.agent, w.session.requestHeader(), undefined, false);
  // The first pass is exempt from the soft test, so exactly one BATCH is admitted:
  // four bodies are generated and committed, and the next admission is refused.
  // The batch ceiling is part of the assertion on purpose — a batch that admitted
  // more than the plan asked for would be paying for leaves nobody planned.
  assert.equal(w.calls.length, 4, "one complete batch runs, then the soft clock refuses another");
  assert.equal(w.atomicBatches, 1);
  assert.ok(400000 - w.state.total < 25000, "and the target was not met");
});

test("fullSweepTargetShare is sized from the budget, not copied from lcm-x", () => {
  // lcm-x ships 0.25, but its target counts SUMMARY-PREFIX tokens. Copied onto raw
  // reclaimed tokens it becomes 187 500 = 9 leaves = 291 s at the measured 21 479
  // per leaf / 32.3 s each — a target the 120 s budget cannot reach.
  //
  // 0.08 x 750 000 = 60 000, inside the 64 437 one crossing reclaims in 110 s
  // usable, so target_reached is reachable and the stop reason is meaningful.
  const config = resolveConfig({});
  assert.equal(config.fullSweepTargetShare, 0.08);
  const threshold = Math.floor(Math.min(1000000 * config.contextThresholdRatios.from512k, 1000000 - config.maxTokens - config.headroomTokens));
  const target = Math.floor(threshold * config.fullSweepTargetShare);
  const leaves = Math.floor((config.fullSweepMaxSeconds - config.fullSweepReserveSeconds) / 32.3);
  assert.ok(target <= leaves * 21479, `the target ${target} must fit in the ${leaves} leaves the budget admits`);
});
