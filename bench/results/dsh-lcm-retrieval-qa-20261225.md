# LongMemEval_S dsh-lcm retrieval QA

- runId: cda2d5b3-1b25-4a8c-86af-947b0bd14bd6 (resumed runs share this file; row runIds: cf943293-1b2b-4f5c-b4a7-a25e6e2b604c, 0c6f22c7-0c65-4110-864e-a55f2a4158b6)
- dataset: /home/agent/workspaces/lcmx-study/data/longmemeval_s.json . sha256 08d8dad4be43ee2049a22ff5674eb86725d0ce5ff434cde2627e5e8e7e117894
- scope: offset 0, limit 500 . rows selected 500
- retrieval path: src/search.js searchSessionHybrid (production), arm/rank rerank
- embedding model: Google EmbeddingGemma-2, 768 dimensions.
- reranker model: BGE Reranker Base (`@cf/baai/bge-reranker-base`), as recorded in per-question run source.
- candidate window: vectorTopK 20, vectorCandidateLimit 2000, vectorCandidateTokens 500000, maxSearchHits 20, maxRecallTokens 20000
- evidence context: production hit order, each hit expanded to its full event body, capped at 8000 chars; mean 7786.3 chars; mean hits used 14.30, mean sessions 5.40, truncated 414/500
- _abs caliber: 30 _abs questions carry a gold answer that describes missing information; the judge prompt treats UNKNOWN as WRONG, so all 30 are WRONG (same convention as bench/naive-rag-rerank.mjs). C470 excludes them.
- answer + judge: http://localhost:3425/v1 model group/free; max_tokens 4096 / 4096; retries=1
- isolation: only question.question enters retrieval; gold answer and answer_session_ids are used only for scoring/judging. This report does not include any raw full-haystack QA arm.
- retried rows: 10 . retrieval errors: 0

## Retrieval (session granularity, hits deduped by session)

| caliber | n | Recall@1 | Recall@5 | Recall@10 | Recall@20 | MRR | NDCG@10 | zeroHit |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| C500 | 500 | 0.880 | 0.976 | 0.996 | 0.996 | 0.923 | 0.923 | 0.000 |
| C470 | 470 | 0.879 | 0.977 | 0.996 | 0.996 | 0.922 | 0.925 | 0.000 |

## QA

| caliber | n | answered | judge rated | judge CORRECT | CORRECT/rated | CORRECT/n | exact | normalized | gold-contained |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| C500 | 500 | 500 | 500 | 345 | 69.0% | 69.0% | 20 | 99 | 243 |
| C470 | 470 | 470 | 470 | 345 | 73.4% | 73.4% | 20 | 99 | 243 |

- failures: retrieval 0, answer 0, judge 0, ok 500
- latency: retrieval mean 27935 ms, answer mean 14370 ms, judge mean 6620 ms

## By question type

| question_type | n | Recall@10 | judge CORRECT/rated | judge CORRECT/n |
|---|---:|---:|---:|---:|
| knowledge-update | 78 | 1.000 | 75.6% | 75.6% |
| multi-session | 133 | 1.000 | 63.9% | 63.9% |
| single-session-assistant | 56 | 1.000 | 91.1% | 91.1% |
| single-session-preference | 30 | 1.000 | 40.0% | 40.0% |
| single-session-user | 70 | 1.000 | 88.6% | 88.6% |
| temporal-reasoning | 133 | 0.985 | 57.1% | 57.1% |

## Retried rows (first attempt failed, later attempt succeeded)

| question_id | stage | attempt 1 error | final status |
|---|---|---|---|
| gpt4_372c3eed_abs | retrieval | reranker unavailable; using RRF order (HTTP 500 {"error":"local reranker and Cloudflare failed: fetch failed"}) | ok |
| b0479f84 | judge | socket hang up | ok |
| e56a43b9 | retrieval | reranker unavailable; using RRF order (HTTP 500 {"error":"local reranker and Cloudflare failed: fetch failed"}) | ok |
| a3838d2b | retrieval | reranker unavailable; using RRF order (HTTP 500 {"error":"local reranker and Cloudflare failed: fetch failed"}) | ok |
| cc6d1ec1 | retrieval | reranker unavailable; using RRF order (HTTP 500 {"error":"local reranker and Cloudflare failed: fetch failed"}) | ok |
| gpt4_70e84552_abs | retrieval | reranker unavailable; using RRF order (HTTP 500 {"error":"local reranker and Cloudflare failed: fetch failed"}) | ok |
| ed4ddc30 | retrieval | reranker unavailable; using RRF order (HTTP 500 {"error":"local reranker and Cloudflare failed: fetch failed"}) | ok |
| 4b24c848 | retrieval | reranker unavailable; using RRF order (HTTP 500 {"error":"local reranker and Cloudflare failed: fetch failed"}) | ok |
| 69fee5aa | retrieval | reranker unavailable; using RRF order (HTTP 500 {"error":"local reranker and Cloudflare failed: fetch failed"}) | ok |
| 70b3e69b | retrieval | reranker unavailable; using RRF order (The operation was aborted due to timeout) | ok |

Outputs: /home/agent/workspaces/lcmx-study/dsh-lcm/bench/results/dsh-lcm-retrieval-qa-20261225.jsonl (per-question rows), /home/agent/workspaces/lcmx-study/dsh-lcm/bench/results/dsh-lcm-retrieval-qa-20261225.json (summary), /home/agent/workspaces/lcmx-study/dsh-lcm/bench/results/dsh-lcm-retrieval-qa-20261225.md (this report).
