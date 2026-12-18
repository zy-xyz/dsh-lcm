import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm, copyFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeRedisStore } from "./fake-redis-store.js";
import { fakeRedisCache } from "./fake-redis-cache.js";
import { makeRedisVectorStore, redisStoreKey, redisStoreProfileKey, migrationTargetKey } from "../src/redis-vector-store.js";
import { vectorCache, rankByVector } from "../src/vectors.js";
import { openVectorStore, writeVector, vectorEpoch, embeddedIdOf } from "../src/vector-store.js";
const base={databasePath:"fixture",identityHash:"identity",model:"m",dim:2};
test("forward migration target is atomically claimed, resumable, exact and version-stable",async()=>{
  const redis=fakeRedisStore(),store=makeRedisVectorStore({...base,redis});
  assert.equal(store.migrationTargetKey,migrationTargetKey(base));
  assert.deepEqual(await store.claimMigration("plan-a"),{claimed:true,resumed:false});
  assert.deepEqual(await store.claimMigration("plan-a"),{claimed:false,resumed:true});
  await assert.rejects(store.claimMigration("plan-b"),/already exists/);
  const metadata={embedded_id:"id",identity_hash:"identity",source_token_count:"9"},bytes=Buffer.from(new Float32Array([1,2]).buffer);
  assert.equal(await store.importMigrationRecord("plan-a","id",bytes,metadata),true);
  assert.equal(await store.importMigrationRecord("plan-a","id",bytes,metadata),false);
  assert.deepEqual(await store.readBytesById("id"),bytes);assert.deepEqual(await store.readMeta("id"),metadata);
  assert.equal(await store.storeVersion(),0);assert.equal(await store.completeMigration("plan-a"),true);assert.equal(await store.completeMigration("plan-b"),false);await store.close();
  const occupied=makeRedisVectorStore({...base,redis:fakeRedisStore()});await occupied.registerProfile();
  await assert.rejects(occupied.claimMigration("plan-a"),/already exists/);await occupied.close();
});
test("backend requires atomic capabilities before writes",()=>{
  assert.throws(()=>makeRedisVectorStore({...base,redis:{get(){},set(){}}}),/atomic EVAL/);
});
test("backend profile mismatch is rejected without overwriting stored identity",async()=>{
  const redis=fakeRedisStore(), store=makeRedisVectorStore({...base,redis});
  await store.registerProfile();const key=redisStoreProfileKey(base);
  redis.hashes.get(key).set("model_name","alien");
  await assert.rejects(store.registerProfile(),/profile mismatch/);
  assert.equal(redis.hashes.get(key).get("model_name"),"alien");
});
test("backend corrupt/mis-sized/non-finite data is not a cache miss",async()=>{
  const redis=fakeRedisStore(),store=makeRedisVectorStore({...base,redis});await store.registerProfile();
  for(const vector of [new Float32Array([1]),new Float32Array([NaN,1]),new Float32Array([Infinity,2])])await assert.rejects(store.writeVector("x",vector),/dimension|non-finite/);
  assert.equal((await store.allEmbeddedIds()).size,0);
  for(const raw of [Buffer.alloc(4),Buffer.from(new Float32Array([NaN,1]).buffer),"broken UTF8"]){
    redis.hashes.set(redisStoreKey(base),new Map([[store.embeddedId("x"),raw]]));
    await assert.rejects(store.readVector("x"),/dimension|non-finite|non-binary/);
  }
});
test("backend command deadlines and idempotent cleanup are bounded",async()=>{
  const redis=fakeRedisStore();let quits=0;redis.quit=async()=>{quits++;return new Promise(()=>{});};
  const cache=vectorCache({vectorStoreBackend:"redis",vectorDim:2,vectorModel:"m",vectorCacheDir:"fixture",vectorRedisTimeoutMs:15,_redisClientFactory:async()=>redis});
  await cache.set("x",new Float32Array([1,2]));redis.hGet=()=>new Promise(()=>{});
  await assert.rejects(cache.get("x"),/backend operation failed/);
  await cache.close();await cache.close();assert.equal(quits,1);
  await assert.rejects(cache.get("x"),/closed/);
});
test("backend initialization retries and closes owned failures, never shared clients",async()=>{
  let attempts=0,closed=0;const shared=fakeRedisStore();shared.quit=async()=>{closed++;};
  const cfg={vectorStoreBackend:"redis",vectorDim:2,vectorModel:"m",vectorCacheDir:"fixture",_redisClientFactory:async()=>{attempts++;if(attempts===1)throw Error("secret redis://bad");return shared;}};
  const cache=vectorCache(cfg);await assert.rejects(cache.get("x"),/unavailable/);await cache.set("x",new Float32Array([1,2]));await cache.close();assert.equal(attempts,2);assert.equal(closed,1);
  const borrowed=vectorCache({...cfg,redisClient:shared});await borrowed.get("x");await borrowed.close();assert.equal(closed,1);
});
test("SQLite pre-existing vector refills Redis; concurrent writes reject old tokens",async()=>{
  const dir=await mkdtemp(join(tmpdir(),"lcm-refill-")),redis=fakeRedisCache();
  const cfg={vectorDim:2,vectorModel:"m",vectorCacheDir:dir,vectorReadCache:"redis",redisClient:redis};
  let cache;
  try{
    const sql=openVectorStore({cacheDir:dir,dim:2,model:"m"});writeVector(sql,"x",new Float32Array([1,2]));sql.db.close();
    cache=vectorCache(cfg);assert.deepEqual([...await cache.get("x")],[1,2]);
    assert.ok([...redis.hashes.values()].some(h=>h.has(embeddedIdOf("x"))),"read miss filled shared cache from SQLite");
    const eval0=redis.eval;let mutated=false;
    redis.eval=async(script,args)=>{const result=await eval0(script,args);if(script.includes("CACHE_GET")&&!mutated){mutated=true;const writer=openVectorStore({cacheDir:dir,dim:2,model:"m"});writeVector(writer,"x",new Float32Array([7,8]));writer.db.close();}return result;};
    assert.deepEqual([...await cache.get("x")],[7,8]);
    await cache.close();await cache.close();
  }finally{await cache?.close();await rm(dir,{recursive:true,force:true});}
});
test("cache outages and stalled commands return SQLite and close cleanly",async()=>{
  const dir=await mkdtemp(join(tmpdir(),"lcm-outage-"));let cache;
  try{cache=vectorCache({vectorDim:2,vectorModel:"m",vectorCacheDir:dir,vectorReadCache:"redis",vectorRedisTimeoutMs:10,redisClient:{eval:()=>new Promise(()=>{})}});await cache.set("x",new Float32Array([1,2]));assert.deepEqual([...await cache.get("x")],[1,2]);}finally{await cache?.close();await rm(dir,{recursive:true,force:true});}
});
test("restoring a SQLite file changes cache incarnation token even for old epoch",async()=>{
  const dir=await mkdtemp(join(tmpdir(),"lcm-restore-"));
  try{const store=openVectorStore({cacheDir:dir,dim:2,model:"m"});writeVector(store,"x",new Float32Array([1,2]));store.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");const old=vectorEpoch(store,embeddedIdOf("x"));store.db.close();await copyFile(join(dir,"vectors-2.sqlite"),join(dir,"backup.sqlite"));await copyFile(join(dir,"backup.sqlite"),join(dir,"vectors-2.sqlite"));const restored=openVectorStore({cacheDir:dir,dim:2,model:"m"});assert.notEqual(vectorEpoch(restored,embeddedIdOf("x")),old);restored.db.close();}finally{await rm(dir,{recursive:true,force:true});}
});
