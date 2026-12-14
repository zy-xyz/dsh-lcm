// ── t35: an emphasis request must be WRITTEN, never inherited ──────────────
// A prepared leaf is a summary of a span under a specific INSTRUCTION. The cache key
// hashed the route and the bytes but not the instruction, so a request that asked for
// an emphasis could be answered with a body written before the emphasis existed: the
// model call never happened, and the caller had no way to tell.
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

process.env.DSH_HOME = mkdtempSync(path.join(tmpdir(), "lcm-t35-"));

import { EMPHASIS_HEADING } from "../src/emphasis.js";
import { preparedLeafKey } from "../src/prep.js";
import { prepareCompaction, validateSurfaceRegion } from "../src/region.js";

let H;
try {
  const { SessionFixture: Session } = await import("./rc1-session-fixture.js");
  const { createUserMessage, createAssistantMessage, createSystemMessage } = await import("@deepseek-ai/dsh-llm");
  const { Context } = await import("@deepseek-ai/cordis");
  const { TokenMeter } = await import("@deepseek-ai/dsh-token-meter");
  const Engine = (await import("../src/index.js")).default;
  H = { Session, createUserMessage, createAssistantMessage, createSystemMessage, Context, TokenMeter, Engine };
} catch { H = null; }
const skip = H === null;
const FILLER = "x".repeat(900);
const SUMMARY = "## 逐字锚点\n- /tmp/f.txt\n## 用户事实\n- user.f = 6 | number\n## 目标与约束\n- k\n## 已完成\n- f\n## 未决问题\n- n\n## 下一步\n- c";
/** Text only a SPECULATIVE pre-generation could have produced. */
const PREPARED_MARKER = "PREPARED_WITHOUT_EMPHASIS";

function seed(turns) {
  const { createUserMessage: cu, createAssistantMessage: ca, createSystemMessage: cs } = H;
  const events = [];
  let seq = 0;
  const push = (e) => { events.push({ ...e, seq, time: 1 + seq }); seq += 1; };
  push({ type: "system/message", data: { message: cs("sys") }, surfaceOp: "append" });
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

function world({ turns = 8 } = {}) {
  const { Session, Context, TokenMeter, Engine } = H;
  const id = "t35-" + Math.random().toString(36).slice(2, 8);
  const session = Session.create(id, seed(turns));
  const ctx = new Context();
  const seen = [];
  ctx.provide("llm");
  ctx.set("llm", {
    stream(options) {
      seen.push(options);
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
  ctx.set("sessions", { flush: async () => {} });
  new TokenMeter(ctx, {});
  // `backgroundLeafPrep` is the switch that makes the speculative cache live at all:
  // with it off `compile` never consults `leafPrep`, and the defect cannot happen.
  const engine = new Engine(ctx, {
    auto: false,
    retainTokens: 1,
    leafSpanTokens: 400,
    summaryFloorTokens: 64,
    checkpointCap: 512,
    contextThresholdRatios: { below128k: 0.001, from128kTo256k: 0.001, from256kTo512k: 0.001, from512k: 0.001 },
    idleCompact: false,
    leafConcurrency: 2,
    backgroundLeafPrep: true
  });
  const agent = { ctx: ctx, session, options: {}, inbox: { hasPending: false }, runMaintenance: (task) => task(new AbortController().signal) };
  return { engine, session, agent, seen, id };
}

async function untilReady(engine, session, jobId, attempts = 200) {
  for (let index = 0; index < attempts; index += 1) {
    const payload = engine.proactive.status(session, jobId);
    if (payload.state !== "preparing") return payload;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return engine.proactive.status(session, jobId);
}

/** The prepared snapshot for one candidate's span, as `compile` would price it. */
function preparedFor(engine, session, candidate) {
  const selection = validateSurfaceRegion(session, candidate.span.start, candidate.span.end);
  return prepareCompaction({ meter: engine.ctx.tokenMeter }, session, selection);
}

/** Seed the speculative cache with a body written WITHOUT any emphasis. */
function seedPreparedLeaf(engine, session, candidate) {
  const prepared = preparedFor(engine, session, candidate);
  const key = preparedLeafKey(prepared, { provider: "p", model: "m" });
  engine.leafPrep.put(key, {
    summary: [{ type: "text", text: PREPARED_MARKER }],
    entries: [{ seq: candidate.span.start, text: PREPARED_MARKER, kind: "checkpoint" }],
    stats: { tokens: 40 },
    provider: "p",
    model: "m"
  });
  return key;
}

// ── the key: an instruction is part of the identity ───────────────────────
test("T35-1 the prepared-leaf key covers the emphasis", { skip }, () => {
  const w = world({ turns: 8 });
  const prepared = preparedFor(w.engine, w.session, { span: { start: 3, end: 5 } });
  const route = { provider: "p", model: "m" };
  const none = preparedLeafKey(prepared, route);
  const focus = preparedLeafKey(prepared, route, { focus: ["保留下一步计划"] });
  const other = preparedLeafKey(prepared, route, { focus: ["保留迁移决定"] });
  assert.notEqual(focus, none, "a summary written with an emphasis is a different object from one written without");
  assert.notEqual(focus, other, "and two different emphases are different objects");
  assert.equal(preparedLeafKey(prepared, route, undefined), none, "no emphasis keeps the historical key byte-identical");
});
// ── the defect: an emphasis request inheriting a body that never saw it ────
test("T35-2 an emphasis request is written by the model, not taken from the cache", { skip }, async () => {
  const w = world({ turns: 8 });
  const offer = await w.engine.lcmCompact({ action: "offer" }, { agent: w.agent });
  const candidate = offer.candidates[0];
  seedPreparedLeaf(w.engine, w.session, candidate);
  assert.equal(w.engine.leafPrep.entries.size, 1, "a speculative body is sitting in the cache");
  const applied = await w.engine.lcmCompact({
    action: "apply",
    request_id: "req-emphasis-reuse",
    candidate_id: candidate.candidate_id,
    emphasis: { focus: ["保留下一步计划"] }
  }, { agent: w.agent });
  const ready = await untilReady(w.engine, w.session, applied.job_id);
  assert.equal(ready.state, "ready");
  assert.equal(w.seen.length, 1, "the model WAS called: an emphasis cannot be honoured by a body written without it");
  const instruction = (w.seen[0]?.messages ?? []).at(-1)?.content?.map((block) => block?.text ?? "").join("\n") ?? "";
  assert.ok(instruction.includes(EMPHASIS_HEADING), "and the request that was written did carry the emphasis");
  assert.equal(w.engine.leafPrep.entries.size, 1, "the speculative body is still there for a request that wants it");
});

test("T35-3 without an emphasis the prepared body is still reused", { skip }, async () => {
  const w = world({ turns: 8 });
  const offer = await w.engine.lcmCompact({ action: "offer" }, { agent: w.agent });
  const candidate = offer.candidates[0];
  seedPreparedLeaf(w.engine, w.session, candidate);
  const applied = await w.engine.lcmCompact({
    action: "apply",
    request_id: "req-plain-reuse",
    candidate_id: candidate.candidate_id
  }, { agent: w.agent });
  const ready = await untilReady(w.engine, w.session, applied.job_id);
  assert.equal(ready.state, "ready");
  assert.equal(w.seen.length, 0, "no model call: the prepared body was used as-is");
  assert.equal(w.engine.leafPrep.entries.size, 0, "and it was consumed, so it cannot be committed twice");
});

test("T35-4 two different emphases do not share one prepared body", { skip }, async () => {
  const w = world({ turns: 8 });
  const offer = await w.engine.lcmCompact({ action: "offer" }, { agent: w.agent });
  const candidate = offer.candidates[0];
  // A body prepared under emphasis A: the cache key must encode A, so a request for B
  // misses and pays for its own summary.
  const prepared = preparedFor(w.engine, w.session, candidate);
  const route = { provider: "p", model: "m" };
  w.engine.leafPrep.put(preparedLeafKey(prepared, route, { focus: ["保留迁移决定"] }), {
    summary: [{ type: "text", text: PREPARED_MARKER }],
    entries: [{ seq: candidate.span.start, text: PREPARED_MARKER, kind: "checkpoint" }],
    stats: { tokens: 40 },
    provider: "p",
    model: "m"
  });
  const applied = await w.engine.lcmCompact({
    action: "apply",
    request_id: "req-other-emphasis",
    candidate_id: candidate.candidate_id,
    emphasis: { focus: ["保留下一步计划"] }
  }, { agent: w.agent });
  await untilReady(w.engine, w.session, applied.job_id);
  assert.equal(w.seen.length, 1, "a body written under a different emphasis is not this request's summary");
});
