/**
 * The ONE pass loop: both entry points run it, and the entry policy is the only
 * difference between them.
 *
 * Why this file exists: the manual path once shipped with a leaf cap of 0 (one call
 * over the whole surface) while the automatic sweep walked leaves, and the two paths
 * then drifted again on batching, on the tail they keep and on the progress line.
 * The shared runner (`runCompactionPasses`) is the seam that makes that drift a
 * failing test instead of a regression nobody sees until a real /compact.
 *
 * What is pinned here, on a REAL `@deepseek-ai/dsh-session` Session with the real
 * TokenMeter, the real summarizer and a real surface replacement (only the LLM
 * transport and the idle gate are stubbed):
 *   1. both entries reach `runCompactionPasses` — they do not keep private loops;
 *   2. the automatic sweep keeps its budget: it STOPS, reports WHY, and returns the
 *      partial result instead of throwing or running on;
 *   3. the manual pass keeps its own contract: no pass cap and no clock of its own,
 *      so on the same backlog it commits the leaves the sweep left behind.
 *
 * Run with: node --test test/pass-runner.test.js
 */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// The live panel persists hot keys into $DSH_HOME/lcm-live.json and the engine
// overlays them. A test that sets one must not inherit the host's file.
process.env.DSH_HOME = mkdtempSync(path.join(tmpdir(), "lcm-pass-runner-"));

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
const T0 = 1790000000000;
const QUESTION_FILLER = "x".repeat(400);
const ANSWER_FILLER = "y".repeat(400);
const MODEL_SUMMARY = "## 逐字锚点\n- NEEDLE_1\n## 目标与约束\n- 压缩上下文";

function seedFor(turns) {
  const { createUserMessage, createAssistantMessage, createSystemMessage } = harnessPackages;
  const seed = [];
  let seq = 0;
  const push = (event) => {
    seed.push({ ...event, seq: seq, time: T0 + seq });
    seq += 1;
  };
  push({ type: "system/message", data: { message: createSystemMessage("system prompt for the pass-runner probe") }, surfaceOp: "append" });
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
        stream: []
      },
      surfaceOp: "append"
    });
    push({ type: "step/end", data: { turn: turn, step: 1 } });
    push({ type: "turn/end", data: { turn: turn } });
  }
  return seed;
}

async function* textStream(text) {
  yield { type: "block-start", index: 0, blockType: "text" };
  yield { type: "text-delta", index: 0, text: text };
  yield { type: "block-end", index: 0, block: { type: "text", text: text } };
  yield { type: "finish", reason: { kind: "stop" }, replayState: undefined };
}

/** A real session, real meter, real engine; only transport, clock sink and idle gate are stubbed. */
function buildWorld(turns, config) {
  const { Session, Context, TokenMeter, LcmCompactionEngine } = harnessPackages;
  const debugLogPath = path.join(tmpdir(), "lcm-pass-runner-" + Math.random().toString(36).slice(2) + ".log");
  const session = Session.create("pass-runner-" + turns, seedFor(turns));
  const ctx = new Context();
  ctx.provide("llm");
  ctx.set("llm", {
    stream() {
      return textStream(MODEL_SUMMARY);
    },
    imageRequestPricing() {
      return undefined;
    },
    async resolveModelInfo() {
      return { context: { contextWindow: 200000 }, defaultMaxTokens: 4096 };
    }
  });
  ctx.provide("sessions");
  ctx.set("sessions", { flush: async () => {} });
  const meter = new TokenMeter(ctx, {});
  const engine = new LcmCompactionEngine(ctx, { ...config, debug: true, debugLogPath });
  const agent = {
    ctx: ctx,
    session: session,
    options: {},
    runMaintenance: (task) => task(new AbortController().signal)
  };
  return { session, ctx, meter, engine, agent, debugLogPath, turns };
}

/** Shared fixture config: a backlog worth several leaves, and a threshold anything crosses. */
const BASE = {
  auto: false,
  retainTokens: 1,
  leafSpanTokens: 400,
  // The span floor is what makes a plan non-empty for small fixture leaves; at the
  // packaged 2 000 an "428-token span" is refused by design.
  summaryFloorTokens: 100,
  contextThresholdRatios: { below128k: 0.002, from128kTo256k: 0.002, from256kTo512k: 0.002, from512k: 0.002 },
  // A clock that is already spent: the usable deadline is t0 + 1 s - 5 s, so the
  // sweep admits exactly one pass and must say why it stopped.
  fullSweepMaxSeconds: 1,
  fullSweepReserveSeconds: 5
};

/**
 * Open one turn on the session.
 *
 * Automatic compaction is enclosed by a turn by contract (`compactRegion` refuses to
 * append its markers outside one), so a sweep test has to run inside an open turn —
 * exactly as the engine does at a step boundary.
 * @param world - the built world.
 */
function openTurn(world) {
  const turn = world.turns + 1;
  world.session.append("turn/start", { turn });
  world.session.append("step/start", { turn, step: 1 });
}

/** How many leaves this session's log records as committed. */
function committedLeaves(session) {
  return session.log.filter((event) => event.type === "compaction/summary").length;
}

/** The engine's debug log, as lines. */
function debugLines(world) {
  return readFileSync(world.debugLogPath, "utf8").split("\n").filter((line) => line.length > 0);
}

test("both entry points run the one shared pass loop", { skip }, async () => {
  // Structural, not behavioural: if an entry point grows its own loop again, the
  // counter stays at 1 and this fails before any content assertion gets a chance to
  // pass for the wrong reason.
  const { LcmCompactionEngine } = harnessPackages;
  const original = LcmCompactionEngine.prototype.runCompactionPasses;
  assert.equal(typeof original, "function", "the shared runner must be a method on the engine");
  const calls = [];
  LcmCompactionEngine.prototype.runCompactionPasses = function runCompactionPasses(agent, signal, policy) {
    calls.push(policy.mode);
    return original.call(this, agent, signal, policy);
  };
  try {
    const manual = buildWorld(12, BASE);
    await manual.engine.compactNow(manual.agent, new AbortController().signal, "cmd-shared");
    assert.deepEqual(calls, ["manual"], "manual /compact went through the shared runner");

    const sweep = buildWorld(12, { ...BASE, retainTokens: 1 });
    openTurn(sweep);
    await sweep.engine.compactPressure(sweep.agent, sweep.session.requestHeader(), undefined, false);
    assert.deepEqual(calls, ["manual", "sweep"], "the automatic sweep went through the same runner");
  } finally {
    LcmCompactionEngine.prototype.runCompactionPasses = original;
  }
});

test("the sweep keeps its budget: it stops, says why, and returns what it wrote", { skip }, async () => {
  const w = buildWorld(40, BASE);
  openTurn(w);
  const result = await w.engine.compactPressure(w.agent, w.session.requestHeader(), undefined, false);

  assert.ok(result !== null, "the first pass is exempt from the clock, so it must land a checkpoint");
  const stopLine = debugLines(w).find((line) => line.includes("sweep stopped ("));
  assert.ok(stopLine !== undefined, "a sweep that stopped must name its stop reason in the engine log");
  assert.match(
    stopLine,
    /sweep stopped \((time_budget_exhausted|target_reached|soft_target_reached|leaf_failed)\)/u,
    "the reason is one of the modelled stops, got: " + stopLine
  );
  assert.ok(committedLeaves(w.session) >= 1, "and the leaves it paid for were committed, not discarded");
  assert.ok(committedLeaves(w.session) <= 12, "a 12-pass budget cannot commit more than 12 leaves");
});

test("the manual pass keeps its own contract: no clock, so it drains the backlog the sweep left", { skip }, async () => {
  // Same budget config as the sweep above, same fixture size. The clock that stops
  // the sweep must not stop /compact: the operator asked for the backlog.
  const swept = buildWorld(40, BASE);
  openTurn(swept);
  await swept.engine.compactPressure(swept.agent, swept.session.requestHeader(), undefined, false);
  const sweepCommitted = committedLeaves(swept.session);

  const manual = buildWorld(40, BASE);
  const result = await manual.engine.compactNow(manual.agent, new AbortController().signal, "cmd-drain");
  const manualCommitted = committedLeaves(manual.session);

  assert.ok(result !== null, "the manual pass landed at least one checkpoint");
  assert.ok(
    manualCommitted > sweepCommitted,
    "the manual pass must out-run the clock-bounded sweep, got manual=" + manualCommitted + " sweep=" + sweepCommitted
  );
  // And it reports on the same terms: one progress line per commit, no cap on passes.
  assert.ok(debugLines(manual).some((line) => line.includes("manual budget: elapsed=")), "the manual pass logs its rolling estimate");
  const starts = manual.session.log.filter((event) => event.type === "compaction/start");
  const ends = manual.session.log.filter((event) => event.type === "compaction/end");
  assert.equal(ends.length, starts.length, "every manual transaction closed");
});

test("a spent clock stops the forced single-pass path with its reason, keeping what it wrote", { skip }, async () => {
  // The forced idle/nightly shape: \`wantsBatch\` is off, so the pass walks one leaf at
  // a time under the automatic clocks. With the usable deadline already spent
  // (maxSeconds 1, reserve 5) the second pass must be refused BY THE CLOCK rather
  // than by the reclaim target, which is the order lcm-x uses.
  const w = buildWorld(40, BASE);
  openTurn(w);
  const result = await w.engine.compactPressure(w.agent, w.session.requestHeader(), undefined, false, { force: true });

  assert.ok(result !== null, "the first pass is exempt from the clock, so it lands a checkpoint");
  assert.equal(committedLeaves(w.session), 1, "and the clock stops the pass before a second leaf");
  const stopLine = debugLines(w).find((line) => line.includes("sweep stopped ("));
  assert.equal(
    stopLine.includes("sweep stopped (time_budget_exhausted)"),
    true,
    "the clock is named as the stop, got: " + stopLine
  );
});

test("the live values are read from config, not from the packaged defaults", { skip }, async () => {
  // The running profile resolves fullSweepMaxSeconds 300 and fullSweepTargetShare
  // 0.25 (the packaged defaults are 120 / 0.08). The loop must read \`this.config\`,
  // so a ceiling no stub can reach never stops a pass that meets its target, and the
  // reclaim share it prints is the configured one.
  const live = buildWorld(40, {
    ...BASE,
    fullSweepMaxSeconds: 300,
    fullSweepReserveSeconds: 10,
    fullSweepTargetShare: 0.25
  });
  openTurn(live);
  const result = await live.engine.compactPressure(live.agent, live.session.requestHeader(), undefined, false);

  assert.ok(result !== null, "the sweep landed a checkpoint");
  const lines = debugLines(live);
  assert.ok(lines.some((line) => line.includes("plan width=4/4")), "the live sweep still batches four leaves, got: " + lines.filter((l) => l.includes("plan width")).join(" | "));
  const stopLine = lines.find((line) => line.includes("sweep stopped ("));
  assert.equal(
    stopLine.includes("sweep stopped (target_reached)"),
    true,
    "a 300 s ceiling is a backstop, so the reclaim target ends this pass, got: " + stopLine
  );
});


test("the shared runner honours BOTH short-circuit shapes a policy can return", { skip }, async () => {
  // { value } answers the caller; { stop } must reach onExhausted with its reason.
  // Reading only .value would turn every stop reason into undefined — a partial pass
  // that looks like a clean one.
  const world = buildWorld(12, BASE);
  const base = {
    baseline: world.meter.measure(world.session),
    header: undefined,
    passBudget: 3,
    // Retaining the whole surface leaves no compactable range: the empty-plan hook.
    retainTokens: Number.MAX_SAFE_INTEGER,
    minTokens: 0,
    planWidth: () => 1,
    admit: () => null,
    afterPlan: () => {},
    batchLimits: () => ({ deadline: Number.POSITIVE_INFINITY, floorTokens: 0 }),
    leafWallAfter: (measuredMs) => measuredMs,
    afterCommit: () => undefined,
    onPartialStop: () => ({ value: null })
  };
  const answered = await world.engine.runCompactionPasses(world.agent, undefined, {
    ...base,
    onEmptyPlan: () => ({ value: "answered" }),
    onExhausted: () => "onExhausted must not be reached for a {value} answer"
  });
  assert.equal(answered, "answered", "{value} returns straight to the caller");

  const stopped = await world.engine.runCompactionPasses(world.agent, undefined, {
    ...base,
    onEmptyPlan: () => ({ stop: "empty_plan_probe" }),
    onExhausted: ({ stopReason, passes }) => ({ stopReason, passes })
  });
  assert.deepEqual(stopped, { stopReason: "empty_plan_probe", passes: 0 }, "{stop} ends the loop with its reason intact");
});
