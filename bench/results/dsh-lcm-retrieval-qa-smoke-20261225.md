# LongMemEval_S dsh-lcm retrieval QA

- runId: ff722bf3-fdd7-4a66-98e2-8cb4d5740ae4
- dataset: /home/agent/workspaces/lcmx-study/data/longmemeval_s.json . sha256 08d8dad4be43ee2049a22ff5674eb86725d0ce5ff434cde2627e5e8e7e117894
- scope: offset 0, limit 8 . rows selected 8
- retrieval path: src/search.js searchSessionHybrid (production), arm/rank rerank
- embedding: http://172.17.0.1:18099/v1/embeddings model text-embedding-embeddinggemma-2 (text-embedding-embeddinggemma-2) dim 768 . probe source: local
- rerank: http://172.17.0.1:18099/v1/rerank/ production request omits model; shim default probed as qwen3-reranker-0.6b . probe source: local-cross-encoder
- candidate window: vectorTopK 20, vectorCandidateLimit 2000, vectorCandidateTokens 500000, maxSearchHits 20, maxRecallTokens 20000
- evidence context: production hit order, each hit expanded to its full event body, capped at 8000 chars; mean 7610.9 chars
- answer + judge: http://localhost:3425/v1 model group/free; max_tokens 4096 / 4096; retries=1
- isolation: only question.question enters retrieval; gold answer and answer_session_ids are used only for scoring/judging. This report does not include any raw full-haystack QA arm.
- retried rows: 0 . retrieval errors: 0

## Retrieval (session granularity, hits deduped by session)

| caliber | n | Recall@1 | Recall@5 | Recall@10 | Recall@20 | MRR | NDCG@10 | zeroHit |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| C500 | 8 | 0.750 | 0.875 | 1.000 | 1.000 | 0.787 | 0.834 | 0.000 |
| C470 | 8 | 0.750 | 0.875 | 1.000 | 1.000 | 0.787 | 0.834 | 0.000 |

## QA

| caliber | n | answered | judge rated | judge CORRECT | CORRECT/rated | CORRECT/n | exact | normalized | gold-contained |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| C500 | 8 | 8 | 8 | 8 | 100.0% | 100.0% | 0 | 4 | 8 |
| C470 | 8 | 8 | 8 | 8 | 100.0% | 100.0% | 0 | 4 | 8 |

- failures: retrieval 0, answer 0, judge 0, ok 8
- latency: retrieval mean 4407 ms, answer mean 13855 ms, judge mean 2219 ms

## By question type

| question_type | n | Recall@10 | judge CORRECT/rated | judge CORRECT/n |
|---|---:|---:|---:|---:|
| single-session-user | 8 | 1.000 | 100.0% | 100.0% |

Outputs: /home/agent/workspaces/lcmx-study/dsh-lcm/bench/results/dsh-lcm-retrieval-qa-smoke-20261225.jsonl (per-question rows), /home/agent/workspaces/lcmx-study/dsh-lcm/bench/results/dsh-lcm-retrieval-qa-smoke-20261225.json (summary), /home/agent/workspaces/lcmx-study/dsh-lcm/bench/results/dsh-lcm-retrieval-qa-smoke-20261225.md (this report).
