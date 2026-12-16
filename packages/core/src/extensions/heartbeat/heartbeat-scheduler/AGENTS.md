<!-- status: current -->

# Heartbeat Scheduler Extension

Proactive cognitive scheduling based on paper 2604.14178. Triggers
interventions before problems arise: silence, context overflow, error
accumulation, behavioral drift, budget exhaustion.

## Architecture

This file (`index.ts`) is the **extension entry point** - registers pi
event handlers and the heartbeat tick. The actual scheduling logic is
decomposed into sub-modules for clarity and testability:

| File                                 | Purpose                                                                    |
| ------------------------------------ | -------------------------------------------------------------------------- |
| `types.ts`                           | Type definitions for heartbeats, modules, policies                         |
| `state.ts`                           | State management and configuration                                         |
| `policies.ts`                        | Default policies (verification, context monitor)                           |
| `policies-verification.ts`           | Tool-name sets and bash verification-shape classifier                      |
| `meta-learning.ts`                   | Adaptive tick interval adjustment                                          |
| `tick.ts`                            | Heartbeat tick engine: telemetry, advisories, policy and module passes     |
| `delayed-whisper.ts`                 | Delayed whisper buffer and SOP whisper formatting                          |
| `turn-context.ts`                    | Turn prompt and user-text capture helpers                                  |
| `outcome-episode.ts`                 | `agent_end` outcome episode handler and write-gate cooldown                |
| `sop-suggestions.ts`                 | `turn_start` SOP suggestion injection                                      |
| `modules/recaller.ts`                | Periodic memory recall injection                                           |
| `modules/measurement.ts`             | Tool reliability and success-rate tracking                                 |
| `modules/budget.ts`                  | Token/cost budget tracking                                                 |
| `modules/behavioral-drift.ts`        | Detects when the agent is drifting from the original goal                  |
| `modules/context-hygiene.ts`         | Context-usage monitoring and overflow prevention                           |
| `modules/evolver.ts`                 | Mines session failure signatures into weakness clusters                    |
| `modules/reflection-consolidator.ts` | Post-turn reflection: consolidates learnings and feeds them back to memory |

There is no `modules/dreamer.ts`: `index.ts` re-exports
`reflectionConsolidatorModule` as `dreamerModule`, an alias whose only consumer
is `test/runtime/lib/test-dreamer.mjs`.

**Each module is independently toggleable** via its own config in
`policies.ts`. Disabling a module is a one-line change.

## Tick loop

```
register_session_start
  -> registerSessionStartHandler (queues until first session_start)
  -> on session_start: init policy engine, register eventBus listeners

turn_end (every N turns, controlled by meta-learning.ts)
  -> for each enabled module: module.tick(turnState, context)
  -> if module requests whisper: sendTrackedMessage (priority from module)
  -> aggregate emitted events to eventBus (heartbeat_tick, sop_suggestion, etc.)
```

Tick interval is adaptive: starts at every 5 turns, increases to every
20 if the system is quiet, decreases back when activity resumes. See
`meta-learning.ts`.

## Event-bus contract

| Emits                              | Listens to                                          |
| ---------------------------------- | --------------------------------------------------- |
| `heartbeat_tick`                   | `enforcement/handlers/register-session-start.ts:70` |
| `sop_suggestion`                   | `enforcement/handlers/register-session-start.ts:89` |
| `tool_error` (via downstream)      | `self/error-tracking/index.ts:129`                  |
| `analytics_alert` (via analytics/) | `self/watchdog/index.ts:51`                         |

The `enforcement_violation`, `context_full`, `turn_complete`,
`memory_evict` events are emitted by OTHER extensions and consumed
here (via register-session-start.ts).

## Whisper contract

All modules emit whispers via `sendTrackedMessage`. Each module
declares its own priority (see `modules/*.ts`). Per-turn and
per-source caps are enforced in `injection-tracker.ts`.

## Local Contracts

- **Process-global**: state is per-session (via `getExtensionState(ctx, key, factory)`).
  The poller does not run when no session is active (gated by `SessionPhase`).
- **Default-on**: the manifest entry carries no `disabledByDefault`, so the
  scheduler loads like every other default extension. Turn it off per
  extension (`braid.modules["heartbeat-scheduler"]: false`, or
  `/modules off heartbeat-scheduler`) or by its module group
  (`/modules off heartbeat`, which also covers `analytics`); the
  in-process toggle changes the current session's set without a restart.
- **First-tick timing**: the first heartbeat fires 5 turns after
  session_start, not on session_start itself. This avoids racing
  with the user's first message.
- **Compaction survival**: all module state is per-session, so it
  survives the in-place compaction. The full state is reset only on
  `session_shutdown`.
