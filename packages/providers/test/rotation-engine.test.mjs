#!/usr/bin/env node
/**
 * rotation-engine.test.mjs
 *
 * Regression suite for the route-order rotation engine (packages/providers):
 * on a death the walk is consulted for, the engine walks the registered routes
 * IN ARRAY ORDER and engages the first route that is not the dead route, has a
 * usable key, and can serve the dead turn's model id — directly or through its
 * `models` map.
 *
 * Covers:
 *   1. Walk order: the first usable + serviceable route wins; the dead route is
 *      skipped; routes that are unconfigured (no keys), fully in backoff, or
 *      unable to serve the model id are passed over and the walk continues; a
 *      route missing from the registration table is passed over too.
 *   2. `models` map mapping: the engage switches the session to the route's OWN
 *      id for that model, not the dead turn's id.
 *   3. Direct id-sharing: a route that natively serves the model id (no map)
 *      engages on the same id — the agent-zero ⇄ venice-direct zero-map property.
 *   4. Engage failure → skip → next candidate: a `setModel` returning false for
 *      one candidate never stops the walk.
 *   5. All candidates skipped/failed → no retry marker, ONE inert notice per
 *      episode attempt (never twice, even across repeated deaths).
 *   6. One engage per route per episode: a second death from the route that
 *      opened the episode is inert, and only the death of the route the walk is
 *      currently serving advances the walk; a fail-back/reset re-arms it.
 *   7. Session reset: `reset()` clears the episode so the next death engages
 *      again with fresh state.
 *   8. Default-pair parity: with the routes array absent (the DEFAULT_ROUTES
 *      order agent-zero then venice-direct), an agent-zero death still engages venice-direct.
 *   9. Probe steering: a route whose recorded probe measured it `unavailable`
 *      is skipped while that verdict is fresh — a fresh verdict moves the walk
 *      on and is reported once through the existing throttled log channel; a
 *      verdict older than the bound, a `degraded` verdict, and no verdict at
 *      all leave the route engaged; `probeFreshnessMs: 0` (and a negative
 *      value) ignores the probe entirely; the state shaped like today's live
 *      file (both live routes `degraded`, agent-zero absent) is asserted byte-identical
 *      to the same walk built without probe steering; and when steering leaves
 *      nothing eligible the existing no-route diagnostic stands.
 *  10. `braid.providers.probeFreshnessMs` resolution: default 15 minutes,
 *      explicit values (0 and a negative value are the off switch, kept
 *      verbatim), and an unusable value keeping the default plus ONE diagnostic.
 *
 * Cases live in sibling case modules (rotation-engine-walk-cases.mjs,
 * rotation-engine-probe-cases.mjs, rotation-engine-settings-cases.mjs,
 * rotation-engine-fallback-cases.mjs) over rotation-engine-harness.mjs, which
 * owns the check ledger, the constants, the compiler loader and the engage-deps
 * recorder.
 *
 * Harness: the REAL modules (ring-lifecycle, key-ring, log) are compiled with
 * the package's own local tsc (CJS emit) into <repoRoot>/.rotation-build/ and
 * driven with no network and no pi-ai import. HOME is redirected to an isolated
 * temp dir so key-ring persistence never touches the real ~/.pi/agent, and the
 * keyspace is sanitized so ambient keys cannot leak into the rings.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  GAMMA_ID,
  MAPPED_ID,
  VENICE_MODEL,
  buildDir,
  getCheckCounts,
  loadModules,
} from "./rotation-engine-harness.mjs";
import { runWalkCases } from "./rotation-engine-walk-cases.mjs";
import { runProbeCases } from "./rotation-engine-probe-cases.mjs";
import { runSettingsCases } from "./rotation-engine-settings-cases.mjs";
import { runFallbackCases } from "./rotation-engine-fallback-cases.mjs";

async function run() {
  const scratch = mkdtempSync(join(tmpdir(), "pi-braid-rotation-engine-"));
  try {
    process.env.HOME = scratch;
    for (const key of Object.keys(process.env)) {
      if (
        /^(AGENT_ZERO_API_KEY|VENICE_API_KEY|ALPHA_KEY|BETA_KEY|GAMMA_KEY|DELTA_KEY|OPENROUTER_API_KEY|XKEY_KEY|YKEY_KEY|BOTH_KEY)(_P\d+)?$/.test(
          key,
        )
      ) {
        delete process.env[key];
      }
    }
    // agent-zero (built-in) + the direct route + four fixture routes.
    process.env.AGENT_ZERO_API_KEY = "gateway-test-key-0";
    process.env.VENICE_API_KEY = "direct-test-key-0";
    process.env.ALPHA_KEY = "alpha-test-key-0";
    process.env.GAMMA_KEY = "gamma-test-key-0";
    process.env.DELTA_KEY = "delta-test-key-0";
    process.env.OPENROUTER_API_KEY = "openrouter-test-key-0";
    // BETA_KEY intentionally unset → an unconfigured ring (total === 0).

    const { rl, keyRing, log } = loadModules();

    // Register the fixture routes once, in a deterministic table.
    // agent-zero stands in for the registered gateway route (it is the dead route in
    // most blocks, but the parity check needs it as a live candidate too — the
    // live route table registers it first).
    rl.registerRoute({
      providerId: "agent-zero",
      keys: "AGENT_ZERO_API_KEY",
      modelIds: [VENICE_MODEL],
      ring: keyRing.createKeyRing({
        prefix: "AGENT_ZERO_API_KEY",
        stateFile: "agent-zero",
        healthInRotationInfo: true,
      }),
    });
    const directRing = keyRing.createKeyRing({
      prefix: "VENICE_API_KEY",
      stateFile: "venice-direct",
      healthInRotationInfo: true,
    });
    rl.registerRoute({
      providerId: "venice-direct",
      keys: "VENICE_API_KEY",
      modelIds: [VENICE_MODEL],
      ring: directRing,
    });
    rl.registerRoute({
      providerId: "alpha",
      keys: "ALPHA_KEY",
      modelIds: ["alpha/only"],
      models: { [VENICE_MODEL]: MAPPED_ID },
      ring: keyRing.createKeyRing({
        prefix: "ALPHA_KEY",
        stateFile: "alpha",
        healthInRotationInfo: true,
      }),
    });
    rl.registerRoute({
      providerId: "beta",
      keys: "BETA_KEY",
      modelIds: [VENICE_MODEL],
      ring: keyRing.createKeyRing({
        prefix: "BETA_KEY",
        stateFile: "beta",
        healthInRotationInfo: true,
      }),
    });
    rl.registerRoute({
      providerId: "gamma",
      keys: "GAMMA_KEY",
      modelIds: ["gamma/only"],
      models: { [VENICE_MODEL]: GAMMA_ID },
      ring: keyRing.createKeyRing({
        prefix: "GAMMA_KEY",
        stateFile: "gamma",
        healthInRotationInfo: true,
      }),
    });
    rl.registerRoute({
      providerId: "delta",
      keys: "DELTA_KEY",
      modelIds: [VENICE_MODEL],
      ring: keyRing.createKeyRing({
        prefix: "DELTA_KEY",
        stateFile: "delta",
        healthInRotationInfo: true,
      }),
    });
    // The live route table's third entry, with the model surface the live
    // settings give it (a models map, no native id) — an agent-zero death for
    // VENICE_MODEL passes it over for the SAME reason before and after probe
    // steering, which is what the parity check below asserts.
    rl.registerRoute({
      providerId: "openrouter",
      keys: "OPENROUTER_API_KEY",
      modelIds: [],
      models: { "deepseek-v4-1-flash": "deepseek/deepseek-v4-flash" },
      ring: keyRing.createKeyRing({
        prefix: "OPENROUTER_API_KEY",
        stateFile: "openrouter",
        healthInRotationInfo: true,
      }),
    });

    const engineFor = (order) => rl.createRotationEngine({ order });

    await runWalkCases({ rl, engineFor });
    await runProbeCases({ rl, log });
    runSettingsCases({ rl, scratch });
    await runFallbackCases({ rl, keyRing });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
    rmSync(buildDir, { recursive: true, force: true });
  }

  const { total, failures } = getCheckCounts();
  console.log(`\n${total - failures}/${total} checks passed`);
  process.exit(failures > 0 ? 1 : 0);
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
