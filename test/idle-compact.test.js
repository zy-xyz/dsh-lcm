/**
 * Idle-gap sweep: a session that has been silent long enough is compacted
 * before its next request is sent.
 *
 * Why this exists at all: the DeepSeek prefix cache for a session expires in
 * minutes, so the first request after a long silence re-sends the whole prefix
 * cold. That request is therefore the one moment where replacing the prefix
 * costs nothing a warm session would have kept — which is what makes an
 * idle-triggered sweep different from the threshold path (that one pays a
 * cache miss it caused itself).
 *
 * The reference engine has no equivalent: its clocks are duration budgets
 * inside a pass, and the one cache-shaped config key was removed in v0.30.0.
 *
 * Run with: node --test test/idle-compact.test.js
 */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// The live panel overlays $DSH_HOME/lcm-live.json onto the resolved config, so a
// test that prices this gate must not inherit the host's hot keys.
process.env.DSH_HOME = mkdtempSync(path.join(tmpdir(), "lcm-idle-"));

import { LcmCompactionEngine, resolveConfig } from "../src/index.js";

const DAY_MS = 86_400_000;

/** An engine with only the state the idle gate reads. */
function engineWith(config = {}) {
  const engine = Object.create(LcmCompactionEngine.prototype);
  engine.config = resolveConfig({ auto: false, ...config });
  engine.idleSweptAt = new Map();
  return engine;
}

/** A session whose log ends with one `turn/end` `agoMs` in the past. */
function sessionEnded(agoMs, id = "session-1") {
  return {
    id,
    log: [{ type: "turn/end", time: Date.now() - agoMs, data: { turn: 1 } }],
    requestHeader: () => ({ config: { provider: "probe-provider", model: "probe-model" } })
  };
}

test("a session idle for a day is swept once, on its first returning request", async () => {
  const engine = engineWith();
  const seen = [];
  // Only the envelope is observed: the sweep itself is the pressure path.
  engine.compactPressure = (agent, header, signal, requireBelowThreshold, options) => {
    seen.push({ requireBelowThreshold, options });
    return null;
  };
  const session = sessionEnded(2 * DAY_MS);
  const agent = { session };

  await engine.compactIfNeeded(agent, "pressure", new AbortController().signal);
  assert.equal(seen.length, 1, "the returning request consults the pressure path once");
  assert.equal(seen[0].options?.force, true, "an idle gap forces the sweep past the threshold gate");
  assert.equal(seen[0].requireBelowThreshold, false, "the forced sweep is not the model-switch path");

  // The same gap must not re-decide on the next step of the returning turn: the
  // gap is a property of the LAST turn/end, which does not move until the turn ends.
  await engine.compactIfNeeded(agent, "pressure", new AbortController().signal);
  assert.equal(seen.length, 2);
  assert.equal(seen[1].options?.force, undefined, "the second step of the same turn is an ordinary pressure check");
});

test("a fresh turn/end is not an idle gap", async () => {
  const engine = engineWith();
  const seen = [];
  engine.compactPressure = (agent, header, signal, requireBelowThreshold, options) => {
    seen.push(options);
    return null;
  };
  await engine.compactIfNeeded({ session: sessionEnded(60_000) }, "pressure", new AbortController().signal);
  assert.equal(seen.length, 1);
  assert.equal(seen[0]?.force, undefined, "a minute is not a cold cache");
});

test("idleCompact: false is the switch, and it wins over any gap", async () => {
  const engine = engineWith({ idleCompact: false });
  const seen = [];
  engine.compactPressure = (agent, header, signal, requireBelowThreshold, options) => {
    seen.push(options);
    return null;
  };
  await engine.compactIfNeeded({ session: sessionEnded(30 * DAY_MS) }, "pressure", new AbortController().signal);
  assert.equal(seen[0]?.force, undefined, "the sidebar switch must be able to turn the gate off");
});

test("idleCompactSeconds: 0 disables the gate", async () => {
  const engine = engineWith({ idleCompactSeconds: 0 });
  const seen = [];
  engine.compactPressure = (agent, header, signal, requireBelowThreshold, options) => {
    seen.push(options);
    return null;
  };
  await engine.compactIfNeeded({ session: sessionEnded(30 * DAY_MS) }, "pressure", new AbortController().signal);
  assert.equal(seen[0]?.force, undefined, "0 is off, not \"always sweep\"");
});

test("a session that never ended a turn is never swept on idle", async () => {
  const engine = engineWith();
  const seen = [];
  engine.compactPressure = (agent, header, signal, requireBelowThreshold, options) => {
    seen.push(options);
    return null;
  };
  const session = { id: "session-new", log: [], requestHeader: () => ({ config: { provider: "p", model: "m" } }) };
  await engine.compactIfNeeded({ session }, "pressure", new AbortController().signal);
  assert.equal(seen[0]?.force, undefined, "no turn boundary means no observable gap");
});

test("an aborted turn never starts an idle sweep", async () => {
  const engine = engineWith();
  const seen = [];
  engine.compactPressure = (agent, header, signal, requireBelowThreshold, options) => {
    seen.push(options);
    return null;
  };
  const controller = new AbortController();
  controller.abort();
  await engine.compactIfNeeded({ session: sessionEnded(2 * DAY_MS) }, "pressure", controller.signal);
  assert.equal(seen[0]?.force, undefined, "a cancelled request must not pay for a sweep");
});

test("the gap is measured from the newest turn/end, not the oldest", async () => {
  const engine = engineWith();
  const session = sessionEnded(60_000);
  session.log = [
    { type: "turn/end", time: Date.now() - 5 * DAY_MS, data: { turn: 1 } },
    { type: "turn/end", time: Date.now() - 60_000, data: { turn: 2 } }
  ];
  assert.equal(engine.shouldSweepOnIdle(session, undefined), false, "an old gap followed by recent use is recent use");
});

test("a checkpoint written after the last turn/end already covers the gap", () => {
  const engine = engineWith();
  const session = sessionEnded(2 * DAY_MS);
  session.log = [
    ...session.log,
    {
      type: "user/message",
      time: Date.now() - 90 * 60_000,
      data: { message: { source: { kind: "compact-checkpoint", compactionId: "c-1" }, content: [] } }
    }
  ];
  assert.equal(engine.shouldSweepOnIdle(session, undefined), false, "a nightly sweep that already ran must not be paid for twice");
});
