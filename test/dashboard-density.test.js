import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const CLIENT = fs.readFileSync(path.join(ROOT, "client.js"), "utf8");

/** Extract the helper block (CollapseCard .. data marker) verbatim, like the other tests. */
function loadHelpers() {
  const start = CLIENT.indexOf("    function CollapseCard");
  assert.notEqual(start, -1, "the density helpers must exist");
  const end = CLIENT.indexOf("    // ── data ──", start);
  assert.notEqual(end, -1, "and end at the data marker");
  const source = CLIENT.slice(start, end);
  const factory = new Function("h", "React", "useState", "SERIES",
    source + "\nreturn { CollapseCard, SortTh, sortRows };");
  return factory;
}

function element(type, props, ...children) {
  const flat = [];
  for (const child of children) {
    if (Array.isArray(child)) flat.push(...child.flat(4));
    else flat.push(child);
  }
  return { type, props: props ?? {}, children: flat };
}

/** useState stub that returns the CURRENT value (React semantics), per-call-site slot. */
function makeUseState() {
  const slots = { n: 0, v: {} };
  const useState = (init) => {
    const i = slots.n++;
    if (!(i in slots.v)) slots.v[i] = init;
    return [slots.v[i], (next) => { slots.v[i] = typeof next === "function" ? next(slots.v[i]) : next; }];
  };
  return { useState, slots };
}

const React = { createElement: element, Fragment: "Fragment" };
const SERIES = ["#0", "#1", "#2", "#3"];

const { CollapseCard, SortTh, sortRows } = loadHelpers()(React.createElement, React, makeUseState().useState, SERIES);

// ── sortRows: 数值排序与空值沉底 ───────────────────────────────────────────

test("sortRows sorts numbers numerically and sinks nulls in both directions", () => {
  const rows = [{ v: 3 }, { v: null }, { v: 1 }, { v: undefined }];
  assert.deepEqual(sortRows(rows, "v", "asc", true).map((r) => r.v), [1, 3, null, undefined]);
  assert.deepEqual(sortRows(rows, "v", "desc", true).map((r) => r.v), [3, 1, null, undefined]);
});

test("sortRows sorts strings lexically without mutating the input", () => {
  const rows = [{ id: "b" }, { id: "a" }];
  const out = sortRows(rows, "id", "asc", false);
  assert.deepEqual(out.map((r) => r.id), ["a", "b"]);
  assert.deepEqual(rows.map((r) => r.id), ["b", "a"], "input array untouched");
});

// ── CollapseCard: 原生 button + aria ───────────────────────────────────────

test("CollapseCard renders a native button with aria-expanded/controls, no role=button div", () => {
  const { useState } = makeUseState();
  const f = new Function("h", "React", "useState", "SERIES",
    CLIENT.slice(CLIENT.indexOf("    function CollapseCard"), CLIENT.indexOf("    /**\n     * A sortable column header."))
    + "\nreturn { CollapseCard };");
  const { CollapseCard: Card } = f(React.createElement, React, useState, SERIES);
  const el = Card({ t: (k) => k, title: "Embeddings", children: [element("div", null, "body")] });
  const text = JSON.stringify(el);
  assert.match(text, /"type":"button"/, "the toggle is a native button");
  assert.match(text, /lcmi-collapse-btn/, "with its own class");
  assert.match(text, /aria-expanded/, "and carries aria-expanded");
  assert.match(text, /aria-controls/, "and aria-controls");
  assert.doesNotMatch(text, /role":"button.*aria-expanded/, "no div-with-role=button remains");
  // Source-level: the old inaccessible pattern must be gone.
  const block = CLIENT.slice(CLIENT.indexOf("    function CollapseCard"), CLIENT.indexOf("    /**\n     * A sortable column header."));
  assert.doesNotMatch(block, /h\('h3', \{ onClick/, "the h3 no longer carries onClick directly");
});

// ── SortTh: aria-sort ──────────────────────────────────────────────────────

test("SortTh carries aria-sort on the th (ascending/descending/none)", () => {
  const th = SortTh({ label: "seq", col: "seq", sort: { col: "seq", dir: "asc" }, onSort: () => {}, numeric: true });
  assert.equal(th.props["aria-sort"], "ascending");
  const thDesc = SortTh({ label: "seq", col: "seq", sort: { col: "seq", dir: "desc" }, onSort: () => {}, numeric: true });
  assert.equal(thDesc.props["aria-sort"], "descending");
  const thIdle = SortTh({ label: "at", col: "at", sort: { col: "seq", dir: "desc" }, onSort: () => {} });
  assert.equal(thIdle.props["aria-sort"], "none");
  assert.equal(thIdle.props.className, undefined, "non-numeric idle th keeps no num class");
});

// ── 渲染契约: obsRows=0 显示未汇总; liveChips 空时独立文案 ─────────────────

test("the app view marks an unloaded values object as unavailable, not configUnset", () => {
  const source = CLIENT;
  assert.match(source, /liveParamsUnavailable/, "the dedicated key exists");
  const appView = source.slice(source.indexOf("    function AppView({ data, t, config }) {"), source.indexOf("    // ── the panel ──"));
  assert.match(appView, /liveChips\.length === 0\n            \/\/ Distinct from configUnset/, "the empty branch is commented as distinct from configUnset");
  assert.doesNotMatch(appView, /liveChips\.length === 0\n            \? h\('div', \{ className: 'lcmi-note' \}, t\('configUnset'\)\)/, "configUnset is not reused for a missing values object");
});


test("TrendLine breaks the line on null days instead of drawing zero", () => {
  const start = CLIENT.indexOf("    function TrendLine(");
  assert.notEqual(start, -1, "TrendLine exists");
  const end = CLIENT.indexOf("\n    /**", start + 10);
  const source = CLIENT.slice(start, end);
  const f = new Function("h", "React", "useState", "SERIES", "const tok = (v) => String(v);\n" + source + "\nreturn { TrendLine };");
  const React2 = { createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(9) }), Fragment: "Fragment" };
  const { TrendLine } = f(React2.createElement, React2, makeUseState().useState, SERIES);
  const data = [
    { label: "12-01", value: 100 },
    { label: "12-02", value: null },
    { label: "12-03", value: 60 },
    { label: "12-04", value: 200 }
  ];
  const el = TrendLine({ data, ariaLabel: "saved/day" });
  const text = JSON.stringify(el);
  // 三个点(12-02 缺失), 两条线段(100 与 60-200 各一段): null 不被画成 0 点。
  const circles = (text.match(/"circle"/g) ?? []).length;
  const polylines = (text.match(/"polyline"/g) ?? []).length;
  assert.equal(circles, 3, "only known days get points, found " + circles);
  assert.equal(polylines, 1, "the run after the gap draws alone; a lone point before it draws no line");
  // A longer series with two multi-point runs: a null day between them yields two segments.
  const el2 = TrendLine({ data: [
    { label: "12-01", value: 100 }, { label: "12-02", value: 90 },
    { label: "12-03", value: null },
    { label: "12-04", value: 60 }, { label: "12-05", value: 200 }
  ], ariaLabel: "saved/day" });
  const seg2 = (JSON.stringify(el2).match(/"polyline"/g) ?? []).length;
  assert.equal(seg2, 2, "a null gap splits the polyline into two segments, found " + seg2);
  assert.match(source, /values\[i\] === null/, "the null branch is explicit");
});


// ── F2: observed 子合计、billedComplete 门控、墙钟秒显示 ────────────────────

function loadUsagePanel() {
  const src = CLIENT;
  const fmt = src.slice(src.indexOf("    /** Compact token count"), src.indexOf("    // ── styles"));
  const up = src.slice(src.indexOf("    function UsagePanel("), src.indexOf("    // ── data ──"));
  const f = new Function("h", "React", "useState", "SERIES", fmt + up + "\nreturn { UsagePanel };");
  const React2 = { createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(9) }), Fragment: "Fragment" };
  return f(React2.createElement, React2, makeUseState().useState, SERIES).UsagePanel;
}

test("UsagePanel shows the observed subtotal as reported-fields, not billed; billed only when complete", () => {
  const UsagePanel = loadUsagePanel();
  const t2 = (k) => k;
  const el = UsagePanel({
    obs: {
      usage: { count: 30, matched: 30, coverage: 1, observed: 160, billed: null, billedComplete: false, input: 100, output: 50, cacheRead: 10, cacheWrite: null, providerTotal: 170, completeness: { rows: 30, billedRows: 0, billedComplete: false, fields: { input: 30, output: 30, cacheRead: 30, cacheWrite: 0, total: 0 } } },
      wall: {}
    },
    t: t2, scopeNote: ""
  });
  const text = JSON.stringify(el);
  assert.match(text, /obsObserved/, "the observed subtotal chip exists");
  assert.match(text, /obsObservedTitle/, "its tooltip says reported fields, not complete billed");
  const billedChip = text.match(/obsBilled.{0,200}/)?.[0] ?? "";
  assert.match(billedChip, /data-unavailable":"true"/, "billed stays unavailable when billedComplete is false, even though the payload might carry a number");
  const cwChip = text.match(/obsCacheWrite.{0,240}/)?.[0] ?? "";
  assert.match(cwChip, /data-unavailable":"true"/, "unreported cacheWrite stays unavailable");
  assert.doesNotMatch(text, /observed[^,]*170/, "the provider total is not silently relabelled as the observed subtotal");
  // billedComplete=true path shows billed.
  const el2 = UsagePanel({
    obs: { usage: { count: 1, matched: 1, coverage: 1, observed: 185, billed: 185, billedComplete: true, input: 100, output: 50, cacheRead: 25, cacheWrite: 10, providerTotal: 170, completeness: { rows: 1, billedRows: 1, billedComplete: true, fields: { input: 1, output: 1, cacheRead: 1, cacheWrite: 1, total: 0 } } }, wall: {} },
    t: t2, scopeNote: ""
  });
  const text2 = JSON.stringify(el2);
  const billed2 = text2.match(/obsBilled.{0,200}/)?.[0] ?? "";
  assert.match(billed2, /data-unavailable":"false"/, "billed renders when billedComplete is true");
});

test("UsagePanel wall chips format SECONDS (ms for sub-0.1s), not percent", () => {
  const UsagePanel = loadUsagePanel();
  const el = UsagePanel({
    obs: { usage: { coverage: 1 }, wall: { prep: { p50: 12, p95: 30, samples: 5 }, commit: { p50: 0.004, p95: 0.09, samples: 5 } } },
    t: (k) => k, scopeNote: ""
  });
  const text = JSON.stringify(el);
  assert.match(text, /12 s \/ 30 s/, "12 s renders as seconds");
  assert.match(text, /4 ms \/ 90 ms/, "0.004 s renders as 4 ms, not 0.00 s");
  assert.doesNotMatch(text, /fmtPct/, "the percent formatter is gone from wall chips");
});

// ── F5: 未知压力不渲染 0% ───────────────────────────────────────────────────

test("Bullet renders a missing share as unavailable with NO fill bar", () => {
  const src = CLIENT;
  const start = src.indexOf("    function Bullet(");
  const end = src.indexOf("\n    /**", start + 10);
  const f = new Function("h", "React", "useState", "SERIES", "const t = (k) => k;\n" + src.slice(start, end) + "\nreturn { Bullet };");
  const React2 = { createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(9) }), Fragment: "Fragment" };
  const { Bullet } = f(React2.createElement, React2, makeUseState().useState, SERIES);
  const unknown = Bullet({ label: "sess", share: null, ariaLabel: "p", t: (k) => k });
  const text = JSON.stringify(unknown);
  assert.match(text, /data-unavailable":"true"/, "the unknown share carries the unavailable marker");
  assert.doesNotMatch(text, /"0%"/, "no 0% is ever printed for a missing share");
  assert.doesNotMatch(text, /lcmi-anim-stacked/, "no fill bar is drawn for an unknown share");
  const zero = Bullet({ label: "sess", share: 0, ariaLabel: "p", t: (k) => k });
  const ztext = JSON.stringify(zero);
  assert.match(ztext, /"0%"/, "a REAL zero share still prints 0%");
  assert.match(ztext, /lcmi-anim-stacked/, "and draws its (zero-width) fill");
  // The AppView call site no longer defaults a missing share to 0.
  const appView = src.slice(src.indexOf("    function AppView({ data, t, config }) {"), src.indexOf("    // ── the panel ──"));
  assert.doesNotMatch(appView, /share: pr\.share \?\? 0/, "perSession share no longer coalesces to 0");
});

// ── F6/F8: 词典化压力注释与 scope 区分标签 ─────────────────────────────────

test("the pressure card note goes through the locale dictionary", () => {
  for (const key of ["pressureNote", "pressureUnknown", "obsScopeFull", "obsScopeRecent", "obsObserved", "obsObservedTitle", "obsCacheWriteUnreported"]) {
    assert.match(CLIENT, new RegExp("        " + key + ":"), "dictionary key exists: " + key);
  }
  const appView = CLIENT.slice(CLIENT.indexOf("    function AppView({ data, t, config }) {"), CLIENT.indexOf("    // ── the panel ──"));
  assert.doesNotMatch(appView, /'% of the compaction threshold; red is over'/, "the hard-coded English note is gone");
  assert.match(appView, /note: t\('pressureNote'\)/, "the note reads the dictionary");
  // Scope labels differ between the two usage cards.
  const session = CLIENT.slice(CLIENT.indexOf("    function SessionView({ data, t }) {"), CLIENT.indexOf("    // ── application view ──"));
  assert.match(session, /obsScopeFull/, "the session usage card is labelled full history");
  assert.match(appView, /obsScopeRecent/, "the app usage card is labelled recent window");
  assert.doesNotMatch(appView, /obsWallScope/, "the ambiguous combined scope note is gone from the app card");
});

// ── F4: usageTotalsOf 已删除 ────────────────────────────────────────────────

test("the unused usageTotalsOf helper is gone from the production client", () => {
  assert.doesNotMatch(CLIENT, /function usageTotalsOf/, "no dead helper in the bundle");
  assert.doesNotMatch(CLIENT, /usageTotalsOf\(/, "no call sites either");
});


test("the cache-write capability note needs observations: rows=0 falls back to no-observations", () => {
  const UsagePanel = loadUsagePanel();
  const t2 = (k) => k;
  // Zero observations: fields.cacheWrite is 0 too, but that must NOT read as
  // "this route never reported cache-write" — an empty sample proves nothing.
  const zeroRows = UsagePanel({
    obs: { usage: { count: 0, matched: 0, coverage: null, observed: null, billed: null, billedComplete: false, input: null, output: null, cacheRead: null, cacheWrite: null, providerTotal: null, completeness: { rows: 0, billedRows: 0, billedComplete: false, fields: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } }, wall: {} },
    t: t2, scopeNote: ""
  });
  const ztext = JSON.stringify(zeroRows);
  assert.match(ztext, /obsNoObservations/, "zero rows render the general no-observations wording");
  assert.doesNotMatch(ztext, /obsCacheWriteUnreported/, "no provider capability claim from an empty sample");
  // Real observations, none with cacheWrite: the capability note is justified.
  const withRows = UsagePanel({
    obs: { usage: { count: 30, matched: 30, coverage: 1, observed: 160, billed: null, billedComplete: false, input: 100, output: 50, cacheRead: 10, cacheWrite: null, providerTotal: 170, completeness: { rows: 30, billedRows: 0, billedComplete: false, fields: { input: 30, output: 30, cacheRead: 30, cacheWrite: 0, total: 0 } } }, wall: {} },
    t: t2, scopeNote: ""
  });
  const wtext = JSON.stringify(withRows);
  assert.match(wtext, /obsCacheWriteUnreported/, "30 observed rows without cacheWrite justify the note");
});


test("checkpoint counts disambiguate recent-window vs full-history scopes (R1)", () => {
  for (const key of ["checkpointsRecent", "colCheckpointsFull"]) {
    assert.match(CLIENT, new RegExp("        " + key + ":"), "dictionary key exists: " + key);
  }
  const appView = CLIENT.slice(CLIENT.indexOf("    function AppView({ data, t, config }) {"), CLIENT.indexOf("    // ── the panel ──"));
  assert.match(appView, /label: t\('checkpointsRecent'\)/, "the headline Stat names the RECENT WINDOW total");
  assert.match(appView, /note: t\('obsScopeRecent'\)/, "and its note states the scope");
  assert.match(appView, /label: t\('colCheckpointsFull'\)/, "the perSession column names the FULL HISTORY count");
  // The plain ambiguous word is no longer reused for either scope in AppView.
  assert.doesNotMatch(appView, /label: t\('checkpoints'\)/, "the ambiguous shared label is gone from the app view");
});

test("each usage-card scope label appears exactly once (R2)", () => {
  const appView = CLIENT.slice(CLIENT.indexOf("    function AppView({ data, t, config }) {"), CLIENT.indexOf("    // ── the panel ──"));
  const session = CLIENT.slice(CLIENT.indexOf("    function SessionView({ data, t }) {"), CLIENT.indexOf("    // ── application view ──"));
  // The scope text travels ONLY through UsagePanel's scopeNote; the Card note
  // slot no longer repeats it.
  assert.match(appView, /h\(Card, \{ title: t\('obsTitle'\) \}, h\(UsagePanel/, "no Card note duplication in the app usage card");
  assert.match(session, /h\(Card, \{ title: t\('obsTitle'\) \}, h\(UsagePanel/, "no Card note duplication in the session usage card");
  const appNotes = (appView.match(/Card, \{[^}]*\bnote: t\('obsScope/g) ?? []).length;
  assert.equal(appNotes, 0, "the app card does not print the scope twice, found " + appNotes);
  // The session card still carries its scope inside the panel.
  assert.match(session, /scopeNote: t\('obsScopeFull'\)/, "session scope shown once inside the panel");
  assert.match(appView, /scopeNote: t\('obsScopeRecent'\)/, "app scope shown once inside the panel");
});

test("charts use distinct encodings: trend for saved/day, bullet for pressure, composition for saved-vs-kept, one column distribution", () => {
  const session = CLIENT.slice(CLIENT.indexOf("    function SessionView({ data, t }) {"), CLIENT.indexOf("    // ── application view ──"));
  assert.match(session, /h\(TrendLine, \{ data: savedDays/, "saved-per-day is a trend line");
  assert.match(session, /h\(Bullet, \{ label: t\('ofThreshold'\), share/, "pressure is a threshold bullet");
  assert.match(session, /h\(CompositionBar, \{/, "saved-vs-kept is a composition bar");
  assert.doesNotMatch(session, /h\(Donut,/, "the donut is replaced by the composition bar");
  const appView = CLIENT.slice(CLIENT.indexOf("    function AppView({ data, t, config }) {"), CLIENT.indexOf("    // ── the panel ──"));
  assert.match(appView, /h\(Bullet, \{\n                    key: pr\.id/, "per-session pressure is bullets");
  assert.doesNotMatch(appView, /h\(BarRows,/, "the bar-row pressure comparison is gone");
  // At most one column distribution across both views: spans.
  const columnUses = (CLIENT.match(/h\(ColumnChart,/g) ?? []).length;
  assert.ok(columnUses <= 1, "at most one ColumnChart use remains, found " + columnUses);
});
