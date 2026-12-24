/**
 * Model-requested compaction: the two-phase seam behind the `lcm_compact` tool.
 *
 * The model decides WHICH history to fold, WHEN to ask, and HOW LONG the summary
 * should be; the engine decides everything else. That split is the whole feature,
 * and it is why nothing here accepts a seq range: candidates are minted by the
 * planner, and a candidate id is the only way to name one.
 *
 * The lifecycle, in the host's own terms:
 *
 *   offer   - the planner's current leaf ranges, each with an opaque id, its span
 *             price, the budget window the ENGINE can honour, and the reclaim it
 *             would buy. Ids are stable for the same span + content + config, so
 *             calling offer twice cannot farm extra candidates.
 *   apply   - re-verifies the candidate (session, expiry, content digest, still a
 *             planned range), then starts ONE background summary call and returns
 *             immediately. The tool never waits on a model.
 *   status  - preparing | ready | commit_scheduled | committed | stale | failed |
 *             timed_out | cancelled | interrupted. Ready is priced from the exact
 *             framed bytes that would land, not from the body alone.
 *   commit  - marks the job for commit at the next SAFE boundary. It does not
 *             touch the surface here: a tool call is inside a tool-call/result
 *             pair, and replacing a span that straddles it is exactly what
 *             `validateSurfaceRegion` refuses. The engine runs the transaction at
 *             the next `agent/pre-step` (or idle gate), then this module records
 *             the measured result.
 *   cancel  - aborts an uncommitted preparation. A committed checkpoint is a
 *             durable log event; there is nothing to cancel, and this refuses.
 *
 * Durability: candidate and job METADATA live under `<DSH_HOME>/lcm-jobs`, never
 * message bodies. A job that was mid-preparation when the engine reloaded cannot
 * be resumed (its body lived in memory), so it is reported as `interrupted`
 * rather than silently forgotten - the one production blind spot t3 measured.
 *
 * @module dsh-lcm/proactive
 */
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { buildCheckpointMessage, prepareCompaction, selectCompactableRanges, validateSurfaceRegion } from "./region.js";
import { validateEmphasis } from "./emphasis.js";
import { resolveSummaryBudget } from "./config.js";
import { nextDecisionId, sessionTag } from "./diagnostics.js";
import { computeFixedCompactionCost, computeReworkCost, SCENARIO_RATES } from "./penro-cost.js";
import { feedbackFor } from "./penro-feedback.js";
import { DEFAULT_MAX_RECALL_TOKENS } from "./recall.js";

// Warm span-only summary request, budget-sized output and one cold rewrite.
// The optional feedback scenario prices a single possible archive read.
export function estimateOfferCost(nodes, lastSeq, span, budget, latestTokens, feedback) {
  let suffix = 0;
  for (let i = nodes.length - 1; i >= 0; i -= 1) {
    if (nodes[i].seq === lastSeq) break;
    suffix += nodes[i].tokens;
  }
  const fixed = computeFixedCompactionCost(SCENARIO_RATES, 1, latestTokens, budget, suffix + budget);
  const saved = span - budget;
  const extra = feedback ? Math.round(feedback.offload_q * computeReworkCost(
    SCENARIO_RATES, 1, latestTokens, Math.min(span, DEFAULT_MAX_RECALL_TOKENS)
  )) : 0;
  return {
    scenario: feedback ? "warm_span_with_recall" : "warm_span_no_recall",
    input_to_cached: SCENARIO_RATES[0],
    output_to_cached: SCENARIO_RATES[2],
    suffix_tokens: suffix,
    fixed_cached_equivalent: fixed,
    expected_rework_cached_equivalent: extra,
    break_even_requests: saved > 0 ? Math.ceil((fixed + extra) / saved) : null,
    ...(feedback && {
      tau_steps: feedback.tau_steps,
      offload_q: feedback.offload_q,
      net_cached_equivalent: Math.round(saved * feedback.tau_steps - fixed - extra)
    })
  };
}

/**
 * How many candidates one offer may show when the ledger was built without an
 * explicit concurrency.
 *
 * The engine passes its configured `leafConcurrency`, so this is only the
 * standalone default. It is the same number as the preparation window on purpose:
 * offering more spans than the route can prepare would invite a queue the model
 * cannot drain in one turn.
 */
export const MAX_CANDIDATES = 4;
/** How long an offered candidate stays usable. */
export const CANDIDATE_TTL_MS = 10 * 60 * 1000;
/** How long a READY body may wait for its commit before it is reported timed out. */
export const READY_TTL_MS = 30 * 60 * 1000;
/** Longest direct main-session handoff summary accepted, in characters. */
export const HANDOFF_SUMMARY_MAX_CHARS = 64 * 1024;
/** Terminal jobs kept per session file (older ones are dropped on save). */
const MAX_JOBS = 24;
/** Candidates kept per session file. */
const MAX_STORED_CANDIDATES = 12;

/**
 * A refusal with a stable code the model can act on.
 *
 * Every code here is a verdict about the REQUEST (unknown candidate, wrong
 * session, expired, budget out of range, a job already running) and never about
 * the session: nothing in this module mutates the surface, so a refused request
 * leaves the log exactly as it was.
 */
export class ProactiveError extends Error {
  /**
   * @param code - stable machine code.
   * @param message - human line, safe to show the model.
   * @param options - optional original failure.
   */
  constructor(code, message, options) {
    super(message, options);
    this.name = "ProactiveError";
    this.code = code;
  }
}


/**
 * A caller emphasis reduced to what the ledger may keep.
 *
 * Prose the caller wrote is not ledger material (T7-02): the store holds metadata, and a
 * preference is not metadata. A length and a short digest still answer the operational
 * question - "was there an emphasis, and was it the same one" - without copying it.
 * @param emphasis - the cleaned emphasis, or undefined.
 * @returns `{ present, chars, sha256 }` or undefined when nothing was given.
 */
function emphasisPrint(emphasis) {
  if (emphasis === undefined) return undefined;
  const canonical = JSON.stringify({ focus: emphasis.focus ?? [], drop: emphasis.drop ?? [], verbatim: emphasis.verbatim ?? [] });
  return {
    present: true,
    chars: canonical.length,
    sha256: createHash("sha256").update(canonical).digest("hex").slice(0, 8)
  };
}

/**
 * The ONLY job fields the ledger may persist.
 *
 * An allow-list, not a filter: the job object carries runtime handles (`controller`,
 * the compiled body) and, before this existed, a priced span snapshot that held the
 * SESSION. Serializing the object wholesale put conversation text in a JSON file on
 * disk - and, because a session is cyclic, it also made the write throw silently, so
 * the ledger quietly stopped existing.
 *
 * Everything here is metadata the next process needs: which span, which route and
 * configuration it was priced under, what it cost, and how it ended. The summary BODY
 * is not here at all - it belongs to `prepared-store.js`, which stores exactly the
 * compiled checkpoint and nothing else.
 * @param job - a live job.
 * @returns the persistable subset.
 */
function ledgerJob(job) {
  const out = {
    id: job.id,
    requestId: job.requestId,
    candidateId: job.candidateId,
    kind: job.kind,
    start: job.start,
    end: job.end,
    seqs: Array.isArray(job.seqs) ? [...job.seqs] : [],
    digest: job.digest,
    spanTokens: job.spanTokens,
    routeTokens: job.routeTokens,
    budget: job.budget,
    routeKey: job.routeKey,
    stamp: job.stamp,
    state: job.state,
    attempt: job.attempt,
    createdAt: job.createdAt,
    startedAt: job.startedAt,
    endedAt: job.endedAt,
    kept: job.kept,
    framed: job.framed,
    promise: job.promise,
    net: job.net,
    targetMet: job.targetMet,
    emphasisPrint: job.emphasisPrint,
    error: job.error,
    rejectionReceipt: job.rejectionReceipt
  };
  for (const key of Object.keys(out)) if (out[key] === undefined) delete out[key];
  return out;
}

/**
 * The ONLY candidate fields the ledger may persist.
 * Same rule as {@link ledgerJob}: identifiers, prices and the identity the candidate
 * was issued under. No message text, no session.
 * @param candidate - a live candidate.
 * @returns the persistable subset.
 */
function ledgerCandidate(candidate) {
  const out = {
    id: candidate.id,
    start: candidate.start,
    end: candidate.end,
    seqs: Array.isArray(candidate.seqs) ? [...candidate.seqs] : [],
    digest: candidate.digest,
    spanTokens: candidate.spanTokens,
    routeTokens: candidate.routeTokens,
    budget: candidate.budget,
    retainTokens: candidate.retainTokens,
    routeKey: candidate.routeKey,
    stamp: candidate.stamp,
    issuedAt: candidate.issuedAt,
    expiresAt: candidate.expiresAt
  };
  for (const key of Object.keys(out)) if (out[key] === undefined) delete out[key];
  return out;
}

/** The default store: one file per session under the harness home. */
export function proactiveRoot(home = process.env.DSH_HOME ?? path.join(os.homedir(), ".dsh")) {
  return path.join(home, "lcm-jobs");
}

/** A digest over the message bodies of one span, never over the whole surface. */
function spanDigest(session, seqs) {
  const hash = createHash("sha256");
  for (const seq of seqs) {
    hash.update(String(seq));
    hash.update("\u0000");
    const event = session.eventAt?.(seq);
    const message = event === undefined || event === null ? null : session.deriveEventMessage(event);
    hash.update(message === null || message === undefined ? "" : JSON.stringify(message));
    hash.update("\u0001");
  }
  return hash.digest("hex").slice(0, 32);
}

/** Render one span as a short human description, with no message text. */
function describeSpan(prepared) {
  return "seqs " + prepared.start + "-" + prepared.end + " (" + prepared.shadowedSeqs.length + " nodes)";
}

/** Build a metadata-only refusal receipt; never includes source text or seqs. */
function refusalReceipt({ reasonCode, sessionId, jobId, candidateId, preEstimate, postEstimate, reusablePrepared = false }) {
  const tagSource = jobId ?? candidateId ?? randomUUID();
  return {
    reason_code: reasonCode,
    decision_tag: nextDecisionId(),
    job_tag: createHash("sha256").update("lcm-job\u0000" + tagSource).digest("hex").slice(0, 12),
    session_tag: sessionTag(sessionId),
    pre_estimate_tokens: Number.isFinite(preEstimate) ? preEstimate : null,
    post_estimate_tokens: Number.isFinite(postEstimate) ? postEstimate : null,
    surface_unchanged: true,
    reusable_prepared: reusablePrepared === true
  };
}

/**
 * Validate the optional main-session handoff summary at the request boundary.
 * @param summary - the caller's untrusted `summary` argument.
 * @returns the trimmed body, or undefined when the argument was omitted.
 */
function validateHandoffSummary(summary) {
  if (summary === undefined) return undefined;
  if (typeof summary !== "string") {
    throw new ProactiveError("SUMMARY_INVALID", "handoff summary must be a string when given.");
  }
  const text = summary.trim();
  if (text.length === 0) {
    throw new ProactiveError("SUMMARY_INVALID", "handoff summary must be non-empty when given; omit it to use the background summarizer.");
  }
  if (text.length > HANDOFF_SUMMARY_MAX_CHARS) {
    throw new ProactiveError(
      "SUMMARY_TOO_LARGE",
      "handoff summary is " + text.length + " characters; the limit is " + HANDOFF_SUMMARY_MAX_CHARS + ". Shorten it or omit summary."
    );
  }
  return text;
}

/**
 * The model-requested compaction ledger.
 *
 * One instance per engine row; all state is keyed by session id because two
 * conversations must never see each other's candidates or jobs.
 */
export class ProactiveCompaction {
  /**
   * @param options - meter, compile hook, config, store dir, clock and logger.
   */
  constructor({ meter, compile, directHandoff, config, dir, clock = () => Date.now(), log = () => undefined, maxConcurrent = 1 }) {
    /** Set by the engine from its own exported MIN_SUMMARY_TARGET_TOKENS. */
    this.minSummaryTargetTokens = 64;
    this.meter = meter;
    this.compile = compile;
    /** Build a checkpoint body from a caller-supplied handoff summary; no model call. */
    this.directHandoff = directHandoff;
    this.config = config;
    this.dir = dir ?? proactiveRoot();
    this.clock = clock;
    this.log = log;
    /**
     * How many preparations this session may have in flight.
     *
     * The engine passes its configured leaf window: preparing several spans at once
     * is the same resource decision the automatic sweep makes, so the two must not
     * disagree. Commit order is unaffected (surface order, at the boundary).
     */
    this.maxConcurrent = Math.max(1, Math.trunc(maxConcurrent));
    /** sessionId -> Map<candidateId, candidate> */
    this.candidates = new Map();
    /** sessionId -> Map<jobId, job> */
    this.jobs = new Map();
    /** sessionId -> Set<jobId> awaiting the next safe commit boundary. */
    this.scheduled = new Map();
    this.loaded = new Set();
    /** The priced spec used by the last offer, for revalidation. */
    this.lastSpec = undefined;
  }

  // -- persistence ----------------------------------------------------------

  /**
   * The ledger file for one session.
   * @param sessionId - the session.
   * @returns an absolute path.
   */
  fileFor(sessionId) {
    return path.join(this.dir, String(sessionId).replace(/[^\w.-]/gu, "_") + ".json");
  }

  /**
   * Read one session's ledger once per process.
   *
   * Anything that was mid-flight is reported `interrupted`: the compiled body
   * lived in memory, so a reload cannot resume it, and pretending otherwise
   * would let a commit stamp a summary whose compilation nobody can prove.
   * @param sessionId - the session to load.
   */
  ensureLoaded(sessionId) {
    if (this.loaded.has(sessionId)) return;
    this.loaded.add(sessionId);
    let raw;
    try {
      raw = readFileSync(this.fileFor(sessionId), "utf8");
    } catch {
      return;
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }
    const now = this.clock();
    const candidates = new Map();
    for (const candidate of Array.isArray(parsed?.candidates) ? parsed.candidates : []) {
      if (typeof candidate?.id !== "string" || candidate.expiresAt <= now) continue;
      candidates.set(candidate.id, candidate);
    }
    const jobs = new Map();
    for (const job of Array.isArray(parsed?.jobs) ? parsed.jobs : []) {
      if (typeof job?.id !== "string") continue;
      // A ready body lived only in memory too. A reload cannot resurrect it, and
      // leaving it ready (or committable) would dispatch a body-less job to the
      // commit boundary. Every in-flight state is therefore closed here.
      if (job.state === "preparing" || job.state === "ready" || job.state === "commit_scheduled") {
        job.state = "interrupted";
        job.error = { code: "INTERRUPTED", message: "the engine reloaded before this summary could be committed; offer again" };
        job.endedAt = now;
      }
      jobs.set(job.id, job);
    }
    this.candidates.set(sessionId, candidates);
    this.jobs.set(sessionId, jobs);
  }

  /**
   * Persist one session's ledger. Never throws into a request.
   * @param sessionId - the session to write.
   */
  save(sessionId) {
    const jobs = [...(this.jobs.get(sessionId)?.values() ?? [])]
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, MAX_JOBS)
      .map(ledgerJob);
    const candidates = [...(this.candidates.get(sessionId)?.values() ?? [])]
      .filter((candidate) => candidate.expiresAt > this.clock())
      .slice(-MAX_STORED_CANDIDATES)
      .map(ledgerCandidate);
    try {
      mkdirSync(this.dir, { recursive: true });
      const file = this.fileFor(sessionId);
      const tmp = file + ".tmp";
      writeFileSync(tmp, JSON.stringify({ version: 1, sessionId, candidates, jobs }, null, 0));
      renameSync(tmp, file);
    } catch {
      /* a full disk must not fail a compaction; the ledger is best effort */
    }
  }


  // -- offer ----------------------------------------------------------------

  /**
   * Mint (or re-mint, idempotently) the candidate set for one session.
   *
   * The ranges come from the same planner the automatic sweep uses, priced the
   * same way, so "what the model may compact" and "what the engine would compact
   * on its own" can never disagree about a boundary.
   * @param session - the calling session.
   * @param spec - the priced compaction spec (retain/threshold for its route).
   * @returns the offer payload.
   */
  offer(session, spec, identity = {}) {
    this.ensureLoaded(session.id);
    this.lastSpec = spec;
    const measurement = this.meter.measure(session, session.requestHeader());
    const ranges = selectCompactableRanges(
      session,
      measurement,
      spec.retainTokens,
      this.config.summaryFloorTokens,
      this.config.leafSpanTokens,
      this.config.condensationFanin,
      this.maxConcurrent
    );
    const now = this.clock();
    const store = this.candidates.get(session.id) ?? new Map();
    this.candidates.set(session.id, store);
    const candidates = [];
    const feedback = feedbackFor(session);
    const observed = { ...feedback.snapshot(), total_tokens: measurement.totalTokens };
    for (const range of ranges) {
      let selection;
      try {
        selection = validateSurfaceRegion(session, range.start, range.end);
      } catch {
        continue;
      }
      const prepared = prepareCompaction({ meter: this.meter }, session, selection);
      const digest = spanDigest(session, selection.shadowedSeqs);
      // Idempotent: the SAME span with the SAME bytes under the SAME budget gets
      // the SAME id, so calling offer repeatedly cannot widen the choice set or
      // restart a paid preparation.
      const existing = [...store.values()].find((candidate) =>
        candidate.start === range.start &&
        candidate.end === range.end &&
        candidate.digest === digest &&
        candidate.expiresAt > now
      );
      const budget = this.budgetFor(prepared.shadowedTokenCount);
      const candidate = existing ?? {
        id: randomUUID(),
        start: range.start,
        end: range.end,
        seqs: [...selection.shadowedSeqs],
        digest,
        spanTokens: prepared.shadowedTokenCount,
        routeTokens: prepared.shadowedRouteTokenCount,
        budget,
        // The retention the candidate was planned under travels WITH it: revalidation
        // after a reload has no `lastSpec` in memory, and pricing the span against a
        // retention of 0 would let a candidate that now sits in the fresh tail pass.
        retainTokens: spec.retainTokens,
        routeKey: identity.routeKey,
        stamp: identity.stamp,
        issuedAt: now,
        expiresAt: now + CANDIDATE_TTL_MS
      };
      store.set(candidate.id, candidate);
      candidates.push({
        candidate_id: candidate.id,
        span: { start: candidate.start, end: candidate.end, nodes: candidate.seqs.length },
        span_tokens: candidate.spanTokens,
        route_tokens: candidate.routeTokens,
        budget: candidate.budget,
        estimated_reclaim: Math.max(0, candidate.spanTokens - candidate.budget.default),
        cost_estimate: estimateOfferCost(
          measurement.nodes, candidate.seqs.at(-1), prepared.shadowedRouteTokenCount, candidate.budget.default, measurement.totalTokens, observed
        ),
        expires_at: new Date(candidate.expiresAt).toISOString()
      });
    }
    if (candidates.length) feedback.estimate(candidates[0].cost_estimate);
    this.save(session.id);
    const active = this.activeJob(session.id);
    return {
      state: ranges.length === 0 ? "nothing_to_compact" : "offered",
      candidates,
      pressure: {
        total_tokens: measurement.totalTokens,
        threshold_tokens: spec.thresholdTokens,
        retain_tokens: spec.retainTokens,
        over_threshold: measurement.totalTokens >= spec.thresholdTokens
      },
      budget_range: {
        // The window the MODEL may ask for, and (separately) the planning floor that
        // decides which spans are worth a call. They differ on purpose: with the
        // shipped defaults the planning floor equals the cap, which would otherwise
        // publish a single-point window and refuse every honest smaller request.
        min: this.perJobMin(),
        max: this.config.checkpointCap,
        planning_floor: this.config.summaryFloorTokens
      },
      active_job: active === undefined ? null : { job_id: active.id, state: active.state },
      guidance: ranges.length === 0
        ? "Nothing is compactable right now: the compactable prefix is below the summary floor, or the retained tail already covers it."
        : "Pick one candidate_id and call apply with a fresh request_id. apply returns immediately with a job_id; call status once on a later step, then commit. Do not poll in a loop."
    };
  }

  /**
   * The budget window this engine can honour for one span.
   * @param spanTokens - the priced span.
   * @returns `{ min, max, default }`.
   */
  budgetFor(spanTokens) {
    const planningFloor = this.config.summaryFloorTokens;
    return {
      // `min` is the PER-JOB floor the engine will honour, and it is deliberately NOT
      // `summaryFloorTokens`: that key is a PLANNING floor (which spans are worth a
      // call), not a request floor. With the shipped defaults it equals
      // `checkpointCap` (2000 == 2000), which would otherwise make the window a single
      // point and leave a model that asked for 600 with no honest answer. A per-job
      // target down to the rung's own minimum is accepted and then verified - the
      // framed message must still beat the span (shrink gate) and the reported
      // `summary_tokens`/`target_met` say what actually came back.
      min: this.perJobMin(),
      max: this.config.checkpointCap,
      default: resolveSummaryBudget(this.config, spanTokens),
      planning_floor: planningFloor
    };
  }

  /**
   * The smallest per-job summary target this engine honours.
   * @returns the configured floor when it is lower, else the rung's minimum.
   */
  perJobMin() {
    const floor = this.config.summaryFloorTokens;
    const hardMin = this.config.minSummaryTargetTokens ?? 64;
    return Number.isSafeInteger(floor) && floor > 0 ? Math.min(floor, hardMin) : hardMin;
  }

  // -- apply ----------------------------------------------------------------

  /**
   * Start one preparation. Returns BEFORE the model call finishes, by design.
   * @param request - session, agent, request id, candidate id, optional budget, signal.
   * @returns the preparing payload.
   */
  apply({ session, agent, requestId, candidateId, targetTokens, signal, routeKey, stamp, emphasis }) {
    this.ensureLoaded(session.id);
    if (typeof requestId !== "string" || requestId.length === 0) {
      throw new ProactiveError("REQUEST_ID_REQUIRED", "apply needs a request_id you generate once; reuse it when retrying so one intent cannot start two jobs.");
    }
    const jobs = this.jobs.get(session.id) ?? new Map();
    this.jobs.set(session.id, jobs);
    // Idempotent on the REQUEST: a retried apply returns the job it already made.
    for (const job of jobs.values()) {
      if (job.requestId === requestId) return this.jobPayload(job, "already_started");
    }
    const candidate = this.candidates.get(session.id)?.get(candidateId);
    if (candidate === undefined) {
      throw new ProactiveError("CANDIDATE_UNKNOWN", "That candidate_id was never issued for this session (or it has been pruned). Call offer again; ids are not guessable.");
    }
    if (candidate.expiresAt <= this.clock()) {
      throw new ProactiveError("CANDIDATE_EXPIRED", "That candidate expired before it was applied. Call offer again to mint a fresh one.");
    }
    // One job per candidate, and one active job per session: two preparations of
    // the same prefix would race the same surface and pay for the same summary.
    for (const job of jobs.values()) {
      if (job.candidateId !== candidate.id) continue;
      if (job.state === "preparing" || job.state === "ready" || job.state === "commit_scheduled") {
        return this.jobPayload(job, "already_started");
      }
    }
    // BACKPRESSURE: the session may prepare up to the configured window at once, and
    // no more. The refusal names the capacity and the jobs in the way, so the model
    // can cancel one instead of guessing.
    const active = this.activeJobs(session.id);
    if (active.length >= this.maxConcurrent) {
      throw new ProactiveError(
        "JOB_CAPACITY",
        "This session can prepare at most " + this.maxConcurrent + " span(s) at once and " + active.length + " are active (" +
          active.map((job) => job.id + ":" + job.state).join(", ") + "). Commit, cancel or wait for one before applying another."
      );
    }
    const budget = this.validateBudget(targetTokens, candidate.budget);
    // VALIDATED BEFORE ANY CALL: an emphasis that would rewrite an engine rule is refused
    // here, so the refusal costs nothing and the caller knows it happened.
    const cleanedEmphasis = validateEmphasis(emphasis);
    // The route and the configuration are part of what was offered: a different
    // summarizer or a different budget policy is a different promise about the same
    // bytes, and the model chose against the old one.
    if (candidate.routeKey !== undefined && routeKey !== undefined && candidate.routeKey !== routeKey) {
      return { state: "stale", reason: "the summarization route changed since this candidate was offered", candidate_id: candidate.id, guidance: "Call offer again; the summary would now be written by a different model.", ...refusalReceipt({ reasonCode: "SPAN_UNSTABLE", sessionId: session.id, candidateId: candidate.id, preEstimate: candidate.spanTokens }) };
    }
    if (candidate.stamp !== undefined && stamp !== undefined && candidate.stamp !== stamp) {
      return { state: "stale", reason: "the compaction configuration changed since this candidate was offered", candidate_id: candidate.id, guidance: "Call offer again; the budget window may have moved.", ...refusalReceipt({ reasonCode: "SPAN_UNSTABLE", sessionId: session.id, candidateId: candidate.id, preEstimate: candidate.spanTokens }) };
    }
    // Re-verify the span NOW: the surface may have moved between offer and apply.
    const fresh = this.revalidate(session, candidate);
    if (fresh.state !== "ok") {
      return { state: fresh.state, reason: fresh.reason, candidate_id: candidate.id, guidance: "Call offer again and pick a current candidate.", ...refusalReceipt({ reasonCode: "SPAN_UNSTABLE", sessionId: session.id, candidateId: candidate.id, preEstimate: candidate.spanTokens }) };
    }
    const job = {
      id: randomUUID(),
      requestId,
      candidateId: candidate.id,
      start: candidate.start,
      end: candidate.end,
      seqs: [...candidate.seqs],
      digest: candidate.digest,
      spanTokens: candidate.spanTokens,
      routeTokens: candidate.routeTokens,
      budget,
      // The emphasis lives in MEMORY for the length of this job and is never written to
      // the ledger: it is caller prose, and the ledger is metadata. Only its fingerprint
      // is persisted, which is enough to audit "why was this checkpoint like that".
      emphasis: cleanedEmphasis,
      emphasisPrint: emphasisPrint(cleanedEmphasis),
      state: "preparing",
      // GENERATION. Every state write from the detached preparation checks this: a
      // cancel (or a fresh apply) bumps it, so a summary that lands afterwards cannot
      // resurrect a job nobody is waiting for. The handle is not a token, it is a
      // counter, because a counter cannot be forged by anything that reads the file.
      attempt: 0,
      // The route and configuration the body will be written under. Commit re-checks
      // them: a body prepared for one summarizer must not be folded after a switch.
      routeKey,
      stamp,
      createdAt: this.clock(),
      startedAt: this.clock(),
      endedAt: null,
      kept: null,
      framed: null,
      promise: null,
      net: null,
      targetMet: null,
      error: null
    };
    jobs.set(job.id, job);
    this.save(session.id);
    // Fire and forget: the promise is the job's own state, never the tool's wait.
    this.runPrepare({ session, agent, job, signal }).catch(() => undefined);
    return this.jobPayload(job, "preparing");
  }

  /**
   * Plan and start ONE stage handoff: a hard cut over the whole compactable
   * prefix (every surface node before the retained tail), written with the
   * handoff instruction and committed at the next safe boundary once ready.
   *
   * Unlike apply the model does not pick a candidate: a stage boundary is about
   * ALL completed work, so the engine takes the largest balanced span that keeps
   * the retained tail verbatim (maxSpanTokens 0 = whole prefix, fanin 0 = no
   * condensation). The span can never straddle a tool-call/result pair, and the
   * commit still happens only at the next safe boundary — never in this call.
   *
   * @param request - session, agent, spec, request id, optional budget/emphasis/signal.
   * @returns the preparing payload, or a nothing_to_handoff payload.
   */
  handoff({ session, agent, spec, requestId, targetTokens, emphasis, summary, signal, routeKey, stamp }) {
    this.ensureLoaded(session.id);
    if (typeof requestId !== "string" || requestId.length === 0) {
      throw new ProactiveError("REQUEST_ID_REQUIRED", "handoff needs a request_id you generate once; reuse it when retrying so one intent cannot start two jobs.");
    }
    const jobs = this.jobs.get(session.id) ?? new Map();
    this.jobs.set(session.id, jobs);
    // Idempotent on the REQUEST: a retried handoff returns the job it already made.
    for (const job of jobs.values()) {
      if (job.requestId === requestId) return this.jobPayload(job, "already_started");
    }
    const directSummary = validateHandoffSummary(summary);
    // A hard cut overlaps every leaf span, so it needs the surface to itself.
    const active = this.activeJobs(session.id);
    if (active.length > 0) {
      throw new ProactiveError(
        "JOB_CAPACITY",
        "A stage handoff folds the whole compactable prefix, so it cannot share the surface with an active job and " + active.length + " is active (" +
          active.map((job) => job.id + ":" + job.state).join(", ") + "). Commit, cancel or wait for it before calling handoff."
      );
    }
    const measurement = this.meter.measure(session, session.requestHeader());
    const ranges = selectCompactableRanges(
      session,
      measurement,
      spec.retainTokens,
      this.config.summaryFloorTokens,
      0,
      0,
      1
    );
    if (ranges.length === 0) {
      return {
        state: "nothing_to_handoff",
        guidance: "There is no completed history to hand off yet. Keep working and call handoff again after the next stage."
      };
    }
    const range = ranges[0];
    let selection;
    try {
      selection = validateSurfaceRegion(session, range.start, range.end);
    } catch (error) {
      throw new ProactiveError("SPAN_UNSTABLE", "The handoff span could not be validated: " + (error instanceof Error ? error.message : String(error)));
    }
    const prepared = prepareCompaction({ meter: this.meter }, session, selection);
    const budget = this.budgetFor(prepared.shadowedTokenCount);
    const chosen = this.validateBudget(targetTokens, budget);
    const cleanedEmphasis = validateEmphasis(emphasis);
    let direct;
    if (directSummary !== undefined) {
      if (typeof this.directHandoff !== "function") {
        throw new ProactiveError("DIRECT_UNAVAILABLE", "This engine has no direct handoff summary builder; omit summary to use the background summarizer.");
      }
      // The caller's summary is checkpoint DATA only: anchor attribution, framing,
      // shrink pricing and the committed checkpoint are the same engine path a
      // model-written handoff body takes. It never replaces the handoff instruction.
      const compiled = this.directHandoff(prepared, agent, { budget: chosen, summary: directSummary });
      const framed = this.framedPrice(prepared, compiled);
      const spanRouteTokens = prepared.shadowedRouteTokenCount ?? prepared.shadowedTokenCount;
      if (framed === null) {
        throw new ProactiveError("SPAN_UNSTABLE", "The direct handoff summary could not be priced for this span; call handoff again.");
      }
      if (framed >= spanRouteTokens) {
        throw new ProactiveError(
          "SUMMARY_TOO_LARGE",
          "The framed direct handoff checkpoint (~" + framed + " tokens) is not smaller than the ~" + spanRouteTokens +
            "-token span it would replace; shorten summary and call handoff again."
        );
      }
      direct = { compiled, framed };
    }
    const now = this.clock();
    const job = {
      id: randomUUID(),
      requestId,
      candidateId: undefined,
      kind: "handoff",
      start: range.start,
      end: range.end,
      seqs: [...selection.shadowedSeqs],
      digest: spanDigest(session, selection.shadowedSeqs),
      spanTokens: prepared.shadowedTokenCount,
      routeTokens: prepared.shadowedRouteTokenCount,
      budget: chosen,
      // Same rule as apply: caller prose lives in memory for this job only;
      // the ledger persists the fingerprint, never the text.
      emphasis: cleanedEmphasis,
      emphasisPrint: emphasisPrint(cleanedEmphasis),
      state: direct === undefined ? "preparing" : "ready",
      attempt: 0,
      routeKey,
      stamp,
      createdAt: now,
      startedAt: now,
      endedAt: null,
      kept: null,
      framed: null,
      promise: null,
      net: null,
      targetMet: null,
      error: null
    };
    if (direct !== undefined) {
      job.compiled = direct.compiled;
      job.kept = direct.compiled.stats?.tokens ?? null;
      job.framed = direct.framed;
      job.promise = Math.max(0, prepared.shadowedTokenCount - direct.framed);
      job.readyAt = now;
    }
    jobs.set(job.id, job);
    if (direct !== undefined) {
      // The main session wrote this body, so no summarizer call starts. The ready
      // body is deliberately not persisted on its own: commit() writes the
      // scheduled ledger record first, which a reload turns into interrupted.
      const scheduled = this.commit(session, job.id, { routeKey, stamp });
      if (scheduled.state === "commit_scheduled") {
        this.log(session, "compaction/proactive", "info", "direct handoff summary ready: " + describeSpan(prepared) + ", framed " + direct.framed + "/" + prepared.shadowedTokenCount + " tokens", {
          mode: "proactive", phase: "ready", start: job.start, end: job.end, framed: direct.framed, span: prepared.shadowedTokenCount
        });
      }
      return scheduled;
    }
    this.save(session.id);
    // Fire and forget: the promise is the job's own state, never the tool's wait.
    this.runPrepare({ session, agent, job, signal }).catch(() => undefined);
    return this.jobPayload(job, "preparing");
  }

  /**
   * Validate a requested summary budget against the engine's own window.
   * @param requested - the model's `target_summary_tokens`, or undefined.
   * @param window - this engine's `{ min, max, default }`.
   * @returns the budget to use.
   */
  validateBudget(requested, window) {
    if (requested === undefined || requested === null) return window.default;
    if (typeof requested !== "number" || !Number.isInteger(requested) || requested <= 0) {
      throw new ProactiveError("BUDGET_INVALID", "target_summary_tokens must be a positive integer when given.");
    }
    if (requested < window.min || requested > window.max) {
      throw new ProactiveError(
        "BUDGET_UNSUPPORTED",
        "This engine can honour a summary between " + window.min + " and " + window.max + " tokens for this span (default " + window.default +
          ", planning floor " + (window.planning_floor ?? window.min) + "); " + requested + " is outside that window and was refused rather than silently clamped."
      );
    }
    return requested;
  }

  /**
   * Check a candidate against the session as it is NOW.
   * @param session - the live session.
   * @param candidate - the issued candidate.
   * @returns `{ state: "ok" }` or `{ state: "stale", reason }`.
   */
  revalidate(session, candidate) {
    let selection;
    try {
      selection = validateSurfaceRegion(session, candidate.start, candidate.end);
    } catch (error) {
      return { state: "stale", reason: "the span is no longer a legal region: " + (error instanceof Error ? error.message : String(error)) };
    }
    if (
      selection.shadowedSeqs.length !== candidate.seqs.length ||
      selection.shadowedSeqs.some((seq, index) => seq !== candidate.seqs[index])
    ) {
      return { state: "stale", reason: "the surface nodes under this span changed" };
    }
    if (spanDigest(session, selection.shadowedSeqs) !== candidate.digest) {
      return { state: "stale", reason: "the content of this span changed" };
    }
    // A tail append must NOT invalidate an offer: the span is what is priced, not
    // the whole session. What must still hold is that the span is one the planner
    // is still willing to compact - inside the current compactable window and not
    // reaching into the retained tail.
    const measurement = this.meter.measure(session, session.requestHeader());
    const retain = typeof candidate.retainTokens === "number" ? candidate.retainTokens : this.lastSpec?.retainTokens ?? 0;
    const planned = selectCompactableRanges(
      session,
      measurement,
      retain,
      this.config.summaryFloorTokens,
      this.config.leafSpanTokens,
      this.config.condensationFanin,
      this.maxConcurrent
    );
    if (!planned.some((range) => range.start === candidate.start && range.end === candidate.end)) {
      return { state: "stale", reason: "the span is no longer one the planner would compact (retention or configuration moved over it)" };
    }
    return { state: "ok" };
  }

  /**
   * Check a job's recorded span against the live surface before scheduling or
   * committing its body. Only the recorded seqs and their content must match;
   * appends outside the span are allowed, while a replacement or edit inside it
   * makes the prepared body stale.
   * @param session - the live session.
   * @param jobId - the job id.
   * @returns a reason string, or undefined when the span still matches.
   */
  spanStaleReason(session, jobId) {
    const job = this.jobs.get(session.id)?.get(jobId);
    if (job === undefined) return undefined;
    let selection;
    try {
      selection = validateSurfaceRegion(session, job.start, job.end);
    } catch (error) {
      return "the job's span is no longer a legal replacement target: " + (error instanceof Error ? error.message : String(error));
    }
    const recorded = Array.isArray(job.seqs) ? job.seqs : [];
    if (recorded.length !== selection.shadowedSeqs.length || selection.shadowedSeqs.some((seq, index) => seq !== recorded[index])) {
      return "the surface nodes under this span changed";
    }
    if (spanDigest(session, selection.shadowedSeqs) !== job.digest) {
      return "the content of this span changed";
    }
    return undefined;
  }


  // -- preparation ---------------------------------------------------------

  /**
   * Run one summarization, then price the exact framed bytes.
   * @param run - session, agent, job and the caller's signal.
   */
  async runPrepare({ session, agent, job, signal }) {
    const controller = new AbortController();
    const relay = () => controller.abort(signal?.reason);
    if (signal?.aborted === true) relay();
    else signal?.addEventListener?.("abort", relay, { once: true });
    job.controller = controller;
    const attempt = job.attempt;
    // A late result is only discarded, never written: `finish` and the ready branch
    // both check the generation, so cancel/settle wins the race by construction.
    const current = () => job.attempt === attempt && job.state === "preparing";
    try {
      const prepared = prepareCompaction({ meter: this.meter }, session, validateSurfaceRegion(session, job.start, job.end));
      const compiled = await this.compile(prepared, agent, controller.signal, {
        targetTokens: job.budget,
        trigger: "model-requested",
        // Per REQUEST, exactly like the identity: this body was written to this emphasis.
        emphasis: job.emphasis,
        handoff: job.kind === "handoff"
      });
      // Price the REPLACEMENT that would land, not the body: framing adds the
      // preamble, the recall guide, the header and the retention footer, and the
      // commit's shrink gate compares the framed message.
      if (!current()) {
        // Cancelled (or superseded) while the model was writing: drop the body, keep
        // the verdict the caller already saw. Nothing is persisted for it.
        return;
      }
      const framed = this.framedPrice(prepared, compiled);
      if (framed === null) {
        job.rejectionReceipt = refusalReceipt({ reasonCode: "SPAN_UNSTABLE", sessionId: session.id, jobId: job.id, preEstimate: prepared.shadowedRouteTokenCount, postEstimate: null });
        this.finish(job, "failed", { error: { code: "FRAMED_PRICE_UNAVAILABLE", message: "the replacement could not be priced; offer again" } });
        return;
      }
      if (framed >= prepared.shadowedRouteTokenCount) {
        job.rejectionReceipt = refusalReceipt({ reasonCode: "NO_NET_TOKEN_RECOVERY", sessionId: session.id, jobId: job.id, preEstimate: prepared.shadowedRouteTokenCount, postEstimate: framed });
        this.finish(job, "failed", {
          kept: compiled.stats?.tokens ?? null,
          framed,
          error: { code: "SHRINK_FAILED", message: "the framed checkpoint (" + framed + " tokens) would not be smaller than the span it replaces (" + prepared.shadowedRouteTokenCount + ")" }
        });
        return;
      }
      // The priced snapshot holds the SESSION; it is used here and nowhere else, so it
      // is deliberately NOT attached to the job (that was how a session ended up in the
      // ledger projection and made the write circular).
      job.compiled = compiled;
      job.kept = compiled.stats?.tokens ?? null;
      job.framed = framed;
      job.promise = Math.max(0, prepared.shadowedTokenCount - framed);
      job.state = "ready";
      job.readyAt = this.clock();
      this.save(session.id);
      this.log(session, "compaction/proactive", "info", "model-requested summary ready: " + describeSpan(prepared) + ", framed " + framed + "/" + prepared.shadowedTokenCount + " tokens", {
        mode: "proactive", phase: "ready", start: job.start, end: job.end, framed, span: prepared.shadowedTokenCount
      });
      if (job.kind === "handoff") {
        // One model call starts the handoff: preparation is asynchronous and the
        // commit is scheduled as soon as the body is ready. The boundary consumer,
        // its identity check and its stability check are unchanged — this is the
        // same transition the model's commit action performs.
        this.commit(session, job.id, { routeKey: job.routeKey, stamp: job.stamp });
      }
    } catch (error) {
      if (!current() && job.state === "cancelled") return;
      const aborted = controller.signal.aborted === true || error?.name === "AbortError" || error?.code === "ABORT_ERR";
      this.finish(job, aborted ? "cancelled" : "failed", {
        error: aborted
          ? { code: "CANCELLED", message: "the preparation was cancelled" }
          : { code: typeof error?.code === "string" ? error.code : "PREPARE_FAILED", message: error instanceof Error ? error.message : String(error) }
      });
    } finally {
      signal?.removeEventListener?.("abort", relay);
      job.controller = undefined;
    }
  }

  /**
   * The framed token price of one replacement, or null when it cannot be priced.
   * @param prepared - priced span.
   * @param compiled - raw compile output.
   * @returns the framed token count.
   */
  framedPrice(prepared, compiled) {
    try {
      return buildCheckpointMessage({ meter: this.meter }, prepared, compiled, "proactive-price", undefined, undefined).framedTokenCount;
    } catch {
      return null;
    }
  }

  /**
   * Move a job to a state and persist it.
   * @param job - the job.
   * @param state - the new state.
   * @param extra - fields to record alongside.
   */
  finish(job, state, extra = {}) {
    job.state = state;
    job.endedAt = this.clock();
    Object.assign(job, extra);
    const sessionId = this.sessionOf(job);
    if (sessionId !== undefined) this.save(sessionId);
  }

  /**
   * The session a job belongs to, from the map that holds it.
   * @param job - the job.
   * @returns the session id, or undefined.
   */
  sessionOf(job) {
    for (const [sessionId, jobs] of this.jobs) if (jobs.has(job.id)) return sessionId;
    return undefined;
  }

  // -- status / commit / cancel --------------------------------------------

  /**
   * Read one job's state, applying the ready-window timeout.
   * @param session - the calling session (jobs are session-scoped).
   * @param jobId - the id apply returned.
   * @returns the job payload.
   */
  status(session, jobId) {
    this.ensureLoaded(session.id);
    const job = this.jobs.get(session.id)?.get(jobId);
    if (job === undefined) throw new ProactiveError("JOB_UNKNOWN", "No such job_id in this session. Offer and apply first.");
    if (job.state === "ready" && job.endedAt === null && this.clock() - (job.readyAt ?? job.createdAt) > READY_TTL_MS) {
      job.state = "timed_out";
      job.error = { code: "READY_WINDOW_EXPIRED", message: "the prepared summary expired before commit; nothing was written" };
      job.endedAt = this.clock();
      this.save(session.id);
    }
    return this.jobPayload(job, job.state);
  }

  /**
   * Ask for the commit to run at the next safe boundary.
   *
   * The surface is NOT touched here on purpose. `lcm_compact` is called inside a
   * tool-call/result pair, and replacing a span that straddles the pair is exactly
   * what `validateSurfaceRegion` refuses; the engine therefore applies the body at
   * `agent/pre-step` (or the idle gate), where the pair is closed.
   * @param session - the calling session.
   * @param jobId - a READY job.
   * @returns the job payload.
   */
  commit(session, jobId, identity = {}) {
    this.ensureLoaded(session.id);
    const job = this.jobs.get(session.id)?.get(jobId);
    if (job === undefined) throw new ProactiveError("JOB_UNKNOWN", "No such job_id in this session. Offer and apply first.");
    // The body was priced for a ROUTE and a CONFIGURATION. Both are re-checked here and
    // again at the boundary: a summary written by a model that no longer answers this
    // session must never be folded, and no transaction may be opened to find that out.
    const staleWhy = this.identityMismatch(job, identity);
    if (staleWhy !== undefined) {
      job.attempt += 1;
      job.state = "stale";
      job.endedAt = this.clock();
      job.error = { code: "STALE_IDENTITY", message: staleWhy };
      job.rejectionReceipt = refusalReceipt({ reasonCode: "SPAN_UNSTABLE", sessionId: session.id, jobId: job.id, preEstimate: job.routeTokens });
      this.scheduled.get(session.id)?.delete(jobId);
      this.save(session.id);
      return this.jobPayload(job, "stale");
    }
    if (job.state === "committed" || job.state === "stale" || job.state === "failed" || job.state === "cancelled" || job.state === "timed_out" || job.state === "interrupted") {
      return this.jobPayload(job, job.state);
    }
    if (job.state === "commit_scheduled") return this.jobPayload(job, "commit_scheduled");
    if (job.state !== "ready") {
      throw new ProactiveError("JOB_NOT_READY", "This job is " + job.state + "; call status again on a later step. Nothing has been written.");
    }
    const spanWhy = this.spanStaleReason(session, jobId);
    if (spanWhy !== undefined) {
      this.settleCommit(session.id, jobId, { error: { code: "STALE_SPAN", message: spanWhy, name: "SurfaceChangedError" } });
      return this.jobPayload(job, "stale");
    }
    if (this.clock() - (job.readyAt ?? job.createdAt) > READY_TTL_MS) {
      job.state = "timed_out";
      job.endedAt = this.clock();
      this.save(session.id);
      return this.jobPayload(job, "timed_out");
    }
    job.state = "commit_scheduled";
    job.commitRequestedAt = this.clock();
    const scheduled = this.scheduled.get(session.id) ?? new Set();
    scheduled.add(job.id);
    this.scheduled.set(session.id, scheduled);
    this.save(session.id);
    return this.jobPayload(job, "commit_scheduled");
  }


  /**
   * Whether a job's identity still matches the live one.
   * @param job - the job.
   * @param identity - the current route and configuration identity.
   * @returns a reason string, or undefined when they agree.
   */
  identityMismatch(job, identity) {
    if (identity?.routeKey !== undefined && job.routeKey !== undefined && identity.routeKey !== job.routeKey) {
      return "the summarization route changed since this body was prepared (" + job.routeKey + " -> " + identity.routeKey + ")";
    }
    if (identity?.stamp !== undefined && job.stamp !== undefined && identity.stamp !== job.stamp) {
      return "the compaction configuration changed since this body was prepared";
    }
    return undefined;
  }

  /**
   * Whether a job's identity still matches, exposed for the boundary check.
   * @param sessionId - the session.
   * @param jobId - the job.
   * @param identity - the live identity.
   * @returns a reason string, or undefined.
   */
  checkIdentity(sessionId, jobId, identity) {
    const job = this.jobs.get(sessionId)?.get(jobId);
    return job === undefined ? undefined : this.identityMismatch(job, identity);
  }

  /**
   * Abort one uncommitted preparation.
   * @param session - the calling session.
   * @param jobId - the job to cancel.
   * @returns the job payload.
   */
  cancel(session, jobId) {
    this.ensureLoaded(session.id);
    const job = this.jobs.get(session.id)?.get(jobId);
    if (job === undefined) throw new ProactiveError("JOB_UNKNOWN", "No such job_id in this session. Offer and apply first.");
    if (job.state === "committed") {
      throw new ProactiveError("JOB_COMMITTED", "This checkpoint is already durable; cancellation cannot undo a committed compaction. Use lcm_expand to read the original span.");
    }
    if (job.state === "cancelled" || job.state === "failed" || job.state === "stale" || job.state === "timed_out" || job.state === "interrupted") {
      return this.jobPayload(job, job.state);
    }
    job.controller?.abort(new Error("cancelled by the model"));
    // Bump FIRST: anything the aborted call does on its way out is a late result and
    // must not write a state.
    job.attempt += 1;
    job.state = "cancelled";
    job.endedAt = this.clock();
    job.error = { code: "CANCELLED", message: "the preparation was cancelled before commit" };
    this.scheduled.get(session.id)?.delete(job.id);
    this.save(session.id);
    return this.jobPayload(job, "cancelled");
  }

  // -- the safe boundary ---------------------------------------------------

  /**
   * Whether this session has a job waiting for a commit boundary.
   * @param sessionId - the session.
   * @returns true when one is scheduled.
   */
  hasScheduled(sessionId) {
    return (this.scheduled.get(sessionId)?.size ?? 0) > 0;
  }

  /**
   * Whether a preparation is running or a body is waiting.
   * @param sessionId - the session.
   * @returns true when the session must not be compacted automatically.
   */
  hasActive(sessionId) {
    return this.activeJob(sessionId) !== undefined;
  }

  /**
   * The one job a session may have in flight, if any.
   * @param sessionId - the session.
   * @returns the active job, or undefined.
   */
  activeJob(sessionId) {
    for (const job of this.jobs.get(sessionId)?.values() ?? []) {
      if (job.state === "preparing" || job.state === "ready" || job.state === "commit_scheduled") return job;
    }
    return undefined;
  }

  /**
   * Every job a session has in flight, oldest first.
   *
   * Oldest first is the COMMIT order: the surface is rewritten in seq order, so the
   * boundary must apply the oldest span first even when the newest body finished
   * preparing first.
   * @param sessionId - the session.
   * @returns the active jobs.
   */
  activeJobs(sessionId) {
    const active = [];
    for (const job of this.jobs.get(sessionId)?.values() ?? []) {
      if (job.state === "preparing" || job.state === "ready" || job.state === "commit_scheduled") active.push(job);
    }
    return active.sort((left, right) => left.start - right.start || left.createdAt - right.createdAt);
  }

  /**
   * Take the oldest scheduled job and hand its body to the caller.
   *
   * The caller performs the transaction; this method only pops the request, so a
   * commit that throws can be classified by the same code path as any other
   * compaction failure.
   * @param sessionId - the session at a safe boundary.
   * @returns the job, or undefined when nothing is scheduled.
   */
  takeCommitRequest(sessionId) {
    const jobs = this.takeCommitRequests(sessionId);
    return jobs.length === 0 ? undefined : jobs[0];
  }

  /**
   * Take every scheduled job, in SURFACE order, and hand them to the caller.
   *
   * Several bodies may be ready at once; the boundary applies them oldest first so
   * the surface is rewritten in seq order. The caller decides where to stop (a met
   * floor ends the batch) and settles each job with what actually happened.
   * @param sessionId - the session at a safe boundary.
   * @returns the scheduled jobs, oldest span first.
   */
  takeCommitRequests(sessionId) {
    const scheduled = this.scheduled.get(sessionId);
    if (scheduled === undefined || scheduled.size === 0) return [];
    const taken = [];
    for (const jobId of [...scheduled]) {
      const job = this.jobs.get(sessionId)?.get(jobId);
      scheduled.delete(jobId);
      if (job === undefined) continue;
      if (job.state !== "commit_scheduled") continue;
      taken.push(job);
    }
    return taken.sort((left, right) => left.start - right.start || left.createdAt - right.createdAt);
  }

  /**
   * Close a scheduled job that the boundary deliberately did NOT commit.
   *
   * Used when an earlier commit already met the engine's target: committing the rest
   * would fold context nobody asked to lose. `skipped` is a terminal state, and it
   * says exactly that - the body was prepared, nothing was written, and the reason is
   * the target, not a failure.
   * @param sessionId - the session.
   * @param jobId - the job.
   * @param reason - why it was not committed.
   */
  settleSkipped(sessionId, jobId, reason) {
    const job = this.jobs.get(sessionId)?.get(jobId);
    if (job === undefined) return undefined;
    job.state = "skipped";
    job.endedAt = this.clock();
    job.error = { code: "TARGET_ALREADY_MET", message: reason };
    this.scheduled.get(sessionId)?.delete(jobId);
    this.save(sessionId);
    return job;
  }

  /**
   * Record what the commit actually did.
   *
   * `net` is the measured surface drop, never the estimate: a commit that folded
   * less than promised must say so. `targetMet` compares the framed size with the
   * budget the model asked for, which is the one thing the model chose.
   * @param sessionId - the session.
   * @param jobId - the committed job.
   * @param outcome - `{ net, framed, error }`.
   * @returns the settled job.
   */
  settleCommit(sessionId, jobId, outcome = {}) {
    const job = this.jobs.get(sessionId)?.get(jobId);
    if (job === undefined) return undefined;
    if (outcome.error !== undefined && outcome.error !== null) {
      const code = typeof outcome.error?.code === "string" ? outcome.error.code : "COMMIT_FAILED";
      const message = String(outcome.error?.message ?? "");
      // A span that moved is a STALE verdict, not a failure of the engine: no
      // transaction was opened and nothing was written. The region layer reports it
      // three ways - a `changed` code, a `SurfaceChangedError`, or a plain
      // "start seq N not found in surface" when the span was already folded - and all
      // three mean the same thing to the model: offer again.
      const stale = code === "changed" ||
        outcome.error?.name === "SurfaceChangedError" ||
        outcome.error?.cause?.name === "SurfaceChangedError" ||
        /not found in surface|no longer on the surface|surface changed|selected span/iu.test(message);
      job.state = stale ? "stale" : "failed";
      job.error = { code, message: outcome.error instanceof Error ? outcome.error.message : String(outcome.error) };
      if (stale) job.rejectionReceipt = refusalReceipt({ reasonCode: "SPAN_UNSTABLE", sessionId, jobId: job.id, preEstimate: job.routeTokens });
    } else {
      job.state = "committed";
      job.net = Math.max(0, Math.trunc(outcome.net ?? 0));
      job.framed = outcome.framed ?? job.framed;
      // The model chose a SUMMARY length, so that is what `targetMet` compares: the
      // body it asked for against the body that was written. The framed price includes
      // the engine's own preamble, recall guide, header and retention footer, which no
      // model can control; judging the model by that number would report a miss for
      // every summary that hit its target.
      job.targetMet = job.kept !== null && job.kept !== undefined && job.budget !== null && job.kept <= job.budget && job.net > 0;
    }
    job.endedAt = this.clock();
    this.scheduled.get(sessionId)?.delete(jobId);
    this.save(sessionId);
    return job;
  }

  /**
   * Mark every in-flight job as interrupted; the engine is unloading.
   * @param reason - why the jobs cannot continue.
   */
  interruptAll(reason) {
    for (const [sessionId, jobs] of this.jobs) {
      let dirty = false;
      for (const job of jobs.values()) {
        if (job.state !== "preparing" && job.state !== "ready" && job.state !== "commit_scheduled") continue;
        job.controller?.abort(new Error(reason));
        job.state = "interrupted";
        job.error = { code: "INTERRUPTED", message: reason };
        job.endedAt = this.clock();
        dirty = true;
      }
      this.scheduled.get(sessionId)?.clear();
      if (dirty) this.save(sessionId);
    }
  }

  /**
   * The tool-facing view of one job.
   * @param job - the job.
   * @param state - the state to report.
   * @returns a plain payload for the tool output schema.
   */
  jobPayload(job, state) {
    const guidance =
      (job.kind === "handoff" ? HANDOFF_STATE_GUIDANCE[state] : undefined) ??
      STATE_GUIDANCE[state] ??
      "Nothing to do for this state.";
    const base = {
      state,
      job_id: job.id,
      request_id: job.requestId,
      candidate_id: job.candidateId,
      span: { start: job.start, end: job.end, nodes: job.seqs.length },
      span_tokens: job.spanTokens,
      target_summary_tokens: job.budget,
      guidance
    };
    if (job.kind !== undefined) base.kind = job.kind;
    if (job.kept !== null && job.kept !== undefined) base.summary_tokens = job.kept;
    if (job.framed !== null && job.framed !== undefined) base.framed_tokens = job.framed;
    if (typeof job.promise === "number") base.estimated_reclaim = job.promise;
    if (job.net !== null && job.net !== undefined) base.reclaimed_tokens = job.net;
    if (job.targetMet !== null && job.targetMet !== undefined) base.target_met = job.targetMet;
    // The fingerprint, never the text: the model already knows what it asked for.
    if (job.emphasisPrint !== undefined) base.emphasis = job.emphasisPrint;
    if (job.error !== null && job.error !== undefined) base.error = job.error;
    if (job.rejectionReceipt !== undefined) Object.assign(base, job.rejectionReceipt);
    return base;
  }
}

/** Handoff jobs reuse the same states but answer with handoff-specific next steps. */
const HANDOFF_STATE_GUIDANCE = {
  preparing: "The stage handoff summary is being written in the background; when it is ready it is queued automatically for the next safe boundary. Do NOT poll in a loop: continue your work and call status once on a later step.",
  ready: "The handoff summary is ready and is being queued for the next safe boundary.",
  commit_scheduled: "The handoff checkpoint is queued for the next safe boundary (before your next step, or when the session goes idle). Do not call commit again; the original log stays append-only and lcm_expand restores anything the summary drops.",
  committed: "The span is now a stage handoff checkpoint on the surface. The original log is retained; anchors carry (seq N) pointers and lcm_expand restores the originals."
};

/** One line of next-step advice per state, so the model never has to guess. */
const STATE_GUIDANCE = {
  offered: "Pick a candidate_id and call apply.",
  preparing: "The summary is being written in the background. Do NOT poll in a loop: continue your work, and call status once on a later step (or after the turn ends).",
  ready: "Call commit. It runs before your next step, so a single commit is enough; call status after that to read the measured result.",
  commit_scheduled: "The commit is queued for the next safe boundary (before your next step, or when the session goes idle). Do not call commit again.",
  committed: "The span is now a checkpoint on the surface. Its anchors carry (seq N) pointers, and lcm_expand restores the originals.",
  stale: "The span changed before it could be committed; nothing was written. Offer again for a current span.",
  failed: "The preparation or commit failed and nothing was written. Read error.code; offer again if it is worth retrying.",
  timed_out: "The prepared body expired before commit; nothing was written. Offer again if you still want to compact.",
  cancelled: "The preparation was cancelled and nothing was written.",
  interrupted: "The engine reloaded while this job was in flight; the prepared body is gone. Offer again.",
  skipped: "An earlier commit already met the compaction target, so this prepared body was deliberately not written. Nothing is lost; offer again only if you still need this span folded.",
  already_started: "This request already has a job; use status on it instead of applying again.",
  nothing_to_compact: "There is no compactable history right now."
};
