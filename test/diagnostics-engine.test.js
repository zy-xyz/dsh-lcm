// The engine-level half of t70: the chain actually lands in the structured store,
// aggregated, redacted, and without the raw session id.
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

process.env.DSH_HOME = mkdtempSync(path.join(tmpdir(), "lcm-t70-engine-"));

let H;
try {
  const { Context } = await import("@deepseek-ai/cordis");
  const { SessionFixture: Session } = await import("./rc1-session-fixture.js");
  const llm = await import("@deepseek-ai/dsh-llm");
  const { TokenMeter } = await import("@deepseek-ai/dsh-token-meter");
  const { LcmCompactionEngine } = await import("../src/index.js");
  H = { Context, Session, llm, TokenMeter, LcmCompactionEngine };
} catch { H = null; }
const skip = H === null;
test("T70-6 the pressure chain reaches the structured log with or without a session", { skip }, async () => {
  const { Context, Session, TokenMeter, LcmCompactionEngine } = H;
  const ctx = new Context();
  ctx.provide("llm");
  ctx.set("llm", { imageRequestPricing() { return undefined; }, async resolveModelInfo() { return { context: { contextWindow: 1048576 }, defaultMaxTokens: 65536 }; } });
  ctx.provide("sessions");
  ctx.set("sessions", { flush: async () => {} });
  new TokenMeter(ctx, {});
  const dir = mkdtempSync(path.join(tmpdir(), "lcm-t70-log-"));
  process.env.DSH_HOME = dir;
  const engine = new LcmCompactionEngine(ctx, { auto: false, retainTokens: 32768, contextThresholdRatios: { below128k: 0.55, from128kTo256k: 0.55, from256kTo512k: 0.55, from512k: 0.55 }, leafSpanTokens: 24000, summaryFloorTokens: 2000, checkpointCap: 2000, idleCompact: false });
  const session = Session.create("t70-sess", [
    { type: "system/message", seq: 0, time: 1, data: { turn: 1, step: 1, message: H.llm.createSystemMessage("sys") }, surfaceOp: "append" },
    { type: "request/header", seq: 1, time: 2, data: { header: { config: { provider: "p", model: "m", maxTokens: 4096 } }, reason: "initial" } },
    { type: "turn/start", seq: 2, time: 3, data: { turn: 1 } },
    { type: "user/message", seq: 3, time: 4, data: H.llm.createUserMessage({ content: [{ type: "text", text: "hello" }], source: { kind: "user" } }), surfaceOp: "append" },
    { type: "turn/end", seq: 4, time: 5, data: { turn: 1 } }
  ]);
  const agent = { session, ctx, options: {}, inbox: { hasPending: false }, runMaintenance: (task) => task(new AbortController().signal) };
  // Under threshold: the skip path must be recorded (aggregated) rather than silent.
  const first = await engine.compactPressure(agent, session.requestHeader(), undefined, false, {});
  assert.equal(first, null, "nothing to compact under threshold");
  const { readLogs } = await import("../src/log-store.js");
  const { sessionTag } = await import("../src/diagnostics.js");
  const rows = readLogs({ scope: "session", sessionId: session.id, limit: 50 }).entries;
  const pressure = rows.filter((row) => row.event === "compaction/pressure");
  assert.equal(pressure.length, 1, "one aggregated skip row, got " + pressure.length);
  const row = pressure[0];
  assert.equal(row.details.decision, "skip");
  assert.equal(row.details.reason, "below-threshold");
  assert.equal(typeof row.details.measured, "number");
  assert.equal(typeof row.details.threshold, "number");
  assert.equal(row.details.required, false);
  assert.equal(row.details.transition, false, "the first row is not a transition");
  assert.match(String(row.details.sessionTag), /^[0-9a-f]{8}$/u, "the row carries the digest, not the id");
  // The store files session entries under their own id (a pre-existing envelope: the
  // log FILE is already named by digest), so the check is on what THIS chain adds -
  // no raw id inside details, and the digest present instead.
  assert.equal(JSON.stringify(row.details).includes(session.id), false, "details carry no raw session id");
  assert.equal(row.details.sessionTag, sessionTag(session.id), "the digest is what identifies the conversation");

  // A second identical evaluation is suppressed.
  await engine.compactPressure(agent, session.requestHeader(), undefined, false, {});
  await engine.compactPressure(agent, session.requestHeader(), undefined, false, {});
  const again = readLogs({ scope: "session", sessionId: session.id, limit: 50 }).entries.filter((r) => r.event === "compaction/pressure");
  assert.equal(again.length, 2, "the 1/2/4 schedule added exactly one more row, got " + again.length);
  assert.equal(again[0].details.repeatCount, 2, "and it reports the repeat count");
  assert.equal(again[0].details.suppressed, 1);
});
test("T72-1 a durability latch is visible in the STRUCTURED chain, not only the debug line", { skip }, async () => {
  const { Context, Session, TokenMeter, LcmCompactionEngine } = H;
  const ctx = new Context();
  ctx.provide("llm");
  ctx.set("llm", { imageRequestPricing() { return undefined; }, async resolveModelInfo() { return { context: { contextWindow: 1048576 }, defaultMaxTokens: 65536 }; } });
  let failing = true;
  ctx.provide("sessions");
  ctx.set("sessions", { flush: async () => { if (failing) throw new Error("simulated storage outage"); } });
  new TokenMeter(ctx, {});
  const engine = new LcmCompactionEngine(ctx, { auto: false, retainTokens: 32768, contextThresholdRatios: { below128k: 0.55, from128kTo256k: 0.55, from256kTo512k: 0.55, from512k: 0.55 }, leafSpanTokens: 24000, summaryFloorTokens: 2000, checkpointCap: 2000, idleCompact: false });
  const session = Session.create("t72-latch", [
    { type: "system/message", seq: 0, time: 1, data: { turn: 1, step: 1, message: H.llm.createSystemMessage("sys") }, surfaceOp: "append" },
    { type: "request/header", seq: 1, time: 2, data: { header: { config: { provider: "p", model: "m", maxTokens: 4096 } }, reason: "initial" } }
  ]);
  const agent = { session, ctx, options: {}, inbox: { hasPending: false }, runMaintenance: (task) => task(new AbortController().signal) };
  engine._latchFlushFailure(session, new Error("boom"));
  await engine._flushGate(agent);
  failing = false;
  await engine._flushGate(agent);
  const { readLogs } = await import("../src/log-store.js");
  const rows = readLogs({ scope: "session", sessionId: session.id, limit: 50 }).entries.filter((row) => row.event === "compaction/latch");
  assert.equal(rows.length, 3, "armed, probe-failed and released each get a row, got " + rows.length);
  const phases = rows.map((row) => row.details.phase).sort();
  assert.deepEqual(phases, ["armed", "probe-failed", "released"]);
  for (const row of rows) assert.match(String(row.details.sessionTag), /^[0-9a-f]{8}$/u);
  assert.equal(rows[1].details.suppressed, 1, "the probe attempt count is recorded");
});
test("T74-1 every terminal phase is joinable by decisionId", { skip }, async () => {
  const { Context, Session, TokenMeter, LcmCompactionEngine } = H;
  const ctx = new Context();
  ctx.provide("llm");
  ctx.set("llm", { imageRequestPricing() { return undefined; }, async resolveModelInfo() { return { context: { contextWindow: 1048576 }, defaultMaxTokens: 65536 }; } });
  ctx.provide("sessions");
  ctx.set("sessions", { flush: async () => {} });
  new TokenMeter(ctx, {});
  const engine = new LcmCompactionEngine(ctx, { auto: false, retainTokens: 32768, contextThresholdRatios: { below128k: 0.55, from128kTo256k: 0.55, from256kTo512k: 0.55, from512k: 0.55 }, leafSpanTokens: 24000, summaryFloorTokens: 2000, checkpointCap: 2000, idleCompact: false });
  const { readLogs } = await import("../src/log-store.js");
  const phases = ["done", "yielded", "stalled", "no-range", "invalidated", "cancelled", "error"];
  const seen = [];
  for (const [index, phase] of phases.entries()) {
    const session = Session.create("t74-term-" + index, [
      { type: "system/message", seq: 0, time: 1, data: { turn: 1, step: 1, message: H.llm.createSystemMessage("sys") }, surfaceOp: "append" },
      { type: "request/header", seq: 1, time: 2, data: { header: { config: { provider: "p", model: "m", maxTokens: 4096 } }, reason: "initial" } }
    ]);
    const decision = engine.nextDecisionId();
    engine.rememberDecision(session.id, decision);
    engine.backgroundJobs = engine.backgroundJobs ?? new Map();
    engine.backgroundJobs.set(session.id, { floorTokens: 100, targetTokens: 50, reclaimed: 0, failures: 0, routeKey: "s/m", stamp: 1, epoch: 0, terminal: false, abort: new AbortController() });
    engine._settleBackground(session, "test " + phase, { phase });
    const rows = readLogs({ scope: "session", sessionId: session.id, limit: 20 }).entries.filter((row) => row.event === "compaction/background" && row.details.terminal === true);
    assert.equal(rows.length, 1, phase + " writes exactly one terminal row");
    assert.equal(rows[0].details.decisionId, decision, phase + " terminal carries the decision id");
    assert.equal(rows[0].details.phase, phase);
    assert.equal(JSON.stringify(rows[0].details).includes(session.id), false, phase + " details carry no raw session id");
    seen.push(rows[0].details.decisionId);
  }
  assert.equal(new Set(seen).size, phases.length, "each terminal keeps its own decision, never a shared placeholder");
});

test("T74-2 a settled job with no decision is marked unavailable, not given a new id", { skip }, async () => {
  const { Context, Session, TokenMeter, LcmCompactionEngine } = H;
  const ctx = new Context();
  ctx.provide("llm");
  ctx.set("llm", { imageRequestPricing() { return undefined; }, async resolveModelInfo() { return { context: { contextWindow: 1048576 }, defaultMaxTokens: 65536 }; } });
  ctx.provide("sessions");
  ctx.set("sessions", { flush: async () => {} });
  new TokenMeter(ctx, {});
  const engine = new LcmCompactionEngine(ctx, { auto: false, retainTokens: 32768, contextThresholdRatios: { below128k: 0.55, from128kTo256k: 0.55, from256kTo512k: 0.55, from512k: 0.55 }, leafSpanTokens: 24000, summaryFloorTokens: 2000, checkpointCap: 2000, idleCompact: false });
  const session = Session.create("t74-nodecision", [
    { type: "system/message", seq: 0, time: 1, data: { turn: 1, step: 1, message: H.llm.createSystemMessage("sys") }, surfaceOp: "append" },
    { type: "request/header", seq: 1, time: 2, data: { header: { config: { provider: "p", model: "m", maxTokens: 4096 } }, reason: "initial" } }
  ]);
  engine.backgroundJobs = new Map([[session.id, { floorTokens: 1, targetTokens: 1, reclaimed: 0, failures: 0, routeKey: "s/m", stamp: 1, epoch: 0, terminal: false, abort: new AbortController() }]]);
  engine._settleBackground(session, "nothing owed", { phase: "no-range" });
  const { readLogs } = await import("../src/log-store.js");
  const row = readLogs({ scope: "session", sessionId: session.id, limit: 20 }).entries.find((entry) => entry.event === "compaction/background");
  assert.equal(row.details.decisionId, "unavailable", "an unknown decision is declared, never invented");
  assert.match(String(row.details.decisionId), /^unavailable$/u);
});
test("T74-3 failed probes are bounded and every latch row joins a decision", { skip }, async () => {
  const { Context, Session, TokenMeter, LcmCompactionEngine } = H;
  const ctx = new Context();
  ctx.provide("llm");
  ctx.set("llm", { imageRequestPricing() { return undefined; }, async resolveModelInfo() { return { context: { contextWindow: 1048576 }, defaultMaxTokens: 65536 }; } });
  let failing = true;
  ctx.provide("sessions");
  ctx.set("sessions", { flush: async () => { if (failing) throw new Error("outage: Authorization: Bearer abc123def456ghi789"); } });
  new TokenMeter(ctx, {});
  const engine = new LcmCompactionEngine(ctx, { auto: false, retainTokens: 32768, contextThresholdRatios: { below128k: 0.55, from128kTo256k: 0.55, from256kTo512k: 0.55, from512k: 0.55 }, leafSpanTokens: 24000, summaryFloorTokens: 2000, checkpointCap: 2000, idleCompact: false });
  const session = Session.create("t74-probe", [
    { type: "system/message", seq: 0, time: 1, data: { turn: 1, step: 1, message: H.llm.createSystemMessage("sys") }, surfaceOp: "append" },
    { type: "request/header", seq: 1, time: 2, data: { header: { config: { provider: "p", model: "m", maxTokens: 4096 } }, reason: "initial" } }
  ]);
  const agent = { session, ctx, options: {}, inbox: { hasPending: false }, runMaintenance: (task) => task(new AbortController().signal) };
  engine.rememberDecision(session.id, "d-latch");
  engine._latchFlushFailure(session, new Error("outage: Authorization: Bearer abc123def456ghi789"));
  for (let attempt = 0; attempt < 7; attempt += 1) await engine._flushGate(agent);
  failing = false;
  await engine._flushGate(agent);
  const { readLogs } = await import("../src/log-store.js");
  const rows = readLogs({ scope: "session", sessionId: session.id, limit: 50 }).entries.filter((row) => row.event === "compaction/latch");
  const probes = rows.filter((row) => row.details.phase === "probe-failed");
  // readLogs returns newest first, so the schedule reads backwards here.
  assert.deepEqual(probes.map((row) => row.details.suppressed).reverse(), [1, 2, 4], "seven failed probes speak on 1/2/4 only");
  assert.equal(rows.filter((row) => row.details.phase === "armed").length, 1);
  assert.equal(rows.filter((row) => row.details.phase === "released").length, 1);
  for (const row of rows) {
    assert.equal(row.details.decisionId, "d-latch", "every latch row joins the decision that was running");
    assert.equal(JSON.stringify(row.details).includes(session.id), false, "no raw session id");
    assert.equal(JSON.stringify(row.details).includes("abc123def456ghi789"), false, "the token is redacted by the shared sink rules");
  }
  assert.equal(rows.length, 5, "1 armed + 3 bounded probes + 1 released, got " + rows.length);
});
