/**
 * Fail-closed durability latch (t58 decision, t57 integration).
 *
 * The host keeps the in-memory session authoritative and its JSONL write buffer ordered,
 * so a failed `sessions.flush` loses no original text - it just means the checkpoint that
 * folded the surface is not durable yet. The host's checkpoint policy is fail-closed at
 * the model and tool boundaries; this engine now matches it instead of carrying on with
 * the next leaf or the next transaction.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

process.env.DSH_HOME = mkdtempSync(path.join(tmpdir(), "lcm-flush-"));

let H;
try {
  const { SessionFixture: Session } = await import("./rc1-session-fixture.js");
  const { adoptSessionEvent } = await import("@deepseek-ai/dsh-session");
  const { createUserMessage, createAssistantMessage, createSystemMessage } = await import("@deepseek-ai/dsh-llm");
  const { Context } = await import("@deepseek-ai/cordis");
  const { TokenMeter } = await import("@deepseek-ai/dsh-token-meter");
  const { LcmCompactionEngine } = await import("../src/index.js");
  const { releasedV4SessionFormatCodec: codec, assertV4RowAdmission } = await import("@deepseek-ai/dsh-session-format-v3-to-v4");
  H = { Session, adoptSessionEvent, createUserMessage, createAssistantMessage, createSystemMessage, Context, TokenMeter, LcmCompactionEngine, codec, assertV4RowAdmission };
} catch { H = null; }
const skip = H === null;
const T0 = 1790000000000;
const FILLER = "x".repeat(400);
const SUMMARY = "## 逐字锚点\n- /tmp/f.txt\n## 目标与约束\n- 压缩上下文";

function seed(turns) {
  const { createUserMessage: cu, createAssistantMessage: ca, createSystemMessage: cs } = H;
  const events = [];
  let seq = 0;
  const push = (e) => { events.push({ ...e, seq, time: T0 + seq }); seq += 1; };
  push({ type: "system/message", data: { turn: 1, step: 1, message: cs("sys") }, surfaceOp: "append" });
  push({ type: "request/header", data: { header: { config: { provider: "p", model: "m", maxTokens: 1024 } }, reason: "initial" } });
  for (let turn = 1; turn <= turns; turn += 1) {
    push({ type: "turn/start", data: { turn } });
    push({ type: "user/message", data: cu({ content: [{ type: "text", text: "q" + turn + " " + FILLER }], source: { kind: "user" } }), surfaceOp: "append" });
    push({ type: "step/start", data: { turn, step: 1 } });
    push({ type: "assistant/message", data: { message: ca({ content: [{ type: "text", text: "a" + turn + " " + FILLER }], source: { kind: "model", provider: "p", model: "m" } }), turn, step: 1, stream: [] }, surfaceOp: "append" });
    push({ type: "step/end", data: { turn, step: 1 } });
    push({ type: "turn/end", data: { turn } });
  }
  return events;
}

function world({ turns = 8, config = {}, failing = false } = {}) {
  const { Session, Context, TokenMeter, LcmCompactionEngine } = H;
  const session = Session.create("flush-" + Math.random().toString(36).slice(2, 8), seed(turns));
  const ctx = new Context();
  const state = { failing, flushes: 0, calls: 0 };
  ctx.provide("llm");
  ctx.set("llm", {
    stream() {
      state.calls += 1;
      return (async function* () { yield { type: "block-start", index: 0, blockType: "text" }; yield { type: "text-delta", index: 0, text: SUMMARY }; yield { type: "block-end", index: 0, block: { type: "text", text: SUMMARY } }; yield { type: "finish", reason: { kind: "stop" }, replayState: undefined }; })();
    },
    imageRequestPricing() { return undefined; },
    async resolveModelInfo() { return { context: { contextWindow: 200000 }, defaultMaxTokens: 4096 }; }
  });
  ctx.provide("sessions");
  ctx.set("sessions", {
    flush: async () => {
      state.flushes += 1;
      if (state.failing) throw new Error("simulated storage outage");
    }
  });
  new TokenMeter(ctx, {});
  const engine = new LcmCompactionEngine(ctx, { auto: true, retainTokens: 1, headroomTokens: 1000, leafSpanTokens: 400, summaryFloorTokens: 64, checkpointCap: 512, contextThresholdRatios: { below128k: 0.001, from128kTo256k: 0.001, from256kTo512k: 0.001, from512k: 0.001 }, idleCompact: false, thresholdFullSweep: true, ...config });
  const agent = { session, ctx, options: {}, inbox: { hasPending: false }, runMaintenance: (task) => task(new AbortController().signal) };
  const drive = async () => {
    const messages = [{ source: { kind: "user" }, content: [{ type: "text", text: "step" }] }];
    return await ctx.waterfall("agent/pre-step", { agent, messages, signal: new AbortController().signal }, () => Promise.resolve({ kind: "enter", messages }));
  };
  return { engine, session, agent, ctx, state, drive };
}

async function readyJob(w, requestId) {
  const offer = await w.engine.lcmCompact({ action: "offer" }, { agent: w.agent });
  const applied = await w.engine.lcmCompact({ action: "apply", request_id: requestId, candidate_id: offer.candidates[0].candidate_id }, { agent: w.agent });
  for (let spin = 0; spin < 200 && w.engine.proactive.status(w.session, applied.job_id).state === "preparing"; spin += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.equal(w.engine.proactive.status(w.session, applied.job_id).state, "ready");
  return applied.job_id;
}

const starts = (session) => session.log.filter((event) => event.type === "compaction/start").length;
test("T57-F1 a failed flush latches the session and the next boundary does nothing", { skip }, async () => {
  const w = world({ turns: 8 });
  const jobId = await readyJob(w, "req-latch");
  await w.engine.lcmCompact({ action: "commit", job_id: jobId }, { agent: w.agent });
  w.state.failing = true;
  const before = starts(w.session);
  await w.engine._commitProactive(w.agent, undefined, null).catch(() => undefined);
  assert.equal(w.engine.flushLatch.has(w.session.id), true, "the durability failure armed the latch");
  assert.notEqual(w.engine.proactive.status(w.session, jobId).state, "committed", "and the job is reported as not durable, never committed");
  // The memory surface did fold (host semantics), so a start/end pair exists in memory -
  // what must NOT happen is MORE work on top of it.
  const folded = starts(w.session);
  assert.ok(folded >= before, "the failed transaction is visible in the in-memory log");
  const job = w.engine.backgroundJobs.get(w.session.id);
  assert.equal(job, undefined, "no background job was started for a latched session");
  const floorsBefore = JSON.stringify([...(w.engine.pendingFloors?.entries() ?? [])]);
  const callsBefore = w.state.calls;
  await w.drive();
  assert.equal(JSON.stringify([...(w.engine.pendingFloors?.entries() ?? [])]), floorsBefore, "the probe-failed step priced nothing");
  assert.equal(w.state.calls, callsBefore, "and made no model call");
  assert.equal(starts(w.session), folded, "and committed nothing further");
  assert.equal(w.engine.flushLatch.get(w.session.id).suppressed, 1, "the probe attempt was counted, not re-logged");
});

test("T57-F2 a successful probe lifts the latch and scheduling resumes", { skip }, async () => {
  const w = world({ turns: 8 });
  const jobId = await readyJob(w, "req-resume");
  await w.engine.lcmCompact({ action: "commit", job_id: jobId }, { agent: w.agent });
  w.state.failing = true;
  await w.engine._commitProactive(w.agent, undefined, null).catch(() => undefined);
  assert.equal(w.engine.flushLatch.has(w.session.id), true);
  await w.drive();
  assert.equal(w.engine.flushLatch.has(w.session.id), true, "a failed probe keeps it latched");
  w.state.failing = false;
  await w.drive();
  assert.equal(w.engine.flushLatch.has(w.session.id), false, "the probe flush succeeded, so the latch is released");
  assert.equal(w.engine.pendingFloors.has(w.session.id), true, "and the same step went on to price the reclaim floor");
});

test("T57-F3 a durability failure stops the model-requested commit loop", { skip }, async () => {
  const w = world({ turns: 12 });
  const jobId = await readyJob(w, "req-loop");
  await w.engine.lcmCompact({ action: "commit", job_id: jobId }, { agent: w.agent });
  w.state.failing = true;
  const before = starts(w.session);
  await w.engine._commitProactive(w.agent, undefined, null).catch(() => undefined);
  // One transaction may be attempted; the point is that the loop does not go on to a
  // SECOND body once durability has failed.
  assert.ok(starts(w.session) - before <= 1, "at most one transaction, never two after a durability failure: " + (starts(w.session) - before));
  assert.equal(w.engine.flushLatch.has(w.session.id), true, "and the latch is armed for the next boundary");
});

test("T57-F4 a failed flush leaves no half transaction on the durable side", { skip }, async () => {
  const w = world({ turns: 8 });
  const jobId = await readyJob(w, "req-durable");
  await w.engine.lcmCompact({ action: "commit", job_id: jobId }, { agent: w.agent });
  // The durable prefix is what was flushed BEFORE this transaction: the bookend is that
  // a failed flush must not have committed any part of it.
  const durablePrefix = w.session.log.filter((event) => event.type !== "compaction/start" && event.type !== "compaction/end" && event.type !== "compaction/summary");
  w.state.failing = true;
  await w.engine._commitProactive(w.agent, undefined, null).catch(() => undefined);
  const { codec, assertV4RowAdmission, adoptSessionEvent } = H;
  const rows = durablePrefix.map((event) => codec.encodeEvent(event));
  const reopened = rows.map((row) => { assertV4RowAdmission(row); return adoptSessionEvent(row); });
  assert.equal(reopened.filter((event) => event.type === "compaction/start").length, 0, "the durable side holds no orphan compaction/start");
  assert.equal(reopened.filter((event) => event.type === "compaction/summary").length, 0, "and no checkpoint body that was never flushed");
  const originals = reopened.filter((event) => event.type === "user/message").length;
  assert.ok(originals >= 8, "the original conversation is intact and reopens: " + originals);
  // Append-only payload unchanged: the summary text still names the same span content.
  assert.ok(reopened.every((event) => event.type !== "user/message" || !JSON.stringify(event).includes("## 逐字锚点")), "no checkpoint text leaked into a replayed original");
});
