/**
 * Orchestrator extension — the `orchestrate` tool's description and parameter
 * schema, including the lifecycle vocabulary clause rendered from
 * WORKER_STATUS_LAYERS.
 */

import { Type } from "typebox";
import {
  WORKER_EFFECT_EVIDENCE_FLAG,
  WORKER_SPECS,
  WORKER_OUTCOMES,
  WORKER_STATUS_LAYERS,
} from "../../lib/orchestrator/index.js";

/**
 * The four lifecycle vocabularies as one clause, rendered from
 * WORKER_STATUS_LAYERS so the tool schema never restates a vocabulary value.
 */
function renderStatusLayers(): string {
  return WORKER_STATUS_LAYERS.map(
    (layer) => `${layer.role} (${layer.values.join("|")}), ${layer.states}`,
  ).join("; ");
}

export const orchestrateDescription =
  "Coordinate parallel agent workers to prevent edit conflicts. Auto-detects the repo root (cwd overrides); without git, lock-only. verify-and-merge requires workerId, merges into an explicit base branch (default main), and claims success only when that base ref actually advanced. A close's stamped `files` row is compared against the census of the revision it names, and a number below that census refuses the merge before any ref moves. It never switches a worktree's branch: the caller's tree is left on the branch it was on, named in the report, and a branch is dropped only when it is actually gone. close-worker also ends the pane its row names (or the `pane` it is given for a row that records none), and leaves alone a pane herdr reports as working or blocked, a pane holding a different agent session, and this process's own pane. It records who performed the close (`closedBy`, resolved from the row's session and the caller's role marker) and refuses a caller that resolves as the row's worker, so a self-closed row cannot read as a seat's verified close; a closed row's status and checkpoint are terminal. lock-files books extra files for a worker mid-run and is refused on conflict with the holder named. " +
  `Worker lifecycle speaks in four vocabularies: ${renderStatusLayers()}.`;

export const orchestrateParameters = Type.Object({
  action: Type.Union(
    [
      Type.Literal("spawn-worker"),
      Type.Literal("register-worker"),
      Type.Literal("update-worker"),
      Type.Literal("check-worker"),
      Type.Literal("list-workers"),
      Type.Literal("close-worker"),
      Type.Literal("verify-and-merge"),
      Type.Literal("release-locks"),
      Type.Literal("list-locks"),
      Type.Literal("check-conflicts"),
      Type.Literal("lock-files"),
    ],
    { description: "The orchestration action to perform" },
  ),
  workerId: Type.Optional(
    Type.String({
      description:
        "Unique worker identifier (e.g. w1). Required by spawn-worker, register-worker, update-worker, check-worker, close-worker, verify-and-merge, and lock-files.",
    }),
  ),
  slug: Type.Optional(
    Type.String({ description: "Kebab-case task description. Required for spawn-worker." }),
  ),
  files: Type.Optional(
    Type.Array(Type.String(), {
      description:
        "File paths the worker will modify. Required for spawn-worker, check-conflicts and lock-files; register/update-worker book them as lock rows.",
    }),
  ),
  branch: Type.Optional(
    Type.String({
      description:
        "Branch name. register/update-worker record it; verify-and-merge resolves it from this argument, the worker's entry, or its lock rows.",
    }),
  ),
  requestId: Type.Optional(
    Type.String({
      description:
        "spawn-worker/register-worker: exactly-once request id for this submission, defaulting to `<workerId>:1` (the workerId plus submission-step key). A retried admission of the same work reuses the entry that request admitted instead of admitting a duplicate.",
    }),
  ),
  baseBranch: Type.Optional(
    Type.String({
      description: "verify-and-merge: the branch the worker's work is merged into (default: main).",
    }),
  ),
  cwd: Type.Optional(
    Type.String({
      description:
        "Git repo root (auto-detected from files if omitted). register-worker names no files " +
        "for a root to be detected from, so it must pass it: the root of the repository that " +
        "owns the project's worker registry, not a subdirectory - the registry is keyed by " +
        "this path.",
    }),
  ),
  spec: Type.Optional(
    Type.String({
      description: `Worker spec (${WORKER_SPECS.join("|")}). Required for spawn-worker and register-worker.`,
    }),
  ),
  outputFile: Type.Optional(
    Type.String({
      description:
        "Deliverable path the worker must produce. Required for spawn-worker; also register/update-worker.",
    }),
  ),
  pane: Type.Optional(
    Type.String({
      description:
        "Worker pane ID (register-worker/update-worker/close-worker). Recorded as a handle only: check-worker does not read it as liveness. close-worker writes it onto a row that records none and closes that pane once the row is closed.",
    }),
  ),
  workspace: Type.Optional(Type.String({ description: "Worker workspace ID (update-worker)." })),
  workerSession: Type.Optional(
    Type.String({
      description:
        "Worker session .jsonl path (register-worker/update-worker). check-worker reads its mtime: a session file written within the last 600s reports status working without a live state.",
    }),
  ),
  status: Type.Optional(
    Type.String({
      description: "Lifecycle status for update-worker (see the tool description).",
    }),
  ),
  priority: Type.Optional(
    // `{ anyOf: [{ type: "number" }, { type: "null" }] }` written as its own
    // keywords: the builder's named constructors have no null literal, and the
    // schema this hand-built object emits is plain JSON Schema.
    Type.Unsafe<number | null>({
      anyOf: [{ type: "number" }, { type: "null" }],
      description:
        "Queue rank: lower runs sooner; null is unranked, which sorts after every ranked row. " +
        "spawn-worker/register-worker record it at admission; update-worker changes or clears it.",
    }),
  ),
  dependsOn: Type.Optional(
    Type.Array(Type.String(), {
      description:
        "Worker ids this row waits for (spawn-worker/register-worker only: dependencies are fixed at admission). " +
        "Refused when an id is unknown, is this worker's own id, or would close a loop; a refused admission writes nothing. " +
        "check-worker reports `blocked`, naming these ids, while any of them is not merged or completed.",
    }),
  ),
  phase: Type.Optional(
    Type.String({
      description:
        "update-worker: checkpoint phase the worker is in (e.g. impl, gates). Requires lastStep; the registry stamps the time.",
    }),
  ),
  lastStep: Type.Optional(
    Type.String({
      description:
        "update-worker: last completed step within phase (e.g. commit, typecheck). Requires phase. check-worker reports this checkpoint when the worker is mid-flight with no live evidence.",
    }),
  ),
  outcome: Type.Optional(
    Type.String({
      description: `Terminal outcome for close-worker (${WORKER_OUTCOMES.join("|")}).`,
    }),
  ),
  gates: Type.Optional(
    Type.Array(
      Type.Object({
        cmd: Type.String(),
        exit: Type.Number(),
        stamp: Type.Optional(
          Type.String({
            description:
              "Population record for a gate whose subject is a file or row population: " +
              '"scanned <n> <unit> at <revision>" (n a non-negative integer, unit one ' +
              "lowercase word, revision a 7-to-40-char hex sha or a ref name). " +
              "verify-and-merge reads a stamped `files` row against that revision's " +
              "tracked-entry census and refuses the merge when the recorded number sits " +
              "below it.",
          }),
        ),
        expect: Type.Optional(
          Type.Union([Type.Literal("pass"), Type.Literal("fail")], {
            description:
              'What this row\'s exit was expected to be; absent reads as "pass". A "fail" ' +
              "row is a falsifier: a command that has to exit non-zero to show the check it " +
              "targets can refuse. Under a completed close a falsifier's zero exit is " +
              "refused (a control that passes proves nothing) and its non-zero exit is " +
              'accepted and stored with the code it produced; a "pass" row keeps the old ' +
              "rule, where a completed close with a non-zero exit is refused.",
          }),
        ),
      }),
      {
        description:
          "Gate evidence for close-worker: command plus exit code, recorded with a timestamp. " +
          `A completed close whose entry carries none of a fresh output file, a branch advance or ` +
          `merge, and a passing gate is flagged "${WORKER_EFFECT_EVIDENCE_FLAG}" (advisory, non-blocking). ` +
          `Every row is also read for well-formedness at close time (parses under sh -n, first token ` +
          `resolves from the worker's own cwd, no top-level decoration, and under a completed ` +
          `outcome an exit the row declared); the read ships in ` +
          "shadow mode, so a failing row is logged and the close proceeds, until " +
          'braid.orchestrator.closeGateWellFormedness is set to "enforce". ' +
          'A row recorded with expect="fail" is a planted control: the close report prints ' +
          "it as `fail` and the register keeps it, so a reader can see which rows were " +
          "meant to refuse." +
          "Rows the seat's production-write class marks as writes are refused unless the close " +
          "records every named preflight piece somewhere in its rows; the class data is the seat's, " +
          "and no class data means no refusal.",
      },
    ),
  ),
  includeClosed: Type.Optional(
    Type.Boolean({ description: "list-workers: include closed entries (default false)." }),
  ),
  includeStats: Type.Optional(
    Type.Boolean({
      description:
        "list-workers: append fleet statistics (spawn->result latency, completion rate, duplicate admissions refused) after the listing (default false). The latency line prints its own sample size.",
    }),
  ),
  fleet: Type.Optional(
    Type.Boolean({
      description:
        "list-workers: read every project registry the way an id-addressed action does, printing one row per worker under the project that holds it (default false: the caller's own registry only, the listing it always printed). A row whose status is terminal with no closedAt is printed with a terminal-unstamped mark rather than left looking live. Composes with includeClosed and includeStats: both apply to the fleet.",
    }),
  ),
  liveStatus: Type.Optional(
    Type.String({
      description:
        "check-worker: herdr lifecycle state (idle|working|blocked|done|unknown) passed by the parent; the tool never queries herdr itself.",
    }),
  ),
  forcedBySeat: Type.Optional(
    Type.Boolean({
      description:
        "close-worker: close a row whose caller resolves as the row's worker. The row records closedBy kind worker with forced=true; reserved for a stuck row whose only reachable session is the worker's, never an ordinary close.",
    }),
  ),
});
