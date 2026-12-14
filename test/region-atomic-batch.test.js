import assert from "node:assert/strict";
import test from "node:test";
import { commitBatchSurface, compileRegionLeaf } from "../src/region.js";
import { preparedLeafKey } from "../src/prep.js";

let H;
try {
  const { SessionFixture: Session } = await import("./rc1-session-fixture.js");
  const { createUserMessage, createAssistantMessage, createSystemMessage } = await import("@deepseek-ai/dsh-llm");
  H = { Session, createUserMessage, createAssistantMessage, createSystemMessage };
} catch { H = null; }
const skip = H === null;

function world() {
  const { Session, createUserMessage, createAssistantMessage, createSystemMessage } = H;
  const events = [];
  const push = (type, data, surfaceOp) => events.push({ type, seq: events.length, time: 1790000000000 + events.length, data, ...(surfaceOp === undefined ? {} : { surfaceOp }) });
  push("system/message", { message: createSystemMessage("system") }, "append");
  push("turn/start", { turn: 1 });
  for (let i = 0; i < 4; i += 1) {
    push("user/message", createUserMessage({ content: [{ type: "text", text: `question-${i} ${"x".repeat(200)}` }], source: { kind: "user" } }), "append");
    push("assistant/message", { turn: 1, step: i + 1, stream: [], message: createAssistantMessage({ content: [{ type: "text", text: `answer-${i} ${"y".repeat(200)}` }], source: { kind: "model", provider: "p", model: "m" } }) }, "append");
  }
  const session = Session.create("atomic-batch", events);
  const deps = {
    meter: { measure: (s) => ({ nodes: s.surface.nodes.map((seq) => ({ seq, tokens: 100, heuristicTokens: 100 })), totalTokens: s.surface.nodes.length * 100 }), estimateMessage: () => 10 },
    compile: async (prepared) => ({ entries: [{ seq: prepared.start, text: "short checkpoint", kind: "checkpoint" }], stats: { tokens: 8 }, provider: "p", model: "m", maxTokens: 4096 })
  };
  const makeBody = (start, end) => compileRegionLeaf(deps, session, start, end, { session });
  const identity = { routeKey: "p/m", route: { provider: "p", model: "m" }, stamp: "stamp-1" };
  const makeBatch = async (plan) => {
    const bodies = await Promise.all(plan.map((range) => makeBody(range.start, range.end)));
    for (const body of bodies) {
      body.identity = identity;
      body.preparedLeafKey = preparedLeafKey(body.prepared, identity.route);
    }
    return { plan, bodies, identity };
  };
  const nodes = session.surface.nodes;
  return { session, deps, nodes, makeBody, makeBatch };
}

test("batch commit publishes ordered leaf transactions and performs exactly one flush", { skip }, async () => {
  const w = world();
  const plan = [{ start: w.nodes[1], end: w.nodes[2] }, { start: w.nodes[3], end: w.nodes[4] }];
  const batch = await w.makeBatch(plan);
  const { bodies } = batch;
  bodies[0].progress = () => "batch progress line";
  let flushes = 0;
  const before = [...w.session.surface.nodes];
  const results = await commitBatchSurface(w.deps, w.session, { session: w.session }, batch, { owner: "current-turn", flush: async () => { flushes += 1; } });
  assert.equal(results.length, 2);
  assert.equal(flushes, 1);
  const log = w.session.snapshotEvents();
  const starts = log.filter((event) => event.type === "compaction/start");
  const summaries = log.filter((event) => event.type === "compaction/summary");
  const replacements = log.filter((event) => event.surfaceOp?.op === "replace");
  const ends = log.filter((event) => event.type === "compaction/end");
  assert.deepEqual([starts.length, summaries.length, replacements.length, ends.length], [2, 2, 2, 2]);
  assert.equal(summaries[0].seq + 1, replacements[0].seq);
  assert.match(summaries[0].data.summary[0].text, /batch progress line/);
  assert.equal(summaries[1].seq + 1, replacements[1].seq);
  assert.deepEqual(w.session.surface.nodes, [before[0], replacements[0].seq, replacements[1].seq, ...before.slice(5)]);
  assert.deepEqual(replacements.map((event) => event.sourceEventSeqs.slice(2)), plan.map((range) => [range.start, range.end]));
});

test("any preflight failure leaves the entire surface and event log untouched", { skip }, async () => {
  const w = world();
  const plan = [{ start: w.nodes[1], end: w.nodes[2] }, { start: w.nodes[3], end: w.nodes[4] }];
  const batch = await w.makeBatch(plan);
  const { bodies } = batch;
  bodies[1].compiled.entries[0].text = "x".repeat(5000);
  w.deps.meter.estimateMessage = (message) => message.content[0].text.length;
  const beforeEvents = w.session.snapshotEvents();
  const beforeSurface = w.session.surface.nodes;
  await assert.rejects(commitBatchSurface(w.deps, w.session, { session: w.session }, batch, { owner: "current-turn" }), /not smaller/);
  assert.equal(w.session.snapshotEvents().length, beforeEvents.length);
  assert.deepEqual(w.session.surface.nodes, beforeSurface);
});

test("released Session.append rejects a bad later candidate without publishing an earlier one", { skip }, () => {
  const w = world();
  const beforeEvents = w.session.snapshotEvents();
  const beforeSurface = [...w.session.surface.nodes];
  const { createUserMessage } = H;
  assert.throws(() => w.session.append([
    ["user/message", createUserMessage({ content: [{ type: "text", text: "candidate one" }], source: { kind: "user" } })],
    ["user/message", createUserMessage({ content: [{ type: "text", text: "candidate two" }], source: { kind: "user" } }), { surfaceOp: { op: "replace", startSeq: 1, endSeq: 0 } }]
  ]));
  assert.equal(w.session.snapshotEvents().length, beforeEvents.length);
  assert.deepEqual(w.session.surface.nodes, beforeSurface);
});

test("a rejected flush reports persistence failure after a whole in-memory batch", { skip }, async () => {
  const w = world();
  const plan = [{ start: w.nodes[1], end: w.nodes[2] }, { start: w.nodes[3], end: w.nodes[4] }];
  const batch = await w.makeBatch(plan);
  let flushes = 0;
  await assert.rejects(commitBatchSurface(w.deps, w.session, { session: w.session }, batch, { owner: "current-turn", flush: async () => { flushes += 1; throw new Error("disk down"); } }), (error) => error.code === "persistence");
  assert.equal(flushes, 1);
  assert.equal(w.session.snapshotEvents().filter((event) => event.type === "compaction/start").length, 2);
  assert.equal(w.session.snapshotEvents().filter((event) => event.type === "compaction/end").length, 2);
});


test("corrupt journal refuses an atomic batch without consuming prepared bodies", { skip }, async () => {
 const w=world();
 const plan=[{start:w.nodes[1],end:w.nodes[2]},{start:w.nodes[3],end:w.nodes[4]}];
 const batch=await w.makeBatch(plan);
 w.session.append("compaction/end",{compactionId:"orphan",turn:1});
 const beforeEvents=w.session.snapshotEvents();
 const beforeSurface=[...w.session.surface.nodes];
 const beforeCompiled=batch.bodies.map(body=>JSON.stringify(body.compiled));
 let flushes=0;
 await assert.rejects(commitBatchSurface(w.deps,w.session,{session:w.session},batch,{owner:"current-turn",flush:async()=>{flushes+=1;}}),/journal verification failed/u);
 assert.deepEqual(w.session.snapshotEvents(),beforeEvents);
 assert.deepEqual(w.session.surface.nodes,beforeSurface);
 assert.deepEqual(batch.bodies.map(body=>JSON.stringify(body.compiled)),beforeCompiled);
 assert.equal(flushes,0);
});
