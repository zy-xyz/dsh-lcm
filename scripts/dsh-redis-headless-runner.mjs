#!/usr/bin/env node
// The repeatable mode is offline. The real-profile mode is reserved for t48.
import assert from 'node:assert/strict';
import { spawnSync, spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { createRequire } from 'node:module';
import { createHash, randomUUID } from 'node:crypto';
import {
  cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statfsSync,
  rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { freemem, tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runRedisPreflight } from './redis-preflight.mjs';
import { assertDependencyIntegrity } from './redis-staging-integrity.mjs';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const marker = 'I_AUTHORIZE_THE_SINGLE_T48_RUNTIME_ATTEMPT';
const args = process.argv.slice(2);
const isWorker = args[0] === '--worker';
const isSelfTest = args.length === 1 && args[0] === '--self-test';
const isFinalRun = args.length === 1 && args[0] === '--run-final-once';

function assertSafeRoot(root) {
  const absolute = path.resolve(root);
  if (!path.isAbsolute(root) || absolute === path.parse(absolute).root || !path.basename(absolute).startsWith('dsh-lcm-final-')) {
    throw new Error('Refusing cleanup: runner does not own this temporary root');
  }
  return absolute;
}

function assertRc3(dependencyRoot, pluginPackage = path.join(repo, 'package.json')) {
  const dshPackage = path.join(dependencyRoot, '@deepseek-ai', 'dsh', 'package.json');
  const dsh = JSON.parse(readFileSync(dshPackage, 'utf8'));
  const plugin = JSON.parse(readFileSync(pluginPackage, 'utf8'));
  assert.equal(dsh.version, '0.3.0-rc.3', `Expected DSH 0.3.0-rc.3 at ${dshPackage}`);
  for (const peer of [
    '@deepseek-ai/dsh-compaction', '@deepseek-ai/dsh-llm', '@deepseek-ai/dsh-session',
    '@deepseek-ai/dsh-token-meter', '@deepseek-ai/dsh-tools', '@deepseek-ai/dsh-util-values',
  ]) {
    const range = plugin.peerDependencies?.[peer] ?? '';
    assert.ok(range.split('||').some(term => term.trim() === '0.3.0-rc.3'), `${peer} peer range must explicitly admit RC3`);
    const installed = JSON.parse(readFileSync(path.join(dependencyRoot, peer, 'package.json'), 'utf8'));
    assert.equal(installed.version, '0.3.0-rc.3', `${peer} must be the installed RC3 package`);
  }
  return { dshVersion: dsh.version, pluginVersion: plugin.version };
}

function workerEnvironment(root, dependencyRoot, port, url, prefix) {
  const hostBytes = process.env.DSH_FINAL_REDIS_HOST_AVAILABLE_BYTES;
  return { PATH: process.env.PATH || '/usr/bin:/bin', DSH_FINAL_WORKER: '1', DSH_TEMP_ROOT: root, DSH_RC3_NODE_MODULES: dependencyRoot, DSH_LCM_REDIS_URL: url || `redis://127.0.0.1:${port}/1`, DSH_TEST_REDIS_PREFIX: prefix || 'dsh-lcm:acceptance:offline:', ...(hostBytes ? { DSH_FINAL_REDIS_HOST_AVAILABLE_BYTES: hostBytes } : {}) };
}

function forceRedisDisconnect(client) {
  for (const method of ['destroy', 'disconnect']) {
    if (typeof client?.[method] !== 'function') continue;
    try { Promise.resolve(client[method]()).catch(() => {}); return; } catch {}
  }
}

async function closeRedisClientBounded(client, { timeoutMs = 1500, label = 'Redis client' } = {}) {
  if (!client) return;
  let timer;
  let result;
  const quit = Promise.resolve().then(() => client.quit()).then(() => ({ kind: 'closed' }), error => ({ kind: 'error', error }));
  try {
    result = await Promise.race([quit, new Promise(resolve => { timer = setTimeout(() => resolve({ kind: 'timeout' }), timeoutMs); })]);
  } finally { clearTimeout(timer); }
  if (result.kind === 'closed') return;
  forceRedisDisconnect(client);
  if (result.kind === 'error') throw result.error;
  const error = new Error(`${label} quit timed out after ${timeoutMs}ms; forced disconnect`);
  error.code = 'REDIS_QUIT_TIMEOUT';
  throw error;
}

async function cleanupRedisPrefixBounded(client, prefix, { timeoutMs = 5000 } = {}) {
  assert.match(prefix, /^dsh-lcm:acceptance:[a-f0-9-]+:$/u, 'cleanup requires the supervisor-generated random prefix');
  let timer;
  let expired = false;
  const timeoutError = new Error(`Supervisor Redis prefix cleanup timed out after ${timeoutMs}ms; prefix residue risk remains`);
  timeoutError.code = 'REDIS_PREFIX_CLEANUP_TIMEOUT';
  const checkActive = () => { if (expired) throw timeoutError; };
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => { expired = true; forceRedisDisconnect(client); reject(timeoutError); }, timeoutMs); });
  const cleanup = (async () => {
    if (!client.isOpen) await client.connect();
    checkActive();
    const before = await client.dbSize();
    checkActive();
    const candidates = await client.keys(`${prefix}*`);
    checkActive();
    const keys = [...new Set(candidates.filter(key => typeof key === 'string' && key.startsWith(prefix)))];
    // Never trust even the client's key list to authorize a prefix-external DEL.
    const deleted = keys.length ? await client.del(keys) : 0;
    checkActive();
    assert.equal(deleted, keys.length, 'DEL count must match the runner-owned prefix keys');
    const after = await client.dbSize();
    checkActive();
    assert.equal(after, before - keys.length, 'prefix cleanup DBSIZE delta must match only the scoped keys');
    const remaining = await client.keys(`${prefix}*`);
    checkActive();
    assert.deepEqual(remaining.filter(key => typeof key === 'string' && key.startsWith(prefix)), [], 'runner-prefix keys remain after cleanup');
    return { removed: keys.length, dbSizeBefore: before, dbSizeAfter: after };
  })();
  try { return await Promise.race([cleanup, timeout]); }
  finally { clearTimeout(timer); }
}

async function recoverSupervisorPrefix(createClient, url, prefix, { timeoutMs = 5000, quitTimeoutMs = 1500 } = {}) {
  testRedisUrl(url);
  const client = createClient({ url, socket: { connectTimeout: 2000, reconnectStrategy: false } });
  client.on('error', () => {});
  let result, failure;
  try { result = await cleanupRedisPrefixBounded(client, prefix, { timeoutMs }); }
  catch (error) { failure = error; }
  finally {
    try { if (client.isOpen) await closeRedisClientBounded(client, { timeoutMs: quitTimeoutMs, label: 'supervisor cleanup client' }); }
    catch (error) { failure ??= error; }
  }
  if (failure) throw failure;
  return result;
}

async function finishSupervisorCleanup(primaryFailure, { recoverPrefix, stopTunnel, stopRedis, removeRoot, report }) {
  let cleanupFailure;
  for (const [label, action] of [
    ['REMOTE PREFIX RESIDUE RISK', recoverPrefix],
    ['Owned tunnel cleanup failed', stopTunnel],
    ['Owned Redis cleanup failed', stopRedis],
    ['Owned temporary tree cleanup failed', removeRoot],
  ]) {
    if (!action) continue;
    try { await action(); }
    catch (error) { cleanupFailure ??= error; report(label, error); }
  }
  if (primaryFailure) throw primaryFailure;
  if (cleanupFailure) throw cleanupFailure;
}

async function stopOwnedProcessBounded(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  await new Promise((resolve, reject) => {
    let termTimer, killTimer;
    const finish = error => { clearTimeout(termTimer); clearTimeout(killTimer); child.removeListener('exit', exited); error ? reject(error) : resolve(); };
    const exited = () => finish();
    const signal = name => { try { process.kill(-child.pid, name); } catch (error) { if (error?.code !== 'ESRCH') throw error; } };
    child.once('exit', exited);
    try {
      signal('SIGTERM');
      termTimer = setTimeout(() => {
        try { signal('SIGKILL'); } catch (error) { finish(error); return; }
        killTimer = setTimeout(() => finish(new Error('Owned process exit unconfirmed after SIGKILL')), 1000);
      }, 3000);
    } catch (error) { finish(error); }
  });
}

function preserveFailure(primary, cleanupFailure) {
  if (primary) {
    if (cleanupFailure) console.error('supplemental cleanup failure:', cleanupFailure?.stack || String(cleanupFailure));
    throw primary;
  }
  if (cleanupFailure) throw cleanupFailure;
}

function testRedisUrl(value) {
  let parsed;
  try { parsed = new URL(value); } catch { throw new Error('Invalid dedicated Redis URL'); }
  const db = Number(parsed.pathname.slice(1));
  if (!['redis:', 'rediss:'].includes(parsed.protocol) || parsed.hostname !== '127.0.0.1' || !parsed.port || !/^\/[1-9]\d*$/u.test(parsed.pathname) || !Number.isSafeInteger(db) || db > 15 || parsed.search || parsed.hash) throw new Error('Dedicated tunneled Redis must use 127.0.0.1:<port>/<dedicated-db-1..15>');
  return parsed;
}

function finalTunnelLauncher() {
  const configured = process.env.DSH_FINAL_REDIS_TUNNEL_LAUNCHER;
  if (!configured || !path.isAbsolute(configured) || !existsSync(configured)) throw new Error('A dedicated foreground DSH_FINAL_REDIS_TUNNEL_LAUNCHER is required for designated FNOS Redis');
  return configured;
}


function assertWorkerSuccess(child) {
  if (child.error) throw child.error;
  assert.equal(child.signal, null, 'profile worker must shut down gracefully');
  assert.equal(child.status, 0, 'all runtime assertions and cleanup must pass');
  assert.match(child.stdout || '', /PASS awaited profile shutdown returned/u);
  assert.match(child.stdout || '', /PASS worker scenarios complete/u);
  assert.match(child.stdout || '', /PASS Redis cleanup:/u);
}

function sourceFingerprint() {
  const hash = createHash('sha256');
  const append = relative => {
    const absolute = path.join(repo, relative);
    const entries = readdirSync(absolute, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) { const next = path.join(relative, entry.name); if (entry.isDirectory()) append(next); else if (entry.isFile()) hash.update(next).update('\0').update(readFileSync(path.join(repo, next))).update('\0'); }
  };
  for (const file of ['package.json', 'cordis.patch.yml', 'scripts/dsh-redis-headless-runner.mjs', 'scripts/redis-preflight.mjs', 'scripts/redis-staging-integrity.mjs']) hash.update(file).update('\0').update(readFileSync(path.join(repo, file))).update('\0');
  append('src'); append('gate');
  return hash.digest('hex');
}

async function offlineSelfTest() {
  assert.equal(assertSafeRoot(path.join(tmpdir(), 'dsh-lcm-final-self-test')), path.join(tmpdir(), 'dsh-lcm-final-self-test'));
  for (const unsafe of ['', '/', path.resolve(tmpdir(), 'ordinary-temp')]) assert.throws(() => assertSafeRoot(unsafe));
  const fixture = mkdtempSync(path.join(tmpdir(), 'dsh-lcm-runner-selftest-'));
  try {
    const root = path.join(fixture, 'node_modules');
    const peers = ['dsh-compaction', 'dsh-llm', 'dsh-session', 'dsh-token-meter', 'dsh-tools', 'dsh-util-values'];
    mkdirSync(path.join(root, '@deepseek-ai'), { recursive: true });
    mkdirSync(path.join(root, '@deepseek-ai', 'dsh'), { recursive: true });
    writeFileSync(path.join(root, '@deepseek-ai', 'dsh', 'package.json'), JSON.stringify({ version: '0.3.0-rc.3' }));
    const peerRanges = Object.fromEntries(peers.map(name => [`@deepseek-ai/${name}`, '0.3.0-rc.2 || 0.3.0-rc.3']));
    for (const peer of peers) { mkdirSync(path.join(root, '@deepseek-ai', peer), { recursive: true }); writeFileSync(path.join(root, '@deepseek-ai', peer, 'package.json'), JSON.stringify({ version: '0.3.0-rc.3' })); }
    const pluginPackage = path.join(fixture, 'plugin-package.json');
    writeFileSync(pluginPackage, JSON.stringify({ version: 'test', peerDependencies: peerRanges }));
    assert.equal(assertRc3(root, pluginPackage).dshVersion, '0.3.0-rc.3');
    writeFileSync(pluginPackage, JSON.stringify({ version: 'test', peerDependencies: { ...peerRanges, '@deepseek-ai/dsh-tools': '0.3.0-rc.2' } }));
    assert.throws(() => assertRc3(root, pluginPackage), /explicitly admit RC3/u);
  } finally { rmSync(fixture, { recursive: true, force: true }); }
  assert.equal(isFinalRun, false);
  assert.equal(isWorker, false);
  assert.equal(process.env.DSH_FINAL_ACCEPTANCE, undefined, 'self-test does not accept final-run authorization');
  const env = workerEnvironment('/tmp/dsh-lcm-final-simulation', '/offline/node_modules', 12345);
  assert.deepEqual(Object.keys(env).sort(), ['DSH_FINAL_WORKER', 'DSH_LCM_REDIS_URL', 'DSH_RC3_NODE_MODULES', 'DSH_TEMP_ROOT', 'DSH_TEST_REDIS_PREFIX', 'PATH']);
  assert.equal(env.DSH_LCM_REDIS_URL, 'redis://127.0.0.1:12345/1');
  assert.equal(testRedisUrl('redis://127.0.0.1:12345/14').pathname, '/14');
  for (const unsafeUrl of ['redis://10.0.0.1:6379/14', 'redis://127.0.0.1:6379/0', 'redis://127.0.0.1:6379/16']) assert.throws(() => testRedisUrl(unsafeUrl));
  for (const result of [
    { signal: null, status: 0, stdout: '' },
    { signal: null, status: 0, stdout: 'PASS awaited profile shutdown returned\nPASS worker scenarios complete' },
    { signal: 'SIGKILL', status: null, stdout: 'PASS worker scenarios complete' },
    { signal: null, status: 1, stdout: 'PASS awaited profile shutdown returned\nPASS worker scenarios complete' },
  ]) assert.throws(() => assertWorkerSuccess(result));
  assertWorkerSuccess({ signal: null, status: 0, stdout: 'PASS awaited profile shutdown returned\nPASS worker scenarios complete\nPASS Redis cleanup:' });
  let forced = 0;
  await assert.rejects(closeRedisClientBounded({ quit: () => new Promise(() => {}), destroy: () => { forced++; } }, { timeoutMs: 5, label: 'self-test Redis client' }), error => error.code === 'REDIS_QUIT_TIMEOUT');
  assert.equal(forced, 1, 'hung quit must force-disconnect exactly once');
  let rejectionDisconnected = false;
  const quitFailure = new Error('fixture quit failure');
  await assert.rejects(closeRedisClientBounded({ quit: () => Promise.reject(quitFailure), disconnect: () => { rejectionDisconnected = true; } }, { timeoutMs: 50 }), error => error === quitFailure);
  assert.equal(rejectionDisconnected, true, 'failed quit is force-disconnected while original error is retained');
  const originalFailure = new Error('fixture operation root cause');
  assert.throws(() => preserveFailure(originalFailure), error => error === originalFailure);
  let closedCleanly = false;
  await closeRedisClientBounded({ quit: async () => { closedCleanly = true; }, destroy: () => { throw new Error('must not destroy a gracefully closed client'); } }, { timeoutMs: 50 });
  assert.equal(closedCleanly, true);
  const fakeKeys = new Set(['dsh-lcm:acceptance:deadbeef-1234-5678-9abc-def012345678:owned:a', 'dsh-lcm:acceptance:deadbeef-1234-5678-9abc-def012345678:owned:b', 'foreign:keep']);
  const fakeDb = { isOpen: true, async connect() { this.isOpen = true; }, async dbSize() { return fakeKeys.size; }, async keys(pattern) { const prefix = pattern.slice(0, -1); return [...fakeKeys].filter(key => key.startsWith(prefix)); }, async del(keys) { for (const key of keys) fakeKeys.delete(key); return keys.length; }, async quit() { this.isOpen = false; }, destroy() { this.isOpen = false; } };
  const fakePrefix = 'dsh-lcm:acceptance:deadbeef-1234-5678-9abc-def012345678:';
  const killedWorker = { signal: 'SIGKILL', status: null, stdout: 'worker wrote fixture keys then was killed' };
  assert.throws(() => assertWorkerSuccess(killedWorker));
  const cleanupOrder = [];
  const workerRootCause = new Error('fixture worker SIGKILL after writes');
  await assert.rejects(finishSupervisorCleanup(workerRootCause, {
    recoverPrefix: async () => { cleanupOrder.push('remote-prefix'); return cleanupRedisPrefixBounded(fakeDb, fakePrefix, { timeoutMs: 100 }); },
    stopTunnel: async () => { cleanupOrder.push('tunnel'); },
    stopRedis: async () => { cleanupOrder.push('redis'); },
    removeRoot: async () => { cleanupOrder.push('root'); },
    report: () => {},
  }), error => error === workerRootCause);
  assert.deepEqual(cleanupOrder, ['remote-prefix', 'tunnel', 'redis', 'root'], 'failed-worker recovery runs before transport and local cleanup');
  assert.deepEqual([...fakeKeys], ['foreign:keep'], 'supervisor cleanup must preserve prefix-external data');
  const failedCleanupOrder = [];
  const residueRiskReports = [];
  const remoteCleanupFailure = new Error('offline injected remote cleanup timeout; prefix residue risk remains');
  await assert.rejects(finishSupervisorCleanup(workerRootCause, {
    recoverPrefix: async () => { failedCleanupOrder.push('remote-prefix'); throw remoteCleanupFailure; },
    stopTunnel: async () => { failedCleanupOrder.push('tunnel'); },
    stopRedis: async () => { failedCleanupOrder.push('redis'); },
    removeRoot: async () => { failedCleanupOrder.push('root'); },
    report: (label, error) => residueRiskReports.push([label, error]),
  }), error => error === workerRootCause);
  assert.deepEqual(failedCleanupOrder, ['remote-prefix', 'tunnel', 'redis', 'root'], 'local cleanup continues after remote recovery failure');
  assert.equal(residueRiskReports[0]?.[0], 'REMOTE PREFIX RESIDUE RISK');
  assert.equal(residueRiskReports[0]?.[1], remoteCleanupFailure);
  let timedOutDisconnects = 0;
  await assert.rejects(cleanupRedisPrefixBounded({ isOpen: true, dbSize: () => new Promise(() => {}), keys: async () => [], del: async () => {}, destroy() { timedOutDisconnects++; } }, fakePrefix, { timeoutMs: 5 }), error => error.code === 'REDIS_PREFIX_CLEANUP_TIMEOUT' && /residue risk remains/u.test(error.message));
  assert.equal(timedOutDisconnects, 1, 'timed-out remote cleanup must force-disconnect');
  console.log('PASS offline gates: cleanup timeout forces disconnect and preserves quit error');
}

async function freeLoopbackPort() {
  const server = createServer();
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return port;
}

function finalRedisLauncher() {
  const configured = process.env.DSH_FINAL_REDIS_LAUNCHER;
  if (configured) {
    if (!path.isAbsolute(configured) || !existsSync(configured)) throw new Error('DSH_FINAL_REDIS_LAUNCHER must be an existing absolute path to the dedicated foreground launcher');
    return { command: configured, configured: true };
  }
  const version = spawnSync('redis-server', ['--version'], { encoding: 'utf8' });
  if (version.status !== 0) throw new Error('No dedicated Redis provider: install/provide redis-server or explicitly inject a disposable foreground launcher');
  return { command: 'redis-server', configured: false };
}

function finalRedisAddress() {
  const configured = process.env.DSH_FINAL_REDIS_ADDRESS;
  if (configured === undefined || configured === '') return { host: '127.0.0.1', port: undefined };
  const match = configured.match(/^(127\.0\.0\.1):(\d{1,5})$/u);
  const port = Number(match?.[2]);
  if (!match || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error('DSH_FINAL_REDIS_ADDRESS must be a dedicated 127.0.0.1:<port> address; remote/shared endpoints are refused');
  return { host: match[1], port };
}

async function waitForRedis(child, host, port, getOutput, timeoutMs = 10000, tunnelOnly = false) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) throw new Error(`Isolated redis-server exited early (${child.exitCode ?? child.signalCode})`);
    const output = getOutput();
    const hasReadiness = output.includes('DSH_REDIS_READY') || /Ready to accept connections/u.test(output);
    if (!hasReadiness) { await new Promise(resolve => setTimeout(resolve, 100)); continue; }
    if (tunnelOnly) return; // authenticated PING belongs to the single worker, not the launcher probe
    const net = await import('node:net');
    const connected = await new Promise(resolve => {
      const socket = net.createConnection({ host, port });
      socket.setTimeout(250);
      socket.once('connect', () => { socket.write('*1\r\n$4\r\nPING\r\n'); });
      socket.once('data', data => { socket.destroy(); resolve(data.toString().includes('PONG')); });
      socket.once('error', () => resolve(false));
      socket.once('timeout', () => { socket.destroy(); resolve(false); });
    });
    if (connected) return;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error('Isolated Redis did not become ready on its loopback-only port');
}

async function superviseFinalRun() {
  if (process.env.DSH_FINAL_ACCEPTANCE !== marker) throw new Error(`Set DSH_FINAL_ACCEPTANCE=${marker} only for task t48`);
  const dependencyRoot = path.resolve(process.env.DSH_RC3_NODE_MODULES || '');
  if (!process.env.DSH_RC3_NODE_MODULES || !existsSync(dependencyRoot)) throw new Error('Set DSH_RC3_NODE_MODULES to the exact RC3 node_modules tree');
  const versions = assertRc3(dependencyRoot);
  assertDependencyIntegrity(dependencyRoot);
  const revision = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' });
  console.log('ATTEMPT', JSON.stringify({ time: new Date().toISOString(), ...versions, revision: revision.status === 0 ? revision.stdout.trim() : 'unavailable', sourceSha256: sourceFingerprint(), modes: ['sqlite', 'sqlite+redis-cache', 'redis-backend', 'bidirectional-migration'] }));
  const designatedUrl = process.env.DSH_FINAL_REDIS_URL;
  if (designatedUrl && process.env.DSH_FINAL_REDIS_TASK_ONLY !== 'USER_CONFIRMED_FNOS_TASK_ONLY') throw new Error('Designated Redis requires the explicit user-confirmed FNOS task-only contract');
  const designated = designatedUrl ? testRedisUrl(designatedUrl) : null;
  const launcher = designated ? null : finalRedisLauncher();
  const tunnelLauncher = designated ? finalTunnelLauncher() : null;
  const address = designated ? { host: '127.0.0.1', port: Number(designated.port) } : finalRedisAddress();

  const ownedRoot = assertSafeRoot(mkdtempSync(path.join(tmpdir(), 'dsh-lcm-final-')));
  const redisDir = path.join(ownedRoot, 'redis-data');
  mkdirSync(redisDir, { mode: 0o700 });
  const host = address.host;
  const port = address.port ?? await freeLoopbackPort();
  const config = path.join(ownedRoot, 'redis.conf');
  writeFileSync(config, [
    'bind 127.0.0.1', `port ${port}`, 'protected-mode yes', 'daemonize no',
    `dir ${redisDir}`, 'save 60 1', 'appendonly yes', 'maxmemory 64mb',
    'maxmemory-policy noeviction', 'loglevel notice', '',
  ].join('\n'), { mode: 0o600 });
  const launchEnv = { PATH: process.env.PATH || '/usr/bin:/bin', HOME: ownedRoot, DSH_REDIS_CONFIG: config, DSH_REDIS_HOST: host, DSH_REDIS_PORT: String(port), DSH_REDIS_DATA_DIR: redisDir, DSH_REDIS_READY_MARKER: 'DSH_REDIS_READY' };
  const redis = launcher ? spawn(launcher.command, [config], { cwd: ownedRoot, detached: true, stdio: ['ignore', 'pipe', 'pipe'], env: launchEnv }) : null;
  const tunnel = tunnelLauncher ? spawn(tunnelLauncher, [config], { cwd: ownedRoot, detached: true, stdio: ['ignore', 'pipe', 'pipe'], env: launchEnv }) : null;
  let redisOutput = '';
  redis?.stdout.on('data', chunk => { redisOutput += chunk.toString(); });
  redis?.stderr.on('data', chunk => { redisOutput += chunk.toString(); });
  tunnel?.stdout.on('data', chunk => { redisOutput += chunk.toString(); });
  tunnel?.stderr.on('data', chunk => { redisOutput += chunk.toString(); });
  const prefix = `dsh-lcm:acceptance:${randomUUID()}:`;
  console.log('ISOLATION', JSON.stringify({ temporaryRoot: ownedRoot, profile: 'redis-final-acceptance', redisPrefix: prefix, redisDb: designated?.pathname.slice(1) || '1', provider: designated ? 'user-confirmed-task-only-fnos-via-tunnel' : 'owned-local-redis' }));
  const secretUrl = designatedUrl || `redis://127.0.0.1:${port}/1`;
  const redact = text => String(text ?? '').split(secretUrl).join('[redacted-test-redis-url]').replace(/rediss?:\/\/[^\s"']+/gu, '[redacted-redis-url]');
  let code = 1;
  let workerStarted = false;
  let failure;
  try {
    if (redis) await waitForRedis(redis, host, port, () => redisOutput);
    if (tunnel) await waitForRedis(tunnel, host, port, () => redisOutput, 10000, true);
    else if (designated) throw new Error('FNOS test Redis requires a local SSH tunnel launcher; direct endpoint connections are refused');
    if (designated && !/^\d+$/u.test(process.env.DSH_FINAL_REDIS_HOST_AVAILABLE_BYTES || '')) throw new Error('Tunneled FNOS Redis requires fresh read-only host available-memory evidence in DSH_FINAL_REDIS_HOST_AVAILABLE_BYTES');
    workerStarted = true;
    const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--worker', ownedRoot, dependencyRoot, String(port)], {
      cwd: ownedRoot, encoding: 'utf8', timeout: 180000, killSignal: 'SIGKILL', maxBuffer: 16 * 1024 * 1024,
      env: workerEnvironment(ownedRoot, dependencyRoot, port, secretUrl, prefix),
    });
    process.stdout.write(redact(child.stdout));
    process.stderr.write(redact(child.stderr));
    assertWorkerSuccess(child);
    code = 0;
  } catch (error) {
    failure = error;
  } finally {
    await finishSupervisorCleanup(failure, {
      // spawnSync has reaped the dead worker: no writer survives this recovery.
      recoverPrefix: workerStarted && code !== 0 ? async () => {
        const requireRedis = createRequire(path.join(dependencyRoot, 'runner-supervisor-cleanup.cjs'));
        const { createClient } = await import(pathToFileURL(requireRedis.resolve('redis')));
        const result = await recoverSupervisorPrefix(createClient, secretUrl, prefix);
        console.error(`PASS supervisor Redis prefix recovery: removed ${result.removed} keys; DBSIZE ${result.dbSizeBefore} -> ${result.dbSizeAfter}; prefix-external keys not deleted`);
      } : undefined,
      stopTunnel: () => stopOwnedProcessBounded(tunnel),
      stopRedis: () => stopOwnedProcessBounded(redis),
      removeRoot: () => {
        if (code !== 0 && redisOutput) process.stderr.write('Isolated Redis diagnostics (temporary instance only):\n' + redact(redisOutput));
        rmSync(ownedRoot, { recursive: true, force: true });
        assert.equal(existsSync(ownedRoot), false, 'supervisor removes its exact owned temporary tree');
      },
      report: (label, error) => console.error(label + ':', redact(error?.stack || String(error))),
    });
  }
  console.log(`PASS final runtime summary: DSH ${versions.dshVersion}, dsh-lcm ${versions.pluginVersion}, isolated Redis loopback, temporary profile and data removed`);
}

async function runWorker(rootArg, modulesArg, portArg) {
  const root = assertSafeRoot(rootArg);
  const dependencyRoot = path.resolve(modulesArg);
  const port = Number(portArg);
  assert.ok(Number.isInteger(port) && port > 0 && port < 65536);
  assert.equal(process.env.DSH_FINAL_WORKER, '1');
  assert.equal(process.env.DSH_TEMP_ROOT, root);
  assert.equal(process.env.DSH_PROFILE, undefined, 'worker deliberately receives no current profile selector');
  const versions = assertRc3(dependencyRoot);
  assertDependencyIntegrity(dependencyRoot);
  const url = process.env.DSH_LCM_REDIS_URL;
  testRedisUrl(url);
  const prefix = process.env.DSH_TEST_REDIS_PREFIX;
  assert.match(prefix, /^dsh-lcm:acceptance:[a-f0-9-]+:$/u);
  const redisNamespace = prefix + 'dsh-lcm:vector:v1:';
  const requireFromTree = createRequire(path.join(dependencyRoot, 'runner-probe.cjs'));
  const { createClient } = await import(pathToFileURL(requireFromTree.resolve('redis')));
  const scopeProbe = createClient({ url, socket: { connectTimeout: 2000, reconnectStrategy: false } });
  scopeProbe.on('error', () => {});
  let safeToDeleteKeys = false;
  let shutdown;
  let workerFailure;
  let redisFreeBytes, hostFreeBytes, redisEvidence;
  try {
    const hostMemoryBytes = process.env.DSH_FINAL_REDIS_HOST_AVAILABLE_BYTES ? Number(process.env.DSH_FINAL_REDIS_HOST_AVAILABLE_BYTES) : freemem();
    const preflight = await runRedisPreflight({
      client: scopeProbe,
      leaveOpen: true,
      readHostMemory: async () => `MemAvailable: ${Math.floor(hostMemoryBytes / 1024)} kB\n`,
      report: event => { if (event.code !== 'OK') console.error('PREFLIGHT_FAILED', JSON.stringify({ stage: event.stage, code: event.code })); },
    });
    safeToDeleteKeys = true;
    redisFreeBytes = preflight.redisFreeBytes;
    hostFreeBytes = preflight.hostAvailableBytes;
    redisEvidence = { maxmemoryPolicy: preflight.maxmemoryPolicy, persistenceVerified: preflight.persistenceVerified, configuredMaxMemoryBytes: preflight.maxmemory, usedMemoryBytes: preflight.usedMemory, hostAvailableBytes: preflight.hostAvailableBytes };
    console.log(`PASS isolated DB preflight: DB ${new URL(url).pathname.slice(1)} initially empty; policy noeviction; persistence verified`);
  const tempModules = path.join(root, 'node_modules');
  const plugin = path.join(root, 'plugin');
  const home = path.join(root, 'home');
  const profile = 'redis-final-acceptance';
  const profileDir = path.join(home, 'profiles', profile);
  mkdirSync(path.join(tempModules, '@deepseek-ai'), { recursive: true });
  for (const name of readdirSync(path.join(dependencyRoot, '@deepseek-ai'))) if (name !== 'dsh-lcm') symlinkSync(path.join(dependencyRoot, '@deepseek-ai', name), path.join(tempModules, '@deepseek-ai', name), 'dir');
  for (const name of readdirSync(dependencyRoot)) if (name !== '@deepseek-ai' && name !== 'dsh-lcm') symlinkSync(path.join(dependencyRoot, name), path.join(tempModules, name), 'dir');
  mkdirSync(plugin);
  for (const relative of ['package.json', 'cordis.patch.yml', 'src', 'gate']) cpSync(path.join(repo, relative), path.join(plugin, relative), { recursive: true });
  symlinkSync(plugin, path.join(tempModules, '@deepseek-ai', 'dsh-lcm'), 'dir');
  symlinkSync(plugin, path.join(tempModules, 'dsh-lcm'), 'dir');
  mkdirSync(profileDir, { recursive: true });
  symlinkSync(tempModules, path.join(profileDir, 'node_modules'), 'dir');
  writeFileSync(path.join(profileDir, 'package.json'), JSON.stringify({ name: `dsh-profile-${profile}`, private: true, dependencies: {}, dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-lcm'] } } }, null, 2));
  writeFileSync(path.join(profileDir, 'cordis.patch.yml'), [
    '- id: command-compact', '  disabled: true', '- id: compaction-basic', '  disabled: true',
    '- id: credentials', '  disabled: true', '- id: authorization', '  disabled: true',
    '- id: deepseek-account', '  disabled: true', '- id: deepseek-auth', '  disabled: true',
    '- id: llm-deepseek', '  disabled: true', '- id: llm-deepseek-account', '  disabled: true',
    '- id: session-telemetry-otel', '  disabled: true', '- id: web-search-deepseek', '  disabled: true',
    '- id: web-deepseek-api', '  disabled: true',
    '- id: compaction-lcm', '  config:', '    auto: false', '    vectorEnabled: false',
    '    summarizationProvider: test-transport', '    summarizationModel: test-summary',
  ].join('\n') + '\n');
  for (const [key, value] of Object.entries({ HOME: home, DSH_HOME: home, XDG_CONFIG_HOME: path.join(home, 'config'), XDG_CACHE_HOME: path.join(home, 'cache'), DSH_TELEMETRY_DISABLED: '1', OTEL_SDK_DISABLED: 'true' })) process.env[key] = value;
  globalThis.fetch = async () => { throw new Error('network disabled by isolated final runner'); };
  const requireFromProfileTree = createRequire(path.join(tempModules, 'run.mjs'));
  const bootPath = requireFromProfileTree.resolve('@deepseek-ai/dsh/profile-boot');
  const { runProfile } = await import(pathToFileURL(bootPath));
  const { createLaunchEnvironmentSnapshot } = await import(pathToFileURL(requireFromProfileTree.resolve('@deepseek-ai/dsh-launch-environment')));
  const { symbols } = await import(pathToFileURL(requireFromProfileTree.resolve('@deepseek-ai/cordis')));
  const environment = createLaunchEnvironmentSnapshot([{ source: 'process', values: {} }]);
    process.env.DSH_LCM_REDIS_URL = url;
    const booted = await runProfile({ profile, environment, patchFiles: [], args: [] });
    shutdown = booted.shutdown;
    const ctx = booted.ctx;
    assert.ok(ctx.get('compaction'), 'actual RC3 runProfile mounts the LCM compaction row');
    assert.ok(ctx.get('commands'), 'actual RC3 command registry mounts');
    const lcm = ctx.get('compaction')[symbols.original];
    assert.equal(lcm?.constructor?.name, 'LcmCompactionEngine', 'actual LCM engine, not the built-in fallback, must mount');
    console.log(`PASS runProfile: ${versions.dshVersion} / ${versions.pluginVersion}, new profile ${profile}`);

    const { vectorCache, rankByVector } = await import(pathToFileURL(path.join(plugin, 'src/vectors.js')));
    const { openVectorStore, writeVector } = await import(pathToFileURL(path.join(plugin, 'src/vector-store.js')));
    const { connectRedisFromEnv, makeRedisVectorStore } = await import(pathToFileURL(path.join(plugin, 'src/redis-vector-store.js')));
    const migration = await import(pathToFileURL(path.join(plugin, 'src/vector-store-migration.js')));
    const { createClient: createTestClient } = await import(pathToFileURL(requireFromProfileTree.resolve('redis')));
    const dataDir = path.join(root, 'data');
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const sqliteConfig = { vectorEnabled: true, vectorStoreBackend: 'sqlite', vectorReadCache: 'off', vectorDim: 2, vectorModel: 'runner-fixture', vectorCacheDir: path.join(dataDir, 'sqlite-only'), vectorRedisNamespace: redisNamespace };
    const sqlite = vectorCache(sqliteConfig);
    await sqlite.set('sqlite-sentinel', Float32Array.from([1.25, -2.5]));
    assert.deepEqual([...await sqlite.get('sqlite-sentinel')], [1.25, -2.5]);
    await sqlite.close();
    console.log('PASS SQLite default facade round-trip');
    const failDir = path.join(dataDir, 'failure-sentinel');
    const failSqlite = vectorCache({ ...sqliteConfig, vectorCacheDir: failDir });
    await failSqlite.set('failure-sentinel', Float32Array.from([9.25, -9.5]));
    await failSqlite.close();
    const unavailablePort = await freeLoopbackPort();
    const previousRedisUrl = process.env.DSH_LCM_REDIS_URL;
    process.env.DSH_LCM_REDIS_URL = `redis://127.0.0.1:${unavailablePort}`;
    const cacheFallback = vectorCache({ ...sqliteConfig, vectorReadCache: 'redis', vectorRedisTimeoutMs: 100, vectorCacheDir: failDir });
    assert.deepEqual([...await cacheFallback.get('failure-sentinel')], [9.25, -9.5], 'cache outage must fall back to the SQLite authority');
    await cacheFallback.close();
    const backendFailure = vectorCache({ ...sqliteConfig, vectorStoreBackend: 'redis', vectorReadCache: 'off', vectorRedisTimeoutMs: 500, vectorCacheDir: failDir, _redisClientFactory: (url, timeoutMs) => connectRedisFromEnv({ url, timeoutMs, requiredBytes: 1024 }) });
    await assert.rejects(backendFailure.get('failure-sentinel'), /unavailable|failed/u, 'Redis primary outage must fail closed');
    await backendFailure.close();
    process.env.DSH_LCM_REDIS_URL = previousRedisUrl;
    const verifySqlite = vectorCache({ ...sqliteConfig, vectorCacheDir: failDir });
    assert.deepEqual([...await verifySqlite.get('failure-sentinel')], [9.25, -9.5], 'Redis primary failure must not alter SQLite');
    await verifySqlite.close();
    console.log('PASS outage semantics: Redis cache falls back to SQLite; Redis primary fails closed without SQLite mutation');

    process.env.DSH_LCM_REDIS_URL = url;
    const cacheCfg = { ...sqliteConfig, vectorReadCache: 'redis', vectorRedisTimeoutMs: 2000, vectorCacheDir: path.join(dataDir, 'sqlite-cache') };
    const cache = vectorCache(cacheCfg);
    await cache.set('cache-sentinel', Float32Array.from([3.5, -4.25]));
    assert.deepEqual([...await cache.get('cache-sentinel')], [3.5, -4.25]);
    await cache.close();
    const cacheProbe = createTestClient({ url, socket: { connectTimeout: 2000, reconnectStrategy: false } });
    cacheProbe.on('error', () => {});
    let cacheProbeFailure, cacheProbeCleanupFailure;
    try { await cacheProbe.connect(); assert.ok((await cacheProbe.keys(`${prefix}*`)).some(key => key.includes(':lru:data')), 'cache path must execute Redis Lua writes only under its random namespace'); } catch (error) { cacheProbeFailure = error; } finally { try { await closeRedisClientBounded(cacheProbe, { label: 'cache probe' }); } catch (error) { cacheProbeCleanupFailure = error; } }
    preserveFailure(cacheProbeFailure, cacheProbeCleanupFailure);
    console.log('PASS SQLite + real Redis read-through cache');

    const backend = vectorCache({ ...sqliteConfig, vectorStoreBackend: 'redis', vectorReadCache: 'off', vectorCacheDir: path.join(dataDir, 'redis-backend'), vectorRedisTimeoutMs: 2000, _redisClientFactory: (url, timeoutMs) => connectRedisFromEnv({ url, timeoutMs, requiredBytes: 1024 * 1024 }) });
    await backend.set('backend-sentinel', Float32Array.from([7.75, 8.5]));
    assert.deepEqual([...await backend.get('backend-sentinel')], [7.75, 8.5]);
    await backend.close();
    console.log('PASS real Redis vector backend round-trip');
    let embeddingCalls = 0;
    const deniedFetch = globalThis.fetch;
    globalThis.fetch = async (resource, options) => {
      assert.equal(String(resource), 'http://fixture.invalid/v1/embeddings', 'only in-process fake embeddings transport is permitted');
      const body = JSON.parse(options.body);
      assert.equal(body.model, 'runner-fixture');
      embeddingCalls++;
      const inputs = Array.isArray(body.input) ? body.input : [body.input];
      return new Response(JSON.stringify({ object: 'list', data: inputs.map((text, index) => ({ object: 'embedding', index, embedding: text.includes('unrelated') ? [0, 1] : [1, 0] })) }), { status: 200, headers: { 'content-type': 'application/json' } });
    };
    try {
      for (const mode of ['sqlite', 'cache', 'backend']) {
        const cfg = { ...sqliteConfig, vectorBaseUrl: 'http://fixture.invalid/v1', vectorApiKeyEnv: '', vectorCacheDir: path.join(dataDir, 'ranking-' + mode), vectorStoreBackend: mode === 'backend' ? 'redis' : 'sqlite', vectorReadCache: mode === 'cache' ? 'redis' : 'off', vectorRedisTimeoutMs: 2000, ...(mode === 'backend' ? { _redisClientFactory: (url, timeoutMs) => connectRedisFromEnv({ url, timeoutMs, requiredBytes: 1024 * 1024 }) } : {}) };
        const ranked = await rankByVector(cfg, [{ seq: 1, text: 'relevant fixture candidate' }, { seq: 2, text: 'unrelated candidate' }], 'fixture query', new AbortController().signal, 2);
        assert.equal(ranked[0]?.seq, 1, 'product ranking must prefer the deterministic vector match');
        const beforeWarm = embeddingCalls;
        await rankByVector(cfg, [{ seq: 1, text: 'relevant fixture candidate' }], 'fixture query', new AbortController().signal, 2);
        assert.equal(embeddingCalls, beforeWarm, 'warm product ranking must not re-embed stored vectors');
        console.log(`PASS product rankByVector: ${mode}, cold embedding + warm no-reembed`);
      }
    } finally { globalThis.fetch = deniedFetch; }

    const source = openVectorStore({ cacheDir: path.join(dataDir, 'migration-source'), dim: 2, model: 'migration-fixture' });
    let target;
    let migrationClient;
    let migrationFailure;
    let migrationCleanupFailure;
    try {
      writeVector(source, 'migration-alpha', Float32Array.from([0.125, -0.5]), 4);
      writeVector(source, 'migration-beta', Float32Array.from([1.5, 2.25]), 8);
      migrationClient = await connectRedisFromEnv({ url, timeoutMs: 2000, requiredBytes: 1024 });
      target = makeRedisVectorStore({ redis: migrationClient, databasePath: source.file, identityHash: source.identity, dim: 2, model: 'migration-fixture', namespace: redisNamespace });
      const forwardPlan = await migration.planSqliteToRedisMigration({ sqlitePath: source.file, identityHash: source.identity, targetKey: target.migrationTargetKey, targetAvailableBytes: redisFreeBytes, redisMemoryBudgetBytes: redisFreeBytes, hostAvailableThresholdBytes: hostFreeBytes, serverPolicyEvidence: redisEvidence });
      await assert.rejects(migration.migrateSqliteVectorsToRedis({ sqlitePath: source.file, identityHash: source.identity, targetStore: target, plan: forwardPlan, batchSize: 1, onProgress: ({ copied }) => { if (copied === 1) throw new Error('runner simulated interruption'); } }), /runner simulated interruption/u);
      const copied = await migration.resumeSqliteToRedisMigration({ sqlitePath: source.file, identityHash: source.identity, targetStore: target, plan: forwardPlan, batchSize: 1 });
      assert.equal(copied.complete, true);
      assert.equal((await migration.verifySqliteRedisMigration({ sqlitePath: source.file, identityHash: source.identity, targetStore: target, plan: forwardPlan })).ok, true);
      const reversePath = path.join(dataDir, 'migration-reverse.sqlite');
      const disk = statfsSync(dataDir);
      const reversePlan = await migration.planRedisToSqliteMigration({ sourceStore: target, targetPath: reversePath, targetAvailableBytes: disk.bavail * disk.bsize });
      await assert.rejects(migration.applyRedisToSqliteMigration({ sourceStore: target, plan: reversePlan, batchSize: 1, onProgress: ({ copied }) => { if (copied === 1) throw new Error('runner reverse interruption'); } }), /runner reverse interruption/u);
      const restored = await migration.resumeRedisToSqliteMigration({ sourceStore: target, plan: reversePlan, batchSize: 1 });
      assert.equal(restored.complete, true);
      assert.equal((await migration.verifyRedisSqliteMigration({ sourceStore: target, plan: reversePlan, targetPath: reversePath, identityHash: source.identity })).ok, true);
    } catch (error) {
      migrationFailure = error;
    } finally {
      try { await target?.close(); } catch (error) { migrationCleanupFailure ??= error; }
      try { await closeRedisClientBounded(migrationClient, { label: 'migration client' }); } catch (error) { migrationCleanupFailure ??= error; }
      try { source.db.close(); } catch (error) { migrationCleanupFailure ??= error; }
    }
    preserveFailure(migrationFailure, migrationCleanupFailure);
    console.log('PASS bidirectional migration real Redis byte readback/resume-ready and verify');
    console.log('PASS worker scenarios complete');
  } catch (error) {
    workerFailure = error;
  } finally {
    let cleanupError;
    try { await shutdown?.shutdown(0); if (shutdown) console.log('PASS awaited profile shutdown returned'); } catch (error) { console.error('profile shutdown failed:', error?.stack || String(error)); cleanupError = error; }
    try {
      if (safeToDeleteKeys && scopeProbe.isOpen) {
        const keys = await scopeProbe.keys(`${prefix}*`);
        const dbSize = await scopeProbe.dbSize();
        assert.equal(dbSize, keys.length, 'no keys outside this runner-owned random prefix may be present in the selected DB');
        if (keys.length) await scopeProbe.del(keys);
        assert.equal(await scopeProbe.dbSize(), 0, 'only runner-owned prefix keys are deleted; no FLUSHDB/FLUSHALL');
        console.log(`PASS Redis cleanup: removed ${keys.length} keys under runner-owned prefix; DB empty`);
      }
    } catch (error) { console.error('Redis scoped cleanup failed:', error?.stack || String(error)); cleanupError ??= error; }
    try { await closeRedisClientBounded(scopeProbe, { label: 'scope probe' }); } catch (error) { cleanupError ??= error; }
    preserveFailure(workerFailure, cleanupError);
  }
}

if (isSelfTest) await offlineSelfTest();
else if (isFinalRun) await superviseFinalRun();
else if (isWorker) await runWorker(args[1], args[2], args[3]);
else if (args.length === 0) await offlineSelfTest();
else {
  console.error('Usage: node scripts/dsh-redis-headless-runner.mjs --self-test | --run-final-once');
  process.exitCode = 2;
}
