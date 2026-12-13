// ── GET /lcm-insight/logs ──────────────────────────────────────────────────
// The route is a VIEW over the store, and it must behave like the rest of this
// surface: loopback-only, GET-only, bounded, and honest about the scope it read.
// The harness is a fake req/res — the installed dispatcher is not part of what this
// file pins, and the handler contract (status + JSON body) is.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { resolveConfig } from "../src/config.js";
import { insightRoutes } from "../src/insight.js";
import { appendLog, DEFAULT_LOG_ENTRIES, MAX_LOG_ENTRIES } from "../src/log-store.js";

function tmpHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "dsh-lcm-logs-route-"));
}

const CTX = { get: () => undefined };

/** Call one route with a query string and a peer address. */
async function call(route, { query = "", method = "GET", peer = "127.0.0.1" } = {}) {
  let status = 0;
  let payload = "";
  const res = {
    writeHead(code) { status = code; return this; },
    end(body) { payload = body ?? ""; return this; }
  };
  await route.handler({ method, url: route.path + query, socket: { remoteAddress: peer } }, res);
  return { status, body: payload === "" ? null : JSON.parse(payload) };
}

function logsRoute(overrides = {}) {
  // The tool row's resolved record, with just the flag this route reads overridden:
  // `allowLanAccess` belongs to the tool config, not to the engine's own resolver.
  const routes = insightRoutes(CTX, { ...resolveConfig({}), ...overrides });
  const route = routes.find((entry) => entry.path === "/lcm-insight/logs");
  assert.notEqual(route, undefined, "the logs route is registered");
  return route;
}

/** Run a body with DSH_HOME pointed at a throwaway directory. */
async function withHome(body) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-lcm-logs-route-"));
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  try {
    await body(home);
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previous;
  }
}

test("the plugin scope answers with the documented envelope", async () => {
  await withHome(async () => {
    appendLog({ scope: "plugin", level: "info", event: "engine/start", message: "loaded" });
    appendLog({ scope: "plugin", level: "warn", event: "route/error", message: "boom", details: { route: "/x" } });
    const { status, body } = await call(logsRoute(), { query: "?scope=plugin" });
    assert.equal(status, 200);
    assert.equal(body.scope, "plugin");
    assert.equal(body.sessionId, null, "the plugin scope has no session");
    assert.equal(Array.isArray(body.entries), true);
    assert.equal(body.entries.length, 2);
    assert.deepEqual(Object.keys(body.entries[0]).filter((key) => ["id", "at", "level", "event", "message"].includes(key)).sort(),
      ["at", "event", "id", "level", "message"], "the documented fields are present");
    assert.equal(body.entries[0].event, "route/error", "newest first");
    assert.equal(body.nextCursor, null, "everything fits, so no cursor");
  });
});

test("the session scope reads one session and requires its id", async () => {
  await withHome(async () => {
    appendLog({ scope: "session", sessionId: "session-a", level: "info", event: "compaction/start", message: "sweep" });
    appendLog({ scope: "session", sessionId: "session-b", level: "info", event: "compaction/start", message: "sweep" });
    const route = logsRoute();

    const ok = await call(route, { query: "?scope=session&id=session-a" });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.scope, "session");
    assert.equal(ok.body.sessionId, "session-a");
    assert.equal(ok.body.entries.length, 1);
    assert.equal(ok.body.entries[0].sessionId, "session-a");

    const missing = await call(route, { query: "?scope=session" });
    assert.equal(missing.status, 400, "a session scope without an id is a bad request");
    assert.match(missing.body.error, /id/u);

    const traversal = await call(route, { query: "?scope=session&id=../../etc/passwd" });
    assert.equal(traversal.status, 400, "a path-shaped id never reaches the disk");

    const badScope = await call(route, { query: "?scope=everything" });
    assert.equal(badScope.status, 400);
  });
});

test("limit is bounded and before pages backwards", async () => {
  await withHome(async () => {
    for (let index = 0; index < 6; index += 1) {
      appendLog({ scope: "plugin", level: "info", event: "e" + index, message: "m" });
    }
    const route = logsRoute();
    const huge = await call(route, { query: "?limit=99999" });
    assert.equal(huge.status, 200);
    assert.ok(huge.body.entries.length <= MAX_LOG_ENTRIES, "the response never exceeds the ceiling");
    assert.equal(huge.body.entries.length, 6);

    const garbage = await call(route, { query: "?limit=abc" });
    assert.equal(garbage.status, 200, "a non-numeric limit is not an error");
    assert.equal(garbage.body.entries.length, Math.min(DEFAULT_LOG_ENTRIES, 6), "it falls back to the default");

    const page = await call(route, { query: "?limit=2" });
    assert.deepEqual(page.body.entries.map((entry) => entry.event), ["e5", "e4"]);
    assert.notEqual(page.body.nextCursor, null);
    const next = await call(route, { query: "?limit=2&before=" + encodeURIComponent(page.body.nextCursor) });
    assert.deepEqual(next.body.entries.map((entry) => entry.event), ["e3", "e2"], "the cursor continues where the page stopped");
  });
});

test("the route is loopback-only and GET-only", async () => {
  await withHome(async () => {
    const route = logsRoute();
    const lan = await call(route, { query: "?scope=plugin", peer: "10.0.0.7" });
    assert.equal(lan.status, 403, "the default is loopback-only");

    const write = await call(route, { method: "POST" });
    assert.equal(write.status, 405);
    assert.match(write.body.error, /GET only/u);

    const lanOptIn = await call(logsRoute({ allowLanAccess: true }), { query: "?scope=plugin", peer: "10.0.0.7" });
    assert.equal(lanOptIn.status, 200, "the opt-in is a config value");
  });
});

// ── the writers ────────────────────────────────────────────────────────────
// The route above is only useful if the engine actually writes. These three tests
// drive the real call sites — the constructor, `applyLive`, `compactPressure` — and
// read the result back through the route, so a wiring that silently stopped logging
// fails here rather than in a panel nobody opened.

test("starting the engine writes one plugin entry", async () => {
  await withHome(async () => {
    // The constructor itself needs a live cordis context (`super(ctx)` publishes a
    // service), so the callable seam is the module function it delegates to.
    const { logStartup } = await import("../src/index.js");
    const { resolveConfig } = await import("../src/config.js");
    assert.notEqual(logStartup(resolveConfig({})), null);
    const { body } = await call(logsRoute(), { query: "?scope=plugin" });
    const start = body.entries.find((entry) => entry.event === "engine/start");
    assert.notEqual(start, undefined, "the constructor records that the row loaded");
    assert.equal(start.level, "info");
    assert.equal(typeof start.details.sweepSeconds, "number", "and the budget it will use");
    assert.equal(typeof start.details.rev, "string");
  });
});

test("a live config write records the KEY names, never the values", async () => {
  await withHome(async () => {
    const live = await import("../src/live.js");
    const off = live.registerLiveConsumer(
      "tool-wiring",
      "vector",
      () => live.hotKeysFor("vector"),
      (patch, options = {}) => {
        const commit = () => {};
        if (options.dryRun === true) return commit;
        commit();
        return undefined;
      },
      () => ({})
    );
    try {
      live.applyLive({ vectorConcurrency: 7 });
      const { body } = await call(logsRoute(), { query: "?scope=plugin" });
      const entry = body.entries.find((candidate) => candidate.event === "config/update");
      assert.notEqual(entry, undefined, "the operator action is recorded");
      assert.deepEqual(entry.details.keys, ["vectorConcurrency"], "the key that moved");
      assert.deepEqual(entry.details.surfaces, ["vector"]);
      assert.equal(JSON.stringify(entry.details).includes("7"), false, "the VALUE is not logged");
    } finally {
      off();
    }
  });
});

test("a compaction pass records its start and its stop reason, with no prose", async () => {
  await withHome(async () => {
    const { default: LcmCompactionEngine } = await import("../src/index.js");
    const { resolveConfig } = await import("../src/config.js");
    const each = 1000;
    const nodes = 20;
    const events = [];
    for (let index = 0; index < nodes; index += 1) {
      events.push({ type: "user/message", seq: index, time: 1, data: { message: { role: "user", content: [{ type: "text", text: "x".repeat(each) }] } } });
    }
    const bySeq = new Map(events.map((event) => [event.seq, event]));
    const state = { total: nodes * each, live: events.map((event) => event.seq) };
    const session = {
      id: "session-log-test",
      events,
      get seq() { return events.length; },
      get surface() { return { nodes: state.live, replaceGeneration: 1 }; },
      eventAt: (seq) => bySeq.get(seq),
      deriveEventMessage: (event) => event?.data?.message ?? null,
      requestHeader: () => ({ config: { provider: "p", model: "m" }, tools: [] })
    };
    // `Object.create` rather than `new`: the constructor publishes a cordis service and
    // needs a live context. Everything this test exercises is a prototype method or a
    // field assigned here, which is the same seam the sweep tests use.
    const engine = Object.create(LcmCompactionEngine.prototype);
    engine.config = resolveConfig({
      contextThresholdRatios: { below128k: 0.05, from128kTo256k: 0.05, from256kTo512k: 0.05, from512k: 0.05 },
      headroomTokens: 1000,
      retainTokens: 1000,
      summaryFloorTokens: 100,
      leafSpanTokens: 10000,
      thresholdFullSweep: true,
      fullSweepMaxPasses: 8,
      fullSweepMaxSeconds: 1,
      fullSweepReserveSeconds: 0,
      fullSweepSoftSeconds: 0,
      fullSweepTargetShare: 1,
      leafEstimateFloorSeconds: 1
    });
    engine.stallBySession = new Map();
    engine.pressureConfigFaults = new Map();
    engine.ctx = {
      tokenMeter: {
        measure: () => ({ nodes: state.live.map((seq) => ({ seq, tokens: each, heuristicTokens: each })), totalTokens: state.total, baseline: { kind: "estimated", tokens: 0 }, surfaceDeltaTokens: 0 }),
        estimateMessage: () => 10
      },
      llm: { resolveModelInfo: async () => ({ context: { contextWindow: 200000 }, defaultMaxTokens: 1000 }) },
      get: () => undefined,
      logger: { info() {}, warn() {} }
    };
    engine.summarizeLeafAhead = async (agent2, start, end) => {
      const seqs = agent2.session.surface.nodes.filter((q) => q >= start && q <= end);
      return { start, end, shadowedSeqs: seqs, prepared: undefined, compiled: {} };
    };
    // The log-pairing contract is the sweep's exit vocabulary, shared by both runners;
    // this fixture's commit stub has no turn enclosure, so the serial runner carries it.
    engine.sweepAtomicBatch = engine.sweepLeafBatch.bind(engine);
    const realNow = Date.now;
    let now = realNow();
    engine.compactRegion = async (start, end) => {
      // 60 s per commit against a 1 s budget: the batch stops after one leaf, which is
      // the partial path this test reads back.
      now += 60000;
      const cut = state.live.findIndex((seq) => seq === start);
      const stop = state.live.findIndex((seq) => seq === end);
      if (cut >= 0 && stop >= cut) state.live = [...state.live.slice(0, cut), ...state.live.slice(stop + 1)];
      state.total = Math.max(0, state.total - 9500);
      return { shadowedSeqs: [start], shadowedRange: { start, end }, shadowedTokenCount: 10000 };
    };
    Date.now = () => now;
    try {
      await engine.compactPressure({ session, options: {} }, session.requestHeader(), undefined, false);
    } finally {
      Date.now = realNow;
    }
    const { body } = await call(logsRoute(), { query: "?scope=session&id=session-log-test" });
    const eventsSeen = body.entries.map((entry) => entry.event);
    assert.ok(eventsSeen.includes("compaction/start"), "the pass is recorded before it runs, got " + JSON.stringify(eventsSeen));
    const stop = body.entries.find((entry) => entry.event === "compaction/partial" || entry.event === "compaction/finish");
    assert.notEqual(stop, undefined, "and so is how it ended");
    assert.equal(stop.details.mode, "sweep");
    assert.equal(typeof stop.details.tokens, "number", "token COUNTS are metadata; the text is not");
    assert.equal(JSON.stringify(stop).includes("xxxx"), false, "no message body reaches the log");
  });
});

test("the plugin feed keeps the session an entry names; the session feed does not borrow it", async () => {
  await withHome(async () => {
    appendLog({ scope: "plugin", sessionId: "session-a", sessionTitle: "Refactor", level: "error", event: "route/error", message: "boom" });
    const plugin = await call(logsRoute(), { query: "?scope=plugin" });
    const entry = plugin.body.entries[0];
    assert.equal(entry.scope, "plugin");
    assert.equal(entry.sessionId, "session-a", "the plugin feed can show WHICH session broke");
    assert.equal(entry.sessionTitle, "Refactor");
    const session = await call(logsRoute(), { query: "?scope=session&id=session-a" });
    assert.equal(session.body.entries.length, 0, "and it is still not filed as a session entry");
  });
});

test("an empty limit is the default, and a rotated cursor is a STALE empty page", async () => {
  await withHome(async () => {
    for (let index = 0; index < 5; index += 1) {
      appendLog({ scope: "plugin", level: "info", event: "e" + index, message: "m" });
    }
    const route = logsRoute();
    // `?limit=` hands the store an empty string; treating it as 0 would answer one row.
    const empty = await call(route, { query: "?limit=" });
    assert.equal(empty.status, 200);
    assert.equal(empty.body.entries.length, 5, "an empty limit uses the default, got " + empty.body.entries.length);
    const spaces = await call(route, { query: "?limit=%20%20" });
    assert.equal(spaces.body.entries.length, 5);

    // The cursor is gone (rotated). The client must be told, not handed the newest page:
    // that is the "load older" loop this pins.
    const stale = await call(route, { query: "?before=long-gone-cursor" });
    assert.equal(stale.status, 200, "a lost cursor is not a client error");
    assert.deepEqual(stale.body.entries, []);
    assert.equal(stale.body.nextCursor, null);
    assert.equal(stale.body.stale, true);
  });
});
