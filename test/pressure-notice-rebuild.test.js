// ── t61: the episode guard survives a durable rebuild ──────────────────────
// The notice state (armed/lastSent) lives in a per-engine Map and resets when the
// process restarts or the plugin reloads. The DURABLE record of a sent notice is the
// admitted user/message with source.form = 'pressure-notice'. Rebuilding the engine
// over V4 rows that already contain this approach's notice must NOT re-fire for the
// same approach: the wall-clock floor anchors on the PERSISTED send time, not on the
// fresh process's clock.
import assert from "node:assert/strict";
import test from "node:test";
import { shouldNotice, consume, newNoticeState, hydrateFromDurableRows } from "../src/pressure-notice.js";
import { createUserMessage } from "@deepseek-ai/dsh-llm";

const THRESHOLD = 1000;
const BAND = 0.1;                 // arm at 900, release at 880 (hysteresis geometry)
const KEY = "session-x\u0000p/m";
const NOW = 1790000000000;

function noticeRow(at) {
  return {
    type: "user/message",
    time: at,
    data: createUserMessage({
      content: [{ type: "text", text: "<system-reminder>Context pressure notice (dsh-lcm)…</system-reminder>" }],
      source: { kind: "plugin", plugin: "compaction-lcm", form: "pressure-notice" }
    })
  };
}

test("T61-1 a rebuilt state hydrates lastSent from the durable notice row", () => {
  const sent = NOW - 30_000;              // fired 30s before the restart
  const state = newNoticeState();
  hydrateFromDurableRows(state, KEY, [noticeRow(sent)]);
  const current = state.get(KEY);
  assert.notEqual(current, undefined, "the rebuilt state carries the key");
  assert.equal(current.lastSent, sent, "lastSent anchors on the PERSISTED send time");
  assert.equal(current.armed, true, "the approach is still armed (the level never fell below release)");
});

test("T61-2 the same approach does not re-fire within the repeat window after a rebuild", () => {
  const sent = NOW - 30_000;
  const state = newNoticeState();
  hydrateFromDurableRows(state, KEY, [noticeRow(sent)]);
  // Same approach: still inside the band, well within NOTICE_MIN_REPEAT_MS.
  assert.equal(shouldNotice(state, KEY, 950, THRESHOLD, NOW, BAND), false,
    "the rebuilt engine stays silent for the approach that already spoke");
});

test("T61-3 a rebuilt state still re-arms for a genuinely NEW approach", () => {
  const sent = NOW - 120_000;             // fired 2 minutes before the restart
  const state = newNoticeState();
  hydrateFromDurableRows(state, KEY, [noticeRow(sent)]);
  // The old approach DISARMS (level fell below release); lastSent stays anchored.
  assert.equal(shouldNotice(state, KEY, 700, THRESHOLD, NOW - 60_000, BAND), false, "below release: silent disarm");
  assert.equal(state.get(KEY).armed, false, "disarmed by the real fall");
  // A new approach enters the band INSIDE the cross-approach floor: silent. The floor
  // anchors on the PERSISTED send (T-120s), not on the rebuild's fresh clock.
  assert.equal(shouldNotice(state, KEY, 950, THRESHOLD, NOW - 90_000, BAND), false,
    "the persisted lastSent still bounds the new approach's first fire");
  // After the floor expires (send + 60s), the new approach may speak.
  assert.equal(shouldNotice(state, KEY, 950, THRESHOLD, NOW - 50_000, BAND), true,
    "after the floor expires the new approach may speak");
});

test("T61-4 hydrate ignores non-notice rows and picks the LATEST notice per key", () => {
  const state = newNoticeState();
  const rows = [
    { type: "user/message", time: NOW - 90_000, data: createUserMessage({ content: [{ type: "text", text: "hello" }], source: { kind: "user" } }) },
    noticeRow(NOW - 60_000),
    noticeRow(NOW - 45_000)                 // a repeat within one approach: latest wins
  ];
  hydrateFromDurableRows(state, KEY, rows);
  assert.equal(state.get(KEY).lastSent, NOW - 45_000, "the latest durable notice anchors the floor");
});

test("T61-5 a rebuilt approach whose level fell below release stays silent until re-entry", () => {
  const sent = NOW - 90_000;
  const state = newNoticeState();
  hydrateFromDurableRows(state, KEY, [noticeRow(sent)]);
  // Level between release and arm: the hysteresis gap is silent, even though the
  // rebuild lost the armed flag's in-memory companions.
  assert.equal(shouldNotice(state, KEY, 890, THRESHOLD, NOW, BAND), false, "the gap never fires");
  // Below release: disarm, keep lastSent.
  assert.equal(shouldNotice(state, KEY, 700, THRESHOLD, NOW + 1, BAND), false, "release disarms silently");
});
