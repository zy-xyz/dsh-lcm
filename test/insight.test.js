// ── the insight surface: analyzers, routes, and the client half ────────────
// The panel lives inside dsh-lcm rather than a second bundle, so its read path is
// part of this package contract: the analyzers must fold a real log, the routes must
// refuse what they claim to refuse, and the client half must be reachable from the
// manifest the Web app reads.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { analyzeApplication, analyzeSession, checkpointDepths, checkpointTree, embeddingCoverage, spanHistogram } from "../src/insight.js";
import { insightRoutes } from "../src/insight.js";
import { resolveConfig } from "../src/tool.js";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const DAY = 86400000;
const T0 = Date.parse("2026-11-13T10:00:00Z");

/**
 * One checkpoint as the engine actually writes it: a `compaction/summary`, then a
 * `user/message` that REPLACES the absorbed range and carries `data.source`.
 *
 * The message is not decoration. `deriveDag` keys its nodes by the MESSAGE seq and
 * `shadowedSeqs` records absorbed MESSAGE seqs, so a fixture with only the summary
 * made every checkpoint look like a root — which is exactly the wrong conclusion this
 * suite once produced ("zero condensations in 268 sessions"; the real count is 87).
 * @param seq - the summary's seq; the message takes seq + 1.
 * @returns the two events, in order.
 */
function checkpoint(seq, time, span, text, extra = {}) {
  return [
    { type: "compaction/summary", seq, time, data: { shadowedSeqs: [seq - 2], shadowedTokenCount: span, summary: [{ type: "text", text }], maxTokens: 4096, ...extra } },
    { type: "user/message", seq: seq + 1, time, data: { message: { role: "user", content: [] }, source: { kind: "checkpoint" } } }
  ];
}

/** Flatten the pairs `checkpoint` returns. */
function log(...parts) {
  return parts.flat(Infinity);
}

test("a checkpoint body is priced and the span is taken from the record", () => {
  // The body is an ESTIMATE (chars / 3.9); the span is what the engine recorded.
  const report = analyzeSession(log(checkpoint(2, T0, 24000, "x".repeat(3900))));
  assert.equal(report.totals.count, 1);
  assert.equal(report.totals.span, 24000, "the span is engine-recorded, not estimated");
  assert.equal(report.totals.kept, 1000, "3900 chars / 3.9");
  assert.equal(report.totals.ratio, 24, "24 000 / 1 000");
});

test("a deterministic body counts as degraded", () => {
  const report = analyzeSession(log(
    checkpoint(2, T0, 1000, "DETERMINISTIC fallback body"),
    checkpoint(4, T0 + 1000, 1000, "(seq 2) a real chronology")
  ));
  assert.equal(report.totals.fallbacks, 1);
  assert.equal(report.totals.fallbackRate, 0.5);
});

test("depth is derived from what each checkpoint absorbed", () => {
  // A condensation cites the SURFACE seqs of earlier checkpoints (their replacement
  // message seqs), which is the identity deriveDag uses.
  const first = checkpoint(2, T0, 1000, "leaf one");   // message seq 3
  const second = checkpoint(4, T0 + 1, 1000, "leaf two"); // message seq 5
  const merged = checkpoint(6, T0 + 2, 2000, "merged", { shadowedSeqs: [3, 5] }); // message seq 7
  const depths = checkpointDepths(log(first, second, merged));
  assert.equal(depths.get(3), 1, "a leaf is depth 1");
  assert.equal(depths.get(5), 1);
  assert.equal(depths.get(7), 2, "a merge of two leaves is depth 2");
});

test("the tree links a condensation to the checkpoints it absorbed", () => {
  // The structure view needs parenthood, not just depth. A condensation absorbs
  // earlier CHECKPOINTS; a leaf absorbs raw messages and only their count survives,
  // because listing 24 000 messages would bury the structure it is meant to explain.
  const first = checkpoint(2, T0, 1000, "leaf one");
  const second = checkpoint(4, T0 + 1, 1000, "leaf two");
  const merged = checkpoint(6, T0 + 2, 2000, "merged", { shadowedSeqs: [3, 5] });
  const tree = checkpointTree(log(first, second, merged));
  assert.equal(tree.total, 3, "three checkpoints");
  assert.equal(tree.roots.length, 1, "the condensation is the only root; the leaves hang under it");
  assert.equal(tree.roots[0].seq, 7, "the root is the replacement MESSAGE seq");
  assert.equal(tree.roots[0].summarySeq, 6, "and the summary seq travels alongside");
  assert.deepEqual(tree.roots[0].children.map((child) => child.seq), [3, 5], "oldest sibling first");
  assert.equal(tree.roots[0].rawMessages, 0, "it absorbed checkpoints, not messages");
});

test("a leaf counts its absorbed messages instead of listing them", () => {
  const events = [
    { type: "user/message", seq: 1, time: T0 },
    { type: "assistant/message", seq: 2, time: T0 + 1 },
    { type: "user/message", seq: 3, time: T0 + 2 },
    ...checkpoint(5, T0 + 3, 900, "(seq 1) done", { shadowedSeqs: [1, 2, 3] })
  ];
  const tree = checkpointTree(events);
  assert.equal(tree.roots.length, 1);
  assert.equal(tree.roots[0].rawMessages, 3, "three messages summarised as a count");
  assert.deepEqual(tree.roots[0].children, [], "and no checkpoint children");
});

test("span buckets keep one oversized leaf from flattening the chart", () => {
  const rows = [
    { span: 5000 }, { span: 8000 }, { span: 20000 }, { span: 30000 }, { span: 200000 }
  ];
  const buckets = spanHistogram(rows);
  assert.deepEqual(buckets.map((b) => b.count), [1, 1, 1, 1, 0, 1]);
  assert.equal(buckets[buckets.length - 1].label, "96k+");
});

test("the profile report survives an unreadable session", () => {
  // One bad log must be a gap in the totals, not a failed panel.
  const app = analyzeApplication([
    { id: "a", report: analyzeSession(log(checkpoint(2, T0, 1000, "x".repeat(390)))), tokens: null, threshold: null },
    { id: "b", report: null, tokens: null, threshold: null }
  ]);
  assert.equal(app.sessions, 2);
  assert.equal(app.unreadable, 1, "the unreadable log is counted, not thrown");
  assert.equal(app.totals.count, 1, "and the readable one still contributes");
});

test("the vector layer is detected from the RESOLVED field name", () => {
  // Measured defect: the panel reported "the vector layer is off" while the layer
  // was on and filling its cache. `resolveVectorConfig` renames the switch — the raw
  // key is `vectorEnabled`, the resolved field is `enabled` — and reading the raw
  // one on a resolved object is silently `undefined`, which is falsy, which reads
  // as "disabled". The idle maintenance pass documents the same trap at its own
  // call site; this pins the read for the panel.
  const resolved = resolveConfig({ vectorEnabled: true, vectorModel: "m", vectorDim: 4 });
  assert.equal(resolved.vectorEnabled, undefined, "the resolved object does NOT carry the raw key");
  assert.equal(resolved.enabled, true, "it carries \"enabled\" instead");

  const source = fs.readFileSync(path.join(ROOT, "src", "insight.js"), "utf8");
  assert.match(source, /resolved\.enabled === true/u, "the panel must read the resolved name");
  assert.doesNotMatch(source, /resolved\.vectorEnabled/u, "and must never read the raw one");
});

test("the routes are built from config and refuse a non-GET", async () => {
  const routes = insightRoutes({ get: () => undefined }, resolveConfig({}));
  // Two read-only views plus the live-config endpoint. The config route accepts a
  // POST on purpose — it is the only writable surface this plugin exposes.
  // One route per view, plus the live-config endpoint, plus the log view.
  assert.equal(routes.length, 4, "one route per view, plus config and logs");
  const config = routes.find((route) => route.path === "/lcm-insight/config");
  assert.notEqual(config, undefined, "the live-config route is registered");
  const app = routes.find((route) => route.path === "/lcm-insight/app");
  assert.notEqual(app, undefined);

  let status = 0;
  let body = "";
  const res = {
    writeHead(code) { status = code; return this; },
    end(payload) { body = payload ?? ""; return this; }
  };
  await app.handler({ method: "POST", url: "/lcm-insight/app", socket: { remoteAddress: "127.0.0.1" } }, res);
  assert.equal(status, 405, "a write method is refused");
  assert.match(body, /GET only/u);
});

test("the session route rejects a malformed id before touching the disk", async () => {
  const routes = insightRoutes({ get: () => undefined }, resolveConfig({}));
  const session = routes.find((route) => route.path === "/lcm-insight/session");
  let status = 0;
  const res = { writeHead(code) { status = code; return this; }, end() { return this; } };
  await session.handler({ method: "GET", url: "/lcm-insight/session?id=../../etc/passwd", socket: { remoteAddress: "127.0.0.1" } }, res);
  assert.equal(status, 400, "a path-shaped id is a bad request, not a file read");
});

test("a non-loopback peer is refused unless the operator opted in", async () => {
  const off = insightRoutes({ get: () => undefined }, resolveConfig({}));
  let status = 0;
  const res = { writeHead(code) { status = code; return this; }, end() { return this; } };
  await off[0].handler({ method: "GET", url: "/lcm-insight/app", socket: { remoteAddress: "10.0.0.7" } }, res);
  assert.equal(status, 403, "the default is loopback-only");

  const on = insightRoutes({ get: () => undefined }, resolveConfig({ allowLanAccess: true }));
  assert.notEqual(on.length, 0, "and the opt-in is a config value, not a code change");
});

test("the manifest exposes the client half the Web app loads", () => {
  // A panel that renders nothing is indistinguishable from a broken one, and this
  // is the one wiring a unit test can check without a browser.
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  assert.equal(manifest.exports["./client"], "./client.js", "the client export must resolve");
  assert.equal(manifest.dsh?.client?.platform, "web");
  assert.ok(manifest.files.includes("client.js"), "and the file must be shipped");
  const source = fs.readFileSync(path.join(ROOT, "client.js"), "utf8");
  assert.match(source, /__ModuleLoader__\.load/u, "a client bundle registers through the module loader");
  // Placement is a design decision worth pinning, and three of the four candidates
  // were rejected on the way here. `conversation.view` is the row that carries
  // 轨迹 / 上下文: a View tab beside them, which is where a per-session report
  // belongs, and its registration is handed `sessionId` by `inject`.
  assert.match(source, /VIEW_SLOT = 'conversation\.view'/u, "the tab registers in the conversation view row");
  assert.match(source, /inject: \(sessionId\) => \(\{ sessionId \}\)/u, "and receives its session from the host");
  assert.doesNotMatch(source, /shell\.overlay/u, "no floating overlay");
  assert.doesNotMatch(source, /conversation\.session\.header\.utilities/u, "no header chip");

  // The sidebar entry is a PAIR. ui-sidebar builds its panel list from
  // `entriesOfSlot("sidebar.panellist")` and selecting a row dispatches `main` by the
  // same id, so an entry alone opens nothing and a panel alone has no row.
  assert.match(source, /ENTRY_SLOT = 'sidebar\.panellist'/u, "the entry registers in the sidebar list");
  assert.match(source, /name: ENTRY_SLOT, id: PLUGIN, order: 30, label:/u,
    "with an id, an order and a label — syncPanels needs all three");
  assert.match(source, /name: PANEL_SLOT, key: PLUGIN/u, "and the panel answers under the same id");
  assert.match(source, /variant: 'panel'/u, "the main panel gets its own full-height root");
  assert.match(source, /variant: 'view'/u, "the tab keeps the flow-layout root");
});

test("embedding coverage is measured against the cache, never inferred", () => {
  // The numbers have to agree with `/lcm-embed status`, which means calling the
  // engine's own collector rather than re-deriving its four filters. A second copy
  // would report coverage for texts the search route never looks up.
  const vector = { model: "test/model", dim: 4, cacheDir: "/nonexistent" };
  // The harness shapes: a user message carries the message AS `data`, an assistant
  // message under `data.message` (dsh-session/lib/index.js:217-232). The fixture used
  // `data.message` for both, which the approximate derive in coverageCandidates
  // happened to accept and the harness's own rules do not.
  const events = [
    { type: "user/message", seq: 1, time: T0, data: { role: "user", id: "u1", content: [{ type: "text", text: "alpha" }] } },
    { type: "assistant/message", seq: 2, time: T0, data: { message: { role: "assistant", content: [{ type: "text", text: "beta" }] } } }
  ];
  // No digests cached: every candidate is pending, and coverage is zero rather than
  // "unknown" — the corpus is known, only the vectors are missing.
  const empty = embeddingCoverage(events, vector, new Set());
  assert.ok(empty.candidates >= 1, "the collector found at least one candidate");
  assert.equal(empty.embedded, 0, "and nothing is cached");
  assert.equal(empty.pending, empty.candidates);
  assert.equal(empty.coverage, 0);

  // With every digest present, coverage is complete. The digest is the text ALONE:
  // the model is now a separate partition key (lcm-x's identity_hash), so switching
  // models no longer orphans every vector.
  const digests = new Set();
  for (const seq of [1, 2]) {
    const message = events[seq - 1].type === "user/message" ? events[seq - 1].data : events[seq - 1].data.message;
    const text = message.content[0].text.slice(0, 4000);
    digests.add(createHash("sha256").update(text, "utf8").digest("hex"));
  }
  const full = embeddingCoverage(events, vector, digests);
  assert.equal(full.embedded, full.candidates, "every candidate found in the cache");
  assert.equal(full.coverage, 1);
});

test("the context is drawn as a node-link graph, not an indented list", () => {
  // The DAG is a graph: one condensation absorbs up to `fanin` siblings. A linear
  // list hides exactly that. This pins the shape of the answer, because "render it as
  // a tree" is how it started and an indented list is the easy thing to regress to.
  const source = fs.readFileSync(path.join(ROOT, "client.js"), "utf8");
  assert.match(source, /function layoutGraph\(roots\)/u, "a layout pass assigns node positions");
  assert.match(source, /function GraphNode\(/u, "nodes are drawn as boxes");
  assert.match(source, /function ContextGraph\(/u, "and the view composes them");

  // Depth on X, leaf order on Y, parents centred on their children — that centring is
  // what makes a merge read as a merge.
  assert.match(source, /depth \* \(NODE\.w \+ NODE\.gapX\)/u, "depth is the horizontal axis");
  assert.match(source, /childRows\[0\] \+ childRows\[childRows\.length - 1\] \) \/ 2|childRows\[childRows\.length - 1\]\) \/ 2/u,
    "a parent is centred on its children");

  // Edges are curves between node ports, not straight lines with no endpoints.
  assert.match(source, /M' \+ x1 \+ ',' \+ y1 \+ ' C'/u, "edges are cubic curves from port to port");

  // The old list rendering must be gone, or both would render.
  assert.doesNotMatch(source, /function TreeRow\(/u, "the indented rows are removed");
  assert.doesNotMatch(source, /lcmi-tree-row/u, "and so is their CSS");
});

test("the narrow viewport gets a compact, depth-paged graph instead of a shrunken SVG", () => {
  // A reader on a phone cannot two-axis scroll a 1000 px drawing to see a fragment of
  // it. Below 560 px the panel keeps a whole-DAG overview, switches depth with one row
  // of chips, and pages a few node cards whose detail opens in place — while the
  // desktop drawing above stays exactly what it was: same layout, same curves, same
  // in-window/absorbed states.
  const source = fs.readFileSync(path.join(ROOT, "client.js"), "utf8");
  assert.match(source, /const MOBILE_PAGE = \d+;/u, "a small page size is declared");
  assert.match(source, /@media \(max-width: 559px\)/u, "one breakpoint governs the switch");
  assert.match(source, /\.lcmi-gdesktop \{ display: none; \}/u, "the wide drawing is hidden there");
  assert.match(source, /\.lcmi-gmobile \{ display: none; \}/u, "and the narrow tree is hidden above it");
  assert.match(source, /className: 'lcmi-gdesktop'/u, "the desktop tree is still rendered");
  assert.match(source, /className: 'lcmi-gmobile'/u, "and so is the narrow one");
  // The narrow main structure is the REAL checkpoint subtree (t11): focus card, real
  // parent above, real children below, sibling paging — never a bar/band stand-in.
  assert.match(source, /function GraphMobileSubtree\(/u, "the subtree is its own component");
  assert.match(source, /function GraphParentPath\(/u, "the real parent chain is its own component");
  assert.match(source, /linked\.parent = placed;/u, "layoutGraph records the real parent edge");
  assert.match(source, /function GraphPager\(/u, "paging is its own component");
  assert.match(source, /'aria-expanded': expanded \? 'true' : 'false'/u, "a card expands in place, not at the foot of the panel");
  assert.match(source, /const childPages = /u, "the page count is computed from the children, not assumed");
  assert.doesNotMatch(source, /lcmi-gmini-col/u, "no column-band stand-in survives");
  // The overview is a picture of the DAG, not a second bar chart: the span/depth
  // distributions already own that encoding, and a second one would read as a third fact.
  assert.equal((source.match(/h\(ColumnChart,/gu) ?? []).length, 1, "still exactly one column chart");
});

test("a DAG with nothing to link is drawn as cards, and a narrow drawing is centred", () => {
  // Measured on the real GUI (1376 px): three roots at d0, no edges, so the node-link
  // layout was one 134 px column inside a 1024 px frame — ~900 px of empty box around
  // three boxes that could still only say "seq / d0 / span".
  const source = fs.readFileSync(path.join(ROOT, "client.js"), "utf8");
  assert.match(source, /function GraphFlatCards\(/u, "the flat fallback is its own component");
  assert.match(source, /const flatDesk = layout\.edges\.length === 0;/u,
    "it is chosen by the absence of edges, which is exactly when a drawing shows nothing");
  assert.match(source, /\.lcmi-graph \{ display: block; margin: 0 auto; \}/u,
    "a drawing narrower than the card is centred instead of pinned to the left");
  assert.match(source, /const NODE = \{ w: 168, h: 52,/u, "the node box is sized for its three labelled rows");
  assert.match(source, /columnLabel: '列'/u, "the mobile chips say COLUMN, not compression layer");
  assert.match(source, /layerPrefix: '压缩第'/u, "and the level reads 压缩第 N 层");
  assert.match(source, /function nodeFacts\(node, t\)/u,
    "every node's numbers go through one labelled list");
  assert.match(source, /t\('absorbedRaw'\) \+ ' ' \+ \(node\.rawMessages \?\? 0\)/u,
    "and the raw-message count is labelled as DIRECTLY absorbed");
  assert.match(source, /compressionDepth: typeof node\.depth === 'number' \? node\.depth : null/u,
    "the engine's compression level is preserved next to the layout column");
  assert.match(source, /function layerText\(node, t\)/u, "with one formatter for it");
  assert.match(source, /function nodeKindKey\(node\)/u, "and one for raw leaf vs rollup");
  // The drawing must not print a bare "saved" figure: it is neither a source size nor a
  // current occupancy, so every number a node shows is labelled.
  const graphSource = source.slice(source.indexOf("    // ── the node graph"), source.indexOf("    // ── session view ──"));
  assert.doesNotMatch(graphSource, /tok\(saved\)/u, "no unlabelled 'saved' number in the graph");
  assert.match(graphSource, /layerText\(node, t\)/u, "the box speaks the engine's level");
  assert.match(source, /localStamp\(node\.at\)/u, "and when it happened, in the reader's zone");
  assert.match(source, /h\('title', null,/u, "with the exact instant on the node's tooltip");
  // The fallback is a DESKTOP decision: the narrow layout keeps its own tree.
  assert.match(source, /className: 'lcmi-gmobile'/u, "the mobile tree still renders");
  assert.match(source, /const MOBILE_PAGE = /u, "and so does its pager");
  assert.match(source, /\.lcmi-gflat-card \{ min-height: 44px; \}/u, "cards meet the 44 px touch floor");
});

test("the surface language follows the host: tokens, one ease, reduced motion", () => {
  // The panel sits inside the host's own chrome, so its colours must come from the
  // host's tokens rather than literals: a hardcoded grey is invisible on one theme
  // and wrong on the other. dsh-context, the reference this was built against, does
  // exactly that — and it also animates, which is the part worth copying carefully.
  const source = fs.readFileSync(path.join(ROOT, "client.js"), "utf8");
  assert.ok((source.match(/var\(--dsw-alias-/g) ?? []).length > 20,
    "structural colour comes from host tokens");

  // Charts animate in, with a positional stagger and one shared easing curve.
  for (const keyframe of ["lcmi-bar-in", "lcmi-donut-in", "lcmi-stacked-in", "lcmi-fade-up"]) {
    assert.match(source, new RegExp("@" + "keyframes " + keyframe), "missing " + keyframe);
  }
  assert.match(source, /--lcmi-ease: cubic-bezier/u, "one easing curve, declared once");

  // Motion is a preference. Without this, a chart that animates on every repaint is
  // an accessibility failure, and the panel re-reads every five seconds.
  assert.match(source, /@media \(prefers-reduced-motion: reduce\)/u, "reduced motion is honoured");
  assert.match(source, /animation: none !important/u, "and it actually disables the animations");
});

test("every component the bundle registers is actually defined", () => {
  // Measured regression: `Panel` was deleted while the `main` registration still
  // referenced it, so the sidebar entry opened nothing and the whole entry looked
  // missing. A bundle can register a name that does not resolve and only fail at
  // render time, in the browser, where no unit test looks.
  const source = fs.readFileSync(path.join(ROOT, "client.js"), "utf8");
  const defined = new Set([
    ...[...source.matchAll(/function ([A-Z][A-Za-z0-9_]*)\s*\(/g)].map((m) => m[1]),
    ...[...source.matchAll(/const ([A-Z][A-Za-z0-9_]*)\s*=\s*(?:function|\()/g)].map((m) => m[1])
  ]);
  const referenced = new Set([...source.matchAll(/h\(([A-Z][A-Za-z0-9_]*)[,\)]/g)].map((m) => m[1]));
  const missing = [...referenced].filter((name) => !defined.has(name) && name !== "Fragment");
  assert.deepEqual(missing, [], "every h(...) target must be a component this bundle defines");
});

test("the client bundle registers under the PACKAGE NAME, which is how the graph keys it", () => {
  // Measured failure: the id was "dsh-lcm/insight", the row reported
  //   web boot: 1 entry did not activate
  //   dsh-lcm: import failed
  // because client-modules builds its graph with `graphRow(packageName, ...)` and
  // resolves "<id>/client" onto that same row. A subpath is not a package name, so
  // the bundle never registered.
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  const source = fs.readFileSync(path.join(ROOT, "client.js"), "utf8");
  const registration = {};
  globalThis.window = { __ModuleLoader__: { load(value) { Object.assign(registration, value); } } };
  try {
    // The bundle is a script, not a module: it registers by running.
    new Function(source)();
  } finally {
    delete globalThis.window;
  }
  assert.equal(registration.id, manifest.name, "the registration id must equal the package name");
  assert.equal(typeof registration.factory, "function", "and the loader calls this factory");

  // The factory's face is what the module system mounts; a missing `apply` is a row
  // that activates and does nothing.
  const stubReact = {
    createElement: () => ({}),
    useState: () => [null, () => {}],
    useEffect: () => {},
    useMemo: (fn) => fn(),
    useCallback: (fn) => fn()
  };
  const face = registration.factory((specifier) => {
    if (specifier === "react") return stubReact;
    throw new Error("unexpected external: " + specifier);
  });
  assert.equal(typeof face.apply, "function", "the face must expose apply");
  assert.ok(Array.isArray(face.inject), "and declare what it injects");
});