import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveVectorConfig, vectorCache, pruneForeignVectorCaches } from "../src/vectors.js";
import { resolveConfig } from "../src/config.js";
import { assertRedisNamespace, makeRedisVectorStore, redisStoreKey, migrationTargetKey } from "../src/redis-vector-store.js";
import { fakeRedisCache } from "./fake-redis-cache.js";
import { fakeRedisStore } from "./fake-redis-store.js";

test("invalid explicit namespaces fail before opening a client or local store", () => {
  for (const value of [null, "", " ", "x*:", "x?:", "x[:", "x\n:", "x/:", "x{slot}:", 3, false, "x".repeat(257)]) {
    assert.throws(() => resolveVectorConfig({ vectorRedisNamespace: value }), /vectorRedisNamespace/);
    assert.throws(() => resolveConfig({ vectorRedisNamespace: value }), /vectorRedisNamespace/);
    assert.throws(() => assertRedisNamespace(value), /vectorRedisNamespace/);
  }
  assert.equal(assertRedisNamespace("simple"), "simple:");
  assert.equal(resolveVectorConfig({ vectorRedisNamespace: "simple:" }).redisNamespace, "simple:");
  const options = { databasePath: "/fixture", identityHash: "i", namespace: "simple" };
  assert.equal(redisStoreKey(options), redisStoreKey({ ...options, namespace: "simple:" }));
  assert.equal(migrationTargetKey(options), migrationTargetKey({ ...options, namespace: "simple:" }));
});

test("SQLite facade cache keys are confined to configured full namespace", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lcm-namespace-")), redis = fakeRedisCache();
  const namespace = "dsh-lcm:acceptance:sqlite-fixture:dsh-lcm:vector:v1:";
  const cache = vectorCache({ vectorDim: 2, vectorModel: "m", vectorCacheDir: dir, vectorReadCache: "redis", vectorRedisNamespace: namespace, redisClient: redis });
  try {
    await cache.set("x", Float32Array.from([1, 2]));
    assert.deepEqual([...await cache.get("x")], [1, 2]);
    await cache.set("x", Float32Array.from([3, 4]));
    assert.deepEqual([...await cache.get("x")], [3, 4]);
    const keys = [...redis.hashes.keys(), ...redis.zsets.keys()];
    assert.ok(keys.some(key => key.endsWith(":lru:data")));
    assert.ok(keys.every(key => key.startsWith(namespace)), keys.join("\n"));
  } finally { await cache.close(); await rm(dir, { recursive: true, force: true }); }
});

test("backend namespaces isolate reads and pruning deletes only foreign identities in its own prefix", async () => {
  const redis = fakeRedisStore(), path = "/isolated/namespace-db", one = "fixture:one:", two = "fixture:two:";
  const config = { vectorStoreBackend: "redis", vectorDim: 2, vectorModel: "current", vectorCacheDir: path, vectorRedisNamespace: one, redisClient: redis };
  const a = vectorCache(config), b = vectorCache({ ...config, vectorRedisNamespace: two });
  const foreignA = vectorCache({ ...config, vectorModel: "foreign" }), foreignB = vectorCache({ ...config, vectorModel: "foreign", vectorRedisNamespace: two });
  try {
    await a.set("x", Float32Array.from([1, 2]));
    assert.equal(await b.get("x"), null);
    await b.set("x", Float32Array.from([3, 4]));
    await foreignA.set("foreign", Float32Array.from([5, 6]));
    await foreignB.set("foreign", Float32Array.from([7, 8]));
    const before = [...redis.hashes.keys()].filter(key => key.startsWith(two));
    const result = await pruneForeignVectorCaches(config);
    assert.equal(result.removed, 1);
    assert.deepEqual([...await a.get("x")], [1, 2]);
    assert.deepEqual([...await b.get("x")], [3, 4]);
    assert.deepEqual([...await foreignB.get("foreign")], [7, 8]);
    assert.deepEqual([...redis.hashes.keys()].filter(key => key.startsWith(two)), before);
    assert.ok([...redis.hashes.keys(), ...redis.sets.keys()].every(key => key.startsWith(one) || key.startsWith(two)));
  } finally { await Promise.all([a.close(), b.close(), foreignA.close(), foreignB.close()]); }
});
