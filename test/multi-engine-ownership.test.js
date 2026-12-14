/**
 * t52: ONE owner per agent, even though several engine rows are mounted.
 *
 * The production symptom was a duplicated threshold notice: the same session was
 * processed by more than one LcmCompactionEngine. The host mounts an engine per
 * agent preset (five `engine/start` lines in one second), and Cordis event
 * delivery filters by SCOPE ANCESTRY, not by who PROVIDES `compaction` — so every
 * engine's listener sees every agent. An engine that is not the agent's compaction
 * provider must therefore do nothing at all.
 *
 * Ownership is decided by the agent's own context: `agent.ctx.get("compaction")`
 * is the provider that engine will actually be used as. Cordis returns a traceable
 * PROXY there, so the comparison unwraps `symbols.original` first; without that the
 * check is always false and every engine would go quiet.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

process.env.DSH_HOME = mkdtempSync(path.join(tmpdir(), "lcm-t52-"));

let H;
try {
  const { symbols } = await import("@deepseek-ai/cordis");
  const { Context } = await import("@deepseek-ai/cordis");
  const { SessionFixture: Session } = await import("./rc1-session-fixture.js");
  const { createUserMessage, createAssistantMessage, createSystemMessage } = await import("@deepseek-ai/dsh-llm");
  const { TokenMeter } = await import("@deepseek-ai/dsh-token-meter");
  const { LcmCompactionEngine } = await import("../src/index.js");
  H = { symbols, Context, Session, createUserMessage, createAssistantMessage, createSystemMessage, TokenMeter, LcmCompactionEngine };
} catch { H = null; }
const skip = H === null;
const T0 = 1790000000000;
const FILLER = "x".repeat(400);
const SUMMARY = "## 逐字锚点\n- /tmp/a.txt\n## 目标与约束\n- 压缩上下文";

function seed(turns) {
  const { createUserMessage: cu, createAssistantMessage: ca, createSystemMessage: cs } = H;
  const events = [];
  let seq = 0;
  const push = (e) => { events.push({ ...e, seq, time: T0 + seq }); seq += 1; };
  push({ type: "system/message", data: { turn: 1, step: 1, message: cs("sys") }, surfaceOp: "append" });
  push({ type: "request/header", data: { header: { config: { provider: "probe-provider", model: "probe-model", maxTokens: 1024 } }, reason: "initial" } });
  for (let turn = 1; turn <= turns; turn += 1) {
    push({ type: "turn/start", data: { turn } });
    push({ type: "user/message", data: cu({ content: [{ type: "text", text: "q" + turn + " " + FILLER }], source: { kind: "user" } }), surfaceOp: "append" });
    push({ type: "step/start", data: { turn, step: 1 } });
    push({ type: "assistant/message", data: { message: ca({ content: [{ type: "text", text: "a" + turn + " " + FILLER }], source: { kind: "model", provider: "probe-provider", model: "probe-model" } }), turn, step: 1, stream: [] }, surfaceOp: "append" });
    push({ type: "step/end", data: { turn, step: 1 } });
    if (turn < turns) push({ type: "turn/end", data: { turn } });
  }
  return events;
}

/**
 * The production shape: ONE root context that emits the events, and two engine
 * rows in two isolated scopes of it — exactly the five-preset composition, reduced
 * to two. Each scope provides its own `compaction`, so the two engines coexist; both
 * still receive the root's events, which is the whole problem.
 */
function build({ turns = 12, config = {} } = {}) {
  const { Context, Session, TokenMeter, LcmCompactionEngine } = H;
  const root = new Context();
  root.provide("llm");
  root.set("llm", {
    stream() { return (async function* () { yield { type: "block-start", index: 0, blockType: "text" }; yield { type: "text-delta", index: 0, text: SUMMARY }; yield { type: "block-end", index: 0, block: { type: "text", text: SUMMARY } }; yield { type: "finish", reason: { kind: "stop" }, replayState: undefined }; })(); },
    imageRequestPricing() { return undefined; },
    async resolveModelInfo() { return { context: { contextWindow: 200000 }, defaultMaxTokens: 4096 }; }
  });
  root.provide("sessions");
  root.set("sessions", { flush: async () => {} });
  new TokenMeter(root, {});
  const base = { auto: false, retainTokens: 1, leafSpanTokens: 400, summaryFloorTokens: 64, checkpointCap: 512, contextThresholdRatios: { below128k: 0.001, from128kTo256k: 0.001, from256kTo512k: 0.001, from512k: 0.001 }, idleCompact: false, thresholdFullSweep: false, ...config };
  const scopeA = root.isolate("compaction");
  const scopeB = root.isolate("compaction");
  const engineA = new LcmCompactionEngine(scopeA, base);
  const engineB = new LcmCompactionEngine(scopeB, base);
  const session = Session.create("t52-" + Math.random().toString(36).slice(2, 8), seed(turns));
  const makeAgent = (scope) => ({ session, ctx: scope, options: {}, inbox: { hasPending: false }, runMaintenance: (task) => task(new AbortController().signal) });
  const agentA = makeAgent(scopeA);
  const agentB = makeAgent(scopeB);
  return { root, scopeA, scopeB, engineA, engineB, session, agentA, agentB };
}

async function drivePreStep(ctx, agent) {
  const messages = [{ source: { kind: "user" }, content: [{ type: "text", text: "step input" }] }];
  const payload = { agent, messages, signal: new AbortController().signal };
  return await ctx.waterfall("agent/pre-step", payload, () => Promise.resolve({ kind: "enter", messages }));
}

const noticesOf = (decision) => (decision?.messages ?? []).filter((m) => m.source?.form === "pressure-notice");
// ── the predicate ──────────────────────────────────────────────────────────
test("T52-01 ownership is the agent's own compaction provider, unwrapped", { skip }, () => {
  const w = build({ turns: 6 });
  assert.equal(typeof w.engineA.ownsAgent, "function", "the engine exposes the predicate");
  assert.equal(w.engineA.ownsAgent(w.agentA), true, "A owns the agent bound to A's scope");
  assert.equal(w.engineB.ownsAgent(w.agentA), false, "B does not own it — this is the duplicate the task is about");
  assert.equal(w.engineB.ownsAgent(w.agentB), true);
  assert.equal(w.engineA.ownsAgent(w.agentB), false);
  // The proxy really is a proxy: without the unwrap EVERY engine would disown every
  // agent and compaction would silently stop. This asserts the unwrap is load-bearing.
  const raw = w.scopeA.get("compaction");
  assert.notEqual(raw, w.engineA, "Cordis hands back a traceable proxy, not the instance");
  assert.equal(raw?.[H.symbols.original], w.engineA, "and symbols.original is the instance");
});

test("T52-02 ownership fails CLOSED when the agent carries no usable context", { skip }, () => {
  const w = build({ turns: 6 });
  assert.equal(w.engineA.ownsAgent(undefined), false, "no agent, no ownership");
  assert.equal(w.engineA.ownsAgent({ session: w.session }), false, "an agent without ctx is not owned by anyone");
  const bare = { session: w.session, ctx: { get: () => undefined } };
  assert.equal(w.engineA.ownsAgent(bare), false, "a scope with no compaction provider owns nothing");
  const broken = { session: w.session, ctx: { get() { throw new Error("boom"); } } };
  assert.equal(w.engineA.ownsAgent(broken), false, "a throwing lookup is a refusal, not a crash");
});

// ── the middleware paths: a non-owner must do nothing ──────────────────────
test("T52-03 only the owner prices the session at the step boundary", { skip }, async () => {
  //  +  is what reaches the deferred soft crossing: the
  // owner prices the floor and hands the work to its background job, and the
  // non-owner must price nothing at all.
  const w = build({ turns: 12, config: { auto: true, thresholdFullSweep: true } });
  // Both engines are listening on the shared root and both are over threshold.
  await drivePreStep(w.root, w.agentA);
  assert.equal(w.engineA.pendingFloors.has(w.session.id), true, "the owner fixed a reclaim floor");
  assert.equal(w.engineB.pendingFloors.has(w.session.id), false, "the non-owner priced nothing");
  assert.equal(w.engineB.backgroundJobs.has(w.session.id), false, "and started no background job");
  assert.equal(w.engineB.stallBySession.size, 0, "and armed no stall hold for a session it does not own");
});

test("T52-04 the threshold notice is appended ONCE, not once per engine", { skip }, async () => {
  const probe = build({ turns: 12 });
  const tokens = probe.engineA.ctx.tokenMeter.measure(probe.session).totalTokens;
  const ratio = tokens / (0.95 * 200000);
  const w = build({ turns: 12, config: { pressureNotice: true, contextThresholdRatios: { below128k: ratio, from128kTo256k: ratio, from256kTo512k: ratio, from512k: ratio }, auto: true } });
  const decision = await drivePreStep(w.root, w.agentA);
  const notices = noticesOf(decision);
  assert.equal(notices.length, 1, "exactly one notice for the step, got " + notices.length);
  assert.equal(notices[0].source.kind, "plugin:compaction-lcm");
});

// ── the tool: a non-owner must refuse, not write ──────────────────────────
test("T52-05 lcm_compact refuses when the calling agent belongs to another engine", { skip }, async () => {
  const w = build({ turns: 8 });
  const offer = await w.engineA.lcmCompact({ action: "offer" }, { agent: w.agentA });
  assert.notEqual(offer.state, undefined, "the owner answers");
  await assert.rejects(
    () => w.engineB.lcmCompact({ action: "offer" }, { agent: w.agentA }),
    (error) => error.code === "ENGINE_NOT_OWNER",
    "the non-owner refuses instead of publishing a second set of candidates"
  );
  assert.equal(w.engineB.proactive.candidates.size, 0, "and its ledger stayed empty");
});

// ── the async boundary: ownership is re-checked before anything lands ─────
test("T52-06 a scheduled commit does not land after ownership moved away", { skip }, async () => {
  const w = build({ turns: 8 });
  const offer = await w.engineA.lcmCompact({ action: "offer" }, { agent: w.agentA });
  const applied = await w.engineA.lcmCompact({ action: "apply", request_id: "req-owner", candidate_id: offer.candidates[0].candidate_id }, { agent: w.agentA });
  for (let spin = 0; spin < 200 && w.engineA.proactive.status(w.session, applied.job_id).state === "preparing"; spin += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.equal(w.engineA.proactive.status(w.session, applied.job_id).state, "ready");
  await w.engineA.lcmCompact({ action: "commit", job_id: applied.job_id }, { agent: w.agentA });
  // The agent's scope is rebound (a preset reload) BEFORE the next safe boundary.
  const rebound = { ...w.agentA, ctx: w.scopeB };
  const startsBefore = w.session.log.filter((event) => event.type === "compaction/start").length;
  const committed = await w.engineA._commitProactive(rebound, undefined, "current-turn");
  assert.equal(committed, null, "the old instance did not write");
  assert.equal(w.session.log.filter((event) => event.type === "compaction/start").length, startsBefore, "zero transactions");
  assert.notEqual(w.engineA.proactive.status(w.session, applied.job_id).state, "committed", "and the job is not reported committed");
});

// ── idle / notifications ──────────────────────────────────────────────────
test("T52-07 idle only starts the owner's background pass", { skip }, async () => {
  const w = build({ turns: 12 });
  w.root.emit("agent/status", { agent: w.agentA, status: "idle" }, undefined);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(w.engineB.backgroundJobs.size, 0, "the non-owner started no job");
  assert.equal(w.engineB.pendingFloors.size, 0);
});
// ── the mirror image, and the root engine that must not steal a scoped agent ──
test("T52-08 the reverse direction holds: B's agent is B's alone", { skip }, async () => {
  const w = build({ turns: 12, config: { auto: true, thresholdFullSweep: true } });
  await drivePreStep(w.root, w.agentB);
  assert.equal(w.engineB.pendingFloors.has(w.session.id), true, "B owns agentB and priced it");
  assert.equal(w.engineA.pendingFloors.has(w.session.id), false, "A priced nothing for a foreign agent");
  assert.equal(w.engineA.backgroundJobs.has(w.session.id), false);
  await assert.rejects(
    () => w.engineA.lcmCompact({ action: "offer" }, { agent: w.agentB }),
    (error) => error.code === "ENGINE_NOT_OWNER"
  );
});

test("T52-09 an engine mounted at the ROOT cannot claim a preset-scoped agent", { skip }, () => {
  const { Context, LcmCompactionEngine, symbols } = H;
  const root = new Context();
  root.provide("llm");
  root.set("llm", { imageRequestPricing() { return undefined; }, async resolveModelInfo() { return { context: { contextWindow: 200000 }, defaultMaxTokens: 4096 }; } });
  root.provide("sessions");
  root.set("sessions", { flush: async () => {} });
  new H.TokenMeter(root, {});
  const rootEngine = new LcmCompactionEngine(root, { auto: false, retainTokens: 1, leafSpanTokens: 400, summaryFloorTokens: 64, checkpointCap: 512, contextThresholdRatios: { below128k: 0.001, from128kTo256k: 0.001, from256kTo512k: 0.001, from512k: 0.001 }, idleCompact: false });
  const scoped = root.isolate("compaction");
  const scopedEngine = new LcmCompactionEngine(scoped, { auto: false, retainTokens: 1, leafSpanTokens: 400, summaryFloorTokens: 64, checkpointCap: 512, contextThresholdRatios: { below128k: 0.001, from128kTo256k: 0.001, from256kTo512k: 0.001, from512k: 0.001 }, idleCompact: false });
  const session = { id: "s-root", requestHeader: () => undefined };
  const agent = { session, ctx: scoped, options: {}, inbox: { hasPending: false } };
  assert.equal(scopedEngine.ownsAgent(agent), true, "the scoped provider owns its agent");
  assert.equal(rootEngine.ownsAgent(agent), false, "the root engine must not reach into a preset scope");
  assert.equal(root.get("compaction")?.[symbols.original], rootEngine, "the root provider is the root engine, as expected");
});
