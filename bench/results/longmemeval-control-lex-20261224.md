# LongMemEval_S-500 offline retrieval control

Run: bench/results/longmemeval-control-lex-20261224 . 2026-12-24T15:46:44.920Z . 16s . git 4396ecc . dataset sha256 08d8dad4be43ee20... . n=500

## Metrics definition

- rank = 1-based position of the FIRST gold session (any answer_session_id) in the session-deduped returned order; null when absent.
- recall@K = P(rank <= K) - any-evidence hit. covered@K = mean of (golds in top-K) / |gold| - all-evidence coverage.
- Calibers: C500 (all 500) and C470 (non-_abs, 470). The _abs id marker defines the refusal split, not the answer wording: 30 _abs ids, 23 carry the 'not enough' wording, 7 do not.

## Arms - recall / MRR / NDCG (C500)

| arm | n | recall@1 | recall@5 | recall@10 | recall@50 | MRR | NDCG@10 | zeroHit |
|---|---|---|---|---|---|---|---|---|
| seq | 500 | 0.002 | 0.002 | 0.002 | 0.002 | 0.002 | 0.001 | 0.998 |
| score | 500 | 0.002 | 0.002 | 0.002 | 0.002 | 0.002 | 0.001 | 0.998 |
| density | 500 | 0.002 | 0.002 | 0.002 | 0.002 | 0.002 | 0.001 | 0.998 |
| tokenOr | 500 | 0.160 | 0.676 | 0.872 | 0.996 | 0.373 | 0.465 | 0.000 |

## Arms - all-evidence coverage (C500)

| arm | covered@1 | covered@5 | covered@10 | covered@50 |
|---|---|---|---|---|
| seq | 0.001 | 0.001 | 0.001 | 0.001 |
| score | 0.001 | 0.001 | 0.001 | 0.001 |
| density | 0.001 | 0.001 | 0.001 | 0.001 |
| tokenOr | 0.114 | 0.531 | 0.781 | 0.989 |

## Caliber difference: C500 vs C470

| arm | n(C470) | recall@5 | recall@10 | covered@5 | covered@10 | MRR |
|---|---|---|---|---|---|---|
| seq | 470 | 0.002 | 0.002 | 0.001 | 0.001 | 0.002 |
| score | 470 | 0.002 | 0.002 | 0.001 | 0.001 | 0.002 |
| density | 470 | 0.002 | 0.002 | 0.001 | 0.001 | 0.002 |
| tokenOr | 470 | 0.677 | 0.868 | 0.534 | 0.780 | 0.372 |

## Leakage audit

- gold session ids appearing in haystack content: 0 / 500
- question ids appearing in haystack content: 0 / 500
- answers present VERBATIM in the question text itself: 25 / 500 (e.g. gpt4_4929293a :: temporal-reasoning; gpt4_ec93e27f :: temporal-reasoning; gpt4_2487a7cb :: temporal-reasoning; gpt4_76048e76 :: temporal-reasoning; gpt4_2312f94c :: temporal-reasoning; gpt4_385a5000 :: temporal-reasoning; gpt4_0b2f1d21 :: temporal-reasoning; gpt4_6ed717ea :: temporal-reasoning; gpt4_70e84552 :: temporal-reasoning; gpt4_2d58bcd6 :: temporal-reasoning; gpt4_65aabe59 :: temporal-reasoning; gpt4_483dd43c :: temporal-reasoning)
- answers present verbatim in their own haystack: 159 / 500 (by dataset design - that is where the evidence lives, not a leak)
- _abs ids: 30 . with not-enough wording: 23 . without: 7 (0862e8bf_abs, 15745da0_abs, bc8a6e93_abs, 19b5f2b3_abs, 29f2956b_abs, f4f1d8a4_abs, 80ec1f4f_abs)
- non-_abs with refusal wording: 0
- retrieval text is built ONLY from question.question; answer and answer_session_ids never enter the query.

## Arms - recall@10 by type (C500)

| arm | single-session-user | multi-session | single-session-preference | temporal-reasoning | knowledge-update | single-session-assistant |
|---|----|----|----|----|----|----|
| seq | 0.000 (n70) | 0.000 (n133) | 0.000 (n30) | 0.000 (n133) | 0.013 (n78) | 0.000 (n56) |
| score | 0.000 (n70) | 0.000 (n133) | 0.000 (n30) | 0.000 (n133) | 0.013 (n78) | 0.000 (n56) |
| density | 0.000 (n70) | 0.000 (n133) | 0.000 (n30) | 0.000 (n133) | 0.013 (n78) | 0.000 (n56) |
| tokenOr | 0.929 (n70) | 0.910 (n133) | 0.600 (n30) | 0.842 (n133) | 0.949 (n78) | 0.821 (n56) |

## Reproduce

node bench/longmemeval-control500.mjs
# smoke:  node bench/longmemeval-control500.mjs --limit 8 --out bench/results/control-smoke
# optional vector arms: node bench/longmemeval-control500.mjs --with-vector --vector-endpoint URL --vector-model M --vector-dim N

Outputs: bench/results/longmemeval-control-lex-20261224.json (per-question rows per arm) and this .md. Offline lexical default; vector/hybrid arms not run. No paid services; new files under bench/results, existing results untouched.
