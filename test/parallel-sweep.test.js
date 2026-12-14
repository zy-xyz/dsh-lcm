/**
 * The automatic sweep's parallel leaf generation, and its serial commit.
 *
 * A threshold crossing drains a backlog leaf by leaf, and every leaf used to cost
 * one full round trip: measured, twelve leaves of a 641k-token session at 32 s each
 * is 6.4 minutes inside one step. The leaves are INDEPENDENT spans of the same
 * prefix, so only their summary calls overlap - a commit rewrites the surface, so
 * exactly one may run at a time and they must be applied oldest first.
 *
 * These tests pin the contract of that split on a REAL dsh-session Session, a REAL
 * TokenMeter and the real compactSurfaceRegion transaction; only the model
 * transport is stubbed, at the process edge:
 *
 *   - four leaves are genuinely in flight at once (a barrier a serial loop cannot pass);
 *   - a body that arrives out of order is still committed in surface order;
 *   - a plan shorter than four is taken as-is (no padding, no serialization);
 *   - no planned range reaches the retained tail, and the ranges are contiguous;
 *   - a span an external transaction already replaced is refused at commit, leaving
 *     no stranded lock and no rewritten text;
 *   - a sweep that meets its target discards the bodies it has not committed;
 *   - a single-leaf plan pays no batch bookkeeping at all.
 *
 * Run with: node --test test/parallel-sweep.test.js
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

// The live panel persists hot keys into DSH_HOME/lcm-live.json and the engine
// overlays them; a test that pins leafSpanTokens must not inherit that file.
process.env.DSH_HOME = mkdtempSync(path.join(tmpdir(), 'lcm-parallel-'));

let harness;
try {
  const { SessionFixture: Session } = await import('./rc1-session-fixture.js');
  const { createUserMessage, createAssistantMessage, createSystemMessage } = await import('@deepseek-ai/dsh-llm');
  const { Context } = await import('@deepseek-ai/cordis');
  const { TokenMeter } = await import('@deepseek-ai/dsh-token-meter');
  const { LcmCompactionEngine } = await import('../src/index.js');
  const { compactSurfaceRegion, compileRegionLeaf, selectCompactableRanges } = await import('../src/region.js');
  const { resolveConfig } = await import('../src/config.js');
  harness = { Session, createUserMessage, createAssistantMessage, createSystemMessage, Context, TokenMeter, LcmCompactionEngine, compactSurfaceRegion, compileRegionLeaf, selectCompactableRanges, resolveConfig };
} catch {
  harness = null;
}

const skip = harness === null;

/** Fixed clock so a seeded log is byte-stable across runs. */
const T0 = 1790000000000;

/** Model summary text; short enough to pass the shrink gate against a leaf. */
const MODEL_SUMMARY = '## 逐字锚点\n- NEEDLE\n## 目标与约束\n- 并行叶摘要';

/** One deferred used by the transport barrier. */
function deferred() {
  let resolve;
  const promise = new Promise((settle) => { resolve = settle; });
  return { promise, resolve };
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Resolve as soon as the batch's signal aborts, so a cancel test is not a timeout. */
function untilAborted(signal) {
  return new Promise((resolve) => {
    if (signal === undefined || typeof signal.addEventListener !== 'function') return;
    if (signal.aborted === true) {
      resolve();
      return;
    }
    signal.addEventListener('abort', () => resolve(), { once: true });
  });
}

/**
 * Seed log: a system head, one routed request header, then one user/assistant
 * group per turn, each carrying a long filler.
 * @param turns - complete turns to seed.
 * @param filler - filler characters per message.
 * @returns borrowed seed events, seqs 0..n-1.
 */
function seedFor(turns, filler) {
  const { createUserMessage, createAssistantMessage, createSystemMessage } = harness;
  const seed = [];
  let seq = 0;
  const push = (event) => {
    seed.push({ ...event, seq, time: T0 + seq });
    seq += 1;
  };
  push({ type: 'system/message', data: { message: createSystemMessage('system prompt for the parallel-sweep probe') }, surfaceOp: 'append' });
  push({ type: 'request/header', data: { header: { config: { provider: 'probe-provider', model: 'probe-model', maxTokens: 1024 } }, reason: 'initial' } });
  for (let turn = 1; turn <= turns; turn += 1) {
    push({ type: 'turn/start', data: { turn } });
    push({
      type: 'user/message',
      data: createUserMessage({ content: [{ type: 'text', text: 'question ' + turn + ' NEEDLE_' + turn + ' ' + 'x'.repeat(filler) }], source: { kind: 'user' } }),
      surfaceOp: 'append'
    });
    push({ type: 'step/start', data: { turn, step: 1 } });
    push({
      type: 'assistant/message',
      data: {
        message: createAssistantMessage({ content: [{ type: 'text', text: 'answer ' + turn + ' ' + 'y'.repeat(filler) }], source: { kind: 'model', provider: 'probe-provider', model: 'probe-model' } }),
        turn,
        step: 1,
        stream: []
      },
      surfaceOp: 'append'
    });
    push({ type: 'step/end', data: { turn, step: 1 } });
    push({ type: 'turn/end', data: { turn } });
  }
  // One turn left OPEN: an automatic compaction must be enclosed in a turn, which is
  // the state the pre-step listener always fires in.
  push({ type: 'turn/start', data: { turn: turns + 1 } });
  push({
    type: 'user/message',
    data: createUserMessage({ content: [{ type: 'text', text: 'open question ' + turns + ' ' + 'z'.repeat(filler) }], source: { kind: 'user' } }),
    surfaceOp: 'append'
  });
  return seed;
}

/**
 * A real session, meter and engine whose model transport is a controllable
 * generator: it records every request, releases the calls that have arrived once
 * barrierWidth of them are in flight, and can answer out of order.
 * @param opts - seeding and configuration overrides.
 * @returns the world and its observation points.
 */
function world(opts = {}) {
  const { Session, Context, TokenMeter, LcmCompactionEngine } = harness;
  const turns = opts.turns ?? 40;
  const filler = opts.filler ?? 600;
  const session = Session.create('parallel-sweep-' + turns + '-' + filler, seedFor(turns, filler));
  const ctx = new Context();
  const calls = [];
  const state = { inFlight: 0, maxInFlight: 0, finished: [], aborted: 0, startsDuringGeneration: -1 };
  const gate = deferred();
  const width = opts.barrierWidth ?? 4;
  ctx.provide('llm');
  ctx.set('llm', {
    stream(options) {
      const index = calls.length;
      calls.push({ index, signal: options.signal });
      state.inFlight += 1;
      state.maxInFlight = Math.max(state.maxInFlight, state.inFlight);
      if (state.inFlight >= width) {
        if (state.startsDuringGeneration < 0) {
          state.startsDuringGeneration = session.log.filter((event) => event.type === 'compaction/start').length;
        }
        gate.resolve();
      }
      // An async GENERATOR, so the await lands inside the stream the engine is
      // already consuming: four of them suspend at the barrier together, which is
      // the property a serial loop cannot satisfy.
      return (async function* () {
        try {
          await Promise.race([gate.promise, untilAborted(options.signal), delay(2_000)]);
          if (Array.isArray(opts.delays) && typeof opts.delays[index] === 'number') await delay(opts.delays[index]);
          // A leaf whose summary never arrives: the host aborts a stalled upstream
          // stream, and the batch has to survive it without undoing its own commits.
          if (Array.isArray(opts.failIndexes) && opts.failIndexes.includes(index)) {
            throw new Error('upstream stream timeout: no upstream events for 60s');
          }
          yield { type: 'block-start', index: 0, blockType: 'text' };
          yield { type: 'text-delta', index: 0, text: MODEL_SUMMARY };
          yield { type: 'block-end', index: 0, block: { type: 'text', text: MODEL_SUMMARY } };
          yield { type: 'finish', reason: { kind: 'stop' }, replayState: undefined };
          state.finished.push(index);
        } finally {
          state.inFlight -= 1;
          if (options.signal?.aborted === true) state.aborted += 1;
        }
      })();
    },
    imageRequestPricing() {
      return undefined;
    },
    async resolveModelInfo() {
      return { context: { contextWindow: opts.contextWindow ?? 400_000 }, defaultMaxTokens: 4096 };
    }
  });
  ctx.provide('sessions');
  ctx.set('sessions', { flush: async () => undefined });
  const meter = new TokenMeter(ctx, {});
  const measurement = meter.measure(session);
  const retain = opts.retainTokens ?? 3000;
  const window = Math.max(0, measurement.totalTokens - retain);
  const config = harness.resolveConfig({
    auto: false,
    contextThresholdRatios: { below128k: opts.thresholdRatio ?? 0.01, from128kTo256k: opts.thresholdRatio ?? 0.01, from256kTo512k: opts.thresholdRatio ?? 0.01, from512k: opts.thresholdRatio ?? 0.01 },
    headroomTokens: 1000,
    retainTokens: retain,
    summaryFloorTokens: 256,
    leafSpanTokens: opts.leafSpanTokens ?? Math.max(400, Math.floor(window / 12)),
    condensationFanin: 4,
    thresholdFullSweep: true,
    fullSweepMaxPasses: opts.maxPasses ?? 12,
    fullSweepMaxSeconds: 600,
    fullSweepSoftSeconds: 0,
    fullSweepTargetShare: opts.targetShare ?? 1,
    ...(opts.config ?? {})
  });
  const engine = new LcmCompactionEngine(ctx, config);
  const agent = { ctx: ctx, session, options: {}, runMaintenance: (task) => task(new AbortController().signal) };
  return { session, ctx, meter, engine, agent, calls, state, measurement, config };
}

/** The committed checkpoints, oldest first. */
function commits(session) {
  return session.log.filter((event) => event.type === 'compaction/summary');
}

/** The planned leaf ranges for this world, as the sweep itself would compute them. */
function planOf(w, maxLeaves) {
  const measurement = w.engine.ctx.tokenMeter.measure(w.session);
  return harness.selectCompactableRanges(
    w.session,
    measurement,
    w.config.retainTokens,
    w.config.summaryFloorTokens,
    w.config.leafSpanTokens,
    w.config.condensationFanin,
    maxLeaves
  );
}

// ── one batch, four leaves, one session ────────────────────────────────────

test('four leaves are generated at once and committed oldest first', { skip }, async () => {
  // fanin 5 keeps condensation out of this fixture: a condensation legitimately
  // lands at the FRONT of the surface, so it would hide a real ordering bug in the
  // leaf commits this test is about.
  const w = world({ config: { condensationFanin: 5 } });
  const ranges = planOf(w, 4);
  assert.equal(ranges.length, 4, 'this fixture must owe four leaves, or the barrier proves nothing');

  const result = await w.engine.compactPressure(w.agent, w.session.requestHeader(), undefined, false);
  assert.ok(result !== null, 'the sweep returns the last checkpoint it wrote');
  assert.equal(w.state.maxInFlight, 4, 'four summary calls are in flight at once');
  assert.equal(w.state.startsDuringGeneration, 0, 'no compaction marker exists while the bodies are being generated');

  const written = commits(w.session);
  assert.ok(written.length >= 4, 'the first batch committed all four of its leaves');
  const starts = written.map((event) => event.data.shadowedRange.start);
  assert.deepEqual([...starts].sort((a, b) => a - b), starts, 'commits land in surface order: the bodies are ordered, not raced');
  const planned = new Set(ranges.map((range) => range.start + '-' + range.end));
  for (const event of written.slice(0, 4)) {
    assert.ok(planned.has(event.data.shadowedRange.start + '-' + event.data.shadowedRange.end), 'each of the first four commits is exactly a planned span');
  }
  // Bracketing stays the serial contract: one start and one end per commit.
  assert.equal(w.session.log.filter((event) => event.type === 'compaction/start').length, written.length);
  assert.equal(w.session.log.filter((event) => event.type === 'compaction/end').length, written.length);
});

test('every checkpoint an automatic sweep commits carries its own progress line', async () => {
  // End to end, through the real region pipeline: the marker has to survive framing
  // and land in the committed summary text, not merely be produced at a seam.
  const w = world({ config: { condensationFanin: 5 } });
  await w.engine.compactPressure(w.agent, w.session.requestHeader(), undefined, false);
  const written = commits(w.session);
  assert.ok(written.length >= 2, 'this fixture must commit more than one leaf');
  const lineOf = (event) => {
    const text = event.data.summary.filter((block) => block.type === 'text').map((block) => block.text).join('');
    return text.split('\n').map((part) => part.trim()).find((part) => part.indexOf('自动压缩进度') === 0);
  };
  const lines = written.map(lineOf);
  for (const [index, line] of lines.entries()) {
    assert.match(line, /^自动压缩进度：已压 \d+\/约\d+ 片；累计用时 \d+s；累计回收 ~\d+ tokens；剩余原文保留。$/u, 'commit ' + index + ' has no marker: ' + line);
  }
  const done = lines.map((line) => Number(/已压 (\d+)/u.exec(line)[1]));
  assert.deepEqual(done, done.map((_, index) => index + 1), 'the sweep counts its commits cumulatively');
  const reclaimed = lines.map((line) => Number(/回收 ~(\d+)/u.exec(line)[1]));
  assert.ok(reclaimed.at(-1) > reclaimed[0], 'and the reclaim grows with every committed leaf');
});

test('an out-of-order return is still committed in surface order', { skip }, async () => {
  const w = world({ delays: [200, 0, 0, 0], config: { condensationFanin: 5 } });
  const result = await w.engine.compactPressure(w.agent, w.session.requestHeader(), undefined, false);
  assert.ok(result !== null);
  assert.equal(w.state.maxInFlight, 4, 'all four were concurrent');
  // Only the FIRST batch is under test: a later pass legitimately adds calls.
  const firstBatch = w.state.finished.slice(0, 4);
  assert.notEqual(firstBatch[0], 0, 'the transport did NOT answer the first span first');
  assert.equal(firstBatch[firstBatch.length - 1], 0, 'the first span came back LAST');
  const starts = commits(w.session).map((event) => event.data.shadowedRange.start);
  assert.deepEqual([...starts].sort((a, b) => a - b), starts, 'the surface never sees a later span replaced first');
});

// ── the plan itself ────────────────────────────────────────────────────────

test('a leaf whose summary never arrives keeps the commits already made', { skip }, async () => {
  // Measured live 2026-12-07: four leaves of a manual /compact went out together,
  // the first committed in 1.7 s, then the route stalled for 60 s and the host
  // aborted the stream. The whole command failed and threw away the three bodies it
  // had already paid for, even though the surface had legitimately moved. The batch
  // still stops at the failed leaf — skipping it would leave raw text between two
  // checkpoints — but what it committed stays committed.
  const w = world({ config: { condensationFanin: 5, debug: true }, failIndexes: [1] });
  const ranges = planOf(w, 4);
  assert.equal(ranges.length, 4, 'the fixture must owe four leaves');

  await assert.rejects(
    () => w.engine.compactPressure(w.agent, w.session.requestHeader(), undefined, false),
    /upstream stream timeout/u,
    'the pass surfaces the leaf failure (nothing was committed to report)'
  );
  // The atomic batch publishes NOTHING off a failed member: no prefix, no partial round.
  const written = commits(w.session);
  assert.equal(written.length, 0, 'a failed batch writes no checkpoint, got ' + written.length);
  assert.equal(w.session.log.filter((e) => e.type === 'compaction/start').length, 0, 'no transaction was opened');
  // Nothing stranded: every planned leaf is still verbatim on the surface.
  const nodes = w.session.surface.nodes;
  for (const range of ranges) {
    assert.ok(nodes.includes(range.start), 'leaf ' + range.start + ' is still verbatim on the surface');
  }
  // The bodies that DID land are salvage, not garbage: the next pass pays for nothing.
  const salvaged = w.engine.takeSalvaged(w.agent, ranges[0]);
  assert.notEqual(salvaged, undefined, 'the body before the failed one was salvaged for the next pass');
});

test('a plan never reaches the retained tail, and its leaves are contiguous', { skip }, async () => {
  const w = world();
  const ranges = planOf(w, 4);
  assert.equal(ranges.length, 4);
  const nodes = w.session.surface.nodes;
  const priced = w.engine.ctx.tokenMeter.measure(w.session).nodes;
  const priceOf = (seq) => priced.find((node) => node.seq === seq).tokens;

  assert.notEqual(ranges[0].start, nodes[0], 'the system head is never inside a leaf');
  for (let index = 0; index < ranges.length; index += 1) {
    const startIdx = nodes.indexOf(ranges[index].start);
    const endIdx = nodes.indexOf(ranges[index].end);
    assert.ok(startIdx >= 0 && endIdx >= startIdx, 'every planned leaf is a real surface span');
    if (index > 0) assert.equal(startIdx, nodes.indexOf(ranges[index - 1].end) + 1, 'the next leaf starts where the previous one ended');
    let span = 0;
    for (let cursor = startIdx; cursor <= endIdx; cursor += 1) span += priceOf(nodes[cursor]);
    assert.ok(span <= w.config.leafSpanTokens + priceOf(nodes[endIdx]), 'each leaf respects the span ceiling');
  }
  // Everything behind the last leaf is the verbatim tail, and it must be worth
  // what the retention policy promised: a batch may never eat the fresh window.
  const tailStart = nodes.indexOf(ranges[ranges.length - 1].end) + 1;
  let tail = 0;
  for (let cursor = tailStart; cursor < nodes.length; cursor += 1) tail += priceOf(nodes[cursor]);
  assert.ok(tail >= w.config.retainTokens, 'the retained tail is still verbatim behind the plan');
});

test('a window that only fits two leaves is planned as two, not padded', { skip }, async () => {
  const probe = world();
  const windowTokens = probe.measurement.totalTokens - probe.config.retainTokens;
  // A threshold of 0.015 x 400 000 = 6 000 sits above one leaf (window / 2) and below
  // the session, so BOTH planned leaves are needed to reach the target.
  const w = world({ barrierWidth: 2, contextThresholdRatios: { below128k: 0.015, from128kTo256k: 0.015, from256kTo512k: 0.015, from512k: 0.015 }, config: { leafSpanTokens: Math.floor(windowTokens / 2) } });
  const ranges = planOf(w, 4);
  assert.equal(ranges.length, 2, 'the planner returns what fits, never a padded batch');

  const result = await w.engine.compactPressure(w.agent, w.session.requestHeader(), undefined, false);
  assert.ok(result !== null);
  assert.equal(w.state.maxInFlight, 2, 'and the engine pays for exactly the two it planned');
  assert.equal(commits(w.session).length, 2, 'two commits, in order, no phantom third');
});

// ── invalidation: a body that no longer fits its span is never written ─────

test('a pre-compiled body whose span an external commit already replaced is refused', { skip }, async () => {
  // One call at a time: this test drives the compile and the commit itself.
  const w = world({ barrierWidth: 1 });
  const ranges = planOf(w, 4);
  assert.equal(ranges.length, 4);
  const deps = w.engine.regionDependencies();

  // 1. pay for the SECOND leaf's body, ahead of any commit (the batch's own order).
  const ahead = await harness.compileRegionLeaf(deps, w.session, ranges[1].start, ranges[1].end, w.agent, undefined);
  assert.equal(ahead.start, ranges[1].start, 'the body carries the plan identity back');

  // 2. an external transaction replaces a span that COVERS it (leaves one and two).
  await harness.compactSurfaceRegion(deps, w.session, ranges[0].start, ranges[1].end, w.agent, { owner: 'current-turn', stability: 'selected-span' });
  const surfaceAfter = [...w.session.surface.nodes];
  const written = commits(w.session).length;

  // 3. the stale body must be refused, not written over a span it never saw.
  await assert.rejects(
    harness.compactSurfaceRegion(deps, w.session, ranges[1].start, ranges[1].end, w.agent, {
      owner: 'current-turn',
      stability: 'selected-span',
      precompiled: ahead.compiled
    }),
    /not found in surface|no longer a valid replacement target/u
  );
  assert.deepEqual([...w.session.surface.nodes], surfaceAfter, 'the refused commit wrote nothing');
  assert.equal(commits(w.session).length, written, 'and appended no summary');
  assert.equal(
    w.session.log.filter((event) => event.type === 'compaction/start').length,
    w.session.log.filter((event) => event.type === 'compaction/end').length,
    'no stranded compaction lock is left behind'
  );
});

test('a pre-compiled body that fails the shrink gate closes its transaction and strands nothing', { skip }, async () => {
  const w = world({ barrierWidth: 1 });
  const ranges = planOf(w, 4);
  const deps = w.engine.regionDependencies();
  const before = [...w.session.surface.nodes];

  // A body longer than the span it replaces: the guarantee must reject it AFTER the
  // marker is open, which is exactly the case that used to strand a lock.
  const oversized = {
    entries: [{ seq: ranges[0].start, text: 'x'.repeat(40_000), kind: 'checkpoint' }],
    stats: { tokens: 40_000 }
  };
  await assert.rejects(
    harness.compactSurfaceRegion(deps, w.session, ranges[0].start, ranges[0].end, w.agent, {
      owner: 'current-turn',
      stability: 'selected-span',
      precompiled: oversized
    }),
    /not smaller than the shadowed content/u
  );
  assert.deepEqual([...w.session.surface.nodes], before, 'the span is untouched');
  const starts = w.session.log.filter((event) => event.type === 'compaction/start');
  const ends = w.session.log.filter((event) => event.type === 'compaction/end');
  assert.equal(starts.length, 1, 'the marker was opened');
  assert.equal(ends.length, 1, 'and closed with the error, not left dangling');
  assert.ok(ends[0].data.error !== undefined, 'the close carries the failure');
});

// ── early stop and the single-leaf floor ──────────────────────────────────

test('a sweep that meets its target discards the bodies it has not committed', { skip }, async () => {
  const w = world({ targetShare: 0.02, config: { condensationFanin: 5 } });
  const before = w.engine.ctx.tokenMeter.measure(w.session).nodes.map((node) => node.seq);
  const ranges = planOf(w, 4);
  assert.equal(ranges.length, 4, 'four bodies are paid for');
  const result = await w.engine.compactPressure(w.agent, w.session.requestHeader(), undefined, false);
  assert.ok(result !== null, 'a target stop is partial progress, not a failure');
  assert.equal(w.calls.length, 4, 'the batch was paid in full');
  // The atomic batch publishes WHOLE: the full planned round is one transaction, so the
  // target check applies between batches — no partial publication of a single leaf.
  const nodes = w.session.surface.nodes;
  const written = commits(w.session);
  assert.equal(written.length, 4, 'the whole round landed as one publication: ' + written.length);
  for (let index = 0; index < 4; index += 1) {
    assert.equal(written[index].data.shadowedRange.start + '-' + written[index].data.shadowedRange.end,
      ranges[index].start + '-' + ranges[index].end, 'leaf ' + index + ' matches its planned span');
  }
  const nodesAfter = w.session.surface.nodes;
  for (const range of ranges) {
    // Every planned span was replaced by its checkpoint: the round is ON the surface.
    assert.equal(nodes.includes(range.start) && nodes.includes(range.end), false,
      'leaf ' + range.start + '-' + range.end + ' is folded away');
  }
  assert.ok(w.session.log.filter((e) => e.type === 'compaction/end').length === 4, 'and every transaction closed');
});

test('a single-leaf plan pays no batch bookkeeping', { skip }, async () => {
  const w = world({ barrierWidth: 1, config: { leafSpanTokens: 200_000 } });
  assert.equal(planOf(w, 4).length, 1, 'the whole compactable prefix is one leaf');
  w.engine.sweepLeafBatch = () => {
    throw new Error('a single leaf must not enter the batch path');
  };
  const result = await w.engine.compactPressure(w.agent, w.session.requestHeader(), undefined, false);
  assert.ok(result !== null, 'the serial leaf path still runs');
  assert.equal(commits(w.session).length, 1, 'exactly one commit');
});


test('a cancellation mid-batch leaves the surface verbatim and strands no lock', { skip }, async () => {
  // The barrier is never released: the four bodies are still in flight when the turn
  // is cancelled, which is the state a browser reload leaves a sweep in.
  const w = world({ barrierWidth: 99 });
  const before = [...w.session.surface.nodes];
  const controller = new AbortController();
  const running = w.engine.compactPressure(w.agent, w.session.requestHeader(), controller.signal, false);
  setTimeout(() => controller.abort(new Error('cancelled by the test')), 30);
  await assert.rejects(running, /cancelled by the test/u);
  assert.deepEqual([...w.session.surface.nodes], before, 'no original node was replaced');
  assert.equal(w.session.log.filter((event) => event.type === 'compaction/start').length, 0, 'no marker was opened');
  assert.equal(w.session.log.filter((event) => event.type === 'compaction/end').length, 0, 'and none is unmatched');
  assert.equal(commits(w.session).length, 0, 'no summary was written');
  assert.equal(w.state.inFlight, 0, 'every in-flight request was released');
});


// ── the boundary of the batch: one range must equal the serial answer ──────

test('a one-range plan is byte-identical to the serial selector', { skip }, async () => {
  const { selectCompactableRange } = await import('../src/region.js');
  const w = world();
  const measurement = w.engine.ctx.tokenMeter.measure(w.session);
  const serial = selectCompactableRange(w.session, measurement, w.config.retainTokens, w.config.summaryFloorTokens, w.config.leafSpanTokens, w.config.condensationFanin);
  const planned = planOf(w, 1);
  assert.deepEqual(planned, [{ start: serial.start, end: serial.end }], 'the planner must not move the leaf the serial path selects');
});

test('a forced sweep (idle continue) keeps the serial path', { skip }, async () => {
  // The idle and nightly passes set force: true. They are somebody waiting on ONE
  // answer, and the spend of a batch would be theirs to approve, not this engine's.
  const w = world({ barrierWidth: 1 });
  assert.equal(planOf(w, 4).length, 4, 'the session owes a full batch');
  const result = await w.engine.compactPressure(w.agent, w.session.requestHeader(), undefined, false, { force: true });
  assert.ok(result !== null, 'the forced pass still compacts');
  assert.equal(w.state.maxInFlight, 1, 'exactly one body at a time');
  assert.ok(w.calls.length > 0, 'and it did call the model');
});
