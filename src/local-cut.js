// Local deterministic cut policy follows DSH Live Compact 1.3.0 (Apache-2.0, see NOTICE).
// Penro Loop v1.2.0, Xiangjin Xie; see LICENSE-PENRO.
import { computeReworkCost, SCENARIO_RATES } from "./penro-cost.js";

const PROTECT_STEPS = 2;
const KEY_CHARS = 1200;
const LINE_CHARS = 240;
const MAX_KEY_LINES = 8;
const LOCAL_CUT_PREFIX = "[LCM local cut:";
const PRUNE_MARKER = "[... tool result middle pruned ...]";
const ERROR_LINE = /(?:^|\s)(?:FAIL(?:ED)?\b|Error:|Exception:|Traceback\b|panic:|AssertionError|(?:Type|Value)Error\b)/i;
const PATH_LINE = /(?:^|\s)(?:[~./\w-]+\.(?:py|js|ts|tsx|go|rs|java|c|h|cc|cpp|md|json|yml|yaml))(?::\d+)?(?:\s|$)/;

function isReplacement(event) {
  return typeof event?.surfaceOp === "object" && event.surfaceOp !== null && event.surfaceOp.op === "replace";
}

function plainText(content) {
  if (!Array.isArray(content) || content.length === 0) return null;
  const parts = [];
  for (const block of content) {
    if (block?.type !== "text" || typeof block.text !== "string") return null;
    parts.push(block.text);
  }
  return parts.join("\n");
}

function shorten(line) {
  return line.length > LINE_CHARS ? line.slice(0, LINE_CHARS) + " …" : line;
}

function keyLines(text) {
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter((line) => line.length > 0);
  if (lines.length === 0) return [];
  const picked = [];
  const add = (line) => {
    const short = shorten(line);
    if (!picked.includes(short)) picked.push(short);
  };
  add(lines[0]);
  let important = 0;
  for (const line of lines) {
    if (important >= 4) break;
    if (!ERROR_LINE.test(line) && !PATH_LINE.test(line)) continue;
    const before = picked.length;
    add(line);
    if (picked.length > before) important++;
  }
  for (const line of lines.slice(-2)) add(line);
  const out = [];
  let used = 0;
  for (const line of picked) {
    if (out.length >= MAX_KEY_LINES) break;
    const item = "- " + line;
    if (out.length > 0 && used + item.length > KEY_CHARS) break;
    out.push(item);
    used += item.length + 1;
  }
  return out;
}


function latestStep(session, nodes) {
  let turn;
  let step;
  for (const seq of nodes) {
    const data = session.eventAt(seq)?.data;
    if (!Number.isInteger(data?.turn) || !Number.isInteger(data?.step)) continue;
    if (turn === undefined || data.turn > turn || (data.turn === turn && data.step > step)) {
      turn = data.turn;
      step = data.step;
    }
  }
  return { turn, step };
}

function isRecent(event, latest) {
  const data = event?.data;
  if (!Number.isInteger(latest.turn) || !Number.isInteger(latest.step)) return false;
  if (data?.turn !== latest.turn || !Number.isInteger(data?.step)) return false;
  return latest.step - data.step < PROTECT_STEPS;
}

/**
 * Pick one old plain-text tool result that can be replaced by a short key-point
 * extract with positive expected value. Pure decision: reads only, never appends
 * events or records feedback.
 */
export function localCut(session, meter, feedback) {
  const nodes = session?.surface?.nodes;
  if (!Array.isArray(nodes) || nodes.length < 2) return null;
  const latest = latestStep(session, nodes);
  const { tau_steps: tau, offload_q: q } = feedback.snapshot();

  const measurement = meter.measure(session);
  const latestTokens = measurement.totalTokens;
  const priced = new Map();
  for (const node of measurement.nodes) priced.set(node.seq, node.tokens);
  const kRewrite = Math.max(0, SCENARIO_RATES[0] / Math.max(1e-9, SCENARIO_RATES[1]) - 1);

  let best = null;
  for (let index = 0; index < nodes.length - 1; index++) {
    const seq = nodes[index];
    const event = session.eventAt(seq);
    if (event?.type !== "tool/result" || isReplacement(event)) continue;
    if (isRecent(event, latest)) continue;
    const original = session.deriveEventMessage(event);
    if (original?.role !== "tool" || original.isError === true || event.data?.isError === true || event.data?.error != null) continue;
    const text = plainText(original.content);
    if (text === null || text.trim().length === 0) continue;
    if (text.includes(PRUNE_MARKER) || text.includes(LOCAL_CUT_PREFIX)) continue;

    const callSeq = event.sourceEventSeqs?.[0];
    const call = session.eventAt(callSeq);
    if (call?.type !== "tool/call" || call.seq >= seq) continue;

    const itemTokens = priced.get(seq);
    if (!Number.isInteger(itemTokens) || itemTokens <= 0) continue;
    const points = keyLines(text);
    if (points.length === 0) continue;

    const name = typeof call.data?.name === "string" ? call.data.name : undefined;
    const label = name === undefined ? "tool result" : name + " tool result";
    const header = "[LCM local cut: " + label + " at seq " + seq + ", " + text.length + " chars, ~" + itemTokens
      + " tokens, trimmed locally. The original stays in the append-only log; call lcm_expand with {\"type\":\"result\",\"id\":\""
      + seq + "\"} to restore it.]";
    const replacement = [header, "Key points:", ...points].join("\n");
    if (replacement.length >= text.length) continue;
    const replacementTokens = meter.estimateMessage({ ...original, content: [{ type: "text", text: replacement }] });
    const removedTokens = itemTokens - replacementTokens;
    if (removedTokens <= 0) continue;

    let suffixTokens = 0;
    for (let i = index + 1; i < nodes.length; i++) {
      const tokens = priced.get(nodes[i]);
      if (Number.isInteger(tokens) && tokens > 0) suffixTokens += tokens;
    }
    const futureSavings = tau * removedTokens;
    const suffixRebuild = kRewrite * suffixTokens;
    const expectedReread = q * computeReworkCost(SCENARIO_RATES, 1, latestTokens, itemTokens);
    const net = futureSavings - suffixRebuild - expectedReread;
    if (net > 0 && (best === null || net > best.net)) {
      best = { seq, text: replacement, net };
    }
  }
  return best === null ? null : { seq: best.seq, text: best.text };
}
