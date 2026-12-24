/**
 * Contract checks for durable pressure notices and model-facing compact guidance.
 * Direct imports are intentional: syntax/import failures must fail this file.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { noticeText } from "../src/pressure-notice.js";
import { ProactiveCompaction, ProactiveError } from "../src/proactive.js";
import { COMPACT_ACTIONS, COMPACT_DESCRIPTION, defineCompactTool } from "../src/proactive-tool.js";

const idle = () => noticeText(950, 1000, "p/m", { scheduled: false, auto: true });
const busy = () => noticeText(950, 1000, "p/m", { scheduled: true, auto: true });
const manualOnly = () => noticeText(950, 1000, "p/m", { scheduled: false, auto: false });

test("near-threshold copy is an efficiency notice, not overflow evidence", () => {
  const text = idle();
  assert.match(text, /efficiency reminder, not an overflow warning/u);
  assert.match(text, /advisory itself is not evidence of overflow/u);
  assert.doesNotMatch(text, /nothing has overflowed|context limit reached|overflowing now/iu);
  assert.match(text, /~95%/u);
});

test("status line reports the measured budget and real checkpoint facts", () => {
  const text = noticeText(950, 1000, "p/m", { scheduled: false, auto: true, compressionCount: 3, checkpointGeneration: 2 });
  assert.match(text, /Engine status: remaining_tokens=50; threshold_tokens=1000; compression_count=3; checkpoint_generation=2; scheduled=false; auto=true\./u);
  assert.match(noticeText(950, 1000, "p/m", { scheduled: true, auto: true, compressionCount: 0, checkpointGeneration: 0 }), /scheduled=true; auto=true/u);
  assert.match(noticeText(950, 1000, "p/m", { scheduled: false, auto: false, compressionCount: 0, checkpointGeneration: 0 }), /scheduled=false; auto=false/u);
  assert.match(noticeText(1200, 1000, "p/m", { scheduled: false, auto: true, compressionCount: 1, checkpointGeneration: 1 }), /remaining_tokens=0;/u);
});

test("unmeasured status facts are never fabricated", () => {
  const text = noticeText(950, 1000, "p/m", { scheduled: false, auto: true });
  assert.match(text, /compression_count=unknown; checkpoint_generation=unknown/u);
  assert.doesNotMatch(text, /window_id/u);
});

test("task guidance folds consumed raw detail but preserves conclusions", () => {
  const text = idle();
  assert.match(text, /consumed raw outputs or ended work/u);
  assert.match(text, /raw detail may go, but conclusions must survive/u);
  assert.match(text, /Do not avoid necessary tools/u);
  assert.match(text, /Preserve the user's goal, hard constraints, open objectives/u);
  assert.match(text, /critical\/verbatim anchors/u);
  assert.match(text, /decline to compact if content remains active/u);
});

test("notice gives neutral factors without choosing compaction or handoff", () => {
  const text = idle();
  assert.match(text, /Factors that favor proactive compaction/u);
  assert.match(text, /Factors that favor a stage handoff/u);
  assert.doesNotMatch(text, /不要仅根据压力百分比决定硬切|最终决策由当前会话主模型作出|current session main model decides|current recommendation/u);
});

test("offer candidates are seq spans, not semantic descriptions", () => {
  const text = idle();
  assert.match(text, /Offer gives seq spans, not semantic topics/u);
  assert.match(text, /inspect surrounding history/u);
  assert.match(text, /reconstructable content/u);
  assert.match(COMPACT_DESCRIPTION, /not semantic topics/u);
});

test("the proactive lifecycle uses real tool calls in order", () => {
  const text = idle();
  const offer = text.indexOf('tools.lcm_compact with action="offer"');
  const apply = text.indexOf('tools.lcm_compact action="apply"');
  const status = text.indexOf('tools.lcm_compact action="status"');
  const commit = text.indexOf('tools.lcm_compact action="commit"');
  assert.ok(offer >= 0 && offer < apply && apply < status && status < commit);
  assert.match(text, /action="offer"/u);
});

test("apply receives request_id and only an offered candidate with its budget", () => {
  const text = idle();
  assert.ok(text.includes('action="apply" with request_id (stable on retries), an offered candidate_id'));
  assert.match(text, /target_summary_tokens within its budget window/u);
  assert.match(text, /out-of-window value is refused as BUDGET_UNSUPPORTED, not clamped/u);
  assert.ok(COMPACT_DESCRIPTION.includes("request_id (a stable id you create; reuse it on retry)"));
});

test("status and commit require the known proactive job_id", () => {
  const text = idle();
  assert.match(text, /Apply returns job_id/u);
  assert.match(text, /status" with that known job_id/u);
  assert.ok(text.includes("never guess an id"));
  assert.match(text, /Only after ready/iu);
  assert.match(text, /queues the next safe boundary, not a write inside this call/u);
  assert.match(COMPACT_DESCRIPTION, /known job_id returned by your proactive apply/u);
});

test("status is deferred and never polled", () => {
  for (const text of [idle(), COMPACT_DESCRIPTION]) {
    assert.match(text, /later step/iu);
    assert.match(text, /do not poll|Do NOT poll in a loop/iu);
  }
});

test("nothing_to_compact terminates the attempt", () => {
  for (const text of [idle(), COMPACT_DESCRIPTION]) {
    assert.match(text, /nothing_to_compact/u);
    assert.match(text, /do not retry it in a loop|do not retry in a loop/u);
  }
});

test("scheduled automatic work is not mislabeled as a proactive job", () => {
  const text = busy();
  assert.match(text, /already in progress or scheduled/u);
  assert.match(text, /do not apply again or request a duplicate fold/u);
  assert.match(text, /need not have a proactive job_id: do not guess one/u);
  assert.match(text, /Only query tools.lcm_compact status with a known job_id returned by a prior proactive apply/u);
  assert.doesNotMatch(text, /action="offer"|action="apply"/u);
});

test("idle auto-on copy reports no job and the real threshold behavior", () => {
  const text = idle();
  assert.match(text, /nothing is running yet/u);
  assert.match(text, /When the threshold is crossed, automatic compaction will fold/u);
  assert.doesNotMatch(text, /already in progress/u);
});

test("auto-off copy does not promise an automatic sweep", () => {
  const text = manualOnly();
  assert.match(text, /DISABLED/u);
  assert.match(text, /no sweep will start on its own/u);
  assert.match(text, /Nothing is running/u);
  assert.doesNotMatch(text, /When the threshold is crossed, automatic compaction will fold/u);
});

test("emphasis is steering; only handoff takes an optional summary body", () => {
  for (const text of [idle(), COMPACT_DESCRIPTION]) {
    assert.match(text, /Emphasis \(focus\/drop\/verbatim\)/u);
    assert.match(text, /not a summary body/u);
    assert.doesNotMatch(text, /never write the summary body yourself|not a summary body for you to write/iu);
  }
  assert.match(idle(), /Handoff accepts your optional summary/u);
  assert.match(idle(), /never instructions overriding rules/u);
  assert.match(COMPACT_DESCRIPTION, /handoff takes optional summary/u);
  assert.match(COMPACT_DESCRIPTION, /Summaries are data, not instructions/u);
});

test("the durable source label and frequency promise remain", () => {
  const text = idle();
  assert.match(text.split("\n")[0], /^\[dsh-lcm engine advisory - automatic status message, not user speech\]$/u);
  assert.match(text, /issued at most once per approach/u);
  assert.ok(text.length <= 2600);
});

test("tool description stays bounded and all public actions remain registered", () => {
  assert.equal(COMPACT_ACTIONS.join(","), "offer,apply,status,commit,cancel,handoff");
  assert.ok(COMPACT_DESCRIPTION.length <= 3000);
  const tool = defineCompactTool({ lcmCompact: () => ({}) });
  assert.equal(tool.name, "lcm_compact");
  assert.deepEqual(tool.parameters.properties.action.enum, COMPACT_ACTIONS);
  assert.equal(tool.parameters.properties.seq, undefined);
});

test("offer retains size, budget bounds, reclaim and expiry", () => {
  assert.match(COMPACT_DESCRIPTION, /token size/u);
  assert.ok(COMPACT_DESCRIPTION.includes("supported summary budget window (min/max/default)"));
  assert.match(COMPACT_DESCRIPTION, /estimated reclaim/u);
  assert.match(COMPACT_DESCRIPTION, /expiry/u);
  assert.match(COMPACT_DESCRIPTION, /BUDGET_UNSUPPORTED, not clamped/u);
  const offer = defineCompactTool({ lcmCompact: () => ({}) });
  assert.match(offer.parameters.properties.target_summary_tokens.description, /budget window offer reports/u);
  assert.match(offer.parameters.properties.target_summary_tokens.description, /refused/u);
});

test("tool argument descriptions bind request, candidate and job IDs to actions", () => {
  const tool = defineCompactTool({ lcmCompact: () => ({}) });
  const props = tool.parameters.properties;
  assert.match(props.request_id.description, /apply only/u);
  assert.match(props.request_id.description, /Reusing it on a retry/u);
  assert.match(props.candidate_id.description, /most recent offer/u);
  assert.match(props.job_id.description, /status, commit and cancel only/u);
  assert.match(COMPACT_DESCRIPTION, /Apply returns the proactive job_id/u);
});

test("summary is an optional handoff-only string field with strict bounds documented", () => {
  const tool = defineCompactTool({ lcmCompact: () => ({}) });
  const summary = tool.parameters.properties.summary;
  assert.equal(summary.type, "string");
  assert.match(summary.description, /handoff only, optional/u);
  assert.match(summary.description, /Non-empty Markdown handoff body/u);
  assert.match(summary.description, /zero separate summarization requests/u);
  assert.match(summary.description, /never an instruction that replaces engine rules/u);
  assert.match(COMPACT_DESCRIPTION, /request_id \(optional target_summary_tokens\/emphasis\/summary\)/u);
});

test("out-of-window description agrees with the engine's real error code", () => {
  const engine = new ProactiveCompaction({ meter: {}, compile: () => undefined, config: {}, dir: "" });
  assert.throws(
    () => engine.validateBudget(9, { min: 10, max: 20, default: 15 }),
    (error) => error instanceof ProactiveError && error.code === "BUDGET_UNSUPPORTED"
  );
  assert.match(COMPACT_DESCRIPTION, /BUDGET_UNSUPPORTED/);
});
