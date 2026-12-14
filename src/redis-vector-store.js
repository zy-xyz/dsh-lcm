import { createHash } from "node:crypto";
export const REDIS_VECTOR_NAMESPACE="dsh-lcm:vector:v1:";
const family=({namespace=REDIS_VECTOR_NAMESPACE,databasePath,identityHash})=>namespace+encodeURIComponent(String(databasePath))+":"+String(identityHash);
export const redisStoreKey=o=>family(o)+":store:vectors";
export const redisStoreProfileKey=o=>family(o)+":store:profile";
export const redisStoreMetaKey=o=>family(o)+":store:meta";
export const redisStoreStateKey=o=>family(o)+":store:state";
export const redisStoreIndexKey=o=>family(o)+":store:index";
export const redisStoreProfilesKey=({namespace=REDIS_VECTOR_NAMESPACE,databasePath})=>namespace+encodeURIComponent(String(databasePath))+":store:profiles";
const embeddedIdOf=t=>createHash("sha256").update(String(t??""),"utf8").digest("hex");
const floatsToBytes=v=>{const b=Buffer.alloc(v.length*4);for(let i=0;i<v.length;i++)b.writeFloatLE(v[i],i*4);return b;};
const bytesOf=v=>v==null?null:Buffer.isBuffer(v)?v:Buffer.from(v);
const profileStrings=p=>Object.fromEntries(Object.entries(p).map(([k,v])=>[k,String(v??"")]));
const binaryClients=new WeakMap();
// vectors.js redisClient/_redisClientFactory injections bypass connectRedisFromEnv:
// custom clients must supply binary-safe vector hGet replies themselves while keeping
// metadata/state/string commands textual. Only this connector registers the mapped proxy.
const WRITE_SCRIPT="local old=redis.call('HGET',KEYS[1],ARGV[1]); local was=0; if old then was=1 end; local n=tonumber(ARGV[4]); redis.call('HSET',KEYS[1],ARGV[1],ARGV[2]); redis.call('HSET',KEYS[2],ARGV[1],ARGV[3]); redis.call('SADD',KEYS[3],ARGV[1]); redis.call('HINCRBY',KEYS[4],'vector_bytes',n-(old and string.len(old) or 0)); if was==0 then redis.call('HINCRBY',KEYS[4],'vector_entries',1) end; redis.call('HINCRBY',KEYS[5],'data_version',1); redis.call('HSET',KEYS[5],'active','1'); return 1;";
export function makeRedisVectorStore({redis,databasePath,namespace=REDIS_VECTOR_NAMESPACE,identityHash,dim,model,profile={}}){
 if(!redis||typeof redis.get!=="function"||typeof redis.set!=="function")throw new TypeError("Redis vector store requires Redis client");const base={namespace,databasePath,identityHash},vectors=redisStoreKey(base),index=redisStoreIndexKey(base),stats=redisStoreStateKey(base),prof=redisStoreProfileKey(base);let closed=false;const guard=()=>{if(closed)throw new Error("Redis vector store is closed");};
 async function registerProfile(extra={}){guard();const p=profileStrings({identity_hash:identityHash,provider:"",model_name:model??"",revision:"",dim:dim??"",dtype:"float32",byteorder:"little",task:"retrieval",active:1,archived_at:"",data_version:0,...profile,...extra});if(redis.hSet){const existing=await redis.hGetAll(prof);if(Object.keys(existing??{}).length===0)await redis.hSet(prof,p);else{const stable={...p};delete stable.data_version;delete stable.archived_at;await redis.hSet(prof,stable);}if(redis.hSetNX)await redis.hSetNX(stats,"vector_bytes","0");else if(!(await redis.hGet(stats,"vector_bytes")))await redis.hSet(stats,{vector_bytes:"0"});if(redis.sAdd)await redis.sAdd(redisStoreProfilesKey({namespace,databasePath}),identityHash);return{...p,...await redis.hGetAll(prof)};}await redis.set(prof,JSON.stringify(p));if(redis.sAdd)await redis.sAdd(redisStoreProfilesKey({namespace,databasePath}),identityHash);return p;}
 async function profileRead(){guard();if(redis.hGetAll)return redis.hGetAll(prof);const raw=await redis.get(prof);return raw?JSON.parse(raw):{};}
 async function readBytesById(id){guard();if(redis.hGet){const binaryRedis=binaryClients.get(redis)??redis;return bytesOf(await binaryRedis.hGet(vectors,String(id)));}const all=JSON.parse((await redis.get(vectors))??"{}");return all[String(id)]?Buffer.from(all[String(id)],"base64"):null;}
 async function readVectorById(id){const b=await readBytesById(id);if(!b||dim&&b.length!==dim*4)return null;const v=new Float32Array(b.length/4);for(let i=0;i<v.length;i++)v[i]=b.readFloatLE(i*4);return v;}
 async function readVector(text){return readVectorById(embeddedIdOf(text));}
 async function storeRecord(id,bytes,meta){guard();const raw=bytesOf(bytes);if(!raw||raw.length===0||raw.length%4)throw new Error("vector must be a non-empty float32 blob");const m={embedded_id:id,embedded_kind:"text",identity_hash:identityHash,embedded_at:new Date().toISOString(),source_token_count:"",archived:0,...meta},mjson=JSON.stringify(m);
  if(typeof redis.eval==="function"){await redis.eval(WRITE_SCRIPT,{keys:[vectors,redisStoreMetaKey(base),index,stats,prof],arguments:[String(id),raw,mjson,String(raw.length)]});}
  else {const old=await readBytesById(id);if(redis.multi){await redis.multi().hSet(vectors,{[String(id)]:raw}).hSet(redisStoreMetaKey(base),{[String(id)]:mjson}).sAdd(index,String(id)).exec();}else{await redis.hSet(vectors,{[String(id)]:raw});await redis.hSet(redisStoreMetaKey(base),{[String(id)]:mjson});await redis.sAdd(index,String(id));}const p=await profileRead(),v=Number(p.data_version??0)+1;if(redis.hSet)await redis.hSet(prof,{data_version:String(v),active:"1"});const s=await redis.hGetAll(stats);await redis.hSet(stats,{vector_bytes:String(Number(s.vector_bytes??0)-(old?.length??0)+raw.length),vector_entries:String(Number(s.vector_entries??0)+(old?0:1))});}
  return true;}
 async function writeVector(text,v,tokenCount){guard();if(!(v instanceof Float32Array)||dim&&v.length!==dim)throw new Error("Redis vector store dimension mismatch");return storeRecord(embeddedIdOf(text),floatsToBytes(v),{source_token_count:tokenCount??""});}
 async function importVectorRecord(id,b,meta={}){return storeRecord(String(id),b,meta);}
 async function readMeta(id){guard();if(!redis.hGet)return null;const m=await redis.hGet(redisStoreMetaKey(base),String(id));return m?JSON.parse(String(m)):null;}
 async function storeStats(){guard();if(redis.hLen&&redis.hGetAll){const s=await redis.hGetAll(stats);return{entries:await redis.hLen(vectors),bytes:Number(s.vector_bytes??0)};}const ids=await allEmbeddedIds();let bytes=0;for(const id of ids){const b=await readBytesById(id);if(b)bytes+=b.length;}return{entries:ids.size,bytes};}
 async function allEmbeddedIds(){guard();return new Set(redis.hKeys?await redis.hKeys(vectors):redis.sMembers?await redis.sMembers(index):[]);}
 async function storeVersion(){const p=await profileRead();return Number(p.data_version??0);}
 async function setState(k,v){guard();if(redis.hSet)return redis.hSet(stats,{[String(k)]:String(v)});return redis.set(stats+":"+String(k),String(v));}
 async function getState(k){guard();if(redis.hGet)return redis.hGet(stats,String(k));return redis.get(stats+":"+String(k));}
 async function pruneForeign(){guard();const list=redisStoreProfilesKey({namespace,databasePath}),ids=redis.sMembers?await redis.sMembers(list):[];let removed=0,bytes=0;for(const otherId of ids){if(otherId===identityHash)continue;const other={namespace,databasePath,identityHash:otherId},key=redisStoreKey(other),metaKey=redisStoreMetaKey(other),stateKey=redisStoreStateKey(other),profileKey=redisStoreProfileKey(other),idx=redisStoreIndexKey(other);const old=redis.hGetAll?await redis.hGetAll(stateKey):{};bytes+=Number(old.vector_bytes??0);removed+=Number(old.vector_entries??(redis.hLen?await redis.hLen(key):0));await redis.del(key,metaKey,stateKey,profileKey,idx);if(redis.sRem)await redis.sRem(list,otherId);}return{removed,bytes};}
 async function close(){closed=true;}
 return{backend:"redis",file:databasePath,identity:identityHash,identityHash,dim,model,embeddedId:embeddedIdOf,registerProfile,profile:profileRead,writeVector,importVectorRecord,readVector,readVectorById,readBytesById,readMeta,storeStats,allEmbeddedIds,storeVersion,setState,getState,pruneForeign,close};
}
 export async function connectRedisFromEnv({url,timeoutMs=1000,requiredBytes=1300000000,_redisModule,_createClientFactory}) {
  const redisModule=_redisModule??await import("redis");
  const createClient=_createClientFactory??redisModule.createClient;
  const client=createClient({url,socket:{connectTimeout:timeoutMs,reconnectStrategy:false}});
  client.on("error",()=>{});
  const binaryRedis=typeof client.withTypeMapping==="function"?client.withTypeMapping({[redisModule.RESP_TYPES.BLOB_STRING]:Buffer}):client;
  binaryClients.set(client,binaryRedis);
  try {
   await client.connect();
   await client.ping();
   const policy=await client.configGet("maxmemory-policy"),pol=String(policy?.["maxmemory-policy"]??"").toLowerCase();
   if(pol!=="noeviction")throw new Error("Redis backend requires maxmemory-policy noeviction");
   const append=await client.configGet("appendonly"),save=await client.configGet("save");
   if(String(append?.appendonly??"").toLowerCase()!=="yes"&&String(save?.save??"").trim()==="")throw new Error("Redis backend requires AOF or RDB persistence");
   if(requiredBytes>0){const mem=await client.configGet("maxmemory"),limit=Number(mem?.maxmemory??0),info=await client.info("memory"),u=info.match(/^used_memory:(\d+)/m);if(!u||!Number.isSafeInteger(limit)||limit<=0||limit-Number(u[1])<requiredBytes)throw new Error("Redis capacity gate failed: expected at least "+requiredBytes+" free bytes");}
   return client;
  } catch(error) {try{await client.quit();}catch{}throw error;}
 }
