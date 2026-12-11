/**
 * Background leaf preparation — lcm-x's `background_leaf_prep_enabled`, off by default.
 *
 * The reference has a daemon thread (`_LeafPrep`, name `lcm-leaf-prep`) that, after
 * each turn, pre-summarises the leaf a future compaction would need and stores it.
 * When the foreground pass reaches that leaf it promotes the prepared body instead
 * of paying a model call, so a threshold crossing costs nothing.
 *
 * Why it exists at all: a sweep is bounded by two clocks (soft 60 s / hard 120 s in
 * the reference), and a 17 s leaf means the clock, not the backlog, decides when a
 * pass ends. Work that has already been computed is what lets the next pass spend
 * its clock on the NEXT leaf rather than re-doing this one.
 *
 * Why it is off by default: it spends model calls on a session that may never
 * compact, it holds the session open for a summary nobody asked for, and lcm-x
 * ships it disabled too (`config.py:1494`). `_continueOnIdle` covers the common
 * case — a sweep that stopped early resumes when the agent goes idle — without
 * speculating about a future leaf.
 *
 * A prepared entry is only usable for the EXACT span and route it was computed
 * from. The key covers both, plus a digest of every message body in the span, so a
 * rewritten or reordered surface misses instead of promoting a stale summary.
 */
import { createHash } from "node:crypto";

/** How many prepared leaves to keep. One sweep's worth plus slack. */
const PREP_CAPACITY = 4;

// The background job has NO failure constant of its own: how many fruitless attempts
// end it is the configured `compactionRetries` + 1 — the same budget the foreground
// spends before it gives up on a leaf. A second, parallel threshold would be a knob
// nobody can find and a number nobody chose.

/**
 * A stable fingerprint of one caller emphasis.
 *
 * Order is preserved (focus, drop, verbatim, each list in the order it was given)
 * because the rendered instruction preserves it. An absent emphasis fingerprints to
 * the empty string, so a key computed without one is unchanged by this function.
 * @param emphasis - the validated emphasis, or undefined.
 * @returns the canonical string (`""` when there is no emphasis).
 */
export function emphasisFingerprint(emphasis) {
  if (emphasis === undefined || emphasis === null) return "";
  return JSON.stringify({
    focus: emphasis.focus ?? [],
    drop: emphasis.drop ?? [],
    verbatim: emphasis.verbatim ?? []
  });
}

/**
 * Digest of the span a prepared summary belongs to.
 *
 * Route first, because the same tokens summarised by a different model are a
 * different summary. Then the seq list, then each body: a span whose content moved
 * under the same seqs (a rewind, an edited event) must miss.
 *
 * The INSTRUCTION is part of what a summary is, so an emphasis is part of the key.
 * Without this a request that asked for an emphasis could be answered by a body
 * written before the emphasis existed — the model would never be called, and the
 * caller could not tell. The field is appended only when an emphasis is present, so
 * every key computed without one stays byte-identical to the historical digest.
 * @param prepared - the priced span snapshot from `prepareCompaction`.
 * @param route - `{ provider, model }` the summary would be computed with.
 * @param emphasis - the validated emphasis, when the request carries one.
 * @returns a hex digest usable as a cache key.
 */
export function preparedLeafKey(prepared, route, emphasis) {
  const hash = createHash("sha256");
  hash.update(route.provider + "\u0000" + route.model + "\u0000");
  const emphasisPrint = emphasisFingerprint(emphasis);
  if (emphasisPrint.length > 0) hash.update("\u0002" + emphasisPrint + "\u0000");
  hash.update(String(prepared.shadowedSeqs.length) + "\u0000");
  for (const seq of prepared.shadowedSeqs) {
    hash.update(String(seq) + "\u0000");
    const snapshotMessages = prepared.summarySnapshot?.messages;
    let message;
    if (snapshotMessages?.has(seq)) message = snapshotMessages.get(seq);
    else {
      const event = prepared.session?.eventAt?.(seq);
      message = event === undefined || event === null ? null : prepared.session.deriveEventMessage(event);
    }
    hash.update(message === null ? "" : JSON.stringify(message));
    hash.update("");
  }
  return hash.digest("hex");
}

/**
 * A bounded, insertion-ordered map of prepared leaves.
 *
 * Deliberately not durable: the reference stores its queue in SQLite because it
 * survives process restarts and serves several conversations from one bank. Here a
 * restart simply means the next crossing pays a model call, which is the
 * behaviour every deployment had before this feature existed — so memory is the
 * honest scope, and a stale entry cannot outlive the process that computed it.
 */
export class LeafPrepCache {
  /** @param capacity - how many entries to keep; the oldest is evicted first. */
  constructor(capacity = PREP_CAPACITY) {
    this.capacity = capacity;
    this.entries = new Map();
    this.hits = 0;
    this.misses = 0;
    this.computed = 0;
  }

  /** @returns true when a new job may be started. */
  get hasCapacity() {
    return this.entries.size < this.capacity;
  }

  /** @returns true when the span is already prepared. */
  has(key) {
    return this.entries.has(key);
  }

  /**
   * Take the prepared entry for a key, removing it.
   *
   * Removing rather than keeping: a checkpoint is committed once, and a second
   * promotion of the same body would replace a different span with a summary of
   * the first one.
   * @param key - from {@link preparedLeafKey}.
   * @returns the stored result, or undefined.
   */
  take(key) {
    const entry = this.entries.get(key);
    if (entry === undefined) {
      this.misses += 1;
      return undefined;
    }
    this.entries.delete(key);
    this.hits += 1;
    return entry;
  }

  /**
   * Store one prepared result.
   * @param key - from {@link preparedLeafKey}.
   * @param result - what `summarizeLeaf` returned.
   */
  put(key, result) {
    if (this.entries.has(key)) return;
    this.entries.set(key, result);
    this.computed += 1;
    while (this.entries.size > this.capacity) {
      const oldest = this.entries.keys().next();
      if (oldest.done === true) break;
      this.entries.delete(oldest.value);
    }
  }

  /** Drop everything; used when the route or the configuration changes. */
  clear() {
    this.entries.clear();
  }

  /** @returns a one-line summary for the status surface. */
  describe() {
    return `prepared=${this.entries.size}/${this.capacity} hits=${this.hits} misses=${this.misses} computed=${this.computed}`;
  }
}

/**
 * One session's background compaction job.
 *
 * The foreground sweep is bounded by a WALL CLOCK, which makes reclaimed tokens a
 * function of how fast the model is: a 20 s leaf finishes four in the time an 85 s leaf
 * finishes one. The job here is bounded by a TOKEN TARGET fixed when it starts, so a
 * slow route simply takes more idle ticks to get there — the amount of context that
 * ends up folded is the same.
 *
 * Nothing in this class talks to a session: it holds compiled bodies that a later,
 * short transaction may commit, and the bookkeeping that decides whether more work is
 * owed.
 */
export class BackgroundCompactionJob {
  /**
   * @param options - `{ floorTokens, targetTokens, requestRouteKey, routeKey, stamp, maxFailures, capacity }`.
   */
  constructor({ floorTokens, targetTokens, requestRouteKey, routeKey, stamp, maxFailures, capacity = PREP_CAPACITY }) {
    /**
     * The ABSOLUTE surface size this job works down to.
     *
     * Not "N tokens reclaimed": the foreground sweep aims at the same floor, so a job
     * that counted its own reclaim would re-fold a share the sweep already folded and
     * push the session past the floor. Done is "the surface is at or under this".
     */
    this.floorTokens = Math.max(0, Math.trunc(floorTokens));
    /** What the job owed when it started; for the log line, not the stop rule. */
    this.targetTokens = Math.max(0, Math.trunc(targetTokens));
    /** How many fruitless attempts end this job: the configured retry budget. */
    this.maxFailures = Math.max(1, Math.trunc(maxFailures));
    /** Last measured surface size; null until the first measurement. */
    this.lastTotal = null;
    /** Bumped when the job is invalidated, so a late generation cannot land. */
    this.epoch = 0;
    this.requestRouteKey = requestRouteKey;
    this.routeKey = routeKey;
    /** Identifies the configuration the target was priced under. */
    this.stamp = stamp;
    this.capacity = capacity;
    /** key → `{ key, start, end, shadowedTokens, compiled }`, oldest first. */
    this.entries = new Map();
    /** Successful durable commits. Prepared-but-uncommitted leaves never count. */
    this.commits = 0;
    /** Net tokens committed so far (whole-surface meter delta, the real ledger). */
    this.reclaimed = 0;
    /** Cumulative per-leaf HEURISTIC reclaim (shadowed minus framed replacement), the
     *  same unit family the progress marker and the sweep/manual lines use. Kept
     *  separate from reclaimed on purpose: one is the meter whole-surface truth, the
     *  other is the display unit - summing them would mix units. */
    this.reclaimedHeuristic = 0;
    /** Batches that produced no net reclaim, or threw: the spin guard. */
    this.failures = 0;
    /** Bumped whenever the job has to give up (see `stalled`). */
    this.spins = 0;
  }

  /** @returns true when the surface has reached the floor this job works to. */
  get done() {
    return this.lastTotal !== null && this.lastTotal <= this.floorTokens;
  }

  /**
   * Record the surface size after a commit.
   * @param total - the meter's total for the session.
   */
  observe(total) {
    this.lastTotal = Math.trunc(total);
  }

  /**
   * Is there room for another generated body?
   *
   * False while a body waits to be committed: a job holding one uncommitted leaf must
   * not keep paying for new ones, or a failing commit would pile up bodies nobody can
   * use. Failures do NOT gate this — `stalled` is what ends a job, and a body rejected
   * by the shrink guard has to be followed by another attempt to find that out.
   */
  get hasCapacity() {
    return this.entries.size === 0;
  }

  /** @returns true when this span is already paid for. */
  has(key) {
    return this.entries.has(key);
  }

  /**
   * Queue one compiled body.
   * @param entry - `{ key, start, end, shadowedTokens, compiled }`.
   * @returns true when it was stored.
   */
  add(entry) {
    if (this.entries.has(entry.key)) return false;
    if (this.entries.size >= this.capacity) return false;
    this.entries.set(entry.key, entry);
    return true;
  }

  /** @returns the oldest queued body, or undefined. */
  next() {
    const first = this.entries.values().next();
    return first.done === true ? undefined : first.value;
  }

  /**
   * Forget one body: it was committed, or its span moved and it can never be used.
   * @param key - the span key.
   */
  drop(key) {
    this.entries.delete(key);
  }

  /**
   * Credit the net tokens one commit actually folded.
   * @param tokens - measured difference, not the span estimate.
   */
  credit(tokens) {
    this.reclaimed += Math.max(0, Math.trunc(tokens));
    this.commits += 1;
  }

  /**
   * Bank one leaf HEURISTIC reclaim for the progress marker: shadowed minus the
   * FRAMED replacement (header, intro, footer and the marker line itself included),
   * computed at framing time. Independent of the meter whole-surface delta, so
   * concurrent commits cannot double-count or miss - each leaf banks exactly its own
   * span arithmetic once, when it is framed.
   * @param heuristicReclaim - this leaf shadowedTokenCount minus framed replacement.
   */
  bankHeuristic(heuristicReclaim) {
    this.reclaimedHeuristic += Math.max(0, Math.trunc(heuristicReclaim));
  }

  /**
   * Record an attempt that produced nothing.
   *
   * A job that cannot make progress must END rather than re-plan the same leaf every
   * idle tick: the failure count is what turns "no progress" into "stop this job"
   * instead of an unbounded loop that pays for a summary each time.
   * @returns the failure count after this one.
   */
  fail() {
    this.failures += 1;
    this.spins += 1;
    return this.failures;
  }

  /** @returns true when the job must stop trying. */
  get stalled() {
    return this.failures >= this.maxFailures;
  }

  /** @returns one line for the debug log and the status surface. */
  describe() {
    return `floor=${this.floorTokens} target=${this.targetTokens} at=${this.lastTotal} reclaimed=${this.reclaimed} queued=${this.entries.size} failures=${this.failures}/${this.maxFailures}`;
  }
}
