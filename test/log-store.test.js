// ── the structured log store ───────────────────────────────────────────────
// One JSONL file per scope: `plugin.jsonl` for the process, one file per session
// id for the session view. The store exists to answer "what did the engine do"
// after the fact, so its two hard properties are the ones tested first: a write
// NEVER throws into the engine, and a read NEVER returns more than the caller's
// bound. Redaction is a property of the store rather than of every call site, so a
// future caller cannot leak a prompt by forgetting to trim its own payload.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_LOG_ENTRIES,
  MAX_LOG_ENTRIES,
  appendLog,
  logRoot,
  pluginLogPath,
  readLogs,
  sessionLogPath
} from "../src/log-store.js";

/** A throwaway DSH_HOME. */
function tmpHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "dsh-lcm-logs-"));
}

test("an appended entry lands as one JSON line under DSH_HOME", () => {
  const home = tmpHome();
  const entry = appendLog({
    scope: "plugin",
    level: "info",
    event: "engine/start",
    message: "dsh-lcm loaded",
    details: { rev: "abc123", auto: true }
  }, { home });
  assert.notEqual(entry, null, "the write reports the record it wrote");
  const file = pluginLogPath(home);
  assert.equal(file, path.join(home, "lcm-logs", "plugin.jsonl"), "the plugin scope has one well-known file");
  assert.equal(fs.existsSync(file), true);
  const lines = fs.readFileSync(file, "utf8").trim().split("\n");
  assert.equal(lines.length, 1);
  const record = JSON.parse(lines[0]);
  assert.equal(record.event, "engine/start");
  assert.equal(record.level, "info");
  assert.equal(record.message, "dsh-lcm loaded");
  assert.equal(typeof record.id, "string");
  assert.ok(record.id.length > 0);
  assert.match(record.at, /^\d{4}-\d{2}-\d{2}T/u, "the timestamp is ISO, not an epoch integer");
  assert.deepEqual(record.details, { rev: "abc123", auto: true });
  assert.equal(record.scope, "plugin", "the scope is persisted, not inferred from the file");
  assert.equal(record.sessionId, undefined, "a plugin entry without a session carries no id");
});

test("session entries are filed per session id, and never mix", () => {
  const home = tmpHome();
  appendLog({ scope: "session", sessionId: "session-a", level: "info", event: "compaction/start", message: "sweep" }, { home });
  appendLog({ scope: "session", sessionId: "session-b", level: "info", event: "compaction/start", message: "sweep" }, { home });
  appendLog({ scope: "plugin", level: "info", event: "engine/start", message: "loaded" }, { home });
  assert.equal(fs.existsSync(sessionLogPath("session-a", home)), true);
  assert.equal(fs.existsSync(sessionLogPath("session-b", home)), true);
  const a = readLogs({ scope: "session", sessionId: "session-a", home });
  assert.equal(a.entries.length, 1, "one session's file holds only its own entries");
  assert.equal(a.entries[0].sessionId, "session-a");
  const plugin = readLogs({ scope: "plugin", home });
  assert.equal(plugin.entries.length, 1, "the plugin file is not polluted by session writes");
  assert.equal(plugin.entries[0].event, "engine/start");
});

test("a session id can never escape the log directory", () => {
  const home = tmpHome();
  const file = sessionLogPath("../../etc/passwd", home);
  assert.ok(file.startsWith(path.join(home, "lcm-logs", "sessions")), "the id is sanitized into the sessions directory, got " + file);
  assert.equal(file.includes(".."), false, "no traversal survives");
});

test("secrets and prose are dropped by the store, not by the caller", () => {
  const home = tmpHome();
  const long = "x".repeat(4000);
  appendLog({
    scope: "plugin",
    level: "warn",
    event: "route/error",
    message: long,
    details: {
      route: "/lcm-insight/logs",
      authorization: "Bearer sk-should-never-land",
      prompt: "the user's actual words",
      content: [{ type: "text", text: "a whole message body" }],
      apiKey: "nope",
      cookie: "session=1",
      body: "raw body",
      nested: { token: "nope", keep: "yes" }
    }
  }, { home });
  const line = fs.readFileSync(pluginLogPath(home), "utf8");
  for (const forbidden of ["sk-should-never-land", "the user's actual words", "a whole message body", "session=1", "raw body"]) {
    assert.equal(line.includes(forbidden), false, "must not persist " + forbidden);
  }
  const record = JSON.parse(line.trim());
  assert.ok(record.message.length <= 512, "a message is truncated, not rejected: got " + record.message.length);
  assert.equal(record.details.route, "/lcm-insight/logs", "metadata beside the secret survives");
  assert.deepEqual(record.details.nested, { keep: "yes" }, "a nested secret is dropped and its sibling kept");
});

test("reads are newest first, bounded, and paged by cursor", () => {
  const home = tmpHome();
  for (let index = 0; index < 5; index += 1) {
    appendLog({ scope: "plugin", level: "info", event: "e" + index, message: "m" + index }, { home });
  }
  const first = readLogs({ scope: "plugin", limit: 2, home });
  assert.deepEqual(first.entries.map((entry) => entry.event), ["e4", "e3"], "newest first");
  assert.notEqual(first.nextCursor, null, "more remains, so a cursor is offered");
  assert.equal(first.nextCursor, first.entries.at(-1).id, "the cursor is the oldest entry of this page");
  const second = readLogs({ scope: "plugin", limit: 2, before: first.nextCursor, home });
  assert.deepEqual(second.entries.map((entry) => entry.event), ["e2", "e1"], "the next page is strictly older");
  const third = readLogs({ scope: "plugin", limit: 2, before: second.nextCursor, home });
  assert.deepEqual(third.entries.map((entry) => entry.event), ["e0"]);
  assert.equal(third.nextCursor, null, "nothing older, so no cursor");
});

test("limit is bounded no matter what the caller asks for", () => {
  const home = tmpHome();
  for (let index = 0; index < 8; index += 1) {
    appendLog({ scope: "plugin", level: "info", event: "e" + index, message: "m" }, { home });
  }
  assert.equal(readLogs({ scope: "plugin", limit: 9999, home }).entries.length, 8, "a bound above the file size still returns the file");
  assert.equal(readLogs({ scope: "plugin", limit: 0, home }).entries.length, 1, "a zero limit is clamped up to one");
  assert.equal(readLogs({ scope: "plugin", limit: -3, home }).entries.length, 1);
  assert.equal(readLogs({ scope: "plugin", limit: Number.NaN, home }).entries.length, Math.min(DEFAULT_LOG_ENTRIES, 8), "a non-number falls back to the default, which is larger than this file");
  assert.ok(MAX_LOG_ENTRIES >= DEFAULT_LOG_ENTRIES, "the ceiling is at least the default");
  assert.equal(readLogs({ scope: "plugin", limit: MAX_LOG_ENTRIES + 100, home }).entries.length <= MAX_LOG_ENTRIES, true);
});

test("a file over the size budget rotates, and the read window spans the rotation", () => {
  const home = tmpHome();
  const big = "y".repeat(400);
  for (let index = 0; index < 20; index += 1) {
    appendLog({ scope: "plugin", level: "info", event: "e" + index, message: big }, { home, maxBytes: 2048 });
  }
  const file = pluginLogPath(home);
  assert.equal(fs.existsSync(file + ".1"), true, "the previous generation is kept beside the live file");
  assert.ok(fs.statSync(file).size <= 2048, "the live file stays under the budget, got " + fs.statSync(file).size);
  const read = readLogs({ scope: "plugin", limit: 50, home });
  assert.ok(read.entries.length > 0, "a rotated file is still readable through the store");
  const events = new Set(read.entries.map((entry) => entry.event));
  assert.ok(events.size > 1, "the window is not just the post-rotation tail");
});

test("a write that cannot land returns null instead of throwing", () => {
  const home = tmpHome();
  const blocked = path.join(home, "not-a-dir");
  fs.writeFileSync(blocked, "file");
  // DSH_HOME points INSIDE a regular file: mkdir fails, and the engine must not care.
  const entry = appendLog({ scope: "plugin", level: "info", event: "engine/start", message: "x" }, { home: path.join(blocked, "under-a-file") });
  assert.equal(entry, null, "the failure is reported as a null record, never as a throw");
});

test("the store's root is derived from DSH_HOME at call time", () => {
  const home = tmpHome();
  assert.equal(logRoot(home), path.join(home, "lcm-logs"));
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  try {
    appendLog({ scope: "plugin", level: "info", event: "engine/start", message: "env" });
    assert.equal(fs.existsSync(path.join(home, "lcm-logs", "plugin.jsonl")), true, "the environment is read per call, not frozen at import");
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previous;
  }
});

test("a plugin entry may NAME a session without being filed as one", () => {
  // The panel's plugin feed shows a session column, so a route failure on a session
  // has to carry the id — while still belonging to the process file. Routing by
  // "does this record have a sessionId" would move the very event that describes the
  // session into that session's file, and the plugin feed would go blind.
  const home = tmpHome();
  appendLog({
    scope: "plugin",
    sessionId: "session-x",
    sessionTitle: "Refactor the sweep",
    level: "error",
    event: "route/error",
    message: "the log for session-x could not be read"
  }, { home });
  assert.equal(fs.existsSync(pluginLogPath(home)), true, "it landed in the plugin file");
  assert.equal(fs.existsSync(sessionLogPath("session-x", home)), false, "and NOT in the session file");
  const record = JSON.parse(fs.readFileSync(pluginLogPath(home), "utf8").trim());
  assert.equal(record.scope, "plugin");
  assert.equal(record.sessionId, "session-x", "the id survives so the column is not empty");
  assert.equal(record.sessionTitle, "Refactor the sweep");
});

test("a credential inside a MESSAGE is scrubbed, not only one inside details", () => {
  // A message is free text: a route failure quotes an error, and that error may have
  // been built from a URL or header carrying a credential. Key-based redaction cannot
  // see inside a string, so the store scrubs the string itself.
  const home = tmpHome();
  appendLog({
    scope: "plugin",
    level: "error",
    event: "route/error",
    message: "Authorization: Bearer sk-live-abcdef1234567890; api_key=abcd1234efgh; password=hunter2; cookie=session=1; pat=ghp_zzzzzzzzzzzz; x=xoxb-1234567890",
    details: { note: "token=plain-token-value" }
  }, { home });
  const line = fs.readFileSync(pluginLogPath(home), "utf8");
  for (const secret of ["sk-live-abcdef1234567890", "abcd1234efgh", "hunter2", "session=1", "ghp_zzzzzzzzzzzz", "xoxb-1234567890", "plain-token-value"]) {
    assert.equal(line.includes(secret), false, "must not persist " + secret);
  }
  const record = JSON.parse(line.trim());
  assert.match(record.message, /Bearer \[redacted\]/u, "the shape survives so the reader knows what was removed");
  assert.match(record.message, /api_key=\[redacted\]/u);
  assert.match(record.details.note, /\[redacted\]/u, "a string inside details is scrubbed by the same rule");
});

test("the scrubber does not eat the token COUNTS the log exists for", () => {
  const home = tmpHome();
  const message = "sweep stopped after 2 leaves: 400000 tokens, threshold 100000, target 25000";
  appendLog({ scope: "session", sessionId: "session-counts", level: "info", event: "compaction/partial", message }, { home });
  const record = JSON.parse(fs.readFileSync(sessionLogPath("session-counts", home), "utf8").trim());
  assert.equal(record.message, message, "\"tokens\" is not a credential: the word boundary matters");
});

test("session files are named by digest: no plaintext id, no collisions", () => {
  // Replacement-based sanitizing collided: "a/b" and "a_b" both became "a_b", so two
  // sessions shared one file. A digest is injective in practice and hex-only.
  const home = tmpHome();
  const one = sessionLogPath("session-a", home);
  const two = sessionLogPath("session-a_b", home);
  const three = sessionLogPath("session-a/b", home);
  assert.notEqual(one, two, "an underscore and a slash are different ids, not one name");
  assert.notEqual(two, three);
  assert.notEqual(one, three);
  assert.match(path.basename(one), /^[0-9a-f]{32}\.jsonl$/u, "hex only: no separators, no dots");
  assert.equal(one.includes("session-a"), false, "the id is not in the path");
  const traversal = sessionLogPath("../../etc/passwd", home);
  assert.equal(traversal.includes("passwd"), false);
  assert.ok(traversal.startsWith(path.join(home, "lcm-logs", "sessions")), "and still inside the log directory");
});

test("the suite runs on a throwaway DSH_HOME, never the host profile", () => {
  // The preload in test/setup-temp-home.mjs is what keeps a test run from writing into
  // the operator's ~/.dsh. Without it, constructing an engine or calling applyLive
  // leaves real entries behind — measured before this guard existed: dozens of
  // engine/start lines in the host profile's plugin.jsonl and test session ids in its
  // sessions directory.
  const root = process.env.DSH_LCM_TEST_HOME_ROOT;
  assert.equal(typeof root, "string", "npm test must load test/setup-temp-home.mjs");
  assert.ok(root.length > 0);
  const home = process.env.DSH_HOME ?? "";
  assert.ok(home.startsWith(root + "/") || home.startsWith(root + "\\"), "the effective home is under the run root, got " + home);
  assert.equal(home.includes(path.join(os.homedir(), ".dsh")), false, "and never the host profile");
});

test("every spelling of a credential key is dropped, not just the snake_case one", () => {
  // Measured gap: `access[_-]?token` matched `access_token` and `access-token` but not
  // `accessToken`, which is what a JS caller actually emits — so a value with no
  // `sk-` shape survived. The comparison is on a canonical form now, and the value here
  // is deliberately shapeless: only the KEY can save it.
  const home = tmpHome();
  const keys = [
    "accessToken", "access_token", "access-token",
    "refreshToken", "refresh_token", "refresh-token",
    "clientSecret", "client_secret", "client-secret",
    "apiKey", "api_key", "api-key", "X-Api-Key",
    "Authorization", "set-cookie", "sessionToken", "passwordHash", "secretKey",
    "PRIVATE_KEY", "promptText", "messageBody"
  ];
  const details = {};
  // Unique values, not indexed ones: "shapeless-value-1" is a prefix of "shapeless-value-10",
  // so an index-based probe reports a leak for a key that was actually dropped.
  for (const key of keys) details[key] = "shapeless-" + key;
  // Controls: metadata that must SURVIVE — these are the counts this log exists for.
  details.tokenCount = 12;
  details.leafSpanTokens = 8000;
  details.sessionId = "session-a";
  appendLog({ scope: "plugin", level: "info", event: "engine/start", message: "m", details }, { home });
  const line = fs.readFileSync(pluginLogPath(home), "utf8");
  for (const key of keys) {
    assert.equal(line.includes("shapeless-" + key), false, "must not persist the value of " + key);
  }
  const record = JSON.parse(line.trim());
  assert.equal(record.details.tokenCount, 12, "a COUNT is not a credential");
  assert.equal(record.details.leafSpanTokens, 8000);
  assert.equal(record.details.sessionId, "session-a");
});

test("a rotation that cannot happen closes the write instead of growing the file", () => {
  // The bound is the point of rotation. An unremovable previous generation leaves the
  // rename nowhere to go, and appending anyway is how a "bounded" store becomes an
  // unbounded one — measured: the old code caught the failure and appended regardless.
  const home = tmpHome();
  const file = pluginLogPath(home);
  for (let index = 0; index < 5; index += 1) {
    appendLog({ scope: "plugin", level: "info", event: "e" + index, message: "y".repeat(300) }, { home, maxBytes: 2048 });
  }
  // A DIRECTORY where the previous generation should be: `unlink` cannot remove it and
  // `rename` cannot replace it, on any platform — this is a real, uninjected failure.
  // (The earlier appends already rotated once, so the slot holds a FILE.)
  fs.rmSync(file + ".1", { force: true });
  fs.mkdirSync(file + ".1");
  const sizeBefore = fs.statSync(file).size;
  // A budget the next line cannot fit in forces the rotation this test is about:
  // with the old 2 048 the live file was still under it, so nothing rotated at all.
  const written = appendLog({ scope: "plugin", level: "info", event: "blocked", message: "z".repeat(300) }, { home, maxBytes: 300 });
  assert.equal(written, null, "the write reports itself as not written");
  assert.equal(fs.statSync(file).size, sizeBefore, "and the file did not grow by a single byte");
  assert.equal(fs.readFileSync(file, "utf8").includes("blocked"), false);
});

test("stat, unlink and rename failures are all terminal for this write", () => {
  // Injected so each branch is reachable without depending on platform errno quirks.
  const home = tmpHome();
  const boom = (code) => () => { throw Object.assign(new Error(code), { code }); };
  const big = { stat: () => ({ size: 10_000 }), unlink: () => {}, rename: () => {} };

  assert.equal(appendLog({ scope: "plugin", level: "info", event: "x", message: "m" }, { home, maxBytes: 10, io: { ...big, stat: boom("EACCES") } }), null, "an unreadable size cannot be bounded");
  assert.equal(appendLog({ scope: "plugin", level: "info", event: "x", message: "m" }, { home, maxBytes: 10, io: { ...big, unlink: boom("EACCES") } }), null, "an unremovable generation");
  assert.equal(appendLog({ scope: "plugin", level: "info", event: "x", message: "m" }, { home, maxBytes: 10, io: { ...big, rename: boom("EXDEV") } }), null, "a rename that cannot happen");
  assert.equal(fs.existsSync(pluginLogPath(home)), false, "none of the three wrote anything");

  // ENOENT is the benign case: no file yet, or no previous generation to remove.
  const fresh = tmpHome();
  assert.notEqual(appendLog({ scope: "plugin", level: "info", event: "first", message: "m" }, { home: fresh, maxBytes: 10, io: { stat: boom("ENOENT"), unlink: () => {}, rename: () => {} } }), null, "the first write proceeds");
  assert.notEqual(appendLog({ scope: "plugin", level: "info", event: "second", message: "m" }, { home: fresh, maxBytes: 10, io: { stat: () => ({ size: 10_000 }), unlink: boom("ENOENT"), rename: () => {} } }), null, "a missing previous generation is normal");
});

test("a cursor older than the retained window is STALE, never the newest page", () => {
  // Measured defect: the unknown cursor fell back to "no cursor", i.e. the newest page.
  // A "load older" control then re-fetches the same page forever — the reader cannot
  // tell "nothing older" from "your cursor is gone".
  const home = tmpHome();
  for (let index = 0; index < 3; index += 1) {
    appendLog({ scope: "plugin", level: "info", event: "e" + index, message: "m" }, { home });
  }
  const page = readLogs({ scope: "plugin", limit: 2, home });
  const stale = readLogs({ scope: "plugin", limit: 2, before: "rotated-away-cursor", home });
  assert.deepEqual(stale.entries, [], "an unknown cursor answers with nothing");
  assert.equal(stale.nextCursor, null, "and with no cursor, so nothing can loop");
  assert.equal(stale.stale, true, "and it says WHY it is empty");
  assert.equal(stale.scope, "plugin");
  // A live cursor still pages normally, and carries no stale flag.
  const next = readLogs({ scope: "plugin", limit: 2, before: page.nextCursor, home });
  assert.equal(next.entries.length, 1);
  assert.equal(next.stale, undefined, "a normal page is not marked stale");
});

test("an empty limit string is the default, not a one-entry page", () => {
  // `Number("")` is 0, and clamping 0 up to 1 produced a page that looked truncated.
  const home = tmpHome();
  for (let index = 0; index < 5; index += 1) {
    appendLog({ scope: "plugin", level: "info", event: "e" + index, message: "m" }, { home });
  }
  for (const value of ["", "   ", null, undefined]) {
    assert.equal(readLogs({ scope: "plugin", limit: value, home }).entries.length, 5, "limit=" + JSON.stringify(value) + " must use the default");
  }
});

test("a short read never decodes uninitialized memory", () => {
  // `allocUnsafe` + a `readSync` that returns fewer bytes than requested is exactly how
  // process memory (possibly another session's text) leaks into a log page. The source
  // contract is what a test can pin here: the buffer is sliced by bytes read.
  const source = fs.readFileSync(fileURLToPath(new URL("../src/log-store.js", import.meta.url)), "utf8");
  assert.match(source, /read = readSync\(fd, buffer, 0, length, start\)/u, "readSync result is kept");
  assert.match(source, /buffer\.subarray\(0, read\)\.toString\("utf8"\)/u, "and the buffer is sliced by it");
  assert.doesNotMatch(source, /buffer\.toString\("utf8"\)/u, "never the whole allocation");
});
