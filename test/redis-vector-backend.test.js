import assert from "node:assert/strict";
import test from "node:test";
import {mkdtemp,mkdir,writeFile,rm} from "node:fs/promises";
import {join} from "node:path";
import {tmpdir} from "node:os";
import { resolveVectorConfig, vectorCache, vectorCacheStats, pruneForeignVectorCaches } from "../src/vectors.js";
import { resolveConfig as resolveEngineConfig } from "../src/config.js";
import { insightRoutes } from "../src/insight.js";
import { connectRedisFromEnv, makeRedisVectorStore, redisStoreProfileKey, redisStoreStateKey } from "../src/redis-vector-store.js";

import { fakeRedisStore as fakeRedis } from "./fake-redis-store.js";
import { fakeRedisCache } from "./fake-redis-cache.js";

function nodeRedisEquivalent() {
 const backingRedis=fakeRedis(),hashes=backingRedis.hashes, mappingCalls=[]; let mapping;
 const hash=k=>{let h=hashes.get(k);if(!h){h=new Map();hashes.set(k,h);}return h;};
 const read=(k,f)=>{const value=hash(k).get(f);if(value===undefined)return null;if(Buffer.isBuffer(value))return mapping?.[36]===Buffer?Buffer.from(value):value.toString("utf8");return String(value);};
 const backing=backingRedis;
 const base={...backing,mappingCalls,on(){return this;},async connect(){return this;},async ping(){return "PONG";},async get(){return null;},async set(){return "OK";},async configGet(k){if(k==="maxmemory-policy")return {"maxmemory-policy":"noeviction"};if(k==="appendonly")return {appendonly:"yes"};return {};},async hSet(k,fields){const h=hash(k);for(const [f,v] of Object.entries(fields))h.set(f,Buffer.isBuffer(v)?Buffer.from(v):String(v));return Object.keys(fields).length;},async hGet(k,f){return read(k,f);},async hGetAll(k){return Object.fromEntries(hash(k).entries());},async hSetNX(k,f,v){const h=hash(k);if(h.has(f))return 0;h.set(f,String(v));return 1;},async hLen(k){return hash(k).size;},async hKeys(k){return [...hash(k).keys()];},async sAdd(){return 1;},async sMembers(){return [];},withTypeMapping(next){mappingCalls.push(next);const proxy=Object.create(base);mapping=next;return proxy;},async quit(){}};
 return base;
}

test('insight app cold,error and warm paths release Redis backend clients',async()=>{
 const dir='/tmp/insight-redis-life-'+Date.now();let opened=0,closed=0;const raw=resolveEngineConfig({vectorEnabled:true,vectorStoreBackend:'redis',vectorDim:2,vectorModel:'m',vectorCacheDir:dir});const cfg={...raw,...resolveVectorConfig(raw),_redisClientFactory:async()=>{opened++;const redis=fakeRedis();redis.quit=async()=>{closed++;};return redis;}};let fail=false;const ctx={get(name){if(name==='sessions')return{list(){if(fail)throw Error('fixture failure');return[];},get(){return null;}};return null;},logger:{warn(){}}};const route=insightRoutes(ctx,cfg)[0];const call=async()=>{let status=0,body='';const res={writeHead(code){status=code;},end(payload){body=payload;}};await route.handler({method:'GET',url:'/app',socket:{remoteAddress:'127.0.0.1'}},res);return{status,body};};try{fail=true;assert.equal((await call()).status,500);assert.equal(opened,1);assert.equal(closed,1,'handler error closes exactly once');fail=false;assert.equal((await call()).status,200);assert.equal(opened,3,'error plus cold app report opens only its two independent Redis reads');assert.equal(closed,3,'error and cold report release all clients');assert.equal((await call()).status,200);assert.equal(opened,3,'warm snapshot does not proliferate clients');assert.equal(closed,3);}finally{await import('node:fs/promises').then(fs=>fs.rm(dir,{recursive:true,force:true}));}
});
test('insight session route releases Redis backend client on its cold response',async()=>{
 const dir=await mkdtemp('/tmp/insight-session-life-'),previous=process.env.DSH_HOME;process.env.DSH_HOME=dir;let opened=0,closed=0;const id='session-lifecycle',workspace=join(dir,'sessions','workspace',id);await mkdir(workspace,{recursive:true});await writeFile(join(workspace,'session.v4.jsonl.zstd'),Buffer.alloc(0));const raw=resolveEngineConfig({vectorEnabled:true,vectorStoreBackend:'redis',vectorDim:2,vectorModel:'m',vectorCacheDir:join(dir,'vectors')});const cfg={...raw,...resolveVectorConfig(raw),_redisClientFactory:async()=>{opened++;const redis=fakeRedis();redis.quit=async()=>{closed++;};return redis;}};const session={id,log:[],requestHeader(){return{};},snapshotEvents(){return[];}};const ctx={get(name){if(name==='sessions')return{list:()=>[session],get:()=>session};return undefined;},logger:{warn(){}}};try{const route=insightRoutes(ctx,cfg)[1];let status=0;const res={writeHead(code){status=code;},end(){}};await route.handler({method:'GET',url:'/session?id='+id,socket:{remoteAddress:'127.0.0.1'}},res);assert.equal(status,200);assert.equal(opened,1);assert.equal(closed,1,'session response releases its probe client');}finally{process.env.DSH_HOME=previous;await rm(dir,{recursive:true,force:true});}
});
test('backend matrix defaults and rejects redundant proxy',()=>{
  assert.equal(resolveVectorConfig({}).storeBackend,'sqlite');
  assert.equal(resolveVectorConfig({}).redisNamespace,'dsh-lcm:vector:v1:');
  assert.throws(()=>resolveVectorConfig({vectorRedisNamespace:""}),/vectorRedisNamespace/u);
  assert.throws(()=>resolveVectorConfig({vectorRedisNamespace:"bad*prefix:"}),/vectorRedisNamespace/u);
  assert.equal(resolveVectorConfig({vectorRedisNamespace:"dsh-lcm:acceptance:x:dsh-lcm:vector:v1:"}).redisNamespace,"dsh-lcm:acceptance:x:dsh-lcm:vector:v1:");
  assert.equal(resolveVectorConfig({}).readCache,'off');
 assert.equal(resolveVectorConfig({vectorStoreBackend:'redis'}).storeBackend,'redis');
 assert.throws(()=>resolveVectorConfig({vectorStoreBackend:'redis',vectorReadCache:'redis'}),/vectorReadCache.*sqlite/u);
 assert.throws(()=>resolveVectorConfig({vectorStoreBackend:'bad'}),/vectorStoreBackend/u);
});
test("Redis vector backend facade confines create/read/update and migration keys to configured namespace",async()=>{
 const namespace="dsh-lcm:acceptance:backend:dsh-lcm:vector:v1:",redis=fakeRedis();
 const cfg={vectorEnabled:true,vectorStoreBackend:"redis",vectorDim:2,vectorModel:"m",vectorCacheDir:"/tmp/redis-ns",vectorRedisNamespace:namespace,redisClient:redis};
 const cache=vectorCache(cfg);
 try{
  await cache.set("x",Float32Array.from([1,2]));assert.deepEqual([...await cache.get("x")],[1,2]);
  await cache.set("x",Float32Array.from([3,4]));assert.deepEqual([...await cache.get("x")],[3,4]);
  const store=await cache._store();assert.ok(store.migrationTargetKey.startsWith(namespace));
  const migration=makeRedisVectorStore({redis,databasePath:"/tmp/redis-ns-migration.sqlite",namespace,identityHash:"migration-identity",dim:2,model:"m"});
  await migration.claimMigration("namespace-plan",{identity_hash:migration.identity});
  await migration.importMigrationRecord("namespace-plan","migration-id",Buffer.from(new Float32Array([5,6]).buffer),{identity_hash:migration.identity,embedded_id:"migration-id"});
  assert.deepEqual([...await migration.readVectorById("migration-id")],[5,6]);
  const keys=[...redis.hashes.keys(),...redis.sets.keys()];assert.ok(keys.length>0);assert.ok(keys.every(key=>key.startsWith(namespace)),keys.join("\n"));
  await migration.close();
 }finally{await cache.close();}
});

test('Redis vector store keeps isolated full identity keys and profile/meta/state',async()=>{
 const redis=fakeRedis(); const store=makeRedisVectorStore({redis,databasePath:'/tmp/a.sqlite',namespace:'dsh-lcm:vector-store:v1:',identityHash:'i'.repeat(64),dim:2,model:'m'});
 await store.registerProfile({provider:'p',model_name:'m',dim:2});
 await store.writeVector('hello',Float32Array.from([1,-2]),3);
 const got=await store.readVector('hello'); assert.deepEqual([...got],[1,-2]);
 assert.deepEqual(await store.storeStats(),{entries:1,bytes:8});
 assert.equal((await store.allEmbeddedIds()).size,1);
 assert.ok([...redis.hashes.keys()].some(k=>k.includes('i'.repeat(64))&&k.endsWith(':store:vectors')), 'identity owns a vector hash');
 assert.ok([...redis.hashes.values()].some(v=>v.has(store.embeddedId('hello'))), 'vector id is a hash field');
 await store.close();
});

test('Redis connection failure closes the acquired client and preserves the original error',async()=>{
 for(const quitFails of [false,true]){
  const failure=new Error('connect rejected'),redis=nodeRedisEquivalent();let closed=0,probed=0;
  redis.connect=async()=>{throw failure;};
  redis.quit=async()=>{closed++;if(quitFails)throw new Error('quit rejected');};
  redis.ping=async()=>{probed++;};
  await assert.rejects(connectRedisFromEnv({url:'redis://equivalent',_redisModule:{RESP_TYPES:{BLOB_STRING:36}},_createClientFactory:()=>redis}),error=>error===failure);
  assert.equal(closed,1,'connect rejection attempts cleanup exactly once');
  assert.equal(probed,0,'failed connect never probes Redis policy or capacity');
 }
});

// Equivalent API unit coverage, not a real node-redis RESP/socket integration test.
test('Redis node client mapping preserves vector bytes while metadata stays string',async()=>{
 let connected;
 const redis=await connectRedisFromEnv({url:'redis://equivalent',requiredBytes:0,_redisModule:{RESP_TYPES:{BLOB_STRING:36}},_createClientFactory:()=>{connected=nodeRedisEquivalent();return connected;}});
 const identityHash='b'.repeat(64),base={namespace:'dsh-lcm:vector-store:v1:',databasePath:'/tmp/binary.sqlite',identityHash};
 const store=makeRedisVectorStore({redis,databasePath:base.databasePath,namespace:base.namespace,identityHash,dim:4,model:'m'});
 await store.registerProfile({provider:'p',model_name:'m'});
 const values=Float32Array.from([1.5,-0,1.25,-2.75]);
 await store.writeVector('binary',values,4);
 const bytes=await store.readBytesById(store.embeddedId('binary'));
 assert.ok(Buffer.isBuffer(bytes),'mapped hGet must return Buffer');
 assert.deepEqual(bytes,Buffer.from(values.buffer),'vector bytes must survive a Redis round trip');
 assert.equal(connected.mappingCalls.length,1);
 assert.equal(connected.mappingCalls[0][36],Buffer,'mapping must target RESP BLOB_STRING only');
 assert.equal(typeof await redis.hGet(redisStoreProfileKey(base),'model_name'),'string','profile fields remain strings');
 assert.equal(typeof await redis.hGet(redisStoreStateKey(base),'vector_bytes'),'string','state fields remain strings');
 await store.close();
});

test('vectorCache factory routes redis backend without SQLite fallback',async()=>{
 const redis=fakeRedis(); const cfg={vectorEnabled:true,vectorStoreBackend:'redis',vectorDim:2,vectorModel:'m',vectorCacheDir:'/tmp/unused',redisClient:redis}; const cache=vectorCache(cfg); await cache.set('x',Float32Array.from([3,4])); assert.deepEqual([...await cache.get('x')],[3,4]); await cache.close();
});
test('Redis facade exposes stats and foreign-profile pruning through production call paths',async()=>{
 const redis=fakeRedis(),cfg={vectorEnabled:true,vectorStoreBackend:'redis',vectorDim:2,vectorModel:'m',vectorCacheDir:'/tmp/unused',redisClient:redis};
 const cache=vectorCache(cfg);await cache.set('keep',Float32Array.from([1,2]));await cache.close();
 const before=await vectorCacheStats(cfg);assert.equal(before.files,1);assert.equal(before.bytes,8);
 const other=makeRedisVectorStore({redis,databasePath:'/tmp/unused/vectors-2.sqlite',identityHash:'foreign',dim:2,model:'old'});await other.registerProfile();await other.writeVector('drop',Float32Array.from([4,5]));
 const pruned=await pruneForeignVectorCaches(cfg);assert.deepEqual(pruned,{removed:1,bytes:8});assert.equal((await vectorCacheStats(cfg)).files,1);await other.close();
});
test('SQLite cache prune bounds a hung owned Redis quit and preserves prune result',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'lcm-prune-close-')),client=fakeRedisCache();let destroyed=0,quitCalls=0;
 client.quit=()=>{quitCalls++;return new Promise(()=>{});};client.destroy=()=>{destroyed++;};
 const base={vectorEnabled:true,vectorDim:2,vectorModel:'current',vectorCacheDir:dir,vectorReadCache:'redis',vectorRedisTimeoutMs:20,redisCredentialResolver:async()=>"redis://localhost",_redisClientFactory:async()=>client};
 const current=vectorCache({...base,vectorReadCache:'off'}),foreign=vectorCache({...base,vectorModel:'foreign',vectorReadCache:'off'});
 try{await current.set('keep',Float32Array.from([1,2]));await foreign.set('drop',Float32Array.from([3,4]));await Promise.all([current.close(),foreign.close()]);
   const pruneStarted=Date.now(),result=await pruneForeignVectorCaches(base),elapsed=Date.now()-pruneStarted;
   assert.deepEqual(result,{removed:1,bytes:8});assert.ok(elapsed<500,`prune should be bounded, took ${elapsed}ms`);assert.equal(quitCalls,1);assert.ok(destroyed>=1,'timed-out quit triggers force cleanup');
 }finally{await Promise.all([current.close(),foreign.close()]);await rm(dir,{recursive:true,force:true});}
});
test('Redis facade closes an acquired client when profile initialization fails',async()=>{let closed=0;const redis=fakeRedis();redis.hSet=async()=>{throw Error('profile write failed');};redis.quit=async()=>{closed++;};const cache=vectorCache({vectorEnabled:true,vectorStoreBackend:'redis',vectorDim:2,vectorModel:'m',vectorCacheDir:'/tmp/unused',_redisClientFactory:async()=>redis});await assert.rejects(cache.get('x'),/unavailable/u);await cache.close();assert.equal(closed,1,'failed initialization must release acquired client exactly once');});
test('redis backend does not fallback to SQLite when connection is unavailable',async()=>{
 const cache=vectorCache({vectorEnabled:true,vectorStoreBackend:'redis',vectorDim:2,vectorModel:'m',vectorCacheDir:'/tmp/unused',vectorRedisCredential:'MISSING_REDIS_FOR_TEST'}); await assert.rejects(cache.get('x'),/Redis credentials are not configured/u);
});
