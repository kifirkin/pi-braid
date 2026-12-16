<!-- status: current -->

# src/lib/store/ - Persistent Stores

Persistent stores for ad-hoc claims, evidence, conflicts, and beliefs.
Different from `lib/memory/` (which is the structured three-store memory) -
these are smaller, domain-specific stores.

## Files

| File                         | Purpose                                                                                                                                 |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `claim-tracker.ts`           | Tracks claims made by the agent (with confidence scores and source).                                                                    |
| `evidence-pool.ts`           | Entry for the evidence pool: re-exports the state, detection, and API parts.                                                            |
| `evidence-pool/state.ts`     | Evidence/conflict types, cross-session persistence, state factory, conflicts cap, classifier failure counters.                          |
| `evidence-pool/detection.ts` | Token normalization, heuristic conflict classification, triple-critic LLM re-classification, semantic and pair-wise conflict detection. |
| `evidence-pool/api.ts`       | Evidence ingestion and queries, conflict lookup and resolution, acknowledgment formatting, pruning, reset.                              |
| `conflict-qa.ts`             | Conflict resolution - when two claims conflict, runs a Q&A to determine which to keep.                                                  |
| `bidirectional-verifier.ts`  | Verifies a claim by independently checking it from both directions.                                                                     |
| `belief-store.ts`            | Stores the agent's beliefs (current best-guess claims).                                                                                 |
| `versioned.ts`               | Entry for the versioned-store readers: re-exports the parts under `versioned/`; export surface unchanged.                               |
| `versioned/types.ts`         | Refusal kind and error, migration table, legacy tolerance declaration, read options and summaries.                                      |
| `versioned/shared.ts`        | Shared helpers: problem-list cap, error and record guards, supported-version normalization, migration-step lookup.                      |
| `versioned/json.ts`          | `readVersionedJson`: one JSON document with a top-level version, tolerances and ordered migration steps.                                |
| `versioned/jsonl.ts`         | `readVersionedJsonl`: one record per line, versioned by declaration, unusable lines counted by class.                                   |
| `versioned/describe.ts`      | One-line descriptions of a JSON or JSONL read summary.                                                                                  |
| `versioned/index.ts`         | Public re-export surface of the versioned-store parts.                                                                                  |

## Local Contracts

- These stores are **persistent** (saved to disk). Use them for things that need to survive session boundaries.
- Each store has a JSON file in `~/.pi/agent/` or similar.
- Stores should be **append-only** when possible - easier to debug, easier to undo.
- A store that lives on disk declares the version of its contents. `versioned.ts`
  (and its parts under `versioned/`) holds the two readers and knows nothing
  about what a store means: it enforces the supported versions, runs the declared
  migration steps in order, and counts
  every row it could not use instead of skipping it. A versionless file is
  refused unless its reader declares a tolerance with a reason, and that reason
  travels back in the read summary so it can be printed rather than buried.
  The schema of a store (its versions, its fields, its migrations) stays in the
  store's own module.
- See `conflict_qa` tool for the runtime contract on conflict resolution.
