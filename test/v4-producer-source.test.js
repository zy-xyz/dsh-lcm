/**
 * V4 producer-owned message sources: the real encode / persist / reopen path.
 *
 * The reported failure was concrete — `format v4 message requires a producer-owned
 * source kind` at session adoption, after which /compact reported UNKNOWN and could
 * not produce a summary. The installed host (@deepseek-ai/dsh 0.2.2-rc.5) refuses
 * exactly one thing (`kind: "plugin"`, the retired V3 wrapper) and PRESERVES unknown
 * kinds (dsh-session-persistence-jsonl `worker.cjs`: "Native source admission
 * preserves unknown attribution and refuses retired plugin wrappers"). The contract
 * therefore is: every durable message an LCM producer appends declares ITS OWN kind,
 * and the checkpoint producer keeps the host's own `compact-checkpoint` marker.
 *
 * This file drives the host's OWN code path: `encodeEvent` (V4 encode + admission) ->
 * a real JSONL artifact on disk -> `assertV4RowAdmission` + `adoptSessionEvent` on the
 * rows read back. Rows are never hand-written and the session is never faked with an
 * in-memory append alone.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

process.env.DSH_HOME = mkdtempSync(path.join(tmpdir(), "lcm-v4-src-"));

let H;
try {
  const { Session, adoptSessionEvent } = await import("@deepseek-ai/dsh-session");
  const { createUserMessage, createAssistantMessage, createSystemMessage } = await import("@deepseek-ai/dsh-llm");
  const { Context } = await import("@deepseek-ai/cordis");
  const { TokenMeter } = await import("@deepseek-ai/dsh-token-meter");
  const { LcmCompactionEngine } = await import("../src/index.js");
  const { isEngineNoticeMessage } = await import("../src/summarize.js");
  const { defineRecallCommand } = await import("../src/command.js");
  const { resolveConfig: resolveToolConfig } = await import("../src/tool.js");
  const { recallSession, resolveRecallReference } = await import("../src/recall.js");
  const format = await import("@deepseek-ai/dsh-session-format-v3-to-v4");
  H = { Session, adoptSessionEvent, createUserMessage, createAssistantMessage, createSystemMessage, Context, TokenMeter, LcmCompactionEngine, isEngineNoticeMessage, defineRecallCommand, resolveToolConfig, recallSession, resolveRecallReference, codec: format.releasedV4SessionFormatCodec, assertV4RowAdmission: format.assertV4RowAdmission };
} catch { H = null; }
const skip = H === null;
const T0 = 1790000000000;
const FILLER = "x".repeat(900);
const NEEDLE = "V4_NEEDLE_原样串";
const SUMMARY = "## 逐字锚点\n- V4_NEEDLE_原样串\n## 目标与约束\n- 压缩上下文";

function seed(turns) {
  const { createUserMessage: cu, createAssistantMessage: ca, createSystemMessage: cs } = H;
  const events = [];
  let seq = 0;
  const push = (e) => { events.push({ ...e, seq, time: T0 + seq }); seq += 1; };
  push({ type: "system/message", data: { turn: 1, step: 1, message: cs("sys") }, surfaceOp: "append" });
  push({ type: "request/header", data: { header: { config: { provider: "probe-provider", model: "probe-model", maxTokens: 1024 } }, reason: "initial" } });
  for (let turn = 1; turn <= turns; turn += 1) {
    push({ type: "turn/start", data: { turn } });
    push({ type: "user/message", data: cu({ content: [{ type: "text", text: "q" + turn + " " + NEEDLE + " " + FILLER }], source: { kind: "user" } }), surfaceOp: "append" });
    push({ type: "step/start", data: { turn, step: 1 } });
    push({ type: "assistant/message", data: { message: ca({ content: [{ type: "text", text: "a" + turn + " " + FILLER }], source: { kind: "model", provider: "probe-provider", model: "probe-model" } }), turn, step: 1, stream: [] }, surfaceOp: "append" });
    push({ type: "step/end", data: { turn, step: 1 } });
    // EVERY turn closes: a manual pass commits with owner null, which is legal only
    // between turns — the shape /compact actually runs in.
    push({ type: "turn/end", data: { turn } });
  }
  return events;
}

function world({ turns = 12, contextWindow = 200000, config = {} } = {}) {
  const { Session, Context, TokenMeter, LcmCompactionEngine } = H;
  const session = Session.create("v4src-" + Math.random().toString(36).slice(2, 8), seed(turns));
  const ctx = new Context();
  ctx.provide("llm");
  ctx.set("llm", {
    stream() { return (async function* () { yield { type: "block-start", index: 0, blockType: "text" }; yield { type: "text-delta", index: 0, text: SUMMARY }; yield { type: "block-end", index: 0, block: { type: "text", text: SUMMARY } }; yield { type: "finish", reason: { kind: "stop" }, replayState: undefined }; })(); },
    imageRequestPricing() { return undefined; },
    async resolveModelInfo() { return { context: { contextWindow }, defaultMaxTokens: 4096 }; }
  });
  ctx.provide("sessions");
  ctx.set("sessions", { flush: async () => {} });
  new TokenMeter(ctx, {});
  const engine = new LcmCompactionEngine(ctx, { auto: true, retainTokens: 1, headroomTokens: 1000, leafSpanTokens: 400, summaryFloorTokens: 64, checkpointCap: 512, contextThresholdRatios: { below128k: 0.001, from128kTo256k: 0.001, from256kTo512k: 0.001, from512k: 0.001 }, idleCompact: false, thresholdFullSweep: false, ...config });
  const agent = { ctx: ctx, session, options: {}, inbox: { hasPending: false }, runMaintenance: (task) => task(new AbortController().signal) };
  return { engine, session, agent, ctx };
}

async function drivePreStep(w) {
  const messages = [{ source: { kind: "user" }, content: [{ type: "text", text: "step input" }] }];
  const payload = { agent: w.agent, messages, signal: new AbortController().signal };
  const decision = { kind: "enter", messages };
  return await w.ctx.waterfall("agent/pre-step", payload, () => Promise.resolve(decision));
}

/**
 * Write events as a REAL v4 JSONL artifact and reopen the rows from disk.
 *
 * Write  = the host's V4 encoder (admission included, so a retired source kind throws
 *          HERE — before anything reaches a file).
 * Reopen = the host's V4 row admission plus its own event adoption, exactly the two
 *          calls the runtime makes while reading a session file back.
 */
function v4PersistAndReopen(events, id = "v4-" + Math.random().toString(36).slice(2, 8)) {
  const { codec, assertV4RowAdmission, adoptSessionEvent } = H;
  const headerRow = codec.encodeHeader({ version: 4, id, createdAt: T0, cwd: "/tmp", isSeeded: false, delegationDepth: 0, agentPreset: "ptc" }, 0);
  const rows = events.map((event) => codec.encodeEvent(event));
  const dir = mkdtempSync(path.join(tmpdir(), "lcm-v4-art-"));
  const file = path.join(dir, id + ".jsonl");
  writeFileSync(file, [headerRow, ...rows].map((row) => JSON.stringify(row)).join("\n") + "\n");
  const lines = readFileSync(file, "utf8").split("\n").filter((line) => line.length > 0).map((line) => JSON.parse(line));
  const reopened = lines.slice(1).map((row) => {
    assertV4RowAdmission(row);
    return adoptSessionEvent(row);
  });
  return { rows, reopened, file };
}

/** The exact message the PRE-PATCH producers wrote (the retired V3 wrapper). */
function retiredNotice() {
  return H.createUserMessage({ content: [{ type: "text", text: "Engine notice (dsh-lcm, automatic; not user speech): test" }], source: { kind: "plugin", plugin: "compaction-lcm", form: "pressure-notice" } });
}
function retiredRecall(text) {
  return H.createUserMessage({ content: [{ type: "text", text }], source: { kind: "plugin", plugin: "recall", form: "lcm-search" } });
}
// ── the retired wrapper is refused by the real V4 encoder ─────────────────
test("T47-01 a retired kind:'plugin' producer source is refused at v4 encode", { skip }, () => {
  const { codec } = H;
  for (const [label, message] of [["pressure notice", retiredNotice()], ["recall injection", retiredRecall("hit text")]]) {
    const event = { type: "user/message", seq: 0, time: T0, data: message, surfaceOp: "append" };
    assert.throws(
      () => codec.encodeEvent(event),
      (error) => error.name === "SessionFormatError" && /producer-owned source kind/u.test(error.message),
      label + " must be refused by the real v4 encoder (this is the resume failure the user saw)"
    );
  }
  // The retired wrapper is the ONLY refusal: an unknown-but-owned kind is preserved.
  const owned = { type: "user/message", seq: 1, time: T0, data: H.createUserMessage({ content: [{ type: "text", text: "x" }], source: { kind: "plugin:compaction-lcm", form: "pressure-notice" } }), surfaceOp: "append" };
  assert.doesNotThrow(() => codec.encodeEvent(owned), "a producer-owned kind is admitted");
});

// ── the notice: produced by the real pre-step, round-tripped ───────────────
test("T47-02 the real pressure notice survives a v4 write/read/reopen", { skip }, async () => {
  const w = world({ turns: 12 });
  const tokens = w.engine.ctx.tokenMeter.measure(w.session).totalTokens;
  const window = 200000;
  const ratio = tokens / (0.95 * window);
  const { Context, TokenMeter, LcmCompactionEngine } = H;
  const ctx = new Context();
  ctx.provide("llm");
  ctx.set("llm", { stream() { return (async function* () { yield { type: "text-delta", index: 0, text: SUMMARY }; yield { type: "finish", reason: { kind: "stop" }, replayState: undefined }; })(); }, imageRequestPricing() { return undefined; }, async resolveModelInfo() { return { context: { contextWindow: window }, defaultMaxTokens: 4096 }; } });
  ctx.provide("sessions");
  ctx.set("sessions", { flush: async () => {} });
  new TokenMeter(ctx, {});
  const engine = new LcmCompactionEngine(ctx, { auto: true, retainTokens: 1, headroomTokens: 1000, leafSpanTokens: 400, summaryFloorTokens: 64, checkpointCap: 512, contextThresholdRatios: { below128k: ratio, from128kTo256k: ratio, from256kTo512k: ratio, from512k: ratio }, idleCompact: false, thresholdFullSweep: false, pressureNotice: true });
  const ww = { engine, session: w.session, agent: { ...w.agent, ctx }, ctx };
  const decision = await drivePreStep(ww);
  const notice = (decision.messages ?? []).find((message) => message.source?.form === "pressure-notice");
  assert.notEqual(notice, undefined, "the real pre-step produced a notice");
  w.session.append("user/message", notice, { surfaceOp: "append" });
  const appended = w.session.log[w.session.log.length - 1];
  assert.equal(appended.data.source.kind, "plugin:compaction-lcm", "the producer declares its own kind");
  const { reopened } = v4PersistAndReopen([appended]);
  assert.deepEqual(reopened[0].data.source, appended.data.source, "the source identity survives write+reopen");
  assert.equal(H.isEngineNoticeMessage(reopened[0].data), true, "and it is still recognisable as an engine notice");
});

// ── the recall injection: produced by the real command handler ────────────
test("T47-03 the real /lcm-search injection survives a v4 write/read/reopen", { skip }, async () => {
  const w = world({ turns: 6 });
  const command = H.defineRecallCommand(H.resolveToolConfig({}));
  const result = await command.handler({ agent: w.agent, rawInput: NEEDLE });
  assert.equal(result.kind, "success", "the real command appended its recall message: " + String(result.text));
  const appended = w.session.log.find((event) => event.data?.source?.form === "lcm-search");
  assert.notEqual(appended, undefined, "the recall message is on the real log");
  assert.equal(appended.data.source.kind, "plugin:recall");
  const { reopened } = v4PersistAndReopen([appended]);
  assert.deepEqual(reopened[0].data.source, appended.data.source, "including its form, so the UI still labels it");
});

// ── the checkpoint: the host's own marker must stay legal ──────────────────
test("T47-04 a real compact checkpoint keeps the host's compact-checkpoint kind", { skip }, async () => {
  const w = world({ turns: 12, config: { leafSpanTokens: 2000 } });
  const result = await w.engine.compactNow(w.agent, new AbortController().signal, "cmd-v4");
  assert.notEqual(result, null, "the compact landed a checkpoint");
  const checkpoint = w.session.log.find((event) => event.type === "user/message" && event.data?.source?.kind === "compact-checkpoint");
  assert.notEqual(checkpoint, undefined, "the checkpoint carries the host marker, not a plugin wrapper");
  const { reopened } = v4PersistAndReopen([checkpoint]);
  assert.equal(reopened[0].data.source.kind, "compact-checkpoint", "and it is admitted on reopen");
  assert.equal(reopened[0].data.source.compactionId, checkpoint.data.source.compactionId, "with its transaction identity intact");
});

// ── the whole log: reopen it, then compact on the reopened session ─────────
test("T47-05 a reopened v4 session compacts for real and still recalls the original", { skip }, async () => {
  const { Session, Context, TokenMeter, LcmCompactionEngine } = H;
  const w = world({ turns: 12, config: { leafSpanTokens: 2000 } });
  const before = w.engine.ctx.tokenMeter.measure(w.session).totalTokens;
  const { rows, reopened } = v4PersistAndReopen(w.session.log, "v4-reopen");
  assert.equal(rows.length, w.session.log.length, "every event encoded");
  assert.equal(reopened.length, w.session.log.length, "and every row was admitted back");
  const reopenedSession = Session.create("v4-reopen", reopened);
  const ctx = new Context();
  ctx.provide("llm");
  ctx.set("llm", { stream() { return (async function* () { yield { type: "text-delta", index: 0, text: SUMMARY }; yield { type: "finish", reason: { kind: "stop" }, replayState: undefined }; })(); }, imageRequestPricing() { return undefined; }, async resolveModelInfo() { return { context: { contextWindow: 200000 }, defaultMaxTokens: 4096 }; } });
  ctx.provide("sessions");
  ctx.set("sessions", { flush: async () => {} });
  new TokenMeter(ctx, {});
  // The EXACT engine config the user's session runs, minus the notice: this is the
  // path that reported UNKNOWN.
  const engine = new LcmCompactionEngine(ctx, { auto: false, retainTokens: 1, leafSpanTokens: 2000, summaryFloorTokens: 64, checkpointCap: 512, contextThresholdRatios: { below128k: 0.001, from128kTo256k: 0.001, from256kTo512k: 0.001, from512k: 0.001 }, idleCompact: false });
  const agent = { ctx: ctx, session: reopenedSession, options: {}, inbox: { hasPending: false }, runMaintenance: (task) => task(new AbortController().signal) };
  const result = await engine.compactNow(agent, new AbortController().signal, "cmd-reopen");
  assert.notEqual(result, null, "the reopened session completed a real compaction transaction");
  const starts = reopenedSession.log.filter((event) => event.type === "compaction/start");
  const ends = reopenedSession.log.filter((event) => event.type === "compaction/end");
  assert.ok(starts.length >= 1, "at least one transaction opened");
  assert.equal(ends.length, starts.length, "every start closed");
  assert.ok(engine.ctx.tokenMeter.measure(reopenedSession).totalTokens < before, "context actually shrank");
  const selections = H.resolveRecallReference(reopenedSession, "seq", "3-5").selections;
  const recalled = H.recallSession(reopenedSession, selections, { maxRecallTokens: 4096 });
  assert.match(recalled.text, new RegExp(NEEDLE, "u"), "the original text is still retrievable after compaction");
});
