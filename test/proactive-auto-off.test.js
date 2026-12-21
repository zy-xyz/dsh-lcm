// ── model-requested commits with `auto` off: they must still be consumed ────
// `lcm_compact commit` only QUEUES a body (`commit_scheduled`); the surface is
// written at a safe boundary. With `auto` on, the automatic pre-step and idle
// listeners consume it. With `auto` off those listeners were never registered, so
// a body the model asked to commit stayed queued forever — the turn that asked
// for it was the last one. These tests pin the two boundaries that close that gap:
// the owned pre-step and the idle gate, plus the guards that must keep a body
// queued rather than burning it (abort, open turn, flush latch, foreign owner).
import assert from "node:assert/strict";
import test from "node:test";

let harness;
try {
  const { SessionFixture: Session } = await import("./rc1-session-fixture.js");
  const { createUserMessage, createAssistantMessage, createSystemMessage } = await import("@deepseek-ai/dsh-llm");
  const { Context } = await import("@deepseek-ai/cordis");
  const { TokenMeter } = await import("@deepseek-ai/dsh-token-meter");
  const { LcmCompactionEngine } = await import("../src/index.js");
  harness = { Session, createUserMessage, createAssistantMessage, createSystemMessage, Context, TokenMeter, LcmCompactionEngine };
} catch {
  harness = null;
}
const skipReal = harness === null;
const T0 = 1790000000000;
const FILLER = "x".repeat(900);
const SUMMARY = "## 逐字锚点\n- /tmp/proactive-auto-off.txt\n## 用户事实\n- user.task = compact | fact\n## 目标与约束\n- keep working\n## 已完成\n- folded\n## 未决问题\n- none\n## 下一步\n- continue";

/** A real log; `closed` ends the last turn, `open` leaves it open like a live turn. */
function seedTurns(turns, closed) {
  const { createUserMessage, createAssistantMessage, createSystemMessage } = harness;
  const seed = [];
  let seq = 0;
  const push = (event) => {
    seed.push({ ...event, seq, time: T0 + seq });
    seq += 1;
  };
  push({ type: "system/message", data: { message: createSystemMessage("system prompt for the auto-off probe") }, surfaceOp: "append" });
  push({ type: "request/header", data: { header: { config: { provider: "probe-provider", model: "probe-model", maxTokens: 1024 } }, reason: "initial" } });
  for (let turn = 1; turn <= turns; turn += 1) {
    push({ type: "turn/start", data: { turn: turn } });
    push({ type: "user/message", data: createUserMessage({ content: [{ type: "text", text: "question " + turn + " " + FILLER }], source: { kind: "user" } }), surfaceOp: "append" });
    push({ type: "step/start", data: { turn: turn, step: 1 } });
    push({
      type: "assistant/message",
      data: {
        message: createAssistantMessage({ content: [{ type: "text", text: "answer " + turn + " " + FILLER }], source: { kind: "model", provider: "probe-provider", model: "probe-model" } }),
        turn: turn,
        step: 1,
        stream: []
      },
      surfaceOp: "append"
    });
    push({ type: "step/end", data: { turn: turn, step: 1 } });
    if (turn < turns || closed) push({ type: "turn/end", data: { turn: turn } });
  }
  return seed;
}

/** A real session, meter and engine with only the transport stubbed. */
function world({ turns = 6, closed = false, auto = false } = {}) {
  const { Session, Context, TokenMeter, LcmCompactionEngine } = harness;
  const id = "session-auto-off-" + Math.random().toString(36).slice(2, 8);
  const session = Session.create(id, seedTurns(turns, closed));
  const ctx = new Context();
  const flushes = { count: 0, fail: false };
  ctx.provide("llm");
  ctx.set("llm", {
    stream() {
      return (async function* () {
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
  ctx.set("sessions", {
    flush: async () => {
      flushes.count += 1;
      if (flushes.fail) {
        const error = new Error("simulated durability failure");
        error.code = "persistence";
        throw error;
      }
    }
  });
  const meter = new TokenMeter(ctx, {});
  const engine = new LcmCompactionEngine(ctx, {
    auto,
    retainTokens: 1,
    leafSpanTokens: 400,
    summaryFloorTokens: 64,
    checkpointCap: 512,
    contextThresholdRatios: { below128k: 0.9, from128kTo256k: 0.9, from256kTo512k: 0.9, from512k: 0.9 },
    idleCompact: false
  });
  const agent = { ctx: ctx, session, options: {}, inbox: { hasPending: false }, runMaintenance: (task) => task(new AbortController().signal) };
  const starts = () => session.log.filter((event) => event.type === "compaction/start").length;
  const checkpoints = () => session.log.filter((event) => event.type === "user/message" && event.data?.source?.kind === "compact-checkpoint").length;
  const preStep = (signal = new AbortController().signal) =>
    ctx.waterfall("agent/pre-step", { agent, messages: [], signal }, () => Promise.resolve({ kind: "enter", messages: [] }));
  const idle = () => ctx.emit("agent/status", { agent, status: "idle" });
  return { engine, session, agent, ctx, meter, flushes, starts, checkpoints, preStep, idle };
}

/** Wait until a job reaches a state, without a tight polling loop. */
async function until(manager, session, jobId, wanted, attempts = 80) {
  for (let index = 0; index < attempts; index += 1) {
    const payload = manager.status(session, jobId);
    if (payload.state === wanted) return payload;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return manager.status(session, jobId);
}

/** Offer, prepare and commit one span; the job ends `commit_scheduled`. */
async function scheduleCommit(w) {
  const before = w.starts();
  const offer = await w.engine.lcmCompact({ action: "offer" }, { agent: w.agent });
  assert.equal(offer.state, "offered");
  assert.ok(offer.candidates.length > 0, "the seeded session has a compactable prefix");
  const applied = await w.engine.lcmCompact(
    { action: "apply", request_id: "req-" + Math.random().toString(36).slice(2, 8), candidate_id: offer.candidates[0].candidate_id },
    { agent: w.agent }
  );
  assert.equal(applied.state, "preparing");
  const ready = await until(w.engine.proactive, w.session, applied.job_id, "ready");
  assert.equal(ready.state, "ready", "the background summary finished");
  const scheduled = await w.engine.lcmCompact({ action: "commit", job_id: applied.job_id }, { agent: w.agent });
  assert.equal(scheduled.state, "commit_scheduled");
  assert.equal(w.starts(), before, "the tool call itself writes nothing");
  return applied.job_id;
}

test("auto off: a scheduled commit is consumed at the next owned pre-step", { skip: skipReal }, async () => {
  const w = world({ auto: false });
  const jobId = await scheduleCommit(w);
  await w.preStep();
  const settled = w.engine.proactive.status(w.session, jobId);
  assert.equal(settled.state, "committed", "the pre-step boundary consumed the queued body");
  assert.equal(w.starts(), 1, "exactly one transaction");
  assert.equal(w.checkpoints(), 1, "exactly one checkpoint");
  assert.equal(w.engine.proactive.hasScheduled(w.session.id), false, "nothing stays queued");
  await w.preStep();
  assert.equal(w.starts(), 1, "a second boundary has nothing left to consume");
});

test("auto off: an aborted pre-step leaves the body queued for a live turn", { skip: skipReal }, async () => {
  const w = world({ auto: false });
  const jobId = await scheduleCommit(w);
  const controller = new AbortController();
  controller.abort();
  await w.preStep(controller.signal);
  assert.equal(w.engine.proactive.status(w.session, jobId).state, "commit_scheduled", "an aborted step does not spend the body");
  assert.equal(w.starts(), 0);
  assert.equal(w.engine.proactive.hasScheduled(w.session.id), true);
  await w.preStep();
  assert.equal(w.engine.proactive.status(w.session, jobId).state, "committed");
});

test("auto off: the idle gate commits a queued body when no turn is open", { skip: skipReal }, async () => {
  const w = world({ auto: false, closed: true });
  const jobId = await scheduleCommit(w);
  w.idle();
  const settled = await until(w.engine.proactive, w.session, jobId, "committed");
  assert.equal(settled.state, "committed", "idle consumed the body with no following turn");
  assert.equal(w.starts(), 1, "exactly one transaction");
  assert.equal(w.checkpoints(), 1);
  assert.equal(w.engine.proactive.hasScheduled(w.session.id), false);
});

test("auto off: an idle gate with an open turn leaves the body queued", { skip: skipReal }, async () => {
  const w = world({ auto: false, closed: false });
  const jobId = await scheduleCommit(w);
  w.idle();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(w.engine.proactive.status(w.session, jobId).state, "commit_scheduled", "an open turn is not a commit boundary");
  assert.equal(w.starts(), 0);
  assert.equal(w.engine.proactive.hasScheduled(w.session.id), true);
  await w.preStep();
  assert.equal(w.engine.proactive.status(w.session, jobId).state, "committed", "the next pre-step still consumes it");
});

test("auto off: a latched durability failure keeps the body queued until a probe clears", { skip: skipReal }, async () => {
  const w = world({ auto: false });
  const jobId = await scheduleCommit(w);
  w.engine._latchFlushFailure(w.session, new Error("simulated durability failure"));
  w.flushes.fail = true;
  await w.preStep();
  assert.equal(w.engine.proactive.status(w.session, jobId).state, "commit_scheduled", "the latch keeps the body queued");
  assert.equal(w.starts(), 0);
  w.flushes.fail = false;
  await w.preStep();
  assert.equal(w.engine._flushLatched(w.agent), false, "the probe cleared the latch");
  assert.equal(w.engine.proactive.status(w.session, jobId).state, "committed", "the same boundary then consumes the body");
});

test("auto on: the automatic boundary consumes the body exactly once", { skip: skipReal }, async () => {
  const w = world({ auto: true, closed: true });
  const jobId = await scheduleCommit(w);
  w.idle();
  const settled = await until(w.engine.proactive, w.session, jobId, "committed");
  assert.equal(settled.state, "committed", "the automatic idle listener consumed it");
  const after = w.starts();
  await w.preStep();
  assert.equal(w.starts(), after, "no second transaction after the body was committed");
  assert.equal(w.engine.proactive.status(w.session, jobId).state, "committed");
});

test("auto off to on: the hot toggle keeps one consumer per boundary", { skip: skipReal }, async () => {
  const w = world({ auto: false, closed: true });
  w.engine.applyConfig({ auto: true });
  const jobId = await scheduleCommit(w);
  w.idle();
  const settled = await until(w.engine.proactive, w.session, jobId, "committed");
  assert.equal(settled.state, "committed", "the automatic idle listener took over after the toggle");
  const after = w.starts();
  w.idle();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(w.starts(), after, "the manual idle listener yields while auto is on");
  w.engine.applyConfig({ auto: false });
  const second = await scheduleCommit(w);
  w.idle();
  const settledAgain = await until(w.engine.proactive, w.session, second, "committed");
  assert.equal(settledAgain.state, "committed", "the manual idle listener resumes after switching auto off");
});
test("auto off: a busy status and a foreign owner leave the body queued", { skip: skipReal }, async () => {
  const w = world({ auto: false, closed: true });
  const jobId = await scheduleCommit(w);
  w.ctx.emit("agent/status", { agent: w.agent, status: "running" });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(w.engine.proactive.status(w.session, jobId).state, "commit_scheduled", "a non-idle status is not a boundary");
  // The production shape: another engine row owns another scope, and both scopes hear
  // the root's events. The foreign engine's idle gate must not spend this session's body.
  const foreignScope = w.ctx.isolate("compaction");
  const foreignEngine = new harness.LcmCompactionEngine(foreignScope, {
    auto: false,
    retainTokens: 1,
    leafSpanTokens: 400,
    summaryFloorTokens: 64,
    checkpointCap: 512,
    contextThresholdRatios: { below128k: 0.9, from128kTo256k: 0.9, from256kTo512k: 0.9, from512k: 0.9 },
    idleCompact: false
  });
  const foreign = { ctx: foreignScope, session: w.session, options: {}, inbox: { hasPending: false }, runMaintenance: (task) => task(new AbortController().signal) };
  assert.equal(w.engine.ownsAgent(foreign), false, "the second scope is not this engine's");
  assert.equal(foreignEngine.ownsAgent(w.agent), false, "and this engine is not the second scope's");
  w.ctx.emit("agent/status", { agent: foreign, status: "idle" });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(w.engine.proactive.status(w.session, jobId).state, "commit_scheduled", "a foreign agent's idle gate does not consume it");
  assert.equal(w.starts(), 0);
  w.idle();
  const settled = await until(w.engine.proactive, w.session, jobId, "committed");
  assert.equal(settled.state, "committed", "the owner's idle gate still consumes it");
});
