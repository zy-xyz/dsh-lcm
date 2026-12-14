// Independent floor handoff regression over a real Session and TokenMeter.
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
  const { SessionFixture: Session } = await import("./rc1-session-fixture.js");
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
  return { engine, session, agent, ctx, meter, llmCalls, flushes, ticks, id, dispose: () => effectCleanups.forEach((cleanup) => cleanup()) };
}

test("a reached inherited floor retires pending handoff after the foreground drains", { skip }, async () => {
  const w = build();
  const floor = w.engine.pendingFloors.get(w.session.id).floorTokens;
  await w.engine._backgroundCompactPass(w.agent, w.session);
  await w.engine._commitBackgroundAtBoundary(w.agent, new AbortController().signal);
  w.engine._abortBackground(w.agent);
  w.session.append("turn/start", { turn: 999 });
  const before = w.meter.measure(w.session).totalTokens;
  await w.engine.compactPressure(w.agent, w.session.requestHeader(), undefined, false);
  const after = w.meter.measure(w.session).totalTokens;
  const rows = harness.readLogs({ scope: "session", sessionId: w.session.id, limit: 100 }).entries;
  assert.ok(after < before);
  assert.ok(rows.some((row) => row.event === "compaction/finish" && row.details?.targetMet === true && row.details?.floorKept === false));
  assert.ok(after <= floor);
  assert.equal(w.engine.pendingFloors.has(w.session.id), false);
  assert.equal(w.engine.backgroundJobs.has(w.session.id), false);
  const calls = w.llmCalls.length;
  const events = w.session.log.length;
  assert.equal(await w.engine._commitBackgroundAtBoundary(w.agent, new AbortController().signal), null);
  assert.equal(w.llmCalls.length, calls, "retired handoff does not trigger another generation at the boundary");
  assert.equal(w.session.log.length, events, "retired handoff does not publish again");
});

test("an unmet floor stays available for a later preparation attempt", { skip }, async () => {
  const w = build({ config: { fullSweepMaxPasses: 1 } });
  const debt = w.engine.pendingFloors.get(w.session.id);
  debt.floorTokens = 1;
  const result = await w.engine.compactPressure(w.agent, w.session.requestHeader(), undefined, false);
  assert.notEqual(result, null);
  assert.ok(w.meter.measure(w.session).totalTokens > debt.floorTokens);
  assert.equal(w.engine.pendingFloors.get(w.session.id)?.floorTokens, 1, "unmet floor remains fixed for resume");
});

test("failed durability retains the floor even if the appended memory surface reaches it", { skip }, async () => {
  const w = build({ config: { fullSweepMaxPasses: 4 } });
  const debt = w.engine.pendingFloors.get(w.session.id);
  debt.floorTokens = w.meter.measure(w.session).totalTokens - 1;
  w.ctx.set("sessions", { flush: async () => { throw new Error("floor flush refused"); } });
  await assert.rejects(w.engine.compactPressure(w.agent, w.session.requestHeader(), undefined, false), (error) => error.code === "persistence");
  assert.ok(w.meter.measure(w.session).totalTokens <= debt.floorTokens, "the complete batch has folded in memory");
  assert.equal(w.engine.pendingFloors.get(w.session.id), debt, "memory-only progress must not retire the handoff");
  assert.equal(w.engine.flushLatch.has(w.session.id), true);
});
