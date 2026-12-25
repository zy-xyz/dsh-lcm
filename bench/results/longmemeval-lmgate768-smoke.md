# LongMemEval_S-500 offline retrieval control

Run: bench/results/longmemeval-lmgate768-smoke . 2026-12-25T01:17:21.814Z . 33s . git db4c307 . dataset sha256 08d8dad4be43ee20... . n=8

## Metrics definition

- rank = 1-based position of the FIRST gold session (any answer_session_id) in the session-deduped returned order; null when absent.
- recall@K = P(rank <= K) - any-evidence hit. covered@K = mean of (golds in top-K) / |gold| - all-evidence coverage.
- Calibers: C500 (all 500) and C470 (non-_abs, 470). The _abs id marker defines the refusal split, not the answer wording: 0 _abs ids, 0 carry the 'not enough' wording, 0 do not.

## Arms - recall / MRR / NDCG (C500)

| arm | n | recall@1 | recall@5 | recall@10 | recall@50 | MRR | NDCG@10 | zeroHit |
|---|---|---|---|---|---|---|---|---|
| seq | 8 | 0.000 | 0.000 | 0.000 | 0.000 | 0.000 | 0.000 | 1.000 |
| score | 8 | 0.000 | 0.000 | 0.000 | 0.000 | 0.000 | 0.000 | 1.000 |
| density | 8 | 0.000 | 0.000 | 0.000 | 0.000 | 0.000 | 0.000 | 1.000 |
| tokenOr | 8 | 0.375 | 0.875 | 1.000 | 1.000 | 0.615 | 0.710 | 0.000 |
| vector | 8 | 0.750 | 0.750 | 0.750 | 0.750 | 0.750 | 0.750 | 0.000 |
| hybrid | 8 | 0.750 | 0.750 | 0.750 | 0.750 | 0.750 | 0.750 | 0.000 |
| rerank | 8 | 0.625 | 0.750 | 0.750 | 0.750 | 0.667 | 0.688 | 0.000 |

## Arms - all-evidence coverage (C500)

| arm | covered@1 | covered@5 | covered@10 | covered@50 |
|---|---|---|---|---|
| seq | 0.000 | 0.000 | 0.000 | 0.000 |
| score | 0.000 | 0.000 | 0.000 | 0.000 |
| density | 0.000 | 0.000 | 0.000 | 0.000 |
| tokenOr | 0.375 | 0.875 | 1.000 | 1.000 |
| vector | 0.750 | 0.750 | 0.750 | 0.750 |
| hybrid | 0.750 | 0.750 | 0.750 | 0.750 |
| rerank | 0.625 | 0.750 | 0.750 | 0.750 |

## Caliber difference: C500 vs C470

| arm | n(C470) | recall@5 | recall@10 | covered@5 | covered@10 | MRR |
|---|---|---|---|---|---|---|
| seq | 8 | 0.000 | 0.000 | 0.000 | 0.000 | 0.000 |
| score | 8 | 0.000 | 0.000 | 0.000 | 0.000 | 0.000 |
| density | 8 | 0.000 | 0.000 | 0.000 | 0.000 | 0.000 |
| tokenOr | 8 | 0.875 | 1.000 | 0.875 | 1.000 | 0.615 |
| vector | 8 | 0.750 | 0.750 | 0.750 | 0.750 | 0.750 |
| hybrid | 8 | 0.750 | 0.750 | 0.750 | 0.750 | 0.750 |
| rerank | 8 | 0.750 | 0.750 | 0.750 | 0.750 | 0.667 |

## Leakage audit

- gold session ids appearing in haystack content: 0 / 8
- question ids appearing in haystack content: 0 / 8
- answers present VERBATIM in the question text itself: 0 / 8
- answers present verbatim in their own haystack: 8 / 8 (by dataset design - that is where the evidence lives, not a leak)
- _abs ids: 0 . with not-enough wording: 0 . without: 0
- non-_abs with refusal wording: 0
- retrieval text is built ONLY from question.question; answer and answer_session_ids never enter the query.

## Arms - recall@10 by type (C500)

| arm | single-session-user |
|---|----|
| seq | 0.000 (n8) |
| score | 0.000 (n8) |
| density | 0.000 (n8) |
| tokenOr | 1.000 (n8) |
| vector | 0.750 (n8) |
| hybrid | 0.750 (n8) |
| rerank | 0.750 (n8) |

## Reproduce

node bench/longmemeval-control500.mjs
# smoke:  node bench/longmemeval-control500.mjs --limit 8 --out bench/results/control-smoke
# optional vector arms: node bench/longmemeval-control500.mjs --with-vector --vector-endpoint URL --vector-model M --vector-dim N

Outputs: bench/results/longmemeval-lmgate768-smoke.json (per-question rows per arm) and this .md. Vector arms used text-embedding-embeddinggemma-2 @ http://172.17.0.1:18099/v1, dim 768, topK 8, cache bench/.embed-cache-lmgate768. No paid services; new files under bench/results, existing results untouched.
