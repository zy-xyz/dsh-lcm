/** Metadata-only replay verifier for the host append-only session log. */
const START="compaction/start";
const SUMMARY="compaction/summary";
const END="compaction/end";
const REPLACEMENT="user/message";
const integer=(value)=>Number.isSafeInteger(value);
const idOf=(event)=>event?.data?.compactionId ?? event?.data?.source?.compactionId ?? event?.data?.message?.source?.compactionId;
const relevant=(event)=>event?.type===START || event?.type===SUMMARY || event?.type===END || (event?.type===REPLACEMENT && event?.surfaceOp?.op==="replace" && typeof idOf(event)==="string");
/**
 * Replay compaction protocol metadata. Does not inspect, copy, or serialize ordinary
 * message bodies. Returns no event payloads; open summaries are marked prepared, not
 * committed or recovered.
 * @param {unknown[]} events append-only host events, in append order
 * @returns {{ok:boolean, reason?:string, transactions:object[]}}
 */
export function replayCompactionJournal(events) {
  if (!Array.isArray(events)) return {ok:false,reason:"events-not-array",transactions:[]};
  const transactions=[];
  const byId=new Map();
  let active=null, ok=true, reason;
  let previousSeq=-1;
  const surface=[];
  const fail=(why,row)=>{ok=false;reason??=why;if(row)row.state="invalid";};
  for (const event of events) {
    if (!event || typeof event!=="object") { fail("invalid-event"); continue; }
    // Sequence monotonicity is checked without touching data/content.
    if (event.seq!==undefined) {
      if (!integer(event.seq) || event.seq<=previousSeq) { fail("non-monotonic-log-seq",active?.row); continue; }
      previousSeq=event.seq;
    }
    if (event.type==="session/end-seed") {
      if (active) { active.row.state="interrupted"; active=null; }
      continue;
    }
    if (event.surfaceOp === "append") surface.push(event.seq);
    if (event.surfaceOp?.op === "replace" && !relevant(event)) {
      const left=surface.indexOf(event.surfaceOp.startSeq), right=surface.indexOf(event.surfaceOp.endSeq);
      if (left<0 || right<left) fail("invalid-source-surface");
      else surface.splice(left,right-left+1,event.seq);
    }
    if (!relevant(event)) continue;
    if (!integer(event.seq) || event.seq<0) { fail("invalid-seq",active?.row); continue; }
    if (event.type===START) {
      const compactionId=idOf(event);
      if (typeof compactionId!=="string" || !compactionId || byId.has(compactionId) || active) { fail("duplicate-or-overlapping-start",active?.row); continue; }
      const row={compactionId,state:"open",seqs:{start:event.seq}};
      transactions.push(row); byId.set(compactionId,row); active={row,stage:"start",turn:event.data?.turn,sourceCommandId:event.data?.sourceCommandId};
      continue;
    }
    if (!active || idOf(event)!==active.row.compactionId) { fail("orphan-or-mismatched-event",active?.row); continue; }
    const priorSeq=active.row.seqs[active.stage];
    if (!integer(priorSeq) || event.seq<=priorSeq) { fail("non-monotonic-transition",active.row); continue; }
    if (event.type===SUMMARY) {
      const range=event.data?.shadowedRange, seqs=event.data?.shadowedSeqs;
      if (active.stage!=="start" || !range || !integer(range.start) || !integer(range.end) || !Array.isArray(seqs) || seqs.length===0 || seqs[0]!==range.start || seqs.at(-1)!==range.end || seqs.some(seq=>!integer(seq) || seq<0 || seq>=event.seq) || new Set(seqs).size!==seqs.length) { fail("invalid-summary-transition",active.row); continue; }
      const left=surface.indexOf(range.start), right=surface.indexOf(range.end);
      const actual=left<0 || right<left ? [] : surface.slice(left,right+1);
      if (actual.length!==seqs.length || actual.some((seq,index)=>seq!==seqs[index])) { fail("source-surface-mismatch",active.row); continue; }
      active.row.range={start:range.start,end:range.end};
      active.row.shadowedSeqs=[...seqs];
      active.row.seqs.summary=event.seq; active.stage="summary";
    } else if (event.type===REPLACEMENT) {
      const refs=event.sourceEventSeqs;
      if (active.stage!=="summary" || event.surfaceOp.startSeq!==active.row.range.start || event.surfaceOp.endSeq!==active.row.range.end || !Array.isArray(refs) || refs[0]!==active.row.seqs.start || refs[1]!==active.row.seqs.summary || refs.length!==active.row.shadowedSeqs.length+2 || !active.row.shadowedSeqs.every((seq,index)=>refs[index+2]===seq)) { fail("invalid-replacement-transition",active.row); continue; }
      if (event.seq!==active.row.seqs.summary+1) { fail("non-contiguous-summary-replacement",active.row); continue; }
      const left=surface.indexOf(event.surfaceOp.startSeq), right=surface.indexOf(event.surfaceOp.endSeq);
      surface.splice(left,right-left+1,event.seq);
      active.row.seqs.replacement=event.seq; active.stage="replacement";
    } else {
      if (event.data?.turn!==active.turn || event.data?.sourceCommandId!==active.sourceCommandId) { fail("terminal-identity-mismatch",active.row); continue; }
      if (event.data?.error!==undefined) {
        if (typeof event.data.error!=="string") { fail("invalid-error-terminal",active.row); continue; }
        active.row.state="failed"; active.row.seqs.end=event.seq;

      } else {
        if (active.stage!=="replacement") { fail("invalid-end-transition",active.row); continue; }
        active.row.state="committed"; active.row.seqs.end=event.seq;
      }
      if (active.stage==="replacement" && event.seq!==active.row.seqs.replacement+1) { fail("non-contiguous-replacement-end",active.row); continue; }
      active=null;
    }
  }
  if (active) {
    fail("open-transaction");
    if (active.row.state!=="invalid") active.row.state="prepared";

  }
  return {ok,reason,transactions:transactions.map(({compactionId,state,seqs})=>({compactionId,state,phase:seqs.end!==undefined?"end":seqs.replacement!==undefined?"replacement":seqs.summary!==undefined?"summary":"start",closing:seqs.end!==undefined,seqs}))};
}
