/**
 * Orchestrator extension — multi-agent coordination.
 *
 * Registers the `orchestrate` tool for managing parallel agent workers.
 * Supports branch-per-worker, a per-project worker registry (admission,
 * lifecycle, structured result-location verdicts), file-lock awareness,
 * conflict detection, and merge verification.
 *
 * Git operations auto-detect the repo root from the `files` parameter,
 * so orchestrate works from ANY cwd (including ~/.pi/agent). Falls back
 * to lock-only coordination when no git repo is found.
 *
 * Workers can be spawned via herdr (recommended) or manual instructions.
 *
 * This is the implementation counterpart to skills/orchestrator/SKILL.md.
 *
 * Two lifecycle invariants live beside the tool, because both are about the
 * fleet and both need the registry this module owns:
 *
 *   - A session that settles while a worker it owns is live must leave
 *     something scheduled to wake it. The seat arms that timer itself after a
 *     dispatch, and a turn that ends on the dispatch arms nothing at all, so
 *     the arm is taken here at the turn end, where the failing state is
 *     already visible, instead of being asked of the seat again.
 *   - A worker's terminal transition must not leave its pane standing. The
 *     registry knows the pane and the close; the renderer will not close a
 *     pane when an interactive agent stops, so the close path does it.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { ORCHESTRATE_TOOL, orchestrateScriptRefusal } from "./script-policy.js";
import { registerScriptCallPolicy } from "../../lib/config/script-call-policy.js";
import { createLogger } from "../../lib/core/logger.js";
import { TURN_END } from "../../lib/core/event-names.js";
import { publishSessionRole } from "../../lib/state/global-state.js";
import { orchestrateTool } from "./tool.js";
import { armMissingWorkerTimers } from "./settle-arm.js";
import { ENV_SESSION_ROLE } from "./caller-identity.js";

const log = createLogger("orchestrator");

// Extension Factory

export default function orchestratorExtension(pi: ExtensionAPI): void {
  // The launch-time role is this extension's fact (it exports the marker into a
  // worker's pane); the tool-profile owner reads it from the published slot.
  publishSessionRole(
    process.env[ENV_SESSION_ROLE]?.trim().toLowerCase() === "worker" ? "worker" : "seat",
  );

  // A script may not end or land another agent's work; the words for that live
  // in `script-policy.ts`, and the codemode guard reads the registration.
  registerScriptCallPolicy(ORCHESTRATE_TOOL, (input) => orchestrateScriptRefusal(input?.action));
  pi.registerTool(orchestrateTool);
  log.info("[orchestrator] registered orchestrate tool");

  // The settle-time arm. It rides the harness event rather than a polling
  // loop: the state it looks for (a session settling with a live worker no
  // timer names) becomes true exactly here, so there is no delay to tune and no
  // second opinion about when the session is idle. A throw from this handler
  // would follow the turn end out, so the body is caught whole: an arm that
  // cannot be taken is a log line, never a broken turn.
  pi.on(TURN_END, (_event: unknown, ctx: unknown) => {
    try {
      const note = armMissingWorkerTimers(ctx);
      if (note) log.info(`[orchestrator] settle: ${note}`);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      log.warn(`[orchestrator] settle-time arm failed (the turn end stands): ${reason}`);
    }
  });
}
