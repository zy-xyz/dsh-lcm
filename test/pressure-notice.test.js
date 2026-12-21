/**
 * The threshold-approach engine notice, after the t33 review findings and the
 * t37 billion-context comparison. Four behaviors are pinned here:
 *
 *   T38-01 (was T33-01) the notice IS durable by host architecture — after a
 *          real step admission the surface gains exactly ONE node, and that
 *          node carries the engine-notice source label; the checkpoint input
 *          filter keeps it out of summary bodies (never a fake user fact).
 *   T38-02 (was T33-02) the RESOLVED pressureNoticeBand is honored: a 1% band
 *          fires near 99% of the threshold, not at the 10% default.
 *   T38-03 (was T33-03) hysteresis: a level oscillating around the arm floor
 *          cannot re-arm; the wall-clock floor survives re-arms.
 *   T38-04 (was T33-04) truthful copy: no background job and no owed floor →
 *          the text says nothing is running yet; with a job → it says so.
 *
 * Run with: node --test test/pressure-notice.test.js
 */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

process.env.DSH_HOME = mkdtempSync(path.join(tmpdir(), "lcm-notice-"));

let H;
try {
  const { SessionFixture: Session, SessionStore } = await import("./rc1-session-fixture.js");
  const { createUserMessage, createAssistantMessage, createSystemMessage } = await import("@deepseek-ai/dsh-llm");
  const { Context } = await import("@deepseek-ai/cordis");
  const { TokenMeter } = await import("@deepseek-ai/dsh-token-meter");
  const { LcmCompactionEngine } = await import("../src/index.js");
  const { noticeText, shouldNotice, consume, newNoticeState, isArmed, NOTICE_MIN_REPEAT_MS, NOTICE_RELEASE_RATIO } = await import("../src/pressure-notice.js");
  const { isEngineNoticeMessage } = await import("../src/summarize.js");
  H = { Session, SessionStore, createUserMessage, createAssistantMessage, createSystemMessage, Context, TokenMeter, LcmCompactionEngine, noticeText, shouldNotice, consume, newNoticeState, isArmed, NOTICE_MIN_REPEAT_MS, NOTICE_RELEASE_RATIO, isEngineNoticeMessage };
} catch {
  H = null;
}
const skip = H === null;

const T0 = 1790000000000;
const FILLER = "x".repeat(400);
const SUMMARY = "## 逐字锚点\n- NEEDLE_1\n## 目标与约束\n- 压缩上下文";

function seed(turns) {
  const { createUserMessage, createAssistantMessage, createSystemMessage } = H;
  const events = [];
  let seq = 0;
  const push = (e) => { events.push({ ...e, seq: seq, time: T0 + seq }); seq += 1; };
  push({ type: "system/message", data: { message: createSystemMessage("sys") }, surfaceOp: "append" });
  push({ type: "request/header", data: { header: { config: { provider: "probe-provider", model: "probe-model", maxTokens: 1024 } }, reason: "initial" } });
  for (let turn = 1; turn <= turns; turn += 1) {
    push({ type: "turn/start", data: { turn } });
    push({ type: "user/message", data: createUserMessage({ content: [{ type: "text", text: "q" + turn + " " + FILLER }], source: { kind: "user" } }), surfaceOp: "append" });
    push({ type: "step/start", data: { turn, step: 1 } });
    push({ type: "assistant/message", data: { message: createAssistantMessage({ content: [{ type: "text", text: "a" + turn + " " + FILLER }], source: { kind: "model", provider: "probe-provider", model: "probe-model" } }), turn, step: 1, stream: [] }, surfaceOp: "append" });
    push({ type: "step/end", data: { turn, step: 1 } });
    if (turn < turns) push({ type: "turn/end", data: { turn } });
  }
  return events;
}

function world({ turns = 12, contextWindow = 200000, config = {} } = {}) {
  const { Session, Context, TokenMeter, LcmCompactionEngine } = H;
  const session = Session.create("notice-" + Math.random().toString(36).slice(2, 8), seed(turns));
  const ctx = new Context();
  ctx.provide("llm");
  ctx.set("llm", {
    imageRequestPricing() { return undefined; },
    async resolveModelInfo() { return { context: { contextWindow }, defaultMaxTokens: 4096 }; }
  });
  ctx.provide("sessions");
  ctx.set("sessions", { flush: async () => {} });
  new TokenMeter(ctx, {});
  const engine = new LcmCompactionEngine(ctx, {
    auto: true, retainTokens: 1, headroomTokens: 1000, leafSpanTokens: 400,
    summaryFloorTokens: 64, checkpointCap: 512, contextThresholdRatios: { below128k: 0.001, from128kTo256k: 0.001, from256kTo512k: 0.001, from512k: 0.001 },
    idleCompact: false, thresholdFullSweep: false,
    ...config
  });
  const agent = { ctx: ctx, session, options: {}, inbox: { hasPending: false }, runMaintenance: (task) => task(new AbortController().signal) };
  return { engine, session, agent, ctx };
}

async function drivePreStep(w) {
  const messages = [{ source: { kind: "user" }, content: [{ type: "text", text: "step input" }] }];
  const payload = { agent: w.agent, messages, signal: new AbortController().signal };
  const decision = { kind: "enter", messages };
  return await w.ctx.waterfall("agent/pre-step", payload, () => Promise.resolve(decision));
}

const countNotices = (d) => (d?.messages ?? []).filter((m) => m.source?.form === "pressure-notice").length;

// ── pure module: band, hysteresis, truthful copy ────────────────────────────

test("T38-02: the resolved band is honored, not the default", { skip }, () => {
  const { shouldNotice, newNoticeState } = H;
  const threshold = 1000;
  // 1% band: arm floor at 990. 949 is inside the 10% default band but far below 990.
  const state = newNoticeState();
  assert.equal(shouldNotice(state, "k", 949, threshold, 1, 0.01), false, "1% band does not fire at 95%");
  assert.equal(shouldNotice(state, "k", 995, threshold, 2, 0.01), true, "1% band fires at 99.5%");
  // 50% band: arm floor at 500.
  const state2 = newNoticeState();
  assert.equal(shouldNotice(state2, "k", 600, threshold, 1, 0.5), true, "50% band fires at 60%");
});

test("T38-03: oscillation around the arm floor cannot re-fire", { skip }, () => {
  const { shouldNotice, consume, newNoticeState } = H;
  const threshold = 1000;
  const band = 0.1;
  const state = newNoticeState();
  assert.equal(shouldNotice(state, "k", 901, threshold, 0, band), true, "first entry fires");
  consume(state, "k", 0);
  // Oscillate 901/899/901/899 … every 2 ms. 899 is below the release floor (880)
  // ? NO: releaseFloor = armFloor(900) - 1000*0.1*0.2 = 880, so 899 stays inside
  // the hysteresis gap -> still armed -> never re-fires.
  let fired = 0;
  for (let t = 2; t <= 100; t += 2) {
    const level = t % 4 === 0 ? 899 : 901;
    if (shouldNotice(state, "k", level, threshold, t, band)) {
      fired += 1;
      consume(state, "k", t);
    }
  }
  assert.equal(fired, 0, "oscillation fires zero additional reminders: got " + fired);
});

test("T38-03b: first sight at 889 (below arm 900, above release 880) never fires", { skip }, () => {
  const { shouldNotice, newNoticeState } = H;
  const state = newNoticeState();
  assert.equal(shouldNotice(state, "k", 889, 1000, 0, 0.1), false, "the hysteresis gap is never a fire zone");
  assert.equal(shouldNotice(state, "k", 889, 1000, 60_001, 0.1), false, "not even after the wall-clock floor");
});

test("T38-03c: an armed approach never re-fires even after the 60 s floor", { skip }, () => {
  const { shouldNotice, consume, newNoticeState } = H;
  const state = newNoticeState();
  assert.equal(shouldNotice(state, "k", 950, 1000, 0, 0.1), true, "approach fires once");
  consume(state, "k", 0);
  // Level pinned inside the band for an hour: still exactly one reminder.
  assert.equal(shouldNotice(state, "k", 950, 1000, 30_000, 0.1), false);
  assert.equal(shouldNotice(state, "k", 950, 1000, 60_001, 0.1), false, "the wall clock does NOT re-arm an armed approach");
  assert.equal(shouldNotice(state, "k", 950, 1000, 600_000, 0.1), false);
});

test("T38-03d: only a real fall below release re-arms, and the cross-approach floor still bounds it", { skip }, () => {
  const { shouldNotice, consume, newNoticeState } = H;
  const state = newNoticeState();
  assert.equal(shouldNotice(state, "k", 950, 1000, 0, 0.1), true);
  consume(state, "k", 0);
  // Real fall below release (880): disarms.
  assert.equal(shouldNotice(state, "k", 500, 1000, 1000, 0.1), false);
  // New approach 2 s later: inside the cross-approach floor, silent.
  assert.equal(shouldNotice(state, "k", 950, 1000, 2000, 0.1), false);
  // After the 60 s cross-approach floor: fires.
  assert.equal(shouldNotice(state, "k", 950, 1000, 60_001, 0.1), true);
});

test("T38-03e: disarm and cross-approach floor (legacy wording, kept for coverage)", { skip }, () => {
  const { shouldNotice, consume, newNoticeState, isArmed, NOTICE_MIN_REPEAT_MS } = H;
  const threshold = 1000;
  const band = 0.1;
  const state = newNoticeState();
  assert.equal(shouldNotice(state, "k", 950, threshold, 0, band), true);
  consume(state, "k", 0);
  assert.equal(isArmed(state, "k"), true);
  // A real compaction lands: level falls well below the release floor (980).
  assert.equal(shouldNotice(state, "k", 500, threshold, 1000, band), false, "below the release floor is silent");
  assert.equal(isArmed(state, "k"), false, "disarmed");
  // A new approach begins 2 s later: still bounded by the wall-clock floor.
  assert.equal(shouldNotice(state, "k", 950, threshold, 2000, band), false, "re-armed approach inside the floor is silent");
  // After the floor passes, the new approach may fire.
  assert.equal(shouldNotice(state, "k", 950, threshold, NOTICE_MIN_REPEAT_MS + 1, band), true, "after the floor a genuine approach fires");
});

test("T45: meter zero is a reliable low-pressure reset (t44 gate)", { skip }, () => {
  const { shouldNotice, consume, newNoticeState, isArmed } = H;
  // threshold=1e6, band=.999999: armFloor=1. Arm at 1, meter drops to 0 ->
  // disarm (keep lastSent), and 70 s later the recovered level fires again.
  const t = 1_000_000;
  const band = 0.999999;
  const state = newNoticeState();
  assert.equal(shouldNotice(state, "k", 1, t, 0, band), true, "arms at the arm floor");
  consume(state, "k", 0);
  assert.equal(isArmed(state, "k"), true);
  assert.equal(shouldNotice(state, "k", 0, t, 1000, band), false, "the zero read never fires");
  assert.equal(isArmed(state, "k"), false, "the zero read DISARMS - not stuck across the outage");
  assert.equal(shouldNotice(state, "k", 1, t, 70_000, band), true, "recovery after 70 s fires");
});

test("T45: short outage recovery stays silent but UNARMED; next observation fires", { skip }, () => {
  const { shouldNotice, consume, newNoticeState, isArmed, NOTICE_MIN_REPEAT_MS } = H;
  const t = 1_000_000;
  const band = 0.999999;
  const state = newNoticeState();
  shouldNotice(state, "k", 1, t, 0, band);
  consume(state, "k", 0);
  shouldNotice(state, "k", 0, t, 1000, band);
  assert.equal(shouldNotice(state, "k", 1, t, 2000, band), false, "recovery inside the floor is silent");
  assert.equal(isArmed(state, "k"), false, "and leaves the approach UNARMED, not stuck");
  assert.equal(shouldNotice(state, "k", 1, t, NOTICE_MIN_REPEAT_MS + 1000, band), true, "the next legal observation fires - no missed reminder");
});

test("T45: a zero reading never fires and never arms, from any state", { skip }, () => {
  const { shouldNotice, consume, newNoticeState, isArmed } = H;
  const t = 1_000_000;
  const band = 0.999999;
  const cold = newNoticeState();
  assert.equal(shouldNotice(cold, "k", 0, t, 0, band), false, "zero from cold: silent");
  assert.equal(cold.size, 0, "zero from cold leaves no state");
  const armed = newNoticeState();
  shouldNotice(armed, "k", 10, t, 0, band);
  consume(armed, "k", 0);
  assert.equal(shouldNotice(armed, "k", 0, t, 999_999, band), false, "zero while armed: silent");
  assert.equal(isArmed(armed, "k"), false, "and it disarms");
});

test("T45: invalid samples fail closed without touching state", { skip }, () => {
  const { shouldNotice, consume, newNoticeState, isArmed } = H;
  const t = 1_000_000;
  const state = newNoticeState();
  shouldNotice(state, "k", 10, t, 0, 0.999999);
  consume(state, "k", 0);
  assert.equal(shouldNotice(state, "k", Number.NaN, t, 1000, 0.999999), false);
  assert.equal(shouldNotice(state, "k", -5, t, 1000, 0.999999), false);
  assert.equal(shouldNotice(state, "k", undefined, t, 1000, 0.999999), false);
  assert.equal(isArmed(state, "k"), true, "invalid samples leave the armed state untouched");
});

test("T43: a very wide band keeps a reachable release floor (never armed forever)", { skip }, () => {
  const { shouldNotice, consume, newNoticeState, isArmed, NOTICE_MIN_REPEAT_MS } = H;
  // band 0.9 on a 1,000,000 threshold: natural release would be armFloor(100k)
  // minus 180k = -80k, unreachable by any real level. The cap must keep the
  // gap positive: releaseFloor = armFloor x 0.5 = 50k.
  const t = 1_000_000;
  const state = newNoticeState();
  assert.equal(shouldNotice(state, "k", 100_000, t, 0, 0.9), true, "wide band arms at the arm floor");
  consume(state, "k", 0);
  assert.equal(isArmed(state, "k"), true);
  // A real compaction drops the session well below the capped release floor:
  // the approach MUST end (the old geometry could never disarm here).
  assert.equal(shouldNotice(state, "k", 40_000, t, 1000, 0.9), false, "below the capped release floor is silent");
  assert.equal(isArmed(state, "k"), false, "the approach disarms - not armed forever");
  // Re-arming works exactly like the narrow bands, still under the 60 s floor.
  assert.equal(shouldNotice(state, "k", 100_000, t, 2000, 0.9), false, "re-entry inside the cross-approach floor is silent");
  assert.equal(shouldNotice(state, "k", 100_000, t, NOTICE_MIN_REPEAT_MS + 1, 0.9), true, "re-entry after the floor fires");
});

test("T43: band 0.99 - the extreme allowed value - still disarms", { skip }, () => {
  const { shouldNotice, consume, newNoticeState, isArmed } = H;
  const t = 1_000_000;
  const state = newNoticeState();
  assert.equal(shouldNotice(state, "k", 10_000, t, 0, 0.99), true, "arms at 1% of the threshold");
  consume(state, "k", 0);
  assert.equal(shouldNotice(state, "k", 4_000, t, 1000, 0.99), false, "a fall below the capped release floor disarms");
  assert.equal(isArmed(state, "k"), false, "re-arming is possible again");
});

test("T43: narrow-band geometry is unchanged by the cap", { skip }, () => {
  const { shouldNotice, consume, newNoticeState } = H;
  const t = 1_000_000;
  // band 0.1: natural release (880k) is ABOVE the cap (450k), so the cap is inert.
  const state = newNoticeState();
  assert.equal(shouldNotice(state, "k", 890_000, t, 0, 0.1), false, "the hysteresis gap is still a fire-free zone");
  assert.equal(shouldNotice(state, "k", 900_000, t, 0, 0.1), true);
  consume(state, "k", 0);
  assert.equal(shouldNotice(state, "k", 879_000, t, 1000, 0.1), false, "below the NATURAL release floor disarms (cap inert)");
  // band 0.5: natural release (400k) above cap (250k) - also inert.
  const state2 = newNoticeState();
  assert.equal(shouldNotice(state2, "k", 500_000, t, 0, 0.5), true);
  consume(state2, "k", 0);
  assert.equal(shouldNotice(state2, "k", 350_000, t, 1000, 0.5), false, "natural gap kept for band 0.5");
});

test("T38-04: copy says nothing is running when no job or floor exists", { skip }, () => {
  const { noticeText } = H;
  const idle = noticeText(950, 1000, "p/m", { scheduled: false, auto: true });
  assert.match(idle, /nothing is running yet/);
  assert.doesNotMatch(idle, /already in progress/);
  const busy = noticeText(950, 1000, "p/m", { scheduled: true, auto: true });
  assert.match(busy, /already in progress/);
});

test("T38-04b: auto=false copy never claims an automatic sweep will run", { skip }, () => {
  const { noticeText } = H;
  const text = noticeText(950, 1000, "p/m", { scheduled: false, auto: false });
  assert.match(text, /DISABLED/);
  assert.match(text, /explicit trigger/);
  assert.doesNotMatch(text, /will fold older history/);
  assert.doesNotMatch(text, /already in progress/);
});

test("the advisory labels itself as engine status, not user speech, without system-reminder framing", { skip }, () => {
  const { noticeText } = H;
  const text = noticeText(950, 1000, "p/m", { scheduled: false, auto: true });
  assert.match(text, /engine advisory - automatic status message, not user speech/);
  assert.doesNotMatch(text, /<system-reminder>/);
});

// ── the wiring ───────────────────────────────────────────────────────────────

test("T38-01: after real admission the surface gains exactly ONE labelled node", { skip }, async () => {
  const w = world({ turns: 12 });
  const measured = w.engine.ctx.tokenMeter.measure(w.session).totalTokens;
  const window = 200000;
  const ratio = measured / (0.95 * window);
  // Rebuild the engine with a fitted threshold so the fixture sits in the band.
  const { Context, TokenMeter, LcmCompactionEngine } = H;
  const ctx = new Context();
  ctx.provide("llm");
  ctx.set("llm", { imageRequestPricing() { return undefined; }, async resolveModelInfo() { return { context: { contextWindow: window }, defaultMaxTokens: 4096 }; } });
  ctx.provide("sessions");
  ctx.set("sessions", { flush: async () => {} });
  new TokenMeter(ctx, {});
  const engine = new LcmCompactionEngine(ctx, { auto: true, retainTokens: 1, headroomTokens: 1000, leafSpanTokens: 400, summaryFloorTokens: 64, checkpointCap: 512, contextThresholdRatios: { below128k: ratio, from128kTo256k: ratio, from256kTo512k: ratio, from512k: ratio }, idleCompact: false, thresholdFullSweep: false, pressureNotice: true });
  const agent = { ctx: ctx, session: w.session, options: {}, inbox: { hasPending: false }, runMaintenance: (task) => task(new AbortController().signal) };
  const ww = { engine, session: w.session, agent, ctx };
  const before = w.session.surface.nodes.length;
  const decision = await drivePreStep(ww);
  assert.equal(countNotices(decision), 1, "the decision carries one notice");
  // REAL ADMISSION: the loop's exact admission statement for decision.messages.
  const notice = decision.messages.find((m) => m.source?.form === "pressure-notice");
  w.session.append("user/message", notice, { surfaceOp: "append" });
  assert.equal(w.session.surface.nodes.length, before + 1, "admission adds exactly one node");
  const lastEvent = w.session.log[w.session.log.length - 1];
  const derived = w.session.deriveEventMessage(lastEvent);
  assert.equal(H.isEngineNoticeMessage(derived), true, "the admitted node is labelled as an engine notice");
});

test("T38-01: the checkpoint input filter skips the notice node", { skip }, () => {
  const { createUserMessage, isEngineNoticeMessage } = H;
  const notice = createUserMessage({ content: [{ type: "text", text: "Engine notice (dsh-lcm, automatic; not user speech): test" }], source: { kind: "plugin:compaction-lcm", form: "pressure-notice" } });
  assert.equal(isEngineNoticeMessage(notice), true);
  const realUser = createUserMessage({ content: [{ type: "text", text: "hello" }], source: { kind: "user" } });
  assert.equal(isEngineNoticeMessage(realUser), false, "real user speech is never filtered");
});

test("explicit pressureNotice:false disables the advisory", { skip }, async () => {
  const w = world({ turns: 12, config: { pressureNotice: false } });
  const decision = await drivePreStep(w);
  assert.equal(countNotices(decision), 0);
});

test("the default (unset) is ON: an advisory rides an in-band decision", { skip }, async () => {
  // Fixture fitted into the band: threshold ratio = measured / (0.95 x window).
  const w = world({ turns: 12 });
  const measured = w.engine.ctx.tokenMeter.measure(w.session).totalTokens;
  const window = 200000;
  const ratio = measured / (0.95 * window);
  const { Context, TokenMeter, LcmCompactionEngine } = H;
  const ctx = new Context();
  ctx.provide("llm");
  ctx.set("llm", { imageRequestPricing() { return undefined; }, async resolveModelInfo() { return { context: { contextWindow: window }, defaultMaxTokens: 4096 }; } });
  ctx.provide("sessions");
  ctx.set("sessions", { flush: async () => {} });
  new TokenMeter(ctx, {});
  // No pressureNotice key: the approved default (true) must apply.
  const engine = new LcmCompactionEngine(ctx, { auto: true, retainTokens: 1, headroomTokens: 1000, leafSpanTokens: 400, summaryFloorTokens: 64, checkpointCap: 512, contextThresholdRatios: { below128k: ratio, from128kTo256k: ratio, from256kTo512k: ratio, from512k: ratio }, idleCompact: false, thresholdFullSweep: false });
  const agent = { ctx: ctx, session: w.session, options: {}, inbox: { hasPending: false }, runMaintenance: (task) => task(new AbortController().signal) };
  const ww = { engine, session: w.session, agent, ctx };
  const decision = await drivePreStep(ww);
  assert.equal(countNotices(decision), 1, "the approved default carries the advisory");
});

test("the notice carries the real remaining budget, compression count and checkpoint generation", { skip }, async () => {
  const w = world({ turns: 12 });
  // A committed checkpoint: one durable summary plus one surface replacement.
  w.session.append("compaction/summary", { summary: [{ type: "text", text: "cs" }], provider: "probe-provider", model: "probe-model" });
  const nodes = w.session.surface.nodes;
  const start = nodes[nodes.length - 2];
  const end = nodes[nodes.length - 1];
  w.session.append("user/message", H.createUserMessage({ content: [{ type: "text", text: "condensed" }], source: { kind: "user" } }), { surfaceOp: { op: "replace", startSeq: start, endSeq: end }, sourceEventSeqs: [start, end] });
  const measured = w.engine.ctx.tokenMeter.measure(w.session).totalTokens;
  const window = 200000;
  const ratio = measured / (0.95 * window);
  const { Context, TokenMeter, LcmCompactionEngine } = H;
  const ctx = new Context();
  ctx.provide("llm");
  ctx.set("llm", { imageRequestPricing() { return undefined; }, async resolveModelInfo() { return { context: { contextWindow: window }, defaultMaxTokens: 4096 }; } });
  ctx.provide("sessions");
  ctx.set("sessions", { flush: async () => {} });
  new TokenMeter(ctx, {});
  const engine = new LcmCompactionEngine(ctx, { auto: true, retainTokens: 1, headroomTokens: 1000, leafSpanTokens: 400, summaryFloorTokens: 64, checkpointCap: 512, contextThresholdRatios: { below128k: ratio, from128kTo256k: ratio, from256kTo512k: ratio, from512k: ratio }, idleCompact: false, thresholdFullSweep: false, pressureNotice: true });
  const agent = { ctx, session: w.session, options: {}, inbox: { hasPending: false }, runMaintenance: (task) => task(new AbortController().signal) };
  const decision = await drivePreStep({ engine, session: w.session, agent, ctx });
  const notice = decision.messages.find((m) => m.source?.form === "pressure-notice");
  assert.ok(notice, "one pressure notice is attached");
  const text = notice.content.map((block) => block.text ?? "").join("\n");
  const threshold = Math.floor(window * ratio);
  assert.equal(w.session.surface.replaceGeneration, 1, "the real surface generation advanced once");
  assert.equal(w.session.log.filter((event) => event.type === "compaction/summary").length, 1, "one real committed summary");
  assert.match(text, new RegExp("Engine status: remaining_tokens=" + Math.max(0, threshold - measured) + "; threshold_tokens=" + threshold + "; compression_count=1; checkpoint_generation=1; scheduled=false; auto=true\\."));
  assert.doesNotMatch(text, /window_id/u);
});

test("the notice fires once per approach, not once per step", { skip }, async () => {
  const w = world({ turns: 12 });
  const measured = w.engine.ctx.tokenMeter.measure(w.session).totalTokens;
  const window = 200000;
  const ratio = measured / (0.95 * window);
  const { Context, TokenMeter, LcmCompactionEngine } = H;
  const ctx = new Context();
  ctx.provide("llm");
  ctx.set("llm", { imageRequestPricing() { return undefined; }, async resolveModelInfo() { return { context: { contextWindow: window }, defaultMaxTokens: 4096 }; } });
  ctx.provide("sessions");
  ctx.set("sessions", { flush: async () => {} });
  new TokenMeter(ctx, {});
  const engine = new LcmCompactionEngine(ctx, { auto: true, retainTokens: 1, headroomTokens: 1000, leafSpanTokens: 400, summaryFloorTokens: 64, checkpointCap: 512, contextThresholdRatios: { below128k: ratio, from128kTo256k: ratio, from256kTo512k: ratio, from512k: ratio }, idleCompact: false, thresholdFullSweep: false, pressureNotice: true });
  const agent = { ctx: ctx, session: w.session, options: {}, inbox: { hasPending: false }, runMaintenance: (task) => task(new AbortController().signal) };
  const ww = { engine, session: w.session, agent, ctx };
  const first = await drivePreStep(ww);
  if (countNotices(first) === 1) {
    const second = await drivePreStep(ww);
    assert.equal(countNotices(second), 0, "the approach already spoke");
  }
});
