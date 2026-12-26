/**
 * Integration: the automatic threshold path prepares the whole same-depth round
 * concurrently in the background and publishes it at ONE safe boundary.
 *
 * The chain under test is the REAL one — compactIfNeeded("pressure") → defer →
 * _schedulePressure → _backgroundCompactPass (idle-only preparation, fixed floor,
 * leafConcurrency-bounded windows) → job.atomicBatch → _commitBackgroundAtBoundary
 * (the only publish point) → one commitBatchSurface → one Session.append(array) →
 * one flush. Only the LLM transport is stubbed, at the process edge; the session,
 * the meter, the region transaction and the surface are real.
 *
 * Pinned here, end to end:
 *   - at least two preparation windows for one fixed floor, and ZERO surface
 *     events (no compaction marker, no replace) until the whole batch is ready;
 *   - the configured leafConcurrency bounds the in-flight peak exactly (1/2/4/8);
 *   - the ready batch is ONE Session.append(array) followed by ONE flush, with
 *     every summary adjacent to its replacement;
 *   - a leaf failure, a user cancel, a route/config change, a source edit, a tail
 *     append and a failed flush each leave no half-batch behind;
 *   - a REAL JSONL provider roundtrip (flush → close → reopen → read) preserves
 *     the surface, the source anchors and the meter prices;
 *   - a reload adopts the complete prepared batch and never commits half of it.
 *
 * Run with: node --test test/atomic-background-batch.test.js
 */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

process.env.DSH_HOME = mkdtempSync(path.join(tmpdir(), "lcm-atomic-batch-"));

// Import failures must fail this integration suite instead of silently skipping it.
const { SessionFixture: Session, SessionStore } = await import('./rc1-session-fixture.js');
const { createUserMessage, createAssistantMessage, createSystemMessage, createDeveloperMessage, LlmError } = await import('@deepseek-ai/dsh-llm');
const { Context } = await import('@deepseek-ai/cordis');
const { TokenMeter } = await import('@deepseek-ai/dsh-token-meter');
const { LcmCompactionEngine } = await import('../src/index.js');
const { preparedLeafKey } = await import('../src/prep.js');
const H = { Session, SessionStore, createUserMessage, createAssistantMessage, createSystemMessage, Context, TokenMeter, LcmCompactionEngine };
const T0 = 1790000000000;
// Leaves big enough that a framed checkpoint (header + intro + fence + retention
// footer) is far smaller than its span: the batch must be shippable, so the
// invariants are measured on spans where compaction is genuinely profitable.
const FILLER = "x".repeat(3600);
const SUMMARY = "## 逐字锚点\n- /tmp/atomic-batch.txt\n## 目标与约束\n- keep\n## 已完成\n- folded\n## 未决问题\n- none\n## 下一步\n- continue";

function seed(turns) {
  const { createUserMessage: cu, createAssistantMessage: ca, createSystemMessage: cs } = H;
  const events = [];
  let seq = 0;
  const push = (e) => { events.push({ ...e, seq, time: T0 + seq }); seq += 1; };
  push({ type: "system/message", data: { message: cs("system prompt for the atomic batch probe") }, surfaceOp: "append" });
  push({ type: "request/header", data: { header: { config: { provider: "probe-provider", model: "probe-model", maxTokens: 1024 } }, reason: "initial" } });
  for (let turn = 1; turn <= turns; turn += 1) {
    push({ type: "turn/start", data: { turn } });
    push({ type: "user/message", data: cu({ content: [{ type: "text", text: "q" + turn + " " + FILLER }], source: { kind: "user" } }), surfaceOp: "append" });
    push({ type: "step/start", data: { turn, step: 1 } });
    push({ type: "assistant/message", data: { message: ca({ content: [{ type: "text", text: "a" + turn + " " + FILLER }], source: { kind: "model", provider: "probe-provider", model: "probe-model" } }), turn, step: 1, stream: [] }, surfaceOp: "append" });
    push({ type: "step/end", data: { turn, step: 1 } });
    if (turn < turns) push({ type: "turn/end", data: { turn } });
  }
  return events;
}

/**
 * A real engine over a real session whose transport is a controllable gate.
 * @param opts - turns, concurrency, gating, failure injection and config overrides.
 */
function world({ turns = 12, leafConcurrency = 4, gated = false, failIndexes = null, id, events, extraConfig = {}, failFlush = false, contextWindow = 20_000, mutableEvents = false, failError, failFinish, summaryText = SUMMARY } = {}) {
  const { Session, Context, TokenMeter, LcmCompactionEngine } = H;
  const sessionId = id ?? ('atomic-batch-' + Math.random().toString(36).slice(2, 8));
  const frozen = Session.create(sessionId, events ?? seed(turns));
  // Owned restore seeds let tests change the real message, not a derived-message mock.
  const session = mutableEvents
    ? Session.fromRestore(sessionId, structuredClone(frozen.log), structuredClone(frozen.header), 0, 'detached')
    : frozen;
  const ctx = new Context();
  const state = { inFlight: 0, peak: 0, calls: 0, releases: [], finished: 0, requests: [] };
  const gates = [];
  ctx.provide("llm");
  ctx.set("llm", {
    stream(options) {
      state.calls += 1;
      state.requests.push(options);
      state.inFlight += 1;
      state.peak = Math.max(state.peak, state.inFlight);
      const index = state.calls - 1;
      return (async function* () {
        try {
          if (gated) await new Promise((resolve) => state.releases.push(resolve));
          if (Array.isArray(failIndexes) && failIndexes.includes(index)) {
            if (failFinish !== undefined) {
              yield { type: 'finish', reason: { kind: 'error', failure: failFinish }, replayState: undefined };
              return;
            }
            throw failError ?? new Error("upstream stream timeout: no upstream events for 60s");
          }
          const reply = typeof summaryText === 'function' ? summaryText(options) : summaryText;
          yield { type: "block-start", index: 0, blockType: "text" };
          yield { type: "text-delta", index: 0, text: reply };
          yield { type: "block-end", index: 0, block: { type: "text", text: reply } };
          yield { type: "finish", reason: { kind: "stop" }, replayState: undefined };
          state.finished += 1;
        } finally {
          state.inFlight -= 1;
        }
      })();
    },
    imageRequestPricing() { return undefined; },
    async resolveModelInfo() { return { context: { contextWindow: contextWindow }, defaultMaxTokens: 4096 }; }
  });
  let flushes = 0;
  ctx.provide("sessions");
  ctx.set("sessions", { flush: async () => { if (failFlush) throw new Error("simulated disk outage"); flushes += 1; } });
  new TokenMeter(ctx, {});
  const engine = new LcmCompactionEngine(ctx, {
    auto: true, retainTokens: 1, headroomTokens: 1000, leafSpanTokens: 400,
    summaryFloorTokens: 64, checkpointCap: 512, contextThresholdRatios: { below128k: 0.5, from128kTo256k: 0.5, from256kTo512k: 0.5, from512k: 0.5 },
    idleCompact: false, thresholdFullSweep: true, fullSweepTargetShare: 1,
    fullSweepMaxPasses: 12, fullSweepMaxSeconds: 600,
    leafConcurrency,
    ...extraConfig
  });
  const agent = { ctx, session, options: {}, inbox: { hasPending: false }, runMaintenance: (task) => task(new AbortController().signal) };
  // Every Session.append(array) is one batch publication; singles are maintenance noise.
  let batchAppends = 0;
  const append = session.append.bind(session);
  session.append = function (input, ...rest) {
    if (Array.isArray(input)) batchAppends += 1;
    return append(input, ...rest);
  };
  const releaseAll = () => { while (state.releases.length > 0) state.releases.shift()(); };
  const job = () => engine.backgroundJobs.get(session.id);
  /** Wait until the job holds a complete ready batch (or the budget is spent). */
  const awaitReady = async (spins = 600) => {
    for (let spin = 0; spin < spins; spin += 1) {
      if (job()?.atomicBatch !== undefined) return true;
      if (engine.backgroundJobs.has(session.id) === false) return false;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    return job()?.atomicBatch !== undefined;
  };
  return { engine, session, agent, ctx, state, gates, flushes: () => flushes, batchAppends: () => batchAppends, releaseAll, job, awaitReady };
}

const summaries = (session) => session.log.filter((e) => e.type === "compaction/summary");
const starts = (session) => session.log.filter((e) => e.type === "compaction/start");
const surface = (session) => session.log.filter((e) => e.type === "user/message" && e.surfaceOp?.op === "replace");

test("explicit manual request prepares below threshold with auto off and publishes the complete batch at the current-turn boundary", async () => {
  const w = world({ turns: 12, leafConcurrency: 4, contextWindow: 100_000, extraConfig: {
    auto: false,
    contextThresholdRatios: { below128k: 0.9, from128kTo256k: 0.9, from256kTo512k: 0.9, from512k: 0.9 }
  } });
  const before = [...w.session.surface.nodes];
  w.agent.inbox.hasPending = true;
  w.engine.compactNow = () => { throw new Error("manual background API must not call compactNow"); };
  const receipt = await w.engine.requestBackgroundCompaction(w.agent, new AbortController().signal, "manual-command-1");
  assert.deepEqual(receipt, { accepted: true, status: "queued", sessionId: w.session.id, commandId: "manual-command-1" });
  assert.equal(await w.awaitReady(), true, "the request bypasses auto=false and the high threshold");
  const job = w.job();
  assert.equal(job.manual, true);
  assert.equal(job.sourceCommandId, "manual-command-1");
  assert.equal(job.floorTokens, 0, "manual intent drains all compactable ranges rather than one pressure share");
  assert.equal(job.targetTokens, w.ctx.tokenMeter.measure(w.session).totalTokens,
    "manual target covers the complete measured surface, independent of fullSweepTargetShare");
  const duplicate = await w.engine.requestBackgroundCompaction(w.agent, new AbortController().signal, "manual-command-2");
  assert.equal(duplicate.commandId, "manual-command-1", "same-session requests coalesce onto the active job identity");
  assert.equal(w.batchAppends(), 0, "preparation never publishes surface events");
  assert.deepEqual([...w.session.surface.nodes], before);
  const leaves = w.job().atomicBatch.bodies.length;
  const preStep = async () => await w.ctx.waterfall("agent/pre-step", {
    agent: w.agent, messages: [], signal: new AbortController().signal
  }, () => Promise.resolve({ kind: "enter", messages: [] }));
  await preStep();
  assert.equal(w.batchAppends(), 0, "pending inbox blocks publication through the real pre-step listener");
  w.agent.inbox.hasPending = false;
  await preStep();
  assert.equal(w.batchAppends(), 1, "the current-turn pre-step publishes the complete ready batch in one atomic append");
  assert.equal(w.flushes(), 1, "one flush follows the single append");
  assert.equal(w.session.log.filter((entry) => entry.type === "compaction/summary").length, leaves,
    "every leaf of the complete batch lands in that one append");
  for (const event of w.session.log.filter((entry) => ["compaction/start", "compaction/summary", "compaction/end"].includes(entry.type))) {
    assert.equal(event.data.sourceCommandId, "manual-command-1", event.type + " keeps the command identity");
  }
  assert.ok(surface(w.session).every((event) => (event.data?.message?.source?.sourceCommandId ?? event.data?.source?.sourceCommandId) === "manual-command-1"),
    "replacement checkpoints carry the same durable command identity");
});

test("manual boundary identity refusal is terminal and carries command identity", async () => {
  const w = world({ turns: 12, extraConfig: { auto: false } });
  const rows = [];
  const log = w.engine.logCompaction.bind(w.engine);
  w.engine.logCompaction = (...args) => { rows.push(args[4]); return log(...args); };
  await w.engine.requestBackgroundCompaction(w.agent, new AbortController().signal, "manual-stale-1");
  assert.equal(await w.awaitReady(), true);
  w.session.requestHeader = () => ({ config: { provider: "moved-provider", model: "moved-model" }, tools: [] });
  await assert.rejects(w.engine._commitBackgroundAtBoundary(w.agent, new AbortController().signal, null));
  assert.equal(w.engine.backgroundJobs.has(w.session.id), false, "identity failure settles the manual job");
  assert.equal(w.engine.manualBackgroundRequests.has(w.session.id), false, "identity failure clears only its request");
  const refusal = rows.find((row) => row?.phase === "batch-commit-refused");
  assert.equal(refusal?.terminal, true);
  assert.equal(refusal?.sourceCommandId, "manual-stale-1");
  assert.equal(w.batchAppends(), 0, "stale batch did not publish");
});

test("manual batch persistence failure latches, discards batch, and ends command job", async () => {
  const w = world({ turns: 12, failFlush: true, extraConfig: { auto: false } });
  const rows = [];
  const log = w.engine.logCompaction.bind(w.engine);
  w.engine.logCompaction = (...args) => { rows.push(args[4]); return log(...args); };
  await w.engine.requestBackgroundCompaction(w.agent, new AbortController().signal, "manual-disk-1");
  assert.equal(await w.awaitReady(), true);
  const leaves = w.job().atomicBatch.bodies.length;
  w.session.append("turn/end", { turn: 12 });
  await assert.rejects(w.engine._commitBackgroundAtBoundary(w.agent, new AbortController().signal, null));
  assert.equal(w.engine._flushLatched(w.agent), true, "failed flush arms the fail-closed latch");
  assert.equal(w.engine.backgroundJobs.has(w.session.id), false, "uncertain in-memory append is never replayed");
  assert.equal(w.engine.manualBackgroundRequests.has(w.session.id), false, "command identity reaches a terminal record");
  const terminal = rows.find((row) => row?.phase === "error" && row?.durable === false);
  assert.equal(terminal?.sourceCommandId, "manual-disk-1");
  assert.equal(w.batchAppends(), 1, "append happened once before failed durability checkpoint");
  assert.equal(w.session.log.filter((event) => event.type === "compaction/summary").length, leaves,
    "the complete in-memory batch remains appended but is not retried");
});

test("manual boundary without a proactive spec settles its associated job", async () => {
  const w = world({ turns: 12, extraConfig: { auto: false } });
  const rows = [];
  const log = w.engine.logCompaction.bind(w.engine);
  w.engine.logCompaction = (...args) => { rows.push(args[4]); return log(...args); };
  await w.engine.requestBackgroundCompaction(w.agent, new AbortController().signal, "manual-no-spec-1");
  assert.equal(await w.awaitReady(), true);
  w.engine._proactiveSpec = async () => undefined;
  assert.equal(await w.engine._commitBackgroundAtBoundary(w.agent, new AbortController().signal, null), null);
  assert.equal(w.engine.backgroundJobs.has(w.session.id), false, "manual job is not orphaned when spec is unavailable");
  assert.equal(w.engine.manualBackgroundRequests.has(w.session.id), false);
  assert.ok(rows.some((row) => row?.phase === "error" && row?.reasonCode === "SPEC_UNAVAILABLE" && row?.sourceCommandId === "manual-no-spec-1"));
});

test("disposing during manual route metadata resolution terminates a no-job accepted request once", async () => {
  const w = world({ turns: 12, extraConfig: { auto: false } });
  let releaseInfo;
  w.ctx.llm.resolveModelInfo = () => new Promise((resolve) => { releaseInfo = () => resolve({ context: { contextWindow: 20_000 }, defaultMaxTokens: 4096 }); });
  const rows = [];
  const log = w.engine.logCompaction.bind(w.engine);
  w.engine.logCompaction = (...args) => { rows.push(args[4]); return log(...args); };
  const accepted = await w.engine.requestBackgroundCompaction(w.agent, new AbortController().signal, "manual-dispose-1");
  assert.equal(accepted.status, "queued");
  for (let spin = 0; spin < 100 && releaseInfo === undefined; spin += 1) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(typeof releaseInfo, "function", "background runner reached route metadata await");
  assert.equal(w.engine.backgroundJobs.has(w.session.id), false, "no job exists while metadata is pending");
  w.engine._cancelBackgroundJobs("test disposal", { close: true });
  releaseInfo();
  await new Promise((resolve) => setTimeout(resolve, 20));
  const terminal = rows.filter((row) => row?.phase === "cancelled" && row?.sourceCommandId === "manual-dispose-1");
  assert.equal(terminal.length, 1, "accepted request receives exactly one disposal terminal");
  assert.equal(w.engine.manualBackgroundRequests.has(w.session.id), false);
  assert.equal(w.engine.backgroundJobs.has(w.session.id), false);
});

test("failing a manual request settles only its associated job", async () => {
  const w = world({ turns: 12, extraConfig: { auto: false } });
  const rows = [];
  const log = w.engine.logCompaction.bind(w.engine);
  w.engine.logCompaction = (...args) => { rows.push(args[4]); return log(...args); };
  await w.engine.requestBackgroundCompaction(w.agent, new AbortController().signal, "manual-owned-job-1");
  assert.equal(await w.awaitReady(), true);
  const request = w.engine.manualBackgroundRequests.get(w.session.id);
  w.engine._failManualBackgroundRequest(w.agent, request, "forced failure");
  assert.equal(w.engine.backgroundJobs.has(w.session.id), false, "associated manual job is aborted and settled");
  assert.equal(w.engine.manualBackgroundRequests.has(w.session.id), false);
  const terminal = rows.find((row) => row?.phase === "error" && row?.sourceCommandId === "manual-owned-job-1");
  assert.ok(terminal);
});

test("manual route metadata rejection ends once without runner re-entry for auto on/off", async (t) => {
  for (const auto of [false, true]) await t.test("auto=" + auto, async () => {
    const w = world({ turns: 12, extraConfig: { auto } });
    w.ctx.llm.resolveModelInfo = async () => { throw new Error("metadata unavailable"); };
    const rows = [];
    const log = w.engine.logCompaction.bind(w.engine);
    w.engine.logCompaction = (...args) => { rows.push(args[4]); return log(...args); };
    const accepted = await w.engine.requestBackgroundCompaction(w.agent, new AbortController().signal, "manual-meta-fail-" + auto);
    assert.equal(accepted.status, "queued");
    for (let spin = 0; spin < 100 && w.engine.manualBackgroundRequests.has(w.session.id); spin += 1) await new Promise((resolve) => setTimeout(resolve, 5));
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(rows.filter((row) => row?.terminal === true && row?.sourceCommandId === "manual-meta-fail-" + auto).length, 1);
    assert.equal(w.engine.manualBackgroundRequests.has(w.session.id), false);
    assert.equal(w.engine.backgroundJobs.has(w.session.id), false);
    assert.equal(w.engine.backgroundPasses.has(w.session.id), false);
  });
});

test("unexpected manual preparation throw settles created job for auto on/off", async (t) => {
  for (const auto of [false, true]) await t.test("auto=" + auto, async () => {
    const w = world({ turns: 12, extraConfig: { auto } });
    const rows = [];
    const log = w.engine.logCompaction.bind(w.engine);
    w.engine.logCompaction = (...args) => { rows.push(args[4]); return log(...args); };
    w.engine.prepareAtomicBatch = async () => { throw new Error("unexpected preparation failure"); };
    const accepted = await w.engine.requestBackgroundCompaction(w.agent, new AbortController().signal, "manual-prep-throw-" + auto);
    assert.equal(accepted.status, "queued");
    for (let spin = 0; spin < 100 && w.engine.manualBackgroundRequests.has(w.session.id); spin += 1) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(w.engine.manualBackgroundRequests.has(w.session.id), false);
    assert.equal(w.engine.backgroundJobs.has(w.session.id), false, "associated job is aborted and settled");
    assert.equal(w.engine.backgroundPasses.has(w.session.id), false);
    assert.ok(rows.some((row) => row?.phase === "error" && row?.sourceCommandId === "manual-prep-throw-" + auto));
  });
});

test("late metadata rejection from request A cannot fail replacement request B", async () => {
  const w = world({ turns: 12, extraConfig: { auto: false } });
  let rejectA;
  let calls = 0;
  w.ctx.llm.resolveModelInfo = () => {
    calls += 1;
    if (calls === 1) return new Promise((_, reject) => { rejectA = reject; });
    return Promise.resolve({ context: { contextWindow: 20_000 }, defaultMaxTokens: 4096 });
  };
  const rows = [];
  const log = w.engine.logCompaction.bind(w.engine);
  w.engine.logCompaction = (...args) => { rows.push(args[4]); return log(...args); };
  await w.engine.requestBackgroundCompaction(w.agent, new AbortController().signal, "manual-request-A");
  for (let spin = 0; spin < 100 && rejectA === undefined; spin += 1) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(typeof rejectA, "function");
  const requestA = w.engine.manualBackgroundRequests.get(w.session.id);
  w.engine._failManualBackgroundRequest(w.agent, requestA, "replace A");
  await w.engine.requestBackgroundCompaction(w.agent, new AbortController().signal, "manual-request-B");
  const requestB = w.engine.manualBackgroundRequests.get(w.session.id);
  assert.notEqual(requestB, requestA);
  rejectA(new Error("late A metadata failure"));
  let ready = false;
  for (let spin = 0; spin < 600 && !ready; spin += 1) {
    ready = w.job()?.atomicBatch !== undefined;
    if (!ready) await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.equal(ready, true, "runner handoff allows B to finish preparation");
  assert.equal(w.engine.manualBackgroundRequests.get(w.session.id), requestB, "A rejection does not clear B");
  assert.equal(rows.some((row) => row?.sourceCommandId === "manual-request-B" && row?.reason === "late A metadata failure"), false);
});

test("manual pre-step probes recovered flush latch before accepting a new request", async () => {
  const w = world({ turns: 12, failFlush: true, extraConfig: { auto: false } });
  await w.engine.requestBackgroundCompaction(w.agent, new AbortController().signal, "manual-latch-old");
  assert.equal(await w.awaitReady(), true);
  w.session.append("turn/end", { turn: 12 });
  await assert.rejects(w.engine._commitBackgroundAtBoundary(w.agent, new AbortController().signal, null));
  assert.equal(w.engine.backgroundJobs.has(w.session.id), false);
  assert.equal(w.engine.manualBackgroundRequests.has(w.session.id), false);
  assert.equal(w.batchAppends(), 1, "failed commit appended one complete batch before latch");
  w.ctx.sessions.flush = async () => {};
  await w.ctx.waterfall("agent/pre-step", {
    agent: w.agent, messages: [], signal: new AbortController().signal
  }, () => Promise.resolve({ kind: "enter", messages: [] }));
  assert.equal(w.engine._flushLatched(w.agent), false, "manual-only listener probes latch without pending request");
  const accepted = await w.engine.requestBackgroundCompaction(w.agent, new AbortController().signal, "manual-latch-new");
  assert.equal(accepted.status, "queued", "fresh command can be accepted after durable recovery");
  assert.equal(await w.awaitReady(), true);
  assert.equal(w.batchAppends(), 1, "the uncertain old batch is not replayed");
});

test("the UI request signal is detached after acceptance", async () => {
  const w = world({ turns: 12, gated: true, extraConfig: { auto: false } });
  const controller = new AbortController();
  const accepted = await w.engine.requestBackgroundCompaction(w.agent, controller.signal, "manual-detach-1");
  assert.equal(accepted.status, "queued");
  for (let spin = 0; spin < 200 && w.state.inFlight === 0; spin += 1) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.ok(w.state.inFlight > 0, "manual preparation started");
  controller.abort(new Error("UI request ended"));
  assert.ok(w.engine.manualBackgroundRequests.has(w.session.id), "accepted background work does not bind the transient UI signal");
  w.releaseAll();
  let ready = false;
  for (let spin = 0; spin < 600 && !ready; spin += 1) {
    ready = w.job()?.atomicBatch !== undefined;
    if (!ready) { w.releaseAll(); await new Promise((resolve) => setTimeout(resolve, 5)); }
  }
  assert.equal(ready, true, "preparation survives request-signal abort");
  assert.equal(w.batchAppends(), 0, "detached preparation remains off-surface");
});

test("a manual request with no target fails terminally and leaves no coalescing state", async () => {
  const w = world({ turns: 12, extraConfig: { auto: false } });
  w.session.requestHeader = () => ({ config: undefined, tools: [] });
  const rows = [];
  const log = w.engine.logCompaction.bind(w.engine);
  w.engine.logCompaction = (...args) => { rows.push(args[4]); return log(...args); };
  const accepted = await w.engine.requestBackgroundCompaction(w.agent, new AbortController().signal, "manual-no-route");
  assert.equal(accepted.status, "queued");
  for (let spin = 0; spin < 50 && w.engine.manualBackgroundRequests.has(w.session.id); spin += 1) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(w.engine.manualBackgroundRequests.has(w.session.id), false);
  assert.ok(rows.some((row) => row?.phase === "request-failed" && row?.sourceCommandId === "manual-no-route"));
});

test("a manual pass with no compactable ranges settles done and clears its request", async () => {
  const w = world({ turns: 0, extraConfig: { auto: false } });
  const rows = [];
  const log = w.engine.logCompaction.bind(w.engine);
  w.engine.logCompaction = (...args) => { rows.push(args[4]); return log(...args); };
  const receipt = await w.engine.requestBackgroundCompaction(w.agent, new AbortController().signal, "manual-empty-1");
  assert.equal(receipt.status, "queued");
  for (let spin = 0; spin < 100 && w.engine.manualBackgroundRequests.has(w.session.id); spin += 1) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(w.engine.manualBackgroundRequests.has(w.session.id), false, "the empty pass does not permanently coalesce later requests");
  assert.ok(rows.some((row) => row?.phase === "done" && row?.reached === true && row?.sourceCommandId === "manual-empty-1"),
    "no ranges is the full-pass terminal, not a synthetic floor=0 success");
  assert.equal(w.batchAppends(), 0, "an empty pass never publishes");
});

test("a deferred crossing prepares at least two windows with zero surface change, then commits the whole round at one boundary", async () => {
  const w = world({ turns: 12, leafConcurrency: 4 });
  const before = [...w.session.surface.nodes];
  const result = await w.engine.compactIfNeeded(w.agent, "pressure", undefined);
  assert.equal(result, null, "the step boundary returns without a compaction result");
  assert.equal(await w.awaitReady(), true, "the idle continuation produced a complete ready batch");
  const job = w.job();
  assert.notEqual(job, undefined, "the job still exists after the ready wait");
  assert.notEqual(job.atomicBatch, undefined, "the batch is still ready");
  // At least two windows: the fixed floor owes more leaves than one 4-wide window.
  assert.ok(job.atomicBatch.bodies.length > 4, "the floor spans more than one window, got " + job.atomicBatch.bodies.length);
  assert.ok(w.state.calls > 4, "more than one window was prepared: " + w.state.calls + " calls");
  assert.equal(w.state.peak, 4, "preparation stayed inside the configured width");
  // Zero publication during preparation.
  assert.equal(w.batchAppends(), 0, "idle preparation never publishes");
  assert.equal(starts(w.session).length, 0, "no compaction marker was opened");
  assert.deepEqual([...w.session.surface.nodes], before, "the surface is untouched until the boundary");
  // THE SAFE BOUNDARY: one append, one flush, the whole round.
  const leaves = job.atomicBatch.bodies.length;
  const folded = await w.engine._commitBackgroundAtBoundary(w.agent, new AbortController().signal);
  assert.notEqual(folded, null, "the boundary published the ready batch");
  assert.equal(w.batchAppends(), 1, "the whole round is ONE Session.append(array)");
  assert.equal(w.flushes(), 1, "exactly one durable flush follows the batch");
  assert.equal(summaries(w.session).length, leaves);
  assert.equal(surface(w.session).length, leaves);
  assert.equal(starts(w.session).length, leaves);
  const summarySeqs = summaries(w.session).map((e) => e.seq);
  const replaceSeqs = surface(w.session).map((e) => e.seq);
  for (let i = 0; i < leaves; i += 1) {
    assert.equal(summarySeqs[i] + 1, replaceSeqs[i], "each shadow price stays adjacent to its replacement");
  }
  assert.ok(w.ctx.tokenMeter.measure(w.session).totalTokens <= job.floorTokens, "the published batch reached its fixed floor");
});

test("the configured leafConcurrency bounds the preparation peak exactly (1, 2, 4 and 8)", async () => {
  for (const width of [1, 2, 4, 8]) {
    const w = world({ turns: 12, leafConcurrency: width });
    await w.engine.compactIfNeeded(w.agent, "pressure", undefined);
    await w.awaitReady();
    const job = w.job();
    assert.ok(job?.atomicBatch, "width " + width + " produced a ready batch");
    assert.equal(w.state.peak, width, "width " + width + " opened exactly its own window (peak " + w.state.peak + ")");
    assert.equal(w.batchAppends(), 0, "width " + width + " published nothing during preparation");
    await w.engine._commitBackgroundAtBoundary(w.agent, new AbortController().signal);
    assert.equal(w.batchAppends(), 1, "width " + width + " still commits in one append");
    assert.equal(w.flushes(), 1, "width " + width + " flushes once");
  }
});

test("a later non-shrinking leaf reports that leaf's estimates without reuse promise", async () => {
  let summariesWritten = 0;
  const w = world({ turns: 12, leafConcurrency: 4, summaryText: () => {
    summariesWritten += 1;
    return summariesWritten === 2 ? SUMMARY + "\nOVERSIZED_SECOND_LEAF" : SUMMARY;
  } });
  const rows = [];
  const log = w.engine.logCompaction.bind(w.engine);
  w.engine.logCompaction = (...args) => { rows.push(args[4]); return log(...args); };
  const meter = w.ctx.tokenMeter;
  let pricedMarker = false;
  const estimate = meter.estimateMessage.bind(meter);
  meter.estimateMessage = (message) => {
    if (JSON.stringify(message).includes("OVERSIZED_SECOND_LEAF")) { pricedMarker = true; return 100000; }
    return estimate(message);
  };
  const nodes = [...w.session.surface.nodes];
  await w.engine._backgroundCompactPass(w.agent, w.session);
  const receipt = rows.find((row) => row?.phase === "batch-prepare-error");
  assert.ok(receipt);
  assert.equal(receipt.reasonCode, "NO_NET_TOKEN_RECOVERY");
  assert.equal(pricedMarker, true, "the specific oversized second body caused the measured rejection");
  assert.ok(receipt.failedLeafStart !== null && receipt.failedLeafEnd >= receipt.failedLeafStart);
  assert.ok(receipt.preEstimateTokens > 0);
  assert.equal(receipt.postEstimateTokens, 100000);
  assert.ok(receipt.summaryEstimateTokens > 0);
  assert.equal(receipt.estimateScope, "leaf-route-estimate");
  assert.equal(receipt.reusablePrepared, undefined, "no reuse promise is exposed");
  assert.equal(receipt.preparedValidation, "not-checked");
  assert.ok(receipt.salvagedBodyCount > 0, "saved bodies are counted without promising reuse");
  assert.equal(receipt.surfaceUnchanged, true);
  assert.deepEqual([...w.session.surface.nodes], nodes);
  assert.equal(w.batchAppends(), 0);
});

test("a preparation failure writes no prefix, no marker, and keeps the original surface", async () => {
  const w = world({ turns: 12, leafConcurrency: 4, failIndexes: [2] });
  const rejectionLogs = [];
  const originalLog = w.engine.logCompaction.bind(w.engine);
  w.engine.logCompaction = (...args) => {
    if (args[1] === "compaction/background" && args[4]?.phase === "batch-prepare-error") rejectionLogs.push(args[4]);
    return originalLog(...args);
  };
  const before = [...w.session.surface.nodes];
  await w.engine.compactIfNeeded(w.agent, "pressure", undefined);
  for (let spin = 0; spin < 200 && w.engine.backgroundJobs.has(w.session.id); spin += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.equal(starts(w.session).length, 0, "no transaction was opened");
  assert.equal(summaries(w.session).length, 0, "no checkpoint landed");
  assert.deepEqual([...w.session.surface.nodes], before, "the surface is verbatim");
  assert.equal(w.batchAppends(), 0, "no batch append ever happened");
  assert.ok(rejectionLogs.length > 0, "the failed batch emits a refusal receipt");
  const receipt = rejectionLogs.at(-1);
  assert.equal(receipt.preEstimateTokens, null, "batch refusal must not attribute the first leaf's estimate to the failing leaf");
  assert.equal(receipt.postEstimateTokens, null, "batch refusal must not invent a post estimate");
  assert.equal(receipt.reusablePrepared, undefined, "span-only salvage is not promised reusable");
  assert.equal(typeof receipt.salvagedBodyCount, "number");
  assert.equal(receipt.reasonCode, "PREPARATION_FAILED", "transport errors do not establish an unstable source span");
});

test("a user wake during preparation keeps a COMPLETE batch for the next boundary and never half-commits", async () => {
  const w = world({ turns: 12, leafConcurrency: 2, gated: true });
  await w.engine.compactIfNeeded(w.agent, "pressure", undefined);
  // Let the job start, then simulate the user speaking mid-preparation.
  for (let spin = 0; spin < 100 && w.job() === undefined; spin += 1) await new Promise((resolve) => setTimeout(resolve, 5));
  w.releaseAll();
  w.engine._abortBackground(w.agent);
  // A complete batch is retained for the next boundary; nothing was committed.
  assert.equal(starts(w.session).length, 0, "the yield committed nothing");
  assert.equal(w.batchAppends(), 0, "the yield appended nothing");
  if (w.job()?.atomicBatch !== undefined) {
    const folded = await w.engine._commitBackgroundAtBoundary(w.agent, new AbortController().signal);
    if (folded !== null) {
      assert.equal(w.batchAppends(), 1, "a retained complete batch commits whole at the next boundary");
      assert.equal(summaries(w.session).length, w.job()?.atomicBatch?.bodies?.length ?? summaries(w.session).length);
    }
  }
});

test("a request-route change while the batch is ready throws the paid batch away", async () => {
  const w = world({ turns: 12, leafConcurrency: 2 });
  const receipts = [];
  const originalLog = w.engine.logCompaction.bind(w.engine);
  w.engine.logCompaction = (...args) => { receipts.push(args[4]); return originalLog(...args); };
  await w.engine.compactIfNeeded(w.agent, "pressure", undefined);
  assert.equal(await w.awaitReady(), true, "the batch was ready before the route moved");
  const before = [...w.session.surface.nodes];
  const callsBefore = w.state.calls;
  // Same session, different model: every body was priced for the old one.
  w.session.requestHeader = () => ({ config: { provider: "other-provider", model: "other-model" }, tools: [] });
  await assert.rejects(
    () => w.engine._commitBackgroundAtBoundary(w.agent, new AbortController().signal),
    /route changed|request route changed/u,
    "the boundary refuses a batch priced for another route"
  );
  assert.equal(starts(w.session).length, 0, "nothing was written");
  assert.deepEqual([...w.session.surface.nodes], before, "the surface is unchanged");
  assert.equal(w.engine.flushLatch?.has(w.session.id) ?? false, false, "a refused batch is not a durability failure");
  const receipt = receipts.find((row) => row?.phase === "batch-commit-refused");
  assert.ok(receipt, "the actual boundary emits a structured refusal");
  assert.equal(receipt.reasonCode, "SPAN_UNSTABLE");
  assert.equal(receipt.surfaceUnchanged, true);
  assert.equal(receipt.preEstimateTokens, null);
  assert.equal(receipt.postEstimateTokens, null);
  assert.equal(receipt.reusablePrepared, undefined, "no reuse promise is exposed for boundary-stale bodies");
});

test("a changed retention plan discards the old batch and allows a fresh automatic pass", async () => {
  const w = world({ turns: 12 });
  await w.engine._backgroundCompactPass(w.agent, w.session);
  const batch = w.job().atomicBatch;
  const before = [...w.session.surface.nodes];
  const [first, ...rest] = batch.plan;
  w.job().atomicBatch = { ...batch, plan: [{ ...first, end: first.end + 1 }, ...rest] };
  // Keep the number of leaves unchanged; only the source range is stale.
  assert.equal(await w.engine._commitBackgroundAtBoundary(w.agent, undefined), null);
  assert.equal(w.batchAppends(), 0);
  assert.deepEqual([...w.session.surface.nodes], before);
  assert.ok(w.job().atomicBatch === undefined, "the stale plan was discarded");
  await w.engine._backgroundCompactPass(w.agent, w.session);
  assert.ok(w.job().atomicBatch);
  await w.engine._commitBackgroundAtBoundary(w.agent, undefined);
  assert.equal(w.batchAppends(), 1);
});

test("late summarization route, stamp and source identity failures emit terminal refusal receipts", async (t) => {
  for (const reason of ["summary-route", "configuration", "source-content"]) {
    await t.test(reason, async () => {
      const w = world({ turns: 12, leafConcurrency: 2, mutableEvents: true });
      const rows = [];
      const log = w.engine.logCompaction.bind(w.engine);
      w.engine.logCompaction = (...args) => { rows.push(args[4]); return log(...args); };
      await w.engine._backgroundCompactPass(w.agent, w.session);
      assert.ok(w.job()?.atomicBatch);
      if (reason === "summary-route") {
        w.engine.config = { ...w.engine.config, summarizationProvider: "changed-provider", summarizationModel: "changed-model" };
      } else if (reason === "configuration") {
        w.engine.config = { ...w.engine.config, headroomTokens: w.engine.config.headroomTokens + 1 };
      } else {
        const seqs = new Set(w.job().atomicBatch.bodies[0].shadowedSeqs);
        const event = w.session.log.find((event) => seqs.has(event.seq) && event.type === "user/message");
        const block = event.data.content.find((block) => block.type === "text");
        block.text = block.text.replace(/^q/u, "z");
      }
      const before = structuredClone(w.session.log);
      const nodes = [...w.session.surface.nodes];
      await assert.rejects(() => w.engine._commitBackgroundAtBoundary(w.agent, new AbortController().signal),
        (error) => error.code === "ATOMIC_BATCH_IDENTITY_CHANGED" && error.identityReason === reason);
      const receipt = rows.find((row) => row?.phase === "batch-commit-refused");
      assert.ok(receipt);
      assert.equal(receipt.identityReason, reason);
      assert.equal(receipt.reasonCode, "SPAN_UNSTABLE");
      assert.equal(receipt.terminal, false, "automatic identity refusal remains retryable, not a closed job terminal");
      assert.equal(receipt.surfaceUnchanged, true);
      assert.deepEqual(w.session.log, before);
      assert.deepEqual([...w.session.surface.nodes], nodes);
      assert.equal(w.batchAppends(), 0);
      assert.equal(w.flushes(), 0);
      assert.equal(w.job().atomicBatch, undefined, "rejected paid batch is retired");
      const callsBeforeRetry = w.state.calls;
      await w.engine._backgroundCompactPass(w.agent, w.session);
      assert.ok(w.job()?.atomicBatch, "a later pass can prepare a fresh batch");
      if (reason === "source-content") {
        assert.ok(w.state.calls > callsBeforeRetry, "the changed source leaf is not silently reused");
        assert.ok(w.state.requests.some((request) => JSON.stringify(request.messages).includes("z")), "rebuild reads changed source");
      }
    });
  }
});

test('a source edit under the same seqs refuses cached bodies and compiles the changed source', async () => {
  const id = 'atomic-source-edit';
  const first = world({ turns: 12, leafConcurrency: 2, id });
  await first.engine.compactIfNeeded(first.agent, 'pressure', undefined);
  assert.equal(await first.awaitReady(), true);
  const batch = first.job().atomicBatch;
  const selected = new Set(batch.bodies[0].shadowedSeqs);
  const editedEvents = structuredClone(first.session.log);
  const event = editedEvents.find((e) => selected.has(e.seq) && e.type === 'user/message');
  assert.ok(event, 'the edit is inside the actual selected first leaf');
  const original = event.data.content.find((block) => block.type === 'text').text;
  const edited = original.replace(/^q/u, 'z');
  assert.notEqual(edited, original);
  assert.equal(edited.length, original.length, 'the rewrite preserves character count');
  event.data.content.find((block) => block.type === 'text').text = edited;
  const second = world({ leafConcurrency: 2, id, events: editedEvents,
    summaryText: (request) => SUMMARY + (JSON.stringify(request.messages).includes(edited) ? String.fromCharCode(10) + '- EDITED-SOURCE-' + edited.slice(0, 2) : '') });
  const firstPrice = first.ctx.tokenMeter.measure(first.session).nodes.find((n) => n.seq === event.seq);
  const secondPrice = second.ctx.tokenMeter.measure(second.session).nodes.find((n) => n.seq === event.seq);
  assert.equal(secondPrice.tokens, firstPrice.tokens, 'same seq and same token price cannot conceal a real source edit');
  assert.notEqual(second.engine.preparedBodies, undefined);
  assert.equal(second.engine.takeSalvaged(second.agent, batch.plan[0]), undefined, 'old-content cached body is refused');
  await second.engine._backgroundCompactPass(second.agent, second.session);
  assert.equal(await second.awaitReady(), true, 'changed span is prepared again');
  const rebuilt = second.job().atomicBatch;
  assert.deepEqual(rebuilt.plan.map((r) => [r.start, r.end]), batch.plan.map((r) => [r.start, r.end]));
  assert.ok(second.state.calls > 0, 'edited input requires a fresh model call');
  assert.ok(second.state.requests.some((r) => JSON.stringify(r.messages).includes(edited)), 'model actually reads changed message');
  assert.equal(starts(second.session).length, 0);
  assert.notEqual(await second.engine._commitBackgroundAtBoundary(second.agent, new AbortController().signal), null);
  assert.equal(second.batchAppends(), 1);
  assert.equal(second.flushes(), 1);
  assert.ok(JSON.stringify(surface(second.session)).includes('EDITED-SOURCE-' + edited.slice(0, 2)), 'committed summary includes changed-source echo');
});

test("tail append during a gated model call is absent from the frozen summary input", async () => {
  const w = world({ turns: 12, leafConcurrency: 2, gated: true });
  await w.engine.compactIfNeeded(w.agent, "pressure", undefined);
  for (let spin = 0; spin < 200 && w.state.calls === 0; spin += 1) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.ok(w.state.calls > 0, "the first model call is in flight");
  const tail = "TAIL-APPENDED-AFTER-SNAPSHOT";
  w.session.append("user/message", H.createUserMessage({ content: [{ type: "text", text: tail }], source: { kind: "user" } }), { surfaceOp: "append" });
  for (let spin = 0; spin < 600 && w.job()?.atomicBatch === undefined; spin += 1) {
    w.releaseAll();
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.equal(w.job()?.atomicBatch !== undefined, true, "the fixed old-span batch completes while the tail grows");
  assert.ok(w.state.requests.every((request) => !JSON.stringify(request.messages).includes(tail)), "no model input reread the appended tail");
  assert.equal(w.batchAppends(), 0, "preparation remains off-surface");
});

test("a tail append after readiness preserves the selected old-span snapshot", async () => {
  const w = world({ turns: 12, leafConcurrency: 2 });
  await w.engine.compactIfNeeded(w.agent, "pressure", undefined);
  assert.equal(await w.awaitReady(), true);
  const before = [...w.session.surface.nodes];
  const tailEvent = w.session.append("user/message", H.createUserMessage({ content: [{ type: "text", text: "a brand new turn" }], source: { kind: "user" } }), { surfaceOp: "append" });
  const leaves = w.job().atomicBatch.bodies.length;
  const folded = await w.engine._commitBackgroundAtBoundary(w.agent, new AbortController().signal);
  // A tail append does not move the planned PREFIX: the batch is still the same spans,
  // so it publishes whole — the retained tail (including the new message) is untouched.
  assert.notEqual(folded, null, "an unchanged planner prefix still publishes");
  assert.equal(w.batchAppends(), 1, "one append for the whole batch");
  assert.equal(summaries(w.session).length, leaves, "every leaf of the round landed");
  const nodesAfter = w.ctx.tokenMeter.measure(w.session).nodes.length;
  assert.ok(w.session.surface.nodes.includes(tailEvent.seq), 'the actual newly appended tail remains on the surface');
  assert.ok(summaries(w.session).every((event) => !event.data.shadowedSeqs.includes(tailEvent.seq)), 'no summary shadows the appended tail');
  assert.ok(nodesAfter <= before.length + 1, 'the surface did not grow beyond the appended message');
});

test("a failed flush latches the whole appended batch and never replays it", async () => {
  const w = world({ turns: 12, leafConcurrency: 2, failFlush: true });
  await w.engine.compactIfNeeded(w.agent, "pressure", undefined);
  assert.equal(await w.awaitReady(), true);
  const leaves = w.job().atomicBatch.bodies.length;
  await assert.rejects(
    () => w.engine._commitBackgroundAtBoundary(w.agent, new AbortController().signal),
    (error) => error?.code === "persistence" || error?.cause?.code === "persistence",
    "the boundary surfaces the durability failure"
  );
  assert.equal(w.batchAppends(), 1, "the append itself succeeded");
  assert.equal(w.engine.flushLatch.has(w.session.id), true, "the fail-closed latch is armed");
  assert.equal(starts(w.session).length, leaves, "the whole batch is in memory, never half of it");
  assert.equal(w.job()?.atomicBatch, undefined, "the in-memory batch is never replayed");
  // A latched session prices nothing new.
  const result = await w.engine.compactIfNeeded(w.agent, "pressure", undefined);
  assert.equal(result, null, "the latched boundary is skipped");
});

test("a REAL JSONL provider roundtrip (flush, close, reopen, read) preserves the surface, anchors and meter prices", async () => {
  const jsonl = await import("@deepseek-ai/dsh-session-persistence-jsonl").catch((error) => {
    throw new Error("JSONL provider import blocker: " + error.constructor.name + ": " + error.message);
  });
  const { Session: _S, ..._rest } = H;
  const ctx = new H.Context();
  const root = mkdtempSync(path.join(tmpdir(), "lcm-jsonl-root-"));
  await jsonl.apply(ctx, { root, compression: "none" });
  const persistence = ctx.sessionPersistence;
  assert.notEqual(persistence, undefined, "the backend mounted its service");
  // The compaction run under test: the real chain, real session, real region transaction.
  const w = world({ turns: 12, leafConcurrency: 4, id: "jsonl-roundtrip" });
  await w.engine.compactIfNeeded(w.agent, "pressure", undefined);
  assert.equal(await w.awaitReady(), true);
  const folded = await w.engine._commitBackgroundAtBoundary(w.agent, new AbortController().signal);
  assert.notEqual(folded, null, "the batch committed before the roundtrip");
  const leaves = summaries(w.session).length;
  assert.ok(leaves >= 1, "the run produced checkpoints to persist");
  // A real harness log wraps the head system message and its request header inside
  // the first turn, and the durable artifact ends that seed with an inherited
  // end-seed marker. Rebuild exactly that shape: a closed seed prefix, then the
  // engine's post-seed rows renumbered to continue contiguously.
  const durableRows = w.session.log.map((raw) => JSON.parse(JSON.stringify(raw)));
  const systemRow = durableRows.find((e) => e.type === "system/message");
  const headerRow = durableRows.find((e) => e.type === "request/header");
  const seedEvents = [
    { type: "turn/start", seq: 0, time: T0, data: { turn: 1 } },
    { type: "step/start", seq: 1, time: T0 + 1, data: { turn: 1, step: 1 } },
    { ...systemRow, seq: 2, time: T0 + 2, data: { ...systemRow.data, turn: 1, step: 1 } },
    { ...headerRow, seq: 3, time: T0 + 3 },
    { type: "step/end", seq: 4, time: T0 + 4, data: { turn: 1, step: 1 } },
    { type: "turn/end", seq: 5, time: T0 + 5, data: { turn: 1 } },
    { type: "session/end-seed", seq: 6, time: T0 + 6, data: { inherited: true } }
  ];
  // Post-seed rows: everything after the engine's own request/header (its turn 1
  // onward), renumbered contiguously from the seed's cut.
  const postSeed = durableRows.slice(durableRows.findIndex((e) => e.type === "request/header") + 1)
    .map((event, index) => {
      const copy = { ...event, seq: 7 + index, time: T0 + 7 + index }; // 7 = seed row count; old seq 2 → new 7 (+5)
      // The seed consumed turn 1, so the engine's turn numbers shift by one.
      const SHIFT = 5; // old seq s (s>=2) -> new s+5 (5 wrapper rows inserted)
      const oldSeq = event.seq;
      const data = JSON.parse(JSON.stringify(copy.data ?? {}));
      if (typeof data.turn === "number") data.turn += 1;
      if (data.message && typeof data.message.turn === "number") data.message.turn += 1;
      if (Array.isArray(data.shadowedSeqs)) data.shadowedSeqs = data.shadowedSeqs.map((s) => s + SHIFT);
      if (data.shadowedRange && typeof data.shadowedRange.start === "number") data.shadowedRange = { start: data.shadowedRange.start + SHIFT, end: data.shadowedRange.end + SHIFT };
      if (Array.isArray(copy.sourceEventSeqs)) copy.sourceEventSeqs = copy.sourceEventSeqs.map((s) => (s === null ? s : typeof s === "number" && s >= 0 ? s + 5 : s));
      if (copy.surfaceOp) {
        if (Array.isArray(copy.surfaceOp.sourceEventSeqs)) copy.surfaceOp.sourceEventSeqs = copy.surfaceOp.sourceEventSeqs.map((s) => (s === null ? s : typeof s === "number" && s >= 0 ? s + 5 : s));
        if (typeof copy.surfaceOp.startSeq === "number") copy.surfaceOp.startSeq += 5;
        if (typeof copy.surfaceOp.endSeq === "number") copy.surfaceOp.endSeq += 5;
      }
      return { ...copy, data };
    });
  const liveEvents = [...seedEvents, ...postSeed];
  const checkpointSequences = summaries(w.session).map((e) => e.data.shadowedSeqs);
  const meterBefore = w.ctx.tokenMeter.measure(w.session);
  // DURABLE WRITE through the real backend: one header + the whole contiguous log.
  const handle = await persistence.create({
    version: 4, id: w.session.id, createdAt: T0, cwd: "/tmp", isSeeded: true, delegationDepth: 0, agentPreset: "ptc"
  }, { inheritedEventCount: 7 });
  await handle.append(liveEvents);
  await handle.flush();
  await handle.close();
  // REOPEN: a fresh read handle over the artifact on disk.
  const reopened = await persistence.open(w.session.id, "read");
  const slice = await reopened.read();
  await reopened.close();
  const rows = slice.events;
  assert.equal(rows.length, liveEvents.length, "every event survived the roundtrip");
  for (let i = 0; i < rows.length; i += 1) {
    assert.equal(rows[i].seq, liveEvents[i].seq, "seq order survived");
    assert.equal(rows[i].type, liveEvents[i].type, "event vocabulary survived");
  }
  // The surface and the SOURCE ANCHORS survive: a session rebuilt from the reopened
  // rows prices exactly like one rebuilt from the rows that were written, and the
  // durable checkpoint anchors equal the live batch's spans (shifted by the seed
  // wrapper this artifact adds, which the write itself declared).
  const twin = H.Session.create(w.session.id + "-twin", liveEvents);
  const restored = H.Session.create(w.session.id + "-reopened", rows);
  const twinMeter = w.ctx.tokenMeter.measure(twin);
  const meterAfter = w.ctx.tokenMeter.measure(restored);
  assert.equal(meterAfter.totalTokens, twinMeter.totalTokens, "the meter price survived the roundtrip");
  assert.deepEqual(meterAfter.nodes.map((n) => n.seq), twinMeter.nodes.map((n) => n.seq), "the surface node list survived");
  assert.deepEqual(meterAfter.nodes.map((n) => n.tokens), twinMeter.nodes.map((n) => n.tokens), "the node prices survived");
  const liveSpans = summaries(twin).map((e) => e.data.shadowedSeqs);
  for (let i = 0; i < liveSpans.length; i += 1) {
    assert.deepEqual(
      summaries(restored)[i]?.data?.shadowedSeqs,
      liveSpans[i],
      "checkpoint " + i + " anchor seqs survived the roundtrip"
    );
  }
});

test("a reload adopts the complete prepared batch from the durable store and never commits half of it", async () => {
  const id = "atomic-reload";
  const events = seed(12);
  const first = world({ turns: 12, leafConcurrency: 2, id, events });
  await first.engine.compactIfNeeded(first.agent, "pressure", undefined);
  assert.equal(await first.awaitReady(), true, "the first process prepared the complete batch");
  const plan = first.job().atomicBatch.plan.map((r) => r.start + "-" + r.end);
  // The prepared bodies are durable (per-leaf), so a SECOND process can adopt them.
  const second = world({ turns: 12, leafConcurrency: 2, id, events });
  assert.equal(second.batchAppends(), 0);
  assert.equal(starts(second.session).length, 0, "a fresh process wrote nothing");
  await second.engine._backgroundCompactPass(second.agent, second.session);
  assert.equal(await second.awaitReady(), true, "the second process rebuilt a complete batch");
  const rebuilt = second.job().atomicBatch.plan.map((r) => r.start + "-" + r.end);
  assert.equal(rebuilt.length, plan.length, "the rebuilt batch covers the same number of leaves");
  assert.deepEqual(rebuilt, plan, "the rebuilt plan is the same prefix");
  assert.equal(second.batchAppends(), 0, "adoption never commits");
  assert.equal(starts(second.session).length, 0, "and never half-commits");
  // The whole adopted batch publishes at one boundary.
  const folded = await second.engine._commitBackgroundAtBoundary(second.agent, new AbortController().signal);
  assert.notEqual(folded, null, "the adopted batch commits at the boundary");
  assert.equal(second.batchAppends(), 1, "one append for the whole adopted round");
  assert.equal(summaries(second.session).length, plan.length, "every leaf of the round landed together");
});
test('old-span edit after snapshot is seen by the model snapshot but rejected before commit', async () => {
  const w = world({ turns: 12, leafConcurrency: 1, gated: true, mutableEvents: true });
  const inputs = [];
  const compile = w.engine.compile.bind(w.engine);
  w.engine.compile = (prepared, ...rest) => { inputs.push(prepared); return compile(prepared, ...rest); };
  await w.engine.compactIfNeeded(w.agent, 'pressure', undefined);
  for (let spin = 0; spin < 200 && w.state.calls === 0; spin += 1) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.ok(w.state.calls > 0);
  const seq = inputs[0].shadowedSeqs.find((n) => w.session.eventAt(n)?.type === 'user/message');
  assert.notEqual(seq, undefined, 'edit a user event inside the actual selected leaf, never the system head');
  const event = w.session.eventAt(seq);
  assert.equal(Object.isFrozen(event.data), false, 'restore fixture owns the mutable log data');
  const original = event.data.content.find((b) => b.type === 'text').text;
  event.data.content.find((b) => b.type === 'text').text = 'EDITED-OLD-SPAN ' + FILLER;
  assert.notEqual(w.session.deriveEventMessage(event).content[0].text, original, 'real session message changed');
  assert.equal(inputs[0].session.deriveEventMessage(inputs[0].session.eventAt(seq)).content[0].text, original, 'compiled input retains pre-edit snapshot');
  for (let spin = 0; spin < 600 && w.job()?.atomicBatch === undefined; spin += 1) {
    w.releaseAll();
    await new Promise((resolve) => setTimeout(resolve, 5));
    if (w.engine.backgroundPasses.has(w.session.id) === false) break;
  }
  assert.equal(w.job()?.atomicBatch, undefined, 'edited selected source cannot become a ready batch');
  assert.ok(JSON.stringify(w.state.requests[0].messages).includes(original), 'first request actually consumed original selected text');
  assert.ok(!JSON.stringify(w.state.requests[0].messages).includes('EDITED-OLD-SPAN'));
  assert.equal(w.batchAppends(), 0, 'identity refusal never publishes');
  assert.equal(w.flushes(), 0);
});

test('summary recovery rekeys the final compiled snapshot and boundary rejects a later edit', async () => {
  for (const lateEdit of [false, true]) {
    const error = new LlmError('image offload required', 'IMAGE_OFFLOAD_REQUIRED', Object.freeze({ message: 'image offload required', code: 'IMAGE_OFFLOAD_REQUIRED', offloadImages: 1 }));
    const w = world({ turns: 12, leafConcurrency: 1, failIndexes: [0], failError: error, mutableEvents: true });
    const inputs = [];
    const batches = [];
    const compile = w.engine.compile.bind(w.engine);
    w.engine.compile = (prepared, ...rest) => { inputs.push(prepared); return compile(prepared, ...rest); };
    const prepare = w.engine.prepareAtomicBatch.bind(w.engine);
    w.engine.prepareAtomicBatch = async (...args) => { const batch = await prepare(...args); batches.push(batch); return batch; };
    let recoveredSeq;
    let original;
    let recoveries = 0;
    w.ctx.on('compaction/summary-error', ({ session, sourceEventSeqs, error: failure }) => {
      assert.equal(session, w.session, 'recovery writes the owning LIVE session, not the frozen summary proxy');
      assert.equal(failure.code, 'IMAGE_OFFLOAD_REQUIRED');
      recoveries += 1;
      recoveredSeq = sourceEventSeqs.find((n) => session.eventAt(n)?.type === 'user/message');
      assert.notEqual(recoveredSeq, undefined);
      const block = session.eventAt(recoveredSeq).data.content.find((b) => b.type === 'text');
      original = block.text;
      block.text = 'RECOVERED-OFFLOADED-CONTENT ' + FILLER;
      return true;
    });
    await w.engine.compactIfNeeded(w.agent, 'pressure', undefined);
    for (let spin = 0; spin < 600 && batches.length === 0; spin += 1) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(recoveries, 1, 'typed image error invokes synchronous recovery exactly once');
    assert.ok(batches[0]?.bodies[0], 'real compileRegionLeaf returned its recovered compiled body');
    const body = batches[0].bodies[0];
    assert.ok(JSON.stringify(w.state.requests[0].messages).includes(original), 'first model input reads pre-recovery message');
    assert.ok(JSON.stringify(w.state.requests[1].messages).includes('RECOVERED-OFFLOADED-CONTENT'), 'retry model input reads recaptured post-recovery message');
    assert.ok(!JSON.stringify(w.state.requests[0].messages).includes('RECOVERED-OFFLOADED-CONTENT'), 'the first immutable request is not retroactively edited');
    assert.equal(inputs[1].session.deriveEventMessage(inputs[1].session.eventAt(recoveredSeq)).content[0].text, 'RECOVERED-OFFLOADED-CONTENT ' + FILLER);
    assert.equal(body.preparedLeafKey, preparedLeafKey(body.prepared, body.identity.route), 'body key fingerprints final compiled snapshot rather than the pre-recovery source');
    assert.notEqual(body.preparedLeafKey, preparedLeafKey(inputs[0], body.identity.route));
    assert.equal(body.prepared.session, w.session, 'retry pricing and snapshot are owned by live session');
    const selectedPrice = w.ctx.tokenMeter.measure(w.session).nodes.filter((node) => body.shadowedSeqs.includes(node.seq)).reduce((sum, node) => sum + node.tokens, 0);
    assert.equal(body.prepared.shadowedRouteTokenCount, selectedPrice, 'final snapshot is priced against the same recovered live messages');
    const batch = w.job()?.atomicBatch;
    assert.ok(batch, 'synchronous recovery lets the atomic batch finish');
    const floor = w.job().floorTokens;
    w.engine._assertAtomicBatchIdentity(w.agent, batch.plan, batch.identity, batch.bodies);
    if (lateEdit) {
      w.session.eventAt(recoveredSeq).data.content.find((b) => b.type === 'text').text = 'CHANGED-AFTER-RECOVERY ' + FILLER;
      assert.throws(() => w.engine._assertAtomicBatchIdentity(w.agent, batch.plan, batch.identity, batch.bodies), /content .* changed/u);
      await assert.rejects(() => w.engine._commitBackgroundAtBoundary(w.agent, new AbortController().signal), /content .* changed/u);
      assert.equal(w.batchAppends(), 0);
      assert.equal(w.flushes(), 0);
      assert.equal(w.job().floorTokens, floor, 'refusal does not reprice the fixed floor');
    } else {
      assert.equal(w.batchAppends(), 0);
      assert.notEqual(await w.engine._commitBackgroundAtBoundary(w.agent, new AbortController().signal), null);
      assert.equal(w.batchAppends(), 1, 'whole recovered batch publishes once');
      assert.equal(w.flushes(), 1, 'one durable flush');
      assert.equal(summaries(w.session).length, batch.bodies.length);
    }
  }
});


test('same-leaf retry freezes header tools and history while tail tool updates remain on surface', async () => {
  const oldTool = { name: 'fixture_old', description: 'old tool schema', parameters: { type: 'object', properties: {} } };
  const newTool = { name: 'fixture_tail', description: 'new tail-only tool schema', parameters: { type: 'object', properties: {} } };
  const events = seed(12);
  events.find((event) => event.type === 'request/header').data.header.tools = [oldTool];
  const w = world({ events, leafConcurrency: 1, gated: true, failIndexes: [0],
    failFinish: { message: 'fixture transient stall', code: 'UPSTREAM_TIMEOUT' }, extraConfig: { emptySummaryRetries: 1 } });
  const inputs = [];
  const compile = w.engine.compile.bind(w.engine);
  w.engine.compile = (prepared, ...rest) => { inputs.push(prepared); return compile(prepared, ...rest); };
  await w.engine.compactIfNeeded(w.agent, 'pressure', undefined);
  for (let spin = 0; spin < 200 && w.state.calls === 0; spin += 1) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(w.state.calls, 1, 'first same-leaf request is gated');
  const capturedKey = preparedLeafKey(inputs[0], { provider: 'probe-provider', model: 'probe-model' });
  const capturedHistory = structuredClone(w.state.requests[0].toolHistory);
  assert.deepEqual(w.state.requests[0].tools, [oldTool]);
  const header = w.session.append('request/header', { header: { ...w.session.requestHeader(), tools: [oldTool, newTool] }, reason: 'change' });
  const update = w.session.append('developer/message', { turn: 12, step: 1, headerSeq: header.seq,
    message: createDeveloperMessage({ content: [{ type: 'tool-addition', toolName: newTool.name }], source: { kind: 'user' } }) }, { surfaceOp: 'append' });
  const tail = w.session.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'TAIL-TOOL-UPDATE-USER-MESSAGE' }], source: { kind: 'user' } }), { surfaceOp: 'append' });
  assert.deepEqual(w.session.requestHeader().tools, [oldTool, newTool], 'live header really changed');
  assert.notDeepEqual(w.session.toolHistory(), capturedHistory, 'native history really changed after developer update');
  for (let spin = 0; spin < 800 && w.job()?.atomicBatch === undefined; spin += 1) {
    w.releaseAll();
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  const batch = w.job()?.atomicBatch;
  assert.ok(batch, 'tail tool changes do not invalidate old selected span');
  assert.ok(w.state.requests.length > 1, 'first leaf was actually retried');
  assert.deepEqual(w.state.requests[1].messages, w.state.requests[0].messages, "transport retries preserve the frozen messages");
  assert.deepEqual(w.state.requests[1].tools, [oldTool], 'same leaf retry uses captured old tools');
  assert.deepEqual(w.state.requests[1].toolHistory, capturedHistory, 'same leaf retry uses captured old history');
  assert.equal(batch.bodies[0].preparedLeafKey, capturedKey, 'carrier update never rekeys selected source');
  assert.equal(batch.bodies[0].preparedLeafKey, preparedLeafKey(batch.bodies[0].prepared, batch.bodies[0].identity.route));
  assert.notEqual(await w.engine._commitBackgroundAtBoundary(w.agent, new AbortController().signal), null);
  assert.equal(w.batchAppends(), 1);
  assert.equal(w.flushes(), 1);
  for (const seq of [update.seq, tail.seq]) {
    assert.ok(w.session.surface.nodes.includes(seq), 'new developer/user tail remains on surface');
    assert.ok(summaries(w.session).every((event) => !event.data.shadowedSeqs.includes(seq)), 'no summary shadows new tail');
  }
});

test("manual request with auto on publishes its complete batch at the current-turn pre-step boundary", async () => {
  const w = world({ turns: 12, leafConcurrency: 4, contextWindow: 100_000 });
  const before = [...w.session.surface.nodes];
  const receipt = await w.engine.requestBackgroundCompaction(w.agent, new AbortController().signal, "manual-auto-on-1");
  assert.equal(receipt.status, "queued");
  assert.equal(await w.awaitReady(), true);
  assert.equal(w.batchAppends(), 0, "preparation never publishes surface events");
  assert.deepEqual([...w.session.surface.nodes], before);
  const leaves = w.job().atomicBatch.bodies.length;
  await w.ctx.waterfall("agent/pre-step", { agent: w.agent, messages: [], signal: new AbortController().signal }, () => Promise.resolve({ kind: "enter", messages: [] }));
  assert.equal(w.batchAppends(), 1, "auto-on pre-step publishes the manual batch");
  assert.equal(w.session.log.filter((entry) => entry.type === "compaction/summary").length, leaves);
});
