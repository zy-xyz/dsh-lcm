/**
 * Manual /compact: what the batch actually buys.
 *
 * Usage: node bench/manual-leaf.mjs [leafLatencyMs]
 *
 * Offline: real Session, real TokenMeter, real commit path; only the model
 * transport is stubbed, at a fixed latency. The serial-equivalent wall is
 * calls x latency, which is what one-at-a-time would have cost.
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

process.env.DSH_HOME = mkdtempSync(path.join(tmpdir(), 'lcm-manual-bench-'));

const { Session } = await import('@deepseek-ai/dsh-session');
const { createUserMessage, createAssistantMessage, createSystemMessage } = await import('@deepseek-ai/dsh-llm');
const { Context } = await import('@deepseek-ai/cordis');
const { TokenMeter } = await import('@deepseek-ai/dsh-token-meter');
const { default: LcmCompactionEngine } = await import('../src/index.js');
const { resolveConfig } = await import('../src/config.js');

const LEAF_MS = Number(process.argv[2] ?? 1000);
const T0 = 1790000000000;
const SUMMARY = '## 逐字锚点\n- NEEDLE_1\n## 目标与约束\n- 手动压缩';
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function seedFor(turns) {
  const seed = []; let seq = 0;
  const push = (e) => { seed.push({ ...e, seq, time: T0 + seq }); seq += 1; };
  push({ type: 'system/message', data: { message: createSystemMessage('sys') }, surfaceOp: 'append' });
  push({ type: 'request/header', data: { header: { config: { provider: 'p', model: 'm', maxTokens: 1024 } }, reason: 'initial' } });
  for (let t = 1; t <= turns; t += 1) {
    push({ type: 'turn/start', data: { turn: t } });
    push({ type: 'user/message', data: createUserMessage({ content: [{ type: 'text', text: 'q' + t + ' NEEDLE_' + t + ' ' + 'x'.repeat(2000) }], source: { kind: 'user' } }), surfaceOp: 'append' });
    push({ type: 'step/start', data: { turn: t, step: 1 } });
    push({ type: 'assistant/message', data: { message: createAssistantMessage({ content: [{ type: 'text', text: 'a' + t + ' ' + 'y'.repeat(2000) }], source: { kind: 'model', provider: 'p', model: 'm' } }), turn: t, step: 1, stream: [] }, surfaceOp: 'append' });
    push({ type: 'step/end', data: { turn: t, step: 1 } });
    push({ type: 'turn/end', data: { turn: t } });
  }
  return seed;
}

const session = Session.create('bench-manual', seedFor(40));
const ctx = new Context();
const state = { calls: 0, inFlight: 0, max: 0 };
ctx.provide('llm');
ctx.set('llm', {
  stream() {
    state.calls += 1; state.inFlight += 1; state.max = Math.max(state.max, state.inFlight);
    return (async function* () {
      try {
        await delay(LEAF_MS);
        yield { type: 'block-start', index: 0, blockType: 'text' };
        yield { type: 'text-delta', index: 0, text: SUMMARY };
        yield { type: 'block-end', index: 0, block: { type: 'text', text: SUMMARY } };
        yield { type: 'finish', reason: { kind: 'stop' }, replayState: undefined };
      } finally { state.inFlight -= 1; }
    })();
  },
  imageRequestPricing() { return undefined; },
  async resolveModelInfo() { return { context: { contextWindow: 200000 }, defaultMaxTokens: 4096 }; }
});
ctx.provide('sessions');
ctx.set('sessions', { flush: async () => undefined });
const meter = new TokenMeter(ctx, {});
const engine = new LcmCompactionEngine(ctx, resolveConfig({ auto: false, retainTokens: 1, leafSpanTokens: 2000 }));
const agent = { session, options: {}, runMaintenance: (task) => task(new AbortController().signal) };
const before = meter.measure(session).totalTokens;
const started = Date.now();
await engine.compactNow(agent, new AbortController().signal, 'cmd-bench');
const wall = Date.now() - started;
const after = meter.measure(session).totalTokens;
const commits = session.log.filter((e) => e.type === 'compaction/summary').length;
console.log('leaf latency ' + LEAF_MS + ' ms');
console.log('calls ' + state.calls + ', maxInFlight ' + state.max + ', commits ' + commits);
console.log('wall ' + wall + ' ms, serial-equivalent ' + state.calls * LEAF_MS + ' ms, speedup ' + ((state.calls * LEAF_MS) / wall).toFixed(2) + 'x');
console.log('tokens ' + before + ' -> ' + after + ' (reclaimed ' + (before - after) + ')');
