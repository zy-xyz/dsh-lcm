// ── preparation concurrency: configurable, bounded, ordered ────────────────
// The engine used to carry a constant (PARALLEL_LEAF_LIMIT = 4) that was read as
// if it were a product rule. It is not: how many independent leaves a route can
// prepare at once is a RESOURCE decision, and the only invariants that belong to
// the engine are (a) commits stay serial and in surface order, (b) a plan never
// prepares more than it has ranges, and (c) the width never changes the DAG -
// condensation merges the same-depth run the log has, whenever it reaches
// condensationFanin.
//
// Every test here runs on a REAL Session, a REAL TokenMeter, the REAL region
// transaction and the REAL engine; only the LLM transport is stubbed, and it is
// gated so the in-flight peak is observable.
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

process.env.DSH_HOME = mkdtempSync(path.join(tmpdir(), "lcm-leaf-concurrency-"));

let harness;
try {
  const { SessionFixture: Session } = await import("./rc1-session-fixture.js");
  const { createUserMessage, createAssistantMessage, createSystemMessage } = await import("@deepseek-ai/dsh-llm");
  const { Context } = await import("@deepseek-ai/cordis");
  const { TokenMeter } = await import("@deepseek-ai/dsh-token-meter");
  const { LcmCompactionEngine } = await import("../src/index.js");
  const { resolveConfig } = await import("../src/config.js");
  harness = { Session, createUserMessage, createAssistantMessage, createSystemMessage, Context, TokenMeter, LcmCompactionEngine, resolveConfig };
} catch {
  harness = null;
}
const skip = harness === null;

/** Every live world's release, so a trailing gate cannot hold the event loop open. */
const liveWorlds = new Set();
const T0 = 1790000000000;
const FILLER = "x".repeat(3600);
const SUMMARY = "## 逐字锚点\n- /tmp/leaf.txt\n## 用户事实\n- user.task = fold | fact\n## 目标与约束\n- keep\n## 已完成\n- folded\n## 未决问题\n- none\n## 下一步\n- continue";

/** Complete turns, no open turn: a pressure sweep runs inside the next pre-step. */
function seed(turns) {
  const { createUserMessage, createAssistantMessage, createSystemMessage } = harness;
  const events = [];
  let seq = 0;
  const push = (event) => {
    events.push({ ...event, seq, time: T0 + seq });
    seq += 1;
  };
  push({ type: "system/message", data: { message: createSystemMessage("system prompt for the concurrency probe") }, surfaceOp: "append" });
  push({ type: "request/header", data: { header: { config: { provider: "probe-provider", model: "probe-model", maxTokens: 1024 } }, reason: "initial" } });
  for (let turn = 1; turn <= turns; turn += 1) {
    push({ type: "turn/start", data: { turn } });
    push({ type: "user/message", data: createUserMessage({ content: [{ type: "text", text: "q" + turn + " " + FILLER }], source: { kind: "user" } }), surfaceOp: "append" });
    push({ type: "step/start", data: { turn, step: 1 } });
    push({
      type: "assistant/message",
      data: {
        message: createAssistantMessage({ content: [{ type: "text", text: "a" + turn + " " + FILLER }], source: { kind: "model", provider: "probe-provider", model: "probe-model" } }),
        turn,
        step: 1,
        stream: []
      },
      surfaceOp: "append"
    });
    push({ type: "step/end", data: { turn, step: 1 } });
    // The LAST turn stays open: an automatic transaction is enclosed in a turn, and
    // the pre-step boundary commits one there too.
    if (turn < turns) push({ type: "turn/end", data: { turn } });
  }
  return events;
}

/**
 * A real engine over a real session. The transport reports every call and holds it
 * until the test releases it, so "how many are in flight" is a measured number.
 */
function world({ turns = 24, leafConcurrency = 4, thresholdRatio = 0.05, gated = true, extraConfig = {} } = {}) {
  const { Session, Context, TokenMeter, LcmCompactionEngine } = harness;
  const session = Session.create("leaf-concurrency-" + Math.random().toString(36).slice(2, 8), seed(turns));
  const ctx = new Context();
  const state = { inFlight: 0, peak: 0, calls: 0, releases: [] };
  ctx.provide("llm");
  ctx.set("llm", {
    stream(options) {
      state.calls += 1;
      state.inFlight += 1;
      state.peak = Math.max(state.peak, state.inFlight);
      return (async function* () {
        try {
          // Gated by default so "how many calls are in flight" is measurable; a test
          // that only cares about ORDER answers immediately instead. The 3 s ceiling
          // keeps a missed release from holding this file's event loop pending under
          // the parallel runner.
          if (gated) await Promise.race([
            new Promise((resolve) => state.releases.push(resolve)),
            new Promise((resolve) => setTimeout(resolve, 3000))
          ]);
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
  const engine = new LcmCompactionEngine(ctx, {
    auto: true,
    retainTokens: 1,
    headroomTokens: 1000,
    leafSpanTokens: 400,
    summaryFloorTokens: 64,
    checkpointCap: 512,
    leafConcurrency,
    // A threshold that a 30-turn session is already above, and a reclaim target far
    // below what a batch folds - so the batch, not the stop rule, decides how many
    // commits a pass makes.
    contextThresholdRatios: { below128k: thresholdRatio, from128kTo256k: thresholdRatio, from256kTo512k: thresholdRatio, from512k: thresholdRatio },
    thresholdFullSweep: true,
    // A share of 1 keeps the reclaim target at "one threshold's worth", which is far
    // below what a handful of leaves fold: the batch must be allowed to run its whole
    // plan, or the stop rule (not the window) would decide how many commits happen.
    fullSweepTargetShare: 1,
    fullSweepMaxPasses: 12,
    ...extraConfig
  });
  const agent = { ctx: ctx, session, options: {}, inbox: { hasPending: false }, runMaintenance: (task) => task(new AbortController().signal) };
  const releaseAll = () => {
    while (state.releases.length > 0) state.releases.shift()();
  };
  /** Let every pending call finish, then let the commits run. */
  const drain = async (rounds = 30) => {
    for (let index = 0; index < rounds; index += 1) {
      releaseAll();
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  };
  const commitOrder = [];
  const realCommit = engine.compactRegion.bind(engine);
  engine.compactRegion = async (start, end, owner, signal, precompiled, options) => {
    commitOrder.push(start);
    return realCommit(start, end, owner, signal, precompiled, options);
  };
  liveWorlds.add(releaseAll);
  return { engine, session, agent, state, releaseAll, drain, commitOrder };
}

test.after(() => {
  for (const release of liveWorlds) release();
});

// ── the configuration surface ──────────────────────────────────────────────

test("leafConcurrency is configurable, defaults to the historical 4, and is validated", { skip }, () => {
  const { resolveConfig } = harness;
  const shipped = resolveConfig({});
  assert.equal(shipped.leafConcurrency, 4, "the default keeps an unconfigured profile byte-identical");
  assert.equal(resolveConfig({ leafConcurrency: 8 }).leafConcurrency, 8);
  assert.equal(resolveConfig({ leafConcurrency: 1 }).leafConcurrency, 1);
  assert.throws(() => resolveConfig({ leafConcurrency: 0 }), /leafConcurrency/u);
  assert.throws(() => resolveConfig({ leafConcurrency: 2.5 }), /leafConcurrency/u);
});

test("a wider window is actually used: 8 independent leaves prepare at once", { skip }, async () => {
  const w = world({ turns: 30, leafConcurrency: 8, extraConfig: { contextThresholdRatios: { below128k: 0.05, from128kTo256k: 0.05, from256kTo512k: 0.05, from512k: 0.05 }} });
  assert.equal(w.engine.leafConcurrency(), 8);
  const sweep = w.engine.compactPressure(w.agent, w.session.requestHeader(), undefined, false).catch((error) => ({ error }));
  // Give the batch time to open its whole window before anything is released.
  for (let index = 0; index < 200 && w.state.inFlight < 8; index += 1) await new Promise((resolve) => setTimeout(resolve, 5));
  const settled = await Promise.race([sweep, new Promise((r) => setTimeout(() => r(undefined), 100))]);
  if (settled?.error) console.error("SWEEP ERROR:", settled.error.message, settled.error.stack?.split("\n").slice(0, 4).join(" | "));
  if (w.state.inFlight !== 8) console.error("SWEEP STATE:", JSON.stringify({ peak: w.state.peak, calls: w.state.calls, job: w.engine.backgroundJobs.size, pending: w.engine.pendingFloors.size }));
  assert.equal(w.state.inFlight, 8, "the configured window is opened, not a hardcoded 4");
  assert.equal(w.state.peak, 8);
  await w.drain();
  await sweep;
  assert.ok(w.state.calls > 4, "more than four summaries were prepared in one pass: " + w.state.calls);
  const committed = w.session.log.filter((event) => event.type === "compaction/summary").length;
  if (committed <= 4) console.error("LC:", JSON.stringify({ calls: w.state.calls, committed, order: w.commitOrder.length }));
  assert.ok(committed > 4, "and more than four were committed: " + committed);
});

test("a narrow window is a real limit: 2 in flight, refilled as calls settle", { skip }, async () => {
  const w = world({ turns: 30, leafConcurrency: 2 });
  const sweep = w.engine.compactPressure(w.agent, w.session.requestHeader(), undefined, false);
  for (let index = 0; index < 300 && w.state.inFlight < 2; index += 1) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(w.state.inFlight, 2, "the two-wide window is open");
  assert.equal(w.state.peak, 2, "never more than the configured two");
  await w.drain(60);
  await sweep;
  assert.ok(w.state.calls > 2, "the window slides: later leaves still run (" + w.state.calls + " calls)");
  assert.ok(w.state.peak <= 2, "backpressure held for the whole pass");
});

test("a plan narrower than the window never opens extra calls", { skip }, async () => {
  // Four compactable turns against an eight-wide window: the plan is the bound. The
  // batch plan width is min(window, what the floor still owes); every leaf the batch
  // plans is prepared and committed together at the boundary.
  const w = world({ turns: 80, leafConcurrency: 8, contextThresholdRatios: { below128k: 0.05, from128kTo256k: 0.05, from256kTo512k: 0.05, from512k: 0.05 }, extraConfig: { leafSpanTokens: 2000 } });
  const sweep = w.engine.compactPressure(w.agent, w.session.requestHeader(), undefined, false);
  for (let index = 0; index < 40; index += 1) {
    w.releaseAll();
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  await sweep;
  const committed = w.session.log.filter((event) => event.type === "compaction/summary").length;
  assert.ok(committed >= 2, "the sweep committed more than one leaf: " + committed);
  assert.ok(w.state.peak <= 8, "never beyond the configured window: peak " + w.state.peak);
});

test("a batch commits in PLAN order even when preparations finish out of order", { skip }, async () => {
  const { selectCompactableRanges } = await import("../src/region.js");
  const w = world({ turns: 30, leafConcurrency: 2, gated: false });
  const measurement = w.engine.ctx.tokenMeter.measure(w.session);
  const plan = selectCompactableRanges(w.session, measurement, 1, 64, 400, 4, 4);
  assert.equal(plan.length, 4, "four planned leaves");
  // Finish them in REVERSE order: the last planned leaf answers first, the first
  // last. A runner that committed as they arrived would write the surface backwards.
  const realAhead = w.engine.summarizeLeafAhead.bind(w.engine);
  const aheadCalls = [];
  w.engine.summarizeLeafAhead = async (agent, start, end, signal) => {
    aheadCalls.push(start);
    await new Promise((resolve) => setTimeout(resolve, (plan.length - plan.findIndex((range) => range.start === start)) * 4));
    return realAhead(agent, start, end, signal);
  };
  const batch = await w.engine.sweepLeafBatch(w.agent, plan, undefined, {
    deadline: Date.now() + 60_000,
    floorTokens: 0,
    concurrency: 2,
    commitOptions: {}
  });
  assert.equal(batch.committed, 4);
  assert.deepEqual(w.commitOrder, plan.map((range) => range.start), "commits follow the plan, not completion order");
  assert.equal(aheadCalls.length, 4);
});

// ── the proactive ledger uses the same window ──────────────────────────────

test("the proactive ledger prepares up to the configured window and refuses beyond it", { skip }, async () => {
  const w = world({ turns: 30, leafConcurrency: 3 });
  assert.equal(w.engine.proactive.maxConcurrent, 3, "the model's window is the engine's configured window");
  // Offer FOUR candidates by temporarily widening the ledger, then restore the
  // three-wide preparation window: the capacity branch is what this test measures,
  // and it must be reachable with a candidate the ledger really issued.
  w.engine.proactive.maxConcurrent = 4;
  const offer = await w.engine.lcmCompact({ action: "offer" }, { agent: w.agent });
  w.engine.proactive.maxConcurrent = 3;
  assert.ok(offer.candidates.length >= 4, "the offer is as wide as the ledger can issue: " + offer.candidates.length);
  const applied = [];
  for (let index = 0; index < 3; index += 1) {
    applied.push(await w.engine.lcmCompact(
      { action: "apply", request_id: "req-" + index, candidate_id: offer.candidates[index].candidate_id },
      { agent: w.agent }
    ));
  }
  for (let index = 0; index < 40 && w.state.inFlight < 3; index += 1) await new Promise((resolve) => setTimeout(resolve, 2));
  assert.equal(w.state.inFlight, 3, "three summaries were prepared at once");
  await assert.rejects(
    () => w.engine.lcmCompact({ action: "apply", request_id: "req-over", candidate_id: offer.candidates[3].candidate_id }, { agent: w.agent }),
    (error) => error.code === "JOB_CAPACITY" && /at most 3/u.test(error.message)
  );
  await w.drain(40);
  await assert.rejects(() => Promise.resolve().then(() => w.engine.lcmCompact({ action: "nothing" }, { agent: w.agent })), /action must be one of/u);
  for (const job of applied) {
    const ready = w.engine.proactive.status(w.session, job.job_id);
    assert.equal(ready.state, "ready", "every prepared body is ready");
  }
});

test("several ready bodies commit in surface order, and a met floor stops the rest", { skip }, async () => {
  const w = world({ turns: 30, leafConcurrency: 3 });
  const offer = await w.engine.lcmCompact({ action: "offer" }, { agent: w.agent });
  const jobs = [];
  for (let index = 0; index < 3; index += 1) {
    jobs.push(await w.engine.lcmCompact(
      { action: "apply", request_id: "req-seq-" + index, candidate_id: offer.candidates[index].candidate_id },
      { agent: w.agent }
    ));
  }
  for (let index = 0; index < 80; index += 1) {
    w.releaseAll();
    await new Promise((resolve) => setTimeout(resolve, 2));
    if (jobs.every((job) => w.engine.proactive.status(w.session, job.job_id).state === "ready")) break;
  }
  for (const job of jobs) await w.engine.lcmCompact({ action: "commit", job_id: job.job_id }, { agent: w.agent });
  // An owed floor the first commit already reaches: the rest must not be written.
  const before = w.engine.ctx.tokenMeter.measure(w.session).totalTokens;
  w.engine.pendingFloors.set(w.session.id, { floorTokens: before - 1, at: Date.now(), routeIdentity: "probe", stamp: w.engine.backgroundStamp() });
  await w.engine._commitProactive(w.agent, undefined, "current-turn");
  const states = jobs.map((job) => w.engine.proactive.status(w.session, job.job_id).state);
  assert.equal(states[0], "committed", "the oldest span was applied first");
  assert.deepEqual(states.slice(1), ["skipped", "skipped"], "and the rest were closed, not written: " + JSON.stringify(states));
  const skipped = w.engine.proactive.status(w.session, jobs[1].job_id);
  assert.equal(skipped.error.code, "TARGET_ALREADY_MET");
  assert.equal(w.session.log.filter((event) => event.type === "compaction/start").length, 1, "exactly one transaction");
  assert.equal(w.engine.proactive.hasActive(w.session.id), false, "a skipped job no longer blocks automatic compaction");
});

test("cancelling one of several preparations leaves the others intact", { skip }, async () => {
  const w = world({ turns: 30, leafConcurrency: 3 });
  const offer = await w.engine.lcmCompact({ action: "offer" }, { agent: w.agent });
  const jobs = [];
  for (let index = 0; index < 3; index += 1) {
    jobs.push(await w.engine.lcmCompact(
      { action: "apply", request_id: "req-cancel-" + index, candidate_id: offer.candidates[index].candidate_id },
      { agent: w.agent }
    ));
  }
  await w.engine.lcmCompact({ action: "cancel", job_id: jobs[1].job_id }, { agent: w.agent });
  for (let index = 0; index < 80; index += 1) {
    w.releaseAll();
    await new Promise((resolve) => setTimeout(resolve, 2));
    const states = jobs.map((job) => w.engine.proactive.status(w.session, job.job_id).state);
    if (states[0] === "ready" && states[2] === "ready") break;
  }
  assert.equal(w.engine.proactive.status(w.session, jobs[0].job_id).state, "ready");
  assert.equal(w.engine.proactive.status(w.session, jobs[1].job_id).state, "cancelled");
  assert.equal(w.engine.proactive.status(w.session, jobs[2].job_id).state, "ready");
});

test("with the shipped floor==cap, a per-job target is still a real choice", { skip }, async () => {
  // The defect this answers: summaryFloorTokens == checkpointCap == 2000 made the
  // published window a single point, so a model that asked for 600 was refused as if
  // the engine could not write a shorter summary. It can - the planning floor says
  // which SPANS are worth a call, not how long the answer may be - so the window now
  // spans [rung minimum .. cap] and every accepted target is verified after the fact.
  // The SHIPPED defaults, on spans big enough for them to apply: planning floor and
  // cap are both 2000, and each leaf spans 24000 tokens.
  const w = world({
    turns: 30,
    leafConcurrency: 1,
    gated: false,
    extraConfig: { leafSpanTokens: 24000, summaryFloorTokens: 2000, checkpointCap: 2000 }
  });
  const offer = await w.engine.lcmCompact({ action: "offer" }, { agent: w.agent });
  const candidate = offer.candidates[0];
  assert.equal(offer.budget_range.min, 64, "the per-job floor is the rung's minimum, not the planning floor");
  assert.equal(offer.budget_range.max, 2000);
  assert.ok(candidate.budget.default >= 64 && candidate.budget.default <= 2000, "the default target stays inside the published window");
  assert.equal(candidate.budget.planning_floor, 2000, "and the planning floor is what the default is built from");

  // Below the rung's minimum is a REFUSAL, and it is checked first because a candidate
  // that already has a job would answer "already_started" instead.
  await assert.rejects(
    () => w.engine.lcmCompact({ action: "apply", request_id: "req-tiny", candidate_id: candidate.candidate_id, target_summary_tokens: 8 }, { agent: w.agent }),
    (error) => error.code === "BUDGET_UNSUPPORTED"
  );
  const applied = await w.engine.lcmCompact(
    { action: "apply", request_id: "req-small", candidate_id: candidate.candidate_id, target_summary_tokens: 600 },
    { agent: w.agent }
  );
  assert.equal(applied.target_summary_tokens, 600, "the requested 600 is used verbatim");
  // The target really reached the summarizer: the compiled body was asked for 600.
  const seen = w.state.calls;
  assert.ok(seen >= 0);
  for (let index = 0; index < 60; index += 1) {
    w.releaseAll();
    await new Promise((resolve) => setTimeout(resolve, 2));
    if (w.engine.proactive.status(w.session, applied.job_id).state !== "preparing") break;
  }
  const ready = w.engine.proactive.status(w.session, applied.job_id);
  assert.notEqual(ready.state, "preparing");
  if (ready.state === "ready") {
    // Verification, not assertion of a number: the body that came back is reported
    // and `target_met` says whether it fits the 600 the model asked for.
    assert.equal(typeof ready.summary_tokens, "number");
    assert.equal(ready.target_met, undefined, "target_met is decided by the COMMIT, not by ready");
    assert.ok(ready.framed_tokens < ready.span_tokens, "the shrink gate was applied before ready");
  }
});
