/** Isolated command fixture, not a Redis/Lua runtime. */
export function fakeRedisStore(shared={}) {
  const hashes=shared.hashes??new Map(), sets=shared.sets??new Map();
  const hash=k=>{if(!hashes.has(k))hashes.set(k,new Map());return hashes.get(k);};
  const set=k=>{if(!sets.has(k))sets.set(k,new Set());return sets.get(k);};
  const redis={hashes,sets,async get(){return null;},async set(){return "OK";},
    async hGet(k,f){return hash(k).get(f)??null;},async hGetAll(k){return Object.fromEntries(hash(k));},
    async hSet(k,obj){for(const [f,v]of Object.entries(obj))hash(k).set(f,v);return 1;},
    async hLen(k){return hash(k).size;},async hKeys(k){return [...hash(k).keys()];},
    async sAdd(k,...values){for(const v of values)set(k).add(v);return 1;},async sMembers(k){return [...set(k)];},
    async sRem(k,v){return set(k).delete(v);},async del(...keys){for(const k of keys){hashes.delete(k);sets.delete(k);}return keys.length;},
    async eval(script,{keys,arguments:a}){
      if(script.includes("migration_claim")){
        const [markerKey,profileKey,vectorsKey,metaKey,indexKey,statsKey,profilesKey]=keys;
        const marker=hash(markerKey),existing=marker.get("plan_id");
        if(existing!==undefined){if(existing!==a[0])return -1;for(const [k,v]of Object.entries(JSON.parse(a[1])))if(String(hash(profileKey).get(k)??"")!==String(v))return -2;return 2;}
        for(const key of [profileKey,vectorsKey,metaKey,indexKey,statsKey])if(hash(key).size||set(key).size)return -1;
        marker.set("plan_id",a[0]);marker.set("complete","0");for(const [k,v]of Object.entries(JSON.parse(a[1])))hash(profileKey).set(k,String(v));
        hash(statsKey).set("vector_bytes","0");hash(statsKey).set("vector_entries","0");set(profilesKey).add(a[2]);return 1;
      }
      if(script.includes("migration_import")){
        const [markerKey,vectorsKey,metaKey,indexKey,statsKey,profileKey]=keys,[plan,id,raw,serialized,size]=a;
        if(hash(markerKey).get("plan_id")!==plan)return -1;
        const old=hash(vectorsKey).get(id),oldMeta=hash(metaKey).get(id);
        if(old!==undefined||oldMeta!==undefined)return old&&Buffer.from(old).equals(Buffer.from(raw))&&oldMeta===serialized?0:-2;
        hash(vectorsKey).set(id,Buffer.from(raw));hash(metaKey).set(id,serialized);set(indexKey).add(id);
        hash(statsKey).set("vector_bytes",String(Number(hash(statsKey).get("vector_bytes")??0)+Number(size)));hash(statsKey).set("vector_entries",String(Number(hash(statsKey).get("vector_entries")??0)+1));hash(profileKey).set("active","1");return 1;
      }
      if(script.includes("migration_complete")){const marker=hash(keys[0]);if(marker.get("plan_id")!==a[0])return 0;marker.set("complete","1");return 1;}
      if(script.includes("STORE_PROFILE")){
        if(hash(keys[0]).size===0){await redis.hSet(keys[0],JSON.parse(a[0]));await redis.hSet(keys[1],{vector_bytes:"0",vector_entries:"0"});await redis.sAdd(keys[2],a[1]);}return 1;
      }
      if(script.includes("MIGRATION_CLAIM")){const [marker,prof,vectors,metadata,index,stats,profiles]=keys,[plan,json,identity]=a,p=JSON.parse(json),stored=hash(marker).get("plan_id");if(stored){if(stored!==plan)return -1;for(const [k,v]of Object.entries(p))if(String(hash(prof).get(k)??"")!==String(v))return -2;return 2;}if([prof,vectors,metadata,index,stats].some(k=>hashes.has(k)&&hashes.get(k).size||sets.has(k)&&sets.get(k).size))return -1;hash(marker).set("plan_id",plan);hash(marker).set("complete","0");for(const [k,v]of Object.entries(p))hash(prof).set(k,String(v));hash(stats).set("vector_bytes","0");hash(stats).set("vector_entries","0");set(profiles).add(identity);return 1;}
      if(script.includes("MIGRATION_IMPORT")){const [marker,vectors,metadata,index,stats,prof]=keys,[plan,id,raw,meta,length]=a;if(hash(marker).get("plan_id")!==plan)return -1;const old=hash(vectors).get(id),oldMeta=hash(metadata).get(id);if(old||oldMeta)return old&&oldMeta&&Buffer.from(old).equals(Buffer.from(raw))&&oldMeta===meta?0:-2;hash(vectors).set(id,Buffer.from(raw));hash(metadata).set(id,meta);set(index).add(id);hash(stats).set("vector_bytes",String(Number(hash(stats).get("vector_bytes")??0)+Number(length)));hash(stats).set("vector_entries",String(Number(hash(stats).get("vector_entries")??0)+1));hash(prof).set("active","1");return 1;}
      if(script.includes("MIGRATION_COMPLETE")){const marker=keys[0],plan=a[0];if(hash(marker).get("plan_id")!==plan)return 0;hash(marker).set("complete","1");return 1;}
      const [vectors,metadata,index,stats,prof]=keys,[id,raw,meta]=a;
      const old=hash(vectors).get(id);
      hash(vectors).set(id,Buffer.from(raw));hash(metadata).set(id,meta);set(index).add(id);
      hash(stats).set("vector_bytes",String(Number(hash(stats).get("vector_bytes")??0)-(old?.length??0)+raw.length));
      if(!old)hash(stats).set("vector_entries",String(Number(hash(stats).get("vector_entries")??0)+1));
      hash(prof).set("data_version",String(Number(hash(prof).get("data_version")??0)+1));hash(prof).set("active","1");return 1;
    }, async quit(){}
  };return redis;
}
