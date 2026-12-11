import assert from "node:assert/strict";
import test from "node:test";
import LcmCompactionEngine from "../src/index.js";

function setup(atomicBatch) {
  const id = "cancel-ready-guard";
  const job = { epoch: 0, terminal: false, abort: new AbortController(), atomicBatch };
  const engine = Object.create(LcmCompactionEngine.prototype);
  engine.backgroundJobs = new Map([[id, job]]);
  engine.pendingFloors = new Map([[id, { floorTokens: 7 }]]);
  engine.config = {};
  engine._settleBackground = (session, reason, options) => {
    job.epoch += 1;
    job.abort.abort(new Error(reason));
    engine.backgroundJobs.delete(session.id);
    if (options.keepFloor !== true) engine.pendingFloors.delete(session.id);
    engine.lastSettle = { reason, options };
  };
  const agent = { session: { id } };
  return { engine, job, agent };
}

const body = (seq) => ({ start: seq, end: seq + 1, compiled: { entries: ["summary"] } });

test("no atomicBatch yields a preparing job immediately and preserves its floor", () => {
  const { engine, job, agent } = setup(undefined);
  engine._abortBackground(agent);
  assert.equal(engine.backgroundJobs.has(agent.session.id), false);
  assert.equal(job.abort.signal.aborted, true);
  assert.equal(engine.pendingFloors.get(agent.session.id).floorTokens, 7);
  assert.equal(engine.lastSettle.options.phase, "yielded");
});

test("empty and incomplete batches are not treated as ready", () => {
  for (const atomicBatch of [
    { plan: [], bodies: [], readyAt: Date.now() },
    { plan: [{ start: 1, end: 2 }], bodies: [], readyAt: Date.now() },
    { plan: [{ start: 1, end: 2 }], bodies: [undefined], readyAt: Date.now() },
    { plan: [{ start: 1, end: 2 }], bodies: [body(9)], readyAt: Date.now() }
  ]) {
    const { engine, job, agent } = setup(atomicBatch);
    engine._abortBackground(agent);
    assert.equal(engine.backgroundJobs.has(agent.session.id), false, "invalid batch yielded");
    assert.equal(job.abort.signal.aborted, true);
    assert.equal(engine.pendingFloors.get(agent.session.id).floorTokens, 7);
  }
});

test("a complete live nonempty batch survives a user wake", () => {
  const atomicBatch = {
    plan: [{ start: 1, end: 2 }, { start: 3, end: 4 }],
    bodies: [body(1), body(3)],
    readyAt: Date.now()
  };
  const { engine, job, agent } = setup(atomicBatch);
  engine._abortBackground(agent);
  assert.equal(engine.backgroundJobs.get(agent.session.id), job);
  assert.equal(job.abort.signal.aborted, false);
  assert.equal(job.atomicBatch, atomicBatch);
  assert.equal(engine.pendingFloors.get(agent.session.id).floorTokens, 7);
});
