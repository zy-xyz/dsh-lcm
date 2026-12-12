import assert from "node:assert/strict";
import test from "node:test";
import { replayCompactionJournal } from "../src/journal.js";

function replay(events) {
 const first=events.find(e=>e.type==="compaction/start")?.seq ?? 40;
 const seeds=Array.from({length:Math.max(0,Math.min(first,events[0]?.seq ?? first))},(_,seq)=>({type:"user/message",seq,surfaceOp:"append",data:{}}));
 return replayCompactionJournal([...seeds,...events]);
}
function tx(id,seq,range={start:10,end:12},shadowed=[10,11,12]) {
 const fields={compactionId:id,turn:null}; return [
  {type:"compaction/start",seq,data:fields},
  {type:"compaction/summary",seq:seq+1,data:{...fields,shadowedRange:range,shadowedSeqs:shadowed}},
  {type:"user/message",seq:seq+2,data:{source:{kind:"compact-checkpoint",compactionId:id},content:[{type:"text",text:"private body sentinel"}]},surfaceOp:{op:"replace",startSeq:range.start,endSeq:range.end},sourceEventSeqs:[seq,seq+1,...shadowed]},
  {type:"compaction/end",seq:seq+3,data:fields}
 ];
}
test("replay verifies success from host event identities and returns metadata only",()=>{
 const result=replay(tx("c1",40)); assert.equal(result.ok,true);
 assert.deepEqual(result.transactions,[{compactionId:"c1",state:"committed",phase:"end",closing:true,seqs:{start:40,summary:41,replacement:42,end:43}}]);
 assert.equal(JSON.stringify(result).includes("private body sentinel"),false);
});
test("replay fails closed for missing stages, duplicate ids and invalid terminals",()=>{
 assert.equal(replay(tx("c2",0).filter(e=>e.type!=="compaction/summary")).ok,false);
 assert.equal(replay([...tx("c3",0),tx("c3",4)[0]]).ok,false);
 const invalid=tx("c4",0); invalid[3].data={compactionId:"c4"}; invalid.splice(2,1);
 assert.equal(replay(invalid).ok,false);
});
test("ordinary sibling transactions replay in append order",()=>{
 const result=replay([...tx("left",40),...tx("right",44,{start:21,end:22},[21,22])]);
 assert.equal(result.ok,true); assert.deepEqual(result.transactions.map(row=>row.state),["committed","committed"]);
});
test("an unmatched summary remains explicitly prepared and is not commit success",()=>{
 const result=replay(tx("open",40).slice(0,2));
 assert.equal(result.ok,false); assert.equal(result.transactions[0].state,"prepared"); assert.equal(result.transactions[0].recoverablePrepared,undefined);
});
test("ordinary messages are ignored without touching content",()=>{
 const data={}; Object.defineProperty(data,"content",{get(){throw new Error("body read");}});
 assert.equal(replay([{type:"user/message",seq:0,surfaceOp:"append",data},...Array.from({length:39},(_,i)=>({type:"user/message",seq:i+1,surfaceOp:"append",data:{}})),...tx("clean",40)]).ok,true);
});
test("failed terminal is valid history but never claims commit",()=>{
 const events=tx("failed",10); events.splice(1,2); events[1].data.error="synthetic";
 const result=replay(events); assert.equal(result.ok,true); assert.equal(result.transactions[0].state,"failed");
});
test("replay rejects altered provenance and non-monotonic event sequences",()=>{
 const altered=tx("altered",40); altered[2].sourceEventSeqs[0]=999;
 assert.equal(replay(altered).ok,false);
 const reordered=tx("reordered",40); reordered[1].seq=39;
 assert.equal(replay(reordered).ok,false);
});
test("replay rejects replacement that does not immediately follow its summary",()=>{
 const events=tx("gap",40); events[2].seq=44;
 assert.equal(replay(events).ok,false);
});

test("model-free prune replacement is unrelated to the compaction journal",()=>{
 const events=[{type:"compaction/prune",seq:38,data:{shadowedRange:{start:1,end:2},shadowedSeqs:[1,2]}},{type:"user/message",seq:39,data:{},surfaceOp:{op:"replace",startSeq:1,endSeq:2}},...tx("after-prune",40)];
 assert.equal(replay(events).ok,true);
});
test("seed boundary marks an inherited open attempt interrupted, not recovered",()=>{
 const result=replay([...tx("inherited",40).slice(0,2),{type:"session/end-seed",seq:42,data:{}},...tx("live",50)]);
 assert.equal(result.ok,true); assert.equal(result.transactions[0].state,"interrupted"); assert.equal(result.transactions[1].state,"committed");
});
test("positional source seqs need not be numerically sorted after earlier folds",()=>{
 assert.equal(replay(tx("parent",40,{start:10,end:12},[10,11,12])).ok,true);
});
test("unrelated tool results and idle injects do not invalidate an open compile",()=>{
 const events=tx("injected",40); events[1].seq=43; events[2].seq=44; events[3].seq=45; events[2].sourceEventSeqs[1]=43;
 events.splice(1,0,{type:"tool/result",seq:41,data:{}},{type:"user/message",seq:42,data:{}});
 assert.equal(replay(events).ok,true);
});


test("rejects non-numeric shadowed source sequence even when refs mirror it",()=>{
 const events=tx("typed",40,{start:1,end:2},[1,"invalid",2]); events[2].sourceEventSeqs=[40,41,1,"invalid",2];
 assert.equal(replay(events).ok,false);
});
test("rejects terminal turn and source command identity changes",()=>{
 const events=tx("identity",40); events[0].data={compactionId:"identity",turn:7,sourceCommandId:"cmd-a"}; events[3].data={compactionId:"identity",turn:8,sourceCommandId:"cmd-b"};
 assert.equal(replay(events).ok,false);
});
test("open or failed work exposes phase only and no recoverable claim",()=>{
 const open=replay(tx("phase-open",40).slice(0,2));
 assert.equal(open.transactions[0].recoverablePrepared,undefined); assert.equal(open.transactions[0].phase,"summary");
 const failed=tx("phase-failed",40); failed.splice(1,2); failed[1].data.error="failed";
 const result=replay(failed); assert.equal(result.transactions[0].recoverablePrepared,undefined); assert.equal(result.transactions[0].closing,true);
});

test("rejects mirrored duplicate negative future and omitted source pointers",()=>{
 for (const seqs of [[10,10,12],[10,-1,12],[10,99999,12],[10,12]]) {
  const events=tx("mirror-"+String(seqs),40,{start:10,end:12},seqs);
  assert.equal(replay(events).ok,false,JSON.stringify(seqs));
 }
});
test("checks turn and command independently at the terminal",()=>{
 const turn=tx("turn-only",40); turn[3].data={compactionId:"turn-only",turn:987};
 assert.equal(replay(turn).ok,false);
 const command=tx("command-only",40); command[0].data={compactionId:"command-only",turn:null,sourceCommandId:"a"}; command[3].data={compactionId:"command-only",turn:null,sourceCommandId:"b"};
 assert.equal(replay(command).ok,false);
});
test("source fold supports high checkpoint seq at an older surface position",()=>{
 const seeds=Array.from({length:30},(_,seq)=>({type:"user/message",seq,surfaceOp:"append",data:{}}));
 const first=tx("first-fold",30,{start:10,end:11},[10,11]);
 const parent=tx("parent-fold",34,{start:32,end:12},[32,12]);
 assert.equal(replayCompactionJournal([...seeds,...first,...parent]).ok,true);
});
