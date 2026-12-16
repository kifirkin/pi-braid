<!-- status: current -->

# Three-Memory-Stores Extension

The persistent memory system. Stores agent knowledge across three
complementary memory tiers, all session-scoped but with cross-session
promotion paths.

## Architecture

| File                         | Purpose                                                                                                                        |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `index.ts`                   | Extension entry point; re-exports the data layer and registers the event handlers                                              |
| `state.ts`                   | Per-session state factory and `getState` accessor shared by the entry and handler parts                                        |
| `handlers/session-start.ts`  | `before_agent_start` subject capture and `session_start` store loading                                                         |
| `handlers/recall-loop.ts`    | `tool_result` bookkeeping and `turn_end` episode and semantic auto-recall                                                      |
| `handlers/whisper-recall.ts` | Auto-recall whisper rendering and delivery                                                                                     |
| `types.ts`                   | Type definitions for MemoryRecord, MemoryType, Episode                                                                         |
| `heuristics.ts`              | The procedural store: file-backed rules, merge-on-write persistence, and the read/write helpers the `memory` tool delegates to |
| `episodes.ts`                | Episode storage: how a chain of tool calls becomes an episodic memory                                                          |
| `episodes-query.ts`          | Recall query construction: subject-term extraction, the shared query shape, the solution provenance label                      |
| `episodes-disk.ts`           | The episode store on disk: append, compaction, and the versioned row read                                                      |
| `tool-reliability.ts`        | Tracks per-tool success rates; contributes to cross-session `episodic` memory                                                  |

## Three memory tiers

| Tier         | Purpose                                       | Lifetime                          |
| ------------ | --------------------------------------------- | --------------------------------- |
| `episodic`   | Specific events: "tool X failed 3 times on Y" | Session + cross-session promotion |
| `semantic`   | General knowledge: "Project X uses pattern Y" | Cross-session                     |
| `procedural` | How-to: "to do X, follow steps 1, 2, 3"       | Cross-session                     |

## Tools exposed

This extension owns the **data layer** and the **event-driven
auto-recall loop**, not the agent-facing tool surface. The unified
`memory` tool (in `memory-agent-bridge/`) exposes episodes*\* and
heuristics*\* actions that delegate to this extension's data layer.

| Tool   | Purpose                                                  |
| ------ | -------------------------------------------------------- |
| (none) | Tool surface lives in `memory-agent-bridge/` as `memory` |

## Heuristic tier

`heuristics.ts` is the procedural store: a versioned JSON file beside the
episode store, loaded at session start and merge-written under a lock.
Rules enter it from the agent (`memory` action `heuristics_add`) or from
reflection (`addPrinciple` in mars-reflector / metacognition finalize);
usage statistics change only when an agent records an outcome with
`heuristics_evolve`. Nothing seeds default rules; the heartbeat recaller can
surface a stored condition, and the four generic built-ins were pruned after
the whole session corpus showed them at the initial 50% with 0 uses.

The file format is unchanged: a store written by an older build still
loads, unknown fields included.

## Cross-session promotion

`semantic` and `procedural` memories are written to disk on
`session_shutdown` and loaded on the next session. The `episodic`
tier promotes high-relevance episodes to `semantic` if the agent
references them 3+ times across sessions.

## Event-bus contract

| Emits          | Listens to                        |
| -------------- | --------------------------------- |
| `memory_evict` | (none - passive emit on eviction) |

## Local Contracts

- **Session-scoped state** via `getExtensionState(ctx, key, factory)`
  for in-memory caches. Disk persistence in `BRAID_DATA_DIR/memory/`.
- **Three-tier promotion** is automatic but agent-overridable: the
  agent can pin a memory to a specific tier via the `type` field.
- **Heuristic tier is hand-coded and intentionally fragile** - kept
  as a fast-path; LLM critic is the fallback.
- **The episode store declares its row version.** `episodes-disk.ts` reads the
  file through the versioned reader with the row version, the required fields
  and the optional fields declared beside it. A row missing an optional field
  is `partial` and stays in the store; a row this build cannot use is counted
  with its line number and logged, never dropped in silence. The fields were
  added after rows existed, so the older rows keep the shape they were written
  with rather than being backfilled with an invented value.
