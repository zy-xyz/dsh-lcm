import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const CLIENT = fs.readFileSync(path.join(ROOT, "client.js"), "utf8");

const ECON_KEYS = [
  "econTitle", "econNote", "econTauSteps", "econOffloadQ", "econOffloads",
  "econRereads", "econEstimates", "econBreakEven", "econSuffix", "econFixed",
  "econCuts", "econRework", "econNet", "econNoData"
];

function sliceSource(startMarker, endMarker, from = 0) {
  const start = CLIENT.indexOf(startMarker, from);
  assert.notEqual(start, -1, "missing marker: " + startMarker);
  const end = CLIENT.indexOf(endMarker, start);
  assert.notEqual(end, -1, "missing end marker: " + endMarker);
  return CLIENT.slice(start, end);
}

function element(type, props, ...children) {
  const flat = [];
  for (const child of children) {
    if (Array.isArray(child)) flat.push(...child.flat(8));
    else flat.push(child);
  }
  return {
    type,
    props: props ?? {},
    children: flat.filter((c) => c !== null && c !== undefined && c !== false)
  };
}

const React = { Fragment: "Fragment", createElement: element };

/** Read the literal DICT object without evaluating the rest of the client bundle. */
function extractObjectLiteral(marker) {
  const start = CLIENT.indexOf(marker);
  assert.notEqual(start, -1, "missing marker: " + marker);
  const open = CLIENT.indexOf("{", start);
  let depth = 0;
  let quote = null;
  let escaped = false;
  for (let i = open; i < CLIENT.length; i += 1) {
    const ch = CLIENT[i];
    if (quote !== null) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '\"' || ch === "`") quote = ch;
    else if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return CLIENT.slice(open, i + 1);
    }
  }
  assert.fail("unterminated object literal for " + marker);
}

function loadDict() {
  return new Function("return " + extractObjectLiteral("    const DICT = "))();
}

const HELPERS = sliceSource("    function tok(value)", "    // ── styles ──");
const PANEL_SOURCE = sliceSource("    function EconomicsPanel(", "    // ── application view ──");

function loadPanel() {
  const factory = new Function("h", "React",
    HELPERS + "\n" + PANEL_SOURCE +
    "\nreturn { EconomicsPanel, tok, pct, tokSigned, dec, ratioText, dayLabel };");
  return factory(element, React);
}

function loadSession() {
  const sessionSource = sliceSource("    function SessionView({ data, t }) {", "    // ── application view ──");
  const names = [
    "h", "React", "useState", "SERIES", "Card", "Stat", "ContextGraph",
    "EmbeddingSummary", "CollapseCard", "UsagePanel", "CompositionBar",
    "TrendLine", "Bullet", "ColumnChart", "SortTh", "sortRows"
  ];
  const stubs = names.map((name) => {
    if (name === "h") return element;
    if (name === "React") return React;
    if (name === "useState") return (initial) => [initial, () => {}];
    if (name === "SERIES") return ["#0", "#1", "#2", "#3"];
    if (name === "sortRows") return (rows) => rows;
    return function stub() { return null; };
  });
  const factory = new Function(...names,
    HELPERS + "\n" + sessionSource + "\nreturn { SessionView, EconomicsPanel };")
  return { ...factory(...stubs), stubs };
}

function walk(node, out = []) {
  if (node === null || node === undefined || typeof node !== "object") return out;
  if (Array.isArray(node)) {
    for (const item of node) walk(item, out);
    return out;
  }
  out.push(node);
  for (const child of node.children ?? []) walk(child, out);
  return out;
}

function textOf(node) {
  if (node === null || node === undefined) return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  return (node.children ?? []).map(textOf).join("");
}

function metricMap(tree) {
  const map = new Map();
  for (const node of walk(tree)) {
    if (node.props?.className !== "lcmi-metric") continue;
    const label = node.children.find((c) => c && c.props?.className === "k");
    const value = node.children.find((c) => c && c.props?.className === "v");
    if (label === undefined || value === undefined) continue;
    map.set(value.props["data-field"], {
      label: textOf(label),
      value: textOf(value),
      unavailable: value.props["data-unavailable"]
    });
  }
  return map;
}

const DICT = loadDict();
const EN = DICT.en;
const ZH = DICT.zh;
const tEn = (key) => EN[key] ?? key;
const tZh = (key) => ZH[key] ?? key;

const FULL = {
  tau_steps: 12,
  offload_q: 0.25,
  offloads: 3,
  rereads: 2,
  estimates: 4,
  break_even_requests: 7,
  suffix_tokens: 1500,
  fixed_cached_equivalent: 5000,
  cuts: 2,
  expected_rework_cached_equivalent: 1234,
  net_cached_equivalent: -1500
};

test("the economics panel copy exists in both locales and names the 50:1:200 scenario", () => {
  for (const key of ECON_KEYS) {
    assert.equal(typeof EN[key], "string", "en dictionary has " + key);
    assert.equal(typeof ZH[key], "string", "zh dictionary has " + key);
    assert.ok(EN[key].length > 0 && ZH[key].length > 0, key + " is non-empty in both locales");
    assert.notEqual(EN[key], ZH[key], key + " is translated, not copied");
  }
  assert.match(EN.econTitle, /50:1:200/u);
  assert.match(ZH.econTitle, /50:1:200/u);
  assert.match(EN.econTitle, /session/iu);
  assert.match(ZH.econTitle, /本会话/u);
  assert.match(EN.econNote, /50:1:200/u);
  assert.match(ZH.econNote, /50:1:200/u);
  assert.match(EN.econNote, /not billed/iu);
  assert.match(ZH.econNote, /非实际/u);
  assert.match(EN.econNoData, /50:1:200/u);
  assert.match(ZH.econNoData, /50:1:200/u);
  assert.match(EN.econNoData, /not billed|not billed amounts/iu);
  assert.match(ZH.econNoData, /非实际/u);
});

test("the panel renders every economics field and the scenario note in both locales", () => {
  const { EconomicsPanel } = loadPanel();
  const expected = {
    tau_steps: "12",
    offload_q: "0.25",
    offloads: "3",
    rereads: "2",
    estimates: "4",
    break_even_requests: "7",
    suffix_tokens: "1.5k",
    fixed_cached_equivalent: "5.0k",
    cuts: "2",
    expected_rework_cached_equivalent: "1.2k",
    net_cached_equivalent: "-1.5k"
  };
  for (const [lang, t, dict] of [["en", tEn, EN], ["zh", tZh, ZH]]) {
    const tree = EconomicsPanel({ economics: FULL, t });
    const metrics = metricMap(tree);
    assert.deepEqual([...metrics.keys()].sort(), Object.keys(expected).sort(), lang + ": every field is rendered");
    for (const [key, value] of Object.entries(expected)) {
      assert.equal(metrics.get(key).value, value, lang + ": " + key);
      assert.equal(metrics.get(key).unavailable, "false", lang + ": " + key + " is available");
    }
    assert.equal(metrics.get("tau_steps").label, dict.econTauSteps, lang + ": labels come from the dictionary");
    const text = textOf(tree);
    assert.ok(text.includes(dict.econNote), lang + ": the scenario note is shown");
    assert.match(text, /50:1:200/u);
  }
});

test("missing fields read unavailable while real zeroes stay zero", () => {
  const { EconomicsPanel } = loadPanel();
  const economics = {
    tau_steps: 0,
    offload_q: null,
    offloads: 0,
    break_even_requests: null,
    net_cached_equivalent: 0
  };
  const metrics = metricMap(EconomicsPanel({ economics, t: tEn }));
  assert.equal(metrics.get("tau_steps").value, "0");
  assert.equal(metrics.get("tau_steps").unavailable, "false");
  assert.equal(metrics.get("offloads").value, "0");
  assert.equal(metrics.get("offloads").unavailable, "false");
  assert.equal(metrics.get("net_cached_equivalent").value, "0");
  assert.equal(metrics.get("net_cached_equivalent").unavailable, "false");
  for (const key of ["offload_q", "break_even_requests", "rereads", "suffix_tokens"]) {
    assert.equal(metrics.get(key).value, EN.obsUnavailable, key + " is unavailable");
    assert.equal(metrics.get(key).unavailable, "true", key + " is marked unavailable");
    assert.notEqual(metrics.get(key).value, "0", key + " is never guessed as zero");
  }
});

test("absent economics data shows the no-data note in both locales", () => {
  const { EconomicsPanel } = loadPanel();
  for (const economics of [null, undefined]) {
    for (const [lang, t, dict] of [["en", tEn, EN], ["zh", tZh, ZH]]) {
      const tree = EconomicsPanel({ economics, t });
      const nodes = walk(tree);
      assert.equal(metricMap(tree).size, 0, lang + ": no metric rows without data");
      const note = nodes.find((n) => n.type === "div" && n.props?.className === "lcmi-note");
      assert.ok(note !== undefined, lang + ": the note renders");
      assert.equal(note.props["data-unavailable"], "true");
      assert.equal(textOf(note), dict.econNoData);
    }
  }
});

test("the session view mounts the economics card with no checkpoints and with checkpoints", () => {
  const { SessionView, EconomicsPanel, stubs } = loadSession();
  const Card = stubs[4];
  assert.equal(Card.name, "stub");

  const emptyEconomics = { tau_steps: 5, offload_q: 0.1 };
  const emptyTree = SessionView({
    data: { report: { totals: { count: 0 } }, economics: emptyEconomics },
    t: tEn
  });
  const emptyNodes = walk(emptyTree);
  assert.ok(emptyNodes.some((n) => n.type === "div" && n.props?.className === "lcmi-msg"
    && textOf(n) === EN.emptySession), "the empty-session message remains");
  const emptyCards = emptyNodes.filter((n) => n.type === Card && n.props?.title === EN.econTitle);
  assert.equal(emptyCards.length, 1, "the economics card is mounted for a session with no checkpoints");
  const emptyPanel = emptyCards[0].children.find((c) => c && c.type === EconomicsPanel);
  assert.ok(emptyPanel !== undefined, "the economics panel is the card body");
  assert.equal(emptyPanel.props.economics, emptyEconomics);
  assert.equal(emptyPanel.props.t, tEn);
  assert.equal(textOf(EconomicsPanel(emptyPanel.props)).includes(EN.econNote), true);

  const fullEconomics = { tau_steps: 8, net_cached_equivalent: 420 };
  const report = {
    totals: {
      count: 1, nodes: 1, ratio: 2, saved: 1000, kept: 500, anchors: 2,
      anchorsPerNode: 2, fallbacks: 0, fallbackRate: 0
    },
    spans: [], depths: [], days: [], recent: [], observability: null
  };
  const fullTree = SessionView({
    data: {
      report, tokens: 100, threshold: 1000, embedding: null, vectorEnabled: false,
      vectorModel: null, vectorDim: null, economics: fullEconomics
    },
    t: tEn
  });
  const fullCards = walk(fullTree).filter((n) => n.type === Card && n.props?.title === EN.econTitle);
  assert.equal(fullCards.length, 1, "the economics card is mounted when checkpoints exist");
  const fullPanel = fullCards[0].children.find((c) => c && c.type === EconomicsPanel);
  assert.ok(fullPanel !== undefined);
  assert.equal(fullPanel.props.economics, fullEconomics);
});
