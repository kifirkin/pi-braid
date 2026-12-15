/**
 * Orchestrator extension — the `orchestrate` output schema union and the
 * uniform tool-result builder the registry actions return.
 */

import { Type } from "typebox";
import type { JsonValue } from "@earendil-works/pi-ai";

/**
 * Result shape of `orchestrate`, as the union of what its actions hand a
 * script. One tool declares one schema, so each variant is one action's
 * structuredContent: the details object an action already carries beside its
 * text, or the JSON payload its text serialises (`register-worker`). Actions
 * whose result is text a human reads (`release-locks`, `list-locks`,
 * `check-conflicts`, a listing without stats, and refusals from those
 * text-only actions) publish no structuredContent and keep resolving to their
 * text.
 *
 * The registry row and the check verdict are modelled by the fields a caller
 * relies on rather than field for field: extra properties are allowed, so a
 * row that grows a field still validates while these names stay guaranteed.
 */
/** `{ type: "null" }` as its own keyword: the builder has no null literal inside this tree's JSON-Schema surface. */
const nullSchema = Type.Unsafe<null>({ type: "null" });

const workerEntryOutputSchema = Type.Object({
  workerId: Type.String(),
  spec: Type.String(),
  status: Type.String(),
  cwd: Type.String(),
});

const workerStatsOutputSchema = Type.Object({
  total: Type.Number(),
  live: Type.Number(),
  closed: Type.Number(),
  completed: Type.Number(),
  completionRate: Type.Union([Type.Number(), nullSchema]),
  latency: Type.Object({
    sample: Type.Number(),
    medianMs: Type.Union([Type.Number(), nullSchema]),
    minMs: Type.Union([Type.Number(), nullSchema]),
    maxMs: Type.Union([Type.Number(), nullSchema]),
  }),
  admissionRefusals: Type.Number(),
});

const effectEvidenceOutputSchema = Type.Object({
  outputWritten: Type.Boolean(),
  branchAdvanced: Type.Boolean(),
  gatePassed: Type.Boolean(),
  none: Type.Boolean(),
});

export const orchestrateOutputSchema = Type.Union([
  // spawn-worker (success and reuse) and update-worker
  Type.Object({
    entry: workerEntryOutputSchema,
    reused: Type.Optional(Type.Boolean()),
  }),
  // register-worker: the JSON its text serialises
  Type.Object({
    ok: Type.Boolean(),
    entry: Type.Optional(workerEntryOutputSchema),
    reason: Type.Optional(Type.String()),
    reused: Type.Optional(Type.Boolean()),
    refusedBy: Type.Optional(Type.String()),
    offendingId: Type.Optional(Type.String()),
  }),
  // lock-files: the grant, the conflict refusal, and the unknown/closed refusals
  Type.Object({
    ok: Type.Boolean(),
    workerId: Type.Optional(Type.String()),
    granted: Type.Optional(Type.Array(Type.String())),
    already: Type.Optional(Type.Array(Type.String())),
    locks: Type.Optional(
      Type.Record(
        Type.String(),
        Type.Object({
          workerId: Type.String(),
          branch: Type.String(),
          acquiredAt: Type.Number(),
        }),
      ),
    ),
    refusedBy: Type.Optional(Type.String()),
    offendingId: Type.Optional(Type.String()),
    reason: Type.Optional(Type.String()),
    conflicts: Type.Optional(
      Type.Array(Type.Object({ file: Type.String(), holder: Type.String() })),
    ),
  }),
  // list-workers with stats, and the fleet listing
  Type.Object({ stats: workerStatsOutputSchema }),
  Type.Object({
    fleet: Type.Object({
      ownProject: Type.String(),
      projects: Type.Number(),
      rows: Type.Number(),
      printed: Type.Number(),
      shown: Type.Number(),
      terminalUnstamped: Type.Array(
        Type.Object({ workerId: Type.String(), project: Type.String(), status: Type.String() }),
      ),
      collisions: Type.Array(
        Type.Object({ workerId: Type.String(), projects: Type.Array(Type.String()) }),
      ),
    }),
    stats: Type.Optional(workerStatsOutputSchema),
  }),
  // close-worker
  Type.Object({
    entry: workerEntryOutputSchema,
    effectEvidence: Type.Union([effectEvidenceOutputSchema, nullSchema]),
    pane: Type.Object({
      result: Type.String(),
      detail: Type.String(),
      cleared: Type.Boolean(),
    }),
  }),
  // check-worker: the verdict object
  Type.Object({
    workerId: Type.String(),
    status: Type.String(),
    storedStatus: Type.String(),
    blockedBy: Type.Array(Type.String()),
    reason: Type.String(),
    outputFile: Type.Union([Type.String(), nullSchema]),
    outputExists: Type.Boolean(),
    outputAgeSec: Type.Union([Type.Number(), nullSchema]),
    sessionGrowthAgeSec: Type.Union([Type.Number(), nullSchema]),
    branchAhead: Type.Union([Type.Number(), nullSchema]),
    schemaValid: Type.Boolean(),
    resultSchemaMessageOffset: Type.Union([Type.Number(), nullSchema]),
    requestId: Type.Union([Type.String(), nullSchema]),
    checkpoint: Type.Union([
      Type.Object({ phase: Type.String(), step: Type.String(), at: Type.String() }),
      nullSchema,
    ]),
    gateSummary: Type.String(),
    effectEvidence: Type.Union([effectEvidenceOutputSchema, nullSchema]),
    closer: Type.Optional(
      Type.Union([
        Type.Object({
          kind: Type.String(),
          session: Type.Optional(Type.Union([Type.String(), nullSchema])),
          forced: Type.Optional(Type.Boolean()),
        }),
        nullSchema,
      ]),
    ),
  }),
  // verify-and-merge
  Type.Object({
    mergeSha: Type.Optional(Type.String()),
    baseBranch: Type.String(),
    worktreeBranch: Type.String(),
  }),
]);

/** Uniform tool-result shape for the registry actions. */
export function textResult(text: string, details: Record<string, unknown> = {}) {
  return {
    content: [{ type: "text" as const, text }],
    details,
    // The details object is the machine-readable half a script parses for; an
    // empty one (a text-only action) publishes nothing, and a script then
    // receives the text. The cast is the boundary pi's result type draws, not
    // a hole in the declaration: details are JSON data by construction, and
    // `orchestrateOutputSchema` is what the fixture checks them against. This
    // tree's TypeBox surface forbids the runtime validator (`typebox/value`),
    // so the schema is a declaration, not a gate.
    ...(Object.keys(details).length > 0 ? { structuredContent: details as JsonValue } : {}),
  };
}
