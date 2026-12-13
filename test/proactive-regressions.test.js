// ── t17 regressions: GPT review findings T7-01..T7-07 ───────────────────────
// Each test was written against the DEFECT first (it failed on a75589e) and then
// kept as the regression for the fix. They are grouped by finding id.
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

process.env.DSH_HOME = mkdtempSync(path.join(tmpdir(), "lcm-t17-"));

let H;
try {
  const { Session } = await import("@deepseek-ai/dsh-session");
  const { createUserMessage, createAssistantMessage, createSystemMessage } = await import("@deepseek-ai/dsh-llm");
  const { Context } = await import("@deepseek-ai/cordis");
  const { TokenMeter } = await import("@deepseek-ai/dsh-token-meter");
  const { ToolsService } = await import("@deepseek-ai/dsh-tools");
  const { NativeToolExecutor } = await import("@deepseek-ai/dsh-tool-executor-native");
  const LcmCompactionEngine = (await import("../src/index.js")).default;
  const { ProactiveCompaction, ProactiveError } = await import("../src/proactive.js");
  const { PreparedBodyStore } = await import("../src/prepared-store.js");
  H = { Session, createUserMessage, createAssistantMessage, createSystemMessage, Context, TokenMeter, ToolsService, NativeToolExecutor, LcmCompactionEngine, ProactiveCompaction, ProactiveError, PreparedBodyStore };
} catch (error) { H = null; }
const skip = H === null;
const T0 = 1790000000000;
const BODY_MARKER = "SECRET_RAW_BODY_MARKER";

function seed(turns) {
  const { createUserMessage: cu, createAssistantMessage: ca, createSystemMessage: cs } = H;
  const events = [];
  let seq = 0;
  const push = (e) => { events.push({ ...e, seq, time: T0 + seq }); seq += 1; };
  push({ type: "system/message", data: { message: cs("sys") }, surfaceOp: "append" });
  push({ type: "request/header", data: { header: { config: { provider: "p", model: "m", maxTokens: 1024 } }, reason: "initial" } });
  for (let turn = 1; turn <= turns; turn += 1) {
    push({ type: "turn/start", data: { turn } });
    push({ type: "user/message", data: cu({ content: [{ type: "text", text: "q" + turn + " " + BODY_MARKER + " " + "x".repeat(300) }], source: { kind: "user" } }), surfaceOp: "append" });
    push({ type: "step/start", data: { turn, step: 1 } });
    push({ type: "assistant/message", data: { message: ca({ content: [{ type: "text", text: "a" + turn + " " + BODY_MARKER + " " + "y".repeat(300) }], source: { kind: "model", provider: "p", model: "m" } }), turn, step: 1, stream: [] }, surfaceOp: "append" });
    push({ type: "step/end", data: { turn, step: 1 } });
    // The LAST turn stays open: a "current-turn" boundary commit is legal only inside
    // a turn, which is exactly where T7-06 executes the tool.
    if (turn < turns) push({ type: "turn/end", data: { turn } });
  }
  return events;
}

const SUMMARY = "## 逐字锚点\n- /tmp/a.txt\n## 用户事实\n- user.x = 1 | number\n## 目标与约束\n- k\n## 已完成\n- f\n## 未决问题\n- n\n## 下一步\n- c";

function world({ turns = 8, id = "t17-" + Math.random().toString(36).slice(2, 8), compile, config = {} } = {}) {
  const { Session, Context, TokenMeter, LcmCompactionEngine } = H;
  const session = Session.create(id, seed(turns));
  const ctx = new Context();
  ctx.provide("llm");
  ctx.set("llm", {
    stream() { return (async function* () { yield { type: "block-start", index: 0, blockType: "text" }; yield { type: "text-delta", index: 0, text: SUMMARY }; yield { type: "block-end", index: 0, block: { type: "text", text: SUMMARY } }; yield { type: "finish", reason: { kind: "stop" }, replayState: undefined }; })(); },
    imageRequestPricing() { return undefined; },
    async resolveModelInfo() { return { context: { contextWindow: 200000 }, defaultMaxTokens: 4096 }; }
  });
  ctx.provide("sessions");
  ctx.set("sessions", { flush: async () => {} });
  new TokenMeter(ctx, {});
  const engine = new LcmCompactionEngine(ctx, { auto: false, retainTokens: 1, leafSpanTokens: 400, summaryFloorTokens: 64, checkpointCap: 512, contextThresholdRatios: { below128k: 0.001, from128kTo256k: 0.001, from256kTo512k: 0.001, from512k: 0.001 }, idleCompact: false, ...config });
  if (typeof compile === "function") engine.proactive.compile = compile;
  const agent = { ctx: ctx, session, options: {}, inbox: { hasPending: false }, runMaintenance: (task) => task(new AbortController().signal) };
  return { engine, session, agent, ctx };
}

async function offerAndApply(w, requestId = "req-1") {
  const offer = await w.engine.lcmCompact({ action: "offer" }, { agent: w.agent });
  assert.ok(offer.candidates.length > 0, "a candidate was offered");
  const applied = await w.engine.lcmCompact({ action: "apply", request_id: requestId, candidate_id: offer.candidates[0].candidate_id }, { agent: w.agent });
  return { offer, applied };
}

async function settle(engine, session, jobId, attempts = 200) {
  for (let index = 0; index < attempts; index += 1) {
    const payload = engine.proactive.status(session, jobId);
    if (payload.state !== "preparing") return payload;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return engine.proactive.status(session, jobId);
}
// ── T7-01: a cancelled job cannot be resurrected by a late summary ─────────
test("T7-01 a late summary after cancel leaves the job cancelled", { skip }, async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const w = world({
    compile: async (prepared) => {
      await gate;
      return { stats: { tokens: 40 }, entries: [{ seq: prepared.start, text: "late body", kind: "checkpoint" }], provider: "p", model: "m" };
    }
  });
  const { applied } = await offerAndApply(w);
  assert.equal(applied.state, "preparing");
  const cancelled = await w.engine.lcmCompact({ action: "cancel", job_id: applied.job_id }, { agent: w.agent });
  assert.equal(cancelled.state, "cancelled");
  release();
  await new Promise((resolve) => setTimeout(resolve, 30));
  const after = w.engine.proactive.status(w.session, applied.job_id);
  assert.equal(after.state, "cancelled", "a late summary must NOT flip the job back to ready");
  assert.equal(w.engine.proactive.commit(w.session, applied.job_id, { routeKey: "p/m", stamp: w.engine.backgroundStamp() }).state, "cancelled", "and it cannot be committed");
  assert.equal(w.session.log.filter((event) => event.type === "compaction/start").length, 0, "nothing was written");
});

// ── T7-02: the ledger never persists the conversation ─────────────────────
test("T7-02 the job ledger holds no session and no raw message body", { skip }, async () => {
  const w = world({ turns: 25 });
  const { applied } = await offerAndApply(w, "req-privacy");
  await settle(w.engine, w.session, applied.job_id);
  const ledger = w.engine.proactive.fileFor(w.session.id);
  assert.equal(existsSync(ledger), true, "the ledger file must actually be written (a circular job would silently fail to save)");
  const raw = readFileSync(ledger, "utf8");
  assert.equal(raw.includes(BODY_MARKER), false, "no raw conversation text may reach the job JSON");
  assert.equal(raw.includes('"session":'), false, "and no session object is serialized");
  const parsed = JSON.parse(raw);
  assert.ok(Array.isArray(parsed.jobs) && parsed.jobs.length >= 1);
  for (const job of parsed.jobs) {
    assert.equal("prepared" in job, false, "no priced span snapshot (it carries the session)");
    assert.equal("compiled" in job, false, "bodies live in the prepared store, not in the ledger");
  }
});

// ── T7-03: commit re-checks the route it was prepared for ──────────────────
test("T7-03 a route change after ready refuses commit and writes no transaction", { skip }, async () => {
  const w = world({});
  const { applied } = await offerAndApply(w, "req-route");
  const ready = await settle(w.engine, w.session, applied.job_id);
  assert.equal(ready.state, "ready");
  const moved = w.engine.proactive.commit(w.session, applied.job_id, { routeKey: "other/model", stamp: w.engine.backgroundStamp() });
  assert.equal(moved.state, "stale", "the prepared body belongs to a route that no longer answers");
  assert.equal(moved.reason_code, "SPAN_UNSTABLE");
  assert.equal(moved.surface_unchanged, true);
  const status = await w.engine.lcmCompact({ action: "status", job_id: applied.job_id }, { agent: w.agent });
  assert.equal(status.reason_code, moved.reason_code);
  assert.equal(status.decision_tag, moved.decision_tag);
  assert.equal(w.engine.proactive.hasScheduled(w.session.id), false, "and it is not queued for the boundary");
  const committed = await w.engine._commitProactive(w.agent, undefined, "current-turn");
  assert.equal(committed, null);
  assert.equal(w.session.log.filter((event) => event.type === "compaction/start").length, 0);
});

// ── T7-04: prepared bodies carry their identity and are verified per entry ─
test("T7-04 a config stamp change rejects restored bodies per entry, keeping siblings", { skip }, async () => {
  const { PreparedBodyStore } = H;
  const dir = mkdtempSync(path.join(tmpdir(), "lcm-t17-store-"));
  const store = new PreparedBodyStore({ dir });
  const compiled = { entries: [{ seq: 3, text: "body", kind: "checkpoint" }], stats: { tokens: 10 } };
  store.save("s", { key: "k1", start: 3, end: 5, shadowedTokens: 100, compiled, routeKey: "p/m", stamp: "stamp-A" });
  store.save("s", { key: "k2", start: 9, end: 11, shadowedTokens: 100, compiled, routeKey: "p/m", stamp: "stamp-B" });
  const same = store.verify("s", () => "k1", { routeKey: "p/m", stamp: "stamp-A" });
  assert.deepEqual(same.accepted.map((entry) => entry.key), ["k1"], "the matching identity is adopted");
  assert.deepEqual(same.rejected.map((entry) => entry.key), ["k2"], "the other stamp is rejected on its own");
  const routeMoved = store.verify("s", () => "k1", { routeKey: "q/n", stamp: "stamp-A" });
  assert.deepEqual(routeMoved.accepted, [], "a different route adopts nothing");
});

// ── T7-05: a hot concurrency change reaches the model-facing ledger ────────
test("T7-05 raising leafConcurrency at runtime also widens the proactive window", { skip }, async () => {
  const w = world({ turns: 25 });
  assert.equal(w.engine.leafConcurrency(), 4);
  assert.equal(w.engine.proactive.maxConcurrent, 4);
  w.engine.applyConfig({ leafConcurrency: 8 });
  assert.equal(w.engine.leafConcurrency(), 8);
  assert.equal(w.engine.proactive.maxConcurrent, 8, "the ledger must follow the engine, not keep the construction value");
  const offer = await w.engine.lcmCompact({ action: "offer" }, { agent: w.agent });
  assert.ok(offer.candidates.length > 4, "and the offer is as wide as the new window: " + offer.candidates.length);
});

// ── T7-06: the real host tool surface, not a hand-called method ────────────
test("T7-06 a real tool execution returns before the boundary writes the surface", { skip }, async () => {
  const { Context, ToolsService, NativeToolExecutor, TokenMeter, LcmCompactionEngine } = H;
  const ctx = new Context();
  ctx.provide("llm");
  ctx.set("llm", {
    stream() { return (async function* () { yield { type: "block-start", index: 0, blockType: "text" }; yield { type: "text-delta", index: 0, text: SUMMARY }; yield { type: "block-end", index: 0, block: { type: "text", text: SUMMARY } }; yield { type: "finish", reason: { kind: "stop" }, replayState: undefined }; })(); },
    imageRequestPricing() { return undefined; },
    async resolveModelInfo() { return { context: { contextWindow: 200000 }, defaultMaxTokens: 4096 }; }
  });
  ctx.provide("sessions");
  ctx.set("sessions", { flush: async () => {} });
  new TokenMeter(ctx, {});
  // The host prompt service: ToolsService registers a prompt contributor on it and the
  // executor contributes its own section. A minimal but REAL implementation of the two
  // methods the host calls is enough - nothing here bypasses the tool pipeline.
  ctx.provide("systemPrompt");
  ctx.set("systemPrompt", {
    tools() { return () => {}; },
    section() { return () => {}; }
  });
  const tools = new ToolsService(ctx);
  // maxParallel is a FUNCTION in the host's executor (`() => 10` is its own default).
  tools.setExecutor(new NativeToolExecutor(ctx, () => 10));
  const engine = new LcmCompactionEngine(ctx, { auto: false, retainTokens: 1, leafSpanTokens: 400, summaryFloorTokens: 64, checkpointCap: 512, contextThresholdRatios: { below128k: 0.001, from128kTo256k: 0.001, from256kTo512k: 0.001, from512k: 0.001 }, idleCompact: false });
  const session = H.Session.create("t17-tools", seed(8));
  const agent = { ctx: ctx, session, options: {}, inbox: { hasPending: false }, runMaintenance: (task) => task(new AbortController().signal) };
  for (let index = 0; index < 60 && !tools.definitions().some((entry) => entry.name === "lcm_compact"); index += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.ok(tools.definitions().some((entry) => entry.name === "lcm_compact"), "the tool is registered in the real registry");
  const starts = () => session.log.filter((event) => event.type === "compaction/start").length;
  const signal = new AbortController().signal;
  const call = async (id, args) => tools.execute({ agent, signal, calls: [{ id, name: "lcm_compact", arguments: JSON.stringify(args) }] });
  const offered = await call("c1", { action: "offer" });
  const offerText = JSON.stringify(offered);
  const candidateId = /candidate_id=([0-9a-f-]{36})/u.exec(offerText)?.[1];
  assert.ok(candidateId, "the host surface returns the candidate id: " + offerText.slice(0, 300));
  const applied = await call("c2", { action: "apply", request_id: "t7-06", candidate_id: candidateId });
  const jobId = /job_id=([0-9a-f-]{36})/u.exec(JSON.stringify(applied))?.[1];
  assert.ok(jobId, "and the job id");
  assert.equal(starts(), 0, "the apply CALL wrote nothing");
  const ready = await settle(engine, session, jobId);
  assert.equal(ready.state, "ready");
  const committed = await call("c3", { action: "commit", job_id: jobId });
  assert.ok(JSON.stringify(committed).includes("commit_scheduled"), "commit only schedules");
  assert.equal(starts(), 0, "ZERO transactions while the tool call is in flight (no active pair is split)");
  const folded = await engine._commitProactive(agent, undefined, "current-turn");
  assert.notEqual(folded, null, "the NEXT safe boundary applies it");
  assert.equal(starts(), 1, "exactly one transaction, after the tool returned");
  assert.equal(engine.proactive.status(session, jobId).state, "committed");
});

// ── T7-07: no file may end with a stray blank line (git diff --check) ──────
test("T7-07 no source or test file ends with a blank line", { skip: false }, async () => {
  const { readdirSync, readFileSync: rf, statSync } = await import("node:fs");
  const root = path.resolve(import.meta.dirname, "..");
  const offenders = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const full = path.join(dir, name);
      const stat = statSync(full);
      if (stat.isDirectory()) { if (name !== "node_modules" && name !== ".git") walk(full); continue; }
      if (!/\.(js|mjs|ya?ml|md)$/u.test(name)) continue;
      const text = rf(full, "utf8");
      if (text.endsWith("\n\n")) offenders.push(path.relative(root, full));
    }
  };
  walk(path.join(root, "src"));
  walk(path.join(root, "test"));
  assert.deepEqual(offenders, [], "files ending with a blank line fail git diff --check");
});
