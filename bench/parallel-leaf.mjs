/**
 * Serial vs four-leaf batch on the same session, the same plan and the same
 * stubbed transport latency. Offline: no gateway, no real model.
 *
 * Usage: node bench/parallel-leaf.mjs [leafLatencyMs]
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

process.env.DSH_HOME = mkdtempSync(path.join(tmpdir(), 'lcm-bench-'));

const { Session } = await import('@deepseek-ai/dsh-session');
const { createUserMessage, createAssistantMessage, createSystemMessage } = await import('@deepseek-ai/dsh-llm');
const { Context } = await import('@deepseek-ai/cordis');
const { TokenMeter } = await import('@deepseek-ai/dsh-token-meter');
const { LcmCompactionEngine } = await import('../src/index.js');
const { resolveConfig } = await import('../src/config.js');
const { selectCompactableRanges } = await import('../src/region.js');

const LEAF_MS = Number(process.argv[2] ?? 900);
const T0 = 1790000000000;
const MODEL_SUMMARY = '## 逐字锚点\n- NEEDLE\n## 目标与约束\n- 并行叶摘要';

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function seedFor(turns, filler) {
  const seed = [];
  let seq = 0;
  const push = (event) => { seed.push({ ...event, seq, time: T0 + seq }); seq += 1; };
  push({ type: 'system/message', data: { message: createSystemMessage('system prompt for the bench') }, surfaceOp: 'append' });
  push({ type: 'request/header', data: { header: { config: { provider: 'bench', model: 'bench', maxTokens: 1024 } }, reason: 'initial' } });
  for (let turn = 1; turn <= turns; turn += 1) {
    push({ type: 'turn/start', data: { turn } });
    push({ type: 'user/message', data: createUserMessage({ content: [{ type: 'text', text: 'q' + turn + ' NEEDLE_' + turn + ' ' + 'x'.repeat(filler) }], source: { kind: 'user' } }), surfaceOp: 'append' });
    push({ type: 'step/start', data: { turn, step: 1 } });
    push({ type: 'assistant/message', data: { message: createAssistantMessage({ content: [{ type: 'text', text: 'a' + turn + ' ' + 'y'.repeat(filler) }], source: { kind: 'model', provider: 'bench', model: 'bench' } }), turn, step: 1, stream: [] }, surfaceOp: 'append' });
    push({ type: 'step/end', data: { turn, step: 1 } });
    push({ type: 'turn/end', data: { turn } });
  }
  push({ type: 'turn/start', data: { turn: turns + 1 } });
  push({ type: 'user/message', data: createUserMessage({ content: [{ type: 'text', text: 'open ' + 'z'.repeat(filler) }], source: { kind: 'user' } }), surfaceOp: 'append' });
  return seed;
}

function world() {
  const turns = 40;
  const filler = 600;
  const session = Session.create('bench-' + turns + '-' + filler, seedFor(turns, filler));
  const ctx = new Context();
  const state = { calls: 0, inFlight: 0, maxInFlight: 0, latency: 0 };
  ctx.provide('llm');
  ctx.set('llm', {
    stream(options) {
      state.calls += 1;
      state.inFlight += 1;
      state.maxInFlight = Math.max(state.maxInFlight, state.inFlight);
      return (async function* () {
        try {
          await delay(LEAF_MS);
          yield { type: 'block-start', index: 0, blockType: 'text' };
          yield { type: 'text-delta', index: 0, text: MODEL_SUMMARY };
          yield { type: 'block-end', index: 0, block: { type: 'text', text: MODEL_SUMMARY } };
          yield { type: 'finish', reason: { kind: 'stop' }, replayState: undefined };
        } finally {
          state.inFlight -= 1;
        }
      })();
    },
    imageRequestPricing() { return undefined; },
    async resolveModelInfo() { return { context: { contextWindow: 400_000 }, defaultMaxTokens: 4096 }; }
  });
  ctx.provide('sessions');
  ctx.set('sessions', { flush: async () => undefined });
  const meter = new TokenMeter(ctx, {});
  const measurement = meter.measure(session);
  const retain = 3000;
  const window = Math.max(0, measurement.totalTokens - retain);
  const config = resolveConfig({
    auto: false, thresholdRatio: 0.01, headroomTokens: 1000, retainTokens: retain,
    summaryFloorTokens: 256, leafSpanTokens: Math.max(400, Math.floor(window / 12)),
    condensationFanin: 5, thresholdFullSweep: true, fullSweepMaxPasses: 12,
    fullSweepMaxSeconds: 600, fullSweepSoftSeconds: 0, fullSweepTargetShare: 1
  });
  const engine = new LcmCompactionEngine(ctx, config);
  const agent = { session, options: {}, runMaintenance: (task) => task(new AbortController().signal) };
  return { session, engine, agent, state, config, before: meter.measure(session).totalTokens, meter };
}

async function run(label, extra) {
  const w = world();
  const started = Date.now();
  const result = await w.engine.compactPressure(w.agent, w.session.requestHeader(), undefined, false, extra);
  const wallMs = Date.now() - started;
  const after = w.meter.measure(w.session).totalTokens;
  const commits = w.session.log.filter((e) => e.type === 'compaction/summary').length;
  return { label, wallMs, calls: w.state.calls, maxInFlight: w.state.maxInFlight, before: w.before, after, reclaimed: w.before - after, commits, wrote: result !== null };
}

const serial = await run('serial (force)', { force: true });
const batch = await run('batch (≤4)', {});
const rows = [serial, batch];
console.log('leaf latency = ' + LEAF_MS + ' ms per summary call');
console.log('run            wall    calls  maxInFlight  before   after   reclaimed  commits');
for (const r of rows) {
  console.log(
    r.label.padEnd(14) +
    String(r.wallMs + 'ms').padStart(7) + '  ' +
    String(r.calls).padStart(5) + '  ' +
    String(r.maxInFlight).padStart(11) + '  ' +
    String(r.before).padStart(7) + ' ' +
    String(r.after).padStart(7) + '  ' +
    String(r.reclaimed).padStart(9) + '  ' +
    String(r.commits).padStart(7)
  );
}
console.log('speedup = ' + (serial.wallMs / Math.max(1, batch.wallMs)).toFixed(2) + 'x');
