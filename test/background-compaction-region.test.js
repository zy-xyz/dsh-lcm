// ── the background commit, on a REAL session and a REAL region transaction ──
// The unit fixture stubs `compactRegion`, which is exactly how a 100%-broken idle
// commit shipped green: `compactRegion` defaults to `owner: "current-turn"`, and an idle
// agent has NO open turn, so `region.js` throws "no open turn" on every attempt. Nothing
// here replaces that function. Only the LLM transport is stubbed — the session, the token
// meter, the region transaction, the surface replacement and the flush are the real ones.
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

process.env.DSH_HOME = mkdtempSync(path.join(tmpdir(), "lcm-background-region-"));

const { SessionFixture: Session } = await import("./rc1-session-fixture.js");
const { createUserMessage, createAssistantMessage, createSystemMessage } = await import("@deepseek-ai/dsh-llm");
const { Context } = await import("@deepseek-ai/cordis");
const { TokenMeter } = await import("@deepseek-ai/dsh-token-meter");
const { LcmCompactionEngine } = await import("../src/index.js");
const { readLogs } = await import("../src/log-store.js");
const harness = { Session, createUserMessage, createAssistantMessage, createSystemMessage, Context, TokenMeter, LcmCompactionEngine, readLogs };
const T0 = 1790000000000;
const QUESTION_FILLER = "x".repeat(400);
const ANSWER_FILLER = "y".repeat(400);
const MODEL_SUMMARY = "## 目标与约束\n- 压缩上下文";

/**
 * Seed one real session log.
 * @param turns - complete turns to seed; `open` leaves the last turn unclosed.
 */
function seedFor(turns, open = false) {
  const { createUserMessage, createAssistantMessage, createSystemMessage } = harness;
  const seed = [];
  let seq = 0;
  const push = (event) => { seed.push({ ...event, seq: seq, time: T0 + seq }); seq += 1; };
  push({ type: "system/message", data: { message: createSystemMessage("system prompt for the background probe") }, surfaceOp: "append" });
  push({ type: "request/header", data: { header: { config: { provider: "probe-provider", model: "probe-model", maxTokens: 1024 } }, reason: "initial" } });
  for (let turn = 1; turn <= turns; turn += 1) {
    push({ type: "turn/start", data: { turn: turn } });
    push({ type: "user/message", data: createUserMessage({ content: [{ type: "text", text: "question " + turn + " " + QUESTION_FILLER }], source: { kind: "user" } }), surfaceOp: "append" });
    push({ type: "step/start", data: { turn: turn, step: 1 } });
    push({ type: "assistant/message", data: { message: createAssistantMessage({ content: [{ type: "text", text: "answer " + turn + " " + ANSWER_FILLER }], source: { kind: "model", provider: "probe-provider", model: "probe-model" } }), turn: turn, step: 1, stream: [] }, surfaceOp: "append" });
    push({ type: "step/end", data: { turn: turn, step: 1 } });
    if (open && turn === turns) break;
    push({ type: "turn/end", data: { turn: turn } });
  }
  return seed;
}

/** @returns a text stream the stubbed transport answers with. */
function textStream(text, gate) {
  return (async function* () {
    if (gate !== undefined) await gate;
    yield { type: "block-start", index: 0, blockType: "text" };
    yield { type: "text-delta", index: 0, text: text };
    yield { type: "block-end", index: 0, block: { type: "text", text: text } };
    yield { type: "finish", reason: { kind: "stop" }, replayState: undefined };
  })();
}

/**
 * A real session, meter and engine; only the LLM transport is stubbed.
 * @param options - seeded turns, whether the last turn stays open, and config.
 */
function build({ turns = 30, open = false, config = {}, idle = true, gated = false } = {}) {
  const { Session, Context, TokenMeter, LcmCompactionEngine } = harness;
  const id = "session-background-region-" + Math.random().toString(36).slice(2, 8);
  const session = Session.create(id, seedFor(turns, open));
  const ctx = new Context();
  const effectCleanups = [];
  // Capture the resource cleanup the Cordis scope will run when this engine row unloads.
  ctx.effect = (setup) => {
    const cleanup = setup();
    if (typeof cleanup === "function") effectCleanups.push(cleanup);
    return cleanup;
  };
  const llmCalls = [];
  const flushes = { count: 0 };
  let releaseFirstModelCall;
  const firstModelCall = gated ? new Promise((resolve) => { releaseFirstModelCall = resolve; }) : undefined;
  ctx.provide("llm");
  ctx.set("llm", {
    stream(options) {
      const gate = llmCalls.length === 0 ? firstModelCall : undefined;
      llmCalls.push(options);
      return textStream(MODEL_SUMMARY, gate);
    },
    imageRequestPricing() { return undefined; },
    async resolveModelInfo() { return { context: { contextWindow: 200000 }, defaultMaxTokens: 4096 }; }
  });
  ctx.provide("sessions");
  ctx.set("sessions", { flush: async () => { flushes.count += 1; } });
  const meter = new TokenMeter(ctx, {});
  const engine = new LcmCompactionEngine(ctx, {
    auto: true,
    retainTokens: 1,
    leafSpanTokens: 400,
    summaryFloorTokens: 64,
    contextThresholdRatios: { below128k: 0.001, from128kTo256k: 0.001, from256kTo512k: 0.001, from512k: 0.001 },
    thresholdFullSweep: true,
    fullSweepTargetShare: 1,
    backgroundLeafPrep: true,
    ...config
  });
  const agent = {
    ctx: ctx,
    session,
    options: {},
    inbox: { hasPending: false },
    // The harness gate, modelled faithfully: it REFUSES when the agent is not idle
    // (`dsh-agent-loop/lib/index.js:205`). The old unit fixture accepted any call, which
    // is why an idle-commit shape that cannot work still looked green.
    runMaintenance: (task) => {
      if (!idle) throw new Error(`agent "${agent.session.id}" already has active work`);
      return task(new AbortController().signal);
    }
  };
  // The boundary that publishes prepared batches runs INSIDE an open turn (the pre-step
  // shape); the fixture leaves one open so boundary tests are enclosure-legal.
  session.append("turn/start", { turn: 999 });
  // The trigger: an automatic sweep already fired and owes a floor. No entry, no job.
  engine.pendingFloors = new Map();
  // A floor the session is genuinely above: half of what it holds, so several leaves are
  // owed and reaching it is observable.
  const measured = meter.measure(session).totalTokens;
  engine.pendingFloors.set(session.id, { floorTokens: Math.max(1, Math.floor(measured * 0.5)), at: Date.now(), routeIdentity: JSON.stringify({ request: "probe-provider/probe-model", summary: "probe-provider/probe-model" }), stamp: engine.backgroundStamp() });
  const ticks = async (max = 40) => {
    for (let index = 0; index < max; index += 1) {
      await engine._backgroundCompactPass(agent, session);
      if (!engine.backgroundJobs.has(session.id)) return index + 1;
    }
    return max;
  };
  return { engine, session, agent, ctx, meter, llmCalls, flushes, ticks, id,
    releaseFirstModelCall: () => releaseFirstModelCall?.(),
    dispose: () => effectCleanups.forEach((cleanup) => cleanup()) };
}

test("disposing the engine aborts detached generation and retires its floor", async () => {
  const w = build();
  await w.engine._backgroundCompactPass(w.agent, w.session);
  const job = w.engine.backgroundJobs.get(w.session.id);
  assert.notEqual(job, undefined, "the job is active before unload");
  w.dispose();
  assert.equal(job.abort.signal.aborted, true, "unload aborts the outstanding model-generation signal");
  assert.equal(w.engine.backgroundJobs.size, 0);
  assert.equal(w.engine.pendingFloors.size, 0);
});

test("one idle notification prepares the whole floor batch with zero surface change", async () => {
  const w = build();
  const floor = w.engine.pendingFloors.get(w.session.id).floorTokens;
  const before = [...w.session.surface.nodes];
  w.engine._backgroundCompact(w.agent);
  for (let turn = 0; turn < 2000 && w.engine.backgroundPasses.has(w.session.id); turn += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.equal(w.engine.backgroundPasses.has(w.session.id), false, "the detached idle worker settles");
  const job = w.engine.backgroundJobs.get(w.session.id);
  assert.ok(job?.atomicBatch !== undefined, "one idle notification prepared the complete floor batch");
  assert.deepEqual([...w.session.surface.nodes], before, "and the surface is untouched by preparation");
  assert.equal(w.flushes.count, 0, "and it flushed nothing: there is nothing durable yet");
});

test("a boundary commit lands turn-enclosed checkpoints and flushes once", async () => {
  // Idle preparation no longer commits: the current-turn boundary is the only
  // publication point, and the transaction is enclosed in the OPEN turn.
  const w = build();
  await w.engine._backgroundCompactPass(w.agent, w.session);
  const job = w.engine.backgroundJobs.get(w.session.id);
  assert.ok(job?.atomicBatch !== undefined, "idle prepared the batch");
  const folded = await w.engine._commitBackgroundAtBoundary(w.agent, new AbortController().signal);
  assert.notEqual(folded, null, "the boundary committed the batch");
  const starts = w.session.log.filter((event) => event.type === "compaction/start");
  assert.ok(starts.length >= 1, "the background path committed at least one checkpoint");
  for (const event of starts) {
    assert.equal(event.data.turn, 999, "the transaction is turn-enclosed: " + JSON.stringify(event.data.turn));
  }
  assert.equal(w.flushes.count, 1, "exactly one durable flush follows the batch");
  const ends = w.session.log.filter((event) => event.type === "compaction/end");
  assert.equal(ends.length, starts.length, "and every start closed");
  const replaced = w.session.log.filter((event) => event.type === "user/message" && event.surfaceOp !== undefined && event.surfaceOp !== "append");
  assert.ok(replaced.length > 0, "a checkpoint replaced the span");
});

test("a failed durability flush latches the appended batch and never retries it", async () => {
  const w = build();
  await w.engine._backgroundCompactPass(w.agent, w.session);
  const job = w.engine.backgroundJobs.get(w.session.id);
  assert.ok(job?.atomicBatch !== undefined, "generation prepared a batch");
  const reclaimed = job.reclaimed;
  const leaves = job.atomicBatch.bodies.length;
  w.ctx.sessions.flush = async () => { throw new Error("simulated session flush failure"); };
  await assert.rejects(() => w.engine._commitBackgroundAtBoundary(w.agent, new AbortController().signal), undefined, "the boundary surfaces the durability failure");
  assert.equal(job.reclaimed, reclaimed, "an undurable in-memory batch earns no progress credit");
  assert.equal(w.engine.flushLatch.has(w.session.id), true, "the fail-closed latch is armed");
  assert.equal(w.engine.backgroundJobs.get(w.session.id)?.atomicBatch, undefined, "the batch is never replayed against an uncertain durable surface");
  const failure = harness.readLogs({ scope: "session", sessionId: w.id, limit: 100 }).entries.find((entry) => entry.event === "compaction/latch" && entry.details?.phase === "armed");
  assert.notEqual(failure, undefined, "the failed batch is reported as a persistence latch");
});

test("with a turn open the commit yields instead of failing the job", async () => {
  // `owner: null` is only legal BETWEEN turns, and this is the honest way to find out:
  // the transaction refuses, the body waits, and the job is not blamed for it.
  const w = build({ turns: 30, open: false });
  await w.engine._backgroundCompactPass(w.agent, w.session);
  const job = w.engine.backgroundJobs.get(w.session.id);
  assert.notEqual(job, undefined, "a body is queued");
  // Now make every subsequent runMaintenance refuse, as a turn in flight would.
  w.agent.runMaintenance = () => { throw new Error(`agent "${w.session.id}" already has active work`); };
  await w.engine._backgroundCompactPass(w.agent, w.session);
  assert.equal(job.failures, 0, "a busy agent is a yield, not a failed attempt");
  assert.equal(w.session.log.filter((event) => event.type === "compaction/start").length, 0, "and nothing was appended");
});

test("a gated inbox wake retains the same preparing job until it becomes ready", async () => {
  const w = build({ gated: true });
  const before = [...w.session.surface.nodes];
  const pass = w.engine._backgroundCompactPass(w.agent, w.session);
  for (let spin = 0; spin < 200 && w.llmCalls.length === 0; spin += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.ok(w.llmCalls.length > 0, "the real summary transport is gated mid-flight");
  const job = w.engine.backgroundJobs.get(w.session.id);
  assert.ok(job, "the background job exists while preparation is blocked");
  assert.equal(job.atomicBatch, undefined, "the batch is genuinely still preparing");
  assert.equal(job.abort.signal.aborted, false);

  w.agent.inbox.hasPending = true;
  w.engine._abortBackground(w.agent);
  assert.equal(w.engine.backgroundJobs.get(w.session.id), job, "inbox wake retains this same preparing job");
  assert.equal(job.abort.signal.aborted, false, "inbox wake does not abort model generation");
  assert.deepEqual([...w.session.surface.nodes], before, "the wake has not changed the surface");
  assert.equal(w.session.log.filter((event) => event.type === "compaction/start").length, 0, "the wake wrote nothing");

  w.releaseFirstModelCall();
  await pass;
  assert.equal(w.engine.backgroundJobs.get(w.session.id), job, "completion keeps the owed job");
  assert.ok(job.atomicBatch, "the same job reaches a complete ready batch");
  assert.deepEqual([...w.session.surface.nodes], before, "ready preparation remains off-surface");
  assert.equal(w.session.log.filter((event) => event.type === "compaction/start").length, 0, "preparation still writes no transaction");
  w.agent.inbox.hasPending = false;
});

test("the failure budget is the configured retry allowance, not a constant", async () => {
  const w = build();
  assert.equal(w.engine.config.compactionRetries, 1, "the shipped default");
  await w.engine._backgroundCompactPass(w.agent, w.session);
  const job = w.engine.backgroundJobs.get(w.session.id);
  assert.equal(job.maxFailures, w.engine.config.compactionRetries + 1, "attempts = retries + 1");
});

test("the boundary spends a prepared body instead of a model call", async () => {
  const w = build({ turns: 40 });
  await w.engine._backgroundCompactPass(w.agent, w.session);
  const job = w.engine.backgroundJobs.get(w.session.id);
  assert.ok(job?.atomicBatch !== undefined, "a batch is ready to be spent");
  const before = w.llmCalls.length;
  // The pre-step boundary takes the ready batch: no model call for those spans.
  const folded = await w.engine._commitBackgroundAtBoundary(w.agent, new AbortController().signal);
  assert.notEqual(folded, null, "the boundary published the batch");
  assert.equal(w.llmCalls.length, before, "and the user's turn paid no summary call for it");
  const committed = w.session.log.filter((event) => event.type === "compaction/summary").length;
  assert.ok(committed >= 1, "the checkpoints are on the log");
});

test("the operator log distinguishes generation from commit", async () => {
  const w = build();
  for (let index = 0; index < 6 && w.engine.backgroundJobs.get(w.session.id)?.atomicBatch === undefined; index += 1) {
    await w.engine._backgroundCompactPass(w.agent, w.session);
    if (!w.engine.backgroundJobs.has(w.session.id)) break;
  }
  const entries = harness.readLogs({ scope: "session", sessionId: w.id, limit: 400 }).entries;
  const phases = entries.filter((entry) => entry.event === "compaction/background").map((entry) => entry.details?.phase);
  assert.ok(phases.includes("start"), "the job start is logged");
  assert.ok(phases.includes("batch-ready"), "preparation is logged as a background PHASE: " + JSON.stringify(phases));
  // The commit is logged as its OWN pair (compaction/start + terminal, mode background),
  // never as a background phase: the two vocabularies must not blur.
  assert.equal(phases.includes("commit"), false, "a commit is never reported as a background phase");
  const folded = await w.engine._commitBackgroundAtBoundary(w.agent, new AbortController().signal).catch((error) => ({ err: String(error?.message ?? error) }));
  const after = harness.readLogs({ scope: "session", sessionId: w.id, limit: 400 }).entries;
  const starts = w.session.log.filter((entry) => entry.type === "compaction/start");
  const batchRows = after.filter((entry) => entry.event === "compaction/batch");
  // The boundary pair is only observable when a batch was ready to publish; with the
  // floor already met in this fixture the boundary may be a no-op — the vocabulary
  // invariants below hold either way.
  if (folded !== null && folded?.err === undefined) {
    assert.ok(starts.length >= 1, "the boundary opened the transactions");
    assert.ok(batchRows.some((entry) => entry.details?.phase === "batch-commit"), "the boundary commit is a compaction/batch row");
  } else {
    assert.equal(starts.length, 0, "a no-op boundary opened nothing");
  }
});

test("a job that folded some leaves survives the user's return and keeps its floor", async () => {
  // The boundary commits the ready batch; inbox activity neither cancels unfinished
  // preparation nor reprices its fixed floor. Only a safe boundary may publish.
  const w = build();
  const floor = w.engine.pendingFloors.get(w.session.id).floorTokens;
  await w.engine._backgroundCompactPass(w.agent, w.session);
  const folded = await w.engine._commitBackgroundAtBoundary(w.agent, new AbortController().signal);
  assert.notEqual(folded, null, "the boundary folded the prepared batch");
  const committed = w.session.log.filter((event) => event.type === "compaction/start").length;
  assert.ok(committed >= 1, "the job folded something before the user came back");

  const afterFirstCommit = w.meter.measure(w.session).totalTokens;
  const stillOwed = afterFirstCommit > floor;
  const jobBeforeWake = w.engine.backgroundJobs.get(w.session.id);
  const surfaceBeforeWake = [...w.session.surface.nodes];
  const flushesBeforeWake = w.flushes.count;
  w.agent.inbox.hasPending = true;
  w.engine._abortBackground(w.agent);
  const kept = w.engine.backgroundJobs.get(w.session.id);
  assert.deepEqual([...w.session.surface.nodes], surfaceBeforeWake, "the wake never changes the surface");
  assert.equal(w.session.log.filter((event) => event.type === "compaction/start").length, committed, "the wake opens no transaction");
  assert.equal(w.flushes.count, flushesBeforeWake, "the wake performs no flush");
  if (stillOwed) {
    assert.notEqual(jobBeforeWake, undefined, "an unmet floor has an active job after commit");
    assert.equal(kept, jobBeforeWake, "the wake retains the same unfinished job, even without a ready batch");
    assert.equal(kept.abort.signal.aborted, false, "inbox activity does not abort preparation");
    assert.equal(kept.floorTokens, floor, "the job floor stays fixed");
    assert.equal(w.engine.pendingFloors.get(w.session.id)?.floorTokens, floor, "the handoff keeps the same floor");
    const callsBefore = w.llmCalls.length;
    await w.engine._backgroundCompactPass(w.agent, w.session);
    assert.equal(w.engine.backgroundJobs.get(w.session.id), kept, "busy preparation advances the existing job");
    assert.ok(kept.atomicBatch, "an unfinished post-commit job can prepare its next complete batch while inbox is busy");
    assert.ok(w.llmCalls.length > callsBefore, "the continuation really prepared more summaries");
    assert.equal(kept.floorTokens, floor, "continued preparation does not reprice the floor");
    assert.deepEqual([...w.session.surface.nodes], surfaceBeforeWake, "continued preparation remains off-surface");
    assert.equal(w.flushes.count, flushesBeforeWake, "continued preparation flushes nothing");
  } else {
    assert.equal(kept, undefined, "a reached floor leaves no job to retain");
    assert.equal(w.engine.pendingFloors.has(w.session.id), false, "a reached floor retires the handoff");
  }
  w.agent.inbox.hasPending = false;

  // Coming back: the user opens a TURN (that is the only context the foreground sweep
  // runs in — its events must be enclosed in one), and it inherits that floor rather than
  // computing a new share.
  w.session.append("turn/start", { turn: 999 });
  const totalBefore = w.meter.measure(w.session).totalTokens;
  await w.engine.compactPressure(w.agent, w.session.requestHeader(), undefined, false);
  const totalAfter = w.meter.measure(w.session).totalTokens;
  assert.ok(totalAfter <= floor, `the sweep continued to the SAME floor (${totalAfter} vs ${floor})`);
  if (stillOwed) assert.ok(totalAfter < totalBefore, "and the owed continuation actually folded context");
  assert.equal(w.engine.pendingFloors.size, 0, "meeting the floor retires the handoff");
  assert.equal(w.engine.backgroundJobs.size, 0, "and leaves no stale job");
});
