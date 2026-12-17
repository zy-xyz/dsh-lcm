import { createHash } from "node:crypto";
import { redisDeadline, closeRedis, destroyRedis } from "./redis-lifecycle.js";
import { assertRedisNamespace, REDIS_VECTOR_NAMESPACE } from "./redis-vector-store.js";

const PREFIX = REDIS_VECTOR_NAMESPACE;
export function redisVectorKey({ databasePath, namespace = PREFIX, identityHash, embeddedId }) {
  namespace=assertRedisNamespace(namespace);
  const db = createHash("sha256").update(String(databasePath)).digest("hex");
  return namespace + ":cache:" + db + ":" + String(identityHash) + ":" + String(embeddedId);
}
function namespaceKeys({databasePath,namespace=PREFIX,identityHash}) {
  namespace=assertRedisNamespace(namespace);
  const db=createHash("sha256").update(String(databasePath)).digest("hex");
  const root=namespace+":cache:"+db+":"+String(identityHash)+":lru:";
  return [root+"data",root+"sizes",root+"epochs",root+"order",root+"accounting"];
}
// Per-namespace accounting charges 2x encoded payload plus 1 KiB/object for allocator/hash/zset headroom.
const CAPS_LUA=`-- CACHE_CAPS
local entries=redis.call('HGET',KEYS[5],'cap_entries'); local bytes=redis.call('HGET',KEYS[5],'cap_bytes'); if entries and tonumber(entries)~=tonumber(ARGV[1]) then return 0 end; if bytes and tonumber(bytes)~=tonumber(ARGV[2]) then return 0 end; if not entries then redis.call('HSET',KEYS[5],'cap_entries',ARGV[1]) end; if not bytes then redis.call('HSET',KEYS[5],'cap_bytes',ARGV[2]) end; return 1;`;
const PUT_LUA=`-- CACHE_PUT
local now=tonumber(ARGV[1]); local maxEntries=tonumber(ARGV[2]); local maxBytes=tonumber(ARGV[3]); local ttl=tonumber(ARGV[4]); local id=ARGV[5]; local epoch=ARGV[6]; local payload=ARGV[7]; local charge=tonumber(ARGV[8]);
local expired=redis.call('ZRANGEBYSCORE',KEYS[4],'-inf',now,'LIMIT',0,maxEntries+1);
for _,x in ipairs(expired) do local n=tonumber(redis.call('HGET',KEYS[2],x) or '0'); redis.call('HDEL',KEYS[1],x); redis.call('HDEL',KEYS[2],x); redis.call('HDEL',KEYS[3],x); redis.call('ZREM',KEYS[4],x); if n>0 then redis.call('HINCRBY',KEYS[5],'bytes',-n); redis.call('HINCRBY',KEYS[5],'entries',-1); end end;
if charge>maxBytes then return 0 end;
local old=tonumber(redis.call('HGET',KEYS[2],id) or '0'); if old>0 then redis.call('HINCRBY',KEYS[5],'bytes',-old); redis.call('HINCRBY',KEYS[5],'entries',-1); end;
redis.call('HSET',KEYS[1],id,payload); redis.call('HSET',KEYS[2],id,charge); redis.call('HSET',KEYS[3],id,epoch); redis.call('ZADD',KEYS[4],now+ttl,id); redis.call('HINCRBY',KEYS[5],'bytes',charge); redis.call('HINCRBY',KEYS[5],'entries',1);
while tonumber(redis.call('HGET',KEYS[5],'entries') or '0')>maxEntries or tonumber(redis.call('HGET',KEYS[5],'bytes') or '0')>maxBytes do local oldest=redis.call('ZRANGE',KEYS[4],0,0)[1]; if not oldest then break end; local n=tonumber(redis.call('HGET',KEYS[2],oldest) or '0'); redis.call('HDEL',KEYS[1],oldest); redis.call('HDEL',KEYS[2],oldest); redis.call('HDEL',KEYS[3],oldest); redis.call('ZREM',KEYS[4],oldest); if n>0 then redis.call('HINCRBY',KEYS[5],'bytes',-n); redis.call('HINCRBY',KEYS[5],'entries',-1); end end; return 1;`;
const GET_LUA=`-- CACHE_GET
local now=tonumber(ARGV[1]); local id=ARGV[2]; local expected=ARGV[3]; local epoch=redis.call('HGET',KEYS[3],id); local payload=redis.call('HGET',KEYS[1],id); if not payload or epoch~=expected then return nil end; local score=redis.call('ZSCORE',KEYS[4],id); if not score or tonumber(score)<=now then local n=tonumber(redis.call('HGET',KEYS[2],id) or '0'); redis.call('HDEL',KEYS[1],id); redis.call('HDEL',KEYS[2],id); redis.call('HDEL',KEYS[3],id); redis.call('ZREM',KEYS[4],id); if n>0 then redis.call('HINCRBY',KEYS[5],'bytes',-n); redis.call('HINCRBY',KEYS[5],'entries',-1); end; return nil end; redis.call('ZADD',KEYS[4],now+tonumber(ARGV[4]),id); return {epoch,payload};`;
const DEL_LUA=`-- CACHE_DEL
local id=ARGV[1]; local n=tonumber(redis.call('HGET',KEYS[2],id) or '0'); redis.call('HDEL',KEYS[1],id); redis.call('HDEL',KEYS[2],id); redis.call('HDEL',KEYS[3],id); redis.call('ZREM',KEYS[4],id); if n>0 then redis.call('HINCRBY',KEYS[5],'bytes',-n); redis.call('HINCRBY',KEYS[5],'entries',-1); end; return 1;`;
function encode(vector){const b=Buffer.allocUnsafe(vector.byteLength);for(let i=0;i<vector.length;i++)b.writeFloatLE(vector[i],i*4);return b.toString("base64");}
function decode(raw){const b=Buffer.from(raw,"base64");if(b.length===0||b.length%4!==0)return null;const v=new Float32Array(b.length/4);for(let i=0;i<v.length;i++)v[i]=b.readFloatLE(i*4);return v;}
/** SQLite-only Redis read-through proxy, atomically bounded per DB+identity namespace. */
export function makeRedisVectorCache({redis,databasePath,namespace=PREFIX,identityHash,maxEntries=1000,maxBytes=32*1024*1024,ttlMs=30000,timeoutMs=25,readEpoch}) {
 if(!Number.isSafeInteger(maxEntries)||maxEntries<1)throw new TypeError("maxEntries must be a positive integer");if(!Number.isSafeInteger(maxBytes)||maxBytes<4)throw new TypeError("maxBytes must be >= 4");if(typeof redis?.eval!=="function")throw new TypeError("Redis cache requires atomic EVAL support");const keys=namespaceKeys({databasePath,namespace,identityHash});let disabledUntil=0,closed=false;
 const timed=async(op)=>{if(closed||Date.now()<disabledUntil)return null;let timer;try{return await Promise.race([Promise.resolve().then(op),new Promise(resolve=>{timer=setTimeout(()=>{disabledUntil=Date.now()+1000;resolve(null);},timeoutMs);})]);}catch{disabledUntil=Date.now()+1000;return null;}finally{clearTimeout(timer);}};
 const ensureCaps=async()=>{const result=await timed(()=>redis.eval(CAPS_LUA,{keys,arguments:[String(maxEntries),String(maxBytes)]}));if(result===0)throw new Error("Redis vector cache capacity mismatch for initialized namespace");return result===1;};
 return {async get(embeddedId,expectedEpoch){if(!(await ensureCaps()))return null;const before=await readEpoch(embeddedId),token=expectedEpoch===undefined?before:expectedEpoch;if(token!==before)return null;const result=await timed(()=>redis.eval(GET_LUA,{keys,arguments:[String(Date.now()),String(embeddedId),String(token),String(ttlMs)]}));if(!Array.isArray(result)||result.length!==2)return null;try{if(String(result[0])!==String(token))return null;const vector=decode(result[1]);if(!vector||vector.some(x=>!Number.isFinite(x))||await readEpoch(embeddedId)!==token)return null;return vector;}catch{return null;}},
 async put(embeddedId,epoch,vector){if(!(vector instanceof Float32Array)||vector.length===0||vector.some(x=>!Number.isFinite(x)))return;if(!(await ensureCaps()))return;const payload=encode(vector),charge=Buffer.byteLength(payload)*2+1024;await timed(()=>redis.eval(PUT_LUA,{keys,arguments:[String(Date.now()),String(maxEntries),String(maxBytes),String(ttlMs),String(embeddedId),String(epoch),payload,String(charge)]}));},
 async invalidate(embeddedId){await timed(()=>redis.eval(DEL_LUA,{keys,arguments:[String(embeddedId)]}));},async close(){closed=true;},stats(){return{scope:"redis-shared-namespace",maxEntries,maxBytes,accountingOverheadBytesPerEntry:1024};}};
}
export async function connectOptionalRedis(url,timeoutMs=25){const{createClient}=await import("redis");const client=createClient({url,socket:{connectTimeout:timeoutMs,reconnectStrategy:false}});client.on("error",()=>{});try{await redisDeadline(()=>client.connect(),timeoutMs,"connect",()=>destroyRedis(client));await redisDeadline(()=>client.ping(),timeoutMs,"ping",()=>destroyRedis(client));return client;}catch(error){await closeRedis(client,timeoutMs);throw error;}}
