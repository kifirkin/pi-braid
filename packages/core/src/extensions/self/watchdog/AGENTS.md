<!-- status: current -->

# src/extensions/watchdog/ - Session Health Monitor and Escalation Engine

A **background monitor** with two layers: a passive per-session observer
(uptime, idle time, message count, surfaced via the `watchdog-status` TUI
command) and an active engine that detects stall/quota/tunnel/dead-wake
conditions with no model call and escalates them.

## Files

| File                      | Purpose                                                                                                                                            |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `index.ts`                | Extension surface: session lifecycle handlers, turn-progress feeds, status command.                                                                |
| `session-state.ts`        | Per-session registries (passive observer map, live engine map) and their accessors; the extension's only module-level mutable state.               |
| `session-lifecycle.ts`    | Builds, starts and disposes the per-session engine, its wake-delivery feed publication and keyring probe wrapper.                                  |
| `delivery.ts`             | Escalation delivery: wake/quiet/terminal-stop whisper channels and the optional one-line tg signal.                                                |
| `engine.ts`               | Entry point: public exports, shared helpers (latch read, escalation action, milestone/budget gates), tracker wiring, detect pass, snapshot.        |
| `engine-types.ts`         | Shared types and code-constant defaults (`WatchdogConfig`, condition/snapshot records, re-warn and latch constants, `formatWatchdogDuration`).     |
| `engine-stall.ts`         | Turn-stall episodes: per-session stall map, progress observers, classification gate, resume-marker plus abort remediation, terminal hand-backs.    |
| `engine-quota.ts`         | Quota-loop and terminal-stop conditions: failure classification, flap latch and re-arm streak, milestone re-warns, unknown-failure ring.           |
| `engine-tunnel.ts`        | Tunnel-down condition: status/failure sink, threshold plus milestone gate shared by the detect pass and push handler, recovery whisper.            |
| `engine-wake-delivery.ts` | Wake-delivery condition: dead-wake episode latch and the three timer-to-watchdog fact sinks (outcome timeout, undelivered drop, delivered settle). |
| `config.ts`               | `broker.watchdog` reader (mode, cadences, thresholds). Defaults live in `engine-types.ts` (re-exported by `engine.ts`); invalid fields fall back.  |

## Local Contracts

- Default-ON (`manifest.ts` declares no `disabledByDefault`), module id `watchdog`, dependency `agent-environment`.
- Not LLM-callable: the agent cannot trigger it.
- `broker.watchdog` is read when the extension factory loads. Restart the agent after changing it.

## Escalation delivery

`fireEscalation` is the one escalation action: a whisper plus an optional
one-line tg signal. The whisper's delivery class follows the session's
route-failure latch (`isRouteLatchOpen` from the enforcement health module,
read once per bark, fail-open):

- latch closed: `wakeWhisper` (`triggerTurn: true`) - the bark wakes the agent;
- latch open: `quietWhisper` - the same text reaches the session on the next
  turn, and the tg line still fires, because the page costs no provider call
  and the turn the bark would have started is the call the latch exists to
  save.

The route-failure latch and its settings are documented in
`extensions/enforcement/AGENTS.md`; fixture:
`test/runtime/lib/test-route-latch.mjs`.

## Fixtures

- `test/runtime/self/test-watchdog-engine.mjs` - condition latches, ladders, budget.
- `test/runtime/self/test-watchdog-stall-ladder.mjs` - stall classification and remediation.
- `test/runtime/self/test-watchdog-wake-delivery.mjs` - the timer-to-watchdog dead-wake feed.
- `test/runtime/self/test-watchdog-unknown-failure-ring.mjs` - unclassified-failure retention.
