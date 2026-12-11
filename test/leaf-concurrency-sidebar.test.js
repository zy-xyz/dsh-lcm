// ── sidebar: the leaf-concurrency readout ──────────────────────────────────
// leafConcurrency already travels the full chain (config.js default 4, the
// resolver's validation, HOT_KEYS' live-tunable whitelist, /lcm-insight/config
// GET+POST, and the compaction row's hot-apply + ~/.dsh/lcm-live.json
// persistence). This test pins the PRESENTATION layer that must not drift:
// the App view's "live values" card shows the running width next to the leaf
// span, and both locales name it.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const CLIENT = fs.readFileSync(path.join(ROOT, "client.js"), "utf8");

test("the live-values card reads leafConcurrency from the running engine", () => {
  // The chip list is built from the config endpoint's `values` — the live
  // read, not source defaults. The width chip sits right after the leaf span,
  // so a reader sees "one leaf spans X, N of them prepare at once".
  const start = CLIENT.indexOf("const liveChips = v === null ? [] : [");
  assert.notEqual(start, -1, "the liveChips array exists");
  const end = CLIENT.indexOf("];", start);
  assert.notEqual(end, -1, "the liveChips array closes");
  const chips = CLIENT.slice(start, end);
  assert.match(chips, /paramLeafConcurrency/u, "the liveChips array names the leafConcurrency chip");
  // Order: the span chip precedes the concurrency chip, so the card reads
  // "leaf span 24000, leaf concurrency 4" top to bottom.
  assert.ok(chips.indexOf("paramLeafSpan") !== -1, "the leaf-span chip is still there");
  assert.ok(chips.indexOf("paramLeafConcurrency") < chips.lastIndexOf("paramModel"), "the width chip lands before the summary model, not after it");
  assert.match(chips, /\[t\('paramLeafConcurrency'\), v\.leafConcurrency\]/, "the chip value is the live engine's leafConcurrency, not a source constant");
});

test("both locales name the width chip", () => {
  // The labels live in the locale table, one per language. A missing ZH label
  // is the failure mode this task guards against: the panel would fall back
  // to the raw key string.
  const en = CLIENT.match(/paramLeafConcurrency: '(leaf concurrency)',/u);
  assert.ok(en, "the EN locale names it 'leaf concurrency'");
  const zh = CLIENT.match(/paramLeafConcurrency: '(并行叶数)',/u);
  assert.ok(zh, "the ZH locale names it '并行叶数'");
  // The label keys are referenced exactly where the chip is built: the table
  // entry without the chip reference is a dead label.
  assert.ok(CLIENT.includes("t('paramLeafConcurrency')"), "the chip references the label key, so a removed label cannot survive unnoticed");
});

test("the config-form field's own description already states the width's meaning", async () => {
  // The FORM (Config tab) renders every HOT_KEYS entry data-driven, so the
  // field and its 说明 exist without a second copy. This pins the whitelist
  // entry itself: surface, type, floor and the 凝聚-irrelevance note.
  const live = await import("../src/live.js");
  const entry = live.HOT_KEYS.find((e) => e.key === "leafConcurrency");
  assert.ok(entry, "leafConcurrency is a live-tunable key");
  assert.equal(entry.surface, "compaction");
  assert.equal(entry.type, "integer");
  assert.equal(entry.min, 1, "the schema floor is 1; 0 is refused");
  assert.match(entry.label, /^并行准备叶数$/u, "the form label is the Chinese 并行准备叶数");
  // The 说明 tells the operator it does NOT decide 凝聚 and that commits stay serial.
  assert.match(entry.desc, /默认 4/u, "the desc states the default 4");
  assert.match(entry.desc, /不决定凝聚/u, "the desc separates width from condensation");
  // describeKeys is what /lcm-insight/config GET hands to the form: the label
  // and desc must survive the projection, not just the whitelist source.
  const described = live.describeKeys().find((e) => e.key === "leafConcurrency");
  assert.equal(described.label, entry.label);
  assert.equal(described.desc, entry.desc);
  assert.equal(described.min, 1);
  assert.equal(described.exclusiveMax, null);
});

test("the shipped default is 4 and a value out of the floor is refused", async () => {
  const { resolveConfig } = await import("../src/config.js");
  assert.equal(resolveConfig({}).leafConcurrency, 4, "an unconfigured profile stays byte-identical at 4");
  assert.equal(resolveConfig({ leafConcurrency: 8 }).leafConcurrency, 8);
  assert.throws(() => resolveConfig({ leafConcurrency: 0 }), /leafConcurrency/u);
  assert.throws(() => resolveConfig({ leafConcurrency: 2.5 }), /leafConcurrency/u);
});
