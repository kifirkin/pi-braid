<!-- status: current -->

# src/lib/detection/ - Detection Primitives

Pure-logic detectors used by extensions to identify patterns.

## Files

| File                              | Purpose                                                                                                                                                                                                              |
| --------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tool-loop-detector.ts`           | Entry at the original path: re-exports the thresholds, state lifecycle, identity, verdicts and result types from the `tool-loop-detector/` parts. Used by `enforcement/`.                                            |
| `tool-loop-detector/types.ts`     | The public vocabulary: recorded call and turn shapes, `ToolLoopState`, the repeat/alternation/cross-turn pattern, and the stateful and stateless result shapes.                                                      |
| `tool-loop-detector/state.ts`     | The thresholds, per-session state lifecycle (`createToolLoopState`, `getToolLoopState`, `recordToolCall`, `recordTurnEnd`, `markLoopFired`), argument identity (`toolCallIdentity`) and the intentional-tool filter. |
| `tool-loop-detector/tail-runs.ts` | Tail-run helpers: `identityTailRun` and `alternationTailRun`.                                                                                                                                                        |
| `tool-loop-detector/messages.ts`  | Whisper text for the repeat and alternation shapes.                                                                                                                                                                  |
| `tool-loop-detector/detect.ts`    | `detectToolLoop` (stateful, with cooldown and cross-turn) and `detectToolLoopFromSequence` (stateless).                                                                                                              |
| `tool-loop-detector/index.ts`     | Public re-export surface of the tool-loop detector.                                                                                                                                                                  |
| `degradation-detector.ts`         | Entry at the original path: re-exports the state types, the ctx-aware API, `loadMetrics` and `captureSystemMetrics`.                                                                                                 |
| `degradation-state.ts`            | Degradation state and single-source `computeDegradationVerdict` hysteresis (`MIN_WINDOW_TOOL_CALLS` window minimum; `RECOVERY_CLEAN_ENTRIES` zero-new-error intervals to clear).                                     |
| `degradation-api.ts`              | Public ctx-aware API: config, turn-metric recording, `recordCommandExitNonzero` (counted separately from system `errors`), verdict reads, summary, `saveMetrics`, `resetMetrics`.                                    |
| `tool-outcome.ts`                 | Pure `classifyToolOutcome` (`ok`, `expected_exit_nonzero`, `policy_denied`, `tool_system_error`): shell non-zero exits (grep, tests, scripts) are not system errors; timeouts/aborts/spawn ENOENT are.               |
| `degradation-load.ts`             | Sanitize-on-load: whitelist-filters persisted metric entries and rebuilds `_global` in `loadMetrics`; logs counts only.                                                                                              |
| `topic-drift-detector.ts`         | Determines whether the current turn is drifting away from the original task. Used by `enforcement/`.                                                                                                                 |
| `context-density.ts`              | Estimates how "dense" the context is (tokens per turn). Used to predict overflow.                                                                                                                                    |
| `context-thresholds.ts`           | Threshold constants and helpers for "context full" signals.                                                                                                                                                          |
| `compression-strategy.ts`         | Decides which compaction strategy to use when context is full.                                                                                                                                                       |

## Local Contracts

- All detectors are **pure** - they take state in, return signal out. No side effects.
- Detectors don't emit whispers. They return a signal that handlers in `extensions/` translate into whispers.
- Detectors should be testable in isolation (no pi core dependency).
