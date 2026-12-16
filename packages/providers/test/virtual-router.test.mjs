#!/usr/bin/env node
/**
 * virtual-router.test.mjs
 *
 * Behavior pins for packages/providers/virtual-router.ts, offline: the pure
 * selection policy behind the `braid/auto` virtual model plus the registration
 * glue that wires it to injected readers.
 *
 * Covers:
 *   1. User selection across a healthy/exhausted ring: the first route in
 *      configured order that reports a usable key and no fresh death wins; a
 *      spent route, a fresh death (model-scoped), and a ring with no state file
 *      (fail-open) each change the answer the way the policy documents.
 *   2. Continuation stickiness: a `continuation` request returns the previous
 *      physical model unchanged (same object) even when its route has since
 *      gone spent, and an unchanged choice stores no new session state.
 *   3. Retry moves off a spent route: a spent/dead failed route reroutes onto
 *      the first healthy route that serves the failed model id (through that
 *      route's `models` map); a healthy failed route stays put; a model no
 *      other route serves stays put.
 *   4. Level resolution for both top names: `xhigh` and `max` both land on the
 *      target model's declared ceiling (including when the target spells that
 *      bucket with the other name), an unsupported mid level drops to the
 *      highest supported level at or below, and a non-reasoning model offers
 *      `off` alone.
 *   5. No collision with a physical catalog id: registration is skipped with
 *      ONE log line when the provider already ships a physical `auto`; the
 *      registered definition declares no context window, max tokens or input
 *      types, so pi reads the physical model it routed to; the returned model
 *      is the registry's own object (capabilities are never raised).
 *   6. The logical base id is never the virtual id: `auto` configured as the
 *      default model resolves to an id the route table serves (widest
 *      coverage, ties by first appearance), a normal logical id passes
 *      through, and the derived base selects a physical route by health.
 *   7. A second provider entry: the same router registered under a second
 *      route-table id answers from its own provider's route, walks to the
 *      next route's translated id when its leading route is spent or freshly
 *      dead, and skips only its own entry when that provider already ships a
 *      physical `auto`.
 *
 * Harness: the REAL module is compiled with the package's local tsc (CJS emit)
 * into a temp dir OUTSIDE the repo. The module has no runtime imports (pi's
 * types are type-only), so it loads under plain CJS with no registry and no
 * network.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getCheckCounts, loadModule } from "./virtual-router-harness.mjs";
import {
  runRetryCases,
  runSelectionCases,
} from "./virtual-router-routing-cases.mjs";
import { runThinkingLevelCases } from "./virtual-router-level-cases.mjs";
import { runRegistrationCases } from "./virtual-router-registration-cases.mjs";
import {
  runLogicalBaseCases,
  runScopeCases,
} from "./virtual-router-base-scope-cases.mjs";
import { runSecondEntryCases } from "./virtual-router-second-entry-cases.mjs";

async function run() {
  const buildDir = mkdtempSync(join(tmpdir(), "pi-braid-vrouter-build-"));
  try {
    const vr = loadModule(buildDir);

    runSelectionCases(vr);
    runRetryCases(vr);
    runThinkingLevelCases(vr);
    runRegistrationCases(vr);
    runLogicalBaseCases(vr);
    runSecondEntryCases(vr);
    runScopeCases(vr);

    const { total, failures } = getCheckCounts();
    console.log(`\n${total - failures}/${total} checks passed`);
    if (failures > 0) process.exit(1);
  } finally {
    rmSync(buildDir, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
