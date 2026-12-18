import { createHash } from "node:crypto";
import { redisDeadline, closeRedis, destroyRedis } from "./redis-lifecycle.js";
export const REDIS_VECTOR_NAMESPACE="dsh-lcm:vector:v1:";
export function assertRedisNamespace(namespace=REDIS_VECTOR_NAMESPACE){
  if(typeof namespace!=="string"||namespace.length<1||namespace.length>256||! /^[A-Za-z0-9][A-Za-z0-9:_-]*$/.test(namespace))throw new TypeError("vectorRedisNamespace must be a non-empty prefix containing only letters, digits, colon, underscore or hyphen");
  const prefix=namespace.endsWith(":")?namespace:namespace+":";
  if(prefix.length>256)throw new TypeError("vectorRedisNamespace must be at most 256 characters after prefix normalization");
  return prefix;
}
const family=({namespace=REDIS_VECTOR_NAMESPACE,databasePath,identityHash})=>assertRedisNamespace(namespace)+encodeURIComponent(String(databasePath))+":"+String(identityHash);
export const redisStoreKey=o=>family(o)+":store:vectors";
export const redisStoreProfileKey=o=>family(o)+":store:profile";
export const redisStoreMetaKey=o=>family(o)+":store:meta";
export const redisStoreStateKey=o=>family(o)+":store:state";
export const redisStoreIndexKey=o=>family(o)+":store:index";
export const migrationTargetKey=o=>family(o)+":store:migration-target";
export const redisStoreProfilesKey=({namespace=REDIS_VECTOR_NAMESPACE,databasePath})=>assertRedisNamespace(namespace)+encodeURIComponent(String(databasePath))+":store:profiles";
const embeddedIdOf=t=>createHash("sha256").update(String(t??""),"utf8").digest("hex");
const floatsToBytes=v=>{const b=Buffer.alloc(v.length*4);for(let i=0;i<v.length;i++)b.writeFloatLE(v[i],i*4);return b;};
const bytesOf=v=>v==null?null:Buffer.isBuffer(v)?v:Buffer.from(v);
const profileStrings=p=>Object.fromEntries(Object.entries(p).map(([k,v])=>[k,String(v??"")]));
const binaryClients=new WeakMap();
// vectors.js redisClient/_redisClientFactory injections bypass connectRedisFromEnv:
// custom clients must supply binary-safe vector hGet replies themselves while keeping
// metadata/state/string commands textual. Only this connector registers the mapped proxy.
const WRITE_SCRIPT="local old=redis.call('HGET',KEYS[1],ARGV[1]); local was=0; if old then was=1 end; local n=tonumber(ARGV[4]); redis.call('HSET',KEYS[1],ARGV[1],ARGV[2]); redis.call('HSET',KEYS[2],ARGV[1],ARGV[3]); redis.call('SADD',KEYS[3],ARGV[1]); redis.call('HINCRBY',KEYS[4],'vector_bytes',n-(old and string.len(old) or 0)); if was==0 then redis.call('HINCRBY',KEYS[4],'vector_entries',1) end; redis.call('HINCRBY',KEYS[5],'data_version',1); redis.call('HSET',KEYS[5],'active','1'); return 1;";
const PROFILE_FIELDS = ["identity_hash", "provider", "model_name", "revision", "dim", "dtype", "byteorder", "task"];
const MIGRATION_CLAIM_SCRIPT = `local migration_claim=1; local marker=redis.call("HGET",KEYS[1],"plan_id"); if marker then if marker~=ARGV[1] then return -1 end; local p=cjson.decode(ARGV[2]); for k,v in pairs(p) do if tostring(redis.call("HGET",KEYS[2],k) or "")~=tostring(v) then return -2 end end; return 2 end; for i=2,6 do if redis.call("EXISTS",KEYS[i])~=0 then return -1 end end; local p=cjson.decode(ARGV[2]); redis.call("HSET",KEYS[1],"plan_id",ARGV[1],"complete","0"); for k,v in pairs(p) do redis.call("HSET",KEYS[2],k,v) end; redis.call("HSET",KEYS[6],"vector_bytes","0","vector_entries","0"); redis.call("SADD",KEYS[7],ARGV[3]); return 1;`;
const MIGRATION_IMPORT_SCRIPT = `local migration_import=1; if redis.call("HGET",KEYS[1],"plan_id")~=ARGV[1] then return -1 end; local old=redis.call("HGET",KEYS[2],ARGV[2]); local oldmeta=redis.call("HGET",KEYS[3],ARGV[2]); if old or oldmeta then if old==ARGV[3] and oldmeta==ARGV[4] then return 0 else return -2 end end; redis.call("HSET",KEYS[2],ARGV[2],ARGV[3]); redis.call("HSET",KEYS[3],ARGV[2],ARGV[4]); redis.call("SADD",KEYS[4],ARGV[2]); redis.call("HINCRBY",KEYS[5],"vector_bytes",tonumber(ARGV[5])); redis.call("HINCRBY",KEYS[5],"vector_entries",1); redis.call("HSET",KEYS[6],"active","1"); return 1;`;
const MIGRATION_COMPLETE_SCRIPT = `local migration_complete=1; if redis.call("HGET",KEYS[1],"plan_id")~=ARGV[1] then return 0 end; redis.call("HSET",KEYS[1],"complete","1"); return 1;`;
export function makeRedisVectorStore({redis,databasePath,namespace=REDIS_VECTOR_NAMESPACE,identityHash,dim,model,profile={},timeoutMs=1000}){
  namespace=assertRedisNamespace(namespace);
  for (const method of ["eval", "hGet", "hGetAll", "hKeys", "hLen", "hSet", "sAdd", "sMembers", "del"]) {
    if (typeof redis?.[method] !== "function") throw new TypeError("Redis vector store requires atomic EVAL and hash/set capabilities");
  }
  const client = redis;
  redis = new Proxy(client, { get(target, key) {
    const value = target[key];
    return typeof value === "function" ? (...args) => redisDeadline(() => value.apply(target,args),timeoutMs,"command") : value;
  }});
  const base={namespace,databasePath,identityHash}, vectors=redisStoreKey(base), index=redisStoreIndexKey(base), stats=redisStoreStateKey(base), prof=redisStoreProfileKey(base);
  let closed=false;
  const guard=()=>{if(closed)throw new Error("Redis vector store is closed");};
  async function registerProfile(extra={}) {
    guard();
    const p=profileStrings({identity_hash:identityHash,provider:"",model_name:model??"",revision:"",dim:dim??"",dtype:"float32",byteorder:"little",task:"retrieval",active:1,archived_at:"",data_version:0,...profile,...extra});
    const existing=await redis.hGetAll(prof);
    if (Object.keys(existing??{}).length) {
      for (const field of PROFILE_FIELDS) if (String(existing[field]??"")!==p[field]) throw new Error("Redis profile mismatch: "+field);
    } else {
      const script="-- STORE_PROFILE\nif redis.call('EXISTS',KEYS[1])==0 then local p=cjson.decode(ARGV[1]); for k,v in pairs(p) do redis.call('HSET',KEYS[1],k,v) end; redis.call('HSETNX',KEYS[2],'vector_bytes',0); redis.call('HSETNX',KEYS[2],'vector_entries',0); redis.call('SADD',KEYS[3],ARGV[2]); end; return 1;";
      await redis.eval(script,{keys:[prof,stats,redisStoreProfilesKey(base)],arguments:[JSON.stringify(p),String(identityHash)]});
      const stored=await redis.hGetAll(prof);
      for (const field of PROFILE_FIELDS) if (String(stored[field]??"")!==p[field]) throw new Error("Redis profile mismatch: "+field);
    }
    return profileRead();
  }
  async function profileRead(){guard();return redis.hGetAll(prof);}
  async function readBytesById(id){
    guard(); const binary=binaryClients.get(client)??client;
    const raw=await redisDeadline(()=>binary.hGet(vectors,String(id)),timeoutMs,"read");
    if(raw==null)return null;
    if(!(raw instanceof Uint8Array))throw new Error("Redis backend returned non-binary vector data");
    const bytes=Buffer.from(raw); validateBytes(bytes); return bytes;
  }
  function validateBytes(raw){
    if(!raw||raw.length===0||raw.length%4||dim&&raw.length!==dim*4)throw new Error("Redis vector dimension mismatch");
    for(let i=0;i<raw.length;i+=4)if(!Number.isFinite(raw.readFloatLE(i)))throw new Error("Redis vector contains non-finite values");
  }
  async function readVectorById(id){const b=await readBytesById(id);if(!b)return null;const v=new Float32Array(b.length/4);for(let i=0;i<v.length;i++)v[i]=b.readFloatLE(i*4);return v;}
  async function readVector(text){return readVectorById(embeddedIdOf(text));}
  async function storeRecord(id,bytes,meta){
    guard();const raw=bytesOf(bytes);validateBytes(raw);
    if(meta?.identity_hash!==undefined&&meta.identity_hash!==identityHash)throw new Error("Redis metadata identity mismatch");
    const m={embedded_id:id,embedded_kind:"text",identity_hash:identityHash,embedded_at:new Date().toISOString(),source_token_count:"",archived:0,...meta};
    await redis.eval(WRITE_SCRIPT,{keys:[vectors,redisStoreMetaKey(base),index,stats,prof],arguments:[String(id),raw,JSON.stringify(m),String(raw.length)]});
    return true;
  }
  async function writeVector(text,v,tokenCount){if(!(v instanceof Float32Array))throw new Error("Redis vector dimension mismatch");return storeRecord(embeddedIdOf(text),floatsToBytes(v),{source_token_count:tokenCount??""});}
  async function claimMigration(planId,extra={}){
    guard();if(typeof planId!=="string"||!planId)throw new TypeError("migration plan id is required");
    const p=profileStrings({identity_hash:identityHash,provider:"",model_name:model??"",revision:"",dim:dim??"",dtype:"float32",byteorder:"little",task:"retrieval",active:1,archived_at:"",data_version:0,...profile,...extra});
    const code=Number(await redis.eval(MIGRATION_CLAIM_SCRIPT,{keys:[migrationTargetKey(base),prof,vectors,redisStoreMetaKey(base),index,stats,redisStoreProfilesKey(base)],arguments:[planId,JSON.stringify(p),String(identityHash)]}));
    if(code===-1)throw new Error("Redis migration target already exists or belongs to another plan");if(code===-2)throw new Error("Redis migration target profile mismatch");if(code!==1&&code!==2)throw new Error("Redis migration target claim failed");return{claimed:code===1,resumed:code===2};
  }
  async function importMigrationRecord(planId,id,bytes,meta={}){
    guard();const raw=bytesOf(bytes);validateBytes(raw);if(meta?.identity_hash!==undefined&&meta.identity_hash!==identityHash)throw new Error("Redis metadata identity mismatch");
    const serialized=JSON.stringify({...meta});const code=Number(await redis.eval(MIGRATION_IMPORT_SCRIPT,{keys:[migrationTargetKey(base),vectors,redisStoreMetaKey(base),index,stats,prof],arguments:[String(planId),String(id),raw,serialized,String(raw.length)]}));
    if(code===-1)throw new Error("Redis migration plan claim missing or mismatched");if(code===-2)throw new Error("Redis migration record conflicts with existing target data");if(code!==0&&code!==1)throw new Error("Redis migration record import failed");return code===1;
  }
  async function completeMigration(planId){guard();return Number(await redis.eval(MIGRATION_COMPLETE_SCRIPT,{keys:[migrationTargetKey(base)],arguments:[String(planId)]}))===1;}
  async function importVectorRecord(id,b,meta={}){return storeRecord(String(id),b,meta);}
  async function readMeta(id){guard();const m=await redis.hGet(redisStoreMetaKey(base),String(id));return m?JSON.parse(String(m)):null;}
  async function storeStats(){guard();const s=await redis.hGetAll(stats);return{entries:await redis.hLen(vectors),bytes:Number(s.vector_bytes??0)};}
  async function allEmbeddedIds(){guard();return new Set(await redis.hKeys(vectors));}
  async function allMetaIds(){guard();return new Set(await redis.hKeys(redisStoreMetaKey(base)));}
  async function storeVersion(){const p=await profileRead();return Number(p.data_version??0);}
  async function setState(k,v){guard();return redis.hSet(stats,{[String(k)]:String(v)});}
  async function getState(k){guard();return redis.hGet(stats,String(k));}
 async function pruneForeign(){guard();const list=redisStoreProfilesKey({namespace,databasePath}),ids=redis.sMembers?await redis.sMembers(list):[];let removed=0,bytes=0;for(const otherId of ids){if(otherId===identityHash)continue;const other={namespace,databasePath,identityHash:otherId},key=redisStoreKey(other),metaKey=redisStoreMetaKey(other),stateKey=redisStoreStateKey(other),profileKey=redisStoreProfileKey(other),idx=redisStoreIndexKey(other);const old=redis.hGetAll?await redis.hGetAll(stateKey):{};bytes+=Number(old.vector_bytes??0);removed+=Number(old.vector_entries??(redis.hLen?await redis.hLen(key):0));await redis.del(key,metaKey,stateKey,profileKey,idx);if(redis.sRem)await redis.sRem(list,otherId);}return{removed,bytes};}
  async function close(){closed=true;}
  return{backend:"redis",file:databasePath,identity:identityHash,identityHash,dim,model,migrationTargetKey:migrationTargetKey(base),embeddedId:embeddedIdOf,registerProfile,claimMigration,importMigrationRecord,completeMigration,profile:profileRead,writeVector,importVectorRecord,readVector,readVectorById,readBytesById,readMeta,storeStats,allEmbeddedIds,allMetaIds,storeVersion,setState,getState,pruneForeign,close};
}
 export async function connectRedisFromEnv({url,timeoutMs=1000,requiredBytes=1300000000,_redisModule,_createClientFactory}) {
  const redisModule=_redisModule??await import("redis");
  const createClient=_createClientFactory??redisModule.createClient;
  const client=createClient({url,socket:{connectTimeout:timeoutMs,reconnectStrategy:false}});
  client.on("error",()=>{});
  const binaryRedis=typeof client.withTypeMapping==="function"?client.withTypeMapping({[redisModule.RESP_TYPES.BLOB_STRING]:Buffer}):client;
  binaryClients.set(client,binaryRedis);
  try {
   const command = op => redisDeadline(op,timeoutMs,"initialization",()=>destroyRedis(client));
   await command(()=>client.connect());
   await command(()=>client.ping());
   const policy=await command(()=>client.configGet("maxmemory-policy")),pol=String(policy?.["maxmemory-policy"]??"").toLowerCase();
   if(pol!=="noeviction")throw new Error("Redis backend requires maxmemory-policy noeviction");
   const append=await command(()=>client.configGet("appendonly")),save=await command(()=>client.configGet("save"));
   if(String(append?.appendonly??"").toLowerCase()!=="yes"&&String(save?.save??"").trim()==="")throw new Error("Redis backend requires AOF or RDB persistence");
   if(requiredBytes>0){const mem=await command(()=>client.configGet("maxmemory")),limit=Number(mem?.maxmemory??0),info=await command(()=>client.info("memory")),u=info.match(/^used_memory:(\d+)/m);if(!u||!Number.isSafeInteger(limit)||limit<=0||limit-Number(u[1])<requiredBytes)throw new Error("Redis capacity gate failed: expected at least "+requiredBytes+" free bytes");}
   return client;
  } catch(error) {await closeRedis(client,timeoutMs);throw error;}
 }
