// Ingress preview policy follows DSH Live Compact 1.3.0 (Apache-2.0, see NOTICE).
// The write protocol matches @deepseek-ai/dsh-compaction-tool-result-pruner.
import { freezeMessage } from "@deepseek-ai/dsh-llm";
import { SCENARIO_RATES, shouldOffloadMeasuredIngress } from "./penro-cost.js";

const READ_HARD_CAP = 12000;
const HEAD_CHARS = 1000;
const TAIL_CHARS = 500;
const SKIP_TOOLS = new Set([
  "read", "read_file", "view", "fs_read", "str_replace_editor",
  "recall", "search", "lcm_expand", "lcm_search", "lcm_timeline", "lcm_compact",
  "live_compact_context", "edit", "write", "todo_write",
  "subagent_run", "job_kill", "job_list",
]);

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

function toolNameOf(session, event) {
  const refs = event.sourceEventSeqs;
  if (!Array.isArray(refs) || refs.length === 0) return undefined;
  const call = session.eventAt(refs[0]);
  if (call?.type !== "tool/call") return undefined;
  return typeof call.data?.name === "string" ? call.data.name : undefined;
}

function previewText(seq, name, totalTokens, text) {
  const label = name === undefined ? "tool result" : `${name} tool result`;
  const header = `[LCM ingress preview: ${label} at seq ${seq}, ${text.length} chars, ~${totalTokens} tokens. The original stays in the append-only log; call lcm_expand with {"type":"result","id":"${seq}"} to restore it.]`;
  const body = text.length <= HEAD_CHARS + TAIL_CHARS
    ? text
    : `${text.slice(0, HEAD_CHARS)}\n[... ${text.length - HEAD_CHARS - TAIL_CHARS} chars omitted ...]\n${text.slice(-TAIL_CHARS)}`;
  return `${header}\n${body}`;
}

/**
 * Offload large plain-text successful tool results returned by the latest step
 * before the next model request. Synchronous; returns the number of previews written.
 */
export function ingress(session, meter, feedback) {
  const nodes = session.surface?.nodes;
  if (!Array.isArray(nodes) || nodes.length === 0) return 0;
  let start = nodes.length;
  while (start > 0) {
    const event = session.eventAt(nodes[start - 1]);
    if (event?.type !== "tool/result") break;
    start--;
  }
  if (start === nodes.length) return 0;

  const candidates = [];
  for (const seq of nodes.slice(start)) {
    const event = session.eventAt(seq);
    if (event?.type !== "tool/result" || isReplacement(event)) continue;
    const original = session.deriveEventMessage(event);
    if (original?.role !== "tool" || original.isError === true) continue;
    const text = plainText(original.content);
    if (text === null || text.length === 0) continue;
    const name = toolNameOf(session, event);
    if (name !== undefined && SKIP_TOOLS.has(name)) continue;
    candidates.push({ seq, original, text, name });
  }
  if (candidates.length === 0) return 0;

  const latestTokens = meter.measure(session).totalTokens;
  let written = 0;
  for (const { seq, original, text, name } of candidates) {
    const totalTokens = meter.estimateMessage(original);
    const preview = previewText(seq, name, totalTokens, text);
    const previewMessage = freezeMessage({ ...original, content: [{ type: "text", text: preview }] });
    const previewTokens = meter.estimateMessage(previewMessage);
    if (previewTokens >= totalTokens) continue;
    const { tau_steps, offload_q } = feedback.snapshot();
    if (!shouldOffloadMeasuredIngress(SCENARIO_RATES, 1, latestTokens, tau_steps, totalTokens, previewTokens, offload_q, READ_HARD_CAP)) continue;
    if (applyPreview(session, meter, feedback, seq, preview, "ingress")) written++;
  }
  return written;
}

/**
 * Single write path for an offloaded tool result: one batch appends the
 * shadow-price prune and its tool/result replacement, then records feedback.
 */
export function applyPreview(session, meter, feedback, seq, text, kind) {
  const nodes = session.surface?.nodes;
  const event = session.eventAt(seq);
  if (event?.type !== "tool/result" || isReplacement(event)) return false;
  if (!Array.isArray(nodes) || !nodes.includes(seq)) return false;
  const original = session.deriveEventMessage(event);
  if (original?.role !== "tool") return false;
  const message = freezeMessage({ ...original, content: [{ type: "text", text }] });
  const appended = session.append([
    ["compaction/prune", {
      shadowedRange: { start: seq, end: seq },
      shadowedSeqs: [seq],
      shadowedTokenCount: meter.estimateMessage(original),
    }],
    ["tool/result", { ...event.data, message }, {
      surfaceOp: { op: "replace", startSeq: seq, endSeq: seq },
      sourceEventSeqs: [seq],
    }],
  ]);
  if (!Array.isArray(appended) || appended.length < 2) {
    throw new Error("lcm ingress: session.append did not commit the prune and replacement events");
  }
  feedback.offload(seq, kind);
  return true;
}
