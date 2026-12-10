/**
 * Correlation identifiers and skip-aggregation for the compaction diagnostic chain.
 *
 * Why this module exists: the engine already logs individual events (start, leaf, partial,
 * error), but a reader could not follow ONE decision into the leaf it produced and the
 * commit that landed it. The task needs a chain keyed by a decision id and a job id, and
 * it must not leak the raw session id or the agent preset into a file that outlives the
 * request.
 *
 * Numbers that the host never gives us are written as `UNAVAILABLE`, never guessed: a
 * fabricated field in a diagnostic log is worse than a missing one, because it is read as
 * evidence.
 *
 * @module dsh-lcm/diagnostics
 */
import { createHash } from "node:crypto";

import { boundText, redactSecrets } from "./redact.js";

/** The value a field carries when the host does not expose it. */
export const UNAVAILABLE = "unavailable";

/** Most characters one diagnostic detail string may occupy. */
export const DIAGNOSTIC_FIELD_MAX_CHARS = 120;

/**
 * A short, stable digest of a session id.
 *
 * The session FILE is already named by digest; this is the same idea for the record body,
 * so a diagnostic row can be correlated across sessions without storing the id itself.
 * @param sessionId - the session id, or anything undefined.
 * @returns an 8-hex digest, or {@link UNAVAILABLE}.
 */
export function sessionTag(sessionId) {
  if (typeof sessionId !== "string" || sessionId.length === 0) return UNAVAILABLE;
  return createHash("sha256").update("lcm-session\u0000" + sessionId).digest("hex").slice(0, 8);
}

/**
 * A per-process tag for one object (an engine instance).
 *
 * Two tags are comparable INSIDE one process, which is all the owner-rejection event
 * needs: "the caller's expected engine" versus "the engine that answered". A WeakMap
 * keeps the tag off the object and lets it disappear with the instance.
 */

/** Process-wide decision counter; see {@link nextDecisionId}. */
let decisionSeq = 0;

const OBJECT_TAGS = new WeakMap();
let objectTagSeq = 0;
export function objectTag(value) {
  if (value === undefined || value === null) return UNAVAILABLE;
  const key = typeof value === "object" || typeof value === "function" ? value : undefined;
  if (key === undefined) return UNAVAILABLE;
  const existing = OBJECT_TAGS.get(key);
  if (existing !== undefined) return existing;
  objectTagSeq += 1;
  const tag = "e" + objectTagSeq.toString(36).padStart(4, "0");
  OBJECT_TAGS.set(key, tag);
  return tag;
}

/**
 * Bound and scrub one diagnostic detail value.
 *
 * Every detail in this chain goes through here: the values are route names, reasons and
 * error text, and error text is other people's prose. Reusing the sink helpers keeps ONE
 * redaction rule for the whole package.
 * @param value - anything.
 * @returns a short, scrubbed string.
 */
export function diagnosticField(value) {
  if (value === undefined || value === null) return UNAVAILABLE;
  if (typeof value === "number") return Number.isFinite(value) ? value : UNAVAILABLE;
  if (typeof value === "boolean") return value;
  const text = boundText(redactSecrets(String(value)), DIAGNOSTIC_FIELD_MAX_CHARS);
  return text.length === 0 ? UNAVAILABLE : text;
}

/**
 * Aggregate repeated decisions so a per-step evaluation cannot flood the log.
 *
 * The pressure gate runs EVERY step. A session welded just under the threshold would
 * therefore write thousands of identical "skip / below-threshold" rows, which is exactly
 * the noise that makes a log unreadable. The rules here are the 1/2/4/8 schedule the
 * misconfigured-route warning already uses, plus a transition: the first occurrence and
 * every CHANGE of (decision, reason) always speak, so the log still reads as a story.
 */
export class DecisionLedger {
  constructor() {
    /** key → { decision, reason, count } */
    this.entries = new Map();
  }

  /**
   * Record one evaluation and decide whether it deserves a row.
   * @param key - the session+route+trigger identity this decision belongs to.
   * @param decision - "compact" or "skip".
   * @param reason - the machine reason for it.
   * @returns `{ log, suppressed, transition, count }`.
   */
  note(key, decision, reason) {
    const current = this.entries.get(key);
    if (current === undefined || current.decision !== decision || current.reason !== reason) {
      const suppressed = current === undefined ? 0 : current.count;
      this.entries.set(key, { decision, reason, count: 1 });
      // A transition always speaks, and it carries how many identical rows preceded it.
      return { log: true, suppressed, transition: current !== undefined, count: 1 };
    }
    current.count += 1;
    const count = current.count;
    // 1, 2, 4, 8 ...: the repeat schedule, so a long run still reports its size.
    const log = (count & (count - 1)) === 0;
    return { log, suppressed: count - 1, transition: false, count };
  }

  /** Forget one key (a checkpoint landed, so its next crossing is a new decision). */
  forget(key) {
    this.entries.delete(key);
  }
}


/**
 * A fresh decision id, unique across EVERY engine in this process.
 *
 * The counter is module scope on purpose: a deployment mounts one engine per agent
 * preset, and a per-instance counter let two of them emit the same id for two different
 * decisions, which makes the log's main join key ambiguous exactly where it matters.
 * @returns the id, e.g. `d1a`.
 */
export function nextDecisionId() {
  decisionSeq = (decisionSeq % 0xffffff) + 1;
  return "d" + decisionSeq.toString(36);
}
