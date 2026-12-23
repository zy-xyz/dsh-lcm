/**
 * Surface retention selection and the shared log-recorded compaction
 * transaction for `dsh-lcm`.
 *
 * This module ports the durable protocol of `@deepseek-ai/dsh-compaction-basic`
 * verbatim — lock entry assertions, `compaction/start|summary|end` bracketing,
 * checkpoint replacement provenance, surface-stability checks, flush handling,
 * and the `busy`/`changed`/`summary`/`commit`/`persistence` failure vocabulary —
 * so this backend remains a contract-exact drop-in replacement for the
 * `/compact` command and every other `ctx.compaction` consumer.
 *
 * The ONLY replaced step is summarization: this backend asks the model for a
 * structured checkpoint (see summarize.js). It descends from
 * `dsh-compaction-instant`'s deterministic compiler, which made no model call.
 *
 * @module dsh-lcm/region
 */
import { CompactionId, ManualCompactionError, compactCheckpointSource, toolPairingBalancedAfter, toolPairingBalancedBefore } from "@deepseek-ai/dsh-compaction";
import { createUserMessage, errorChain } from "@deepseek-ai/dsh-llm";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { frameCheckpoint, joinCompiledEntries } from "./compiler.js";
// Step 3 of lcm-x's pipeline ("Condense - merge same-depth nodes into higher-depth
// summaries") needs to know each checkpoint's depth. deriveDag is the pure function
// that computes it, and the dependency runs one way only: summarize.js does not
// import this module, so there is no cycle.
import { deriveDag } from "./summarize.js";
import { sessionEvents } from "./events.js";
import { replayCompactionJournal } from "./journal.js";
import { preparedLeafKey } from "./prep.js";

/**
 * Rejects a compiled checkpoint whose replacement boundaries are no longer
 * the ones it was built from, distinguished from compile and shrink failures
 * so a manual caller can report the two causes differently.
 */
export class SurfaceChangedError extends Error {}


/** The surface head event when it is a system message (never compacted). */
function systemHead(session, headSeq) {
  const head = session.eventAt(headSeq);
  return head !== undefined && head.type === "system/message" ? head : undefined;
}

/**
 * Resolve the next range starting at the first non-system surface node while
 * retaining a priced recent tail and never splitting a tool-call/result pair.
 * A `system/message` at surface node 0 is never inside the range.
 *
 * This is `dsh-compaction-basic`'s exact selection rule, so switching backends
 * compacts the same span for the same tokens.
 *
 * Selection is pure and budget-agnostic, so it cannot know what one summary
 * will cost. `minTokens` lets a caller that DOES know (the engine, which resolves
 * `summaryFloorTokens`) refuse a span the summary could never be smaller than:
 * below the floor, `resolveSummaryBudget` clamps the budget UP to the floor, so
 * the "checkpoint is smaller than the shadowed content" guarantee rejects the
 * commit and the attempt has already spent a model call. The observed failure
 * was exactly that — `span=1 seqs=24-24 shadowedTokens=428 budget=512` — where the
 * checkpoint was itself the summary of the previous run.
 *
 * The comparison is `<=`, not `<`: at `spanTokens === minTokens` the budget is
 * exactly the span, and the framed replacement (header + footer + intro, ~100
 * estimated tokens) is always larger, so equality is a guaranteed failure rather
 * than a gamble. A one-node span is refused too: re-summarizing a lone node is
 * the nested-checkpoint loop that produced the incident, and it buys no
 * cross-node structure to fold.
 *
 * `minTokens` defaults to 0, which disables the guard entirely, so every caller
 * that does not opt in keeps the historical selection byte for byte (the manual
 * `/compact` path relies on that: it must compact whatever the user asked for).
 *
 * @param session - session supplying authoritative current surface positions.
 * @param measurement - unified pressure and surface measurement.
 * @param retainTokens - minimum recent tail budget retained verbatim.
 * @param minTokens - floor below which a selected span is not worth a summary
 *   call; 0 (default) disables the guard.
 * @param maxSpanTokens - ceiling on the selected span; 0 (default) keeps the
 *   whole compactable prefix.
 * @returns the inclusive positional seq range to compact, or `null`.
 */
export function selectCompactableRange(session, measurement, retainTokens, minTokens = 0, maxSpanTokens = 0, fanin = 0) {
  const selection = selectCompactableSelection(session, measurement, retainTokens, minTokens, maxSpanTokens, fanin);
  return selection === null ? null : { start: selection.start, end: selection.end };
}

/**
 * Walk ONE leaf forward from a balanced start position and price it.
 *
 * Shared by the single-range selector and the multi-leaf planner so the span
 * ceiling, the tool-pairing cut and the summary floor are decided by exactly one
 * piece of code: a batch whose leaves disagreed with the serial path about where
 * a leaf ends would commit spans the serial path would have refused.
 * @param session - session supplying surface positions for the balance checks.
 * @param surfaceNodes - current surface sequence list.
 * @param pricedNodes - priced nodes in the same surface order.
 * @param firstIdx - first candidate position; a balanced start is sought from here.
 * @param keepFromIdx - first retained-tail position; a leaf never reaches it.
 * @param minTokens - summary floor; 0 disables the guard.
 * @param maxSpanTokens - span ceiling; 0 keeps the whole compactable prefix.
 * @returns the leaf range plus its positions, or `null`.
 */
function leafRangeFrom(session, surfaceNodes, pricedNodes, firstIdx, keepFromIdx, minTokens, maxSpanTokens) {
  if (keepFromIdx <= firstIdx) return null;
  // The START must be balanced as well: a leaf that opened on the result half of a
  // pair would shadow a tool result whose call stayed in the retained tail. In the
  // serial path this walk is a no-op (the surface head is always a balanced cut);
  // it is what lets the planner resume at "the node after the previous leaf".
  let startIdx = firstIdx;
  while (startIdx < keepFromIdx && !toolPairingBalancedBefore(session, surfaceNodes[startIdx])) startIdx += 1;
  if (startIdx >= keepFromIdx) return null;
  let endIdx = startIdx;
  if (maxSpanTokens > 0) {
    let span = 0;
    for (let index = startIdx; index < keepFromIdx; index += 1) {
      span += pricedNodes[index].tokens;
      endIdx = index;
      if (span >= maxSpanTokens) break;
    }
    // Never end the leaf mid-step: walk the boundary back until it is balanced.
    while (endIdx > startIdx && !toolPairingBalancedAfter(session, surfaceNodes[endIdx])) endIdx -= 1;
    if (endIdx < startIdx) return null;
  } else {
    endIdx = keepFromIdx - 1;
  }
  if (minTokens > 0) {
    // The justified rule is arithmetic, not shape. Two thresholds, both from the
    // same fact: the summary target is clamped UP to summaryFloorTokens, so a
    // span barely above that floor gets a target almost as large as itself.
    //
    //   span <= floor          -> the target is at least the span; cannot shrink
    //   span <= 2 * floor      -> nominal headroom below 2:1, so an ordinary
    //                             overshoot (a model told "about 512" writing 900)
    //                             trips the shrink guarantee after paying for the
    //                             call. Measured: span 918, target 512, summary
    //                             came back 932, framed 805 >= 657 -> rejected.
    //
    // A single-node span is NOT refused on count: one 40k-token tool result is
    // exactly what compaction is for, and it does shrink.
    let spanTokens = 0;
    for (let index = startIdx; index <= endIdx; index += 1) spanTokens += pricedNodes[index].tokens;
    if (spanTokens <= 2 * minTokens) return null;
  }
  return { start: surfaceNodes[startIdx], end: surfaceNodes[endIdx], startIdx, endIdx };
}

/**
 * Plan up to `maxLeaves` DISJOINT leaf ranges over one measured surface.
 *
 * The automatic threshold sweep used to release one leaf per model call, so a
 * backlog of twelve leaves cost twelve sequential round trips. The leaves are
 * independent spans of the SAME prefix, so their summary calls can be paid
 * concurrently; what cannot be concurrent is the COMMIT, because every commit
 * rewrites the surface. This planner is the read-only half of that split: it
 * decides where the leaves are, and `./index.js` generates their bodies at once
 * and commits them in order.
 *
 * Three rules make a batch safe to commit one leaf at a time:
 *
 *   - every range is a complete tool-call/result boundary at BOTH ends, so a
 *     commit never splits a pair even though the ranges were planned against an
 *     older surface generation;
 *   - no range reaches the retained tail, so the fresh context stays verbatim;
 *   - the ranges are contiguous (each one starts where the previous ended), so
 *     committing them in plan order leaves the surface in the same shape the
 *     serial selector would have produced.
 *
 * Condensation outranks the leaf path exactly as it does in the single-range
 * selector, and it is deliberately NOT batched: a condensation merges same-depth
 * siblings and changes the depth of what it replaces, so a run planned against
 * the pre-commit surface could be invalidated by the first commit. A selection
 * that is a condensation run therefore comes back as ONE range and the caller
 * keeps taking it serially.
 *
 * @param session - session supplying authoritative current surface positions.
 * @param measurement - unified pressure and surface measurement.
 * @param retainTokens - minimum recent tail budget retained verbatim.
 * @param minTokens - floor below which a selected span is not worth a summary call.
 * @param maxSpanTokens - ceiling on each selected span; 0 plans the whole prefix once.
 * @param fanin - condensation fan-in; > 1 enables the condensation branch.
 * @param maxLeaves - most ranges to return; 1 (the default) is the serial path.
 * @returns the disjoint inclusive seq ranges, in surface order.
 */
export function selectCompactableRanges(session, measurement, retainTokens, minTokens = 0, maxSpanTokens = 0, fanin = 0, maxLeaves = 1) {
  const limit = Number.isSafeInteger(maxLeaves) && maxLeaves > 1 ? maxLeaves : 1;
  const first = selectCompactableSelection(session, measurement, retainTokens, minTokens, maxSpanTokens, fanin);
  if (first === null) return [];
  if (limit === 1 || first.kind !== "leaf") return [{ start: first.start, end: first.end }];
  // An uncapped selection already swallowed the whole compactable prefix; there is
  // nothing left after it to plan, and splitting it is not this function's job.
  if (maxSpanTokens <= 0) return [{ start: first.start, end: first.end }];
  const ranges = [{ start: first.start, end: first.end }];
  let position = first.endIdx + 1;
  while (ranges.length < limit) {
    const next = leafRangeFrom(session, first.surfaceNodes, first.pricedNodes, position, first.keepFromIdx, minTokens, maxSpanTokens);
    if (next === null) break;
    ranges.push({ start: next.start, end: next.end });
    position = next.endIdx + 1;
  }
  return ranges;
}

/**
 * The internal selection: the same rules `selectCompactableRange` ships, plus the
 * bookkeeping a multi-leaf planner needs (which branch answered, where the leaf
 * ended, and the tail boundary the next leaf must stop at).
 *
 * @param session - session supplying authoritative current surface positions.
 * @param measurement - unified pressure and surface measurement.
 * @param retainTokens - minimum recent tail budget retained verbatim.
 * @param minTokens - floor below which a selected span is not worth a summary call.
 * @param maxSpanTokens - ceiling on the selected span; 0 keeps the whole prefix.
 * @param fanin - condensation fan-in; > 1 enables the condensation branch.
 * @returns the selection plus its positions and branch kind, or `null`.
 */
function selectCompactableSelection(session, measurement, retainTokens, minTokens, maxSpanTokens, fanin) {
  const pricedNodes = measurement.nodes;
  if (pricedNodes.length === 0) return null;
  const surfaceNodes = session.surface.nodes;
  if (
    surfaceNodes.length !== pricedNodes.length ||
    surfaceNodes.some((seq, index) => seq !== pricedNodes[index]?.seq)
  ) {
    throw new Error("compaction: token-meter surface does not match the current session surface");
  }
  // `let` because the condensation branch may advance it past the checkpoints
  // that are already on the surface (see the skip below).
  let firstIdx = systemHead(session, surfaceNodes[0]) === undefined ? 0 : 1;
  let accumulated = 0;
  let keepFromIdx = pricedNodes.length;
  for (let index = pricedNodes.length - 1; index >= 0; index -= 1) {
    accumulated += pricedNodes[index].tokens;
    keepFromIdx = index;
    if (accumulated >= retainTokens) break;
  }
  if (keepFromIdx <= firstIdx) return null;
  while (keepFromIdx > firstIdx) {
    if (toolPairingBalancedBefore(session, surfaceNodes[keepFromIdx])) break;
    keepFromIdx -= 1;
  }
  if (keepFromIdx <= firstIdx) return null;
  if (fanin > 1) {
    // Step 3 of lcm-x's pipeline: when enough checkpoints sit at the SAME depth,
    // condense them into one node of the next depth instead of taking the oldest
    // bytes again. Without this the surface accumulates a flat row of depth-1
    // leaves forever: deriveDag computes depth, but nothing ever uses it to raise
    // the level, so the summary never condenses and the assembled context keeps
    // N separate leaves instead of one rollup.
    //
    // The run must sit at ONE depth. A run that mixes depths would merge a parent
    // with its own children, which is not condensation - it is summarising a
    // summary of itself.
    //
    // The run must also be the FIRST MAXIMAL one anywhere in the compactable
    // window, not merely the leading one. Leading-only fires exactly once per
    // session: as soon as one depth-2 node exists it IS the leading run, so the
    // depth-1 siblings behind it can never be leading again and condensation is
    // unreachable forever. Measured on the 40-round replay that motivated this
    // (retain 16000, floor 512, leaf 24000, fanin 4): round 7 condensed to [2],
    // then rounds 8-40 appended one depth-1 leaf per round until the surface read
    // [2, 1 x 33] - maxDepth 2, 34 checkpoints on the surface, surface 49. The
    // assembled context grew linearly, which is the failure fanin exists to
    // prevent.
    const dag = deriveDag(session);
    const depthAt = (index) => dag.nodeBySeq.get(surfaceNodes[index])?.depth;
    let runStart = -1;
    let runEnd = -1;
    let openStart = -1;
    let openDepth = 0;
    let scan = firstIdx;
    for (; scan < keepFromIdx; scan += 1) {
      const depth = depthAt(scan);
      if (openStart >= 0 && depth === openDepth) continue;
      // The open run ends here, at a different depth or at the end of the checkpoint
      // block. Checkpoints are one contiguous block at the front of the surface (a
      // leaf always opens past them, so no raw message is interleaved), which is why
      // the first non-checkpoint also ends a run - and why a run that ends there is
      // maximal on the whole surface.
      if (openStart >= 0 && scan - openStart >= fanin) {
        runStart = openStart;
        runEnd = scan;
        break;
      }
      if (depth === undefined) break;
      openStart = scan;
      openDepth = depth;
    }
    // `scan === keepFromIdx` means the run was still open when the compactable
    // window ended, and it is maximal only when the surface does not continue at the
    // same depth behind the retained tail. Merging the visible part would park a
    // depth d+1 node in front of a depth d sibling the tail kept, and assembly would
    // read a rollup before a leaf it never absorbed.
    if (runEnd < 0 && scan === keepFromIdx && openStart >= 0 && keepFromIdx - openStart >= fanin && depthAt(keepFromIdx) !== openDepth) {
      runStart = openStart;
      runEnd = keepFromIdx;
    }
    if (runStart >= 0 && toolPairingBalancedBefore(session, surfaceNodes[runStart])) {
      // The END is walked back to a balanced cut exactly as the leaf path does, and
      // the range is taken only when that cut was already balanced. Merging the
      // WHOLE run is what keeps positional depths non-increasing: the left
      // neighbour has a strictly greater depth (d + 1 <= it), the right neighbour a
      // strictly smaller one (d < d + 1), so the new node is ordered correctly by
      // construction. Stopping at fanin nodes instead would leave same-depth
      // siblings to the RIGHT of the new node - a depth d + 1 node in front of a
      // depth d one, the exact inversion a rollup must not create. Cutting a run
      // short for tool pairing has the same shape, so an unbalanced end skips
      // condensation for this round and lets the leaf path make the progress. For a
      // run of checkpoints the two checks coincide anyway: every member is a
      // `user/message` (balance delta 0), so the cut balance is constant across
      // the run, and a balanced start makes every end boundary balanced.
      let endIdx = runEnd - 1;
      while (endIdx > runStart && !toolPairingBalancedAfter(session, surfaceNodes[endIdx])) endIdx -= 1;
      if (endIdx === runEnd - 1) {
        return {
          start: surfaceNodes[runStart],
          end: surfaceNodes[endIdx],
          startIdx: runStart,
          endIdx,
          kind: "condensation",
          surfaceNodes,
          pricedNodes,
          keepFromIdx
        };
      }
    }
    // Skip the checkpoints that are already there. This is the piece that made the
    // whole condensation path unreachable, and it took a replay to see it.
    //
    // Every leaf used to start at the OLDEST surface node, and the oldest node is
    // the previous checkpoint - so each compaction re-absorbed its predecessor: the
    // surface held exactly ONE checkpoint forever, depth grew, and no two same-depth
    // siblings ever existed. Measured on a 40-round replay: 7 compactions, 7
    // checkpoints in the log, 1 on the surface, depth [7]. The fanin branch above
    // needs a leading run of >= fanin SIBLINGS, so it could never fire; it was
    // covered only by a synthetic test that built the surface by hand.
    //
    // Starting past them is also what gives lcm-x step 5 for free. A condensation
    // lands at the first position of the run it merges and never past a shallower
    // sibling, so positional depths stay non-increasing and surface position IS the
    // model-visible message order - the context reads
    // [system][rollup][leaves][fresh tail] with no ordering code at all. Measured on
    // the 40-round replay with the run rule above: the deepest node is always first,
    // the surface peaks at 28 nodes and 7 checkpoints (21 / 6 at round 40) instead of
    // 49 / 34, and maxDepth reaches 3 at round 23.
    let leafStart = firstIdx;
    const leading = new Set([...dag.nodeBySeq.keys()]);
    while (leafStart < keepFromIdx && leading.has(surfaceNodes[leafStart])) leafStart += 1;
    // Moving the start is new, and the start used to be the first surface node, which
    // needed no balance check. It does now: the same rule that stops the END from
    // splitting a tool-call/result pair has to hold at the beginning, or a leaf could
    // open on the result half of a pair.
    while (leafStart < keepFromIdx && !toolPairingBalancedBefore(session, surfaceNodes[leafStart])) leafStart += 1;
    if (leafStart < keepFromIdx) firstIdx = leafStart;
    else return null;
  }
  // Cap the span so each compaction produces ONE leaf over a bounded stretch,
  // starting from the OLDEST node. Borrowed from lcm-x: it condenses in leaf
  // chunks of leaf_chunk_tokens (24 000) with a ~2 000-token target each, and
  // keeps every leaf, assembling several of them per request. Compacting the
  // whole compactable prefix instead produces a single ever-deeper node - there
  // is only ever one checkpoint on the surface, so deriveDag has depth but no
  // breadth, and the summary of a 400k-token span is asked to carry everything.
  // A bounded leaf also keeps the summariser prompt small, which matters because
  // the failure mode observed on real runs was the provider truncating a large
  // response before the sections were finished.
  //
  // The same walk is what a parallel batch resumes from (`selectCompactableRanges`),
  // so it lives in `leafRangeFrom`: a batch leaf must end exactly where the serial
  // leaf would have ended.
  const leaf = leafRangeFrom(session, surfaceNodes, pricedNodes, firstIdx, keepFromIdx, minTokens, maxSpanTokens);
  if (leaf === null) return null;
  return {
    ...leaf,
    kind: "leaf",
    surfaceNodes,
    pricedNodes,
    keepFromIdx
  };
}


/**
 * Run the single compaction transaction over one selected positional span.
 * Selection and validation are read-only. Idle/log validation and
 * `compaction/start` are synchronously adjacent, so the durable opening marker
 * is the compaction lock before the compile yields. Every later failure makes
 * exactly one `compaction/end` attempt; a failed close deliberately leaves the
 * unmatched start detectable.
 * @param dependencies - conversation meter and the compile hook.
 * @param session - session whose surface is mutated.
 * @param start - inclusive first surface-node seq.
 * @param end - inclusive last surface-node seq.
 * @param agent - retained for signature parity with other backends; the
 *   compile step routes the model call through it.
 * @param options - bracket owner, stability rule, and optional durability checkpoint.
 * @param signal - optional cancellation signal checked at the safe boundaries.
 * @returns the successful durable compaction result.
 */
export async function compactSurfaceRegion(dependencies, session, start, end, agent, options, signal) {
  if (options.owner === null) signal?.throwIfAborted();
  const selection = validateSurfaceRegion(session, start, end);
  const events = sessionEvents(session);
  assertJournalReplayable(events, "compaction");
  const entryState = inspectCompactionEntryState(events);
  assertCompactionInactive(entryState.unmatchedCompactionStart, entryState.latestEndSeedSeq, "compaction");
  let owner;
  if (options.owner === null) {
    if (entryState.openTurn !== null) throw new ManualCompactionError("busy", "manual compaction: the session already has an open turn");
    owner = null;
  } else {
    if (entryState.openTurn === null) throw new Error("compactRegion: no open turn — automatic compaction events must be enclosed in a turn");
    owner = entryState.openTurn;
  }
  const compactionId = CompactionId(randomUUID());
  const lifecycle = {
    compactionId,
    ...options.sourceCommandId === undefined ? {} : { sourceCommandId: options.sourceCommandId },
    turn: owner
  };
  const startEvent = session.append("compaction/start", lifecycle);
  const assertStable = options.stability === "whole-surface" ? assertWholeSurfaceUnchanged : assertSelectedSpanStable;
  let failure;
  let flushFailure;
  let result;
  let closed = false;
  let closing = false;
  let stage = "summary";
  try {
    const prepared = prepareCompaction(dependencies, session, selection);
    // A pre-compiled body was generated BEFORE this commit (a parallel batch paid
    // for several leaves at once). Framing still happens here, against the pricing
    // of the surface as it is at commit time, so the checkpoint header, the intro
    // line and the retention footer describe the span this transaction actually
    // replaces - never the span the batch planner saw.
    const compiled = options.precompiled === undefined
      ? await compileCompaction(dependencies, prepared, agent, compactionId, options.sourceCommandId, signal, assertStable, options.progress, options.progressMode)
      : frameCompiled(dependencies, prepared, options.precompiled, compactionId, options.sourceCommandId, options.progress, options.progressMode);
    if (options.owner === null) signal?.throwIfAborted();
    assertStable(dependencies, session, compiled);
    stage = "commit";
    const pending = commitCompactionBody(session, startEvent, compiled);
    closing = true;
    const endEvent = session.append("compaction/end", lifecycle);
    closed = true;
    result = completeCompaction(pending, endEvent);
  } catch (error) {
    failure = {
      error,
      stage: closing ? "commit" : stage
    };
    if (!closing) {
      closing = true;
      try {
        session.append("compaction/end", {
          ...lifecycle,
          error: errorChain(error)
        });
        closed = true;
      } catch (closeError) {
        failure = {
          error: closeError,
          stage: "commit"
        };
      }
    }
  }
  if (closed && options.flush !== undefined) try {
    await options.flush();
  } catch (error) {
    flushFailure = error;
  }
  if (options.owner === null) signal?.throwIfAborted();
  if (failure !== undefined) {
    if (options.owner === null) throwManualFailure(failure);
    throw failure.error;
  }
  if (flushFailure !== undefined) throw new ManualCompactionError("persistence", "manual compaction durability checkpoint failed", { cause: flushFailure });
  /* v8 ignore next -- every path without a result records and throws a failure above. */
  if (result === undefined) throw new Error("compaction committed without a result");
  return result;
}


/** Commit an ordered leaf batch via one atomic Session.append(array) and one flush. */
export async function commitBatchSurface(dependencies, session, agent, batch, options = {}) {
  const bodies = batch?.bodies;
  if (!Array.isArray(bodies) || bodies.length === 0) throw new TypeError("compaction batch requires at least one prepared body");
  const idleManual = options.owner === null && options.sourceCommandId !== undefined;
  if (!idleManual && options.owner !== "current-turn") throw new Error("compaction batch requires owner current-turn");
  options.signal?.throwIfAborted();
  assertNoActiveCompaction(session, "batch compaction");
  const eventsAtEntry = sessionEvents(session);
  assertJournalReplayable(eventsAtEntry, "batch compaction");
  const entryState = inspectCompactionEntryState(eventsAtEntry);
  assertCompactionInactive(entryState.unmatchedCompactionStart, entryState.latestEndSeedSeq, "batch compaction");
  if (idleManual && entryState.openTurn !== null) throw new ManualCompactionError("busy", "manual compaction: the session already has an open turn");
  if (!idleManual && entryState.openTurn === null) throw new Error("compactRegion: no open turn — automatic compaction events must be enclosed in a turn");
  const plan = batch.plan ?? bodies.map(({ start, end }) => ({ start, end }));
  if (!Array.isArray(plan) || plan.length !== bodies.length) throw new Error("compaction batch plan/body count mismatch");
  const measurement = dependencies.meter.measure(session);
  const surfaceNodes = session.surface.nodes;
  if (measurement.nodes.length !== surfaceNodes.length || measurement.nodes.some((node, i) => node.seq !== surfaceNodes[i])) throw new SurfaceChangedError("compaction: token-meter surface does not match the current session surface");
  const entries = [];
  let priorEndIndex = -1;
  for (let index = 0; index < bodies.length; index += 1) {
    const body = bodies[index];
    const range = plan[index];
    if (range?.start !== body.start || range?.end !== body.end) throw new Error("compaction: planned leaf seqs do not match body range");
    const selection = validateSurfaceRegion(session, range.start, range.end);
    if (selection.startIdx <= priorEndIndex) throw new Error("compaction: batch ranges overlap or are not in surface order");
    priorEndIndex = selection.endIdx;
    const prepared = prepareCompaction(dependencies, session, selection);
    const bodySeqs = body.shadowedSeqs ?? body.compiled?.shadowedSeqs;
    if (!Array.isArray(bodySeqs) || !isDeepStrictEqual(bodySeqs, prepared.shadowedSeqs)) throw new SurfaceChangedError("compaction: planned seqs do not match the prepared body");
    if (body.prepared === undefined) throw new Error("compaction: prepared batch body is missing its source surface snapshot");
    assertSelectedSpanStable(dependencies, session, body.prepared);
    const identity = batch.identity;
    const bodyIdentity = body.identity ?? body.compiled?.identity;
    if (identity === undefined || bodyIdentity === undefined || identity.routeKey !== bodyIdentity.routeKey || identity.stamp !== bodyIdentity.stamp) throw new Error("compaction: prepared leaf route/stamp identity changed");
    if (bodyIdentity.route === undefined || typeof bodyIdentity.route.provider !== "string" || typeof bodyIdentity.route.model !== "string") throw new Error("compaction: prepared leaf route identity is missing");
    const bodyKey = body.preparedLeafKey ?? body.compiled?.preparedLeafKey;
    const expectedKey = preparedLeafKey(body.prepared, bodyIdentity.route);
    if (bodyKey !== expectedKey) throw new SurfaceChangedError("compaction: prepared leaf key no longer matches its source span or route");
    const compactionId = CompactionId(randomUUID());
    entries.push({ prepared: frameCompiled(dependencies, prepared, body.compiled, compactionId, options.sourceCommandId, body.progress, options.progressMode), compactionId });
  }
  options.signal?.throwIfAborted();
  assertNoActiveCompaction(session, "batch compaction commit");
  for (const { prepared } of entries) assertSelectedSpanStable(dependencies, session, prepared);
  const owner = entryState.openTurn;
  const inputs = [];
  const pending = [];
  for (const { prepared, compactionId } of entries) {
    const lifecycle = {
      compactionId, turn: owner,
      ...(options.sourceCommandId === undefined ? {} : { sourceCommandId: options.sourceCommandId })
    };
    const startIndex = inputs.length;
    inputs.push(["compaction/start", lifecycle]);
    const summaryData = withoutUndefined({
      compactionId,
      ...(options.sourceCommandId === undefined ? {} : { sourceCommandId: options.sourceCommandId }),
      summary: prepared.summary, shadowedRange: { start: prepared.start, end: prepared.end },
      shadowedSeqs: [...prepared.shadowedSeqs], shadowedTokenCount: prepared.shadowedTokenCount,
      provider: prepared.provider, model: prepared.model,
      ...(prepared.maxTokens === undefined ? {} : { maxTokens: prepared.maxTokens }),
      ...(prepared.usage === undefined ? {} : { usage: prepared.usage }),
      ...(prepared.rawOutput === undefined ? {} : { rawOutput: prepared.rawOutput, llmStreamCall: true })
    });
    inputs.push(["compaction/summary", summaryData]);
    inputs.push(["user/message", prepared.checkpointMessage, {
      surfaceOp: { op: "replace", startSeq: prepared.start, endSeq: prepared.end },
      sourceEventSeqs: [0, 0, ...prepared.shadowedSeqs]
    }]);
    inputs.push(["compaction/end", lifecycle]);
    pending.push({ startIndex, prepared, lifecycle });
  }
  const baseSeq = eventsAtEntry.length;
  for (const { startIndex } of pending) {
    inputs[startIndex + 2][2].sourceEventSeqs[0] = baseSeq + startIndex;
    inputs[startIndex + 2][2].sourceEventSeqs[1] = baseSeq + startIndex + 1;
  }
  options.signal?.throwIfAborted();
  const appended = session.append(inputs);
  if (options.flush !== undefined) {
    try { await options.flush(); }
    catch (error) { throw new ManualCompactionError("persistence", "batch compaction durability checkpoint failed", { cause: error }); }
  }
  const results = pending.map(({ startIndex, prepared, lifecycle }) => completeCompaction({
    compactionId: lifecycle.compactionId, startSeq: appended[startIndex].seq, summarySeq: appended[startIndex + 1].seq,
    summary: prepared.summary, shadowedRange: { start: prepared.start, end: prepared.end },
    shadowedSeqs: [...prepared.shadowedSeqs], shadowedTokenCount: prepared.shadowedTokenCount,
    shadowedRouteTokenCount: prepared.shadowedRouteTokenCount
  }, appended[startIndex + 3]));
  return results;
}

/** Classify one closed manual attempt without weakening cancellation precedence. */
function throwManualFailure(failure) {
  if (failure.stage === "commit") throw new ManualCompactionError("commit", "manual compaction did not commit cleanly", { cause: failure.error });
  if (failure.error instanceof SurfaceChangedError) throw new ManualCompactionError("changed", "the compacted history changed during manual compaction", { cause: failure.error });
  throw new ManualCompactionError("summary", "manual compaction could not produce a smaller summary", { cause: failure.error });
}

/**
 * Reject a durable unmatched compaction marker unless a later constructor-seed
 * boundary proves that its owner belongs to an earlier session lifecycle.
 * @param unmatchedCompactionStart - latest unmatched opening marker, if any.
 * @param latestEndSeedSeq - newest constructor-seed boundary, if any.
 * @param stage - operation label included in the busy diagnostic.
 */
function assertJournalReplayable(events, stage) {
  const replay = replayCompactionJournal(events);
  if (replay.ok !== true) throw new ManualCompactionError("busy", stage + ": compaction journal verification failed (" + (replay.reason ?? "invalid") + "); refusing to append");
}

function assertCompactionInactive(unmatchedCompactionStart, latestEndSeedSeq, stage) {
  if (unmatchedCompactionStart === undefined || latestEndSeedSeq !== undefined && latestEndSeedSeq > unmatchedCompactionStart.seq) return;
  throw new ManualCompactionError("busy", `${stage}: compaction already in progress; the session compaction lock is already active`);
}

/**
 * Recheck the durable compaction lock after an asynchronous policy decision.
 * @param session - session whose latest marker state is inspected.
 * @param stage - operation label included in the busy diagnostic.
 */
export function assertNoActiveCompaction(session, stage) {
  const entryState = inspectCompactionEntryState(sessionEvents(session));
  assertCompactionInactive(entryState.unmatchedCompactionStart, entryState.latestEndSeedSeq, stage);
}

/** Validate one requested surface-position span before any work begins. */
export function validateSurfaceRegion(session, start, end) {
  const nodes = session.surface.nodes;
  const startIdx = nodes.indexOf(start);
  const endIdx = nodes.indexOf(end);
  if (startIdx === -1) throw new Error(`compactRegion: start seq ${start} not found in surface`);
  if (endIdx === -1) throw new Error(`compactRegion: end seq ${end} not found in surface`);
  if (startIdx > endIdx) throw new Error(`compactRegion: start seq ${start} (position ${startIdx}) is after end seq ${end} (position ${endIdx}) on the surface`);
  if (!toolPairingBalancedBefore(session, nodes[startIdx])) throw new Error(`compactRegion: start seq ${start} is not a balanced boundary (would split a step's tool-call/result pair)`);
  if (!toolPairingBalancedAfter(session, nodes[endIdx])) throw new Error(`compactRegion: end seq ${end} is not a balanced boundary (would split a step, or the step is still open)`);
  return {
    start,
    end,
    startIdx,
    endIdx,
    shadowedSeqs: nodes.slice(startIdx, endIdx + 1)
  };
}

/** Clone and freeze JSON-like request/source values without mutating the session objects. */
function freezeSnapshot(value, seen = new WeakMap()) {
  if (value === null || typeof value !== "object") return value;
  if (seen.has(value)) return seen.get(value);
  const copy = Array.isArray(value) ? [] : Object.create(Object.getPrototypeOf(value));
  seen.set(value, copy);
  for (const key of Reflect.ownKeys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor && "value" in descriptor) descriptor.value = freezeSnapshot(descriptor.value, seen);
    try { Object.defineProperty(copy, key, descriptor); } catch { copy[key] = freezeSnapshot(value[key], seen); }
  }
  return Object.freeze(copy);
}

export function captureCompactionSnapshot(session, shadowedSeqs = session.surface?.nodes ?? []) {
  const events = new Map();
  const messages = new Map();
  for (const seq of shadowedSeqs) {
    const event = session.eventAt(seq);
    events.set(seq, event == null ? event : freezeSnapshot(event));
    const message = event == null ? null : session.deriveEventMessage(event);
    messages.set(seq, message == null ? null : freezeSnapshot(message));
  }
  const header = typeof session.requestHeader === "function" ? freezeSnapshot(session.requestHeader()) : undefined;
  const toolHistory = typeof session.toolHistory === "function" ? freezeSnapshot(session.toolHistory()) : undefined;
  const surfaceNodes = Object.freeze([...shadowedSeqs]);
  return Object.freeze({ events, messages, header, toolHistory, surfaceNodes });
}

function snapshotSessionForSummary(session, snapshot) {
  return new Proxy(session, {
    get(target, property, receiver) {
      if (property === "eventAt") return (seq) => snapshot.events.has(seq) ? snapshot.events.get(seq) : target.eventAt(seq);
      if (property === "surface") { const current = Reflect.get(target, property, target); return { ...current, nodes: snapshot.surfaceNodes }; }
      if (property === "deriveEventMessage") return (event) => {
        const seq = event?.seq;
        return snapshot.messages.has(seq) ? snapshot.messages.get(seq) : target.deriveEventMessage(event);
      };
      if (property === "requestHeader") return () => snapshot.header;
      if (property === "toolHistory" && snapshot.toolHistory !== undefined) return () => snapshot.toolHistory;
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    }
  });
}

/** Snapshot pricing for a validated surface range. */
export function prepareCompaction(dependencies, session, selection, snapshotOverride, measurementOverride) {
  const measurement = measurementOverride ?? dependencies.meter.measure(session);
  const selectedNodes = measurement.nodes.slice(selection.startIdx, selection.endIdx + 1);
  if (selectedNodes.length !== selection.shadowedSeqs.length || selectedNodes.some((node, index) => node.seq !== selection.shadowedSeqs[index])) throw new SurfaceChangedError("compaction: selected surface changed before compilation began");
  return {
    ...selection,
    session,
    measurement,
    selectedNodes,
    summarySnapshot: snapshotOverride ?? captureCompactionSnapshot(session, selection.shadowedSeqs),
    // Two prices, because the surface accounts in two of them.
    //
    // `dsh-token-meter` folds a `compaction/summary` event into a claim and
    // then prices the following replacement as `estimateMessage(replacement) -
    // claim.tokens`; its own surface total is summed from `node.heuristicTokens`
    // (surface-projection.js, priceSurface's heuristic branch). So the durable
    // shadow price must be the HEURISTIC price: writing the route price there
    // mis-prices every replacement whose span holds an image or a file, which
    // drifts the projected surface total and silently under-reports
    // contextPressure. `dsh-compaction-basic` splits the same two numbers
    // (shadowedTokenCount / shadowedRouteTokenCount) for this reason.
    //
    // The route price is still the number the shrink guarantee is stated in,
    // because that is what the replacement request actually costs.
    shadowedTokenCount: selectedNodes.reduce((total, node) => total + (node.heuristicTokens ?? node.tokens), 0),
    shadowedRouteTokenCount: selectedNodes.reduce((total, node) => total + node.tokens, 0)
  };
}

/**
 * Run the region compile step (an LLM summary), frame its checkpoint, and price
 * the replacement under the singleton token meter. Mirrors basic's shrink
 * guarantee: a checkpoint that would not reduce the surface is rejected.
 * @param dependencies - conversation meter and the compile hook.
 * @param prepared - priced selection snapshot.
 * @param agent - retained for signature parity; the compile step routes it.
 * @param compactionId - owning transaction identity for checkpoint provenance.
 * @param sourceCommandId - initiating manual command, when present.
 * @param signal - optional cancellation signal.
 * @param assertStable - the surface-stability rule this transaction was opened with.
 * @returns the compiled summary, provenance, and framed checkpoint message.
 */
async function compileCompaction(dependencies, prepared, agent, compactionId, sourceCommandId, signal, assertStable, progress, progressMode) {
  const { compiled, prepared: current } = await compileLeafBody(dependencies, prepared, agent, signal, assertStable);
  return frameCompiled(dependencies, current, compiled, compactionId, sourceCommandId, progress, progressMode);
}

/**
 * Compile ONE leaf body ahead of its commit: a summary request and nothing else.
 *
 * This is the half of a compaction transaction that must not touch the session.
 * A parallel batch runs several of these at once (`./index.js`), then commits the
 * bodies one at a time through `compactSurfaceRegion`'s `precompiled` option, so
 * the durable bracketing stays exactly what the serial path writes: one
 * `compaction/start`, one `compaction/summary`, one replacement, one
 * `compaction/end` per leaf, in surface order.
 *
 * @param dependencies - conversation meter and the compile hook.
 * @param prepared - priced selection snapshot.
 * @param agent - supplies the routed model and session.
 * @param signal - optional cancellation signal.
 * @param assertStable - stability rule used to police a recoverable failure.
 * @returns the raw compile output plus the (possibly re-priced) prepared snapshot.
 */
async function compileLeafBody(dependencies, prepared, agent, signal, assertStable) {
  let compiled;
  let current = prepared;
  for (;;) {
    signal?.throwIfAborted();
    try {
      compiled = await dependencies.compile(current, agent, signal);
      return { compiled, prepared: current };
    } catch (error) {
      // Recovery contract, verbatim from `dsh-compaction-basic`: a cancellable
      // failure is never "recovered", the span must still be the one the summary
      // was built for, and only a listener that synchronously recorded a durable
      // change to the selected input (e.g. `image/offload`) may claim it. The
      // selection is then re-derived and re-priced, because the recovery just
      // changed what the summarizer will read.
      if (signal?.aborted === true) throw error;
      assertStable(dependencies, current.session, current);
      const recovered = dependencies.recover === undefined ? false : dependencies.recover(error, agent, current.shadowedSeqs, signal);
      // `!== true`, not `!`. Measured: with an ASYNC listener on
      // `compaction/summary-error` this loop treats its Promise as "recovered",
      // re-derives the same selection, and calls the summarizer again — 10845
      // model calls in 4 seconds, a 500 ms timer that never fired once (the
      // microtask queue starved the event loop), and a durable
      // `compaction/start` left stranded after SIGKILL. The contract says a
      // listener returns `true` only after synchronously recording durable
      // progress; a Promise is not that, and the host's `waterfall` is
      // synchronous so it cannot await one. Today's only listener
      // (`dsh-compaction-image-offload`) happens to be sync, which is why this
      // never fired in production.
      if (recovered !== true) throw error;
      current = prepareCompaction(dependencies, current.session, validateSurfaceRegion(current.session, current.start, current.end));
    }
  }
}

/**
 * Compile one leaf summary for a planned span, ahead of any commit.
 *
 * The batch half of the automatic sweep: it validates the planned span against the
 * CURRENT surface, prices it, and runs the summary request. Nothing is appended,
 * no compaction marker is written, and the leaf's own `assertSelectedSpanStable`
 * is the only stability rule applied here — the leaf was planned against the same
 * generation, but an earlier leaf of the batch may legitimately commit before this
 * body is used, which changes the SURFACE and not this span.
 *
 * @param dependencies - conversation meter and the compile hook.
 * @param session - session whose surface the span lives on.
 * @param start - inclusive first surface-node seq of the planned leaf.
 * @param end - inclusive last surface-node seq of the planned leaf.
 * @param agent - supplies the routed model and session.
 * @param signal - optional cancellation signal for the batch.
 * @returns the plan identity plus the raw compile output.
 */
export async function compileRegionLeaf(dependencies, session, start, end, agent, signal) {
  signal?.throwIfAborted();
  const selection = validateSurfaceRegion(session, start, end);
  const prepared = prepareCompaction(dependencies, session, selection);
  const snapshotSession = snapshotSessionForSummary(session, prepared.summarySnapshot);
  const snapshotDependencies = {
    ...dependencies,
    compile: (input, owner, abort) => dependencies.compile({ ...input, session: snapshotSessionForSummary(session, input.summarySnapshot) }, owner, abort)
  };
  const { compiled, prepared: current } = await compileLeafBody(snapshotDependencies, prepared, agent, signal, assertSelectedSpanStable);
  return {
    start,
    end,
    shadowedSeqs: [...selection.shadowedSeqs],
    // Keep the compiled input snapshot, including a successful recovery's
    // re-priced inputs: a current-to-current comparison cannot detect rewrites.
    prepared: current,
    compiled
  };
}

/**
 * Frame a compiled body into the checkpoint this backend writes, and enforce the
 * shrink guarantee.
 * @param dependencies - conversation meter (message pricing).
 * @param prepared - priced selection snapshot for THIS commit.
 * @param compiled - raw compile output.
 * @param compactionId - owning transaction identity for checkpoint provenance.
 * @param sourceCommandId - initiating manual command, when present.
 * @returns the framed checkpoint plus provenance.
 */
/**
 * Frame a compiled body into the checkpoint message WITHOUT committing it.
 *
 * Split out of {@link frameCompiled} so a caller that must know the framed
 * price BEFORE any transaction exists — the model-requested compaction's
 * `ready` state — can price the exact bytes that would land. Recomputing the
 * framing in a second place would let the two disagree about the one number the
 * shrink gate is stated in.
 *
 * @param dependencies - conversation meter (message pricing).
 * @param prepared - priced selection snapshot.
 * @param compiled - raw compile output.
 * @param compactionId - owning transaction identity for checkpoint provenance.
 * @param sourceCommandId - initiating manual command, when present.
 * @param progress - optional presentation line (never model context).
 * @returns the framed message, its price, and the pieces it was built from.
 */
export function buildCheckpointMessage(dependencies, prepared, compiled, compactionId, sourceCommandId, progress, handoff = compiled?.handoff === true, progressMode) {
  // The UI-facing summary IS the compiled body: the checkpoint row expands to
  // exactly the entries the model sees. The body is joined with separators
  // and wrapped in an adaptive Markdown fence, so the UI renders the whole
  // expansion as one tidy code block even when messages contain markdown.
  // Display/log lines keep the HEURISTIC price: `compiled.stats.tokens` is our
  // own tokenizer's estimate of the summary body, so the advertised ratio is
  // estimator-to-estimator. `dsh-compaction-basic` logs the same heuristic
  // number. The route price above is a contract comparison, not a readable size.
  const verb = progressMode === "proactive" || handoff ? "主动压缩"
    : progressMode === "manual" || sourceCommandId !== undefined ? "手动 /compact" : "自动压缩";
  const ratio = (prepared.shadowedTokenCount / Math.max(1, compiled.stats.tokens)).toFixed(1);
  const introLine = `${verb}: 将 ${prepared.shadowedSeqs.length} 个节点 / ~${prepared.shadowedTokenCount} tokens 摘要为 ~${compiled.stats.tokens} tokens（${ratio}:1）`;
  const headerLine = `## LCM checkpoint: ${prepared.shadowedSeqs.length} nodes (seqs ${prepared.start}-${prepared.end}, ~${prepared.shadowedTokenCount} → ~${compiled.stats.tokens} tokens, ${ratio}:1)`;
  // Verbatim retention footer: nodes after the compiled span were never
  // compiled, so they stay in the live surface as original text.
  const retainedNodes = prepared.measurement.nodes.slice(prepared.endIdx + 1);
  const retainedTokenCount = retainedNodes.reduce((total, node) => total + node.tokens, 0);
  const footerLine = retainedNodes.length === 0 ? undefined
    : `尾部原文保留: ${retainedNodes.length} 节点 / ~${retainedTokenCount} tokens（未被压缩,仍在对话中）`;
  const checkpointMessage = createUserMessage({
    content: frameCheckpoint(compiled.entries, headerLine, introLine, footerLine),
    source: {
      ...compactCheckpointSource(compactionId, sourceCommandId),
      form: handoff ? "handoff" : "leaf-summary",
      ...(handoff ? {
        handoffId: compactionId,
        startSeq: prepared.start,
        endSeq: prepared.end,
        sourceTokens: prepared.shadowedTokenCount,
        summaryTokens: compiled.stats.tokens
      } : {})
    }
  });
  const framedTokenCount = dependencies.meter.estimateMessage(checkpointMessage);
  // Presentation-only: elapsed/progress metadata is not model context and must
  // neither bloat the checkpoint nor change its shrink guarantee. It is built
  // AFTER framing, because a reclaim report has to be priced against what the
  // surface will actually fold in: the FRAMED replacement, not the summary body.
  //
  // Measured defect: the progress line subtracted the body alone
  // (`compiled.stats.tokens`) and therefore never paid for the header, the intro
  // line, the retention footer or the progress line itself. Fifteen leaves of a
  // real /compact reported 11 725 tokens reclaimed where the surface had lost
  // 11 409 - 2.8% high, and the gap grows with every leaf. `framedTokenCount` is
  // the number the token meter folds when the replacement lands
  // (`estimateMessage(replacement) - shadowedTokenCount`), so "pass start total
  // - this commit's total" and this report agree exactly.
  //
  // Both terms here are HEURISTIC prices: `estimateMessage` is the estimator that
  // produces `heuristicTokens`, and `shadowedTokenCount` is their sum.
  // `shadowedRouteTokenCount` is the ROUTE price and stays out of this
  // arithmetic - it is the shrink gate's comparison basis, not a surface size.
  const progressLine = progress?.(prepared, compiled, framedTokenCount);
  const bodyEntries = [
    introLine,
    ...(progressLine === undefined ? [] : [progressLine]),
    headerLine,
    ...compiled.entries,
    ...(footerLine === undefined ? [] : [footerLine])
  ];
  const summary = [{ type: "text", text: fenceCode(joinCompiledEntries(bodyEntries)) }];
  return { checkpointMessage, summary, framedTokenCount, bodyEntries, introLine, headerLine, footerLine, progressLine };
}

/**
 * Frame a compiled body into the checkpoint this backend writes, and enforce the
 * shrink guarantee.
 * @param dependencies - conversation meter (message pricing).
 * @param prepared - priced selection snapshot for THIS commit.
 * @param compiled - raw compile output.
 * @param compactionId - owning transaction identity for checkpoint provenance.
 * @param sourceCommandId - initiating manual command, when present.
 * @returns the framed checkpoint plus provenance.
 */
function frameCompiled(dependencies, prepared, compiled, compactionId, sourceCommandId, progress, progressMode) {
  const framed = buildCheckpointMessage(dependencies, prepared, compiled, compactionId, sourceCommandId, progress, compiled.handoff, progressMode);
  // The shrink guarantee is stated in ROUTE prices, exactly as
  // `dsh-compaction-basic` states it (its `shadowedRouteTokenCount`): the
  // question is whether the replacement request is cheaper than the request it
  // replaces, and only the route price answers that. The heuristic price above
  // is the durable shadow price the token meter folds, not the comparison basis.
  if (framed.framedTokenCount >= prepared.shadowedRouteTokenCount) throw new Error(`compiled checkpoint is not smaller than the shadowed content (${framed.framedTokenCount} estimated framed tokens >= ${prepared.shadowedRouteTokenCount})`);
  return {
    ...prepared,
    summary: framed.summary,
    provider: compiled.provider,
    model: compiled.model,
    maxTokens: compiled.maxTokens,
    usage: compiled.usage,
    rawOutput: compiled.rawOutput,
    checkpointMessage: framed.checkpointMessage,
    framedTokenCount: framed.framedTokenCount
  };
}

/**
 * Wrap text in a Markdown code fence for tidy UI rendering. The fence length
 * adapts to the longest backtick run inside the text — the Markdown-correct
 * way to "escape" embedded ``` blocks (a 3-backtick fence would terminate at
 * them), keeping the content bytes untouched.
 * @param text - body text to fence.
 * @returns the fenced text.
 */
export function fenceCode(text) {
  const runs = text.match(/`+/gu);
  const longest = runs === null ? 0 : Math.max(...runs.map((run) => run.length));
  const fence = "`".repeat(Math.max(3, longest + 1));
  return `${fence}\n${text}\n${fence}`;
}

/** Reject a checkpoint prepared against any earlier surface generation. */
export function assertWholeSurfaceUnchanged(dependencies, session, prepared) {
  if (!isDeepStrictEqual(dependencies.meter.measure(session).nodes, prepared.measurement.nodes)) throw new SurfaceChangedError("compaction: session surface changed during compilation");
}

/**
 * Require only that the selected span remain the same present, contiguous,
 * equally priced, balanced replacement target. Nodes added outside it remain
 * visible and do not invalidate the checkpoint.
 */
export function assertSelectedSpanStable(dependencies, session, prepared) {
  let current;
  try {
    current = validateSurfaceRegion(session, prepared.start, prepared.end);
  } catch (error) {
    throw new SurfaceChangedError("compaction: the selected span is no longer a valid replacement target", { cause: error });
  }
  if (!isDeepStrictEqual([...current.shadowedSeqs], [...prepared.shadowedSeqs])) throw new SurfaceChangedError("compaction: the selected span changed during compilation");
  if (!isDeepStrictEqual(dependencies.meter.measure(session).nodes.slice(current.startIdx, current.endIdx + 1), prepared.selectedNodes)) throw new SurfaceChangedError("compaction: the selected span was rewritten during compilation");
}

/**
 * Drop every `undefined`-valued member from one event payload.
 *
 * `Session.append` validates `snapshotJsonValue(data)` and rejects a payload that
 * carries ANY `undefined` value — verified directly:
 * `snapshotJsonValue({ provider: undefined, model: "m" })` returns `undefined`, so
 * the append throws `session event "compaction/summary" carries
 * non-JSON-serializable data`. By then `compaction/start` has landed, so the whole
 * transaction dies as `ManualCompactionError("commit")` and the surface never
 * shrinks: the ladder's guaranteed-convergence rung was the one rung that could
 * not finish.
 *
 * Omitting the member instead of throwing is deliberate. Convergence is what that
 * rung exists for, and a missing optional member in the durable record is
 * recoverable where a stranded compaction lock is not. The REQUIRED identity is
 * filled at its source (`./index.js` compile() names the resolved summarization
 * target), so nothing is dropped on any path that exists today; this is the guard
 * that keeps a future rung from reintroducing the unappendable payload.
 * @param payload - one freshly built event payload.
 * @returns the same object without `undefined`-valued members.
 */
function withoutUndefined(payload) {
  for (const key of Object.keys(payload)) if (payload[key] === undefined) delete payload[key];
  return payload;
}

/** Append one completed checkpoint record and replacement body without yielding. */
function commitCompactionBody(session, startEvent, compiled) {
  const { start, end, shadowedSeqs, shadowedTokenCount, shadowedRouteTokenCount, summary, provider, model, checkpointMessage, maxTokens, usage, rawOutput } = compiled;
  const summaryEvent = session.append("compaction/summary", withoutUndefined({
    compactionId: startEvent.data.compactionId,
    ...startEvent.data.sourceCommandId === undefined ? {} : { sourceCommandId: startEvent.data.sourceCommandId },
    summary,
    shadowedRange: {
      start,
      end
    },
    shadowedSeqs: [...shadowedSeqs],
    shadowedTokenCount,
    provider,
    model,
    // `maxTokens` is the contract field for "the generation cap the summarize call
    // sent" (dsh-compaction/types), and that is exactly what it now carries: the
    // request sends `max(4096, 2 x target)` (see summarize.js), which is NOT the
    // target this backend used to write here. The old comment claimed no cap was
    // sent at all, which stopped being true when the ceiling was introduced — the
    // record then under-reported the cap by 2x or more, so the one thing an
    // operator reads it for ("could the response have been cut off?") was wrong.
    // Absent when no call produced the body (the deterministic rung).
    ...maxTokens === undefined ? {} : { maxTokens },
    ...usage === undefined ? {} : { usage },
    ...rawOutput === undefined ? {} : { rawOutput, llmStreamCall: true }
  }));
  session.append("user/message", checkpointMessage, {
    // The positional replacement contract is EXACTLY {op, startSeq, endSeq} —
    // three own keys, both seqs non-negative safe integers. Anything else is
    // rejected by foldSurface at commit time, after compaction/start and
    // compaction/summary have already landed, which strands an orphan summary
    // and leaves the surface unable to shrink.
    surfaceOp: {
      op: "replace",
      startSeq: start,
      endSeq: end
    },
    sourceEventSeqs: [
      startEvent.seq,
      summaryEvent.seq,
      ...shadowedSeqs
    ]
  });
  return {
    compactionId: startEvent.data.compactionId,
    ...startEvent.data.sourceCommandId === undefined ? {} : { sourceCommandId: startEvent.data.sourceCommandId },
    startSeq: startEvent.seq,
    summarySeq: summaryEvent.seq,
    summary,
    shadowedRange: {
      start,
      end
    },
    shadowedSeqs: [...shadowedSeqs],
    // The durable shadow price (heuristic) is the contract's `CompactionResult`
    // field; the route price is carried beside it so a caller can log the real
    // request cost without re-measuring the pre-compaction surface.
    shadowedTokenCount,
    shadowedRouteTokenCount
  };
}

/** Attach the successfully appended close event to a pending result. */
function completeCompaction(pending, endEvent) {
  return {
    ...pending,
    endSeq: endEvent.seq
  };
}

/** Inspect open-turn, unmatched-compaction, and latest seed-boundary state independently. */
export function inspectCompactionEntryState(events) {
  let openTurn = null;
  let openTurnStateKnown = false;
  let unmatchedCompactionStart;
  let compactionEntryStateKnown = false;
  let latestEndSeedSeq;
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (latestEndSeedSeq === undefined && event.type === "session/end-seed") latestEndSeedSeq = event.seq;
    if (!compactionEntryStateKnown) {
      if (event.type === "compaction/start") {
        unmatchedCompactionStart = event;
        compactionEntryStateKnown = true;
      } else if (event.type === "compaction/end") compactionEntryStateKnown = true;
    }
    if (!openTurnStateKnown) {
      if (event.type === "turn/start") {
        openTurn = event.data.turn;
        openTurnStateKnown = true;
      } else if (event.type === "turn/end") openTurnStateKnown = true;
    }
    if (openTurnStateKnown && compactionEntryStateKnown && latestEndSeedSeq !== undefined) break;
  }
  return {
    openTurn,
    unmatchedCompactionStart,
    latestEndSeedSeq
  };
}
