/**
 * t60: the manual-cause diagnosis must be SAFE TO LOG.
 *
 * describeManualCause exists because t48's production lines printed the wrapper's
 * generic message and hid the real fault. The fix walked the cause chain - and a cause
 * chain is caller text: an upstream 401 body echoes the Authorization header, a gateway
 * URL carries ?api_key=, a provider returns a 50 KB HTML error page. Whatever it says
 * ends up in ctx.logger.warn and in the debug log file, so the renderer has to redact
 * credentials and bound its own length. It did neither.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

let H;
try {
  const mod = await import("../src/index.js");
  const { SessionFixture: Session } = await import("./rc1-session-fixture.js");
  const llm = await import("@deepseek-ai/dsh-llm");
  const { Context } = await import("@deepseek-ai/cordis");
  const { TokenMeter } = await import("@deepseek-ai/dsh-token-meter");
  H = { ...mod, Session, llm, Context, TokenMeter };
} catch { H = null; }
const skip = H === null;

function manualError(message, cause) {
  const error = new Error(message);
  error.name = "ManualCompactionError";
  error.code = "persistence";
  if (cause !== undefined) error.cause = cause;
  return error;
}

const SECRETS = [
  "sk-live-9f8e7d6c5b4a3210",
  "Bearer abc123.def456.ghi789",
  "api_key=QUERYLEAK123",
  "hunter2",
  "AKIAIOSFODNN7EXAMPLE"
];

test("T60-0 the renderer is exported for tests and for the sink", { skip }, () => {
  assert.equal(typeof H.describeManualCause, "function", "describeManualCause must be exported: the diagnosis is a product surface, and a private one cannot be tested");
});

test("T60-1 credentials in the cause chain never reach the line", { skip }, () => {
  const inner = new Error("upstream 401: {\"error\":\"invalid key sk-live-9f8e7d6c5b4a3210\"}");
  inner.code = "UPSTREAM";
  const middle = new Error("request failed: POST https://gw.example/v1/chat?api_key=QUERYLEAK123");
  middle.cause = inner;
  const outer = manualError("manual compaction durability checkpoint failed", middle);
  const line = H.describeManualCause(outer);
  for (const secret of SECRETS.slice(0, 3)) {
    assert.equal(line.includes(secret), false, "the line must not carry " + secret + ": " + line);
  }
  assert.match(line, /redacted/u, "and it must SAY that something was redacted");
  // The diagnosis is still useful: stage, identity and the shape of the chain survive.
  assert.match(line, /stage=persistence/u);
  assert.match(line, /ManualCompactionError/u);
  assert.match(line, /upstream 401/u);
});

test("T60-2 authorization headers and bare tokens are redacted too", { skip }, () => {
  const inner = new Error("connect failed: Authorization: Bearer abc123.def456.ghi789");
  inner.cause = new Error("token=hunter2 rejected");
  const outer = manualError("wrapper", inner);
  const line = H.describeManualCause(outer);
  for (const secret of SECRETS.slice(1, 4)) {
    assert.equal(line.includes(secret), false, "must not carry " + secret + ": " + line);
  }
  assert.match(line, /redacted/u);
});

test("T60-3 an AWS-style key id is redacted as well", { skip }, () => {
  const inner = new Error("aws: AKIAIOSFODNN7EXAMPLE not authorized");
  const line = H.describeManualCause(manualError("wrapper", inner));
  assert.equal(line.includes("AKIAIOSFODNN7EXAMPLE"), false, line);
  assert.match(line, /not authorized/u, "the actionable half of the message survives");
});

test("T60-4 one enormous message is hard-truncated, with a marker saying so", { skip }, () => {
  const huge = "start " + "A".repeat(50_000) + " end";
  const line = H.describeManualCause(manualError(huge));
  assert.ok(line.length <= 700, "the line must be bounded, got " + line.length);
  assert.match(line, /truncated/u, "and it must say it was cut: " + line.slice(-120));
  assert.match(line, /stage=persistence/u, "the stage still leads");
});

test("T60-5 a deep cause chain is bounded in depth as well as length", { skip }, () => {
  let cause = new Error("depth-40 leaf");
  for (let index = 39; index >= 1; index -= 1) {
    const next = new Error("depth-" + index);
    next.cause = cause;
    cause = next;
  }
  const line = H.describeManualCause(manualError("wrapper", cause));
  assert.ok(line.length <= 700, "bounded length, got " + line.length);
  const levels = (line.match(/depth-/gu) ?? []).length;
  assert.ok(levels <= 6, "the chain must not print every level, got " + levels);
  assert.match(line, /…|truncated|more/u, "and it must admit the chain was cut");
});

test("T60-6 a clean error renders unchanged in substance", { skip }, () => {
  const line = H.describeManualCause(manualError("manual compaction could not produce a smaller summary", new Error("compiled checkpoint is not smaller")));
  assert.match(line, /stage=persistence/u);
  assert.match(line, /could not produce a smaller summary/u);
  assert.match(line, /compiled checkpoint is not smaller/u);
  assert.equal(line.includes("redacted"), false, "nothing to redact means no marker noise");
});
function seed(turns) {
  const { llm } = H;
  const events = [];
  let seq = 0;
  const push = (e) => { events.push({ ...e, seq, time: 1 + seq }); seq += 1; };
  push({ type: "system/message", data: { turn: 1, step: 1, message: llm.createSystemMessage("sys") }, surfaceOp: "append" });
  push({ type: "request/header", data: { header: { config: { provider: "p", model: "m", maxTokens: 1024 } }, reason: "initial" } });
  for (let turn = 1; turn <= turns; turn += 1) {
    push({ type: "turn/start", data: { turn } });
    push({ type: "user/message", data: llm.createUserMessage({ content: [{ type: "text", text: "q" + turn }], source: { kind: "user" } }), surfaceOp: "append" });
    push({ type: "turn/end", data: { turn } });
  }
  return events;
}

// ── the sinks: what an operator and the debug file actually receive ────────
test("T60-7 the step failure reaches BOTH sinks redacted and bounded", { skip }, async () => {
  const { Context, Session, TokenMeter, LcmCompactionEngine, llm } = H;
  const dir = mkdtempSync(path.join(tmpdir(), "lcm-t60-"));
  const debugLogPath = path.join(dir, "debug.log");
  const ctx = new Context();
  ctx.provide("llm");
  ctx.set("llm", { imageRequestPricing() { return undefined; }, async resolveModelInfo() { return { context: { contextWindow: 200000 }, defaultMaxTokens: 4096 }; } });
  ctx.provide("sessions");
  ctx.set("sessions", { flush: async () => {} });
  new TokenMeter(ctx, {});
  const warns = [];
  const engine = new LcmCompactionEngine(ctx, {
    auto: true, retainTokens: 1, leafSpanTokens: 400, summaryFloorTokens: 64,
    checkpointCap: 512, contextThresholdRatios: { below128k: 0.001, from128kTo256k: 0.001, from256kTo512k: 0.001, from512k: 0.001 }, idleCompact: false,
    debug: true, debugLogPath
  });
  ctx.logger = { info() {}, warn: (line) => warns.push(String(line)) };
  const session = Session.create("t60-sink", seed(6));
  const agent = { session, ctx, options: {}, inbox: { hasPending: false }, runMaintenance: (task) => task(new AbortController().signal) };
  const failure = manualError(
    "manual compaction durability checkpoint failed: Authorization: Bearer abc123.def456.ghi789 " + "Z".repeat(40000),
    new Error("gateway 401 for key sk-live-9f8e7d6c5b4a3210")
  );
  engine.compactIfNeeded = async () => { throw failure; };
  const messages = [{ source: { kind: "user" }, content: [{ type: "text", text: "step" }] }];
  await ctx.waterfall("agent/pre-step", { agent, messages, signal: new AbortController().signal }, () => Promise.resolve({ kind: "enter", messages }));
  assert.equal(warns.length, 1, "one warning line was emitted");
  const warnLine = warns[0];
  assert.equal(warnLine.includes("sk-live-9f8e7d6c5b4a3210"), false, "no key in the operator line: " + warnLine.slice(0, 200));
  assert.equal(warnLine.includes("abc123.def456.ghi789"), false, "no bearer token in the operator line");
  assert.ok(warnLine.length <= 900, "the warning line is bounded, got " + warnLine.length);
  assert.match(warnLine, /stage=persistence/u, "and still names the stage");
  const debugText = readFileSync(debugLogPath, "utf8");
  assert.equal(debugText.includes("sk-live-9f8e7d6c5b4a3210"), false, "no key in the debug file");
  assert.equal(debugText.includes("abc123.def456.ghi789"), false, "no bearer token in the debug file");
  const debugLine = debugText.split("\n").find((line) => line.includes("step compaction failed"));
  assert.notEqual(debugLine, undefined, "the debug sink received the failure");
  assert.ok(debugLine.length <= 900, "bounded there too, got " + debugLine.length);
});
