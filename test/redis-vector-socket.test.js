import assert from 'node:assert/strict';
import test from 'node:test';
import net from 'node:net';
import { once } from 'node:events';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdtemp, mkdir, readFile, writeFile, symlink, rm, access, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Real node-redis 5.12.5 socket/decoder against a local RESP fixture; NOT a real Redis server.
// The fixture emulates only the commands needed by this test; EVAL's Lua body is not executed.
// It never installs packages, connects to production, or changes the existing profile.
// Red reproduction: DSH_REDIS_SOCKET_BASELINE=1 node --test test/redis-vector-socket.test.js
const root = fileURLToPath(new URL('../', import.meta.url));
const sourcePath = join(root, 'src/redis-vector-store.js');
const EOL = Buffer.from([13, 10]);

function decodeCommand(input) {
  const lineEnd = input.indexOf(EOL); if (lineEnd < 0) return null;
  assert.equal(input[0], 42, 'request must be RESP array');
  const count = Number(input.subarray(1, lineEnd).toString()); assert.ok(Number.isSafeInteger(count) && count >= 0);
  const args = []; let offset = lineEnd + 2;
  for (let i = 0; i < count; i++) {
    const end = input.indexOf(EOL, offset); if (end < 0) return null;
    assert.equal(input[offset], 36, 'request arg must be bulk string');
    const length = Number(input.subarray(offset + 1, end).toString()); assert.ok(Number.isSafeInteger(length) && length >= 0);
    offset = end + 2; if (input.length < offset + length + 2) return null;
    args.push(Buffer.from(input.subarray(offset, offset + length)));
    assert.ok(input.subarray(offset + length, offset + length + 2).equals(EOL)); offset += length + 2;
  }
  return { args, bytes: offset };
}

function encodeReply(value) {
  if (value === null) return Buffer.from('$-1' + EOL.toString());
  if (typeof value === 'number') return Buffer.from(':' + value + EOL.toString());
  if (Array.isArray(value)) return Buffer.concat([Buffer.from('*' + value.length + EOL.toString()), ...value.map(encodeReply)]);
  if (value && typeof value === 'object' && !Buffer.isBuffer(value)) {
    const entries = value instanceof Map ? [...value] : Object.entries(value);
    return Buffer.concat([Buffer.from('%' + entries.length + EOL.toString()), ...entries.flatMap(([key, item]) => [encodeReply(String(key)), encodeReply(item)])]);
  }
  const bytes = Buffer.isBuffer(value) ? value : Buffer.from(String(value));
  return Buffer.concat([Buffer.from('$' + bytes.length + EOL.toString()), bytes, EOL]);
}

async function startRespFixture() {
  const sockets = new Set(), hashes = new Map(), sets = new Map(), strings = new Map();
  const seen = [], errors = [];
  const state = { policy: 'noeviction', appendonly: 'yes', save: '', maxmemory: '2147483648', used: '1024', writes: 0 };
  const hash = key => { if (!hashes.has(key)) hashes.set(key, new Map()); return hashes.get(key); };
  const set = key => { if (!sets.has(key)) sets.set(key, new Set()); return sets.get(key); };
  const put = (key, field, value) => hash(key).set(field, Buffer.from(value));
  const increment = (key, field, amount) => put(key, field, String(Number(hash(key).get(field) ?? 0) + amount));
  function execute(args, protocol) {
    const [command, ...a] = args, op = command.toString().toUpperCase();
    seen.push([op, ...a.slice(0, 2).map(v => v.toString())]);
    if (op === 'HELLO') return { server: 'redis', version: '7.0.0', proto: 3, id: 1, mode: 'standalone', role: 'master', modules: [] };
    if (op === 'CLIENT') { assert.equal(a[0].toString(), 'SETINFO'); return 'OK'; }
    if (op === 'PING') return 'PONG'; if (op === 'QUIT') return 'OK';
    if (op === 'CONFIG') { assert.equal(a[0].toString(), 'GET'); const key = a[1].toString(); const value = key === 'maxmemory-policy' ? state.policy : state[key]; assert.notEqual(value, undefined); return protocol === 2 ? [key, value] : { [key]: value }; }
    if (op === 'INFO') return '# Memory' + EOL.toString() + 'used_memory:' + state.used + EOL.toString();
    if (op === 'GET') return strings.get(a[0].toString()) ?? null;
    if (op === 'SET') { state.writes++; strings.set(a[0].toString(), Buffer.from(a[1])); return 'OK'; }
    if (op === 'HGET') return hash(a[0].toString()).get(a[1].toString()) ?? null;
    if (op === 'HGETALL') return protocol === 2 ? [...hash(a[0].toString())].flat() : Object.fromEntries([...hash(a[0].toString())]);
    if (op === 'HLEN') return hash(a[0].toString()).size;
    if (op === 'HKEYS') return [...hash(a[0].toString()).keys()];
    if (op === 'HSET') { const h = hash(a[0].toString()); let added = 0; state.writes++; for (let i = 1; i < a.length; i += 2) { const f = a[i].toString(); if (!h.has(f)) added++; h.set(f, Buffer.from(a[i + 1])); } return added; }
    if (op === 'HSETNX') { const h = hash(a[0].toString()), f = a[1].toString(); state.writes++; if (h.has(f)) return 0; h.set(f, Buffer.from(a[2])); return 1; }
    if (op === 'SADD') { const values = set(a[0].toString()), before = values.size; state.writes++; for (const v of a.slice(1)) values.add(v.toString()); return values.size - before; }
    if (op === 'SMEMBERS') return [...set(a[0].toString())];
    if (op === 'EVAL') {
      if(a[0].toString().includes('STORE_PROFILE')) {
        const [prof,stats,profiles]=a.slice(2,5).map(v=>v.toString()), p=JSON.parse(a[5].toString());
        if(hash(prof).size===0){for(const [k,v]of Object.entries(p))put(prof,k,String(v));put(stats,'vector_bytes','0');put(stats,'vector_entries','0');set(profiles).add(a[6].toString());}return 1;
      }
      // Emulates only this store's WRITE_SCRIPT; raw argument still traverses real node-redis RESP encoder.
      assert.ok(a[0].toString().includes("'vector_bytes'")); assert.equal(a[1].toString(), '5');
      const [vectors, metadata, index, stats, prof] = a.slice(2, 7).map(v => v.toString());
      const [idBytes, payload, meta, length] = a.slice(7), id = idBytes.toString(); assert.equal(payload.length, Number(length));
      const old = hash(vectors).get(id); state.writes++; put(vectors, id, payload); put(metadata, id, meta); set(index).add(id);
      increment(stats, 'vector_bytes', payload.length - (old?.length ?? 0)); if (!old) increment(stats, 'vector_entries', 1);
      increment(prof, 'data_version', 1); put(prof, 'active', '1'); return 1;
    }
    throw new Error('unsupported fixture command ' + op);
  }
  const server = net.createServer(socket => {
    sockets.add(socket); socket.on('close', () => sockets.delete(socket)); socket.on('error', error => errors.push(error));
    let pending = Buffer.alloc(0), protocol = 2;
    socket.on('data', chunk => { pending = Buffer.concat([pending, chunk]); try {
      for (;;) { const parsed = decodeCommand(pending); if (!parsed) break; pending = pending.subarray(parsed.bytes);
        if (parsed.args[0].toString().toUpperCase() === 'HELLO') protocol = Number(parsed.args[1]);
        const reply = encodeReply(execute(parsed.args, protocol));
        if (parsed.args[0].toString().toUpperCase() === 'QUIT') socket.end(reply); else socket.write(reply);
      }
    } catch (error) { errors.push(error); socket.end(Buffer.concat([Buffer.from('-ERR fixture rejected command'), EOL])); } });
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening'); const port = server.address().port;
  return { state, hashes, seen, errors, url: 'redis://127.0.0.1:' + port,
    async close() { for (const socket of sockets) socket.destroy(); await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())); assert.equal(server.listening, false); } };
}

test('real node-redis 5.12.5 RESP socket preserves raw vector bytes and textual metadata', { timeout: 15000 }, async t => {
  // No ambient profile/global fallback: dependencies must belong to the selected test tree.
  const testNodeModules = process.env.DSH_REDIS_TEST_NODE_MODULES || join(root, 'node_modules');
  assert.ok(isAbsolute(testNodeModules), 'DSH_REDIS_TEST_NODE_MODULES must be an absolute node_modules path');
  const requireRedis = createRequire(join(testNodeModules, 'package.json'));
  let redisPackage;
  try {
    redisPackage = requireRedis.resolve('redis/package.json');
    assert.equal(await realpath(redisPackage), await realpath(join(testNodeModules, 'redis/package.json')), 'redis must resolve inside the selected test dependency tree');
  }
  catch (error) { throw new Error('Redis socket test requires local redis@5.12.5 or DSH_REDIS_TEST_NODE_MODULES pointing to isolated node_modules', { cause: error }); }
  const packageMetadata = JSON.parse(await readFile(redisPackage, 'utf8'));
  assert.equal(packageMetadata.name, 'redis');
  assert.equal(packageMetadata.version, '5.12.5', `required redis version is exactly 5.12.5; resolved ${packageMetadata.version} from ${redisPackage}`);
  const dir = await mkdtemp(join(tmpdir(), 'lcm-redis-socket-')); let fixture, client, store;
  try {
    await mkdir(join(dir, 'node_modules')); await symlink(dirname(redisPackage), join(dir, 'node_modules/redis'), 'dir');
    await writeFile(join(dir, 'package.json'), JSON.stringify({ type: 'module' }));
    const baseline = process.env.DSH_REDIS_SOCKET_BASELINE === '1';
    const source = baseline ? execFileSync('git', ['show', 'HEAD:src/redis-vector-store.js'], { cwd: root, encoding: 'utf8' }) : await readFile(sourcePath, 'utf8');
    if (baseline) assert.ok(!source.includes('withTypeMapping'), 'red mode requires an unmapped HEAD baseline');
    await writeFile(join(dir,'redis-lifecycle.js'),await readFile(join(root,'src/redis-lifecycle.js'),'utf8'));
    const snapshot = join(dir, 'redis-vector-store.js'); await writeFile(snapshot, source); const api = await import(pathToFileURL(snapshot).href);
    fixture = await startRespFixture(); client = await api.connectRedisFromEnv({ url: fixture.url, timeoutMs: 1000 });
    const base = { databasePath: join(dir, 'not-a-real-database.sqlite'), identityHash: 'e'.repeat(64) };
    store = api.makeRedisVectorStore({ redis: client, ...base, dim: 4, model: 'socket-model' }); await store.registerProfile({ provider: 'socket-provider' });
    // 4 LE words: negative zero; noncanonical NaN payload; invalid UTF8/NUL; subnormal.
    const raw = Buffer.from('000000804523c13fc328ff0001000000', 'hex');
    assert.ok(Number.isFinite(raw.readFloatLE(4))); assert.ok(Object.is(raw.readFloatLE(0), -0));
    assert.notDeepEqual(Buffer.from(raw.toString('utf8')), raw, 'chosen bytes expose UTF8 replacement corruption');
    const metadata = { embedded_kind: 'text', source_token_count: 17, marker: 'metadata-string' };
    await store.importVectorRecord('raw-bits', raw, metadata);
    assert.deepEqual(fixture.hashes.get(api.redisStoreKey(base)).get('raw-bits'), raw, 'write bytes survived real RESP encoder');
    const got = await store.readBytesById('raw-bits'); assert.ok(Buffer.isBuffer(got));
    t.diagnostic('node-redis=' + packageMetadata.version + '; baseline=' + baseline + '; original=' + raw.toString('hex') + '; read=' + got.toString('hex'));
    assert.deepEqual(got, raw, 'real node-redis hGet must preserve exact binary bytes');
    assert.equal(got.readUInt32LE(0), 0x80000000); assert.equal(got.readUInt32LE(4), 0x3fc12345);
    const meta = await client.hGet(api.redisStoreMetaKey(base), 'raw-bits'); assert.equal(typeof meta, 'string'); assert.equal(JSON.parse(meta).marker, metadata.marker);
    assert.equal((await store.readMeta('raw-bits')).source_token_count, 17); assert.equal(typeof (await store.profile()).model_name, 'string');
    assert.equal(typeof await client.hGet(api.redisStoreStateKey(base), 'vector_bytes'), 'string');
    await store.setState('cursor', 'raw-bits'); assert.equal(await store.getState('cursor'), 'raw-bits');
    await client.set('fixture:text', 'still-string'); assert.equal(await client.get('fixture:text'), 'still-string');
    assert.deepEqual(await store.storeStats(), { entries: 1, bytes: 16 });
    for (const key of ['maxmemory-policy', 'appendonly', 'save', 'maxmemory']) assert.ok(fixture.seen.some(c => c[0] === 'CONFIG' && c[2] === key), 'connector checked CONFIG ' + key);
    assert.ok(fixture.seen.some(c => c[0] === 'INFO' && c[1] === 'memory')); await client.quit(); client = null;
    // Verify policy, persistence, and default capacity gates reject without writes.
    for (const scenario of [{ field: 'policy', value: 'allkeys-lru', pattern: /maxmemory-policy noeviction/ }, { field: 'appendonly', value: 'no', pattern: /AOF or RDB persistence/ }, { field: 'maxmemory', value: '1024', pattern: /Redis capacity gate failed/ }]) {
      const old = fixture.state[scenario.field], writes = fixture.state.writes; fixture.state[scenario.field] = scenario.value;
      try { await assert.rejects(api.connectRedisFromEnv({ url: fixture.url, timeoutMs: 1000 }), scenario.pattern); } finally { fixture.state[scenario.field] = old; }
      assert.equal(fixture.state.writes, writes, 'safety rejection has no data writes');
    }
    assert.deepEqual(fixture.errors, []); t.diagnostic('RESP fixture, not Redis; real node-redis socket decoder; default safety gates retained');
  } finally {
    if (store) await store.close(); if (client?.isOpen) client.destroy(); if (fixture) await fixture.close();
    await rm(dir, { recursive: true, force: true }); await assert.rejects(access(dir), { code: 'ENOENT' });
    t.diagnostic('cleanup complete: loopback listener/sockets closed and temporary snapshot removed');
  }
});
