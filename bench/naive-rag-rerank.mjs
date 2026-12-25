#!/usr/bin/env node
// bench/naive-rag-rerank.mjs
// Minimal reproducible Naive RAG + Rerank benchmark on LongMemEval_S (500 questions, full haystack).
// Fixed pipeline: session-preserving char chunks -> embedding top-K -> rerank top-N -> context cap -> QA -> LLM judge.
// Embedding + rerank: FNOS hindsight-rerank-shim. QA + judge: local Magpie group/free.
// No gold answer or answer_session_ids ever enter retrieval or the answerer prompt.
// Run with: node --max-old-space-size=4096 bench/naive-rag-rerank.mjs --limit 8
import fs from "node:fs";
import crypto from "node:crypto";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..");
const argv = process.argv.slice(2);
const opt = (k, d) => { const i = argv.indexOf("--" + k); return i >= 0 ? (argv[i + 1] ?? true) : d; };

const DATASET = path.resolve(REPO, String(opt("dataset", path.join("..", "data", "longmemeval_s.json"))));
const OUT_BASE = path.resolve(REPO, String(opt("out", path.join("bench", "results", "naive-rag-rerank-20261225"))));
const JSONL = OUT_BASE + ".jsonl";
const REPORT = OUT_BASE + ".md";
const LIMIT = Math.max(1, Math.min(500, Number(opt("limit", 500))));
const OFFSET = Math.max(0, Number(opt("offset", 0)));
const CONCURRENCY = Math.max(1, Math.min(8, Number(opt("concurrency", 3))));
const RETRIES = Math.max(0, Number(opt("retries", 1)));
const TIMEOUT_MS = Number(opt("timeout-ms", 900000));

const CHUNK_CHARS = Math.max(200, Number(opt("chunk-chars", 1600)));
const OVERLAP_CHARS = Math.max(0, Math.min(CHUNK_CHARS - 1, Number(opt("overlap-chars", 200))));
const TOP_K = Math.max(1, Number(opt("top-k", 20)));
const TOP_N = Math.max(1, Math.min(TOP_K, Number(opt("top-n", 5))));
const CONTEXT_CHARS = Math.max(500, Number(opt("context-chars", 8000)));
const EMBED_URL = String(opt("embed-url", "http://172.17.0.1:18099/v1/embeddings"));
const EMBED_MODEL = String(opt("embed-model", "text-embedding-embeddinggemma-2"));
const EMBED_DIM = Number(opt("embed-dim", 768));
const EMBED_BATCH = Math.max(1, Math.min(128, Number(opt("embed-batch", 64))));
const RERANK_URL = String(opt("rerank-url", "http://172.17.0.1:18099/v1/rerank"));
const RERANK_MODEL = String(opt("rerank-model", "@cf/baai/bge-reranker-base"));
const GATEWAY = String(opt("gateway", "http://localhost:3425/v1")).replace(/\/$/, "");
const QA_MODEL = String(opt("qa-model", "group/free"));
const ANSWER_MAX_TOKENS = Number(opt("answer-max-tokens", 2048));
const JUDGE_MAX_TOKENS = Number(opt("judge-max-tokens", 4096));

const ANSWER_TEMPLATE = (payload, question) =>
  "You are answering a question about a long conversation history with a user.\n\n" +
  "<context>\n" + payload + "\n</context>\n\n" +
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
    const req = lib.request({ hostname: url.hostname, port: url.port || (url.protocol === "https:" ? 443 : 80), path: url.pathname + url.search, method: "POST", headers, timeout: timeoutMs }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        const elapsedMs = Date.now() - started;
        if (res.statusCode >= 400) { reject(Object.assign(new Error("HTTP " + res.statusCode + ": " + text.slice(0, 400)), { elapsedMs, status: res.statusCode })); return; }
        let parsed;
        try { parsed = JSON.parse(text); } catch (e) { reject(Object.assign(new Error("invalid JSON: " + text.slice(0, 400)), { elapsedMs, status: res.statusCode })); return; }
        if (parsed.error) { reject(Object.assign(new Error("API error: " + JSON.stringify(parsed.error).slice(0, 400)), { elapsedMs, status: res.statusCode })); return; }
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
  for (let attempt = 1; attempt <= RETRIES + 1; attempt += 1) {
    const started = Date.now();
    try {
      const out = await fn();
      attempts.push({ label, attempt, elapsedMs: out.elapsedMs ?? Date.now() - started, error: null });
      return { out, attempts, error: null };
    } catch (e) {
      attempts.push({ label, attempt, elapsedMs: e.elapsedMs ?? Date.now() - started, status: e.status ?? null, error: String(e.message ?? e).slice(0, 500) });
      if (attempt <= RETRIES) await new Promise((r) => setTimeout(r, 1000 * attempt));
    }
  }
  return { out: null, attempts, error: attempts[attempts.length - 1].error };
}

async function embedTexts(texts) {
  const vectors = [];
  const attempts = [];
  for (let i = 0; i < texts.length; i += EMBED_BATCH) {
    const batch = texts.slice(i, i + EMBED_BATCH);
    const call = await callWithRetry("embed", () => postJson(EMBED_URL, { model: EMBED_MODEL, input: batch }, TIMEOUT_MS));
    attempts.push(...call.attempts);
    if (!call.out) return { vectors: null, attempts, error: call.error };
    const rows = call.out.data.data;
    if (!Array.isArray(rows) || rows.length !== batch.length) return { vectors: null, attempts, error: "embedding count mismatch: got " + (rows?.length ?? "none") + " want " + batch.length };
    for (const row of rows) {
      const vec = row.embedding;
      if (!Array.isArray(vec) || vec.length !== EMBED_DIM) return { vectors: null, attempts, error: "embedding dim mismatch: got " + (vec?.length ?? "none") + " want " + EMBED_DIM };
      vectors.push(vec);
    }
  }
  return { vectors, attempts, error: null };
}

function cosine(a, b) {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i += 1) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom > 0 ? dot / denom : 0;
}

function chunkSession(sessionId, date, messages) {
  const header = "[session " + sessionId + (date ? " | " + date : "") + "]";
  const bodyLines = [];
  for (const m of messages ?? []) bodyLines.push(String(m.role ?? "user") + ": " + String(m.content ?? ""));
  const body = bodyLines.join("\n");
  if (body.length === 0) return [];
  const out = [];
  let start = 0;
  while (start < body.length) {
    const end = Math.min(body.length, start + CHUNK_CHARS);
    // toWellFormed: dataset has lone surrogates (broken emoji) that make the embedding body invalid JSON.
    out.push({ sessionId, chunkIndex: out.length, start, end, text: (header + "\n" + body.slice(start, end)).toWellFormed() });
    if (end >= body.length) break;
    const next = end - OVERLAP_CHARS;
    start = next > start ? next : end;
  }
  return out;
}

function buildChunks(q) {
  const sessions = q.haystack_sessions ?? [];
  const ids = q.haystack_session_ids ?? [];
  const dates = q.haystack_dates ?? [];
  const chunks = [];
  for (let s = 0; s < sessions.length; s += 1) {
    const sid = String(ids[s] ?? "session_" + s);
    const cs = chunkSession(sid, String(dates[s] ?? ""), sessions[s] ?? []);
    for (const c of cs) { c.sessionIndex = s; c.index = chunks.length; chunks.push(c); }
  }
  return chunks;
}

function goldRank(list, gold) {
  for (let i = 0; i < list.length; i += 1) if (gold.has(list[i].sessionId)) return i + 1;
  return null;
}
function recallAt(list, gold, k) {
  if (gold.size === 0) return 0;
  const hit = new Set();
  for (let i = 0; i < Math.min(list.length, k); i += 1) if (gold.has(list[i].sessionId)) hit.add(list[i].sessionId);
  return hit.size / gold.size;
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

function buildContext(rerankTop) {
  const parts = [];
  const sessionIds = [];
  let used = 0;
  for (const c of rerankTop) {
    const remaining = CONTEXT_CHARS - used;
    if (remaining <= 0) break;
    let text = c.text;
    if (text.length > remaining) text = text.slice(0, remaining);
    if (text.length < 100 && parts.length > 0) break;
    parts.push(text);
    used += text.length;
    sessionIds.push(c.sessionId);
    if (used >= CONTEXT_CHARS) break;
  }
  return { context: parts.join("\n\n"), chars: used, sessionIds, chunks: parts.length };
}

const CONFIG = {
  chunkChars: CHUNK_CHARS, overlapChars: OVERLAP_CHARS, topK: TOP_K, topN: TOP_N, contextChars: CONTEXT_CHARS,
  embedUrl: EMBED_URL, embedModel: EMBED_MODEL, embedDim: EMBED_DIM, embedBatch: EMBED_BATCH,
  rerankUrl: RERANK_URL, rerankModel: RERANK_MODEL,
  gateway: GATEWAY, qaModel: QA_MODEL, answerMaxTokens: ANSWER_MAX_TOKENS, judgeMaxTokens: JUDGE_MAX_TOKENS,
  retries: RETRIES, concurrency: CONCURRENCY, limit: LIMIT, offset: OFFSET
};

async function processQuestion(q, runId, key) {
  const rowStart = Date.now();
  const chunks = buildChunks(q);
  const attempts = [];
  const errors = [];
  const sessions = q.haystack_sessions ?? [];
  let messages = 0;
  let haystackChars = 0;
  for (const sess of sessions) for (const m of sess ?? []) { messages += 1; haystackChars += String(m.content ?? "").length; }
  const row = {
    runId, timestamp: new Date().toISOString(), question_id: q.question_id, question_type: q.question_type, question: q.question,
    gold_answer: q.answer, answer_session_ids: q.answer_session_ids,
    sessions: sessions.length, messages, haystack_chars: haystackChars, chunks: chunks.length,
    embed_source: EMBED_URL + " | model=" + EMBED_MODEL + " | dim=" + EMBED_DIM,
    rerank_source: RERANK_URL + " | model=" + RERANK_MODEL,
    qa_source: GATEWAY + " | model=" + QA_MODEL,
    judge_source: GATEWAY + " | model=" + QA_MODEL
  };
  const embedCall = await embedTexts([String(q.question ?? ""), ...chunks.map((c) => c.text)]);
  attempts.push(...embedCall.attempts);
  if (embedCall.error) {
    errors.push("embed: " + embedCall.error);
    row.status = "error";
    row.errors = errors;
    row.attempts = attempts;
    row.elapsed_ms = Date.now() - rowStart;
    return row;
  }
  const qvec = embedCall.vectors[0];
  const scored = chunks.map((c, i) => Object.assign({}, c, { embedScore: cosine(qvec, embedCall.vectors[i + 1]) }));
  scored.sort((a, b) => b.embedScore - a.embedScore);
  const embedTop = scored.slice(0, TOP_K);
  const gold = new Set((q.answer_session_ids ?? []).map(String));
  const rerankCall = await callWithRetry("rerank", () => postJson(RERANK_URL, { model: RERANK_MODEL, query: String(q.question ?? ""), documents: embedTop.map((c) => c.text), top_n: embedTop.length }, TIMEOUT_MS));
  attempts.push(...rerankCall.attempts);
  let rerankSource = null;
  let reranked;
  if (rerankCall.out) {
    const data = rerankCall.out.data;
    rerankSource = data.meta?.source ?? "shim";
    reranked = (data.results ?? []).map((r) => Object.assign({}, embedTop[r.index], { rerankScore: r.relevance_score })).sort((a, b) => b.rerankScore - a.rerankScore);
    row.rerank_source = RERANK_URL + " | model=" + RERANK_MODEL + " | " + rerankSource;
  } else {
    errors.push("rerank: " + rerankCall.error);
    reranked = embedTop.map((c) => Object.assign({}, c, { rerankScore: null }));
  }
  const rerankTop = reranked.slice(0, TOP_N);
  const ctx = buildContext(rerankTop);
  const retrieval = {
    embed_gold_rank: goldRank(embedTop, gold),
    rerank_gold_rank: goldRank(reranked, gold),
    embed_recall: { at5: recallAt(embedTop, gold, 5), at10: recallAt(embedTop, gold, 10), at20: recallAt(embedTop, gold, 20) },
    rerank_recall: { at5: recallAt(reranked, gold, 5), at10: recallAt(reranked, gold, 10), at20: recallAt(reranked, gold, 20) },
    gold_sessions: gold.size
  };
  row.retrieval = retrieval;
  row.embed_top = embedTop.map((c, i) => ({ rank: i + 1, session_id: c.sessionId, score: +c.embedScore.toFixed(6) }));
  row.rerank_top = rerankTop.map((c, i) => ({ rank: i + 1, session_id: c.sessionId, score: c.rerankScore === null ? null : +c.rerankScore.toFixed(6) }));
  row.context_chars = ctx.chars;
  row.context_chunks = ctx.chunks;
  row.context_session_ids = ctx.sessionIds;
  const answerPrompt = ANSWER_TEMPLATE(ctx.context, q.question);
  const answerCall = await callWithRetry("answer", () => postJson(GATEWAY + "/chat/completions", { model: QA_MODEL, messages: [{ role: "user", content: answerPrompt }], max_tokens: ANSWER_MAX_TOKENS, temperature: 0 }, TIMEOUT_MS, { authorization: "Bearer " + key }));
  attempts.push(...answerCall.attempts);
  const answerParsed = answerCall.out?.data;
  const answerChoice = answerParsed?.choices?.[0] ?? {};
  const answerMsg = answerChoice.message ?? {};
  const answer = String(answerMsg.content ?? "").trim();
  row.answer = answer;
  row.answer_error = answerCall.error;
  row.answer_finish_reason = answerChoice.finish_reason ?? null;
  row.answer_usage = answerParsed?.usage ?? null;
  row.answer_elapsed_ms = answerCall.attempts.reduce((a, b) => a + (b.elapsedMs ?? 0), 0);
  row.exact = answer === String(q.answer ?? "");
  row.case_normalized = normalize(answer) === normalize(q.answer);
  row.gold_contained = normalize(q.answer).length > 0 && normalize(answer).includes(normalize(q.answer));
  let judge = null;
  if (answerCall.out) {
    const judgeCall = await callWithRetry("judge", async () => {
      const out = await postJson(GATEWAY + "/chat/completions", { model: QA_MODEL, messages: [{ role: "user", content: JUDGE_TEMPLATE(q.question, q.answer, answer) }], max_tokens: JUDGE_MAX_TOKENS, temperature: 0 }, TIMEOUT_MS, { authorization: "Bearer " + key });
      const jp = out.data;
      const jc = jp?.choices?.[0] ?? {};
      const jm = jc.message ?? {};
      const content = String(jm.content ?? "").trim();
      const reasoning = String(jm.reasoning_content ?? "").trim();
      const verdictText = judgeVerdict(content) ?? judgeVerdict(reasoning);
      if (verdictText === null) {
        throw Object.assign(new Error("judge returned no verdict (finish=" + String(jc.finish_reason ?? "?") + ", completion_tokens=" + String(jp?.usage?.completion_tokens ?? "?") + ", content_chars=" + content.length + ")"), { elapsedMs: out.elapsedMs, status: 200 });
      }
      return { data: jp, elapsedMs: out.elapsedMs, verdict: verdictText, content, reasoning, finish: jc.finish_reason ?? null };
    });
    attempts.push(...judgeCall.attempts);
    const jout = judgeCall.out;
    judge = {
      verdict: jout?.verdict ?? null,
      raw: jout ? jout.content.slice(0, 400) : null,
      via_reasoning: jout ? judgeVerdict(jout.content) === null : false,
      finish_reason: jout?.finish ?? null,
      error: judgeCall.error,
      attempts: judgeCall.attempts,
      usage: jout?.data?.usage ?? null,
      elapsed_ms: judgeCall.attempts.reduce((a, b) => a + (b.elapsedMs ?? 0), 0)
    };
  } else {
    judge = { verdict: null, raw: null, via_reasoning: false, finish_reason: null, error: "answer_failed", attempts: [], usage: null, elapsed_ms: 0 };
  }
  row.judge = judge;
  row.errors = errors;
  row.attempts = attempts;
  row.status = answerCall.out && judge?.verdict ? "ok" : "error";
  row.elapsed_ms = Date.now() - rowStart;
  return row;
}

function rate(n, d) { return d ? +(n / d).toFixed(4) : null; }
function mean(xs) { return xs.length ? +(xs.reduce((a, b) => a + b, 0) / xs.length).toFixed(2) : null; }

function writeReport(meta) {
  const latest = meta.latest;
  const selected = meta.questions.map((q) => latest.get(q.question_id)).filter(Boolean);
  const rows = selected;
  const rated = rows.filter((r) => r.judge?.verdict);
  const answerOk = rows.filter((r) => r.answer_error === null && r.answer !== undefined);
  const judgeOk = rows.filter((r) => r.judge?.verdict);
  const judgeCorrect = rows.filter((r) => r.judge?.verdict === "CORRECT");
  const judgeWrong = rows.filter((r) => r.judge?.verdict === "WRONG");
  const exact = rows.filter((r) => r.exact).length;
  const norm = rows.filter((r) => r.case_normalized).length;
  const contained = rows.filter((r) => r.gold_contained).length;
  const withRet = rows.filter((r) => r.retrieval);
  const embedRanks = withRet.map((r) => r.retrieval.embed_gold_rank).filter((x) => x !== null);
  const rerankRanks = withRet.map((r) => r.retrieval.rerank_gold_rank).filter((x) => x !== null);
  const avg = (key, k) => mean(withRet.map((r) => r.retrieval[key]?.[k] ?? 0));
  const L = [];
  L.push("# LongMemEval_S Naive RAG + Rerank");
  L.push("");
  L.push("- runId: " + meta.runId);
  const stamps = rows.map((r) => r.timestamp).filter(Boolean).sort();
  L.push("- rows written: " + stamps[0] + " .. " + stamps[stamps.length - 1] + " (append-only JSONL; retries add rows)");
  L.push("- dataset: `" + DATASET + "` . sha256 `" + meta.datasetSha256 + "`");
  const diskRows = fs.existsSync(JSONL) ? fs.readFileSync(JSONL, "utf8").split("\n").filter((l) => l.trim()).length : 0;
  L.push("- scope: offset " + OFFSET + ", limit " + LIMIT + " . questions selected " + rows.length + " . JSONL lines " + diskRows + " (latest row per question_id is authoritative)");
  L.push("- answer + LLM judge: `" + GATEWAY + "` / `" + QA_MODEL + "`; judge verdict from content or reasoning; retries=" + RETRIES);
  L.push("- embedding: `" + EMBED_URL + "` model `" + EMBED_MODEL + "` dim " + EMBED_DIM + " batch " + EMBED_BATCH);
  L.push("- rerank: `" + RERANK_URL + "` model `" + RERANK_MODEL + "`");
  L.push("- fixed pipeline: chunk " + CHUNK_CHARS + " chars, overlap " + OVERLAP_CHARS + " chars, embedding Top-K " + TOP_K + ", rerank Top-N " + TOP_N + ", context cap " + CONTEXT_CHARS + " chars");
  L.push("- chunking is session-preserving: every chunk carries its session header and never crosses a session boundary; cosine similarity for embedding retrieval.");
  L.push("");
  L.push("## Results");
  L.push("");
  L.push("| metric | value |");
  L.push("|---|---:|");
  L.push("| rows selected | " + rows.length + " |");
  L.push("| answer ok | " + answerOk.length + " |");
  L.push("| judge rated | " + judgeOk.length + " |");
  L.push("| exact correct | " + exact + " (" + rate(exact, rows.length) + ") |");
  L.push("| case-normalized correct | " + norm + " (" + rate(norm, rows.length) + ") |");
  L.push("| gold-contained | " + contained + " (" + rate(contained, rows.length) + ") |");
  L.push("| LLM judge CORRECT (of rated) | " + judgeCorrect.length + "/" + judgeOk.length + " (" + rate(judgeCorrect.length, judgeOk.length) + ") |");
  L.push("| LLM judge CORRECT (of selected) | " + judgeCorrect.length + "/" + rows.length + " (" + rate(judgeCorrect.length, rows.length) + ") |");
  L.push("| LLM judge WRONG | " + judgeWrong.length + " |");
  L.push("| mean embedding gold rank (found) | " + mean(embedRanks) + " |");
  L.push("| mean rerank gold rank (found) | " + mean(rerankRanks) + " |");
  L.push("| embed Recall@5 / @10 / @20 | " + avg("embed_recall", "at5") + " / " + avg("embed_recall", "at10") + " / " + avg("embed_recall", "at20") + " |");
  L.push("| rerank Recall@5 / @10 / @20 | " + avg("rerank_recall", "at5") + " / " + avg("rerank_recall", "at10") + " / " + avg("rerank_recall", "at20") + " |");
  L.push("| mean context chars | " + mean(rows.map((r) => r.context_chars ?? 0)) + " |");
  L.push("| mean answer latency ms | " + mean(rows.map((r) => r.answer_elapsed_ms ?? 0)) + " |");
  L.push("| mean judge latency ms | " + mean(rows.map((r) => r.judge?.elapsed_ms ?? 0)) + " |");
  L.push("| mean row latency ms | " + mean(rows.map((r) => r.elapsed_ms ?? 0)) + " |");
  L.push("| answer prompt / completion tokens | " + rows.reduce((a, r) => a + (r.answer_usage?.prompt_tokens ?? 0), 0) + " / " + rows.reduce((a, r) => a + (r.answer_usage?.completion_tokens ?? 0), 0) + " |");
  L.push("");
  L.push("## By question type");
  L.push("");
  L.push("| question_type | n | judge CORRECT | judge rate | exact |");
  L.push("|---|---:|---:|---:|---:|");
  const types = [...new Set(rows.map((r) => r.question_type))].sort();
  for (const t of types) {
    const rs = rows.filter((r) => r.question_type === t);
    const rr = rs.filter((r) => r.judge?.verdict);
    const ok = rs.filter((r) => r.judge?.verdict === "CORRECT").length;
    L.push("| " + t + " | " + rs.length + " | " + ok + " | " + rate(ok, rr.length) + " | " + rs.filter((r) => r.exact).length + " |");
  }
  L.push("");
  L.push("");
  L.push("## Retrieval recall by question type");
  L.push("");
  L.push("| question_type | n | embed Recall@5 | rerank Recall@5 | rerank Recall@10 |");
  L.push("|---|---:|---:|---:|---:|");
  for (const t of types) {
    const rs = rows.filter((r) => r.question_type === t && r.retrieval);
    const m = (key, k) => mean(rs.map((r) => r.retrieval[key]?.[k] ?? 0));
    L.push("| " + t + " | " + rs.length + " | " + m("embed_recall", "at5") + " | " + m("rerank_recall", "at5") + " | " + m("rerank_recall", "at10") + " |");
  }
  L.push("");
  L.push("- recall is chunk-level coverage of gold sessions in the returned top list (deduped by session id), mean over questions.");
  L.push("");
  const errRows = rows.filter((r) => r.errors?.length || r.answer_error || (r.judge?.error && r.judge.error !== "answer_failed"));
  L.push("## Errors and retries");
  L.push("");
  L.push("- rows with recorded errors: " + errRows.length);
  const retried = rows.filter((r) => (r.attempts ?? []).some((a) => a.attempt > 1));
  L.push("- rows with retried calls: " + retried.length);
  const hist = fs.existsSync(JSONL) ? fs.readFileSync(JSONL, "utf8").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l)) : [];
  const histBad = hist.filter((r) => r.status !== "ok");
  L.push("- superseded non-ok JSONL rows (earlier passes, retried on resume): " + histBad.length + " of " + hist.length + " lines");
  const histReasons = {};
  for (const r of histBad) { const k = (r.errors?.length ? String(r.errors[0]).slice(0, 60) : "") + "|" + String(r.answer_error ?? "") + "|" + String(r.judge?.error ?? (r.judge && r.judge.verdict === null ? "judge_no_verdict" : "")); histReasons[k] = (histReasons[k] || 0) + 1; }
  for (const [k, v] of Object.entries(histReasons).sort((a, b) => b[1] - a[1]).slice(0, 8)) L.push("- superseded reason x" + v + ": " + k.replace(/\|/g, " | ").slice(0, 200));
  for (const r of errRows.slice(0, 20)) L.push("- `" + r.question_id + "`: " + JSON.stringify({ errors: r.errors, answer_error: r.answer_error, judge_error: r.judge?.error }).slice(0, 400));
  L.push("");
  L.push("## Comparison arms (only requested set)");
  L.push("");
  L.push("| arm | setting | n | LLM judge correct | source |");
  L.push("|---|---|---:|---:|---|");
  L.push("| Naive RAG + Rerank | chunk " + CHUNK_CHARS + "/" + OVERLAP_CHARS + ", embed topK " + TOP_K + ", rerank topN " + TOP_N + ", context cap " + CONTEXT_CHARS + " chars; group/free answer + judge | " + rows.length + " | " + judgeCorrect.length + "/" + judgeOk.length + " (" + rate(judgeCorrect.length, judgeOk.length) + ") | this run, `" + JSONL.replace(REPO + "/", "") + "` |");
  L.push("| dsh-lcm QA | group/free answer + judge, full-haystack input (500 questions, no retrieval) | 500 | 244/462 rated (0.5281); 0.488 of all | `bench/results/free-qa-full-20261225.md` |");
  L.push("| LCM-X / 原版 LCM | independent OmniMemEval report, LongMemEval LLM-as-a-judge accuracy, bge-small-en-v1.5 top-k 20 | - | 87.00 | `../lcm-x/benchmarks/RESULTS.md` (contributor-run, not same conditions) |");
  L.push("| DSH Live Compact | not measured by this script | - | - | main report |");
  L.push("| Billion Context | not measured by this script | - | - | main report |");
  L.push("");
  L.push("## Reproduce");
  L.push("");
  L.push("```bash");
  L.push("node --max-old-space-size=4096 bench/naive-rag-rerank.mjs --limit 8 --concurrency 3");
  L.push("node --max-old-space-size=4096 bench/naive-rag-rerank.mjs --limit 500 --concurrency 3");
  L.push("```");
  L.push("");
  L.push("Per-question JSONL is append-only and resumable; rerunning skips question_ids whose latest row has status=ok and a judge verdict. Failed rows are retried once per call and retried on the next run.");
  L.push("");
  L.push("Observed variance: identical shim embedding calls returned slightly different vectors; group/free answers differed across identical reruns; rerank scores were deterministic in a spot check. Rates are single-run.");
  fs.writeFileSync(REPORT, L.join("\n") + "\n");
  return { rows: rows.length, judgeCorrect: judgeCorrect.length, judgeRated: judgeOk.length, exact, norm, contained };
}

const datasetRaw = fs.readFileSync(DATASET);
const datasetSha256 = crypto.createHash("sha256").update(datasetRaw).digest("hex");
const all = JSON.parse(datasetRaw.toString("utf8"));
const questions = all.slice(OFFSET, OFFSET + LIMIT);
const runId = crypto.randomUUID();
const startedAt = new Date().toISOString();
const key = readKey();
const latest = new Map();
let rowsOnDisk = 0;
if (fs.existsSync(JSONL)) {
  for (const line of fs.readFileSync(JSONL, "utf8").split("\n")) {
    if (!line.trim()) continue;
    const r = JSON.parse(line);
    rowsOnDisk += 1;
    latest.set(r.question_id, r);
  }
}
const done = new Set();
for (const [qid, r] of latest) if (r.status === "ok" && r.judge?.verdict) done.add(qid);
const todo = questions.filter((q) => !done.has(q.question_id));
process.stdout.write("naive-rag-rerank: selected " + questions.length + ", already done " + (questions.length - todo.length) + ", todo " + todo.length + ", concurrency " + CONCURRENCY + "\n");
let nextIndex = 0;
let completed = 0;
async function worker() {
  while (nextIndex < todo.length) {
    const q = todo[nextIndex];
    nextIndex += 1;
    const row = await processQuestion(q, runId, key);
    fs.appendFileSync(JSONL, JSON.stringify(row) + "\n");
    latest.set(q.question_id, row);
    completed += 1;
    process.stdout.write("[" + completed + "/" + todo.length + "] " + q.question_id + " " + q.question_type + " chunks=" + row.chunks + " ctx=" + (row.context_chars ?? 0) + " judge=" + (row.judge?.verdict ?? "ERR") + " " + row.elapsed_ms + "ms\n");
  }
}
await Promise.all(Array.from({ length: Math.min(CONCURRENCY, Math.max(1, todo.length)) }, () => worker()));
const summary = writeReport({ latest, questions, runId, startedAt, datasetSha256, rowsOnDisk });
process.stdout.write("report: " + REPORT + " " + JSON.stringify(summary) + "\n");
