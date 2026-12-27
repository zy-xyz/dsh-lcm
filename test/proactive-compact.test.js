// ── model-requested compaction: candidates, jobs, safe-boundary commits ─────
// The contract this file pins (t9): the model picks a span the ENGINE offered and
// a summary budget the ENGINE can honour; it never names seqs, never mutates the
// surface from inside a tool call, and a reload cannot turn an interrupted
// preparation into a silent success.
//
// Group A drives the ledger directly over a folded fake session: refusals,
// idempotency, expiry, staleness and reload. Group B drives a REAL session, a real
// region transaction and a real engine with only the LLM transport stubbed, and
// proves the commit lands between steps (never inside the call) and that the
// checkpoint really folds the span.
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { ProactiveCompaction, ProactiveError, CANDIDATE_TTL_MS, READY_TTL_MS, estimateOfferCost } from "../src/proactive.js";
import { PreparedBodyStore } from "../src/prepared-store.js";
import { defineCompactTool, renderJob } from "../src/proactive-tool.js";

let foldSurface;
try {
  ({ foldSurface } = await import("@deepseek-ai/dsh-session/surface"));
} catch (error) {
  if (!["ERR_PACKAGE_PATH_NOT_EXPORTED", "ERR_MODULE_NOT_FOUND"].includes(error.code)) throw error;
  ({ foldSurface } = await import("@deepseek-ai/dsh-session-store"));
}

const SURFACE_TYPES = new Set(["system/message", "developer/message", "user/message", "assistant/message", "tool/result"]);

function withMarker(event) {
  if (SURFACE_TYPES.has(event.type)) {
    return event.surfaceOp === undefined ? { ...event, surfaceOp: "append" } : event;
  }
  const { surfaceOp, sourceEventSeqs, ...rest } = event;
  return rest;
}

/** A real fold over a mutable event list, so a content edit is observable. */
function fakeSession(turns = 6, fill = 400) {
  const events = [
    { type: "system/message", seq: 0, time: 1, data: { message: { role: "system", content: [{ type: "text", text: "system prompt" }] } } }
  ];
  let seq = 1;
  for (let turn = 1; turn <= turns; turn += 1) {
    events.push({ type: "turn/start", seq: seq++, time: 1, data: { turn } });
    events.push({ type: "user/message", seq: seq++, time: 1, data: { content: [{ type: "text", text: "q" + turn + " " + "x".repeat(fill) }] } });
    events.push({
      type: "assistant/message",
      seq: seq++,
      time: 1,
      data: { turn, step: 1, message: { role: "assistant", content: [{ type: "text", text: "a" + turn + " " + "y".repeat(fill) }] } }
    });
    events.push({ type: "turn/end", seq: seq++, time: 1, data: { turn } });
  }
  const list = events.map(withMarker);
  return {
    id: "proactive-fake",
    events: list,
    get surface() {
      const folded = foldSurface(list);
      return { nodes: folded.nodes, replaceGeneration: folded.replaceGeneration ?? 0 };
    },
    eventAt: (s) => list.find((event) => event.seq === s),
    // The harness's per-type projection: a user message IS its data, a system or
    // assistant message carries data.message. A flat `data.message ?? null` would make
    // every user node hash to the empty string, which is exactly how a content-rewrite
    // test can pass while the digest never changes.
    deriveEventMessage(event) {
      if (event.type === "user/message") return event.data ?? null;
      if (event.type === "system/message" || event.type === "assistant/message") return event.data?.message ?? null;
      return null;
    },
    requestHeader: () => ({ config: { provider: "p", model: "m" } }),
    append(type, data, metadata) {
      const event = withMarker({ type, seq: list.length, time: 1, data, ...(metadata ?? {}) });
      foldSurface([...list, event]);
      list.push(event);
      return event;
    }
  };
}

/** Fixed-price meter: every surface node is worth 100 tokens. */
function fakeMeter() {
  return {
    measure(session) {
      const nodes = session.surface.nodes.map((seq) => ({ seq, tokens: 100, heuristicTokens: 100 }));
      return { nodes, totalTokens: nodes.length * 100, baseline: { kind: "estimated", tokens: 0 }, surfaceDeltaTokens: 0 };
    },
    estimateMessage: () => 120
  };
}

const CONFIG = {
  summaryFloorTokens: 64,
  checkpointCap: 512,
  summaryRatio: 0.2,
  maxTokens: 512,
  leafSpanTokens: 500,
  condensationFanin: 4
};

/**
 * One ledger over a fresh directory.
 * @param options - clock, compile stub and config overrides.
 */
function ledger({ clock = () => Date.now(), compile, config = CONFIG, dir, bodyStore } = {}) {
  const calls = [];
  const store = dir ?? mkdtempSync(path.join(tmpdir(), "lcm-proactive-"));
  const manager = new ProactiveCompaction({
    meter: fakeMeter(),
    compile: compile ?? (async (prepared) => {
      calls.push(prepared);
      return { stats: { tokens: 50 }, entries: [{ seq: prepared.start, text: "body", kind: "checkpoint" }], provider: "p", model: "m" };
    }),
    config,
    dir: store,
    clock,
    bodyStore
  });
  return { manager, calls, dir: store };
}

const SPEC = { retainTokens: 0, thresholdTokens: 1000 };

function settled(result) {
  return result;
}

// ── A. the ledger ──────────────────────────────────────────────────────────

test("offer economics charges only the rewritten suffix and rounds up to whole requests", () => {
  const nodes = [{ seq: 90, tokens: 1000 }, { seq: 3, tokens: 200 }];
  const early = estimateOfferCost(nodes, 90, 1000, 100, 2000);
  assert.equal(early.suffix_tokens, 200);
  assert.equal(early.fixed_cached_equivalent, 36700);
  assert.equal(early.break_even_requests, 41);
  assert.equal(estimateOfferCost(nodes, 3, 1000, 100, 2000).break_even_requests, 30);
  assert.equal(estimateOfferCost(nodes, 3, 100, 100, 2000).break_even_requests, null);
});

test("offer mints opaque, stable candidate ids inside the engine budget window", { skip: foldSurface === null }, () => {
  const session = fakeSession();
  const { manager } = ledger();
  const first = manager.offer(session, SPEC);
  assert.equal(first.state, "offered");
  assert.ok(first.candidates.length > 0, "a 6-turn session has a compactable prefix");
  assert.ok(first.candidates.length <= 3, "candidates are bounded");
  for (const candidate of first.candidates) {
    assert.match(candidate.candidate_id, /^[0-9a-f-]{36}$/u, "ids are opaque uuids, not seqs");
    assert.ok(candidate.span_tokens > 0);
    assert.equal(candidate.cost_estimate.scenario, "warm_span_with_recall");
    assert.ok(candidate.cost_estimate.expected_rework_cached_equivalent > 0);
    assert.ok(candidate.cost_estimate.suffix_tokens >= SPEC.retainTokens);
    assert.equal(candidate.budget.min, CONFIG.summaryFloorTokens);
    assert.equal(candidate.budget.max, CONFIG.checkpointCap);
    assert.ok(candidate.budget.default >= candidate.budget.min && candidate.budget.default <= candidate.budget.max);
  }
  const second = manager.offer(session, SPEC);
  assert.deepEqual(
    second.candidates.map((candidate) => candidate.candidate_id),
    first.candidates.map((candidate) => candidate.candidate_id),
    "the same span with the same bytes gets the same id: offer cannot farm candidates"
  );
});

test("apply returns before the model call and never touches the surface", { skip: foldSurface === null }, async () => {
  const session = fakeSession();
  const before = session.surface.nodes.length;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const { manager } = ledger({
    compile: async (prepared) => {
      await gate;
      return { stats: { tokens: 50 }, entries: [{ seq: prepared.start, text: "body", kind: "checkpoint" }] };
    }
  });
  const offer = manager.offer(session, SPEC);
  const candidate = offer.candidates[0];
  const applied = manager.apply({ session, agent: { session }, requestId: "req-1", candidateId: candidate.candidate_id });
  assert.equal(applied.state, "preparing");
  assert.ok(applied.job_id.length > 0);
  assert.equal(session.surface.nodes.length, before, "no surface change while preparing");
  assert.equal(manager.status(session, applied.job_id).state, "preparing");
  release();
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  const ready = manager.status(session, applied.job_id);
  assert.equal(ready.state, "ready");
  assert.ok(ready.framed_tokens > 0);
  assert.ok(ready.estimated_reclaim > 0);
  assert.equal(session.surface.nodes.length, before, "still no surface change: ready is not committed");
});

test("a forged, expired or foreign candidate is refused and nothing is written", { skip: foldSurface === null }, () => {
  const session = fakeSession();
  const other = fakeSession();
  other.id = "proactive-other";
  let now = 1_800_000_000_000;
  const { manager } = ledger({ clock: () => now });
  const offer = manager.offer(session, SPEC);

  assert.throws(
    () => manager.apply({ session, agent: { session }, requestId: "r1", candidateId: "forged-id" }),
    (error) => error instanceof ProactiveError && error.code === "CANDIDATE_UNKNOWN"
  );
  // A candidate belongs to the session it was minted for.
  assert.throws(
    () => manager.apply({ session: other, agent: { session: other }, requestId: "r2", candidateId: offer.candidates[0].candidate_id }),
    (error) => error instanceof ProactiveError && error.code === "CANDIDATE_UNKNOWN"
  );
  now += CANDIDATE_TTL_MS + 1;
  assert.throws(
    () => manager.apply({ session, agent: { session }, requestId: "r3", candidateId: offer.candidates[0].candidate_id }),
    (error) => error instanceof ProactiveError && error.code === "CANDIDATE_EXPIRED"
  );
  assert.equal(manager.jobs.size === 0 || manager.activeJob(session.id) === undefined, true, "no job was started");
});

test("a budget outside the published window is refused, not clamped", { skip: foldSurface === null }, () => {
  const session = fakeSession();
  const { manager } = ledger();
  const candidate = manager.offer(session, SPEC).candidates[0];
  for (const bad of [1, CONFIG.checkpointCap + 1]) {
    assert.throws(
      () => manager.apply({ session, agent: { session }, requestId: "req-b" + bad, candidateId: candidate.candidate_id, targetTokens: bad }),
      (error) => error instanceof ProactiveError && error.code === "BUDGET_UNSUPPORTED" && error.message.includes(String(CONFIG.summaryFloorTokens)),
      "the refusal names the supported range"
    );
  }
  const ok = manager.apply({ session, agent: { session }, requestId: "req-ok", candidateId: candidate.candidate_id, targetTokens: CONFIG.checkpointCap });
  assert.equal(ok.target_summary_tokens, CONFIG.checkpointCap, "a supported budget is used verbatim");
});

test("one request id yields one job, and one session runs one job at a time", { skip: foldSurface === null }, async () => {
  const session = fakeSession();
  const { manager } = ledger();
  const candidates = manager.offer(session, SPEC).candidates;
  const first = manager.apply({ session, agent: { session }, requestId: "req-a", candidateId: candidates[0].candidate_id });
  const retry = manager.apply({ session, agent: { session }, requestId: "req-a", candidateId: candidates[0].candidate_id });
  assert.equal(retry.job_id, first.job_id, "a retried request returns the SAME job");
  assert.equal(retry.state, "already_started");
  if (candidates.length > 1) {
    assert.throws(
      () => manager.apply({ session, agent: { session }, requestId: "req-b", candidateId: candidates[1].candidate_id }),
      (error) => error instanceof ProactiveError && error.code === "JOB_BUSY"
    );
  }
  manager.cancel(session, first.job_id);
  await new Promise((resolve) => setImmediate(resolve));
});

test("a tail append keeps the candidate valid; a change inside the span makes it stale", { skip: foldSurface === null }, () => {
  const session = fakeSession();
  const { manager } = ledger();
  const candidate = manager.offer(session, SPEC).candidates[0];
  // The user says something new: appended to the tail, outside the priced span.
  session.append("user/message", { content: [{ type: "text", text: "a fresh question" }] }, { surfaceOp: "append" });
  const applied = manager.apply({ session, agent: { session }, requestId: "req-tail", candidateId: candidate.candidate_id });
  assert.notEqual(applied.state, "stale", "growth at the tail must not invalidate a priced span");
  manager.cancel(session, applied.job_id);
  // Now the CONTENT of the span itself changes (the same seqs, different bytes).
  // The OLD candidate is applied directly - re-offering would (correctly) mint a
  // fresh id for the new bytes and hide the point of this case.
  const target = session.events.find(
    (event) => event.type === "user/message" && event.seq >= candidate.span.start && event.seq <= candidate.span.end
  );
  target.data.content[0].text = "rewritten history";
  const verdict = manager.apply({ session, agent: { session }, requestId: "req-rewrite", candidateId: candidate.candidate_id });
  assert.equal(verdict.state, "stale", "a rewritten span is stale and nothing is written");
  assert.equal(verdict.reason_code, "SPAN_UNSTABLE");
  assert.equal(verdict.surface_unchanged, true);
  assert.equal(verdict.reusable_prepared, false);
  assert.equal(verdict.pre_estimate_tokens, candidate.span_tokens);
  assert.equal(verdict.post_estimate_tokens, null);
  assert.match(verdict.decision_tag, /^d[0-9a-z]+$/u);
  assert.match(verdict.job_tag, /^[0-9a-f]{12}$/u);
  assert.match(verdict.session_tag, /^[0-9a-f]{8}$/u);
});

test("cancel aborts an in-flight preparation and reports it as cancelled", { skip: foldSurface === null }, async () => {
  const session = fakeSession();
  let seenSignal;
  const { manager } = ledger({
    compile: (prepared, agent, signal) => {
      seenSignal = signal;
      return new Promise((resolve, reject) => {
        signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
    }
  });
  const candidate = manager.offer(session, SPEC).candidates[0];
  const job = manager.apply({ session, agent: { session }, requestId: "req-c", candidateId: candidate.candidate_id });
  const cancelled = manager.cancel(session, job.job_id);
  assert.equal(cancelled.state, "cancelled");
  assert.equal(seenSignal.aborted, true, "the model call was aborted");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(manager.status(session, job.job_id).state, "cancelled", "a late rejection cannot overwrite the verdict");
});

test("a reload reports an interrupted preparation instead of forgetting it", { skip: foldSurface === null }, async () => {
  const session = fakeSession();
  const dir = mkdtempSync(path.join(tmpdir(), "lcm-proactive-reload-"));
  const first = ledger({ dir });
  const candidate = first.manager.offer(session, SPEC).candidates[0];
  const job = first.manager.apply({
    session,
    agent: { session },
    requestId: "req-reload",
    candidateId: candidate.candidate_id
  });
  // A brand-new process over the same store: the body lived in memory, so the only
  // honest answer is "interrupted".
  const second = ledger({ dir });
  const reloaded = second.manager.status(session, job.job_id);
  assert.equal(reloaded.state, "interrupted");
  assert.equal(reloaded.error.code, "INTERRUPTED");
  assert.equal(second.manager.hasBoundaryWork(session.id), false, "a transient record alone does not prove disposal");
  first.manager.cancel(session, job.job_id);
  await new Promise((resolve) => setImmediate(resolve));
});

test("an engine-disposal interruption is retried once and auto-commits", { skip: foldSurface === null }, async () => {
  const session = fakeSession();
  const dir = mkdtempSync(path.join(tmpdir(), "lcm-proactive-retry-"));
  const first = ledger({ dir });
  const candidate = first.manager.offer(session, SPEC).candidates[0];
  const job = first.manager.apply({ session, agent: { session }, requestId: "req-retry", candidateId: candidate.candidate_id });
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(first.manager.status(session, job.job_id).state, "ready");
  first.manager.interruptAll("compaction engine disposed");
  assert.equal(first.manager.status(session, job.job_id).state, "interrupted");
  assert.equal(first.calls.length, 1);

  const second = ledger({ dir });
  assert.equal(second.manager.hasBoundaryWork(session.id), true);
  assert.deepEqual(second.manager.takeBoundaryWork({ session }), []);
  assert.equal(second.manager.status(session, job.job_id).state, "preparing");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(second.manager.status(session, job.job_id).state, "commit_scheduled", "the retry completes with a scheduled commit");
  assert.equal(second.calls.length, 1, "the retry paid for one new preparation");
  assert.equal(second.manager.hasBoundaryWork(session.id), true);
  assert.deepEqual(second.manager.takeBoundaryWork({ session }).map((item) => item.id), [job.job_id]);
  assert.deepEqual(second.manager.takeBoundaryWork({ session }), []);
  assert.equal(second.calls.length, 1);
});

test("the prepared body survives an engine reload so the retry does not re-summarize", { skip: foldSurface === null }, async () => {
  const session = fakeSession();
  const dir = mkdtempSync(path.join(tmpdir(), "lcm-proactive-body-"));
  const bodyStore = new PreparedBodyStore({ dir: path.join(dir, "prepared") });
  const first = ledger({ dir, bodyStore });
  const candidate = first.manager.offer(session, SPEC).candidates[0];
  const job = first.manager.apply({ session, agent: { session }, requestId: "req-restore", candidateId: candidate.candidate_id });
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(first.manager.status(session, job.job_id).state, "ready");
  const original = first.manager.jobs.get(session.id).get(job.job_id).compiled;
  assert.equal(bodyStore.load(session.id).size, 1);

  first.manager.interruptAll("compaction engine disposed");
  let compileCalls = 0;
  const reloadedStore = new PreparedBodyStore({ dir: path.join(dir, "prepared") });
  const second = ledger({ dir, bodyStore: reloadedStore, compile: async () => { compileCalls += 1; throw new Error("must not re-summarize when the body survived"); } });
  const [retried] = second.manager.takeBoundaryWork({ session });
  assert.equal(retried.state, "commit_scheduled");
  assert.deepEqual(retried.compiled.entries, original.entries);
  assert.equal(compileCalls, 0, "the restored body needed no model call");
  second.manager.settleCommit(session.id, job.job_id, { net: 100, framed: 50 });
  assert.equal(second.manager.status(session, job.job_id).state, "committed");
  assert.equal(new PreparedBodyStore({ dir: reloadedStore.dir }).load(session.id).size, 0, "a committed body is forgotten on disk");
});

test("a mismatched saved body is prepared again once under the original job identity", { skip: foldSurface === null }, async () => {
  const session = fakeSession();
  const agent = { session };
  const identity = { routeKey: "provider/model", stamp: "config" };
  const dir = mkdtempSync(path.join(tmpdir(), "lcm-proactive-mismatch-"));
  const store = new PreparedBodyStore({ dir: path.join(dir, "prepared") });
  const { manager } = ledger({ dir, bodyStore: store });
  const candidateId = manager.offer(session, SPEC, identity).candidates[0].candidate_id;
  const { job_id: id } = manager.apply({ session, agent, requestId: "cache-miss", candidateId, ...identity });
  await new Promise((resolve) => setImmediate(resolve));
  const [entry] = store.load(session.id).values();
  store.save(session.id, { ...entry, stamp: "different" });
  manager.interruptAll("compaction engine disposed");
  const next = ledger({ dir, bodyStore: new PreparedBodyStore({ dir: store.dir }) });
  assert.deepEqual(next.manager.takeBoundaryWork(agent, undefined, identity), []);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(next.calls.length, 1);
  assert.equal(next.manager.takeBoundaryWork(agent, undefined, identity)[0].id, id);
});

test("an interruption that is not an engine reload does not retry", { skip: foldSurface === null }, async () => {
  const session = fakeSession();
  const dir = mkdtempSync(path.join(tmpdir(), "lcm-proactive-noretry-"));
  const first = ledger({ dir });
  const candidate = first.manager.offer(session, SPEC).candidates[0];
  const job = first.manager.apply({ session, agent: { session }, requestId: "req-noretry", candidateId: candidate.candidate_id });
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  first.manager.interruptAll("the configuration changed");
  const second = ledger({ dir });
  assert.equal(second.manager.hasBoundaryWork(session.id), false);
  assert.deepEqual(second.manager.takeBoundaryWork({ session }), []);
  assert.equal(second.calls.length, 0);
  assert.equal(second.manager.status(session, job.job_id).state, "interrupted");
});

test("a late prepare rejection cannot overwrite disposal or grant a second reload retry", { skip: foldSurface === null }, async () => {
  const session = fakeSession();
  const agent = { session };
  const signals = [];
  const compile = (prepared, owner, signal) => new Promise((resolve, reject) => {
    signals.push(signal);
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
  const { dir, manager } = ledger({ compile });
  const candidateId = manager.offer(session, SPEC).candidates[0].candidate_id;
  const { job_id: id } = manager.apply({ session, agent, requestId: "in-flight", candidateId });
  assert.equal(manager.status(session, id).state, "preparing");
  manager.interruptAll("compaction engine disposed");
  assert.equal(signals[0].aborted, true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(manager.status(session, id).state, "interrupted");

  const second = ledger({ dir, compile }).manager;
  assert.equal(second.hasBoundaryWork(session.id), true);
  assert.deepEqual(second.takeBoundaryWork(agent), []);
  assert.equal(second.status(session, id).state, "preparing");
  second.interruptAll("compaction engine disposed");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(signals[1].aborted, true);
  const third = ledger({ dir, compile }).manager;
  assert.equal(third.hasBoundaryWork(session.id), false);
  assert.deepEqual(third.takeBoundaryWork(agent), []);
  assert.equal(third.status(session, id).state, "interrupted");
  assert.equal(signals.length, 2);
});

test("a retry waits until the ledger can record its one attempt", { skip: foldSurface === null }, () => {
  const session = fakeSession();
  const { manager, dir } = ledger();
  const candidateId = manager.offer(session, SPEC).candidates[0].candidate_id;
  manager.apply({ session, agent: { session }, requestId: "blocked-save", candidateId });
  manager.interruptAll("compaction engine disposed");
  const next = ledger({ dir });
  next.manager.save = () => false;
  assert.deepEqual(next.manager.takeBoundaryWork({ session }), []);
  assert.equal(next.calls.length, 0);
  assert.equal(next.manager.hasBoundaryWork(session.id), true);
  delete next.manager.save;
  next.manager.takeBoundaryWork({ session });
  assert.equal(next.calls.length, 1);
});

test("cancelling an interruption before the next boundary revokes its retry", { skip: foldSurface === null }, () => {
  const session = fakeSession();
  const { manager, dir } = ledger();
  const candidateId = manager.offer(session, SPEC).candidates[0].candidate_id;
  const job = manager.apply({ session, agent: { session }, requestId: "cancel-pending", candidateId });
  manager.interruptAll("compaction engine disposed");
  const next = ledger({ dir });
  assert.equal(next.manager.cancel(session, job.job_id).state, "cancelled");
  assert.equal(next.manager.hasBoundaryWork(session.id), false);
  assert.deepEqual(next.manager.takeBoundaryWork({ session }), []);
  assert.equal(next.calls.length, 0);
});

for (const state of ["timed_out", "failed", "cancelled", "stale"]) {
  test(`engine disposal never retries a ${state} job`, { skip: foldSurface === null }, async () => {
    const session = fakeSession();
    let now = 100;
    const dir = mkdtempSync(path.join(tmpdir(), "lcm-proactive-terminal-"));
    const bodyStore = new PreparedBodyStore({ dir: path.join(dir, "prepared") });
    const { manager } = ledger({ clock: () => now, dir, bodyStore });
    const candidateId = manager.offer(session, SPEC).candidates[0].candidate_id;
    const { job_id: id } = manager.apply({ session, agent: { session }, requestId: state, candidateId });
    await new Promise((resolve) => setImmediate(resolve));
    if (state === "timed_out") now += READY_TTL_MS + 1;
    if (state === "cancelled") manager.cancel(session, id);
    if (state === "failed") manager.settleCommit(session.id, id, { error: new Error("commit failed") });
    if (state === "stale") manager.settleCommit(session.id, id, { error: { code: "changed" } });
    assert.equal(manager.status(session, id).state, state);
    assert.equal(bodyStore.load(session.id).size, 0);
    manager.interruptAll("compaction engine disposed");
    const next = ledger({ dir });
    assert.equal(next.manager.hasBoundaryWork(session.id), false);
    assert.deepEqual(next.manager.takeBoundaryWork({ session }), []);
    assert.equal(next.manager.status(session, id).state, state);
    assert.equal(next.calls.length, 0);
  });
}

test("a changed span or identity closes the interrupted job before any new preparation", { skip: foldSurface === null }, () => {
  for (const change of ["digest", "routeKey", "stamp"]) {
    const session = fakeSession();
    const identity = { routeKey: "provider/model", stamp: "config" };
    const { manager, dir } = ledger();
    const candidate = manager.offer(session, SPEC, identity).candidates[0];
    const { job_id: id } = manager.apply({ session, agent: { session }, requestId: change, candidateId: candidate.candidate_id, ...identity });
    manager.interruptAll("compaction engine disposed");
    if (change === "digest") session.events.find((event) => event.type === "user/message").data.content[0].text = "changed";
    else identity[change] = "changed";
    const next = ledger({ dir });
    assert.deepEqual(next.manager.takeBoundaryWork({ session }, undefined, identity), []);
    assert.equal(next.manager.status(session, id).state, "stale", change);
    assert.equal(next.calls.length, 0);
  }
});

test("a body that would not shrink fails before it can be committed", { skip: foldSurface === null }, async () => {
  const session = fakeSession();
  const { manager } = ledger({
    // The framed price comes from the meter (120 tokens); a body is fine, so this
    // case needs a span whose route price is BELOW the framed price. Two nodes with
    // a 100-token price each is 200, still above 120 - so the meter is lowered here.
    compile: async (prepared) => ({ stats: { tokens: 50 }, entries: [{ seq: prepared.start, text: "body", kind: "checkpoint" }] })
  });
  // 200 tokens per node puts the span well above the framing price, and the meter's
  // replacement price (9000) is far above the span - so the only possible verdict is
  // SHRINK_FAILED, which is what a commit would have discovered after paying for it.
  manager.meter = {
    measure: (s) => ({ nodes: s.surface.nodes.map((seq) => ({ seq, tokens: 200, heuristicTokens: 200 })), totalTokens: s.surface.nodes.length * 200 }),
    estimateMessage: () => 9000
  };
  const candidate = manager.offer(session, SPEC).candidates[0];
  const job = manager.apply({ session, agent: { session }, requestId: "req-shrink", candidateId: candidate.candidate_id });
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  const state = manager.status(session, job.job_id).state;
  assert.equal(state, "failed");
  const refused = manager.status(session, job.job_id);
  assert.equal(refused.error.code, "SHRINK_FAILED");
  assert.equal(refused.reason_code, "NO_NET_TOKEN_RECOVERY");
  assert.equal(refused.surface_unchanged, true);
  assert.equal(refused.reusable_prepared, false);
  assert.equal(refused.pre_estimate_tokens, refused.span_tokens);
  assert.equal(refused.post_estimate_tokens, refused.framed_tokens);
  assert.match(refused.decision_tag, /^d[0-9a-z]+$/u);
  assert.match(refused.job_tag, /^[0-9a-f]{12}$/u);
  assert.match(refused.session_tag, /^[0-9a-f]{8}$/u);
});

test("renderJob exposes refusal receipt fields in its visible text and payload", () => {
  const receipt = {
    state: "failed", guidance: "offer again", reason_code: "NO_NET_TOKEN_RECOVERY",
    decision_tag: "d1", job_tag: "0123456789ab", session_tag: "01234567",
    pre_estimate_tokens: 500, post_estimate_tokens: 500,
    surface_unchanged: true, reusable_prepared: false
  };
  const rendered = renderJob(receipt);
  assert.equal(rendered.reason_code, receipt.reason_code);
  assert.equal(rendered.surface_unchanged, true);
  assert.match(rendered.text, /NO_NET_TOKEN_RECOVERY/u);
  assert.match(rendered.text, /500->500/u);
});

test("the tool definition exposes the four actions and no seq input", { skip: foldSurface === null }, () => {
  const tool = defineCompactTool({ lcmCompact: async () => ({ text: "x", state: "ok" }) });
  assert.equal(tool.name, "lcm_compact");
  assert.deepEqual(tool.parameters.properties.action.enum, ["offer", "apply", "status", "commit", "cancel", "handoff"]);
  const names = Object.keys(tool.parameters.properties);
  assert.equal(names.some((name) => /seq|start|end|range/iu.test(name)), false, "there is no way to name a raw seq span");
});

test("a ready body expires after its window and says nothing was written", { skip: foldSurface === null }, async () => {
  const session = fakeSession();
  let now = 1_800_000_000_000;
  const { manager } = ledger({ clock: () => now });
  const candidate = manager.offer(session, SPEC).candidates[0];
  const job = manager.apply({ session, agent: { session }, requestId: "req-ttl", candidateId: candidate.candidate_id });
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(manager.status(session, job.job_id).state, "ready");
  now += READY_TTL_MS + 1;
  const expired = manager.status(session, job.job_id);
  assert.equal(expired.state, "timed_out");
  assert.equal(manager.commit(session, job.job_id).state, "timed_out");
});


// ── B. the real engine: the safe boundary and the commit ────────────────────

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
const SUMMARY = "## 逐字锚点\n- /tmp/proactive.txt\n## 用户事实\n- user.task = compact | fact\n## 目标与约束\n- keep working\n## 已完成\n- folded\n## 未决问题\n- none\n## 下一步\n- continue";

/** A real log with complete turns plus a last turn left open. */
function seedTurns(turns) {
  const { createUserMessage, createAssistantMessage, createSystemMessage } = harness;
  const seed = [];
  let seq = 0;
  const push = (event) => {
    seed.push({ ...event, seq, time: T0 + seq });
    seq += 1;
  };
  push({ type: "system/message", data: { message: createSystemMessage("system prompt for the proactive probe") }, surfaceOp: "append" });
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
    // Leave the LAST turn open: an automatic transaction runs inside a turn, and the
    // pre-step boundary is inside one too.
    if (turn < turns) push({ type: "turn/end", data: { turn: turn } });
  }
  return seed;
}

/** A real session, meter and engine; only the transport is stubbed. */
function realWorld({ turns = 6 } = {}) {
  const { Session, Context, TokenMeter, LcmCompactionEngine } = harness;
  const id = "session-proactive-" + Math.random().toString(36).slice(2, 8);
  const session = Session.create(id, seedTurns(turns));
  const ctx = new Context();
  const llmCalls = [];
  const flushes = { count: 0 };
  ctx.provide("llm");
  ctx.set("llm", {
    stream(options) {
      llmCalls.push(options);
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
  ctx.set("sessions", { flush: async () => { flushes.count += 1; } });
  const meter = new TokenMeter(ctx, {});
  const engine = new LcmCompactionEngine(ctx, {
    auto: true,
    retainTokens: 1,
    leafSpanTokens: 400,
    summaryFloorTokens: 64,
    checkpointCap: 512,
    contextThresholdRatios: { below128k: 0.001, from128kTo256k: 0.001, from256kTo512k: 0.001, from512k: 0.001 },
    thresholdFullSweep: true,
    fullSweepTargetShare: 1
  });
  const agent = { ctx: ctx, session, options: {}, inbox: { hasPending: false }, runMaintenance: (task) => task(new AbortController().signal) };
  const starts = () => session.log.filter((event) => event.type === "compaction/start").length;
  const checkpoints = () => session.log.filter((event) => event.type === "user/message" && event.data?.source?.kind === "compact-checkpoint").length;
  return { engine, session, agent, llmCalls, flushes, meter, starts, checkpoints };
}

/** Wait until a job reaches a state, without polling in a tight loop. */
async function until(manager, session, jobId, wanted, attempts = 60) {
  for (let index = 0; index < attempts; index += 1) {
    const payload = manager.status(session, jobId);
    if (payload.state === wanted) return payload;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return manager.status(session, jobId);
}

test("the engine's tool offers candidates, prepares off-surface, and commits at the boundary", { skip: skipReal }, async () => {
  const w = realWorld();
  const offer = await w.engine.lcmCompact({ action: "offer" }, { agent: w.agent });
  assert.equal(offer.state, "offered");
  assert.ok(offer.candidates.length > 0, "a 6-turn session has a compactable prefix");
  assert.ok(offer.text.includes(offer.candidates[0].candidate_id), "the text carries the id the model must echo");
  assert.equal(w.starts(), 0, "offer writes nothing");

  const candidate = offer.candidates[0];
  const applied = await w.engine.lcmCompact(
    { action: "apply", request_id: "req-e2e", candidate_id: candidate.candidate_id },
    { agent: w.agent }
  );
  assert.equal(applied.state, "preparing");
  assert.equal(w.starts(), 0, "apply writes nothing");
  assert.equal(w.checkpoints(), 0);

  const ready = await until(w.engine.proactive, w.session, applied.job_id, "ready");
  assert.equal(ready.state, "ready", "the background summary finished");
  assert.ok(ready.framed_tokens > 0);
  assert.ok(ready.framed_tokens < ready.span_tokens, "the framed body is smaller than its span");
  assert.equal(w.starts(), 0, "ready is still not committed");

  const scheduled = await w.engine.lcmCompact({ action: "commit", job_id: applied.job_id }, { agent: w.agent });
  assert.equal(scheduled.state, "commit_scheduled");
  assert.equal(w.starts(), 0, "commit schedules; it does not touch the surface inside the tool call");

  // The safe boundary: the pre-step hook path, called directly.
  const committed = await w.engine._commitProactive(w.agent, undefined, "current-turn");
  assert.notEqual(committed, null, "the body committed");
  assert.equal(w.starts(), 1, "exactly one transaction");
  assert.equal(w.checkpoints(), 1, "exactly one checkpoint on the surface");
  const ends = w.session.log.filter((event) => event.type === "compaction/end").length;
  assert.equal(ends, 1, "the transaction closed");

  const final = w.engine.proactive.status(w.session, applied.job_id);
  assert.equal(final.state, "committed");
  assert.ok(final.reclaimed_tokens > 0, "the measured drop is reported");
  assert.equal(final.target_met, true, "the framed body fits the budget the model asked for");
  assert.equal(final.span.nodes > 0, true);
});

test("an engine-disposal interruption is retried and committed at the next boundary", { skip: skipReal }, async () => {
  const w = realWorld();
  const offer = await w.engine.lcmCompact({ action: "offer" }, { agent: w.agent });
  const applied = await w.engine.lcmCompact(
    { action: "apply", request_id: "req-dispose", candidate_id: offer.candidates[0].candidate_id },
    { agent: w.agent }
  );
  await until(w.engine.proactive, w.session, applied.job_id, "ready");
  w.engine.proactive.interruptAll("compaction engine disposed");
  assert.equal(w.engine.proactive.status(w.session, applied.job_id).state, "interrupted");

  const calls = w.llmCalls.length;
  await w.engine._commitProactive(w.agent, undefined, "current-turn");
  assert.equal(w.llmCalls.length, calls);
  assert.equal(w.engine.proactive.status(w.session, applied.job_id).state, "committed", "the retry reached the surface");
  assert.equal(w.starts(), 1, "exactly one transaction");
  assert.equal(w.checkpoints(), 1);
});

test("an interrupted direct handoff restores the original body without requesting a summary", { skip: skipReal }, async () => {
  const w = realWorld();
  const summary = "## 逐字锚点\n- question 1 (seq 3)\n## 进展\n- retained direct handoff text";
  const job = await w.engine.lcmCompact({ action: "handoff", request_id: "direct-dispose", summary }, { agent: w.agent });
  assert.equal(job.state, "commit_scheduled");
  w.engine.proactive.interruptAll("compaction engine disposed");
  await w.engine._commitProactive(w.agent, undefined, "current-turn");
  assert.equal(w.engine.proactive.status(w.session, job.job_id).state, "committed");
  assert.equal(w.llmCalls.length, 0);
  assert.equal(w.checkpoints(), 1);
  const checkpoint = w.session.log.find((event) => event.data?.source?.kind === "compact-checkpoint");
  assert.match(JSON.stringify(checkpoint.data), /retained direct handoff text/u);
});

test("the idle gate commits a scheduled body with no open turn", { skip: skipReal }, async () => {
  const w = realWorld({ turns: 5 });
  const offer = await w.engine.lcmCompact({ action: "offer" }, { agent: w.agent });
  const applied = await w.engine.lcmCompact(
    { action: "apply", request_id: "req-idle", candidate_id: offer.candidates[0].candidate_id },
    { agent: w.agent }
  );
  await until(w.engine.proactive, w.session, applied.job_id, "ready");
  await w.engine.lcmCompact({ action: "commit", job_id: applied.job_id }, { agent: w.agent });
  // The turn closes; the idle gate is the boundary now.
  w.session.append("turn/end", { turn: 5 });
  w.engine._backgroundCompact(w.agent);
  for (let index = 0; index < 60 && w.engine.proactive.status(w.session, applied.job_id).state === "commit_scheduled"; index += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  const final = w.engine.proactive.status(w.session, applied.job_id);
  assert.equal(final.state, "committed", "the idle boundary committed it");
  assert.equal(w.checkpoints(), 1);
  assert.ok(w.flushes.count >= 1, "an idle commit flushes: it is not inside a turn");
});

test("an automatic sweep is held while a model-requested job is in flight", { skip: skipReal }, async () => {
  const w = realWorld();
  const offer = await w.engine.lcmCompact({ action: "offer" }, { agent: w.agent });
  const applied = await w.engine.lcmCompact(
    { action: "apply", request_id: "req-hold", candidate_id: offer.candidates[0].candidate_id },
    { agent: w.agent }
  );
  const held = await w.engine.compactIfNeeded(w.agent, "pressure", undefined);
  assert.equal(held, null, "the automatic path must not fold the span the model picked");
  assert.equal(w.starts(), 0);
  w.engine.proactive.cancel(w.session, applied.job_id);
  await until(w.engine.proactive, w.session, applied.job_id, "cancelled");
  assert.equal(w.starts(), 0, "a cancelled job wrote nothing");
});

test("a stale body at the boundary is reported and nothing is written", { skip: skipReal }, async () => {
  const w = realWorld();
  const offer = await w.engine.lcmCompact({ action: "offer" }, { agent: w.agent });
  const applied = await w.engine.lcmCompact(
    { action: "apply", request_id: "req-stale", candidate_id: offer.candidates[0].candidate_id },
    { agent: w.agent }
  );
  await until(w.engine.proactive, w.session, applied.job_id, "ready");
  await w.engine.lcmCompact({ action: "commit", job_id: applied.job_id }, { agent: w.agent });
  // The surface moves under the body: an ordinary compaction folds the SAME span
  // first, exactly as a concurrent automatic leaf or a manual /compact would.
  const job = w.engine.proactive.jobs.get(w.session.id).get(applied.job_id);
  await w.engine.compactRegion(job.start, job.end, w.agent, undefined);
  const before = w.starts();
  const committed = await w.engine._commitProactive(w.agent, undefined, "current-turn");
  assert.equal(committed, null, "the transaction refused");
  const final = w.engine.proactive.status(w.session, applied.job_id);
  assert.equal(final.state, "stale");
  assert.equal(w.starts(), before, "no model-requested transaction opened");
  assert.equal(final.reclaimed_tokens, undefined, "a stale body claims no reclaim");
});


test("a route change between offer and apply invalidates the candidate", { skip: foldSurface === null }, () => {
  const session = fakeSession();
  const { manager } = ledger();
  const candidate = manager.offer(session, SPEC, { routeKey: "p/m", stamp: "s1" }).candidates[0];
  const moved = manager.apply({
    session,
    agent: { session },
    requestId: "req-route",
    candidateId: candidate.candidate_id,
    routeKey: "q/n",
    stamp: "s1"
  });
  assert.equal(moved.state, "stale");
  assert.match(moved.reason, /route/iu);
  const staled = manager.apply({
    session,
    agent: { session },
    requestId: "req-stamp",
    candidateId: candidate.candidate_id,
    routeKey: "p/m",
    stamp: "s2"
  });
  assert.equal(staled.state, "stale");
  assert.match(staled.reason, /configuration/iu);
});

test("the engine registers lcm_compact on a host that provides tools", { skip: skipReal }, async () => {
  const { Context, TokenMeter, LcmCompactionEngine } = harness;
  const ctx = new Context();
  const registered = [];
  ctx.provide("llm");
  ctx.set("llm", {
    stream() { return (async function* () { yield { type: "finish", reason: { kind: "stop" }, replayState: undefined }; })(); },
    imageRequestPricing() { return undefined; },
    async resolveModelInfo() { return { context: { contextWindow: 200000 }, defaultMaxTokens: 4096 }; }
  });
  ctx.provide("sessions");
  ctx.set("sessions", { flush: async () => {} });
  ctx.provide("tools");
  ctx.set("tools", { register: (definition) => { registered.push(definition); return () => {}; } });
  new TokenMeter(ctx, {});
  new LcmCompactionEngine(ctx, { auto: false });
  for (let index = 0; index < 40 && registered.length === 0; index += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(registered.length, 1, "exactly one tool is registered");
  assert.equal(registered[0].name, "lcm_compact");
  assert.equal(typeof registered[0].execute, "function");
  assert.deepEqual(registered[0].parameters.properties.action.enum, ["offer", "apply", "status", "commit", "cancel", "handoff"]);
});
