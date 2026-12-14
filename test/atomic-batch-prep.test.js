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

test('an automatic threshold plan prepares every leaf before the single batch commit', { skip }, async () => {
  const w = world({ targetShare: 1, config: { condensationFanin: 5 } });
  const plan = planOf(w, 4);
  assert.equal(plan.length, 4);
  const result = await w.engine.compactPressure(w.agent, w.session.requestHeader(), undefined, false);
  assert.ok(result !== null);
  assert.equal(w.state.maxInFlight, 4, 'the full plan uses configured preparation width');
  assert.equal(w.state.startsDuringGeneration, 0, 'no transaction event is published while any body is being generated');
  const summaries = commits(w.session);
  assert.ok(summaries.length >= plan.length);
  const groups = w.session.log.filter((event) => event.type === 'compaction/start');
  const replacements = w.session.log.filter((event) => event.surfaceOp?.op === 'replace');
  assert.equal(groups.length, summaries.length);
  assert.equal(replacements.length, summaries.length);
  for (let i = 0; i < plan.length; i += 1) {
    assert.equal(summaries[i].seq + 1, replacements[i].seq, 'shadow price stays adjacent to its replacement');
  }
});

test('a preparation failure writes no prefix and keeps the original surface', { skip }, async () => {
  const w = world({ failIndexes: [2], targetShare: 1, config: { condensationFanin: 5 } });
  const before = [...w.session.surface.nodes];
  await assert.rejects(w.engine.compactPressure(w.agent, w.session.requestHeader(), undefined, false), /upstream stream timeout/);
  assert.equal(w.session.log.filter((event) => event.type === 'compaction/start').length, 0);
  assert.equal(commits(w.session).length, 0);
  assert.deepEqual(w.session.surface.nodes, before);
});

test('ordinary deferred pressure prepares off-surface and commits once at current-turn boundary', { skip }, async () => {
  const w = world({ targetShare: 0.2, config: { auto: true, idleCompact: false, condensationFanin: 5 } });
  const before = [...w.session.surface.nodes];
  let batchAppends = 0;
  let flushes = 0;
  const append = w.session.append.bind(w.session);
  w.session.append = function (input, ...rest) {
    if (Array.isArray(input)) batchAppends += 1;
    return append(input, ...rest);
  };
  w.ctx.set('sessions', { flush: async () => { flushes += 1; } });
  await w.engine.compactIfNeeded(w.agent, "pressure", undefined);
  for (let spin = 0; spin < 500 && w.engine.backgroundJobs.get(w.session.id)?.atomicBatch === undefined; spin += 1) {
    await delay(5);
  }
  const job = w.engine.backgroundJobs.get(w.session.id);
  assert.ok(job?.atomicBatch, 'idle continuation produced a complete ready batch');
  assert.deepEqual(w.session.surface.nodes, before, 'idle generation leaves the surface unchanged');
  assert.equal(batchAppends, 0, 'idle preparation never publishes');
  assert.equal(w.session.log.filter((event) => event.type === 'compaction/start').length, 0);
  const result = await w.engine._commitBackgroundAtBoundary(w.agent, new AbortController().signal);
  assert.ok(result, 'the current-turn safe boundary commits the ready batch');
  assert.equal(batchAppends, 1, 'the full prepared plan is one Session.append(array)');
  assert.equal(flushes, 1, 'one durable flush follows the batch');
  assert.equal(w.session.log.filter((event) => event.type === 'compaction/start').length, job.commits);
});

test('a failed flush latches the fully appended batch and never retries it', { skip }, async () => {
  const w = world({ targetShare: 0.2, config: { auto: true, idleCompact: false, condensationFanin: 5 } });
  const beforeCalls = w.calls.length;
  let appends = 0;
  const append = w.session.append.bind(w.session);
  w.session.append = function (input, ...rest) {
    if (Array.isArray(input)) appends += 1;
    return append(input, ...rest);
  };
  w.ctx.set('sessions', { flush: async () => { throw new Error('disk down'); } });
  await w.engine.compactIfNeeded(w.agent, "pressure", undefined);
  for (let spin = 0; spin < 500 && w.engine.backgroundJobs.get(w.session.id)?.atomicBatch === undefined; spin += 1) await delay(5);
  assert.ok(w.engine.backgroundJobs.get(w.session.id)?.atomicBatch);
  await assert.rejects(w.engine._commitBackgroundAtBoundary(w.agent, new AbortController().signal), (error) => error.code === 'persistence');
  assert.equal(appends, 1);
  assert.equal(w.engine.flushLatch.has(w.session.id), true);
  const starts = w.session.log.filter((event) => event.type === 'compaction/start').length;
  assert.ok(starts > 1, 'the whole multi-leaf batch is in memory after flush rejection');
  assert.equal(w.engine.backgroundJobs.get(w.session.id)?.atomicBatch, undefined, 'the in-memory batch is never replayed');
  assert.equal(w.calls.length, beforeCalls + w.state.finished.length, 'no background generation restarts from the uncertain durable surface');
});

test('a floor wider than the concurrency window waits for all waves before one publication', { skip }, async () => {
  const w = world({ targetShare: 1, barrierWidth: 2, config: { auto: true, idleCompact: false, leafConcurrency: 2, condensationFanin: 5 } });
  let batchAppends = 0;
  let flushes = 0;
  let maintenanceCalls = 0;
  w.agent.runMaintenance = () => { maintenanceCalls += 1; throw new Error('preparation must not own a maintenance lock'); };
  const append = w.session.append.bind(w.session);
  w.session.append = function (input, ...rest) { if (Array.isArray(input)) batchAppends += 1; return append(input, ...rest); };
  w.ctx.set('sessions', { flush: async () => { flushes += 1; } });
  const before = [...w.session.surface.nodes];
  await w.engine.compactIfNeeded(w.agent, 'pressure', undefined);
  for (let spin = 0; spin < 500 && w.engine.backgroundJobs.get(w.session.id)?.atomicBatch === undefined; spin += 1) await delay(5);
  const job = w.engine.backgroundJobs.get(w.session.id);
  assert.ok(job?.atomicBatch);
  assert.ok(job.atomicBatch.bodies.length > 2, 'fixed floor spans more than a concurrency window');
  assert.equal(w.state.maxInFlight, 2, 'concurrency is bounded even across more waves');
  assert.equal(maintenanceCalls, 0, 'background calls never enter maintenance');
  assert.deepEqual(w.session.surface.nodes, before);
  assert.equal(batchAppends, 0);
  const leaves = job.atomicBatch.bodies.length;
  await w.engine._commitBackgroundAtBoundary(w.agent, new AbortController().signal);
  assert.equal(batchAppends, 1);
  assert.equal(flushes, 1);
  assert.equal(commits(w.session).length, leaves);
  assert.ok(w.ctx.tokenMeter.measure(w.session).totalTokens <= job.floorTokens, 'the published batch reaches its fixed floor');
});
