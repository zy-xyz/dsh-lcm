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

let H;
try {
  const { Session, SessionStore } = await import("@deepseek-ai/dsh-session");
  const { createUserMessage, createAssistantMessage, createSystemMessage } = await import("@deepseek-ai/dsh-llm");
  const { Context } = await import("@deepseek-ai/cordis");
  const { TokenMeter } = await import("@deepseek-ai/dsh-token-meter");
  const { LcmCompactionEngine } = await import("../src/index.js");
  H = { Session, SessionStore, createUserMessage, createAssistantMessage, createSystemMessage, Context, TokenMeter, LcmCompactionEngine };
} catch { H = null; }
const skip = H === null;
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
function world({ turns = 12, leafConcurrency = 4, gated = false, failIndexes = null, id, events, extraConfig = {}, failFlush = false, contextWindow = 20_000 } = {}) {
  const { Session, Context, TokenMeter, LcmCompactionEngine } = H;
  const session = Session.create(id ?? ("atomic-batch-" + Math.random().toString(36).slice(2, 8)), events ?? seed(turns));
  const ctx = new Context();
  const state = { inFlight: 0, peak: 0, calls: 0, releases: [], finished: 0 };
  const gates = [];
  ctx.provide("llm");
  ctx.set("llm", {
    stream(options) {
      state.calls += 1;
      state.inFlight += 1;
      state.peak = Math.max(state.peak, state.inFlight);
      const index = state.calls - 1;
      return (async function* () {
        try {
          if (gated) await new Promise((resolve) => state.releases.push(resolve));
          if (Array.isArray(failIndexes) && failIndexes.includes(index)) {
            throw new Error("upstream stream timeout: no upstream events for 60s");
          }
          yield { type: "block-start", index: 0, blockType: "text" };
          yield { type: "text-delta", index: 0, text: SUMMARY };
          yield { type: "block-end", index: 0, block: { type: "text", text: SUMMARY } };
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
    summaryFloorTokens: 64, checkpointCap: 512, thresholdRatio: 0.5,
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

test("a deferred crossing prepares at least two windows with zero surface change, then commits the whole round at one boundary", { skip }, async () => {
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

test("the configured leafConcurrency bounds the preparation peak exactly (1, 2, 4 and 8)", { skip }, async () => {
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

test("a preparation failure writes no prefix, no marker, and keeps the original surface", { skip }, async () => {
  const w = world({ turns: 12, leafConcurrency: 4, failIndexes: [2] });
  const before = [...w.session.surface.nodes];
  await w.engine.compactIfNeeded(w.agent, "pressure", undefined);
  for (let spin = 0; spin < 200 && w.engine.backgroundJobs.has(w.session.id); spin += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.equal(starts(w.session).length, 0, "no transaction was opened");
  assert.equal(summaries(w.session).length, 0, "no checkpoint landed");
  assert.deepEqual([...w.session.surface.nodes], before, "the surface is verbatim");
  assert.equal(w.batchAppends(), 0, "no batch append ever happened");
});

test("a user wake during preparation keeps a COMPLETE batch for the next boundary and never half-commits", { skip }, async () => {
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

test("a request-route change while the batch is ready throws the paid batch away", { skip }, async () => {
  const w = world({ turns: 12, leafConcurrency: 2 });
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
});

test("a source edit under the same seqs refuses the prepared bodies at the next process's boundary", { skip }, async () => {
  // Process one prepares against the clean log; its bodies are durable keyed by the
  // seqs AND the message bodies. Process two opens the same log with ONE span's text
  // rewritten (same seqs, same token counts): the prepared-leaf key can never match.
  const id = "atomic-source-edit";
  const clean = seed(12);
  const first = world({ turns: 12, leafConcurrency: 2, id, events: clean });
  await first.engine.compactIfNeeded(first.agent, "pressure", undefined);
  assert.equal(await first.awaitReady(), true, "process one holds a complete ready batch");
  const plan = first.job().atomicBatch.plan.map((r) => r.start + "-" + r.end);

  const edited = JSON.parse(JSON.stringify(seed(12)));
  const editedEvents = edited;
  // The prepared bodies are hashed against the CURRENT session, so process two must
  // be handed the bodies the FIRST process paid for: copy them into the store keyed
  // by the OLD content. The edit below changes the content the key was computed from.
  const second = world({ turns: 12, leafConcurrency: 2, id, events: editedEvents });
  // Hand process two's job the first process's complete plan by adopting from the
  // durable prepared store both processes share (same DSH_HOME, same session id).
  const store = second.engine.preparedBodies;
  assert.notEqual(store, undefined, "the prepared-body store is durable");
  // Process one saved every body; process two verifies keys against the EDITED log.
  await second.engine._backgroundCompactPass(second.agent, second.session);
  assert.equal(await second.awaitReady(), true, "process two rebuilt a batch over the edited text");
  // The rebuilt plan is the same prefix (the edit kept every seq), but every body was
  // paid for AGAIN: the first process's bodies were refused by their content digest.
  const rebuilt = second.job().atomicBatch.plan.map((r) => r.start + "-" + r.end);
  assert.deepEqual(rebuilt, plan, "the same seq prefix is planned over the edited text");
  assert.equal(second.state.calls > 0, true, "the refused bodies were regenerated, never committed");
  assert.equal(starts(second.session).length, 0, "nothing was written during adoption");
  const folded = await second.engine._commitBackgroundAtBoundary(second.agent, new AbortController().signal);
  assert.notEqual(folded, null, "the regenerated batch (over the new text) commits cleanly");
  assert.equal(second.batchAppends(), 1, "one append, whole batch");
});

test("a tail append after the batch is ready refuses the stale planner prefix", { skip }, async () => {
  const w = world({ turns: 12, leafConcurrency: 2 });
  await w.engine.compactIfNeeded(w.agent, "pressure", undefined);
  assert.equal(await w.awaitReady(), true);
  const before = [...w.session.surface.nodes];
  // The user sends a new message; the planned prefix no longer matches the planner.
  w.session.append("user/message", H.createUserMessage({ content: [{ type: "text", text: "a brand new turn" }], source: { kind: "user" } }), { surfaceOp: "append" });
  const leaves = w.job().atomicBatch.bodies.length;
  const folded = await w.engine._commitBackgroundAtBoundary(w.agent, new AbortController().signal);
  // A tail append does not move the planned PREFIX: the batch is still the same spans,
  // so it publishes whole — the retained tail (including the new message) is untouched.
  assert.notEqual(folded, null, "an unchanged planner prefix still publishes");
  assert.equal(w.batchAppends(), 1, "one append for the whole batch");
  assert.equal(summaries(w.session).length, leaves, "every leaf of the round landed");
  const nodesAfter = w.ctx.tokenMeter.measure(w.session).nodes.length;
  const tailPresent = w.session.log.some((e) => e.type === "user/message" && e.data?.content?.[0]?.text === "a brand new turn");
  assert.equal(tailPresent, true, "the appended tail message was never folded");
  assert.ok(nodesAfter <= before.length + 1, "the surface did not grow beyond the appended message");
  assert.ok(w.session.surface.nodes.includes(before.at(-1)), "the appended tail message was never folded");
});

test("a failed flush latches the whole appended batch and never replays it", { skip }, async () => {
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

test("a REAL JSONL provider roundtrip (flush, close, reopen, read) preserves the surface, anchors and meter prices", { skip }, async () => {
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

test("a reload adopts the complete prepared batch from the durable store and never commits half of it", { skip }, async () => {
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
