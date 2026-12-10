// ── t70: the correlation chain, aggregated, redacted, and honest about gaps ──
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

process.env.DSH_HOME = mkdtempSync(path.join(tmpdir(), "lcm-t70-"));

import { DecisionLedger, UNAVAILABLE, diagnosticField, objectTag, sessionTag } from "../src/diagnostics.js";

test("T70-1 the session tag is a digest, never the id", () => {
  const tag = sessionTag("9bc8e9e6-fdc4-4f0d-ac21-88faf564a67b");
  assert.match(tag, /^[0-9a-f]{8}$/u);
  assert.equal(tag.includes("9bc8e9e6"), false);
  assert.equal(sessionTag("9bc8e9e6-fdc4-4f0d-ac21-88faf564a67b"), tag, "stable for the same input");
  assert.notEqual(sessionTag("other"), tag);
  assert.equal(sessionTag(undefined), UNAVAILABLE);
});

test("T70-2 an absent field is declared unavailable, never guessed", () => {
  assert.equal(diagnosticField(undefined), UNAVAILABLE);
  assert.equal(diagnosticField(null), UNAVAILABLE);
  assert.equal(diagnosticField(Number.NaN), UNAVAILABLE);
  assert.equal(diagnosticField(0), 0, "a real zero survives");
  assert.equal(diagnosticField(false), false);
  assert.equal(diagnosticField(""), UNAVAILABLE);
});

test("T70-3 diagnostic text is redacted and bounded by the shared sink rules", () => {
  const line = diagnosticField("Authorization: Bearer abc123.def456.ghi789 for sk-live-9f8e7d6c5b4a3210 " + "X".repeat(400));
  assert.equal(String(line).includes("abc123.def456.ghi789"), false);
  assert.equal(String(line).includes("sk-live-9f8e7d6c5b4a3210"), false);
  assert.ok(String(line).length <= 130, "bounded, got " + String(line).length);
});

test("T70-4 the decision ledger aggregates repeats and always speaks on a transition", () => {
  const ledger = new DecisionLedger();
  const logged = [];
  for (let step = 0; step < 5; step += 1) logged.push(ledger.note("k", "skip", "below-threshold").log);
  assert.deepEqual(logged, [true, true, false, true, false], "1/2/4 schedule, first row always speaks");
  const transition = ledger.note("k", "compact", "threshold-crossed");
  assert.equal(transition.log, true, "a change of decision always speaks");
  assert.equal(transition.transition, true);
  assert.equal(transition.suppressed, 5, "and it reports how many identical rows preceded it");
  ledger.forget("k");
  assert.equal(ledger.note("k", "skip", "below-threshold").transition, false, "forget resets the history");
});

test("T70-5 object tags are distinct per instance and stable within the process", () => {
  const a = {};
  const b = {};
  assert.equal(objectTag(a), objectTag(a));
  assert.notEqual(objectTag(a), objectTag(b));
  assert.equal(objectTag(undefined), UNAVAILABLE);
  assert.match(objectTag(a), /^e[0-9a-z]+$/u);
});
