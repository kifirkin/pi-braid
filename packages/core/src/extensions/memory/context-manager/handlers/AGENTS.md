<!-- status: current -->

# src/extensions/memory/context-manager/handlers/ - Compaction & Tool Handlers

The context-manager extension is decomposed into 6 handler modules + 3
sub-tool definitions. The `tools.ts` orchestrator was inlined into
`index.ts` (see commit f131fcb0).

## What "handlers" means here

In this directory, "handlers" = "all the extension's logic, except
the extension factory." Includes:

- Event handlers (`compaction.ts`, `compaction-retry.ts`, `events.ts`,
  `navigation.ts`, `rotation.ts`)
- Shared utilities (`shared.ts` and its `shared-*.ts` parts)
- Sub-tool definitions (`tools/<tool>.ts`)

This is a slightly different "handlers" than the other `handlers/`
directories in the codebase. See the AGENTS.md of those for the
distinction.

## Files

| File                           | Purpose                                                                                                                                                                                                                          |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `shared.ts`                    | Entry facade for the `shared-*.ts` parts (re-exports every name handlers import).                                                                                                                                                |
| `shared-state.ts`              | Logger, internal-tool classification, `CmState` and session types, retry singletons, compaction-active state, constants.                                                                                                         |
| `shared-navigation.ts`         | Navigation-adoption counters and entry-target resolution.                                                                                                                                                                        |
| `shared-retry.ts`              | Retry reset/settle, compaction fail-safe ladder, retry delays, error classification.                                                                                                                                             |
| `shared-rotation.ts`           | Continuation summary and emergency rotation trigger.                                                                                                                                                                             |
| `shared-health.ts`             | Compaction health counters, outcome recording, loss-line formatting.                                                                                                                                                             |
| `shared-format.ts`             | `formatPruneCandidates`.                                                                                                                                                                                                         |
| `tool-batch-boundary.ts`       | Tool-batch-safe boundary snapping (`snapBoundaryOutsideToolBatch`) shared by every boundary supplier.                                                                                                                            |
| `compaction.ts`                | Compaction entry point: re-exports the handler registrations and public helpers of the compaction-\* modules.                                                                                                                    |
| `compaction-before-compact.ts` | `session_before_compact` stage dispatcher and the user input hook (owner seat, manual-compaction hold).                                                                                                                          |
| `compaction-before-stages.ts`  | Cycle preamble/dedup, armed fail-safe cut, unchanged-input skip, threshold cooldown skip (`skipThresholdCompactionInCooldown`), originals capture, operator slide.                                                               |
| `compaction-state.ts`          | In-cycle dedup registry and summarizer thinking-off switch (`switchThinkingLevelForSummarizer` suppresses the transient `thinking_level_change` transcript append while still setting `agent.state.thinkingLevel`).              |
| `compaction-range.ts`          | Declared archive range branch: bounded chunked summary, cancel or deterministic cut on failure.                                                                                                                                  |
| `compaction-guards.ts`         | High-context deterministic guard, safe-to-remove pre-filter, semantic compression.                                                                                                                                               |
| `compaction-recovery.ts`       | Summary-cap chunked recovery, compaction instruction builder, memory-evict tail.                                                                                                                                                 |
| `compaction-boundary.ts`       | Boundary clamping, carried-summary merge, dropped-span capture, deterministic cut.                                                                                                                                               |
| `compaction-file-manifest.ts`  | Pure file-op manifest for extension compaction results: `readFiles`/`modifiedFiles` from span tool calls plus prior details.                                                                                                     |
| `compaction-span.ts`           | Range message extraction, compacted/kept counters, input fingerprint, verify stage.                                                                                                                                              |
| `compaction-archive.ts`        | Append-only originals archive.                                                                                                                                                                                                   |
| `compaction-intercept.ts`      | Session-scoped pre-append intercept: queued text, appendMessage wrapper, manual-compaction hold.                                                                                                                                 |
| `compaction-owner-input.ts`    | Durable owner-input seats: park, deliver, supersede, flush.                                                                                                                                                                      |
| `compaction-parking.ts`        | `session_compact` parking stage: cycle bookkeeping, pre-append, curated-context reinjection.                                                                                                                                     |
| `compaction-outcome.ts`        | `session_compact` outcome stage, message_end delivery proof, agent_settled owner-input flush.                                                                                                                                    |
| `compaction-failed.ts`         | `session_compact_failed` cleanup, trace, failure routing, and shutdown cleanup.                                                                                                                                                  |
| `compaction-curator.ts`        | What a landed compaction returns: instruction files from the read record, whole or named by path.                                                                                                                                |
| `compaction-retry.ts`          | Entry for failure routing and retry triggers; re-exports the two parts.                                                                                                                                                          |
| `compaction-retry-failures.ts` | Failure handlers: summary token-cap, overflow, transient, context-window, threshold.                                                                                                                                             |
| `compaction-retry-triggers.ts` | Retry triggers (compaction, overflow, fail-safe dispatch) and turn-end retry reset.                                                                                                                                              |
| `compaction-chunked.ts`        | Facade for bounded chunked summarization; re-exports the chunk chain, model route, planning and recovery parts.                                                                                                                  |
| `compaction-chunked-model.ts`  | Chunk chain with utilityModel candidate route and fresh session-model fallback, message serializer, summary notes.                                                                                                               |
| `compaction-chunked-route.ts`  | Chunked summary result/error types, forced-failure test seam, utilityModel-then-session candidate list.                                                                                                                          |
| `compaction-chunked-plan.ts`   | Chunk sizing constants, unit grouping, chunk packing, previous-summary lookup.                                                                                                                                                   |
| `compaction-chunked-fold.ts`   | Fold-shrink rung: prompt strings, fold-compression rewrite call, deterministic head-and-tail reduction.                                                                                                                          |
| `compaction-partial.ts`        | Bounded partial-prefix summary boundary resolution and native non-cancel compaction fallbacks (keeps unsummarized remainder live).                                                                                               |
| `events.ts`                    | `agent_end` context-length request-shape bookkeeping (API-error whisper owned by enforcement) and context pruning.                                                                                                               |
| `navigation.ts`                | Tree navigation + checkout. 98L.                                                                                                                                                                                                 |
| `rotation.ts`                  | Session file/turn/age size advisories (park-only steer, live depth count via `countLiveBranchEntries`, counter reset on compaction).                                                                                             |
| `image-policy.ts`              | What an image may spend (cap share), what it costs over time (age-out), and the counters for both.                                                                                                                               |
| `tools/context-compress/`      | The `context_compress` tool folder: schema, scheduler, auto-arm, actions; entry facade.                                                                                                                                          |
| `tools/context-inspect.ts`     | The `context_inspect` tool.                                                                                                                                                                                                      |
| `offload-retention.ts`         | TTL retention sweep for `offloadDir()` `.txt` files (`sweepOffloadStore`, `registerOffloadRetentionSweep`): default 14 days, 6-hour stamp rate limit, skips symlinks and files referenced by live branch or recent session logs. |
| `tools/context-navigate.ts`    | The `context_navigate` tool.                                                                                                                                                                                                     |
