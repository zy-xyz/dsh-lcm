/**
 * Pure analysis over a session log. No I/O, no clock, no config.
 *
 * Everything here answers one question: what did the compaction engine actually
 * do to this session? The log is the only source — `compaction/summary` events
 * record the span each checkpoint replaced and the body it kept, so the whole
 * history is reconstructable without asking the engine anything.
 *
 * Two numbers are estimates and are labelled as such wherever they surface:
 * a checkpoint body's token count (chars / 3.9, the ratio measured against the
 * engine's own meter) and anything derived from it. The span is NOT an estimate:
 * `shadowedTokenCount` is what the engine recorded when it priced the range.
 *
 * @module dsh-lcm/insight
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";

import { embeddedIdOf } from "./vector-store.js";
import { VECTOR_TEXT_LIMIT, resolveVectorConfig, vectorCache, vectorCacheStats } from "./vectors.js";
import { collectVectorItems } from "./search.js";
import { foldSurface } from "@deepseek-ai/dsh-session-store";
import { deriveEventMessage } from "./events.js";
import { applyLive, describeKeys, describeLive } from "./live.js";
import { appendLog, readLogs } from "./log-store.js";
import { resolveContextThresholdRatio } from "./config.js";
import { feedbackSnapshot } from "./penro-feedback.js";

/** Chars per token, measured against `dsh-token-meter` on real checkpoint bodies. */
const CHARS_PER_TOKEN = 3.9;

/** A checkpoint body that came from the deterministic rung, not from a model. */
const FALLBACK_MARKER = "DETERMINISTIC";

/**
 * Estimated token count of a block list or string.
 * @param value - summary blocks or raw text.
 * @returns the estimate, never negative.
 */
export function estimateTokens(value) {
  const text = typeof value === "string"
    ? value
    : Array.isArray(value)
      ? value.map((block) => block?.text ?? "").join("")
      : "";
  return Math.round(text.length / CHARS_PER_TOKEN);
}

/** @param event - a session event. @returns true when it is a stored checkpoint. */
export function isCheckpoint(event) {
  return event?.type === "compaction/summary";
}

/**
 * Rebuild each checkpoint's DAG depth from what it absorbed.
 *
 * A leaf absorbs raw messages and sits at depth 1. A condensation absorbs other
 * checkpoints and sits one below the deepest of them. That is the whole rule the
 * engine's own `deriveDag` encodes, computed here from the log alone so the
 * panel does not depend on importing the engine.
 * @param events - the session log in seq order.
 * @returns a map from checkpoint seq to depth.
 */
/**
 * The seq that identifies a checkpoint ON THE SURFACE.
 *
 * A checkpoint is two events: `compaction/summary` carrying the body, then a
 * `user/message` that REPLACES the absorbed range. `deriveDag` keys its nodes by
 * the message seq, and `shadowedSeqs` records absorbed MESSAGE seqs — so a
 * condensation lists earlier checkpoints' message seqs, never their summary seqs.
 *
 * This was measured the hard way: a survey that compared `shadowedSeqs` against the
 * set of SUMMARY seqs reported "zero condensations in 268 sessions" and sent the
 * investigation after a bug that did not exist. The real count is 87.
 * @param events - the session log in seq order.
 * @returns `Map<messageSeq, summaryEvent>`.
 */
export function surfaceCheckpoints(events) {
  const bySeq = new Map(events.map((event) => [event.seq, event]));
  const found = new Map();
  for (const event of events) {
    if (!isCheckpoint(event)) continue;
    const next = bySeq.get(event.seq + 1);
    if (next !== undefined && next.type === "user/message" && next.data?.source !== undefined) {
      found.set(next.seq, event);
    }
  }
  return found;
}

export function checkpointDepths(events) {
  const surface = surfaceCheckpoints(events);
  const depths = new Map();
  for (const [messageSeq, summary] of surface) {
    const absorbed = (summary.data?.shadowedSeqs ?? []).filter((seq) => surface.has(seq));
    if (absorbed.length === 0) {
      depths.set(messageSeq, 1);
      continue;
    }
    let deepest = 0;
    for (const seq of absorbed) deepest = Math.max(deepest, depths.get(seq) ?? 1);
    depths.set(messageSeq, deepest + 1);
  }
  return depths;
}

/**
 * One row per stored checkpoint, in log order.
 * @param events - the session log.
 * @returns `[{ seq, at, span, kept, nodes, cap, depth, fallback, model, anchors }]`.
 */
export function checkpointRows(events) {
  const depths = checkpointDepths(events);
  const surface = surfaceCheckpoints(events);
  const rows = [];
  for (const event of events) {
    if (!isCheckpoint(event)) continue;
    const body = event.data?.summary ?? [];
    const text = body.map((block) => block?.text ?? "").join("");
    // Report the SURFACE seq, matching what the tree and the depth walk use, and
    // keep the summary seq alongside so a reader can find the raw record too.
    let messageSeq = null;
    for (const [seq, summary] of surface) {
      if (summary === event) { messageSeq = seq; break; }
    }
    rows.push({
      seq: event.seq,
      surfaceSeq: messageSeq,
      at: typeof event.time === "number" ? event.time : null,
      span: event.data?.shadowedTokenCount ?? 0,
      kept: estimateTokens(text),
      nodes: (event.data?.shadowedSeqs ?? []).length,
      cap: event.data?.maxTokens ?? null,
      depth: messageSeq === null ? 1 : (depths.get(messageSeq) ?? 1),
      fallback: text.includes(FALLBACK_MARKER),
      model: event.data?.model ?? null,
      anchors: (text.match(/\(seq \d+\)/gu) ?? []).length
    });
  }
  return rows;
}

/**
 * Totals and quality signals over one session's checkpoints.
 *
 * The ratio is the one the engine's own /lcm-status reports: shadowed tokens per
 * kept token, so a bigger number means more was removed. `fallbackRate` is the
 * share of checkpoints that came from the deterministic rung — a body no model
 * wrote — which is the one signal that says "compaction ran but degraded".
 * @param rows - from {@link checkpointRows}.
 * @returns the aggregate.
 */
export function summarizeCheckpoints(rows) {
  let span = 0;
  let kept = 0;
  let anchors = 0;
  let nodes = 0;
  let fallbacks = 0;
  for (const row of rows) {
    span += row.span;
    kept += row.kept;
    anchors += row.anchors;
    nodes += row.nodes;
    if (row.fallback) fallbacks += 1;
  }
  return {
    count: rows.length,
    span,
    kept,
    saved: Math.max(0, span - kept),
    ratio: kept === 0 ? null : span / kept,
    anchors,
    nodes,
    fallbacks,
    fallbackRate: rows.length === 0 ? null : fallbacks / rows.length,
    // Anchors per compacted node: the fidelity number. A shallow leaf keeps ~1.35
    // pointers per node; a wide one approaches 0 and lcm_expand becomes the only
    // way back into the log.
    anchorsPerNode: nodes === 0 ? null : anchors / nodes
  };
}

/**
 * How the checkpoints are distributed across DAG depths.
 * @param rows - from {@link checkpointRows}.
 * @returns `[{ depth, count, span, kept }]` ascending by depth.
 */
export function depthHistogram(rows) {
  const byDepth = new Map();
  for (const row of rows) {
    const bucket = byDepth.get(row.depth) ?? { depth: row.depth, count: 0, span: 0, kept: 0 };
    bucket.count += 1;
    bucket.span += row.span;
    bucket.kept += row.kept;
    byDepth.set(row.depth, bucket);
  }
  return [...byDepth.values()].sort((a, b) => a.depth - b.depth);
}

/**
 * Checkpoints grouped by UTC day, which is the axis a timeline reads on.
 * @param rows - from {@link checkpointRows}.
 * @returns `[{ day, count, span, kept }]` ascending by day.
 */
export function dailyHistogram(rows) {
  const byDay = new Map();
  for (const row of rows) {
    if (row.at === null) continue;
    const day = new Date(row.at).toISOString().slice(0, 10);
    const bucket = byDay.get(day) ?? { day, count: 0, span: 0, kept: 0, fallbacks: 0 };
    bucket.count += 1;
    bucket.span += row.span;
    bucket.kept += row.kept;
    if (row.fallback) bucket.fallbacks += 1;
    byDay.set(day, bucket);
  }
  return [...byDay.values()].sort((a, b) => (a.day < b.day ? -1 : 1));
}

/**
 * Span buckets, so an outlier cannot flatten the chart.
 *
 * The engine's leaf ceiling is 24 000 and a single oversized tool result can push
 * one span past 100 000; plotting raw spans makes every ordinary leaf invisible.
 * @param rows - from {@link checkpointRows}.
 * @returns `[{ label, count, span }]` in ascending bucket order.
 */
export function spanHistogram(rows) {
  const edges = [0, 6000, 12000, 24000, 48000, 96000, Infinity];
  const labels = ["<6k", "6–12k", "12–24k", "24–48k", "48–96k", "96k+"];
  const buckets = labels.map((label) => ({ label, count: 0, span: 0 }));
  for (const row of rows) {
    let index = edges.findIndex((edge, i) => row.span >= edge && row.span < edges[i + 1]);
    if (index < 0) index = labels.length - 1;
    buckets[index].count += 1;
    buckets[index].span += row.span;
  }
  return buckets;
}

/**
 * Everything the session view needs from one log.
 * @param events - the session log in seq order.
 * @returns the session report.
 */
/**
 * The checkpoint DAG as a nested tree, for the structure view.
 *
 * A checkpoint absorbs a contiguous range of surface nodes, and `shadowedSeqs`
 * names them. When those seqs are themselves checkpoints the node is a
 * condensation and its absorbed checkpoints are its children; when they are raw
 * messages it is a leaf. That is the whole shape, and it is exactly what a tree
 * view needs: the nodes that are still on the surface are the roots, everything
 * they replaced hangs beneath them.
 *
 * Only checkpoints are materialised. A leaf's absorbed messages are summarised as a
 * COUNT, because listing 24 000 individual messages would make the payload larger
 * than the log it describes and the reader would scroll past the structure to find
 * it.
 * @param events - the session log in seq order.
 * @returns `[{ seq, depth, span, kept, nodes, rawMessages, fallback, at, children }]`,
 *   roots first, oldest sibling first.
 */
export function checkpointTree(events) {
  const depths = checkpointDepths(events);
  const surface = surfaceCheckpoints(events);
  const bySeq = new Map(events.map((event) => [event.seq, event]));
  const bySurfaceSeq = new Map();
  for (const [messageSeq, summary] of surface) {
    const body = (summary.data?.summary ?? []).map((block) => block?.text ?? "").join("");
    const source = bySeq.get(messageSeq)?.data?.source ?? {};
    const handoff = source.form === "handoff" || source.handoff === true;
    bySurfaceSeq.set(messageSeq, {
      seq: messageSeq,
      summarySeq: summary.seq,
      at: typeof summary.time === "number" ? summary.time : null,
      span: summary.data?.shadowedTokenCount ?? 0,
      kept: estimateTokens(body),
      nodes: (summary.data?.shadowedSeqs ?? []).length,
      rawMessages: 0,
      fallback: body.includes(FALLBACK_MARKER),
      form: handoff ? "handoff" : "checkpoint",
      handoff,
      handoffMeta: handoff ? {
        handoffId: source.handoffId ?? null,
        startSeq: source.startSeq ?? null,
        endSeq: source.endSeq ?? null,
        sourceTokens: source.sourceTokens ?? null,
        summaryTokens: source.summaryTokens ?? null,
        status: "committed"
      } : null,
      depth: depths.get(messageSeq) ?? 1,
      children: []
    });
  }
  // Link by SURFACE seq: that is the identity `shadowedSeqs` records for a
  // checkpoint it absorbed. Anything not in that map was a raw message.
  const absorbed = new Set();
  for (const [messageSeq, summary] of surface) {
    const node = bySurfaceSeq.get(messageSeq);
    for (const childSeq of summary.data?.shadowedSeqs ?? []) {
      const child = bySurfaceSeq.get(childSeq);
      if (child === undefined) {
        node.rawMessages += 1;
        continue;
      }
      node.children.push(child);
      absorbed.add(childSeq);
    }
  }
  for (const node of bySurfaceSeq.values()) node.children.sort((a, b) => a.seq - b.seq);
  // A checkpoint nothing else absorbed is a root: it is still standing on the
  // surface. Everything else is reachable through a parent.
  const roots = [...bySurfaceSeq.values()].filter((node) => !absorbed.has(node.seq)).sort((a, b) => a.seq - b.seq);
  return { roots, total: bySurfaceSeq.size };
}

/** A finite number: the gate every provider field must pass before it counts. */
function isFiniteNumber(value) {
  return typeof value === "number" && Number.isFinite(value);
}

/**
 * Session event timestamps are MILLISECONDS (`event.time`, Date.now()-shaped).
 *
 * Every interval this module reports is normalized HERE, at the source, so a
 * consumer never has to guess: wall-clock values are SECONDS (12_000 ms -> 12,
 * 4 ms -> 0.004) and token counts are TOKENS. Converting at the boundary is what
 * keeps a 12 s prep and a 4 ms commit comparable with the timers people quote.
 * @param milliseconds - a raw event-timestamp delta.
 * @returns the same interval in seconds.
 */
function secondsOf(milliseconds) {
  return milliseconds / 1000;
}

/**
 * Percentiles over a small numeric sample, nearest-rank style.
 * @param values - finite seconds; empty input yields nulls.
 * @returns `{ p50, p95, samples }`.
 */
export function percentileOf(values) {
  const known = values.filter((value) => isFiniteNumber(value)).sort((a, b) => a - b);
  if (known.length === 0) return { p50: null, p95: null, samples: 0 };
  const at = (q) => known[Math.min(known.length - 1, Math.max(0, Math.ceil(q * known.length) - 1))];
  return { p50: at(0.5), p95: at(0.95), samples: known.length };
}

/**
 * Fold per-session observability payloads into one APP-level aggregate.
 *
 * Additive fields sum; coverage recomputes from the row counts; `billed` survives
 * only when EVERY folded session could compute it (one unknown makes the aggregate
 * unknown). Wall-clock percentiles are NOT averaged across sessions — averaging
 * percentiles of different populations invents a number nobody measured — so the
 * aggregate carries nulls and the UI directs readers to the per-session rows.
 *
 * The counting fields fold additively, and their UNIT matters: `completeness.fields`
 * counts ROWS THAT REPORTED THE FIELD, so the aggregate is the sum of the folded
 * sessions' own bounded row counts (`recent` windows for the App view) — not a
 * deduplicated row count, not one session's coverage, and not a token or money
 * figure. A field that no session reported stays 0 while its subtotal
 * (`input`/`cacheWrite`/…) stays null: "zero rows reported this" and "zero tokens"
 * are different statements, and this payload never lets one read as the other.
 * @param parts - observability payloads from {@link observabilityOf}.
 * @returns the aggregate, same shape, `wall` intentionally null.
 */
export function foldObservability(parts) {
  if (parts.length === 0) return null;
  let count = 0; let matched = 0; let withUsage = 0;
  let inputSeen = 0; let outputSeen = 0;
  let input = 0; let output = 0; let cacheRead = 0; let cacheWrite = 0; let providerTotal = 0;
  let withInput = 0; let withOutput = 0;
  let withRead = 0; let withWrite = 0; let withTotal = 0;
  let observedSeen = 0; let observed = 0;
  let billed = 0; let allBilled = true;
  let billedRows = 0; let allComplete = true;
  for (const part of parts) {
    const usage = part?.usage ?? {};
    count += usage.count ?? 0;
    matched += usage.matched ?? 0;
    withUsage += usage.withUsage ?? 0;
    if (usage.input !== null && usage.input !== undefined) { input += usage.input; inputSeen += 1; }
    if (usage.output !== null && usage.output !== undefined) { output += usage.output; outputSeen += 1; }
    if (usage.cacheRead !== null && usage.cacheRead !== undefined) { cacheRead += usage.cacheRead; withRead += 1; }
    if (usage.cacheWrite !== null && usage.cacheWrite !== undefined) { cacheWrite += usage.cacheWrite; withWrite += 1; }
    if (usage.providerTotal !== null && usage.providerTotal !== undefined) { providerTotal += usage.providerTotal; withTotal += 1; }
    // The subtotal is folded the same way: a session that observed the field
    // contributes, one that did not contributes NOTHING (never a zero row).
    if (usage.observed !== null && usage.observed !== undefined) { observed += usage.observed; observedSeen += 1; }
    if (usage.billed !== null && usage.billed !== undefined) billed += usage.billed;
    else allBilled = false;
    const completeness = usage.completeness ?? {};
    billedRows += completeness.billedRows ?? 0;
    if (completeness.billedComplete !== true) allComplete = false;
  }
  return {
    usage: {
      count,
      matched,
      withUsage,
      coverage: count === 0 ? null : matched / count,
      providerTotal: withTotal === 0 ? null : providerTotal,
      input: inputSeen === 0 ? null : input,
      output: outputSeen === 0 ? null : output,
      cacheRead: withRead === 0 ? null : cacheRead,
      cacheWrite: withWrite === 0 ? null : cacheWrite,
      // Subtotal over observed fields across the folded sessions — the same
      // "not a billed total" rule as the per-session payload.
      observed: observedSeen === 0 ? null : observed,
      billed: allBilled ? billed : null,
      completeness: {
        rows: matched,
        billedRows,
        // Complete only when EVERY folded session was complete: one session that
        // never saw cacheWrite makes the aggregate incomplete, which is exactly the
        // situation this profile is in.
        billedComplete: matched > 0 && allComplete && allBilled,
        // SUM OF PER-SESSION ROW COUNTS — the aggregate counts each folded session's
        // own bounded rows and adds them, so it is "how many session-windows reported
        // this field", NOT a deduplicated row count, NOT a share of one session, and
        // NOT a token or money value. Two sessions reporting the same field count
        // twice; a field no session reported stays 0 while its subtotal stays null.
        fields: { input: inputSeen, output: outputSeen, cacheRead: withRead, cacheWrite: withWrite, total: withTotal }
      }
    },
    wall: { prep: { p50: null, p95: null, samples: 0 }, commit: { p50: null, p95: null, samples: 0 } }
  };
}

/**
 * Aggregate the provider usage and the event wall-clock the logs ALREADY carry.
 *
 * Pure analysis over the events this module already reads — no new I/O, no model
 * call, no config. Two products, kept apart on purpose:
 *
 * - `usage`: provider-reported tokens, summed ONLY over rows that actually carry
 *   the field. A missing field stays `null` (unknown), never 0. `billed` is the
 *   four-field contract (inputTokens + cacheReadTokens + cacheWriteTokens +
 *   outputTokens) and is computed only when EVERY matched row carries ALL FOUR as
 *   finite numbers — one gap makes the sum an undercount, so it is reported as
 *   `null`. `total` is the provider's own `totalTokens` where reported; it is NOT
 *   the billed total and the payload labels it `providerTotal` so the UI cannot
 *   mislabel it.
 * - `wall`: event-timestamp intervals per compaction — start→summary (prep + model
 *   call wall time) and summary→end (commit wall time), reported in SECONDS because
 *   event timestamps are milliseconds (12_000 ms -> 12, 4 ms -> 0.004). These are
 *   ENDPOINT clock deltas, NOT pure inference latency or TTFT; the payload says so.
 *   Events are never merged or reordered: intervals are computed per compactionId
 *   in log order, one pair each.
 *
 * @param events - the session log in seq order.
 * @param rows - checkpoint rows from {@link checkpointRows} (seq alignment).
 * @param bounds - optional `{ seqs }` restricting which rows feed the usage sums
 *   (the App view passes the recent window; the session view passes all).
 * @returns `{ usage: { count, withUsage, coverage, providerTotal, input, output,
 *   cacheRead, cacheWrite, observed, billed, completeness, bySeq },
 *   wall: { prep, commit } }`, with `count`/`coverage`/`bySeq` scoped by
 *   `bounds`, token fields in tokens, and wall intervals in seconds.
 *   `completeness.rows`/`billedRows`/`fields.*` are ROW COUNTS over that same scoped
 *   set — a session report counts that session's rows in scope — never tokens and
 *   never a cross-session or global coverage number.
 */
export function observabilityOf(events, rows, bounds = null) {
  // Usage rows are keyed by the SUMMARY event's seq (the identity a checkpoint
  // row carries); wall-clock pairs are keyed by compactionId. One compaction one
  // pair, in log order — nothing is merged or reordered.
  const summariesById = new Map();
  const summariesBySeq = new Map();
  const starts = new Map();
  const ends = new Map();
  for (const event of events) {
    if (event.type === "compaction/summary" && typeof event.time === "number") {
      if (!summariesById.has(event.data?.compactionId)) summariesById.set(event.data?.compactionId, event);
      if (!summariesBySeq.has(event.seq)) summariesBySeq.set(event.seq, event);
    } else if (event.type === "compaction/start" && typeof event.time === "number") {
      if (!starts.has(event.data?.compactionId)) starts.set(event.data?.compactionId, event);
    } else if (event.type === "compaction/end" && typeof event.time === "number") {
      if (!ends.has(event.data?.compactionId)) ends.set(event.data?.compactionId, event);
    }
  }
  // Usage sums walk the CHECKPOINT rows so the numbers line up with the table the
  // panel shows, and `bounds` restricts BOTH SIDES of the fraction: a bounded view
  // (the App recent slice) counts only the rows inside its window, so a window
  // holding one row reports "1 of 1" coverage, never "1 of the session's 10".
  const scoped = bounds === null ? rows : rows.filter((row) => bounds.seqs.has(row.seq));
  let matched = 0; let withUsage = 0;
  let input = 0; let output = 0; let cacheRead = 0; let cacheWrite = 0; let providerTotal = 0;
  let withInput = 0; let withOutput = 0;
  let withRead = 0; let withWrite = 0; let withTotal = 0;
  let fullyBilled = 0;
  const bySeq = {};
  for (const row of scoped) {
    const usage = summariesBySeq.get(row.seq)?.data?.usage;
    if (usage === undefined || usage === null) continue;
    matched += 1;
    const seqUsage = {};
    if (isFiniteNumber(usage.inputTokens)) { input += usage.inputTokens; withInput += 1; seqUsage.inputTokens = usage.inputTokens; }
    if (isFiniteNumber(usage.outputTokens)) { output += usage.outputTokens; withOutput += 1; seqUsage.outputTokens = usage.outputTokens; }
    if (isFiniteNumber(usage.cacheReadTokens)) { cacheRead += usage.cacheReadTokens; withRead += 1; seqUsage.cacheReadTokens = usage.cacheReadTokens; }
    if (isFiniteNumber(usage.cacheWriteTokens)) { cacheWrite += usage.cacheWriteTokens; withWrite += 1; seqUsage.cacheWriteTokens = usage.cacheWriteTokens; }
    if (isFiniteNumber(usage.totalTokens)) { providerTotal += usage.totalTokens; withTotal += 1; seqUsage.totalTokens = usage.totalTokens; }
    if (
      isFiniteNumber(usage.inputTokens) && isFiniteNumber(usage.outputTokens) &&
      isFiniteNumber(usage.cacheReadTokens) && isFiniteNumber(usage.cacheWriteTokens)
    ) {
      fullyBilled += 1;
      bySeq[row.seq] = seqUsage;
    } else if (Object.keys(seqUsage).length > 0) {
      // Partial rows stay visible to the panel (it shows which fields exist) but
      // never enter a billed total.
      bySeq[row.seq] = seqUsage;
    }
    if (Object.keys(seqUsage).length > 0) withUsage += 1;
  }
  const coverage = scoped.length === 0 ? null : matched / scoped.length;
  // Wall clock: one interval pair per compactionId, in log order, never merged.
  // The window applies here TOO: a bounded variant (the App recent slice) must
  // not report wall samples from compactions OUTSIDE its rows — the percentiles
  // would describe history the table does not show. bounds.seqs carries SUMMARY
  // seqs (checkpoint row identities), so membership is checked against the
  // summary event's own seq.
  // Both samples are SECONDS (see `secondsOf`): the log hands out milliseconds, and
  // a consumer comparing these against a 12 s budget or a 4 ms commit must not have
  // to divide first.
  const prep = [];
  const commit = [];
  for (const [compactionId, summary] of summariesById) {
    if (bounds !== null && !bounds.seqs.has(summary.seq)) continue;
    const start = starts.get(compactionId);
    const end = ends.get(compactionId);
    // A negative interval means non-monotonic clocks, not a fast compaction. One
    // bad timestamp poisons the WHOLE pair — a "commit" measured between two
    // already-impossible points is still a bogus number — so a negative start side
    // also drops the commit sample, and the sample counts say so honestly.
    const startOk = start !== undefined && summary.time >= start.time;
    const endOk = end !== undefined && end.time >= summary.time;
    if (startOk) prep.push(secondsOf(summary.time - start.time));
    // `endOk` already implies the end event exists, and the commit side needs its
    // OWN monotonic pair: a skipped prep side (no start, or a start after the
    // summary) must not produce a commit sample.
    if (endOk && (start === undefined || startOk)) commit.push(secondsOf(end.time - summary.time));
  }
  // Field-observed subtotal: each field summed over the rows that carried it. This
  // is NOT a billed total, and it must never be labelled as one: this profile's
  // provider reports input, output and cacheRead but never cacheWrite, so the
  // missing side is UNKNOWN, not zero. `completeness` names exactly what is missing
  // so the panel can print a subtotal with its coverage instead of a fake total.
  const observed = withInput === 0 && withOutput === 0 && withRead === 0 && withWrite === 0
    ? null
    : input + output + cacheRead + cacheWrite;
  return {
    usage: {
      count: scoped.length,
      matched,
      withUsage,
      coverage,
      // The provider's own figure where reported, and ONLY over rows that carry it:
      // NOT a billed total (the four-field sum may differ, and rows lacking
      // totalTokens are excluded here, never zero-filled).
      providerTotal: withTotal === 0 ? null : providerTotal,
      input: withInput === 0 ? null : input,
      output: withOutput === 0 ? null : output,
      cacheRead: withRead === 0 ? null : cacheRead,
      cacheWrite: withWrite === 0 ? null : cacheWrite,
      // The subtotal over what the provider actually reported — see above.
      observed,
      // Billed exists only when EVERY matched row carried all four contract fields;
      // one partial row (or one row the provider left out entirely) makes any sum an
      // undercount, so it stays null rather than becoming a smaller number.
      billed: matched === 0 || fullyBilled !== matched ? null : input + cacheRead + cacheWrite + output,
      completeness: {
        // Rows that carry usage, and how many of those carried ALL FOUR contract
        // fields. Both are ROW COUNTS over THIS call's scoped row set (already narrowed
        // by `bounds`), never tokens and never a cross-session figure.
        rows: matched,
        billedRows: fullyBilled,
        billedComplete: matched > 0 && fullyBilled === matched,
        // Per-field coverage as a ROW COUNT, not a token or money figure: how many rows
        // of the scoped set carried the field. In a SESSION report that is this
        // session's usage-bearing rows inside the scope (all of them for the full
        // variant, the recent window only for `recent`); it is NOT a global or
        // single-session coverage number and it makes "cacheWrite is never reported
        // on this route" visible as a count instead of an implicit assumption. A field
        // with no rows keeps count 0 while its SUBTOTAL (`input`/`cacheWrite`/…) stays
        // null — 0 rows and 0 tokens are different statements.
        fields: { input: withInput, output: withOutput, cacheRead: withRead, cacheWrite: withWrite, total: withTotal }
      },
      bySeq
    },
    wall: {
      prep: percentileOf(prep),
      commit: percentileOf(commit)
    }
  };
}

export function analyzeSession(events) {
  const rows = checkpointRows(events);
  const totals = summarizeCheckpoints(rows);
  // SESSION scope = the WHOLE log: every checkpoint row feeds the usage sums and
  // every compaction pair feeds the wall-clock percentiles. The App view is the
  // one that narrows to the recent window, so the SAME pass also produces a
  // bounded variant over the recent slice — one parse, two scopes, and the App
  // aggregate never silently grows into full history.
  const observability = observabilityOf(events, rows, { seqs: new Set(rows.map((row) => row.seq)) });
  const recentRows = rows.slice(-30);
  observability.recent = observabilityOf(events, recentRows, { seqs: new Set(recentRows.map((row) => row.seq)) });
  const byType = new Map();
  for (const event of events) byType.set(event.type, (byType.get(event.type) ?? 0) + 1);
  const first = events.find((event) => typeof event.time === "number");
  const last = [...events].reverse().find((event) => typeof event.time === "number");
  return {
    events: events.length,
    firstAt: first?.time ?? null,
    lastAt: last?.time ?? null,
    totals,
    recent: rows.slice(-30),
    depths: depthHistogram(rows),
    days: dailyHistogram(rows),
    spans: spanHistogram(rows),
    tree: checkpointTree(events),
    kinds: [...byType.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12).map(([type, count]) => ({ type, count })),
    observability
  };
}

/**
 * Aggregate several session reports for the application view.
 *
 * Each session is folded independently first, so one unreadable log is a gap in
 * the totals rather than a failed panel; `unreadable` carries that count.
 * @param sessions - `[{ id, report, tokens, threshold, preset }]`, report may be null.
 * @returns the application report.
 */
export function analyzeApplication(sessions) {
  const rows = [];
  let events = 0;
  let unreadable = 0;
  // APP scope = each session's RECENT slice (the same 30 rows as the table),
  // folded into one aggregate via the per-session observability.recent payload. A session whose report is null is a gap,
  // never a zero.
  const observabilityParts = [];
  for (const session of sessions) {
    if (session.report === null) {
      unreadable += 1;
      continue;
    }
    events += session.report.events;
    for (const row of session.report.recent) rows.push(row);
    // APP scope = the per-session RECENT slice (same 30 rows as the table), NOT
    // the session's full history — the aggregate must agree with what the App
    // table totals actually count.
    if (session.report.observability?.recent !== undefined) observabilityParts.push(session.report.observability.recent);
  }
  const totals = summarizeCheckpoints(rows);
  return {
    sessions: sessions.length,
    unreadable,
    events,
    // Totals cover the RECENT window of each session (last 30 checkpoints), which
    // is what `recent` carries; the per-session view holds the full history.
    totals,
    days: dailyHistogram(rows),
    spans: spanHistogram(rows),
    depths: depthHistogram(rows),
    pressure: sessions
      .filter((session) => session.tokens !== null && session.threshold !== null)
      .map((session) => ({
        id: session.id,
        preset: session.preset,
        tokens: session.tokens,
        threshold: session.threshold,
        share: session.threshold === 0 ? null : session.tokens / session.threshold
      }))
      .sort((a, b) => b.share - a.share),
    perSession: sessions.map((session) => ({
      id: session.id,
      title: session.title ?? null,
      preset: session.preset,
      tokens: session.tokens,
      threshold: session.threshold,
      checkpoints: session.report?.totals.count ?? null,
      ratio: session.report?.totals.ratio ?? null,
      fallbacks: session.report?.totals.fallbacks ?? null,
      // Per-session observability rides along so the table can show coverage
      // without a second pass over that session's log.
      observability: session.report?.observability ?? null
    })),
    observability: foldObservability(observabilityParts)
  };
}
// ── embedding coverage ─────────────────────────────────────────────────────

/**
 * The set of cache filenames that hold a vector, for one model-and-width family.
 *
 * The cache is content-addressed: a file is named `sha256(model + "\n" + text)`. So
 * "is this text embedded" is a set membership test, not a read — which is what makes
 * per-session coverage affordable at all.
 * @param dir - the family directory, `<modelTag>-<dim>`.
 * @returns a Set of digests without the `.f32` suffix.
 */
/**
 * The embedded-id set, rebuilt in the background and never awaited on a warm path.
 *
 * Per-candidate lookups cost 144 096 point queries per poll (measured 15.9 s), so the
 * set is loaded whole instead: one `SELECT embedded_id` is 670-890 ms for 75 971 rows.
 * That is affordable ONCE and not affordable per poll, and `data_version` moves every
 * time any search writes a vector — which, in an active session, is most polls.
 *
 * So a version change starts a detached rebuild and the CURRENT poll is answered from
 * the previous set. Coverage is therefore at most one poll (5 s) behind a write, and
 * a poll never pays the load. The very first call has nothing to serve and does wait;
 * that is the only blocking one.
 *
 * The key includes the database FILE: two cache directories can hold the same model,
 * so their identity hashes are equal and their version counters independent.
 * @param cfg - resolved vector settings.
 * @returns `{ probe, generation, close }` — `probe` is a Set, which `has()` satisfies.
 */
async function embeddedStateFor(cfg) {
  let cache;
  try {
    cache=vectorCache(cfg);
    const key=cfg.storeBackend+"\u0000"+cfg.cacheDir+"\u0000"+cache.identity;
    const version=await cache.version();
    if(idCache.key===key&&idCache.version===version){await cache.close();return{probe:idCache.ids,generation:version,close:()=>{}};}
    const ids=await cache.knownIds();
    idCache={key,version,ids};
    return {probe:ids,generation:version,close:()=>cache.close()};
  } catch(error) {
    await cache?.close();
    if(cfg.storeBackend==="redis")throw error;
    return null;
  }
}
/** The last id set, keyed by database file and the store's own data_version. */
let idCache = { key: null, version: -1, ids: new Set() };

/**
 * Embedding coverage for one session.
 *
 * It calls the ENGINE'S OWN `collectVectorItems`, not a copy of its rules. Those
 * rules are four interacting filters — message-producing types, nothing still on the
 * surface, a token window, and the 4 000-character slice that IS the cache key — and
 * a second copy would report numbers that disagree with `/lcm-embed status`.
 *
 * `theoretical` is what the engine CAN embed for this session (the corpus); `embedded`
 * is how much of it actually has a vector. The gap is work not done, not failure:
 * the cache cannot distinguish "never attempted" from "attempted and failed", because
 * a failure writes nothing. The panel says so rather than inventing a success rate.
 * @param events - the session log in seq order.
 * @param vector - the resolved vector config (`model`, `dim`, `cacheDir`).
 * @param digests - anything with `has(embeddedId)`: the version-keyed Set from
 *   {@link embeddedStateFor}, or any Set in tests.
 *   in tests. A probe is current; a Set is a snapshot.
 * @returns `{ candidates, embedded, pending, coverage }`.
 */
/**
 * The candidate texts of one session, as digests.
 *
 * This is the expensive half of coverage: it walks the log and renders every
 * candidate's text (~600 ms on a 50 000-event session). What it produces depends
 * ONLY on the log, which is why it is the thing worth caching and persisting.
 * @param events - the session log in seq order.
 * @param vector - resolved vector settings (for the model, though the digest is
 *   text-only now).
 * @returns an array of embedded_id digests, or null when the fold refuses.
 */
/**
 * Visible seqs for a bare log: the harness replay first. A log carrying a
 * projection whose plugin is not loaded here, or a legacy event the strict
 * validator refuses, still has the same append/replace surface ops; replaying
 * those nodes keeps the candidate set honest instead of treating every visible
 * message as pending. The node ops match foldSurface on logs that fold cleanly.
 */
function foldVisibleSurface(events) {
  try {
    return foldSurface(events);
  } catch {
    const nodes = [];
    for (const event of events) {
      const op = event?.surfaceOp;
      if (op === "append") nodes.push(event.seq);
      else if (op !== null && typeof op === "object" && op.op === "replace") {
        const start = nodes.indexOf(op.startSeq);
        const end = nodes.indexOf(op.endSeq);
        if (start >= 0 && end >= start) nodes.splice(start, end - start + 1, event.seq);
        else nodes.push(event.seq);
      }
    }
    return { nodes };
  }
}

export function coverageCandidates(events, vector) {
  // The collector skips events still on the surface: the model already sees them,
  // so ranking them buys nothing and embedding them would be waste. A real Session
  // carries that surface; a bare event array does not, so fold it with the
  // harness's own replay.
  const surface = foldVisibleSurface(events);
  const session = {
    id: "coverage",
    snapshotEvents: () => events,
    get seq() { return events.length; },
    eventAt: () => undefined,
    surface,
    // The harness's rules, not an approximation. `(event) => event?.data?.message ??
    // null` is null for every `user/message`, so `renderEventBody` fell back to a JSON
    // dump and those candidates hashed to text no embedding ever writes: measured,
    // 1 337 phantom "pending" rows on one log.
    deriveEventMessage
  };
  let items;
  try {
    items = collectVectorItems(session, { events: Number.MAX_SAFE_INTEGER, tokens: Number.MAX_SAFE_INTEGER }).items ?? [];
  } catch {
    return null;
  }
  const digests = [];
  for (const item of items) {
    const text = String(item.text ?? "").slice(0, VECTOR_TEXT_LIMIT);
    if (text.trim().length === 0) continue;
    digests.push(embeddedIdOf(text));
  }
  return digests;
}

/**
 * Coverage for one session, from cached candidate digests and a live probe.
 *
 * The count of "already embedded" is derived on every call instead of being cached
 * with the digests, because the two change for different reasons: the digests change
 * when the LOG changes, the embedded count changes when a VECTOR is written. Caching
 * the pair together meant a backfill invalidated the expensive half.
 * @param digests - candidate digests, or null when the fold refused.
 * @param probe - `{ has(embeddedId) }`, or a Set in tests.
 * @returns `{ candidates, embedded, pending, coverage }`.
 */
export function coverageFrom(digests, probe) {
  // `Array.isArray`, not `=== null`: the coverage cache is persisted to disk and
  // outlives a code change, so an entry written by an older shape arrives as an
  // object with no `digests`. Treating that as "nothing measured" costs one
  // re-measure; throwing made the whole panel a 500.
  if (!Array.isArray(digests)) return { candidates: 0, embedded: 0, pending: 0, coverage: null };
  const candidates = digests.length;
  let embedded = 0;
  for (const digest of digests) if (probe.has(digest)) embedded += 1;
  return { candidates, embedded, pending: candidates - embedded, coverage: candidates === 0 ? null : embedded / candidates };
}

/**
 * One-shot coverage: the candidate digests and the counts together.
 * @param events - the session log in seq order.
 * @param vector - resolved vector settings.
 * @param probe - anything with `has(embeddedId)`.
 * @returns `{ candidates, embedded, pending, coverage }`.
 */
export function embeddingCoverage(events, vector, probe) {
  return coverageFrom(coverageCandidates(events, vector), probe);
}

// ── the read-only HTTP surface ─────────────────────────────────────────────
//
// Everything below answers one question for the browser half: what did the engine
// do, for this session and for the profile? None of it is computable in the page —
// the logs, the sidecars and the vector cache are files on the host.
//
// The routes are BUILT, not registered: `insightRoutes` returns descriptors and
// `apply` in ./tool.js registers them as effects, so unloading the row removes them
// and nothing here reaches for a context.

/** Route for the profile report. */
const ROUTE_APP = "/lcm-insight/app";
/** Route for one session's report. */
const ROUTE_SESSION = "/lcm-insight/session";

/** Read and write the live-tunable configuration. */
const ROUTE_CONFIG = "/lcm-insight/config";

/** Read the structured log store: plugin scope, or one session's scope. */
const ROUTE_LOGS = "/lcm-insight/logs";

/** Skip a log bigger than this; inflating a huge log would block the event loop. */
const MAX_LOG_BYTES = 96 * 1024 * 1024;

/** A session counts as recent for the profile sweep when touched within this window. */
const RECENT_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

/** dsh home, where sessions and the default sidecar roots live. */
function dshHome() {
  return process.env.DSH_HOME ?? path.join(os.homedir(), ".dsh");
}

/**
 * First existing directory among the candidates.
 *
 * The engine resolves `.lcm-rollups` and `.lcm-vectors` RELATIVE to the process
 * cwd, which is not the dsh home; probing both is what makes the panel work
 * wherever the process was started.
 * @param candidates - absolute paths, most specific first.
 * @returns the first that exists, or the first candidate when none does.
 */
function firstExisting(candidates) {
  for (const candidate of candidates) {
    try {
      if (fs.statSync(candidate).isDirectory()) return candidate;
    } catch {
      // Not a directory: try the next candidate.
    }
  }
  return candidates[0];
}

/**
 * Decompress and parse one v4 session log.
 * @param file - absolute path to `session.v4.jsonl.zstd`.
 * @returns the parsed records, or null when the file cannot be read.
 */
export function readLog(file) {
  let raw;
  try {
    if (fs.statSync(file).size > MAX_LOG_BYTES) return null;
    raw = zlib.zstdDecompressSync(fs.readFileSync(file)).toString("utf8");
  } catch {
    return null;
  }
  const records = [];
  for (const line of raw.split("\n")) {
    if (line.length === 0) continue;
    try {
      records.push(JSON.parse(line));
    } catch {
      // A truncated tail after a crash is not a reason to drop the whole log.
    }
  }
  return records;
}

/**
 * Every session log under the dsh home, newest first.
 * @returns `[{ id, file, mtimeMs }]`.
 */
export function sessionFiles() {
  const root = path.join(dshHome(), "sessions");
  let workspaces;
  try {
    workspaces = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const found = [];
  for (const workspace of workspaces) {
    if (!workspace.isDirectory()) continue;
    const workspaceDir = path.join(root, workspace.name);
    let sessions;
    try {
      sessions = fs.readdirSync(workspaceDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const session of sessions) {
      if (!session.isDirectory()) continue;
      const file = path.join(workspaceDir, session.name, "session.v4.jsonl.zstd");
      try {
        found.push({ id: session.name, file, mtimeMs: fs.statSync(file).mtimeMs });
      } catch {
        // No log for this session directory yet.
      }
    }
  }
  return found.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

/**
 * Reports keyed by file plus mtime, so a repaint does not re-inflate every log.
 *
 * Persisted to `<dsh home>/lcm-insight-cache.json`, because the process is what
 * usually restarts: measured on 279 logs / 325 MB, a cold in-memory cache costs
 * 16.8 s to rebuild (zstd inflate plus JSON.parse per 22 MB log) and every panel
 * open after a restart paid it again. The persisted report is what
 * {@link analyzeSession} already returns — a few hundred bytes each, 0.3 MB for
 * the whole profile — so loading it is a single read and the expensive path only
 * runs for a log whose mtime actually moved.
 */
const reportCache = new Map();

/** Floor between two disk re-analyses of the same session while the panel polls. */
const RECHECK_INTERVAL_MS = 30_000;

/**
 * The last app payload and when it was built.
 *
 * The panel polls this route every few seconds, and a warm rebuild costs 2.2 s of CPU
 * (9.8 s cold) because it walks all 290 sessions and every aggregate over 680 000
 * events — measured with the sidebar open that is a steady 1.2-1.7 cores on the host,
 * plus the heap churn that keeps RSS oscillating. Half a minute of staleness is the
 * same tolerance `cachedReport` already applies per session and is invisible in a
 * table of checkpoint counts.
 */
let appSnapshot = { at: 0, body: null };

/**
 * Snapshots for the one-session view, keyed by session id.
 *
 * The live session's log grows on every turn, so `cachedReport` keys it by log length
 * and re-analyses the whole log on every poll — measured 1.7-6.4 s of CPU per call
 * (1.8-9.7 s of CPU time), which is the main reason an idle host with the panel open
 * sat at 1.2 cores even after the app report was cached. Same half-minute tolerance:
 * the numbers this view shows move on a compaction, not on a keystroke.
 */
const sessionSnapshots = new Map();

/** How many session snapshots to keep; the panel shows one at a time. */
const SESSION_SNAPSHOT_MAX = 8;

/** Bumped when the persisted report shape changes; a mismatch is a cold start. */
const REPORT_CACHE_VERSION = 1;

/**
 * Bumped when a cached coverage digest list stops meaning the same candidates.
 * Version 2 folds the session surface, so visible messages are no longer counted
 * as pending; old entries carry the phantom pending counts and must be dropped.
 */
const COVERAGE_CACHE_VERSION = 2;

/** Whether the on-disk report cache has been consulted in this process. */
let reportCacheLoaded = false;

/** Whether this process has added entries the file does not have yet. */
let reportCacheDirty = false;

/** Where the persisted reports live, beside the session logs they describe. */
function reportCacheFile() {
  return path.join(dshHome(), "lcm-insight-cache.json");
}

/**
 * Load the persisted reports once per process.
 *
 * A missing, unreadable or version-mismatched file is a cold start, not an error:
 * the cache only ever saves work, and every entry is re-validated against the
 * log's mtime before it is trusted.
 */
function loadReportCache() {
  if (reportCacheLoaded) return;
  reportCacheLoaded = true;
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(reportCacheFile(), "utf8"));
  } catch {
    return;
  }
  if (parsed === null || typeof parsed !== "object" || parsed.version !== REPORT_CACHE_VERSION) return;
  const entries = parsed.entries;
  if (entries === null || typeof entries !== "object") return;
  for (const [file, entry] of Object.entries(entries)) {
    if (entry === null || typeof entry !== "object") continue;
    if (typeof entry.mtimeMs !== "number") continue;
    if (entry.report === undefined) continue;
    // A deleted log must not survive in the cache forever: the file is the only
    // thing that makes an entry meaningful, so entries are bounded by it.
    try {
      fs.accessSync(file);
    } catch {
      continue;
    }
    reportCache.set(file, { mtimeMs: entry.mtimeMs, report: entry.report });
  }
  // The digest lists ride along. They depend only on the log, so an entry whose
  // mtime still matches is still valid — and it saves the inflate that made a cold
  // open slow.
  // Coverage entries from an older candidate rule are stale even when the log
  // mtime still matches: recompute them instead of trusting the old digests.
  const coverage = parsed.coverageVersion === COVERAGE_CACHE_VERSION ? parsed.coverage : null;
  if (coverage !== null && typeof coverage === "object") {
    for (const [file, entry] of Object.entries(coverage)) {
      if (entry === null || typeof entry !== "object") continue;
      if (typeof entry.mtimeMs !== "number" || !Array.isArray(entry.digests)) continue;
      try { fs.accessSync(file); } catch { continue; }
      coverageCache.set(file, { mtimeMs: entry.mtimeMs, digests: entry.digests });
    }
  }
}

/**
 * Write the cache back, atomically and only when this process added something.
 *
 * Rewrite-through-rename: a half-written file would be discarded by the next
 * load anyway (it would fail to parse), but a truncated one would also throw away
 * every other entry, so the write is atomic rather than truncate-in-place.
 */
function saveReportCache() {
  if (!reportCacheDirty && !coverageCacheDirty) return;
  coverageCacheDirty = false;
  reportCacheDirty = false;
  const entries = {};
  for (const [file, entry] of reportCache) {
    if (typeof entry.mtimeMs !== "number") continue;
    // `analysedAt` is per-process: a persisted timestamp from an earlier run would
    // suppress the first refresh of a session that changed while dsh was down.
    entries[file] = { mtimeMs: entry.mtimeMs, report: entry.report };
  }
  // Coverage travels with it. Without this, every dsh restart re-inflates 279 logs
  // two at a time across ~140 polls — which is exactly the "cold start is slow"
  // complaint, and it was not the table scan.
  const coverage = {};
  for (const [file, entry] of coverageCache) {
    if (typeof entry.mtimeMs !== "number" || !Array.isArray(entry.digests)) continue;
    coverage[file] = { mtimeMs: entry.mtimeMs, digests: entry.digests };
  }
  const target = reportCacheFile();
  const tmp = target + ".tmp";
  try {
    fs.writeFileSync(tmp, JSON.stringify({ version: REPORT_CACHE_VERSION, coverageVersion: COVERAGE_CACHE_VERSION, entries, coverage }));
    fs.renameSync(tmp, target);
  } catch {
    // The cache is an optimisation; failing to persist it must not fail the panel.
  }
}

/**
 * Embedding coverage keyed by file plus mtime, like {@link reportCache}.
 *
 * Measured: one 50 000-event session costs ~600 ms because `collectVectorItems` walks
 * the whole log and renders each candidate's text. Doing that for 267 sessions on a
 * five-second poll is minutes of blocking work, so the app view computes a small
 * batch per request and reports how many it has finished. The number is either
 * measured or absent — never a guess.
 */
const coverageCache = new Map();

/** Set when the digest cache gained an entry, so a restart does not re-inflate 279 logs. */
let coverageCacheDirty = false;

/** How many sessions one /lcm-insight/app request may analyse. */
const COVERAGE_BUDGET_PER_REQUEST = 2;

/**
 * One session's report, reusing the cached fold while its log is unchanged.
 * @param file - absolute path.
 * @param mtimeMs - the stat that decides freshness.
 * @returns the report, or null when the log is unreadable.
 */
function cachedReport(file, mtimeMs, liveLog = null) {
  loadReportCache();
  // A session the host still holds is analysed from its in-memory log: the live
  // session's file is 22 MB and is rewritten on every turn, so its mtime changes
  // constantly and the disk path cost 1.4 s per poll. `log.length` is the same
  // freshness signal without the inflate, and it grows monotonically.
  const key = liveLog === null ? mtimeMs : "live:" + liveLog.length;
  const hit = reportCache.get(file);
  if (hit !== undefined && hit.mtimeMs === key) return hit.report;
  // A log the host does NOT hold is re-analysed at most this often. The panel
  // polls every 5 s and the live session's 22 MB file changes on every turn, so
  // without a floor one open cost 1.4 s per poll. Staleness of half a minute is
  // invisible in a table of checkpoint counts; re-inflating 22 MB five times a
  // minute is not.
  if (liveLog === null && hit !== undefined && Number.isFinite(hit.analysedAt)
      && Date.now() - hit.analysedAt < RECHECK_INTERVAL_MS) {
    return hit.report;
  }
  let report;
  if (liveLog !== null) {
    report = analyzeSession(liveLog.filter((record) => Number.isSafeInteger(record.seq)));
  } else {
    const records = readLog(file);
    report = records === null ? null : analyzeSession(records.filter((record) => Number.isSafeInteger(record.seq)));
  }
  reportCache.set(file, { mtimeMs: key, report, analysedAt: Date.now() });
  // A live entry is keyed by log length, not by an mtime, so it is meaningless to
  // a later process: it would never match and would only bloat the file.
  if (liveLog === null) reportCacheDirty = true;
  return report;
}

/**
 * The title the sidebar shows for a session.
 *
 * Read from the projection cache, not the session log: the log has no title, and
 * the cache is where the host's own `title` projection stores what the operator
 * sees. Reporting an id where a title exists is the difference between a table a
 * person can read and one they have to decode.
 *
 * The projection file is a map of projection keys to `{ ver, seq, val }`; only
 * `title.val` matters here, and a missing file or key is a normal state (a session
 * that was never titled), so this returns null rather than throwing.
 * @param dir - the projection cache root.
 * @param sessionId - the session whose title is wanted.
 * @returns the title, or null when the cache has none.
 */
/** Titles keyed by projection file plus mtime. */
const titleCache = new Map();

function sessionTitle(dir, sessionId) {
  // Cached by the projection file's mtime: measured at 99 ms for 293 files, this
  // is paid on every repaint and the files almost never change.
  const file = path.join(dir, sessionId + ".json");
  let stat;
  try {
    stat = fs.statSync(file);
  } catch {
    return null;
  }
  const cached = titleCache.get(file);
  if (cached !== undefined && cached.mtimeMs === stat.mtimeMs) return cached.title;
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
  // The file is large (hundreds of KB) and its shape is the host's, so this reads
  // the one field rather than parsing the whole document: a JSON.parse here would
  // cost more than every other read on this route combined.
  const match = /"title"\s*:\s*\{[^{}]*?"val"\s*:\s*"((?:[^"\\]|\\.)*)"/u.exec(text);
  const title = match === null ? null : (() => { try { return JSON.parse('"' + match[1] + '"'); } catch { return null; } })();
  titleCache.set(file, { mtimeMs: stat.mtimeMs, title });
  return title;
}

/**
 * Row count per session file in a JSONL sidecar directory.
 * @param dir - `.lcm-rollups` or `.lcm-assertions`.
 * @returns `Map<sessionId, rowCount>`.
 */
function sidecarCounts(dir) {
  const counts = new Map();
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return counts;
  }
  for (const name of names) {
    if (!name.endsWith(".jsonl")) continue;
    try {
      const rows = fs.readFileSync(path.join(dir, name), "utf8").split("\n").filter((line) => line.length > 0);
      counts.set(name.replace(/\.jsonl$/u, ""), rows.length);
    } catch {
      // An unreadable sidecar is simply absent from the map.
    }
  }
  return counts;
}

/**
 * Vector cache size per model-and-width directory.
 *
 * Each entry is one `.f32` file named by the hash of its text, so the file count IS
 * the number of cached embeddings and the dimensions are in the directory name.
 * @param dir - `.lcm-vectors`.
 * @returns `[{ family, entries, bytes }]`.
 */

/**
 * The compaction threshold the engine would apply to one routed request.
 *
 * Mirrors `resolveCompactSpec` instead of importing it: this module reports ON the
 * engine, and importing the engine into the read path would let swapping the engine
 * take the report down with it. The constants are the shipped defaults, so the
 * panel labels the result a share of the DEFAULT threshold rather than claiming to
 * know a tuned one.
 * @param contextWindow - the model's window.
 * @param reserved - the routed request's output budget.
 * @returns the threshold in tokens.
 */
function thresholdFor(contextWindow, reserved) {
  const messageBudget = contextWindow - (reserved ?? 0);
  return Math.floor(Math.min(contextWindow * resolveContextThresholdRatio(contextWindow), messageBudget - 65536));
}

/**
 * Live token pressure for a session the Host still holds.
 *
 * The meter needs a Session object, so an unloaded session reports null and the
 * panel labels pressure unavailable rather than guessing.
 * @param ctx - the plugin context.
 * @param sessionId - the session to measure.
 * @returns `{ tokens, threshold } | null`, as a promise.
 */
export async function livePressure(ctx, sessionId) {
  const meter = ctx.get("tokenMeter");
  const sessions = ctx.get("sessions");
  const llm = ctx.get("llm");
  if (meter === undefined || sessions === undefined) return null;
  const session = sessions.get(sessionId);
  if (session === undefined) return null;
  let header;
  let measured;
  try {
    header = session.requestHeader();
    measured = meter.measure(session);
    if (measured === undefined || measured.totalTokens === undefined) measured = meter.measure(session, header);
  } catch {
    return null;
  }

  // ── the composition tree ────────────────────────────────────────────────
  // The meter prices EVERY node on the surface, so the breakdown costs nothing
  // extra: classify each priced seq by the event it points at. That is what makes
  // an honest "context is made of this" view possible — it reports the same numbers
  // the engine itself compares against the threshold, rather than re-deriving them
  // from the log and disagreeing by a few percent.
  const composition = { system: 0, checkpoints: 0, raw: 0, nodes: { system: 0, checkpoints: 0, raw: 0 } };
  const bySeq = new Map(session.snapshotEvents?.().map((event) => [event.seq, event]) ?? []);
  for (const node of measured.nodes ?? []) {
    const event = bySeq.get(node.seq);
    const kind = event?.type === "compaction/summary"
      ? "checkpoints"
      : event?.type === "system/message" || event?.type === "developer/message"
        ? "system"
        : "raw";
    composition[kind] += node.tokens ?? 0;
    composition.nodes[kind] += 1;
  }

  const target = header?.config;
  const base = { tokens: measured.totalTokens, threshold: null, composition };
  if (target === undefined || llm === undefined) return base;
  try {
    const info = await llm.resolveModelInfo(target.provider, target.model);
    const window = info?.context?.contextWindow;
    if (window === undefined) return base;
    return { tokens: measured.totalTokens, threshold: thresholdFor(window, info.defaultMaxTokens), composition };
  } catch {
    return base;
  }
}

/**
 * Write one JSON body.
 * @param res - the response.
 * @param status - HTTP status.
 * @param body - serializable value.
 */
/**
 * Read and parse a JSON request body.
 *
 * Bounded on purpose: this endpoint writes configuration, and an unbounded body
 * is the one way a local caller could make the host allocate without limit.
 * @param req - the request.
 * @returns the parsed body.
 * @throws Error with a message the panel can show.
 */
function readJsonBody(req, limitBytes = 1 << 20) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > limitBytes) {
        reject(new Error("lcm live config: request body is too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("error", (error) => reject(error));
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8").trim();
      if (text === "") {
        reject(new Error("lcm live config: empty request body"));
        return;
      }
      try {
        resolve(JSON.parse(text));
      } catch {
        reject(new Error("lcm live config: request body must be JSON"));
      }
    });
  });
}

/**
 * Log a route failure with its stack.
 *
 * The panels show only `error.message`, and a TypeError message names neither the
 * file nor the line. The stack goes to a file AND to the host logger: the logger's
 * level for this route was silent, and a restart-and-guess cycle is worse.
 *
 * This never replaces the original failure — a throw from here would hide the
 * error it was called to report, which is exactly what happened when the calls
 * landed before this definition did: two ReferenceErrors turned every route 500
 * into a bare `400 Bad Request` with no body.
 * @param ctx - the plugin context, for its logger.
 * @param route - which route failed.
 * @param error - the thrown value.
 */
function reportRouteFailure(ctx, route, error, session) {
  const detail = error instanceof Error ? (error.stack ?? error.message) : String(error);
  try {
    fs.appendFileSync("/tmp/lcm-insight-route-errors.log", new Date().toISOString() + " [" + route + "] " + detail + "\n\n");
  } catch {
    // The file is a diagnostic; losing it must not lose the error.
  }
  // The same failure in the STRUCTURED store: the panel's log view is where an
  // operator looks after a restart, and the /tmp file above does not survive one.
  appendLog({
    // PLUGIN scope even when the failure names a session: a route failure is a
    // process-level event. The session it happened on rides along so the plugin feed
    // can show which conversation was being read when it broke.
    scope: "plugin",
    level: "error",
    event: "route/error",
    // The first line only: a stack in `message` is truncated by the store anyway,
    // and the useful part of a route failure is which route and why.
    message: detail.split("\n")[0],
    ...session?.id === undefined ? {} : { sessionId: session.id },
    ...session?.title === undefined ? {} : { sessionTitle: session.title },
    details: { route }
  });
  try {
    const logger = ctx === undefined || ctx === null ? undefined : ctx.logger;
    if (typeof logger?.warn === "function") logger.warn(`lcm-insight ${route} route failed: ${detail}`);
    else console.error(`lcm-insight ${route} route failed: ${detail}`);
  } catch {
    // Reporting must never replace the original failure.
  }
}

function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "content-length": Buffer.byteLength(payload)
  });
  res.end(payload);
}

/**
 * Refuse anything that is not loopback unless the operator opted in.
 *
 * These endpoints expose session history and file paths, so the default matches the
 * meme gallery's: the panel serves the machine it runs on.
 * @param req - the request.
 * @param res - the response.
 * @param allowLan - the operator's opt-in.
 * @returns true when the request was refused.
 */
function refused(req, res, allowLan) {
  if (allowLan) return false;
  const address = req.socket?.remoteAddress ?? "";
  const loopback = address === "127.0.0.1" || address === "::1" || address === "::ffff:127.0.0.1";
  if (loopback) return false;
  sendJson(res, 403, { error: "lcm insight is loopback-only; set allowLanAccess to serve it" });
  return true;
}

/**
 * Fold every session log the panel will ask about, in the background.
 *
 * The cold sweep is ~15 s on 279 logs / 325 MB, and paying it on the first panel
 * open means the operator waits for it while looking at a spinner. Called once at
 * row activation it happens while nobody is looking, and the persisted cache makes
 * the NEXT process skip it entirely — so this is the last cold sweep a machine
 * ever pays unless the corpus grows.
 *
 * One session per macrotask: measured, a tight loop froze the host for 6.1 s
 * because zstd inflate and JSON.parse are synchronous; yielding per session brings
 * the longest stall to 1.5 s, which is one big log's own cost.
 * @param ctx - the plugin context, for the live session list.
 * @param resolved - the tool row's resolved config.
 * @returns `{ analysed, skipped }` counts.
 */
export async function warmReports(ctx, resolved) {
  loadReportCache();
  const cwd = process.cwd();
  const home = dshHome();
  const titleDir = firstExisting([path.join(home, "storages", "session_projcache", "sessions")]);
  const vector = resolved.enabled === true ? resolveVectorConfig(resolved) : null;
  // A PROBE, not a frozen digest set: a snapshot taken at registration reported a
  // stale "already embedded" count for the rest of the process, and loading the
  // whole set per poll cost 358 ms at 41 000 rows.
  const vectorReady = vector !== null;
  // One probe for the whole sweep, closed at the end: opening a store per session
  // would pay the schema check 279 times.
  const digestState = vectorReady ? await embeddedStateFor(vector) : null;
  try {
  const liveSessions = new Map((ctx.get("sessions")?.list() ?? []).map((session) => [session.id, session]));
  const since = Date.now() - RECENT_WINDOW_MS;
  let analysed = 0;
  let skipped = 0;
  for (const entry of sessionFiles()) {
    if (entry.mtimeMs < since) {
      skipped += 1;
      continue;
    }
    const liveLog = liveSessions.get(entry.id)?.log ?? null;
    const before = reportCache.get(entry.file);
    cachedReport(entry.file, entry.mtimeMs, liveLog);
    if (reportCache.get(entry.file) !== before) analysed += 1;
    // Titles are read on every repaint; warming them costs 99 ms once.
    if (titleDir !== null) sessionTitle(titleDir, entry.id);
    if (vector !== null && digestState !== null && !coverageCache.has(entry.file)) {
      const records = liveLog ?? readLog(entry.file) ?? [];
      // The DIGESTS are stored, not a finished number: the count changes whenever a
      // vector is written and the digests only when the log is. This site kept the
      // old shape after the split, so the first poll found an entry with no
      // `digests` and threw "Cannot read properties of undefined (reading 'length')".
      coverageCache.set(entry.file, {
        mtimeMs: entry.mtimeMs,
        digests: coverageCandidates(records.filter((record) => Number.isSafeInteger(record.seq)), vector)
      });
      coverageCacheDirty = true;
    }
    await new Promise((resolve) => setImmediate(resolve));
  }
  saveReportCache();
  return { analysed, skipped };
  } finally {
    await digestState?.close?.();
  }
}

/**
 * Build the two read-only route descriptors.
 *
 * Pressure is probed only for sessions the Host still holds: each probe is a
 * model-info round trip, and doing that for every log on disk would turn a repaint
 * into hundreds of calls. Every other session still contributes its checkpoint
 * history, just without a pressure bar.
 * @param ctx - the plugin context, used for the live meter.
 * @param resolved - the tool row's resolved config, which carries `rollupDir`.
 * @returns the route descriptors, ready for `ctx.webServer.register`.
 */
export function insightRoutes(ctx, resolved) {
  const cwd = process.cwd();
  const home = dshHome();
  const rollupDir = firstExisting([resolved.rollupDir, path.join(cwd, ".lcm-rollups"), path.join(home, ".lcm-rollups")]);
  const assertionDir = firstExisting([path.join(cwd, ".lcm-assertions"), path.join(home, ".lcm-assertions")]);
const vectorReadyForStats = resolved.enabled === true;
  const allowLan = resolved.allowLanAccess === true;
  // The vector layer's own resolution, so coverage is measured against the exact
  // model and width the search route uses. Off means the panel reports the layer as
  // disabled instead of showing a coverage of zero.
  // `resolveVectorConfig` RENAMES the switch: the raw key is `vectorEnabled`, the
  // resolved field is `enabled`. Reading the wrong one made this line always false,
  // so the panel reported "the vector layer is off" while the layer was on and
  // filling its cache. Same trap the idle maintenance pass documents at its own
  // call site; the fix is to read the resolved name.
  const vector = resolved.enabled === true ? resolveVectorConfig(resolved) : null;
  // The FAMILY directory, not a frozen digest set. The set IS the definition of
  // "already embedded", so it changes on every search and every backfill that
  // writes a vector; a snapshot taken here made the panel under-report for the
  // rest of the process. It is rebuilt per request, gated on the directory mtime.
  const vectorReady = vector !== null;
  // Where the host keeps the titles the sidebar shows. Absent is normal: a profile
  // that has never rendered a session has no projection cache.
  const titleDir = firstExisting([path.join(home, "storages", "session_projcache", "sessions")]);

  return [
    {
      kind: "exact",
      path: ROUTE_APP,
      async handler(req, res) {
        // Everything, including the guards, is inside one catch. The host's dispatcher
        // turns an escaping rejection into a BARE 400 with no body and no usable
        // message, which is what the panel showed as "the insight endpoint did not
        // answer"; an error this route can describe is worth more than that.
        try {
          if (refused(req, res, allowLan)) return;
          if (req.method !== "GET") {
            sendJson(res, 405, { error: "GET only" });
            return;
          }
          if (appSnapshot.body !== null && Date.now() - appSnapshot.at < RECHECK_INTERVAL_MS) {
            sendJson(res, 200, appSnapshot.body);
            return;
          }
        let digestState = null;
        try {
          const rollups = sidecarCounts(rollupDir);
          const assertions = sidecarCounts(assertionDir);
          // Refreshed per request, but only rebuilt when the directory moved.
          // A probe, not a set: it answers about the ~94 texts a session actually has
          // instead of loading every id in the store (358 ms at 41 000 rows, and the
          // backfill moved that count every poll).
          digestState = vectorReady ? await embeddedStateFor(vector) : null;
          const digests = digestState?.probe ?? null;
          const since = Date.now() - RECENT_WINDOW_MS;
          // Live sessions by id: their in-memory log is what the report is built
          // from, which skips re-inflating a file the host is still writing.
          const liveSessions = new Map((ctx.get("sessions")?.list() ?? []).map((session) => [session.id, session]));
          const held = new Set(liveSessions.keys());
          const recent = sessionFiles().filter((entry) => entry.mtimeMs >= since);
          // Coverage is measured incrementally: each request analysises at most
          // COVERAGE_BUDGET_PER_REQUEST sessions it has not seen at this mtime, and the
          // response says how many of the total are done. A poll eventually covers
          // everything without ever blocking for minutes.
          let budget = COVERAGE_BUDGET_PER_REQUEST;
          let covered = 0;
          const sessions = [];
          let yielded = 0;
          for (const entry of recent) {
            // A cold sweep folds 325 MB of logs. Done in one synchronous pass it
            // freezes the WHOLE host for ~15 s — the panel is not merely slow, dsh
            // stops answering. Yielding every few sessions keeps the process live;
            // the cost is a few ms of scheduling across the sweep.
            yielded += 1;
            await new Promise((resolve) => setImmediate(resolve));
            const pressure = held.has(entry.id) ? await livePressure(ctx, entry.id) : null;
            let embedding = null;
            if (vector !== null && digests !== null) {
              // Keyed by log mtime AND digest generation: a vector written by a
              // search changes "already embedded" for every session at once, so a
              // cache keyed by the log alone kept reporting the old coverage.
              // The CANDIDATE DIGESTS are what the log decides and what costs 600 ms to
              // rebuild; the embedded count is derived from the probe, which is 0.9 ms
              // and always current. Caching the pair together meant a backfill (which
              // changes the count, not the log) threw the expensive half away.
              const hit = coverageCache.get(entry.file);
              if (hit !== undefined && hit.mtimeMs === entry.mtimeMs) {
                embedding = coverageFrom(hit.digests, digests);
                covered += 1;
              } else if (budget > 0) {
                budget -= 1;
                // A session the host still holds is measured from its in-memory log.
                // The live session's file is 23.7 MB and inflating it costs 1.96 s,
                // against 1.4 s to fold the events it already has — and the fold is
                // the same work, so the inflate is pure loss on every poll.
                const liveLog = liveSessions.get(entry.id)?.log ?? null;
                const records = liveLog ?? readLog(entry.file) ?? [];
                const candidates = coverageCandidates(records.filter((record) => Number.isSafeInteger(record.seq)), vector);
                embedding = coverageFrom(candidates, digests);
                coverageCache.set(entry.file, { mtimeMs: entry.mtimeMs, digests: candidates });
                coverageCacheDirty = true;
                covered += 1;
              } else if (hit !== undefined) {
                // The budget for this request is spent, but the previous number is
                // still the best one available. Dropping it made the TOTALS fall
                // whenever a batch of logs moved at once: measured here, six changed
                // sessions took candidates from 139 468 to 97 884 and back, purely
                // because the sum only covered the sessions measured in that pass.
                // A number one poll old is honest; a total that halves is not.
                embedding = coverageFrom(hit.digests, digests);
              }
            }
            sessions.push({
              id: entry.id,
              title: sessionTitle(titleDir, entry.id),
              report: cachedReport(entry.file, entry.mtimeMs, liveSessions.get(entry.id)?.log ?? null),
              tokens: pressure?.tokens ?? null,
              threshold: pressure?.threshold ?? null,
              embedding
            });
          }
          const body = analyzeApplication(sessions);
          body.vectors = vectorReadyForStats ? [await vectorCacheStats(resolveVectorConfig(resolved))] : [];
          body.embedding = {
            enabled: vector !== null,
            model: vector?.model ?? null,
            dim: vector?.dim ?? null,
            // How many of the recent sessions have a measured coverage, and how many
            // are still queued. A poll fills the queue a couple at a time.
            measured: covered,
            total: recent.length,
            candidates: sessions.reduce((total, session) => total + (session.embedding?.candidates ?? 0), 0),
            embedded: sessions.reduce((total, session) => total + (session.embedding?.embedded ?? 0), 0),
            pending: sessions.reduce((total, session) => total + (session.embedding?.pending ?? 0), 0)
          };
          body.sidecars = {
            rollupDir,
            assertionDir,
            rollupFiles: rollups.size,
            rollupRows: [...rollups.values()].reduce((total, n) => total + n, 0),
            assertionFiles: assertions.size,
            assertionRows: [...assertions.values()].reduce((total, n) => total + n, 0)
          };
          const byId = new Map(sessions.map((session) => [session.id, session.embedding]));
          body.perSession = body.perSession.map((row) => {
            const embedding = byId.get(row.id) ?? null;
            return {
              ...row,
              rollups: rollups.get(row.id) ?? 0,
              assertions: assertions.get(row.id) ?? 0,
              embedCandidates: embedding?.candidates ?? null,
              embedEmbedded: embedding?.embedded ?? null,
              embedCoverage: embedding?.coverage ?? null
            };
          });
          body.held = held.size;
          // Persist after the response is composed: the write is a few hundred
          // kilobytes and must never delay the first paint of the panel.
          saveReportCache();
          appSnapshot = { at: Date.now(), body };
          sendJson(res, 200, body);
        } catch (error) {
          // The stack, not just the message. "Cannot read properties of undefined
          // (reading 'length')" names no file and no line, so a 500 from this route
          // was undebuggable from the browser; the message stays in the response and
          // the stack goes to the log.
          reportRouteFailure(ctx, "app", error);
          sendJson(res, 500, { error: String(error instanceof Error ? error.message : error) });
        } finally {
          await digestState?.close?.();
        }
        } catch (error) {
          // Anything that escaped the inner catch: a throw from sendJson itself (a
          // value JSON cannot carry), or from a guard. Answering 500 here is what
          // keeps the host's dispatcher from converting it into an empty 400.
          reportRouteFailure(ctx, "app-outer", error);
          if (!res.headersSent) {
            try {
              sendJson(res, 500, { error: String(error instanceof Error ? error.message : error) });
            } catch {
              try { res.destroy(); } catch {}
            }
          }
        }
      }
    },
    {
      kind: "exact",
      path: ROUTE_SESSION,
      async handler(req, res) {
        if (refused(req, res, allowLan)) return;
        if (req.method !== "GET") {
          sendJson(res, 405, { error: "GET only" });
          return;
        }
        let id;
        try {
          id = new URL(req.url ?? "/", "http://localhost").searchParams.get("id") ?? "";
        } catch {
          sendJson(res, 400, { error: "unreadable query" });
          return;
        }
        if (!/^session-[\w-]+$/u.test(id)) {
          sendJson(res, 400, { error: "id must be a session id" });
          return;
        }
        const liveSession = ctx.get("sessions")?.get?.(id) ?? null;
        const snapshot = sessionSnapshots.get(id);
        if (snapshot !== undefined && Date.now() - snapshot.at < RECHECK_INTERVAL_MS) {
          snapshot.body.economics = feedbackSnapshot(liveSession);
          sendJson(res, 200, snapshot.body);
          return;
        }
        const entry = sessionFiles().find((candidate) => candidate.id === id);
        if (entry === undefined) {
          sendJson(res, 404, { error: "no log for " + id });
          return;
        }
        // Same live-log path as the app view: opening the live session's own row
        // must not re-inflate a 22 MB file the host already holds in memory.
        const report = cachedReport(entry.file, entry.mtimeMs, liveSession?.log ?? null);
        if (report === null) {
          // The session handler's own failure path: an unreadable log is not a 400, and
          // the plugin feed must name WHICH session could not be read.
          reportRouteFailure(ctx, "session", new Error("the log for " + id + " could not be read"), { id, title: sessionTitle(titleDir, id) });
          sendJson(res, 500, { error: "the log for " + id + " could not be read" });
          return;
        }
        const pressure = await livePressure(ctx, id);
        const rollups = sidecarCounts(rollupDir);
        const assertions = sidecarCounts(assertionDir);
        // The session view is ONE session, so it pays for exact coverage and caches it
        // by mtime; a repeat poll on an unchanged log costs a map lookup.
        let embedding = null;
        if (vector !== null && vectorReady) {
          const digestState = vectorReady ? await embeddedStateFor(vector) : null;
          try {
          const hit = coverageCache.get(entry.file);
          if (hit !== undefined && hit.mtimeMs === entry.mtimeMs) {
            embedding = coverageFrom(hit.digests, digestState.probe);
          } else {
            const records = readLog(entry.file) ?? [];
            const candidates = coverageCandidates(records.filter((record) => Number.isSafeInteger(record.seq)), vector);
            embedding = coverageFrom(candidates, digestState.probe);
            coverageCache.set(entry.file, { mtimeMs: entry.mtimeMs, digests: candidates });
            coverageCacheDirty = true;
          }
          } finally {
            await digestState?.close?.();
          }
        }
        const body = {
          id,
          title: sessionTitle(titleDir, id),
          updatedAt: entry.mtimeMs,
          report,
          economics: feedbackSnapshot(liveSession),
          tokens: pressure?.tokens ?? null,
          threshold: pressure?.threshold ?? null,
          composition: pressure?.composition ?? null,
          embedding,
          vectorEnabled: vector !== null,
          vectorModel: vector?.model ?? null,
          vectorDim: vector?.dim ?? null,
          rollups: rollups.get(id) ?? 0,
          assertions: assertions.get(id) ?? 0
        };
        if (sessionSnapshots.size >= SESSION_SNAPSHOT_MAX) {
          sessionSnapshots.delete(sessionSnapshots.keys().next().value);
        }
        sessionSnapshots.set(id, { at: Date.now(), body });
        sendJson(res, 200, body);
      }
    },
    // ── the structured log ────────────────────────────────────────────────
    // A VIEW over `<DSH_HOME>/lcm-logs`: the browser half cannot read host files, and
    // "the sweep stopped after one leaf" is answered by these entries rather than by a
    // debug tail an operator had to enable in advance. Read-only by construction — the
    // store is written by the engine, never by this route.
    //
    // The envelope is fixed: `{ scope, sessionId, entries, nextCursor }`. `sessionId` is
    // null for the plugin scope, `entries` is newest-first, and `nextCursor` is the id
    // to pass back as `before` when the page did not reach the end of the file.
    //
    // OPTIONAL `stale: true` on a page: the `before` cursor is older than what rotation
    // kept, so the answer is an EMPTY page with no cursor (the client should say "older
    // entries were rotated away"), never the newest page again — that is what made a
    // "load older" button loop.
    {
      kind: "exact",
      path: ROUTE_LOGS,
      async handler(req, res) {
        if (refused(req, res, allowLan)) return;
        if (req.method !== "GET") {
          sendJson(res, 405, { error: "GET only" });
          return;
        }
        let params;
        try {
          params = new URL(req.url ?? "/", "http://localhost").searchParams;
        } catch {
          sendJson(res, 400, { error: "unreadable query" });
          return;
        }
        const scope = params.get("scope") ?? "plugin";
        if (scope !== "plugin" && scope !== "session") {
          sendJson(res, 400, { error: "scope must be plugin or session" });
          return;
        }
        // The id is validated HERE as well as sanitized in the store: a route that
        // accepted a path-shaped id and quietly wrote it under a mangled name would
        // answer 200 for a log that can never exist.
        const id = params.get("id") ?? "";
        if (scope === "session" && !/^session-[\w-]+$/u.test(id)) {
          sendJson(res, 400, { error: "id must be a session id" });
          return;
        }
        const before = params.get("before") ?? "";
        if (before.length > 200) {
          sendJson(res, 400, { error: "before must be an entry id" });
          return;
        }
        const rawLimit = params.get("limit");
        try {
          const page = readLogs({
            scope,
            sessionId: scope === "session" ? id : undefined,
            // A missing, empty or non-numeric limit is not an error: the store applies
            // its default, and the route never turns a sloppy caller into a 400. `""` is
            // passed through as "unspecified" — `Number("")` is 0, which the store would
            // clamp to one entry and the panel would render as a broken page.
            limit: rawLimit === null || rawLimit.trim() === "" ? undefined : Number(rawLimit),
            before: before === "" ? undefined : before
          });
          sendJson(res, 200, page);
        } catch (error) {
          sendJson(res, 500, { error: error instanceof Error ? error.message : String(error) });
        }
      }
    },
    // ── live configuration ────────────────────────────────────────────────
    // The panel edits the same keys the patch file sets, without a restart. GET
    // returns the whitelist plus the rows' current effective values; POST applies
    // a patch through the owning rows' own resolvers, so a value this endpoint
    // accepts is a value the engine will actually use.
    {
      kind: "exact",
      path: ROUTE_CONFIG,
      async handler(req, res) {
        if (refused(req, res, allowLan)) return;
        if (req.method === "GET") {
          const registry = ctx.get?.("agentPresets", false);
          const roster = registry ? await registry.remoteExportList() : { presets: [] };
          sendJson(res, 200, {
            keys: describeKeys(), values: describeLive(),
            presets: roster.presets.map(({ id, name, description, broken, isDefault }) => ({ id, name, description, broken, isDefault })),
            presetsAvailable: registry !== undefined && registry !== null,
            presetSelectionApplies: "preset-reload"
          });
          return;
        }
        if (req.method !== "POST") {
          sendJson(res, 405, { error: "GET or POST only" });
          return;
        }
        let body;
        try {
          body = await readJsonBody(req);
        } catch (error) {
          sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
          return;
        }
        try {
          const result = applyLive(body);
          // A config write must show up on the next poll, not after the snapshot expires.
          appSnapshot = { at: 0, body: null };
          sessionSnapshots.clear();
          sendJson(res, 200, { ok: true, values: result.values });
        } catch (error) {
          // The row's own resolver message, verbatim: it names the key and the rule,
          // and paraphrasing it here is how a panel starts lying about why a value
          // was refused.
          sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
        }
      }
    }
  ];
}
