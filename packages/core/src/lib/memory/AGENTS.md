<!-- status: current -->

# src/lib/memory/ - Memory Engine

The underlying engine behind the memory-related extensions
(`three-memory-stores`, `memory-agent-bridge`, `session-recall`).

This directory was previously named `lib/cognitive-memory/`. The "cognitive"
prefix was redundant - it's just the memory subsystem, mirrored by the
`extensions/memory/` group.

## Files

| File                       | Purpose                                                                                                                                                                      |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `index.ts`                 | Public API and type exports, process-global `getCognitiveMemory()` factory.                                                                                                  |
| `cognitive-memory-base.ts` | `CognitiveMemoryBase`: store fields, lookup/timestamp/removal/persist helpers, cross-project conflict lookup.                                                                |
| `cognitive-memory-core.ts` | `CognitiveMemoryCore`: query tokenizer, `store` and `recall`.                                                                                                                |
| `cognitive-memory.ts`      | `CognitiveMemory`: read accessors, links, deletion, expiration, consolidation entry points, statistics.                                                                      |
| `types.ts`                 | `Episode`, `CognitiveMemoryEntry`, etc.                                                                                                                                      |
| `constants.ts`             | Tunable constants (consolidation interval, max entries, etc.).                                                                                                               |
| `storage.ts`               | JSON persistence to `~/.pi/agent/braid/memory/`.                                                                                                                             |
| `store-lock.ts`            | Cross-process store lock (`withStoreLock`): owner-token lock with heartbeat, token-checked release, safe stale recovery; timeout raises `memory store lock timeout: <path>`. |
| `utils.ts`                 | Jaccard similarity, auto-tagging, ID generation.                                                                                                                             |
| `write-quality.ts`         | Review-before-write gate: pure per-site decision predicate (L0/L1/L2, no LLM calls).                                                                                         |
| `write-log.ts`             | Append-only per-decision log (`write-log.jsonl`): the gate's measurement hook. Read side: `scripts/memory-write-log-metrics.mjs` (`npm run memory:metrics`).                 |

## Relationship to other layers

- `lib/memory/` is the **engine** - pure data and logic.
- `extensions/memory/three-memory-stores/` is the **data layer** (episodes, heuristics, tool-reliability). It owns the storage + event-driven auto-recall loop, not the agent-facing tool surface.
- `extensions/memory/memory-agent-bridge/` exposes `memory_store` (write) and the unified `memory` tool (read/write across recall, episodes, heuristics via 9 actions: `recall_search|recall_list|recall_get|episodes_search|episodes_list|episodes_add|heuristics_list|heuristics_add|heuristics_evolve`).
- `extensions/memory/session-recall/` exposes `session` (action=search|query).
- `lib/store/` is for **ad-hoc persistent claims** (verifier output, conflict resolution). Different from the structured three-store memory.

## Local Contracts

- **`store-lock.ts` is the memory store's mutual-exclusion primitive.** It delegates to the shared owner-token lock (`lib/utils/owner-lock.ts`): a 5s contender timeout, a heartbeat refreshed while `fn()` runs, release only while the lock carries this holder's token, and stale recovery only past `staleMs` with a dead same-host holder (or the hard ceiling) through an atomic rename steal. A stale release never deletes a newer holder's lock.
- The three stores are: episodic, semantic, procedural. (See `three-memory-stores` extension for the runtime contract.)
- Memory is **per-session** (resets on session start) AND **persistent** (saved to disk).
- Reads should be fast (sub-100ms). Writes can be slow.
