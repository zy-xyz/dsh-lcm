import test from "node:test";
import assert from "node:assert/strict";
import { ingress, applyPreview } from "../src/ingress.js";

const LARGE = "START-OF-OUTPUT\n" + "line " + "x".repeat(60) + "\n"
  + ("line " + "x".repeat(60) + "\n").repeat(128) + "END-OF-OUTPUT";

function estimateMessage(message) {
  let chars = 0;
  for (const block of message.content ?? []) if (block.type === "text") chars += block.text.length;
  return 12 + Math.ceil(chars / 4);
}

function makeSession({ events, surface }) {
  const log = events.map((event, seq) => ({ ...event, seq }));
  const session = {
    log,
    surface: { nodes: [...surface] },
    appends: [],
    trace: [],
    eventAt(seq) { return log[seq]; },
    deriveEventMessage(event) { return event?.data?.message ?? null; },
    append(inputs) {
      session.trace.push("append");
      session.appends.push(inputs);
      const committed = [];
      for (const [type, data, options] of inputs) {
        const seq = log.length;
        const event = { seq, type, data };
        if (options?.surfaceOp !== undefined) event.surfaceOp = options.surfaceOp;
        if (options?.sourceEventSeqs !== undefined) event.sourceEventSeqs = options.sourceEventSeqs;
        log.push(event);
        if (options?.surfaceOp === "append") {
          session.surface.nodes.push(seq);
        } else if (typeof options?.surfaceOp === "object" && options.surfaceOp.op === "replace") {
          const start = session.surface.nodes.indexOf(options.surfaceOp.startSeq);
          const end = session.surface.nodes.indexOf(options.surfaceOp.endSeq);
          assert.ok(start >= 0 && end >= start);
          session.surface.nodes.splice(start, end - start + 1, seq);
        }
        committed.push(event);
      }
      return committed;
    },
  };
  return session;
}

function makeMeter(session, latest = 5000) {
  const meter = {
    measureCalls: 0,
    measure(target) {
      assert.equal(target, session);
      meter.measureCalls++;
      return { totalTokens: latest };
    },
    estimateMessage,
  };
  return meter;
}

function makeFeedback({ tau_steps = 10, offload_q = 0.1 } = {}) {
  return {
    trace: null,
    calls: [],
    snapshot() { return { tau_steps, offload_q }; },
    offload(seq, kind) {
      this.calls.push({ seq, kind });
      if (this.trace) this.trace.push("offload");
      return true;
    },
  };
}

function toolResultEvent({ callId = "call-1", blocks, isError = false } = {}) {
  return {
    type: "tool/result",
    data: {
      turn: 1,
      step: 1,
      message: {
        id: "result-" + callId,
        role: "tool",
        toolCallId: callId,
        source: { kind: "tool", callId },
        content: blocks ?? [{ type: "text", text: LARGE }],
        ...(isError ? { isError: true } : {}),
      },
      ...(isError ? { error: { message: "failed", info: { name: "Error" } } } : {}),
    },
    surfaceOp: "append",
    sourceEventSeqs: [1],
  };
}

function assistantEvent() {
  return {
    type: "assistant/message",
    data: {
      turn: 1,
      step: 1,
      message: { id: "assistant-1", role: "assistant", source: { kind: "model", provider: "p", model: "m" }, content: [] },
      stream: [],
    },
    surfaceOp: "append",
  };
}

function toolContext({ name = "bash", ...result } = {}) {
  const events = [
    assistantEvent(),
    { type: "tool/call", data: { turn: 1, step: 1, callId: "call-1", name, arguments: "{}" } },
    toolResultEvent(result),
  ];
  return makeSession({ events, surface: [0, 2] });
}

test("ingress offloads a large successful plain-text trailing result", () => {
  const session = toolContext({ name: "bash" });
  const feedback = makeFeedback();
  feedback.trace = session.trace;
  const meter = makeMeter(session, 5000);
  const originalMessage = session.log[2].data.message;

  assert.equal(ingress(session, meter, feedback), 1);
  assert.equal(meter.measureCalls, 1);
  assert.equal(session.appends.length, 1);
  assert.equal(session.appends[0].length, 2);

  const [prune, replacement] = session.appends[0];
  assert.deepEqual(prune, ["compaction/prune", {
    shadowedRange: { start: 2, end: 2 },
    shadowedSeqs: [2],
    shadowedTokenCount: estimateMessage(originalMessage),
  }]);
  assert.equal(replacement[0], "tool/result");
  assert.deepEqual(replacement[2], {
    surfaceOp: { op: "replace", startSeq: 2, endSeq: 2 },
    sourceEventSeqs: [2],
  });
  assert.equal(replacement[1].turn, 1);
  assert.equal(replacement[1].step, 1);
  assert.equal(replacement[1].message.id, originalMessage.id);
  assert.equal(replacement[1].message.role, "tool");
  assert.equal(replacement[1].message.toolCallId, "call-1");
  assert.deepEqual(replacement[1].message.source, { kind: "tool", callId: "call-1" });
  assert.equal(Object.isFrozen(replacement[1].message), true);
  assert.equal(Object.isFrozen(replacement[1].message.content), true);

  const preview = replacement[1].message.content[0].text;
  assert.equal(replacement[1].message.content.length, 1);
  assert.match(preview, /seq 2/);
  assert.match(preview, /lcm_expand/);
  assert.match(preview, /\{"type":"result","id":"2"\}/);
  assert.ok(preview.includes("START-OF-OUTPUT"));
  assert.ok(preview.includes("END-OF-OUTPUT"));
  assert.ok(preview.length < LARGE.length);

  assert.deepEqual(feedback.calls, [{ seq: 2, kind: "ingress" }]);
  assert.equal(session.trace.join(","), "append,offload");
  assert.equal(session.log[2].data.message.content[0].text, LARGE);
  assert.equal(session.surface.nodes.at(-1), session.log.length - 1);
});

test("ingress skips read and recall result tools", () => {
  for (const name of ["read", "recall", "lcm_expand", "lcm_search", "search", "lcm_timeline", "lcm_compact"]) {
    const session = toolContext({ name });
    const feedback = makeFeedback();
    const meter = makeMeter(session, 5000);
    assert.equal(ingress(session, meter, feedback), 0, name);
    assert.equal(session.appends.length, 0, name);
    assert.equal(feedback.calls.length, 0, name);
    assert.equal(meter.measureCalls, 0, name);
  }
});

test("ingress skips failed and non-text results", () => {
  const failed = toolContext({ isError: true });
  assert.equal(ingress(failed, makeMeter(failed), makeFeedback()), 0);
  assert.equal(failed.appends.length, 0);

  const image = toolContext({
    blocks: [{ type: "text", text: LARGE }, { type: "image", mediaType: "image/png", data: "AAAA" }],
  });
  assert.equal(ingress(image, makeMeter(image), makeFeedback()), 0);
  assert.equal(image.appends.length, 0);
});

test("ingress skips already replaced trailing results", () => {
  const session = toolContext();
  const meter = makeMeter(session, 5000);
  assert.equal(ingress(session, meter, makeFeedback()), 1);
  assert.equal(ingress(session, meter, makeFeedback()), 0);
  assert.equal(session.appends.length, 1);
});

test("ingress ignores older tool results followed by another surface message", () => {
  const events = [
    assistantEvent(),
    { type: "tool/call", data: { turn: 1, step: 1, callId: "call-1", name: "bash", arguments: "{}" } },
    toolResultEvent(),
    { type: "assistant/message", data: { turn: 1, step: 2, message: { id: "assistant-2", role: "assistant", source: { kind: "model", provider: "p", model: "m" }, content: [] }, stream: [] }, surfaceOp: "append" },
  ];
  const session = makeSession({ events, surface: [0, 2, 3] });
  const meter = makeMeter(session, 5000);
  assert.equal(ingress(session, meter, makeFeedback()), 0);
  assert.equal(meter.measureCalls, 0);
  assert.equal(session.appends.length, 0);
});

test("ingress skips small results and honors the feedback decision prior", () => {
  const small = toolContext({ blocks: [{ type: "text", text: "short output" }] });
  assert.equal(ingress(small, makeMeter(small), makeFeedback()), 0);
  assert.equal(small.appends.length, 0);

  const allowed = toolContext();
  assert.equal(ingress(allowed, makeMeter(allowed, 0), makeFeedback({ offload_q: 0.1 })), 1);
  const declined = toolContext();
  assert.equal(ingress(declined, makeMeter(declined, 0), makeFeedback({ offload_q: 0.85 })), 0);
  assert.equal(declined.appends.length, 0);
});

test("ingress offloads multiple trailing results with one batch append each", () => {
  const events = [
    assistantEvent(),
    { type: "tool/call", data: { turn: 1, step: 1, callId: "call-1", name: "bash", arguments: "{}" } },
    { type: "tool/call", data: { turn: 1, step: 1, callId: "call-2", name: "run_code", arguments: "{}" } },
    { ...toolResultEvent({ callId: "call-1" }), sourceEventSeqs: [1] },
    { ...toolResultEvent({ callId: "call-2" }), sourceEventSeqs: [2] },
  ];
  const session = makeSession({ events, surface: [0, 3, 4] });
  const feedback = makeFeedback();
  feedback.trace = session.trace;
  const meter = makeMeter(session, 5000);

  assert.equal(ingress(session, meter, feedback), 2);
  assert.equal(meter.measureCalls, 1);
  assert.equal(session.appends.length, 2);
  assert.ok(session.appends.every((batch) => batch.length === 2 && batch[0][0] === "compaction/prune" && batch[1][0] === "tool/result"));
  assert.deepEqual(feedback.calls, [{ seq: 3, kind: "ingress" }, { seq: 4, kind: "ingress" }]);
  assert.equal(session.trace.join(","), "append,offload,append,offload");
  assert.equal(session.surface.nodes.length, 3);
  for (const seq of session.surface.nodes.slice(1)) {
    assert.equal(session.eventAt(seq).surfaceOp.op, "replace");
  }
});

test("applyPreview writes the prune and replace batch and records cut feedback", () => {
  const session = toolContext({ name: "bash" });
  const feedback = makeFeedback();
  feedback.trace = session.trace;
  const meter = makeMeter(session);

  assert.equal(applyPreview(session, meter, feedback, 2, "preview body", "cut"), true);
  assert.equal(session.appends.length, 1);
  const [prune, replacement] = session.appends[0];
  assert.equal(prune[0], "compaction/prune");
  assert.deepEqual(prune[1].shadowedRange, { start: 2, end: 2 });
  assert.deepEqual(prune[1].shadowedSeqs, [2]);
  assert.equal(replacement[0], "tool/result");
  assert.deepEqual(replacement[1].message.content, [{ type: "text", text: "preview body" }]);
  assert.equal(Object.isFrozen(replacement[1].message), true);
  assert.deepEqual(feedback.calls, [{ seq: 2, kind: "cut" }]);
  assert.equal(session.trace.join(","), "append,offload");
  assert.equal(session.log[2].data.message.content[0].text, LARGE);
});

test("applyPreview rejects non-applicable and already replaced targets", () => {
  const session = toolContext();
  const meter = makeMeter(session);
  const feedback = makeFeedback();

  assert.equal(applyPreview(session, meter, feedback, 1, "preview", "cut"), false);
  assert.equal(applyPreview(session, meter, feedback, 99, "preview", "cut"), false);
  assert.equal(applyPreview(session, meter, feedback, 2, "preview", "ingress"), true);
  assert.equal(applyPreview(session, meter, feedback, 2, "again", "ingress"), false);
  assert.equal(applyPreview(session, meter, feedback, session.surface.nodes.at(-1), "again", "ingress"), false);
  assert.equal(session.appends.length, 1);
  assert.deepEqual(feedback.calls, [{ seq: 2, kind: "ingress" }]);
});

test("applyPreview propagates append failures without recording feedback", () => {
  const session = toolContext();
  const meter = makeMeter(session);
  const feedback = makeFeedback();
  session.append = () => { throw new Error("append failed"); };
  assert.throws(
    () => applyPreview(session, meter, feedback, 2, "preview", "ingress"),
    /append failed/,
  );
  assert.equal(feedback.calls.length, 0);
});
