/**
 * Durable prepared bodies for the idle/background compaction path.
 *
 * Why this exists: a prepared checkpoint body used to live ONLY in the job's
 * in-memory map, so an engine reload (or a plugin restart) turned every paid
 * summary into a lost one - the job could only report `interrupted`. That is the
 * t3 blind spot restated as a cost: the model call happened, the bytes existed,
 * and nothing could use them.
 *
 * What is stored: the compiled checkpoint ENTRIES (the exact text a commit would
 * frame) plus the identity needed to prove they still apply - the span key (which
 * hashes the message bodies of the span), the route and the configuration stamp.
 * Message bodies of the CONVERSATION are never copied here; only the summary the
 * model already wrote for a span that no longer needs re-reading.
 *
 * Verification on load is the whole safety argument: a body is adopted only when
 * the span's CURRENT content still hashes to the stored key. Anything else is
 * dropped, which is the same rule the live path applies to a body whose span moved.
 *
 * @module dsh-lcm/prepared-store
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

/** Bodies kept per session file: one job's worth plus slack. */
const MAX_STORED_BODIES = 8;

/** The default directory, under the harness home. */
export function preparedRoot(home = process.env.DSH_HOME ?? path.join(os.homedir(), ".dsh")) {
  return path.join(home, "lcm-jobs", "prepared");
}

/** The separate directory for model-requested (proactive) prepared bodies. */
export function proactivePreparedRoot(home = process.env.DSH_HOME ?? path.join(os.homedir(), ".dsh")) {
  return path.join(preparedRoot(home), "proactive");
}

/**
 * The durable store of prepared checkpoint bodies for one session.
 *
 * Deliberately a plain file per session rather than a database: the size is tiny
 * (a handful of summaries), the write is atomic (tmp + rename), and a parse
 * failure has one honest answer - start empty.
 */
export class PreparedBodyStore {
  /**
   * @param options - directory override (tests) and a clock for diagnostics.
   */
  constructor({ dir = preparedRoot(), clock = () => Date.now() } = {}) {
    this.dir = dir;
    this.clock = clock;
    this.loaded = new Map();
  }

  /**
   * The file one session's bodies live in.
   * @param sessionId - the session.
   * @returns the absolute path.
   */
  fileFor(sessionId) {
    return path.join(this.dir, String(sessionId).replace(/[^\w.-]/gu, "_") + ".json");
  }

  /**
   * Read one session's stored bodies once per process.
   * @param sessionId - the session.
   * @returns the entry map (possibly empty).
   */
  load(sessionId) {
    const cached = this.loaded.get(sessionId);
    if (cached !== undefined) return cached;
    const entries = new Map();
    try {
      const parsed = JSON.parse(readFileSync(this.fileFor(sessionId), "utf8"));
      for (const entry of Array.isArray(parsed?.entries) ? parsed.entries : []) {
        if (typeof entry?.key !== "string" || !Array.isArray(entry?.compiled?.entries)) continue;
        entries.set(entry.key, entry);
      }
    } catch {
      /* missing or unreadable means empty, never fatal */
    }
    this.loaded.set(sessionId, entries);
    return entries;
  }

  /**
   * Store one body. Never throws into the compaction path.
   * @param sessionId - the session.
   * @param entry - the queued body.
   * @returns true when it was written.
   */
  save(sessionId, entry) {
    const entries = this.load(sessionId);
    entries.set(entry.key, {
      key: entry.key,
      start: entry.start,
      end: entry.end,
      shadowedTokens: entry.shadowedTokens,
      // THE IDENTITY THE BODY WAS PRICED UNDER. A span key proves the BYTES have not
      // moved; it says nothing about which model wrote them or under which knobs. A
      // body restored after a route or configuration change would be a summary of text
      // this session no longer has, folded by a summarizer that is not the one running.
      routeKey: entry.routeKey,
      stamp: entry.stamp,
      savedAt: this.clock(),
      compiled: {
        entries: entry.compiled?.entries ?? [],
        stats: entry.compiled?.stats ?? null,
        provider: entry.compiled?.provider,
        model: entry.compiled?.model,
        maxTokens: entry.compiled?.maxTokens
      }
    });
    while (entries.size > MAX_STORED_BODIES) {
      const oldest = entries.keys().next();
      if (oldest.done === true) break;
      entries.delete(oldest.value);
    }
    return this.flush(sessionId) !== false;
  }

  /**
   * Drop one body: it was committed, or its span no longer exists.
   * @param sessionId - the session.
   * @param key - the span key.
   */
  forget(sessionId, key) {
    const entries = this.load(sessionId);
    if (entries.delete(key)) this.flush(sessionId);
  }

  /**
   * Remove everything for one session (route/configuration change).
   * @param sessionId - the session.
   */
  clear(sessionId) {
    this.loaded.set(sessionId, new Map());
    this.flush(sessionId);
  }

  /**
   * Write the current map to disk atomically.
   * @param sessionId - the session.
   * @returns true on success, false when the write failed.
   */
  flush(sessionId) {
    const entries = [...this.load(sessionId).values()];
    try {
      mkdirSync(this.dir, { recursive: true });
      const file = this.fileFor(sessionId);
      const tmp = file + ".tmp";
      writeFileSync(tmp, JSON.stringify({ version: 1, sessionId, entries }, null, 0));
      renameSync(tmp, file);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * The bodies that still apply, given the session as it is NOW.
   *
   * Verification is per entry and independent: one stale body must not discard a
   * sibling whose span is untouched. The caller supplies `keyFor(start, end)`,
   * which hashes the span's current message bodies, so this store never has to
   * know how a key is computed.
   * @param sessionId - the session.
   * @param keyFor - a function returning the span key, or undefined.
   * @returns the accepted and rejected entry lists.
   */
  verify(sessionId, keyFor, identity = {}) {
    const accepted = [];
    const rejected = [];
    for (const entry of this.load(sessionId).values()) {
      // Per entry, and in this order: identity first (cheap, and a body from another
      // route must not be adopted even when its bytes happen to match), then the span
      // content. One rejected entry never discards its siblings.
      const routeMoved = identity.routeKey !== undefined && entry.routeKey !== undefined && entry.routeKey !== identity.routeKey;
      const stampMoved = identity.stamp !== undefined && entry.stamp !== undefined && entry.stamp !== identity.stamp;
      if (routeMoved || stampMoved) { rejected.push(entry); continue; }
      const key = keyFor(entry.start, entry.end);
      if (key === entry.key) accepted.push(entry);
      else rejected.push(entry);
    }
    return { accepted, rejected };
  }
}
