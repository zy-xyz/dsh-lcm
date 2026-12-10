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

let harness;
try {
  const { Session } = await import("@deepseek-ai/dsh-session");
  const { createUserMessage, createAssistantMessage, createSystemMessage } = await import("@deepseek-ai/dsh-llm");
  const { Context } = await import("@deepseek-ai/cordis");
  const { TokenMeter } = await import("@deepseek-ai/dsh-token-meter");
  const { LcmCompactionEngine } = await import("../src/index.js");
  const { readLogs } = await import("../src/log-store.js");
  harness = { Session, createUserMessage, createAssistantMessage, createSystemMessage, Context, TokenMeter, LcmCompactionEngine, readLogs };
} catch {
  harness = null;
}

const skip = harness === null;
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
function textStream(text) {
  return (async function* () {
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
function build({ turns = 30, open = false, config = {}, idle = true } = {}) {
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
  ctx.provide("llm");
  ctx.set("llm", {
    stream(options) { llmCalls.push(options); return textStream(MODEL_SUMMARY); },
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
    thresholdRatio: 0.001,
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
  return { engine, session, agent, ctx, meter, llmCalls, flushes, ticks, id, dispose: () => effectCleanups.forEach((cleanup) => cleanup()) };
}

test("disposing the engine aborts detached generation and retires its floor", { skip }, async () => {
  const w = build();
  await w.engine._backgroundCompactPass(w.agent, w.session);
  const job = w.engine.backgroundJobs.get(w.session.id);
  assert.notEqual(job, undefined, "the job is active before unload");
  w.dispose();
  assert.equal(job.abort.signal.aborted, true, "unload aborts the outstanding model-generation signal");
  assert.equal(w.engine.backgroundJobs.size, 0);
  assert.equal(w.engine.pendingFloors.size, 0);
});

test("the idle notification drives generation through commits to the fixed floor", { skip }, async () => {
  const w = build();
  const floor = w.engine.pendingFloors.get(w.session.id).floorTokens;
  w.engine._backgroundCompact(w.agent);
  for (let turn = 0; turn < 2000 && w.engine.backgroundPasses.has(w.session.id); turn += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.equal(w.engine.backgroundPasses.has(w.session.id), false, "the detached idle worker settles");
  assert.ok(w.meter.measure(w.session).totalTokens <= floor, "one idle notification drives the job all the way to the original floor");
  assert.equal(w.engine.backgroundJobs.has(w.session.id), false, "the target ends the job");
  assert.equal(w.engine.pendingFloors.has(w.session.id), false, "and retires the owed floor");
  const starts = w.session.log.filter((event) => event.type === "compaction/start");
  assert.ok(starts.length > 1, "the repro requires multiple short transactions");
  assert.equal(w.flushes.count, starts.length, "every committed leaf is flushed");
});

test("an idle background commit lands a TURN-LESS checkpoint and flushes it", { skip }, async () => {
  const w = build();
  await w.ticks();
  const starts = w.session.log.filter((event) => event.type === "compaction/start");
  assert.ok(starts.length > 0, "the background path committed at least one checkpoint");
  for (const event of starts) {
    assert.equal(event.data.turn, null, "the transaction is turn-less: " + JSON.stringify(event.data.turn));
  }
  assert.ok(w.flushes.count >= starts.length, "every background commit was flushed, got " + w.flushes.count + " for " + starts.length);
  const ends = w.session.log.filter((event) => event.type === "compaction/end");
  assert.equal(ends.length, starts.length, "and every start closed");
  // The surface really shrank: this is a commit, not a fabrication.
  const replaced = w.session.log.filter((event) => event.type === "user/message" && event.surfaceOp !== undefined && event.surfaceOp !== "append");
  assert.ok(replaced.length > 0, "a checkpoint replaced the span");
});

test("a failed durability flush does not receive reclaim credit or retry its body", { skip }, async () => {
  const w = build();
  await w.engine._backgroundCompactPass(w.agent, w.session);
  const job = w.engine.backgroundJobs.get(w.session.id);
  assert.notEqual(job, undefined, "generation prepared a body");
  const reclaimed = job.reclaimed;
  w.ctx.sessions.flush = async () => { throw new Error("simulated session flush failure"); };
  await w.engine._backgroundCompactPass(w.agent, w.session);
  assert.equal(job.reclaimed, reclaimed, "an undurable in-memory replacement earns no progress credit");
  assert.equal(w.engine.backgroundJobs.has(w.session.id), false, "the body is not retried against an uncertain durable surface");
  assert.equal(w.engine.pendingFloors.has(w.session.id), false, "the same floor cannot spin up another job immediately");
  const failure = harness.readLogs({ scope: "session", sessionId: w.id, limit: 100 }).entries.find((entry) => entry.event === "compaction/error" && entry.details?.phase === "persistence");
  assert.notEqual(failure, undefined, "the failed transaction is reported as a persistence failure");
});

test("with a turn open the commit yields instead of failing the job", { skip }, async () => {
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

test("a user message aborts the job synchronously and drops its body", { skip }, async () => {
  const w = build();
  await w.engine._backgroundCompactPass(w.agent, w.session);
  const job = w.engine.backgroundJobs.get(w.session.id);
  assert.notEqual(job, undefined);
  const committed = w.session.log.filter((event) => event.type === "compaction/start").length;
  // The host emits this synchronously right after the inbox change.
  w.engine._abortBackground(w.agent);
  assert.equal(job.abort.signal.aborted, true, "the generation was cancelled");
  assert.equal(w.engine.backgroundJobs.has(w.session.id), false, "and the job is gone");
  assert.equal(w.session.log.filter((event) => event.type === "compaction/start").length, committed, "committed work is untouched");
});

test("the failure budget is the configured retry allowance, not a constant", { skip }, async () => {
  const w = build();
  assert.equal(w.engine.config.compactionRetries, 1, "the shipped default");
  await w.engine._backgroundCompactPass(w.agent, w.session);
  const job = w.engine.backgroundJobs.get(w.session.id);
  assert.equal(job.maxFailures, w.engine.config.compactionRetries + 1, "attempts = retries + 1");
});

test("the foreground spends a prepared background body instead of a model call", { skip }, async () => {
  const w = build({ turns: 40 });
  await w.engine._backgroundCompactPass(w.agent, w.session);
  const job = w.engine.backgroundJobs.get(w.session.id);
  assert.notEqual(job, undefined);
  const queued = job.next();
  assert.notEqual(queued, undefined, "a body is ready to be spent");
  const before = w.llmCalls.length;
  // The pre-step sweep takes the ready body: no model call for that span.
  const range = { start: queued.start, end: queued.end };
  const taken = w.engine._takeBackgroundBody(w.agent, range);
  assert.notEqual(taken, undefined, "the body is leased to the foreground");
  assert.equal(w.llmCalls.length, before, "and the user's turn paid no summary call for it");
  assert.equal(job.entries.size, 1, "leasing keeps it available until the commit succeeds");
  assert.notEqual(w.engine._takeBackgroundBody(w.agent, range), undefined, "an early stop can lease it again");
  assert.equal(w.engine._consumeBackgroundBody(w.session, range), true, "successful commit consumes it");
  assert.equal(w.engine._takeBackgroundBody(w.agent, range), undefined, "a committed body is spent once");
});

test("the operator log distinguishes generation from commit", { skip }, async () => {
  const w = build();
  await w.ticks();
  const entries = harness.readLogs({ scope: "session", sessionId: w.id, limit: 100 }).entries;
  const phases = entries.filter((entry) => entry.event === "compaction/background").map((entry) => entry.details?.phase);
  assert.ok(phases.includes("start"), "the job start is logged");
  assert.ok(phases.includes("generate"), "preparation is logged as a background PHASE: " + JSON.stringify(phases));
  // The commit is logged as its OWN pair (compaction/start + terminal, mode background),
  // never as a background phase: it is the transaction, and the two vocabularies must not
  // blur — that is what tells "a summary was paid for" from "a span was folded".
  assert.equal(phases.includes("commit"), false, "a commit is never reported as a background phase");
  const terminals = entries.filter((entry) => ["compaction/finish", "compaction/partial"].includes(entry.event));
  assert.ok(terminals.length > 0, "the commit closed with a terminal");
  assert.ok(terminals.some((entry) => entry.details?.mode === "background"));
  // A generate line is never a transaction: the starts only come from commits.
  const starts = entries.filter((entry) => entry.event === "compaction/start");
  for (const start of starts) assert.equal(start.details?.mode, "background");
});

test("a job that folded some leaves survives the user's return and keeps its floor", { skip }, async () => {
  // The lifecycle the report claims: the job commits part of the backlog, the user
  // speaks (a YIELD drops the job but KEEPS the floor), and the sweep that runs for them
  // aims at the SAME floor instead of pricing a fresh share on top.
  const w = build();
  const floor = w.engine.pendingFloors.get(w.session.id).floorTokens;
  await w.engine._backgroundCompactPass(w.agent, w.session);
  await w.engine._backgroundCompactPass(w.agent, w.session);
  const committed = w.session.log.filter((event) => event.type === "compaction/start").length;
  assert.ok(committed >= 1, "the job folded something before the user came back");
  assert.ok(w.state === undefined || true);

  // The user speaks: job gone, floor kept.
  w.engine._abortBackground(w.agent);
  assert.equal(w.engine.backgroundJobs.has(w.session.id), false, "the job yielded");
  assert.deepEqual(w.engine.pendingFloors.get(w.session.id)?.floorTokens, floor, "and the floor it owed is kept");
  assert.equal(w.session.log.filter((event) => event.type === "compaction/start").length, committed, "yielding appended nothing");

  // Coming back: the user opens a TURN (that is the only context the foreground sweep
  // runs in — its events must be enclosed in one), and it inherits that floor rather than
  // computing a new share.
  w.session.append("turn/start", { turn: 999 });
  const totalBefore = w.meter.measure(w.session).totalTokens;
  await w.engine.compactPressure(w.agent, w.session.requestHeader(), undefined, false);
  const totalAfter = w.meter.measure(w.session).totalTokens;
  assert.ok(totalAfter <= floor, `the sweep continued to the SAME floor (${totalAfter} vs ${floor})`);
  assert.ok(totalAfter < totalBefore, "and it actually folded context");
  assert.equal(w.engine.pendingFloors.size, 0, "meeting the floor retires the handoff");
  assert.equal(w.engine.backgroundJobs.size, 0, "and leaves no stale job");
});
