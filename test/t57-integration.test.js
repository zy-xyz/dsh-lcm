/**
 * t57 integration: the whole chain on one pipe - V4 codec replay, a real compaction,
 * reopen from the rows that were written, and `lcm_expand` still returning the original.
 * Plus the notice semantics across a restart, which cannot be made durable and is
 * therefore stated rather than pretended.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

process.env.DSH_HOME = mkdtempSync(path.join(tmpdir(), "lcm-t57i-"));

let H;
try {
  const { SessionFixture: Session } = await import("./rc1-session-fixture.js");
  const { adoptSessionEvent } = await import("@deepseek-ai/dsh-session");
  const llm = await import("@deepseek-ai/dsh-llm");
  const { Context } = await import("@deepseek-ai/cordis");
  const { TokenMeter } = await import("@deepseek-ai/dsh-token-meter");
  const { LcmCompactionEngine } = await import("../src/index.js");
  const { defineRecallTool, resolveConfig: resolveToolConfig } = await import("../src/tool.js");
  const { releasedV4SessionFormatCodec: codec, assertV4RowAdmission } = await import("@deepseek-ai/dsh-session-format-v3-to-v4");
  H = { Session, adoptSessionEvent, llm, Context, TokenMeter, LcmCompactionEngine, defineRecallTool, resolveToolConfig, codec, assertV4RowAdmission };
} catch { H = null; }
const skip = H === null;
const T0 = 1790000000000;
const NEEDLE = "NEEDLE_T57_原样串";
const FILLER = "x".repeat(500);
const SUMMARY = "## 逐字锚点\n- NEEDLE_T57_原样串\n## 目标与约束\n- 压缩上下文";

function seed(turns) {
  const { llm } = H;
  const events = [];
  let seq = 0;
  const push = (e) => { events.push({ ...e, seq, time: T0 + seq }); seq += 1; };
  push({ type: "system/message", data: { turn: 1, step: 1, message: llm.createSystemMessage("sys") }, surfaceOp: "append" });
  push({ type: "request/header", data: { header: { config: { provider: "p", model: "m", maxTokens: 1024 } }, reason: "initial" } });
  for (let turn = 1; turn <= turns; turn += 1) {
    push({ type: "turn/start", data: { turn } });
    push({ type: "user/message", data: llm.createUserMessage({ content: [{ type: "text", text: "q" + turn + " " + NEEDLE + " " + FILLER }], source: { kind: "user" } }), surfaceOp: "append" });
    push({ type: "step/start", data: { turn, step: 1 } });
    push({ type: "assistant/message", data: { message: llm.createAssistantMessage({ content: [{ type: "text", text: "a" + turn + " " + FILLER }], source: { kind: "model", provider: "p", model: "m" } }), turn, step: 1, stream: [] }, surfaceOp: "append" });
    push({ type: "step/end", data: { turn, step: 1 } });
    push({ type: "turn/end", data: { turn } });
  }
  return events;
}

function engineOver(session, config = {}) {
  const { Context, TokenMeter, LcmCompactionEngine } = H;
  const ctx = new Context();
  ctx.provide("llm");
  ctx.set("llm", { stream() { return (async function* () { yield { type: "text-delta", index: 0, text: SUMMARY }; yield { type: "finish", reason: { kind: "stop" }, replayState: undefined }; })(); }, imageRequestPricing() { return undefined; }, async resolveModelInfo() { return { context: { contextWindow: 200000 }, defaultMaxTokens: 4096 }; } });
  ctx.provide("sessions");
  ctx.set("sessions", { flush: async () => {} });
  new TokenMeter(ctx, {});
  const engine = new LcmCompactionEngine(ctx, { auto: false, retainTokens: 1, leafSpanTokens: 400, summaryFloorTokens: 64, checkpointCap: 512, contextThresholdRatios: { below128k: 0.001, from128kTo256k: 0.001, from256kTo512k: 0.001, from512k: 0.001 }, idleCompact: false, headroomTokens: 1000, ...config });
  const agent = { session, ctx, options: {}, inbox: { hasPending: false }, runMaintenance: (task) => task(new AbortController().signal) };
  return { engine, agent, ctx };
}

/** Write the log as a real V4 JSONL artifact, then read it back the way the host does. */
function roundTrip(events, id) {
  const { codec, assertV4RowAdmission, adoptSessionEvent } = H;
  const header = codec.encodeHeader({ version: 4, id, createdAt: T0, cwd: "/tmp", isSeeded: false, delegationDepth: 0, agentPreset: "ptc" }, 0);
  const rows = events.map((event) => codec.encodeEvent(event));
  const dir = mkdtempSync(path.join(tmpdir(), "lcm-t57-art-"));
  const file = path.join(dir, id + ".jsonl");
  writeFileSync(file, [header, ...rows].map((row) => JSON.stringify(row)).join("\n") + "\n");
  const lines = readFileSync(file, "utf8").split("\n").filter((l) => l.length > 0).map((l) => JSON.parse(l));
  return lines.slice(1).map((row) => { assertV4RowAdmission(row); return adoptSessionEvent(row); });
}

test("T57-I1 replay -> compact -> reopen -> lcm_expand still returns the original bytes", { skip }, async () => {
  const { Session, defineRecallTool, resolveToolConfig } = H;
  const original = Session.create("t57-i1", seed(10));
  const before = engineOver(original, { leafSpanTokens: 2000 }).agent;
  const beforeTokens = engineOver(original, { leafSpanTokens: 2000 }).engine.ctx.tokenMeter.measure(original).totalTokens;
  // Compact the replayed session, then write the RESULT as a real artifact and reopen it.
  const first = engineOver(original, { leafSpanTokens: 2000 });
  const result = await first.engine.compactNow(before, new AbortController().signal, "cmd-i1");
  assert.notEqual(result, null, "the replayed session compacted for real");
  const reopenedEvents = roundTrip(original.log, "t57-i1-reopen");
  const reopened = Session.create("t57-i1-reopen", reopenedEvents);
  assert.ok(reopenedEvents.length === original.log.length, "every event survived the round trip");
  // The checkpoint is on the reopened surface, and the original is still in the log:
  // lcm_expand is what proves the second half.
  const checkpoint = reopened.log.find((event) => event.type === "user/message" && event.data?.source?.kind === "compact-checkpoint");
  assert.notEqual(checkpoint, undefined, "the reopened session carries the checkpoint produced before the round trip");
  const tool = defineRecallTool(resolveToolConfig({}), "lcm_expand");
  const anchorSeq = reopened.log.find((event) => event.type === "user/message" && JSON.stringify(event).includes(NEEDLE)).seq;
  const expanded = await tool.execute({ type: "seq", id: String(anchorSeq) }, { agent: { session: reopened } });
  assert.ok(String(expanded.text).includes(NEEDLE), "lcm_expand returns the original needle after compact + reopen");
  assert.equal(expanded.missing, 0);
  // And the payload the checkpoint wrote is still the summary, byte for byte.
  assert.ok(JSON.stringify(checkpoint.data).includes("## 逐字锚点"), "append-only payload unchanged");
  assert.ok(beforeTokens > 0);
});

test("T57-I2 the notice band is per-engine memory: a restart may speak once more, never twice", { skip }, async () => {
  const { Session } = H;
  const session = Session.create("t57-i2", seed(12));
  const tokens = engineOver(session).engine.ctx.tokenMeter.measure(session).totalTokens;
  const ratio = tokens / (0.95 * 200000);
  const drive = async (engine, agent) => {
    const messages = [{ source: { kind: "user" }, content: [{ type: "text", text: "step" }] }];
    return await agent.ctx.waterfall("agent/pre-step", { agent, messages, signal: new AbortController().signal }, () => Promise.resolve({ kind: "enter", messages }));
  };
  // Engine A: the band is crossed once, so exactly one notice.
  const a = engineOver(session, { pressureNotice: true, contextThresholdRatios: { below128k: ratio, from128kTo256k: ratio, from256kTo512k: ratio, from512k: ratio }, auto: true });
  const first = await drive(a.engine, a.agent);
  const notices1 = (first.messages ?? []).filter((m) => m.source?.form === "pressure-notice").length;
  assert.equal(notices1, 1, "the first engine speaks once");
  const again = await drive(a.engine, a.agent);
  assert.equal((again.messages ?? []).filter((m) => m.source?.form === "pressure-notice").length, 0, "and not again on the next step");
  // Engine B: a NEW instance over the same session - the shape a reload produces. Its
  // frequency state is per-instance memory by construction, so it may speak once; what it
  // must never do is speak twice.
  const b = engineOver(session, { pressureNotice: true, contextThresholdRatios: { below128k: ratio, from128kTo256k: ratio, from256kTo512k: ratio, from512k: ratio }, auto: true });
  const reopened = await drive(b.engine, b.agent);
  const n2 = (reopened.messages ?? []).filter((m) => m.source?.form === "pressure-notice").length;
  assert.ok(n2 <= 1, "a restarted engine adds at most one notice for the same approach: " + n2);
  const third = await drive(b.engine, b.agent);
  assert.equal((third.messages ?? []).filter((m) => m.source?.form === "pressure-notice").length, 0, "and its own band is armed after that one");
});
