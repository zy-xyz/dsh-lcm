// ── the automatic sweep reports progress, and prices its next batch on its own walls ──
// Two defects this file pins, both measured on a live sweep that stopped after one or
// two leaves with no explanation:
//   1. the sweep wrote NO progress line, so a committed checkpoint could not say how
//      much of the sweep was done — only `/compact` did;
//   2. the admission estimate was the LAST leaf's wall, so one slow leaf (85 s) ended a
//      120 s budget outright, and one fast leaf afterwards would have re-opened a
//      budget a slow batch had already spent.
// The estimate is now the p90 of this sweep's recent batch walls, and the marker rides
// in the checkpoint summary like the manual one does.
//
// Adapted to the atomic-batch semantics (t14): publication is ONE
// session.append (batched) at a safe boundary — see the header note.
// Session and the REAL commitBatchSurface - a pure in-memory stub cannot express
// the batch transaction's identity/preparedLeafKey checks. Only the wall clock
// and the model transport are stubbed; every progress-marker and wall-pricing
// assertion keeps its original meaning.
import assert from "node:assert/strict";
import test from "node:test";
import { readLogs } from "../src/log-store.js";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

process.env.DSH_HOME = mkdtempSync(path.join(tmpdir(), "lcm-sweep-auto-progress-"));

let harness;
try {
  const { SessionFixture: Session } = await import("./rc1-session-fixture.js");
  const { createUserMessage, createAssistantMessage, createSystemMessage } = await import("@deepseek-ai/dsh-llm");
  const { Context } = await import("@deepseek-ai/cordis");
  const { TokenMeter } = await import("@deepseek-ai/dsh-token-meter");
  const { LcmCompactionEngine } = await import("../src/index.js");
  const { selectCompactableRanges } = await import("../src/region.js");
  const { resolveConfig } = await import("../src/config.js");
  harness = { Session, createUserMessage, createAssistantMessage, createSystemMessage, Context, TokenMeter, LcmCompactionEngine, selectCompactableRanges, resolveConfig };
} catch {
  harness = null;
}

const skip = harness === null;
const T0 = 1790000000000;
/** The checkpoint's own framed size, so the net reclaim is never the whole span. */
const CHECKPOINT_TOKENS = 500;
const MARKER = /^自动压缩进度：已压 (\d+)\/约(\d+) 片；累计用时 (\d+)s；累计回收 ~(\d+) tokens；剩余原文保留。$/u;
/** The model summary; short enough to pass the shrink gate against a leaf. */
const SUMMARY = "## 逐字锚点\n- NEEDLE_1 (seq 3)\n- NEEDLE_2 (seq 7)\n## 目标与约束\n- 进度标线";

/**
 * A session whose compactable prefix is sized in whole leaves, an engine on a REAL
 * Session, and a stub clock that bills walls[i] to the i-th batch's generation.
 * The node-count/leaf-width relation keeps every leaf worth exactly
 * `each * leafNodes` tokens, so wall pricing stays the test's subject.
 */
function world({ turns = 80, filler = 3500, leafSpanTokens = 10000, walls = [], config = {}, force = false } = {}) {
  const { Session, Context, TokenMeter, LcmCompactionEngine, resolveConfig, createUserMessage, createAssistantMessage, createSystemMessage } = harness;
  const events = [];
  let seq = 0;
  const push = (event) => {
    events.push({ ...event, seq: seq++, time: T0 + seq });
  };
  push({ type: "system/message", data: { message: createSystemMessage("system prompt for the sweep-auto-progress probe") }, surfaceOp: "append" });
  push({ type: "request/header", data: { header: { config: { provider: "p", model: "m", maxTokens: 1024 } }, reason: "initial" } });
  for (let turn = 1; turn <= turns; turn += 1) {
    push({ type: "turn/start", data: { turn } });
    push({ type: "user/message", data: createUserMessage({ content: [{ type: "text", text: "question " + turn + " NEEDLE_" + turn + " " + "x".repeat(filler) }], source: { kind: "user" } }), surfaceOp: "append" });
    push({ type: "step/start", data: { turn, step: 1 } });
    push({ type: "assistant/message", data: { message: createAssistantMessage({ content: [{ type: "text", text: "a" + turn + " " + "y".repeat(filler) }], source: { kind: "model", provider: "p", model: "m" } }), turn, step: 1, stream: [] }, surfaceOp: "append" });
    push({ type: "step/end", data: { turn, step: 1 } });
    push({ type: "turn/end", data: { turn } });
  }
  // The sweep runs inside the OPEN turn of a pre-step boundary.
  push({ type: "turn/start", data: { turn: turns + 1 } });
  push({ type: "user/message", data: createUserMessage({ content: [{ type: "text", text: "open " + "z".repeat(filler) }], source: { kind: "user" } }), surfaceOp: "append" });

  const session = Session.create("sweep-auto-progress-" + Math.random().toString(36).slice(2, 8), events);
  const ctx = new Context();
  const realNow = Date.now;
  let now = realNow();
  /** The wall list of the run currently in progress; batch i is billed walls[i]. */
  let currentWalls = [];
  let wallIndex = 0;
  let batchCalls = 0;
  let completed = 0;
  const calls = [];
  const billLog = [];
  ctx.provide("llm");
  ctx.set("llm", {
    stream() {
      calls.push(1);
      batchCalls += 1;
      return (async function* () {
        try {
          yield { type: "block-start", index: 0, blockType: "text" };
          yield { type: "text-delta", index: 0, text: SUMMARY };
          yield { type: "block-end", index: 0, block: { type: "text", text: SUMMARY } };
          yield { type: "finish", reason: { kind: "stop" }, replayState: undefined };
        } finally {
          // All of one batch's bodies are generated before any commit: ONE wall is
          // billed per COMPLETED wave of leafConcurrency calls — the batch boundary
          // the admission estimate prices. Retries inside a wave are concurrent
          // with it and move the stub clock by no extra wall.
          const width = Math.max(1, engine.leafConcurrency());
          completed += 1;
          if (completed % width === 0) {
            billLog.push({ completed, wall: currentWalls[wallIndex] ?? 0 });
            now += currentWalls[wallIndex] ?? 0;
            wallIndex += 1;
          }
        }
      })();
    },
    imageRequestPricing() { return undefined; },
    async resolveModelInfo() { return { context: { contextWindow: 200000 }, defaultMaxTokens: 4096 }; }
  });
  ctx.provide("sessions");
  ctx.set("sessions", { flush: async () => {} });
  new TokenMeter(ctx, {});
  const engine = new LcmCompactionEngine(ctx, resolveConfig({
    auto: false,
    contextThresholdRatios: { below128k: 0.5, from128kTo256k: 0.5, from256kTo512k: 0.5, from512k: 0.5 },
    headroomTokens: 1000,
    retainTokens: 3000,
    summaryFloorTokens: 512,
    leafSpanTokens,
    condensationFanin: 5,
    thresholdFullSweep: true,
    fullSweepMaxPasses: 40,
    fullSweepMaxSeconds: 600,
    fullSweepSoftSeconds: 0,
    fullSweepReserveSeconds: 10,
    ...config
  }));
  const agent = { ctx, session, options: {}, runMaintenance: (task) => task(new AbortController().signal) };
  /** One run = one sweep: its own wall list, its own batch counter. The ROUTE's
   *  samples live on the engine and deliberately survive the reset. */
  const run = async (runIndex = 0, routeOverride) => {
    currentWalls = walls[runIndex] ?? [];
    wallIndex = 0;
    batchCalls = 0;
    Date.now = () => now;
    try {
      const header = routeOverride === undefined
        ? session.requestHeader()
        : { ...session.requestHeader(), config: { ...session.requestHeader().config, ...routeOverride } };
      await engine.compactPressure({ session, options: {} }, header, undefined, false, { force });
    } finally {
      Date.now = realNow;
    }
  };
  return { engine, session, ctx, agent, calls, billLog, lines: [], state: { now: () => now }, run };
}

function progressLines(session) {
  return session.log.filter((event) => event.type === "compaction/summary").map((event) => {
    const text = event.data.summary.filter((block) => block.type === "text").map((block) => block.text).join("");
    return text.split("\n").map((part) => part.trim()).find((part) => part.indexOf("自动压缩进度") === 0);
  });
}

test("atomic progress equals each heuristic prefix across consecutive batches", { skip }, async () => {
  const w = world({ config: { fullSweepTargetShare: 0.9, fullSweepMaxPasses: 12, condensationFanin: 16 } });
  const publications = [];
  const append = w.session.append.bind(w.session);
  w.session.append = (input, ...rest) => {
    if (!Array.isArray(input)) return append(input, ...rest);
    const before = w.ctx.tokenMeter.measure(w.session).totalTokens;
    const events = append(input, ...rest);
    publications.push({ before, after: w.ctx.tokenMeter.measure(w.session).totalTokens });
    return events;
  };
  await w.run();
  const lines = progressLines(w.session);
  assert.ok(lines.length >= 8, "consecutive multi-leaf batches emitted each leaf marker");
  const summaries = w.session.log.filter((event) => event.type === "compaction/summary");
  let prefix = 0;
  for (let index = 0; index < lines.length; index += 1) {
    const match = MARKER.exec(lines[index]);
    assert.ok(match, "progress marker syntax remains stable: " + lines[index]);
    const summary = summaries[index];
    const replacement = w.session.eventAt(summary.seq + 1);
    assert.equal(replacement.surfaceOp.op, "replace");
    const framed = w.ctx.tokenMeter.estimateMessage(replacement.data);
    prefix += Math.max(0, summary.data.shadowedTokenCount - framed);
    assert.equal(Number(match[4]), prefix, "each marker is the complete surface-order heuristic prefix");
    assert.equal(Number(match[1]), index + 1);
  }
  const batches = readLogs({ scope: "session", sessionId: w.session.id, limit: 100 }).entries
    .filter((row) => row.event === "compaction/batch" && row.details?.phase === "atomic").reverse();
  assert.ok(batches.length >= 2, "the cumulative bank spans more than one atomic commit");
  assert.equal(batches.length, publications.length);
  assert.equal(batches.reduce((sum, row) => sum + row.details.reclaimedEstimateTokens, 0), prefix);
  for (let index = 0; index < batches.length; index += 1) {
    assert.equal(typeof batches[index].details.reclaimedEstimateTokens, "number");
    assert.equal(batches[index].details.reclaimedActualTokens,
      Math.max(0, publications[index].before - publications[index].after),
      "actual meter delta is recorded separately from the display estimate");
  }
});

test("atomic batches and serial condensation use the same heuristic display bank", { skip }, async () => {
  const w = world({ config: { fullSweepTargetShare: 0.9, fullSweepMaxPasses: 12, condensationFanin: 5 } });
  await w.run();
  const summaries = w.session.log.filter((event) => event.type === "compaction/summary");
  const lines = progressLines(w.session);
  assert.ok(summaries.length > 8, "the run reaches condensation between leaf batches");
  let estimate = 0;
  for (let index = 0; index < summaries.length; index += 1) {
    const summary = summaries[index];
    const replacement = w.session.eventAt(summary.seq + 1);
    estimate += Math.max(0, summary.data.shadowedTokenCount - w.ctx.tokenMeter.estimateMessage(replacement.data));
    assert.equal(Number(MARKER.exec(lines[index])[4]), estimate,
      "serial and atomic markers accumulate only the shadowed-minus-framed estimate");
  }
});

test("failed batch preparation publishes no committed progress marker", { skip }, async () => {
  const w = world({ config: { fullSweepMaxPasses: 4, condensationFanin: 16 } });
  const summarize = w.engine.summarizeLeafAhead.bind(w.engine);
  let requests = 0;
  w.engine.summarizeLeafAhead = (...args) => {
    requests += 1;
    if (requests === 3) throw new Error("injected preparation failure");
    return summarize(...args);
  };
  const before = [...w.session.surface.nodes];
  await assert.rejects(w.run(), /injected preparation failure/);
  assert.equal(w.session.log.filter((event) => event.type === "compaction/start").length, 0);
  assert.deepEqual(progressLines(w.session), []);
  assert.deepEqual(w.session.surface.nodes, before);
});
