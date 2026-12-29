<!-- status: current -->

# Memory Module

Context lifecycle, three-memory-stores, memory-agent-bridge, session-recall.

## Compaction fails safe instead of looping

Every compaction failure class ends in a landed non-lossy compaction entry (LLM
summary, bounded partial-prefix summary, or non-lossy extractive summary fallback),
never an unsummarized drop. Three mechanisms carry that contract
(`context-manager/handlers/`):

- **Ladder integrity** - retry ladders walk plain retries, then bounded chunked or
  partial-prefix summaries, then the non-lossy extractive fallback; native
  `threshold`/`overflow` compactions land summaries instead of cancelling to
  manual retry compactions. All manual `ctx.compact()` dispatches go through the
  shared idle-safe scheduler so retry timers never abort a live turn.
- **Threshold cooldown and summarizer switch hygiene** - `skipThresholdCompactionInCooldown`
  (`compaction-before-stages.ts`) defers a `threshold` cycle that lands less than
  `BRAID_AUTO_COMPACT_MIN_INTERVAL_MS` (default 5 minutes; 0 disables) after the last
  landed compaction while usage is below 85% and no retry cycle is active. It marks
  `cancelSource = "extension"` (a deliberate skip, never counted by the no-progress
  fail-safe) and never touches `manual`, `overflow`, retry or critical cycles.
  When a cycle hands its span to pi-core's summarizer, `switchThinkingLevelForSummarizer`
  (`compaction-state.ts`) sets `agent.state.thinkingLevel` to `off` and restores it at
  outcome without appending `thinking_level_change` entries to the session transcript.
- **Offload retention** - `registerOffloadRetentionSweep` (`handlers/offload-retention.ts`)
  runs an unref'd post-start sweep at most once per 6 hours (stamp file inside
  `offloadDir()`): removes `*.txt` regular files older than `BRAID_OFFLOAD_TTL_DAYS`
  (default 14 days; 0 disables) inside immediate session subdirectories, never follows
  symlinks, never runs recursive deletes, and skips any file named in the live branch
  or in session JSONL files modified in the last 7 days (bounded scan budget).
- **Guard release** - `compactionRetryActive` / `overflowRetryActive` are released by
  the cycle OUTCOME, whichever it is. Releasing them only on success left the first
  failed retry guarding the session forever, and every later dispatch then reset the
  ladder instead of climbing it.
- **No-progress fail-safe** - `COMPACTION_NO_PROGRESS_LIMIT` consecutive cycles that
  land no entry while usage is at or above `USAGE_WHISPER_CRITICAL` arm one
  non-lossy deterministic fallback (`shared.ts` fail-safe state, consumed at the top of
  `session_before_compact`). The fallback (`buildDeterministicCut` in
  `compaction-boundary.ts`) needs no LLM provider, so it holds for every failure
  class, but it is non-lossy rather than a bare 50-entry drop: it builds an
  extractive summary covering every omitted live-context message and keeps a
  token-budgeted recent tail.
  Fixture: `packages/core/test/runtime/memory/test-compaction-failsafe.mjs`.

## A landed compaction returns what it dropped

A summary of a rule is a paraphrase, so a compaction that leaves the session's
instruction text out of context hands it back as its own bytes. The population is
the intersection of "an instruction file" and "this session read it", never a scan
for every instruction file on disk: `readFiles` on the landed entry
(`CompactionDetails`) is the record, and `AGENTS.md`, `CLAUDE.md`, `DESIGN.md` are
the curated basenames. The same cycle returns the skill bodies the session
delivered, by the owner of that record (`skills-tool`); this module owns the
instruction half.

- **Whole or named, never cut.** A section is the file's own bytes with the path as
  its heading. `CURATED_CONTEXT_MAX_CHARS` takes sections in read order as a prefix:
  a file past the budget is omitted and named in one trailing pointer line, and so
  is every later file. Instruction text truncated mid-file is the paraphrase this
  path exists to replace.
- **Silent by default.** No entry, no details, no instruction file in the read
  record, or a send a suppression dropped: the cycle says nothing and counts
  nothing. There is no whisper, no counter and no log line per returned file; the
  message is its own record (`customType: "context-reinject"`).
- **One sender per class.** The curator delivers the instruction files from
  `registerSessionCompactHandler`; `skills-tool` delivers the bodies it tracks, so
  neither delivery depends on the other module being loaded or on the registration
  order of two `session_compact` handlers.

Fixture: `packages/core/test/runtime/lib/test-compaction-reinject.mjs`.

## Compaction paths and stale-timer cleanup

All three code paths cancel stale compaction-resume timers to prevent misplaced `[timer]` whispers on later TURN_END events. The timer itself was **removed in 2026-07-11** because pi-core's internal `_runAutoCompaction()` continues the agent on its own - but only on `willRetry` (overflow recovery) or when queued messages exist (`agent.hasQueuedMessages()` → `agent.continue()`). That auto-continue does **NOT** cover the manual `ctx.compact()` path that the agent-initiated `context_compress` tool uses: manual compaction calls `_disconnectFromAgent() + abort()` (killing the loop) and never resumes it. For that path the resume is the enforcement `session_compact` re-orientation whisper (`enforcement/handlers/register-session-compact.ts`) gated on `autoResumeAfterCompaction`, delivered with `triggerTurn: true`. The 3-minute fallback timer was removed as spurious noise for the auto path, but the agent-initiated manual path depends on the whisper wake - verified 2026-08-02 after the whisper's `triggerTurn` was found defeated by a `deliverAs: "nextTurn"` default; see `enforcement/whisper.ts`.

Operator-initiated manual compaction (`/compact`, RPC) with a message queued mid-compaction is a **full stop** (verified 2026-09-16): the compaction's queued message is parked via the context-manager pre-append, and the context-manager input-hook hold (`context-manager/handlers/compaction-before-compact.ts`, armed by `session_compact` in `compaction-parking.ts` with `reason === "manual"`) swallows the TUI flush's replay prompt (`{action: "handled"}`), so no assistant turn starts from pre-compaction input; the operator's next input or a wake (whisper/timer with `triggerTurn: true`) starts the next turn. Auto compactions (`threshold`/`overflow`) keep the flush replay as their resume and are never armed. Fixture: `packages/core/test/runtime/memory/test-manual-compaction-stop.mjs`.

| Path                                  | File                                               | Cancels tags?           |
| ------------------------------------- | -------------------------------------------------- | ----------------------- |
| Manual `context_compress` tool        | `context-manager/handlers/tools/context-compress/` | YES (defensive cleanup) |
| Auto-compact escalation               | `context-lifecycle/actions.ts`                     | YES (defensive cleanup) |
| `session_compact` enforcement handler | `enforcement/handlers/register-session-compact.ts` | YES (defensive cleanup) |

The `cancelTimersByTag` helper from `extensions/scheduling/timer/index.ts` is the shared API. Cancellation is kept as a safety measure to clean up any timers that were scheduled before the removal.

## Parallel-tool-call constraint

`context_compress` returns its result immediately and defers the actual
`ctx.compact()` to the shared idle-safe scheduler in
`context-manager/handlers/tools/context-compress/`. No `turn_end` handler drains
the queue or calls `ctx.compact()`: the loop polls its steering queue AFTER
boundary handlers return, so a compaction fired on `turn_end` (or a bare
`setTimeout(0)` timer) can abort a steered request mid-stream. The scheduler
drains on `agent_settled` and via one deduplicated macrotask that re-checks
`ctx.isIdle() === true`, no active tool ids and no compaction in flight right
before firing; when busy, items stay queued for the next settle without
`setTimeout(0)` retry polling. Retry timers and fail-safe dispatches share the
one per-session queue and in-flight latch so two actors never compact
concurrently. Pending items and slide state are cleared on
`session_before_tree`/`session_tree` branch jumps and on `session_shutdown`.
Active tool calls are tracked by `toolCallId` identity (not an in-flight count
that can drift when one `tool_execution_end` is missed) and block dispatch until
released (pinned by `test/runtime/memory/test-compaction-safe-dispatch.mjs`,
`test/runtime/memory/test-armed-compaction-steer-abort.mjs` and
`test/runtime/memory/test-compress-batch-settle.mjs`). Oversized or partial spans
summarize a bounded prefix per pass and leave unsummarized entries live from the
new `firstKeptEntryId` onward (`compaction-partial.ts`). Extension compaction
results populate `details.readFiles`/`details.modifiedFiles` through
`compaction-file-manifest.ts` (pi-core's `read`/`edit`/`write` semantics plus
carried prior details), so the curator's instruction-file re-injection and
partial cuts keep the session's read record. Chunk summaries route through the
configured `utilityModel` role when set and fall back fresh to the session
model when every chunk fails on it; with the role unset the session model is
used.

Explicit `context_compress(action="compact")` always schedules summarizing
compaction (skipping only contexts below 32K tokens) and explicit
`context_compress(action="slide")` remains an opt-in raw cut without an LLM
summary when an operator or agent explicitly chooses speed over summarization.

### The turn-boundary rule

`lib/events/turn-boundary.ts` is read by the enforcement hygiene loop-done gate
(`enforcement/handlers/register-turn-end-hygiene.ts`) before queuing work onto
the idle-safe scheduler. It is an allow-list over `message.stopReason` (`stop`,
`length`, `error`, `aborted` pass; `toolUse` and unreadable values park).
Passing it only lets hygiene queue work when native `compaction.enabled` is
false; it never triggers `ctx.compact()` on `turn_end`, and with native
`compaction.enabled=true` hygiene emits nudges only. The turn-boundary truth
table is pinned in `test/runtime/memory/test-compress-drain-boundaries.mjs` and
the idle-safe dispatch tests above.

## Whisper wake-up policy in this module

Whispers from compaction-retry, navigation, and memory hooks use `triggerTurn: true` for messages that demand the agent's action:

- **compaction-retry** (`context-manager/handlers/compaction-retry.ts`): exhausted / context-window / threshold errors all wake the agent. In-progress retry messages (`overflow`, `transient`, `threshold`, `summary-cap`) park (`delivery: "park"`, no forced continuation turn) because the agent is mid-retry; a summary-cap failure self-recovers on the retry cycle with a bounded chunked summary (compaction-chunked.ts), so only its exhausted path wakes.
- **navigation** (`context-manager/handlers/navigation.ts`): "Context checkout prepared" with a direct action instruction wakes the agent.
- **rotation** (`context-manager/handlers/shared.ts:327`, `rotation.ts`): emergency rotation wakes. The size notice parks while a run is streaming (flushed at the same `turn_end`) and keeps its wake only when the session is idle; a notice still in flight suppresses a second emission through the unresolved-advisory registry in `lib/utils/injection-tracker.ts`.

Advisory whispers (memory recall, past insights, hint injection, SOP suggestions, and the tool-reliability hint from `three-memory-stores`) park (`delivery: "park"`) - they provide context for the agent's natural flow. The reliability hint is scoped hard because it names a tool: the alternative must belong to the failing tool's declared family (`lib/tools/tool-families.ts`), both sides need at least 5 attempts, the gap must reach 0.2, the sentence prints both samples, and it fires at most once per family per `HINT_COOLDOWN_TURNS` turns.

## Re-entrancy safety

Both `context-lifecycle/before-agent-start.ts` (line 74) and `lib/utils/injection-tracker.ts` (line 47) maintain re-entrancy guards for `before_agent_start` and `sendTrackedMessage` respectively. The latter uses `MAX_REENTRY_DEPTH = 1` - only 1 synchronous `pi.sendMessage` call is allowed before deferring to `queueMicrotask`. This is the safe floor for the runtime's re-entry depth (which the counter cannot see, since each extension's before_agent_start hook re-enters independently).

## Agent-facing tool summary

The memory extensions expose 4 LLM-callable tools. The unified `memory` tool covers the three read-heavy domains (recall/episodes/heuristics) with 9 actions.

| Tool           | Extension           | Store              | When to use                                                                                                                                                                                                                                       |
| -------------- | ------------------- | ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `memory_store` | memory-agent-bridge | semantic (unified) | Save insights/patterns for cross-session recall                                                                                                                                                                                                   |
| `memory`       | memory-agent-bridge | all three          | Unified access: `recall_search` (semantic search, also cross-searches episodes), `recall_list`, `recall_get`, `episodes_search` (case-based reasoning), `episodes_list`, `episodes_add`, `heuristics_list`, `heuristics_add`, `heuristics_evolve` |
| `session`      | session-recall      | session log        | Search past sessions (action=search), ask what the owner said earlier with citations (action=ask), or query one (action=query)                                                                                                                    |

**Rule of thumb:** start with `memory` action=recall_search for "have I seen this before?". Use `memory` action=episodes_search for "how did a similar task go?". Use `memory` action=heuristics_list when investigating behavior tuning. Use `session` for cross-session history, and `session` action=ask when the question is "what did the owner say or decide about X?" - it reads the indexed user turns and cites each hit.

The data-layer functions (`addEpisode`, `addPrinciple`, `recordToolCall`, etc.) live in `three-memory-stores/episodes.ts`, `heuristics.ts`, `tool-reliability.ts` and are imported by many extensions (e.g. `finalize.ts` adds episodes on task completion). These are infrastructure and should not be moved out of the directory.
