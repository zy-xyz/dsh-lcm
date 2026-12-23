// ── sidebar: the summarization-model section ───────────────────────────────
// The panel is the only place an operator can point summarization at a cheaper
// model, and the pair is the one setting there whose CLEARING value is the empty
// string. The form's generic field rule reads an emptied input as "leave this key
// alone", so without a section of its own the pair could only ever be set, never
// unset — the panel would keep a stale route forever.
//
// The browser half cannot be imported by `node --test` (it registers through
// `window.__ModuleLoader__`), so the composition rules are extracted VERBATIM from
// client.js and executed here. Source assertions only cover what cannot run: the
// wiring that hands those rules to the real form.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const CLIENT = fs.readFileSync(path.join(ROOT, "client.js"), "utf8");

/**
 * The pure block between its two sentinel comments, evaluated as a function body.
 *
 * Extracted rather than reimplemented on purpose: a copy in this file would pin
 * this file, not the panel. The block is free of React and of the locale table, so
 * it runs as written.
 * @returns `{ summarizationPairOf, summarizationPayload, summarizationDirty, SUMMARY_PAIR }`.
 */
function loadPairBlock() {
  const start = CLIENT.indexOf("const SUMMARY_PAIR =");
  assert.notEqual(start, -1, "the summarization block must exist");
  const end = CLIENT.indexOf("// ── end summarization pair", start);
  assert.notEqual(end, -1, "the summarization block must declare its end");
  const source = CLIENT.slice(start, end);
  const factory = new Function(source + "\nreturn { SUMMARY_PAIR, summarizationPairOf, summarizationPayload, summarizationDirty };");
  return factory();
}

const pair = loadPairBlock();

// ── 1: what the saved values mean ──────────────────────────────────────────

test("a saved pair reads back as it was written", () => {
  // 刷新后显示保存值: the form is built from the endpoint's values, so the saved
  // pair has to come back out of them unchanged, slash and all.
  const saved = { summarizationProvider: "mistral", summarizationModel: "mistral-proxy/codestral-embed" };
  const view = pair.summarizationPairOf(saved);
  assert.equal(view.mode, "custom");
  assert.equal(view.provider, "mistral");
  assert.equal(view.model, "mistral-proxy/codestral-embed", "a model id carries a slash and must not be rewritten");

  assert.deepEqual(pair.summarizationPairOf({}), { mode: "follow", provider: "", model: "" });
  // Not-set at all and set-to-empty are the same thing to the resolver.
  assert.equal(pair.summarizationPairOf({ summarizationProvider: "", summarizationModel: "" }).mode, "follow");
  // A half-written pair is shown as a pair, not silently reported as "follow":
  // the resolver refuses it, so the form must let the operator see and fix it.
  assert.equal(pair.summarizationPairOf({ summarizationProvider: "p", summarizationModel: "" }).mode, "custom");
  // Garbage from a hand-edited overlay is not a crash.
  assert.equal(pair.summarizationPairOf({ summarizationProvider: 12, summarizationModel: null }).mode, "follow");
});

// ── 2: the payload one save posts ──────────────────────────────────────────

test("an untouched pair posts nothing at all", () => {
  // No draft means "follow", whose payload is the clear instruction — and it is
  // never sent, because `dirty` is the gate, not the payload. Keeping the two
  // separate is what stops an untouched form from clearing a saved pair.
  assert.deepEqual(pair.summarizationPayload(null, undefined), {
    payload: { summarizationProvider: "", summarizationModel: "" }, problem: null
  });
  assert.equal(pair.summarizationDirty({}, null), false);
  assert.equal(pair.summarizationDirty({ summarizationProvider: "p", summarizationModel: "m" }, null), false,
    "a saved pair with no draft is not an edit either");
  // A draft that says the same thing as the file is not an edit — the save button
  // must not be live for it.
  assert.equal(pair.summarizationDirty(
    { summarizationProvider: "p", summarizationModel: "m" },
    { mode: "custom", provider: "p", model: "m" }
  ), false);
});

test("a dedicated model is posted as one pair, both keys at once", () => {
  const next = pair.summarizationPayload({}, { mode: "custom", provider: " mistral ", model: " mistral-proxy/codestral-embed " });
  assert.equal(next.problem, null);
  // BOTH keys, every time: the resolver accepts them only together, so a payload
  // carrying one key would be refused with a message about the other.
  assert.deepEqual(next.payload, {
    summarizationProvider: "mistral",
    summarizationModel: "mistral-proxy/codestral-embed"
  });
  // Only the edges are trimmed; the separator inside a model id is content.
  assert.equal(next.payload.summarizationModel.includes("/"), true);
  assert.equal(pair.summarizationDirty({}, { mode: "custom", provider: "mistral", model: "mistral-proxy/codestral-embed" }), true);
});

test("switching back to follow CLEARS the pair with two empty strings", () => {
  // The measured defect this section exists for: the generic field rule treats ''
  // as "leave this key alone", so the clear never left the browser and the old
  // route stayed in force. Both keys travel, empty, as a value.
  const saved = { summarizationProvider: "p", summarizationModel: "m" };
  const next = pair.summarizationPayload(saved, { mode: "follow" });
  assert.deepEqual(next, {
    payload: { summarizationProvider: "", summarizationModel: "" },
    problem: null
  });
  assert.equal(pair.summarizationDirty(saved, { mode: "follow" }), true, "clearing is an edit");
  // And re-clearing an already-following pair is not.
  assert.equal(pair.summarizationDirty({}, { mode: "follow" }), false);
});

test("a half-filled pair is refused in the form, with a reason", () => {
  const onlyProvider = pair.summarizationPayload({}, { mode: "custom", provider: "p", model: "" });
  assert.equal(onlyProvider.payload, null, "nothing is posted");
  assert.equal(onlyProvider.problem, "pair", "and the operator is told which half is missing");
  const onlyModel = pair.summarizationPayload({}, { mode: "custom", provider: "", model: "m" });
  assert.equal(onlyModel.problem, "pair");
  // Whitespace is not a value.
  const blank = pair.summarizationPayload({}, { mode: "custom", provider: "  ", model: "\t" });
  assert.equal(blank.problem, "empty");
  assert.equal(blank.payload, null);
  // An invalid draft stays dirty, so the save button is live and pressing it
  // explains the problem instead of doing nothing at all.
  assert.equal(pair.summarizationDirty({}, { mode: "custom", provider: "p", model: "" }), true);

  // Switching INTO custom on an unset pair does not invent a route either.
  const entered = pair.summarizationPayload({}, { mode: "custom" });
  assert.equal(entered.problem, "empty");
});

// ── 3: the wiring the rules above are handed to ────────────────────────────

test("the form owns the pair: one section, its own draft, and no generic duplicate", () => {
  // The pair keys are rendered by the section, and the generic group list filters
  // on the marker. Two controls for one setting that can disagree is the failure
  // mode this pins against.
  assert.match(CLIENT, /entry\.surface === group\.id && entry\.pair !== SUMMARY_PAIR/u,
    "the generic fields skip the pair");
  assert.match(CLIENT, /const pairEntries = \(data\.keys \?\? \[\]\)\.filter\(\(entry\) => entry\.pair === SUMMARY_PAIR\)/u,
    "and the section is built from the same key list, not a second copy");
  assert.match(CLIENT, /const \[pairDraft, setPairDraft\] = useState\(null\)/u,
    "the pair keeps its own draft, because '' is a real edit for it");
  // The clear instruction reaches the wire: the pair is merged into the payload
  // regardless of what the generic draft said.
  assert.match(CLIENT, /if \(pairDirty\) Object\.assign\(payload, pairEdit\.payload\);/u,
    "the pair is posted even when only the pair moved");
  assert.match(CLIENT, /if \(!dirty && !pairDirty\) return;/u, "saving is driven by either draft");
  // A half-filled pair never becomes a request the resolver has to reject.
  assert.match(CLIENT, /if \(pairDirty && pairEdit\.problem !== null\) \{/u,
    "the form refuses a half pair before posting");

  // A mode switch, an input edit and a refresh all show the SAVED value: the
  // inputs are fed from `pairNow`, which is the saved pair merged under the draft.
  assert.match(CLIENT, /value: pairNow\[key\]/u, "the inputs display the effective pair");
  assert.match(CLIENT, /checked: pairNow\.mode !== 'custom'/u, "and so does the mode choice");
  assert.match(CLIENT, /setPairDraft\(null\);/u, "a successful save drops the draft, so a refresh shows the store");
});

test("the key list carries the pair marker the form filters on", async () => {
  const live = await import("../src/live.js");
  const keys = live.describeKeys();
  const marked = keys.filter((entry) => entry.pair === "summarization");
  assert.deepEqual(marked.map((entry) => entry.key).sort(), ["summarizationModel", "summarizationProvider"],
    "exactly the two keys of the pair, and nothing else");
  for (const entry of marked) {
    assert.equal(entry.surface, "compaction", entry.key + " belongs to the engine row");
    assert.notEqual(entry.label, entry.key);
    assert.ok(entry.desc.length >= 30);
  }
  // Every other key says "not a pair" explicitly, so the form can test one field.
  for (const entry of keys) assert.equal(entry.pair, entry.pair ?? null);
  assert.equal(keys.filter((entry) => entry.pair === null).length, keys.length - marked.length);
});

// ── 4: the write path the section posts to ─────────────────────────────────

/** A temp DSH_HOME per process, so the overlay never touches the real one. */
const home = fs.mkdtempSync(path.join(os.tmpdir(), "lcm-sidebar-test-"));
process.env.DSH_HOME = home;
const live = await import("../src/live.js");
const { resolveConfig } = await import("../src/config.js");
const { mergeCompactionConfig } = await import("../src/index.js");

/** An engine-shaped row: merge the overlay, then resolve. */
function engineRow(declared) {
  const resolved = resolveConfig(mergeCompactionConfig(declared, live.overlayFor("compaction")));
  const state = { resolved };
  const off = live.registerLiveConsumer(
    "compaction-lcm",
    "compaction",
    () => live.hotKeysFor("compaction"),
    (patch, options = {}) => {
      // Exactly what LcmCompactionEngine.applyConfig does, including the overlay
      // merge: the panel's own overlay is part of the base a patch layers onto.
      const next = resolveConfig(mergeCompactionConfig(declared, live.overlayFor("compaction"), patch));
      const commit = () => { state.resolved = next; };
      if (options.dryRun === true) return commit;
      commit();
      return undefined;
    },
    () => ({ ...state.resolved })
  );
  return { state, off };
}

test("a saved pair is what a fresh boot resolves, and a clear survives too", () => {
  fs.rmSync(path.join(home, "lcm-live.json"), { force: true });
  const first = engineRow({ auto: false });
  const payload = pair.summarizationPayload({}, { mode: "custom", provider: "summary-provider", model: "owner/model-1" }).payload;
  live.applyLive(payload);

  const after = first.state.resolved;
  assert.equal(after.summarizationProvider, "summary-provider");
  assert.equal(after.summarizationModel, "owner/model-1", "the slash survives the write path");
  // The panel reports the same pair back, which is what a mode switch and a
  // refresh both display.
  assert.deepEqual(pair.summarizationPairOf(live.describeLive()), {
    mode: "custom", provider: "summary-provider", model: "owner/model-1"
  });
  first.off();

  // A second boot reads the overlay before resolving: 刷新后显示保存值.
  const boot = engineRow({ auto: false });
  assert.equal(boot.state.resolved.summarizationProvider, "summary-provider");
  assert.equal(boot.state.resolved.summarizationModel, "owner/model-1");
  boot.off();

  // Clearing: two empty strings are the instruction, and they must REPLACE the
  // stored ones rather than being dropped by a merge.
  const clearer = engineRow({ auto: false });
  live.applyLive(pair.summarizationPayload(live.describeLive(), { mode: "follow" }).payload);
  assert.equal(clearer.state.resolved.summarizationProvider, "");
  assert.equal(clearer.state.resolved.summarizationModel, "");
  assert.deepEqual(live.overlayFor("compaction").summarizationProvider, "");
  const reboot = engineRow({ auto: false });
  assert.equal(reboot.state.resolved.summarizationModel, "", "and the clear is what a fresh boot reads");
  reboot.off();
  clearer.off();
});

test("the pair moves nothing else: not the conversation model, not the vector row", () => {
  fs.rmSync(path.join(home, "lcm-live.json"), { force: true });
  const before = resolveConfig(mergeCompactionConfig({ auto: false, modelPolicies: [
    { provider: "main", model: "route-a", thresholdRatio: 0.55, summarizationProvider: "exact-provider", summarizationModel: "exact-model" }
  ] }, {}));
  const row = engineRow({ auto: false, modelPolicies: [
    { provider: "main", model: "route-a", thresholdRatio: 0.55, summarizationProvider: "exact-provider", summarizationModel: "exact-model" }
  ] });
  live.applyLive({ summarizationProvider: "cheap", summarizationModel: "cheap/small" });

  // The exact-route policy row still wins for its own route: the top-level pair is
  // the fallback, not an override of a per-model policy.
  const policy = row.state.resolved.modelPolicies.find((entry) => entry.provider === "main");
  assert.equal(policy.summarizationProvider, "exact-provider", "the exact-route pair is untouched");
  assert.equal(policy.summarizationModel, "exact-model");
  assert.equal(row.state.resolved.summarizationProvider, "cheap");
  // Nothing else moved.
  assert.deepEqual(row.state.resolved.contextThresholdRatios, before.contextThresholdRatios);
  assert.equal(row.state.resolved.auto, false);
  assert.equal(live.overlayFor("vector").vectorModel, undefined, "the embedding model is not part of this write");
  row.off();
});

test("a refused value leaves the pair exactly as it was", () => {
  fs.rmSync(path.join(home, "lcm-live.json"), { force: true });
  const row = engineRow({ auto: false });
  live.applyLive({ summarizationProvider: "p", summarizationModel: "m" });
  // A bad value elsewhere in the patch must not commit this one: the write is
  // two-phase, and the pair does not get a special case.
  assert.throws(() => live.applyLive({ summarizationProvider: "q", summarizationModel: "n", contextThresholdRatios: { below128k: 5, from128kTo256k: 0.8, from256kTo512k: 0.8, from512k: 0.75 } }), /contextThresholdRatios/u);
  assert.equal(row.state.resolved.summarizationProvider, "p", "the accepting key did not move");
  assert.equal(live.overlayFor("compaction").summarizationProvider, "p", "and nothing was persisted over it");
  // A half pair never reaches the endpoint from this form, and the resolver still
  // refuses one sent any other way — with NO stored half to complete it.
  fs.rmSync(path.join(home, "lcm-live.json"), { force: true });
  const fresh = engineRow({ auto: false });
  assert.throws(() => live.applyLive({ summarizationProvider: "q" }), /summarizationProvider/u);
  assert.equal(fresh.state.resolved.summarizationProvider, "", "the pair is still empty");
  fresh.off();
  row.off();
});

test.after(() => { fs.rmSync(home, { recursive: true, force: true }); });

// ── 5: the real component, driven without a browser ────────────────────────
// `ConfigView` reads the key list, composes the pair and posts the payload, so it
// is where a mistake would actually ship. It lives inside the bundle's factory
// closure, but its source is plain function text with three dependencies (`h`,
// `useState`, `Card`), so it is extracted verbatim and driven here with a minimal
// hook harness and stubbed `fetch`. A copy of its logic in this file would pin
// this file, not the panel.

/**
 * Extract `ConfigView` plus the pure pair block as one evaluable source.
 * @returns the component factory: `(h, useState, Card, React, fetchImpl) => ConfigView`.
 */
function loadConfigView() {
  const pairStart = CLIENT.indexOf("const SUMMARY_PAIR =");
  const pairEnd = CLIENT.indexOf("// ── end summarization pair", pairStart);
  assert.notEqual(pairEnd, -1, "the pair block must be delimited");
  const viewStart = CLIENT.indexOf("function ConfigView({ t, state, onSaved }) {");
  assert.notEqual(viewStart, -1, "ConfigView must exist");
  const viewEnd = CLIENT.indexOf("function PanelBody({", viewStart);
  assert.notEqual(viewEnd, -1, "PanelBody must follow ConfigView");
  const source = CLIENT.slice(pairStart, pairEnd) + "\n" + CLIENT.slice(viewStart, viewEnd);
  // The parameter is called `fetch` so it SHADOWS the host's global: the component
  // calls `fetch(...)` as a free name, and without this the test would hit the
  // network instead of the stub (a relative URL, which throws at once).
  return new Function("h", "useState", "Card", "React", "fetch",
    source + "\nreturn ConfigView;");
}

/** Walk a `h` tree, calling `visit` on every node. */
function walk(node, visit) {
  if (node === null || node === undefined || typeof node === "boolean") return;
  if (Array.isArray(node)) { for (const child of node) walk(child, visit); return; }
  if (typeof node !== "object") return;
  visit(node);
  walk(node.children, visit);
}

/** Every node in a tree, flattened. */
function allNodes(tree) {
  const out = [];
  walk(tree, (node) => out.push(node));
  return out;
}

/**
 * A stand-in for `React.createElement`: a plain object, children flattened.
 * @returns `{ type, props, children }`.
 */
function h(type, props, ...children) {
  const flat = [];
  for (const child of children) {
    if (Array.isArray(child)) flat.push(...child.flat(3));
    else flat.push(child);
  }
  return { type, props: props ?? {}, children: flat };
}

/**
 * Drive one mount of `ConfigView`: a hook harness that keeps its state between
 * calls and re-renders on demand, the way a click would.
 * @param values - the endpoint's saved values.
 * @returns the mount, with `tree()`, `click`/`type` helpers and the posted bodies.
 */
function mountConfigView(values, keys) {
  let states = [];
  let cursor = 0;
  const posted = [];
  // The route answers with the values it now holds, so the stub does the same: the
  // next read of the form must show what was just saved, not what it started with.
  const stored = { ...values };
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    posted.push({ url, body });
    for (const [key, value] of Object.entries(body)) {
      if (key === "summarizationProvider" || key === "summarizationModel") stored[key] = value;
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, values: { ...stored } }) };
  };
  function useState(initial) {
    const index = cursor;
    cursor += 1;
    if (!(index in states)) states[index] = typeof initial === "function" ? initial() : initial;
    const set = (next) => {
      states[index] = typeof next === "function" ? next(states[index]) : next;
    };
    return [states[index], set];
  }
  const Card = ({ title, children, note }) => h("card", { title, note }, children);
  const t = (key) => key;
  const factory = loadConfigView();
  const ConfigView = factory(h, useState, Card, { Fragment: "fragment" }, fetchImpl);
  let saved = 0;
  // Every render reads the endpoint's CURRENT values, which is what the panel does
  // after its own write reloads: `stored` is the stub's answer, not the fixture's.
  const render = () => {
    cursor = 0;
    return ConfigView({
      t,
      state: { data: { keys, values: { ...stored } }, error: null, loading: false },
      onSaved: () => { saved += 1; }
    });
  };
  return {
    posted,
    saved: () => saved,
    tree: render,
    /** Call the node whose matching predicate is true; fails loudly when absent. */
    call(predicate, event, label) {
      const node = allNodes(render()).find(predicate);
      assert.notEqual(node, undefined, label + " must be rendered");
      return node.props.onChange ? node.props.onChange(event) : node.props.onClick(event);
    },
    find(predicate) { return allNodes(render()).find(predicate); },
    text() {
      const parts = [];
      walk(render(), (node) => {
        for (const child of node.children ?? []) if (typeof child === "string") parts.push(child);
      });
      return parts.join(" | ");
    }
  };
}

const byId = (id) => (node) => node.props.id === id;
const radio = (value) => (node) => node.type === "input" && node.props.type === "radio" && node.props.value === value;
const saveButton = (node) => node.type === "button" && node.props["data-primary"] === "true";

test("the form renders the pair, and following the session needs no input", async () => {
  const live = await import("../src/live.js");
  const keys = live.describeKeys();
  const mount = mountConfigView({}, keys);
  const nodes = allNodes(mount.tree());

  // Exactly two inputs belong to the pair, and following the session must not ask
  // for either of them.
  const pairInputs = nodes.filter((node) => typeof node.props.id === "string" && node.props.id.startsWith("lcmi-summarization"));
  assert.deepEqual(pairInputs, [], "no pair input while following the session");
  const follow = nodes.find(radio("follow"));
  assert.notEqual(follow, undefined, "the mode choice is rendered");
  assert.equal(follow.props.checked, true, "and defaults to follow");
  assert.match(mount.text(), /configSummaryFollowNote/u, "with a sentence saying nothing is stored");
  // The pair keys are NOT rendered twice: the generic group skips them.
  assert.equal(nodes.filter((node) => node.props.id === "lcmi-summarizationProvider").length, 0);
  // Nothing to save, so the primary button is dead.
  assert.equal(mount.find(saveButton).props.disabled, true);

  // An UNCHANGED write is not triggered by pressing it either.
  await mount.call(saveButton, undefined, "save");
  assert.deepEqual(mount.posted, [], "an untouched form posts nothing");
});

test("choosing a dedicated model shows both inputs and posts the pair once", async () => {
  const live = await import("../src/live.js");
  const keys = live.describeKeys();
  const mount = mountConfigView({}, keys);

  mount.call(radio("custom"), undefined, "custom radio");
  const provider = mount.find(byId("lcmi-summarizationProvider"));
  const model = mount.find(byId("lcmi-summarizationModel"));
  assert.notEqual(provider, undefined, "the provider input appears");
  assert.notEqual(model, undefined, "the model input appears");
  assert.equal(provider.props.disabled, false, "and is editable");
  // Switching into custom on an empty pair is not yet a route: the reason is shown
  // and the save button is live so pressing it explains rather than does nothing.
  assert.match(mount.text(), /configSummaryEmptyHint/u);
  assert.equal(mount.find(saveButton).props.disabled, false, "the button is live for an invalid edit");

  mount.call(byId("lcmi-summarizationProvider"), { target: { value: "mistral" } }, "provider input");
  // Half a pair still names the missing half.
  assert.match(mount.text(), /configSummaryPairHint/u);
  mount.call(byId("lcmi-summarizationModel"), { target: { value: "mistral-proxy/codestral-embed" } }, "model input");
  const hint = allNodes(mount.tree()).filter((node) => node.props.role === "alert");
  assert.deepEqual(hint, [], "a complete pair shows no warning");

  await mount.call(saveButton, undefined, "save");
  assert.equal(mount.posted.length, 1, "one write");
  assert.equal(mount.posted[0].url, "/lcm-insight/config", "to the endpoint the rows already serve");
  assert.deepEqual(mount.posted[0].body, {
    summarizationProvider: "mistral",
    summarizationModel: "mistral-proxy/codestral-embed"
  }, "both keys, one request, the slash intact");
  assert.equal(mount.saved(), 1, "and the panel reloads after its own write");
  // The draft is dropped, so the next read shows the STORE rather than the draft.
  assert.equal(mount.find(byId("lcmi-summarizationProvider")).props.value, "mistral", "the saved value, not the draft");
  assert.equal(mount.find(radio("custom")).props.checked, true, "and the mode follows the saved pair");
  assert.equal(mount.find(saveButton).props.disabled, true, "nothing left to save");
});

test("a saved pair comes back on reload, and going back to follow clears it", async () => {
  const live = await import("../src/live.js");
  const keys = live.describeKeys();
  const savedValues = { summarizationProvider: "mistral", summarizationModel: "mistral-proxy/codestral-embed" };
  const mount = mountConfigView(savedValues, keys);

  // 刷新后显示保存值 — the inputs and the mode both come from the endpoint.
  assert.equal(mount.find(radio("custom")).props.checked, true, "a saved pair opens in custom mode");
  assert.equal(mount.find(byId("lcmi-summarizationProvider")).props.value, "mistral");
  assert.equal(mount.find(byId("lcmi-summarizationModel")).props.value, "mistral-proxy/codestral-embed");

  // Switching back is the CLEAR: two empty strings, in one write, even though the
  // generic draft has nothing in it.
  mount.call(radio("follow"), undefined, "follow radio");
  assert.match(mount.text(), /configSummaryFollowNote/u);
  await mount.call(saveButton, undefined, "save");
  assert.equal(mount.posted.length, 1, "clearing is a write");
  assert.deepEqual(mount.posted[0].body, { summarizationProvider: "", summarizationModel: "" },
    "the clear travels as a value, not as an omission");
});

test("a half pair never reaches the wire", async () => {
  const live = await import("../src/live.js");
  const keys = live.describeKeys();
  const mount = mountConfigView({}, keys);
  mount.call(radio("custom"), undefined, "custom radio");
  mount.call(byId("lcmi-summarizationProvider"), { target: { value: "only-provider" } }, "provider input");
  await mount.call(saveButton, undefined, "save");
  assert.deepEqual(mount.posted, [], "no request for an incomplete pair");
  assert.match(mount.text(), /configSummaryPairHint/u, "and the form says why");

  // An unrelated field edited alongside a broken pair must not be dropped silently:
  // saving is refused as a whole, so the operator fixes the pair first.
  const partial = mountConfigView({}, keys);
  partial.call(radio("custom"), undefined, "custom radio");
  partial.call(byId("lcmi-contextThresholdRatios"), { target: { value: "{\"below128k\":0.6,\"from128kTo256k\":0.6,\"from256kTo512k\":0.6,\"from512k\":0.75}" } }, "threshold JSON input");
  await partial.call(saveButton, undefined, "save");
  assert.deepEqual(partial.posted, [], "the invalid pair blocks the whole write");
});

test("Claude preset option clearly says it replaces built-in compaction", () => {
  assert.match(CLIENT, /configPresetClaude: 'Claude Code — use LCM instead of Claude preset compaction'/u);
  assert.match(CLIENT, /configPresetClaude: 'Claude Code — 用 LCM 替换预设自带压缩'/u);
  assert.match(CLIENT, /preset\.id === 'claude-code' \? t\('configPresetClaude'\)/u);
  assert.match(CLIENT, /只替换 Claude 预设的压缩引擎；其他工具和提示词保持不变/u);
});
