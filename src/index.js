/**
 * Lossless Context Management compaction engine for the DeepSeek Harness.
 *
 * A drop-in replacement for `@deepseek-ai/dsh-compaction-basic`: the same
 * `ctx.compaction` seam, the same configuration surface, the same durable
 * transaction protocol (`compaction/start|summary|end`, surface stability,
 * shrink guarantee, `busy`/`changed`/`summary`/`commit`/`persistence`
 * failures). Only the summarizer changes: instead of a free-form prose
 * summary, the model writes a structured checkpoint whose facts stay
 * retrievable through `lcm_expand` / `lcm_search` against the append-only log.
 *
 * The log is the truth; the checkpoint is a view over it.
 *
 * @module dsh-lcm
 */
import z from "@deepseek-ai/schemastery";
import { CompactionEngine, ManualCompactionError } from "@deepseek-ai/dsh-compaction";
import { CONTEXT_WINDOW_EXCEEDED_CODE, LlmError } from "@deepseek-ai/dsh-llm";
import { assertNever } from "@deepseek-ai/dsh-util-values";
import { COMPILER_REV, estimateEntryTokens, isCheckpointSource, renderEventBody } from "./compiler.js";
import { resolveEventAt, sessionEvents } from "./events.js";
import { describeError, engineDebug, engineLog } from "./debug.js";
import {
  TargetPressureConfigError,
  resolveCompactSpec,
  resolveConfig,
  resolveSummaryBudget,
  resolveTargetPolicy
} from "./config.js";
import { LeafPrepCache, preparedLeafKey } from "./prep.js";
import { manualBudget } from "./manual-budget.js";
import { appendAssertions, buildAssertionInstruction, markMined, parseAssertions, readMined, unminedCheckpoints } from "./assertion.js";
import { appendRollup, buildRollupInstruction, buildRollupRecord, isChronology, pendingRollups, planDayRollups, readRollups } from "./rollup.js";
import { assertNoActiveCompaction, compactSurfaceRegion, compileRegionLeaf, prepareCompaction, selectCompactableRange, selectCompactableRanges, validateSurfaceRegion } from "./region.js";
import { SUMMARY_SKELETON, summarizeLeaf } from "./summarize.js";
import { HOT_KEYS, hotKeysFor, overlayFor, registerLiveConsumer } from "./live.js";
import { sessionFiles } from "./insight.js";
import { nightlyDelayMs, nightlyOptions, selectIdleSessions } from "./nightly.js";

export { TargetPressureConfigError, resolveCompactSpec, resolveConfig, resolveTargetPolicy };

// ── the engine ──────────────────────────────────────────────────────────────

/**
 * How many leaf summaries one automatic sweep pays for AT THE SAME TIME.
 *
 * A sweep's leaves are independent spans of the same prefix, so their model calls
 * are the only part of the work that can overlap: a commit rewrites the surface,
 * so exactly one may run at a time and they must be applied oldest first. Paying
 * four calls at once is what turns a twelve-leaf sweep from twelve round trips
 * into three, and four is the point past which it stops mattering — a sweep that
 * still needs twelve leaves is bounded by its hard clock, not by its batch width.
 *
 * The bound is a constant rather than a config key on purpose: it changes no
 * semantics (same leaves, same spans, same order, same events) and nothing about
 * it is session-specific. A batch of ONE is not a batch at all, and the serial
 * path takes it with no extra plumbing.
 */
const PARALLEL_LEAF_LIMIT = 4;

/**
 * How many of a route's recent batch walls the admission estimate reads.
 *
 * lcm-x prices its next call from the p90 of the last eight calls PER ROUTE
 * (`ForegroundBudget.admit`, escalation.py:159). This runner samples batch wall instead
 * of individual call wall because up to four summaries overlap: the batch wall is the
 * actual cost of starting the next batch. A deterministic fixture of the defect showed
 * why one sample is insufficient: an 85 s first batch in a 120 s sweep leaves 25 s; a
 * 20 s second batch can make a last-wall estimate admit a third batch despite the 85 s
 * cost that preceded it. The rolling p90 keeps the slow batch's vote.
 *
 * The window is kept PER ROUTE, not per run: a sweep that ends on its clock and the
 * next crossing on the same route are pricing the same model with the same transport,
 * so forgetting the 85 s batch at the sweep boundary is how the second crossing walks
 * straight back into the third batch the first one could not afford. Different routes
 * never share samples — a fast model must not inherit a slow one's history.
 */
const LEAF_WALL_SAMPLES = 8;

/**
 * The p90 of the recent batch walls, newest last.
 *
 * A batch's wall is what the NEXT batch costs when it is planned at the same width,
 * which is the estimate the admission test needs. Dividing it by the number of
 * committed leaves would price a parallel batch as if its calls had run in series.
 *
 * The window is the ROUTE's, kept across sweeps in this engine instance: what the same
 * model and transport have paid is what its next batch will cost, and a slow batch
 * keeps its vote until eight newer ones have replaced it.
 * @param walls - measured batch walls in ms, at most LEAF_WALL_SAMPLES.
 * @returns the p90 in ms, or 0 when nothing has been measured yet.
 */
function recentWallP90(walls) {
  if (walls.length === 0) return 0;
  const sorted = [...walls].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * 0.9) - 1));
  return sorted[index];
}

/** Resolve the exact provider/model durably routed for the latest request. */
export function routedTarget(session) {
  const config = session.requestHeader()?.config;
  if (config === undefined || config.provider.length === 0 || config.model.length === 0) return;
  return {
    provider: config.provider,
    model: config.model
  };
}

/**
 * Output tokens one routed request reserves, exactly as basic computes it: the
 * request envelope's own `maxTokens`, else the adapter's default.
 * @param header - durable routed request header.
 * @param defaultMaxTokens - adapter-provided default, when any.
 * @returns the reserved completion budget (0 when unknown).
 */
function reservedCompletionTokens(header, defaultMaxTokens) {
  return header?.config?.maxTokens ?? defaultMaxTokens ?? 0;
}

/**
 * The completion ceiling `summarizeLeaf` sends for one summary target.
 *
 * Not the target itself. A summary-sized cap was measured spending the whole
 * completion budget on hidden reasoning (`max-tokens` finish, ZERO text), and no
 * cap at all was measured substituting the provider's own smaller default (a run
 * cut mid-word at 7 734 characters with only the anchor section written, against
 * 8 817 characters and all six sections at an explicit 32 768). Twice the target,
 * floored at 4 096, is what the summarizer sends — so it is also the only honest
 * value for the record's `maxTokens`, which `dsh-compaction/types` documents as
 * "the generation cap the summarize call sent" and which `dsh-compaction-basic`
 * records straight off its own `options.maxTokens`.
 *
 * `./summarize.js` holds the formula because it builds the request. This copy
 * exists only so the durable record can state the number that was actually sent;
 * `test/contract-fields.test.js` pins the recorded value against the options the
 * stub transport received, so the two cannot drift apart silently.
 * @param targetTokens - the summary target named in the instruction.
 * @returns the completion ceiling that accompanies it.
 */
function requestCeilingTokens(targetTokens) {
  return Math.max(4096, targetTokens * 2);
}

/**
 * The exact provider/model `summarizeLeaf` routes one leaf summary through.
 *
 * Needed by the deterministic rung: the engine, not a model, writes that body,
 * but `compaction/summary` requires non-empty `provider`/`model` strings and a
 * payload carrying `undefined` cannot be appended at all (see `./region.js`).
 * The resolved target is the honest answer there — it is the route that WAS
 * tried, its empty responses are what forced the fallback, and the entry header
 * already says in so many words that the body is not a model summary.
 *
 * Resolution mirrors `./summarize.js` (`configured ?? routed ?? agent options`,
 * with the exact-route `modelPolicies` row merged first), because reading
 * `summarizationProvider` off the top-level config once ignored an override.
 * A test pins this copy against the route the transport actually received.
 * @param config - resolved engine configuration.
 * @param agent - supplies the durable routed header and the fallback route.
 * @returns the resolved route; `undefined` when no route was ever resolved.
 */
function resolveSummarizationTarget(config, agent) {
  const routed = agent?.session === undefined ? undefined : routedTarget(agent.session);
  const options = agent?.options ?? {};
  const agentTarget =
    typeof options.provider === "string" && options.provider.length > 0 &&
    typeof options.model === "string" && options.model.length > 0
      ? { provider: options.provider, model: options.model }
      : undefined;
  const conversation = routed ?? agentTarget;
  const policy = conversation === undefined ? config : resolveTargetPolicy(config, conversation);
  return policy.summarizationProvider.length > 0
    ? { provider: policy.summarizationProvider, model: policy.summarizationModel }
    : conversation;
}

// ── shrink-retry wording ───────────────────────────────────────────────────

/**
 * Level 3 of the escalation ladder: deterministic truncation, no model call.
 *
 * lcm-x's fallback rung ("Level 3 (Fallback): Deterministic truncation — no LLM,
 * guaranteed convergence"). The alternative - and what this package did before -
 * is to throw SUMMARY_NOT_SHRINKING, which turns "the model wrote too much" into
 * "the compaction fails": the whole span loses its summary and the failure repeats
 * on the next step. lcm-x's invariant is the opposite: prefer degraded coverage
 * over failure.
 *
 * The anchor section is emitted FIRST for exactly this reason, so truncation costs
 * the narrative tail and keeps every pointer the agent needs to drill back in. The
 * cut lands on a line boundary and the result says it was truncated, so a reader is
 * never misled about completeness.
 * @param text - the summary body that overran.
 * @param limit - token budget it must fit under.
 * @returns the truncated body, labelled.
 */
function truncateToBudget(text, limit) {
  const full =
    "\n\n[truncated to fit: the tail of this checkpoint was cut deterministically. The original span is intact in the log — use lcm_search or lcm_expand for anything missing here.]";
  const terse = "\n[truncated; see lcm_search]";
  // A note that eats most of the budget defeats the purpose. Fall back to a terse
  // one, and if even that does not fit, return the plain cut.
  const note = estimateEntryTokens(full) * 4 <= limit ? full : estimateEntryTokens(terse) * 4 <= limit ? terse : "";
  const available = Math.max(1, limit - estimateEntryTokens(note));
  // Nothing was cut, so nothing may be said. This rung is reached both by bodies
  // that overrun and by a deterministic body built to fit (see compile), and the
  // unconditional `text + note` labelled the second kind as truncated: measured on
  // a 6-node span that fit completely (397 tokens, 6/6 seqs present) the checkpoint
  // still told the reader the tail had been cut deterministically. A warning that
  // fires when nothing happened is worse than no warning — it teaches the reader to
  // ignore it on the run where it is true.
  if (estimateEntryTokens(text) <= available) return text;
  const lines = text.split("\n");
  const kept = [];
  let used = 0;
  for (const line of lines) {
    const cost = estimateEntryTokens(line) + 1;
    if (used + cost > available) break;
    kept.push(line);
    used += cost;
  }
  // Never return an empty body: the first line is the section header, which is the
  // cheapest useful thing to keep, and the bound is still enforced below.
  if (kept.length === 0) kept.push(lines[0] ?? "");
  let out = kept.join("\n") + note;
  // Hard guarantee: the escalation rung exists to converge, so trim characters
  // until the estimate fits rather than trusting the per-line arithmetic.
  while (estimateEntryTokens(out) > limit && out.length > 16) out = out.slice(0, Math.max(16, out.length - Math.ceil(out.length / 8)));
  return out;
}

/**
 * Token cost of the fixed header that prefixes every checkpoint body.
 *
 * The shrink bound is checked against the assembled ENTRY, not the body, so the
 * truncation rung has to reserve this. Measured: a 100-token bound with an
 * unreserved ~30-token header put the entry back over and the escalation stopped
 * converging.
 * @param prepared - the priced span snapshot.
 * @param bodyTokens - current body size (used in the header text).
 * @returns the header's token cost.
 */
function headerTokens(prepared, bodyTokens) {
  return estimateEntryTokens(
    `[lcm leaf summary · ${prepared.shadowedSeqs.length} nodes · seqs ${prepared.start}-${prepared.end} · ~${prepared.shadowedTokenCount} → ~${bodyTokens} tokens · anchors below carry (seq N): restore with lcm_expand, or find anything else with lcm_search]\n`
  );
}

/**
 * The deterministic rung: build a checkpoint body from the span itself, no model.
 *
 * lcm-x's level 3 is "deterministic truncation — no LLM, guaranteed convergence",
 * and its ladder reaches it whenever the model produces nothing usable - an empty
 * answer included. Ours only reached a degraded result on the too-long path and
 * threw on the empty path, so a reasoning-only response failed the compaction.
 *
 * The body keeps the message bodies verbatim in order, cut to the budget at a line
 * boundary. It is a worse summary than the model's and it is honest about that:
 * the header says so, and the pointer line still tells the agent how to read the
 * original. Degraded coverage beats no coverage, which is the whole point of the
 * rung.
 * @param prepared - the priced span snapshot.
 * @param budgetTokens - target size for the body.
 * @returns a checkpoint body that always fits and is never empty.
 */
const summaryTextOf = (result) => (result?.summary ?? []).map((block) => block?.text ?? "").join("\n");
// A section that carries no (seq N) is the same dead end as no section at all:
// the reader can see the words but cannot page back to the event they came from.
const hasAnchorPointer = (text) => /\(seq \d+\)/.test(String(text ?? ""));
// Measured failure this suffix answers: the model answered in the host's own
// prose format ("## Primary Request Intent"), so attributeAnchorPointers matched
// nothing and the checkpoint carried no (seq N) at all — 1 849 nodes / 533 961
// tokens became 7 947 chars with zero pointers; 35 nodes / 24 125 tokens became
// one 403-char sentence. A checkpoint with no pointer is a dead end: lcm_search
// is the only route back and the reader has no reason to take it.
const ANCHOR_ONLY_SUFFIX = "你上一次的回答没有「## 逐字锚点」一节，压缩后的正文里没有任何 (seq N) 指针，恢复不了原文。请重写：第一节必须是「## 逐字锚点」，每行一条，逐字抄写 span 里出现过的原样字面串（文件路径、命令、URL、错误串、ID/uuid、函数名、变量名、键名、数值阈值、人名、地名、机构名、产品名、型号、每个数字连同单位），不写成句子、不翻译、不改大小写。锚点太多就合并重复项，不要省略整节。";

function deterministicCheckpoint(prepared, budgetTokens) {
  const header = [
    "## 逐字锚点",
    "[deterministic: span words, cut to fit]"
  ];
  let used = estimateEntryTokens(header.join("\n"));
  const cap = Math.max(64, budgetTokens);
  const seqs = prepared.shadowedSeqs;
  // Room kept back for the omission note. The note is the difference between a
  // degraded checkpoint and a lying one: without it the body claims a span it does
  // not carry, and the agent reads on believing it has the context.
  const footerReserve = 56;
  const bodyCap = Math.max(32, cap - footerReserve);
  // Fair share per node. Measured bug: one large event (a long assistant message)
  // consumed the entire budget on its own, so a 28-node span produced anchors from
  // node 1 only and no marker saying so — 39 of 49 fallbacks on disk dropped more
  // than half their span silently, and one carried 1 of 28 nodes.
  const share = Math.max(24, Math.floor(bodyCap / Math.max(1, seqs.length)));
  const dropped = [];
  const anchors = [];
  for (const seq of seqs) {
    const event = resolveEventAt(prepared.session, seq);
    if (event === undefined) {
      dropped.push(seq);
      continue;
    }
    const rendered = renderEventBody(prepared.session, event);
    let nodeCost = 0;
    let wrote = false;
    for (const line of String(rendered?.body ?? "").split("\n")) {
      const trimmed = line.trim();
      if (trimmed.length === 0) continue;
      const cost = estimateEntryTokens(trimmed) + 1;
      // A node's FIRST line outranks its fair share. An even split alone can leave
      // the body empty while the budget could still have held a dozen nodes:
      // measured, 40 nodes of ~100 tokens each against an 844-token body cap carried
      // ZERO, because 844/40 floored to a 24-token share and nothing ever fit.
      const overShare = nodeCost + cost > share;
      if (used + cost > bodyCap) break;
      if (overShare && wrote) break;
      anchors.push(`(seq ${seq}) ${trimmed}`);
      nodeCost += cost;
      used += cost;
      wrote = true;
    }
    if (!wrote) dropped.push(seq);
  }
  const lines = [...header];
  if (dropped.length > 0) {
    // Emitted before the anchors, not after them, because the body may still be cut
    // to fit: a note in the tail is the first thing truncation removes, which would
    // restore exactly the silence this note exists to prevent.
    const first = dropped[0];
    const last = dropped[dropped.length - 1];
    const where = dropped.length === 1 ? `seq ${first}` : `seqs ${first}-${last}`;
    lines.push(`[deterministic: ${dropped.length} of ${seqs.length} nodes are NOT carried below (${where}). Nothing is lost — the log is append-only: restore with lcm_expand, or find it with lcm_search.]`);
  }
  lines.push(...anchors);
  return lines.join("\n");
}

/** Join one summarizer result's text blocks into the checkpoint body. */
function summaryBodyOf(result) {
  return result.summary.map((block) => block.text ?? "").join("\n");
}

/**
 * The extra instruction appended to ONE length-retry attempt.
 *
 * A model told "aim for roughly N tokens" overruns it routinely: a measured run
 * wrote a 2438-token summary for a 1517-token span, 4.8x the 512-token target
 * and longer than the text it replaced, so the shrink guarantee in `region.js`
 * rejected the compiled checkpoint and the model call was wasted. The gate is
 * right; the retry is what changes, and it has to change the PROMPT or the same
 * request samples the same overrun. Three things go in, in this order: what
 * went wrong last time (so the model does not repeat it), the hard upper bound
 * as a NUMBER (a target worded as a target was already ignored), and what may
 * be cut versus what must survive (a bare "be shorter" is satisfied by deleting
 * the anchor list, which is the one section that carries fidelity).
 * @param writtenTokens - estimated body size of the rejected attempt.
 * @param limitTokens - hard upper bound: the shadowed span's own token count.
 * @returns the instruction block appended after the normal instruction.
 */
function hardShrinkConstraint(writtenTokens, limitTokens) {
  const [anchorHeading, ...stateHeadings] = SUMMARY_SKELETON;
  const anchorSection = anchorHeading.replace(/^#+\s*/u, "");
  return [
    `HARD CONSTRAINT — the previous attempt was rejected: it produced a summary LONGER than the span it replaced (${writtenTokens} estimated tokens against ${limitTokens}).`,
    `The summary body MUST be shorter than ${limitTokens} tokens. That is a hard upper bound, not a target.`,
    `Cut narrative prose, restated tool output, and repeated explanation. Do NOT shorten the "${anchorSection}" list to save room — merge duplicate anchors instead, and keep every anchor you listed.`,
    `Every state section below (${stateHeadings.join(" / ")}) must still carry content: shorten their sentences, never drop or empty a section.`
  ].join("\n");
}

// ── schemastery surface (composition-time validation only) ─────────────────
// The resolved defaults and every cross-field rule live in ./config.js; these
// schemas exist so the Loader can validate a composition entry before the
// engine constructor runs.

const thresholdRatioSchema = z.number();
const headroomTokensSchema = z.number().step(1).min(0);
const retainRatioSchema = z.number();
const retainTokensSchema = z.number().step(1).min(0);
const checkpointCapSchema = z.number().step(1).min(1);
const summarizationProviderSchema = z.string();
const summarizationModelSchema = z.string();
const maxTokensSchema = z.number().step(1).min(1);
// One key needs a floor of its own. `condensationFanin` is not a size: it is the
// switch that turns on ./region.js's condensation branch AND its skip over the
// checkpoints already on the surface. At 1 the guard `fanin > 1` is false, so the
// automatic path loses both, every leaf re-absorbs its predecessor, and the surface
// holds one checkpoint forever at a growing depth. 1 is therefore not a small value
// of this key, it is the bug this key exists to prevent.
const condensationFaninSchema = z.number().step(1).min(2);
const fullSweepMaxPassesSchema = z.number().step(1).min(1);
const compactionRetriesSchema = z.number().step(1).min(0);
const maxOverflowRetriesSchema = z.number().step(1).min(0);

const modelPolicy = z.object({
  provider: z.string().required(),
  model: z.string().required(),
  thresholdRatio: thresholdRatioSchema,
  headroomTokens: headroomTokensSchema,
  retainRatio: retainRatioSchema,
  retainTokens: retainTokensSchema,
  summarizationProvider: summarizationProviderSchema,
  summarizationModel: summarizationModelSchema,
  maxTokens: maxTokensSchema,
  compactionRetries: compactionRetriesSchema,
  maxOverflowRetries: maxOverflowRetriesSchema
});

/**
 * LLM-summarizing compaction backend using `ctx.tokenMeter` for pressure,
 * retention, and checkpoint pricing. It descends from
 * `dsh-compaction-instant`'s deterministic VCC-style compiler, but the
 * replacement step is now a real model call (`src/summarize.js`).
 *
 * `compile()` is the sole subclass customization hook; range selection and the
 * durable mutation strategy stay fixed so every pricing decision uses the
 * singleton token meter.
 */
/**
 * Merge declared config, the panel's overlay and one patch, honouring exclusivity.
 *
 * `retainRatio` and `retainTokens` are mutually exclusive in the resolver, and the
 * merge is where both can end up present: the patch file may declare the ratio
 * while the panel saved the token count. Deleting the loser here keeps a boot from
 * throwing on a file the panel itself wrote.
 * @param declared - the row's configuration as composed from the patch files.
 * @param overlay - the panel's saved overrides, if any.
 * @param patch - one live edit, when this is a write rather than a boot.
 * @returns a configuration object safe to hand to `resolveConfig`.
 */
export function mergeCompactionConfig(declared, overlay, patch = {}) {
  const merged = { ...declared, ...overlay, ...patch };
  const tokensWins = Object.hasOwn(patch, "retainTokens") ? true
    : Object.hasOwn(patch, "retainRatio") ? false
      : Object.hasOwn(overlay, "retainTokens") ? true
        : Object.hasOwn(overlay, "retainRatio") ? false
          : undefined;
  if (tokensWins === true) delete merged.retainRatio;
  else if (tokensWins === false) delete merged.retainTokens;
  return merged;
}

/**
 * Record that this process loaded the engine, and with which budget.
 *
 * A module function rather than a statement buried in the constructor: the
 * constructor needs a live cordis context (`super(ctx)` publishes the service), and a
 * test that cannot construct the row would otherwise have no way to check that the
 * startup line is written at all. Called once per row, before any listener is armed,
 * so a profile whose engine never fires still has a timestamped record that it loaded.
 * @param config - the resolved engine config.
 * @returns the written record, or null when the store could not write.
 */
export function logStartup(config) {
  return engineLog({
    scope: "plugin",
    level: "info",
    event: "engine/start",
    message: `dsh-lcm engine loaded (rev ${COMPILER_REV})`,
    details: {
      rev: COMPILER_REV,
      auto: config?.auto === true,
      debug: config?.debug === true,
      thresholdFullSweep: config?.thresholdFullSweep === true,
      sweepSeconds: config?.fullSweepMaxSeconds,
      sweepTargetShare: config?.fullSweepTargetShare,
      sweepReserveSeconds: config?.fullSweepReserveSeconds,
      leafSpanTokens: config?.leafSpanTokens
    }
  });
}

export class LcmCompactionEngine extends CompactionEngine {
  static inject = [
    "llm",
    "tokenMeter",
    "sessions"
  ];
  static Config = z.object({
    thresholdRatio: thresholdRatioSchema,
    headroomTokens: headroomTokensSchema,
    retainRatio: retainRatioSchema,
    retainTokens: retainTokensSchema,
    maxTokens: maxTokensSchema,
    checkpointCap: checkpointCapSchema,
    summaryRatio: z.number(),
    summaryFloorTokens: maxTokensSchema,
    leafSpanTokens: maxTokensSchema,
    condensationFanin: condensationFaninSchema,
    thresholdFullSweep: z.boolean(),
    fullSweepMaxPasses: fullSweepMaxPassesSchema,
    fullSweepMaxSeconds: fullSweepMaxPassesSchema,
    // `min(0)`, not `min(1)`: 0 DISABLES the soft stop and is the shipped default.
    // Declared with the shared positive-integer schema, the value 0 was refused at
    // composition time and `compaction-lcm` never loaded at all — measured:
    //
    //   compaction-lcm (dsh-lcm): ValidationError: invalid config:
    //     $.fullSweepSoftSeconds expected number >= 1 but got 0
    //
    // The engine was absent for a whole session while every offline check passed,
    // because `resolveConfig` in ./config.js accepts 0 and only the schema did not.
    fullSweepSoftSeconds: compactionRetriesSchema,
    fullSweepTargetShare: z.number().min(0).max(1),
    fullSweepReserveSeconds: fullSweepMaxPassesSchema,
    leafEstimateFloorSeconds: fullSweepMaxPassesSchema,
    stallCooldownMs: maxTokensSchema,
    idleCompact: z.boolean(),
    idleCompactSeconds: compactionRetriesSchema,
    nightlySweep: z.boolean(),
    nightlyHour: z.number().step(1).min(0).max(23),
    nightlyMaxSessions: fullSweepMaxPassesSchema,
    nightlyMaxAgeDays: fullSweepMaxPassesSchema,
    summarizationProvider: summarizationProviderSchema,
    summarizationModel: summarizationModelSchema,
    compactionRetries: compactionRetriesSchema,
    maxOverflowRetries: maxOverflowRetriesSchema,
    modelPolicies: z.array(modelPolicy),
    auto: z.boolean(),
    // ── LCM-only keys ──
    // These MUST be declared here. schemastery's `simplify` is a whitelist: a
    // key the schema never learned about is dropped when a patch re-route writes
    // the configuration back through `fiber.update`, so an undeclared key is a
    // key that silently disappears on the next settings change (measured: nine
    // keys lost, `anchorPointers` and every `vector*` among them).
    //
    // Types mirror ./config.js's own validation exactly (boolean flags, positive
    // integers, strings) and no `.default()` is declared, matching every other
    // key in this schema: a default here would make `simplify` drop an
    // explicitly-set value that happens to equal it, and ./config.js is already
    // the single source for resolved defaults.
    anchorPointers: z.boolean(),
    emptySummaryRetries: compactionRetriesSchema,
    backgroundLeafPrep: z.boolean(),
    temporalRollups: z.boolean(),
    rollupBuildsPerPass: fullSweepMaxPassesSchema,
    rollupMaintenanceBudgetMs: fullSweepMaxPassesSchema,
    rollupDailyTargetTokens: fullSweepMaxPassesSchema,
    rollupDailyMaxTokens: fullSweepMaxPassesSchema,
    rollupDir: z.string(),
    assertionExtraction: z.boolean(),
    assertionMaxSourcesPerPass: fullSweepMaxPassesSchema,
    assertionTimeoutSeconds: fullSweepMaxPassesSchema,
    assertionDir: z.string(),
    debug: z.boolean(),
    debugLogPath: z.string(),
    // ── optional vector recall layer (inert unless vectorEnabled) ──
    vectorEnabled: z.boolean(),
    vectorBaseUrl: z.string(),
    vectorModel: z.string(),
    vectorDim: maxTokensSchema,
    vectorTopK: maxTokensSchema,
    vectorTimeoutMs: maxTokensSchema,
    vectorCacheDir: z.string(),
    // The NAME of the environment variable holding the bearer token, not the
    // token. A literal secret in the composition would be a secret in a
    // repository; "" (the default) sends no Authorization header at all, which
    // is what a keyless local backend expects.
    vectorApiKeyEnv: z.string()
  });
  /** Settings namespace for user-owned LCM compaction preferences. */
  /** Resolved and validated compaction configuration. */
  config;
  /**
   * Consecutive `TargetPressureConfigError` suppressions per route, so a
   * permanently misconfigured target warns on a doubling schedule instead of once
   * and never again (see the pre-step listener). Cleared the moment the same
   * route resolves a pressure spec again.
   */
  pressureConfigFaults = new Map();
  overflowRetries = new WeakMap();
  /**
   * Sessions with an idle-continuation pass in flight.
   *
   * A guard against two passes on one session: `agent/status` can fire `idle`
   * more than once (a re-render, a retried turn), and a second pass would only
   * re-measure the same surface and lose the race to the first.
   */
  idlePasses = new Set();
  /**
   * Prepared leaf summaries, keyed by span + route. Empty unless
   * `backgroundLeafPrep` is on.
   *
   * lcm-x keeps its equivalent queue in SQLite so it survives a restart and serves
   * several conversations from one bank. Here the scope is deliberately narrower:
   * memory only, and a restart simply means the next crossing pays a model call.
   */
  leafPrep = new LeafPrepCache();
  /** Sessions with a background prep pass in flight, same role as `idlePasses`. */
  prepPasses = new Set();
  /** Sessions with a rollup maintenance pass in flight. */
  rollupPasses = new Set();
  /** Sessions with an assertion extraction pass in flight. */
  assertionPasses = new Set();
  overflowAgents = new WeakMap();
  constructor(ctx, config = {}) {
    super(ctx);
    // The declared configuration is kept beside the resolved one so a live patch
    // re-resolves the same base instead of layering onto a config that already
    // absorbed a previous patch (which would make "reset" unreachable).
    this.declared = config;
    this.config = resolveConfig(mergeCompactionConfig(config, overlayFor("compaction")));
    engineDebug(this.config, `constructed rev=${COMPILER_REV} debugLog=${this.config.debugLogPath} summaryRatio=${this.config.summaryRatio} cap=${this.config.checkpointCap}`);
    logStartup(this.config);
    this._autoDisposer = null;
    this._autoActive = false;
    // Per-session stall hold: { tokens, until }. See compactPressure for why a hold
    // exists at all rather than re-deciding every step.
    this.stallBySession = new Map();
    /** session id → the `turn/end` instant whose idle gap was already swept. */
    this.idleSweptAt = new Map();
    /** Armed nightly timer; always scheduled so the panel toggle needs no restart. */
    this.nightlyTimer = null;
    this.nightlyRunning = false;
    this.armNightlySweep();
    this._syncAuto();
    // The panel reaches this row through the live registry: the engine row and the
    // tool row are separate Cordis rows, so a key on one of them has no other way
    // to find the other's instance. Registration is an effect, so unloading the
    // row also withdraws it from the panel's patch routing.
    if (typeof this.ctx?.effect === "function") {
      this.ctx.effect(() => registerLiveConsumer(
        "compaction-lcm",
        "compaction",
        () => hotKeysFor("compaction"),
        (patch, options) => this.applyConfig(patch, options),
        () => this.describeLive()
      ));
    }
  }
  /**
   * One session-scoped lifecycle entry.
   *
   * Metadata only, by construction: token counts, stop reasons, pass counts, the
   * configured clocks. The store redacts by key as a second line of defence, but the
   * reason this helper takes a fixed shape is that a compaction log is read months
   * later by someone asking "why did it stop", not "what did the user say".
   * @param session - the session the pass belongs to.
   * @param event - `compaction/start|finish|partial|error`.
   * @param level - `info` | `warn` | `error`.
   * @param message - one human line; the store truncates it.
   * @param details - structured numbers and names.
   */
  logCompaction(session, event, level, message, details) {
    engineLog({ scope: "session", sessionId: session?.id ?? "unknown", level, event, message, details });
  }
  /**
   * Open a compaction's start entry and return its one-shot settler.
   *
   * A start with no terminal is worse than no start at all: a reader tailing the log
   * cannot tell "the pass is still running" from "the pass died", and every consumer
   * that pairs events must guess. So the pair is enforced by construction — the
   * settler writes at most ONE terminal, whichever exit gets there first, and
   * `runCompactionPasses` calls it from a finally for the exits no hook describes.
   *
   * The terminal vocabulary is fixed: finish (work done), partial (stopped short),
   * error (threw), aborted (cancelled).
   * @param session - the session the pass belongs to.
   * @param message - the start line.
   * @param details - structured start metadata.
   * @returns `{ settle, finish, partial, error, settled }`.
   */
  beginCompactionLog(session, message, details) {
    this.logCompaction(session, "compaction/start", "info", message, details);
    const state = {
      settled: false,
      settle: (event, level, text, extra) => {
        if (state.settled) return false;
        state.settled = true;
        this.logCompaction(session, event, level, text, extra);
        return true;
      }
    };
    state.finish = (text, extra) => state.settle("compaction/finish", "info", text, extra);
    state.partial = (text, extra) => state.settle("compaction/partial", "warn", text, extra);
    state.error = (text, extra) => state.settle("compaction/error", "error", text, extra);
    return state;
  }
  /** Register or dispose the automatic-compaction listeners with the `auto` flag. */
  _syncAuto() {
    const active = this.config.auto === true;
    if (active === this._autoActive) return;
    if (this._autoDisposer !== null) {
      this._autoDisposer();
      this._autoDisposer = null;
    }
    this._autoActive = active;
    if (active) this._autoDisposer = this._registerAutomaticCompaction();
  }
  /**
   * Absorb a live config patch from the panel, without a restart.
   *
   * Two-phase so a rejected value changes nothing: the dry run resolves and
   * returns the commit closure, and only every row having resolved successfully
   * makes the commits fire. Every read in this class is `this.config.key` at
   * decision time, so swapping the reference is the whole mechanism; `auto`
   * additionally re-registers the automatic listeners.
   * @param patch - whitelisted key/value pairs.
   * @param options - `{ dryRun }`; the panel's commit step calls without it.
   * @returns a commit closure when `dryRun` is set, otherwise nothing.
   */
  applyConfig(patch, options = {}) {
    // retainRatio and retainTokens are mutually exclusive in the resolver, so the
    // panel must say which one it means: a patch naming one drops the other from
    // the merged configuration. Without this, switching from ratio to tokens was
    // impossible from the panel — the merge produced both and the resolver threw.
    const next = resolveConfig(mergeCompactionConfig(this.declared, overlayFor("compaction"), patch));
    const commit = () => {
      this.config = next;
      this._syncAuto();
    };
    if (options.dryRun === true) return commit;
    commit();
    return undefined;
  }
  /** Current effective values of the live-tunable keys this row owns. */
  describeLive() {
    const out = {};
    for (const entry of HOT_KEYS) if (entry.surface === "compaction") out[entry.key] = this.config[entry.key];
    return out;
  }
  /**
   * Register automatic between-step pressure, model-switch pressure, and
   * model-request overflow recovery. `compactIfNeeded` and `compactPressure`
   * stay dynamically dispatched so subclass overrides are honored at event time.
   *
   * The five listeners are `dsh-compaction-basic`'s five: pre-step pressure,
   * idle status, the `agent/request` model-switch gate, the session/event
   * overflow bookkeeping, and `agent/request-error` overflow recovery.
   */
  _registerAutomaticCompaction() {
    const { ctx } = this;
    const logResult = (result, trigger) => {
      ctx.logger.info(`compaction (${trigger}): shadowed ${result.shadowedSeqs.length} surface nodes (seqs ${result.shadowedRange.start}-${result.shadowedRange.end}, ~${result.shadowedTokenCount} tokens) with the instant compiler`);
    };
    const disposers = [];
    disposers.push(ctx.on("agent/pre-step", async ({ agent, signal }, next) => {
      if (!signal.aborted) try {
        const result = await this.compactIfNeeded(agent, "pressure", signal);
        if (result !== null) logResult(result, "step pressure");
      } catch (error) {
        if (error instanceof TargetPressureConfigError) {
          // A configuration this engine cannot price is not a transient failure:
          // `resolveCompactSpec` throws BEFORE the pressure gate, so on the
          // pre-step path it raises on EVERY step of every turn, and compaction
          // never runs again for that route until the configuration changes
          // (`retainTokens >= threshold`, or headroom/maxTokens larger than the
          // window — both are reachable from a settings form).
          //
          // The old code returned silently after the FIRST one, so a real
          // misconfiguration switched compaction off permanently behind a single
          // line that was easy to miss, and nothing ever said "switched off".
          // Silence was the defect; a line per step is the noise that produced it.
          // So every occurrence goes to the debug log, and the warning itself
          // repeats on a doubling schedule (1st, 2nd, 4th, 8th, ...) with the
          // suppressed count in it: six lines describe the first sixty steps, and
          // a session that has been unable to compact for thousands of steps keeps
          // saying so instead of falling silent forever.
          const message = describeError(error);
          const suppressed = (this.pressureConfigFaults.get(error.targetKey) ?? 0) + 1;
          this.pressureConfigFaults.set(error.targetKey, suppressed);
          engineDebug(this.config, `step compaction suppressed (${suppressed}x) for ${error.targetKey}: ${message}`);
          if ((suppressed & (suppressed - 1)) === 0) {
            ctx.logger.warn(
              `compaction is switched off by configuration for ${error.targetKey} (${suppressed} suppressed attempt${suppressed === 1 ? "" : "s"}): ${message}. Nothing will be compacted on this route until the configuration is fixed.`
            );
          }
          return next();
        }
        const message = describeError(error);
        ctx.logger.warn(`step compaction failed: ${message}; continuing the turn`);
        // Also to the debug log: ctx.logger.warn is invisible from a headless
        // run's stderr, and "compaction silently never fires" looked exactly
        // like "compaction fired and failed" until this line existed.
        engineDebug(this.config, `step compaction failed: ${message}`);
      }
      return next();
    }));
    // The dispatcher is `agentEvents`, which fuses the subject into the payload:
    // `{ ...payload, agent }` (dsh-agent/lib/index.js:358-376). The emit site passes
    // only `{ status }`, so `agent` is injected here and destructuring it is correct.
    //
    // Do not reach for `ctx.agents.roots()` instead. It filters on
    // `entry.owner === undefined` (dsh-agent/lib/index.js:752), so it drops every
    // agent that has an owner — i.e. essentially all of them. Wrapping this block in
    // a `roots()` loop made four idle passes that were merely suspect into passes
    // that provably never ran, and the `?? []` swallowed the difference.
    disposers.push(ctx.on("agent/status", ({ agent, status }) => {
      if (status !== "idle") return;
      if (agent === undefined) return;
      this.overflowRetries.delete(agent);
      // ── the idle continuation ───────────────────────────────────────────
      // A sweep that stops on its soft target leaves the session still over
      // threshold, and the only thing that used to pick it up was the NEXT
      // pre-step — i.e. the next thing the operator types. lcm-x does not have
      // that gap: its corpus work runs in a bounded background pass, so a
      // partial sweep is finished without a user turn.
      //
      // `idle` is the safe place to do the same here, and it is the signal the
      // base engine already trusts (it clears `overflowRetries` on it): nothing
      // is mid-turn, no request is in flight, so a compaction cannot race a
      // live surface edit. The pass is the SAME automatic path, so every guard
      // still applies — threshold, retained tail, span floor, and its own two
      // clocks. A no-op when the session is under threshold.
      //
      // Deliberately not awaited: `agent/status` is a notification, not a
      // middleware chain, and blocking it would stall whatever the host does
      // next. Failures go to the debug log only — an idle pass that cannot make
      // progress must never surface as an error the operator has to dismiss.
      this._continueOnIdle(agent);
      // Prep is the opposite case to the idle sweep: it runs when the session is
      // still UNDER threshold, so the next crossing has a leaf already written.
      this._prepareNextLeaf(agent);
      // Rollups are time-indexed, not pressure-driven: idle is the only moment they
      // can be built without competing with a request for the model.
      this._maintainRollups(agent);
      // Assertions are derived from checkpoints, so they run after the rollup pass and
      // never compete with it: both are idle-only and both are bounded.
      this._extractAssertions(agent);
    }));
    // A model switch is a pressure event: the next request runs on a DIFFERENT
    // window, and if the new one is smaller the history that comfortably fit the
    // old model no longer fits. basic prices the PROPOSED envelope here (not the
    // durable one), so the decision already uses the new model's capacity, and it
    // requires the history to actually land below the new threshold before the
    // switch is allowed. Failing to get there is reported as a refused switch
    // rather than surfacing later as a provider context-window error mid-turn.
    //
    // `prepend: true` because this listener must observe the config BEFORE any
    // other consumer acts on it: it may still veto the switch.
    disposers.push(ctx.on("agent/request", async ({ agent, signal }, next) => {
      const config = await next();
      const previous = agent.session.requestHeader();
      if (
        signal.aborted ||
        previous === undefined ||
        config.provider === "" ||
        config.model === "" ||
        (previous.config.provider === config.provider && previous.config.model === config.model)
      ) return config;
      try {
        const result = await this.compactPressure(agent, { ...previous, config }, signal, true);
        if (result !== null) logResult(result, "model switch");
      } catch (error) {
        signal.throwIfAborted();
        const message = describeError(error);
        throw new LlmError(
          `Cannot switch to ${config.provider}/${config.model}: context compaction failed: ${message}. The previous request model is preserved; retry or select a model with a larger context window.`,
          "MODEL_SWITCH_COMPACTION_FAILED",
          { cause: error }
        );
      }
      return config;
    }, { prepend: true }));
    disposers.push(ctx.on("session/event", (session, event) => {
      if (event.type !== "assistant/message") return;
      const agent = this.overflowAgents.get(session);
      if (agent !== undefined) this.overflowRetries.delete(agent);
    }));
    disposers.push(ctx.on("agent/request-error", async ({ agent, failure, signal }, next) => {
      if (failure.code !== CONTEXT_WINDOW_EXCEEDED_CODE || signal.aborted) return next();
      this.overflowAgents.set(agent.session, agent);
      const target = routedTarget(agent.session);
      if (target === undefined) return next();
      const policy = resolveTargetPolicy(this.config, target);
      const retries = this.overflowRetries.get(agent) ?? 0;
      if (retries >= policy.maxOverflowRetries) return next();
      const generation = agent.session.surface.replaceGeneration;
      let result;
      try {
        result = await this.compactIfNeeded(agent, "context-overflow", signal);
      } catch (recoveryError) {
        const message = recoveryError instanceof Error ? recoveryError.message : String(recoveryError);
        if (!signal.aborted && agent.session.surface.replaceGeneration > generation) {
          ctx.logger.warn(`context-overflow compaction failed after durable surface progress: ${message}; retrying from the replacement surface`);
          this.overflowRetries.set(agent, retries + 1);
          return { kind: "retry" };
        }
        ctx.logger.warn(`context-overflow compaction failed: ${message}; ${signal.aborted ? "cancellation prevents retry" : "preserving the original request error"}`);
        return next();
      }
      if (signal.aborted || agent.session.surface.replaceGeneration <= generation) return next();
      if (result !== null) logResult(result, "context overflow recovery");
      this.overflowRetries.set(agent, retries + 1);
      return { kind: "retry" };
    }));
    return () => {
      for (const dispose of disposers) {
        try {
          dispose();
        } catch {
          /* a failing listener teardown must not break the disposal sweep */
        }
      }
    };
  }
  /**
   * Resolve the TARGET length for one LLM leaf summary.
   *
   * This is the number written into the instruction ("aim for roughly N tokens").
   * It is NOT the request ceiling: `summarizeLeaf` sends `max(4096, 2 x target)`,
   * because leaving the ceiling unset handed control to the provider's own smaller
   * default and responses were cut before the sections finished. The name keeps its
   * historical spelling because it is also the config key it delegates to
   * (`maxTokens`), which still sets the target.
   * @param shadowedTokenCount - tokens in the span being replaced.
   * @returns the summary target length (`summaryRatio` of the span, clamped).
   */
  effectiveMaxTokens(shadowedTokenCount) {
    return resolveSummaryBudget(this.config, shadowedTokenCount);
  }
  /**
   * Summarize one priced region with a model call.
   *
   * This is the sole delta over `dsh-lcm`: where the instant
   * backend runs a deterministic verbatim compiler, this backend asks the model
   * for a structured summary. Everything around it — range selection, the
   * durable transaction, the shrink guarantee, the `seq N` pointers and the
   * `lcm_expand` recovery path — is unchanged, so the summary is a lossy *view*
   * over a lossless log rather than the last copy of the history.
   *
   * @param prepared - priced selection snapshot (selection, session, pricing).
   * @param agent - supplies the routed model and session.
   * @param signal - optional cancellation forwarded to the summarizer.
   * @returns one entry holding the summary, plus provenance and stats.
   */
  async compile(prepared, agent, signal) {
    signal?.throwIfAborted();
    const budget = this.effectiveMaxTokens(prepared.shadowedTokenCount);
    engineDebug(
      this.config,
      `summarize span=${prepared.shadowedSeqs.length} seqs=${prepared.shadowedSeqs[0]}-${prepared.shadowedSeqs[prepared.shadowedSeqs.length - 1]} shadowedTokens=${prepared.shadowedTokenCount} budget=${budget}`
    );
    // The hard bound is the shadowed span itself: a summary at least as long as
    // the text it replaces cannot survive the shrink guarantee in `region.js`,
    // so measuring the body against it is the cheapest honest pre-check. It is
    // deliberately NOT the framed comparison: framing adds a header, an intro
    // line and the retention footer, none of which the summarizer can control,
    // so gating on framed tokens would retry summaries that are already fine and
    // still fail the ones framing alone sinks.
    // The gate this pre-check stands in for is stated in ROUTE prices
    // (`region.js` compares the framed replacement against
    // `prepared.shadowedRouteTokenCount`), so the limit must be the same number;
    // `prepared.shadowedTokenCount` is the heuristic shadow price the token
    // meter folds and is not the comparison basis. The fallback keeps a
    // caller-shaped `prepared` (one carrying only the shadow price) working.
    const limit = prepared.shadowedRouteTokenCount ?? prepared.shadowedTokenCount;
    let result;
    // Named in the entry header rather than only in the body: the body is subject to
    // the truncation rung, so a label that lives in the first lines can be cut. The
    // header always survives.
    let usedDeterministic = false;
    // Who wrote the record and under what cap. `identity` stays undefined unless
    // the deterministic rung has to answer for the body (no model did); the
    // ceiling is the cap the producing call SENT, which is not the instruction
    // target and is absent when no call produced the body at all.
    let identity;
    let sentCeiling;
    // A prepared leaf, if the background pass already computed this exact span on
    // this exact route. Taking it removes one model call from the foreground and
    // the summary it carries was written by the same summarizer under the same
    // instruction — the only thing that changed is WHEN it was paid for.
    const prepKey = this.config.backgroundLeafPrep === true
      ? preparedLeafKey(prepared, resolveSummarizationTarget(this.config, agent))
      : undefined;
    const preparedResult = prepKey === undefined ? undefined : this.leafPrep.take(prepKey);
    try {
      result = preparedResult ?? await summarizeLeaf(this.ctx, this.config, prepared, agent, budget, signal);
      if (preparedResult !== undefined) engineDebug(this.config, `summarize used a prepared leaf span=${prepared.shadowedSeqs.length} (${this.leafPrep.describe()})`);
      // The cap the call actually SENT. It is no longer always the base ceiling:
      // an empty response escalates it (see `ceilingFor`), and the record has to
      // name the number in force or an operator judging "could this have been cut
      // off?" reads the wrong one.
      sentCeiling = result.maxTokens ?? requestCeilingTokens(budget);
        // A checkpoint with no (seq N) is a dead end. Retry once demanding the
        // anchor section; if the model still writes prose, fall through to the
        // deterministic index, which carries every node and says so.
        // A short span is expandable node by node from the header alone; a long one
        // is not, so the pointer requirement only binds where it matters.
        if ((prepared.shadowedTokenCount ?? 0) >= 4096 && !hasAnchorPointer(summaryTextOf(result))) {
          engineDebug(this.config, 'summarize produced no (seq N) pointer; retrying with anchor-only instruction span=' + prepared.shadowedSeqs.length);
          result = await summarizeLeaf(this.ctx, this.config, prepared, agent, budget, signal, ANCHOR_ONLY_SUFFIX);
          sentCeiling = result.maxTokens ?? sentCeiling;
          if (!hasAnchorPointer(summaryTextOf(result))) {
            // Keep the prose AND guarantee a route back. Measured on disk, a
            // model answering in the host format (## Primary Request Intent)
            // left 1 849 nodes / 533 961 tokens as 7 947 characters with zero
            // (seq N): the words survived, the ability to page back did not.
            // The index goes FIRST because the truncation rung below keeps
            // the head of the body.
            const indexBudget = Math.max(96, Math.floor(budget / 2));
            const index = `[DETERMINISTIC anchor index: the model prose below carried no (seq N) pointer]\n${truncateToBudget(deterministicCheckpoint(prepared, indexBudget), indexBudget)}`;
            const proseBudget = Math.max(0, (limit > 0 ? limit : budget + indexBudget) - headerTokens(prepared, indexBudget) - estimateEntryTokens(index));
            const prose = truncateToBudget(summaryBodyOf(result), proseBudget);
            result = { ...result, summary: [{ type: "text", text: prose.length > 0 ? index + "\n\n" + prose : index }] };
          }
        }
    } catch (error) {
      // Two codes are summariser OUTCOMES rather than transport failures: an empty
      // response and a response cut at the provider's cap. A rate limit, a timeout
      // or an abort is neither, and must keep propagating so the harness can route
      // or retry instead of quietly accepting a degraded body.
      if (error?.code !== "SUMMARY_EMPTY" && error?.code !== "MAX_TOKENS") throw error;
      // lcm-x's ladder does not surface an empty summary either:
      // when L1 and L2 both come back empty it falls through to deterministic
      // truncation, whose documented property is "guaranteed convergence". Our
      // version threw after emptySummaryRetries, which meant a model that answered
      // with reasoning only - observed twice in one subagent run - turned into a
      // failed compaction and an unusable span.
      //
      // The deterministic body is built from the span itself, so it cannot be empty
      // and cannot be longer than the budget.
      // Built to the *target*, then put through the same truncation rung as an
      // over-long model body: the shrink gate compares against the span, and a
      // small span makes the target larger than the bound.
      usedDeterministic = true;
      // The record still has to name a route. Nothing model-authored is left to
      // name, so the honest value is the target this rung resolved and tried:
      // `compaction/summary.provider|model` are REQUIRED non-empty strings, and a
      // payload with `undefined` in them cannot be appended at all — measured,
      // `snapshotJsonValue({provider: undefined, model: "m"})` rejects the whole
      // payload, so the commit threw after `compaction/start` had landed and the
      // surface never shrank. The entry header already labels the body
      // "DETERMINISTIC fallback, not a model summary", so naming the route does
      // not claim authorship. No ceiling is recorded: no call produced this body.
      identity = resolveSummarizationTarget(this.config, agent);
      const headroom = Math.max(32, limit - headerTokens(prepared, budget));
      const fallback = truncateToBudget(deterministicCheckpoint(prepared, budget), headroom);
      engineDebug(this.config, `summarize escalated to deterministic body after empty responses tokens=${estimateEntryTokens(fallback)} shadowed=${limit}`);
      result = { summary: [{ type: "text", text: fallback }] };
    }
    signal?.throwIfAborted();
    let text = summaryBodyOf(result);
    let tokens = estimateEntryTokens(text);
    // `limit > 0` keeps the degenerate zero-token span on its historical path:
    // the shrink gate rejects it either way, and a retry there would only add a
    // full-price call to a guaranteed failure.
    if (limit > 0 && tokens >= limit) {
      engineDebug(this.config, `summarize oversize body=${tokens} >= shadowed=${limit} target=${budget}: retrying once with a hard length bound`);
      // Exactly one retry: the second attempt either fits or the failure is
      // reported with both numbers. No loop — a model that overruns twice on a
      // restated hard bound is not going to fit on attempt four, and every
      // attempt is a full-price call.
      // Level 2 — aggressive: half the budget and a bullet-point shape. lcm-x
      // calls this the aggressive rung of its three-level escalation
      // (escalation.py: "Level 2 (Aggressive): LLM bullet-point summary at half
      // the token budget").
      const aggressiveBudget = Math.max(128, Math.floor(budget / 2));
      result = await summarizeLeaf(this.ctx, this.config, prepared, agent, aggressiveBudget, signal, hardShrinkConstraint(tokens, limit));
      sentCeiling = requestCeilingTokens(aggressiveBudget);
      signal?.throwIfAborted();
      text = summaryBodyOf(result);
      tokens = estimateEntryTokens(text);
      if (tokens >= limit) {
        // Level 3 — deterministic truncation, no model call, guaranteed to
        // converge. lcm-x: "Level 3 (Fallback): Deterministic truncation — no LLM,
        // guaranteed convergence", and its invariant is to prefer degraded
        // coverage over failure. Our previous behaviour threw SUMMARY_NOT_SHRINKING
        // here, which turned "the model wrote too much" into "the compaction fails"
        // and repeated on every step. The anchor section is emitted FIRST precisely
        // so that truncation costs the narrative and keeps the pointers.
        // The checkpoint header below is prepended to this body, so the body must
        // leave room for it or the entry lands over the bound again.
        text = truncateToBudget(text, Math.max(32, limit - headerTokens(prepared, tokens)));
        tokens = estimateEntryTokens(text);
        engineDebug(this.config, `summarize escalated to deterministic truncation tokens=${tokens} shadowed=${limit} (degraded coverage, not a failure)`);
      } else {
        engineDebug(this.config, `summarize aggressive retry done tokens=${tokens} shadowed=${limit}`);
      }
    }
    const entries = [
      {
        seq: prepared.shadowedSeqs[0],
        // The header names both recovery paths. Anchors in the body carry their
        // own `(seq N)`, so the common case is one lcm_expand call; a fact the
        // checkpoint never listed is still findable with lcm_search. Saying only
        // "restore with lcm_expand" left the model guessing which seq to name.
        text: `[lcm leaf summary${usedDeterministic ? " · DETERMINISTIC fallback, not a model summary" : ""} · ${prepared.shadowedSeqs.length} nodes · seqs ${prepared.start}-${prepared.end} · ~${prepared.shadowedTokenCount} → ~${tokens} tokens · anchors below carry (seq N): restore with lcm_expand, or find anything else with lcm_search]\n${text}`,
        kind: "checkpoint"
      }
    ];
    engineDebug(this.config, `summarize done tokens=${tokens} ratio=${(prepared.shadowedTokenCount / Math.max(1, tokens)).toFixed(2)}`);
    return {
      entries,
      stats: {
        nodes: prepared.shadowedSeqs.length,
        entries: 1,
        toolCalls: 0,
        toolResults: 0,
        images: 0,
        documents: 0,
        reasoningElided: 0,
        noiseElided: 0,
        checkpoints: 1,
        tokens,
        elidedToolRows: 0,
        elidedRows: 0
      },
      capped: false,
      // `??` rather than a ternary on `usedDeterministic`: the identity is a
      // property of the body that was actually kept, not of the branch taken.
      provider: result.provider ?? identity?.provider,
      model: result.model ?? identity?.model,
      maxTokens: sentCeiling,
      usage: result.usage,
      rawOutput: result.rawOutput
    };
  }
  /**
   * Mine the checkpoints that have no assertions yet. lcm-x's
   * `assertion_extraction_enabled`, off by default.
   *
   * A checkpoint is prose, so "which host did we flash and when" is a reading
   * comprehension task over a paragraph. An assertion is the same fact as a triple
   * with the seq it came from, which makes that question a scan over short rows and
   * keeps the citation: every row names the checkpoint that `lcm_expand` can open.
   *
   * Bounded on both axes like the reference (`assertion_max_sources_per_pass: 4`,
   * `assertion_extraction_timeout_seconds: 30`), and it stamps the deadline into the
   * abort signal so a slow model cannot hold the pass open past its budget.
   * @param agent - the agent that just went idle.
   */
  _extractAssertions(agent) {
    if (this.config.assertionExtraction !== true) return;
    const session = agent?.session;
    if (session === undefined) return;
    if (this.assertionPasses.has(session.id)) return;
    this.assertionPasses.add(session.id);
    void (async () => {
      try {
        const mined = readMined(this.config.assertionDir, session.id);
        const pending = unminedCheckpoints(sessionEvents(session), mined).slice(0, this.config.assertionMaxSourcesPerPass);
        if (pending.length === 0) return;
        const deadline = AbortSignal.timeout(this.config.assertionTimeoutSeconds * 1000);
        let extracted = 0;
        for (const event of pending) {
          if (deadline.aborted) break;
          const body = (event.data?.summary ?? []).map((block) => block.text ?? "").join("");
          if (body.trim().length === 0) continue;
          // Same shape as the rollup path and for the same reason: a checkpoint seq is
          // not a message event, so the body has to travel as a DOCUMENT.
          const prepared = {
            session,
            documents: [{ seq: event.seq, text: body }],
            shadowedSeqs: [event.seq],
            shadowedTokenCount: estimateEntryTokens(body),
            start: event.seq,
            end: event.seq
          };
          const result = await summarizeLeaf(this.ctx, this.config, prepared, agent, 1024, deadline, undefined,
            buildAssertionInstruction(event.seq));
          const rows = parseAssertions(summaryBodyOf(result), event.seq);
          appendAssertions(this.config.assertionDir, session.id, rows);
          // An empty extraction is a real answer, so it is recorded in the LEDGER,
          // not as a sentinel row: a fake fact in the store would surface in every
          // search, and leaving the seq unrecorded would pay for the same nothing on
          // every idle.
          markMined(this.config.assertionDir, session.id, event.seq, rows.length);
          extracted += 1;
        }
        if (extracted > 0) engineDebug(this.config, `assertions mined from ${extracted} checkpoint(s)`);
      } catch (error) {
        engineDebug(this.config, `assertion pass skipped: ${error instanceof Error ? error.message : String(error)}`);
      } finally {
        this.assertionPasses.delete(session.id);
      }
    })();
  }

  /**
   * Build the day rollups that are missing or stale, bounded by the two knobs
   * lcm-x uses: `rollupBuildsPerPass` and `rollupMaintenanceBudgetMs`.
   *
   * A checkpoint has no time semantics: its seq range describes WHICH span it
   * replaced, not when the work happened. So "what did we do on the 11th" cannot be
   * answered by walking the DAG — it needs a view over a time slice, which is what
   * this builds and stores in `rollupDir`.
   *
   * Off is available (`temporalRollups: false`) but the default is on, matching
   * `temporal_rollups_enabled: bool = True`. The pass is bounded on both axes, so
   * "on" costs at most two calls and five seconds per idle, only when a day is
   * actually new or its checkpoints changed.
   * @param agent - the agent that just went idle.
   */
  _maintainRollups(agent) {
    if (this.config.temporalRollups !== true) return;
    const session = agent?.session;
    if (session === undefined) return;
    if (this.rollupPasses.has(session.id)) return;
    this.rollupPasses.add(session.id);
    const startedAt = Date.now();
    void (async () => {
      try {
        const planned = planDayRollups(sessionEvents(session));
        if (planned.length === 0) return;
        const stored = readRollups(this.config.rollupDir, session.id);
        const pending = pendingRollups(planned, stored);
        if (pending.length === 0) return;
        const header = session.requestHeader();
        const target = header?.config;
        if (target === undefined || target.provider.length === 0 || target.model.length === 0) return;
        let built = 0;
        for (const day of pending) {
          if (built >= this.config.rollupBuildsPerPass) break;
          if (Date.now() - startedAt >= this.config.rollupMaintenanceBudgetMs) break;
          const budget = Math.min(this.config.rollupDailyTargetTokens, this.config.rollupDailyMaxTokens);
          // The bodies go in as DOCUMENTS. A checkpoint seq is not a message event,
          // so deriving the prompt from seqs produced zero messages and this pass
          // threw on every idle without ever writing a file.
          const documents = [];
          for (const entry of day.entries) {
            const event = session.eventAt?.(entry.seq);
            const text = (event?.data?.summary ?? []).map((block) => block.text ?? "").join("");
            if (text.trim().length > 0) documents.push({ seq: entry.seq, text });
          }
          if (documents.length === 0) continue;
          const prepared = {
            session,
            documents,
            shadowedSeqs: day.entries.map((entry) => entry.seq),
            shadowedTokenCount: day.tokens,
            start: day.entries[0].seq,
            end: day.entries[day.entries.length - 1].seq
          };
          const result = await summarizeLeaf(this.ctx, this.config, prepared, agent, budget, undefined, undefined,
            buildRollupInstruction(day.periodStart, budget));
          const text = summaryBodyOf(result).trim();
          if (text.length === 0) continue;
          // A body that is not a chronology is not a rollup. Measured failure: a
          // 3 070-token day came back as "I'll start by locating the checkpoint
          // bodies." — 14 tokens, and nothing downstream noticed because the store
          // accepted any non-empty text.
          //
          // Not stored, and not marked built either: `pendingRollups` decides that
          // from the fingerprint, so leaving the day unwritten means the next idle
          // retries it. That is the right answer for a bad answer — a retry costs
          // one call, and storing prose costs every future reader.
          if (!isChronology(text)) {
            engineDebug(this.config, `rollup rejected ${day.periodStart}: answer is not a chronology (${text.length} chars)`);
            continue;
          }
          appendRollup(this.config.rollupDir, session.id, buildRollupRecord(day, text));
          built += 1;
          engineDebug(this.config, `rollup built ${day.periodStart} seqs=${prepared.shadowedSeqs.length} source=${day.tokens}`);
        }
      } catch (error) {
        engineDebug(this.config, `rollup pass skipped: ${error instanceof Error ? error.message : String(error)}`);
      } finally {
        this.rollupPasses.delete(session.id);
      }
    })();
  }

  /**
   * Pre-compute the leaf the NEXT compaction would need, while the session is idle
   * and still below its threshold. lcm-x's `background_leaf_prep_enabled`, off by
   * default.
   *
   * The point is the clock, not the tokens: a sweep is bounded at 60 s soft / 120 s
   * hard, and one leaf costs ~17 s, so a crossing spends its entire budget writing
   * summaries it could have written earlier. Preparing one leaf ahead means the
   * next crossing promotes it and spends its clock on the leaf AFTER that.
   *
   * Refuses to run over threshold: there a sweep is already owed, and pre-computing
   * a leaf would compete with the pass that is supposed to commit it.
   *
   * Never throws — the caller is a status notification with no turn to fail.
   * @param agent - the agent that just went idle.
   */
  _prepareNextLeaf(agent) {
    if (this.config.backgroundLeafPrep !== true) return;
    if (!this.leafPrep.hasCapacity) return;
    const session = agent?.session;
    if (session === undefined) return;
    // One prep at a time per session: two would select the same leaf and pay twice.
    if (this.prepPasses.has(session.id)) return;
    this.prepPasses.add(session.id);
    void (async () => {
      try {
        const header = session.requestHeader();
        const target = header?.config;
        if (target === undefined || target.provider.length === 0 || target.model.length === 0) return;
        const policy = resolveTargetPolicy(this.config, target);
        const info = await this.ctx.llm.resolveModelInfo(target.provider, target.model);
        const context = info.context;
        if (context === undefined) return;
        const spec = resolveCompactSpec(policy, context.contextWindow, reservedCompletionTokens(header, info.defaultMaxTokens));
        const measurement = this.ctx.tokenMeter.measure(session, header);
        // Over threshold means a sweep is owed; leave the leaf for it.
        if (measurement.totalTokens >= spec.thresholdTokens) return;
        const range = selectCompactableRange(session, measurement, spec.retainTokens, this.config.summaryFloorTokens, this.config.leafSpanTokens, this.config.condensationFanin);
        if (range === null) return;
        // The same two steps `compactSurfaceRegion` takes before it compiles, minus
        // the transaction: this pass writes nothing, it only pays for a summary the
        // foreground may later promote.
        const selection = validateSurfaceRegion(session, range.start, range.end);
        const prepared = prepareCompaction(this.regionDependencies(), session, selection);
        if (prepared === null) return;
        const route = resolveSummarizationTarget(this.config, agent);
        const key = preparedLeafKey(prepared, route);
        if (this.leafPrep.has(key)) return;
        const budget = this.effectiveMaxTokens(prepared.shadowedTokenCount);
        const result = await summarizeLeaf(this.ctx, this.config, prepared, agent, budget, undefined);
        // The same guard the foreground applies: a body at least as long as the span
        // cannot survive the shrink gate, so caching it would only turn a paid call
        // into a paid call plus a wasted slot.
        const kept = estimateEntryTokens(summaryBodyOf(result));
        if (kept <= 0 || kept >= prepared.shadowedTokenCount) {
          engineDebug(this.config, `prep discarded a body that cannot shrink kept=${kept} span=${prepared.shadowedTokenCount}`);
          return;
        }
        this.leafPrep.put(key, result);
        engineDebug(this.config, `prep stored a leaf seqs=${range.start}-${range.end} kept=${kept} (${this.leafPrep.describe()})`);
      } catch (error) {
        engineDebug(this.config, `prep skipped: ${error instanceof Error ? error.message : String(error)}`);
      } finally {
        this.prepPasses.delete(session.id);
      }
    })();
  }

  /**
   * Continue a sweep that stopped on its soft target, once the agent is idle.
   *
   * The soft target exists so a leaf never overruns the hard ceiling, which means
   * a sweep deliberately stops with the session still over threshold. Before this,
   * the only thing that resumed it was the next `agent/pre-step` — i.e. the
   * operator typing something. lcm-x has no such gap: its corpus maintenance runs
   * in a bounded background pass, so a partial sweep finishes without a user turn.
   *
   * `idle` is the safe moment here. It is the signal the base engine already
   * trusts (it clears `overflowRetries` on it), nothing is mid-turn and no request
   * is in flight, so a compaction cannot race a live surface edit. The pass is the
   * SAME automatic path, so every guard still applies: threshold, retained tail,
   * span floor, its own two clocks. Under threshold it is a no-op that returns
   * before any model call.
   *
   * Not awaited by the caller: `agent/status` is a notification, not middleware.
   * One in-flight pass per session, because a second one would only re-measure the
   * same surface and lose the race to the first.
   * @param agent - the agent that just went idle.
   */
  _continueOnIdle(agent) {
    const id = agent?.session?.id;
    if (id === undefined) return;
    if (this.idlePasses.has(id)) return;
    this.idlePasses.add(id);
    // A detached promise, so the host's idle handling is never blocked. The
    // catch is the only place an idle failure can go: there is no turn to fail.
    void (async () => {
      try {
        const result = await this.compactIfNeeded(agent, "pressure", undefined);
        if (result !== null) {
          this.ctx.logger.info(
            `compaction (idle): shadowed ${result.shadowedSeqs.length} surface nodes (seqs ${result.shadowedRange.start}-${result.shadowedRange.end}, ~${result.shadowedTokenCount} tokens)`
          );
        }
      } catch (error) {
        // Under threshold, misconfigured, or nothing compactable: all of these are
        // ordinary answers to "is there work?", and none of them is worth an error
        // the operator has to dismiss. The debug log keeps them findable.
        engineDebug(this.config, `idle compaction skipped: ${error instanceof Error ? error.message : String(error)}`);
      } finally {
        this.idlePasses.delete(id);
      }
    })();
  }

  /**
   * Compact for replayed step-boundary pressure or one provider-confirmed
   * context overflow. Both triggers price the latest durable routed request
   * envelope; overflow bypasses the normal threshold and retained-tail policy
   * so it can force one useful balanced reduction.
   * @param agent - agent whose latest durable routed request is measured.
   * @param trigger - normal step-boundary pressure or context-overflow recovery.
   * @param signal - live turn cancellation signal forwarded to the compile.
   * @returns the latest compaction result, or `null` when none ran.
   */
  async compactIfNeeded(agent, trigger, signal) {
    const target = routedTarget(agent.session);
    engineDebug(this.config, `compactIfNeeded trigger=${trigger} target=${target === undefined ? "none" : target.provider + "/" + target.model} auto=${String(this.config.auto)}`);
    if (target === undefined) return null;
    switch (trigger) {
      // The durable envelope IS the proposed envelope for a step boundary.
      case "pressure": {
        // A session returning after a long silence re-sends its whole prefix to
        // a cache that has already expired, so the first request of the
        // returning turn is the one moment where replacing that prefix is free.
        // This is the engine's only cache-shaped decision, and the only event it
        // can take it on: the gap since the last `turn/end`.
        //
        // lcm-x has no equivalent - its clocks are duration budgets inside a
        // pass (`compaction.py:66`, `engine.py:2127`), and the one key that
        // once promised cache-friendliness was removed in v0.30.0 and is now
        // ignored with a warning (`engine.py:762-766`).
        if (this.shouldSweepOnIdle(agent.session, signal)) {
          return this.compactPressure(agent, agent.session.requestHeader(), signal, false, { force: true });
        }
        return this.compactPressure(agent, agent.session.requestHeader(), signal, false);
      }
          case "context-overflow": {
      const meter = this.ctx.tokenMeter;
      const prune = this.ctx.get("toolResultPruner");
      let measurement = meter.measure(agent.session);
      if (prune !== undefined) {
        prune.pruneSession(agent.session);
        measurement = meter.measure(agent.session);
      }
      /*
       * Overflow recovery must bound every leaf by the same span cap the
       * pressure path uses. A span larger than the summarizer can read gets
       * clipped upstream without an error, so the checkpoint is written from a
       * fraction of the span it then replaces and the rest is unrecoverable.
       * Measured: one leaf shadowed 798 nodes / 562 436 priced tokens while the
       * call reported 94 089 input tokens, and a 6 746-character checkpoint
       * replaced that entire span. Remove the surface in bounded leaves until
       * it is under the window, or until a pass stops making progress.
       */
      let last = null;
      for (let pass = 0; pass < this.config.fullSweepMaxPasses; pass += 1) {
        const range = selectCompactableRange(
          agent.session,
          measurement,
          0,
          this.config.summaryFloorTokens,
          this.config.leafSpanTokens,
          this.config.condensationFanin,
        );
        if (range === null) break;
        last = await this.compactRegion(range.start, range.end, agent, signal);
        const next = meter.measure(agent.session);
        if (next.totalTokens >= measurement.totalTokens) break;
        measurement = next;
      }
      return last;
    }
/* v8 ignore next -- closed-union exhaustiveness guard */
      default: assertNever(trigger, "compaction trigger");
    }
  }
  /**
   * (Re)arm the nightly timer.
   *
   * A timer beside a mutable config has one failure mode worth designing out:
   * its delay is computed from `nightlyHour` at arm time, so a panel edit to
   * that key would otherwise land only after a restart. The timer counts down to
   * the hour it read when it armed and re-arms from the current config after
   * every fire, so a changed hour takes effect within one day.
   */
  armNightlySweep() {
    if (typeof setTimeout !== "function") return;
    if (this.nightlyTimer !== null) clearTimeout(this.nightlyTimer);
    const timer = setTimeout(() => {
      this.nightlyTimer = null;
      void this.runNightlySweep()
        .catch((error) => engineDebug(this.config, `nightly sweep failed: ${describeError(error)}`))
        .finally(() => this.armNightlySweep());
    }, nightlyDelayMs(Date.now(), this.config.nightlyHour));
    // A background chore must never be the reason this process stays alive.
    if (typeof timer.unref === "function") timer.unref();
    this.nightlyTimer = timer;
  }
  /**
   * Compact the sessions that went quiet inside the idle window.
   *
   * Each one is resumed through `agents.resume`, compacted with the same manual
   * sweep `/compact` runs, and disposed immediately: the session store must not
   * keep a session open that nobody has on screen. A session with a live agent
   * is skipped — it is in use, and resuming it would race the conversation.
   *
   * Every failure is contained per session: one unreadable log must not cancel
   * the rest of the pass.
   *
   * @returns the per-session outcome, or null when the pass did not run.
   */
  async runNightlySweep() {
    if (!this.config.nightlySweep) return null;
    if (this.nightlyRunning) return null;
    const agents = this.ctx.get("agents");
    if (agents === undefined || typeof agents.resume !== "function") {
      engineDebug(this.config, "nightly sweep skipped: no agents service to resume sessions with");
      return null;
    }
    const picked = selectIdleSessions(sessionFiles(), nightlyOptions(this.config, Date.now()));
    if (picked.length === 0) {
      engineDebug(this.config, "nightly sweep: no session inside the idle window");
      return null;
    }
    this.nightlyRunning = true;
    const swept = [];
    try {
      for (const entry of picked) {
        if (typeof agents.get === "function" && agents.get(entry.id) !== undefined) continue;
        let handle = null;
        try {
          handle = await agents.resume({ resumeSessionId: entry.id });
          const result = await this.compactNow(handle.agent, new AbortController().signal, undefined);
          swept.push({ id: entry.id, compacted: result !== null });
          engineDebug(this.config, `nightly sweep ${entry.id}: ${result === null ? "nothing worth compacting" : "compacted"}`);
        } catch (error) {
          engineDebug(this.config, `nightly sweep ${entry.id} failed: ${describeError(error)}`);
        } finally {
          if (handle !== null) await handle.dispose().catch(() => undefined);
        }
      }
    } finally {
      this.nightlyRunning = false;
    }
    return swept;
  }
  /**
   * Whether this request is the first one after an idle gap long enough to
   * justify a sweep, and record the decision so the gap is decided once.
   *
   * The gap is measured from the newest `turn/end` in the log: that is the
   * instant the session stopped being used, and it does not move while the
   * returning turn runs. Without the record, every step of the returning turn
   * would re-take the decision, and a sweep that found nothing worth compacting
   * would re-run the whole evaluation on each step.
   *
   * @param session - session whose log carries the turn boundaries.
   * @param signal - live turn signal; an aborted turn never starts a sweep.
   * @returns true when the caller should sweep before this request.
   */
  shouldSweepOnIdle(session, signal) {
    if (this.config.idleCompact !== true) return false;
    const thresholdMs = this.config.idleCompactSeconds * 1000;
    if (thresholdMs <= 0) return false;
    if (signal?.aborted === true) return false;
    const events = sessionEvents(session);
    let lastTurnEnd = null;
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index];
      // A checkpoint written after the newest turn/end means this idle window
      // has already been compacted — by an earlier step, or by a nightly sweep
      // that ran while the session was closed. Sweeping again would pay for a
      // prompt that no longer holds anything the last pass left behind.
      if (isCheckpointSource(event?.data?.message?.source) === true) return false;
      if (event?.type === "turn/end" && typeof event.time === "number") {
        lastTurnEnd = event.time;
        break;
      }
    }
    if (lastTurnEnd === null) return false;
    const gapMs = Date.now() - lastTurnEnd;
    if (gapMs < thresholdMs) return false;
    if (this.idleSweptAt.get(session.id) === lastTurnEnd) return false;
    this.idleSweptAt.set(session.id, lastTurnEnd);
    engineDebug(this.config, `idle sweep: gap=${Math.round(gapMs / 1000)}s >= ${this.config.idleCompactSeconds}s`);
    return true;
  }
  /**
   * Compact one PROPOSED request envelope down below its own pressure threshold.
   *
   * The envelope is a parameter because a model switch has to be priced on the
   * config the next request would actually use — the durable header still
   * describes the previous model. `dsh-compaction-basic` has this same split
   * (`compactIfNeeded` for the durable envelope, `compactPressure` for a
   * proposed one); only the span floor and the summary target are ours.
   *
   * @param agent - agent whose session is measured and compacted.
   * @param header - the request envelope to price; `undefined` when none exists.
   * @param signal - live turn cancellation signal.
   * @param requireBelowThreshold - when true, failing to reach the threshold is an
   *   ERROR rather than a quiet `null`: a refused model switch must report why.
   * @returns the last compaction result, or `null` when nothing was needed.
   */
  async compactPressure(agent, header, signal, requireBelowThreshold, { force = false } = {}) {
    const target = header?.config;
    if (target === undefined || target.provider.length === 0 || target.model.length === 0) return null;
    const policy = resolveTargetPolicy(this.config, target);
    const meter = this.ctx.tokenMeter;
    let measurement = meter.measure(agent.session);
    const prune = this.ctx.get("toolResultPruner");
    const info = await this.ctx.llm.resolveModelInfo(target.provider, target.model, signal);
    const context = info.context;
    assertNoActiveCompaction(agent.session, "automatic pressure compaction");
    const targetKey = `${target.provider}/${target.model}`;
    if (context === undefined) throw new TargetPressureConfigError(targetKey, `compaction-lcm: no context capacity for ${targetKey}; configure contextWindow on that adapter model`);
    // basic's exact reservation: the routed request's own output budget must not
    // be counted as available message space. It is read off the envelope being
    // priced, so a model switch reserves the NEW model's completion budget.
    const spec = resolveCompactSpec(policy, context.contextWindow, reservedCompletionTokens(header, info.defaultMaxTokens));
    // The route priced successfully, so any previous config fault on it is over:
    // the suppression counter is "consecutive failures", which is what makes the
    // pre-step warning schedule restart from 1 after a fix.
    this.pressureConfigFaults.delete(`${target.provider}/${target.model}`);
    // Observability for the one decision that silently does nothing: G6 asks for a
    // state surface, and "compaction never fired" was indistinguishable from
    // "compaction fired and failed" without this line.
    engineDebug(
      this.config,
      `pressure: measured=${measurement.totalTokens} threshold=${spec.thresholdTokens} window=${context.contextWindow} retain=${spec.retainTokens} required=${String(requireBelowThreshold)}`
    );
    if (!force && measurement.totalTokens < spec.thresholdTokens) return null;
    if (prune !== undefined) {
      prune.pruneSession(agent.session);
      measurement = meter.measure(agent.session);
    }
    if (!force && measurement.totalTokens < spec.thresholdTokens) {
      // Below the gate: whatever stalled is irrelevant now, and the next crossing
      // must be evaluated fresh.
      this.stallBySession.delete(agent.session.id);
      return null;
    }
    // lcm-x holds a stalled session instead of re-deciding it on every step:
    // `_no_progress_hold` is a monotonic deadline, and while it is armed
    // `should_compress` returns False before any work happens ("never latches; it
    // ends at its time, a stored leaf clears it"). We simply re-ran the whole
    // evaluation every step and logged the same decline each time - which is why
    // "over threshold with nothing worth compacting" looked like a hang.
    //
    // The hold is released by any of three real changes: a stored checkpoint, the
    // session growing by another leaf's worth (new material to compact), or the
    // deadline expiring.
    const stall = this.stallBySession.get(agent.session.id);
    if (stall !== undefined && !requireBelowThreshold && !force) {
      const grew = measurement.totalTokens >= stall.tokens + this.config.leafSpanTokens;
      if (!grew && Date.now() < stall.until) return null;
      this.stallBySession.delete(agent.session.id);
    }
    // ── lcm-x's threshold full sweep ──────────────────────────────────────
    // A crossing is a SWEEP, not a single leaf. Measured on a real 1M-window
    // session (807 187 tok = 80.7%): one leaf of 24 000 landed at 783 136
    // (78.3%), the very next cross released another, and the session stayed
    // welded to the threshold paying one full model call per 2.4% of window.
    //
    // The reference backend (`threshold_full_sweep_enabled`, default True) raises
    // its leaf-pass budget to 12 on a crossing and runs until the raw backlog
    // outside the fresh tail is drained — not until the threshold is merely
    // re-cleared. The total work to move a 650k span is the same either way; the
    // difference is that a sweep pays it once instead of spreading it over 27
    // crossings, each of which leaves the session sitting at ~80% and therefore
    // paying an 800k-token prompt on EVERY request in between.
    //
    // A manual request keeps the retry budget: `requireBelowThreshold` is a model
    // switch that must report why it cannot admit the new model, and "the sweep
    // stopped after its pass budget" is not that answer.
    const sweep = (this.config.thresholdFullSweep || force) && !requireBelowThreshold;
    const passBudget = sweep ? this.config.fullSweepMaxPasses : spec.compactionRetries + 1;
    // Passes are not a spend guard on their own when a pass is slow: twelve
    // 30-second leaves is six minutes inside one step, and the session is blocked
    // for all of it. lcm-x bounds the same sweep by wall clock and records a
    // partial stop so the next turn continues; so does this.
    const sweepStart = Date.now();
    // `usableDeadline`, not the raw ceiling: lcm-x computes
    // `t0 + hard - finalize_reserve` and reserves that slice for the commit and
    // the re-measure that follows the last leaf. Without it the hard clock is a
    // promise the loop cannot keep — a leaf admitted at 599 s still has to write
    // its checkpoint afterwards.
    const sweepReserveMs = this.config.fullSweepReserveSeconds * 1000;
    const sweepDeadline = sweep
      ? sweepStart + this.config.fullSweepMaxSeconds * 1000 - sweepReserveMs
      : Number.POSITIVE_INFINITY;
    // TWO clocks, not one. lcm-x splits the same budget into a soft target and a
    // hard ceiling (`_foreground_budget_seconds`, engine.py:2120):
    //
    //   hard = foreground_hard_seconds  (0 -> _THRESHOLD_FULL_SWEEP_MAX_SECONDS)
    //   soft = foreground_soft_seconds  (default 60), clamped to at most hard
    //   usable_deadline = t0 + hard - finalize_reserve
    //
    // and `admit()` refuses to START a call once `now + estimate > t0 + soft`,
    // while `usable_left < MIN_CALL_SECONDS` refuses even the first one. So the
    // effective stop in the reference is the SOFT target; `hard` only bounds a
    // call that is already running, which no budget can interrupt.
    //
    // Without the soft layer our deadline was a pure wall clock: a 17 s leaf
    // started with 5 s left still ran, landing 12 s past the budget. The soft
    // target is what makes the stop predictable, and the reserve is what keeps
    // the finalize (commit + re-measure) inside the ceiling.
    // The sweep TARGET, which is what decides when to stop — the clock only bounds
    // a pass that cannot reach it. lcm-x works the same way and that is why its 60 s
    // soft target is enough: `sweep_target_tokens = min(leaf_chunk_tokens,
    // threshold * 0.25)` (`compaction.py:2258-2260`) and the loop runs until the
    // summary prefix is under it.
    //
    // We had the clock alone. Measured consequence: a session at 705 375 tokens
    // owed 26 leaves to reach its floor, and at 3-4 leaves per crossing that is 8
    // crossings — the reported "compacted 3 times and still at 70%".
    //
    // The target is a TOKEN BUDGET TO RECLAIM, not a summary-frontier size, because
    // this engine has no separate frontier: the surface is the frontier. So a sweep
    // stops when it has reclaimed this much, which is the same thing expressed in
    // the quantity the loop can actually measure.
    const sweepTargetTokens = sweep
      ? Math.floor(spec.thresholdTokens * this.config.fullSweepTargetShare)
      : 0;
    const sweepFloorTokens = sweep ? measurement.totalTokens - sweepTargetTokens : 0;
    // `0` disables the soft stop entirely (lcm-x guards its own test with `soft > 0`
    // and `force` sets it to 0). Without this, 0 would evaluate to `sweepStart` and
    // refuse the second leaf on every sweep — the opposite of what 0 means.
    const softDeadline = sweep && this.config.fullSweepSoftSeconds > 0
      ? sweepStart + this.config.fullSweepSoftSeconds * 1000
      : Number.POSITIVE_INFINITY;
    // How long one leaf takes, so "is there room for another one" is a question
    // the loop can answer. Seeded from the config floor and replaced by the
    // measured wall of each pass: lcm-x uses the p90 of the last eight calls per
    // route (cold 30 s, floor 15 s); one route here, so the last pass is enough,
    // clamped the same way.
    // ── ONE pass loop, two entry policies ─────────────────────────────────
    // What the sweep decides differently from a manual pass is POLICY and stays
    // here: the three admission tests, the reclaim target, the two clocks, the width
    // a batch may take, and what a plan-less pass answers. The pass economics — plan,
    // generate concurrently, ordered commit, re-measure, stop accounting — are
    // `runCompactionPasses`, shared with `/compact`, so a fix cannot land on one
    // entry point and miss the other.
    //
    // ── BOTH entries batch; only the width differs ─────────────────────────
    // A manual pass plans up to PARALLEL_LEAF_LIMIT leaves too (see `compactNow`): the
    // leaves of one plan are independent spans of the same prefix, so only their model
    // calls overlap and the commits stay ordered. What the SWEEP decides here is the
    // width, and it tapers it two ways: by what its pass budget still allows
    // (`passBudget - passes` below), and to ONE on a forced idle/nightly pass, where
    // the session is paying for this out of a step it is about to use rather than
    // draining a backlog. A model switch never batches at all: its budget is the retry
    // budget and `sweep` is false for it, which is exactly what this flag encodes.
    const wantsBatch = sweep && !force;
    // What the sweep's checkpoint lines report. `passes` stays the loop's own count;
    // these are the estimate and the cumulative figures built from it, and they are
    // updated on every plan so a checkpoint's line is priced against the target that
    // is still outstanding rather than the one the sweep started with.
    const sweepStartTotal = measurement.totalTokens;
    let sweepEstimate = passBudget;
    let passBaseline = measurement.totalTokens;
    let reclaimedBeforePass = 0;
    /**
     * The automatic sweep's progress line, written into EVERY checkpoint it commits.
     *
     * Same field shape as `/compact`'s so one parser reads both, different prefix so
     * the UI can say which pass produced the checkpoint: a threshold crossing and an
     * explicit backlog request are not the same operation.
     *
     * The estimate is an estimate and is labelled as one: it is the remaining distance
     * to the target divided by what a leaf has actually bought in THIS sweep, so
     * condensation (which adds work) makes it grow, and a cheaper leaf makes it shrink.
     * @param done - leaves committed when this line is written, this one included.
     */
    const progressFor = (done) => (prepared, compiled, framedTokens) => {
      const replacement = framedTokens ?? compiled?.stats?.tokens ?? 0;
      const reclaimed = reclaimedBeforePass
        + Math.max(0, passBaseline - prepared.measurement.totalTokens)
        + (prepared.shadowedTokenCount - replacement);
      return `自动压缩进度：已压 ${done}/约${Math.max(done, sweepEstimate)} 片；累计用时 ${Math.round((Date.now() - sweepStart) / 1000)}s；累计回收 ~${Math.max(0, reclaimed)} tokens；剩余原文保留。`;
    };
    // Opened BEFORE the loop: an entry describing a pass that is about to rewrite the
    // surface must be durable even if the process dies mid-pass, or the log's last word
    // about that session would be an older pass. The settler it returns is what makes
    // this entry PAIRED — see `runCompactionPasses`.
    const trace = this.beginCompactionLog(
      agent.session,
      `${sweep ? "sweep" : "single-pass"} start: ${measurement.totalTokens} tokens, threshold ${spec.thresholdTokens}`,
      {
        mode: sweep ? "sweep" : "single-pass",
        force,
        batch: wantsBatch,
        tokens: measurement.totalTokens,
        threshold: spec.thresholdTokens,
        target: sweepTargetTokens,
        floor: sweepFloorTokens,
        passBudget,
        hardSeconds: this.config.fullSweepMaxSeconds,
        reserveSeconds: this.config.fullSweepReserveSeconds,
        softSeconds: this.config.fullSweepSoftSeconds
      }
    );
    return await this.runCompactionPasses(agent, signal, {
      mode: "sweep",
      // The one-shot terminal writer for this pass.
      trace,
      baseline: measurement,
      header,
      // The route whose transport pays for these leaves. Keyed here rather than
      // inferred later so a model switch's pass (which also measures real walls on its
      // NEW route) contributes to that route's window and to no other.
      wallKey: targetKey,
      passBudget,
      retainTokens: spec.retainTokens,
      // The span floor is what stops the "span=1 seqs=24-24 shadowedTokens=428
      // budget=512" attempt: at 428 tokens the resolved budget is clamped to
      // summaryFloorTokens (512), so the checkpoint could never be smaller and
      // the call was guaranteed to fail after paying for it.
      minTokens: this.config.summaryFloorTokens,
      // One PLAN per pass. The batch asks the planner for up to PARALLEL_LEAF_LIMIT
      // disjoint leaves, capped by what the pass budget still allows; every other
      // path asks for exactly one, which is the historical selection (the planner's
      // single-range answer IS `selectCompactableRange`'s answer).
      planWidth: (passes) => (wantsBatch ? Math.min(PARALLEL_LEAF_LIMIT, passBudget - passes) : 1),
      // ── the three admission tests, in lcm-x's order ──────────────────────
      // `admit()` (escalation.py:159) refuses to START a call when
      //   1. the hard clock has no usable time left,
      //   2. the estimate does not fit in what is left, or
      //   3. the estimate would carry the call past the SOFT target.
      // All three need the estimate, which is why the estimate comes first here.
      //
      // The first pass is exempt from 2 and 3: with nothing measured, refusing it
      // would mean never learning the leaf cost at all. lcm-x exempts it the same
      // way (`if not self.progress`), but still applies a 15 s floor to test 1.
      admit: ({ passes, now, measurement, leafWallMs }) => {
        if (passes === 0) return null;
        if (now >= sweepDeadline) return "time_budget_exhausted";
        // No room for one more leaf even before the soft target: this is the hard
        // clock answering through the estimate rather than through elapsed time,
        // which is what stops a leaf being admitted 5 s before the ceiling.
        if (now + leafWallMs > sweepDeadline) return "time_budget_exhausted";
        // ── the target test, which is what actually ends a productive sweep ──
        // Ahead of the soft clock on purpose: a pass that has reclaimed its share is
        // done, and saying so is more honest than reporting a clock stop for work that
        // finished. lcm-x's loop is shaped the same way — `sweep_summary_prefix_before
        // > sweep_target_tokens` is the continuation condition, the clock is the
        // backstop beneath it.
        if (sweep && measurement.totalTokens <= sweepFloorTokens) return "target_reached";
        if (now + leafWallMs > softDeadline) {
          // A clock stop with the target still unmet is a PARTIAL pass, and the report
          // says so rather than implying the backlog is gone.
          return measurement.totalTokens <= sweepFloorTokens ? "target_reached" : "soft_target_reached";
        }
        return null;
      },
      // Which shape the planner actually returned, because "the batch is running"
      // and "the batch never had a second leaf to run" look identical in a log that
      // only shows one summary call at a time. Measured 2026-12-07: a sweep logged
      // three leaves as start -> done -> start, i.e. width 1, and nothing in the log
      // said whether that was a condensation run, a narrow window, or a bug.
      afterPlan: ({ plan, planWidth, passes, measurement: current }) => {
        // The one reading of this plan that both the marker and the next admission
        // test use: how far the surface still is from the TARGET (not from the
        // threshold — a sweep is done when the share is reclaimed), and what a leaf
        // has actually bought so far in this sweep.
        passBaseline = current.totalTokens;
        reclaimedBeforePass = Math.max(0, sweepStartTotal - current.totalTokens);
        const perLeaf = passes > 0
          ? Math.max(1, Math.round(reclaimedBeforePass / passes))
          : this.config.leafSpanTokens;
        const remaining = Math.max(1, Math.ceil(Math.max(0, current.totalTokens - sweepFloorTokens) / perLeaf));
        sweepEstimate = passes + remaining;
        if (!wantsBatch) return;
        engineDebug(
          this.config,
          `plan width=${plan.length}/${planWidth} ${plan.map((range) => range.start + "-" + range.end).join(" ") || "(empty)"}`
        );
      },
      batchLimits: (snapshot) => ({
        deadline: sweepDeadline,
        floorTokens: sweepFloorTokens,
        // `progress(committed + 1)` is the offset within this batch; `snapshot.passes`
        // is what the sweep had already committed when the batch was admitted.
        //
        // Gated on `sweep`: a model switch runs this same policy with `sweep` false, no
        // target (0) and a retry budget, and "已压 1/约1 片" there would report a sweep
        // that never ran.
        ...sweep ? { progress: (offset) => progressFor(snapshot.passes + offset) } : {}
      }),
      // The serial branch takes the policy's commit options too: the planner returns a
      // single range whenever the window is narrow, so wiring the marker only into a
      // batch would leave the most common sweep with no line at all. Absent entirely
      // when `sweep` is false, for the reason above.
      //
      // `force` (idle/nightly) still counts as a sweep here and takes this branch with
      // `wantsBatch` false: it is an automatic pass, not an operator's /compact, so the
      // automatic label is the honest one.
      ...sweep ? {
        serialCommitOptions: (snapshot) => {
          passBaseline = snapshot.measurement.totalTokens;
          return { progress: progressFor(snapshot.passes + 1) };
        }
      } : {},
      // Four calls in flight cost about what one costs in wall time, so the estimate
      // the next admission test uses is the batch's own wall — read from this run's
      // recent walls (p90) instead of the last one, so a slow batch keeps its vote
      // (85 s still prices 85 s three batches later) and a fast batch cannot re-open a
      // budget a slow one already spent. Clamped to the floor seeder and the hard
      // budget, 15 s .. hard.
      leafWallAfter: (walls) => Math.min(
        Math.max(recentWallP90(walls), this.config.leafEstimateFloorSeconds * 1000),
        this.config.fullSweepMaxSeconds * 1000
      ),
      onEmptyPlan: ({ measurement, result, passes }) => {
        // Silence here was misleading: "over threshold but nothing to compact" and
        // "compaction is broken" looked identical in the log. Measured case - a
        // 14 372-token session with retainTokens 4 472 leaves ONE 233-token node
        // compactable, and the span floor refuses it (233 <= 2 x 512), so the
        // session stays over its threshold and nothing happens, correctly.
        engineDebug(
          this.config,
          `pressure stalled: ${measurement.totalTokens} >= ${spec.thresholdTokens} but no range passed the guards (retain=${spec.retainTokens} floor=${this.config.summaryFloorTokens} leaf=${this.config.leafSpanTokens} fanin=${this.config.condensationFanin}); holding until a stored checkpoint, +${this.config.leafSpanTokens} tokens, or ${this.config.stallCooldownMs}ms`
        );
        // Arm the hold so the next steps do not re-decide the same question. A
        // manual request (requireBelowThreshold) is never held: the operator asked
        // for an answer, and "nothing to compact" is that answer.
        const hold = () => {
          if (requireBelowThreshold) return;
          this.stallBySession.set(agent.session.id, {
            tokens: measurement.totalTokens,
            until: Date.now() + this.config.stallCooldownMs
          });
        };
        if (result !== null) {
          // A pass that already wrote a checkpoint owes the same note the tail writes:
          // the backlog is gone, so the half-finished sweep is a partial report.
          hold();
          engineDebug(
            this.config,
            `pressure exhausted: ${measurement.totalTokens} >= ${spec.thresholdTokens} but nothing is compactable (baseline is above the threshold; lower it or accept this size)`
          );
          // A pass that already wrote a checkpoint and then found nothing left is a
          // FINISH, not a failure: the backlog it was admitted for is gone.
          trace.finish(
            "sweep drained after " + passes + " leaf/leaves: " + measurement.totalTokens + " tokens, nothing compactable left",
            { mode: "sweep", stop: "backlog_drained", passes, tokens: measurement.totalTokens, threshold: spec.thresholdTokens, floor: sweepFloorTokens }
          );
          return { value: result };
        }
        hold();
        if (!requireBelowThreshold) {
          // A sweep that found nothing to compact: the pass opened and the loop is
          // about to return with no work. This is the exit that used to leave a start
          // with no terminal at all.
          trace.partial("sweep found no compactable range", {
            mode: "sweep",
            stop: "no_range",
            tokens: measurement.totalTokens,
            threshold: spec.thresholdTokens,
            passes
          });
          return { value: null };
        }
        // A model switch that cannot make progress is a refusal, because admitting
        // the new model would send an over-threshold request.
        throw new Error(`no safe compaction range can reduce ${targetKey} context below its threshold (${measurement.totalTokens} estimated tokens >= threshold ${spec.thresholdTokens})`);
      },
      onPartialStop: (stopReason) => ({ stop: stopReason }),
      // A retry-budget pass (a model switch, a forced single pass) is done the moment
      // it re-clears the threshold. A SWEEP does not stop there — that is exactly the
      // tick it exists to remove — so this answers nothing and the loop plans again.
      afterCommit: ({ measurement, result }) => (!sweep && measurement.totalTokens < spec.thresholdTokens ? { value: result } : undefined),
      onExhausted: ({ passes, measurement, result, stopReason }) => {
        // Still above threshold after the allowed attempts. Before calling that a
        // failure, ask whether any further compaction is even possible: when the
        // threshold sits below the non-compactable baseline (system prompt, tool
        // definitions, retained tail) there is nothing left to compact, and
        // reporting a failure every step forever is not a diagnosis - it is noise
        // that hides real ones. Measured: thresholdRatio 0.002 puts the threshold at
        // 512 tokens under a ~9k baseline, and the engine retried every single step.
        // Same floor the loop above uses: without it this probe reports the tiny
        // range the loop just refused as "still compactable" and the error survives.
        const remaining = selectCompactableRange(agent.session, measurement, spec.retainTokens, this.config.summaryFloorTokens, this.config.leafSpanTokens, this.config.condensationFanin);
        if (remaining === null) {
          // "Nothing left" is a real answer, not a silent return: a pass that wrote
          // leaves finished, one that wrote none stopped short.
          trace.settle(
            result === null ? "compaction/partial" : "compaction/finish",
            "info",
            "sweep ended with nothing compactable after " + passes + " leaf/leaves",
            { mode: "sweep", stop: "exhausted", passes, tokens: measurement.totalTokens, threshold: spec.thresholdTokens, floor: sweepFloorTokens }
          );
          engineDebug(
            this.config,
            `pressure exhausted: ${measurement.totalTokens} >= ${spec.thresholdTokens} but nothing is compactable (baseline is above the threshold; lower it or accept this size)`
          );
          return result;
        }
        // A sweep that ran out of budget is a PARTIAL progress report, not a failure:
        // lcm-x records the same stop reasons and lets the next turn continue. It is
        // only a failure when nothing was written at all, which the loop above already
        // turned into a return/throw.
        if (sweep && result !== null) {
          const met = measurement.totalTokens <= sweepFloorTokens;
          engineDebug(
            this.config,
            `sweep stopped (${stopReason.length > 0 ? stopReason : "pass_budget_exhausted"}) after ${passes} leaf pass(es): ${measurement.totalTokens} tokens, target ${sweepFloorTokens}, threshold ${spec.thresholdTokens}; ${met ? "target met" : "the next pass continues"}`
          );
          // finish vs partial is the distinction an operator actually needs: "the
          // backlog is gone" and "the clock ran out, ask again next turn" are both
          // successful returns and must not look alike in the log.
          trace.settle(
            met ? "compaction/finish" : "compaction/partial",
            met ? "info" : "warn",
            `sweep ${met ? "finished" : "stopped short"} (${stopReason.length > 0 ? stopReason : "pass_budget_exhausted"}) after ${passes} leaf/leaves: ${measurement.totalTokens} tokens`,
            {
              mode: "sweep",
              stop: stopReason.length > 0 ? stopReason : "pass_budget_exhausted",
              passes,
              tokens: measurement.totalTokens,
              threshold: spec.thresholdTokens,
              target: sweepTargetTokens,
              floor: sweepFloorTokens,
              targetMet: met,
              elapsedMs: Date.now() - sweepStart
            }
          );
          return result;
        }
        trace.error(
          `still above threshold after ${spec.compactionRetries + 1} attempt(s): ${measurement.totalTokens} tokens >= ${spec.thresholdTokens}`,
          { mode: sweep ? "sweep" : "single-pass", passes, tokens: measurement.totalTokens, threshold: spec.thresholdTokens, stop: stopReason }
        );
        throw new Error(`compaction still above threshold after ${spec.compactionRetries + 1} compaction attempts (${measurement.totalTokens} estimated tokens >= threshold ${spec.thresholdTokens})`);
      }
    });
  }
  /**
   * Compact one inclusive positional range from the agent-owned surface using
   * the effective token meter for all retention and shrink pricing.
   * @param start - inclusive first surface-node seq.
   * @param end - inclusive last surface-node seq.
   * @param agent - owner of the target session, retained for signature parity.
   * @param signal - optional cancellation signal.
   * @returns the successful durable compaction result.
   */
  async compactRegion(start, end, agent, signal, precompiled, commitOptions) {
    return compactSurfaceRegion(this.regionDependencies(), agent.session, start, end, agent, {
      owner: "current-turn",
      // Manual compaction carries two things the sweep does not: the command id its
      // checkpoint header is labelled with, and a persistence flush after each
      // commit. A batch that took the automatic path would drop both, so the caller
      // hands them through instead of the batch assuming one shape.
      ...commitOptions ?? {},
      // A body generated ahead of its commit is committed against a surface that has
      // legitimately moved: the earlier leaves of the same batch already replaced
      // their spans. What must NOT have moved is THIS span, and that is exactly what
      // `selected-span` revalidates (start/end identity, membership, pricing and both
      // balanced cuts) before anything is appended.
      stability: precompiled === undefined ? "whole-surface" : "selected-span",
      ...precompiled === undefined ? {} : { precompiled }
    }, signal);
  }
  /**
   * Produce one leaf summary AHEAD of its commit.
   *
   * The seam the parallel batch calls once per planned leaf: it validates the span,
   * prices it, and runs the summary request. It appends nothing and holds no lock,
   * which is what makes several of them safe in flight at once. Kept as a method so
   * the batch's contract — bodies only, no session mutation — has one place it is
   * asserted, and so a test can observe generation separately from commit.
   * @param agent - agent whose session supplies the log the span lives on.
   * @param start - inclusive first surface-node seq of the leaf.
   * @param end - inclusive last surface-node seq of the leaf.
   * @param signal - the batch's cancellation signal.
   * @returns the plan identity plus the raw compile output.
   */
  summarizeLeafAhead(agent, start, end, signal) {
    return compileRegionLeaf(this.regionDependencies(), agent.session, start, end, agent, signal);
  }
  /**
   * Generate up to a batch of planned leaves concurrently, then commit them in
   * surface order.
   *
   * The split is the whole design. A summary call is pure read-over-the-log work,
   * so several can be in flight for one session with no coordination at all. A
   * COMMIT is a surface rewrite, so exactly one runs at a time and they are applied
   * oldest first — otherwise the plan order and the surface order diverge.
   *
   * Every generated body goes through the SAME transaction the serial path uses
   * (`compactSurfaceRegion` with a pre-compiled body), which re-validates the plan
   * identity, the span, the shrink policy and the compaction lock before appending
   * one `compaction/start|summary|end` triple. A body whose span no longer matches
   * is therefore never written, and a failure leaves the original text in the
   * window it still occupies.
   *
   * Three stops, all of which discard the bodies not yet committed and abort the
   * calls still in flight:
   *   - target: the sweep reclaimed its share after a commit;
   *   - clock: the hard budget is spent before the next commit;
   *   - cancellation: the caller's signal aborted.
   *
   * A leaf whose summary could not be produced ends the batch: the leaves are
   * ordered, and skipping one would leave its raw text sitting between two
   * checkpoints while the later ones were replaced.
   * @param agent - agent whose session supplies the surface.
   * @param plan - the planned disjoint ranges, in surface order.
   * @param signal - live turn cancellation signal.
   * @param limits - the sweep's target floor and hard deadline.
   * @returns the committed count, the last result, the stop reason, and the re-measured surface.
   */
  /**
   * The recent batch walls this engine has measured on one route.
   *
   * In memory only, bounded per route (`LEAF_WALL_SAMPLES`). Deliberately NOT capped in
   * routes: lcm-x's `Calls` is a dict keyed by route holding the same last-eight window
   * and no route-count limit, and every route here is a provider/model pair the session
   * actually used — a magic ceiling would silently drop a window the engine may price
   * again. A restart forgets the history, which is the point: a stale window from
   * another transport is worse than no window.
   * @param key - `provider/model`, the same identity the pressure policy is priced on.
   * @returns the route's sample window, oldest first; empty the first time.
   */
  wallSamplesFor(key) {
    if (this.wallSamplesByRoute === undefined) this.wallSamplesByRoute = new Map();
    let samples = this.wallSamplesByRoute.get(key);
    if (samples !== undefined) return samples;
    samples = [];
    this.wallSamplesByRoute.set(key, samples);
    return samples;
  }
  async sweepLeafBatch(agent, plan, signal, limits) {
    const controller = new AbortController();
    const relayAbort = () => controller.abort(signal?.reason);
    if (signal !== undefined && typeof signal.addEventListener === "function") {
      if (signal.aborted === true) relayAbort();
      else signal.addEventListener("abort", relayAbort, { once: true });
    }
    // The handler is attached AT CREATION, so a body that rejects while an earlier
    // leaf is still being committed is a stored outcome rather than an unobserved
    // rejection.
    const pending = plan.map((range) => this.summarizeLeafAhead(agent, range.start, range.end, controller.signal)
      .then((ahead) => ({ ok: true, ahead }), (error) => ({ ok: false, error })));
    let committed = 0;
    let result = null;
    let stopReason = "";
    let measurement = this.ctx.tokenMeter.measure(agent.session);
    try {
      for (let index = 0; index < pending.length; index += 1) {
        // Cancellation is NOT a stop reason: an aborted turn must surface its own
        // AbortError exactly as the serial path does, not a "still above threshold"
        // diagnosis that hides it.
        if (signal?.aborted === true) signal.throwIfAborted();
        // The FIRST commit of a batch is exempt, exactly as the first pass is exempt
        // from the admission estimate: with nothing committed yet the sweep has no
        // measured cost to judge, and refusing it would mean a sweep can never start
        // on a session whose budget was already a second past its ceiling.
        if (committed > 0 && Date.now() >= limits.deadline) {
          stopReason = "time_budget_exhausted";
          break;
        }
        const outcome = await pending[index];
        if (outcome.ok !== true) {
          // A body that never arrived must not undo the ones that did. Measured
          // 2026-12-07 on a live /compact: four leaves went out together, the first
          // committed in 1.7 s, and the route then stalled for 60 s until the host
          // aborted the stream — the whole command failed and the three bodies that
          // were already generated were thrown away with it, even though the surface
          // had legitimately moved on. Leaves are ordered, so the batch still stops
          // HERE (skipping a leaf would leave its raw text between two checkpoints),
          // but "stopped after committing N" is progress, not failure. The first
          // leaf is the exception: with nothing committed there is no progress to
          // report, and the caller has to see the error.
          if (committed === 0) throw outcome.error;
          stopReason = "leaf_failed";
          engineDebug(
            this.config,
            `batch stopped on a failed leaf after ${committed}/${plan.length} commit(s): ${outcome.error instanceof Error ? outcome.error.message : String(outcome.error)}`
          );
          break;
        }
        const planned = plan[index];
        if (outcome.ahead.start !== planned.start || outcome.ahead.end !== planned.end) {
          throw new Error(`compaction: planned leaf seqs ${planned.start}-${planned.end} came back as ${outcome.ahead.start}-${outcome.ahead.end}`);
        }
        const commitOptions = limits.progress === undefined ? limits.commitOptions
          : { ...limits.commitOptions, progress: limits.progress(committed + 1) };
        result = await this.compactRegion(planned.start, planned.end, agent, signal, outcome.ahead.compiled, commitOptions);
        committed += 1;
        this.stallBySession.delete(agent.session.id);
        measurement = this.ctx.tokenMeter.measure(agent.session);
        if (limits.floorTokens !== undefined && measurement.totalTokens <= limits.floorTokens) {
          stopReason = "target_reached";
          break;
        }
      }
    } finally {
      // Whatever was not consumed is dead work: stop paying for it, and never leave
      // a pending request unobserved.
      controller.abort();
      if (signal !== undefined && typeof signal.removeEventListener === "function") signal.removeEventListener("abort", relayAbort);
      await Promise.allSettled(pending);
    }
    return { committed, result, stopReason, measurement };
  }
  /**
   * Force one useful idle-session compaction below the pressure threshold, and
   * resolve only after its standalone marker pair is durably checkpointed.
   * @param agent - idle agent whose next-turn admission this call reserves.
   * @param signal - the caller's request signal; deliberately NOT wired into the pass.
   *   `/compact` is handed the UI request signal (`dsh-commands/lib/index.js:323`:
   *   "cancellation signal owned by the UI request"), so honouring it meant a
   *   browser reload, model switch or dropped stream killed a multi-minute sweep
   *   that had already paid for its leaves. Agent teardown still cancels through
   *   `agentSignal`.
   * @param sourceCommandId - initiating command identity for presentation correlation.
   * @returns the committed result, or `null` when no safe useful range exists.
   */
  /**
   * Run compaction passes under ONE entry policy.
   *
   * The two entry points differ in WHICH policy they choose and in nothing else.
   * The pass economics — plan the next leaf/batch from the current measurement, pay
   * for its summary calls concurrently, commit them oldest first through one durable
   * transaction each, re-measure, and account for the stop — live here once, so a
   * change to the shape of a pass cannot land on the automatic sweep and miss
   * `/compact` (or the other way round, which is how the manual path once shipped
   * with a leaf cap of 0 and swallowed the whole surface in one call).
   *
   * The two policies:
   *   - sweep — a threshold crossing: a pass budget, a hard clock and an optional
   *     soft clock, a reclaim target, and batches of up to PARALLEL_LEAF_LIMIT leaves.
   *   - manual — `/compact`, the nightly sweep and a forced idle pass: no pass cap
   *     and no clock of its own (the operator asked for the whole backlog, measured:
   *     26 leaves at 22-108 s each), no reclaim target, the retention the automatic
   *     path prices, and each commit labelled with the command id and flushed.
   *
   * What the loop must NOT own is the un-timed run: a policy that wants a clock or a
   * cap supplies it through `admit`/`passBudget`, and one that does not says so by
   * returning `null` forever. Nothing here invents a default.
   *
   * Every short-circuit hook (`onEmptyPlan`, `afterCommit`, `onPartialStop`) answers
   * with either `{ value }` — return this to the caller now — or `{ stop }` — end the
   * pass loop with that stop reason, which `onExhausted` then reports. A hook that
   * returned `undefined` is treated as "not applicable" and is never read as a stop.
   * @param agent - agent whose session is measured and compacted.
   * @param signal - cancellation signal; a batch relays it to its in-flight bodies.
   * @param policy - the entry policy; see `compactPressure` and `compactNow`.
   * @returns the policy's answer: the last compaction result, `null`, or whatever a
   *   short circuit decides.
   */
  async runCompactionPasses(agent, signal, policy) {
    // The PAIRING boundary. Every return, throw and cancellation of the loop passes
    // through here, so "each start has exactly one terminal" is a property of this
    // method rather than of every hook remembering to report.
    try {
      return await this.passLoop(agent, signal, policy);
    } catch (error) {
      const aborted = signal?.aborted === true || (error instanceof Error && error.name === "AbortError");
      policy.trace?.settle(
        aborted ? "compaction/aborted" : "compaction/error",
        aborted ? "warn" : "error",
        aborted ? "pass aborted" : describeError(error),
        { stop: aborted ? "aborted" : "error" }
      );
      throw error;
    } finally {
      // Idempotent: a hook that already settled keeps its numbers, and a silent exit
      // (an empty plan that wrote nothing) still gets a terminal instead of a dangling
      // start. `partial` is the honest default — the pass did not report a finish.
      policy.trace?.partial("pass ended without a reported stop", { stop: "unreported" });
    }
  }
  /** The pass loop itself; the pairing wrapper above owns its exits. */
  async passLoop(agent, signal, policy) {
    const meter = this.ctx.tokenMeter;
    let measurement = policy.baseline;
    let leafWallMs = this.config.leafEstimateFloorSeconds * 1000;
    // The walls the ROUTE has actually paid, newest last, kept across sweeps: the policy
    // names the route it prices (`wallKey`) and lcm-x reads the p90 of that route's last
    // eight. One slow batch therefore keeps its vote for eight samples, not until the
    // next sweep starts and forgets it. A policy with no route gets a private window, so
    // nothing is recorded for a pass that cannot be priced (a manual /compact).
    const recentWalls = policy.wallKey === undefined ? [] : this.wallSamplesFor(policy.wallKey);
    const priceWall = (measuredMs, committed) => {
      recentWalls.push(measuredMs);
      while (recentWalls.length > LEAF_WALL_SAMPLES) recentWalls.shift();
      return policy.leafWallAfter(recentWalls, measuredMs, committed);
    };
    let passes = 0;
    let result = null;
    let stopReason = "";
    const startedAt = Date.now();
    const snap = () => ({ passes, now: Date.now(), measurement, leafWallMs, result, startedAt });
    while (passes < policy.passBudget) {
      // The admission test is the policy's: the sweep's three clocks and its reclaim
      // target, or nothing at all for a manual pass. A reason is final; `null` admits.
      const refused = policy.admit(snap());
      if (refused !== null) {
        stopReason = refused;
        break;
      }
      const planWidth = policy.planWidth(passes);
      const plan = selectCompactableRanges(
        agent.session,
        measurement,
        policy.retainTokens,
        policy.minTokens,
        this.config.leafSpanTokens,
        this.config.condensationFanin,
        planWidth
      );
      if (plan.length === 0) {
        // The answer differs by entry: the sweep arms a no-progress hold (or refuses
        // a model switch), a manual pass is simply done. The policy decides, and it
        // may also raise — a refusal has to explain itself.
        //
        // Both return shapes are honoured here: `{ value }` answers the caller
        // immediately, `{ stop }` ends the pass loop with that reason so
        // `onExhausted` still sees it. Reading only `.value` would swallow a stop
        // reason into `undefined`, which is how a partial pass becomes a silent one.
        const verdict = policy.onEmptyPlan({ ...snap(), plan });
        if ("value" in verdict) return verdict.value;
        stopReason = verdict.stop;
        break;
      }
      policy.afterPlan({ ...snap(), plan, planWidth });
      if (plan.length > 1) {
        // A real batch: the bodies are paid for at once, the commits land in surface
        // order, and the next pass plans against the surface they produced. A batch
        // that commits nothing because the target was already met is not progress to
        // report — the loop's own admission test above answers that on the next pass.
        const batchStarted = Date.now();
        const batch = await this.sweepLeafBatch(agent, plan, signal, policy.batchLimits(snap()));
        passes += batch.committed;
        measurement = batch.measurement;
        if (batch.result !== null) result = batch.result;
        leafWallMs = priceWall(Date.now() - batchStarted, batch.committed);
        if (batch.stopReason.length > 0) {
          // A batch that stopped early stopped for a reason; the policy turns it into
          // "this pass is over" (sweep: report it) or into an answer (manual).
          const verdict = policy.onPartialStop(batch.stopReason, { ...snap(), plan, committed: batch.committed });
          if ("value" in verdict) return verdict.value;
          stopReason = verdict.stop;
          break;
        }
        continue;
      }
      const range = plan[0];
      const leafStarted = Date.now();
      // The COMMIT SHAPE is the policy's, because the two genuinely differ: the sweep
      // commits inside the live turn ("whole-surface" stability), a manual pass is a
      // between-turns transaction labelled with the command and flushed.
      // A serial leaf takes the policy's commit options too: a sweep's progress marker
      // must ride on EVERY checkpoint it commits, not only on a multi-leaf batch's.
      // Measured: the planner commonly returns one range for a narrow window, so the
      // batch-only wiring would have left the most common sweep with no marker at all.
      result = policy.serialLeaf === undefined
        ? await this.compactRegion(range.start, range.end, agent, signal, undefined, policy.serialCommitOptions?.(snap()))
        : await policy.serialLeaf({ range, agent, signal });
      leafWallMs = priceWall(Date.now() - leafStarted, 1);
      // A stored checkpoint is the one unambiguous progress signal, and lcm-x clears
      // its hold on exactly that. Anything that reaches here has a new node on the
      // surface, so the session is no longer stalled.
      // Optional chain: a fixture-shaped engine need not carry the hold map, and a
      // manual pass never arms it.
      this.stallBySession?.delete(agent.session.id);
      measurement = meter.measure(agent.session, policy.header);
      // A pass that has done its job may answer right here: a retry-budget pass (a
      // model switch, a forced single pass) is done the moment it re-clears the
      // threshold, and a SWEEP must not stop on that tick.
      const done = policy.afterCommit({ ...snap(), plan });
      if (done !== undefined) return done.value;
      passes += 1;
    }
    return policy.onExhausted({ ...snap(), stopReason });
  }
  compactNow(agent, signal, sourceCommandId) {
    try {
      return agent.runMaintenance(async (agentSignal) => {
        const operationSignal = agentSignal;
        // Declared OUTSIDE the try: the catch has to settle it. Null until the pass is
        // actually opened — a /compact that refuses before pricing never logged a start,
        // so there is nothing to close.
        let trace = null;
        try {
          operationSignal.throwIfAborted();
          const measurement = this.ctx.tokenMeter.measure(agent.session);
          // Manual /compact is lcm-x's `compress(force=True)`, and that means LEAF
          // granularity with the SOFT target off — not one call over everything.
          //
          // `force` changes exactly one clock in the reference (`compaction.py:2250`):
          //
          //     if force or state.force_overflow:
          //         state.budget.soft = 0.0   # soft is for AUTOMATIC compactions
          //
          // Leaf selection is untouched, so a manual pass still walks
          // `_select_oldest_leaf_chunk(candidate_raw, leaf_chunk_tokens)` with
          // `leaf_chunk_tokens = 24_000`. Only `force_overflow` — the provider-refused
          // request — takes `leaf.to_compact = candidate_raw`, i.e. the whole span in
          // one call.
          //
          // We had that backwards: the manual path passed a leaf cap of 0, so it sent
          // the entire surface as one summarizer prompt. Measured on the macOS build
          // session: 2 506 nodes / 686 174 tokens in one call, capped at 120 anchor
          // lines — 0.05 anchors per node against 2.67 for a leaf, 36x fewer pointers
          // back into the log, and 95% of the window consumed at 950k with nothing
          // left for output.
          //
          // So: leaves, and NO clock bounds the pass. There is no pass cap and no
          // deadline, and the soft target is 0, because the operator asked for the
          // whole backlog explicitly. The rolling estimate the loop keeps (below) is a
          // display figure for the log and the progress line, never an admission gate.
          //
          // The fresh tail is NOT zero. lcm-x protects it unconditionally: `force`
          // clears only the SOFT TIME clock (`compaction.py:2250-2251`), while the
          // candidate window stays `messages[leading_anchor_count:fresh_tail_start]`
          // (`:626-633`). We passed retain 0 here, which made /compact the one path
          // that could swallow the newest context — the opposite of what a manual
          // pass is for, and what left a compacted session with nothing raw to read.
          //
          // The amount is the retention the automatic path prices: the target
          // policy's own `retainTokens`, else floor(messageBudget × retainRatio).
          // Manual compaction carries no routed request envelope to reserve the
          // completion budget from, so nothing is reserved here.
          // A manual pass carries no request envelope of its own, so it prices the
          // retention off the session's durable routed header — the same envelope the
          // automatic path prices — and falls back to the agent's selected route.
          const header = agent.session.requestHeader();
          const options = agent.options ?? {};
          const routed = routedTarget(agent.session) ?? (
            typeof options.provider === "string" && options.provider.length > 0 &&
            typeof options.model === "string" && options.model.length > 0
              ? { provider: options.provider, model: options.model }
              : undefined
          );
          const manualPolicy = resolveTargetPolicy(this.config, routed ?? {});
          let retainTokens = manualPolicy.retainTokens;
          if (retainTokens === undefined) {
            if (routed === undefined) {
              throw new TargetPressureConfigError(
                "manual /compact",
                "compaction-lcm: cannot price the fresh tail a manual pass must keep, because the session has no routed request header and the agent has no selected route; set retainTokens to an absolute budget"
              );
            }
            const info = await this.ctx.llm.resolveModelInfo(routed.provider, routed.model, operationSignal);
            retainTokens = resolveCompactSpec(manualPolicy, info?.context?.contextWindow, reservedCompletionTokens(header, info?.defaultMaxTokens)).retainTokens;
          }
          // The fanin is the one shape knob manual compaction keeps, and passing it is
          // not cosmetic: `fanin > 1` is the only branch in ./region.js that skips the
          // checkpoints already on the surface. With fanin 0 every manual run started
          // its leaf at the oldest surface node — the previous checkpoint — so each
          // /compact re-summarised its own last summary and depth grew 1,2,3,... per
          // repeat.
          // How long this command may run is the WORK it was asked to do, not a clock.
          //
          // lcm-x bounds a pass with `hard` (120 s) and decides per leaf whether the
          // next call still fits (`ForegroundBudget.admit`, escalation.py:159 — the
          // route's measured p90 plus a 5-20 s finalize reserve). Its `hard` is a
          // constant because an automatic sweep runs behind a turn. A manual pass is
          // the operator asking for the whole backlog: measured here, a 641k-token
          // session needs 26 leaves at 22-108 s each, so a 120 s clock ended the
          // command after 44 559 tokens and looked like "nothing left to compact".
          //
          // So: plan the leaves from the span, price them with the measured per-leaf
          // wall, and let the estimate grow as leaves are measured. The configured
          // sweep budget is only a FLOOR for that estimate (so a short session keeps a
          // usable window), never a stop rule: nothing here refuses a leaf for the
          // clock's sake, and an admitted batch finishes its plan.
          const plannedLeaves = Math.max(
            1,
            Math.ceil(Math.max(0, measurement.totalTokens - retainTokens) / Math.max(1, this.config.leafSpanTokens))
          );
          const reserveMs = this.config.fullSweepReserveSeconds * 1000;
          const startedAt = Date.now();
          let deadline = startedAt;
          let estimatedTotal = plannedLeaves;
          let progress;
          // Manual compaction's own commit shape: it is not a turn, it is labelled
          // with the command that asked for it, and each commit is flushed.
          const commitOptions = () => ({
            owner: null,
            ...sourceCommandId === undefined ? {} : { sourceCommandId },
            flush: async () => {
              await this.ctx.sessions.flush(agent.session);
            }
          });
          // The pass loop itself is the sweep's: the SAME plan → batch → ordered
          // commit → re-measure → stop accounting. Everything below is only what a
          // manual request decides differently, and none of it is a clock:
          //   - no pass cap and no deadline (the operator asked for the whole backlog);
          //   - minTokens 0 — a prefix shorter than the summary floor is still theirs
          //     to compact;
          //   - no reclaim target, so the admitted batch finishes its plan;
          //   - each leaf committed between turns, labelled and flushed.
          // The rolling deadline `afterPlan` computes is a WORKLOAD ESTIMATE for the
          // log line and the progress text, never an admission gate: a finite backlog
          // that gets slower still owes its remaining leaves. Cancellation and the
          // bounded per-request retries are what terminate a failing pass.
          trace = this.beginCompactionLog(
            agent.session,
            "manual start: " + measurement.totalTokens + " tokens, retain " + retainTokens,
            { mode: "manual", tokens: measurement.totalTokens, retain: retainTokens, planned: plannedLeaves, leafSpanTokens: this.config.leafSpanTokens }
          );
          return await this.runCompactionPasses(agent, operationSignal, {
            mode: "manual",
            trace,
            baseline: measurement,
            // No routed envelope of its own: the fresh tail was priced above, and the
            // surface is measured exactly the way the old manual loop measured it.
            header: undefined,
            passBudget: Number.POSITIVE_INFINITY,
            retainTokens,
            minTokens: 0,
            planWidth: () => PARALLEL_LEAF_LIMIT,
            admit: () => null,
            // The leaves are INDEPENDENT spans of the same prefix, exactly as in an
            // automatic sweep, so a manual pass plans a batch too and pays for its
            // summary calls concurrently. Measured 2026-12-07 on a real /compact: six
            // leaves at 20-25 s each ran strictly one after another for about nine
            // minutes of wall clock; four in flight turns the same six into roughly
            // three minutes with no change to a single leaf.
            afterPlan: ({ passes, measurement: current, leafWallMs, plan }) => {
              // Reprice only REMAINING work. The old formula repriced all elapsed
              // time at the latest (possibly faster) rate and moved the deadline back.
              const remainingLeaves = Math.max(plan.length, Math.ceil(Math.max(0, current.totalTokens - retainTokens) / Math.max(1, this.config.leafSpanTokens)));
              deadline = manualBudget({ startedAt, now: Date.now(), remainingLeaves,
                batchWidth: plan.length, leafWallMs, reserveMs, previousDeadline: deadline,
                floorMs: this.config.fullSweepMaxSeconds * 1000 });
              estimatedTotal = Math.max(plannedLeaves, passes + remainingLeaves);
              // The cumulative figure, in HEURISTIC tokens end to end.
              //
              // Two terms, and both have to be the price the surface actually folds:
              //
              //   already committed - `measurement` is the PASS baseline and
              //     `prepared.measurement` is re-measured inside this commit
              //     (`prepareCompaction`), so the difference already covers every leaf
              //     committed before this one - including the earlier leaves of the
              //     same batch, which is why the number keeps climbing within a batch;
              //   this leaf         - the surface has not folded it yet at the moment
              //     the line is written, so it is added here at the FRAMED price
              //     (`framedTokenCount`, the same number the meter folds). Pricing it
              //     at the summary BODY instead over-reported by the header, the intro
              //     line, the retention footer and this line: measured 11 725 against
              //     11 409 over fifteen leaves, 2.8% high and growing.
              //
              // `prepared.shadowedRouteTokenCount` is deliberately NOT used: that is
              // the route price and the shrink gate's comparison basis, not a surface
              // size. `shadowedTokenCount`, `framedTokenCount` and the measured totals
              // are all the heuristic estimator's numbers.
              progress = (offset) => (prepared, compiled, framedTokens) => {
                const replacement = framedTokens ?? compiled?.stats?.tokens ?? 0;
                const reclaimed = (measurement.totalTokens - prepared.measurement.totalTokens)
                  + (prepared.shadowedTokenCount - replacement);
                return `手动压缩进度：已压 ${passes + offset}/约${estimatedTotal} 片；累计用时 ${Math.round((Date.now() - startedAt) / 1000)}s；累计回收 ~${Math.max(0, reclaimed)} tokens；剩余原文保留。`;
              };
              engineDebug(this.config, `manual budget: elapsed=${Date.now() - startedAt}ms remaining≈${remainingLeaves} width=${plan.length} unit=${leafWallMs}ms deadline=${deadline - startedAt}ms`);
            },
            batchLimits: () => ({
              // Finish an admitted batch: a slow/retried body must not cause its
              // already-generated siblings to be discarded by a stale estimate.
              // Agent cancellation and bounded stream retries still apply.
              deadline: Number.POSITIVE_INFINITY,
              progress,
              // Manual has no target to reclaim: the operator asked for the backlog,
              // so the admitted batch finishes its plan, never a reclaim floor.
              floorTokens: 0,
              commitOptions: commitOptions()
            }),
            // The per-leaf wall the deadline estimate uses: a batch's wall is four
            // calls overlapped, so divide by what it actually committed.
            // A manual pass has no admission test to price, only the rolling estimate its
            // log line and progress text print, so it keeps dividing a batch's wall by
            // what that batch actually committed.
            leafWallAfter: (walls, measuredMs, committed) => Math.max(
              Math.round(measuredMs / Math.max(1, committed)),
              this.config.leafEstimateFloorSeconds * 1000
            ),
            onEmptyPlan: ({ result }) => {
              // For a manual request "nothing to compact" IS the answer (the command
              // reports null), so it settles as a finish rather than a partial: the
              // work the operator asked for is done.
              trace.settle("compaction/finish", "info", result === null ? "manual: nothing to compact" : "manual: backlog drained", {
                mode: "manual",
                stop: "empty",
                planned: plannedLeaves,
                elapsedMs: Date.now() - startedAt
              });
              return { value: result };
            },
            // No threshold to re-clear: a manual pass is over when the planner has
            // nothing left, which `onEmptyPlan` answers. A model switch's budget is
            // NOT manual semantics — it is a fixed pass count with its own refusal.
            afterCommit: () => undefined,
            onPartialStop: (stopReason, { committed, passes, plan, result }) => {
              engineDebug(
                this.config,
                `manual batch stopped (${stopReason}) after ${committed} leaf/leaves of ${plan.length} planned, ${passes}/${plannedLeaves} done`
              );
              trace.partial(
                "manual stopped (" + stopReason + ") after " + committed + " of " + plan.length + " planned leaf/leaves",
                { mode: "manual", stop: stopReason, passes, committed, planned: plan.length, elapsedMs: Date.now() - startedAt }
              );
              return { value: result };
            },
            serialLeaf: ({ range, agent: owned, signal: leafSignal }) => compactSurfaceRegion(
              this.regionDependencies(),
              owned.session,
              range.start,
              range.end,
              owned,
              {
                owner: null,
                stability: "selected-span",
                ...progress === undefined ? {} : { progress: progress(1) },
                ...sourceCommandId === undefined ? {} : { sourceCommandId },
                flush: async () => {
                  await this.ctx.sessions.flush(owned.session);
                }
              },
              leafSignal
            )
          });
        } catch (error) {
          // One terminal for this start, whatever the exit: cancellation is ABORTED, a
          // real failure is ERROR, and a pass that never opened has nothing to close.
          const cancelled = agentSignal.aborted && operationSignal.reason === agentSignal.reason;
          trace?.settle(
            cancelled ? "compaction/aborted" : "compaction/error",
            cancelled ? "warn" : "error",
            cancelled ? "manual cancelled" : "manual failed: " + describeError(error),
            { mode: "manual", stop: cancelled ? "cancelled" : "error" }
          );
          if (cancelled) throw new ManualCompactionError("cancelled", "manual compaction was cancelled", { cause: error });
          operationSignal.throwIfAborted();
          throw error;
        }
      });
    } catch (error) {
      throw new ManualCompactionError("busy", "manual compaction requires an idle agent with no waking queued work", { cause: error });
    }
  }
  /** Bind the effective token meter, the compile hook, and the summary-recovery waterfall. */
  regionDependencies() {
    return {
      meter: this.ctx.tokenMeter,
      compile: (prepared, owner, abort) => this.compile(prepared, owner, abort),
      // The recovery seam every summarization backend exposes under
      // `compaction/summary-error`; this is what `dsh-compaction-image-offload`
      // listens on to offload the oldest retained images when a route answers
      // `IMAGE_OFFLOAD_REQUIRED`. Without it the listener can never fire and an
      // image-heavy region is unrecoverable. `false` is the documented default:
      // the region transaction rethrows the original error.
      recover: (error, agent, sourceEventSeqs, signal) => this.ctx.waterfall("compaction/summary-error", {
        session: agent.session,
        sourceEventSeqs,
        error,
        ...signal === undefined ? {} : { signal }
      }, () => false)
    };
  }
}

export default LcmCompactionEngine;
