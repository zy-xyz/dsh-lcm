#!/usr/bin/env node
// bench/longmemeval-control500.mjs
// LongMemEval_S 500-question OFFLINE retrieval control for dsh-lcm.
// Standalone and reproducible: one node command, no paid services.
//
// Arms:
//   mainline lexical (searchSession): seq | score | density (density = production default rank)
//   baseline B (labeled, NOT mainline): tokenOr = OR-of-question-content-tokens
//   mainline semantic (searchSessionHybrid, optional): vector | hybrid
//
// Fairness: the query is built ONLY from question.question. The answer field and
// answer_session_ids are used exclusively by the scorer; they never enter retrieval.
//
// Metrics (session granularity; hits deduped by haystack session id):
//   rank      = 1-based position of the FIRST gold session; null when no gold returned
//   recall@K  = P(rank <= K)                                    (any-evidence hit)
//   covered@K = mean_q |golds within top-K| / |gold(q)|          (all-evidence coverage)
//   mrr       = mean(1/rank over hits, 0 over misses)
//   ndcg@10   = binary relevance, DCG = sum_{i<=10,rel} 1/log2(i+2), IDCG over min(|gold|,10)
//   zeroHitRate = P(0 events returned)
// Calibers: C500 = all 500 questions; C470 = 470 non-refusal (question_id not ending in _abs).
// The _abs id marker, not the answer wording, defines the refusal split.
//
// Usage (offline default, no service required):
//   node bench/longmemeval-control500.mjs [--dataset PATH] [--limit N] [--out PATH]
// Optional semantic arms (explicit opt-in, any OpenAI-compatible /embeddings endpoint):
//   node bench/longmemeval-control500.mjs --with-vector --vector-endpoint URL
//        [--vector-model M] [--vector-dim N] [--vector-topk N] [--cache-dir P]

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { searchSession, searchSessionHybrid } from "../src/search.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..");
const argv = process.argv.slice(2);
const opt = (k, d) => { const i = argv.indexOf("--" + k); return i >= 0 ? (argv[i + 1] ?? true) : d; };

const DATASET = path.resolve(REPO, String(opt("dataset", process.env.LME_S_DATASET ?? "../data/longmemeval_s.json")));
const limitRaw = opt("limit", null);
const limit = limitRaw === null ? 0 : Math.max(1, Number(limitRaw) || 0);
const withVector = argv.includes("--with-vector");
const outBase = path.resolve(REPO, String(opt("out", path.join("bench", "results", "longmemeval-control-" + new Date().toISOString().slice(0, 10).replaceAll("-", "")))));

// Semantic arms are opt-in and carry no hardcoded endpoint or model. Rerank is enabled only when the caller supplies the live shim URL.
const VEC_ENDPOINT = String(opt("vector-endpoint", ""));
const VEC_MODEL = String(opt("vector-model", ""));
const VEC_DIM = Number(opt("vector-dim", 0)) || 0;
const VEC_TOPK = Number(opt("vector-topk", 8)) || 8;
const RERANK_ENDPOINT = String(opt("rerank-endpoint", ""));
const cacheDir = path.resolve(REPO, String(opt("cache-dir", path.join("bench", ".embed-cache-control"))));
if (withVector && (!VEC_ENDPOINT || !VEC_MODEL || VEC_DIM <= 0)) {
  throw new Error("--with-vector requires --vector-endpoint URL, --vector-model M, --vector-dim N");
}

const LEXICAL_RANKS = ["seq", "score", "density"];
const SEARCH_CONFIG = { maxSearchHits: 200, maxRecallTokens: 1_000_000 };
const vectorConfig = {
  vectorEnabled: true,
  vectorBaseUrl: VEC_ENDPOINT,
  vectorModel: VEC_MODEL,
  vectorDim: VEC_DIM,
  vectorTopK: VEC_TOPK,
  vectorRerankBaseUrl: RERANK_ENDPOINT,
  vectorCacheDir: cacheDir
};

// Stopword set for the token-OR baseline (lcm-x parity; a labeled non-mainline query).
const STOP = new Set("the a an and or but of in on at by for to from with without into onto out off over under above below up down it its is are was were be been being do does did have has had may might must shall will can would should i me my we our you your they their he she his her as not no nor yes this that these those who whom whose which what when where why how".split(/\s+/u));

// Content terms of a question: split on whitespace, strip edge punctuation, reduce to
// bareword chars, drop empties/stopwords, dedupe first-seen.
function questionTokens(question) {
  const kept = [];
  const seen = new Set();
  for (const raw of String(question ?? "").split(/\s+/u)) {
    const token = raw.replace(/^[\p{P}\p{S}]+/u, "").replace(/[\p{P}\p{S}]+$/u, "");
    const bare = token.replace(/[^\p{L}\p{N}_]+/gu, "");
    if (bare.length === 0 || STOP.has(bare.toLowerCase()) || seen.has(bare.toLowerCase())) continue;
    seen.add(bare.toLowerCase());
    kept.push(bare);
  }
  return kept;
}

// Escape a query so it is matched literally as a regex.
const REGEX_SPECIAL = /[.*+?^$(){}[\]\/\\]/gu;
const escape = (s) => String(s ?? "").replace(REGEX_SPECIAL, (c) => "\\" + c);

// Query text per arm. Lexical arms take the escaped literal; tokenOr takes the
// OR-of-content-tokens; vector/hybrid take the raw question when it compiles as a
// regex, else the escaped form.
function queryFor(rank, question) {
  const raw = String(question.question ?? "");
  if (rank === "tokenOr") {
    const tokens = questionTokens(raw);
    return tokens.length > 0 ? "\\b(?:" + tokens.map(escape).join("|") + ")\\b" : escape(raw);
  }
  if (LEXICAL_RANKS.includes(rank)) return escape(raw);
  try { new RegExp(raw.trim() === "" ? "x" : raw, "iu"); return raw; } catch { return escape(raw); }
}

// One event per haystack message, in haystack-session order then message order.
function buildSession(question) {
  const events = [];
  const meta = [];
  const textAt = [];
  const roleAt = [];
  const sessions = question.haystack_sessions ?? [];
  const sessionIds = question.haystack_session_ids ?? [];
  for (let s = 0; s < sessions.length; s += 1) {
    const sessionId = String(sessionIds[s] ?? "session_" + s);
    const messages = sessions[s] ?? [];
    for (let t = 0; t < messages.length; t += 1) {
      const message = messages[t] ?? {};
      const text = typeof message.content === "string" ? message.content : JSON.stringify(message.content ?? "");
      const seq = events.length;
      const role = message.role === "assistant" ? "assistant" : "user";
      events.push({ seq, type: role === "assistant" ? "assistant/message" : "user/message", data: null });
      meta.push({ sessionId, turnIndex: t });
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
  return { session, meta, haystackText: textAt.join("\n"), sessionCount: sessions.length, eventCount: events.length };
}

/* ------------------------------------------------------------ scoring ---- */
function ndcgAt(order, gold, k) {
  let dcg = 0;
  for (let i = 0; i < Math.min(order.length, k); i += 1) {
    if (gold.has(order[i])) dcg += 1 / Math.log2(i + 2);
  }
  let idcg = 0;
  for (let i = 0; i < Math.min(gold.size, k); i += 1) idcg += 1 / Math.log2(i + 2);
  return idcg === 0 ? 0 : dcg / idcg;
}

// Session-deduped order + first-gold rank + all-gold coverage per K.
function scoreResult(result, meta, gold) {
  const order = [];
  const seen = new Set();
  let eventRank = null;
  for (let i = 0; i < result.hits.length; i += 1) {
    const info = meta[result.hits[i].seq];
    if (info === undefined) continue;
    if (eventRank === null && gold.has(info.sessionId)) eventRank = i + 1;
    if (seen.has(info.sessionId)) continue;
    seen.add(info.sessionId);
    order.push(info.sessionId);
  }
  const firstIdx = order.findIndex((s) => gold.has(s));
  const covered = {};
  for (const k of [1, 5, 10, 50]) {
    let hit = 0;
    for (let i = 0; i < Math.min(order.length, k); i += 1) if (gold.has(order[i])) hit += 1;
    covered["at" + k] = gold.size === 0 ? 0 : hit / gold.size;
  }
  return {
    order,
    rank: firstIdx >= 0 ? firstIdx + 1 : null,
    eventRank,
    hits: result.hits.length,
    totalMatches: result.totalMatches ?? 0,
    sessions: order.length,
    covered
  };
}

function aggregate(caliberRows) {
  const n = caliberRows.length;
  const at = (k) => (n === 0 ? 0 : caliberRows.filter((r) => r.rank !== null && r.rank <= k).length / n);
  const covered = (k) => (n === 0 ? 0 : caliberRows.reduce((sum, r) => sum + r.covered["at" + k], 0) / n);
  const mrr = n === 0 ? 0 : caliberRows.reduce((sum, r) => sum + (r.rank === null ? 0 : 1 / r.rank), 0) / n;
  const ndcg = n === 0 ? 0 : caliberRows.reduce((sum, r) => sum + r.ndcg, 0) / n;
  const zeroHitCount = caliberRows.filter((r) => r.hits === 0).length;
  return {
    n,
    recall: { at1: at(1), at5: at(5), at10: at(10), at50: at(50) },
    covered: { at1: covered(1), at5: covered(5), at10: covered(10), at50: covered(50) },
    mrr,
    ndcgAt10: ndcg,
    zeroHitRate: n === 0 ? 0 : zeroHitCount / n,
    degradedCount: caliberRows.filter((r) => r.degraded).length
  };
}

// Leakage audit: do answer markers / ids ever appear in the text retrieval sees?
function leakageAudit(questions, haystackTexts) {
  const audit = {
    n: questions.length,
    absIds: 0, absNotEnoughWording: 0, absOther: [], nonAbsNotEnoughWording: 0,
    goldIdInContent: 0, questionIdInContent: 0, answerInQuestionText: 0, answerInHaystack: 0,
    examples: { absOther: [], goldIdInContent: [], questionIdInContent: [], answerInQuestionText: [] }
  };
  const NOT_ENOUGH = /information provided is not enough/i;
  for (let i = 0; i < questions.length; i += 1) {
    const q = questions[i];
    const qid = String(q.question_id);
    const isAbs = qid.endsWith("_abs");
    const wording = NOT_ENOUGH.test(String(q.answer ?? ""));
    if (isAbs) {
      audit.absIds += 1;
      if (wording) audit.absNotEnoughWording += 1;
      else { audit.absOther.push(qid); if (audit.examples.absOther.length < 12) audit.examples.absOther.push(qid); }
    } else if (wording) audit.nonAbsNotEnoughWording += 1;
    const text = haystackTexts[i];
    for (const id of q.answer_session_ids ?? []) {
      if (text.includes(id)) { audit.goldIdInContent += 1; if (audit.examples.goldIdInContent.length < 8) audit.examples.goldIdInContent.push(qid + " -> " + id); break; }
    }
    if (text.includes(qid)) { audit.questionIdInContent += 1; if (audit.examples.questionIdInContent.length < 8) audit.examples.questionIdInContent.push(qid); }
    const qText = String(q.question ?? "");
    const answer = String(q.answer ?? "").trim().toLowerCase();
    if (answer.length >= 4 && qText.toLowerCase().includes(answer)) {
      audit.answerInQuestionText += 1;
      if (audit.examples.answerInQuestionText.length < 12) audit.examples.answerInQuestionText.push(qid + " :: " + q.question_type);
    }
    if (answer.length >= 4 && text.toLowerCase().includes(answer)) audit.answerInHaystack += 1;
  }
  return audit;
}

/* --------------------------------------------------------------- main ----- */
const dataset = JSON.parse(fs.readFileSync(DATASET, "utf8"));
const all = Array.isArray(dataset) ? dataset : [];
const questions = limit > 0 ? all.slice(0, limit) : all;
const sha256 = crypto.createHash("sha256").update(fs.readFileSync(DATASET)).digest("hex");

const ARMS = withVector ? [...LEXICAL_RANKS, "tokenOr", "vector", "hybrid", ...(RERANK_ENDPOINT ? ["rerank"] : [])] : [...LEXICAL_RANKS, "tokenOr"];
const rows = Object.fromEntries(ARMS.map((a) => [a, []]));
const started = Date.now();

for (let index = 0; index < questions.length; index += 1) {
  const question = questions[index];
  const gold = new Set((question.answer_session_ids ?? []).map(String));
  const built = buildSession(question);
  for (const rank of ARMS) {
    let result;
    let error = null;
    let degraded = false;
    let attempts = 0;
    const maxAttempts = rank === "tokenOr" || LEXICAL_RANKS.includes(rank) ? 1 : 2;
    while (attempts < maxAttempts) {
      attempts += 1;
      try {
        if (rank === "tokenOr" || LEXICAL_RANKS.includes(rank)) {
          result = searchSession(built.session, queryFor(rank, question), { ...SEARCH_CONFIG, rank: LEXICAL_RANKS.includes(rank) ? rank : "density" });
        } else {
          result = await searchSessionHybrid(built.session, queryFor(rank, question), { ...SEARCH_CONFIG, ...vectorConfig, rank });
          if (typeof result.notice === "string" && result.notice.length > 0) degraded = true;
        }
        error = null;
        break;
      } catch (err) {
        error = err instanceof Error ? err.message : String(err);
        if (attempts === maxAttempts) result = { hits: [], totalMatches: 0 };
      }
    }
    const scored = scoreResult(result, built.meta, gold);
    rows[rank].push({
      question_id: question.question_id,
      question_type: question.question_type,
      refusal: String(question.question_id).endsWith("_abs"),
      refusalWording: /information provided is not enough/i.test(String(question.answer ?? "")),
      gold: gold.size,
      rank: scored.rank,
      eventRank: scored.eventRank,
      hits: scored.hits,
      sessions: scored.sessions,
      totalMatches: scored.totalMatches,
      ndcg: ndcgAt(scored.order, gold, 10),
      covered: scored.covered,
      order: scored.order.slice(0, 50),
      degraded,
      attempts,
      error
    });
  }
  if ((index + 1) % 50 === 0) process.stderr.write("[control500] " + (index + 1) + "/" + questions.length + " questions (" + ((Date.now() - started) / 1000).toFixed(0) + "s)\n");
}

// Calibers: C500 = all rows; C470 = non-refusal rows.
const nonAbs = (list) => list.filter((r) => !r.refusal);
const arms = {};
for (const rank of ARMS) arms[rank] = { c500: aggregate(rows[rank]), c470: aggregate(nonAbs(rows[rank])) };

const haystackTexts = questions.map((q) => buildSession(q).haystackText);
const audit = leakageAudit(questions, haystackTexts);

let gitHead = "unknown";
try { gitHead = execSync("git -C " + REPO + " rev-parse --short HEAD").toString().trim(); } catch { gitHead = "no-git"; }

const payload = {
  benchmark: "LongMemEval_S-500 offline retrieval control (dsh-lcm mainline search)",
  generatedAt: new Date().toISOString(),
  elapsedMs: Date.now() - started,
  git: { head: gitHead },
  dataset: {
    path: path.relative(REPO, DATASET),
    sha256,
    totalQuestions: all.length,
    scored: questions.length,
    limit,
    questionTypes: questions.reduce((acc, q) => { acc[q.question_type] = (acc[q.question_type] ?? 0) + 1; return acc; }, {})
  },
  config: {
    entryPoint: "src/search.js searchSession (lexical) + searchSessionHybrid (vector|hybrid)",
    maxSearchHits: SEARCH_CONFIG.maxSearchHits,
    maxRecallTokens: SEARCH_CONFIG.maxRecallTokens,
    queryMode: {
      lexical: "question-verbatim-escaped-regex (seq|score|density; density = production default)",
      tokenOr: "OR-of-question-content-tokens, stopword set from bench/longmemeval.mjs (baseline B, NOT mainline)",
      vector: "raw question as natural-language embedding query",
      hybrid: "lexical + vector fused by RRF(k=60)"
    },
    vector: withVector ? { endpoint: VEC_ENDPOINT, model: VEC_MODEL, dim: VEC_DIM, topK: VEC_TOPK, candidateLimit: 500, candidateTokens: 100000, cacheDir } : null,
    sessionGranularity: "hits deduped by haystack session id; NDCG@10 binary, IDCG over all gold sessions; fresh store per question"
  },
  metricDefinitions: {
    rank: "1-based position of the first gold session (any answer_session_id) in the session-deduped returned order; null when no gold session is returned",
    "recall@K": "P(rank <= K) over questions - any-evidence hit",
    "covered@K": "mean over questions of (gold sessions within top-K returned sessions) / |gold| - all-evidence coverage",
    mrr: "mean of 1/rank over hit questions, 0 for misses",
    "ndcg@10": "binary relevance; DCG = sum over i<=10, relevant: 1/log2(i+2); IDCG over min(|gold|,10)",
    zeroHitRate: "P(0 events returned)",
    calibers: {
      C500: "all 500 questions",
      C470: "470 non-refusal questions (question_id not ending in _abs); the _abs marker, not the answer wording, defines the refusal split"
    }
  },
  arms,
  baselineB_notMainline: { tokenOr: "OR-of-content-tokens baseline; not the shipped default, labeled for the comparison only." },
  leakageAudit: audit,
  perQuestion: rows
};

fs.mkdirSync(path.dirname(outBase), { recursive: true });
fs.writeFileSync(outBase + ".json", JSON.stringify(payload, null, 1) + "\n");

// ------------------------------------------------------------- markdown -----
const f3 = (v) => (v === 0 ? "0.000" : v.toFixed(3));
const typeList = [...new Set(questions.map((q) => q.question_type))];
const L = [];
L.push("# LongMemEval_S-500 offline retrieval control");
L.push("");
L.push("Run: " + path.relative(REPO, outBase) + " . " + new Date().toISOString() + " . " + ((payload.elapsedMs / 1000)).toFixed(0) + "s . git " + gitHead + " . dataset sha256 " + sha256.slice(0, 16) + "... . n=" + questions.length);
L.push("");
L.push("## Metrics definition");
L.push("");
L.push("- rank = 1-based position of the FIRST gold session (any answer_session_id) in the session-deduped returned order; null when absent.");
L.push("- recall@K = P(rank <= K) - any-evidence hit. covered@K = mean of (golds in top-K) / |gold| - all-evidence coverage.");
L.push("- Calibers: C500 (all 500) and C470 (non-_abs, 470). The _abs id marker defines the refusal split, not the answer wording: " + audit.absIds + " _abs ids, " + audit.absNotEnoughWording + " carry the 'not enough' wording, " + (audit.absIds - audit.absNotEnoughWording) + " do not.");
L.push("");
L.push("## Arms - recall / MRR / NDCG (C500)");
L.push("");
L.push("| arm | n | recall@1 | recall@5 | recall@10 | recall@50 | MRR | NDCG@10 | zeroHit |");
L.push("|---|---|---|---|---|---|---|---|---|");
for (const r of ARMS) { const m = arms[r].c500; L.push("| " + r + " | " + m.n + " | " + f3(m.recall.at1) + " | " + f3(m.recall.at5) + " | " + f3(m.recall.at10) + " | " + f3(m.recall.at50) + " | " + f3(m.mrr) + " | " + f3(m.ndcgAt10) + " | " + f3(m.zeroHitRate) + " |"); }
L.push("");
L.push("## Arms - all-evidence coverage (C500)");
L.push("");
L.push("| arm | covered@1 | covered@5 | covered@10 | covered@50 |");
L.push("|---|---|---|---|---|");
for (const r of ARMS) { const m = arms[r].c500; L.push("| " + r + " | " + f3(m.covered.at1) + " | " + f3(m.covered.at5) + " | " + f3(m.covered.at10) + " | " + f3(m.covered.at50) + " |"); }
L.push("");
L.push("## Caliber difference: C500 vs C470");
L.push("");
L.push("| arm | n(C470) | recall@5 | recall@10 | covered@5 | covered@10 | MRR |");
L.push("|---|---|---|---|---|---|---|");
for (const r of ARMS) { const m = arms[r].c470; L.push("| " + r + " | " + m.n + " | " + f3(m.recall.at5) + " | " + f3(m.recall.at10) + " | " + f3(m.covered.at5) + " | " + f3(m.covered.at10) + " | " + f3(m.mrr) + " |"); }
L.push("");
L.push("## Leakage audit");
L.push("");
L.push("- gold session ids appearing in haystack content: " + audit.goldIdInContent + " / " + audit.n + " " + (audit.examples.goldIdInContent.length ? "(e.g. " + audit.examples.goldIdInContent.join("; ") + ")" : ""));
L.push("- question ids appearing in haystack content: " + audit.questionIdInContent + " / " + audit.n);
L.push("- answers present VERBATIM in the question text itself: " + audit.answerInQuestionText + " / " + audit.n + " " + (audit.examples.answerInQuestionText.length ? "(e.g. " + audit.examples.answerInQuestionText.join("; ") + ")" : ""));
L.push("- answers present verbatim in their own haystack: " + audit.answerInHaystack + " / " + audit.n + " (by dataset design - that is where the evidence lives, not a leak)");
L.push("- _abs ids: " + audit.absIds + " . with not-enough wording: " + audit.absNotEnoughWording + " . without: " + (audit.absIds - audit.absNotEnoughWording) + " " + (audit.examples.absOther.length ? "(" + audit.examples.absOther.join(", ") + ")" : ""));
L.push("- non-_abs with refusal wording: " + audit.nonAbsNotEnoughWording);
L.push("- retrieval text is built ONLY from question.question; answer and answer_session_ids never enter the query.");
L.push("");
L.push("## Arms - recall@10 by type (C500)");
L.push("");
L.push("| arm | " + typeList.join(" | ") + " |");
L.push("|---|" + "----|".repeat(typeList.length));
for (const r of ARMS) {
  const cells = typeList.map((t) => { const m = aggregate(rows[r].filter((x) => x.question_type === t)); return m.n === 0 ? "-" : f3(m.recall.at10) + " (n" + m.n + ")"; });
  L.push("| " + r + " | " + cells.join(" | ") + " |");
}
L.push("");
L.push("## Reproduce");
L.push("");
L.push("node bench/longmemeval-control500.mjs");
L.push("# smoke:  node bench/longmemeval-control500.mjs --limit 8 --out bench/results/control-smoke");
L.push("# optional vector arms: node bench/longmemeval-control500.mjs --with-vector --vector-endpoint URL --vector-model M --vector-dim N");
L.push("");
L.push("Outputs: " + path.relative(REPO, outBase) + ".json (per-question rows per arm) and this .md. " + (withVector ? "Vector arms used " + VEC_MODEL + " @ " + VEC_ENDPOINT + ", dim " + VEC_DIM + ", topK " + VEC_TOPK + ", cache " + path.relative(REPO, cacheDir) + "." : "Offline lexical default; vector/hybrid arms not run.") + " No paid services; new files under bench/results, existing results untouched.");
fs.writeFileSync(outBase + ".md", L.join("\n") + "\n");
process.stdout.write(L.join("\n") + "\n");
