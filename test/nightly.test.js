/**
 * The nightly idle sweep's two decisions, both pure: when the next pass is, and
 * which sessions belong to it.
 *
 * Run with: node --test test/nightly.test.js
 */
import assert from "node:assert/strict";
import test from "node:test";
import { nightlyDelayMs, nightlyOptions, selectIdleSessions } from "../src/nightly.js";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** A local wall-clock instant, so the assertions never depend on the test TZ. */
function at(hour, minute = 0) {
  return new Date(2026, 0, 1, hour, minute, 0, 0).getTime();
}

test("the next pass is the coming midnight hour, in local time", () => {
  assert.equal(nightlyDelayMs(at(2), 3), HOUR, "02:00 waits one hour for 03:00");
  assert.equal(nightlyDelayMs(at(23), 3), 4 * HOUR, "23:00 waits until tomorrow 03:00");
  assert.equal(nightlyDelayMs(at(1, 30), 3), HOUR + 30 * 60_000, "minutes count");
});

test("a pass never returns a zero delay, so it can never fire twice in one minute", () => {
  assert.equal(nightlyDelayMs(at(3), 3), DAY, "exactly at the hour means the NEXT day");
});

test("only sessions inside the idle window are selected", () => {
  const now = at(3);
  const entries = [
    { id: "busy", file: "/a", mtimeMs: now - 10 * 60_000 },
    { id: "quiet", file: "/b", mtimeMs: now - 30 * HOUR },
    { id: "abandoned", file: "/c", mtimeMs: now - 40 * DAY }
  ];
  const picked = selectIdleSessions(entries, { now, minIdleMs: DAY, maxAgeMs: 7 * DAY, limit: 5 });
  assert.deepEqual(picked.map((entry) => entry.id), ["quiet"]);
});

test("the cap keeps the freshest quiet sessions, because those come back", () => {
  const now = at(3);
  const entries = [
    { id: "older", file: "/a", mtimeMs: now - 6 * DAY },
    { id: "newer", file: "/b", mtimeMs: now - 30 * HOUR },
    { id: "mid", file: "/c", mtimeMs: now - 3 * DAY }
  ];
  const picked = selectIdleSessions(entries, { now, minIdleMs: DAY, maxAgeMs: 7 * DAY, limit: 2 });
  assert.deepEqual(picked.map((entry) => entry.id), ["newer", "mid"]);
});

test("malformed entries are skipped instead of crashing the pass", () => {
  const now = at(3);
  const picked = selectIdleSessions(
    [null, { id: "no-time", file: "/x" }, { mtimeMs: now - 2 * DAY }, { id: "ok", file: "/y", mtimeMs: now - 2 * DAY }],
    { now, minIdleMs: DAY, maxAgeMs: 7 * DAY, limit: 5 }
  );
  assert.deepEqual(picked.map((entry) => entry.id), ["ok"]);
});

test("the window is derived from the same idle key the on-demand gate uses", () => {
  const now = at(3);
  const options = nightlyOptions({ idleCompactSeconds: 3600, nightlyMaxAgeDays: 3, nightlyMaxSessions: 2 }, now);
  assert.deepEqual(options, { now, minIdleMs: HOUR, maxAgeMs: 3 * DAY, limit: 2 }, "one knob, both halves");
});
