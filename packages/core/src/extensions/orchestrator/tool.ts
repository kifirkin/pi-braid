/**
 * Orchestrator extension — the `orchestrate` tool definition: dispatches each
 * action to its handler and notes the project key the session worked in.
 */

import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { ORCHESTRATE_TOOL } from "./script-policy.js";
import { orchestrateOutputSchema } from "./output-schema.js";
import { orchestrateDescription, orchestrateParameters } from "./tool-schema.js";
import { resolveCwd } from "./lock-helpers.js";
import { noteOwnedWorker, noteProjectKey } from "./settle-arm.js";
import type { OrchestrateParams } from "./types.js";
import { runRegisterWorker, runSpawnWorker, runUpdateWorker } from "./handlers/admission.js";
import {
  runCheckConflicts,
  runListLocks,
  runListWorkers,
  runLockFiles,
  runReleaseLocks,
} from "./handlers/listing.js";
import { runCheckWorker, runCloseWorker, runVerifyAndMerge } from "./handlers/lifecycle.js";

export const orchestrateTool: ToolDefinition<any, any, any> = {
  name: ORCHESTRATE_TOOL,
  exposure: "deferred",
  label: "Orchestrate",
  promptSnippet: "Coordinate parallel agent workers (spawn/check/merge, locks)",
  description: orchestrateDescription,
  parameters: orchestrateParameters,
  outputSchema: orchestrateOutputSchema,
  execute: async (
    _id: string,
    params: OrchestrateParams,
    _signal: AbortSignal,
    _onUpdate: unknown,
    ctx: unknown,
  ) => {
    const repoRoot = resolveCwd(params.cwd, params.files);

    // Every action says where this session orchestrated, which is what the
    // settle-time arm reads: a seat usually runs in its own directory while the
    // rows it writes live under the repositories it works in, so the session's
    // cwd is not where its fleet is. An action that names a worker also says
    // which rows are this session's to watch: the registry has no
    // spawning-session field, so the call itself is the ownership record.
    noteProjectKey(ctx, repoRoot ?? process.cwd());
    noteOwnedWorker(ctx, params.workerId);

    switch (params.action) {
      case "spawn-worker":
        return runSpawnWorker(params, repoRoot);
      case "register-worker":
        return runRegisterWorker(params);
      case "update-worker":
        return runUpdateWorker(params, repoRoot);
      case "list-workers":
        return runListWorkers(params, repoRoot);
      case "close-worker":
        return runCloseWorker(params, ctx, repoRoot);
      case "check-worker":
        return runCheckWorker(params, ctx, repoRoot);
      case "verify-and-merge":
        return runVerifyAndMerge(params, repoRoot);
      case "release-locks":
        return runReleaseLocks(params, repoRoot);
      case "list-locks":
        return runListLocks(repoRoot);
      case "check-conflicts":
        return runCheckConflicts(params, repoRoot);
      case "lock-files":
        return runLockFiles(params, repoRoot);
      default:
        throw new Error(`Unknown action: ${params.action}`);
    }
  },
};
