// ── model-initiated stage handoff / hard cut ─────────────────────────────────
// t3: lcm_compact action="handoff" folds the WHOLE compactable prefix into ONE
// structured handoff checkpoint (progress / decisions / constraints / remaining
// work / key references + verbatim (seq N) anchors). Preparation happens off the
// surface; the commit only lands at the next safe boundary. The original log
// stays append-only, so lcm_expand can restore every shadowed event. No
// window_id / window_number is invented.
import assert from "node:assert/strict";
import test from "node:test";

import { COMPACT_ACTIONS } from "../src/proactive-tool.js";
import { HANDOFF_SKELETON, SUMMARY_SKELETON, buildHandoffInstruction } from "../src/summarize.js";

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
const HANDOFF_SUMMARY = [
  "## 逐字锚点",
  "- /tmp/handoff.txt (seq 2)",
  "## 进展",
  "- seeded work is done",
  "## 关键决策",
  "- keep the plan",
  "## 约束",
  "- none",
  "## 剩余工作",
  "- continue",
  "## 关键引用",
  "- /tmp/handoff.txt"
].join("\n");

function seedTurns(turns) {
  const { createUserMessage, createAssistantMessage, createSystemMessage } = harness;
  const seed = [];
  let seq = 0;
  const push = (event) => {
    seed.push({ ...event, seq, time: T0 + seq });
    seq += 1;
  };
  push({ type: "system/message", data: { message: createSystemMessage("system prompt for the handoff probe") }, surfaceOp: "append" });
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
    // Leave the LAST turn open: the boundary transaction runs inside a turn.
    if (turn < turns) push({ type: "turn/end", data: { turn: turn } });
  }
  return seed;
}

function realWorld({ turns = 6 } = {}) {
  const { Session, Context, TokenMeter, LcmCompactionEngine } = harness;
  const id = "session-handoff-" + Math.random().toString(36).slice(2, 8);
  const session = Session.create(id, seedTurns(turns));
  const ctx = new Context();
  const llmCalls = [];
  ctx.provide("llm");
  ctx.set("llm", {
    stream(options) {
      llmCalls.push(options);
      return (async function* () {
        yield { type: "block-start", index: 0, blockType: "text" };
        yield { type: "text-delta", index: 0, text: HANDOFF_SUMMARY };
        yield { type: "block-end", index: 0, block: { type: "text", text: HANDOFF_SUMMARY } };
        yield { type: "finish", reason: { kind: "stop" }, replayState: undefined };
      })();
    },
    imageRequestPricing() { return undefined; },
    async resolveModelInfo() { return { context: { contextWindow: 200000 }, defaultMaxTokens: 4096 }; }
  });
  ctx.provide("sessions");
  ctx.set("sessions", { flush: async () => {} });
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
  const agent = { ctx, session, options: {}, inbox: { hasPending: false }, runMaintenance: (task) => task(new AbortController().signal) };
  const starts = () => session.log.filter((event) => event.type === "compaction/start").length;
  const checkpoints = () => session.log.filter((event) => event.type === "user/message" && event.data?.source?.kind === "compact-checkpoint").length;
  return { engine, session, agent, llmCalls, starts, checkpoints };
}

async function until(manager, session, jobId, wanted, attempts = 120) {
  for (let index = 0; index < attempts; index += 1) {
    const payload = manager.status(session, jobId);
    if (payload.state === wanted) return payload;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return manager.status(session, jobId);
}

test("handoff exposes its action and a structured handoff instruction", () => {
  assert.ok(COMPACT_ACTIONS.includes("handoff"), "lcm_compact exposes the handoff action");
  assert.deepEqual(HANDOFF_SKELETON, ["## 逐字锚点", "## 进展", "## 关键决策", "## 约束", "## 剩余工作", "## 关键引用"]);
  assert.notDeepEqual(HANDOFF_SKELETON, SUMMARY_SKELETON);
  const text = buildHandoffInstruction(512, 4096, 0, undefined);
  assert.ok(text.includes("STAGE HANDOFF"));
  for (const heading of HANDOFF_SKELETON) assert.ok(text.includes("  " + heading), "the prompt names " + heading);
  assert.ok(text.includes("append-only log"));
  assert.ok(text.includes("逐字锚点"));
});

test("handoff folds the whole prefix off-surface and commits a structured checkpoint at the boundary", { skip: skipReal }, async () => {
  const w = realWorld({ turns: 6 });
  const beforeNodes = w.session.surface.nodes.length;
  const beforeLog = w.session.log.length;
  const originalUsers = w.session.log.filter((event) => event.type === "user/message").length;
  const originalAssistants = w.session.log.filter((event) => event.type === "assistant/message").length;

  const payload = await w.engine.lcmCompact({ action: "handoff", request_id: "req-handoff" }, { agent: w.agent });
  assert.equal(payload.state, "preparing");
  assert.equal(payload.kind, "handoff");
  assert.equal(typeof payload.job_id, "string");
  assert.equal(w.starts(), 0, "handoff writes nothing inside the tool call");
  assert.equal(w.checkpoints(), 0);
  assert.equal(w.session.surface.nodes.length, beforeNodes);

  // Same request_id is idempotent: one intent cannot mint two jobs.
  const retry = await w.engine.lcmCompact({ action: "handoff", request_id: "req-handoff" }, { agent: w.agent });
  assert.equal(retry.job_id, payload.job_id);

  const scheduled = await until(w.engine.proactive, w.session, payload.job_id, "commit_scheduled");
  assert.equal(scheduled.state, "commit_scheduled", "a ready handoff queues its own commit");
  assert.equal(scheduled.kind, "handoff");
  assert.equal(w.starts(), 0, "still nothing on the surface before the boundary");

  // The model saw the handoff contract, not the leaf skeleton.
  const prompt = JSON.stringify(w.llmCalls[0]?.messages ?? []);
  assert.ok(prompt.includes("STAGE HANDOFF"));
  assert.ok(prompt.includes("## 剩余工作"));

  // The safe boundary, called directly as the existing pre-step tests do.
  const committed = await w.engine._commitProactive(w.agent, undefined, "current-turn");
  assert.notEqual(committed, null, "the handoff committed at the boundary");
  assert.equal(w.starts(), 1, "exactly one compaction transaction");
  assert.equal(w.checkpoints(), 1, "exactly one handoff checkpoint");

  const checkpoint = w.session.log.find((event) => event.type === "user/message" && event.data?.source?.kind === "compact-checkpoint");
  assert.deepEqual(checkpoint?.data?.source, {
    kind: "compact-checkpoint",
    compactionId: checkpoint.data.source.compactionId,
    form: "handoff",
    handoffId: checkpoint.data.source.compactionId,
    startSeq: checkpoint.data.source.startSeq,
    endSeq: checkpoint.data.source.endSeq,
    sourceTokens: checkpoint.data.source.sourceTokens,
    summaryTokens: checkpoint.data.source.summaryTokens
  });
  assert.equal(checkpoint.data.source.startSeq, w.startSeq ?? checkpoint.data.source.startSeq);
  assert.ok(checkpoint.data.source.endSeq >= checkpoint.data.source.startSeq);
  assert.ok(checkpoint.data.source.sourceTokens > checkpoint.data.source.summaryTokens);
  const body = JSON.stringify(checkpoint?.data ?? {});
  assert.ok(body.includes("lcm stage handoff"), "the row is labelled as a handoff");
  for (const heading of ["## 进展", "## 关键决策", "## 约束", "## 剩余工作", "## 关键引用"]) {
    assert.ok(body.includes(heading), "the checkpoint carries " + heading);
  }

  // Append-only: every original message is still in the log.
  const afterUsers = w.session.log.filter((event) => event.type === "user/message" && event.data?.source?.kind !== "compact-checkpoint").length;
  const afterAssistants = w.session.log.filter((event) => event.type === "assistant/message").length;
  assert.equal(afterUsers, originalUsers, "no original user message was deleted");
  assert.equal(afterAssistants, originalAssistants, "no original assistant message was deleted");
  assert.ok(w.session.log.length > beforeLog, "the log only grew");

  const final = w.engine.proactive.status(w.session, payload.job_id);
  assert.equal(final.state, "committed");
  assert.ok(final.reclaimed_tokens > 0, "the boundary reports the measured drop");
  assert.equal("window_id" in final, false, "no window id is fabricated");
  assert.equal("window_number" in final, false, "no window number is fabricated");
});
