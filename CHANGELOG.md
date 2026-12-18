# Changelog

## 0.43.9 — 2026-12-18 — admit the full DSH 0.3 line

- Widen DSH peer dependency ranges to admit all prereleases and stable releases in the 0.3 line, including future RC updates, while retaining prior 0.2 compatibility where supported.
- Replace the per-RC compatibility whitelist with a major-line compatibility test.

> Version entries describe `package.json` version snapshots found in Git history. Dates on reconstructed entries are commit dates, not verified publication dates; neither a commit subject nor branch membership proves an npm release. The commit titled `0.4.0: optional vector recall layer, off by default` (`48b3bbb`) left `package.json` at `0.3.0`; the next observed package version is `0.4.1`.

## 0.43.8 — 2026-12-18 — hot Redis cache limits

- Add live-configurable per-identity Redis read-cache entry and accounted-byte limits plus sliding TTL (`vectorRedisMaxEntries`, `vectorRedisMaxBytes`, `vectorRedisTtlMs`). The source defaults remain 1,000 entries, 64 MiB and 30 seconds; profile overrides are separate (see the README).

## 0.43.7 — 2026-12-18 — persist Redis mode and credential settings

- Add `vectorReadCache` and `vectorRedisCredential` to LCM live configuration so the Redis read-cache mode and its DSH credential reference can be persisted in the profile overlay. Entry/byte limits and TTL become live-configurable in 0.43.8.

## 0.43.6 — 2026-12-18 — resolve Redis authentication through DSH credentials

- Resolve the Redis connection credential through the DSH credentials service and use the same reference setting across engine, tool and command configuration.

## 0.43.5 — 2026-12-18 — Redis cache, vector storage and async compaction

- Commit `b53891c` bumps the package from `0.43.4` to `0.43.5` and adds the bounded Redis read cache, optional Redis vector storage with explicit SQLite snapshot migration, and asynchronous compaction work. These are commit-history facts, not evidence of registry publication.

## 0.43.4 — 2026-12-14 — admit verified DSH RC2 APIs

- Extend the peer compatibility range and runtime fixtures for the verified DSH 0.3.0-rc.2 APIs; this does not claim compatibility with stable DSH 0.3.0.

## 0.43.3 — 2026-12-14 — asynchronous /compact and threshold defaults

### Changed

- The LCM-owned `/compact` command accepts background preparation while an agent is busy and publishes complete validated batches at owned pre-step boundaries. The underlying `compactNow()` API remains idle-only.
- Disable the stock compact command in both Host and dynamically resolved preset scopes; resolve the target agent’s scoped compaction provider when dispatching.
- Accepted preparation is independent of the transient UI request signal, drains all compactable ranges, and records source-command provenance on durable compaction events.

### Fixed

- Fill omitted `contextThresholdRatios` tables or tiers with `0.8 / 0.8 / 0.8 / 0.75` during configuration resolution, including Loader validation and simplify roundtrips.
- Keep manual requests functional with automatic compaction disabled; close unavailable, invalidated, failed and disposed requests without orphaning jobs or replaying failed durability batches.
- Bound unexpected preparation failures, reject late stale-runner results, and permit durability recovery before a fresh manual request.

## 0.43.2 — 2026-12-13 — context thresholds, Redis vector backend, and DSH RC1 compatibility

Adds capacity-tiered compaction thresholds, an opt-in Redis vector-store/read-cache prototype with SQLite and cache-off defaults, and compatibility support scoped to DSH 0.3.0-rc.1. Migration remains explicit; no data or configuration is migrated automatically. RC1 support is not a claim of compatibility with stable DSH 0.3.0. Commit `99c958d` is reachable from branch `release/lcm-redis-threshold-rc1`; branch membership is Git history, not evidence of a published package.

### Added

- Four context-capacity threshold tiers: 0.8 below 512K and 0.75 from 512K upward.
- Optional Redis vector storage and bounded read cache; both remain disabled by default.
- DSH 0.3.0-rc.1 tool/session compatibility adapters.

### Verified

- Combined suite: 937 passed, 2 skipped (939 total).
- DSH 0.3.0-rc.1 runtime fixtures: 2 passed.

## 0.43.1 — 2026-12-13 — replay-safe compaction and refusal receipts

- Keep prepared background compaction live across inbox wakes (`cb8e26c`, 2026-12-11); harden journal replay before append and add metadata-only refusal receipts for stale or non-shrinking work (`e30f58f`, 2026-12-13). Both commits carry package version `0.43.1`; the dates are Git commit dates, not separate publication claims.

## 0.43.0 — 2026-12-11 — atomic batch commits for automatic threshold compaction

The automatic threshold sweep now prepares a whole round of same-depth leaf summaries while the session is idle through a bounded concurrent window (`leafConcurrency`, default 4) and commits the fully prepared, fully validated round in ONE atomic batch append at a safe boundary (the current turn's pre-step), instead of committing leaf by leaf. Preparation never touches the surface; a failed leaf commits nothing for the round and generated bodies are salvaged. The commit is followed by exactly one durability flush; a failed flush leaves the batch in memory only and arms the fail-closed latch until a probe flush succeeds. On-disk recovery after a crash remains the JSONL writer's best-effort torn-tail truncation — not absolute atomic rollback. Manual /compact, overflow recovery, the nightly pass and the idle force pass stay serial. The LCM panel's run-values card shows the configured parallel-leaf width.

### Added

- Atomic whole-round batch commit for the automatic threshold path: a single `session.append` carrying every leaf's `compaction/start|summary|replacement|end` group, re-validated at the boundary (route, config stamp, span, source keys, per-leaf shrink gate).
- LCM panel run-values chip for the configured parallel-leaf width (`leafConcurrency`).

## 0.42.0 — 2026-12-08 — operational logs in the LCM panel

The existing LCM panel adds a Logs tab with separate plugin-wide and current-session feeds. Structured JSONL records live under `$DSH_HOME/lcm-logs/`, rotate at a bounded size, and expose newest-first cursor paging; the reader reports when a cursor aged out during rotation. Compaction starts now have exactly one terminal event (finish, partial, error, or aborted), so a stalled start is distinguishable from work still in progress.

Credential-shaped text is scrubbed before persistence, structured secret-bearing keys are dropped, and tests run with per-process temporary DSH homes rather than the operator profile.

### Added

- Plugin startup, live-config key changes, insight-route failures, and compaction lifecycle events in the structured log feed.
- A fourth LCM panel tab with plugin/session scope, paging, polling while open, local-time display, readable session labels, and explicit rotation/error states.
- Bounded JSONL rotation, scope-separated stores, cursor-expiry signaling, and secret scrubbing.

### Fixed

- Pair every compaction start with one terminal event, including empty-plan, abort, and thrown exits.
- Isolate the test suite from the real `$DSH_HOME` and bound log reads/writes.

## 0.41.0 — 2026-12-08 — shared compaction passes and usage you can verify

Manual `/compact` and automatic sweeps now share one plan → summarize → ordered-commit loop; each entry keeps its own stop policy, and manual batches finish the work they have already admitted. The insight view adds provider-reported usage coverage, a clearly labelled observed-field subtotal, and event-clock percentiles in seconds. Missing cache-write and price metadata remain explicitly unknown; nothing is presented as a complete bill without all required fields.

The LCM panel now places live engine values and usage status up front, distinguishes full-session from recent-window counts, uses purpose-specific charts, and keeps unknown values unavailable rather than drawing them as zero. Sortable tables and collapsible cards retain keyboard access.

### Fixed

- Honour both `{ value }` and `{ stop }` policy results when a compaction pass has no range.
- Keep App usage and wall-clock statistics aligned to each session’s recent 30-checkpoint window; session detail remains full-history.
- Report wall-clock durations in seconds, with millisecond-scale commits displayed in milliseconds.

## 0.40.0 — 2026-12-07 — parallel leaf preparation and paired summarization settings

- The README documents the automatic sweep's up-to-four concurrent leaf preparations followed by oldest-first commits; manual `/compact`, overflow recovery, nightly and idle-force passes remain serial. It also explains that `summarizationProvider` and `summarizationModel` form one follow-session/dedicated-model choice. The commit records a one-seed stub measurement of 15,046 ms serial vs 5,028 ms four-wide (2.99×); it is not an npm publication claim.

## 0.39.0 — 2026-11-17 — the structure view says which boxes are still in the window

A checkpoint is not context. A root checkpoint still stands on the surface and its kept
tokens come out of the window; a child was folded into its parent and takes no room at
all. Both were drawn the same way, so the one question the graph exists to answer — what
is in the context window right now — could not be read off it.

Roots (depth 0) now carry a solid left edge at full opacity; absorbed nodes drop to 45 %
with their track and fill at 30 %. The state is also in each node's `aria-label` and in
the selected-node detail row, and the legend sits OUTSIDE the scroll container so the two
states stay visible while the graph scrolls. A dash pattern was not an option: it already
means "degraded" on this graph (0.32.0), and opacity alone is easy to miss on a 118x26 box.

## 0.38.0 — 2026-11-15 — the panel becomes a control surface, and stops costing 16 s to open

Two things the sidebar panel could not do: change anything, and open quickly.

### Added — a live config tab (`src/live.js`, `POST /lcm-insight/config`)

The engine row and the tool/command rows are separate Cordis rows with separate
configs, both resolved once at load. Resolved configs are read as `cfg.key` at
decision time everywhere, never destructured at construction, so swapping the
resolved object in place is the whole mechanism — no row reload, no restart.

56 keys are editable, 24 of them with a note saying what changing them at runtime
means. Two-phase commit: every touched row dry-runs through its OWN resolver first,
and only when all accept is the overlay written and the commits fired. A refused
value changes nothing, rather than leaving the process half-patched with a file
holding a value no row accepted.

`retainRatio` and `retainTokens` are mutually exclusive in the resolver and the
merge is where both can end up present (patch file says one, the panel saved the
other), so `mergeCompactionConfig` deletes the loser — otherwise switching from
ratio to tokens from the panel was impossible: the merge produced both and the
resolver threw.

Edits persist to `~/.dsh/lcm-live.json` and every row merges its slice before
resolving, so a panel value is also what a freshly booted process starts with.

`legacyNames` is the one key that still needs a restart: the aliases are chosen at
tool registration. The panel says so on that field.

### Changed — the report cache survives the process (`src/insight.js`)

Measured on this profile: 279 logs / 325 MB cost **16.8 s** to fold from cold,
because every open re-inflated and re-parsed the whole corpus. The report is what
`analyzeSession` already returns — a few hundred bytes, 0.3 MB for the profile — so
it is now persisted to `~/.dsh/lcm-insight-cache.json` and validated per entry
against the log's mtime.

| scenario | before | after |
|---|---:|---:|
| first open after a restart | 16.8 s | **1.6 s** |
| open while the host holds the live session | 1.4 s per poll | **12 ms** |
| open with the cache warm | 99 ms | 12 ms |

The live session is the one entry that never stops invalidating: 22 MB, rewritten
on every turn. It is now analysed from `session.log` in memory (86 ms) instead of
its file (636 ms), keyed by `log.length` rather than mtime.

Two guards, both measured:

- A 30 s floor between disk re-analyses of the same log. Without it one panel open
  cost 1.4 s per 5 s poll, because the live session's mtime moves constantly.
- The sweep yields to the event loop per session. A tight loop froze the whole host
  for **6.1 s** — not a slow panel, a stopped dsh. Per-session yielding brings the
  longest stall to 1.5 s, which is one big log's own inflate cost.

Titles are cached by projection mtime (99 ms → 0 on hit), entries whose log is gone
are pruned on load, and `analysedAt` is never persisted: a timestamp from an earlier
run would suppress the first refresh of a session that changed while dsh was down.

### Added — prewarm at row activation

The first open after a restart no longer pays the cold sweep at all: `warmReports`
folds the corpus one session per macrotask right after the routes register. Measured
15.5 s in the background, longest stall 1.5 s, and the panel's first open is then
**45 ms**. Combined with the persisted cache this is the last cold sweep a machine
pays unless the corpus grows.


## 0.37.1 — 2026-11-14 — exponential backoff for vector retries

- Retry transient vector requests up to three times with exponential backoff.

## 0.37.0 — 2026-11-14 — failure-matched vector retries and manual refresh

- Match retries to the vector request failure and add a manual refresh action to the panel.

## 0.36.0 — 2026-11-14 — bounded vector batches and concurrency

- Use batches up to the endpoint limit of 256 with concurrency 4; keep truncation handling unchanged.

## 0.35.0 — 2026-11-14 — vector request ceiling is per request

- Apply the vector timeout/token ceiling per request rather than per text, fixing the incorrect scaling behavior.

## 0.34.1 — 2026-11-14 — honor the resolved vector switch

- Read the resolved `vectorEnabled` setting in the insight view instead of the raw configuration key.

## 0.34.0 — 2026-11-14 — scale vector timeout with batch size

- Treat `vectorTimeoutMs` as a per-text allowance and scale the total request ceiling with batch size.

## 0.33.0 — 2026-11-14 — per-session embedding coverage

- Report corpus, embedded and pending vector counts per session in the insight panel.

## 0.32.0 — 2026-11-14 — render context as a node-link graph

- Replace the indented context list with a node-link graph.

## 0.31.0 — 2026-11-14 — align the graph with DSH context styling

- Adopt host typography/tokens, a unified easing curve and staggered graph drawing.

## 0.30.0 — 2026-11-14 — pair the sidebar entry with its panel

- Register the sidebar entry and panel as a pair, supplying all three required sidebar keys.

## 0.29.0 — 2026-11-14 — move the report to a View tab

- Place the report in a View tab beside the timeline and context views, rather than a sidebar panel.

## 0.28.0 — 2026-11-14 — keep the panel as the sole surface

- Remove the duplicate client surface and restore the panel component as the single insight surface.

## 0.27.1 — 2026-11-14 — identify checkpoints by replacement sequence

- Key a checkpoint by its replacement message sequence, not the summary message sequence.

## 0.27.0 — 2026-11-14 — open on the summary and show context as a tree

- Make the summary the panel's initial view and represent context as a tree.

## 0.26.0 — 2026-11-14 — float the statistics window

- Make the statistics window float and resolve its own session context.

## 0.25.1 — 2026-11-14 — register the client bundle under the package name

- Correct the client bundle registration name to match the package.

## 0.25.0 — 2026-11-14 — move the insight panel into dsh-lcm

- Add the insight panel to this package and place its compact readout in the Session header.

## 0.24.0 — 2026-11-14 — close audit gaps and add a rollup reader

- Close gaps found by an independent audit, wire idle leaf-preparation promotion, and add a reader for timeline rollups.

## 0.23.1 — 2026-11-14 — fix a shipped default rejected by its schema

- Correct configuration defaults and validation so the shipped default passes its own schema and the engine loads.

## 0.23.0 — 2026-11-14 — validate rollup chronology and replace stale entries

- Reject rollup bodies that are not chronological and replace an existing rollup instead of appending duplicates.

## 0.22.1 — 2026-11-14 — size the sweep target from its budget

- Derive the sweep target from the available budget while retaining the 24,000-token leaf span.

## 0.22.0 — 2026-11-14 — make the sweep budget fit its target

- Correct threshold-sweep budget configuration so the budget can hold the target it is asked to reach.

## 0.21.2 — 2026-11-14 — retry truncated summaries with a larger ceiling

- Increase the request ceiling on a truncated response, matching the existing escalation for empty responses.

## 0.21.1 — 2026-11-14 — read the real Session shape in background passes

- Fix rollup and assertion passes that referenced a property absent from real `Session` instances.

## 0.21.0 — 2026-11-13 — stop a sweep when it reaches its target

- Stop threshold sweeps on the configured target as well as on the time limit.

## 0.20.1 — 2026-11-13 — make rollup and assertion passes produce files

- Fix the background rollup and assertion passes so they write their expected output.

## 0.20.0 — 2026-11-13 — a fixed 2 000-token leaf target, like the reference

Asked why the Hermes machine spends longer compacting and removes more per pass,
with both sides on defaults. Measured `~/.hermes/lcm.db` and found the answer: the
two defaults are not the same number.

```python
# lcm-x config.py:1487-1489
leaf_target_ratio: float = 0.20
leaf_target_min_tokens: int = 2_000
leaf_target_max_tokens: int = 2_000    # floor == cap

# engine.py:386
return min(cap, max(floor, int(source_tokens * ratio)))
#    = min(2000, max(2000, span*0.2)) = 2000, the ratio can never win
```

So every reference leaf summarises to exactly 2 000 tokens regardless of input.
Ours scaled at 12%, which keeps proportionally MORE the bigger the span:

| span | target before | target now | ratio before | ratio now |
|---:|---:|---:|---:|---:|
| 24 000 | 2 880 | 2 000 | 8.3:1 | 12.0:1 |
| 57 000 | 6 840 | 2 000 | 8.3:1 | 28.5:1 |
| 157 000 | 16 384 | 2 000 | 9.6:1 | 78.5:1 |

### Changed — `summaryRatio` 0.12 → 0.20, `summaryFloorTokens` 512 → 2000, `checkpointCap` 16384 → 2000

Floor equal to cap collapses `clamp(span × ratio, floor, cap)` to one number, which
is exactly what `min(2000, max(2000, span × 0.20))` computes. Both constants are
commented as deliberately equal so the next reader does not "fix" a ratio that
cannot win.

Measured leaf sources in the reference DB: 22 at 10–24k, 58 at 24–50k, 32 at
50–100k, 18 at 100k+ (mean 56 981). Its longer wall clock follows from that input
size, not from a different budget — and a 24k span now compressing at 12:1 instead
of 8.3:1 is the other half of what the user noticed.

### Consequence worth naming

`summaryFloorTokens` is also the selector's span floor, doubled: with 2 000, a span
at or below 4 000 is refused because a 2 000-token summary cannot shrink it below
half. That is a real behaviour change for small sessions — two fixtures pinned the
old floor explicitly (the sweep clocks test and the model-switch test), because both
measure something other than the floor and a 4 000-token fixture leaf would
otherwise be refused before the thing under test ran.

Tests: 305, one rewritten (D3 now asserts the flat target and that `maxTokens`
under it binds), two fixtures pinned.
## 0.19.0 — 2026-11-13 — the other three background passes, with lcm-x's switches

The previous entry added leaf preparation and said it was the only background pass
that matters. That was true for COMPACTION and false as an inventory: lcm-x runs
four background jobs, and three of them are now here with their switches copied
from `config.py`.

| pass | lcm-x switch | default | this engine |
|---|---|---|---|
| leaf preparation | `background_leaf_prep_enabled` | `False` | `backgroundLeafPrep` `false` |
| temporal rollups | `temporal_rollups_enabled` | **`True`** | `temporalRollups` **`true`** |
| embedding maintenance | `embeddings_enabled` | off | gated on `vectorEnabled` |
| assertion extraction | `assertion_extraction_enabled` | `False` | `assertionExtraction` `false` |

### Added — temporal rollups (on)

A checkpoint has no time semantics: its seq range says WHICH span it replaced, not
when the work happened. So "what did we do on the 11th" cannot be derived from the
DAG — it needs a view over a time slice. Day periods only; lcm-x also aggregates
week and month, which exist to keep a year queryable in one call, and `lcm_search`
over the whole log already does that here.

The store is a JSONL sidecar in `rollupDir`, not a session event. A rollup appended
to the log would become a surface node and be compacted again, growing the thing it
exists to compress. Staleness is computed, not stored: `rollupFingerprint` covers
the seqs and their token counts, so a day whose checkpoints were replaced by a
deeper one is rebuilt and a day that merely got older is not.

Bounds are lcm-x's: `rollupBuildsPerPass: 2`, `rollupMaintenanceBudgetMs: 5000`,
`rollupDailyTargetTokens: 5000`, `rollupDailyMaxTokens: 15000`.

### Added — incremental embedding maintenance (gated on `vectorEnabled`)

lcm-x schedules one bounded pass per corpus "active exactly when
`embeddings_enabled`". The gate here is the switch that already turns the semantic
route on, and the bound is `embedMaintenanceLimit` (64, two batches) so an idle
moment cannot become a full backfill competing with a live request.

It lives on the TOOL row, not the engine row, because the engine row deliberately
carries no vector keys — nothing in the compaction path reads one, so the row that
owns the embedding configuration is the only one that can decide this.

### Added — assertion extraction (off)

A checkpoint is prose; an assertion is the same fact as a triple with the seq it
came from. `parseAssertions` accepts a fenced JSON array, drops rows with a blank
field, and returns `[]` for anything unparseable rather than throwing — derived
data must not fail the pass that produced it.

Rows and the mined ledger are SEPARATE files. A checkpoint that yielded nothing is
a real answer, and recording it as a sentinel row would put a fake fact in the
store and surface it in every search; leaving the seq unrecorded would instead pay
a model call for the same nothing on every idle. So `markMined` writes to
`<session>.mined.jsonl` and `readAssertions` never sees it.

Bounds are lcm-x's: `assertionMaxSourcesPerPass: 4`,
`assertionTimeoutSeconds: 30` — stamped into an `AbortSignal.timeout` so a slow
model cannot hold the pass past its budget.

### Fixed while wiring it

- `resolveVectorConfig` renames its switch to `enabled` when it freezes the record,
  so a gate reading `resolved.vectorEnabled` would have been dead code that also
  logged nothing. The embedding pass reads `enabled`.
- `embedMaintenanceLimit` had schema validation but no runtime validation, so the
  two layers disagreed on every bad value. Both refuse now, which is what the
  shared-surface test exists to catch.

Tests: 295 → 305.
## 0.18.0 — 2026-11-13 — background leaf preparation, off by default

Answers a question the earlier notes got half-wrong: **lcm-x does have background
compression**, and it is a daemon thread called `lcm-leaf-prep`. It ships
**disabled**.

```python
# config.py:1494
background_leaf_prep_enabled: bool = False

# engine.py:2442 — the gate
if not getattr(self._config, "background_leaf_prep_enabled", False): return
leaf_prep.enqueue_after_turn(self, history)
```

The worker (`_LeafPrep._prepare_on`) selects the oldest leaf chunk, serialises it,
calls `summarize_leaf_chunk_with_rescue`, and stores the body. The foreground pass
then finds `leaf.prepared is not None` and promotes it without spending a call.
That is why a 60 s soft / 120 s hard budget is enough in the reference: the clock
only has to pay for the leaf the background has not computed yet.

### Added — `backgroundLeafPrep`, default `false`

Same shape here, with a narrower scope:

| | lcm-x | this engine |
|---|---|---|
| storage | SQLite, survives restarts, shared across conversations | in memory |
| trigger | `enqueue_after_turn` | `agent/status === idle`, and only below threshold |
| key | frontier + coverage digest + route fingerprint | `sha256(route, seqs, every body)` |
| default | `False` | `false` |

Memory instead of SQLite is deliberate: a restart just means the next crossing
pays a call, which is the behaviour every deployment had before this existed, and a
stale entry cannot outlive the process that computed it. Refusing to run over
threshold matters too — there a sweep is already owed, and pre-computing would
compete with the pass that is supposed to commit the leaf.

The key covers the route, the seq list, and a digest of every message body in the
span, so a rewritten or reordered surface misses instead of promoting a summary of
different text. `take` removes the entry: a checkpoint commits once, and a second
promotion would replace another span with the first one's summary.

A prepared body that could not shrink (at least as long as its span) is discarded
at prep time rather than cached — caching it would only convert a paid call into a
paid call plus a wasted slot.

### Note on the harness contract

`@deepseek-ai/dsh-compaction` declares exactly three abstract methods
(`compactIfNeeded`, `compactNow`, `compactRegion`) and no timer or scheduler, and
the two shipped engines register no interval. So dsh provides **no** background
compaction seam — an engine that wants one must own the trigger itself, which is
what `_continueOnIdle` (event-driven) and this prep pass (idle-driven) do.

Tests: 291 → 295.
## 0.17.0 — 2026-11-13 — lcm-x's two ratios, and a manual path that respects leaves

Three corrections, all found by comparing against the reference instead of
assuming basic's numbers were neutral.

### Changed — `thresholdRatio` 0.8 → 0.75

lcm-x's `context_threshold` (`config.py:1092`). On a 1M window this moves the
trigger from 800 000 to 750 000: 50 000 tokens of request headroom, bought back
by compacting slightly earlier. Measured on the macOS build session, the 0.8
setting left it at 97% of threshold across 20 sweeps in two days.

### Changed — `retainRatio` 0.16 → 0.05

Basic's 0.16 was inherited, never chosen, and it is the parameter that sets the
floor. The band arithmetic on a 1M window:

| ratio | verbatim tail | non-compactable floor | compactable band |
|---|---:|---:|---:|
| 0.16 (basic) | 149 514 | 250 055 | 499 945 |
| **0.05 (new)** | **46 723** | **147 264** | **602 736** |
| 0.026 (lcm-x's 24 000) | 24 296 | 124 837 | 625 163 |

0.05 sits between the two deliberately: twice lcm-x's tail, because this engine's
leaf summaries are coarser than lcm-x's chunked ones and more verbatim recent
context compensates — while still buying back 103 000 tokens of compactable band.

### Fixed — manual `/compact` sent the whole surface as one prompt

This is lcm-x's `compress(force=True)`, and `force` changes exactly one thing
there (`compaction.py:2250`): `if force or state.force_overflow:
state.budget.soft = 0.0` — the soft target exists for AUTOMATIC compaction. Leaf
selection is untouched, so a manual pass still walks
`_select_oldest_leaf_chunk(candidate_raw, leaf_chunk_tokens = 24 000)`. Only
`force_overflow` (a provider-refused request) takes the whole span in one call.

We had it backwards: the manual path passed a leaf cap of 0. Measured on the macOS
session at `seq 30477` — 2 506 nodes / 686 174 tokens in ONE call, capped at the
120-line anchor budget:

| | avg nodes | avg anchors | anchors per node |
|---|---:|---:|---:|
| leaf (≤120 nodes) | 39 | 104 | **2.67** |
| manual /compact | 1 727 | 120 | **0.07** |

36× fewer pointers back into the log, and 95% of the window consumed at 950k with
nothing left for output. The path is now a leaf loop under the hard clock, with
`retain 0` and the floor off — "compact what you can" is what the command means.

### Verified

`291/291` tests. Six assertions moved with the new ratios (the defaults test now
says lcm-x, not basic; the pressure formula, the `retainTokens` derivation, the
window matrix and the D2 audit row all carry the new numbers). The manual-path
test needed a RESOLVED config rather than `{ auto: false }`: the loop reads
`leafSpanTokens`, `condensationFanin` and `fullSweepMaxSeconds`, and a bare object
left them undefined so the second iteration selected seqs the first had removed.
## 0.16.0 — 2026-11-11 — an empty response escalates the ceiling, and a Chinese README

### Fixed — the empty-response retry repeated the request that had just failed

Measured across every checkpoint in this installation: 10 of 121 fell back to the
deterministic rung, and the rate was not uniform.

| span | checkpoints | fallback | rate |
|---|---:|---:|---:|
| ceiling pinned at the 4 096 floor | 22 | 6 | **27.3%** |
| ceiling above it | 99 | 4 | **4.0%** |

A reasoning backend bills hidden reasoning against the same completion budget, so
at 4 096 the thinking can consume all of it and the response finishes with zero
text. Retrying at the SAME ceiling reproduces that by construction — it is not a
sampling accident — which is what the ladder did: three full-price calls, then a
degraded body. The retry now doubles the cap on each attempt,

```
4096 -> 8192 -> 16384 -> 32768
```

capped at 32 768 (the number measured earlier: the same prompt with an explicit
32 768 finished with all six sections where the provider default cut it
mid-word). The first attempt still runs at the base ceiling, and the model stops
well short of it when it answers, so the happy path costs nothing extra.

The durable record now names the cap that actually produced the body rather than
the base one — `compaction/summary.maxTokens` is documented as "the generation
cap the summarize call sent", and after an escalation the base number would
under-report it.

### Added — `README.zh-CN.md`

A full Chinese README, not a translated header: every section of the English one
is present (the fidelity table, the configuration block including the sweep
clocks, the semantic-search section, the leaf-cost projection, the tools table,
install, design notes, limitations), with the measured numbers carried over
unchanged. Both READMEs now carry a language switcher, and the Chinese file is
in `files` so it ships.

Tests: 289 → 291. Two new ones pin the escalation ladder and the reported
ceiling; the property they protect is "an empty retry is a different request",
which is exactly what was missing.
## 0.15.1 — 2026-11-10 — conform to the awesome-dsh-plugin submission rules

Read `awesome-dsh-plugin/contributing.md` and checked dsh-lcm against every rule
it states. Four were not met; three are fixed here.

### Fixed — `@deepseek-ai/schemastery` was a dependency

The guide requires official `@deepseek-ai/*` packages to be
`peerDependencies`, because the harness already ships them and a second copy is a
version-skew bug waiting to happen. `schemastery` was the only one left in
`dependencies`; it is now a peer alongside the other seven, and `dependencies` is
empty. Verified it still resolves at runtime from the linked plugin to the
host's copy (`…/dsh/node_modules/@deepseek-ai/schemastery`).

### Fixed — the peer ranges silently excluded the next patch prerelease

This is the trap the guide calls out, and we were in it. node-semver admits a
prerelease only when some comparator sits on the SAME `major.minor.patch` tuple
and itself carries a prerelease tag, so `^0.2.2-0` accepted `0.2.2-rc.1` and then
rejected `0.2.3-rc.1` — an ERESOLVE for everyone on the next harness patch.

The ranges now enumerate tuples with an explicit prerelease tag on each:

```
>=0.2.2-0 <0.3.0-0 || >=0.2.3-0 <0.3.0-0 || >=0.2.4-0 <0.3.0-0 || >=0.2.5-0 <0.3.0-0
```

Verified: accepts the installed `0.2.2-rc.1`, the future `0.2.3-rc.1` /
`0.2.4-rc.1` / `0.2.5-rc.1` and the stable `0.2.5`, while still refusing
`0.1.7-rc.2` and `0.3.0-rc.1`. The test that guarded this previously only checked
the installed version and a stable, which is why the gap survived; it now probes
both future shapes and both refusals per peer.

### Added — `peerDependenciesMeta`, all `optional: true`

The established pattern among listed plugins, and it matters here: the harness
provides these through its own tree, so a profile that resolves them differently
should get a warning rather than a blocked install. Eight entries, one per peer.

### Added — the marketplace entry itself

`awesome-entry.yml` — the one file a submission is. Validated against the list's
own reader: category `session`, both locales present, single-line descriptions,
the English one quoted because it contains `: `, and the filename derived the way
their `slugFor()` derives it (`zy-xyz__dsh-lcm.yml`).

### Still open

- **The `dsh-plugin` GitHub topic** was missing and is now set on the repository.
- **No npm publish and no Release tarball.** The guide makes a `tarball` required
  only when the repo cannot be installed from source, and this one can: verified
  `dsh plugin --profile <p> add github:zy-xyz/dsh-lcm` installs 0.15.0 with the
  bundle manifest intact. A Release tarball would still cut the 1m51s
  build-from-source install.
- **Four stray scripts at the repo root** (`acon-after.mjs`, `acon-final.mjs`,
  `basic15.mjs`, `leaf-answer2.mjs`) are committed and referenced by nothing. A
  reviewer reads the repository, so they are noise.

Tests: 289, unchanged in count; the peer-range test gained the assertions above.
## 0.15.0 — 2026-11-10 — an idle continuation, so the clocks can be lcm-x's own

The soft target left a real gap: a sweep stops with the session still over
threshold, and the only thing that resumed it was the next `agent/pre-step` —
i.e. the operator typing something. lcm-x has no such gap, but not because it
compacts in the background: its `threading` work is embedding maintenance and
rollup, never `compress()`. What it has is a next turn.

### Added — `_continueOnIdle`

When the agent reports `idle` — the signal the base engine already trusts for
clearing `overflowRetries` — one more bounded pass runs through the SAME
automatic path, so every guard still applies: threshold, retained tail, span
floor, and its own two clocks. Nothing is mid-turn and no request is in flight,
so a compaction cannot race a live surface edit. An in-flight set keeps it to one
pass per session (a second would only re-measure the same surface and lose the
race), and a failure is swallowed into the debug log because there is no turn to
fail.

### Changed — the clocks go back to lcm-x's numbers

| key | 0.14.0 | 0.15.0 |
|---|---|---|
| `fullSweepMaxSeconds` | `600` | `120` |
| `fullSweepSoftSeconds` | `300` | `60` |
| `fullSweepReserveSeconds` | — | `10` |

600 was the workaround for having no continuation: the drain is 31 leaves at
17.3 s = 522 s, so one turn had to fit it. With the idle pass the same 522 s is
paid over a few turns of idle instead of one ten-minute block, and the ceiling
can be lcm-x's 120.

### Added — the third admission test, and the finalize reserve

`admit()` in the reference applies three tests before a call may START, and we
only had two of them:

```
usable_left = (t0 + hard - reserve) - now
if not progress and usable_left < 15:      stop   # even the first call
elif estimate > usable_left:               stop   # does not fit the hard clock
elif now + estimate > t0 + soft:           stop   # would cross the soft target
```

The missing one is the middle: `now + leafWall > usableDeadline`. Without it a
leaf could be admitted 5 s before the ceiling and run 17 s past it — the exact
failure the reserve exists to prevent. `usableDeadline` is now
`t0 + hard - reserve` with `fullSweepReserveSeconds` defaulting to 10, the
midpoint of lcm-x's `clamp(p90(finalize), 5, 20)`.

### Measured

| probe | result |
|---|---|
| three tests, soft 3 s / hard 6 s / reserve 1 s, 0.7 s per leaf | 3 leaves, 2 107 ms — stops on the soft target |
| reserve 2 s of a 4 s ceiling, 0.5 s per leaf | ≤ 4 leaves, inside 4 000 ms |
| idle hook, twice in a row | second call ignored (in-flight stays 1) |
| idle hook, full pass | 12 leaves, guard released afterwards |
| idle hook under threshold | 0 leaves, guard released, no throw |

Tests: 286 → 289.
## 0.14.0 — 2026-11-10 — the sweep gets a soft target, and the ceiling is sized by arithmetic

Reported symptom: "past 80% it barely compacts anything". The cause was
arithmetic, not a defect: one leaf spans 24 000 tokens and its checkpoint lands
at ~5 784, so a leaf reclaims 18 216. The floor is the system prompt (100 541)
plus the retained tail (149 514) = 250 055, so draining from the 800 000
threshold needs `(800 000 - 250 055) / 18 216 = 31` leaves. At the measured
17.3 s per leaf that is **522 s**, and the ceiling was **120 s** — about six
leaves. Every sweep therefore landed back at ~70% of the window, which is
indistinguishable from "it did nothing".

### Changed — the hard ceiling is 600 s, derived rather than picked

`fullSweepMaxSeconds: 120 → 600`. That is the 522 s drain plus one leaf of
slack. lcm-x's 120 is not comparable: it is their HARD ceiling with a 60 s soft
target, and their sweep continues on the next turn because a background pass
schedules one. Nothing does that here, so one turn has to reach the floor.

### Added — the soft target, and the estimate that makes it meaningful

lcm-x's `ForegroundBudget` has two clocks: `hard` bounds a call already running
(no budget can interrupt it) and `soft` decides when a call may no longer
START. Without the soft layer our deadline was a pure wall clock, so a 17 s leaf
admitted with 5 s left still ran and landed 12 s past the ceiling.

| key | default | meaning |
|---|---|---|
| `fullSweepMaxSeconds` | `600` | hard ceiling for the whole sweep |
| `fullSweepSoftSeconds` | `300` | stop STARTING leaves here; half the ceiling, the same ratio as lcm-x's 60 of 120 |
| `leafEstimateFloorSeconds` | `15` | floor for the measured leaf cost, lcm-x's `_THRESHOLD_FULL_SWEEP_MIN_CALL_SECONDS` |

The loop measures each leaf's wall and refuses to start another when
`now + leafWall > softDeadline`. The first pass is exempt: with nothing measured
yet, refusing it would mean never learning the leaf cost. The floor stops one
fast condensation pass from claiming its successor will also be fast.

Measured with a stub that sleeps 1.1 s per leaf, soft 10 s and hard 20 s:
**9 leaves, 9 916 ms**, stopping on the soft target. The hard ceiling alone
would have allowed ~18 leaves and 20 s.

Tests: 286, unchanged in count — the two new keys joined the config-surface
sample table and the sweep default test, which now states the arithmetic.
## 0.13.0 — 2026-11-10 — the backfill fills the CORPUS, and a capped pass advances

Two defects, both found by running the backfill against real sessions rather than
by reading code. The first is why the embedding layer looked "fully updated"
while it was not.

### Fixed — `backfill` only ever filled the search WINDOW

`embedCandidates` called `collectVectorItems` with the priced window
(`vectorCandidateTokens`, 30 000 shipped), so a backfill could only ever fill
the newest ~76 events of a session. The window then reported itself warm
(`candidates 76 / cached 76 / pending 0`) while the corpus was 4.0% covered:

```
会话              隐藏事件   已缓存   缺
1165f0e1-3c3       5180      167   5013
d7951a68-b17       4228       88   4140
TOTAL  13975  |  558  |  13417  |  4.0%
```

And the window ROLLS: events that leave it were never embedded at all, so no
amount of ordinary use would ever fill them.

The reference implementation's `/lcm embed backfill` selects every missing row
in the store and uses `--limit` only as a per-pass cap. `backfill` now does the
same: `scope: "corpus"` by default (every compacted content event, no token
budget), with `--window` opting back into the priced window for a cheap warm-up.
Both scopes still go through `collectVectorItems` and the same 4 000-character
slice, so the keys written are the keys a search reads.

### Fixed — a capped pass could never reach past the newest N

`--limit` was applied to the CORPUS before the cache was consulted, so every
pass selected the same newest N, found them all cached, embedded 0 and reported
the same `remaining` forever. Measured on a 5179-text session with `--limit 1000`:

```
round 1 | corpus 5179 | embedded 865 | remaining 4179
round 2 | corpus 5179 | embedded    0 | remaining 4179   <- stuck
```

4179 texts were unreachable by any number of re-runs. The limit now bounds the
WORK: uncached texts are collected newest-first and only the first `limit` are
attempted, so each pass advances and `remaining` strictly decreases.

### Added — the report says what the scope and the remainder are

`{ corpus, remaining, scope }` join the report, and the text prints
`corpus: N hidden text(s)` (the whole selection) next to `scanned: M` (what this
pass walked), plus a `remaining:` line that names the next step. Printing only
the second made a capped pass look like it had covered everything.

### Changed — the shipped source defaults name the endpoint that answers

`DEFAULT_VECTOR_BASE_URL` / `DEFAULT_VECTOR_MODEL` / `DEFAULT_VECTOR_DIM` still
named a LAN LM Studio serving a 4096-d model, which no longer answers. They now
name the OmniRoute endpoint the bundle rows already use (`codestral-embed`,
1536). A default pointing at a dead host is worse than one pointing at a host
that answers 401, because the 401 names the problem. The layer stays opt-in, so
no existing setup changes.

Tests: 285 → 286, including one that runs three capped passes and asserts all
eight texts are reached exactly once.
## 0.12.1 — 2026-11-10 — a third-party surface must not break the semantic route

Found while filling the live cache, not by reading code: the backfill probe died
on one session with

```
session event "user/message" sourceEventSeqs must densely contain non-negative safe integers
```

The event was not ours. `seq 2707` in `session-b7c19116` carries
`source.kind: "dsh-rewind"` and `sourceEventSeqs: [[2684,2686],2690,2693]` —
nested ranges where the harness fold requires dense non-negative integers — and
the session had zero compactions. A lexical search on it answered normally; a
HYBRID search threw, because `visibleSeqs` reads `session.surface` and the fold
rejects that event. One plugin was breaking a route it never meant to touch, and
the failure mode was a thrown exception rather than a degradation.

`visibleSeqs` now treats an unreadable surface as UNKNOWN (returns null) instead
of propagating. That is the conservative direction: every event then counts as
unread, so the candidate window widens — more cost, no coverage lost — instead
of throwing or silently narrowing to nothing. Verified on the same session:
hybrid now answers with 20 hits and the ordinary backend-degradation notice.

Pinned by `[degradation] a surface the harness fold refuses does not throw the
semantic route`, whose fixture throws from `session.surface` exactly as the real
fold does.

### Live cache filled

Every session under the workspaces root, priced with the shipped embed-row
window: 25 sessions touched, 373 candidates scanned, 294 already cached, 79
embedded, 0 failed. The live cache now holds 315 vectors / 2.8 MB, and
`/lcm-embed status` on the main session reports `candidates 76 / cached 76 /
pending 0`.

Tests: 284 → 285.
## 0.12.0 — 2026-11-10 — a search gets one deadline, and the window is a price

The first live search after switching to `mistral-proxy/codestral-embed` degraded
with `timed out after 20000ms; fell back to lexical`, and every retry died the
same way. Two defects, one design and one code, plus a coverage gap.

### Design — a per-request timeout is not a bound on a search

The cost of one search is *the number of embedding POSTs it makes* times the
ceiling, and both factors grew without limit: a 60-event window at 32 texts per
POST is two batches, a transient 5xx doubles it, and a refused batch is bisected
into `2*log2(n)+1` more requests (11 at n=32). On the shipped endpoint the tail
is real (2.6/5.1/3.0/65.6/2.6 s over eight batches, one HTTP 500), so two
batches at a 20 s ceiling is 40 s per search and a five-batch window is 100 s.
Nothing in the code bounded the SEARCH; only the POST.

Now one search runs its whole embedding phase under ONE absolute deadline
(`DEFAULT_VECTOR_SEARCH_BUDGET_MS = 30 000`, effective
`max(30 000, vectorTimeoutMs)` so a raised per-request ceiling is never silently
shortened). Every POST is capped at `min(vectorTimeoutMs, deadline - now)`, and
that deadline is threaded through the bisection descent and the cleaned-variant
retry, so a refusal cannot buy extra wall clock. A request whose budget is gone
fails with `budget: true` — never retried, never mistaken for a poison verdict.

Measured with a stub that answers every batch after 400 ms, 100 candidates and a
900 ms budget: 913 ms total, 3 requests, 8 ranked, 37 uncovered,
`budgetExhausted: true` — and 64 vectors left on disk.

### Bug — a partially successful search persisted nothing

`rankByVector` wrote the cache only AFTER the single `embedTextsTolerant` call
returned, so a timeout discarded every vector already produced: on a flaky
endpoint a cold cache could NEVER warm, and every search re-paid for the same
texts and died at the same batch. The unit of progress (the batch) was not the
unit of persistence — the same shape as the backfill bug fixed in 0.11.1.

Work now proceeds one `MAX_EMBED_BATCH` group at a time, query first then
candidates newest-first (a budget that runs out has bought the likelier half),
and each group is written the moment it returns. Measured on the same stub: a
second search issues 2 requests instead of 3, resuming from what the first left
behind. A search that has the query plus some groups answers with a partial
ranking; only a dead route (no query vector) still throws and degrades.

### Fixed — the result header claimed coverage it did not have

The header rendered "N newest compacted event(s)" with N = the WINDOW, so a
budget-truncated call claimed more coverage than it reached. It now renders
"N of M newest compacted event(s) ranked, embedding budget exhausted (K
uncovered)" from `ranked.skipped`. A window is a price, not a promise.

### Added — `/lcm-embed status` reports the candidate window

The cache totals could not answer "is the semantic route warm for THIS session".
It now prints `candidates` (the priced window from the calling session, via the
same `collectVectorItems`), `cached`, `pending` (what one `--apply` would embed
now) and the search budget. Read-only: cache lookups only, zero provider
requests, zeros instead of guesses when the layer is off or nothing is compacted.
Measured on the live session: `candidates 76 / cached 76 / pending 0`.

### Changed — the two rows now price the same window

`command-lcm-embed` dropped from `vectorCandidateTokens: 100000` to `30000` to
match the search row: status prices from the embed row, so a different number
there would report a pending count the search never asks for, and a backfill
would warm texts no search reads.

### Coverage — the vector layer now has a matrix, not anecdotes

Five new files, 37 tests, every one a named assertion against a local stub:
cache (corrupt widths, concurrent writers, per-model isolation, prune on a
populated and a missing root), backend (5xx once vs twice, 429 not retried,
non-JSON, wrong dimension, wrong count, empty input, a 400 bisecting to 12
requests instead of 32, the cleaned variant exactly once), auth (three sources
and the no-header default), search route (layer off byte-identical to lexical,
candidate window excludes the visible tail and log plumbing, token budget edges),
/lcm-embed (dry-run zero requests, second `--apply` a pure hit, `--limit`, ten
malformed arguments) and degradation (six backend failure modes plus a dead port,
each returning lexical + one notice and never throwing; abort honoured and not
retried).

Tests: 247 → 284.
## 0.11.1 — 2026-11-09 — the remote endpoint is slow, so the layer is tuned for it

First live search after switching to `mistral-proxy/codestral-embed` degraded to
lexical: `vector backend unreachable: … timed out after 20000ms`. The auth path
worked (a 401 would have said so) and the model was right; the SHAPE of the layer
was tuned for the backend it replaced.

Measured on the shipped endpoint, eight consecutive 32-text batches:

```
32 x 4000 chars -> 200 2641ms
32 x 4000 chars -> 200 5126ms
32 x 1000 chars -> 200 3011ms
32 x 1000 chars -> 200 65555ms   <- the tail
32 x 4000 chars -> 200 2570ms
```

A local LM Studio answered in ~30 ms/text; this endpoint answers in 2.6-5.1 s per
batch with a 65.6 s tail, and a longer run produced one HTTP 500. Three changes
follow from that.

### Fixed — one HTTP 500 aborted a whole backfill pass

`requestBatch` now retries once on a transient failure (5xx or transport) after
250 ms, and never retries a timeout: the wall clock was already spent, and a
second 20 s wait inside a live search is worse than degrading to lexical. A
payload verdict (400/413/422) is still never retried — that belongs to the
bisection path. Pinned by a stub server that fails the first request and by one
that refuses every payload, with the assertion that no identical body is sent
twice.

### Fixed — a backfill wrote nothing until every batch returned

`embedBackfill` embedded the whole pending set in one call and only then wrote
the vectors, so a stall or a 5xx discarded every batch before it: measured, one
65 s stall plus one 500 lost a 76-event pass entirely. It now embeds one
`MAX_EMBED_BATCH` (32) at a time and writes as each returns, so paid work
survives and a re-run resumes from the cache. A batch the endpoint refuses
outright is counted in `failed` instead of vanishing.

### Changed — the candidate window and the timeout are sized for a slow endpoint

| key | before | after |
|---|---|---|
| `vectorCandidateTokens` (search row) | `100000` (~200 events, ~7 batches) | `30000` (~60 events, 2 batches) |
| `vectorTimeoutMs` (search row) | default `20000` | `30000` |
| `vectorTimeoutMs` (backfill row) | default `20000` | `240000` |

