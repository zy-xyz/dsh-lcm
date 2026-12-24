import test from "node:test";
import assert from "node:assert/strict";
import { localCut } from "../src/local-cut.js";

const LARGE_TEXT = "START-OF-OUTPUT\n"
  + ("line " + "x".repeat(60) + "\n").repeat(160)
  + "Error: boom\n"
  + ("line " + "y".repeat(60) + "\n").repeat(160)
  + "END-OF-OUTPUT";

function estimateMessage(message) {
  let chars = 0;
  for (const block of message?.content ?? []) if (block?.type === "text") chars += block.text.length;
  return 12 + Math.ceil(chars / 4);
}

function userEvent(text = "hello") {
  return {
    type: "user/message",
    data: { turn: 1, step: 1, message: { id: "user-1", role: "user", content: [{ type: "text", text }] } },
    surfaceOp: "append",
    sourceEventSeqs: [2],
  };
}

function assistantEvent(turn = 1, step = 1) {
  return {
    type: "assistant/message",
    data: { turn, step, message: { id: "assistant-" + step, role: "assistant", content: [] } },
    surfaceOp: "append",
  };
}

function toolCallEvent({ callId = "old-call", name = "bash", turn = 1, step = 2 } = {}) {
  return { type: "tool/call", data: { turn, step, callId, name, arguments: "{}" } };
}

function toolResultEvent({ callId = "old-call", text = LARGE_TEXT, blocks, isError = false, turn = 1, step = 2 } = {}) {
  return {
    type: "tool/result",
    data: {
      turn,
      step,
      message: {
        id: "result-" + callId,
        role: "tool",
        toolCallId: callId,
        source: { kind: "tool", callId },
        content: blocks ?? [{ type: "text", text }],
        ...(isError ? { isError: true } : {}),
      },
      ...(isError ? { error: { message: "failed" } } : {}),
    },
    surfaceOp: "append",
    sourceEventSeqs: [2],
  };
}

function makeSession({ events, surface }) {
  const log = events.map((event, seq) => ({ ...event, seq }));
  return {
    log,
    surface: { nodes: [...surface] },
    writes: [],
    eventAt(seq) { return log[seq]; },
    deriveEventMessage(event) { return event?.data?.message ?? null; },
    append() {
      this.writes.push("append");
      throw new Error("localCut must not write the session");
    },
  };
}

function makeMeter(session, { latest = 50000, tokens = {} } = {}) {
  const meter = {
    measureCalls: 0,
    measure(target) {
      assert.equal(target, session);
      meter.measureCalls++;
      const nodes = session.surface.nodes.map((seq) => {
        const value = tokens[seq] ?? estimateMessage(session.eventAt(seq)?.data?.message);
        return { seq, tokens: value, heuristicTokens: value };
      });
      return { totalTokens: latest, surfaceTokens: nodes.reduce((sum, node) => sum + node.tokens, 0), nodes };
    },
    estimateMessage(message) {
      return estimateMessage(message);
    },
  };
  return meter;
}

function makeFeedback({ tau_steps = 10, offload_q = 0.1 } = {}) {
  return {
    trace: [],
    snapshotCalls: 0,
    snapshot() {
      this.snapshotCalls++;
      this.trace.push("snapshot");
      return { tau_steps, offload_q };
    },
    offload() { this.trace.push("offload"); throw new Error("localCut must not write feedback"); },
    reread() { this.trace.push("reread"); throw new Error("localCut must not write feedback"); },
  };
}

function oldContext({ old = {}, recentStep = 5, recent = true, surfaceOverride, ...meterOptions } = {}) {
  const events = [
    userEvent(),
    assistantEvent(1, 1),
    toolCallEvent({ callId: "old-call", turn: 1, step: 2 }),
    toolResultEvent({ callId: "old-call", turn: 1, step: 2, ...old }),
    assistantEvent(1, recentStep - 1),
  ];
  const surface = [0, 1, 3, 4];
  if (recent) {
    events.push(toolCallEvent({ callId: "new-call", turn: 1, step: recentStep }));
    events.push(toolResultEvent({ callId: "new-call", turn: 1, step: recentStep, text: "ok done" }));
    surface.push(6);
  }
  const session = makeSession({ events, surface: surfaceOverride ?? surface });
  return { session, meter: makeMeter(session, meterOptions), feedback: makeFeedback() };
}

test("returns null when there is no eligible old tool result", () => {
  const session = makeSession({ events: [userEvent(), assistantEvent()], surface: [0, 1] });
  const meter = makeMeter(session);
  const feedback = makeFeedback();
  assert.equal(localCut(session, meter, feedback), null);
  assert.equal(meter.measureCalls, 1);
  assert.equal(feedback.snapshotCalls, 1);
});

test("cuts an old large plain-text result with key points and a seq readback hint", () => {
  const { session, meter, feedback } = oldContext();
  const result = localCut(session, meter, feedback);
  assert.equal(result instanceof Promise, false);
  assert.ok(result !== null);
  assert.equal(result.seq, 3);
  assert.equal(typeof result.text, "string");
  assert.ok(result.text.length < LARGE_TEXT.length);
  assert.ok(result.text.includes("Key points:"));
  assert.ok(result.text.includes("START-OF-OUTPUT"));
  assert.ok(result.text.includes("Error: boom"));
  assert.ok(result.text.includes("END-OF-OUTPUT"));
  assert.ok(result.text.includes("seq 3"));
  assert.ok(result.text.includes("\"type\":\"result\",\"id\":\"3\""));
  assert.deepEqual(session.writes, []);
  assert.deepEqual(feedback.trace, ["snapshot"]);
  assert.equal(meter.measureCalls, 1);
});

test("skips recent work inside the protected step window", () => {
  const { session, meter, feedback } = oldContext({ old: { step: 2 }, recentStep: 3 });
  assert.equal(localCut(session, meter, feedback), null);
});

test("skips error results", () => {
  const { session, meter, feedback } = oldContext({ old: { isError: true } });
  assert.equal(localCut(session, meter, feedback), null);
});

test("skips non-plain-text or mixed-content results", () => {
  const imageOnly = oldContext({ old: { blocks: [{ type: "image", url: "x" }] } });
  assert.equal(localCut(imageOnly.session, imageOnly.meter, imageOnly.feedback), null);
  const mixed = oldContext({ old: { blocks: [{ type: "text", text: LARGE_TEXT }, { type: "image", url: "x" }] } });
  assert.equal(localCut(mixed.session, mixed.meter, mixed.feedback), null);
});

test("skips results without a paired earlier tool call", () => {
  const { session, meter, feedback } = oldContext({ old: { callId: "missing-call" } });
  delete session.log[3].sourceEventSeqs;
  assert.equal(localCut(session, meter, feedback), null);
});

test("skips already replaced and already pruned results", () => {
  const replaced = oldContext();
  replaced.session.log[3].surfaceOp = { op: "replace", startSeq: 3, endSeq: 3 };
  assert.equal(localCut(replaced.session, replaced.meter, replaced.feedback), null);
  const pruned = oldContext({ old: { text: "START\n[... tool result middle pruned ...]\nEND" } });
  assert.equal(localCut(pruned.session, pruned.meter, pruned.feedback), null);
});

test("returns null when expected reread cost outweighs future savings", () => {
  const { session, meter, feedback } = oldContext();
  feedback.snapshot = () => ({ tau_steps: 10, offload_q: 0.5 });
  assert.equal(localCut(session, meter, feedback), null);
});

test("returns null when suffix rebuild cost outweighs future savings", () => {
  const { session, meter, feedback } = oldContext({ tokens: { 4: 20000 } });
  assert.equal(localCut(session, meter, feedback), null);
});
