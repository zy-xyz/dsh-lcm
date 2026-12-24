// Deterministic tool-result replay. Run from the repository root.
import assert from "node:assert/strict";
import { ingress } from "../src/ingress.js";
import { feedbackFor } from "../src/penro-feedback.js";
import { recallSession } from "../src/recall.js";

function replay(size, name, prefixTokens) {
  const text = "0123456789abcdef".repeat(size / 16);
  const message = { id: "r", role: "tool", toolCallId: "c", source: { kind: "tool", callId: "c" },
    content: [{ type: "text", text }] };
  const events = [
    { seq: 0, type: "tool/call", data: { name, callId: "c" } },
    { seq: 1, type: "tool/result", data: { message }, sourceEventSeqs: [0] }
  ];
  const session = {
    events, surface: { nodes: [1] }, eventAt: seq => events[seq], deriveEventMessage: e => e.data.message,
    append(inputs) {
      return inputs.map(([type, data, opts]) => {
        const event = { seq: events.length, type, data, ...opts };
        events.push(event);
        if (opts?.surfaceOp?.op === "replace") {
          assert.deepEqual([opts.surfaceOp.startSeq, opts.surfaceOp.endSeq], [1, 1]);
          this.surface.nodes = [event.seq];
        }
        return event;
      });
    }
  };
  const estimateMessage = m => 12 + Math.ceil(m.content[0].text.length / 4);
  const meter = { estimateMessage, measure: () => ({ totalTokens: prefixTokens + estimateMessage(message) }) };
  const feedback = feedbackFor(session);
  feedback.beginStep(1, 1);
  const changed = ingress(session, meter, feedback);
  const visible = events[session.surface.nodes[0]].data.message.content[0].text;
  if (name === "read") assert.equal(changed, 0);
  if (changed) assert.match(visible, /seq 1/);
  else assert.equal(visible, text);
  const back = recallSession(session, [{start: 1, end: 1}], {maxRecallTokens: 100000});
  const recovered = !back.truncated && back.entries[0].text === `[seq 1: tool]\n${text}`;
  assert.ok(recovered);
  return {name, prefixTokens, size, changed, visible: visible.length, recovered};
}

const rows = [];
for (const name of ["bash", "read"]) {
  for (const prefix of [4096, 65536, 262144]) {
    for (const size of [512, 2048, 8192, 32768, 65536, 131072]) rows.push(replay(size, name, prefix));
  }
}
assert.ok(rows.some(r => r.changed));
console.log(JSON.stringify(rows, null, 2));
