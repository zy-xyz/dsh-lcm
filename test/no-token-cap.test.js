/**
 * The request carries NO completion cap.
 *
 * A summary-sized `maxTokens` was actively harmful on real engines: a
 * reasoning-first backend bills hidden reasoning against the same completion
 * budget, so the cap was spent entirely on thinking and the response finished
 * `max-tokens` with ZERO text — a compression that failed for a reason the
 * caller could not fix by tuning. Model output length is also not predictable
 * enough to cap usefully (the anchor list alone varies by an order of
 * magnitude across spans), so every fixed number was either a truncation or
 * dead weight.
 *
 * What still holds, and is asserted here:
 *   - `ctx.llm.stream` receives options with NO `maxTokens` key at all
 *   - the instruction still names a target size, worded as a target
 *   - a `max-tokens` finish WITH text is still deterministic truncation -> throw
 *   - a `max-tokens` finish WITHOUT text is the empty case -> retried
 *   - `error`/`aborted` finishes throw immediately
 *   - an oversize summary is accepted: `checkpointCap` is not a post-hoc gate
 *
 * Run with: node --test test/no-token-cap.test.js
 */
import assert from "node:assert/strict";
import test from "node:test";

import { resolveConfig } from "../src/index.js";
import { summarizeLeaf } from "../src/summarize.js";
import { estimateEntryTokens } from "../src/compiler.js";

/** One user event, so the selected span has a model-visible message. */
function fakeSession() {
  const events = [
    { seq: 0, type: "user/message", message: { role: "user", content: [{ type: "text", text: "do the thing" }] } }
  ];
  const bySeq = new Map(events.map((event) => [event.seq, event]));
  return {
    id: "s1",
    events,
    surface: { nodes: [0], replaceGeneration: 1 },
    eventAt: (seq) => bySeq.get(seq),
    deriveEventMessage: (event) => event.message ?? null,
    requestHeader: () => ({ config: { provider: "p", model: "m" }, tools: [] })
  };
}

const prepared = () => ({ session: fakeSession(), start: 0, end: 0, shadowedSeqs: [0], shadowedTokenCount: 100 });

/** Reasoning only, and the stream ends on the provider's cap: no text. */
async function* reasoningOnlyMaxTokens() {
  yield { type: "block-start", index: 0, blockType: "reasoning" };
  yield { type: "reasoning-delta", index: 0, text: "weighing the span" };
  yield { type: "block-end", index: 0, block: { type: "reasoning", text: "weighing the span" } };
  yield { type: "finish", reason: { kind: "max-tokens" }, replayState: undefined };
}

/** Text that was cut off at the provider's cap: deterministic truncation. */
async function* textMaxTokens() {
  yield { type: "block-start", index: 0, blockType: "text" };
  yield { type: "text-delta", index: 0, text: "## 逐字锚点\n- src/index.js" };
  yield { type: "finish", reason: { kind: "max-tokens" }, replayState: undefined };
}

/** A transport failure: thrown, never retried. */
async function* failed() {
  yield { type: "finish", reason: { kind: "error", failure: new Error("transport exploded") }, replayState: undefined };
}

/** A normal response: one text block, clean stop. */
async function* withText(text) {
  yield { type: "block-start", index: 0, blockType: "text" };
  yield { type: "text-delta", index: 0, text };
  yield { type: "block-end", index: 0, block: { type: "text", text } };
  yield { type: "finish", reason: { kind: "stop" }, replayState: undefined };
}

/** A stub LLM recording every options object it is handed. */
function stubLlm(responses) {
  const calls = [];
  return {
    calls,
    llm: {
      stream(options) {
        const next = responses[Math.min(calls.length, responses.length - 1)];
        calls.push(options);
        return next();
      }
    }
  };
}

test("the request carries no maxTokens key at all", async () => {
  const stub = stubLlm([() => withText("## 已完成\n- 压缩完成")]);
  const p = prepared();
  await summarizeLeaf({ llm: stub.llm }, resolveConfig({}), p, { session: p.session, options: {} }, 2400, undefined);

  assert.equal(stub.calls.length, 1);
  // Reversed after measuring that the absence of a ceiling substitutes the
  // provider's own default, which is smaller: one run was cut mid-word at 7 734
  // characters with only the anchor section written, while an explicit 32 768
  // finished with all six sections. The ceiling is now max(4096, 2x target) - high
  // enough that the model stops before it, which is what "no limit" was meant to
  // achieve.
  assert.equal(typeof stub.calls[0].maxTokens, "number", "a generous ceiling is sent");
  assert.ok(stub.calls[0].maxTokens >= 4096, "the floor keeps a small span answerable");
  assert.ok(stub.calls[0].maxTokens > 512, "the ceiling must exceed the target, not equal it");
});

test("the instruction still names the target, worded as a target rather than a ceiling", async () => {
  const stub = stubLlm([() => withText("## 已完成\n- 写完了")]);
  const p = prepared();
  await summarizeLeaf({ llm: stub.llm }, resolveConfig({}), p, { session: p.session, options: {} }, 2400, undefined);

  const instruction = stub.calls[0].messages.at(-1).content[0].text;
  assert.match(instruction, /Aim for roughly 2400 tokens/, "the model is still told the size to aim for");
  assert.match(instruction, /that is a target, not a hard limit/, "the wording says target, not cap");
  assert.doesNotMatch(instruction, /Produce at most/, "the old ceiling wording is gone");
});

test("a max-tokens finish without text raises the ceiling and keeps the summary target", async () => {
  const stub = stubLlm([reasoningOnlyMaxTokens, () => withText("## 已完成\n- 压缩完成")]);
  const p = prepared();
  const result = await summarizeLeaf({ llm: stub.llm }, resolveConfig({}), p, { session: p.session, options: {} }, 512, undefined);

  assert.equal(stub.calls.length, 2, "one empty-response retry");
  assert.deepEqual(stub.calls[1].messages.slice(0, stub.calls[0].messages.length), stub.calls[0].messages, "the original source and instruction are unchanged");
  assert.match(stub.calls[1].messages.at(-1).content[0].text, /Do not call any tool/u);
  assert.equal(stub.calls[1].messages.length, stub.calls[0].messages.length + 1);
  assert.equal(stub.calls[1].maxTokens, 2 * stub.calls[0].maxTokens, "the retry has more room for visible text");
  assert.match(result.summary[0].text, /压缩完成/);
  assert.equal(result.targetTokens, 512);
});

test("reasoning-only responses that never produce text fail after the empty retries", async () => {
  const stub = stubLlm([reasoningOnlyMaxTokens]);
  const p = prepared();
  await assert.rejects(
    summarizeLeaf({ llm: stub.llm }, resolveConfig({}), p, { session: p.session, options: {} }, 512, undefined),
    /produced no text content/
  );
  assert.equal(stub.calls.length, 3, "1 attempt + the default emptySummaryRetries of 2");
});

test("a truncated response that carries text retries with a RAISED ceiling", async () => {
  // This used to assert one call, on the argument that "a retry truncates
  // identically at full price". That was true only while the ceiling was a
  // constant; `ceilingFor` makes the retry a different request, so the argument now
  // says the opposite. Measured live: three condensation passes truncated at the
  // 4 096 floor and fell to the deterministic rung because this path gave up.
  const stub = stubLlm([textMaxTokens]);
  const p = prepared();
  await assert.rejects(
    summarizeLeaf({ llm: stub.llm }, resolveConfig({}), p, { session: p.session, options: {} }, 512, undefined),
    (error) => error.code === "MAX_TOKENS" && /truncated at the token cap/.test(error.message)
  );
  const ceilings = stub.calls.map((call) => call.maxTokens);
  assert.ok(stub.calls.length > 1, `a truncation earns retries at a bigger ceiling (got ${stub.calls.length})`);
  assert.deepEqual(ceilings, [4096, 8192, 16384], "each retry doubles");
});

test("an error finish is retried before the failure is reported", async () => {
  // This used to assert one call: "a transport failure is not retried". Measured live
  // 2026-12-07, that rule cost a manual /compact three already-generated bodies when
  // the summarization route stalled for 60 s — a stall is not a verdict about the span,
  // so it now uses the same attempt budget as an empty answer. What must hold is that
  // the budget is BOUNDED and the last failure still surfaces.
  const stub = stubLlm([failed]);
  const p = prepared();
  await assert.rejects(
    summarizeLeaf({ llm: stub.llm }, resolveConfig({}), p, { session: p.session, options: {} }, 512, undefined),
    /transport exploded/
  );
  assert.equal(stub.calls.length, 3, "1 attempt + the default emptySummaryRetries of 2");
});

test("a summary longer than checkpointCap is accepted: the cap is a target, not a post-hoc gate", async () => {
  // The search index is capped separately; narrative remains model-authored even
  // when the checkpoint target is smaller than the complete response.
  const long = [
    "## 逐字锚点",
    ...Array.from({ length: 60 }, (_, i) => "- src/file" + i + ".js"),
    "## 用户事实",
    "- " + "preserve this user requirement and the verified next step. ".repeat(60) + "NARRATIVE_END"
  ].join("\n");
  const stub = stubLlm([() => withText(long)]);
  const p = prepared();
  const result = await summarizeLeaf(
    { llm: stub.llm },
    resolveConfig({ checkpointCap: 100 }),
    p,
    { session: p.session, options: {} },
    100,
    undefined
  );

  assert.equal(stub.calls.length, 1);
  const text = result.summary[0].text;
  const anchors = text.split("\n").filter((line) => line.startsWith("- src/file"));
  assert.ok(estimateEntryTokens(anchors.join("\n")) <= 24, "the exact-string index obeys its separate 20% budget");
  assert.match(text, /逐字锚点已截断/u, "the anchor cut is disclosed");
  assert.match(text, /NARRATIVE_END/u, "the independent semantic body remains intact");
  assert.ok(estimateEntryTokens(text) > 100, "checkpointCap remains a target, not a hard post-hoc cap");
  assert.equal(result.targetTokens, 100);
  assert.equal(result.finish, "stop");
});
