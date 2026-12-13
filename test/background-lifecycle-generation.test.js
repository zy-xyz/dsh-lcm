import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
process.env.DSH_HOME = mkdtempSync(path.join(tmpdir(), "lcm-lifecycle-generation-"));
const { default: Engine } = await import("../src/index.js");
const { resolveConfig } = await import("../src/config.js");

const deferred = () => {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
};
const info = { context: { contextWindow: 200000 }, defaultMaxTokens: 1000 };
const tick = () => new Promise((resolve) => setImmediate(resolve));

function fixture() {
  const events = Array.from({ length: 16 }, (_, seq) => ({ type: "user/message", seq, time: 1, data: { message: { role: "user", content: [{ type: "text", text: "old " + seq }] } } }));
  const session = { id: "generation-fixture", events, seq: events.length,
    surface: { nodes: events.map((event) => event.seq), replaceGeneration: 1 },
    eventAt: (seq) => events[seq], deriveEventMessage: (event) => event?.data?.message ?? null,
    requestHeader: () => ({ config: { provider: "fixture", model: "summary" }, tools: [] }) };
  const state = { calls: 0, saves: 0 };
  const engine = Object.create(Engine.prototype);
  engine.config = resolveConfig({ auto: true, contextThresholdRatios: { below128k: 0.25, from128kTo256k: 0.25, from256kTo512k: 0.25, from512k: 0.25 }, retainTokens: 1, headroomTokens: 1000, summaryFloorTokens: 64, leafSpanTokens: 10000, leafConcurrency: 1, fullSweepTargetShare: 0.5 });
  engine.backgroundJobs = new Map();
  engine.backgroundPasses = new Set();
  engine.pendingFloors = new Map();
  engine.ctx = { tokenMeter: { measure: () => ({ totalTokens: 80000, nodes: events.map((event) => ({ seq: event.seq, tokens: 5000, heuristicTokens: 5000 })), baseline: { kind: "estimated", tokens: 0 }, surfaceDeltaTokens: 0 }), estimateMessage: () => 100 }, llm: { resolveModelInfo: async () => info }, get: () => undefined };
  engine.logCompaction = () => {};
  engine.rememberDecision = () => {};
  engine.decisionFor = () => undefined;
  engine.nextDecisionId = () => "fixture-decision";
  engine._restorePreparedBodies = () => 0;
  engine.preparedBodies = { save: () => { state.saves += 1; }, load: () => new Map() };
  engine.summarizeLeafAhead = async (_agent, start, end) => {
    state.calls += 1;
    return { start, end, shadowedSeqs: session.surface.nodes.filter((seq) => seq >= start && seq <= end), compiled: { entries: [], stats: { tokens: 20 } } };
  };
  const agent = { session, options: {}, inbox: { hasPending: true } };
  return { engine, session, agent, state };
}

for (const reason of ["compaction engine disposed", "explicit cancel", "the configuration changed"]) {
  test("metadata gate cannot create a late job after " + reason, async () => {
    const w = fixture();
    const gate = deferred();
    w.engine.ctx.llm.resolveModelInfo = () => gate.promise;
    const pass = w.engine._backgroundCompactPass(w.agent, w.session);
    assert.equal(w.engine.backgroundJobs.size, 0, "cancellation precedes job creation");
    w.engine._cancelBackgroundJobs(reason);
    gate.resolve(info);
    await pass;
    assert.equal(w.engine.backgroundJobs.size, 0, "late metadata cannot revive cancelled work");
    assert.equal(w.engine.pendingFloors.size, 0);
    assert.equal(w.state.calls, 0, "no detached summary is admitted");
    assert.equal(w.state.saves, 0, "no paid body is persisted");
  });
}

test("cancelling an existing job drops late bodies and prevents further windows", async () => {
  const w = fixture();
  const gate = deferred();
  const started = deferred();
  const original = w.engine.summarizeLeafAhead;
  w.engine.summarizeLeafAhead = async (...args) => { started.resolve(); await gate.promise; return original(...args); };
  const pass = w.engine._backgroundCompactPass(w.agent, w.session);
  await started.promise;
  const job = w.engine.backgroundJobs.get(w.session.id);
  assert.ok(job);
  w.engine._cancelBackgroundJobs("explicit cancel");
  assert.equal(job.abort.signal.aborted, true);
  gate.resolve();
  await pass;
  assert.equal(w.engine.backgroundJobs.size, 0);
  assert.equal(job.atomicBatch, undefined);
  assert.equal(w.state.calls, 1, "only the already admitted summary drains");
  assert.equal(w.state.saves, 0, "the late body is not persisted");
});

test("a fresh generation can start while cancelled metadata is still pending", async () => {
  const w = fixture();
  const old = deferred();
  const fresh = deferred();
  let metadataCalls = 0;
  w.engine.ctx.llm.resolveModelInfo = () => (++metadataCalls === 1 ? old.promise : fresh.promise);
  w.engine._backgroundCompact(w.agent);
  assert.equal(metadataCalls, 1);
  w.engine._cancelBackgroundJobs("the configuration changed");
  w.engine._backgroundCompact(w.agent);
  assert.equal(metadataCalls, 2, "a new pass need not await cancelled metadata");
  old.resolve(info);
  await tick();
  assert.equal(w.engine.backgroundPasses.has(w.session.id), true, "old finally cannot clear the new single-flight owner");
  assert.equal(w.state.calls, 0);
  fresh.resolve(info);
  for (let count = 0; count < 30 && w.engine.backgroundPasses.has(w.session.id); count += 1) await tick();
  assert.ok(w.engine.backgroundJobs.get(w.session.id)?.atomicBatch, "normal new-generation work reaches ready while inbox remains busy");
  assert.ok(w.state.calls > 0);
  assert.equal(w.engine.backgroundPasses.has(w.session.id), false);
});

test("a closed engine cannot schedule another detached pass", async () => {
  const w = fixture();
  w.engine._cancelBackgroundJobs("compaction engine disposed", { close: true });
  w.engine._backgroundCompact(w.agent);
  await w.engine._backgroundCompactPass(w.agent, w.session);
  assert.equal(w.state.calls, 0);
  assert.equal(w.engine.backgroundJobs.size, 0);
});
