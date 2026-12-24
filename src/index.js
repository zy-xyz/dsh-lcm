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
import { symbols } from "@deepseek-ai/cordis";
import z from "@deepseek-ai/schemastery";
import { CompactionEngine, ManualCompactionError } from "@deepseek-ai/dsh-compaction";
import { CONTEXT_WINDOW_EXCEEDED_CODE, HarnessError, LlmError, createUserMessage } from "@deepseek-ai/dsh-llm";
import { registerToolCompat } from "./tool-compat.js";
import { compactionForAgent } from "./compaction-owner.js";
import { assertNever } from "@deepseek-ai/dsh-util-values";
import { COMPILER_REV, estimateEntryTokens, isCheckpointSource, renderEventBody } from "./compiler.js";
import { resolveEventAt, sessionEvents } from "./events.js";
import { describeError, engineDebug, engineLog, sinkLine } from "./debug.js";
import { boundText, redactSecrets } from "./redact.js";
import { DecisionLedger, diagnosticField, nextDecisionId, objectTag, sessionTag } from "./diagnostics.js";
import {
  TargetPressureConfigError,
  resolveCompactSpec,
  resolveConfig,
  resolveSummaryBudget,
  resolveTargetPolicy
} from "./config.js";
import { BackgroundCompactionJob, LeafPrepCache, preparedLeafKey } from "./prep.js";
import { PreparedBodyStore, preparedRoot } from "./prepared-store.js";
import { manualBudget } from "./manual-budget.js";
import { appendAssertions, buildAssertionInstruction, markMined, parseAssertions, readMined, unminedCheckpoints } from "./assertion.js";
import { appendRollup, buildRollupInstruction, buildRollupRecord, isChronology, pendingRollups, planDayRollups, readRollups } from "./rollup.js";
import { SurfaceChangedError, buildCheckpointMessage, assertNoActiveCompaction, commitBatchSurface, compactSurfaceRegion, compileRegionLeaf, inspectCompactionEntryState, prepareCompaction, selectCompactableRange, selectCompactableRanges, validateSurfaceRegion } from "./region.js";
import { ProactiveCompaction, ProactiveError, proactiveRoot } from "./proactive.js";
import { feedbackFor } from "./penro-feedback.js";
import { ingress } from "./ingress.js";
import { localCut } from "./local-cut.js";
import { applyPreview } from "./ingress.js";
import { EmphasisError } from "./emphasis.js";
import { defineCompactTool, renderJob, renderOffer } from "./proactive-tool.js";
import { consume as consumeNotice, hydrateFromDurableRows, newNoticeState, noticeText, shouldNotice } from "./pressure-notice.js";
import { ANCHOR_BUDGET_RATIO, ANCHOR_ONLY_SUFFIX, splitCheckpoint, HANDOFF_SKELETON, SUMMARY_SKELETON, attributeAnchorPointers, buildHandoffInstruction, isEngineNoticeMessage, maxAbsorbedDepth, summarizeLeaf } from "./summarize.js";
import { HOT_KEYS, hotKeysFor, overlayFor, registerLiveConsumer } from "./live.js";
import { isCheckpoint, sessionFiles } from "./insight.js";
import { nightlyDelayMs, nightlyOptions, selectIdleSessions } from "./nightly.js";

export { TargetPressureConfigError, resolveCompactSpec, resolveConfig, resolveTargetPolicy };

/** A pre-append identity refusal. Codes, not error prose, drive batch retirement. */
class AtomicBatchIdentityError extends Error {
  constructor(identityReason, message, options) {
    super(message, options);
    this.name = "AtomicBatchIdentityError";
    this.code = "ATOMIC_BATCH_IDENTITY_CHANGED";
    this.identityReason = identityReason;
  }
}

/** Recognize only explicit stale failures; busy/cancel/persistence are not stale. */
function atomicBatchIdentityReason(error) {
  if (error?.code === "ATOMIC_BATCH_IDENTITY_CHANGED") return error.identityReason;
  if (error instanceof SurfaceChangedError || error?.name === "SurfaceChangedError" || error?.code === "changed") return "surface";
  return undefined;
}


// ── the engine ──────────────────────────────────────────────────────────────

/**
 * The FALLBACK width when a config predates `leafConcurrency`.
 *
 * 4 is the historical value and is kept only so a hand-built config object that
 * never mentions the key behaves exactly as it did. The engine reads
 * `this.config.leafConcurrency` (validated in ./config.js) through
 * {@link LcmCompactionEngine#leafConcurrency}; this constant is NOT a product
 * limit and NOT the condensation fan-in - the DAG merges whatever same-depth run
 * reaches `condensationFanin`, independently of how many leaves are prepared at
 * once.
 */
const DEFAULT_LEAF_CONCURRENCY = 4;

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

// ── failure layering ───────────────────────────────────────────────────────

/**
 * Which LAYER of the compaction pipeline a failure belongs to.
 *
 * The operator log used to answer "compaction failed" for every one of these, and
 * that single answer is why the three in-flight timeout reports could not be told
 * apart: a summary call cut by the transport, a leaf that exhausted its retries, a
 * sweep that spent its clock, and a commit the host refused are four different
 * states, with four different next actions. Naming the layer is the whole fix —
 * none of the layers changes behaviour here.
 *
 * The layers, in pipeline order:
 *   - `stream`    the model call itself (idle/watchdog, upstream 5xx, transport).
 *                 One attempt failed; the retry ladder owns the decision.
 *   - `leaf`      the summary this leaf produced (empty response, token cap,
 *                 shrink refusal). The current leaf failed; the ladder may fall
 *                 through to the deterministic rung or end this pass.
 *   - `batch`     a foreground sweep's own budget (hard clock, soft target, pass
 *                 count). One `compaction/partial`, floor kept.
 *   - `commit`    the durable transaction (stability, shrink gate, persistence
 *                 flush). Nothing landed; the surface is unchanged or uncertain.
 *   - `lifecycle` the host gate around a background commit (a turn opened, the
 *                 agent is not idle). A yield, not a failure.
 *   - `cancel`    a signal the engine did not choose (user abort, engine dispose).
 *                 The work stops; it is not evidence about the span.
 *   - `config`    a route this engine cannot price. A configuration fault.
 *
 * Deliberately a pure function of the error, so it can be unit-tested without an
 * engine and every call site reports the same name for the same failure.
 * @param error - whatever a compaction step threw.
 * @returns `{ layer, code }`; both are strings, `unknown` when nothing matches.
 */
export function classifyCompactionFailure(error) {
  const code = typeof error?.code === "string" && error.code.length > 0 ? error.code : undefined;
  const name = typeof error?.name === "string" && error.name.length > 0 ? error.name : undefined;
  const message = String(error?.message ?? "");
  // Cancellation first: an abort can arrive wrapped in any of the shapes below, and
  // calling it a stream or commit failure would blame the span for the operator's
  // decision.
  if (code === "ABORT_ERR" || name === "AbortError" || /\baborted\b|cancelled|canceled/iu.test(message)) {
    return { layer: "cancel", code: code ?? "aborted" };
  }
  if (error instanceof TargetPressureConfigError) return { layer: "config", code: code ?? "config" };
  if (name === "ManualCompactionError") {
    // The manual path labels its own exit: the CODE carries the stage the region
    // transaction recorded (throwManualFailure), so the layer follows it — a
    // commit-stage failure must not read as a leaf failure (t48's logs showed the
    // generic wrapper line with no stage, and the two production failures could not
    // be told apart).
    if (code === "persistence" || code === "commit" || code === "changed") return { layer: "commit", code };
    if (code === "busy") return { layer: "lifecycle", code };
    if (code === "cancelled") return { layer: "cancel", code };
    // "summary": the body was produced but did not fold — a leaf-stage outcome.
    return { layer: "leaf", code: code ?? "manual" };
  }
  if (code === "busy") return { layer: "lifecycle", code };
  if (code === "persistence") return { layer: "commit", code };
  if (code === "changed" || name === "SurfaceChangedError") return { layer: "commit", code: code ?? "changed" };
  if (/not found in surface|no longer on the surface/iu.test(message)) return { layer: "commit", code: code ?? "changed" };
  if (code === "SUMMARY_EMPTY" || code === "MAX_TOKENS" || code === "LEAF_EXHAUSTED" || code === "SUMMARY_NOT_SHRINKING") {
    return { layer: "leaf", code };
  }
  if (error instanceof LlmError) return { layer: "stream", code: code ?? "llm" };
  if (/idle timeout|stream idle|upstream|transport|ETIMEDOUT|ECONNRESET|socket hang up|timed out/iu.test(message)) {
    return { layer: "stream", code: code ?? "stream" };
  }
  if (/not smaller than|shrink|produced no text|truncated at the token cap/iu.test(message)) {
    return { layer: "leaf", code: code ?? "leaf" };
  }
  return { layer: "unknown", code: code ?? "unknown" };
}

/** Most characters one rendered diagnostic may occupy, marker included. */
const MANUAL_CAUSE_MAX_CHARS = 700;
/** Characters allowed for the wrapper's own identity, and for one cause level. */
const MANUAL_CAUSE_IDENTITY_CHARS = 220;
const MANUAL_CAUSE_LEVEL_CHARS = 160;
/** Levels of the cause chain printed before the rest is summarised by count. */
const MANUAL_CAUSE_MAX_LEVELS = 5;

/**
 * Render one ManualCompactionError for an operator line: the stage code, the
 * original error identity, and a bounded cause chain - the parts t48's production
 * logs lost when the wrapper's generic message was printed alone.
 *
 * Two guarantees, both load-bearing on the failure path:
 *   - REDACTED. The chain is other people's text, and it reaches two durable sinks.
 *   - BOUNDED. Each message and the whole line have a character budget, and the chain
 *     stops after a handful of levels with a count of what was left out.
 * It never prints session or message content, only error identities.
 * @param error - the thrown value, usually a ManualCompactionError.
 * @returns the diagnostic line.
 */
export function describeManualCause(error) {
  const code = typeof error?.code === "string" ? error.code : "manual";
  const identity = boundText(redactSecrets([error?.name, error?.message].filter((part) => typeof part === "string" && part.length > 0).join(": ")), MANUAL_CAUSE_IDENTITY_CHARS);
  const levels = [];
  let omitted = 0;
  let current = error?.cause;
  // Walked by hand rather than through errorChain: the depth has to be bounded, and a
  // chain of forty nested wrappers says nothing an operator can act on past the fifth.
  while (current !== undefined && current !== null) {
    const next = current instanceof Error ? current.cause : undefined;
    if (levels.length >= MANUAL_CAUSE_MAX_LEVELS) {
      omitted += 1;
      current = next;
      continue;
    }
    const text = current instanceof Error
      ? (current.message === "" ? current.name : `${current.name}: ${current.message}`)
      : describeError(current);
    levels.push(boundText(redactSecrets(text), MANUAL_CAUSE_LEVEL_CHARS));
    current = next;
  }
  const chain = levels.length === 0 ? "<no cause>" : levels.join(" <= ") + (omitted > 0 ? ` <= (+${omitted} more)` : "");
  const line = `stage=${code} ${identity} <= ${chain}`;
  return line.length <= MANUAL_CAUSE_MAX_CHARS ? line : boundText(line, MANUAL_CAUSE_MAX_CHARS);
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
  if (estimateEntryTokens(text) <= limit) return text;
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

const hasAnchorPointer = (text) => /\(seq \d+\)/u.test(text);

/**
 * The smallest summary target this engine can honour for ONE job.
 *
 * Not a new product number: 64 is the budget the deterministic rung has always
 * been built to fit (see `deterministicCheckpoint`'s `Math.max(64, budget)`), and
 * it is the point below which the six-section contract cannot be answered at all.
 * `summaryFloorTokens` is a PLANNING floor - it decides which spans are worth a
 * call - so a model that explicitly asks for a shorter summary is honoured down to
 * this number and VERIFIED afterwards by the shrink gate and the reported body
 * size, instead of being silently clamped to the planning floor.
 */
export const MIN_SUMMARY_TARGET_TOKENS = 64;

// Keep the index budget independent of the status line and omission notice.
function deterministicCheckpoint(prepared, budgetTokens, summaryAvailable = false) {
  const header = summaryAvailable
    ? ["## 逐字锚点", "[DETERMINISTIC anchor index]"]
    : ["## 摘要状态", "[无语义摘要；原文保留。]", "## 逐字锚点"];
  const seqs = prepared.shadowedSeqs;
  const share = Math.max(16, Math.floor(budgetTokens / Math.max(1, seqs.length)));
  const dropped = [];
  const anchors = [];
  let used = 0;
  for (const seq of seqs) {
    const event = resolveEventAt(prepared.session, seq);
    if (event === undefined) {
      dropped.push(seq);
      continue;
    }
    // Engine notices are non-facts (t38): the deterministic rung must not quote
    // one as a verbatim anchor any more than the model path may summarize it
    // into a checkpoint body. Counted as dropped, with the omission note intact.
    const derivedForFilter = prepared.session.deriveEventMessage(event);
    if (isEngineNoticeMessage(derivedForFilter)) {
      dropped.push(seq);
      continue;
    }
    const rendered = renderEventBody(prepared.session, event);
    const body = String(rendered?.body ?? "");
    // Nested checkpoints otherwise repeat the wrapper and bury the state.
    const nested = isCheckpointSource(derivedForFilter?.source) || body.includes("<compacted-checkpoint>");
    const source = nested ? splitCheckpoint(body).prose : body;
    const line = source.split("\n").map((part) => part.trim()).find((part) => part &&
      !/^(?:This is an automatically generated checkpoint|RECALL:|<\/?compacted-checkpoint>|自动压缩:|手动 \/compact:|主动压缩:|尾部原文保留:|#{1,6}\s|\[lcm |\[deterministic|\[reasoning\]|\[tool-call )/iu.test(part));
    let wrote = false;
    if (line && used < budgetTokens) {
      const prefix = `(seq ${seq}) `;
      const room = Math.min(budgetTokens - used, share);
      let excerpt = line.slice(0, room * 4);
      while (excerpt && estimateEntryTokens(prefix + excerpt + "\n") > room) {
        excerpt = excerpt.slice(0, Math.floor(excerpt.length * 0.8));
      }
      if (excerpt) {
        anchors.push(prefix + excerpt);
        used += estimateEntryTokens(prefix + excerpt + "\n");
        wrote = true;
      }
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
    lines.push(`[truncated: ${dropped.length} of ${seqs.length} nodes NOT carried below (${where}); restore via lcm_expand.]`);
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
function hardShrinkConstraint(writtenTokens, limitTokens, skeleton = SUMMARY_SKELETON) {
  const [anchorHeading, ...stateHeadings] = skeleton;
  const anchorSection = anchorHeading.replace(/^#+\s*/u, "");
  return [
    `HARD CONSTRAINT — the previous attempt was rejected: it produced a summary LONGER than the span it replaced (${writtenTokens} estimated tokens against ${limitTokens}).`,
    `The summary body MUST be shorter than ${limitTokens} tokens. That is a hard upper bound, not a target.`,
    `Keep the "${anchorSection}" index within its budget. First merge duplicate anchors and remove low-priority ones, then shorten repeated prose.`,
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
// A count, not a size: at least one preparation in flight, and no upper bound
// asserted here - what a route can carry is an operator decision. The engine clamps
// the width per pass by what that pass still owes (compactPressure's planWidth).
const leafConcurrencySchema = z.number().step(1).min(1);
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
    contextThresholdRatios: z.object({
      below128k: thresholdRatioSchema,
      from128kTo256k: thresholdRatioSchema,
      from256kTo512k: thresholdRatioSchema,
      from512k: thresholdRatioSchema
    // Schemastery objects implicitly default to {}. Keep an absent table absent
    // through Loader validation; config.js supplies all omitted tier defaults.
    // No numeric schema defaults: simplify() must preserve explicit values.
    }).default(undefined),
    headroomTokens: headroomTokensSchema,
    retainRatio: retainRatioSchema,
    retainTokens: retainTokensSchema,
    maxTokens: maxTokensSchema,
    checkpointCap: checkpointCapSchema,
    summaryRatio: z.number(),
    summaryFloorTokens: maxTokensSchema,
    leafSpanTokens: maxTokensSchema,
    leafConcurrency: leafConcurrencySchema,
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
    // ── threshold-approach model reminder ──
    pressureNotice: z.boolean(),
    pressureNoticeBand: z.number(),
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
    vectorStoreBackend: z.union([z.const("sqlite"), z.const("redis")]),
    vectorReadCache: z.union([z.const("off"), z.const("redis")]),
    vectorRedisNamespace: z.string().min(2).max(256),
    vectorRedisCredential: z.string(),
    vectorRedisMaxEntries: maxTokensSchema,
    vectorRedisMaxBytes: maxTokensSchema,
    vectorRedisTtlMs: maxTokensSchema,
    vectorRedisTimeoutMs: maxTokensSchema,
    vectorBaseUrl: z.string(),
    vectorRerankBaseUrl: z.string(),
    vectorRerankTimeoutMs: maxTokensSchema,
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
  /**
   * Sessions with a continuation job in flight.
   *
   * Separate from `prepPasses` on purpose: they guard two different features, and a
   * shared guard would make one of them look busy while only the other was running.
   */
  backgroundPasses = new Set();
  /** Sessions with a model-requested commit running at the idle boundary. */
  proactivePasses = new Set();
  /**
   * Token-targeted background compaction jobs, one per session.
   *
   * Separate from `leafPrep` because the two hold DIFFERENT bodies: `leafPrep` caches
   * a `summarizeLeaf` result for the foreground to promote, while a job holds the
   * `compileRegionLeaf` output that `compactSurfaceRegion` accepts as `precompiled`.
   * Both are keyed by `preparedLeafKey`, so they agree about what "the same span" means.
   */
  backgroundJobs = new Map();
  manualBackgroundRequests = new Map();
  /**
   * Floors a FOREGROUND sweep already committed to and did not reach.
   *
   * This map IS the trigger, and it is the reason this feature needs no config key: an
   * entry exists only because an automatic pressure sweep already fired in this session
   * and stopped short of the floor it priced. The background job is the CONTINUATION of
   * that pass — not speculation about a future one — so it never causes a model call a
   * sweep would not have made, and `auto` remains the only switch.
   *
   * Cleared when the floor is reached, when the route or the configuration changes, and
   * when the session goes away (the pass deletes on completion).
   */
  pendingFloors = new Map();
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
    /**
     * Sessions whose last durability flush FAILED: session id -> { since, suppressed }.
     *
     * The host keeps the in-memory session authoritative and its JSONL write buffer
     * ordered, so a failed sessions.flush loses nothing and commits nothing durable -
     * but it also means the surface already folded in memory. The host's own checkpoint
     * policy is fail-closed at the model and tool boundaries, and this engine matches
     * it: once a flush fails, nothing else is priced, generated or committed for that
     * session until a PROBE flush at a safe boundary succeeds.
     *
     * Why the probe and not "the next commit's flush": with the engine stopped, a commit
     * never happens, so a latch cleared only by a commit flush would never clear. The
     * probe is what breaks the deadlock.
     */
    this.flushLatch = new Map();
    /**
     * Diagnostic chain state (t70): a per-session decision ledger that suppresses
     * repeated identical evaluations, plus the counter behind decision ids.
     *
     * Observability only - nothing below reads it to make a decision.
     */
    this.diagnostics = new DecisionLedger();
    /** session id -> the decision id its background job was started under. */
    this.decisionByJob = new Map();
    /** Threshold-approach reminder state: key = session + route, value = fired-at ms. */
    this.pressureNotices = newNoticeState();
    // Approach keys already hydrated from the durable V4 rows this process has seen.
    this.pressureNoticesHydrated = new Set();
    /** session id → the `turn/end` instant whose idle gap was already swept. */
    this.idleSweptAt = new Map();
    /** Armed nightly timer; always scheduled so the panel toggle needs no restart. */
    this.nightlyTimer = null;
    this.nightlyRunning = false;
    // The model-requested compaction ledger. Its candidates are the SAME ranges the
    // automatic sweep would take, so a model can never reach a span the planner would
    // refuse; what it adds is the decision of WHICH range and WHEN, which only the
    // conversation's owner can make.
    // Prepared bodies outlive the process: a paid summary must survive a reload even
    // though the model that wrote it does not. The store holds the compiled ENTRIES
    // and the span key; adoption re-hashes the span before it is trusted.
    this.preparedBodies = new PreparedBodyStore({ dir: preparedRoot() });
    this.proactive = new ProactiveCompaction({
      meter: this.ctx.tokenMeter,
      compile: (prepared, agent, signal, options) => this.compile(prepared, agent, signal, options),
      directHandoff: (prepared, agent, options) => this.compileDirectHandoff(prepared, agent, options),
      config: this.config,
      dir: proactiveRoot(),
      // The model's preparation window is the SAME resource decision the automatic
      // sweep makes, so the two cannot disagree about how many calls one route carries.
      maxConcurrent: this.leafConcurrency(),
      // The rung's own minimum, so the tool's published window and the summary
      // ladder cannot disagree about the smallest target this engine can honour.
      minSummaryTargetTokens: MIN_SUMMARY_TARGET_TOKENS,
      log: (session, event, level, message, details) => this.logCompaction(session, event, level, message, details)
    });
    this.armNightlySweep();
    // The idle consumer of a model-requested commit is registered unconditionally and
    // yields to the automatic listener whenever `auto` is on, so a hot toggle never has
    // to re-wire it and the automatic registration keeps the last word.
    this._proactiveIdleDisposer = this._registerProactiveIdleBoundary();
    this._syncAuto();
    this._manualBoundaryDisposer = this._registerManualBackgroundBoundary();
    this._registerProactiveTool();
    // The panel reaches this row through the live registry: the engine row and the
    // tool row are separate Cordis rows, so a key on one of them has no other way
    // to find the other's instance. Registration is an effect, so unloading the
    // row also withdraws it from the panel's patch routing.
    if (typeof this.ctx?.effect === "function") {
      this.ctx.effect(() => {
        const unregister = registerLiveConsumer(
          "compaction-lcm",
          "compaction",
          () => hotKeysFor("compaction"),
          (patch, options) => this.applyConfig(patch, options),
          () => this.describeLive()
        );
        // Detached background model calls are not Cordis listeners, so scope disposal
        // must explicitly revoke them before the old engine can outlive its plugin row.
        return () => {
          this._cancelBackgroundJobs("compaction engine disposed", { close: true });
          this._manualBoundaryDisposer?.();
          this._manualBoundaryDisposer = null;
          this._proactiveIdleDisposer?.();
          this._proactiveIdleDisposer = null;
          // A model-requested preparation is a detached model call as well, and its
          // body only lives in memory: report it as interrupted rather than letting a
          // reload erase the fact that it ever existed (the t3 blind spot).
          this.proactive?.interruptAll("compaction engine disposed");
          unregister?.();
        };
      });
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
  /**
   * A fresh decision id for one compaction decision.
   *
   * Short, monotonic within the process, and never derived from the session id: the
   * point of the id is that a reader can follow ONE decision through its leaf, its
   * commit and its terminal, without the log carrying the identity of the conversation.
   * @returns the id, e.g. `d1a`.
   */
  nextDecisionId() {
    // PROCESS-WIDE, not per instance: several engines are mounted at once (one per agent
    // preset) and each used to start its own sequence at 1, so two sessions on two engines
    // both emitted "d1" and a log reader could not tell them apart.
    return nextDecisionId();
  }

  /**
   * The decision id a session's background job was started under.
   *
   * Lazy by design: a prototype-only engine (the test harnesses build those, and a
   * subclass may not run this constructor body) has no map, and a diagnostic field must
   * never be the reason an engine throws.
   * @param sessionId - the session id, if there is one.
   * @returns the id, or `unavailable` when this instance never started a job for it.
   */
  decisionFor(sessionId) {
    return this.decisionByJob?.get(sessionId) ?? "unavailable";
  }

  /**
   * Record the decision id a session's background job is being started under.
   * @param sessionId - the session id.
   * @param decisionId - from {@link nextDecisionId}.
   */
  rememberDecision(sessionId, decisionId) {
    if (this.decisionByJob === undefined) this.decisionByJob = new Map();
    this.decisionByJob.set(sessionId, decisionId);
  }

  /**
   * Record ONE pressure evaluation in the structured log, with skip aggregation.
   *
   * The gate runs every step, so the interesting information is not the individual row
   * but the transition: what changed, and how many identical rows preceded it. A
   * transition always speaks; a repeat speaks on the 1/2/4/8 schedule.
   *
   * Every field the host does not expose is written as `unavailable` rather than
   * guessed - a fabricated number in a diagnostic log reads as evidence.
   * @param agent - the agent whose session is being priced.
   * @param trigger - the trigger that asked (pressure / context-overflow / model-switch).
   * @param input - `{ target, context, spec, measurement, required, decision, reason }`.
   * @returns the decision id when a row was written, otherwise undefined.
   */
  logPressureDecision(agent, trigger, input) {
    const sessionId = agent?.session?.id;
    const route = input?.target === undefined ? UNAVAILABLE : diagnosticField(input.target.provider + "/" + input.target.model);
    const key = sessionTag(sessionId) + "|" + route + "|" + diagnosticField(trigger);
    const decision = input?.decision === "compact" ? "compact" : "skip";
    const reason = diagnosticField(input?.reason);
    if (this.diagnostics === undefined) this.diagnostics = new DecisionLedger();
    const noted = this.diagnostics.note(key, decision, reason);
    // A DECISION THAT ACTS ALWAYS GETS A ROW (and therefore an id). Aggregation exists to
    // keep a per-step SKIP from flooding the log; suppressing a compact would mint an id
    // the caller hands to a job whose parent row was never written, which is the same
    // broken chain this id was added to close.
    if (noted.log !== true && decision === "skip") return undefined;
    const decisionId = decision === "compact" ? this.nextDecisionId() : undefined;
    this.logCompaction(agent?.session, "compaction/pressure", "info",
      `pressure ${decision}: ${reason} (${noted.suppressed === 0 ? "first" : noted.suppressed + " repeated"})`,
      {
        decisionId,
        sessionTag: sessionTag(sessionId),
        trigger: diagnosticField(trigger),
        route,
        window: diagnosticField(input?.context?.contextWindow),
        measured: diagnosticField(input?.measurement?.totalTokens),
        threshold: diagnosticField(input?.spec?.thresholdTokens),
        retain: diagnosticField(input?.spec?.retainTokens),
        required: input?.required === true,
        decision,
        reason,
        transition: noted.transition,
        suppressed: noted.suppressed,
        repeatCount: noted.count
      });
    return decisionId;
  }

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
    // Turning automatic compaction off cancels outstanding background work: a job is
    // automatic compaction by another name, and committing one after the switch went
    // off would be exactly the behaviour the switch promises to stop.
    if (!active) this._cancelBackgroundJobs("automatic compaction was switched off");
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
    // The ledger prices offers against the config that was live when it was built, and
    // an offer must not survive a knob change that re-prices the same span.
    if (this.proactive !== undefined) {
      this.proactive.config = next;
      // The ledger's candidate window and its JOB_CAPACITY come from the engine's
      // configured leaf window. Leaving them at the construction value meant a hot
      // change reported an 8-wide engine beside a 4-wide tool.
      this.proactive.maxConcurrent = this.leafConcurrency();
    }
      // Any hot key may have changed what a background job is worth: the target, the
      // leaf width, the retention. Its queued bodies were priced under the old values,
      // so the whole job goes. `applyConfig` already stages+commits atomically, which is
      // why this is safe to do unconditionally.
      this._cancelBackgroundJobs("the configuration changed");
      // A prepared body was priced under the OLD window (floor/cap/ratio), and the
      // tool published that window to the model. Keeping it would commit a summary
      // the new configuration may not support, so the ledger is invalidated too.
      this.proactive?.interruptAll("the configuration changed");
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
   * Whether THIS engine is the compaction provider for `agent`.
   *
   * The host mounts one engine per agent preset — five `engine/start` lines in one
   * second on a real profile — and Cordis delivers an event to every listener whose
   * SCOPE ANCESTRY matches. Ancestry is not ownership: all five engines see the same
   * agent, and without this check all five price it, fold it, and append their own
   * threshold notice (measured: two identical notices 5 ms apart on one session).
   *
   * The answer comes from the retained preset composition when present, otherwise
   * the agent's Cordis service realm. RC1 scope parenting does not propagate a
   * preset's isolate realm to agent.ctx. Service reads may return a traceable Proxy,
   * so the identity comparison still unwraps `symbols.original`.
   *
   * FAILS CLOSED. An agent with no ctx, a scope with no provider, or a throwing
   * lookup all mean "not mine". There is deliberately no "first engine wins" fallback:
   * a wrong owner compacts a session nobody asked it to.
   * @param agent - the agent the event names.
   * @returns true only when this engine is that agent's compaction provider.
   */
  ownsAgent(agent) {
    if (agent === undefined || agent === null) return false;
    const unwrap = (value) => (value === undefined || value === null ? value : value[symbols.original] ?? value);
    const provided = compactionForAgent(agent);
    if (provided === undefined || provided === null) return false;
    return unwrap(provided) === unwrap(this);
  }

  /**
   * Record a failed durability flush for one session.
   *
   * Called from every path that can observe code === "persistence". Recording is
   * idempotent: the first failure starts the suppression count and later ones only
   * refresh the timestamp, so the 1/2/4/8 line counts elapsed attempts rather than
   * whichever of the three commit paths happened to see it first.
   * @param session - the session whose flush failed.
   * @param error - the error the transaction surfaced.
   */
  _latchFlushFailure(session, error) {
    if (session === undefined || session === null) return;
    // A prototype-only engine (the test harnesses build those, and so does any subclass
    // that does not run this constructor body) has no map yet. Creating it on first use
    // keeps the guard in one place instead of asking every harness to know about it.
    if (this.flushLatch === undefined) this.flushLatch = new Map();
    const existing = this.flushLatch.get(session.id);
    if (existing !== undefined) {
      existing.at = Date.now();
      return;
    }
    this.flushLatch.set(session.id, { since: Date.now(), suppressed: 0 });
    engineDebug(this.config, `durability latch armed for ${session.id}: ${describeError(error)}`);
    // Also a STRUCTURED row: without it the panel feed and the compaction/* chain have
    // no explanation for a session that has silently stopped compacting, and "the
    // engine went quiet" is exactly the state this latch creates.
    this.logCompaction(session, "compaction/latch", "warn", `durability latch armed: ${describeError(error)}`, {
      sessionTag: sessionTag(session.id),
      decisionId: this.decisionFor(session.id),
      phase: "armed",
      suppressed: 0,
      error: diagnosticField(describeError(error))
    });
  }

  /**
   * Whether this session is latched (synchronous; no probe).
   *
   * Every scheduling decision consults it, so nothing new is started while the last
   * checkpoint is still only in memory.
   * @param agent - the agent at a boundary.
   * @returns true when the caller must not price, generate or commit.
   */
  _flushLatched(agent) {
    const id = agent?.session?.id;
    // No map means no failure was recorded by this instance: nothing to honour, and a
    // prototype-only engine must not be silently disabled.
    if (id === undefined || this.flushLatch === undefined) return false;
    return this.flushLatch.has(id);
  }

  /**
   * The safe-boundary PROBE: retry the flush that was failing, and lift the latch
   * only when it succeeds.
   *
   * A failed probe is a no-op with doubling suppression - the same 1/2/4/8 shape the
   * misconfigured-route warning uses - because a storage outage hits every step and one
   * line per step is the noise that hides the outage.
   * @param agent - the agent at the boundary.
   * @returns true when this boundary must be skipped entirely.
   */
  async _flushGate(agent) {
    const session = agent?.session;
    if (session === undefined || session === null) return false;
    const entry = this.flushLatch?.get(session.id);
    if (entry === undefined) return false;
    try {
      await this.ctx.sessions.flush(session);
    } catch (error) {
      entry.suppressed += 1;
      const count = entry.suppressed;
      // 1, 2, 4, 8 ...: the first failure speaks, then it doubles.
      if ((count & (count - 1)) === 0) {
        engineDebug(this.config, `durability probe failed (${count} suppressed attempt${count === 1 ? "" : "s"}): ${describeError(error)}; compaction stays off for this session until a flush completes`);
        this.logCompaction(session, "compaction/latch", "warn", `durability probe failed: ${describeError(error)}`, {
          sessionTag: sessionTag(session.id),
          decisionId: this.decisionFor(session.id),
          phase: "probe-failed",
          suppressed: count,
          error: diagnosticField(describeError(error))
        });
      }
      return true;
    }
    this.flushLatch.delete(session.id);
    engineDebug(this.config, `durability latch released for ${session.id}: the probe flush completed; compaction resumes`);
    this.logCompaction(session, "compaction/latch", "info", "durability latch released: the probe flush completed", {
      sessionTag: sessionTag(session.id),
      decisionId: this.decisionFor(session.id),
      phase: "released",
      suppressed: entry.suppressed
    });
    return false;
  }

  _registerManualBackgroundBoundary() {
    const dispose = this.ctx.on("agent/pre-step", async ({ agent, signal }, next) => {
      if (this.config.auto === true || !this.ownsAgent(agent)) return next();
      const sessionId = agent?.session?.id;
      if (sessionId === undefined) return next();
      // Always probe a prior durability failure, even after its manual request was
      // terminally cleared; recovery enables a fresh request, never replays old work.
      if (await this._flushGate(agent)) return next();
      // A MODEL-REQUESTED checkpoint is consumed here as well: while `auto` is off the
      // automatic pre-step is not registered at all, and `lcm_compact commit` only queues
      // the body. This is the same safe boundary the automatic path uses — between steps,
      // where the tool-call/result pair of the requesting call is closed.
      if (signal?.aborted !== true && this.proactive?.hasScheduled(sessionId) === true) {
        try {
          const requested = await this._commitProactive(agent, signal, "current-turn");
          if (requested !== null) return next();
        } catch (error) {
          engineDebug(this.config, `model-requested commit at the pre-step boundary failed: ${describeError(error)}`);
        }
      }
      if (!this.manualBackgroundRequests.has(sessionId)) return next();
      try {
        await this._commitBackgroundAtBoundary(agent, signal);
      } catch (error) {
        if (error?.code === "persistence" || error?.cause?.code === "persistence") this._latchFlushFailure(agent.session, error);
        const job = this.backgroundJobs.get(sessionId);
        if (job !== undefined) this._settleBackground(agent.session, "manual boundary commit failed", {
          phase: "error", message: "manual background compaction ended at the pre-step boundary",
          details: { sourceCommandId: job.sourceCommandId, error: diagnosticField(describeError(error)) }
        });
      }
      return next();
    });
    return typeof dispose === "function" ? dispose : () => {};
  }

  /**
   * Register the idle consumer of a model-requested commit.
   *
   * With `auto` on, the automatic idle listener already runs this through
   * `_backgroundCompact`. With `auto` off there was no consumer at all: a body the
   * model scheduled stayed `commit_scheduled` forever, because the turn that asked for
   * it is the last turn. Idle is the second safe boundary — no turn is open, so the
   * commit takes the `owner: null` shape the background path proves — and this listener
   * yields to the automatic one while `auto` is on so the two never both run.
   * @returns a disposer.
   */
  _registerProactiveIdleBoundary() {
    const dispose = this.ctx.on("agent/status", ({ agent, status }) => {
      if (status !== "idle" || this.config.auto === true) return;
      const session = agent?.session;
      if (session === undefined || session === null) return;
      if (!this.ownsAgent(agent)) return;
      if (this.proactive?.hasScheduled(session.id) !== true) return;
      // A manual request is the operator's own work and is already driving its job.
      if (this.manualBackgroundRequests?.has(session.id) === true) return;
      // The host reports `maintenance` as idle too. A body committed with `owner: null`
      // while a turn is still open is refused as busy and would be settled `failed`,
      // burning the prepared span; leave it queued for the next real boundary instead.
      if (inspectCompactionEntryState(sessionEvents(session)).openTurn !== null) return;
      this._runScheduledCommit(agent);
    });
    return typeof dispose === "function" ? dispose : () => {};
  }

  /**
   * Register automatic between-step pressure, model-switch pressure, and
   * model-request overflow recovery. `compactIfNeeded` and `compactPressure`
   * stay dynamically dispatched so subclass overrides are honored at event time.
   *
   * Handles pressure, idle status, model switches, session events and overflow
   * recovery across both versions of the request event.
   */
  _registerAutomaticCompaction() {
    const { ctx } = this;
    const logResult = (result, trigger) => {
      ctx.logger.info(`compaction (${trigger}): shadowed ${result.shadowedSeqs.length} surface nodes (seqs ${result.shadowedRange.start}-${result.shadowedRange.end}, ~${result.shadowedTokenCount} tokens) with the instant compiler`);
    };
    const disposers = [];
    disposers.push(ctx.on("tools/result", (exec, result) => {
      if (exec.name !== "read" || result.isError || !this.ownsAgent(exec.agent)) return;
      const path = exec.arguments?.file_path;
      if (typeof path === "string") feedbackFor(exec.agent.session).read(path);
    }));
    disposers.push(ctx.on("agent/pre-step", async ({ agent, signal, turn, step }, next) => {
      // NOT MY AGENT: another engine row is the provider for this session, so this
      // listener must be a pass-through. It still sits in the chain (Cordis delivers
      // by scope ancestry), it just has nothing to say about the step.
      if (!this.ownsAgent(agent)) return next();
      // DURABILITY LATCH (fail-closed, host checkpoint-policy shape): if the last flush
      // failed, this boundary probes FIRST and does nothing else while it still fails -
      // no pricing, no generation, no commit, and no notice claiming a sweep is on its
      // way. Fresh pricing against a surface whose last checkpoint is not durable would
      // only add another fold nobody can recover from.
      if (await this._flushGate(agent)) return next();
      if (!signal.aborted) try {
        if (agent.session?.surface !== undefined) feedbackFor(agent.session).beginStep(turn, step);
        // THE SAFE BOUNDARY for a model-requested checkpoint. A tool call is always
        // inside a tool-call/result pair, and replacing a span that straddles the pair
        // is exactly what the region transaction refuses; between steps the pair is
        // closed, so a body the model asked to commit is applied HERE and the model
        // reads the result on its next step.
        const requested = await this._commitProactive(agent, signal, "current-turn");
        if (requested !== null) return next();
        // FAST BOUNDARY: fold a body an earlier tick already paid for. This is a
        // transaction only - no model call - so the turn is not delayed by it.
        const folded = await this._commitBackgroundAtBoundary(agent, signal);
        if (folded !== null) logResult(folded.compiled === undefined ? folded : { shadowedSeqs: folded.shadowedSeqs ?? [folded.start], shadowedRange: { start: folded.start, end: folded.end }, shadowedTokenCount: folded.shadowedTokens }, "background body");
        // Commit prepared bodies before the local append-only tool-result previews:
        // changing the surface first would stale a body that was already paid for.
        if (agent.session?.surface !== undefined) {
          const feedback = feedbackFor(agent.session);
          ingress(agent.session, this.ctx.tokenMeter, feedback);
          const local = localCut(agent.session, this.ctx.tokenMeter, feedback);
          if (local !== null) applyPreview(agent.session, this.ctx.tokenMeter, feedback, local.seq, local.text, "cut");
        }
        // SOFT THRESHOLD: `compactIfNeeded` prices the route and HANDS the work to the
        // background job (see the `defer` option below), then returns — the turn is
        // never delayed by a model call. A returning-from-idle sweep is the exception
        // (its prefix is already cold, so paying before the request is free), and every
        // emergency path (overflow, model switch) keeps its synchronous shape.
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
        // A ManualCompactionError wraps the real fault: printing its generic message
        // alone is how t48's two production failures became indistinguishable. The
        // cause-aware line keeps stage, original identity, and the bounded chain.
        const message = error?.name === "ManualCompactionError" ? describeManualCause(error) : describeError(error);
        // LAYERED on purpose: a step that failed because the transport went quiet and a
        // step that failed because the model wrote nothing usable read identically
        // before this, and they call for different actions (wait/retry vs inspect the
        // span). The layer name is the whole report — behaviour is unchanged.
        const failure = classifyCompactionFailure(error);
        ctx.logger.warn(sinkLine(`step compaction failed [${failure.layer}/${failure.code}]: ${message}; continuing the turn`));
        // Also to the debug log: ctx.logger.warn is invisible from a headless
        // run's stderr, and "compaction silently never fires" looked exactly
        // like "compaction fired and failed" until this line existed.
        engineDebug(this.config, `step compaction failed [${failure.layer}/${failure.code}]: ${message}`);
        // The serial commit paths (manual /compact and a one-leaf sweep) surface their
        // durability failure here rather than in a catch of their own, so the latch is
        // armed from the same classification the log line uses.
        if (failure.layer === "commit" && failure.code === "persistence") this._latchFlushFailure(agent.session, error);
      }
      // ── threshold-approach engine notice ────────────────────────────────
      // The sweep is already priced above; this is the model-visible heads-up.
      // t38/t33: the notice is DURABLE (host architecture has no request-only
      // plugin seam and "model-visible means logged"), so it is made safe
      // instead of pretended-ephemeral: a labelled engine source, prose that
      // repeats the label, TRUE scheduling copy chosen from real state, and a
      // region-side non-fact handling that keeps it out of checkpoint bodies.
      // Frequency: resolved pressureNoticeBand + arm/release hysteresis + a
      // wall-clock floor that survives re-arms (pressure-notice.js).
      if (this.config.pressureNotice !== true || signal.aborted) return next();
      const decision = await next();
      if (decision.kind === "reject" || decision.messages.length === 0) return decision;
      try {
        const header = agent.session.requestHeader();
        const target = header?.config;
        if (target === undefined || target.provider.length === 0 || target.model.length === 0) return decision;
        const policy = resolveTargetPolicy(this.config, target);
        const info = await this.ctx.llm.resolveModelInfo(target.provider, target.model, signal);
        if (info.context === undefined) return decision;
        const spec = resolveCompactSpec(policy, info.context.contextWindow, reservedCompletionTokens(header, info.defaultMaxTokens));
        const measured = this.ctx.tokenMeter.measure(agent.session).totalTokens;
        const route = target.provider + "/" + target.model;
        const key = agent.session.id + "\u0000" + route;
        const now = Date.now();
        // t61: the notice state resets with the process, but the DURABLE record of a
        // sent notice is its admitted user/message row. Hydrate once per key from the
        // session log so a restarted engine does not re-fire for the approach that
        // already spoke (the wall-clock floor anchors on the persisted send time).
        if (!this.pressureNoticesHydrated.has(key)) {
          this.pressureNoticesHydrated.add(key);
          hydrateFromDurableRows(this.pressureNotices, key, agent.session.log);
        }
        if (!shouldNotice(this.pressureNotices, key, measured, spec.thresholdTokens, now, this.config.pressureNoticeBand)) return decision;
        // TRUE copy: "scheduled" only when the engine really has work arranged
        // (active background job, owed floor). Otherwise the text says the sweep
        // will run at the threshold crossing and nothing is running yet.
        const scheduled = this.backgroundJobs.has(agent.session.id)
          || this.pendingFloors.has(agent.session.id)
          || (this.proactive?.hasActive(agent.session.id) === true);
        // auto=false changes WHAT the copy may claim: no automatic sweep exists
        // to point at, so the text must not say one will start at the threshold.
        // Real status facts: cumulative committed checkpoint summaries in the
        // durable log, and the host surface's replacement generation (the real
        // checkpoint generation, not a fabricated window id).
        const compressionCount = agent.session.log.filter(isCheckpoint).length;
        const checkpointGeneration = agent.session.surface.replaceGeneration;
        const schedule = { scheduled, auto: this.config.auto === true, compressionCount, checkpointGeneration };
        const notice = createUserMessage({
          content: [{ type: "text", text: noticeText(measured, spec.thresholdTokens, route, schedule) }],
          // V4 producer kind: a retired plugin wrapper ("plugin") is rejected at
          // session adoption, so the notice is attributed to this producer directly.
          source: { kind: "plugin:compaction-lcm", form: "pressure-notice" }
        });
        consumeNotice(this.pressureNotices, key, now);
        engineDebug(this.config, `pressure notice attached: measured=${measured} threshold=${spec.thresholdTokens} remaining=${Math.max(0, spec.thresholdTokens - measured)} route=${route} scheduled=${String(scheduled)} auto=${String(this.config.auto === true)} compressionCount=${compressionCount} checkpointGeneration=${checkpointGeneration}`);
        return { ...decision, messages: [...decision.messages, notice] };
      } catch (error) {
        // A notice that cannot be priced must never break the step: advisory.
        engineDebug(this.config, `pressure notice skipped: ${describeError(error)}`);
        return decision;
      }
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
    // A user message interrupts the background job IMMEDIATELY, not at the next idle
    // tick. `agent/status` reports `maintenance` as `idle` (dsh-agent-loop/lib/index.js
    // status getter), so status alone cannot say whether the session is free — but this
    // event is emitted synchronously right after the inbox change, which is exactly the
    // moment a summary nobody is waiting for must stop being paid for.
    disposers.push(ctx.on("agent/inbox/inserted", ({ agent }) => {
      // A user message interrupts the OWNER's background job. Another engine has no
      // job for this session to abort.
      if (!this.ownsAgent(agent)) return;
      this._abortBackground(agent);
    }));
    disposers.push(ctx.on("agent/status", ({ agent, status }) => {
      if (status !== "idle") return;
      if (agent === undefined) return;
      if (!this.ownsAgent(agent)) return;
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
      // ONE owner per session, and it is the job. The old idle pass called
      // `compactPressure` inline: that held the session for a whole model call inside a
      // status notification, priced a FRESH share on every idle tick, and raced whatever
      // the user did next. The job continues to the SAME floor instead — generating
      // off-surface and committing in short transactions — so the old branch is gone
      // rather than kept beside it.
      const session = agent.session;
      const manualBatch = this.backgroundJobs?.get(session.id);
      if (manualBatch?.manual === true && manualBatch.atomicBatch !== undefined) {
        void this._commitBackgroundAtBoundary(agent, undefined, null).catch((error) => {
          engineDebug(this.config, "manual background commit at idle failed: " + describeError(error));
        }).then(() => {
          const current = this.backgroundJobs?.get(session.id);
          if (current?.manual === true && current.atomicBatch === undefined && this.manualBackgroundRequests?.has(session.id)) {
            this._backgroundCompact(agent);
          }
        });
      }
      else this._backgroundCompact(agent);
      // The speculative cache is a different feature with its own switch: unchanged, and
      // never while a job is folding this session.
      this._prepareNextLeaf(agent, { fromIdle: true });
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
      // The downstream decision is already made; a non-owner only forwards it.
      if (!this.ownsAgent(agent)) return config;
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
      // The map is instance-local, so this normally cannot fire for a foreign agent —
      // the check keeps the rule single: an engine only touches its own agents.
      if (agent !== undefined && this.ownsAgent(agent)) this.overflowRetries.delete(agent);
    }));
    const recoverOverflow = async ({ agent, failure, signal }, next) => {
      if (failure.code !== CONTEXT_WINDOW_EXCEEDED_CODE || signal.aborted) return next();
      // Overflow recovery is a compaction, so only the owner may attempt it.
      if (!this.ownsAgent(agent)) return next();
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
          ctx.logger.warn(sinkLine(`context-overflow compaction failed after durable surface progress: ${message}; retrying from the replacement surface`));
          this.overflowRetries.set(agent, retries + 1);
          return { kind: "retry" };
        }
        ctx.logger.warn(sinkLine(`context-overflow compaction failed: ${message}; ${signal.aborted ? "cancellation prevents retry" : "preserving the original request error"}`));
        return next();
      }
      if (signal.aborted || agent.session.surface.replaceGeneration <= generation) return next();
      if (result !== null) logResult(result, "context overflow recovery");
      this.overflowRetries.set(agent, retries + 1);
      return { kind: "retry" };
    };
    disposers.push(ctx.on("agent/request-error", recoverOverflow));
    disposers.push(ctx.on("agent/request-finish", ({ agent, reason, signal }, next) => {
      if (reason.kind !== "error" && reason.kind !== "aborted") return next();
      return recoverOverflow({ agent, failure: reason.failure, signal }, next);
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
  async compile(prepared, agent, signal, options = {}) {
    signal?.throwIfAborted();
    // A model-requested job names its own target inside the window the tool published;
    // everything else (automatic, manual, model switch) keeps the span-derived number.
    // The ceiling, the shrink ladder and the deterministic rung are unchanged, so a
    // per-job target changes only HOW LONG the summary is asked to be.
    const budget = Number.isSafeInteger(options?.targetTokens) && options.targetTokens > 0
      ? options.targetTokens
      : this.effectiveMaxTokens(prepared.shadowedTokenCount);
    if (options?.summary !== undefined) {
      if (options?.handoff !== true) {
        throw new ProactiveError("SUMMARY_NOT_ALLOWED", "summary is only accepted for a handoff compilation.");
      }
      return this.compileDirectHandoff(prepared, agent, { budget, summary: options.summary });
    }
    // A stage handoff uses its own structured instruction (progress / decisions /
    // constraints / remaining work / key references) while every engine rule —
    // anchors, retries, the shrink gate and the safe-boundary commit — is unchanged.
    const handoffInstruction = options?.handoff === true
      ? buildHandoffInstruction(budget, prepared.shadowedTokenCount, maxAbsorbedDepth(prepared.session, prepared.shadowedSeqs), options?.emphasis)
      : undefined;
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
    // An EMPHASIS is never inherited from the cache. The key encodes it too, but the
    // take is skipped outright so the invariant does not depend on remembering to pass
    // it: a body written without the instruction cannot answer a request that carries
    // one, and the caller is paying for a summary that was actually asked for.
    const prepKey = this.config.backgroundLeafPrep === true && options?.emphasis === undefined && options?.handoff !== true
      ? preparedLeafKey(prepared, resolveSummarizationTarget(this.config, agent), options?.emphasis)
      : undefined;
    const preparedResult = prepKey === undefined ? undefined : this.leafPrep.take(prepKey);
    try {
      result = preparedResult ?? await summarizeLeaf(this.ctx, this.config, prepared, agent, budget, signal, undefined, handoffInstruction, options?.emphasis);
      if (preparedResult !== undefined) engineDebug(this.config, `summarize used a prepared leaf span=${prepared.shadowedSeqs.length} (${this.leafPrep.describe()})`);
      // The cap the call actually SENT. It is no longer always the base ceiling:
      // an empty response escalates it (see `ceilingFor`), and the record has to
      // name the number in force or an operator judging "could this have been cut
      // off?" reads the wrong one.
      sentCeiling = result.maxTokens ?? requestCeilingTokens(budget);
      // Repair the index independently. A second response must never replace valid prose.
      const original = splitCheckpoint(summaryBodyOf(result));
      if (this.config.anchorPointers !== false && prepared.shadowedTokenCount >= 4096 && !hasAnchorPointer(original.anchors)) {
        let index = "";
        try {
          const repair = await summarizeLeaf(this.ctx, this.config, prepared, agent, budget, signal, ANCHOR_ONLY_SUFFIX, handoffInstruction, options?.emphasis);
          index = splitCheckpoint(summaryBodyOf(repair)).anchors;
        } catch (error) {
          signal?.throwIfAborted();
          if (error?.code !== "SUMMARY_EMPTY" && error?.code !== "MAX_TOKENS") throw error;
        }
        if (!hasAnchorPointer(index)) index = deterministicCheckpoint(prepared, Math.floor(budget * 0.2), true);
        result = { ...result, summary: [{ type: "text", text: `${index}\n\n## 摘要正文\n${original.prose}` }] };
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
      const fallbackBudget = Math.min(headroom, Math.floor(budget * 0.2));
      const fallback = truncateToBudget(deterministicCheckpoint(prepared, fallbackBudget), headroom);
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
      result = await summarizeLeaf(this.ctx, this.config, prepared, agent, aggressiveBudget, signal, hardShrinkConstraint(tokens, limit, options?.handoff === true ? HANDOFF_SKELETON : SUMMARY_SKELETON), handoffInstruction, options?.emphasis);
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
        // and repeated on every step. Keep narrative ahead of the index when cutting.
        // The checkpoint header below is prepended to this body, so the body must
        // leave room for it or the entry lands over the bound again.
        const { anchors, prose } = splitCheckpoint(text);
        text = truncateToBudget(anchors && prose ? `${prose}\n${anchors}` : text, Math.max(32, limit - headerTokens(prepared, tokens)));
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
        text: `[${options?.handoff === true ? "lcm stage handoff" : "lcm leaf summary"}${usedDeterministic ? " · DETERMINISTIC fallback, not a model summary" : ""} · ${prepared.shadowedSeqs.length} nodes · seqs ${prepared.start}-${prepared.end} · ~${prepared.shadowedTokenCount} → ~${tokens} tokens · anchors below carry (seq N): restore with lcm_expand, or find anything else with lcm_search]\n${text}`,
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
      handoff: options?.handoff === true,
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
   * Build a handoff checkpoint from a main-session supplied summary without a
   * separate model call. The text is checkpoint data only: anchors are attributed
   * against the shadowed span, framing and the shrink gate are unchanged, and
   * the ordinary safe-boundary commit / stale checks still apply.
   * @param prepared - priced selection snapshot.
   * @param agent - the session owner whose routed model authored the summary.
   * @param options - budget and the validated summary text.
   * @returns a compiled body shaped for the handoff commit path.
   */
  compileDirectHandoff(prepared, agent, { budget, summary }) {
    const target = routedTarget(prepared.session) ?? resolveSummarizationTarget(this.config, agent);
    if (target === undefined || target.provider.length === 0 || target.model.length === 0) {
      throw new ProactiveError("NO_ROUTE", "A direct handoff summary needs a routed provider/model to record its authorship.");
    }
    let text = summary;
    if (this.config.anchorPointers !== false) {
      text = attributeAnchorPointers(text, prepared.session, prepared.shadowedSeqs, Math.max(24, Math.floor(budget * ANCHOR_BUDGET_RATIO)));
    }
    if (text.trim().length === 0) {
      throw new ProactiveError("SUMMARY_INVALID", "The direct handoff summary is empty after anchor attribution; call handoff again with summary prose.");
    }
    const original = splitCheckpoint(text);
    const hasNarrative = original.prose.split("\n").some((line) => line.trim().length > 0 && !/^#{1,6}\s/u.test(line.trim()));
    if (!hasNarrative) {
      throw new ProactiveError("SUMMARY_INVALID", "The direct handoff summary must contain summary prose, not only headings or an anchor index.");
    }
    if (this.config.anchorPointers !== false && prepared.shadowedTokenCount >= 4096 && !hasAnchorPointer(original.anchors)) {
      // Same recovery rule as the model path, but the deterministic index is the
      // fallback: a direct summary must never trigger a second summary request.
      const index = deterministicCheckpoint(prepared, Math.floor(budget * 0.2), true);
      text = `${index}\n\n## 摘要正文\n${original.prose}`;
    }
    const tokens = estimateEntryTokens(text);
    const limit = prepared.shadowedRouteTokenCount ?? prepared.shadowedTokenCount;
    if (limit > 0 && tokens >= limit) {
      throw new ProactiveError(
        "SUMMARY_TOO_LARGE",
        "The direct handoff summary is ~" + tokens + " tokens, not smaller than the ~" + limit + "-token shadowed span; shorten it and call handoff again."
      );
    }
    const entries = [
      {
        seq: prepared.shadowedSeqs[0],
        text: `[lcm stage handoff · ${prepared.shadowedSeqs.length} nodes · seqs ${prepared.start}-${prepared.end} · ~${prepared.shadowedTokenCount} → ~${tokens} tokens · anchors below carry (seq N): restore with lcm_expand, or find anything else with lcm_search]\n${text}`,
        kind: "checkpoint"
      }
    ];
    engineDebug(this.config, `direct handoff summary accepted tokens=${tokens} shadowed=${limit}`);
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
      handoff: true,
      // The main session's routed model authored this body. No independent
      // summarization call was made, so no sent cap, usage or raw output exists.
      provider: target.provider,
      model: target.model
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
  /**
   * Identity of everything the background job's pricing depends on.
   *
   * A job that outlived a configuration change would commit bodies priced against
   * the old knobs: a different leaf width, retention or share is a different target.
   * Built from the hot keys rather than from the whole config so unrelated edits
   * (debug, nightly) do not throw away paid work.
   * @returns a short stable string.
   */
  backgroundStamp() {
    const keys = ["leafSpanTokens", "retainTokens", "retainRatio", "summaryFloorTokens", "condensationFanin", "fullSweepTargetShare", "maxTokens", "headroomTokens", "summarizationProvider", "summarizationModel"];
    const values = keys.map((key) => key + "=" + String(this.config[key] ?? ""));
    // The ratios are a validated, canonical four-key object; stringify it as one
    // stable value instead of coercing it to "[object Object]". A changed tier
    // changes job identity so paid bodies from the prior pressure policy are retired.
    values.push("contextThresholdRatios=" + JSON.stringify(this.config.contextThresholdRatios));
    return values.join(";");
  }

  /**
   * Drive one background compaction job for an idle agent.
   *
   * This is the piece the foreground clock could never be: a sweep is bounded by a
   * hard wall clock, so how much a session reclaims depends on how fast its route
   * answers — a 20 s leaf folds four spans in the time an 85 s leaf folds one. The job
   * instead fixes a TOKEN TARGET when it starts (the same share a sweep aims for) and
   * keeps working across idle ticks until that many tokens are actually folded. Slow
   * and fast routes therefore converge on the same amount of context folded, and the
   * foreground crosses its threshold rarely instead of repeatedly.
   *
   * Two halves, and the order matters:
   *   - COMMIT what is queued (a short transaction with the same `selected-span`
   *     validation a batch commit uses), then
   *   - GENERATE the next leaf off-surface.
   * Generation writes NOTHING: no `compaction/start`, no surface event, no lock. That
   * is the property that makes it background — the old shape called `compactPressure`
   * inside the idle notification, which held the session for a whole model call and
   * left the next user message waiting.
   *
   * Never throws: the caller is a status notification with no turn to fail.
   * @param agent - the agent that just went idle.
   */
  /**
   * Abort every background job of one agent, synchronously.
   *
   * Called from `agent/inbox/inserted`, which the host emits immediately after it
   * appends the queue change (`dsh-agent-loop/src/inbox.ts:227-228`). Synchronous on
   * purpose: `runMaintenance` only LATCHES a wake while a phase is running and the
   * driver starts after it ends, so a background model call that keeps running is
   * time the user waits.
   * @param agent - the agent whose inbox just changed.
   */
  /**
   * End every background trace of one session, synchronously.
   *
   * Both maps go together: a job without its floor would re-open the same work on the
   * next idle tick, and a floor without its job would make the foreground aim at a
   * number nobody is working towards. `reason` is for the log — a yield keeps the floor
   * (see `_abortBackground`), a met or exhausted job clears it.
   * @param session - the session whose background work ends.
   * @param reason - one short phrase for the debug line.
   * @param options - `{ keepFloor }`; true only for a YIELD (the user is speaking).
   */
  _cancelBackgroundJobs(reason, { close = false } = {}) {
    // Revoke passes even before metadata lookup has created a job.
    this.backgroundGeneration = (this.backgroundGeneration ?? 0) + 1;
    if (close) this.backgroundClosed = true;
    this.backgroundPassOwners?.clear();
    this.backgroundPasses?.clear();
    for (const id of [...(this.backgroundJobs?.keys() ?? [])]) {
      // A disposal is a CANCELLATION, not a completion: the floor was never reached,
      // and nothing durable is claimed about the job. Writing the terminal HERE is what
      // makes a reload with an open job answerable afterwards — measured 2026-12-08,
      // the one production job simply vanished from the record at engine dispose, and a
      // reader could not tell "finished" from "cancelled" from "never started".
      this._settleBackground({ id }, reason, { phase: "cancelled", details: { layer: "lifecycle" } });
    }
    this.backgroundJobs?.clear();
    for (const [id, request] of [...(this.manualBackgroundRequests ?? [])]) {
      if (this.manualBackgroundRequests.get(id) !== request) continue;
      this._clearManualBackgroundRequest(id, request);
      this.logCompaction({ id }, "compaction/background", "warn", "manual background request cancelled: " + reason, {
        mode: "manual", phase: "cancelled", terminal: true, reached: false,
        sourceCommandId: request.commandId, reasonCode: "ENGINE_LIFECYCLE"
      });
    }
    this.pendingFloors?.clear();
  }

  _clearManualBackgroundRequest(id, expected) {
    const request = this.manualBackgroundRequests?.get(id);
    if (request === undefined || (expected !== undefined && request !== expected)) return false;
    this.manualBackgroundRequests.delete(id);
    return true;
  }

  _failManualBackgroundRequest(agent, request, reason) {
    const session = agent?.session;
    if (session?.id === undefined || this.manualBackgroundRequests?.get(session.id) !== request) return;
    const job = this.backgroundJobs?.get(session.id);
    if (job?.manualRequest === request) {
      this._settleBackground(session, reason, {
        phase: "error", message: "manual background request ended: " + reason,
        details: { sourceCommandId: request.commandId, reasonCode: "MANUAL_REQUEST_UNAVAILABLE" }
      });
      return;
    }
    this._clearManualBackgroundRequest(session.id, request);
    this.logCompaction(session, "compaction/background", "warn", "manual background request ended: " + reason, {
      mode: "manual", phase: "request-failed", terminal: true, reached: false,
      sourceCommandId: request.commandId, reasonCode: "MANUAL_REQUEST_UNAVAILABLE"
    });
  }

  _settleBackground(session, reason, options = {}) {
    const id = session?.id;
    if (id === undefined) return;
    const job = this.backgroundJobs?.get(id);
    if (job !== undefined) {
      job.epoch += 1;
      job.abort?.abort(new Error(reason));
      this.backgroundJobs?.delete(id);
      // ONE terminal per job, whichever exit reaches it first. The job is the unit a
      // reader pairs against its `start` line, so a second settle (a stale tick running
      // after the job already settled) must not append a second close: two terminals
      // would read as two jobs and understate the floor that is still owed.
      if (job.terminal !== true) {
        job.terminal = true;
        // The phase vocabulary answers "why did it stop", and every reason this method
        // is called with maps to exactly one of them:
        //   done        the floor was reached (or the foreground reached it for us)
        //   stalled     the retry budget ran out
        //   no-range    nothing compactable could reach the floor
        //   yielded     the user spoke; the job stops, the floor stays owed
        //   invalidated the route or the configuration moved under the body
        //   cancelled   the engine is being disposed / automatic compaction switched off
        //   error       the commit or its durability flush failed
        // `reached` is the target question, deliberately separate from the phase: a
        // phase says why work stopped, and only `done` claims the floor was met.
        const phase = options.phase ?? (options.keepFloor === true ? "yielded" : "settled");
        const reached = options.reached ?? phase === "done";
        this.logCompaction(
          session,
          "compaction/background",
          options.level ?? (phase === "done" ? "info" : phase === "error" ? "error" : "warn"),
          options.message ?? `background job ${phase}: ${reason}`,
          {
            mode: "background",
            phase,
            reason,
            terminal: true,
            reached,
            decisionId: this.decisionFor(session.id),
            floorKept: options.keepFloor === true,
            floor: job.floorTokens,
            target: job.targetTokens,
            reclaimed: job.reclaimed,
            failures: job.failures,
            route: job.routeKey,
            stamp: job.stamp,
            ...(job.sourceCommandId === undefined ? {} : { sourceCommandId: job.sourceCommandId }),
            ...(typeof options.details === "object" && options.details !== null ? options.details : {})
          }
        );
      }
    }
    if (options.keepFloor !== true) this.pendingFloors?.delete(id);
    if (job?.manualRequest !== undefined) this._clearManualBackgroundRequest(id, job.manualRequest);
    engineDebug(this.config, `background settled (${reason})${options.keepFloor === true ? " floor kept" : ""}`);
  }

  _abortBackground(agent) {
    // Inbox activity is not cancellation: threshold preparation is off-surface.
    const id = agent?.session?.id;
    if (id === undefined || !this.backgroundJobs?.has(id)) return;
    engineDebug(this.config, "background preparation retained across inbox activity");
  }




  /**
   * The bodies a stopped batch produced but never committed.
   *
   * A batch stops for three reasons — a leaf failed, the clock ran out, the target was
   * met — and in all three the IN-FLIGHT summaries still finish. Their spans are
   * untouched (a commit is what changes the surface), so the bodies are valid for the
   * next pass and for a reload. Dropping them is what made a failed batch cost twice.
   *
   * A body whose span changed while it was being written is dropped: the store
   * verifies its key on adoption, and a wrong summary of the right seqs is worse than
   * paying again.
   * @param agent - the agent whose session owns the spans.
   * @param plan - the planned ranges of the stopped batch.
   * @param arrived - index → settled outcome, recorded as each body landed.
   * @param committedIndexes - indexes whose body was committed.
   * @param measurement - the surface price the batch started from.
   * @returns the salvage records that were actually stored.
   */
  _collectSalvage(agent, plan, arrived, committedIndexes, measurement, identity, signal) {
    const store = this.preparedBodies;
    if (store === undefined) return [];
    // A CANCELLED batch keeps nothing. The batch stops for the engine's own reasons
    // (a failed leaf, the clock, the target) and for the CALLER's: those are different
    // events, and "the user took the turn back" must not accrue background work they
    // did not ask for. This is the single place the two are separated.
    if (signal?.aborted === true) return [];
    const session = agent.session;
    const routeKey = identity?.routeKey;
    const stamp = identity?.stamp;
    const route = identity?.route ?? { provider: "", model: "" };
    const salvaged = [];
    for (let index = 0; index < plan.length; index += 1) {
      if (committedIndexes.has(index)) continue;
      const outcome = arrived.get(index);
      if (outcome?.ok !== true || outcome.ahead?.compiled === undefined) continue;
      const range = plan[index];
      const ahead = outcome.ahead;
      // THIS body's identity: the route and configuration captured when ITS call was
      // issued. The batch-level identity is the fallback for a prepared body that came
      // out of the store (it was priced by whatever pass stored it, and `takePrepared`
      // already verified it against the live identity).
      const owner = outcome.identity ?? identity;
      const entryRouteKey = owner?.routeKey;
      const entryStamp = owner?.stamp;
      const entryRoute = owner?.route ?? route;
      let spanTokens = 0;
      for (const node of measurement.nodes ?? []) {
        if (node.seq >= range.start && node.seq <= range.end) spanTokens += node.tokens ?? node.heuristicTokens ?? 0;
      }
      // The span must still be the one the body was written for. The key hashes the
      // seqs and their CURRENT message bodies, so comparing the arrival's key with the
      // one the surface yields now is the same check every restore and take applies -
      // done here so a body that can never be used is not written at all.
      const thenKey = preparedLeafKey(ahead.prepared ?? { shadowedSeqs: ahead.shadowedSeqs ?? [range.start], session }, entryRoute);
      let nowKey;
      try {
        const current = validateSurfaceRegion(session, range.start, range.end);
        nowKey = preparedLeafKey(prepareCompaction(this.regionDependencies(), session, current), entryRoute);
      } catch {
        engineDebug(this.config, `salvage dropped: seqs ${range.start}-${range.end} is no longer a legal region`);
        continue;
      }
      if (nowKey !== thenKey) {
        engineDebug(this.config, `salvage dropped: the content of seqs ${range.start}-${range.end} changed while its summary was being written`);
        continue;
      }
      const record = { key: nowKey, start: range.start, end: range.end, shadowedTokens: spanTokens, compiled: ahead.compiled, routeKey: entryRouteKey, stamp: entryStamp, shadowedSeqs: ahead.shadowedSeqs };
      if (store.save(session.id, record) === false) continue;
      salvaged.push(record);
    }
    if (salvaged.length > 0) {
      engineDebug(this.config, `batch salvage: kept ${salvaged.length} prepared body(ies) for the next pass`);
      this.logCompaction(session, "compaction/background", "info", `batch salvage: ${salvaged.length} prepared body(ies) kept`, {
        mode: "sweep", phase: "salvage", salvaged: salvaged.length, spans: salvaged.map((entry) => entry.start + "-" + entry.end)
      });
    }
    return salvaged;
  }

  /**
   * Serve a salvaged body for a span the planner picked again.
   *
   * Verified like every other stored body: the key covers the span's CURRENT message
   * bodies, so a span that moved is a miss. Taking removes it — the caller commits it
   * in this pass, and a second take would hand the same summary to a different span.
   * @param agent - the agent whose session owns the span.
   * @param range - the planned range.
   * @returns the compiled body, or undefined.
   */
  takeSalvaged(agent, range) {
    const store = this.preparedBodies;
    if (store === undefined || range === undefined) return undefined;
    const session = agent?.session;
    if (session === undefined) return undefined;
    let selection;
    try {
      selection = validateSurfaceRegion(session, range.start, range.end);
    } catch {
      return undefined;
    }
    const target = resolveSummarizationTarget(this.config, agent);
    const key = preparedLeafKey(prepareCompaction(this.regionDependencies(), session, selection), target ?? { provider: "", model: "" });
    const entry = store.load(session.id).get(key);
    if (entry === undefined) return undefined;
    if (entry.routeKey !== undefined && target !== undefined && entry.routeKey !== target.provider + "/" + target.model) return undefined;
    if (entry.stamp !== undefined && entry.stamp !== this.backgroundStamp()) return undefined;
    store.forget(session.id, key);
    engineDebug(this.config, `salvaged body reused for seqs ${range.start}-${range.end}`);
    return entry.compiled;
  }

  /**
   * Adopt prepared bodies a previous process already paid for.
   *
   * The store holds the compiled ENTRIES and the span key, which hashes the message
   * bodies of the span. Adoption therefore re-derives that key from the session as
   * it is NOW: a body whose span moved (an edit, a rewind, a checkpoint written over
   * it) is rejected, and - the point of the design - its SIBLINGS are not, because
   * each entry is verified on its own.
   *
   * Route and configuration are checked first, as a set: a body written by a
   * different summarizer or under different knobs is not a body for this job.
   * @param session - the session whose job is being created.
   * @param job - the job to fill.
   * @param routeKey - the summarization route this job is priced for.
   * @param stamp - the configuration identity.
   * @returns how many entries were adopted.
   */
  _restorePreparedBodies(session, job, routeKey, stamp) {
    const store = this.preparedBodies;
    if (store === undefined) return 0;
    const keyFor = (start, end) => {
      try {
        const selection = validateSurfaceRegion(session, start, end);
        const key = preparedLeafKey(prepareCompaction(this.regionDependencies(), session, selection), { provider: routeKey === undefined ? "" : routeKey.split("/")[0], model: routeKey === undefined ? "" : routeKey.split("/").slice(1).join("/") });
        return key;
      } catch {
        return undefined;
      }
    };
    const { accepted, rejected } = store.verify(session.id, keyFor, { routeKey, stamp });
    let adopted = 0;
    for (const entry of accepted) {
      if (job.has(entry.key)) continue;
      if (job.add({ key: entry.key, start: entry.start, end: entry.end, shadowedTokens: entry.shadowedTokens, compiled: entry.compiled }) === true) adopted += 1;
    }
    for (const entry of rejected) store.forget(session.id, entry.key);
    if (adopted === 0 && rejected.length > 0) {
      engineDebug(this.config, `prepared bodies discarded on restore: ${rejected.length} span(s) changed (route ${routeKey ?? "unknown"}, stamp ${String(stamp).slice(0, 24)})`);
    }
    return adopted;
  }

  /**
   * Fold one already-prepared body at a SAFE FOREGROUND BOUNDARY.
   *
   * The soft-threshold path prepares in the background and never waits for a model;
   * this is the other half — the fast transaction that applies a ready body between
   * steps. No model call happens here, so a turn pays only the commit.
   * @param agent - the agent at the boundary (inside its turn).
   * @param signal - the turn signal.
   * @returns the compaction result, or null when nothing is ready.
   */
  async _commitBackgroundAtBoundary(agent, signal, owner = "current-turn") {
    const session = agent?.session;
    if (session === undefined || session === null || this._flushLatched(agent) || !this.ownsAgent(agent)) return null;
    const job = this.backgroundJobs?.get(session.id);
    const batch = job?.atomicBatch;
    if (batch === undefined || batch.bodies.length !== batch.plan.length) return null;
    // A manual request may prepare while its call is active, but later model/tool
    // events can legitimately shift the planner's source ranges. Keep the prepared
    // batch off-surface until the agent is truly idle; then runMaintenance reserves
    // the idle window and the full identity check still protects the atomic append.
    if (job.manual === true && owner === "current-turn") return null;
    if (owner === null) return agent.runMaintenance((idleSignal) => this._commitBackgroundAtBoundary(agent, idleSignal, "idle-safe"));
    if (signal?.aborted === true || agent?.inbox?.hasPending === true) return null;
    const spec = await this._proactiveSpec(agent);
    if (spec === undefined) {
      if (job.manual === true && this.manualBackgroundRequests?.get(session.id) === job.manualRequest) {
        this._settleBackground(session, "manual boundary has no valid compaction spec", {
          phase: "error", message: "manual background compaction ended: compaction spec unavailable",
          details: { sourceCommandId: job.sourceCommandId, reasonCode: "SPEC_UNAVAILABLE" }
        });
      }
      return null;
    }
    const before = this.ctx.tokenMeter.measure(session).totalTokens;
    try {
      if (this.backgroundJobs?.get(session.id) !== job) return null;
      const requestTarget = routedTarget(session);
      if (requestTarget === undefined || requestTarget.provider + "/" + requestTarget.model !== job.requestRouteKey) throw new AtomicBatchIdentityError("request-route", "atomic batch: request route changed");
      const currentPlan = selectCompactableRanges(session, this.ctx.tokenMeter.measure(session), spec.retainTokens,
        this.config.summaryFloorTokens, this.config.leafSpanTokens, this.config.condensationFanin, Number.MAX_SAFE_INTEGER);
      if (!batch.plan.every((range, index) => range.start === currentPlan[index]?.start && range.end === currentPlan[index]?.end)) throw new AtomicBatchIdentityError("source-plan", "atomic batch: retention or source plan changed");
      // This is the ONLY publish point for the ordinary pressure job. It is a
      // current-turn boundary; idle preparation never calls a commit API.
      this._assertAtomicBatchIdentity(agent, batch.plan, batch.identity, batch.bodies);
      const heuristic = new Array(batch.bodies.length).fill(0);
      const progressBodies = batch.bodies.map((body, index) => ({
        ...body,
        progress: (prepared, compiled, framedTokens) => {
          const framed = framedTokens ?? compiled?.stats?.tokens ?? 0;
          heuristic[index] = Math.max(0, (prepared.shadowedTokenCount ?? 0) - framed);
          const running = heuristic.slice(0, index + 1).reduce((sum, value) => sum + value, 0);
          return (job.manual ? "手动压缩进度：已压 " : "自动压缩进度：已压 ") + (job.commits + index + 1) + "/约" + (job.commits + batch.bodies.length) + " 片；累计回收 ~" + (job.reclaimedHeuristic + running) + " tokens（估算）；剩余原文保留。";
        }
      }));
      const results = await commitBatchSurface(this.regionDependencies(), session, agent, {
        plan: batch.plan, bodies: progressBodies, identity: batch.identity
      }, {
        owner: owner === "idle-safe" ? null : "current-turn", signal,
        sourceCommandId: job.manual === true ? job.sourceCommandId : undefined,
        progressMode: job.manual ? "manual" : "auto",
        flush: async () => { await this.ctx.sessions.flush(session); }
      });
      const after = this.ctx.tokenMeter.measure(session).totalTokens;
      const net = Math.max(0, before - after);
      for (let index = 0; index < results.length; index += 1) {
        job.credit(index === 0 ? net : 0);
        job.bankHeuristic(heuristic[index]);
        this.preparedBodies?.forget(session.id, batch.bodies[index].preparedLeafKey);
        for (const entry of job.entries.values()) if (entry.start === batch.plan[index].start && entry.end === batch.plan[index].end) job.drop(entry.key);
      }
      job.atomicBatch = undefined;
      job.observe(after);
      this.stallBySession?.delete(session.id);
      this.logCompaction(session, "compaction/batch", "info", "background atomic batch committed " + results.length + " leaves in one boundary", {
        mode: "background", phase: "batch-commit", decisionId: this.decisionFor(session.id),
        leaves: results.length, reclaimedActualTokens: net, floorTokens: job.floorTokens,
        spans: batch.plan.map((range) => range.start + "-" + range.end),
        ...(job.sourceCommandId === undefined ? {} : { sourceCommandId: job.sourceCommandId })
      });
      if (job.done && job.manual !== true) {
        this._settleBackground(session, "floor reached", {
          phase: "done", message: "background job finished: reclaimed " + job.reclaimed + "/" + job.targetTokens + " tokens",
          details: { tokens: after }
        });
      } else if (job.manual === true && this.manualBackgroundRequests?.get(session.id) === job.manualRequest) {
        // Each manual batch is published at this safe boundary; start the next
        // off-surface batch so the planner can drain all remaining compactable ranges.
        job.manualResumeRequested = true;
        this._backgroundCompact(agent);
      }
      return results.at(-1) ?? null;
    } catch (error) {
      if (error?.code === "persistence" || error?.cause?.code === "persistence") {
        this._latchFlushFailure(session, error);
        // append(array) already published the complete in-memory batch. Never retry
        // those bodies; after the latch probe, the next plan starts from that surface.
        job.atomicBatch = undefined;
        if (job.manual === true) this._settleBackground(session, "manual batch durability flush failed", {
          phase: "error", message: "manual background compaction ended because its batch was not durable",
          details: { sourceCommandId: job.sourceCommandId, durable: false, reasonCode: "PERSISTENCE" }
        });
      } else {
        const identityReason = atomicBatchIdentityReason(error);
        if (identityReason !== undefined) {
          if (identityReason === "source-plan") {
            // Retention moved. Let the next pass plan again, preserving the command
            // and validating cached bodies against the new ranges before reuse.
            job.atomicBatch = undefined;
            this.logCompaction(session, "compaction/background", "warn", "discarded stale batch plan before publication", {
              mode: job.manual === true ? "manual" : "background", phase: "replanned", identityReason, surfaceUnchanged: true,
              ...(job.manual === true ? { sourceCommandId: job.sourceCommandId } : {})
            });
            return null;
          }
          // A source-key miss retires the complete plan, not its independent cached
          // siblings. The next preparation revalidates each saved body's own key.
          job.atomicBatch = undefined;
          const decisionTag = this.decisionFor(session.id) ?? nextDecisionId();
          this.logCompaction(session, "compaction/background", "warn", "background batch refused at commit boundary; no surface update", {
            mode: "background", phase: "batch-commit-refused", decisionId: decisionTag, decisionTag,
            jobTag: objectTag(job), sessionTag: sessionTag(session.id), reasonCode: "SPAN_UNSTABLE",
            identityReason, terminal: job.manual === true,
            ...(job.sourceCommandId === undefined ? {} : { sourceCommandId: job.sourceCommandId }),
            estimateScope: "batch-unavailable", preEstimateTokens: null, postEstimateTokens: null,
            surfaceUnchanged: true, preparedValidation: "identity-changed"
          });
          if (job.manual === true) this._settleBackground(session, "manual batch identity changed at commit boundary", {
            phase: "invalidated", message: "manual background compaction ended because its source identity changed",
            details: { sourceCommandId: job.sourceCommandId, identityReason }
          });
        }
      }
      throw error;
    }
  }

  /**
   * Schedule background preparation for the ordinary soft-threshold crossing.
   *
   * This is what the step boundary calls instead of a blocking sweep: the model
   * calls run detached, the turn continues, and the next boundary folds whatever is
   * ready. The reclaim target is FIXED here (one share below the threshold) and
   * handed to the job, so consecutive ticks continue the same promise instead of
   * re-pricing a new one.
   * @param agent - the agent whose turn is starting.
   * @returns nothing; work continues in the background.
   */
  _schedulePressure(agent) {
    if (this.config.auto !== true) return;
    if (this._flushLatched(agent)) return;
    if (!this.ownsAgent(agent)) return;
    const session = agent?.session;
    if (session === undefined || session === null) return;
    if (this.proactive?.hasActive(session.id) === true) return;
    this._backgroundCompact(agent);
  }

  /**
   * Register `lcm_compact` as a tool on this row.
   *
   * The engine row is the only row that HAS the ledger and the compile hook, so the
   * tool is registered here rather than on the read-only tool row: in a preset
   * composition the compaction service lives inside the preset's isolate, and a
   * handler on another row could not reach it. `ctx.inject(["tools"], ...)` keeps
   * the row loadable on a host with no tool registry (a headless run), where the
   * registration simply never happens.
   */
  _registerProactiveTool() {
    const ctx = this.ctx;
    if (typeof ctx?.inject !== "function") return;
    ctx.inject(["tools"], (inner) => {
      const dispose = registerToolCompat(inner, defineCompactTool(this));
      return () => {
        if (typeof dispose === "function") dispose();
      };
    });
  }

  /**
   * The priced compaction spec for one agent's routed model.
   *
   * Same pricing the automatic pass uses, so an offer and a sweep agree about the
   * retained tail and the threshold. Undefined when the session has no routed
   * request yet: without a window there is no honest budget to publish.
   * @param agent - the calling agent.
   * @returns the compaction spec, or undefined.
   */
  async _proactiveSpec(agent) {
    const header = agent?.session?.requestHeader?.();
    const target = header?.config;
    if (target === undefined || target.provider.length === 0 || target.model.length === 0) return undefined;
    let info;
    try {
      info = await this.ctx.llm.resolveModelInfo(target.provider, target.model);
    } catch {
      return undefined;
    }
    const context = info?.context;
    if (context === undefined) return undefined;
    const policy = resolveTargetPolicy(this.config, target);
    return resolveCompactSpec(policy, context.contextWindow, reservedCompletionTokens(header, info.defaultMaxTokens));
  }

  /**
   * One `lcm_compact` call.
   *
   * Deliberately thin: the ledger owns candidates, jobs and states; this method only
   * resolves the spec (an async model-info lookup) and maps refusals to a stable
   * error code. Nothing here appends to the session.
   * @param args - tool arguments.
   * @param exec - the host's tool execution context (agent, signal).
   * @returns the tool payload with a `text` line and a `state`.
   */
  async lcmCompact(args, exec) {
    const agent = exec?.agent;
    if (agent === undefined || agent.session === undefined) {
      throw new ProactiveError("AGENT_REQUIRED", "lcm_compact needs a calling agent with a session.");
    }
    const proactive = this.proactive;
    if (proactive === undefined) throw new ProactiveError("ENGINE_UNAVAILABLE", "This compaction engine has no model-requested ledger.");
    // THE TOOL IS REGISTERED PER ENGINE ROW, and every row mounts this handler. A row
    // that is not the agent's compaction provider would publish a SECOND candidate set
    // and a second job for one session, so it refuses instead of answering.
    const action = typeof args?.action === "string" ? args.action : "";
    // THE OWNER GATE REFUSED A CALL: record enough to tell WHICH engine answered and
    // which one the caller's scope pointed at, without the tool arguments, the token or
    // the raw session id. Tags are per-process only, which is all this comparison needs.
    if (!this.ownsAgent(agent)) {
      const expected = compactionForAgent(agent);
      this.logCompaction(agent?.session, "compaction/tool-rejected", "warn", `lcm_compact refused for a foreign agent: ${action}`,
        {
          sessionTag: sessionTag(agent?.session?.id),
          action: diagnosticField(action),
          agentPreset: diagnosticField(agent?.options?.preset ?? agent?.preset),
          expectedEngine: objectTag(expected?.[symbols?.original] ?? expected),
          handlerEngine: objectTag(this),
          rejectionCode: "ENGINE_NOT_OWNER"
        });
      throw new ProactiveError("ENGINE_NOT_OWNER", "This compaction engine does not serve this agent's session; the engine that owns it answers lcm_compact.");
    }
    try {
      if (args?.summary !== undefined && action !== "handoff" && ["offer", "apply", "status", "commit", "cancel"].includes(action)) {
        throw new ProactiveError("SUMMARY_NOT_ALLOWED", "summary is only accepted with action=\"handoff\"; omit it for action=\"" + action + "\".");
      }
      switch (action) {
        case "offer": {
          const spec = await this._proactiveSpec(agent);
          if (spec === undefined) {
            throw new ProactiveError("NO_ROUTE", "This session has no routed request yet, so compaction cannot be priced. Send a normal request first.");
          }
          return renderOffer(proactive.offer(agent.session, spec, this.proactiveIdentity(agent)));
        }
        case "apply":
          return renderJob(proactive.apply({
            session: agent.session,
            agent,
            requestId: args?.request_id,
            candidateId: args?.candidate_id,
            targetTokens: Number.isSafeInteger(args?.target_summary_tokens) ? args.target_summary_tokens : undefined,
            emphasis: args?.emphasis,
            signal: exec?.signal,
            ...this.proactiveIdentity(agent)
          }));
        case "handoff": {
          const spec = await this._proactiveSpec(agent);
          if (spec === undefined) {
            throw new ProactiveError("NO_ROUTE", "This session has no routed request yet, so a stage handoff cannot be priced. Send a normal request first.");
          }
          return renderJob(proactive.handoff({
            session: agent.session,
            agent,
            spec,
            requestId: args?.request_id,
            targetTokens: Number.isSafeInteger(args?.target_summary_tokens) ? args.target_summary_tokens : undefined,
            emphasis: args?.emphasis,
            summary: args?.summary,
            signal: exec?.signal,
            ...this.proactiveIdentity(agent)
          }));
        }
        case "status":
          return renderJob(proactive.status(agent.session, args?.job_id));
        case "commit":
          return renderJob(proactive.commit(agent.session, args?.job_id, this.proactiveIdentity(agent)));
        case "cancel":
          return renderJob(proactive.cancel(agent.session, args?.job_id));
        default:
          throw new ProactiveError("ACTION_UNKNOWN", "action must be one of offer, apply, status, commit, cancel, handoff.");
      }
    } catch (error) {
      if (error instanceof ProactiveError) throw new HarnessError(error.message, error.code, { cause: error });
      // An emphasis that would rewrite an engine rule is the same kind of answer: a
      // refusal about the REQUEST, with nothing spent and nothing written.
      if (error instanceof EmphasisError) throw new HarnessError(error.message, error.code, { cause: error });
      throw error;
    }
  }

  /**
   * The route + configuration identity a candidate was minted under.
   *
   * A candidate is a promise about a SPAN, a BUDGET and the model that would write
   * the summary. The span is covered by its content digest; this covers the other
   * two, so an offer cannot survive a switch to a different summarizer or a knob
   * change that re-prices the same bytes.
   * @param agent - the calling agent.
   * @returns `{ routeKey, stamp }`.
   */
  proactiveIdentity(agent) {
    const route = resolveSummarizationTarget(this.config, agent);
    return {
      routeKey: route === undefined ? undefined : route.provider + "/" + route.model,
      stamp: this.backgroundStamp()
    };
  }

  /**
   * Apply a model-requested checkpoint at a SAFE boundary.
   *
   * Called from `agent/pre-step` (inside the turn, between steps) and from the idle
   * gate (no open turn), never from inside a tool call: the body's span must not
   * straddle the tool-call/result pair of the call that asked for it.
   * @param agent - the agent at the boundary.
   * @param signal - the turn signal, when there is one.
   * @param owner - `"current-turn"` at pre-step, `null` at idle.
   * @returns the compaction result, or null when nothing was scheduled or it failed.
   */
  async _commitProactive(agent, signal, owner) {
    // OWNERSHIP AT THE BOUNDARY, not only at admission: a preset reload rebinds the
    // agent's scope, and the replaced instance must not write a surface that now
    // belongs to its successor.
    if (!this.ownsAgent(agent)) return null;
    // Latched: the last checkpoint did not reach the disk, so this boundary adds nothing.
    if (this._flushLatched(agent)) return null;
    const proactive = this.proactive;
    const jobs = proactive?.takeCommitRequests(agent.session.id) ?? [];
    if (jobs.length === 0) return null;
    // The floor a sweep already owes is the ENGINE's target, and it outranks the
    // model's remaining bodies: once it is met, committing another prepared span
    // would fold context nobody asked to lose. The rest are closed as `skipped`
    // (prepared, deliberately not written) rather than left active, which would keep
    // blocking automatic compaction forever.
    const floor = this.pendingFloors?.get(agent.session.id)?.floorTokens;
    let result = null;
    const identity = this.proactiveIdentity(agent);
    let committed = 0;
    let reclaimed = 0;
    for (let index = 0; index < jobs.length; index += 1) {
      const job = jobs[index];
      // IDENTITY AT THE BOUNDARY, before any transaction: the route or the knobs may
      // have moved between the model's commit and this safe point. A mismatch is a
      // STALE verdict - no transaction is opened to discover it.
      const staleWhy = proactive.checkIdentity(agent.session.id, job.id, identity);
      if (staleWhy !== undefined) {
        proactive.settleCommit(agent.session.id, job.id, { error: { code: "STALE_IDENTITY", message: staleWhy, name: "SurfaceChangedError" } });
        engineDebug(this.config, "model-requested body refused at the boundary: " + staleWhy);
        continue;
      }
      // SPAN AT THE BOUNDARY, also before any transaction. The prepared body was
      // priced for these exact seqs and their bytes; a replacement or edit inside
      // the span makes it stale. Appends outside the span (a normal tail turn)
      // keep it valid.
      const spanWhy = proactive.spanStaleReason(agent.session, job.id);
      if (spanWhy !== undefined) {
        proactive.settleCommit(agent.session.id, job.id, { error: { code: "STALE_SPAN", message: spanWhy, name: "SurfaceChangedError" } });
        engineDebug(this.config, "model-requested body refused at the boundary: " + spanWhy);
        continue;
      }
      if (floor !== undefined) {
        const current = this.ctx.tokenMeter.measure(agent.session).totalTokens;
        if (current <= floor) {
          for (const rest of jobs.slice(index)) {
            proactive.settleSkipped(agent.session.id, rest.id, "the compaction target was already met by an earlier commit");
            engineDebug(this.config, `model-requested body skipped: floor ${floor} met at ${current} (seqs ${rest.start}-${rest.end})`);
          }
          break;
        }
      }
      const before = this.ctx.tokenMeter.measure(agent.session).totalTokens;
      try {
        result = await this.compactRegion(job.start, job.end, agent, signal, job.compiled, {
          owner,
          handoff: job.kind === "handoff",
          progressMode: "proactive",
          // The body was written before this transaction; only ITS span must be
          // unchanged, exactly like the background commit and the parallel batch.
          stability: "selected-span",
          // Same t50 wiring as the background commit: the marker renders this leaf as
          // the one in flight, with the real meter figure measured just before the
          // transaction — the settled net rides the ledger (settleCommit), and a
          // failed transaction leaves no checkpoint (and no counter to roll back).
          // t56: same heuristic unit as the background marker; done/estimate come
          // from the proactive ledger (committed count vs the remaining ready jobs),
          // not a hard-coded 1/约1 (t54 F4).
          progress: (prepared, compiled, framedTokens) => {
            const replacement = framedTokens ?? compiled?.stats?.tokens ?? 0;
            job.pendingHeuristic = Math.max(0, (prepared.shadowedTokenCount ?? 0) - replacement);
            const cumulative = reclaimed + job.pendingHeuristic;
            return `主动压缩进度：已压 ${committed + 1}/约${jobs.length} 片；累计回收 ~${cumulative} tokens（估算）；剩余原文保留。`;
          },
          // ALWAYS flush, whichever owner shape this boundary uses. The idle gate used to
          // be the only caller that flushed, so a body committed at the pre-step boundary
          // could count as reclaim while no part of it was on disk; the durability latch
          // below could then never arm for the common case.
          flush: async () => { await this.ctx.sessions.flush(agent.session); }
        });
        const after = this.ctx.tokenMeter.measure(agent.session).totalTokens;
        const net = Math.max(0, before - after);
        proactive.settleCommit(agent.session.id, job.id, { net, framed: job.framed });
        committed += 1;
        reclaimed += job.pendingHeuristic ?? 0;
        engineDebug(this.config, `model-requested commit folded ${net} tokens (seqs ${job.start}-${job.end})`);
      } catch (error) {
        // A model-requested commit that fails must not break the turn: it is an
        // ordinary compaction outcome, reported through the job's state. The later
        // spans are independent, so they still get their chance.
        const settled = proactive.settleCommit(agent.session.id, job.id, { error });
        if (settled?.state === "stale") {
          engineDebug(this.config, `model-requested body stale at boundary: ${describeError(error)}`);
        } else {
          engineDebug(this.config, `model-requested commit failed [${classifyCompactionFailure(error).layer}]: ${describeError(error)}`);
        }
        if (error?.code === "persistence" || error?.cause?.code === "persistence") {
          // FAIL-CLOSED: this loop used to CONTINUE to the next body after a durability
          // failure, so two checkpoint folds could pile up in memory with neither on disk.
          // One failure now ends the boundary; the remaining bodies stay scheduled and are
          // retried after the probe clears the latch (or closed as stale by their identity
          // check).
          this._latchFlushFailure(agent.session, error);
          engineDebug(this.config, "model-requested commit loop stopped: the checkpoint was not durable");
          break;
        }
      }
    }
    return result;
  }

  /**
   * Run one scheduled commit from the idle gate.
   * @param agent - the idle agent.
   */
  _runScheduledCommit(agent) {
    const session = agent?.session;
    if (session === undefined || session === null) return;
    if (this.proactivePasses?.has(session.id) === true) return;
    this.proactivePasses?.add(session.id);
    void (async () => {
      try {
        await this._commitProactive(agent, undefined, null);
      } catch (error) {
        engineDebug(this.config, `model-requested commit skipped: ${describeError(error)}`);
      } finally {
        this.proactivePasses?.delete(session.id);
      }
    })();
  }

  async requestBackgroundCompaction(agent, signal, commandId) {
    const session = agent?.session;
    if (session?.id === undefined || !this.ownsAgent(agent)) return { accepted: false, reason: "not-owner" };
    if (this.backgroundClosed === true) return { accepted: false, reason: "engine-closed" };
    if (signal?.aborted === true) return { accepted: false, reason: "aborted" };
    if (this._flushLatched(agent)) return { accepted: false, reason: "flush-latched" };
    const prior = this.manualBackgroundRequests.get(session.id);
    if (prior !== undefined) return { accepted: true, status: "queued", sessionId: session.id, commandId: prior.commandId };
    const request = { commandId };
    this.manualBackgroundRequests.set(session.id, request);
    this._backgroundCompact(agent);
    return { accepted: true, status: "queued", sessionId: session.id, commandId };
  }

  _backgroundCompact(agent) {
    if (this.backgroundClosed === true) return;
    const session = agent?.session;
    if (session === undefined || session === null) return;
    // Nothing new is priced while the last checkpoint is still memory-only. The probe in
    // the pre-step path lifts this; idle is only a starvation valve, never a resume.
    const manualRequest = this.manualBackgroundRequests?.get(session.id);
    const manual = manualRequest !== undefined;
    if (this._flushLatched(agent)) {
      if (manual) this._failManualBackgroundRequest(agent, manualRequest, "durability flush is latched");
      return;
    }
    // A MODEL-REQUESTED commit outranks an automatic job, and it runs even with
    // `auto` off: the conversation's owner asked for this one explicitly. The idle
    // gate is the second safe boundary — no turn is open, so the commit takes the
    // `owner: null` shape the background path already proves.
    if (this.proactive?.hasScheduled(session.id) === true && !manual) {
      this._runScheduledCommit(agent);
      return;
    }
    // NO feature flag here, and deliberately NOT `backgroundLeafPrep`: this is the idle
    // continuation of an automatic sweep, so `auto` is the switch. The prep switch would
    // be wrong twice over — off by default it would make this path dead, and on it would
    // silently enable a different feature (a speculative cache) that nobody asked for.
    if (this.config.auto !== true && !manual) return;
    // One pass at a time per session; `agent/status` can fire `idle` more than once.
    if (this.backgroundPasses?.has(session.id) === true) {
      if (manual) {
        const runningJob = this.backgroundJobs?.get(session.id);
        if (runningJob !== undefined) runningJob.manualResumeRequested = true;
        else manualRequest.resumeRequested = true;
      }
      return;
    }
    this.backgroundPasses?.add(session.id);
    const generation = this.backgroundGeneration ?? 0;
    const owner = {};
    this.backgroundPassOwners ??= new Map();
    this.backgroundPassOwners.set(session.id, owner);
    void (async () => {
      let attemptManualRequest;
      try {
        // SELF-DRIVING: one idle notification drives the job to its target. The old
        // shape advanced one step per idle signal, which meant one leaf per conversation
        // turn — not background work at all. Each iteration yields a macrotask so the
        // event loop (and any request the host wants to start) runs between leaves, and
        // the loop stops the moment it stops making progress.
        for (;;) {
          if (this.backgroundClosed === true || (this.backgroundGeneration ?? 0) !== generation) return;
          attemptManualRequest = this.manualBackgroundRequests?.get(session.id) ?? manualRequest;
          const progressed = await this._backgroundCompactPass(agent, session, { manualRequest: attemptManualRequest });
          if (this.backgroundClosed === true || (this.backgroundGeneration ?? 0) !== generation) return;
          if (progressed !== true) return;
          if (!this.backgroundJobs?.has(session.id)) return;
          const job = this.backgroundJobs?.get(session.id);
          if (job.abort?.signal?.aborted === true) return;
          await new Promise((resolve) => setImmediate(resolve));
        }
      } catch (error) {
        const failureMessage = error instanceof Error ? error.message : String(error);
        const ownsRunner = (this.backgroundGeneration ?? 0) === generation
          && this.backgroundPassOwners?.get(session.id) === owner;
        const activeManual = this.manualBackgroundRequests?.get(session.id);
        if (ownsRunner && attemptManualRequest !== undefined && activeManual === attemptManualRequest) {
          this._failManualBackgroundRequest(agent, attemptManualRequest, failureMessage);
        }
        // Automatic background work retains its established non-terminal logging and retry behavior.
        engineDebug(this.config, "background compaction skipped: " + failureMessage);
      } finally {
        if (this.backgroundPassOwners?.get(session.id) === owner) {
          this.backgroundPassOwners.delete(session.id);
          this.backgroundPasses?.delete(session.id);
          const pendingManual = this.manualBackgroundRequests?.get(session.id);
          const pendingJob = this.backgroundJobs?.get(session.id);
          const resumeRequested = pendingManual?.resumeRequested === true || pendingJob?.manualResumeRequested === true;
          if (pendingManual !== undefined && resumeRequested && pendingJob?.atomicBatch === undefined) {
            pendingManual.resumeRequested = false;
            if (pendingJob !== undefined) pendingJob.manualResumeRequested = false;
            this._backgroundCompact(agent);
          }
        }
      }
    })();
  }

  /**
   * Lease a background body for a matching range without consuming it yet.
   *
   * The key includes the route, seqs and every source message body. Verify that digest
   * against the current surface before reusing a body; matching seqs and token counts
   * alone do not prove the text is unchanged. The caller consumes the lease only after
   * the region transaction commits, so an early stop leaves paid work available.
   * @param agent - the current foreground owner and summary route.
   * @param range - the planned leaf.
   * @returns the compiled body, or undefined.
   */
  _takeBackgroundBody(agent, range) {
    const session = agent?.session;
    const job = this.backgroundJobs?.get(session?.id);
    if (job === undefined || range === undefined) return undefined;
    let prepared;
    try {
      const selection = validateSurfaceRegion(session, range.start, range.end);
      prepared = selection === null ? null : prepareCompaction(this.regionDependencies(), session, selection);
    } catch (error) {
      engineDebug(this.config, `background body unavailable for seqs ${range.start}-${range.end}: ${describeError(error)}`);
      return undefined;
    }
    if (prepared === null) return undefined;
    const route = resolveSummarizationTarget(this.config, agent);
    const key = preparedLeafKey(prepared, route);
    const entry = job.entries.get(key);
    if (entry !== undefined && entry.start === range.start && entry.end === range.end) return entry.compiled;
    for (const stale of job.entries.values()) {
      if (stale.start !== range.start || stale.end !== range.end) continue;
      job.drop(stale.key);
      engineDebug(this.config, `background body discarded: source digest changed for seqs ${range.start}-${range.end}`);
    }
    return undefined;
  }

  /** Consume a leased body only after its checkpoint reached the session surface. */
  _consumeBackgroundBody(session, range) {
    const job = this.backgroundJobs?.get(session?.id);
    if (job === undefined || range === undefined) return false;
    for (const entry of job.entries.values()) {
      if (entry.start !== range.start || entry.end !== range.end) continue;
      job.drop(entry.key);
      this.backgroundTaken = (this.backgroundTaken ?? 0) + 1;
      engineDebug(this.config, `foreground committed a prepared background body seqs ${entry.start}-${entry.end}`);
      return true;
    }
    return false;
  }

  /**
   * One commit + one generation for the session's job.
   * @param agent - the idle agent.
   * @param session - its session.
   * @returns when there was nothing to do.
   */
  async _backgroundCompactPass(agent, session, options = {}) {
    const manualRequest = options.manualRequest ?? this.manualBackgroundRequests?.get(session.id);
    const generation = this.backgroundGeneration ?? 0;
    const manual = manualRequest !== undefined && this.manualBackgroundRequests?.get(session.id) === manualRequest;
    const lifecycleCurrent = () => this.backgroundClosed !== true
      && (this.backgroundGeneration ?? 0) === generation && (manual ? this.manualBackgroundRequests?.get(session.id) === manualRequest : this.config.auto === true);
    if (!lifecycleCurrent()) return false;
    // Inbox activity is not a cancellation condition: preparation only reads selected
    // old spans and keeps generated bodies off-surface until the safe boundary.
    const header = session.requestHeader();
    const target = header?.config;
    if (target === undefined || target.provider.length === 0 || target.model.length === 0) {
      if (manual) this._failManualBackgroundRequest(agent, manualRequest, "request route is unavailable");
      return false;
    }
    const route = resolveSummarizationTarget(this.config, agent);
    const requestRouteKey = target.provider + "/" + target.model;
    const routeKey = route.provider + "/" + route.model;
    const routeIdentity = JSON.stringify({ request: requestRouteKey, summary: routeKey });
    const stamp = this.backgroundStamp();
    let job = this.backgroundJobs?.get(session.id);
    // Route or configuration moved: the queued bodies were priced for the old world.
    // Dropping them is the only honest answer — committing one would fold a span with
    // a summary written for a different model or a different leaf width.
    if (job !== undefined && (job.requestRouteKey !== requestRouteKey || job.routeKey !== routeKey || job.stamp !== stamp)) {
      this._settleBackground(
        session,
        job.requestRouteKey !== requestRouteKey || job.routeKey !== routeKey ? "route changed" : "configuration changed",
        {
          // Not a failure and not a completion: the bodies were priced for a world that
          // no longer exists, so the job is dropped with the reason stated. The floor is
          // discarded too — it was priced against the same old route/stamp.
          phase: "invalidated",
          message: job.requestRouteKey !== requestRouteKey || job.routeKey !== routeKey
            ? "background job invalidated: its route changed"
            : "background job invalidated: its configuration changed",
          // Only the layer: the job's own `route` and `stamp` are already on the record,
          // and the CURRENT ones would overwrite them with the world that replaced it.
          details: { layer: "lifecycle" }
        }
      );
      job = undefined;
    }
    let owed = this.pendingFloors?.get(session.id);
    if (!manual && owed?.manual === true) return false;
    if (owed !== undefined && (owed.routeIdentity !== routeIdentity || owed.stamp !== stamp)) {
      this.pendingFloors.delete(session.id);
      engineDebug(this.config, `background floor discarded: its request/summary route or configuration changed (${owed.routeIdentity ?? "unknown"} → ${routeIdentity})`);
      owed = undefined;
    }
    const policy = resolveTargetPolicy(this.config, target);
    const info = await this.ctx.llm.resolveModelInfo(target.provider, target.model);
    if (!lifecycleCurrent()) return false;
    const context = info.context;
    if (context === undefined) {
      if (manual) this._failManualBackgroundRequest(agent, manualRequest, "model context is unavailable");
      return false;
    }
    const spec = resolveCompactSpec(policy, context.contextWindow, reservedCompletionTokens(header, info.defaultMaxTokens));
    // Model metadata may resolve asynchronously. Revalidate identity before creating a
    // job or paying for a body.
    if ((!manual && this.config.auto !== true) || this.backgroundStamp() !== stamp) {
      if (manual) this._failManualBackgroundRequest(agent, manualRequest, "configuration identity changed before preparation");
      return false;
    }
    const currentRequestTarget = routedTarget(session);
    const currentRequestRouteKey = currentRequestTarget === undefined ? undefined : currentRequestTarget.provider + "/" + currentRequestTarget.model;
    const currentSummaryTarget = resolveSummarizationTarget(this.config, agent);
    const currentSummaryRouteKey = currentSummaryTarget === undefined ? undefined : currentSummaryTarget.provider + "/" + currentSummaryTarget.model;
    if (currentRequestRouteKey !== requestRouteKey || currentSummaryRouteKey !== routeKey) {
      if (manual) this._failManualBackgroundRequest(agent, manualRequest, "request or summary route changed before preparation");
      return false;
    }
    if (job !== undefined && this.backgroundJobs?.get(session.id) !== job) {
      if (manual) this._failManualBackgroundRequest(agent, manualRequest, "background job ownership changed");
      return false;
    }
    let measurement = this.ctx.tokenMeter.measure(session, header);
    if (job === undefined) {
      // Start only when compaction is actually near. One leaf of headroom, because a
      // job started at the threshold would lose its race with the foreground sweep it
      // is meant to prevent.
      // Two ways in, and only two:
      //   - a sweep already fired here and stopped short of its floor (INHERITED: its
      //     number is used verbatim, never re-priced);
      //   - the session is genuinely OVER its threshold, which is the case the old idle
      //     continuation existed for. The floor is then the same one that sweep would
      //     have priced, so the job continues the pass the sweep owed.
      // Below threshold with nothing owed is not this path's business: it returns, and
      // the speculative cache (if enabled) is the only thing that runs.
      let owed = this.pendingFloors?.get(session.id);
      if (owed !== undefined && (owed.routeIdentity !== routeIdentity || owed.stamp !== stamp)) {
        this.pendingFloors.delete(session.id);
        engineDebug(this.config, `background floor discarded: its request/summary route or configuration changed (${owed.routeIdentity ?? "unknown"} → ${routeIdentity})`);
        owed = undefined;
      }
      let sweepFloor;
      if (owed !== undefined) {
        sweepFloor = manual ? 0 : owed.floorTokens;
      } else {
        if (!manual && measurement.totalTokens < spec.thresholdTokens) {
          this._prepareNextLeaf(agent, { fromIdle: true, backgroundProbe: true });
          return;
        }
        sweepFloor = manual ? 0 : Math.max(0, measurement.totalTokens - Math.floor(spec.thresholdTokens * this.config.fullSweepTargetShare));
        this.pendingFloors?.set(session.id, { floorTokens: sweepFloor, at: Date.now(), routeIdentity, stamp, ...(manual ? { manual: true, sourceCommandId: manualRequest.commandId } : {}) });
      }
      // The sweep got there before us: nothing is owed, and re-folding a share would
      // push the session past the floor both paths were aiming at.
      if (measurement.totalTokens <= sweepFloor) {
        this.pendingFloors?.delete(session.id);
        if (manual) this._failManualBackgroundRequest(agent, manualRequest, "no compactable work remains");
        return false;
      }
      job = new BackgroundCompactionJob({
        floorTokens: sweepFloor,
        targetTokens: measurement.totalTokens - sweepFloor,
        // The stop budget is the CONFIGURED retry allowance, not a constant invented
        // here: `onExhausted` already ends a foreground leaf after `compactionRetries +
        // 1` attempts, and a second number would be a knob nobody can find.
        maxFailures: (this.config.compactionRetries ?? 0) + 1,
        requestRouteKey,
        routeKey,
        stamp
      });
      job.observe(measurement.totalTokens);
      if (manual) { job.manual = true; job.sourceCommandId = manualRequest.commandId; job.manualRequest = manualRequest; }
      job.capacity = Math.max(job.capacity, session.surface.nodes.length);
      // THE JOB'S DECISION ID: a background job outlives the boundary that started it,
      // so its leaves and commits carry the id of the decision that owed the floor.
      // Recorded here because this is the only place the job and the decision meet.
      // REUSE THE DECISION THAT OWED THIS FLOOR. A deferred pressure crossing already
      // wrote one; minting a second here silently overwrote it, so the pressure row could
      // never be joined to the leaves and terminal it produced. An idle-origin job has no
      // such decision and gets a fresh one; a re-triggered crossing writes a NEW id into
      // the floor, so an old id is never recycled.
      const inheritedDecision = typeof owed?.decisionId === "string" ? owed.decisionId : undefined;
      this.rememberDecision(session.id, inheritedDecision ?? this.nextDecisionId());
      this.logCompaction(session, "compaction/job", "info", `background job started for floor ${sweepFloor}`,
        {
          decisionId: this.decisionFor(session.id),
          sessionTag: sessionTag(session.id),
          phase: "prepare",
          floorTokens: sweepFloor,
          targetTokens: measurement.totalTokens - sweepFloor,
          ...(job.sourceCommandId === undefined ? {} : { sourceCommandId: job.sourceCommandId }),
          route: diagnosticField(routeKey),
          maxFailures: (this.config.compactionRetries ?? 0) + 1
        });
      // ADOPT what a previous process already paid for. Each body is re-verified
      // against the span as it is NOW (its key hashes the message bodies), so a body
      // whose span moved is dropped while its siblings survive.
      const restored = this._restorePreparedBodies(session, job, routeKey, stamp);
      if (restored > 0) {
        this.logCompaction(session, "compaction/background", "info", `background job restored ${restored} prepared body(ies)`, {
          mode: "background", phase: "restored", restored, floor: job.floorTokens, route: routeKey
        });
      }
      // Its own cancellation: the host tells us the user is speaking, and the job must
      // stop paying for a summary nobody is waiting for.
      job.abort = new AbortController();
      this.backgroundJobs?.set(session.id, job);
      this.logCompaction(session, "compaction/background", "info", `background job started: target ${job.targetTokens} tokens down to floor ${job.floorTokens}`, {
        mode: "background",
        phase: "start",
        target: job.targetTokens,
        floor: job.floorTokens,
        tokens: measurement.totalTokens,
        threshold: spec.thresholdTokens
      });
    }
    // READY HANDOFF: the full floor batch is immutable once prepared. Idle never
    // publishes it; the next current-turn pre-step consumes it through one append.
    if (manual) {
      job.manual = true;
      job.sourceCommandId = manualRequest.commandId;
      job.manualRequest = manualRequest;
      job.floorTokens = 0;
      job.targetTokens = measurement.totalTokens;
      const owedFloor = this.pendingFloors?.get(session.id);
      if (owedFloor !== undefined) this.pendingFloors.set(session.id, { ...owedFloor, floorTokens: 0, manual: true, sourceCommandId: manualRequest.commandId });
    }
    if (job.atomicBatch !== undefined) return false;

    const remaining = Math.max(1, measurement.totalTokens - job.floorTokens);
    // Plan independently of the preparation width. A floor owing twelve leaves
    // must not turn into three four-leaf surface publications.
    const candidates = selectCompactableRanges(
      session, measurement, spec.retainTokens, this.config.summaryFloorTokens,
      this.config.leafSpanTokens, this.config.condensationFanin, Number.MAX_SAFE_INTEGER
    );
    if (candidates.length === 0) {
      this._settleBackground(session, manual ? "manual pass exhausted compactable ranges" : "no compactable ranges for the owed floor", {
        phase: manual ? "done" : "no-range",
        message: manual ? "manual background compaction finished: no compactable ranges remain" : "background job stopped: no compactable ranges for its floor",
        details: { tokens: measurement.totalTokens, ...(job.sourceCommandId === undefined ? {} : { sourceCommandId: job.sourceCommandId }) }
      });
      return false;
    }
    const width = this.leafConcurrency();
    const plan = [];
    const bodies = [];
    const arrived = new Map();
    let batch;
    let projectedReclaim = 0;
    let identity;
    for (let offset = 0; offset < candidates.length && projectedReclaim < remaining; offset += width) {
      if (!lifecycleCurrent() || this.backgroundJobs?.get(session.id) !== job
        || job.abort?.signal?.aborted === true || this._flushLatched(agent)) return false;
      const window = candidates.slice(offset, offset + width);
      const prepared = await this.prepareAtomicBatch(agent, window, job.abort?.signal, {
        concurrency: width, deadline: Number.POSITIVE_INFINITY,
        takePrepared: (range) => this._takeBackgroundBody(agent, range) ?? this.takeSalvaged(agent, range),
        // Paid bodies survive the owner yielding the idle task. The store validates
        // their per-leaf route/stamp/content digest before any future adoption.
        onBody: (body) => {
          if (!lifecycleCurrent() || this.backgroundJobs?.get(session.id) !== job
            || job.abort?.signal?.aborted === true) return;
          this.preparedBodies?.save(session.id, {
            key: body.preparedLeafKey, start: body.start, end: body.end,
            shadowedTokens: body.prepared.shadowedRouteTokenCount,
            compiled: body.compiled, routeKey: body.identity.routeKey, stamp: body.identity.stamp
          });
        }
      });
      if (!lifecycleCurrent() || this.backgroundJobs?.get(session.id) !== job
        || job.abort?.signal?.aborted === true) return false;
      identity ??= prepared.identity;
      for (let index = 0; index < window.length; index += 1) {
        const outcome = prepared.arrived.get(index);
        const nextIndex = plan.length;
        plan.push(window[index]);
        bodies.push(prepared.bodies[index]);
        if (outcome !== undefined) arrived.set(nextIndex, outcome);
        const body = prepared.bodies[index];
        if (body !== undefined) {
          const framed = buildCheckpointMessage(this.regionDependencies(), body.prepared, body.compiled,
            "00000000-0000-4000-8000-000000000000");
          if (framed.framedTokenCount >= body.prepared.shadowedRouteTokenCount && prepared.error === undefined) {
            const error = new Error("compiled checkpoint is not smaller than the shadowed content");
            error.code = "NO_NET_TOKEN_RECOVERY";
            prepared.error = error;
            prepared.refusalMeasurement = {
              start: body.start, end: body.end,
              preEstimateTokens: body.prepared.shadowedRouteTokenCount,
              postEstimateTokens: framed.framedTokenCount,
              summaryEstimateTokens: body.compiled?.stats?.tokens ?? null
            };
          }
          // progress metadata is attached only at the commit boundary; leave a
          // conservative allowance for it so the selected prefix still reaches the
          // fixed floor after the real frame is repriced.
          projectedReclaim += Math.max(0, body.prepared.shadowedRouteTokenCount - framed.framedTokenCount - 256);
        }
      }
      batch = { plan, bodies, identity, arrived, width, error: prepared.error, stopReason: prepared.stopReason, refusalMeasurement: prepared.refusalMeasurement };
      if (prepared.error !== undefined || prepared.stopReason !== "" || job.abort?.signal?.aborted === true) break;
    }
    if (this.backgroundJobs?.get(session.id) !== job || job.abort?.signal?.aborted === true) return false;
    if (batch.error !== undefined || batch.stopReason !== "" || batch.bodies.some((body) => body === undefined)) {
      const salvaged = this._collectSalvage(agent, plan, batch.arrived, new Set(), measurement, batch.identity, job.abort?.signal);
      job.fail();
      const rejectionDecisionTag = this.decisionFor(session.id) ?? nextDecisionId();
      this.logCompaction(session, "compaction/background", "warn", "atomic batch preparation failed; no surface update", {
        mode: "background", phase: "batch-prepare-error", decisionId: rejectionDecisionTag,
        decisionTag: rejectionDecisionTag,
        jobTag: objectTag(job), sessionTag: sessionTag(session.id),
        reasonCode: batch.refusalMeasurement !== undefined ? "NO_NET_TOKEN_RECOVERY"
          : batch.error instanceof SurfaceChangedError || batch.error?.code === "changed" ? "SPAN_UNSTABLE" : "PREPARATION_FAILED",
        estimateScope: batch.refusalMeasurement === undefined ? "batch-unavailable" : "leaf-route-estimate",
        failedLeafStart: batch.refusalMeasurement?.start ?? null,
        failedLeafEnd: batch.refusalMeasurement?.end ?? null,
        preEstimateTokens: batch.refusalMeasurement?.preEstimateTokens ?? null,
        postEstimateTokens: batch.refusalMeasurement?.postEstimateTokens ?? null,
        summaryEstimateTokens: batch.refusalMeasurement?.summaryEstimateTokens ?? null,
        surfaceUnchanged: true, salvagedBodyCount: salvaged.length, preparedValidation: "not-checked",
        leaves: plan.length, prepared: salvaged.length, error: diagnosticField(describeError(batch.error ?? batch.stopReason))
      });
      if (manual) this._settleBackground(session, "manual batch preparation failed", {
        phase: "error", message: "manual background compaction ended after batch preparation failed",
        details: { sourceCommandId: job.sourceCommandId, reasonCode: "PREPARATION_FAILED" }
      });
      else if (job.stalled) this._settleBackground(session, "atomic batch preparation exhausted", { phase: "stalled", message: "background job stopped after repeated batch preparation failures" });
      return false;
    }
    try {
      this._assertAtomicBatchIdentity(agent, plan, batch.identity, batch.bodies);
    } catch (error) {
      const salvaged = this._collectSalvage(agent, plan, batch.arrived, new Set(), measurement, batch.identity, job.abort?.signal);
      job.fail();
      const rejectionDecisionTag = this.decisionFor(session.id) ?? nextDecisionId();
      this.logCompaction(session, "compaction/background", "warn", "atomic batch refused before ready; no surface update", {
        mode: "background", phase: "batch-boundary-refused", decisionId: rejectionDecisionTag,
        decisionTag: rejectionDecisionTag,
        jobTag: objectTag(job), sessionTag: sessionTag(session.id),
        reasonCode: atomicBatchIdentityReason(error) === undefined ? "PREPARATION_FAILED" : "SPAN_UNSTABLE", estimateScope: "batch-unavailable",
        preEstimateTokens: null, postEstimateTokens: null,
        surfaceUnchanged: true, salvagedBodyCount: salvaged.length, preparedValidation: "not-checked",
        leaves: plan.length, prepared: salvaged.length, error: diagnosticField(describeError(error))
      });
      if (manual) this._settleBackground(session, "manual batch validation failed", {
        phase: "invalidated", message: "manual background compaction ended because its source identity changed",
        details: { sourceCommandId: job.sourceCommandId, reasonCode: "SPAN_UNSTABLE" }
      });
      else if (job.stalled) this._settleBackground(session, "atomic batch validation exhausted", { phase: "stalled", message: "background job stopped after repeated batch validation failures" });
      return false;
    }
    // Store each paid body independently for process recovery, then retain the complete
    // in-memory plan as the only eligible commit unit. A restored subset can never be
    // mistaken for a complete batch: the next prepare fills every remaining span.
    for (const body of batch.bodies) {
      this.preparedBodies?.save(session.id, {
        key: body.preparedLeafKey, start: body.start, end: body.end,
        shadowedTokens: body.prepared.shadowedRouteTokenCount,
        compiled: body.compiled, routeKey: body.identity.routeKey,
        stamp: body.identity.stamp
      });
    }
    job.atomicBatch = { plan: batch.plan, bodies: batch.bodies, identity: batch.identity, readyAt: Date.now() };
    job.failures = 0;
    this.logCompaction(session, "compaction/background", "info", "complete atomic batch ready for next current-turn boundary", {
      mode: "background", phase: "batch-ready", decisionId: this.decisionFor(session.id),
      leaves: batch.bodies.length, width: batch.width, floor: job.floorTokens,
      ...(job.sourceCommandId === undefined ? {} : { sourceCommandId: job.sourceCommandId }),
      spans: batch.plan.map((range) => range.start + "-" + range.end)
    });
    return true;
  }

  /**
   * Generate one leaf body off-surface and queue it.
   *
   * Writes nothing: `compileRegionLeaf` validates the span and pays for the summary,
   * and the result is only a candidate a later commit re-validates. That is what lets
   * this run while the conversation is idle without holding the session.
   * @param agent - the idle agent.
   * @param session - its session.
   * @param job - the job to queue into.
   * @param spec - the priced compaction spec.
   */
  async _generateBackgroundLeaf(agent, session, job, spec) {
    const measurement = this.ctx.tokenMeter.measure(session, session.requestHeader());
    const [range] = selectCompactableRanges(
      session,
      measurement,
      spec.retainTokens,
      this.config.summaryFloorTokens,
      this.config.leafSpanTokens,
      this.config.condensationFanin,
      1
    );
    if (range === undefined) {
      // This floor cannot be reached from the current surface under its retention and
      // leaf rules. End the attempt once instead of rebuilding its retry budget on every
      // idle notification.
      this._settleBackground(session, "no compactable range for the owed floor", {
        phase: "no-range",
        message: "background job stopped: no compactable range for the owed floor",
        details: { tokens: measurement.totalTokens, layer: "plan" }
      });
      return false;
    }
    // The span price, taken from the meter the commit will fold: the same estimator the
    // shrink gate compares against, so a body that cannot shrink is caught HERE rather
    // than paying for a transaction that must fail.
    let spanTokens = 0;
    for (const node of measurement.nodes ?? []) {
      if (node.seq >= range.start && node.seq <= range.end) spanTokens += node.tokens ?? node.heuristicTokens ?? 0;
    }
    // The generation is ABORTABLE: the host tells us the moment the user speaks, and a
    // summary nobody is waiting for must not keep a model call busy.
    const epoch = job.epoch;
    // LEAF HARD DEADLINE. The host's stream watchdog bounds a silent connection; it
    // does not bound a leaf that keeps dripping deltas forever, and a background leaf
    // nobody is waiting for must not outlive a whole sweep. The ceiling is the
    // existing `fullSweepMaxSeconds` (no new knob): one leaf taking longer than an
    // entire sweep is a sick call, not a slow one.
    const leafDeadlineMs = Math.max(1, this.config.fullSweepMaxSeconds) * 1000;
    const leafController = new AbortController();
    const relayAbort = () => leafController.abort(job.abort?.signal?.reason);
    if (job.abort?.signal?.aborted === true) relayAbort();
    else job.abort?.signal?.addEventListener?.("abort", relayAbort, { once: true });
    let leafTimedOut = false;
    const timer = setTimeout(() => {
      leafTimedOut = true;
      leafController.abort(new Error("leaf hard deadline exceeded"));
    }, leafDeadlineMs);
    if (typeof timer.unref === "function") timer.unref();
    // OBSERVABILITY ONLY: the span is described by its seq range and node count - the
    // content stays out of the log - and the decision id ties this leaf to the pass or
    // job that asked for it.
    this.logCompaction(session, "compaction/leaf", "info", "leaf preparation started: " + range.start + "-" + range.end,
      {
        decisionId: this.decisionFor(session.id) ?? "unavailable",
        sessionTag: sessionTag(session.id),
        phase: "prepare-start",
        spanStart: range.start,
        spanEnd: range.end,
        spanNodes: Math.max(0, range.end - range.start + 1),
        spanTokens,
        preparedLeaves: job.entries.size + 1,
        route: diagnosticField(job.routeKey)
      });
    let ahead;
    try {
      ahead = await this.summarizeLeafAhead(agent, range.start, range.end, leafController.signal);
    } catch (error) {
      job.abort?.signal?.removeEventListener?.("abort", relayAbort);
      // LAYERED: a leaf deadline is a failure of THIS leaf, not of the job's plan and
      // not of the batch. The already-queued bodies stay usable, and the retry budget
      // - not a fresh spin - decides whether another attempt is worth it.
      engineDebug(this.config, `background leaf stopped [${leafTimedOut ? "leaf_deadline" : classifyCompactionFailure(error).layer}]: ${describeError(error)}`);
      job.fail();
      this.logCompaction(session, "compaction/background", "warn", `background leaf failed: ${describeError(error)}`, {
        mode: "background", phase: "leaf-error", layer: leafTimedOut ? "leaf" : classifyCompactionFailure(error).layer,
        decisionId: this.decisionFor(session.id),
        start: range.start, end: range.end, failures: job.failures, queued: job.entries.size
      });
      return false;
    } finally {
      clearTimeout(timer);
      job.abort?.signal?.removeEventListener?.("abort", relayAbort);
    }
    if (ahead === undefined || ahead === null) return;
    // A body that came back AFTER the job was replaced or invalidated belongs to a job
    // nobody will commit: landing it would hand a stale summary to a new configuration.
    if (this.backgroundJobs?.get(session.id) !== job || job.epoch !== epoch || job.abort?.signal?.aborted === true) {
      engineDebug(this.config, "background body dropped: the job it was generated for is gone");
      return;
    }
    const key = preparedLeafKey(ahead.prepared, resolveSummarizationTarget(this.config, agent));
    if (job.has(key)) return;
    const kept = ahead.compiled?.stats?.tokens ?? 0;
    // Same guard the foreground applies: a body at least as long as the span cannot
    // survive the shrink gate, so queueing it would only turn a paid call into a paid
    // call plus a wasted slot — and here it would also stall the job on a dead body.
    if (kept <= 0 || kept >= spanTokens) {
      engineDebug(this.config, `background body discarded (kept=${kept} span=${spanTokens})`);
      job.fail();
      return;
    }
    const queued = job.add({ key, start: range.start, end: range.end, shadowedTokens: spanTokens, compiled: ahead.compiled });
    if (queued === false) return false;
    // DURABLE: the body is written to disk before it is queued for commit, so a
    // reload can adopt it instead of reporting a lost preparation.
    this.preparedBodies?.save(session.id, {
      key,
      start: range.start,
      end: range.end,
      shadowedTokens: spanTokens,
      compiled: ahead.compiled,
      routeKey: resolveSummarizationTarget(this.config, agent)?.provider + "/" + resolveSummarizationTarget(this.config, agent)?.model,
      stamp: this.backgroundStamp()
    });
    this.logCompaction(session, "compaction/background", "info", `background leaf prepared: seqs ${range.start}-${range.end} (~${spanTokens} tokens)`, {
      mode: "background",
      phase: "generate",
      start: range.start,
      end: range.end,
      span: spanTokens,
      kept,
      queued,
      target: job.targetTokens,
      reclaimed: job.reclaimed
    });
    return queued === true;
  }

  /**
   * Commit one queued body in a short transaction.
   *
   * `compactRegion` with a `precompiled` body is the SAME path a parallel batch uses
   * for its second and later leaves: `selected-span` stability, the shrink gate, the
   * retention footer — every guard the foreground has, re-checked against the surface
   * as it is NOW. Nothing here trusts the generation-time pricing.
   * @param agent - the idle agent.
   * @param session - its session.
   * @param entry - the queued body.
   * @param job - the job it belongs to.
   * @param spec - the priced compaction spec.
   * @returns true when committed, false when the body was stale, undefined on error.
   */
  async _commitBackgroundBody(agent, session, entry, job, spec, owner = null, signal) {
    const before = this.ctx.tokenMeter.measure(session).totalTokens;
    // The selection is re-planned with the CURRENT configuration before anything is
    // committed. `selected-span` re-validates identity, membership and pricing, but not
    // "the planner would still pick this span" — and the job body was generated tens of
    // seconds ago, while the knobs may have moved. A span the planner no longer selects
    // could sit inside the retained tail, and folding it would eat fresh context.
    const current = this.ctx.tokenMeter.measure(session);
    const planned = selectCompactableRanges(
      session,
      current,
      spec.retainTokens,
      this.config.summaryFloorTokens,
      this.config.leafSpanTokens,
      this.config.condensationFanin,
      this.leafConcurrency()
    );
    if (!planned.some((range) => range.start === entry.start && range.end === entry.end)) {
      engineDebug(this.config, `background body stale: ${entry.start}-${entry.end} is not a planned range under the current config`);
      // Reported as a DISCARD, not as a failure: the surface (or the knobs) moved while
      // the body was being generated, so the body is simply unusable. No transaction was
      // opened, which is why this is a background-phase line and not a partial.
      this.logCompaction(session, "compaction/background", "warn", "background body discarded: its span is no longer a planned leaf", {
        mode: "background",
        phase: "discard",
        stale: true,
        start: entry.start,
        end: entry.end
      });
      return false;
    }


    const trace = this.beginCompactionLog(
      session,
      `background commit: seqs ${entry.start}-${entry.end}`,
      { mode: "background", target: job.targetTokens, reclaimed: job.reclaimed, start: entry.start, end: entry.end, span: entry.shadowedTokens }
    );
    try {
      // The commit runs inside the HOST's idle gate: `runMaintenance` refuses when the
      // agent is not idle (`dsh-agent-loop/lib/index.js:205`) and latches a wake, which is
      // exactly the "the user is back" signal. The body is already paid for, so what runs
      // inside is a short transaction, never a model call.
      const commit = () => this.compactRegion(entry.start, entry.end, agent, signal, entry.compiled, {
        // OWNER `null` at IDLE: an idle agent has no open turn (the host ends it
        // before it reports idle), so the turn-enclosed shape throws there — and
        // `null` also states that constraint. At a step boundary the turn IS open,
        // so the caller passes `"current-turn"` and the same transaction runs there.
        owner,
        progressMode: job.manual ? "manual" : "auto",
        // The body was generated before this transaction; only THIS span must be
        // unchanged, not the whole surface.
        stability: "selected-span",
        // The t50 regression: without a progress callback the checkpoint carries no
        // 自动压缩进度 marker and the panel's strip disappears. The line mirrors the
        // sweep's shape, with the sweep's leaf estimate replaced by facts this path
        // actually has: done counts SUCCESSFUL durable commits (this leaf is rendered
        // as the one in flight; `job.credit` advances the counter only after this
        // transaction resolves, so a failed or cancelled commit never grows it), and
        // the prepared-but-uncommitted leaves ride separately — a prepared body is
        // not a committed one. The reclaim is the meter-measured figure the sweep
        // uses too; the per-leaf net lands in job.reclaimed after the transaction.
        // t56: the callback receives the FRAMED replacement price (region.js:728) so
        // term2 covers the header, the intro line, the footer and this marker itself -
        // never the bare body (the measured 2.8% over-report, index.js:4115-4128).
        // Units are one heuristic family: job.reclaimedHeuristic banks each leaf
        // (shadowed - framed) exactly once at its own framing, so concurrent commits
        // cannot double-count or miss (no whole-surface snapshot arithmetic here).
        // The number is a framing-time ESTIMATE of this leaf fold; the settled
        // whole-surface truth stays in job.reclaimed (settleCommit/credit) and the
        // compaction/partial details - the two are reported separately, never summed.
        progress: (prepared, compiled, framedTokens) => {
          const replacement = framedTokens ?? compiled?.stats?.tokens ?? 0;
          // The framing-time figure is the SINGLE source for both the marker and the
          // bank: stashing it here means the post-commit bank uses the same fresh
          // arithmetic the marker showed, never the stale prepare-time entry price.
          job.pendingHeuristic = Math.max(0, (prepared.shadowedTokenCount ?? 0) - replacement);
          // The entry being framed remains in the queue until the durable transaction
          // returns and drop(entry.key) runs. Exclude it from the prepared count so
          // the in-flight leaf is counted exactly once as the numerator, never again
          // as “另有已准备”. A failed commit still never credits commits.
          const preparedOthers = Math.max(0, job.entries.size - (job.entries.has(entry.key) ? 1 : 0));
          return `${job.manual ? "手动" : "自动"}压缩进度：已压 ${job.commits + 1}/约${job.commits + 1 + preparedOthers} 片（另有 ${preparedOthers} 片已准备）；累计回收 ~${job.reclaimedHeuristic + job.pendingHeuristic} tokens（估算）；剩余原文保留。`;
        },
        // Persist before the job reports progress        },
        // Persist before the job reports progress: a checkpoint that is not durable
        // must not count towards the target.
        flush: async () => {
          await this.ctx.sessions.flush(session);
        }
      });
      // The idle gate exists to wait for "no turn in flight". At a step boundary we are
      // already inside the turn, and that gate would refuse exactly what we want.
      const result = owner !== null
        ? await commit()
        : (typeof agent.runMaintenance === "function" ? await agent.runMaintenance(commit) : await commit());
      const after = this.ctx.tokenMeter.measure(session).totalTokens;
      const net = Math.max(0, before - after);
      // THE COMMIT'S OWN ROW: the real meter delta and the framing-time estimate are two
      // different numbers in two different units, so they get two fields. Collapsing them
      // is how an estimate gets read as a measurement.
      this.logCompaction(session, "compaction/leaf", "info", `leaf committed durable: ${entry.start}-${entry.end}`,
        {
          decisionId: this.decisionFor(session.id) ?? "unavailable",
          sessionTag: sessionTag(session.id),
          phase: "commit-success",
          spanStart: entry.start,
          spanEnd: entry.end,
          tokensAfterCommit: after,
          reclaimedActualTokens: net,
          reclaimedEstimateTokens: job.reclaimedHeuristic + (job.pendingHeuristic ?? 0),
          targetTokens: job.targetTokens,
          floorTokens: job.floorTokens,
          commits: job.commits + 1,
          preparedLeaves: Math.max(0, job.entries.size - 1)
        });
      // The marker unit banked at ITS OWN framing arithmetic (shadowed - framed),
      // once per durable leaf - independent of net, the meter whole-surface truth
      // that feeds the target/floor accounting.
      // The framed price the region transaction actually folded is on the result
      // (frameCompiled carries framedTokenCount through completeCompaction), so the
      // banked arithmetic matches the marker framing-time figure exactly.
      job.bankHeuristic(job.pendingHeuristic ?? 0);
      job.credit(net);
      job.drop(entry.key);
      const met = after <= job.floorTokens;
      trace.settle(
        met ? "compaction/finish" : "compaction/partial",
        "info",
        `background commit folded ${net} tokens (job ${job.reclaimed}/${job.targetTokens})`,
        { mode: "background", phase: "commit", net, reclaimed: job.reclaimed, target: job.targetTokens, tokens: after }
      );
      return true;
    } catch (error) {
      // YIELD, not failure: a turn opened between generation and commit, so this is the
      // wrong moment rather than a wrong plan — the job tries again at the next idle.
      const busy = error?.code === "busy" || /already has an open turn|already has active work/iu.test(String(error?.message ?? ""));
      if (busy) {
        trace.settle("compaction/partial", "warn", "background commit yielded: the agent is no longer idle", { mode: "background", phase: "yield", busy: true });
        return undefined;
      }
      // A span that moved is not a broken plan: the surface legitimately changed
      // between generation and commit, and the body is simply unusable.
      const stale = error?.code === "changed" || error?.cause?.name === "SurfaceChangedError" || error?.name === "SurfaceChangedError" || /surface changed|selected span/iu.test(String(error?.message ?? ""));
      if (stale) {
        trace.settle("compaction/partial", "warn", "background body discarded: its span moved before commit", { mode: "background", phase: "discard", stale: true });
        const structuredStale = error?.code === "changed" || error?.cause?.name === "SurfaceChangedError" || error?.name === "SurfaceChangedError";
        if (structuredStale) {
          const decisionTag = this.decisionFor(session.id) ?? nextDecisionId();
          this.logCompaction(session, "compaction/background", "warn", "background batch refused at commit boundary; no surface update", {
            mode: "background", phase: "batch-commit-refused", decisionId: decisionTag, decisionTag,
            jobTag: objectTag(job), sessionTag: sessionTag(session.id), reasonCode: "SPAN_UNSTABLE",
            estimateScope: "batch-unavailable", preEstimateTokens: null, postEstimateTokens: null,
            surfaceUnchanged: true, preparedValidation: "not-checked"
          });
        }
        return false;
      }
      if (error?.code === "persistence") {
        // ARM THE LATCH: the transaction closed in memory but nothing reached the disk, so
        // the rest of this session's compaction stops until a probe flush succeeds.
        this._latchFlushFailure(session, error);
        // The region transaction closed in memory, but its durability flush failed. Do not
        // re-attempt this body or credit it as durable reclaim; the next engine/session pass
        // must remeasure from its recovered surface.
        job.drop(entry.key);
        this._settleBackground(session, "durability flush failed", {
          phase: "error",
          level: "error",
          message: "background job ended: its commit was not durable",
          details: { layer: classifyCompactionFailure(error).layer, durable: false }
        });
        trace.settle("compaction/error", "error", `background commit was not durable: ${describeError(error)}`, { mode: "background", phase: "persistence", durable: false, layer: "commit" });
        return undefined;
      }
      const failure = classifyCompactionFailure(error);
      trace.settle(
        "compaction/error",
        "error",
        `background commit failed [${failure.layer}/${failure.code}]: ${describeError(error)}`,
        { mode: "background", phase: "error", layer: failure.layer, code: failure.code }
      );
      job.fail();
      return undefined;
    }
  }

  _prepareNextLeaf(agent, options = {}) {
    // The switch still decides, because this is the SPECULATIVE cache and the job is a
    // different feature: with the job on, the idle hook owns the work and this must not
    // also pay for a leaf. `options.fromIdle` is that one caller saying "the hook already
    // dispatched to me".
    // Prep is off unless its own switch says otherwise — unchanged from the original.
    if (this.config.backgroundLeafPrep !== true) return;
    const session = agent?.session;
    if (session === undefined) return;
    // The idle hook dispatches the continuation and speculative prep in the same turn.
    // The pass is single-flight before its first await, so check it too: otherwise a
    // metadata lookup can let both paths pay for the same prefix leaf. The continuation
    // may explicitly hand off to prep only after it proves the current surface is below
    // threshold and has no owed floor.
    if (this.backgroundPasses?.has(session.id) === true && options.backgroundProbe !== true) return;
    if (this.backgroundJobs?.has(session.id) === true) return;
    if (this.leafPrep?.hasCapacity !== true) return;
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
    // FAIL-CLOSED for every trigger at once: pressure, model switch and overflow all run
    // a commit, and a commit is exactly what must not happen while the previous one is
    // not durable.
    if (this._flushLatched(agent)) return null;
    const target = routedTarget(agent.session);
    engineDebug(this.config, `compactIfNeeded trigger=${trigger} target=${target === undefined ? "none" : target.provider + "/" + target.model} auto=${String(this.config.auto)}`);
    if (target === undefined) return null;
    switch (trigger) {
      // The durable envelope IS the proposed envelope for a step boundary.
      case "pressure": {
        // A model-requested job owns the surface until it commits or is cancelled: an
        // automatic leaf over the same prefix would fold the span the model picked and
        // turn its paid preparation into a stale body.
        if (this.proactive?.hasActive(agent.session.id) === true) {
          engineDebug(this.config, "pressure compaction held: a model-requested compaction is in flight");
          return null;
        }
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
        // THE ORDINARY SOFT CROSSING: price and schedule, never wait. `defer` keeps
        // every guard in `compactPressure` (route pricing, threshold, the floor this
        // pass would owe, the stall hold) and moves only the model calls off the turn.
        return this.compactPressure(agent, agent.session.requestHeader(), signal, false, { defer: true });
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
  async compactPressure(agent, header, signal, requireBelowThreshold, { force = false, defer = false } = {}) {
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
    if (!force && measurement.totalTokens < spec.thresholdTokens) {
      this.logPressureDecision(agent, requireBelowThreshold ? "model-switch" : "pressure", { target, context, spec, measurement, required: requireBelowThreshold, decision: "skip", reason: force ? "below-threshold-force-skipped" : "below-threshold" });
      return null;
    }
    if (prune !== undefined) {
      prune.pruneSession(agent.session);
      measurement = meter.measure(agent.session);
    }
    if (!force && measurement.totalTokens < spec.thresholdTokens) {
      // Below the gate: whatever stalled is irrelevant now, and the next crossing
      // must be evaluated fresh.
      this.stallBySession.delete(agent.session.id);
      this.logPressureDecision(agent, requireBelowThreshold ? "model-switch" : "pressure", { target, context, spec, measurement, required: requireBelowThreshold, decision: "skip", reason: "below-threshold-after-prune" });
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
      if (!grew && Date.now() < stall.until) {
        this.logPressureDecision(agent, "pressure", { target, context, spec, measurement, required: requireBelowThreshold, decision: "skip", reason: "stall-hold" });
        return null;
      }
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
    // HANDOFF: an active background job already fixed the floor this session is working
    // down to. If the foreground recomputed its own, the two would disagree about what
    // is still owed — the job would keep folding after the sweep considered itself done,
    // or stop short of it. Whichever is lower wins, so no path over-folds.
    // The floor to honour, in order: an ACTIVE job's, else the one a previous sweep
    // recorded and did not reach. The second half matters: when the user's message
    // aborts a job mid-flight the job is dropped but the floor is kept, so the sweep that
    // runs when they come back must aim at the SAME floor rather than pricing a new
    // share on top of it.
    const jobFloor = this.backgroundJobs?.get(agent.session.id)?.floorTokens
      ?? this.pendingFloors?.get(agent.session.id)?.floorTokens;
    const sweepFloorTokens = sweep
      ? (jobFloor === undefined ? measurement.totalTokens - sweepTargetTokens : Math.min(measurement.totalTokens - sweepTargetTokens, jobFloor))
      : 0;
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
    // A manual pass plans up to `leafConcurrency` leaves too (see `compactNow`): the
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
    const preparedLeases = new Set();
    const preparedRangeKey = (range) => range.start + ":" + range.end;
    const takePrepared = (range) => {
      const compiled = this._takeBackgroundBody(agent, range);
      if (compiled !== undefined) {
        preparedLeases.add(preparedRangeKey(range));
        return compiled;
      }
      // A body an EARLIER stopped batch already paid for. It is verified against the
      // span as it is now and removed on take, exactly like a background body — the
      // only difference is which pass paid for it.
      return this.takeSalvaged(agent, range);
    };
    const consumePrepared = (range) => {
      if (!preparedLeases.delete(preparedRangeKey(range))) return;
      this._consumeBackgroundBody(agent.session, range);
    };
    // Atomic frames share one unchanged measurement. Bank only each successful
    // batch's heuristic sum, never its whole-surface meter delta, for display.
    let committedReclaimEstimate = 0;
    let pendingSerialEstimate = 0;
    const progressFor = (done) => (prepared, compiled, framedTokens, atomicPrefixEstimate) => {
      const replacement = framedTokens ?? compiled?.stats?.tokens ?? 0;
      const leafEstimate = Math.max(0, prepared.shadowedTokenCount - replacement);
      if (atomicPrefixEstimate === undefined) pendingSerialEstimate = leafEstimate;
      const reclaimed = committedReclaimEstimate + (atomicPrefixEstimate ?? leafEstimate);
      return `自动压缩进度：已压 ${done}/约${Math.max(done, sweepEstimate)} 片；累计用时 ${Math.round((Date.now() - sweepStart) / 1000)}s；累计回收 ~${Math.max(0, reclaimed)} tokens；剩余原文保留。`;
    };
    // THE DECISION THAT PRODUCED THIS PASS, recorded before the surface can change:
    // every later row (leaf prepared, commit landed, terminal) carries the same id, so
    // one decision can be followed end to end.
    const decisionTrigger = force ? "pressure-force" : requireBelowThreshold ? "model-switch" : "pressure";
    const decisionId = this.logPressureDecision(agent, decisionTrigger, {
      target, context, spec, measurement, required: requireBelowThreshold, decision: "compact", reason: force ? "forced-sweep" : "threshold-crossed"
    });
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
        softSeconds: this.config.fullSweepSoftSeconds,
        decisionId,
        sessionTag: sessionTag(agent.session.id),
        trigger: decisionTrigger,
        route: diagnosticField(targetKey),
        window: diagnosticField(context.contextWindow),
        measured: measurement.totalTokens,
        retain: spec.retainTokens
      }
    );
    // DEFERRED (the ordinary soft crossing): every guard above has run - the route is
    // priceable, the threshold is crossed, the stall hold is armed - and the work is
    // handed to the background job at the SAME floor this pass would have worked to.
    // The turn gets no model call; later boundaries fold what is ready.
    if (defer === true && sweep) {
      // A job already in flight OWNS this debt: a second crossing while it runs must not
      // relabel work that is already being paid for, so the floor keeps the id the running
      // job reports. Only a crossing with no job behind it contributes its own new id.
      const runningDecision = this.backgroundJobs?.get(agent.session.id) === undefined
        ? undefined
        : this.decisionFor(agent.session.id);
      this.pendingFloors?.set(agent.session.id, {
        floorTokens: sweepFloorTokens,
        at: Date.now(),
        // THE DECISION THIS DEBT BELONGS TO. Without it the background job would mint its
        // own id and the pressure row, the leaves it pays for and the terminal that closes
        // it would sit in three unconnected chains (measured: d1 != d2).
        decisionId: runningDecision ?? decisionId,
        routeIdentity: JSON.stringify({ request: targetKey, summary: resolveSummarizationTarget(this.config, agent).provider + "/" + resolveSummarizationTarget(this.config, agent).model }),
        stamp: this.backgroundStamp()
      });
      trace.settle("compaction/partial", "warn", "pressure deferred to background preparation", {
        mode: "sweep",
        stop: "deferred",
        floor: sweepFloorTokens,
        target: sweepTargetTokens,
        tokens: measurement.totalTokens,
        threshold: spec.thresholdTokens,
        targetMet: false,
        floorKept: true,
        layer: "batch",
        deferred: true
      });
      this._schedulePressure(agent);
      return null;
    }
    const result = await this.runCompactionPasses(agent, signal, {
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
      // One PLAN per pass. The batch asks the planner for up to `leafConcurrency`
      // disjoint leaves, capped by what the pass budget still allows; every other
      // path asks for exactly one, which is the historical selection (the planner's
      // single-range answer IS `selectCompactableRange`'s answer).
      // The width comes from config and is clamped by what this pass still owes: a
      // wider window is a resource decision, and a pass with two leaves left never
      // plans eight. Nothing here reads the number as a DAG fan-in.
      planWidth: (passes) => (wantsBatch ? Math.max(1, Math.min(this.leafConcurrency(), passBudget - passes)) : 1),
      // WHICH runner commits what that width planned. The automatic threshold path is
      // the one that commits a whole plan at one safe boundary: every body is prepared,
      // cross-checked against the surface, and then appended as ONE transaction, so a
      // crossing either folds the round it planned or writes nothing at all. Manual
      // /compact, overflow recovery, a model switch and a forced idle/nightly pass keep
      // the serial runner and its ordered per-leaf commits: their semantics are
      // unchanged by this path.
      batchMode: wantsBatch ? "atomic" : undefined,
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
        // Credit display estimates only after the entire append and flush succeed.
        onCommittedEstimate: (estimate) => { committedReclaimEstimate += estimate; },
        deadline: sweepDeadline,
        floorTokens: sweepFloorTokens,
        takePrepared,
        consumePrepared,
        // BACKPRESSURE: at most this many preparations are in flight, even when the
        // planner handed back a wider plan. The runner refills a slot as each call
        // settles, so the window slides instead of opening every call at once.
        concurrency: this.leafConcurrency(),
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
        // A finished background body is spent HERE, on the foreground path, so the user's
      // own request pays only the commit instead of the model call. Nothing waits on a
      // generation: a body that is not ready simply is not taken.
      takePrepared,
      consumePrepared,
      // Preserve the serial sweep whole-surface transaction contract even when its body
      // was prepared earlier; only multi-leaf batch mode uses selected-span stability.
      serialCommitOptions: (snapshot) => {
          passBaseline = snapshot.measurement.totalTokens;
          return { progress: progressFor(snapshot.passes + 1), stability: "whole-surface" };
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
          // FINISH only when it actually reached its floor. The floor is the ONE
          // definition of done (the token target this pass was admitted for), so a
          // drained prefix that is still above it is reported as a PARTIAL with its stop
          // reason: "the backlog is gone" and "the target was met" are two different
          // facts, and only the second may end a sweep as a finish.
          //
          // The floor is not retained in this exit: nothing compactable means the number
          // is unreachable from this surface, and keeping it would make every idle tick
          // start a job that can only report `no-range`. The stall hold armed above is
          // what stops the same question being re-decided immediately.
          const met = measurement.totalTokens <= sweepFloorTokens;
          trace.settle(
            met ? "compaction/finish" : "compaction/partial",
            met ? "info" : "warn",
            "sweep drained after " + passes + " leaf/leaves: " + measurement.totalTokens + " tokens, nothing compactable left",
            {
              mode: "sweep",
              stop: "backlog_drained",
              passes,
              tokens: measurement.totalTokens,
              threshold: spec.thresholdTokens,
              floor: sweepFloorTokens,
              targetMet: met,
              floorKept: false,
              unreachable: !met,
              layer: "plan"
            }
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
      afterCommit: ({ measurement, result }) => {
        // Serial leaves/condensation share the display bank with atomic batches.
        // This hook runs only after a successful commit, never during framing.
        if (sweep) {
          committedReclaimEstimate += pendingSerialEstimate;
          pendingSerialEstimate = 0;
        }
        return !sweep && measurement.totalTokens < spec.thresholdTokens ? { value: result } : undefined;
      },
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
          // leaves and reached the floor finished; anything else stopped short. Same
          // rule as the drained exit above — only the floor may end a sweep as a
          // finish, and an unreachable floor is reported rather than retained.
          const met = measurement.totalTokens <= sweepFloorTokens;
          trace.settle(
            met ? "compaction/finish" : "compaction/partial",
            met ? "info" : "warn",
            "sweep ended with nothing compactable after " + passes + " leaf/leaves",
            {
              mode: "sweep",
              stop: met ? "exhausted" : "exhausted_above_floor",
              passes,
              tokens: measurement.totalTokens,
              threshold: spec.thresholdTokens,
              floor: sweepFloorTokens,
              targetMet: met,
              floorKept: false,
              unreachable: !met,
              layer: "plan"
            }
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
          // HANDOFF: a sweep that stopped short owes exactly this floor, and the job
          // continues to THIS number rather than pricing its own. A met sweep clears it,
          // so the next crossing starts from a fresh promise.
          // Met handoffs are retired by the common success finalizer below.
          if (!met) {
            this.pendingFloors?.set(agent.session.id, {
              floorTokens: sweepFloorTokens,
              decisionId,
              at: Date.now(),
              routeIdentity: JSON.stringify({ request: targetKey, summary: resolveSummarizationTarget(this.config, agent).provider + "/" + resolveSummarizationTarget(this.config, agent).model }),
              stamp: this.backgroundStamp()
            });
          }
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
              // A short stop keeps the floor it owes; the job that continues it aims at
              // THIS number rather than pricing a fresh share on top (see the handoff
              // above). Stated in the record because it is the difference between "the
              // next pass continues" and "the backlog is gone".
              floorKept: !met,
              // A sweep's own budget is the batch layer: the hard clock, the soft
              // target, the pass cap. Never the stream layer, and never the commit layer.
              layer: "batch",
              elapsedMs: Date.now() - sweepStart
            }
          );
          return result;
        }
        // Exhausting the retry budget is the LEAF layer: the same span failed its
        // allowed attempts (or the plan refused to admit one), which is a verdict about
        // this leaf rather than about the transport.
        const exhaustedFailure = { layer: "leaf", code: "LEAF_EXHAUSTED" };
        trace.error(
          `still above threshold after ${spec.compactionRetries + 1} attempt(s): ${measurement.totalTokens} tokens >= ${spec.thresholdTokens}`,
          {
            mode: sweep ? "sweep" : "single-pass",
            passes,
            tokens: measurement.totalTokens,
            threshold: spec.thresholdTokens,
            stop: stopReason,
            floor: sweepFloorTokens,
            targetMet: false,
            floorKept: false,
            layer: exhaustedFailure.layer
          }
        );
        throw new Error(`compaction still above threshold after ${spec.compactionRetries + 1} compaction attempts (${measurement.totalTokens} estimated tokens >= threshold ${spec.thresholdTokens})`);
      }
    });
    // All successful exits (including drained/no-range returns) retire a met
    // handoff. Logging floorKept:false is not enough to clear the actual debt.
    // A rejected commit/flush never reaches this success boundary, and an unmet
    // floor remains available for the next preparation attempt.
    if (sweep && meter.measure(agent.session).totalTokens <= sweepFloorTokens) {
      this._settleBackground(agent.session, "foreground reached the floor", {
        phase: "done",
        message: "background job finished: the foreground sweep reached its floor",
        details: { layer: "lifecycle", supersededBy: "foreground" }
      });
    }
    return result;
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
      // Batch bodies can be generated ahead of earlier commits, so the surrounding surface
      // may legitimately move. In that mode `selected-span` revalidates this body's exact
      // start/end identity, membership, pricing and balanced cuts before anything is appended.
      stability: commitOptions?.stability ?? (precompiled === undefined ? "whole-surface" : "selected-span"),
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
  /**
   * How many independent leaf preparations this pass may have in flight.
   *
   * Configuration, not a constant: how many calls a route can carry is the
   * operator's (or the gateway's) answer, not the engine's. It bounds PREPARATION
   * only - commits stay serial and in surface order - so a wider window changes
   * wall time, never the surface shape or the DAG.
   * @returns a positive integer.
   */
  leafConcurrency() {
    const configured = this.config?.leafConcurrency;
    return Number.isSafeInteger(configured) && configured > 0 ? configured : DEFAULT_LEAF_CONCURRENCY;
  }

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
    // PREPARATION WINDOW. A plan may be wider than the route can carry: the window
    // starts `concurrency` calls, and each time one settles the next planned span
    // starts, so the batch slides instead of opening every call at once (the old
    // shape did exactly that, which made the plan width the only real bound).
    //
    // The handler is attached AT CREATION, so a body that rejects while an earlier
    // leaf is still being committed is a stored outcome rather than an unobserved
    // rejection.
    const width = Math.max(1, Math.min(limits.concurrency ?? plan.length, plan.length));
    const pending = new Array(plan.length);
    // A body is recorded the moment it ARRIVES, not when the loop gets round to it.
    // The abort in the finally block cannot un-arrive a summary the model already
    // wrote; without this ledger those bodies looked like work that never happened,
    // and the next pass paid for the same spans again.
    const arrived = new Map();
    // Set when the batch decides to stop. It stops STARTING new calls; the ones already
    // in flight are left to finish, because their bodies are salvageable and cancelling
    // them would throw away exactly what this ledger exists to keep.
    let stopping = false;
    const queue = [];
    for (let index = 0; index < plan.length; index += 1) queue.push(index);
    const startNext = () => {
      if (stopping) return;
      const index = queue.shift();
      if (index === undefined) return;
      const range = plan[index];
      // A body the background job already paid for is used as-is; only the rest costs a
      // model call. This is the whole point of the job, and it must not depend on the
      // batch noticing.
      const ready = limits.takePrepared?.(range);
      // IDENTITY PER REQUEST, not per batch. A sliding window keeps starting new calls
      // after it began, and the route can move underneath it (a panel switch mid-pass).
      // Capturing here means a body is always labelled with the model that was actually
      // asked to write it — the batch-start identity would mislabel every refill, and a
      // mislabelled body is adoptable under a route that never wrote it.
      const requestTarget = resolveSummarizationTarget(this.config, agent);
      const requestIdentity = {
        routeKey: requestTarget === undefined ? undefined : requestTarget.provider + "/" + requestTarget.model,
        route: requestTarget ?? { provider: "", model: "" },
        stamp: this.backgroundStamp()
      };
      const task = ready !== undefined
        ? Promise.resolve({ ok: true, ahead: { start: range.start, end: range.end, shadowedSeqs: ready.shadowedSeqs ?? [range.start], compiled: ready }, identity: requestIdentity })
        : this.summarizeLeafAhead(agent, range.start, range.end, controller.signal)
          .then((ahead) => ({ ok: true, ahead, identity: requestIdentity }), (error) => ({ ok: false, error, identity: requestIdentity }));
      // Refill the slot AFTER this one settles; a rejection is already an outcome.
      pending[index] = task.then((value) => {
        if (value?.ok === true) arrived.set(index, value);
        startNext();
        return value;
      });
    };
    for (let slot = 0; slot < width; slot += 1) startNext();
    let committed = 0;
    let result = null;
    let stopReason = "";
    let measurement = this.ctx.tokenMeter.measure(agent.session);
    // Indexes that produced a body AND were committed. Everything else that SUCCEEDED
    // is salvage: the model already wrote it, so aborting the rest of the window must
    // not throw those bodies away (that is a paid call discarded and then paid again
    // on the next pass).
    const committedIndexes = new Set();
    // THE IDENTITY THE BODIES ARE REQUESTED UNDER. Captured here, once, and stamped on
    // everything this batch salvages: a body written by model A must never be labelled
    // with model B's identity just because a knob moved while the calls were in flight
    // (that is exactly the adoption the route/stamp guards exist to refuse).
    const target = resolveSummarizationTarget(this.config, agent);
    const identity = {
      routeKey: target === undefined ? undefined : target.provider + "/" + target.model,
      route: target ?? { provider: "", model: "" },
      stamp: this.backgroundStamp()
    };
    let failure;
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
          // CANCELLATION WINS over the diagnosis. The abort we relayed to the in-flight
          // calls makes them reject, and reporting that as "a leaf failed" would blame
          // the span for the caller's decision — the same trap the serial path avoids by
          // throwing the AbortError itself.
          if (signal?.aborted === true) signal.throwIfAborted();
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
        limits.consumePrepared?.(planned);
        committedIndexes.add(index);
        committed += 1;
        this.stallBySession.delete(agent.session.id);
        measurement = this.ctx.tokenMeter.measure(agent.session);
        if (limits.floorTokens !== undefined && measurement.totalTokens <= limits.floorTokens) {
          stopReason = "target_reached";
          break;
        }
      }
    } catch (error) {
      // A throw is a STOP like any other: the first leaf failed, or the planned seqs
      // came back different, or the turn was cancelled. Whatever arrived before that is
      // still a paid summary of a span that is still on the surface, so it is salvaged
      // BEFORE the error is rethrown. (This was the defect: the collect ran after the
      // try/finally, so every throw path skipped it and the siblings were dropped.)
      // A durability failure inside the batch arms the fail-closed latch too: this batch
      // stops here (the throw below), and no LATER batch may price against a surface whose
      // last checkpoint is not on disk.
      if (error?.code === "persistence" || error?.cause?.code === "persistence") this._latchFlushFailure(agent.session, error);
      failure = error;
    } finally {
      // No new calls start once the batch has stopped; the ones already in flight are
      // awaited rather than killed. A summary the model has begun writing is a paid call
      // for a span that is still on the surface, so letting it land and then SALVAGING it
      // is strictly better than aborting it and buying it again next pass.
      stopping = true;
      if (signal?.aborted === true) controller.abort(signal.reason);
      if (signal !== undefined && typeof signal.removeEventListener === "function") signal.removeEventListener("abort", relayAbort);
      await Promise.allSettled(pending);
    }
    const salvaged = this._collectSalvage(agent, plan, arrived, committedIndexes, measurement, identity, signal);
    if (failure !== undefined) throw failure;
    return { committed, result, stopReason, measurement, salvaged };
  }
  /**
   * Prepare an entire ordered plan without publishing any session events.
   * The window is fixed when the job starts; refills never exceed it. A failed
   * member stops admission, drains already paid calls, and returns those bodies
   * for salvage rather than allowing a committed prefix.
   */
  async prepareAtomicBatch(agent, plan, signal, limits = {}) {
    if (!Array.isArray(plan) || plan.length === 0) throw new Error("atomic batch: empty preparation plan");
    const controller = new AbortController();
    const relayAbort = () => controller.abort(signal?.reason);
    if (signal?.aborted) relayAbort();
    else signal?.addEventListener?.("abort", relayAbort, { once: true });
    const captureIdentity = () => {
      const target = resolveSummarizationTarget(this.config, agent);
      return { routeKey: target === undefined ? undefined : target.provider + "/" + target.model,
        route: target ?? { provider: "", model: "" }, stamp: this.backgroundStamp() };
    };
    const identity = captureIdentity();
    const configured = limits.concurrency ?? this.leafConcurrency();
    const width = Math.max(1, Math.min(Number.isSafeInteger(configured) && configured > 0 ? configured : 1, plan.length));
    const bodies = Array(plan.length).fill(undefined);
    const arrived = new Map();
    let cursor = 0;
    let failure;
    let stopReason = "";
    const worker = async () => {
      while (cursor < plan.length && failure === undefined && stopReason === "") {
        if (signal?.aborted) { failure = signal.reason ?? new Error("atomic batch aborted"); break; }
        // The first wave is admitted together. The clock only prevents refills;
        // a completely prepared plan is never refused after its final model call.
        if (cursor >= width && Date.now() >= limits.deadline) { stopReason = "time_budget_exhausted"; break; }
        const index = cursor++;
        const range = plan[index];
        const requestIdentity = captureIdentity();
        try {
          const snapshot = this._atomicLeafSnapshot(agent, range);
          if (snapshot === undefined) throw new Error("atomic batch: planned input disappeared before preparation");
          // Keep an entry key for legacy callers without an immutable summary
          // snapshot: rehashing their live Session after await would relabel a
          // stale body. Real compiled leaves below carry their exact input.
          const sourceKey = preparedLeafKey(snapshot.prepared, requestIdentity.route);
          const ready = limits.takePrepared?.(range);
          const ahead = ready === undefined
            ? await this.summarizeLeafAhead(agent, range.start, range.end, controller.signal)
            : { start: range.start, end: range.end, shadowedSeqs: snapshot.shadowedSeqs, prepared: snapshot.prepared, compiled: ready };
          if (ahead.start !== range.start || ahead.end !== range.end || !Array.isArray(ahead.shadowedSeqs)
            || ahead.shadowedSeqs.length !== snapshot.shadowedSeqs.length
            || ahead.shadowedSeqs.some((seq, i) => seq !== snapshot.shadowedSeqs[i])) throw new Error("atomic batch: planned leaf seqs do not match the prepared body");
          const prepared = ahead.prepared ?? snapshot.prepared;
          // A synchronous summary-error recovery can durably offload images,
          // then re-price and compile a NEW snapshot. Fingerprint that final
          // immutable input, never the entry snapshot or a post-await live read.
          const compiledSourceKey = prepared.summarySnapshot === undefined
            ? sourceKey : preparedLeafKey(prepared, requestIdentity.route);
          const body = { ...ahead, prepared,
            identity: requestIdentity, preparedLeafKey: compiledSourceKey, progress: limits.progress?.(index + 1) };
          arrived.set(index, { ok: true, ahead: body, identity: requestIdentity });
          bodies[index] = body;
          limits.onBody?.(body, index);
        } catch (error) {
          failure ??= error;
        }
      }
    };
    try {
      await Promise.all(Array.from({ length: width }, () => worker()));
      signal?.throwIfAborted();
    } catch (error) {
      failure = error;
    } finally {
      signal?.removeEventListener?.("abort", relayAbort);
    }
    if (failure === undefined && bodies.some((body) => body === undefined) && stopReason === "") stopReason = "time_budget_exhausted";
    return { plan, bodies, identity, arrived, stopReason, error: failure, width };
  }

  /** Prepare first; publish the complete round only at the safe boundary. */
  async sweepAtomicBatch(agent, plan, signal, limits) {
    const batch = await this.prepareAtomicBatch(agent, plan, signal, limits);
    const { bodies, identity, arrived } = batch;
    let failure = batch.error;
    let stopReason = batch.stopReason;
    let committedInMemory = false;
    if (failure === undefined && stopReason.length === 0) {
      // THE SAFE BOUNDARY.
      // Synchronous from here to the region transaction's session.append(array): no
      // await, no yield, so the surface this preflight reads IS the surface the append
      // rewrites. Anything that could move between the two is checked here.
      try {
        this._assertAtomicBatchIdentity(agent, plan, identity, bodies);
      } catch (error) {
        failure = error;
      }
      if (failure === undefined) {
        const flush = limits.commitOptions?.flush ?? (typeof this.ctx.sessions?.flush === "function"
          ? async () => { await this.ctx.sessions.flush(agent.session); }
          : undefined);
        const before = this.ctx.tokenMeter.measure(agent.session).totalTokens;
        // commitBatchSurface frames in plan/surface order before its one append.
        // These per-leaf values are display-only HEURISTIC estimates, and no
        // bank is advanced while preparing, validating, or on a failed flush.
        const estimates = new Array(bodies.length).fill(0);
        const framedBodies = bodies.map((body, index) => ({
          ...body,
          progress: (prepared, compiled, framedTokens) => {
            const replacement = framedTokens ?? compiled?.stats?.tokens ?? 0;
            estimates[index] = Math.max(0, prepared.shadowedTokenCount - replacement);
            const prefix = estimates.slice(0, index + 1).reduce((sum, value) => sum + value, 0);
            return body.progress?.(prepared, compiled, framedTokens, prefix);
          }
        }));
        try {
          const results = await commitBatchSurface(this.regionDependencies(), agent.session, agent, { plan, bodies: framedBodies, identity }, {
            owner: "current-turn",
            signal,
            progressMode: limits.commitOptions?.progressMode,
            ...flush === undefined ? {} : { flush }
          });
          committedInMemory = true;
          const reclaimedEstimateTokens = estimates.reduce((sum, value) => sum + value, 0);
          limits.onCommittedEstimate?.(reclaimedEstimateTokens);
          const measurement = this.ctx.tokenMeter.measure(agent.session);
          for (const range of plan) limits.consumePrepared?.(range);
          this.stallBySession?.delete(agent.session.id);
          engineDebug(this.config, "atomic batch: committed " + results.length + " leaf/leaves in one transaction");
          this.logCompaction(agent.session, "compaction/batch", "info", "atomic batch: " + results.length + " leaf/leaves committed at one boundary", {
            mode: "sweep",
            phase: "atomic",
            leaves: results.length,
            reclaimedEstimateTokens,
            reclaimedActualTokens: Math.max(0, before - measurement.totalTokens),
            spans: plan.map((range) => range.start + "-" + range.end)
          });
          return {
            committed: results.length,
            result: results[results.length - 1] ?? null,
            stopReason: "",
            measurement,
            salvaged: []
          };
        } catch (error) {
          // A durability failure means the round IS on the surface while its last
          // checkpoint may not be on disk: arm the fail-closed latch, exactly as every
          // other commit path does, and let the caller see the failure.
          if (error?.code === "persistence" || error?.cause?.code === "persistence") this._latchFlushFailure(agent.session, error);
          committedInMemory = true;
          failure = error;
          this.logCompaction(agent.session, "compaction/batch", "error", "atomic batch failed: " + describeError(error), {
            mode: "sweep",
            phase: "commit",
            leaves: plan.length,
            error: diagnosticField(describeError(error))
          });
        }
      } else {
        this.logCompaction(agent.session, "compaction/batch", "warn", "atomic batch refused at the boundary: " + describeError(failure), {
          mode: "sweep",
          phase: "boundary",
          leaves: plan.length,
          error: diagnosticField(describeError(failure))
        });
      }
    }
    const measurement = this.ctx.tokenMeter.measure(agent.session);
    // A round that reached the surface already replaced its spans; there is nothing
    // left to salvage and its bodies are spent.
    const salvaged = committedInMemory
      ? []
      : this._collectSalvage(agent, plan, arrived, new Set(), measurement, identity, signal);
    if (failure !== undefined) throw failure;
    return { committed: 0, result: null, stopReason, measurement, salvaged };
  }

  /**
   * Re-derive one planned leaf's priced snapshot from the CURRENT surface.
   *
   * Used for a body that was prepared earlier (a background job, or a round that
   * stopped): the body itself is a compiled summary, and the transaction needs a
   * source snapshot to verify it against.
   * @param agent - agent whose session owns the span.
   * @param range - the planned range.
   * @returns the seq list and its priced snapshot, or undefined when the span is gone.
   */
  _atomicLeafSnapshot(agent, range) {
    try {
      const selection = validateSurfaceRegion(agent.session, range.start, range.end);
      return {
        shadowedSeqs: [...selection.shadowedSeqs],
        prepared: prepareCompaction(this.regionDependencies(), agent.session, selection)
      };
    } catch (error) {
      engineDebug(this.config, "atomic batch: prepared body unusable for seqs " + range.start + "-" + range.end + ": " + describeError(error));
      return undefined;
    }
  }

  /**
   * The last check a batch passes before it becomes one append.
   *
   * SYNCHRONOUS BY CONTRACT: the caller runs it immediately before
   * commitBatchSurface, which has no await between its entry and the append. So
   * "what this reads is what that writes" is a property of the call order, and this
   * method must never become async, never await, and never schedule work.
   *
   * Three things, and each one has cost a live pass before:
   *   - the compaction lock: an unmatched start on the log means another transaction
   *     owns the surface;
   *   - the ROUTE and the CONFIGURATION: every body was priced for the summarizer and
   *     the knobs of the moment it was requested, and a checkpoint written by model A
   *     must not be committed after the panel moved to model B;
   *   - the SPAN: the planned seqs must still be the same seqs, in the same order,
   *     with the same message bodies - the prepared-leaf key hashes the content, so a
   *     rewind or an edit under the same seqs is a miss here rather than a wrong
   *     summary committed over text nobody summarised.
   * @param agent - agent whose session owns the spans.
   * @param plan - the planned ranges, in surface order.
   * @param identity - the round's route/configuration identity.
   * @param bodies - the prepared bodies, index-aligned with the plan.
   */
  _assertAtomicBatchIdentity(agent, plan, identity, bodies) {
    if (bodies.length !== plan.length) throw new Error("atomic batch: plan/body count mismatch");
    const session = agent.session;
    assertNoActiveCompaction(session, "automatic batch compaction");
    const target = resolveSummarizationTarget(this.config, agent);
    const routeKey = target === undefined ? undefined : target.provider + "/" + target.model;
    const stamp = this.backgroundStamp();
    if (identity.routeKey !== routeKey || identity.stamp !== stamp) {
      throw new AtomicBatchIdentityError(identity.routeKey !== routeKey ? "summary-route" : "configuration",
        "atomic batch: the summarization route or the configuration changed while its leaves were being prepared");
    }
    for (let index = 0; index < bodies.length; index += 1) {
      const body = bodies[index];
      const range = plan[index];
      if (body.start !== range.start || body.end !== range.end) {
        throw new AtomicBatchIdentityError("source-range", "atomic batch: planned leaf seqs do not match the prepared body");
      }
      if (body.identity?.routeKey !== routeKey || body.identity?.stamp !== stamp) {
        throw new AtomicBatchIdentityError(body.identity?.routeKey !== routeKey ? "summary-route" : "configuration",
          "atomic batch: leaf " + range.start + "-" + range.end + " was prepared under a different route or configuration");
      }
      let selection;
      try { selection = validateSurfaceRegion(session, range.start, range.end); }
      catch (cause) { throw new AtomicBatchIdentityError("source-range", "atomic batch: the selected source range is no longer valid", { cause }); }
      const sameSeqs = Array.isArray(body.shadowedSeqs)
        && body.shadowedSeqs.length === selection.shadowedSeqs.length
        && body.shadowedSeqs.every((seq, position) => seq === selection.shadowedSeqs[position]);
      if (!sameSeqs) {
        throw new AtomicBatchIdentityError("source-range", "atomic batch: the surface range " + range.start + "-" + range.end + " changed while its summary was being written");
      }
      // The key covers the seqs AND the current message body of every one of them, so
      // this is the same content check every restore and lease applies.
      const keyNow = preparedLeafKey(prepareCompaction(this.regionDependencies(), session, selection), body.identity.route);
      if (keyNow !== body.preparedLeafKey) {
        throw new AtomicBatchIdentityError("source-content", "atomic batch: the content of seqs " + range.start + "-" + range.end + " changed while its summary was being written");
      }
    }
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
   *     soft clock, a reclaim target, and batches of up to `leafConcurrency` leaves.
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
        const limits = policy.batchLimits(snap());
        // WHICH runner commits the plan: the automatic threshold path commits the whole
        // round at one safe boundary, every other entry keeps its per-leaf commits.
        const batch = policy.batchMode === "atomic"
          ? await this.sweepAtomicBatch(agent, plan, signal, limits)
          : await this.sweepLeafBatch(agent, plan, signal, limits);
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
        ? await this.compactRegion(range.start, range.end, agent, signal, policy.takePrepared?.(range), policy.serialCommitOptions?.(snap()))
        : await policy.serialLeaf({ range, agent, signal });
      policy.consumePrepared?.(range);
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
            progressMode: "manual",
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
            planWidth: () => this.leafConcurrency(),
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
              // The SAME preparation window the automatic sweep uses. Without it the
              // runner falls back to the plan length, which is the same number today
              // (`planWidth` already clamps to `leafConcurrency`) but would silently
              // become unbounded the moment the two drifted apart.
              concurrency: this.leafConcurrency(),
              // Reuse what earlier passes already paid for. Without these two the
              // manual path re-summarised spans whose bodies were sitting in the store:
              // a background body, or one salvaged from a stopped batch.
              takePrepared: (range) => {
                const background = this._takeBackgroundBody(agent, range);
                if (background !== undefined) return background;
                return this.takeSalvaged(agent, range);
              },
              consumePrepared: (range) => {
                this._consumeBackgroundBody(agent.session, range);
              },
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
                progressMode: "manual",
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
            cancelled ? "manual cancelled" : "manual failed: " + (error?.name === "ManualCompactionError" ? describeManualCause(error) : describeError(error)),
            { mode: "manual", stop: cancelled ? "cancelled" : "error",
              ...error?.name === "ManualCompactionError" && typeof error.code === "string" ? { stage: error.code } : {} }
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
