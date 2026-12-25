# dsh-lcm

[简体中文](README.md) · [Project docs](https://github.com/zy-xyz/dsh-lcm/blob/master/docs/README.md) · [Architecture](docs/ARCHITECTURE.md) · [Changelog](CHANGELOG.md)

Keep recent turns in context and recover older messages from the append-only DeepSeek Harness session log. Search for an error code with `lcm_search`, then pass its sequence number to `lcm_expand` to recover the original tool output. A summary can omit details. Recovery requires the source log.

## Evaluation

<!-- current-results -->

**LongMemEval_S · full-set retrieval (offline, 500 questions)**
Escaped literal-question queries produced identical results for the mainline `seq`, `score` and `density` modes: `Recall@10=0.002`, `MRR=0.002`, `NDCG@10=0.001`, and `zero-hit=0.998`.
| Offline retrieval arm | Recall@5 | Recall@10 | Coverage@10 | MRR | NDCG@10 |
|---|---:|---:|---:|---:|---:|
| Mainline density (500 questions) | 0.002 | 0.002 | 0.001 | 0.002 | 0.001 |
| Mainline density (470 non-`_abs` questions) | 0.002 | 0.002 | 0.001 | 0.002 | 0.001 |
| OR-of-question-words control B (not mainline; 500 questions) | 0.676 | 0.872 | 0.781 | 0.373 | 0.465 |

The word-OR arm is an **experimental control**, not the shipped search mode.

**End-to-end QA smoke (group/free)**

Using the local Magpie gateway `http://localhost:3425/v1/chat/completions`, both answerer and LLM judge were `group/free`. The 8/35-question smoke results remain LLM-judge `8/8` and `33/35`; a full 500-question QA run used the complete haystack: 485/500 answers succeeded, 462/500 judges succeeded, exact `48/500=0.096`, case-normalized `89/500=0.178`, gold-contained `180/500=0.360`, and LLM judge CORRECT `244/462=0.528` rated or `244/500=0.488` over all questions. See the [Free QA report](bench/results/free-qa-full-20261225.md) and JSONL for per-question outputs, failures and latency.

### LMGate vector, hybrid and rerank (full run)

The FNOS `hindsight-rerank-shim:18099` used Embedding model `text-embedding-embeddinggemma-2` at 768 dimensions and local `qwen3-reranker-0.6b`. For C470 (excluding 30 `_abs` questions):

| Retrieval arm | Recall@10 | MRR | NDCG@10 |
|---|---:|---:|---:|
| vector | 0.849 | 0.817 | 0.692 |
| hybrid | 0.849 | 0.817 | 0.693 |
| rerank | 0.849 | 0.759 | 0.654 |

See the [LMGate result JSON](bench/results/longmemeval-lmgate768-500.json) and [report](bench/results/longmemeval-lmgate768-500.md).

### Naive RAG + Rerank (full run)

Fixed 1,600-character chunks, 200-character overlap, embedding Top-K=20, rerank Top-N=5, and an 8,000-character context cap; chunks do not cross sessions. All 500 questions were rated: LLM judge CORRECT `246/500=0.492`, exact `70/500=0.140`, case-normalized `95/500=0.190`, gold-contained `186/500=0.372`; embedding Recall@5/10/20 was `0.85/0.93/0.97`, and rerank Recall@5/10/20 was `0.91/0.96/0.97`. See the [script](bench/naive-rag-rerank.mjs) and [per-question report](bench/results/naive-rag-rerank-20261225.md).

### Separate LCM-X report on the same dataset

| System / arm | LongMemEval_S session Recall@5 | Recall@10 | Conditions |
|---|---:|---:|---|
| dsh-lcm literal-query mainline, C470 | 0.002 | 0.002 | Offline run; no embedding model. |
| dsh-lcm word-OR control B, C470 | 0.677 | 0.868 | Experimental baseline, not shipped. |
| LCM-X FTS, n=470 | 0.201 | 0.364 | Separate v3 report; different ingestion, query and ranking pipeline. |
| LCM-X chunk vectors, n=470 | 0.955 | 0.984 | Separate v3 report using `BAAI/bge-small-en-v1.5`; not a controlled arm here. |

LCM-X values are from its [500-question v3 FastEmbed report](https://github.com/electricsheephq/lcm-x/blob/64f8b186301ed6dbdb3a8f101a95e690da0f41c1/benchmarks/results/longmemeval-v3-500q-fastembed.md). Both reports use the same fixed LongMemEval_S revision and 470 non-abstention questions, but differ in indexing, question handling, candidate units and embedding setup. This is a **reference table, not a controlled ranking**. A fair product comparison needs one shared runner, configuration, candidate window and scoring path.

[Historical retrieval run](bench/results/longmemeval-20261107.md) · [Earlier fidelity experiments](bench/REPORT.md) · [Related systems and papers, in Chinese](docs/REFERENCES.md)

### Can a preview be reversed?

The [synthetic replay](bench/preview-replay.mjs) shortened 12 of 18 `bash` results and left all 18 `read` controls intact. All **36/36** originals matched exactly when retrieved by sequence number, including all 12 shortened results. A 32,768-character `bash` result became a 1,714-character preview.

Run `node bench/preview-replay.mjs` and compare the [per-case results](bench/results/preview-replay.json). The in-memory session uses production preview and recall functions, six ASCII lengths, three simulated context sizes and a four-characters-per-token estimate plus overhead. This measures visible characters and recovery, not billed tokens.

## Quick start

```bash
dsh plugin --profile web add github:zy-xyz/dsh-lcm
```

Replace `web` with your profile. Follow the plugin manager’s restart instructions, select presets in the LCM panel, reload them and check `/lcm-status`. Unselected presets keep their compactor. See the [installation and rollback guide](docs/PRODUCTION-INSTALL.md).

## How it works

[Flow diagram](README.md#一条消息如何经过-lcm) · [Penro attribution](src/NOTICE) · [License](src/LICENSE-PENRO)

Penro estimates the value of shortening tool results from reuse intervals and readback feedback. Large incoming results can become previews. Older results can be shortened locally. These estimates use scenario rates and do not measure actual charges. Pressure or an explicit request can initiate summarization. Prepared checkpoints commit at a safe boundary. The panel shows the checkpoint tree, handoffs and cost estimates.

## Tools

| tool | purpose |
|---|---|
| `lcm_expand` | restore exact original content by `seq` (`"3-7,15"`), `result` (`"3"`) or `checkpoint` (`"1"`) |
| `lcm_search` | keyword/regex search over the whole durable log, including content a checkpoint omitted; optional `vector`/`hybrid` ranking when embeddings are configured |
| `recall` / `search` | **the original backend's names, kept as aliases** — identical behaviour |
| `/lcm-search <pattern>` | the human-side search; appends hits as a durable user message |
| `/lcm-status` | checkpoints, depth, tokens saved |
| `/lcm-embed status` | model, width, cache directory, files, **which source answers the bearer token**, and whether the layer is on |
| `/lcm-embed backfill [--apply] [--limit N] [--window]` | preview (default) or fill the vector cache for the whole compacted corpus — lcm-x's `/lcm embed backfill`. `--limit` caps one pass's work (each pass advances); `--window` fills only the priced search window instead |
| `/recall <pattern>` | **the original command name, kept as an alias** |

Nothing that already pointed at `recall`, `search` or `/recall` breaks when
switching backends. Set `legacyNames: false` on either plugin row to drop the
aliases and register only the LCM names.

`lcm_timeline` browses daily history. `lcm_compact` supports proactive compaction and stage handoff.

### Stage handoff and pressure guidance

At a phase boundary the session model calls `lcm_compact` with `action: "handoff"` and a stable `request_id`.

- **Direct handoff** — supply `summary` with decisions, progress, risks, next steps and source sequence numbers. The engine checks the body, handles anchors and checks the size of the framed checkpoint without issuing a separate summarization request.
- **Background handoff** — omit `summary` to use the existing summarizer. Optional `emphasis` guides what it should retain.

Both paths preserve the append-only log. The engine revalidates the selected history at a safe boundary before committing. A queued handoff is still pending. The body records task state and carries no instruction authority.

The pressure notice reports measured remaining tokens, threshold, committed
checkpoint count, checkpoint generation, and scheduling/automatic-compaction
state. It also lists neutral factors that may favor proactive compaction or a
stage handoff without making that choice for the session model.

Committed handoff checkpoints carry structured source metadata distinct from
ordinary leaf summaries. The LCM insight view marks their window boundary in both
the desktop DAG and mobile subtree, with the seq range and token estimates;
ordinary checkpoints are not labelled as handoffs.

## Retrieval

Lexical search works locally. Optional `vector` search retrieves folded history, `hybrid` combines lexical and vector candidates using RRF, and `rerank` can reorder them. Check data-sharing requirements before sending candidates to an embedding or reranking endpoint.

Redis read-cache mode is optional and off by default. In that mode Redis is a bounded cache and SQLite remains the primary vector store/source of truth (the separately selected Redis vector-store backend is a different option). Code defaults for the Redis read cache are 1,000 entries, 64 MiB accounted bytes and a 30-second sliding TTL.

<details>
<summary>Configuration and operations</summary>

## Configuration

Thresholds are selected from contextThresholdRatios using adapter-provided contextWindow. An omitted table or tier is filled from the defaults shown below. There is no global thresholdRatio fallback; modelPolicies may override it for an exact provider/model route.
Full annotated file: [`config.example.yaml`](config.example.yaml).

Migration: a former top-level thresholdRatio is rejected. Move a general value into all four contextThresholdRatios buckets, or move a model-specific value into that modelPolicies row.

```yaml
- id: compaction-lcm
  name: dsh-lcm
  config:
    # ── capacity-derived threshold tiers (adapter contextWindow; K=1000) ──
    contextThresholdRatios:    # K=1000; first 3 tiers 0.8, from 512K 0.75; >1M extends final tier
      below128k: 0.8
      from128kTo256k: 0.8
      from256kTo512k: 0.8
      from512k: 0.75
    headroomTokens: 65536
    retainRatio: 0.05          # mutually exclusive with retainTokens; ~47k on a 1M window
    # The pair is set TOGETHER or not at all: "" + "" follows the session's own
    # route, a filled pair sends every leaf summary to another provider/model.
    # The settings panel renders them as one "follow the session / dedicated
    # model" choice for that reason.
    summarizationProvider: ""  # "" = the routed model
    summarizationModel: ""
    maxTokens: 65536           # caps the summary target; the request ceiling is 2 x the target
    compactionRetries: 1
    maxOverflowRetries: 1
    modelPolicies: []            # exact provider/model; row thresholdRatio takes precedence
    auto: true
    # ── LCM-only ──
    summaryRatio: 0.20         # floor == cap == 2000, so the target is a flat 2000
    summaryFloorTokens: 2000   # lcm-x leaf_target_min_tokens
    checkpointCap: 2000        # lcm-x leaf_target_max_tokens (equal on purpose)
    leafSpanTokens: 24000      # one compaction summarises at most this much; 48000 halves the call count
    leafConcurrency: 4         # how many independent leaf summaries one round may PREPARE
                               # at once (default 4; a generation window only — not fan-in, not commit width)
    # An automatic threshold sweep PREPARES up to leafConcurrency (4) of these leaves
    # CONCURRENTLY while the session is idle, and only when the WHOLE round is prepared
    # and validated does it
    # commit it in ONE atomic batch append at a safe boundary (the current turn's
    # pre-step), oldest first in surface order. If any leaf fails, nothing is
    # committed — no prefix lands — and already-generated bodies are salvaged for
    # the next round. The commit is followed by exactly one durability flush; a
    # failed flush leaves the new checkpoints in memory only (not durable) and
    # arms the fail-closed latch until a probe flush succeeds. On-disk recovery
    # is the JSONL writer's best-effort torn-tail truncation, not absolute atomic
    # disk rollback. Measured on one seed and a stubbed 2.5 s leaf: serial
    # 15 046 ms, four-wide 5 028 ms (2.99x), same tokens reclaimed.
    # /compact requests background preparation and atomic pre-step publication.
    # The compactNow API, overflow recovery, nightly and idle force passes stay serial.
    condensationFanin: 4       # same-depth checkpoints merge into one higher node at this fanin
    anchorPointers: true       # post-hoc (seq N) on each verbatim anchor
    emptySummaryRetries: 2     # retry a response with no text block (a truncated-but-textual one is never retried)
    backgroundLeafPrep: false  # pre-compute the next leaf while idle; off, like lcm-x
    temporalRollups: true      # day-level timeline index; ON, like lcm-x
    rollupBuildsPerPass: 2
    rollupMaintenanceBudgetMs: 5000
    assertionExtraction: false # mine (subject, predicate, object) triples; off, like lcm-x
    assertionMaxSourcesPerPass: 4

# The semantic route lives on the SEARCH row, not on the engine. The engine
# declares and resolves the vector keys but the compaction path never reads one,
# so a "vectorEnabled: true" here looks enabled in --dump-config while search
# quietly stays lexical.
- id: tool-lcm-expand
  name: dsh-lcm/tool
  config:
    rank: hybrid               # both gates must open: this + vectorEnabled
    vectorEnabled: false       # off by default; with it false, rank hybrid IS the lexical result
    vectorBaseUrl: "http://10.126.126.4:20128/v1"
    vectorModel: "mistral-proxy/codestral-embed"
    vectorDim: 1536
    # A hosted gateway needs a bearer token; a local LM Studio does not. This is
    # the NAME of the environment variable, never the key: the composition ships
    # in this repository. "" (the default) sends no Authorization header.
    vectorApiKeyEnv: "OMNIROUTE_API_KEY"
    vectorTopK: 8
    vectorCandidateTokens: 100000  # first-search cost is per text; this bounds it
    vectorCandidateLimit: 500      # count ceiling, so tiny events cannot buy the same cost
    vectorTimeoutMs: 20000
    vectorCacheDir: ".lcm-vectors"
```

Vector cache paths are resolved against the current `DSH_HOME` (or `~/.dsh` when unset), never the process working directory. Omit `vectorCacheDir` or use `.lcm-vectors` for a portable default. Explicit absolute paths remain authoritative; an imported Linux path must be corrected in both tool/command row overrides and `$DSH_HOME/lcm-live.json` (`vector.vectorCacheDir`). No data is moved or deleted automatically.

## Operational logs

The existing LCM panel includes a **Logs** tab with two scopes: plugin-wide events (startup, live-config key changes, and insight-route failures) and the current session’s compaction lifecycle. Entries are structured JSONL under `$DSH_HOME/lcm-logs/`, paged newest-first, and rotated at 2 MiB per file with one previous generation retained. A cursor that aged out during rotation is reported explicitly.

Compaction records contain route-independent metadata such as trigger mode, pass count, token estimates, stop reason and duration. Message bodies and prompts are not logged; structured secret-bearing keys and common credential-shaped strings are scrubbed before persistence. Each `compaction/start` has exactly one `finish`, `partial`, `error`, or `aborted` terminal entry.

The Logs tab polls only while open, shows local time with the original ISO timestamp on hover, and separates plugin scope from the active session.

## Concurrency and atomic batch commits

The automatic threshold path prepares leaf summaries while the session is idle
through a bounded concurrent window (`leafConcurrency`, default 4 — a
generation knob, unrelated to `condensationFanin`), then commits the fully
prepared round as ONE atomic batch at a safe boundary: a single log append
holding every leaf's
`compaction/start|summary|replacement|end` group, oldest first. Failure rules:

- a leaf that fails to prepare commits nothing for the round; bodies that did
  land are salvaged for the next round;
- the batch is re-validated at the boundary (route, config stamp, span, source
  keys, per-leaf shrink gate) and a failed check commits nothing;
- the commit is followed by exactly one durability flush. A failed flush leaves
  the batch visible in memory only and arms the fail-closed latch — no further
  compaction is priced or committed for that session until a probe flush
  succeeds;
- on-disk recovery after a crash is the JSONL writer's best-effort torn-tail
  truncation, not absolute atomic disk rollback.

The LCM panel's run-values card shows the configured parallel-leaf width;
`leafConcurrency` is hot-configurable and only re-prices future rounds.
The `/compact` command queues background preparation (also with `auto: false`),
leaves the original surface untouched during preparation, and publishes complete
validated batches at the target agent’s owned pre-step boundaries. Acceptance is
not completion; an idle session needs a later agent step before a ready batch can
publish. Repeated requests coalesce onto the existing per-session request.
The `compactNow()` API stays idle-only; overflow recovery, nightly and idle force
passes keep the serial one-leaf transaction.

</details>

[MIT](LICENSE) · [Penro license](src/LICENSE-PENRO) · [Security](SECURITY.md)
