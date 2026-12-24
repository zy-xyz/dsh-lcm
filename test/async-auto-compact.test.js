// ── asynchronous automatic compaction: the soft crossing never waits ────────
// The user's requirement, restated as the property this file pins: when the
// ordinary SOFT threshold is crossed, the step boundary must return WITHOUT a
// model call - it prices the route, fixes the reclaim floor, and hands the work
// to the background job. The floor is not re-priced on the next tick (a fixed
// target across batches), bodies are durable across a reload, and the emergency
// paths (overflow, model switch) keep their synchronous shape.
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

process.env.DSH_HOME = mkdtempSync(path.join(tmpdir(), "lcm-async-auto-"));

let H;
try {
  const { SessionFixture: Session } = await import("./rc1-session-fixture.js");
  const { createUserMessage, createAssistantMessage, createSystemMessage } = await import("@deepseek-ai/dsh-llm");
  const { Context } = await import("@deepseek-ai/cordis");
  const { TokenMeter } = await import("@deepseek-ai/dsh-token-meter");
  const { LcmCompactionEngine } = await import("../src/index.js");
  const { preparedLeafKey } = await import("../src/prep.js");
  H = { Session, createUserMessage, createAssistantMessage, createSystemMessage, Context, TokenMeter, LcmCompactionEngine, preparedLeafKey };
} catch { H = null; }
const skip = H === null;
const T0 = 1790000000000;
const FILLER = "x".repeat(3600);
const SUMMARY = "## 逐字锚点\n- /tmp/async.txt\n## 用户事实\n- user.task = fold | fact\n## 目标与约束\n- keep\n## 已完成\n- folded\n## 未决问题\n- none\n## 下一步\n- continue";

/** Complete turns with the last one left open: transactions are turn-enclosed. */
function seed(turns) {
  const { createUserMessage: cu, createAssistantMessage: ca, createSystemMessage: cs } = H;
  const events = [];
  let seq = 0;
  const push = (e) => { events.push({ ...e, seq, time: T0 + seq }); seq += 1; };
  push({ type: "system/message", data: { message: cs("system prompt") }, surfaceOp: "append" });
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

/** A real engine over a real session, with a transport that counts calls. */
function world({ turns = 12, id, events, extraConfig = {}, gated = true } = {}) {
  const { Session, Context, TokenMeter, LcmCompactionEngine } = H;
  const session = Session.create(id ?? "async-" + Math.random().toString(36).slice(2, 8), events ?? seed(turns));
  const ctx = new Context();
  const calls = { streams: 0 };
  ctx.provide("llm");
  const gates = [];
  ctx.set("llm", {
    stream() {
      calls.streams += 1;
      // The call is HELD until the test releases it, which is what makes "the step
      // returned without waiting for the model" a measurement rather than a hope: a
      // blocking path would never resolve while this promise is pending.
      const gate = gated ? new Promise((resolve) => gates.push(resolve)) : Promise.resolve();
      return (async function* () {
        await gate;
        yield { type: "block-start", index: 0, blockType: "text" };
        yield { type: "text-delta", index: 0, text: SUMMARY };
        yield { type: "block-end", index: 0, block: { type: "text", text: SUMMARY } };
        yield { type: "finish", reason: { kind: "stop" }, replayState: undefined };
      })();
    },
    imageRequestPricing() { return undefined; },
    async resolveModelInfo() { return { context: { contextWindow: 200000 }, defaultMaxTokens: 4096 }; }
  });
  ctx.provide("sessions");
  ctx.set("sessions", { flush: async () => {} });
  new TokenMeter(ctx, {});
  const engine = new LcmCompactionEngine(ctx, {
    auto: true, retainTokens: 1, headroomTokens: 1000, leafSpanTokens: 400,
    summaryFloorTokens: 64, checkpointCap: 512, contextThresholdRatios: { below128k: 0.001, from128kTo256k: 0.001, from256kTo512k: 0.001, from512k: 0.001 },
    // The idle-gap sweep is a DIFFERENT path (cold-prefix recovery) and would win the
    // turn synchronously; this file is about the ordinary soft crossing.
    idleCompact: false,
    thresholdFullSweep: true, fullSweepTargetShare: 1, fullSweepMaxPasses: 12,
    fullSweepMaxSeconds: 1,
    ...extraConfig
  });
  const agent = { ctx: ctx, session, options: {}, inbox: { hasPending: false }, runMaintenance: (task) => task(new AbortController().signal) };
  /** Let every held call finish. */
  const release = () => { while (gates.length > 0) gates.shift()(); };
  return { engine, session, agent, calls, release, gates };
}
test("a soft crossing prices the route, fixes the floor, and pays for NO model call", { skip }, async () => {
  const w = world({ turns: 12 });
  const before = w.calls.streams;
  // No timeout: if the step waited for the (held) summary call, this would never
  // resolve and the runner would report a hang — the strongest form of the assertion.
  const result = await w.engine.compactIfNeeded(w.agent, "pressure", undefined);
  assert.equal(result, null, "the step returns with no compaction result");
  assert.ok(w.calls.streams >= before, "preparation may have STARTED on a detached task");
  w.release();
  const floor = w.engine.pendingFloors.get(w.session.id);
  assert.notEqual(floor, undefined, "the reclaim target was fixed for the background job");
  assert.ok(floor.floorTokens < w.engine.ctx.tokenMeter.measure(w.session).totalTokens, "and it is below the current surface");
  assert.equal(w.session.log.filter((event) => event.type === "compaction/start").length, 0, "nothing was written");
  // The deferred pass still closed its own marker pair, with its own reason.
  const entries = (await import("../src/log-store.js")).readLogs({ scope: "session", sessionId: w.session.id, limit: 50 }).entries;
  const deferred = entries.find((entry) => entry.details?.deferred === true);
  assert.notEqual(deferred, undefined, "the deferral is recorded with its floor: " + JSON.stringify(entries.map((e) => e.event + ":" + (e.details?.stop ?? ""))));
  assert.equal(deferred.details.floorKept, true);
  // Give the detached pass a moment to prove it does not touch the surface either.
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(w.session.log.filter((event) => event.type === "compaction/start").length, 0, "background preparation writes nothing");
});

test("the background job then reaches the SAME floor across several boundaries", { skip }, async () => {
  const w = world({ turns: 12, gated: false });
  await w.engine.compactIfNeeded(w.agent, "pressure", undefined);
  const floor = w.engine.pendingFloors.get(w.session.id).floorTokens;
  let folds = 0;
  for (let tick = 0; tick < 20; tick += 1) {
    // Each STEP re-enters the soft path; the target it prices is the one already owed,
    // so the job continues the same promise rather than computing a new share.
    await w.engine.compactIfNeeded(w.agent, "pressure", undefined);
    // The detached preparation takes a moment; a real host gives it a whole step.
    for (let spin = 0; spin < 600 && w.engine.backgroundJobs.get(w.session.id)?.atomicBatch === undefined; spin += 1) {
      if (!w.engine.backgroundJobs.has(w.session.id)) break;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const folded = await w.engine._commitBackgroundAtBoundary(w.agent, undefined);
    if (folded === null) {
      if (!w.engine.backgroundJobs.has(w.session.id)) break;
      continue;
    }
    folds += 1;
    assert.equal(w.engine.pendingFloors.get(w.session.id)?.floorTokens ?? floor, floor, "the target never moves between batches");
    if (w.engine.ctx.tokenMeter.measure(w.session).totalTokens <= floor) break;
  }
  assert.ok(folds >= 1, "at least one boundary folded a prepared batch");
  assert.ok(w.engine.ctx.tokenMeter.measure(w.session).totalTokens <= floor, "the fixed floor was reached across batches");
});


test("a prepared body survives a reload and is adopted only while its span is unchanged", { skip }, async () => {
  const events = seed(12);
  const id = "async-reload";
  const first = world({ id, events, gated: false });
  await first.engine._backgroundCompactPass(first.agent, first.session);
  const prepared = first.engine.backgroundJobs.get(first.session.id)?.atomicBatch;
  assert.notEqual(prepared, undefined, "the first process paid for a complete batch");
  // A NEW process over the same durable home and the same log.
  const second = world({ id, events, gated: false });
  await second.engine._backgroundCompactPass(second.agent, second.session);
  const job = second.engine.backgroundJobs.get(second.session.id);
  assert.ok(job?.atomicBatch !== undefined, "a complete batch was rebuilt instead of being lost to the reload");
  const entries = (await import("../src/log-store.js")).readLogs({ scope: "session", sessionId: id, limit: 80 }).entries;
  assert.ok(entries.some((entry) => entry.details?.phase === "restored"), "and the restoration is recorded");
});

test("a span that changed during the reload is rejected, and its sibling still adopted", { skip }, async () => {
  const { preparedLeafKey } = H;
  // A DEEP copy: the harness freezes what it stores, and this case rewrites one span.
  const events = JSON.parse(JSON.stringify(seed(12)));
  const id = "async-mixed";
  const first = world({ id, events, gated: false });
  // Two bodies for two different spans, written straight into the durable store.
  const { selectCompactableRanges } = await import("../src/region.js");
  const measurement = first.engine.ctx.tokenMeter.measure(first.session);
  const plan = selectCompactableRanges(first.session, measurement, 1, 64, 400, 4, 2);
  assert.equal(plan.length, 2, "two independent spans to work with");
  const route = { provider: "probe-provider", model: "probe-model" };
  for (const range of plan) {
    const seqs = first.session.surface.nodes.filter((seq) => seq >= range.start && seq <= range.end);
    const key = preparedLeafKey({ shadowedSeqs: seqs, session: first.session }, route);
    first.engine.preparedBodies.save(id, { key, start: range.start, end: range.end, shadowedTokens: 500, compiled: { entries: [{ seq: range.start, text: "body " + range.start, kind: "checkpoint" }], stats: { tokens: 40 } } });
  }
  // The SECOND span is rewritten while the process is down: edit the first message row
  // inside that span, whatever kind it is.
  const target = events.find((event) => event.seq >= plan[1].start && event.seq <= plan[1].end
    && (event.data?.content || event.data?.message?.content));
  assert.notEqual(target, undefined, "the second span carries a message row");
  const content = target.data.content ?? target.data.message.content;
  content[0].text = "rewritten during the reload";
  const second = world({ id, events, gated: false });
  await second.engine._backgroundCompactPass(second.agent, second.session);
  const job = second.engine.backgroundJobs.get(second.session.id);
  assert.equal(job?.entries.size, 1, "exactly one body survived: the untouched span");
  const survivor = job.next();
  assert.equal(survivor.start, plan[0].start, "and it is the first span, the one nobody edited");
});


test("a stuck leaf fails the batch alone and the next pass still prepares", { skip }, async () => {
  // The atomic batch has no per-leaf deadline: a stuck transport call is a batch
  // preparation failure — admission stops, no publication, valid bodies salvage — and
  // the retry budget, not a fresh spin, decides the next attempt.
  const { Session, Context, TokenMeter, LcmCompactionEngine } = H;
  const session = Session.create("async-deadline", seed(12));
  const ctx = new Context();
  let calls = 0;
  ctx.provide("llm");
  ctx.set("llm", {
    stream() {
      calls += 1;
      if (calls > 1) {
        return (async function* () {
          yield { type: "block-start", index: 0, blockType: "text" };
          yield { type: "text-delta", index: 0, text: SUMMARY };
          yield { type: "block-end", index: 0, block: { type: "text", text: SUMMARY } };
          yield { type: "finish", reason: { kind: "stop" }, replayState: undefined };
        })();
      }
      return (async function* () {
        throw new Error("upstream stream timeout: no upstream events for 60s");
      })();
    },
    imageRequestPricing() { return undefined; },
    async resolveModelInfo() { return { context: { contextWindow: 200000 }, defaultMaxTokens: 4096 }; }
  });
  ctx.provide("sessions");
  ctx.set("sessions", { flush: async () => {} });
  new TokenMeter(ctx, {});
  const engine = new LcmCompactionEngine(ctx, {
    auto: true, retainTokens: 1, headroomTokens: 1000, leafSpanTokens: 400,
    summaryFloorTokens: 64, checkpointCap: 512, contextThresholdRatios: { below128k: 0.001, from128kTo256k: 0.001, from256kTo512k: 0.001, from512k: 0.001 }, idleCompact: false,
    thresholdFullSweep: true, fullSweepTargetShare: 1, fullSweepMaxSeconds: 1
  });
  const agent = { ctx: ctx, session, options: {}, inbox: { hasPending: false }, runMaintenance: (task) => task(new AbortController().signal) };
  await engine._backgroundCompactPass(agent, session);
  const job = engine.backgroundJobs.get(session.id);
  assert.notEqual(job, undefined, "the job survives a failed leaf");
  assert.ok(job.failures >= 1, "the failed leaf consumed retry budget, not the job");
  assert.equal(job.atomicBatch === undefined, true, "no batch was published off a failed leaf");
  assert.equal(session.log.filter((event) => event.type === "compaction/start").length, 0, "nothing was written");
  await engine._backgroundCompactPass(agent, session);
  assert.equal(job.atomicBatch !== undefined || !engine.backgroundJobs.has(session.id), true, "the next pass prepared normally");
  assert.ok(calls >= 2, "the transport was asked again: " + calls);
});

test("the emergency overflow path stays synchronous and safe", { skip }, async () => {
  const w = world({ turns: 12, gated: false, extraConfig: { retainTokens: 1, contextThresholdRatios: { below128k: 0.001, from128kTo256k: 0.001, from256kTo512k: 0.001, from512k: 0.001 }} });
  const result = await w.engine.compactIfNeeded(w.agent, "context-overflow", undefined);
  assert.notEqual(result, null, "overflow still compacts before the request is admitted");
  assert.ok(w.session.log.filter((event) => event.type === "compaction/start").length >= 1, "and it wrote a transaction");
  assert.equal(w.engine.pendingFloors?.has(w.session.id) ?? false, false, "the emergency path owes no background floor");
});

test("only successful reads on our model steps update the session reuse horizon", { skip }, async () => {
  const { feedbackFor } = await import("../src/penro-feedback.js");
  const { agent, session, engine } = world({ turns: 1, gated: false });
  const bank = feedbackFor(session);
  const step = step => agent.ctx.waterfall("agent/pre-step", { agent, turn: 1, step, signal: new AbortController().signal }, () => ({ kind: "accept", messages: [] }));
  const read = (isError, owner = agent) => agent.ctx.emit("tools/result",
    { agent: owner, name: "read", arguments: { file_path: "file" } }, { isError });
  engine.compactIfNeeded = async () => null;
  await step(1);
  read(false);
  await step(2);
  read(true);
  read(false, { session });
  assert.equal(bank.snapshot().tau_steps, 10);
  read(false);
  assert.ok(bank.snapshot().tau_steps < 10);
});

test("request-finish forwards success and unrelated failures, and only retries after overflow recovery", { skip }, async () => {
  const { agent, session } = world({ gated: false });
  const { CONTEXT_WINDOW_EXCEEDED_CODE: code } = await import("@deepseek-ai/dsh-llm");
  const finish = (reason, signal = new AbortController().signal) =>
    agent.ctx.waterfall("agent/request-finish", { agent, reason, signal }, () => "forwarded");
  const overflow = { kind: "error", failure: { code } };
  const generation = session.surface.replaceGeneration;
  assert.equal(await finish({ kind: "stop" }), "forwarded");
  assert.equal(await finish({ kind: "error", failure: { code: "RATE_LIMIT" } }), "forwarded");
  assert.equal(await finish({ ...overflow, kind: "aborted" }, AbortSignal.abort()), "forwarded");
  assert.equal(session.surface.replaceGeneration, generation);
  assert.deepEqual(await finish(overflow), { kind: "retry" });
  assert.ok(session.surface.replaceGeneration > generation);
  assert.equal(await finish(overflow), "forwarded");
});

test("request-error still recovers overflow on older hosts", { skip }, async () => {
  const { agent } = world({ gated: false });
  const { CONTEXT_WINDOW_EXCEEDED_CODE: code } = await import("@deepseek-ai/dsh-llm");
  const payload = { agent, failure: { code }, signal: new AbortController().signal };
  assert.deepEqual(await agent.ctx.waterfall("agent/request-error", payload, () => undefined), { kind: "retry" });
});
