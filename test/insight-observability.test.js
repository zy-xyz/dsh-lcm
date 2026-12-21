import test from "node:test";
import assert from "node:assert/strict";

import { observabilityOf, percentileOf, foldObservability, analyzeSession, checkpointTree } from "../src/insight.js";

const T0 = 1_764_000_000_000;

/** Build one compaction triple (start/summary/end) with optional usage. */
function triple(seq, compactionId, offsets, usage, opts = {}) {
  const events = [
    { type: "compaction/start", seq, time: T0 + offsets[0], data: { compactionId } },
    {
      type: "compaction/summary",
      seq: seq + 1,
      time: T0 + offsets[1],
      data: {
        compactionId,
        shadowedSeqs: [],
        shadowedTokenCount: 1000,
        provider: "p",
        model: "m",
        ...(usage === undefined ? {} : { usage })
      }
    },
    { type: "compaction/end", seq: seq + 2, time: T0 + offsets[2], data: { compactionId } }
  ];
  if (opts.noEnd) events.pop();
  return events;
}

const FULL = { inputTokens: 100, cacheReadTokens: 50, cacheWriteTokens: 25, outputTokens: 10 };

// ── usage: 空缺/部分/齐全 ──────────────────────────────────────────────────

test("checkpointTree reads structured handoff metadata from paired replacement message", () => {
  const events = [
    { type: "compaction/summary", seq: 1, data: { compactionId: "h1", shadowedSeqs: [0], shadowedTokenCount: 48000, summary: [{ type: "text", text: "arbitrary body" }] } },
    { type: "user/message", seq: 2, data: { source: { kind: "compact-checkpoint", compactionId: "h1", form: "handoff", handoffId: "h1", startSeq: 0, endSeq: 1, sourceTokens: 48000, summaryTokens: 1200 } } },
    { type: "compaction/summary", seq: 4, data: { compactionId: "c2", shadowedSeqs: [], shadowedTokenCount: 1000, summary: [{ type: "text", text: "[lcm stage handoff but source says normal]" }] }, },
    { type: "user/message", seq: 5, data: { source: { kind: "compact-checkpoint", compactionId: "c2", form: "leaf-summary" } } }
  ];
  const { roots } = checkpointTree(events);
  assert.equal(roots[0].handoff, true);
  assert.deepEqual(roots[0].handoffMeta, { handoffId: "h1", startSeq: 0, endSeq: 1, sourceTokens: 48000, summaryTokens: 1200, status: "committed" });
  assert.equal(roots[1].handoff, false, "summary text must not classify a normal checkpoint as handoff");
});

test("empty usage everywhere: all provider fields stay null, coverage 0", () => {
  const events = [
    ...triple(2, "c1", [0, 10, 12]),
    { type: "user/message", seq: 3, time: T0, data: { source: { kind: "compact-checkpoint", compactionId: "c1" } }, surfaceOp: { op: "replace", startSeq: 0, endSeq: 1 } }
  ];
  const rows = [{ seq: 3 }];
  const obs = observabilityOf(events, rows, { seqs: new Set([3]) });
  assert.equal(obs.usage.matched, 0);
  assert.equal(obs.usage.coverage, 0);
  assert.equal(obs.usage.billed, null);
  assert.equal(obs.usage.input, null);
  assert.equal(obs.usage.output, null);
  assert.equal(obs.usage.providerTotal, null);
  assert.deepEqual(obs.usage.bySeq, {});
});

test("partial usage: present fields sum, missing fields stay null, billed stays null", () => {
  const events = [
    ...triple(2, "c1", [0, 10, 12], { inputTokens: 100, outputTokens: 10 }),
    { type: "user/message", seq: 3, time: T0, data: { source: { kind: "compact-checkpoint", compactionId: "c1" } }, surfaceOp: { op: "replace", startSeq: 0, endSeq: 1 } },
    ...triple(5, "c2", [20, 30, 32], { inputTokens: 200, cacheReadTokens: 40, cacheWriteTokens: 20, outputTokens: 20 }),
    { type: "user/message", seq: 6, time: T0, data: { source: { kind: "compact-checkpoint", compactionId: "c2" } }, surfaceOp: { op: "replace", startSeq: 4, endSeq: 5 } }
  ];
  const rows = [{ seq: 3 }, { seq: 6 }];
  const obs = observabilityOf(events, rows, { seqs: new Set([3, 6]) });
  assert.equal(obs.usage.input, 300);
  assert.equal(obs.usage.output, 30);
  assert.equal(obs.usage.cacheRead, 40, "only rows carrying the field contribute");
  assert.equal(obs.usage.cacheWrite, 20);
  assert.equal(obs.usage.billed, null, "row 1 lacks cache fields: no billed sum");
  assert.equal(obs.usage.coverage, 1);
  assert.equal(obs.usage.matched, 2);
});

test("full four-field rows compute billed as the four-field sum", () => {
  const events = [
    ...triple(2, "c1", [0, 10, 12], FULL),
    { type: "user/message", seq: 3, time: T0, data: { source: { kind: "compact-checkpoint", compactionId: "c1" } }, surfaceOp: { op: "replace", startSeq: 0, endSeq: 1 } }
  ];
  const obs = observabilityOf(events, [{ seq: 3 }], { seqs: new Set([3]) });
  assert.equal(obs.usage.billed, 185);
  assert.notEqual(obs.usage.billed, obs.usage.providerTotal ?? null, "billed is not the provider total figure");
});

test("non-finite and string values count as missing, never zero", () => {
  const events = [
    ...triple(2, "c1", [0, 10, 12], { inputTokens: NaN, cacheReadTokens: 50, cacheWriteTokens: 25, outputTokens: "10" }),
    { type: "user/message", seq: 3, time: T0, data: { source: { kind: "compact-checkpoint", compactionId: "c1" } }, surfaceOp: { op: "replace", startSeq: 0, endSeq: 1 } }
  ];
  const obs = observabilityOf(events, [{ seq: 3 }], { seqs: new Set([3]) });
  assert.equal(obs.usage.input, null, "NaN input contributes nothing");
  assert.equal(obs.usage.output, null, "string output is missing");
  assert.equal(obs.usage.cacheRead, 50);
  assert.equal(obs.usage.cacheWrite, 25);
  assert.equal(obs.usage.billed, null, "a NaN/missing field blocks billed");
});

// ── wall clock: 端点间隔,不合并重排 ────────────────────────────────────────

test("wall intervals are SECONDS, normalized from millisecond event timestamps", () => {
  // The log carries Date.now()-shaped MILLISECONDS. Two endpoints 12 000 ms apart
  // are "12 s" and a 4 ms commit is "0.004 s" — the figures an operator quotes
  // against fullSweepMaxSeconds (300 s) and a commit budget.
  const events = [
    ...triple(2, "c1", [0, 12_000, 12_004], FULL),
    { type: "user/message", seq: 3, time: T0, data: { source: { kind: "compact-checkpoint", compactionId: "c1" } }, surfaceOp: { op: "replace", startSeq: 0, endSeq: 1 } }
  ];
  const obs = observabilityOf(events, [], null);
  assert.equal(obs.wall.prep.samples, 1);
  assert.equal(obs.wall.prep.p50, 12, "12 000 ms of prep is 12 seconds");
  assert.equal(obs.wall.commit.p50, 0.004, "4 ms of commit is 0.004 seconds");
});

test("wall percentiles over start→summary and summary→end, per compactionId", () => {
  const events = [
    ...triple(2, "c1", [0, 12_000, 13_100], FULL),
    { type: "user/message", seq: 3, time: T0, data: { source: { kind: "compact-checkpoint", compactionId: "c1" } }, surfaceOp: { op: "replace", startSeq: 0, endSeq: 1 } },
    ...triple(5, "c2", [20_000, 29_000, 30_100], FULL),
    { type: "user/message", seq: 6, time: T0, data: { source: { kind: "compact-checkpoint", compactionId: "c2" } }, surfaceOp: { op: "replace", startSeq: 4, endSeq: 5 } }
  ];
  const obs = observabilityOf(events, [], null);
  assert.equal(obs.wall.prep.samples, 2);
  assert.equal(obs.wall.commit.samples, 2);
  assert.equal(obs.wall.prep.p50, 9, "nearest-rank p50 of {12, 9} seconds");
  assert.ok(Math.abs(obs.wall.commit.p50 - 1.1) < 1e-3, "nearest-rank p50 of {1.1, 1.1} seconds (float tolerance)");
});

test("no end event: prep still measures, commit samples drop", () => {
  const events = [
    ...triple(2, "c1", [0, 10, 12], FULL, { noEnd: true }),
    { type: "user/message", seq: 3, time: T0, data: { source: { kind: "compact-checkpoint", compactionId: "c1" } }, surfaceOp: { op: "replace", startSeq: 0, endSeq: 1 } }
  ];
  const obs = observabilityOf(events, [], null);
  assert.equal(obs.wall.prep.samples, 1);
  assert.equal(obs.wall.commit.samples, 0);
  assert.equal(obs.wall.commit.p50, null);
});

test("same session, different compactionIds stay separate pairs", () => {
  const events = [
    ...triple(2, "cA", [0, 5_000, 6_000]),
    { type: "user/message", seq: 3, time: T0, data: { source: { kind: "compact-checkpoint", compactionId: "cA" } } },
    ...triple(5, "cB", [50_000, 60_000, 70_000]),
    { type: "user/message", seq: 6, time: T0, data: { source: { kind: "compact-checkpoint", compactionId: "cB" } } }
  ];
  const obs = observabilityOf(events, [], null);
  assert.equal(obs.wall.prep.samples, 2);
  assert.equal(obs.wall.prep.p50, 5, "nearest-rank p50 of {5, 10} — pairs never merged or reordered");
});

// ── 分位数边界 ──────────────────────────────────────────────────────────────

test("percentileOf: empty, single, and nearest-rank boundaries", () => {
  assert.deepEqual(percentileOf([]), { p50: null, p95: null, samples: 0 });
  const single = percentileOf([5]);
  assert.equal(single.p50, 5);
  assert.equal(single.p95, 5);
  assert.equal(single.samples, 1);
  const hundred = percentileOf(Array.from({ length: 100 }, (_, i) => i + 1));
  assert.equal(hundred.p50, 50, "nearest-rank p50 of 1..100");
  assert.equal(hundred.p95, 95, "nearest-rank p95 of 1..100");
  assert.equal(hundred.samples, 100);
});

// ── 范围: session 全量 vs app recent window 折叠 ───────────────────────────

test("analyzeSession carries the full-log observability; bounds keep bySeq aligned", () => {
  const events = [
    ...triple(2, "c1", [0, 10, 12], FULL),
    { type: "user/message", seq: 3, time: T0, data: { source: { kind: "compact-checkpoint", compactionId: "c1" } }, surfaceOp: { op: "replace", startSeq: 0, endSeq: 1 } },
    ...triple(5, "c2", [20, 30, 32], FULL),
    { type: "user/message", seq: 6, time: T0, data: { source: { kind: "compact-checkpoint", compactionId: "c2" } }, surfaceOp: { op: "replace", startSeq: 4, endSeq: 5 } }
  ];
  const report = analyzeSession(events);
  assert.ok(report.observability, "analyzeSession exposes observability");
  assert.equal(report.observability.usage.billed, 370);
  assert.equal(report.observability.usage.coverage, 1);
  assert.equal(Object.keys(report.observability.usage.bySeq).length >= 1, true);
});

test("foldObservability: additive fields sum, one unknown billed makes the aggregate unknown, wall stays null", () => {
  const parts = [
    { usage: { count: 10, matched: 8, withUsage: 8, coverage: 0.8, input: 100, output: 50, cacheRead: 20, cacheWrite: 5, providerTotal: 175, billed: 175 } },
    { usage: { count: 10, matched: 4, withUsage: 4, coverage: 0.4, input: 200, output: 60, cacheRead: null, cacheWrite: null, providerTotal: null, billed: null } }
  ];
  const folded = foldObservability(parts);
  assert.equal(folded.usage.count, 20);
  assert.equal(folded.usage.matched, 12);
  assert.equal(folded.usage.coverage, 0.6, "coverage recomputes from counts");
  assert.equal(folded.usage.input, 300);
  assert.equal(folded.usage.output, 110);
  assert.equal(folded.usage.cacheRead, 20, "sessions that have it contribute");
  assert.equal(folded.usage.cacheWrite, 5);
  assert.equal(folded.usage.providerTotal, 175, "only sessions that carry it contribute");
  assert.equal(folded.usage.billed, null, "one unknown billed makes the aggregate unknown");
  assert.equal(folded.wall.prep.p50, null, "percentiles are not averaged across sessions");
  assert.deepEqual(foldObservability([]), null);
});


test("app scope uses each session's recent 30 rows, not full history", () => {
  // 35 checkpoints, each with full four-field usage. Full-session billed would be
  // 35 x 185 = 6475; the recent window must aggregate only the last 30 (5550).
  const events = [];
  const rows = [];
  for (let i = 0; i < 35; i++) {
    const base = i * 10;
    events.push(
      { type: "compaction/start", seq: i * 3 + 2, time: T0 + base, data: { compactionId: "c" + i } },
      { type: "compaction/summary", seq: i * 3 + 3, time: T0 + base + 5, data: { compactionId: "c" + i, shadowedSeqs: [], shadowedTokenCount: 1000, provider: "p", model: "m", usage: { ...FULL } } },
      { type: "compaction/end", seq: i * 3 + 4, time: T0 + base + 6, data: { compactionId: "c" + i } },
      { type: "user/message", seq: i * 3 + 5, time: T0, data: { source: { kind: "compact-checkpoint", compactionId: "c" + i } }, surfaceOp: { op: "replace", startSeq: i, endSeq: i } }
    );
    rows.push({ seq: i * 3 + 3 });
  }
  const report = analyzeSession(events);
  assert.equal(report.observability.usage.count, 35, "session scope counts every checkpoint");
  assert.equal(report.observability.usage.billed, 6475);
  assert.equal(report.observability.recent.usage.count, 30, "recent scope caps at 30 rows");
  assert.equal(report.observability.recent.usage.billed, 5550, "recent scope bills only the last 30");
  // foldObservability over the recent payloads (what analyzeApplication folds).
  const folded = foldObservability([report.observability.recent]);
  assert.equal(folded.usage.billed, 5550, "the app aggregate stays on the recent window");
  assert.equal(folded.usage.count, 30);
});

test("non-monotonic clock gaps are treated as missing, not folded in", () => {
  // summary BEFORE its start: the pair is skipped, samples do not grow.
  const events = [
    { type: "compaction/start", seq: 2, time: T0 + 100, data: { compactionId: "cBad" } },
    { type: "compaction/summary", seq: 3, time: T0 + 50, data: { compactionId: "cBad" } },
    { type: "compaction/end", seq: 4, time: T0 + 60, data: { compactionId: "cBad" } },
    { type: "compaction/start", seq: 5, time: T0 + 200, data: { compactionId: "cGood" } },
    { type: "compaction/summary", seq: 6, time: T0 + 205, data: { compactionId: "cGood" } },
    { type: "compaction/end", seq: 7, time: T0 + 207, data: { compactionId: "cGood" } }
  ];
  const obs = observabilityOf(events, [], null);
  assert.equal(obs.wall.prep.samples, 1, "the negative start→summary gap is dropped");
  assert.equal(obs.wall.prep.p50, 0.005, "only the monotonic pair survives, in seconds");
  assert.equal(obs.wall.commit.samples, 1, "the end-before-summary gap is dropped too");
  assert.equal(obs.wall.commit.p50, 0.002);
});


test("the bounded variant's wall percentiles only sample the window's compactions", () => {
  // 35 compactions, one per checkpoint; the recent window holds the LAST 30. The
  // full variant must report 35 wall pairs; the bounded variant 30 — with the
  // window's OWN prep values (here: older compactions got 60s, recent ones 6s, so
  // a leak would show as a p50 of 60 instead of 6).
  const events = [];
  const rows = [];
  for (let i = 0; i < 35; i++) {
    const base = i * 100;
    const prep = i < 5 ? 60_000 : 6_000;
    events.push(
      { type: "compaction/start", seq: i * 3 + 2, time: T0 + base, data: { compactionId: "c" + i } },
      { type: "compaction/summary", seq: i * 3 + 3, time: T0 + base + prep, data: { compactionId: "c" + i, shadowedSeqs: [], shadowedTokenCount: 1000, provider: "p", model: "m", usage: { ...FULL } } },
      { type: "compaction/end", seq: i * 3 + 4, time: T0 + base + prep + 1, data: { compactionId: "c" + i } },
      { type: "user/message", seq: i * 3 + 5, time: T0, data: { source: { kind: "compact-checkpoint", compactionId: "c" + i } }, surfaceOp: { op: "replace", startSeq: i, endSeq: i } }
    );
    rows.push({ seq: i * 3 + 3 });
  }
  const report = analyzeSession(events);
  assert.equal(report.observability.wall.prep.samples, 35, "the full variant keeps every pair");
  assert.equal(report.observability.recent.wall.prep.samples, 30, "the bounded variant samples only the window");
  assert.equal(report.observability.recent.wall.prep.p50, 6, "window p50 is the recent compactions' prep (6 s), not history's 60 s");
  assert.equal(report.observability.wall.prep.p50, 6, "full p50 is still 6 (30 of 35 pairs are recent)");
  // An explicit narrow bound: only the FIRST summary seq — its prep is 60.
  const firstSeq = rows[0].seq;
  const narrow = observabilityOf(events, [rows[0]], { seqs: new Set([firstSeq]) });
  assert.equal(narrow.wall.prep.samples, 1);
  assert.equal(narrow.wall.prep.p50, 60, "the bounded sample matches its own window's pair");
});

test("fold keeps the coverage denominator honest across uneven usage distributions", () => {
  // Session A: 35 checkpoints, only the OLDEST 5 carry usage. Its recent window
  // (last 30 rows) holds ZERO usage rows: coverage 0/30, billed null.
  const sessionA = [];
  for (let i = 0; i < 35; i++) {
    const withUsage = i < 5;
    sessionA.push(
      { type: "compaction/start", seq: i * 3 + 2, time: T0 + i * 100, data: { compactionId: "a" + i } },
      { type: "compaction/summary", seq: i * 3 + 3, time: T0 + i * 100 + 5, data: { compactionId: "a" + i, shadowedSeqs: [], shadowedTokenCount: 1000, provider: "p", model: "m", ...(withUsage ? { usage: { ...FULL } } : {}) } },
      { type: "user/message", seq: i * 3 + 5, time: T0, data: { source: { kind: "compact-checkpoint", compactionId: "a" + i } }, surfaceOp: { op: "replace", startSeq: i, endSeq: i } }
    );
  }
  const reportA = analyzeSession(sessionA);
  assert.equal(reportA.observability.recent.usage.matched, 0, "session A's recent window has no usage");
  assert.equal(reportA.observability.recent.usage.coverage, 0, "0 of 30 — a real zero, not a missing denominator");
  assert.equal(reportA.observability.recent.usage.billed, null, "billed stays unknown for the window");

  // Session B: 31 checkpoints, the recent 30 carry PARTIAL usage (input only).
  const sessionB = [];
  for (let i = 0; i < 31; i++) {
    const withUsage = i >= 1;
    sessionB.push(
      { type: "compaction/start", seq: i * 3 + 2, time: T0 + i * 100, data: { compactionId: "b" + i } },
      { type: "compaction/summary", seq: i * 3 + 3, time: T0 + i * 100 + 5, data: { compactionId: "b" + i, shadowedSeqs: [], shadowedTokenCount: 1000, provider: "p", model: "m", ...(withUsage ? { usage: { inputTokens: 10 } } : {}) } },
      { type: "user/message", seq: i * 3 + 5, time: T0, data: { source: { kind: "compact-checkpoint", compactionId: "b" + i } }, surfaceOp: { op: "replace", startSeq: i, endSeq: i } }
    );
  }
  const reportB = analyzeSession(sessionB);
  assert.equal(reportB.observability.recent.usage.matched, 30, "session B's window has 30 usage-bearing rows");
  assert.equal(reportB.observability.recent.usage.billed, null, "input alone is not billed");

  // The App fold: count 30+30=60, matched 0+30=30, coverage 0.5 — a zero from
  // session A contributes ZERO rows to the numerator, never a fake number.
  const folded = foldObservability([reportA.observability.recent, reportB.observability.recent]);
  assert.equal(folded.usage.count, 60);
  assert.equal(folded.usage.matched, 30);
  assert.equal(folded.usage.coverage, 0.5);
  assert.equal(folded.usage.billed, null, "one unknown billed keeps the aggregate unknown");
  assert.equal(folded.usage.input, 300, "session B's 30x10 input sums; session A contributes nothing, not zero-usage rows");
});

test("no cost anywhere: the payload carries no currency field to mislabel", () => {
  const events = [
    ...triple(2, "c1", [0, 10, 12], FULL),
    { type: "user/message", seq: 3, time: T0, data: { source: { kind: "compact-checkpoint", compactionId: "c1" } }, surfaceOp: { op: "replace", startSeq: 0, endSeq: 1 } }
  ];
  const obs = observabilityOf(events, [{ seq: 3 }], { seqs: new Set([3]) });
  const keys = Object.keys(obs);
  assert.ok(!("cost" in obs) && !("usd" in obs) && !("price" in obs), "no cost key on the payload");
  for (const key of Object.keys(obs.usage)) assert.ok(!/cost|usd|price|dollar/i.test(key), "no cost-shaped usage key: " + key);
});


// ── F2: 观察子合计 vs billed 总额 ──────────────────────────────────────────

test("three observed fields are a SUBTOTAL, never a billed total: completeness names the gap", () => {
  // The sampled catalog in this profile: input, output and cacheRead present,
  // cacheWrite ALWAYS absent. So input+output+cacheRead is a subtotal over what was
  // observed; the missing side is unknown, not zero, and no billed total exists.
  const usage = { inputTokens: 100, outputTokens: 10, cacheReadTokens: 50 };
  const events = [
    ...triple(2, "c1", [0, 12_000, 12_004], usage),
    { type: "user/message", seq: 3, time: T0, data: { source: { kind: "compact-checkpoint", compactionId: "c1" } }, surfaceOp: { op: "replace", startSeq: 0, endSeq: 1 } }
  ];
  const obs = observabilityOf(events, [{ seq: 3 }], { seqs: new Set([3]) });
  assert.equal(obs.usage.observed, 160, "subtotal = only the fields the provider actually reported");
  assert.equal(obs.usage.billed, null, "cacheWrite unknown => no billed total, not 160");
  assert.notEqual(obs.usage.observed, obs.usage.billed);
  assert.deepEqual(
    obs.usage.completeness.fields,
    { input: 1, output: 1, cacheRead: 1, cacheWrite: 0, total: 0 },
    "field coverage names the missing side"
  );
  assert.equal(obs.usage.completeness.rows, 1);
  assert.equal(obs.usage.completeness.billedRows, 0);
  assert.equal(obs.usage.completeness.billedComplete, false);

  const folded = foldObservability([obs, obs]);
  assert.equal(folded.usage.observed, 320, "subtotals fold");
  assert.equal(folded.usage.billed, null, "and the aggregate stays unbilled");
  assert.equal(folded.usage.completeness.billedComplete, false);
  assert.equal(folded.usage.completeness.fields.cacheWrite, 0);
});

// ── F3: bounds 同时约束计数与分母 ──────────────────────────────────────────

test("a bounded view counts and divides by its OWN rows, not the session's", () => {
  // 10 checkpoint rows, only the newest carries usage. bounds = that one row.
  const events = [];
  const rows = [];
  for (let i = 0; i < 10; i++) {
    const withUsage = i === 9;
    events.push(
      { type: "compaction/start", seq: i * 3 + 2, time: T0 + i * 1_000, data: { compactionId: "c" + i } },
      { type: "compaction/summary", seq: i * 3 + 3, time: T0 + i * 1_000 + 500, data: { compactionId: "c" + i, shadowedSeqs: [], shadowedTokenCount: 1000, provider: "p", model: "m", ...withUsage ? { usage: { ...FULL } } : {} } },
      { type: "compaction/end", seq: i * 3 + 4, time: T0 + i * 1_000 + 504, data: { compactionId: "c" + i } },
      { type: "user/message", seq: i * 3 + 5, time: T0, data: { source: { kind: "compact-checkpoint", compactionId: "c" + i } }, surfaceOp: { op: "replace", startSeq: i, endSeq: i } }
    );
    rows.push({ seq: i * 3 + 3 });
  }
  const narrow = observabilityOf(events, rows, { seqs: new Set([rows[9].seq]) });
  assert.equal(narrow.usage.count, 1, "count is the BOUNDED row count");
  assert.equal(narrow.usage.matched, 1);
  assert.equal(narrow.usage.coverage, 1, "denominator is the one row in the window, not the session's 10");
  assert.equal(narrow.wall.prep.samples, 1, "wall samples stay inside the window too");

  const all = observabilityOf(events, rows, { seqs: new Set(rows.map((row) => row.seq)) });
  assert.equal(all.usage.count, 10);
  assert.equal(all.usage.matched, 1);
  assert.equal(all.usage.coverage, 0.1, "the full view still reports 1 of 10");
});
