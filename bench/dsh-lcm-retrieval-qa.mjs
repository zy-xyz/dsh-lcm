#!/usr/bin/env node
// bench/dsh-lcm-retrieval-qa.mjs
// Closed-loop retrieval QA on LongMemEval_S using the production dsh-lcm search path.
//
// Pipeline per question:
//   question.question only -> src/search.js searchSessionHybrid () over the haystack events
//   -> production hit order -> bounded evidence context (CONTEXT_CHARS)
//   -> local Magpie group/free answer -> local Magpie group/free judge.
//
// Embedding + rerank: FNOS hindsight-rerank-shim (EmbeddingGemma-2 / Qwen3-Reranker-0.6B).
// Gold answer and answer_session_ids are used for scoring only; they never enter
// retrieval or the answer prompt.
//
// Run: node --max-old-space-size=4096 bench/dsh-lcm-retrieval-qa.mjs --limit 8 --out bench/results/dsh-lcm-retrieval-qa-smoke-20261225
import fs from "node:fs";
import crypto from "node:crypto";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { execSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { searchSessionHybrid } from "../src/search.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..");
const argv = process.argv.slice(2);
const opt = (k, d) => { const i = argv.indexOf("--" + k); return i >= 0 ? (argv[i + 1] ?? true) : d; };

const today = new Date().toISOString().slice(0, 10).replaceAll("-", "");
const DATASET = path.resolve(REPO, String(opt("dataset", path.join("..", "data", "longmemeval_s.json"))));
const OUT_BASE = path.resolve(REPO, String(opt("out", path.join("bench", "results", "dsh-lcm-retrieval-qa-" + today))));
const JSONL = OUT_BASE + ".jsonl";
const SUMMARY = OUT_BASE + ".json";
const REPORT = OUT_BASE + ".md";
const LIMIT = Math.max(1, Math.min(500, Number(opt("limit", 500))));
const OFFSET = Math.max(0, Number(opt("offset", 0)));
const CONCURRENCY = Math.max(1, Math.min(8, Number(opt("concurrency", 3))));
const RETRIES = Math.max(0, Number(opt("retries", 1)));
const TIMEOUT_MS = Number(opt("timeout-ms", 900000));

const RANK = String(opt("rank", "rerank"));
const MAX_HITS = Math.max(1, Number(opt("max-hits", 20)));
const MAX_RECALL_TOKENS = Math.max(1000, Number(opt("max-recall-tokens", 20000)));
const VECTOR_TOPK = Math.max(1, Number(opt("vector-topk", 20)));
const VECTOR_CANDIDATE_LIMIT = Math.max(1, Number(opt("vector-candidate-limit", 2000)));
const VECTOR_CANDIDATE_TOKENS = Math.max(1000, Number(opt("vector-candidate-tokens", 500000)));
const VECTOR_TIMEOUT_MS = Number(opt("vector-timeout-ms", 120000));
const VECTOR_RERANK_TIMEOUT_MS = Number(opt("vector-rerank-timeout-ms", 30000));
const CONTEXT_CHARS = Math.max(500, Number(opt("context-chars", 8000)));

const EMBED_URL = String(opt("embed-url", "http://172.17.0.1:18099/v1")).replace(/\/+$/, "");
const EMBED_MODEL = String(opt("embed-model", "text-embedding-embeddinggemma-2"));
const EMBED_DIM = Number(opt("embed-dim", 768));
const RERANK_URL = String(opt("rerank-url", "http://172.17.0.1:18099/v1/rerank")).replace(/\/+$/, "");
const RERANK_MODEL_LABEL = String(opt("rerank-model", "qwen3-reranker-0.6b"));
const CACHE_DIR = path.resolve(REPO, String(opt("cache-dir", path.join("bench", ".embed-cache-retrieval-qa"))));

const GATEWAY = String(opt("gateway", "http://localhost:3425/v1")).replace(/\/+$/, "");
const QA_MODEL = String(opt("qa-model", "group/free"));
const ANSWER_MAX_TOKENS = Number(opt("answer-max-tokens", 4096));
const JUDGE_MAX_TOKENS = Number(opt("judge-max-tokens", 4096));

const SEARCH_CONFIG = { maxSearchHits: MAX_HITS, maxRecallTokens: MAX_RECALL_TOKENS };
const VECTOR_CONFIG = {
  vectorEnabled: true,
  vectorBaseUrl: EMBED_URL,
  vectorModel: EMBED_MODEL,
  vectorDim: EMBED_DIM,
  vectorTopK: VECTOR_TOPK,
  vectorCandidateLimit: VECTOR_CANDIDATE_LIMIT,
  vectorCandidateTokens: VECTOR_CANDIDATE_TOKENS,
  vectorTimeoutMs: VECTOR_TIMEOUT_MS,
  vectorRerankBaseUrl: RERANK_URL,
  vectorRerankTimeoutMs: VECTOR_RERANK_TIMEOUT_MS,
  vectorCacheDir: CACHE_DIR
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const ANSWER_TEMPLATE = (context, question) =>
  "You are answering a question about a long conversation history with a user.\n\n" +
  "<context>\n" + context + "\n</context>\n\n" +
  "Question: " + question + "\n\n" +
  "Answer with a short phrase or sentence. Do not explain your reasoning. If the context does not contain the answer, say UNKNOWN.";

const JUDGE_TEMPLATE = (question, gold, answer) =>
  "You are grading one answer against a gold reference answer.\n\n" +
  "Question: " + question + "\n" +
  "Gold answer: " + gold + "\n" +
  "Model answer: " + answer + "\n\n" +
  "The model answer is CORRECT if it states the same fact as the gold answer, allowing paraphrase, extra words, or a more specific form. " +
  "It is WRONG if it states a different fact, contradicts the gold, says UNKNOWN, or is empty.\n\n" +
  "Output exactly one line, either CORRECT or WRONG. No other text.";

function readKey() {
  for (const name of ["MAGPIE_API_KEY", "OMNIROUTE_API_KEY", "OPENAI_API_KEY"]) {
    if (process.env[name]) return process.env[name];
  }
  const text = fs.readFileSync(path.join(os.homedir(), ".dsh", ".credentials.yaml"), "utf8");
  const match = /^\s*MAGPIE_API_KEY:\s*["']?(sk-[A-Za-z0-9_-]+)/m.exec(text);
  if (!match) throw new Error("MAGPIE_API_KEY absent from environment and ~/.dsh/.credentials.yaml");
  return match[1];
}

function postJson(urlString, payload, timeoutMs, extraHeaders) {
  const url = new URL(urlString);
  const body = JSON.stringify(payload);
  const lib = url.protocol === "https:" ? https : http;
  const started = Date.now();
  const headers = Object.assign({ "content-type": "application/json", "content-length": Buffer.byteLength(body) }, extraHeaders ?? {});
  return new Promise((resolve, reject) => {
    const req = lib.request({
      hostname: url.hostname,
      port: url.port || (url.protocol === "https:" ? 443 : 80),
      path: url.pathname + url.search,
      method: "POST",
      headers,
      timeout: timeoutMs
    }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        const elapsedMs = Date.now() - started;
        if (res.statusCode >= 400) {
          reject(Object.assign(new Error("HTTP " + res.statusCode + ": " + text.slice(0, 400)), { elapsedMs, status: res.statusCode }));
          return;
        }
        let parsed;
        try { parsed = JSON.parse(text); } catch (e) {
          reject(Object.assign(new Error("invalid JSON: " + text.slice(0, 200)), { elapsedMs, status: res.statusCode }));
          return;
        }
        if (parsed.error) {
          reject(Object.assign(new Error("API error: " + JSON.stringify(parsed.error).slice(0, 400)), { elapsedMs, status: res.statusCode }));
          return;
        }
        resolve({ data: parsed, elapsedMs });
      });
    });
    req.on("timeout", () => { req.destroy(new Error("timeout after " + timeoutMs + "ms")); });
    req.on("error", (e) => reject(Object.assign(e, { elapsedMs: Date.now() - started })));
    req.write(body);
    req.end();
  });
}

async function callWithRetry(label, fn) {
  const attempts = [];
  let lastError = null;
  for (let attempt = 1; attempt <= RETRIES + 1; attempt += 1) {
    const started = Date.now();
    try {
      const out = await fn();
      attempts.push({ stage: label, attempt, elapsed_ms: out?.elapsedMs ?? Date.now() - started, error: null });
      return { out, attempts, error: null };
    } catch (e) {
      lastError = String(e?.message ?? e);
      attempts.push({
        stage: label,
        attempt,
        elapsed_ms: e?.elapsedMs ?? Date.now() - started,
        status: e?.status ?? null,
        error: lastError.slice(0, 500)
      });
      if (attempt <= RETRIES) await sleep(1000 * attempt);
    }
  }
  return { out: null, attempts, error: lastError };
}

async function probeShim() {
  const out = {
    embed: { url: EMBED_URL + "/embeddings", request_model: EMBED_MODEL, requested_dim: EMBED_DIM, reported_model: null, dim: null, source: null, error: null },
    rerank: { url: RERANK_URL + "/", request_model: "omitted (shim default)", reported_model: null, source: null, error: null }
  };
  try {
    const res = await postJson(EMBED_URL + "/embeddings", { model: EMBED_MODEL, input: "shim probe" }, 60000);
    const row = res.data?.data?.[0];
    out.embed.reported_model = res.data?.model ?? null;
    out.embed.dim = Array.isArray(row?.embedding) ? row.embedding.length : null;
    out.embed.source = res.data?.meta?.source ?? null;
    if (out.embed.dim !== EMBED_DIM) out.embed.error = "dim mismatch: got " + out.embed.dim + " want " + EMBED_DIM;
  } catch (e) {
    out.embed.error = String(e?.message ?? e).slice(0, 300);
  }
  try {
    const res = await postJson(RERANK_URL + "/", { query: "shim probe", documents: ["alpha", "beta"] }, 60000);
    out.rerank.reported_model = res.data?.model ?? null;
    out.rerank.source = res.data?.meta?.source ?? null;
    if (!Array.isArray(res.data?.results)) out.rerank.error = "results missing";
  } catch (e) {
    out.rerank.error = String(e?.message ?? e).slice(0, 300);
  }
  return out;
}

// One event per haystack message, in haystack-session order then message order.
function buildSession(question) {
  const events = [];
  const meta = [];
  const textAt = [];
  const roleAt = [];
  const sessions = question.haystack_sessions ?? [];
  const sessionIds = question.haystack_session_ids ?? [];
  const dates = question.haystack_dates ?? [];
  for (let s = 0; s < sessions.length; s += 1) {
    const sessionId = String(sessionIds[s] ?? "session_" + s);
    const sessionDate = String(dates[s] ?? "");
    const messages = sessions[s] ?? [];
    for (let t = 0; t < messages.length; t += 1) {
      const message = messages[t] ?? {};
      const text = typeof message.content === "string" ? message.content : JSON.stringify(message.content ?? "");
      const seq = events.length;
      const role = message.role === "assistant" ? "assistant" : "user";
      events.push({ seq, type: role === "assistant" ? "assistant/message" : "user/message", data: null });
      meta.push({ sessionId, sessionDate, role, turnIndex: t });
      textAt.push(text);
      roleAt.push(role);
    }
  }
  const session = {
    events,
    eventAt: (seq) => events[seq],
    deriveEventMessage: (event) => {
      const text = textAt[event.seq];
      if (text === undefined || text.length === 0) return null;
      return { role: roleAt[event.seq], content: [{ type: "text", text }] };
    }
  };
  return { session, meta, textAt, sessionCount: sessions.length, eventCount: events.length };
}

const REGEX_SPECIAL = /[.*+?^$(){}[\]\/\\]/gu;
const escapeRegex = (s) => String(s ?? "").replace(REGEX_SPECIAL, (c) => "\\" + c);

// The question text is the only query. Raw when it compiles as a regex, otherwise escaped.
function queryFor(question) {
  const raw = String(question.question ?? "").trim();
  try { new RegExp(raw, "iu"); return { query: raw, kind: "raw" }; } catch { return { query: escapeRegex(raw), kind: "escaped" }; }
}

function ndcgAt(order, gold, k) {
  let dcg = 0;
  for (let i = 0; i < Math.min(order.length, k); i += 1) if (gold.has(order[i])) dcg += 1 / Math.log2(i + 2);
  let idcg = 0;
  for (let i = 0; i < Math.min(gold.size, k); i += 1) idcg += 1 / Math.log2(i + 2);
  return idcg === 0 ? 0 : dcg / idcg;
}

// Session-deduped ordering over the returned hits; first gold session rank + coverage.
function scoreRetrieval(result, meta, gold) {
  const order = [];
  const seen = new Set();
  let eventRank = null;
  for (let i = 0; i < result.hits.length; i += 1) {
    const hit = result.hits[i];
    const info = meta[hit.seq];
    if (info === undefined) continue;
    if (eventRank === null && gold.has(info.sessionId)) eventRank = i + 1;
    if (seen.has(info.sessionId)) continue;
    seen.add(info.sessionId);
    order.push(info.sessionId);
  }
  const firstIdx = order.findIndex((s) => gold.has(s));
  const covered = {};
  for (const k of [1, 5, 10, 20]) {
    let hit = 0;
    for (let i = 0; i < Math.min(order.length, k); i += 1) if (gold.has(order[i])) hit += 1;
    covered["at" + k] = gold.size === 0 ? 0 : hit / gold.size;
  }
  return {
    order,
    rank: firstIdx >= 0 ? firstIdx + 1 : null,
    eventRank,
    hits: result.hits.length,
    sessions: order.length,
    covered,
    ndcg: ndcgAt(order, gold, 10)
  };
}

// Evidence context: the production hit order, each hit expanded to its full event
// body (one haystack message), capped at CONTEXT_CHARS characters.
function buildContext(result, meta, textAt, cap) {
  let text = "";
  const sessionIds = [];
  let hitsUsed = 0;
  let truncated = false;
  for (let i = 0; i < result.hits.length; i += 1) {
    const hit = result.hits[i];
    const info = meta[hit.seq];
    const body = textAt[hit.seq];
    if (info === undefined || typeof body !== "string") continue;
    const sep = text.length > 0 ? "\n\n" : "";
    const remaining = cap - text.length - sep.length;
    if (remaining <= 40) { truncated = true; break; }
    const header = "[hit " + (i + 1) + " | seq " + hit.seq + " | session " + info.sessionId +
      (info.sessionDate ? " | " + info.sessionDate : "") + " | " + info.role + "]";
    let block = header + "\n" + body;
    if (block.length > remaining) { block = block.slice(0, remaining); truncated = true; }
    text += sep + block;
    hitsUsed += 1;
    if (!sessionIds.includes(info.sessionId)) sessionIds.push(info.sessionId);
  }
  return { context: text, chars: text.length, hitsUsed, sessions: sessionIds, truncated };
}

function judgeVerdict(text) {
  const up = String(text ?? "").trim().toUpperCase();
  if (up.startsWith("CORRECT")) return "CORRECT";
  if (up.startsWith("WRONG")) return "WRONG";
  return null;
}
function normalize(text) {
  return String(text ?? "").toLowerCase().replace(/[^a-z0-9\u3400-\u4dbf\u4e00-\u9fff]+/gu, " ").trim().replace(/\s+/gu, " ");
}

function mean(list) {
  return list.length === 0 ? 0 : list.reduce((a, b) => a + b, 0) / list.length;
}

async function processQuestion(q, runId, key, probe) {
  const rowStart = Date.now();
  const gold = new Set((q.answer_session_ids ?? []).map(String));
  const built = buildSession(q);
  const { query, kind: queryKind } = queryFor(q);
  const attempts = [];
  const errors = [];

  const row = {
    runId,
    timestamp: new Date().toISOString(),
    question_id: q.question_id,
    question_type: q.question_type,
    question: q.question,
    gold_answer: q.answer,
    answer_session_ids: q.answer_session_ids,
    status: "error",
    error: null,
    retrieval_arm: RANK,
    query,
    query_kind: queryKind,
    sessions: built.sessionCount,
    events: built.eventCount,
    source: {
      retrieval: "src/search.js searchSessionHybrid",
      arm: RANK,
      embed: EMBED_URL + "/embeddings | model=" + EMBED_MODEL + " | dim=" + EMBED_DIM,
      rerank: RERANK_URL + "/ | request_model=omitted | probe_model=" + (probe.rerank.reported_model ?? "?") + " | probe_source=" + (probe.rerank.source ?? "?"),
      qa: GATEWAY + "/chat/completions | model=" + QA_MODEL,
      judge: GATEWAY + "/chat/completions | model=" + QA_MODEL
    },
    attempts,
    errors
  };

  const retrieval = await (async () => {
    let lastError = null;
    let notice = null;
    for (let attempt = 1; attempt <= RETRIES + 1; attempt += 1) {
      const started = Date.now();
      try {
        const res = await searchSessionHybrid(built.session, query, { ...SEARCH_CONFIG, ...VECTOR_CONFIG, rank: RANK });
        const degraded = res.mode !== RANK;
        notice = res.notice ?? (degraded ? (/^\[([^\]]*(?:unavailable|fell back|vector backend)[^\]]*)\]/mi.exec(res.text)?.[1] ?? "mode=" + String(res.mode)) : null);
        attempts.push({ stage: "retrieval", attempt, elapsed_ms: Date.now() - started, mode: res.mode ?? null, hits: res.hits?.length ?? 0, error: degraded ? String(notice).slice(0, 500) : null });
        if (!degraded) return { result: res, notice: null, error: null };
        lastError = "degraded: " + String(notice);
        row.retrieval_notice = String(notice).slice(0, 500);
      } catch (e) {
        lastError = String(e?.message ?? e);
        attempts.push({ stage: "retrieval", attempt, elapsed_ms: Date.now() - started, error: lastError.slice(0, 500) });
      }
      if (attempt <= RETRIES) await sleep(1000 * attempt);
    }
    return { result: null, notice: row.retrieval_notice ?? null, error: lastError };
  })();

  row.retrieval_elapsed_ms = Date.now() - rowStart;
  if (retrieval.result === null) {
    row.status = "retrieval_error";
    row.error = retrieval.error;
    row.errors.push("retrieval: " + retrieval.error);
    row.elapsed_ms = Date.now() - rowStart;
    return row;
  }
  const res = retrieval.result;
  row.retrieval_mode = res.mode ?? null;
  row.retrieval_notice = retrieval.notice;
  row.retrieval = scoreRetrieval(res, built.meta, gold);
  row.retrieval_total_matches = res.totalMatches ?? null;
  row.retrieval_truncated = Boolean(res.truncated);

  const ctx = buildContext(res, built.meta, built.textAt, CONTEXT_CHARS);
  row.context = { chars: ctx.chars, hits_used: ctx.hitsUsed, sessions: ctx.sessions.length, truncated: ctx.truncated };

  const answerCall = await callWithRetry("answer", async () => {
    const out = await postJson(GATEWAY + "/chat/completions", {
      model: QA_MODEL,
      messages: [{ role: "user", content: ANSWER_TEMPLATE(ctx.context, String(q.question ?? "")) }],
      max_tokens: ANSWER_MAX_TOKENS,
      temperature: 0
    }, TIMEOUT_MS, { authorization: "Bearer " + key });
    const choice = out.data?.choices?.[0] ?? {};
    const msg = choice.message ?? {};
    const content = String(msg.content ?? "").trim();
    if (content.length === 0) {
      throw Object.assign(new Error("empty answer content (finish=" + String(choice.finish_reason ?? "?") + ", reasoning_chars=" + String(msg.reasoning_content ?? "").length + ")"), { elapsedMs: out.elapsedMs, status: 200 });
    }
    return { data: out.data, elapsedMs: out.elapsedMs, answer: content, finish: choice.finish_reason ?? null, usage: out.data?.usage ?? null };
  });
  attempts.push(...answerCall.attempts);
  if (!answerCall.out) {
    row.status = "answer_error";
    row.error = answerCall.error;
    row.errors.push("answer: " + answerCall.error);
    row.elapsed_ms = Date.now() - rowStart;
    return row;
  }
  const answer = answerCall.out.answer;
  row.answer = answer;
  row.answer_finish_reason = answerCall.out.finish;
  row.answer_usage = answerCall.out.usage;
  row.answer_elapsed_ms = answerCall.out.elapsedMs;
  row.exact = answer === String(q.answer ?? "");
  row.case_normalized = normalize(answer) === normalize(q.answer);
  row.gold_contained = normalize(q.answer).length > 0 && normalize(answer).includes(normalize(q.answer));

  const judgeCall = await callWithRetry("judge", async () => {
    const out = await postJson(GATEWAY + "/chat/completions", {
      model: QA_MODEL,
      messages: [{ role: "user", content: JUDGE_TEMPLATE(String(q.question ?? ""), String(q.answer ?? ""), answer) }],
      max_tokens: JUDGE_MAX_TOKENS,
      temperature: 0
    }, TIMEOUT_MS, { authorization: "Bearer " + key });
    const choice = out.data?.choices?.[0] ?? {};
    const msg = choice.message ?? {};
    const content = String(msg.content ?? "").trim();
    const reasoning = String(msg.reasoning_content ?? "").trim();
    const verdict = judgeVerdict(content) ?? judgeVerdict(reasoning);
    if (verdict === null) {
      throw Object.assign(new Error("judge returned no verdict (finish=" + String(choice.finish_reason ?? "?") + ", completion_tokens=" + String(out.data?.usage?.completion_tokens ?? "?") + ", content_chars=" + content.length + ")"), { elapsedMs: out.elapsedMs, status: 200 });
    }
    return { data: out.data, elapsedMs: out.elapsedMs, verdict, content, reasoning, finish: choice.finish_reason ?? null, via_reasoning: judgeVerdict(content) === null };
  });
  attempts.push(...judgeCall.attempts);
  if (!judgeCall.out) {
    row.status = "judge_error";
    row.error = judgeCall.error;
    row.errors.push("judge: " + judgeCall.error);
    row.elapsed_ms = Date.now() - rowStart;
    return row;
  }
  row.judge = {
    verdict: judgeCall.out.verdict,
    via_reasoning: judgeCall.out.via_reasoning,
    finish: judgeCall.out.finish,
    raw: judgeCall.out.content.slice(0, 400)
  };
  row.judge_elapsed_ms = judgeCall.out.elapsedMs;
  row.status = "ok";
  row.elapsed_ms = Date.now() - rowStart;
  return row;
}

function loadExisting() {
  if (!fs.existsSync(JSONL)) return { rows: [], latestByQid: new Map(), okQids: new Set(), lines: 0 };
  const text = fs.readFileSync(JSONL, "utf8");
  const lines = text.split("\n").filter((line) => line.trim().length > 0);
  const rows = [];
  const latestByQid = new Map();
  const okQids = new Set();
  for (const line of lines) {
    try {
      const row = JSON.parse(line);
      rows.push(row);
      latestByQid.set(row.question_id, row);
      if (row.status === "ok") okQids.add(row.question_id);
    } catch {
      // A torn final line from a killed process is ignored; the question is re-run.
    }
  }
  return { rows, latestByQid, okQids, lines: lines.length };
}

function aggregate(rows) {
  const okRows = rows.filter((r) => r.retrieval);
  const retrievalMetrics = (rs) => {
    const m = rs.length;
    const at = (k) => m === 0 ? 0 : rs.filter((r) => r.retrieval.rank !== null && r.retrieval.rank <= k).length / m;
    const cov = (k) => m === 0 ? 0 : rs.reduce((sum, r) => sum + (r.retrieval.covered?.["at" + k] ?? 0), 0) / m;
    const mrr = m === 0 ? 0 : rs.reduce((sum, r) => sum + (r.retrieval.rank === null ? 0 : 1 / r.retrieval.rank), 0) / m;
    const ndcg = m === 0 ? 0 : rs.reduce((sum, r) => sum + (r.retrieval.ndcg ?? 0), 0) / m;
    const zeroHit = rs.filter((r) => (r.retrieval.hits ?? 0) === 0).length;
    return {
      n: m,
      recallAt1: at(1), recallAt5: at(5), recallAt10: at(10), recallAt20: at(20),
      coveredAt5: cov(5), coveredAt10: cov(10),
      mrr, ndcgAt10: ndcg, zeroHitCount: zeroHit, zeroHitRate: m === 0 ? 0 : zeroHit / m
    };
  };
  const qaMetrics = (rs) => {
    const m = rs.length;
    const answered = rs.filter((r) => typeof r.answer === "string" && r.answer.length > 0);
    const rated = rs.filter((r) => r.judge?.verdict);
    const correct = rated.filter((r) => r.judge.verdict === "CORRECT");
    const wrong = rated.filter((r) => r.judge.verdict === "WRONG");
    return {
      n: m,
      answered: answered.length,
      answerError: m - answered.length,
      judgeRated: rated.length,
      judgeCorrect: correct.length,
      judgeWrong: wrong.length,
      judgeError: m - rated.length,
      judgeCorrectOfRated: rated.length === 0 ? 0 : correct.length / rated.length,
      judgeCorrectOfSelected: m === 0 ? 0 : correct.length / m,
      exact: rs.filter((r) => r.exact).length,
      caseNormalized: rs.filter((r) => r.case_normalized).length,
      goldContained: rs.filter((r) => r.gold_contained).length
    };
  };
  const c470 = rows.filter((r) => !String(r.question_id).endsWith("_abs"));
  const byType = {};
  for (const t of [...new Set(rows.map((r) => r.question_type))].sort()) {
    const rs = rows.filter((r) => r.question_type === t);
    byType[t] = { n: rs.length, qa: qaMetrics(rs), retrieval: retrievalMetrics(rs.filter((r) => r.retrieval)) };
  }
  return {
    c500: { retrieval: retrievalMetrics(okRows), qa: qaMetrics(rows) },
    c470: { retrieval: retrievalMetrics(c470.filter((r) => r.retrieval)), qa: qaMetrics(c470) },
    byType,
    retrievalRows: okRows.length,
    retrievalErrors: rows.length - okRows.length
  };
}

function fmt(n, d = 3) { return Number(n ?? 0).toFixed(d); }
function pct(n, d) { return (Number(n ?? 0) * 100).toFixed(1) + "%"; }

function writeReport({ rows, runId, startedAt, datasetSha256, probe, meta }) {
  const agg = aggregate(rows);
  const retrievalOk = rows.filter((r) => r.retrieval);
  const contextChars = retrievalOk.map((r) => r.context?.chars ?? 0);
  const retrievalMs = rows.map((r) => r.retrieval_elapsed_ms ?? 0);
  const answerMs = rows.map((r) => r.answer_elapsed_ms ?? 0).filter((x) => x > 0);
  const judgeMs = rows.map((r) => r.judge_elapsed_ms ?? 0).filter((x) => x > 0);
  const failures = rows.filter((r) => r.status !== "ok").map((r) => ({
    question_id: r.question_id,
    question_type: r.question_type,
    status: r.status,
    error: r.error
  }));
  const retriedRows = rows.filter((r) => (r.attempts ?? []).some((a) => a.attempt > 1));
  const retried = retriedRows.length;
  const rowRunIds = [...new Set(rows.map((r) => r.runId).filter(Boolean))];
  const summary = {
    runId,
    rowRunIds,
    startedAt,
    finishedAt: new Date().toISOString(),
    dataset: DATASET,
    datasetSha256,
    scope: { offset: OFFSET, limit: LIMIT, selected: rows.length },
    config: {
      retrieval: "src/search.js searchSessionHybrid",
      rank: RANK,
      maxHits: MAX_HITS,
      maxRecallTokens: MAX_RECALL_TOKENS,
      vectorTopK: VECTOR_TOPK,
      vectorCandidateLimit: VECTOR_CANDIDATE_LIMIT,
      vectorCandidateTokens: VECTOR_CANDIDATE_TOKENS,
      vectorTimeoutMs: VECTOR_TIMEOUT_MS,
      vectorRerankTimeoutMs: VECTOR_RERANK_TIMEOUT_MS,
      contextChars: CONTEXT_CHARS,
      retries: RETRIES,
      concurrency: CONCURRENCY,
      embedUrl: EMBED_URL,
      embedModel: EMBED_MODEL,
      embedDim: EMBED_DIM,
      rerankUrl: RERANK_URL,
      rerankModelLabel: RERANK_MODEL_LABEL,
      qaGateway: GATEWAY,
      qaModel: QA_MODEL,
      answerMaxTokens: ANSWER_MAX_TOKENS,
      judgeMaxTokens: JUDGE_MAX_TOKENS
    },
    probe,
    metrics: agg,
    failures,
    outputs: { jsonl: JSONL, json: SUMMARY, md: REPORT },
    meta
  };
  fs.writeFileSync(SUMMARY, JSON.stringify(summary, null, 2) + "\n");

  const L = [];
  L.push("# LongMemEval_S dsh-lcm retrieval QA");
  L.push("");
  L.push("- runId: " + runId + " (resumed runs share this file; row runIds: " + rowRunIds.join(", ") + ")");
  L.push("- dataset: " + DATASET + " . sha256 " + datasetSha256);
  L.push("- scope: offset " + OFFSET + ", limit " + LIMIT + " . rows selected " + rows.length);
  L.push("- retrieval path: src/search.js searchSessionHybrid (production), arm/rank " + RANK);
  L.push("- embedding: " + EMBED_URL + "/embeddings model " + EMBED_MODEL + " (" + (probe.embed.reported_model ?? "?") + ") dim " + EMBED_DIM + " . probe source: " + (probe.embed.source ?? "?"));
  L.push("- rerank: " + RERANK_URL + "/ production request omits model; shim default probed as " + (probe.rerank.reported_model ?? "?") + " . probe source: " + (probe.rerank.source ?? "?"));
  L.push("- candidate window: vectorTopK " + VECTOR_TOPK + ", vectorCandidateLimit " + VECTOR_CANDIDATE_LIMIT + ", vectorCandidateTokens " + VECTOR_CANDIDATE_TOKENS + ", maxSearchHits " + MAX_HITS + ", maxRecallTokens " + MAX_RECALL_TOKENS);
  L.push("- evidence context: production hit order, each hit expanded to its full event body, capped at " + CONTEXT_CHARS + " chars; mean " + fmt(mean(contextChars), 1) + " chars; mean hits used " + fmt(mean(retrievalOk.map((r) => r.context?.hits_used ?? 0)), 2) + ", mean sessions " + fmt(mean(retrievalOk.map((r) => r.context?.sessions ?? 0)), 2) + ", truncated " + retrievalOk.filter((r) => r.context?.truncated).length + "/" + retrievalOk.length);
  L.push("- _abs caliber: 30 _abs questions carry a gold answer that describes missing information; the judge prompt treats UNKNOWN as WRONG, so all 30 are WRONG (same convention as bench/naive-rag-rerank.mjs). C470 excludes them.");
  L.push("- answer + judge: " + GATEWAY + " model " + QA_MODEL + "; max_tokens " + ANSWER_MAX_TOKENS + " / " + JUDGE_MAX_TOKENS + "; retries=" + RETRIES);
  L.push("- isolation: only question.question enters retrieval; gold answer and answer_session_ids are used only for scoring/judging. This report does not include any raw full-haystack QA arm.");
  L.push("- retried rows: " + retried + " . retrieval errors: " + agg.retrievalErrors);
  L.push("");
  L.push("## Retrieval (session granularity, hits deduped by session)");
  L.push("");
  L.push("| caliber | n | Recall@1 | Recall@5 | Recall@10 | Recall@20 | MRR | NDCG@10 | zeroHit |");
  L.push("|---|---:|---:|---:|---:|---:|---:|---:|---:|");
  for (const [name, m] of [["C500", agg.c500.retrieval], ["C470", agg.c470.retrieval]]) {
    L.push("| " + name + " | " + m.n + " | " + fmt(m.recallAt1) + " | " + fmt(m.recallAt5) + " | " + fmt(m.recallAt10) + " | " + fmt(m.recallAt20) + " | " + fmt(m.mrr) + " | " + fmt(m.ndcgAt10) + " | " + fmt(m.zeroHitRate) + " |");
  }
  L.push("");
  L.push("## QA");
  L.push("");
  L.push("| caliber | n | answered | judge rated | judge CORRECT | CORRECT/rated | CORRECT/n | exact | normalized | gold-contained |");
  L.push("|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|");
  for (const [name, m] of [["C500", agg.c500.qa], ["C470", agg.c470.qa]]) {
    L.push("| " + name + " | " + m.n + " | " + m.answered + " | " + m.judgeRated + " | " + m.judgeCorrect + " | " + pct(m.judgeCorrectOfRated) + " | " + pct(m.judgeCorrectOfSelected) + " | " + m.exact + " | " + m.caseNormalized + " | " + m.goldContained + " |");
  }
  L.push("");
  L.push("- failures: retrieval " + rows.filter((r) => r.status === "retrieval_error").length + ", answer " + rows.filter((r) => r.status === "answer_error").length + ", judge " + rows.filter((r) => r.status === "judge_error").length + ", ok " + rows.filter((r) => r.status === "ok").length);
  L.push("- latency: retrieval mean " + fmt(mean(retrievalMs), 0) + " ms, answer mean " + fmt(mean(answerMs), 0) + " ms, judge mean " + fmt(mean(judgeMs), 0) + " ms");
  L.push("");
  L.push("## By question type");
  L.push("");
  L.push("| question_type | n | Recall@10 | judge CORRECT/rated | judge CORRECT/n |");
  L.push("|---|---:|---:|---:|---:|");
  for (const [t, v] of Object.entries(agg.byType)) {
    L.push("| " + t + " | " + v.n + " | " + fmt(v.retrieval.recallAt10) + " | " + pct(v.qa.judgeCorrectOfRated) + " | " + pct(v.qa.judgeCorrectOfSelected) + " |");
  }
  L.push("");
  if (failures.length > 0) {
    L.push("## Failures");
    L.push("");
    L.push("| question_id | type | status | error |");
    L.push("|---|---|---|---|");
    for (const f of failures.slice(0, 100)) L.push("| " + f.question_id + " | " + f.question_type + " | " + f.status + " | " + String(f.error ?? "").replace(/\|/g, "/").slice(0, 160) + " |");
    if (failures.length > 100) L.push("| ... | | | " + (failures.length - 100) + " more in JSON");
    L.push("");
  }
  if (retriedRows.length > 0) {
    L.push("## Retried rows (first attempt failed, later attempt succeeded)");
    L.push("");
    L.push("| question_id | stage | attempt 1 error | final status |");
    L.push("|---|---|---|---|");
    for (const r of retriedRows) {
      const failed = (r.attempts ?? []).filter((a) => a.error);
      for (const f of failed) L.push("| " + r.question_id + " | " + f.stage + " | " + String(f.error ?? "").replace(/\|/g, "/").slice(0, 140) + " | " + r.status + " |");
    }
    L.push("");
  }
  L.push("Outputs: " + JSONL + " (per-question rows), " + SUMMARY + " (summary), " + REPORT + " (this report).");
  fs.writeFileSync(REPORT, L.join("\n") + "\n");
  return summary;
}

async function main() {
  const datasetBytes = fs.readFileSync(DATASET);
  const datasetSha256 = crypto.createHash("sha256").update(datasetBytes).digest("hex");
  const all = JSON.parse(datasetBytes.toString("utf8"));
  const selected = Array.isArray(all) ? all.slice(OFFSET, OFFSET + LIMIT) : [];
  const key = readKey();
  const runId = crypto.randomUUID();
  const startedAt = new Date().toISOString();
  let gitRev = null;
  try { gitRev = execSync("git rev-parse --short HEAD", { cwd: REPO }).toString().trim(); } catch {}
  const probe = await probeShim();

  const existing = loadExisting();
  const todo = selected.filter((q) => !existing.okQids.has(q.question_id));
  process.stdout.write("run " + runId + " selected " + selected.length + " existingOK " + existing.okQids.size + " todo " + todo.length + "\n");
  process.stdout.write("probe " + JSON.stringify(probe) + "\n");

  let index = 0;
  async function worker() {
    while (true) {
      const i = index;
      index += 1;
      if (i >= todo.length) return;
      const q = todo[i];
      const row = await processQuestion(q, runId, key, probe);
      fs.appendFileSync(JSONL, JSON.stringify(row) + "\n");
      process.stdout.write("[" + (i + 1) + "/" + todo.length + "] " + row.question_id + " " + row.status + " hits=" + (row.retrieval?.hits ?? "-") + " ctx=" + (row.context?.chars ?? "-") + " judge=" + (row.judge?.verdict ?? "-") + " " + row.elapsed_ms + "ms\n");
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, Math.max(1, todo.length)) }, () => worker()));

  const after = loadExisting();
  const rows = selected.map((q) => after.latestByQid.get(q.question_id)).filter(Boolean);
  const missing = selected.filter((q) => !after.latestByQid.has(q.question_id)).map((q) => q.question_id);
  const summary = writeReport({
    rows,
    runId,
    startedAt,
    datasetSha256,
    probe,
    meta: { gitRev, jsonlLines: after.lines, missing }
  });
  process.stdout.write("report: " + REPORT + "\n" + JSON.stringify({
    selected: rows.length,
    status: rows.reduce((acc, r) => { acc[r.status] = (acc[r.status] ?? 0) + 1; return acc; }, {}),
    c500: summary.metrics.c500,
    c470: summary.metrics.c470,
    missing
  }) + "\n");
}

main().catch((e) => {
  process.stderr.write(String(e?.stack ?? e) + "\n");
  process.exitCode = 1;
});
