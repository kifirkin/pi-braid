#!/usr/bin/env node
/**
 * ring-health.test.mjs
 *
 * Behavior pins for packages/providers/ring-health.ts, offline: the read-only
 * health surface over the two state files. The reader's contract is narrow, so
 * the suite pins it tightly:
 *
 *   1. Absent file = `present: false` and SILENCE; a malformed, partial or
 *      wrong-version file = `present: false` plus exactly ONE diagnostic, never
 *      a throw. Each corruption case runs in its own process so the diagnostic
 *      throttle cannot mask a case; a repeat-read case pins that the throttle
 *      holds the line at one.
 *   2. A well-formed ring file carries its envelope through and maps all five
 *      entry fields; a clear entry reports `exhaustedBy: null`.
 *   3. Hash-only: the output carries `keyHash` and never a sibling key value,
 *      even when the file (hypothetically) holds one - the reader copies named
 *      fields and nothing else.
 *   4. Entries are normalized leniently: one entry without a hash is dropped,
 *      the rest survive.
 *   5. `routeHealth` reports the union of the ids the caller names, the routes
 *      the route document carries and the providers with a ring file; a route
 *      with only one of the two sources still reports what it has.
 *   6. Paths: with no path given the reader looks in `<HOME>/.pi/agent`, where
 *      the writers put the files; and a real key-ring exhaustion is read back
 *      through this reader hash-only, which is the writer/reader schema check.
 *   7. Read-only: after reads the file bytes, its mtime and the directory
 *      listing are unchanged - no lock, no temp file, no write.
 *
 *   7. Rendering: the text the `ring_health` tool hands the model renders one
 *      line per provider plus a summary line - revision, save time, active
 *      index, usable/total, each key's state - and reports a missing or
 *      malformed file as "no ring state" without throwing; the summary handed
 *      to `details` and that text both drop every hash, so neither can carry
 *      key material into a session log.
 *
 *   9. A recorded death with no probe is still printed: the shape walk is that
 *      record's only writer, so the operator surface must show it.
 *
 *   9. Death currency: a recorded death is marked `(expired)` exactly when the
 *      router's own gate would ignore it (`deathInForce`) - inside the window
 *      the line is unchanged, a death exactly AT the bound is out, an untimed
 *      death is out, and the off switch (`freshnessMs <= 0`) expires all of
 *      them. The marker is checked against the gate itself, so a re-derived age
 *      test in the renderer fails here.
 *
 *  10. Route order line: the text's first line is the configured preference
 *      order handed in by the caller (the same order the rotation engine
 *      walks), first to last - one name for a one-route config, an explicit
 *      "none configured" for an empty one, and never an order derived from
 *      the report's own route list.
 *
 *  11. Exhausted-route publication: the record core reads says nothing while
 *      a route has a usable key, carries the ring's own counts and the
 *      earliest key's return (as a clock) once every key is spent, is
 *      withdrawn when a key returns, and never exists for a ring with no keys
 *      at all. Records are per route, hash-free and copied out.
 *
 * Harness: the REAL modules (ring-health, route-state, key-ring, log) are
 * compiled with the package's local tsc (CJS emit) into
 * <repoRoot>/.ring-health-build/ (removed again on the way out). Cases
 * select files by an explicit `stateDir`, so nothing touches the real
 * ~/.pi/agent; the one default-path case points HOME at a scratch directory.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildDir,
  createCaseHelpers,
  getCheckCounts,
  loadModules,
} from "./ring-health-harness.mjs";
import { runReaderCases } from "./ring-health-reader-cases.mjs";
import { runRenderCases } from "./ring-health-render-cases.mjs";
import { runCurrencyOrderCases } from "./ring-health-currency-order-cases.mjs";
import { runExhaustionCases } from "./ring-health-exhaustion-cases.mjs";

function run() {
  const scratch = mkdtempSync(join(tmpdir(), "pi-braid-ring-health-"));
  try {
    const { caseDir, writeRing } = createCaseHelpers(scratch);

    const mods = loadModules();
    const { ringHealth, routeHealth, formatRingHealth, summarizeRouteHealth } =
      mods.ringHealth;
    const { deathInForce } = mods.virtualRouter;
    const { keyRing } = mods;

    const ctx = {
      mods,
      caseDir,
      writeRing,
      ringHealth,
      routeHealth,
      formatRingHealth,
      summarizeRouteHealth,
      deathInForce,
      keyRing,
    };

    runReaderCases(ctx);
    runRenderCases(ctx);
    runCurrencyOrderCases(ctx);
    runExhaustionCases(ctx);

    const { total, failures } = getCheckCounts();
    if (failures > 0) {
      console.error(`\n${total - failures}/${total} checks passed`);
      process.exit(1);
    }
    console.log(`\n${total}/${total} checks passed`);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
    rmSync(buildDir, { recursive: true, force: true });
  }
}

run();
