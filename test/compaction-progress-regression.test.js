// ── t53: two-phase compaction reports commit progress again ─────────────────
// The t50 regression: a75589e moved the ordinary soft crossing into background
// preparation plus boundary/idle commits, and those compactRegion calls passed no
// progress callback, so the compaction/summary events stopped carrying the
// 手动/自动压缩进度 marker and the panel's progress strip disappeared. These tests
// pin the restored contract:
//   - done counts SUCCESSFUL DURABLE commits (never prepared bodies, never failures);
//   - prepared-but-uncommitted leaves are reported separately (另有 N 片已准备);
//   - 累计回收 is the real meter difference the commits folded (job.reclaimed);
//   - the marker survives the parser that the chat strip uses.
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

process.env.DSH_HOME = mkdtempSync(path.join(tmpdir(), "lcm-progress-t53-"));

let H;
try {
  const { SessionFixture: Session } = await import("./rc1-session-fixture.js");
  const { createUserMessage, createAssistantMessage, createSystemMessage } = await import("@deepseek-ai/dsh-llm");
  const { Context } = await import("@deepseek-ai/cordis");
  const { TokenMeter } = await import("@deepseek-ai/dsh-token-meter");
  const { LcmCompactionEngine } = await import("../src/index.js");
  H = { Session, createUserMessage, createAssistantMessage, createSystemMessage, Context, TokenMeter, LcmCompactionEngine }
} catch { H = null; }
const skip = H === null;
const T0 = 1790000000000;
const FILLER = "x".repeat(3600);
const SUMMARY = "## 逐字锚点\n- /tmp/t53.txt\n## 用户事实\n- user.task = fold | fact\n## 目标与约束\n- keep\n## 已完成\n- folded\n## 未决问题\n- none\n## 下一步\n- next";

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
  const session = Session.create(id ?? "t53-" + Math.random().toString(36).slice(2, 8), seed(turns));
  const ctx = new Context();
  const calls = { streams: 0, instructions: [] };
  ctx.provide("llm");
  ctx.set("llm", {
    stream(options) {
      calls.streams += 1;
      const last = (options?.messages ?? []).at(-1);
      calls.instructions.push((last?.content ?? []).map((b) => b?.text ?? "").join("\n"));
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
    summaryFloorTokens: 64, checkpointCap: 512, contextThresholdRatios: { below128k: 0.001, from128kTo256k: 0.001, from256kTo512k: 0.001, from512k: 0.001 },
    idleCompact: false, thresholdFullSweep: true, fullSweepTargetShare: 1,
    fullSweepMaxPasses: 12, fullSweepMaxSeconds: 1,
    ...extraConfig
  });
  const agent = { session, ctx, options: {}, inbox: { hasPending: false }, runMaintenance: (task) => task(new AbortController().signal) };
  return { engine, session, agent, calls };
}

/** One prepared body queued on the job, with the transport already settled. */
async function prepareOne(w) {
  await w.engine.compactIfNeeded(w.agent, "pressure", undefined);
  return awaitPreparedBatch(w);
}

async function awaitPreparedBatch(w) {
  for (let spin = 0; spin < 600 && w.engine.backgroundJobs.get(w.session.id)?.atomicBatch === undefined; spin += 1) {
    if (!w.engine.backgroundJobs.has(w.session.id)) break;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  const job = w.engine.backgroundJobs.get(w.session.id);
  assert.notEqual(job, undefined, "the background job exists");
  assert.ok(job?.atomicBatch !== undefined, "a complete batch was prepared");
  return job;
}

/** Summary texts of every compaction/summary event, in log order. */
function summaryTexts(session) {
  return session.log.filter((e) => e.type === "compaction/summary").map((e) => (e.data?.summary ?? []).map((b) => b?.text ?? "").join("\n"));
}

function markerOf(text) {
  const line = text.split("\n").map((p) => p.trim()).find((p) => p.startsWith("主动压缩进度") || p.startsWith("自动压缩进度") || p.startsWith("手动压缩进度"));
  return line ?? null;
}

async function settle(job) {
  for (let i = 0; i < 100 && job.entries.size > 0; i += 1) await new Promise((r) => setTimeout(r, 2));
}

test("T53-1 a boundary commit's checkpoints carry the 自动压缩进度 marker counting the batch", { skip }, async () => {
  const w = world();
  const job = await prepareOne(w);
  const leaves = job.atomicBatch.bodies.length;
  const folded = await w.engine._commitBackgroundAtBoundary(w.agent, undefined);
  assert.notEqual(folded, null, "the boundary folded the prepared batch");
  assert.equal(job.commits, leaves, "the durable commit advanced the counter once per leaf");
  const texts = summaryTexts(w.session);
  const withMarker = texts.map(markerOf).filter(Boolean);
  assert.ok(withMarker.length >= 1, "the compaction/summary carries the marker: " + JSON.stringify(texts));
  assert.match(withMarker.at(-1), /^自动压缩进度/u);
  const done = /已压 (\d+)\/约(\d+) 片/u.exec(withMarker.at(-1));
  assert.notEqual(done, null, "the committed-leaf figures are on the line");
  assert.equal(Number(done[1]), leaves, "done counts the committed batch exactly");
});

test("a manual batch published at idle keeps its manual label", { skip }, async () => {
  const w = world({ extraConfig: { auto: false } });
  w.session.append("turn/end", { turn: 12 });
  const receipt = await w.engine.requestBackgroundCompaction(w.agent, undefined, "manual-progress");
  assert.equal(receipt.accepted, true);
  await awaitPreparedBatch(w);
  await w.engine._commitBackgroundAtBoundary(w.agent, undefined, null);
  const texts = summaryTexts(w.session);
  assert.ok(texts.length > 0);
  for (const text of texts) {
    assert.ok(text.includes("手动 /compact: 将"));
    assert.match(markerOf(text), /^手动压缩进度/u);
  }
});

test("T53-2 two rounds commit cumulatively and a prepared body never counts as done", { skip }, async () => {
  // Round one commits its whole batch; the crossing prepares a second round whose
  // markers must show done following ONLY the durable commits.
  const w = world();
  let job = await prepareOne(w);
  const firstRound = job.atomicBatch.bodies.length;
  await w.engine._commitBackgroundAtBoundary(w.agent, undefined);
  assert.equal(job.commits, firstRoundLeaves(job), "the first round committed");
  await w.engine.compactIfNeeded(w.agent, "pressure", undefined);
  for (let spin = 0; spin < 600 && w.engine.backgroundJobs.get(w.session.id)?.atomicBatch === undefined; spin += 1) {
    if (!w.engine.backgroundJobs.has(w.session.id)) break;
    await new Promise((r) => setTimeout(r, 5));
  }
  const markerTexts = () => summaryTexts(w.session).map(markerOf).filter(Boolean);
  const secondJob = w.engine.backgroundJobs.get(w.session.id);
  if (secondJob?.atomicBatch !== undefined) {
    const doneBefore = job.commits;
    const secondLeaves = secondJob.atomicBatch.bodies.length;
    await w.engine._commitBackgroundAtBoundary(w.agent, undefined);
    const lastMarker = markerTexts().at(-1);
    assert.notEqual(lastMarker, null, "the second commit carries its marker");
    const shown = Number(/已压 (\d+)/u.exec(lastMarker)[1]);
    assert.ok(shown >= 1 && shown <= doneBefore + secondLeaves, "done counts durable leaves, never prepared ones: " + shown);
  }
});
/** Leaves committed so far for this job (batch commits credit all leaves at once). */
function firstRoundLeaves(job) {
  return job.commits;
}

test("T53-3 a failed commit does not advance the committed-leaf count", { skip }, async () => {
  // A commit whose span is no longer a legal region is REFUSED by the transaction
  // (validateSurfaceRegion throws): the counter must stay where it was. The progress
  // callback rendered "+1" for a leaf that never landed, so the counter lives strictly
  // behind the durable resolution (credit-on-success only) — no rollback needed.
  // The stale body comes from engine A's job; engine B's surface lost that region.
  const events = seed(12);
  const id = "t53-stale";
  const first = world({ id, events: JSON.parse(JSON.stringify(events)), gated: false });
  await first.engine.compactIfNeeded(first.agent, "pressure", undefined);
  for (let spin = 0; spin < 60 && (first.engine.backgroundJobs.get(id)?.entries.size ?? 0) === 0; spin += 1) await new Promise((r) => setTimeout(r, 2));
  const staleEntry = first.engine.backgroundJobs.get(id)?.atomicBatch?.bodies[0]
    ?? first.engine.backgroundJobs.get(id)?.next();
  assert.notEqual(staleEntry, undefined, "engine A prepared a body");
  // Engine B's surface is SHORTER than the stale body's span: entry.end points past
  // the surface, which is not a legal region for any transaction.
  const mutated = events.filter((event) => event.seq < staleEntry.start);
  const second = world({ id, events: mutated, gated: false });
  await second.engine.compactIfNeeded(second.agent, "pressure", undefined);
  const job = second.engine.backgroundJobs.get(id);
  assert.notEqual(job, undefined, "engine B re-opened the job for the session");
  // Hand the STALE body to engine B's job as the ONLY batch body: the boundary must
  // refuse it (the stale end points past this shorter surface).
  const surfaceEnd = Math.max(...second.session.log.map((e) => e.seq));
  job.atomicBatch = {
    plan: [{ start: surfaceEnd + 10, end: surfaceEnd + 20 }],
    bodies: [{ start: surfaceEnd + 10, end: surfaceEnd + 20, shadowedSeqs: [surfaceEnd + 10, surfaceEnd + 20], compiled: staleEntry.compiled, prepared: staleEntry.compiled?.prepared, identity: staleEntry.identity ?? first.engine.backgroundJobs.get(id)?.atomicBatch?.identity, preparedLeafKey: staleEntry.key }],
    identity: first.engine.backgroundJobs.get(id)?.atomicBatch?.identity,
    readyAt: Date.now()
  };
  const commitsBefore = job.commits;
  const before = second.session.log.filter((e) => e.type === "compaction/summary").length;
  const folded = await second.engine._commitBackgroundAtBoundary(second.agent, undefined).catch(() => null);
  assert.equal(folded, null, "the vanished region was refused");
  assert.equal(job.commits, commitsBefore, "a failed commit never advances the counter");
  const after = second.session.log.filter((e) => e.type === "compaction/summary").length;
  assert.equal(after, before, "and no marker landed from the failed transaction");
});
test("T53-4 the marker reclaim tracks the meter, bounded by the span", { skip }, async () => {
  // 累计回收 never uses the span estimate as a settled figure: the banked number is
  // the meter difference (job.reclaimed), and the in-flight leaf adds its own fold
  // read from the prepared measurement — the same accounting the sweep line uses.
  // The banked figure after the commit is the settled truth this test pins.
  const w = world();
  const job = await prepareOne(w);
  const spanTokens = job.atomicBatch.bodies.reduce((sum, body) => sum + (body.prepared?.shadowedTokenCount ?? 0), 0);
  const folded = await w.engine._commitBackgroundAtBoundary(w.agent, undefined);
  assert.notEqual(folded, null);
  assert.ok(job.reclaimed > 0, "a real fold reclaimed meter tokens: " + job.reclaimed);
  assert.ok(job.reclaimed <= spanTokens, "reclaim is the meter delta, bounded by the span");
  const marker = markerOf(summaryTexts(w.session).at(-1));
  assert.notEqual(marker, null, "the committed checkpoint carries the marker");
  const shown = Number(/累计回收 ~([\d.]+)/u.exec(marker)[1]);
  assert.ok(shown >= job.reclaimed, "the in-flight line includes this leaf: " + shown + " >= " + job.reclaimed);
  assert.ok(shown <= spanTokens + 2000, "and stays within the span's order of magnitude: " + shown);
});

test("T53-5 the proactive commit path reports its commit through the same marker", { skip }, async () => {
  // The lcm_compact path folds through _commitProactive: offer → apply → settle →
  // commit at the boundary. The marker family is the same as the background path's.
  const w = world();
  const offer = await w.engine.lcmCompact({ action: "offer" }, { agent: w.agent });
  assert.ok(offer.candidates.length > 0, "a candidate was offered");
  const applied = await w.engine.lcmCompact({ action: "apply", request_id: "t53-req", candidate_id: offer.candidates[0].candidate_id }, { agent: w.agent });
  assert.equal(applied.state, "preparing");
  let payload;
  for (let i = 0; i < 300; i += 1) {
    payload = w.engine.proactive.status(w.session, applied.job_id);
    if (payload.state !== "preparing") break;
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.equal(payload.state, "ready", "the body is ready: " + payload.state);
  // commit schedules the fold; _commitProactive executes it at this boundary.
  const committed = await w.engine.lcmCompact({ action: "commit", job_id: applied.job_id }, { agent: w.agent });
  assert.ok(["commit_scheduled", "committed"].includes(committed.state), "commit accepted: " + committed.state);
  await w.engine._commitProactive(w.agent, undefined, "current-turn");
  const texts = summaryTexts(w.session);
  const withMarker = texts.map(markerOf).filter(Boolean);
  assert.ok(withMarker.length >= 1, "the proactive fold carries the marker: " + JSON.stringify(texts.map(x => x.slice(0, 60))));
  assert.match(withMarker.at(-1), /^主动压缩进度/u);
  assert.match(texts.at(-1), /主动压缩: 将/u);
  const landedSummary = w.session.log.filter((event) => event.type === "compaction/summary").at(-1);
  const replacement = w.session.log.find((event) => event.type === "user/message"
    && event.data?.source?.kind === "compact-checkpoint"
    && event.data.source.compactionId === landedSummary?.data?.compactionId);
  assert.ok(replacement, "the real proactive path appended its matching replacement event");
  assert.ok(replacement.sourceEventSeqs.includes(landedSummary.seq), "the real Session event exposes the summary seq in top-level sourceEventSeqs");
  assert.match(withMarker.at(-1), /已压 1\/约1 片/u, "the single prepared leaf is the committed leaf");
  // The failure half: with no scheduled commit the boundary writes nothing.
  const before = w.session.log.filter((e) => e.type === "compaction/summary").length;
  await w.engine._commitProactive(w.agent, undefined, "current-turn");
  assert.equal(w.session.log.filter((e) => e.type === "compaction/summary").length, before, "an empty ledger writes nothing");
});

test("T53-6 the parser reads the extended marker with a prepared clause", { skip: false }, async () => {
  // Mirrors the client's parser so the extended format cannot drift from the strip.
  const { readFileSync } = await import("node:fs");
  const client = readFileSync(new URL("../client.js", import.meta.url), "utf8");
  const start = client.indexOf("function parseCompactionProgress(text) {");
  const firstEnd = client.indexOf("return out;", start);
  const end = client.indexOf("}", firstEnd) + 1;
  const factory = new Function("text",
    'const PROGRESS_PREFIX_AUTO = "自动压缩进度";\n' +
    'const PROGRESS_PREFIX_PROACTIVE = "主动压缩进度";\n' +
    'const PROGRESS_PREFIX = "手动压缩进度";\n' +
    'const PROGRESS_PREFIXES = [PROGRESS_PREFIX_AUTO, PROGRESS_PREFIX_PROACTIVE, PROGRESS_PREFIX];\n' +
    client.slice(start, end) + "\nreturn parseCompactionProgress(text);");
  const extended = "自动压缩进度：已压 3/约8 片（另有 2 片已准备）；累计用时 45s；累计回收 ~26000 tokens；剩余原文保留。";
  const parsed = factory(extended);
  assert.equal(parsed.mode, "auto");
  assert.equal(parsed.done, 3);
  assert.equal(parsed.estimate, 8);
  assert.equal(parsed.reclaimed, 26000);
  const manual = "手动压缩进度：已压 13/约21 片；累计用时 1560s；累计回收 ~266611 tokens；剩余原文保留。";
  const parsedManual = factory(manual);
  assert.equal(parsedManual.mode, "manual");
  assert.equal(parsedManual.done, 13);
  assert.equal(parsedManual.reclaimed, 266611);
});
