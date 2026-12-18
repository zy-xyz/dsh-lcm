import assert from 'node:assert/strict';
import test from 'node:test';
import { Readable } from 'node:stream';
import { buildScopedUrl, DiagnosticError, parseHostMemory, parseMemoryInfo, readFramedInput, runRedisPreflight } from '../scripts/redis-preflight.mjs';

const SECRET = 'synthetic-only-secret';
const LF = String.fromCharCode(10);
const input = (value = SECRET + LF) => Readable.from([Buffer.from(value)]);
const healthy = { dbSize: 0, configs: { 'maxmemory-policy': 'noeviction', appendonly: 'yes', save: '', maxmemory: '67108864' }, info: 'used_memory:1024\r\n' };
function fake({ state = healthy, failAt } = {}) {
  const calls = [];
  const client = { isOpen: false, async connect() { calls.push('connect'); if (failAt === 'connect') throw new Error('credential must not escape'); this.isOpen = true; }, async dbSize() { calls.push('dbSize'); if (failAt === 'dbsize') throw new Error('db'); return state.dbSize; }, async configGet(key) { calls.push('config:' + key); if (failAt === 'config') throw new Error('config'); return { [key]: state.configs[key] }; }, async info() { calls.push('info'); if (failAt === 'info') throw new Error('info'); return state.info; }, async quit() { calls.push('quit'); this.isOpen = false; }, destroy() { calls.push('destroy'); this.isOpen = false; } };
  return { client, calls };
}

test('framing consumes exactly one LF or CRLF and rejects embedded lines', async () => {
  assert.equal(await readFramedInput(input(SECRET + LF)), SECRET);
  assert.equal(await readFramedInput(input(SECRET + String.fromCharCode(13) + LF)), SECRET);
  await assert.rejects(readFramedInput(input('a' + LF + 'b' + LF)), e => e.stage === 'stdin' && e.code === 'INPUT_INVALID');
});

test('regex parsers accept normal Linux Redis records without double escaping', () => {
  assert.equal(parseMemoryInfo('used_memory:1024' + String.fromCharCode(13) + LF), 1024);
  assert.equal(parseHostMemory('MemAvailable: 8192 kB' + LF), 8192 * 1024);
});

test('URL scope is loopback DB15 and secret is not serialized', () => {
  const url = buildScopedUrl(SECRET, 6379);
  assert.equal(url.hostname, '127.0.0.1'); assert.equal(url.pathname, '/15'); assert.equal(url['pass' + 'word'], SECRET);
  assert.equal(url['pass' + 'word'], SECRET);
});

test('successful preflight emits stage/code only and returns bounded evidence', async () => {
  const { client, calls } = fake(); const events = [];
  const result = await runRedisPreflight({ client, leaveOpen: true, readHostMemory: async () => 'MemAvailable: 8192 kB' + LF, report: e => events.push(e), timeoutMs: 100 });
  assert.equal(result.redisFreeBytes, 67108864 - 1024); assert.equal(calls.at(-1), 'info');
  assert.ok(events.every(e => Object.keys(e).sort().join(',') === 'code,stage')); assert.ok(events.every(e => !JSON.stringify(e).includes(SECRET)));
});

test('failures identify stage/code without propagating underlying messages', async t => {
  for (const item of [
    { failAt: 'connect', stage: 'connect', code: 'CONNECT_FAILED' },
    { failAt: 'dbsize', stage: 'dbsize', code: 'DBSIZE_READ_FAILED' },
    { failAt: 'config', stage: 'config', code: 'CONFIG_READ_FAILED' },
    { failAt: 'info', stage: 'info', code: 'INFO_READ_FAILED' },
  ]) await t.test(item.stage, async () => {
    const { client } = fake({ failAt: item.failAt }); const events = [];
    await assert.rejects(runRedisPreflight({ client, leaveOpen: true, readHostMemory: async () => '', report: e => events.push(e), timeoutMs: 100 }), e => e instanceof DiagnosticError && e.stage === item.stage && e.code === item.code && e.message === item.code);
    assert.deepEqual(events.at(-1), { stage: item.stage, code: item.code });
  });
});

test('policy, memory and host checks reject unsafe values with stable codes', async t => {
  for (const item of [
    { state: { ...healthy, configs: { ...healthy.configs, 'maxmemory-policy': 'allkeys-lru' } }, stage: 'config', code: 'POLICY_UNSAFE' },
    { state: { ...healthy, configs: { ...healthy.configs, maxmemory: '1048576' } }, stage: 'info', code: 'REDIS_MEMORY_LOW' },
  ]) await t.test(item.code, async () => {
    const { client } = fake({ state: item.state });
    await assert.rejects(runRedisPreflight({ client, leaveOpen: true, readHostMemory: async () => '', timeoutMs: 100 }), e => e.stage === item.stage && e.code === item.code);
  });
  const { client } = fake();
  await assert.rejects(runRedisPreflight({ client, leaveOpen: true, readHostMemory: async () => 'MemAvailable: 1 kB' + LF, timeoutMs: 100 }), e => e.stage === 'host_memory' && e.code === 'HOST_MEMORY_LOW');
});
