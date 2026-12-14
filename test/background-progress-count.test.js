import assert from "node:assert/strict";
import test from "node:test";
import { Context } from "@deepseek-ai/cordis";
import { createUserMessage, createAssistantMessage, createSystemMessage } from "@deepseek-ai/dsh-llm";
import { TokenMeter } from "@deepseek-ai/dsh-token-meter";
import { SessionFixture as Session } from "./rc1-session-fixture.js";
import { LcmCompactionEngine } from "../src/index.js";
import { BackgroundCompactionJob } from "../src/prep.js";
import { compileRegionLeaf, selectCompactableRanges } from "../src/region.js";

async function world(count) {
  const events = [];
  const push = (type, data, surface = false) => events.push({ type, data, seq: events.length, time: 1790000000000 + events.length, ...(surface ? { surfaceOp: "append" } : {}) });
  push("system/message", { message: createSystemMessage("isolated progress count fixture") }, true);
  push("request/header", { header: { config: { provider: "p", model: "m", maxTokens: 1024 } }, reason: "initial" });
  for (let turn = 1; turn <= 8; turn++) {
    push("turn/start", { turn });
    push("user/message", createUserMessage({ content: [{ type: "text", text: "question " + "x".repeat(3600) }], source: { kind: "user" } }), true);
    push("step/start", { turn, step: 1 });
    push("assistant/message", { turn, step: 1, stream: [], message: createAssistantMessage({ content: [{ type: "text", text: "answer " + "y".repeat(3600) }], source: { kind: "model", provider: "p", model: "m" } }) }, true);
    push("step/end", { turn, step: 1 });
    push("turn/end", { turn });
  }
  const session = Session.create("background-progress-" + Math.random().toString(36).slice(2), events);
  const ctx = new Context();
  ctx.provide("llm");
  ctx.set("llm", {
    stream() { return (async function* () {
      const text = "## 目标与约束\n- preserve progress fixture";
      yield { type: "block-start", index: 0, blockType: "text" };
      yield { type: "text-delta", index: 0, text };
      yield { type: "block-end", index: 0, block: { type: "text", text } };
      yield { type: "finish", reason: { kind: "stop" } };
    })(); },
    imageRequestPricing() { return undefined; },
    async resolveModelInfo() { return { context: { contextWindow: 200000 }, defaultMaxTokens: 4096 }; }
  });
  const flushing = Promise.withResolvers();
  const durable = Promise.withResolvers();
  ctx.provide("sessions");
  ctx.set("sessions", { flush: async () => { flushing.resolve(); await durable.promise; } });
  const meter = new TokenMeter(ctx, {});
  const engine = new LcmCompactionEngine(ctx, { auto: false, idleCompact: false, retainTokens: 1, summaryFloorTokens: 64, leafSpanTokens: 400, checkpointCap: 512 });
  const agent = { ctx, session, options: {}, inbox: { hasPending: false }, runMaintenance: task => task(new AbortController().signal) };
  const ranges = selectCompactableRanges(session, meter.measure(session), 1, 64, 400, engine.config.condensationFanin, 4).slice(0, count);
  assert.equal(ranges.length, count);
  const job = new BackgroundCompactionJob({ floorTokens: 0, targetTokens: 10000, maxFailures: 1, capacity: count });
  for (const range of ranges) {
    const body = await compileRegionLeaf(engine.regionDependencies(), session, range.start, range.end, agent);
    job.add({ key: range.start + "-" + range.end, start: range.start, end: range.end, compiled: body.compiled, shadowedTokens: body.prepared.shadowedTokenCount });
  }
  engine.backgroundJobs.set(session.id, job);
  const marker = () => session.log.filter(event => event.type === "compaction/summary").flatMap(event => event.data.summary).map(block => block.text ?? "").join("\n").split("\n").find(line => line.startsWith("自动压缩进度"));
  return { engine, agent, session, job, flushing, durable, marker };
}

test("serial marker excludes the in-flight leaf from other prepared leaves", async () => {
  const w = await world(3);
  w.job.commits = 2;
  const entry = w.job.next();
  const committing = w.engine._commitBackgroundBody(w.agent, w.session, entry, w.job, { retainTokens: 1 });
  await w.flushing.promise;
  try {
    assert.equal(w.job.commits, 2, "in-flight commit is not credited before durability");
    assert.equal(w.job.entries.size, 3, "current leaf is still queued during framing and flush");
    assert.ok(w.marker().includes("已压 3/约5 片（另有 2 片已准备）"));
  } finally { w.durable.resolve(); await committing; }
  assert.equal(w.job.commits, 3);
  assert.equal(w.job.entries.size, 2);
  assert.equal(w.job.entries.has(entry.key), false);
});

test("the sole queued leaf renders one of one, never an extra prepared leaf", async () => {
  const w = await world(1);
  const committing = w.engine._commitBackgroundBody(w.agent, w.session, w.job.next(), w.job, { retainTokens: 1 });
  await w.flushing.promise;
  try { assert.ok(w.marker().includes("已压 1/约1 片（另有 0 片已准备）")); }
  finally { w.durable.resolve(); await committing; }
  assert.equal(w.job.commits, 1);
  assert.equal(w.job.entries.size, 0);
});

test("failed durability does not credit the framed leaf as completed", async () => {
  const w = await world(2);
  w.job.commits = 2;
  const committing = w.engine._commitBackgroundBody(w.agent, w.session, w.job.next(), w.job, { retainTokens: 1 });
  await w.flushing.promise;
  assert.equal(w.job.commits, 2);
  w.durable.reject(new Error("simulated durability refusal"));
  assert.equal(await committing, undefined);
  assert.equal(w.job.commits, 2, "failed commit never advances durable completed count");
  assert.equal(w.job.reclaimed, 0);
  assert.equal(w.job.reclaimedHeuristic, 0);
});
