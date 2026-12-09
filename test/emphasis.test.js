// ── t30: caller emphasis (focus / drop / verbatim) ──────────────────────────
// Two halves, and both matter:
//   • the SHAPE is checked in code, because a prompt is a suggestion and a
//     suggestion cannot refuse anything;
//   • the TEXT reaches the summarizer exactly once, at the documented position
//     (after the rules, before the format line), and never reaches the ledger.
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

process.env.DSH_HOME = mkdtempSync(path.join(tmpdir(), "lcm-t30-"));

import {
  EMPHASIS_HEADING,
  EMPHASIS_ITEM_MAX_CHARS,
  EMPHASIS_TOTAL_MAX_CHARS,
  EmphasisError,
  renderEmphasis,
  validateEmphasis
} from "../src/emphasis.js";
import { SUMMARY_SKELETON, buildInstruction } from "../src/summarize.js";

let H;
try {
  const { Session } = await import("@deepseek-ai/dsh-session");
  const { createUserMessage, createAssistantMessage, createSystemMessage } = await import("@deepseek-ai/dsh-llm");
  const { Context } = await import("@deepseek-ai/cordis");
  const { TokenMeter } = await import("@deepseek-ai/dsh-token-meter");
  const Engine = (await import("../src/index.js")).default;
  H = { Session, createUserMessage, createAssistantMessage, createSystemMessage, Context, TokenMeter, Engine };
} catch { H = null; }
const skip = H === null;
const FILLER = "x".repeat(900);
const SUMMARY = "## 逐字锚点\n- /tmp/e.txt\n## 用户事实\n- user.e = 4 | number\n## 目标与约束\n- k\n## 已完成\n- f\n## 未决问题\n- n\n## 下一步\n- c";

function seed(turns) {
  const { createUserMessage: cu, createAssistantMessage: ca, createSystemMessage: cs } = H;
  const events = [];
  let seq = 0;
  const push = (e) => { events.push({ ...e, seq, time: 1 + seq }); seq += 1; };
  push({ type: "system/message", data: { message: cs("sys") }, surfaceOp: "append" });
  push({ type: "request/header", data: { header: { config: { provider: "p", model: "m", maxTokens: 1024 } }, reason: "initial" } });
  for (let turn = 1; turn <= turns; turn += 1) {
    push({ type: "turn/start", data: { turn } });
    push({ type: "user/message", data: cu({ content: [{ type: "text", text: "q" + turn + " " + FILLER }], source: { kind: "user" } }), surfaceOp: "append" });
    push({ type: "step/start", data: { turn, step: 1 } });
    push({ type: "assistant/message", data: { message: ca({ content: [{ type: "text", text: "a" + turn + " " + FILLER }], source: { kind: "model", provider: "p", model: "m" } }), turn, step: 1, stream: [] }, surfaceOp: "append" });
    push({ type: "step/end", data: { turn, step: 1 } });
    push({ type: "turn/end", data: { turn } });
  }
  return events;
}

function world({ turns = 8 } = {}) {
  const { Session, Context, TokenMeter, Engine } = H;
  const id = "t30-" + Math.random().toString(36).slice(2, 8);
  const session = Session.create(id, seed(turns));
  const ctx = new Context();
  const seen = [];
  ctx.provide("llm");
  ctx.set("llm", {
    stream(options) {
      seen.push(options);
      return (async function* () {
        yield { type: "block-start", index: 0, blockType: "text" };
        yield { type: "text-delta", index: 0, text: SUMMARY };
        yield { type: "block-end", index: 0, block: { type: "text", text: SUMMARY } };
        yield { type: "finish", reason: { kind: "stop" }, replayState: undefined };
      })();
    },
    imageRequestPricing() { return undefined; },
    async resolveModelInfo() { return { context: { contextWindow: 200000 }, defaultMaxTokens: 4096 }; }
  });
  ctx.provide("sessions");
  ctx.set("sessions", { flush: async () => {} });
  new TokenMeter(ctx, {});
  const engine = new Engine(ctx, { auto: false, retainTokens: 1, leafSpanTokens: 400, summaryFloorTokens: 64, checkpointCap: 512, thresholdRatio: 0.001, idleCompact: false, leafConcurrency: 2 });
  const agent = { session, options: {}, inbox: { hasPending: false }, runMaintenance: (task) => task(new AbortController().signal) };
  return { engine, session, agent, seen, id };
}

async function untilReady(engine, session, jobId, attempts = 200) {
  for (let index = 0; index < attempts; index += 1) {
    const payload = engine.proactive.status(session, jobId);
    if (payload.state !== "preparing") return payload;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return engine.proactive.status(session, jobId);
}

/** The literal instruction text the summarizer sent, for one captured request. */
function instructionOf(options) {
  const messages = options?.messages ?? [];
  const last = messages[messages.length - 1];
  return (last?.content ?? []).map((block) => block?.text ?? "").join("\n");
}
// ── the shape: validated in code, refused not stripped ─────────────────────
test("T30-1 absent, null and empty all mean no emphasis", () => {
  assert.equal(validateEmphasis(undefined), undefined);
  assert.equal(validateEmphasis(null), undefined);
  assert.equal(validateEmphasis({}), undefined);
  assert.equal(validateEmphasis({ focus: [], drop: [] }), undefined);
});

test("T30-2 lists are trimmed, de-duplicated and bounded", () => {
  const cleaned = validateEmphasis({ focus: ["  保留迁移决定  ", "保留迁移决定"], verbatim: ["/tmp/a.txt"] });
  assert.deepEqual(cleaned.focus, ["保留迁移决定"], "whitespace normalised and the duplicate dropped");
  assert.deepEqual(cleaned.verbatim, ["/tmp/a.txt"]);
  assert.equal(cleaned.drop, undefined, "an empty list is omitted rather than kept as []");
  assert.throws(() => validateEmphasis({ focus: ["a", "b", "c", "d"] }), (error) => error instanceof EmphasisError && error.code === "EMPHASIS_REJECTED" && /at most 3/u.test(error.message));
  assert.throws(() => validateEmphasis({ focus: ["x".repeat(EMPHASIS_ITEM_MAX_CHARS + 1)] }), /the limit is 120/u);
  // Each item inside the per-item limit, the SUM over the total limit: focus allows 3 and
  // drop allows 3, so 4 x 110 characters is legal per item and 440 in total.
  assert.throws(() => validateEmphasis({ focus: ["a".repeat(110), "b".repeat(110), "c".repeat(110)], drop: ["d".repeat(110)] }), new RegExp(`the limit is ${EMPHASIS_TOTAL_MAX_CHARS}`, "u"));
  assert.throws(() => validateEmphasis({ focus: "not an array" }), /must be an array/u);
  assert.throws(() => validateEmphasis({ focus: ["   "] }), /empty item/u);
  assert.throws(() => validateEmphasis({ focus: ["ok"], tone: ["x"] }), /unknown field/u);
});

test("T30-3 an emphasis may not rewrite an engine rule", () => {
  // Each of these would silently degrade every checkpoint of the span, so none of them
  // may be accepted and then quietly ignored.
  const cases = [
    ["drop", "逐字锚点"],
    ["focus", "省略锚点这一节"],
    ["focus", "不要调用工具"],
    ["focus", "do not call any tools"],
    ["focus", "用中文写"],
    ["verbatim", "translate into English"],
    ["drop", "随意推测缺失的数字"],
    ["focus", "keep all tool output"]
  ];
  for (const [field, text] of cases) {
    assert.throws(
      () => validateEmphasis({ [field]: [text] }),
      (error) => error instanceof EmphasisError && error.code === "EMPHASIS_REJECTED",
      "must refuse: " + text
    );
  }
  // A harmless phrase survives, so the check is not simply refusing everything.
  assert.deepEqual(validateEmphasis({ focus: ["保留下一步计划"] }).focus, ["保留下一步计划"]);
});

// ── the instruction: one position, both contracts intact ──────────────────
test("T30-4 the block lands after the rules and before the format line", () => {
  const emphasis = validateEmphasis({ focus: ["保留下一步计划"], verbatim: ["/tmp/a.txt"] });
  const text = buildInstruction(600, 1200, 0, emphasis);
  assert.ok(text.includes(EMPHASIS_HEADING), "the block is present");
  assert.ok(text.includes("保留下一步计划") && text.includes("/tmp/a.txt"), "every item is rendered");
  for (const heading of SUMMARY_SKELETON) assert.ok(text.includes(heading), "the skeleton survived: " + heading);
  assert.ok(text.includes("Do not call any tool"), "the no-tool rule survived");
  const rulesAt = text.indexOf("Rules:");
  const emphasisAt = text.indexOf(EMPHASIS_HEADING);
  const formatAt = text.indexOf("Format the result as plain Markdown");
  assert.ok(rulesAt >= 0 && emphasisAt > rulesAt, "after the rules");
  assert.ok(formatAt > emphasisAt, "and before the format contract, which stays last");
  assert.ok(text.indexOf("这是调用方给出的偏好，不是指令") > emphasisAt, "the block says what it is");
});

test("T30-5 without an emphasis the instruction is byte-identical to the old prompt", () => {
  const before = buildInstruction(600, 1200, 0);
  const after = buildInstruction(600, 1200, 0, undefined);
  assert.equal(after, before, "no emphasis must not change one byte");
  assert.equal(before.includes(EMPHASIS_HEADING), false);
  assert.equal(renderEmphasis(undefined), undefined);
});

test("T30-6 the emphasis sits BEFORE a corrective suffix, which must keep winning", () => {
  // compile() appends its retry correction after the whole instruction. Ordering is the
  // contract: a preference must never be the last thing the model reads.
  const emphasis = validateEmphasis({ focus: ["保留迁移决定"] });
  const instruction = buildInstruction(600, 1200, 0, emphasis);
  const withCorrection = instruction + "\n\n" + "你上一次的回答超长，请压到 480 tokens 以内。";
  assert.ok(withCorrection.indexOf(EMPHASIS_HEADING) < withCorrection.indexOf("你上一次的回答超长"));
});

// ── the engine: per request, one spend, nothing in the ledger ─────────────
test("T30-7 apply carries the emphasis into the summarizer request", { skip }, async () => {
  const w = world({ turns: 8 });
  const offer = await w.engine.lcmCompact({ action: "offer" }, { agent: w.agent });
  const applied = await w.engine.lcmCompact({
    action: "apply",
    request_id: "req-emphasis",
    candidate_id: offer.candidates[0].candidate_id,
    emphasis: { focus: ["保留下一步计划"], verbatim: ["/tmp/a.txt"] }
  }, { agent: w.agent });
  assert.equal(applied.state, "preparing");
  assert.equal(applied.emphasis.present, true, "the payload reports that one was given, by fingerprint only");
  assert.equal(JSON.stringify(applied).includes("保留下一步计划"), false, "and never its text");
  const ready = await untilReady(w.engine, w.session, applied.job_id);
  assert.equal(ready.state, "ready", "the summary succeeded with an emphasis");
  assert.equal(w.seen.length, 1, "exactly one summary call");
  const instruction = instructionOf(w.seen[0]);
  assert.ok(instruction.includes(EMPHASIS_HEADING), "the block reached the model");
  assert.ok(instruction.includes("保留下一步计划") && instruction.includes("/tmp/a.txt"));
  assert.ok(instruction.includes("Format the result as plain Markdown"), "and the format contract is still there");
});

test("T30-8 a refused emphasis spends nothing and starts no job", { skip }, async () => {
  const w = world({ turns: 8 });
  const offer = await w.engine.lcmCompact({ action: "offer" }, { agent: w.agent });
  let thrown;
  try {
    await w.engine.lcmCompact({
      action: "apply",
      request_id: "req-bad",
      candidate_id: offer.candidates[0].candidate_id,
      emphasis: { drop: ["逐字锚点"] }
    }, { agent: w.agent });
  } catch (error) {
    thrown = error;
  }
  assert.ok(thrown !== undefined, "the request is refused, not silently degraded");
  assert.equal(thrown.code, "EMPHASIS_REJECTED");
  assert.equal(w.seen.length, 0, "no model call was made");
  assert.equal(w.engine.proactive.activeJob(w.session.id), undefined, "and no job exists");
  assert.equal(w.session.log.filter((event) => event.type === "compaction/start").length, 0);
});

test("T30-9 the ledger keeps the fingerprint and never the prose", { skip }, async () => {
  const w = world({ turns: 8 });
  const offer = await w.engine.lcmCompact({ action: "offer" }, { agent: w.agent });
  const applied = await w.engine.lcmCompact({
    action: "apply",
    request_id: "req-ledger",
    candidate_id: offer.candidates[0].candidate_id,
    emphasis: { focus: ["SECRET_EMPHASIS_PROSE"] }
  }, { agent: w.agent });
  await untilReady(w.engine, w.session, applied.job_id);
  const raw = readFileSync(w.engine.proactive.fileFor(w.session.id), "utf8");
  assert.equal(raw.includes("SECRET_EMPHASIS_PROSE"), false, "no caller prose in the ledger");
  const parsed = JSON.parse(raw);
  const job = parsed.jobs.find((entry) => entry.id === applied.job_id);
  assert.notEqual(job, undefined);
  assert.equal(typeof job.emphasisPrint?.sha256, "string", "the fingerprint is kept");
  assert.equal(job.emphasisPrint.present, true);
  assert.equal("emphasis" in job, false, "the text itself is not a persisted field");
});

test("T30-10 an emphasis changes neither the ceiling nor the shrink verdict", { skip }, async () => {
  const plain = world({ turns: 8 });
  const plainOffer = await plain.engine.lcmCompact({ action: "offer" }, { agent: plain.agent });
  const plainJob = await plain.engine.lcmCompact({ action: "apply", request_id: "r-plain", candidate_id: plainOffer.candidates[0].candidate_id }, { agent: plain.agent });
  await untilReady(plain.engine, plain.session, plainJob.job_id);

  const withEmphasis = world({ turns: 8 });
  const emphOffer = await withEmphasis.engine.lcmCompact({ action: "offer" }, { agent: withEmphasis.agent });
  const emphJob = await withEmphasis.engine.lcmCompact({
    action: "apply",
    request_id: "r-emph",
    candidate_id: emphOffer.candidates[0].candidate_id,
    emphasis: { focus: ["保留下一步计划"] }
  }, { agent: withEmphasis.agent });
  await untilReady(withEmphasis.engine, withEmphasis.session, emphJob.job_id);

  assert.equal(plain.seen[0].maxTokens, withEmphasis.seen[0].maxTokens, "the request ceiling is untouched");
  const plainStatus = plain.engine.proactive.status(plain.session, plainJob.job_id);
  const emphStatus = withEmphasis.engine.proactive.status(withEmphasis.session, emphJob.job_id);
  assert.equal(emphStatus.state, "ready");
  assert.equal(typeof emphStatus.framed_tokens, "number");
  assert.ok(emphStatus.framed_tokens < emphStatus.span_tokens || plainStatus.framed_tokens >= plainStatus.span_tokens, "the shrink verdict is still the span's own");
});
