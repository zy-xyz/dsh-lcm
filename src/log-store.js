/**
 * The engine's structured log store: bounded JSONL, two scopes, never fatal.
 *
 * Why a store and not `console`: the panel answers "what did the engine do" from
 * files on the host, and a browser half cannot read stderr. `engineDebug` already
 * writes a human line when `debug` is on, but that sink is one flat file with no
 * scope, no level and no structure — fine for a developer tailing a terminal,
 * useless for a route that must page backwards through one session's history.
 *
 * Two scopes, because two questions are asked:
 *   - `plugin`  — the process: startup, a route that failed, a config key the
 *                 operator changed. One file, shared by every session.
 *   - `session` — one conversation: compaction started, finished, stopped short,
 *                 failed. One file per session id, so a session's history is
 *                 readable without scanning everything ever logged.
 *
 * Three hard rules, each pinned by a test:
 *   1. a write NEVER throws into the engine (a full disk must not fail a compaction);
 *   2. a read NEVER returns more than its bound, and pages by cursor;
 *   3. prompts, message bodies, credentials and headers are dropped HERE, by key, so
 *      a future call site cannot leak one by forgetting to trim its own payload.
 *
 * Storage lives under `<DSH_HOME>/lcm-logs`, resolved per call rather than at import
 * so a test (or an operator) can point DSH_HOME elsewhere without a restart.
 *
 * @module dsh-lcm/log-store
 */
import { createHash } from "node:crypto";
import { appendFileSync, closeSync, mkdirSync, openSync, readSync, renameSync, statSync, unlinkSync } from "node:fs";
import os from "node:os";
import path from "node:path";

/** The process-wide scope: startup, route failures, config changes. */
export const LOG_SCOPE_PLUGIN = "plugin";
/** The per-session scope: compaction lifecycle. */
export const LOG_SCOPE_SESSION = "session";

/** A read returns at most this many entries, whatever the caller asks for. */
export const MAX_LOG_ENTRIES = 500;
/** ...and this many when the caller asks for nothing usable. */
export const DEFAULT_LOG_ENTRIES = 100;

/**
 * Rotate a file once it passes this size.
 *
 * 2 MiB is roughly ten thousand lines of the metadata logged here — weeks of ordinary
 * use — and still small enough that reading a file on a poll costs a millisecond. The
 * reason to rotate at all is the READER: without a bound, a long-lived profile turns
 * every panel poll into a growing parse. One previous generation is kept, so the
 * rotation that buried the entry a diagnosis needs does not also delete it.
 */
export const LOG_MAX_BYTES = 2 * 1024 * 1024;

/** How much of a generation one read may pull into memory. */
const MAX_READ_BYTES = 4 * 1024 * 1024;

/** A message is truncated to this many characters. */
const MAX_MESSAGE_CHARS = 512;
/** A string inside `details` is truncated to this many characters. */
const MAX_DETAIL_CHARS = 200;
/** Keys kept per object inside `details`. */
const MAX_DETAIL_KEYS = 24;
/** Container depth kept inside `details`. */
const MAX_DETAIL_DEPTH = 3;

/**
 * Key NAMES whose VALUE is never persisted.
 *
 * This is the redaction boundary, and it is deliberately a KEY list rather than a
 * value pattern: "looks like a token" is unknowable, while "is called accessToken"
 * is not. Prose keys are here for the same reason — a message body is the user's,
 * not the log's.
 *
 * The comparison is done on a CANONICAL form (lower-cased, separators removed),
 * because the same credential is spelled `access_token`, `access-token`, `accessToken`
 * and `AccessToken` by different callers — a regex with `[-_]?` catches the first two
 * and misses the camelCase, which is exactly the shape most JS callers actually use.
 */
const SECRET_KEY_NAMES = new Set([
  "authorization", "cookie", "setcookie", "apikey", "token", "secret", "password",
  "passwd", "credential", "credentials", "prompt", "prompts", "content", "contents",
  "text", "body", "message", "messages", "privatekey", "sessionkey", "accesskey"
]);

/** A key ENDING in one of these is credential-bearing (`refreshToken`, `client_secret`). */
const SECRET_KEY_SUFFIXES = [
  "token", "secret", "password", "passwd", "credential", "credentials", "apikey",
  "cookie", "authorization", "prompt", "prompts",
  // Prose containers: `promptText`, `messageBody`, `summaryContent`. A key ending in one
  // of these holds the user's words whatever it is called, and the log has no use for them.
  "text", "body", "content", "contents", "message", "messages"
];

/** A key STARTING with one of these is credential-bearing (`passwordHash`). */
const SECRET_KEY_PREFIXES = ["password", "passwd", "secret", "prompt"];

/**
 * Is this key one whose value must not be written?
 * @param name - the property name from `details`.
 * @returns true when the value is dropped.
 */
function isSecretKey(name) {
  const canonical = String(name).toLowerCase().replace(/[-_\s.]/gu, "");
  if (canonical === "") return false;
  if (SECRET_KEY_NAMES.has(canonical)) return true;
  if (SECRET_KEY_PREFIXES.some((prefix) => canonical.startsWith(prefix))) return true;
  return SECRET_KEY_SUFFIXES.some((suffix) => canonical.endsWith(suffix));
}

/** A per-process sequence so two entries in the same millisecond still differ. */
let sequence = 0;

/**
 * The log directory for one DSH home.
 * @param home - `DSH_HOME`, or the default `~/.dsh`.
 * @returns the absolute directory the store writes under.
 */
export function logRoot(home = process.env.DSH_HOME ?? path.join(os.homedir(), ".dsh")) {
  return path.join(home, "lcm-logs");
}

/**
 * Where the process-wide entries live.
 * @param home - see `logRoot`.
 */
export function pluginLogPath(home) {
  return path.join(logRoot(home), "plugin.jsonl");
}

/**
 * Where one session's entries live.
 *
 * The FILE NAME is a digest of the id, not the id itself, and that is the fix for a
 * real collision: replacing unsafe characters mapped two distinct ids onto one file
 * ("a/b" and "a_b" both became "a_b"), so one session could read another's history.
 * A digest is injective in practice, keeps the path inside the directory by
 * construction (hex only: no separators, no dots), and keeps the id out of the file
 * system — a session id is user-visible data and has no business in a path that an
 * error message might quote.
 *
 * The RECORD still carries the real sessionId (see normalize): the file name is an
 * addressing detail, not the identity.
 * @param id - the session id.
 * @param home - see `logRoot`.
 */
export function sessionLogPath(id, home) {
  const digest = createHash("sha256").update(String(id ?? "unknown")).digest("hex").slice(0, 32);
  return path.join(logRoot(home), "sessions", digest + ".jsonl");
}

/**
 * Text-level credential shapes, scrubbed from EVERY string the store writes.
 *
 * Key-based redaction (`isSecretKey`) only works on structured details. A message is
 * free text — a route failure quotes an error, and that error may have been built
 * from a request whose URL or header carried a credential — so the same guarantee
 * has to hold for the string itself.
 *
 * The list is deliberately narrow: provider key prefixes, Bearer, and name=value for
 * the names that actually carry credentials. A broad "looks random" rule would eat
 * the token COUNTS this log exists to report ("400000 tokens, threshold 100000").
 * The word boundary matters: token matches, tokens does not.
 */
const CREDENTIAL_PATTERNS = [
  // name=value FIRST, and the optional scheme stays in the kept prefix: one pass turns
  // "Authorization: Bearer sk-..." into "Authorization: Bearer [redacted]" instead of
  // leaving a bare "Bearer" behind for the next rule to eat.
  [/((?:authorization|api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|token|secret|client[_-]?secret|password|passwd|set-cookie|cookie|credential)\b\s*[:=]\s*(?:Bearer\s+|Basic\s+)?)[^\s"',;]{1,}/giu, "$1[redacted]"],
  // Then the header shape anywhere else in prose or a URL.
  [/(\bBearer\s+)[A-Za-z0-9._~+/=-]{8,}/gu, "$1[redacted]"],
  [/\bsk-[A-Za-z0-9._-]{8,}/gu, "sk-[redacted]"],
  [/\b(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{8,}/gu, "gh_[redacted]"],
  [/\bxox[baprs]-[A-Za-z0-9-]{8,}/gu, "xox-[redacted]"]
];

/**
 * Scrub credential-shaped text from one string.
 * @param text - any string bound for the log.
 * @returns the scrubbed text.
 */
function redactText(text) {
  let out = text;
  for (const [pattern, replacement] of CREDENTIAL_PATTERNS) out = out.replace(pattern, replacement);
  return out;
}

/**
 * Drop secrets, truncate prose, and keep the shape JSON-safe.
 * @param value - anything a caller put in `details`.
 * @param depth - current container depth.
 * @returns the redacted value, or undefined when it must not be written at all.
 */
function sanitize(value, depth) {
  if (value === null || value === undefined) return undefined;
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    // Strings inside details are scrubbed by the same rule as a message: a stack line
    // copied into details[] is still free text.
    const clean = redactText(value);
    return clean.length > MAX_DETAIL_CHARS ? clean.slice(0, MAX_DETAIL_CHARS - 1) + "…" : clean;
  }
  if (typeof value !== "object") return undefined;
  if (depth >= MAX_DETAIL_DEPTH) return undefined;
  if (Array.isArray(value)) {
    const items = [];
    for (const item of value.slice(0, MAX_DETAIL_KEYS)) {
      const clean = sanitize(item, depth + 1);
      if (clean !== undefined) items.push(clean);
    }
    return items;
  }
  const out = {};
  let kept = 0;
  for (const [key, item] of Object.entries(value)) {
    if (isSecretKey(key)) continue;
    if (kept >= MAX_DETAIL_KEYS) break;
    const clean = sanitize(item, depth + 1);
    if (clean === undefined) continue;
    out[key] = clean;
    kept += 1;
  }
  return out;
}

/**
 * Build one durable record from a caller's entry.
 * @param entry - `{ scope, sessionId, sessionTitle, level, event, message, details }`.
 * @returns the record that will be written.
 */
function normalize(entry) {
  const at = Date.now();
  const level = entry.level === "error" || entry.level === "warn" ? entry.level : "info";
  // Scrubbed BEFORE truncation: a credential cut in half by the length cap is still a
  // credential-shaped fragment, and the scrubber is the only thing that knows that.
  const message = redactText(String(entry.message ?? ""));
  sequence = (sequence + 1) % 0xffffff;
  const record = {
    // Sortable by construction, and unique across a restart because the random suffix
    // is drawn per record: a cursor is compared by identity, never by order.
    id: at.toString(36) + "-" + sequence.toString(36) + "-" + Math.random().toString(36).slice(2, 6),
    at: new Date(at).toISOString(),
    level,
    event: String(entry.event ?? "unknown").slice(0, 120),
    message: message.length > MAX_MESSAGE_CHARS ? message.slice(0, MAX_MESSAGE_CHARS - 1) + "…" : message
  };
  // The scope is PERSISTED, not inferred later: a reader must be able to tell a plugin
  // entry that NAMES a session from a session entry, and the file it came from is not
  // visible in the record.
  record.scope = entry.scope === LOG_SCOPE_SESSION ? LOG_SCOPE_SESSION : LOG_SCOPE_PLUGIN;
  // Session fields are legal on BOTH scopes. A plugin-level failure ("this route blew up
  // while reading session X") belongs in the plugin file, but the panel's plugin feed
  // shows a session column, and dropping the id there is what renders it empty.
  if (typeof entry.sessionId === "string" && entry.sessionId.length > 0) {
    record.sessionId = entry.sessionId.slice(0, 120);
  } else if (record.scope === LOG_SCOPE_SESSION) {
    record.sessionId = "unknown";
  }
  if (typeof entry.sessionTitle === "string" && entry.sessionTitle.length > 0) {
    record.sessionTitle = redactText(entry.sessionTitle).slice(0, 120);
  }
  const details = sanitize(entry.details, 0);
  if (details !== undefined && typeof details === "object" && Object.keys(details).length > 0) record.details = details;
  return record;
}

/**
 * Move a full file aside so the incoming line still fits under the budget.
 *
 * The check is PROJECTED (current size + the line about to be written), not "is the
 * file already over": rotating only after a file passes the threshold leaves the live
 * file over budget for the rest of its life, which is exactly the growth the bound is
 * supposed to prevent.
 *
 * A rotation that cannot happen CLOSES THE WRITE instead of being papered over. The
 * old code appended anyway and said so in a comment — "the file simply keeps growing" —
 * which is not a degradation but the end of the bound: on a read-only volume or with an
 * unrenameable target, every later line would land in a file nothing can rotate back
 * under the limit. Losing a diagnostic line is the cheaper failure, and `appendLog`
 * reports it as `null` like any other unwritable path.
 *
 * `ENOENT` is the one benign error: it means "no live file yet" (or "no previous
 * generation to remove"), which is the normal first write.
 * @param file - the live file.
 * @param maxBytes - the rotation threshold.
 * @param incomingBytes - the line about to be appended.
 * @param io - `{ stat, unlink, rename }`; injectable so the failure paths are testable.
 * @returns true when the caller may append, false when the write must be skipped.
 */
function rotateIfNeeded(file, maxBytes, incomingBytes, io = {}) {
  const stat = io.stat ?? statSync;
  const unlink = io.unlink ?? unlinkSync;
  const rename = io.rename ?? renameSync;
  let size;
  try {
    size = stat(file).size;
  } catch (error) {
    // A missing file is the first write. Any other stat failure (EACCES, ELOOP, EIO)
    // means the size is unknowable, so the bound cannot be enforced at all: stop here
    // rather than grow a file nobody can rotate.
    return error?.code === "ENOENT";
  }
  if (size + incomingBytes <= maxBytes) return true;
  try {
    unlink(file + ".1");
  } catch (error) {
    // No previous generation is normal; an unremovable one is not (a directory in the
    // way, EACCES, EPERM) and leaves no room for the rename below.
    if (error?.code !== "ENOENT") return false;
  }
  try {
    rename(file, file + ".1");
  } catch {
    // The rotation is the only thing keeping this file bounded. If it cannot happen,
    // the next line must not be written.
    return false;
  }
  return true;
}

/**
 * Append one entry.
 *
 * Synchronous on purpose: an entry describing a compaction that is about to rewrite
 * the surface must be durable BEFORE the rewrite, or a crash leaves the log claiming
 * the opposite of what happened. The cost is one small write per lifecycle event, not
 * per model call.
 * @param entry - see `normalize`.
 * @param options - `{ home, maxBytes }`; both overridable for tests.
 * @returns the written record, or null when nothing could be written.
 */
export function appendLog(entry, options = {}) {
  try {
    const record = normalize(entry ?? {});
    const home = options.home ?? process.env.DSH_HOME ?? path.join(os.homedir(), ".dsh");
    // Routing is by SCOPE, never by "does this entry happen to carry a sessionId":
    // a plugin entry that names a session must still land in plugin.jsonl, or the
    // plugin feed would lose the very event that describes the session.
    const file = record.scope === LOG_SCOPE_SESSION ? sessionLogPath(record.sessionId, home) : pluginLogPath(home);
    const line = JSON.stringify(record) + "\n";
    mkdirSync(path.dirname(file), { recursive: true });
    if (!rotateIfNeeded(file, options.maxBytes ?? LOG_MAX_BYTES, Buffer.byteLength(line), options.io)) return null;
    appendFileSync(file, line, "utf8");
    return record;
  } catch {
    // A full disk, a read-only home, a path that is not a directory: none of these is
    // the engine's problem, and none of them may surface as a failed compaction.
    return null;
  }
}

/**
 * The tail of one file, decoded.
 * @param file - absolute path.
 * @returns the text, at most MAX_READ_BYTES of it; "" when unreadable.
 */
function readChunk(file) {
  try {
    const stat = statSync(file);
    if (!stat.isFile() || stat.size === 0) return "";
    const start = Math.max(0, stat.size - MAX_READ_BYTES);
    const length = stat.size - start;
    // `allocUnsafe` leaves the tail UNINITIALIZED, and `readSync` is allowed to return
    // fewer bytes than asked (the file can shrink between the stat above and this read).
    // Decoding the whole allocation would then turn uninitialized process memory — which
    // may hold another session's text — into log entries. Slice by what was actually read.
    const buffer = Buffer.allocUnsafe(length);
    const fd = openSync(file, "r");
    let read = 0;
    try {
      read = readSync(fd, buffer, 0, length, start);
    } finally {
      closeSync(fd);
    }
    return buffer.subarray(0, read).toString("utf8");
  } catch {
    return "";
  }
}

/**
 * Parse a chunk into records, oldest first, skipping anything unreadable.
 * @param text - the file tail.
 * @returns records that parsed and carry an id.
 */
function parseRecords(text) {
  if (text === "") return [];
  const out = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      const record = JSON.parse(trimmed);
      if (record !== null && typeof record === "object" && typeof record.id === "string") out.push(record);
    } catch {
      // A torn line from a rotation or a crash: the rest of the file is still good.
    }
  }
  return out;
}

/**
 * Read one scope, newest first, bounded, with a cursor.
 * @param options - `{ scope, sessionId, limit, before, home }`.
 * @returns `{ scope, sessionId, entries, nextCursor }`.
 */
export function readLogs(options = {}) {
  const scope = options.scope === LOG_SCOPE_SESSION ? LOG_SCOPE_SESSION : LOG_SCOPE_PLUGIN;
  const sessionId = scope === LOG_SCOPE_SESSION ? String(options.sessionId ?? "") : null;
  // `""` means "not specified", not zero: `Number("") === 0` would clamp to a single
  // entry, which reads as a broken page rather than as the default.
  const rawLimit = options.limit;
  const omitted = rawLimit === undefined || rawLimit === null || (typeof rawLimit === "string" && rawLimit.trim() === "");
  const requested = omitted ? Number.NaN : Number(rawLimit);
  const limit = Number.isFinite(requested)
    ? Math.min(MAX_LOG_ENTRIES, Math.max(1, Math.trunc(requested)))
    : DEFAULT_LOG_ENTRIES;
  if (scope === LOG_SCOPE_SESSION && sessionId === "") {
    return { scope, sessionId: null, entries: [], nextCursor: null };
  }
  const home = options.home ?? process.env.DSH_HOME ?? path.join(os.homedir(), ".dsh");
  const live = scope === LOG_SCOPE_SESSION ? sessionLogPath(sessionId, home) : pluginLogPath(home);
  // The PREVIOUS generation first: it is older, so the concatenation stays oldest-first
  // and a read window spans a rotation instead of starting at it.
  const all = [...parseRecords(readChunk(live + ".1")), ...parseRecords(readChunk(live))];
  let window = all;
  if (typeof options.before === "string" && options.before.length > 0) {
    const cut = all.findIndex((record) => record.id === options.before);
    if (cut < 0) {
      // The cursor is older than what rotation kept. Returning the NEWEST page here —
      // the old behaviour — made "load older" loop forever: the caller saw a fresh page,
      // kept the same cursor, and asked again. An empty page marked `stale` says "that
      // history is gone", which a reader can show instead of pretending.
      return { scope, sessionId, entries: [], nextCursor: null, stale: true };
    }
    window = all.slice(0, cut);
  }
  const page = window.slice(-limit).reverse();
  const hasMore = window.length > page.length;
  return {
    scope,
    sessionId,
    entries: page,
    nextCursor: hasMore && page.length > 0 ? page[page.length - 1].id : null
  };
}
