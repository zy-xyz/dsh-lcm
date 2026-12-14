/**
 * The manual \`/compact\` path, driven end to end on a REAL \`@deepseek-ai/dsh-session\`
 * \`Session\`.
 *
 * Every other test in this repo builds a session-shaped fixture. That is exactly
 * how the plugin once shipped a 100%-broken manual path: the fixtures carried an
 * \`events\` array and a fake \`surface\`, so \`compactNow\` looked green while the
 * first real \`Session\` threw on \`session.events\`, and \`dsh headless\` never
 * exercises a slash command. The automatic pressure path has since been proven on
 * a live engine + live session; this file proves the OTHER entry point —
 * \`engine.compactNow(agent, signal, commandId)\`, the seam the \`/compact\` command
 * calls — on the real class, with the real \`TokenMeter\`, the real summarizer and a
 * real \`foldSurface\` replacement.
 *
 * Only two things are stubbed, both at the process edge:
 *   - the LLM transport (\`llm.stream\` / \`resolveModelInfo\`): a local text stream,
 *     no network;
 *   - \`agent.runMaintenance\`, the harness's idle-agent gate, which is a
 *     scheduling primitive rather than session state.
 *
 * Everything that ever broke in production — the log accessors, the token meter,
 * the surface replacement contract, the \`sourceCommandId\` provenance — is the
 * real implementation.
 *
 * Run with: node --test test/manual-compact.test.js
 */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// The live panel persists hot keys (leafSpanTokens, fullSweep*, retainRatio, …) into
// $DSH_HOME/lcm-live.json, and the engine overlays them when it resolves a config. A
// test that sets one of those keys must not inherit the host's file: measured here,
// `leafSpanTokens: 451` resolved as 24 000 and the assertion "several leaves" failed
// for a reason that had nothing to do with the code under test.
process.env.DSH_HOME = mkdtempSync(path.join(tmpdir(), "lcm-manual-"));

import { findCheckpointSeqs, recallSession } from "../src/recall.js";
import { deriveDag } from "../src/summarize.js";

/**
 * Load the harness packages. They only resolve inside a dsh profile; outside one
 * every test here skips rather than failing on a missing peer dependency.
 */
let harnessPackages;
try {
  const { SessionFixture: Session } = await import("./rc1-session-fixture.js");
  const { createUserMessage, createAssistantMessage, createSystemMessage } = await import("@deepseek-ai/dsh-llm");
  const { Context } = await import("@deepseek-ai/cordis");
  const { TokenMeter } = await import("@deepseek-ai/dsh-token-meter");
  const { LcmCompactionEngine } = await import("../src/index.js");
  harnessPackages = { Session, createUserMessage, createAssistantMessage, createSystemMessage, Context, TokenMeter, LcmCompactionEngine };
} catch {
  harnessPackages = null;
}

const skip = harnessPackages === null;

/** Fixed clock so the seeded log is byte-stable across runs. */
const T0 = 1790000000000;

/** Fillers long enough that the leaf summary is a real reduction. */
const QUESTION_FILLER = "x".repeat(400);
const ANSWER_FILLER = "y".repeat(400);

/** What the stubbed model returns; contains one anchor present in the span. */
const MODEL_SUMMARY = "## 逐字锚点\n- NEEDLE_1\n## 目标与约束\n- 压缩上下文";

/**
 * Seed log for one real session: a system head, one durable routed request
 * header (so summary routing reads a real header fold), and one
 * user/step/assistant/step/end group per turn.
 * @param turns - number of complete turns to seed (0 = system head only).
 * @returns borrowed seed events, seqs 0..n-1.
 */
function seedFor(turns) {
  const { createUserMessage, createAssistantMessage, createSystemMessage } = harnessPackages;
  const seed = [];
  let seq = 0;
  const push = (event) => {
    seed.push({ ...event, seq: seq, time: T0 + seq });
    seq += 1;
  };
  push({ type: "system/message", data: { message: createSystemMessage("system prompt for the manual-compact probe") }, surfaceOp: "append" });
  // An empty tool list is rejected by the real validator; a tool-less header omits it.
  push({ type: "request/header", data: { header: { config: { provider: "probe-provider", model: "probe-model", maxTokens: 1024 } }, reason: "initial" } });
  for (let turn = 1; turn <= turns; turn += 1) {
    push({ type: "turn/start", data: { turn: turn } });
    push({
      type: "user/message",
      data: createUserMessage({ content: [{ type: "text", text: "question " + turn + " NEEDLE_" + turn + " " + QUESTION_FILLER }], source: { kind: "user" } }),
      surfaceOp: "append"
    });
    push({ type: "step/start", data: { turn: turn, step: 1 } });
    push({
      type: "assistant/message",
      data: {
        message: createAssistantMessage({
          content: [{ type: "text", text: "answer " + turn + " " + ANSWER_FILLER }],
          source: { kind: "model", provider: "probe-provider", model: "probe-model" }
        }),
        turn: turn,
        step: 1,
        // The real settlement shape: a compacted stream record; empty is valid.
        stream: []
      },
      surfaceOp: "append"
    });
    push({ type: "step/end", data: { turn: turn, step: 1 } });
    push({ type: "turn/end", data: { turn: turn } });
  }
  return seed;
}

/** One text-only model response, in the harness's chunk protocol. */
async function* textStream(text, delayMs = 0) {
  // A real summariser call is the expensive part of a leaf (measured: 22-108 s).
  // Tests that care about the time budget make it observable at a smaller scale.
  if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
  yield { type: "block-start", index: 0, blockType: "text" };
  yield { type: "text-delta", index: 0, text: text };
  yield { type: "block-end", index: 0, block: { type: "text", text: text } };
  yield { type: "finish", reason: { kind: "stop" }, replayState: undefined };
}

/**
 * Build a real-session world: a real Session, a real TokenMeter and a real
 * LcmCompactionEngine on a real Cordis context, with only the LLM transport and
 * the agent's idle gate stubbed.
 * @param seed - borrowed seed events for the real session.
 * @param contextWindow - routed model window the automatic path prices against.
 * @returns the world plus its observation points.
 */
function buildWorld(seed, contextWindow, config = { auto: false, retainTokens: 1 }, summaryDelayMs = 0) {
  const { Session, Context, TokenMeter, LcmCompactionEngine } = harnessPackages;
  const session = Session.create("manual-compact-" + seed.length, seed);
  const ctx = new Context();
  const llmCalls = [];
  const flushes = { count: 0 };
  // How many summary calls were in flight at once. A manual pass plans a batch the
  // same way an automatic sweep does, so this is the observation that proves it.
  const inFlight = { now: 0, max: 0 };
  // cordis: a service must be declared before it can be set, as the loader does.
  ctx.provide("llm");
  ctx.set("llm", {
    stream(options) {
      llmCalls.push(options);
      inFlight.now += 1;
      inFlight.max = Math.max(inFlight.max, inFlight.now);
      const stream = textStream(MODEL_SUMMARY, summaryDelayMs);
      return (async function* () {
        try {
          yield* stream;
        } finally {
          inFlight.now -= 1;
        }
      })();
    },
    imageRequestPricing() {
      return undefined;
    },
    async resolveModelInfo() {
      return { context: { contextWindow: contextWindow }, defaultMaxTokens: 4096 };
    }
  });
  ctx.provide("sessions");
  ctx.set("sessions", {
    flush: async () => {
      flushes.count += 1;
    }
  });
  const meter = new TokenMeter(ctx, {});
  const engine = new LcmCompactionEngine(ctx, config);
  const agent = {
    ctx: ctx,
    session: session,
    options: {},
    // The idle-agent gate: run this one maintenance task under a live signal.
    runMaintenance: (task) => task(new AbortController().signal)
  };
  return { session: session, ctx: ctx, meter: meter, engine: engine, agent: agent, llmCalls: llmCalls, flushes: flushes, inFlight: inFlight };
}

/** One world with a number of complete seeded turns. */
function world(turns, contextWindow = 200000) {
  return buildWorld(seedFor(turns), contextWindow);
}

/** The one surface-replacing checkpoint record, or undefined. */
function checkpointRecord(session) {
  return session.log.find((event) => event.type === "user/message" && event.surfaceOp !== undefined && event.surfaceOp !== "append" && event.surfaceOp.op === "replace");
}

/** Seq of the single event of one type, failing loudly on zero or duplicate. */
function onlySeq(session, type) {
  const matches = session.log.filter((event) => event.type === type);
  assert.equal(matches.length, 1, "expected exactly one " + type + " record");
  return matches[0].seq;
}

// ── the manual transaction ─────────────────────────────────────────────────

test("manual /compact pays its leaves concurrently, and still commits them in order", { skip }, async () => {
  // Manual compaction used to walk the backlog one round trip at a time: measured
  // 2026-12-07 on a live session, six leaves at 20-25 s each ran strictly one after
  // another for about nine minutes inside a single /compact. The leaves are
  // independent spans, so only their summary calls overlap; the commits stay
  // ordered, one transaction each, because a commit rewrites the surface.
  //
  // A small leaf span is what makes this fixture owe several leaves from a short
  // seeded log; retention is 1 token so nothing is held back by accident.
  const { session, engine, agent, flushes, inFlight } = buildWorld(seedFor(40), 200000, {
    auto: false,
    retainTokens: 1,
    leafSpanTokens: 400
  });

  const result = await engine.compactNow(agent, new AbortController().signal, "cmd-batch");
  assert.ok(result !== null, "the pass must land at least one checkpoint");
  assert.ok(inFlight.max >= 2, "at least two summary calls were in flight at once, got " + inFlight.max);

  const starts = session.log.filter((event) => event.type === "compaction/start");
  const ends = session.log.filter((event) => event.type === "compaction/end");
  assert.ok(starts.length >= 2, "several leaves landed, got " + starts.length);
  assert.equal(ends.length, starts.length, "every start closed, so no lock or transaction leaked");
  for (const event of [...starts, ...ends]) {
    assert.equal(event.data.sourceCommandId, "cmd-batch", event.type + " keeps the command identity the batch now commits with");
  }
  // One flush per committed leaf: the batch took the manual commit shape, not the
  // automatic one, which is the whole reason commitOptions is handed through.
  assert.equal(flushes.count, starts.length, "each manual commit was flushed exactly once");
  const summaries = session.log.filter((event) => event.type === "compaction/summary");
  summaries.forEach((event, index) => {
    assert.match(event.data.summary[0].text, new RegExp("手动压缩进度：已压 " + (index + 1) + "/约\\d+ 片；累计用时 "));
    assert.match(event.data.summary[0].text, /累计回收 ~\d+ tokens；剩余原文保留。/u);
  });
  for (const record of checkpointRecords(session)) {
    assert.doesNotMatch(JSON.stringify(record.data), /手动压缩进度/u, "presentation progress must not consume model context");
  }
  // Only the FIRST batch is ordered by construction, and that is the invariant that
  // matters: a later pass may legitimately commit a condensation, which lands at the
  // FRONT of the surface and so starts before the leaves committed before it.
  const firstBatch = session.log
    .filter((event) => event.type === "compaction/summary")
    .slice(0, inFlight.max)
    .map((event) => event.data.shadowedRange.start);
  assert.ok(firstBatch.length >= 2, "the first batch had more than one leaf to order");
  assert.deepEqual([...firstBatch].sort((a, b) => a - b), firstBatch, "the first batch committed oldest first");
});

test("compactNow runs the manual /compact transaction on a real Session", { skip }, async () => {
  const { session, engine, agent, llmCalls, flushes } = world(3);

  // The shape that broke production: no events property, a log and a frozen
  // snapshot accessor, a folded surface. Nothing below may need a fixture.
  assert.equal("events" in session, false, "a real Session has no events property");
  assert.ok(Array.isArray(session.log));
  assert.ok(Object.isFrozen(session.snapshotEvents()));
  const surfaceBefore = [...session.surface.nodes];
  const retainedTail = surfaceBefore[surfaceBefore.length - 1];

  const result = await engine.compactNow(agent, new AbortController().signal, "cmd-1");

  assert.ok(result !== null, "manual compaction must produce a result");
  assert.equal(result.sourceCommandId, "cmd-1", "the result echoes the initiating command id");

  // Exactly one positional replacement, whose surfaceOp is EXACTLY the contract:
  // three own keys, both seqs safe integers.
  const replacement = checkpointRecord(session);
  assert.ok(replacement !== undefined, "the manual path must land one replacing checkpoint node");
  assert.deepEqual(Object.keys(replacement.surfaceOp).sort(), ["endSeq", "op", "startSeq"]);
  assert.deepEqual(replacement.surfaceOp, { op: "replace", startSeq: result.shadowedRange.start, endSeq: result.shadowedRange.end });
  assert.ok(Number.isSafeInteger(replacement.surfaceOp.startSeq) && Number.isSafeInteger(replacement.surfaceOp.endSeq));

  // start -> summary -> end, once each, in that order, on one transaction.
  const startSeq = onlySeq(session, "compaction/start");
  const summarySeq = onlySeq(session, "compaction/summary");
  const endSeq = onlySeq(session, "compaction/end");
  assert.ok(startSeq < summarySeq && summarySeq < endSeq, "markers must be ordered, got " + startSeq + "/" + summarySeq + "/" + endSeq);
  assert.deepEqual([result.startSeq, result.summarySeq, result.endSeq], [startSeq, summarySeq, endSeq]);
  const startEvent = session.eventAt(startSeq);
  const summaryEvent = session.eventAt(summarySeq);
  // The durable field is the CONTRACT name `maxTokens` (dsh-compaction/types), and
  // its meaning is the contract's: "the generation cap the summarize call sent".
  // It used to carry the instruction TARGET under a comment claiming the request
  // carried no cap — false since the ceiling became `max(4096, 2 x target)`, and
  // measured here: 512 written against a request that actually carried 4096.
  // Asserted against the options the transport received, so the record cannot
  // drift away from the request it describes.
  assert.equal(summaryEvent.data.maxTokens, llmCalls[0].maxTokens, "the record states the cap the request actually carried");
  assert.equal(summaryEvent.data.maxTokens, Math.max(4096, 2 * engine.effectiveMaxTokens(result.shadowedTokenCount)), "which is max(4096, 2 x target)");
  assert.equal("targetTokens" in summaryEvent.data, false, "no out-of-contract field is written");
  const endEvent = session.eventAt(endSeq);
  assert.equal(endEvent.data.error, undefined, "a clean manual compaction records no error");
  assert.equal(endEvent.data.turn, null, "an idle manual compaction has no open turn to bracket");

  // The command identity is durable on every record of the transaction: that is
  // what a UI correlates a manual run against, so it has to survive the log.
  for (const event of [startEvent, summaryEvent, endEvent]) {
    assert.equal(event.data.sourceCommandId, "cmd-1", event.type + " must carry sourceCommandId");
    assert.equal(event.data.compactionId, startEvent.data.compactionId, event.type + " must share one compactionId");
  }
  assert.equal(replacement.data.source.sourceCommandId, "cmd-1", "the checkpoint node carries the command id too");
  assert.equal(replacement.data.source.kind, "compact-checkpoint");

  // The surface really shrank, keeps the verbatim tail, and carries the checkpoint.
  assert.ok(session.surface.nodes.length < surfaceBefore.length, "the surface must shrink");
  assert.deepEqual(session.surface.nodes, [surfaceBefore[0], replacement.seq, retainedTail], "head + checkpoint + retained tail, in position");
  assert.deepEqual(findCheckpointSeqs(session), [replacement.seq], "the landed checkpoint is discoverable through the log accessor");

  // Durability checkpoint ran once, and the summary used the real routed route.
  assert.equal(flushes.count, 1, "manual compaction must flush the session exactly once");
  assert.equal(llmCalls.length, 1, "one leaf summarization per manual compaction");
  assert.equal(llmCalls[0].purpose, "compaction");
  assert.equal(llmCalls[0].provider, "probe-provider", "the route comes from the real request/header fold");
  assert.equal(llmCalls[0].model, "probe-model");
  assert.equal(typeof llmCalls[0].maxTokens, "number", "the request carries a generous ceiling, above the target");
  assert.match(
    llmCalls[0].messages[llmCalls[0].messages.length - 1].content[0].text,
    new RegExp("Aim for roughly " + engine.effectiveMaxTokens(result.shadowedTokenCount) + " tokens"),
    "the instruction still names the resolved target for the shadowed span"
  );
  assert.match(llmCalls[0].messages[llmCalls[0].messages.length - 1].content[0].text, /逐字锚点/u, "the instruction is the last message");

  // Both records of the transaction are recoverable by seq on the real shape.
  const fromSummary = recallSession(session, [{ start: summarySeq, end: summarySeq }], { maxRecallTokens: 8000 });
  assert.equal(fromSummary.missing, 0, "the summary record must resolve by seq");
  assert.match(fromSummary.text, /逐字锚点/u);
  assert.match(fromSummary.text, /NEEDLE_1/u);
  const fromCheckpoint = recallSession(session, [{ start: replacement.seq, end: replacement.seq }], { maxRecallTokens: 8000 });
  assert.equal(fromCheckpoint.missing, 0);
  assert.match(fromCheckpoint.text, /手动 \/compact/u, "the checkpoint names the manual path it came from");
  assert.match(fromCheckpoint.text, /LCM checkpoint: 5 nodes/u);
  assert.match(fromCheckpoint.text, /NEEDLE_1 \(seq 3\)/u, "anchors keep their seq pointers");
  assert.match(fromCheckpoint.text, /尾部原文保留/u, "the retained tail is announced, not silently assumed");
});

// ── the two entry points are genuinely different ───────────────────────────

test("manual /compact is a different entry point from automatic pressure", { skip }, async () => {
  const { session, engine, agent, meter } = world(3);
  const signal = new AbortController().signal;

  // Well below the pressure threshold: the automatic path is a no-op and says so
  // by returning null without writing anything.
  assert.ok(meter.measure(session).totalTokens < 100000, "the seeded session stays far below the pressure threshold");
  assert.equal(await engine.compactIfNeeded(agent, "pressure", signal), null);
  assert.equal(session.log.some((event) => event.type === "compaction/start"), false, "the pressure path must not open a transaction");

  // The manual path is NOT gated by the threshold: same session, same meter.
  const result = await engine.compactNow(agent, signal, "cmd-2");
  assert.ok(result !== null, "the manual path compacts below the threshold, which is the whole point of /compact");

  // And the pressure path is still a no-op afterwards: it is a threshold gate,
  // not a "compact when idle" fallback for the manual run.
  assert.equal(await engine.compactIfNeeded(agent, "pressure", signal), null);
  assert.equal(session.log.filter((event) => event.type === "compaction/start").length, 1);
});

// ── the boundary: nothing to compact is not an error ───────────────────────

test("compactNow returns null instead of throwing when there is no compactable range", { skip }, async () => {
  const signal = new AbortController().signal;

  // One node: a system head that is never compacted.
  const single = world(0);
  assert.deepEqual(single.session.surface.nodes, [single.session.log[0].seq], "a system head is the whole surface");
  assert.equal(await single.engine.compactNow(single.agent, signal, "cmd-3"), null, "a one-node surface has no range");
  assert.equal(single.session.log.some((event) => event.type === "compaction/start"), false, "nothing may be opened");
  assert.equal(single.flushes.count, 0);
  assert.equal(single.llmCalls.length, 0, "no range means no model call");

  // Two nodes: the only candidate is the trailing node, which is retained.
  const pair = buildWorld(seedFor(1).slice(0, 4), 200000);
  assert.equal(pair.session.surface.nodes.length, 2, "system head plus one user message");
  assert.equal(await pair.engine.compactNow(pair.agent, signal, "cmd-4"), null, "the trailing node is never compacted");
  assert.equal(pair.session.log.some((event) => event.type === "compaction/start"), false);
  assert.equal(pair.llmCalls.length, 0);
});

// ── the manual path and the shape knob it must keep ────────────────────────

/**
 * Append whole turns to a live session, the way the runtime does between two
 * manual compactions. Nothing is re-seeded: the surface keeps whatever the
 * previous compaction left on it, which is the state the defect lived in.
 * @param session - live real Session to grow.
 * @param fromTurn - first turn number to write.
 * @param turns - how many complete turns to append.
 */
function appendTurns(session, fromTurn, turns) {
  const { createUserMessage, createAssistantMessage } = harnessPackages;
  for (let index = 0; index < turns; index += 1) {
    const turn = fromTurn + index;
    session.append("turn/start", { turn: turn });
    session.append(
      "user/message",
      createUserMessage({ content: [{ type: "text", text: "more " + turn + " NEEDLE_" + turn + " " + QUESTION_FILLER }], source: { kind: "user" } }),
      { surfaceOp: "append" }
    );
    session.append("step/start", { turn: turn, step: 1 });
    session.append(
      "assistant/message",
      {
        message: createAssistantMessage({ content: [{ type: "text", text: "more answer " + turn + " " + ANSWER_FILLER }], source: { kind: "model", provider: "probe-provider", model: "probe-model" } }),
        turn: turn,
        step: 1,
        stream: []
      },
      { surfaceOp: "append" }
    );
    session.append("step/end", { turn: turn, step: 1 });
    session.append("turn/end", { turn: turn });
  }
}

/** Surface checkpoints with their DAG depth, in surface order. */
function surfaceCheckpoints(session) {
  const dag = deriveDag(session);
  return session.surface.nodes
    .filter((seq) => dag.nodeBySeq.has(seq))
    .map((seq) => ({ seq: seq, depth: dag.nodeBySeq.get(seq).depth }));
}

/** Every surface-replacing checkpoint record, in log order. */
function checkpointRecords(session) {
  return session.log.filter(
    (event) => event.type === "user/message" && event.surfaceOp !== undefined && event.surfaceOp !== "append" && event.surfaceOp.op === "replace"
  );
}

test("a second manual /compact no longer absorbs the first checkpoint", { skip }, async () => {
  // The manual path used to call the selector with a retain budget and nothing
  // else, so fanin was 0 and the branch that skips the checkpoints already on the
  // surface never ran: every /compact started its span at the oldest surface node,
  // which is the previous checkpoint. Measured on the real classes before this
  // fix -- 1st /compact seqs 3-15, 2nd /compact seqs 23-23 (the checkpoint itself),
  // surface [head, cp, tail], one checkpoint at depth 2.
  const { session, engine, agent } = world(3);
  const signal = new AbortController().signal;

  const first = await engine.compactNow(agent, signal, "cmd-5");
  assert.ok(first !== null, "the first manual compaction must produce a result");
  const afterFirst = surfaceCheckpoints(session);
  assert.equal(afterFirst.length, 1, "one checkpoint after one manual run");
  assert.deepEqual(afterFirst.map((entry) => entry.depth), [1], "a leaf over raw messages is depth 1");

  // Fresh material arrives exactly as it does between two operator-issued /compact
  // calls: whole turns, appended to the same live session.
  appendTurns(session, 4, 3);

  // Surface POSITION is what "already summarised" means; a checkpoint seq is newer
  // than the messages it shadowed, so seq ordering says nothing here.
  const surfaceBeforeSecond = [...session.surface.nodes];
  const second = await engine.compactNow(agent, signal, "cmd-6");
  assert.ok(second !== null, "the second manual compaction must produce a result");
  assert.equal(
    surfaceBeforeSecond.indexOf(second.shadowedRange.start),
    surfaceBeforeSecond.indexOf(afterFirst[0].seq) + 1,
    "the second span opens immediately AFTER the first checkpoint, not on it"
  );

  // The assertion the defect fails: two independent leaves, not one depth-2 node.
  const afterSecond = surfaceCheckpoints(session);
  assert.equal(afterSecond.length, 2, "the surface must hold two checkpoints, not one re-absorbed summary");
  assert.deepEqual(afterSecond.map((entry) => entry.depth), [1, 1], "both are leaves over raw messages: no summary of the first summary");
  assert.equal(afterSecond[0].seq, afterFirst[0].seq, "the first checkpoint is still there, byte for byte");
  assert.deepEqual(
    checkpointRecords(session).map((event) => event.seq),
    afterSecond.map((entry) => entry.seq),
    "each replacement record is still on the surface"
  );
});

// ── the fresh tail a manual pass must leave alone ──────────────────────────

test("a manual /compact keeps the fresh tail it priced, and never swallows it", { skip }, async () => {
  // lcm-x protects the fresh tail unconditionally: `force` clears only the SOFT
  // TIME clock, while the candidate window stays everything BEFORE
  // `fresh_tail_start`. We passed retain 0 into the manual selector, which made
  // /compact the one path that could swallow the newest context. This test is the
  // defect: the priced tail must still be raw after the command.
  const contextWindow = 40000;
  const reserved = 1024; // the seeded request/header's own maxTokens
  const expectedTailTokens = Math.floor((contextWindow - reserved) * 0.05); // DEFAULT_RETAIN_RATIO
  // headroom must be smaller than the window, or the pressure budget is empty.
  const { session, engine, agent, meter } = buildWorld(seedFor(20), contextWindow, { auto: false, headroomTokens: 2000 });

  const before = meter.measure(session);
  assert.ok(before.totalTokens > expectedTailTokens, "the seed must exceed the tail, or there is nothing to prove");

  const result = await engine.compactNow(agent, new AbortController().signal, "cmd-tail");
  assert.ok(result !== null, "a session over its tail has something to compact");

  const checkpoints = surfaceCheckpoints(session);
  assert.equal(checkpoints.length, 1, "one leaf over the prefix");
  const kept = before.nodes.filter((node) => node.seq > result.shadowedRange.end);
  const keptTokens = kept.reduce((sum, node) => sum + node.tokens, 0);
  assert.ok(
    keptTokens >= expectedTailTokens,
    "the retained tail must cover the priced budget: kept " + keptTokens + " < " + expectedTailTokens
  );
  assert.deepEqual(
    session.surface.nodes.slice(-kept.length),
    kept.map((node) => node.seq),
    "every kept node is still raw on the surface, in order"
  );
  assert.ok(
    result.shadowedRange.end < kept[0].seq,
    "the checkpoint must end before the first kept node"
  );
});

test("one /compact finishes the work it planned, instead of stopping at a fixed clock", { skip }, async () => {
  // The measured defect: a 641k-token session at 22-108 s per leaf compacted only
  // 44 559 tokens per command, because the pass was cut by a fixed 120 s clock. The
  // budget is now the planned work priced at the measured leaf wall, so a single
  // command consumes the whole backlog it selected.
  // Size the leaves from this seed's own pricing rather than a guessed constant, so
  // the assertion "several leaves" cannot drift with the filler text.
  const probe = buildWorld(seedFor(12), 200000, { auto: false, retainTokens: 1 });
  const total = probe.meter.measure(probe.session).totalTokens;
  const config = {
    auto: false,
    retainTokens: 1,
    leafSpanTokens: Math.max(1, Math.floor(total / 6)),
    fullSweepMaxSeconds: 1, // the floor: too small for the work on purpose
    leafEstimateFloorSeconds: 1,
    fullSweepReserveSeconds: 0
  };
  const { session, engine, agent, llmCalls } = buildWorld(seedFor(12), 200000, config, 500);

  const first = await engine.compactNow(agent, new AbortController().signal, "cmd-plan");
  assert.ok(first !== null, "the pass must compact");
  assert.ok(llmCalls.length > 1, "the work needs several leaves, or this proves nothing: calls=" + llmCalls.length + " total=" + total + " span=" + config.leafSpanTokens);

  const second = await engine.compactNow(agent, new AbortController().signal, "cmd-plan-2");
  assert.equal(second, null, "one command consumed the whole backlog; a second has nothing left");
  assert.equal(
    session.log.filter((event) => event.type === "compaction/end").length,
    llmCalls.length,
    "every leaf committed exactly one transaction"
  );
});

test("slow batches finish admitted work and reprice the remaining backlog", { skip }, async () => {
  const w = buildWorld(seedFor(40), 200000, { auto: false, retainTokens: 1,
    leafSpanTokens: 1000, fullSweepMaxSeconds: 1, leafEstimateFloorSeconds: 1,
    fullSweepReserveSeconds: 0 });
  const realNow = Date.now;
  let now = realNow();
  let calls = 0;
  const ahead = w.engine.summarizeLeafAhead.bind(w.engine);
  w.engine.summarizeLeafAhead = async (...args) => {
    const result = await ahead(...args);
    now += ++calls <= 4 ? 60000 : 1000;
    return result;
  };
  Date.now = () => now;
  try {
    assert.ok(await w.engine.compactNow(w.agent, undefined, "cmd-slow"));
    assert.ok(calls > 4, "the pass must continue after its initially underpriced batch");
    assert.equal(await w.engine.compactNow(w.agent, undefined, "cmd-after-slow"), null);
    assert.equal(w.session.log.filter(e => e.type === "compaction/start").length,
      w.session.log.filter(e => e.type === "compaction/end").length);
  } finally { Date.now = realNow; }
});

test("a repeat /compact with nothing new returns null instead of re-summarising", { skip }, async () => {
  // The same defect had a second face. With fanin 0 the whole compactable prefix
  // after the manual run is the checkpoint itself, so a repeat /compact either
  // re-summarised its own summary (when the model happened to write something
  // smaller) or failed the shrink guarantee and threw
  // ManualCompactionError("summary") -- both are the operator asking for nothing
  // and the engine spending a model call on it. It is a clean null now.
  const { session, engine, agent, llmCalls, flushes } = world(3);
  const signal = new AbortController().signal;

  const first = await engine.compactNow(agent, signal, "cmd-7");
  assert.ok(first !== null);
  const surfaceAfterFirst = [...session.surface.nodes];
  const callsAfterFirst = llmCalls.length;

  assert.equal(await engine.compactNow(agent, signal, "cmd-8"), null, "nothing new to compact is not an error");
  assert.deepEqual(session.surface.nodes, surfaceAfterFirst, "the surface is untouched, checkpoint included");
  assert.equal(llmCalls.length, callsAfterFirst, "no model call is spent on a repeated /compact");
  assert.equal(flushes.count, 1, "and no second durability checkpoint");
  assert.deepEqual(surfaceCheckpoints(session).map((entry) => entry.depth), [1], "the checkpoint is not summarised again");
});

// ── the progress line's cumulative reclaim, priced like the surface ─────────

test("the progress line reports the tokens the surface actually lost, on every commit", { skip }, async () => {
  // The line used to subtract the summary BODY (`compiled.stats.tokens`) and
  // nothing else, so it never paid for the checkpoint header, the intro line, the
  // retention footer or the progress line itself. Measured over fifteen leaves of a
  // real /compact: 11 725 reported against 11 409 actually reclaimed - 2.8% high,
  // and the gap grew with every leaf because each one under-priced itself.
  //
  // The invariant is exact, not approximate: the token meter folds a replacement
  // as `estimateMessage(replacement) - shadowedTokenCount`, so
  // "pass start total - this commit's total" IS the reclaim, and the reported
  // cumulative figure has to equal it. A body-priced line fails this on the first
  // leaf that has a header.
  const { session, meter, engine, agent } = buildWorld(seedFor(40), 200000, {
    auto: false,
    retainTokens: 1,
    leafSpanTokens: 400
  });
  const baseline = meter.measure(session).totalTokens;

  await engine.compactNow(agent, new AbortController().signal, "cmd-progress");

  // Read the run back from the LOG, not from a wrapper: the manual pass commits
  // through two shapes (a batch's `compactRegion` and the single-leaf
  // `compactSurfaceRegion`), and a per-commit reclaim is derivable from the durable
  // record alone - the shadow price the meter folds is on the summary event, and the
  // framed price is `estimateMessage` of the replacement that immediately follows it.
  const steps = [];
  let cumulative = 0;
  for (const event of session.log) {
    if (event.type !== "compaction/summary") continue;
    const replacement = session.log.find((candidate) => candidate.seq === event.seq + 1);
    const framed = meter.estimateMessage(session.deriveEventMessage(replacement));
    cumulative += event.data.shadowedTokenCount - framed;
    const text = (event.data.summary ?? []).map((block) => block.text ?? "").join("");
    const match = /累计回收 ~(\d+) tokens/u.exec(text);
    assert.ok(match !== null, "every commit carries the progress line");
    steps.push({ reported: Number(match[1]), cumulative });
  }
  assert.ok(steps.length >= 4, "this fixture must commit several leaves, got " + steps.length);

  for (const [index, step] of steps.entries()) {
    assert.ok(
      Math.abs(step.reported - step.cumulative) <= 2,
      "commit " + (index + 1) + " reported ~" + step.reported + " but the surface lost " + step.cumulative
    );
  }
  // "累计" has to mean cumulative: within one batch the later leaves keep adding the
  // earlier ones, which is only true while the figure is priced against the pass
  // baseline rather than the leaf itself.
  const reported = steps.map((step) => step.reported);
  assert.deepEqual([...reported].sort((a, b) => a - b), reported, "the cumulative figure never goes backwards: " + reported.join(", "));
  assert.ok(reported[reported.length - 1] > reported[0], "and it grows with the leaves committed");
  const finalTotal = meter.measure(session).totalTokens;
  assert.ok(
    Math.abs(reported[reported.length - 1] - (baseline - finalTotal)) <= 2,
    "the last line matches the surface: reported " + reported[reported.length - 1] + " vs " + (baseline - finalTotal)
  );
});
