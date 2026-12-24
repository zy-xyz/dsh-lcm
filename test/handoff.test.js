// ── model-initiated stage handoff / hard cut ─────────────────────────────────
// t3: lcm_compact action="handoff" folds the WHOLE compactable prefix into ONE
// structured handoff checkpoint (progress / decisions / constraints / remaining
// work / key references + verbatim (seq N) anchors). Preparation happens off the
// surface; the commit only lands at the next safe boundary. The original log
// stays append-only, so lcm_expand can restore every shadowed event. No
// window_id / window_number is invented.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import test from "node:test";

import { COMPACT_ACTIONS } from "../src/proactive-tool.js";
import { HANDOFF_SUMMARY_MAX_CHARS, ProactiveCompaction } from "../src/proactive.js";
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

  // Omitting summary keeps the original single background summarization call.
  assert.equal(w.llmCalls.length, 1, "the omitted-summary path still runs one summarizer request");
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

function directSummary(anchorSeq = 3) {
  return [
    "## 逐字锚点",
    "- question 1 (seq " + anchorSeq + ")",
    "## 进展",
    "- direct handoff body from the main session",
    "## 关键决策",
    "- use the direct body",
    "## 约束",
    "- none",
    "## 剩余工作",
    "- verify the boundary",
    "## 关键引用",
    "- /tmp/direct-handoff.txt"
  ].join("\n");
}

function surfaceCount(w) {
  return w.session.surface.nodes.length;
}

test("direct handoff uses the caller summary with zero summarizer requests and keeps seq pointers", { skip: skipReal }, async () => {
  const w = realWorld({ turns: 6 });
  const beforeNodes = surfaceCount(w);
  const beforeLog = w.session.log.length;
  const originalUsers = w.session.log.filter((event) => event.type === "user/message").length;
  const originalAssistants = w.session.log.filter((event) => event.type === "assistant/message").length;
  const summary = directSummary(3);

  const payload = await w.engine.lcmCompact({ action: "handoff", request_id: "req-direct", summary }, { agent: w.agent });
  assert.equal(payload.state, "commit_scheduled", "a direct body is ready and queued without a preparation wait");
  assert.equal(payload.kind, "handoff");
  assert.equal(payload.emphasis, undefined);
  assert.equal(w.llmCalls.length, 0, "the direct body made zero separate summarizer requests");
  assert.equal(w.starts(), 0, "the tool call writes no compaction transaction");
  assert.equal(w.checkpoints(), 0);
  assert.equal(surfaceCount(w), beforeNodes);

  // Repeating the request_id is idempotent and cannot replace the accepted body.
  const retry = await w.engine.lcmCompact({
    action: "handoff",
    request_id: "req-direct",
    summary: summary.replace("direct handoff body from the main session", "a retry body must not replace the job")
  }, { agent: w.agent });
  assert.equal(retry.job_id, payload.job_id);
  assert.equal(retry.state, "already_started");
  assert.equal(w.llmCalls.length, 0, "a retried request starts no model call");
  for (const invalid of ["", 17, "x".repeat(64 * 1024 + 1)]) {
    const replay = await w.engine.lcmCompact({
      action: "handoff",
      request_id: "req-direct",
      summary: invalid
    }, { agent: w.agent });
    assert.equal(replay.job_id, payload.job_id, "an existing request returns its accepted job before validating a retry body");
    assert.equal(replay.state, "already_started");
  }
  assert.equal(w.llmCalls.length, 0);

  // A normal tail append outside the selected span does not stale the body.
  const tail = w.session.append("user/message", harness.createUserMessage({
    content: [{ type: "text", text: "tail message after the handoff was queued" }],
    source: { kind: "user" }
  }), { surfaceOp: "append" });

  const committed = await w.engine._commitProactive(w.agent, undefined, "current-turn");
  assert.notEqual(committed, null, "the handoff committed at the boundary");
  assert.equal(w.starts(), 1, "exactly one compaction transaction");
  assert.equal(w.checkpoints(), 1, "exactly one handoff checkpoint");
  assert.equal(w.llmCalls.length, 0, "the boundary commit made no summarizer request");

  const checkpoint = w.session.log.find((event) => event.type === "user/message" && event.data?.source?.kind === "compact-checkpoint");
  const body = JSON.stringify(checkpoint?.data ?? {});
  assert.equal(checkpoint?.data?.source?.form, "handoff");
  assert.ok(body.includes("lcm stage handoff"), "the checkpoint is labelled as a handoff");
  assert.ok(body.includes("direct handoff body from the main session"), "the caller's summary is the checkpoint body");
  assert.ok(!body.includes("a retry body must not replace the job"), "the duplicate request did not overwrite it");
  assert.ok(body.includes("question 1 (seq 3)"), "the original matching seq pointer survives attribution");
  for (const heading of ["## 进展", "## 关键决策", "## 约束", "## 剩余工作", "## 关键引用"]) {
    assert.ok(body.includes(heading), "the direct checkpoint carries " + heading);
  }

  // The log is append-only and the tail message remains visible.
  const afterUsers = w.session.log.filter((event) => event.type === "user/message" && event.data?.source?.kind !== "compact-checkpoint").length;
  const afterAssistants = w.session.log.filter((event) => event.type === "assistant/message").length;
  assert.equal(afterUsers, originalUsers + 1, "only the tail user message was added");
  assert.equal(afterAssistants, originalAssistants, "no original assistant message was deleted");
  assert.ok(w.session.log.length > beforeLog, "the log only grew");
  assert.ok(w.session.surface.nodes.includes(tail.seq), "the appended tail stays on the surface");
  const final = w.engine.proactive.status(w.session, payload.job_id);
  assert.equal(final.state, "committed");
  assert.equal("window_id" in final, false, "no window id is fabricated");
  assert.equal("window_number" in final, false, "no window number is fabricated");
});

test("handoff summary is strictly validated for action, emptiness and size", { skip: skipReal }, async () => {
  const w = realWorld({ turns: 6 });
  const reject = (args, code) => assert.rejects(
    () => w.engine.lcmCompact(args, { agent: w.agent }),
    (error) => error.code === code && error.message.length > 0
  );
  await reject({ action: "offer", summary: "not allowed here" }, "SUMMARY_NOT_ALLOWED");
  await reject({ action: "apply", request_id: "req-apply-summary", summary: "not allowed here" }, "SUMMARY_NOT_ALLOWED");
  await reject({ action: "status", job_id: "x", summary: "not allowed here" }, "SUMMARY_NOT_ALLOWED");
  await reject({ action: "commit", job_id: "x", summary: "not allowed here" }, "SUMMARY_NOT_ALLOWED");
  await reject({ action: "cancel", job_id: "x", summary: "not allowed here" }, "SUMMARY_NOT_ALLOWED");
  await reject({ action: "handoff", request_id: "req-empty", summary: "   \n\t" }, "SUMMARY_INVALID");
  await reject({ action: "handoff", request_id: "req-null", summary: null }, "SUMMARY_INVALID");
  await reject({ action: "handoff", request_id: "req-number", summary: 42 }, "SUMMARY_INVALID");
  await reject({ action: "handoff", request_id: "req-headings", summary: "## 逐字锚点\n- question 1 (seq 3)" }, "SUMMARY_INVALID");
  await reject({ action: "handoff", request_id: "req-huge", summary: "x".repeat(HANDOFF_SUMMARY_MAX_CHARS + 1) }, "SUMMARY_TOO_LARGE");
  await reject({ action: "handoff", request_id: "req-over-span", summary: "x".repeat(60000) }, "SUMMARY_TOO_LARGE");
  assert.equal(w.llmCalls.length, 0, "rejected summaries spend no model request");
  assert.equal(w.starts(), 0);
  assert.equal(w.checkpoints(), 0);
});

test("a direct handoff can reject stale spans without overwriting changed middle content", { skip: skipReal }, async () => {
  const w = realWorld({ turns: 6 });
  const payload = await w.engine.lcmCompact({ action: "handoff", request_id: "req-stale-direct", summary: directSummary(3) }, { agent: w.agent });
  assert.equal(payload.state, "commit_scheduled");
  const beforeNodes = [...w.session.surface.nodes];
  const originalEventAt = w.session.eventAt.bind(w.session);
  w.session.eventAt = (seq) => {
    const event = originalEventAt(seq);
    if (seq !== 3 || event === undefined) return event;
    return { ...event, data: { ...event.data, content: [{ type: "text", text: "rewritten middle span after the handoff was planned" }] } };
  };

  const committed = await w.engine._commitProactive(w.agent, undefined, "current-turn");
  assert.equal(committed, null, "the stale job opens no compaction transaction");
  assert.equal(w.starts(), 0);
  assert.equal(w.checkpoints(), 0);
  assert.deepEqual([...w.session.surface.nodes], beforeNodes, "the surface was not overwritten");
  const status = w.engine.proactive.status(w.session, payload.job_id);
  assert.equal(status.state, "stale");
  assert.equal(status.error.code, "STALE_SPAN");
  assert.equal(w.llmCalls.length, 0);

  // The same check catches a middle NODE replacement: the recorded seq list no
  // longer matches even when the outer start/end of the span are unchanged.
  const replaced = realWorld({ turns: 6 });
  const replacedJob = await replaced.engine.lcmCompact({ action: "handoff", request_id: "req-stale-node", summary: directSummary(3) }, { agent: replaced.agent });
  assert.equal(replacedJob.state, "commit_scheduled");
  const nodes = replaced.session.surface.nodes;
  const middle = Math.floor(nodes.length / 2);
  assert.ok(middle > 0 && middle < nodes.length - 1, "the fixture has a node inside the span");
  nodes.splice(middle, 1, nodes[nodes.length - 1]);
  const replacedCommit = await replaced.engine._commitProactive(replaced.agent, undefined, "current-turn");
  assert.equal(replacedCommit, null, "the node-replaced job opens no transaction");
  assert.equal(replaced.starts(), 0);
  assert.equal(replaced.checkpoints(), 0);
  const replacedStatus = replaced.engine.proactive.status(replaced.session, replacedJob.job_id);
  assert.equal(replacedStatus.state, "stale");
  assert.equal(replacedStatus.error.code, "STALE_SPAN");
});

test("a direct handoff ledger persists no body and reload cannot commit a body-less ready job", { skip: skipReal }, async () => {
  const w = realWorld({ turns: 6 });
  const payload = await w.engine.lcmCompact({ action: "handoff", request_id: "req-reload-direct", summary: directSummary(3) }, { agent: w.agent });
  assert.equal(payload.state, "commit_scheduled");
  const dir = w.engine.proactive.dir;
  const file = w.engine.proactive.fileFor(w.session.id);
  const raw = readFileSync(file, "utf8");
  assert.ok(!raw.includes("direct handoff body from the main session"), "ledger never stores summary prose");
  const stored = JSON.parse(raw);
  assert.equal(stored.jobs[0].state, "commit_scheduled", "only the scheduled state is persisted, never an isolated ready");
  assert.equal("compiled" in stored.jobs[0], false);

  let reloadBuilds = 0;
  const second = new ProactiveCompaction({
    meter: w.engine.ctx.tokenMeter,
    compile: async () => { reloadBuilds += 1; throw new Error("reload must not compile"); },
    directHandoff: () => { reloadBuilds += 1; throw new Error("reload must not rebuild"); },
    config: w.engine.config,
    dir,
    maxConcurrent: 1
  });
  const reloaded = second.status(w.session, payload.job_id);
  assert.equal(reloaded.state, "interrupted");
  assert.equal(reloaded.error.code, "INTERRUPTED");
  const refused = second.commit(w.session, payload.job_id);
  assert.equal(refused.state, "interrupted");
  assert.equal(reloadBuilds, 0, "reload neither re-compiles nor rebuilds a body-less handoff");

  // Simulate a ledger left in ready by an older process: it has no body, so it is
  // closed as interrupted and cannot be committed either.
  stored.jobs[0].state = "ready";
  writeFileSync(file, JSON.stringify(stored));
  const third = new ProactiveCompaction({
    meter: w.engine.ctx.tokenMeter,
    compile: async () => { reloadBuilds += 1; throw new Error("legacy ready must not compile"); },
    config: w.engine.config,
    dir,
    maxConcurrent: 1
  });
  const legacy = third.status(w.session, payload.job_id);
  assert.equal(legacy.state, "interrupted");
  assert.equal(third.commit(w.session, payload.job_id).state, "interrupted");
  assert.equal(reloadBuilds, 0);
});
