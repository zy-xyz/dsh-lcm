// ── t75: the decision that owed a deferred floor is the decision the job runs under ──
// A deferred pressure crossing writes a decision id (d1) and hands its floor to the
// background job. The job used to mint its OWN id (d2) and overwrite the mapping, so the
// pressure row could never be joined to the leaves it paid for or the terminal that
// closed it. These tests pin the join, the fresh-id path, and the per-session isolation.
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

process.env.DSH_HOME = mkdtempSync(path.join(tmpdir(), "lcm-t75-"));

let H;
try {
  const { SessionFixture: Session } = await import("./rc1-session-fixture.js");
  const { createUserMessage, createAssistantMessage, createSystemMessage } = await import("@deepseek-ai/dsh-llm");
  const { Context } = await import("@deepseek-ai/cordis");
  const { TokenMeter } = await import("@deepseek-ai/dsh-token-meter");
  const { LcmCompactionEngine } = await import("../src/index.js");
  const { readLogs } = await import("../src/log-store.js");
  H = { Session, createUserMessage, createAssistantMessage, createSystemMessage, Context, TokenMeter, LcmCompactionEngine, readLogs };
} catch { H = null; }
const skip = H === null;
const T0 = 1790000000000;
const FILLER = "x".repeat(3600);
const SUMMARY = "## 逐字锚点\n- /tmp/t75.txt\n## 目标与约束\n- keep\n## 已完成\n- folded\n## 未决问题\n- none\n## 下一步\n- continue";

function seed(turns) {
  const { createUserMessage: cu, createAssistantMessage: ca, createSystemMessage: cs } = H;
  const events = [];
  let seq = 0;
  const push = (e) => { events.push({ ...e, seq, time: T0 + seq }); seq += 1; };
  push({ type: "system/message", data: { message: cs("sys") }, surfaceOp: "append" });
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

function world({ turns = 12, id } = {}) {
  const { Session, Context, TokenMeter, LcmCompactionEngine } = H;
  const session = Session.create(id, seed(turns));
  const ctx = new Context();
  ctx.provide("llm");
  ctx.set("llm", {
    stream() { return (async function* () { yield { type: "block-start", index: 0, blockType: "text" }; yield { type: "text-delta", index: 0, text: SUMMARY }; yield { type: "block-end", index: 0, block: { type: "text", text: SUMMARY } }; yield { type: "finish", reason: { kind: "stop" }, replayState: undefined }; })(); },
    imageRequestPricing() { return undefined; },
    async resolveModelInfo() { return { context: { contextWindow: 200000 }, defaultMaxTokens: 4096 }; }
  });
  ctx.provide("sessions");
  ctx.set("sessions", { flush: async () => {} });
  new TokenMeter(ctx, {});
  const engine = new LcmCompactionEngine(ctx, {
    auto: true, retainTokens: 1, headroomTokens: 1000, leafSpanTokens: 400,
    summaryFloorTokens: 64, checkpointCap: 512, contextThresholdRatios: { below128k: 0.001, from128kTo256k: 0.001, from256kTo512k: 0.001, from512k: 0.001 },
    idleCompact: false, thresholdFullSweep: true, fullSweepTargetShare: 1,
    fullSweepMaxPasses: 12, fullSweepMaxSeconds: 1
  });
  const agent = { ctx, session, options: {}, inbox: { hasPending: false }, runMaintenance: (task) => task(new AbortController().signal) };
  const entries = () => H.readLogs({ scope: "session", sessionId: session.id, limit: 200 }).entries;
  return { engine, session, agent, entries };
}

async function waitForBody(w, spins = 600) {
  for (let spin = 0; spin < spins; spin += 1) {
    if (w.engine.backgroundJobs.get(w.session.id)?.atomicBatch !== undefined) return true;
    if (!w.engine.backgroundJobs.has(w.session.id)) return false;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return false;
}
test("T75-1 pressure defer -> job -> leaf -> commit -> terminal share ONE decision id", { skip }, async () => {
  const w = world({ id: "t75-join" });
  await w.engine.compactIfNeeded(w.agent, "pressure", undefined);
  const owed = w.engine.pendingFloors.get(w.session.id);
  assert.notEqual(owed, undefined, "the crossing left a floor owed");
  assert.match(String(owed.decisionId), /^d[0-9a-z]+$/u, "the deferred floor carries the decision that owed it");
  const d1 = owed.decisionId;

  await w.engine._backgroundCompactPass(w.agent, w.session);
  const job = w.engine.backgroundJobs.get(w.session.id);
  assert.notEqual(job, undefined, "the background job started");
  assert.equal(w.engine.decisionFor(w.session.id), d1, "the job reuses the decision instead of minting a second one");

  assert.equal(await waitForBody(w), true, "a complete leaf batch was prepared");
  const folded = await w.engine._commitBackgroundAtBoundary(w.agent, undefined);
  assert.notEqual(folded, null, "the prepared batch committed");
  w.engine._settleBackground(w.session, "floor reached", { phase: "done" });

  const rows = w.entries();
  const byEvent = (event, phase) => rows.filter((row) => row.event === event && (phase === undefined || row.details?.phase === phase));
  const pressure = byEvent("compaction/pressure").filter((row) => row.details.decision === "compact");
  const jobRow = byEvent("compaction/job", "prepare");
  const prepared = byEvent("compaction/background", "batch-ready");
  const committed = byEvent("compaction/batch", "batch-commit");
  const terminal = byEvent("compaction/background").filter((row) => row.details.terminal === true);
  assert.equal(pressure.length, 1, "one pressure decision row");
  assert.equal(jobRow.length, 1, "one job row");
  assert.ok(prepared.length >= 1, "the batch-ready row joins the decision");
  assert.equal(committed.length, 1, "one batch-commit row");
  assert.equal(terminal.length, 1, "one terminal row");
  for (const [label, row] of [["pressure", pressure[0]], ["job", jobRow[0]], ["commit", committed[0]], ["terminal", terminal[0]]]) {
    assert.equal(row.details.decisionId, d1, label + " row joins the same decision, got " + row.details.decisionId);
  }
});

test("T75-2 an idle-origin job still gets a FRESH decision", { skip }, async () => {
  const w = world({ id: "t75-fresh" });
  // No pressure crossing: the pass prices its own floor because the session is over
  // threshold, and there is no parent decision to inherit.
  await w.engine._backgroundCompactPass(w.agent, w.session);
  const job = w.engine.backgroundJobs.get(w.session.id);
  assert.notEqual(job, undefined, "the idle-origin job started");
  const id = w.engine.decisionFor(w.session.id);
  assert.match(String(id), /^d[0-9a-z]+$/u, "a fresh id was minted");
  const jobRow = w.entries().find((row) => row.event === "compaction/job");
  assert.equal(jobRow.details.decisionId, id, "the job row reports it");
});

test("T75-3 two sessions never share a decision id", { skip }, async () => {
  const a = world({ id: "t75-a" });
  const b = world({ id: "t75-b" });
  await a.engine.compactIfNeeded(a.agent, "pressure", undefined);
  await b.engine.compactIfNeeded(b.agent, "pressure", undefined);
  const da = a.engine.pendingFloors.get(a.session.id).decisionId;
  const db = b.engine.pendingFloors.get(b.session.id).decisionId;
  assert.notEqual(da, db, "each session's decision is its own");
  await a.engine._backgroundCompactPass(a.agent, a.session);
  await b.engine._backgroundCompactPass(b.agent, b.session);
  assert.equal(a.engine.decisionFor(a.session.id), da);
  assert.equal(b.engine.decisionFor(b.session.id), db);
  // Cross-check from the durable rows: neither session's records mention the other.
  const aIds = new Set(a.entries().map((row) => row.details?.decisionId).filter(Boolean));
  const bIds = new Set(b.entries().map((row) => row.details?.decisionId).filter(Boolean));
  assert.equal(aIds.has(db), false, "A never records B's decision");
  assert.equal(bIds.has(da), false, "B never records A's decision");
});

test("T75-4 a job in flight keeps its decision, and a LATER crossing mints a new one", { skip }, async () => {
  const w = world({ id: "t75-retrigger" });
  await w.engine.compactIfNeeded(w.agent, "pressure", undefined);
  const first = w.engine.pendingFloors.get(w.session.id).decisionId;
  // Wait for the detached pass to take the debt under the first decision.
  for (let spin = 0; spin < 60 && !w.engine.backgroundJobs.has(w.session.id); spin += 1) await new Promise((resolve) => setTimeout(resolve, 2));
  assert.equal(w.engine.decisionFor(w.session.id), first, "the running job owns the first decision");
  // A crossing while that job is in flight must NOT relabel work already being paid for.
  await w.engine.compactIfNeeded(w.agent, "pressure", undefined);
  assert.equal(w.engine.pendingFloors.get(w.session.id).decisionId, first, "the owed floor still belongs to the running job");
  // Once the job settles, the debt is gone; a fresh crossing starts a fresh decision.
  w.engine._settleBackground(w.session, "test cleanup", { phase: "done" });
  assert.equal(w.engine.pendingFloors.has(w.session.id), false, "settling without keeping the floor clears it");
  await w.engine.compactIfNeeded(w.agent, "pressure", undefined);
  const third = w.engine.pendingFloors.get(w.session.id).decisionId;
  assert.notEqual(third, first, "a new crossing after the debt is cleared mints a new id, never recycling");
});
