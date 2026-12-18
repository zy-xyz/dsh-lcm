import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),"..");
function probe(home,dshHome,cacheDir,create=false) {
  const env={...process.env,HOME:home};delete env.DSH_HOME; if(dshHome!==undefined)env.DSH_HOME=dshHome;
  const script=[
    "import {resolveVectorConfig,vectorCache} from "+JSON.stringify(path.join(root,"src/vectors.js"))+";",
    "import {resolveConfig} from "+JSON.stringify(path.join(root,"src/config.js"))+";",
    "const raw="+JSON.stringify(cacheDir===undefined?{}:{vectorCacheDir:cacheDir})+";",
    "const direct=resolveVectorConfig(raw),engine=resolveConfig(raw);",
    create?"const cache=vectorCache({...raw,vectorDim:2,vectorModel:'path-fixture'});await cache.close();":"",
    "process.stdout.write(JSON.stringify({direct:direct.cacheDir,engine:engine.vectorCacheDir}));"
  ].join(";");
  return JSON.parse(execFileSync(process.execPath,["--input-type=module","-e",script],{cwd:tmpdir(),env,encoding:"utf8"}));
}
test("Linux and Mac home defaults are machine local, not captured Linux composition paths",()=>{
  for(const home of ["/home/linux-fixture","/Users/mac-fixture"]) {
    const expected=path.join(home,".dsh/.lcm-vectors");assert.deepEqual(probe(home),{direct:expected,engine:expected});
  }
});
test("DSH_HOME and custom relative directories use a stable home base, while absolute paths stay absolute",()=>{
  const home="/Users/mac-fixture",dsh="/Users/mac-fixture/Library/DSH";
  for(const [value,expected] of [[undefined,path.join(dsh,".lcm-vectors")],["cache/vectors",path.join(dsh,"cache/vectors")],["/Volumes/data/vectors","/Volumes/data/vectors"],["/home/agent/.dsh/.lcm-vectors","/home/agent/.dsh/.lcm-vectors"]]) assert.deepEqual(probe(home,dsh,value),{direct:expected,engine:expected});
  assert.equal(probe(home,"relative-dsh","vectors").direct,path.join(home,"relative-dsh/vectors"));
});
test("facade mkdir writes only under isolated DSH_HOME even when cwd differs",()=>{
  const dir=mkdtempSync(path.join(tmpdir(),"lcm-path-"));
  try {const dsh=path.join(dir,"mac-dsh"),expected=path.join(dsh,"cache/vectors");assert.equal(probe(path.join(dir,"Users/mac"),dsh,"cache/vectors",true).direct,expected);assert.ok(existsSync(path.join(expected,"vectors-2.sqlite")))}finally{rmSync(dir,{recursive:true,force:true});}
});
test("shipped tool and embed composition roots are portable",()=>{
  const source=readFileSync(path.join(root,"cordis.patch.yml"),"utf8");
  assert.equal(source.includes("vectorCacheDir: /home/agent"),false);
  assert.equal(source.split("vectorCacheDir: .lcm-vectors").length-1,2);
});
