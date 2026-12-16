<!-- status: current -->

# src/extensions/enforcement/handlers/ - Event Wiring + Analysis Pipeline

The enforcement extension is the largest in pi-braid. Its `handlers/`
directory contains 16+ files with TWO distinct concerns:

1. **Framework event wiring** - files named `register-*.ts` that
   subscribe to pi core events (`registerTool`, `pi.on(...)`, etc.)
2. **Analysis pipeline** - files in `analysis/` subdir that run as
   part of the per-turn analysis phase

## What "handlers" means here

In this directory, "handlers" = "anything that handles an event or runs
in a pipeline." It's the broadest use of the term in the codebase.

## Categories of files here

### Framework event wiring (`register-*.ts`)

These are the entry points for enforcement. They register with pi core
and delegate to the actual enforcement logic.

| File                                        | Event                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `register-session-start.ts`                 | `session_start`                                                                                                                                                                                                                                                                                                                                                                                                        |
| `register-session-start-discoverability.ts` | `session_start` (Background phase, via `registerSessionStartHandler`) - surfaces disk-backed prior state (scratchpad, memory, sessions, resume file, tags, journal) before the first turn. Per-signal dedup with per-project disk persistence; the journal pointer is exempt and carries what is open.                                                                                                                 |
| `register-session-compact.ts`               | `session_compact`                                                                                                                                                                                                                                                                                                                                                                                                      |
| `register-session-shutdown.ts`              | `session_shutdown`                                                                                                                                                                                                                                                                                                                                                                                                     |
| `register-session-shutdown-resumption.ts`   | (read by discoverability handler) - resume file creation on shutdown.                                                                                                                                                                                                                                                                                                                                                  |
| `register-input-handler.ts`                 | `input`                                                                                                                                                                                                                                                                                                                                                                                                                |
| `register-message-end.ts`                   | `message_end`                                                                                                                                                                                                                                                                                                                                                                                                          |
| `register-tool-call.ts`                     | `tool_call`                                                                                                                                                                                                                                                                                                                                                                                                            |
| `register-tool-result.ts`                   | `tool_execution_end`                                                                                                                                                                                                                                                                                                                                                                                                   |
| `register-agent-end-api-error.ts`           | `agent_end` (classifies a terminal assistant API error into guidance)                                                                                                                                                                                                                                                                                                                                                  |
| `register-post-cycle-hygiene.ts`            | `turn_end` (priority 1 - auto-tag + inspect + advise on text-only yield after work)                                                                                                                                                                                                                                                                                                                                    |
| `register-adherence-meter.ts`               | `session_start` (Background - counts `enforcement_violation` events per session), `turn_end` (priority 40 - folds a rule repeating past K into at most one owner digest per hour, which states how many crossings it suppressed; only the session that owns the Telegram poller escalates), `session_shutdown` (writes the owner report). Owner-facing only: never sends a tracked message and never registers a tool. |

### Orchestrators (not `register-*`, but invoked at turn end)

| File                  | Purpose                                                                     |
| --------------------- | --------------------------------------------------------------------------- |
| `turn-end-handler.ts` | Main turn-end orchestrator (empty-completion recognition, turn loop). 329L. |
| `turn-end-l2.ts`      | L2 session-signal collection, cooldown tracking, bundle delivery. 302L.     |
| `routing-handler.ts`  | Routes turn-end events to specific analysis handlers. 215L.                 |
| `turn-analysis.ts`    | Turn-level analysis logic. 141L.                                            |
| `message-analysis.ts` | Message-level analysis. 99L.                                                |

### Other utilities

| File               | Purpose                                                                                                             |
| ------------------ | ------------------------------------------------------------------------------------------------------------------- |
| `tool-tracker.ts`  | Per-tool-call tracking. 137L.                                                                                       |
| `orphan-chains.ts` | Detects orphan tool call chains. 59L.                                                                               |
| `blocking.ts`      | Tool call blocking logic. 79L.                                                                                      |
| `probe-handler.ts` | Lightweight probe for LLM calls. 158L.                                                                              |
| `open-intents.ts`  | Composes the session-start journal pointer and names the intents whose status is open, under a fixed ceiling. 215L. |

### Analysis pipeline

See `./analysis/AGENTS.md` for the 6 analysis handlers
(bpe, dreamer, drift, feedback, mars, reflection).

### Over-correction gate parts

The accusation-triggered irreversible-action gate is split across four sibling
files in this directory. `over-correction-gate.ts` stays the entry that
`register-tool-call.ts` imports and re-exports every original name.

| File                             | Purpose                                                                              |
| -------------------------------- | ------------------------------------------------------------------------------------ |
| `over-correction-gate.ts`        | Entry: mode dispatch, lift check, block reason, `checkOverCorrectionGate`.           |
| `over-correction-matchers.ts`    | EN/RU accusation and owner-confirmation regex matchers.                              |
| `over-correction-destructive.ts` | Destructive bash/write classification (git, rm, emptying tracked or manifest files). |
| `over-correction-transcript.ts`  | Inbound message collection, latest user message, acceptance-signal hot check.        |

## Why so mixed?

Historical: enforcement grew organically as new concerns were added.
A future refactor could split into `framework/`, `orchestrators/`,
`utilities/`, and `analysis/` (the last is already separated). For now,
the `register-*` prefix is the easiest way to spot framework wiring.
