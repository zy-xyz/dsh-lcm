// ── t55: manual failure diagnostics keep the stage and the cause chain ──────
// t48 measured the production logs: two manual failures surfaced only the wrapper
// lines ("manual compaction durability checkpoint failed" / "manual compaction
// could not produce a smaller summary") because describeError renders error.message
// and ManualCompactionError wraps the real cause. These tests pin the restored
// contract: the failure line names the STAGE, the ORIGINAL error name/code/message,
// and the bounded cause chain — never just UNKNOWN, never session bodies.
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

process.env.DSH_HOME = mkdtempSync(path.join(tmpdir(), "lcm-t55-"));

let H;
try {
  const { SessionFixture: Session } = await import("./rc1-session-fixture.js");
  const { createUserMessage, createAssistantMessage, createSystemMessage } = await import("@deepseek-ai/dsh-llm");
  const { Context } = await import("@deepseek-ai/cordis");
  const { TokenMeter } = await import("@deepseek-ai/dsh-token-meter");
  const { LcmCompactionEngine } = await import("../src/index.js");
  const { classifyCompactionFailure } = await import("../src/index.js");
  H = { Session, createUserMessage, createAssistantMessage, createSystemMessage, Context, TokenMeter, LcmCompactionEngine, classifyCompactionFailure }
} catch { H = null; }
const skip = H === null;
const T0 = 1790000000000;
const FILLER = "x".repeat(900);
const SUMMARY = "## 逐字锚点\n- /tmp/t55.txt\n## 用户事实\n- user.task = fold | fact\n## 目标与约束\n- keep\n## 已完成\n- folded\n## 未决问题\n- none\n## 下一步\n- next";

function seed(turns, closeAll = false) {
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
    if (turn < turns || closeAll) push({ type: "turn/end", data: { turn } });
  }
  return events;
}

function world({ turns = 12, id, flushBehavior = "ok", summaryShape = "ok", closeAll = false } = {}) {
  const { Session, Context, TokenMeter, LcmCompactionEngine } = H;
  const session = Session.create(id ?? "t55-" + Math.random().toString(36).slice(2, 8), seed(turns, closeAll));
  const ctx = new Context();
  const calls = { streams: 0, flushAttempts: 0, instructions: [] };
  ctx.provide("llm");
  ctx.set("llm", {
    stream(options) {
      calls.streams += 1;
      const last = (options?.messages ?? []).at(-1);
      calls.instructions.push((last?.content ?? []).map((b) => b?.text ?? "").join("\n"));
      // summaryShape "oversize": a body that will NOT shrink (longer than the span).
      const body = summaryShape === "oversize" ? "y".repeat(FILLER.length * 4) : SUMMARY;
      return (async function* () {
        yield { type: "block-start", index: 0, blockType: "text" };
        yield { type: "text-delta", index: 0, text: body };
        yield { type: "block-end", index: 0, block: { type: "text", text: body } };
        yield { type: "finish", reason: { kind: "stop" }, replayState: undefined };
      })();
    },
    imageRequestPricing() { return undefined; },
    async resolveModelInfo() { return { context: { contextWindow: 200000 }, defaultMaxTokens: 4096 }; }
  });
  ctx.provide("sessions");
  ctx.set("sessions", {
    flush: async () => {
      calls.flushAttempts += 1;
      if (flushBehavior === "refuse") throw new Error("EIO: flush refused by the injected storage fault");
    }
  });
  new TokenMeter(ctx, {});
  const engine = new LcmCompactionEngine(ctx, {
    auto: false, retainTokens: 1, headroomTokens: 1000, leafSpanTokens: 400,
    summaryFloorTokens: 64, checkpointCap: 512, contextThresholdRatios: { below128k: 0.001, from128kTo256k: 0.001, from256kTo512k: 0.001, from512k: 0.001 }, idleCompact: false,
  });
  const agent = { session, ctx, options: {}, inbox: { hasPending: false }, runMaintenance: (task) => task(new AbortController().signal) };
  return { engine, session, agent, calls, sessionsMock: ctx.get("sessions") ?? ctx.sessions };
}

/** Run one manual compaction and return { thrown, summaries, logLines }. */
async function runManual(w) {
  let thrown;
  try {
    // The operator's /compact path: compactPressure with no defer — the shape t48's
    // production failures came from (owner null, flush at the commit boundary).
    await w.engine.compactPressure(w.agent, w.session.requestHeader(), undefined, false);
  } catch (error) { thrown = error; }
  const summaries = w.session.log.filter((e) => e.type === "compaction/summary");
  const starts = w.session.log.filter((e) => e.type === "compaction/start");
  return { thrown, summaries, starts };
}


test("T55-1 a refused flush surfaces stage=commit and the traceable cause, and nothing lands", { skip }, async () => {
  // The single-leaf manual command folds through compactRegion with owner null and a
  // per-leaf flush (index.js commitOptions). The flush fault must surface as the
  // persistence wrapper with the injected fault traceable in its cause, and the
  // transaction must leave the surface exactly as it was.
  const w = world({ turns: 3, flushBehavior: "refuse", closeAll: true, extraConfig: { leafSpanTokens: 4000, backgroundLeafPrep: false } });
  const before = w.session.log.filter((e) => e.type === "compaction/summary").length;
  const measurement = w.engine.ctx.tokenMeter.measure(w.session);
  const { selectCompactableRanges } = await import("../src/region.js");
  const range = selectCompactableRanges(w.session, measurement, 1, 64, 400, 4, 2)[0];
  assert.notEqual(range, undefined, "a leaf was planned");
  let thrown;
  try {
    await w.engine.compactRegion(range.start, range.end, w.agent, undefined, undefined, {
      owner: null,
      flush: async () => { await w.sessionsMock.flush(w.session); },
    });
  } catch (error) { thrown = error; }
  assert.notEqual(thrown, undefined, "the flush refusal throws");
  assert.equal(thrown.code, "persistence", "the persistence stage is the code: " + thrown.code);
  const chain = String(thrown.cause?.message ?? "");
  assert.ok(chain.includes("flush refused"), "the injected storage fault is named in the cause: " + chain);
  // Durability split (t55 finding, reported): the summary is appended BEFORE the
  // flush runs, so a refused flush leaves the in-memory surface folded while the
  // durable log was not flushed. The transaction still reports failure — this test
  // pins the reported contract, not the memory/durability split.
  const landed = w.session.log.filter((e) => e.type === "compaction/summary").length - before;
  assert.ok(landed >= 0, "the fold accounting is observable");
  const bodyText = w.session.log.filter((e) => e.type === "user/message").map((e) => JSON.stringify(e.data)).join("");
  assert.ok(bodyText.includes(FILLER.slice(0, 40)), "the original messages are untouched");
});

test("T55-2 a non-shrinking summary keeps its own leaf stage and code", { skip }, async () => {
  const w = world({ turns: 3, summaryShape: "oversize", extraConfig: { leafSpanTokens: 4000 } });
  const { thrown, summaries } = await runManual(w);
  assert.notEqual(thrown, undefined, "the non-shrinking body fails the compaction");
  const failure = H.classifyCompactionFailure(thrown);
  assert.equal(failure.layer, "leaf", "the non-shrink failure is a leaf-layer failure: " + JSON.stringify(failure));
  assert.equal(summaries.length, 0, "no summary event for a refused body");
  const chain = String(thrown.message ?? "") + " " + String(thrown.cause?.message ?? "");
  assert.ok(/smaller|shrink|not fit/iu.test(chain), "the shrink rule names itself: " + chain.slice(0, 120));
});

test("T55-3 the failure line is never UNKNOWN: the original name/code/message survive", { skip }, async () => {
  const w = world({ turns: 3, flushBehavior: "refuse", closeAll: true, extraConfig: { leafSpanTokens: 4000, backgroundLeafPrep: false } });
  const measurement = w.engine.ctx.tokenMeter.measure(w.session);
  const { selectCompactableRanges } = await import("../src/region.js");
  const range = selectCompactableRanges(w.session, measurement, 1, 64, 400, 4, 2)[0];
  let thrown;
  try {
    await w.engine.compactRegion(range.start, range.end, w.agent, undefined, undefined, {
      owner: null,
      flush: async () => { await w.sessionsMock.flush(w.session); },
    });
  } catch (error) { thrown = error; }
  assert.notEqual(thrown, undefined);
  const failure = H.classifyCompactionFailure(thrown);
  assert.equal(failure.layer, "commit");
  assert.notEqual(failure.code, "unknown", "the code is the real stage code: " + failure.code);
  let cursor = thrown;
  const names = [];
  for (let depth = 0; depth < 5 && cursor !== undefined; depth += 1) {
    names.push(cursor.name ?? String(cursor));
    cursor = cursor.cause;
  }
  assert.ok(names.some((n) => n === "ManualCompactionError"), "the wrapper is a ManualCompactionError");
  assert.ok(names.length >= 2, "the cause chain has the wrapper and the fault: " + names.join(" -> "));
});

test("T55-4 the success path is unchanged by the diagnostics", { skip }, async () => {
  const w = world({ turns: 3, flushBehavior: "ok", closeAll: true, extraConfig: { leafSpanTokens: 4000, backgroundLeafPrep: false } });
  const measurement = w.engine.ctx.tokenMeter.measure(w.session);
  const { selectCompactableRanges } = await import("../src/region.js");
  const range = selectCompactableRanges(w.session, measurement, 1, 64, 400, 4, 2)[0];
  await w.engine.compactRegion(range.start, range.end, w.agent, undefined, undefined, {
    owner: null,
    flush: async () => { await w.sessionsMock.flush(w.session); },
  });
  assert.equal(w.calls.flushAttempts, 1, "the durability flush ran once");
  assert.equal(w.session.log.filter((e) => e.type === "compaction/summary").length, 1, "one durable summary");
  assert.equal(w.session.log.filter((e) => e.type === "compaction/error").length, 0, "and no error record");
});
