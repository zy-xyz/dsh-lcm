# LongMemEval_S Naive RAG + Rerank

- runId: 51465c89-2809-42b3-a420-334faa0ebc43
- rows written: 2026-12-25T02:23:45.655Z .. 2026-12-25T03:22:20.344Z (append-only JSONL; retries add rows)
- dataset: `/home/agent/workspaces/lcmx-study/data/longmemeval_s.json` . sha256 `08d8dad4be43ee2049a22ff5674eb86725d0ce5ff434cde2627e5e8e7e117894`
- scope: offset 0, limit 500 . questions selected 500 . JSONL lines 537 (latest row per question_id is authoritative)
- answer + LLM judge: `http://localhost:3425/v1` / `group/free`; judge verdict from content or reasoning; retries=1
- embedding: `http://172.17.0.1:18099/v1/embeddings` model `text-embedding-embeddinggemma-2` dim 768 batch 64
- rerank: `http://172.17.0.1:18099/v1/rerank` model `@cf/baai/bge-reranker-base`
- fixed pipeline: chunk 1600 chars, overlap 200 chars, embedding Top-K 20, rerank Top-N 5, context cap 8000 chars
- chunking is session-preserving: every chunk carries its session header and never crosses a session boundary; cosine similarity for embedding retrieval.

## Results

| metric | value |
|---|---:|
| rows selected | 500 |
| answer ok | 500 |
| judge rated | 500 |
| exact correct | 70 (0.14) |
| case-normalized correct | 95 (0.19) |
| gold-contained | 186 (0.372) |
| LLM judge CORRECT (of rated) | 246/500 (0.492) |
| LLM judge CORRECT (of selected) | 246/500 (0.492) |
| LLM judge WRONG | 254 |
| mean embedding gold rank (found) | 1.5 |
| mean rerank gold rank (found) | 1.15 |
| embed Recall@5 / @10 / @20 | 0.85 / 0.93 / 0.97 |
| rerank Recall@5 / @10 / @20 | 0.91 / 0.96 / 0.97 |
| mean context chars | 7778.58 |
| mean answer latency ms | 5824.18 |
| mean judge latency ms | 2793.5 |
| mean row latency ms | 18181.59 |
| answer prompt / completion tokens | 2489842 / 284736 |

## By question type

| question_type | n | judge CORRECT | judge rate | exact |
|---|---:|---:|---:|---:|
| knowledge-update | 78 | 42 | 0.5385 | 11 |
| multi-session | 133 | 61 | 0.4586 | 6 |
| single-session-assistant | 56 | 54 | 0.9643 | 27 |
| single-session-preference | 30 | 7 | 0.2333 | 0 |
| single-session-user | 70 | 56 | 0.8 | 22 |
| temporal-reasoning | 133 | 26 | 0.1955 | 4 |


## Retrieval recall by question type

| question_type | n | embed Recall@5 | rerank Recall@5 | rerank Recall@10 |
|---|---:|---:|---:|---:|
| knowledge-update | 78 | 0.87 | 0.97 | 0.99 |
| multi-session | 133 | 0.79 | 0.84 | 0.95 |
| single-session-assistant | 56 | 1 | 1 | 1 |
| single-session-preference | 30 | 0.9 | 1 | 1 |
| single-session-user | 70 | 0.97 | 0.99 | 0.99 |
| temporal-reasoning | 133 | 0.74 | 0.85 | 0.91 |

- recall is chunk-level coverage of gold sessions in the returned top list (deduped by session id), mean over questions.

## Errors and retries

- rows with recorded errors: 0
- rows with retried calls: 0
- superseded non-ok JSONL rows (earlier passes, retried on resume): 37 of 537 lines
- superseded reason x23:  |  | judge_no_verdict
- superseded reason x12: embed: HTTP 500: {"error":"cf embeddings:[{\"message\":\"AiE |  |
- superseded reason x1:  |  | read ECONNRESET
- superseded reason x1:  | read ECONNRESET | answer_failed

## Comparison arms (only requested set)

| arm | setting | n | LLM judge correct | source |
|---|---|---:|---:|---|
| Naive RAG + Rerank | chunk 1600/200, embed topK 20, rerank topN 5, context cap 8000 chars; group/free answer + judge | 500 | 246/500 (0.492) | this run, `bench/results/naive-rag-rerank-20261225.jsonl` |
| dsh-lcm QA | group/free answer + judge, full-haystack input (500 questions, no retrieval) | 500 | 244/462 rated (0.5281); 0.488 of all | `bench/results/free-qa-full-20261225.md` |
| LCM-X / 原版 LCM | independent OmniMemEval report, LongMemEval LLM-as-a-judge accuracy, bge-small-en-v1.5 top-k 20 | - | 87.00 | `../lcm-x/benchmarks/RESULTS.md` (contributor-run, not same conditions) |
| DSH Live Compact | not measured by this script | - | - | main report |
| Billion Context | not measured by this script | - | - | main report |

## Reproduce

```bash
node --max-old-space-size=4096 bench/naive-rag-rerank.mjs --limit 8 --concurrency 3
node --max-old-space-size=4096 bench/naive-rag-rerank.mjs --limit 500 --concurrency 3
```

Per-question JSONL is append-only and resumable; rerunning skips question_ids whose latest row has status=ok and a judge verdict. Failed rows are retried once per call and retried on the next run.

Observed variance: identical shim embedding calls returned slightly different vectors; group/free answers differed across identical reruns; rerank scores were deterministic in a spot check. Rates are single-run.
