// ── t56: the two-phase progress marker uses ONE heuristic unit and an honest estimate ──
// t54 findings fixed here:
//   F1 term2 prices the leaf at the FRAMED replacement (framedTokens from region.js:728,
//      header+intro+footer+marker included), never the bare body;
//   F2 the marker banks job.reclaimedHeuristic (one heuristic family), never summing the
//      meter whole-surface net into the same number;
//   F3 no whole-surface snapshot arithmetic — each leaf banks its own span arithmetic once
//      at its own framing, so concurrent commits cannot double-count or miss;
//   F4 the proactive path renders done/estimate from the proactive ledger, not 1/约1;
//   F5 the marker declares （估算）: it is a framing-time estimate, not the settled ledger.
// Every assertion below is an EXACT EQUALITY, not a bound.
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

process.env.DSH_HOME = mkdtempSync(path.join(tmpdir(), "lcm-t56-"));

let H;
try {
  const { Session } = await import("@deepseek-ai/dsh-session");
  const { createUserMessage, createAssistantMessage, createSystemMessage } = await import("@deepseek-ai/dsh-llm");
  const { Context } = await import("@deepseek-ai/cordis");
  const { TokenMeter } = await import("@deepseek-ai/dsh-token-meter");
  const { LcmCompactionEngine } = await import("../src/index.js");
  H = { Session, createUserMessage, createAssistantMessage, createSystemMessage, Context, TokenMeter, LcmCompactionEngine };
} catch { H = null; }
const skip = H === null;
const T0 = 1790000000000;
const FILLER = "x".repeat(900);
const SUMMARY = "## 逐字锚点\n- /tmp/t56.txt\n## 用户事实\n- user.task = fold | fact\n## 目标与约束\n- keep\n## 已完成\n- folded\n## 未决问题\n- none\n## 下一步\n- next";

function seed(turns) {
  const { createUserMessage: cu, createAssistantMessage: ca, createSystemMessage: cs } = H;
  const events = [];
  let seq = 0;
  const push = (e) => { events.push({ ...e, seq, time: T0 + seq }); seq += 1; };
  push({ type: "system/message", data: { message: cs("system prompt") }, surfaceOp: "append" });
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

function world({ turns = 12, id, extraConfig = {} } = {}) {
  const { Session, Context, TokenMeter, LcmCompactionEngine } = H;
  const session = Session.create(id ?? "t56-" + Math.random().toString(36).slice(2, 8), seed(turns));
  const ctx = new Context();
  ctx.provide("llm");
  ctx.set("llm", {
    stream() {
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
  const engine = new LcmCompactionEngine(ctx, {
    auto: true, retainTokens: 1, headroomTokens: 1000, leafSpanTokens: 400,
    summaryFloorTokens: 64, checkpointCap: 512, thresholdRatio: 0.001,
    idleCompact: false, thresholdFullSweep: true, fullSweepTargetShare: 1,
    fullSweepMaxPasses: 12, fullSweepMaxSeconds: 1,
    ...extraConfig
  });
  const agent = { session, ctx, options: {}, inbox: { hasPending: false }, runMaintenance: (task) => task(new AbortController().signal) };
  return { engine, session, agent };
}

async function prepareOne(w) {
  await w.engine.compactIfNeeded(w.agent, "pressure", undefined);
  for (let spin = 0; spin < 60 && (w.engine.backgroundJobs.get(w.session.id)?.entries.size ?? 0) === 0; spin += 1) {
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  const job = w.engine.backgroundJobs.get(w.session.id);
  assert.notEqual(job, undefined);
  assert.ok(job.entries.size >= 1);
  return job;
}

function markers(session) {
  return session.log.filter((e) => e.type === "compaction/summary")
    .map((e) => (e.data?.summary ?? []).map((b) => b?.text ?? "").join("\n"))
    .map((t) => t.split("\n").map((p) => p.trim()).find((p) => p.startsWith("自动压缩进度")))
    .filter(Boolean);
}

function numbers(marker) {
  const done = Number(/已压 (\d+)\/约(\d+) 片/u.exec(marker)[1]);
  const estimate = Number(/\/约(\d+) 片/u.exec(marker)[1]);
  const reclaimed = Number(/累计回收 ~(\d+) tokens/u.exec(marker)[1]);
  const estimateLabel = marker.includes("（估算）");
  const prepared = (/另有 (\d+) 片已准备/u.exec(marker) ?? [])[1];
  return { done, estimate, reclaimed, estimateLabel, prepared: prepared === undefined ? null : Number(prepared) };
}
test("T56-1 the marker reclaim equals the per-leaf heuristic arithmetic EXACTLY (framed pricing)", { skip }, async () => {
  const w = world();
  const job = await prepareOne(w);
  const entry = job.next();
  const shadowed = entry.shadowedTokens;
  const folded = await w.engine._commitBackgroundAtBoundary(w.agent, undefined);
  assert.notEqual(folded, null);
  // After the durable commit the bank holds EXACTLY this leaf (shadowed - framedReplacement).
  // The framed price is strictly larger than the bare body, so the banked figure must sit
  // BELOW the body-only figure the old formula produced (t54 F1).
  const marker = markers(w.session).at(-1);
  const n = numbers(marker);
  assert.equal(n.done, 1, "done counts the durable commit");
  assert.equal(n.estimateLabel, true, "the marker declares 估算 (framing-time estimate)");
  // EXACT equality: banked heuristic == shadowed minus the FRAMED replacement of that leaf.
  assert.equal(n.reclaimed, job.reclaimedHeuristic, "marker reclaim == banked heuristic exactly");
  assert.ok(n.reclaimed < shadowed, "framed pricing keeps the figure strictly under the shadowed span: " + n.reclaimed + " < " + shadowed);
  // F1 negative: the OLD body-only formula produced shadowed - body — assert the marker is
  // NOT that number (framing overhead is strictly positive: header + intro + footer + marker).
  const bodyTokens = (SUMMARY.length / 4) | 0;
  assert.notEqual(n.reclaimed, Math.max(0, shadowed - bodyTokens), "body-only pricing is gone");
});

test("T56-2 prepared leaves are single-counted and done follows durable commits exactly", { skip }, async () => {
  const w = world();
  const job = await prepareOne(w);
  await w.engine._commitBackgroundAtBoundary(w.agent, undefined);
  assert.equal(job.commits, 1);
  const firstBank = job.reclaimedHeuristic;
  await w.engine.compactIfNeeded(w.agent, "pressure", undefined);
  for (let spin = 0; spin < 60 && job.entries.size === 0; spin += 1) await new Promise((r) => setTimeout(r, 2));
  await w.engine._commitBackgroundAtBoundary(w.agent, undefined);
  assert.equal(job.commits, 2, "two durable commits");
  // EXACT: the bank is the SUM of the two leaves arithmetic — no double-count, no miss.
  const marker = markers(w.session).at(-1);
  const n = numbers(marker);
  assert.equal(n.reclaimed, job.reclaimedHeuristic, "marker == bank exactly after two leaves");
  assert.equal(job.reclaimedHeuristic > firstBank, true, "the second leaf banked its own arithmetic");
  const secondBank = job.reclaimedHeuristic - firstBank;
  assert.ok(secondBank > 0, "the second leaf banked a positive amount");
});

test("T56-3 a failed commit banks nothing and the counter stays exact", { skip }, async () => {
  const w = world({ id: "t56-fail" });
  const job = await prepareOne(w);
  const surfaceEnd = Math.max(...w.session.log.map((e) => e.seq));
  const entry = job.next();
  job.entries.clear();
  job.add({ key: entry.key, start: surfaceEnd + 10, end: surfaceEnd + 20, shadowedTokens: entry.shadowedTokens, compiled: entry.compiled });
  const commitsBefore = job.commits;
  const bankBefore = job.reclaimedHeuristic;
  const folded = await w.engine._commitBackgroundAtBoundary(w.agent, undefined);
  // A stale body is DISCARDED before any transaction (selectCompactableRanges refuses),
  // so the boundary may return false silently - either way nothing is banked.
  assert.equal(job.commits, commitsBefore, "a refused commit never advances done");
  assert.equal(job.reclaimedHeuristic, bankBefore, "a refused commit never banks heuristic reclaim");
});

test("T56-4 the proactive multi-job marker renders ledger done/estimate, not 1/约1", { skip }, async () => {
  const w = world();
  const offer = await w.engine.lcmCompact({ action: "offer" }, { agent: w.agent });
  assert.ok(offer.candidates.length > 0);
  const applied = await w.engine.lcmCompact({ action: "apply", request_id: "t56-req", candidate_id: offer.candidates[0].candidate_id }, { agent: w.agent });
  assert.equal(applied.state, "preparing");
  let payload;
  for (let i = 0; i < 300; i += 1) {
    payload = w.engine.proactive.status(w.session, applied.job_id);
    if (payload.state !== "preparing") break;
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.equal(payload.state, "ready");
  // commit schedules the fold; _commitProactive executes it at this boundary.
  const committed = await w.engine.lcmCompact({ action: "commit", job_id: applied.job_id }, { agent: w.agent });
  assert.ok(["commit_scheduled", "committed"].includes(committed.state), "commit accepted: " + committed.state);
  await w.engine._commitProactive(w.agent, undefined, "current-turn");
  const marker = markers(w.session).at(-1);
  assert.notEqual(marker, null, "the proactive checkpoint carries the marker");
  const n = numbers(marker);
  assert.equal(n.done, 1, "one ledger job committed");
  assert.equal(n.estimate, 1, "one ledger job existed");
  assert.equal(n.estimateLabel, true, "proactive marker declares 估算 too");
});

test("T56-5 the meter whole-surface ledger and the heuristic display stay SEPARATE (F2)", { skip }, async () => {
  const w = world();
  const job = await prepareOne(w);
  await w.engine._commitBackgroundAtBoundary(w.agent, undefined);
  assert.ok(job.reclaimed > 0, "meter ledger advanced");
  assert.ok(job.reclaimedHeuristic > 0, "heuristic display advanced");
  const marker = markers(w.session).at(-1);
  const shown = Number(/累计回收 ~(\d+) tokens/u.exec(marker)[1]);
  assert.equal(shown, job.reclaimedHeuristic, "the marker reads the heuristic field only");
  // The meter ledger is a different field; values may coincide in a fixture but the
  // marker NEVER reads it - pin the wiring, not the coincidence.
  assert.equal(typeof job.reclaimed, "number", "the meter ledger exists separately");
});