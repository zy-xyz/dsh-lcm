// ── the logs front end: scope switch, paged feed, honest empty/error states ──
// The panel's fourth tab reads the host log through ONE endpoint:
//   GET /lcm-insight/logs?scope=plugin|session&id=<id>&limit=100&before=<cursor>
//   → { scope, sessionId, entries: [{ id, at, level, event, message,
//        sessionId?, sessionTitle?, details? }], nextCursor }
// Everything below is pinned against that contract: the URL builder, the merge rules
// that keep a 5 s poll from dropping or duplicating rows, and the rendered states.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const CLIENT = fs.readFileSync(path.join(ROOT, "client.js"), "utf8");

/** createElement that exposes children as a prop too (Card-style components read it). */
function element(type, props, ...children) {
  const flat = [];
  for (const child of children) {
    if (Array.isArray(child)) flat.push(...child.flat(9));
    else flat.push(child);
  }
  const merged = { ...(props ?? {}) };
  if (flat.length > 0) merged.children = flat.length === 1 ? flat[0] : flat;
  return { type, props: merged, children: flat };
}

const React = { createElement: element, Fragment: "Fragment" };

function walk(el, visit) {
  if (el === null || el === undefined || typeof el !== "object") return;
  visit(el);
  for (const child of el.children ?? []) walk(child, visit);
}

function all(root, pred) {
  const out = [];
  walk(root, (el) => { if (pred(el)) out.push(el); });
  return out;
}

function classes(root, name) {
  return all(root, (el) => typeof el.props?.className === "string"
    && el.props.className.split(/\s+/u).includes(name));
}

/** Expand function components so the tree is plain host elements. */
function expand(el) {
  if (el === null || el === undefined || typeof el !== "object") return el;
  const rendered = typeof el.type === "function" ? el.type(el.props) : el;
  if (rendered === null || rendered === undefined) return rendered;
  const { children: read, ...props } = rendered.props ?? {};
  return { type: rendered.type, props, children: (rendered.children ?? []).map(expand) };
}

/** Text content of a rendered tree, in document order. */
function textOf(root) {
  const parts = [];
  walk(root, (el) => {
    for (const child of el.children ?? []) if (typeof child === "string") parts.push(child);
  });
  return parts.join(" ");
}

/** The logs module, verbatim: constants, pure helpers, row, feed, view. */
function loadLogs() {
  const start = CLIENT.indexOf("    // ── logs view ──");
  const end = CLIENT.indexOf("    function PanelBody(");
  assert.notEqual(start, -1, "the logs module must exist");
  assert.notEqual(end, -1, "and end at PanelBody");
  const source = CLIENT.slice(start, end);
  return new Function("h", "React", "useState", "useEffect", "useCallback", "useRef", "REFRESH_MS",
    source + "\nreturn { LOGS_ROUTE, LOG_PAGE_LIMIT, LOG_ROW_CAP, logsUrl, logTime, logIso, logLevelTone, logsKey, logPageKey, logFeedState, logMoreState, switchLogScope, mergeLogPage, appendLogPage, shortSessionId, sessionLabel, LogRow, LogsFeed, LogsView };");
}

const logs = loadLogs()(element, React, () => [null, () => {}], () => {}, (fn) => fn, () => ({}), 5000);
const { LOG_PAGE_LIMIT, LOG_ROW_CAP, logsUrl, logTime, logIso, logLevelTone, logsKey, logFeedState, logMoreState, switchLogScope, mergeLogPage, appendLogPage, shortSessionId, sessionLabel, LogRow, LogsFeed } = logs;

/** The same instant expressed in THIS machine's zone, computed independently. */
function localStamp(iso) {
  const at = new Date(iso);
  const pad = (value) => String(value).padStart(2, "0");
  return pad(at.getMonth() + 1) + "-" + pad(at.getDate())
    + " " + pad(at.getHours()) + ":" + pad(at.getMinutes()) + ":" + pad(at.getSeconds());
}
const t = (key) => key;

// ── the URL is the contract ────────────────────────────────────────────────

test("logsUrl builds the documented request for both scopes", () => {
  assert.equal(logsUrl("plugin", null, null), "/lcm-insight/logs?scope=plugin&limit=100");
  assert.equal(logsUrl("session", "session-abc", null),
    "/lcm-insight/logs?scope=session&id=session-abc&limit=100");
  // A cursor is only sent when the reader asked for an older page.
  assert.equal(logsUrl("plugin", null, "cur-1"),
    "/lcm-insight/logs?scope=plugin&limit=100&before=cur-1");
  // A missing session id must not travel as the string "null".
  assert.equal(logsUrl("session", null, null), "/lcm-insight/logs?scope=session&limit=100");
  // Ids are opaque: encode whatever the host hands over.
  assert.equal(logsUrl("session", "a b/c", null),
    "/lcm-insight/logs?scope=session&id=a%20b%2Fc&limit=100");
  assert.equal(LOG_PAGE_LIMIT, 100);
});

// ── the merge rules: a poll never drops, duplicates or rewinds ─────────────

const row = (id, at) => ({ id, at, level: "info", event: "e." + id, message: "m " + id });

test("a poll replaces the head and keeps the older pages already loaded", () => {
  const first = mergeLogPage({ entries: [], nextCursor: null, deep: false },
    { entries: [row("3"), row("2")], nextCursor: "c-2" });
  assert.deepEqual(first.entries.map((e) => e.id), ["3", "2"]);
  assert.equal(first.nextCursor, "c-2");
  assert.equal(first.deep, false);

  // The reader loads one older page: the boundary moves and stays put.
  const older = appendLogPage(first, { entries: [row("1")], nextCursor: "c-1" });
  assert.deepEqual(older.entries.map((e) => e.id), ["3", "2", "1"]);
  assert.equal(older.nextCursor, "c-1");
  assert.equal(older.deep, true);

  // A poll arrives with one NEW row at the top: it is prepended, the loaded page is
  // kept, nothing is duplicated, and the cursor does NOT jump back to the fresh one.
  const polled = mergeLogPage(older, { entries: [row("4"), row("3")], nextCursor: "c-3" });
  assert.deepEqual(polled.entries.map((e) => e.id), ["4", "3", "2", "1"]);
  assert.equal(polled.nextCursor, "c-1", "the reader's boundary survives the poll");
  assert.equal(polled.deep, true);
});

test("the feed is capped and a malformed page never destroys what is shown", () => {
  const many = Array.from({ length: LOG_ROW_CAP + 25 }, (_, i) => row("r" + i));
  const capped = mergeLogPage({ entries: [], nextCursor: null, deep: false },
    { entries: many, nextCursor: "c" }, LOG_ROW_CAP);
  assert.equal(capped.entries.length, LOG_ROW_CAP, "the DOM never holds more than the cap");

  const shown = mergeLogPage({ entries: [row("9")], nextCursor: "c9", deep: true }, { nope: true });
  assert.deepEqual(shown.entries.map((e) => e.id), ["9"], "a shape-less response leaves the rows alone");
  assert.equal(shown.nextCursor, "c9");
});

// ── a scope switch is a different log, so nothing survives it ──────────────

test("switching the scope drops the other log's rows and cursor entirely", () => {
  // The failure this pins: keeping the rows or the cursor across a switch shows one
  // log under the other's label and pages the wrong file with a foreign cursor.
  const loaded = {
    scope: "plugin",
    feed: { entries: [row("2"), row("1")], nextCursor: "c-1", deep: true, capped: false, error: null, loading: false },
    more: { loading: false, error: null }
  };
  const moved = switchLogScope(loaded, "session", "session-9");
  assert.equal(moved.scope, "session");
  assert.deepEqual(moved.feed.entries, [], "no row from the previous scope survives");
  assert.equal(moved.feed.nextCursor, null, "nor its cursor: the session log has its own");
  assert.equal(moved.feed.deep, false, "the reader has not paged the new log yet");
  assert.equal(moved.feed.capped, false);
  assert.equal(moved.feed.loading, true, "and the new scope starts by loading");
  assert.deepEqual(moved.more, { key: "session:session-9", loading: false, error: null },
    "the pager state resets too, onto the same key");

  // Refusals: same scope, an unknown scope, and the session scope without an id.
  assert.equal(switchLogScope(loaded, "plugin", "session-9"), null, "no-op on the current scope");
  assert.equal(switchLogScope(loaded, "everything", "session-9"), null, "an unknown scope is refused");
  assert.equal(switchLogScope(loaded, "session", null), null, "session scope needs the open session");
  // A fresh feed is always the same shape, so the view can never forget a field.
  assert.deepEqual(logFeedState(), {
    key: null, entries: [], nextCursor: null, deep: false, capped: false, stale: false, error: null, loading: true
  });
});

// ── the row cap keeps the newest head and stops paging ─────────────────────

test("over the cap the newest head survives, and paging stops instead of skipping rows", () => {
  // Poll path: a fresh head of 100 over 480 kept rows. The cap must drop the OLDEST
  // tail, never the rows that just arrived.
  const kept = Array.from({ length: 480 }, (_, i) => row("old" + i));
  const head = Array.from({ length: 100 }, (_, i) => row("new" + i));
  const merged = mergeLogPage(
    { entries: kept, nextCursor: "c-old", deep: true, capped: false },
    { entries: head, nextCursor: "c-new" },
    LOG_ROW_CAP
  );
  assert.equal(merged.entries.length, LOG_ROW_CAP, "the DOM stays bounded");
  assert.equal(merged.entries[0].id, "new0", "the newest row is still first");
  assert.equal(merged.entries[99].id, "new99", "the whole fresh head is kept");
  assert.equal(merged.entries[merged.entries.length - 1].id, "old399", "only the oldest tail falls off");
  assert.equal(merged.nextCursor, "c-old", "and the reader's boundary is untouched");

  // Append path when the cap is already reached: nothing fits, so the feed ENDS. An
  // advanced cursor here would skip a page that was never rendered.
  const full = {
    entries: Array.from({ length: LOG_ROW_CAP }, (_, i) => row("r" + i)),
    nextCursor: "c-mid", deep: true, capped: false, error: null, loading: false
  };
  const appended = appendLogPage(full, { entries: [row("older1"), row("older2")], nextCursor: "c-older" }, LOG_ROW_CAP);
  assert.equal(appended.entries.length, LOG_ROW_CAP);
  assert.equal(appended.entries[0].id, "r0", "the head is still the newest row");
  assert.equal(appended.nextCursor, null, "a page that fits nowhere ends the feed");
  assert.equal(appended.capped, true, "and the cap is reported");

  // A page that fits exactly fills the DOM and also ends there.
  const nearly = {
    entries: Array.from({ length: LOG_ROW_CAP - 2 }, (_, i) => row("n" + i)),
    nextCursor: "c-x", deep: true, capped: false, error: null, loading: false
  };
  const exact = appendLogPage(nearly, { entries: [row("a"), row("b")], nextCursor: "c-y" }, LOG_ROW_CAP);
  assert.equal(exact.entries.length, LOG_ROW_CAP);
  assert.equal(exact.nextCursor, null);
  assert.equal(exact.capped, true);

  // The feed says "cap", not "oldest entry", and offers no pager.
  const cappedFeed = expand(LogsFeed({
    t, scope: "plugin", sessionId: null, entries: [row("1")], nextCursor: null, capped: true,
    error: null, loading: false, more: { loading: false, error: null }, cap: LOG_ROW_CAP,
    onScope: () => {}, onMore: () => {}, onRetry: () => {}
  }));
  assert.match(textOf(cappedFeed), /logsCapped/u, "the cap is stated");
  assert.doesNotMatch(textOf(cappedFeed), /logsEnd/u, "and never dressed up as the oldest entry");
});

// ── rotation: "the rows are gone" is not "this is the oldest entry" ─────────

test("a stale older page stops paging and reports rotation, keeping the rows shown", () => {
  // The endpoint's rotation answer: { stale: true, entries: [], nextCursor: null }.
  let state = logFeedState(logsKey("plugin", null));
  state = mergeLogPage(state, { scope: "plugin", sessionId: null, entries: [row("p1")], nextCursor: "cp1" });
  const paged = appendLogPage(state, { scope: "plugin", sessionId: null, entries: [row("p0")], nextCursor: "cp0" });
  assert.deepEqual(paged.entries.map((e) => e.id), ["p1", "p0"]);

  const rotated = appendLogPage(paged, {
    scope: "plugin", sessionId: null, entries: [], nextCursor: null, stale: true
  });
  assert.deepEqual(rotated.entries.map((e) => e.id), ["p1", "p0"], "the rows on screen are kept");
  assert.equal(rotated.nextCursor, null, "and paging stops at the lost cursor");
  assert.equal(rotated.stale, true, "the reason is recorded");
  assert.equal(rotated.capped, false, "rotation is not the row cap");

  // A stale answer to the HEAD never wipes what is shown either.
  const headStale = mergeLogPage(paged, { scope: "plugin", sessionId: null, entries: [], nextCursor: null, stale: true });
  assert.deepEqual(headStale.entries.map((e) => e.id), ["p1", "p0"]);
  assert.equal(headStale.stale, true);

  // A good head answer is the way OUT: the note's own advice, taken.
  const recovered = mergeLogPage(rotated, {
    scope: "plugin", sessionId: null, entries: [row("p2")], nextCursor: "cp2"
  });
  assert.equal(recovered.stale, false, "refreshing clears the rotation notice");
  assert.equal(recovered.nextCursor, "cp2", "and paging works again from the fresh head");
  assert.equal(recovered.deep, false, "the reader starts over from the newest page");
  assert.deepEqual(recovered.entries.map((e) => e.id), ["p2", "p1", "p0"], "the rows already read are kept");

  // A fresh feed (a scope switch, a session swap) is not stale any more.
  assert.equal(logFeedState(logsKey("plugin", null)).stale, false);
  const moved = switchLogScope(
    { scope: "plugin", feed: rotated, more: logMoreState("plugin:") }, "session", "session-9"
  );
  assert.equal(moved.feed.stale, false, "the next log starts unmarked");

  // The field is OPTIONAL: a normal page carries undefined, and neither that nor a
  // false/truthy-looking value may turn into a rotation notice.
  for (const flag of [undefined, null, false, "true", 1]) {
    const normal = appendLogPage(paged, {
      scope: "plugin", sessionId: null, entries: [row("p" + String(flag))], nextCursor: "cp-" + String(flag), stale: flag
    });
    assert.equal(normal.stale, false, "only the literal boolean true means rotation: " + String(flag));
  }

  // A contradictory answer (stale WITH rows) keeps the rows: a flag is not a licence to
  // drop data, even though the contract says this page is empty.
  const contradictory = appendLogPage(paged, {
    scope: "plugin", sessionId: null, entries: [row("p0b")], nextCursor: null, stale: true
  });
  assert.deepEqual(contradictory.entries.map((e) => e.id), ["p1", "p0", "p0b"], "the rows it carried are kept");
  assert.equal(contradictory.nextCursor, null, "but paging still stops");
  assert.equal(contradictory.stale, true);

  // A stale answer for ANOTHER log is still ignored: the key check runs first.
  const foreign = mergeLogPage(
    { ...logFeedState("session:session-9"), entries: [row("b1")] },
    { scope: "plugin", sessionId: null, entries: [], nextCursor: null, stale: true }
  );
  assert.equal(foreign.stale, false, "a foreign rotation signal does not mark this log");
  assert.deepEqual(foreign.entries.map((e) => e.id), ["b1"]);
});

test("the optional stale field is only acted on when it is the boolean true", () => {
  // The audit's own warning: a normal page carries undefined, so a truthiness test
  // would light the rotation notice on every ordinary poll.
  const base = logFeedState(logsKey("plugin", null));
  for (const flag of [undefined, null, false, "true", 1]) {
    const state = mergeLogPage(
      { ...base, entries: [row("x")], nextCursor: "cx" },
      { scope: "plugin", sessionId: null, entries: [row("y")], nextCursor: "cy", stale: flag }
    );
    assert.equal(state.stale, false, "not rotation: " + String(flag));
    assert.equal(state.nextCursor, "cy", "the ordinary cursor still moves");
  }
  const rotated = mergeLogPage(
    { ...base, entries: [row("x")], nextCursor: "cx" },
    { scope: "plugin", sessionId: null, entries: [], nextCursor: null, stale: true }
  );
  assert.equal(rotated.stale, true);
  assert.deepEqual(rotated.entries.map((e) => e.id), ["x"], "the rows on screen survive a rotation answer");
});

test("the feed says ROTATED, offers a refresh, and never claims the oldest entry", () => {
  const feed = (props) => expand(LogsFeed({
    t, scope: "plugin", sessionId: null, entries: [row("1")], nextCursor: null, capped: false, stale: false,
    error: null, loading: false, more: { loading: false, error: null }, cap: LOG_ROW_CAP,
    onScope: () => {}, onMore: () => {}, onRetry: () => {}, ...props
  }));
  const rotated = feed({ stale: true });
  const text = textOf(rotated);
  assert.match(text, /logsStale/u, "the rotation message is shown");
  assert.doesNotMatch(text, /logsEnd/u, "and NOT the end-of-log wording");
  assert.doesNotMatch(text, /logsCapped/u, "nor the row-cap wording");
  assert.equal(all(rotated, (el) => el.type === "button" && /logsMore|logsLoadingMore/u.test(textOf(el))).length, 0,
    "no pager: there is nowhere older to go");
  const refresh = all(rotated, (el) => el.type === "button" && /refresh/u.test(textOf(el)));
  assert.equal(refresh.length, 1, "rotation is the dead end with a way out");

  // The three dead ends stay distinguishable.
  assert.match(textOf(feed({})), /logsEnd/u);
  assert.match(textOf(feed({ capped: true })), /logsCapped/u);
});

// ── keyed isolation: a late answer never crosses into another log ──────────

test("a late answer for the log the reader left never reaches the new feed", () => {
  // The reader is on the profile log with one page loaded.
  let state = logFeedState(logsKey("plugin", null));
  state = mergeLogPage(state, { scope: "plugin", sessionId: null, entries: [row("p1")], nextCursor: "cp1" });
  assert.deepEqual(state.entries.map((e) => e.id), ["p1"]);

  // They switch to a session: the feed is reset onto the new key.
  const moved = switchLogScope({ scope: "plugin", feed: state, more: logMoreState("plugin:") }, "session", "session-B");
  assert.equal(moved.feed.key, "session:session-B");
  assert.deepEqual(moved.feed.entries, []);

  // The profile poll answers AFTER the switch — the classic race.
  const lateHead = mergeLogPage(moved.feed, { scope: "plugin", sessionId: null, entries: [row("p9")], nextCursor: "cp9" });
  assert.deepEqual(lateHead.entries, [], "no profile row lands in the session feed");
  assert.equal(lateHead.nextCursor, null, "and its cursor does not travel either");
  assert.equal(lateHead.key, "session:session-B", "the feed still belongs to the session log");

  // Same for an "older page" that was in flight when the switch happened.
  const lateMore = appendLogPage(moved.feed, { scope: "plugin", sessionId: null, entries: [row("p8")], nextCursor: "cp8" });
  assert.deepEqual(lateMore.entries, [], "a stale page is not appended");
  assert.equal(lateMore.nextCursor, null);

  // The session's own answer still lands.
  const own = mergeLogPage(moved.feed, { scope: "session", sessionId: "session-B", entries: [row("b1")], nextCursor: "cb1" });
  assert.deepEqual(own.entries.map((e) => e.id), ["b1"]);
  assert.equal(own.nextCursor, "cb1");
});

test("swapping the active session drops the previous session's rows", () => {
  // A is showing one row; the host then moves the panel to B while the tab is open.
  let a = logFeedState(logsKey("session", "session-A"));
  a = mergeLogPage(a, { scope: "session", sessionId: "session-A", entries: [row("a1")], nextCursor: "ca1" });
  assert.deepEqual(a.entries.map((e) => e.id), ["a1"]);

  const b = logFeedState(logsKey("session", "session-B"));
  assert.deepEqual(b.entries, [], "the new session starts empty");

  // A's slow answer must not be merged into B.
  const lateA = mergeLogPage(b, { scope: "session", sessionId: "session-A", entries: [row("a2")], nextCursor: "ca2" });
  assert.deepEqual(lateA.entries, [], "A's rows never appear under B's name");
  assert.equal(lateA.nextCursor, null);
  assert.equal(lateA.key, "session:session-B");

  const ownB = mergeLogPage(b, { scope: "session", sessionId: "session-B", entries: [row("b9")], nextCursor: "cb9" });
  assert.deepEqual(ownB.entries.map((e) => e.id), ["b9"]);

  // A body with no envelope is still merged (an older host): the feed has no key to
  // contradict it, and dropping every answer would blank the tab.
  const keyless = mergeLogPage(logFeedState(), { entries: [row("k1")], nextCursor: "ck" });
  assert.deepEqual(keyless.entries.map((e) => e.id), ["k1"]);
});

test("the key names the log, and a scope switch moves it", () => {
  assert.equal(logsKey("plugin", null), "plugin:");
  assert.equal(logsKey("plugin", "session-A"), "plugin:", "the profile log is one log, whoever is open");
  assert.equal(logsKey("session", "session-A"), "session:session-A");
  assert.equal(logsKey("session", null), "session:", "an unnamed session is still its own key");
  const moved = switchLogScope(
    { scope: "plugin", feed: logFeedState("plugin:"), more: logMoreState("plugin:") },
    "session", "session-7"
  );
  assert.equal(moved.feed.key, "session:session-7");
  assert.equal(moved.more.key, "session:session-7", "the pager is tied to the same key");
});

// ── small formatters ───────────────────────────────────────────────────────

test("logTime prints the reader's LOCAL clock, and an em dash for garbage", () => {
  const iso = "2026-12-08T05:33:54.000Z";
  // The failure this pins: the endpoint stamps UTC, so printing toISOString() verbatim
  // is eight hours off in Asia/Shanghai — a row that reads 05:33 when the operator's
  // clock says 13:33. The expectation is built from local Date components, so it holds
  // in every zone; on a UTC box the two strings legitimately coincide.
  assert.equal(logTime(iso), localStamp(iso), "the face follows the local clock");
  assert.match(logTime(iso), /^\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/u, "MM-DD HH:MM:SS, zero padded");
  if (new Date().getTimezoneOffset() !== 0) {
    assert.notEqual(logTime(iso), "12-08 05:33:54", "and it is NOT the UTC wall clock");
  }
  // The instant is not lost: the row's title carries it back verbatim.
  assert.equal(logIso(iso), iso, "the source string is the instant");
  assert.equal(logIso(Date.parse(iso)), iso, "an epoch stamp renders as its ISO");
  assert.equal(logIso(null), undefined, "and nothing is invented for a missing stamp");
  assert.equal(logTime(null), "—");
  assert.equal(logTime("not-a-date"), "—");
});

test("logLevelTone maps the host's levels onto four tones, unknown stays unknown", () => {
  assert.equal(logLevelTone("ERROR"), "error");
  assert.equal(logLevelTone("warn"), "warn");
  assert.equal(logLevelTone("INFO"), "info");
  assert.equal(logLevelTone("trace"), "debug");
  assert.equal(logLevelTone(undefined), "unknown");
});

// ── one row ────────────────────────────────────────────────────────────────

test("a log row shows time, level, event and message, with details folded away", () => {
  const at = "2026-12-08T05:33:54.000Z";
  const plain = expand(LogRow({ entry: row("7", at), t, showSession: false }));
  const text = textOf(plain);
  const clock = all(plain, (el) => el.props?.className === "lcmi-log-time")[0];
  assert.equal(clock.children[0], localStamp(at), "the face is the local clock");
  assert.equal(clock.props.title, at, "and the title keeps the UTC instant for verification");
  assert.match(text, /info/u);
  assert.match(text, /e\.7/u);
  assert.match(text, /m 7/u);
  assert.equal(all(plain, (el) => el.type === "details").length, 0, "no details block when there are none");

  const withDetails = expand(LogRow({
    entry: { ...row("8"), details: { sessionId: "s1", tokens: 10 } }, t, showSession: true
  }));
  const details = all(withDetails, (el) => el.type === "details")[0];
  assert.ok(details !== undefined, "details are a native disclosure");
  assert.equal(all(details, (el) => el.type === "summary").length, 1, "with a summary, so it is keyboard operable");
  assert.match(textOf(details), /s1/u, "and the payload is printed, not swallowed");

  // Plugin-wide rows may name the session the entry came from; session scope need not.
  const badgeOf = (el) => all(el, (node) => node.props?.className === "lcmi-log-session")[0];
  const titled = { ...row("9"), sessionId: "session-1a2b3c4d5e6f7a8b", sessionTitle: "Fix the login retry" };
  const plugin = expand(LogRow({ entry: titled, t, showSession: true }));
  const badge = badgeOf(plugin);
  assert.equal(badge.children[0], "Fix the login retry", "a readable title wins");
  assert.match(badge.props.title, /session-1a2b3c4d5e6f7a8b/u, "the full id is one hover away");
  const sessionRow = expand(LogRow({ entry: titled, t, showSession: false }));
  assert.doesNotMatch(textOf(sessionRow), /Fix the login retry/u, "the session scope already implies it");
  assert.equal(badgeOf(sessionRow), undefined, "and carries no badge at all");

  // No title: a SHORT code, never the raw forty-character id in the body.
  const bare = { ...row("10"), sessionId: "session-1a2b3c4d5e6f7a8b" };
  const bareBadge = badgeOf(expand(LogRow({ entry: bare, t, showSession: true })));
  assert.equal(bareBadge.children[0], "session-1a2b3c4d", "prefix plus the first eight characters");
  assert.equal(bareBadge.props.title, "session-1a2b3c4d5e6f7a8b", "the full id stays on the title");
  assert.doesNotMatch(textOf(expand(LogRow({ entry: bare, t, showSession: true }))), /1a2b3c4d5e6f7a8b/u,
    "the body never prints the whole id");

  // An entry that names no session renders no badge, and nothing is invented for it.
  assert.equal(badgeOf(expand(LogRow({ entry: row("11"), t, showSession: true }))), undefined);
  assert.equal(sessionLabel({ id: "x" }), null);
});

test("shortSessionId keeps the prefix and the first eight payload characters", () => {
  assert.equal(shortSessionId("session-1a2b3c4d5e6f7a8b"), "session-1a2b3c4d");
  assert.equal(shortSessionId("session-abc"), "session-abc", "an id shorter than the window is kept whole");
  assert.equal(shortSessionId("abc123456789"), "abc12345", "no prefix still truncates");
  assert.equal(shortSessionId("session-"), "session-");
  assert.deepEqual(sessionLabel({ sessionId: "session-9" }), { text: "session-9", title: "session-9" });
  assert.deepEqual(sessionLabel({ sessionTitle: "Fix the retry" }), { text: "Fix the retry", title: "Fix the retry" });
  assert.deepEqual(sessionLabel({ sessionId: "session-9", sessionTitle: "Fix the retry" }),
    { text: "Fix the retry", title: "Fix the retry · session-9" });
  assert.equal(sessionLabel({ sessionId: "", sessionTitle: "" }), null, "empty strings name nothing");
});

// ── the feed's states ──────────────────────────────────────────────────────

test("the feed offers both scopes, disables session without an id, and pages", () => {
  const feed = (props) => expand(LogsFeed({
    t, scope: "plugin", sessionId: null, entries: [row("2"), row("1")], nextCursor: "c-1",
    error: null, loading: false, more: { loading: false, error: null }, cap: LOG_ROW_CAP,
    onScope: () => {}, onMore: () => {}, onRetry: () => {}, ...props
  }));
  const base = feed({});
  const segs = all(base, (el) => el.type === "button" && el.props["aria-pressed"] !== undefined);
  assert.equal(segs.length, 2, "two scope buttons");
  assert.equal(segs[0].props["aria-pressed"], "true", "the active scope is pressed");
  assert.equal(segs[0].props.disabled, undefined);
  assert.equal(segs[1].props.disabled, true, "session scope needs an open session");
  assert.equal(segs[1].props.title !== undefined, true, "and says why it is disabled");

  // With a session id the scope is available and switching is reported.
  let picked = null;
  const open = feed({ sessionId: "session-1", onScope: (next) => { picked = next; } });
  all(open, (el) => el.type === "button" && el.props["aria-pressed"] !== undefined)[1].props.onClick();
  assert.equal(picked, "session");

  // Rows render, and "load more" only exists while a cursor remains.
  assert.equal(classes(base, "lcmi-log").length, 2);
  const more = all(base, (el) => el.type === "button" && /logsMore|logsLoadingMore/u.test(textOf(el)));
  assert.equal(more.length, 1, "a pager button while older rows exist");
  const done = feed({ nextCursor: null });
  assert.equal(all(done, (el) => el.type === "button" && /logsMore|logsLoadingMore/u.test(textOf(el))).length, 0,
    "and none at the end of the log");
  assert.match(textOf(done), /logsEnd/u, "the end is stated instead of an empty button");
});

test("the feed states empty, loading and error honestly", () => {
  const base = {
    t, scope: "plugin", sessionId: null, entries: [], nextCursor: null,
    error: null, loading: false, more: { loading: false, error: null }, cap: LOG_ROW_CAP,
    onScope: () => {}, onMore: () => {}, onRetry: () => {}
  };
  const empty = expand(LogsFeed(base));
  assert.match(textOf(empty), /logsEmpty/u, "an empty scope says so");
  assert.equal(classes(empty, "lcmi-log").length, 0);

  const loading = expand(LogsFeed({ ...base, loading: true }));
  assert.match(textOf(loading), /loading/u, "the first read waits");

  const failed = expand(LogsFeed({ ...base, error: "HTTP 500" }));
  assert.match(textOf(failed), /HTTP 500/u, "the failure is shown verbatim");
  const alert = all(failed, (el) => el.props?.role === "alert")[0];
  assert.ok(alert !== undefined, "and announced");
  assert.equal(all(failed, (el) => el.type === "button" && /refresh/u.test(textOf(el))).length, 1,
    "with a retry, since the panel has no other way back");
});

// ── the tab wiring: a request only happens on the logs tab ─────────────────

test("the logs tab mounts the feed and nothing else requests the log", () => {
  const panel = CLIENT.slice(CLIENT.indexOf("    function PanelBody("), CLIENT.indexOf("    /**\n     * The Session the panel is describing."));
  // The tab exists and selects "logs".
  assert.match(panel, /setTab\('logs'\)/u, "the tab is wired");
  assert.match(panel, /'aria-selected': tab === 'logs' \? 'true' : 'false'/u, "and reports its state");
  assert.match(panel, /if \(tab === 'logs'\) return h\(LogsView, \{ key: sessionId \?\? 'no-session', t, sessionId \}\);/u,
    "the feed is mounted ONLY from the logs branch, keyed by the SESSION identity");
  // No other view touches the endpoint: one URL builder, used by one component.
  const builders = (CLIENT.match(/logsUrl\(/gu) ?? []).length;
  assert.equal(builders, 2, "one definition plus the LogsView call site, got " + builders);
  const view = CLIENT.slice(CLIENT.indexOf("    function LogsView("), CLIENT.indexOf("    function PanelBody("));
  assert.match(view, /switchLogScope\(\{ scope, feed, more \}, next, sessionId\)/u,
    "every scope switch goes through the one transition, which clears the feed");
  assert.match(view, /prev\.key === key \? prev : logFeedState\(key\)/u,
    "a key change also clears the feed as a safety net");
  // The React key is what removes the pre-paint window: on a session swap the component
  // is UNMOUNTED, so its state is rebuilt by the initializer below and no render can
  // carry the previous session's rows.
  assert.match(view, /useState\(\(\) => logFeedState\(key\)\)/u,
    "and the feed is initialized from its OWN key, so a remount starts empty");
  assert.match(view, /if \(keyRef\.current !== requested\) return;/u,
    "a stale older page is dropped by KEY, not by arrival order");
  assert.match(view, /moreController\.current\.abort\(\)/u,
    "and a pending older page is aborted when the log changes");
  assert.match(view, /setInterval\(load, REFRESH_MS\)/u, "the feed polls only while mounted");
  assert.match(view, /clearInterval\(timer\)/u, "and stops on unmount");
  assert.match(view, /controller\.abort\(\)/u, "abandoning the in-flight read");
  // The logs tab must not share the panel-wide retry: its own feed owns that button.
  assert.match(panel, /tab === 'logs' \? null : h\('button', \{\s*type: 'button',\s*className: 'lcmi-retry'/u,
    "the panel retry is hidden on the logs tab");
});

test("a session swap remounts the feed instead of patching it after paint", () => {
  // A passive effect runs AFTER the browser has painted, so a reset written there lets
  // one frame show the previous session's rows under the new session's name. The mount
  // key and the lazy initializer are what close that window: different session id →
  // different element → fresh state before the first paint.
  const panel = CLIENT.slice(CLIENT.indexOf("    function PanelBody("), CLIENT.indexOf("    /**\n     * The Session the panel is describing."));
  assert.match(panel, /key: sessionId \?\? 'no-session'/u,
    "the mount key follows the SESSION, and is stable when there is none");
  assert.doesNotMatch(panel, /key: scope/u, "the scope must NOT be part of the mount key: it is a click, not a remount");

  // A remount starts from the initializer, never from whatever the last instance held.
  const view = CLIENT.slice(CLIENT.indexOf("    function LogsView("), CLIENT.indexOf("    function PanelBody("));
  assert.match(view, /const key = logsKey\(scope, scope === 'session' \? sessionId : null\);/u);
  assert.match(view, /useState\(\(\) => logFeedState\(key\)\)/u);
  assert.match(view, /useState\(\(\) => logMoreState\(key\)\)/u, "the pager starts fresh too");

  // And the two state helpers agree with that initializer's shape.
  assert.deepEqual(logFeedState(logsKey("session", "session-B")), {
    key: "session:session-B", entries: [], nextCursor: null, deep: false, capped: false, stale: false,
    error: null, loading: true
  });
});

test("both dictionaries name the tab and its states", () => {
  for (const key of ["logs", "logsScope", "logsPlugin", "logsSession", "logsEmpty", "logsEnd",
    "logsMore", "logsLoadingMore", "logsDetails", "logsCount", "logsCapped", "logsNoSession", "logsStale"]) {
    const hits = (CLIENT.match(new RegExp("^        " + key + ":", "gmu")) ?? []).length;
    assert.equal(hits, 2, "key present in en and zh: " + key);
  }
});
