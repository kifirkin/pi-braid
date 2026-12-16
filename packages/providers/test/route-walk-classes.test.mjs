#!/usr/bin/env node
/**
 * route-walk-classes.test.mjs
 *
 * The route walk's failure class and its bound (packages/providers):
 *
 *   1. Class-triggered walk (shape class). An HTTP 4xx the key classifier does
 *      not claim (neither quota/auth/403 nor a context-window/payload error,
 *      and not a WAF page) reaches the walk WITHOUT touching the key ring: the
 *      ring's usable count and its state file are unchanged, the turn still
 *      gets a retry marker, and the walk engages the next eligible route.
 *   2. Route death record. The rejected (route, request) pair is recorded in
 *      the route-state store: the shape class, the HTTP status and the model
 *      id, and NO key hash. Freshness reuses the walk's existing bound
 *      (`probeFreshnessMs`), so a fresh shape death for the same (model id,
 *      status) is passed over by a later walk and reported once through the
 *      throttled skip channel; past the bound the route is eligible again.
 *   3. Convergence stop. When the route the walk engaged rejects the SAME
 *      request shape with the SAME status, two routes have agreed the request
 *      is at fault: the walk stops, says so once, and engages nothing further.
 *   4. Bounded episode chain (key class). The walk is triggered by the failure
 *      class, not by the ring's health, and once an episode is open only the
 *      death of the route the walk is currently serving advances it. A death
 *      of a route the walk did not choose — including a repeated death of the
 *      route that OPENED the episode — stays inert, and the episode's fail-back
 *      target remains the route that opened it.
 *   5. Bound (shape class). The walk is one-directional within an episode: the
 *      route whose death opened it is never re-engaged, so an episode engages
 *      at most |order| - 1 routes and the last death finds nothing left.
 *   6. Spent allowance (key class). An HTTP 429 that reports a spent usage/
 *      plan allowance ("Go usage limit exceeded") is a key-class death: the
 *      route cannot serve the turn until the allowance resets, so the ring is
 *      exhausted, the walk engages the next route, and the turn is handed the
 *      rotation marker. A plain throttle 429 stays `none` (the deliberate
 *      carve-out), and a bare 429 status is never what classifies.
 *   7. Spent allowance, pi-ai-fatal type name. The same condition reported as
 *      a vendor *type* name (GoUsageLimitError) is on pi-ai's non-retryable
 *      list, so pi-core refuses the turn retry whatever the marker says: the
 *      walk still engages (future turns move to the live route), but no marker
 *      is appended - history keeps its real error.
 *   8. Catalog-route attribution. A route registered through the composition
 *      root's catalog mapping seam carries the descriptor's `models` map, so a
 *      shape rejection of an id only that map can translate still engages the
 *      route (the incident: a turn on opencode-go's own dotted id, with the agent-zero
 *      gateway the one healthy route able to serve it). The failing route's
 *      request-shape death is recorded even when the plan finds no candidate.
 *   9. Capacity refusal (capacity class). A cell-capacity answer
 *      ("prefill_cap_refused ... the cell is at capacity") is a fact about the
 *      model id, not about a key: no ring counter and no key-ring state file
 *      moves, the walk engages a sibling route serving the SAME logical model
 *      through that route's `models` map, and the refusing route records a
 *      `model-capacity` death. That death passes a route over for the same
 *      model id only, for its own short bound, and the no-candidate path names
 *      the fact (the id, the bound, the untouched ring) instead of a credential.
 *      The 403-wrapped form is in the same fixture: a status the key predicate
 *      claims must not outrank the sentence.
 *  10. Transport class (the route never answered). A connect timeout that
 *      reports the route's own host and port (`... attempted address:
 *      <host>:443, timeout: ...`) names no HTTP status, so it must not reach
 *      the walk as a request the route refused: the class is `transport`, the
 *      status is null, no key is exhausted, no plan is built, no notice claims
 *      a refusal and the turn is handed no marker. A status the text frames
 *      (`status 503`, `HTTP 400`, a leading `400 Bad Request`) is still read,
 *      the capacity and payload classes keep their precedence, and the four
 *      key-ness rows stay key-ness. The control beside it is a shape refusal
 *      on the same two routes, which still rotates and still records its death.
 *
 * Harness (the pattern rotation-engine.test.mjs establishes): the REAL modules
 * (ring-lifecycle, key-ring, log, route-state) are compiled with the package's
 * own local tsc (CJS emit) into a temp dir OUTSIDE the repo and driven with no
 * network and no pi-ai import. HOME is redirected to an isolated temp dir, so
 * no ring/route state file outside it is touched, and the keyspace is sanitized
 * so ambient keys cannot leak into the rings. Routes are registered through the
 * real registerRoute seam with real rings from createKeyRing; the walk runs
 * through the real createRotationEngine, and the agent-loop cases enter through
 * the real handleMessageEnd with the rotation hook wired the way the extension
 * wires it (index.ts). Only setModel/notify (the pi-core boundary) are fakes.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  FRESHNESS_MS,
  SHARED_MODEL,
  getCheckCounts,
  getNowMs,
  installLogSink,
  loadModules,
  readIfExists,
} from "./route-walk-classes-harness.mjs";
import { runAllowanceCatalogCases } from "./route-walk-classes-allowance-catalog.mjs";
import { runCapacityCases } from "./route-walk-classes-capacity.mjs";
import { runShapeWalkCases } from "./route-walk-classes-shape.mjs";
import { runTransportCases } from "./route-walk-classes-transport.mjs";

async function run() {
  const scratch = mkdtempSync(join(tmpdir(), "pi-braid-walk-classes-"));
  const buildDir = mkdtempSync(join(tmpdir(), "pi-braid-walk-build-"));
  let logApi = null;
  try {
    process.env.HOME = scratch;
    const owned =
      /^(DEAD_KEY|MIDDLE_KEY|HEALTHY_KEY|OTHER_KEY|AGENT_ZERO_API_KEY|VENICE_API_KEY|OPENROUTER_API_KEY)(_P\d+)?$/;
    for (const key of Object.keys(process.env)) {
      if (owned.test(key)) delete process.env[key];
    }
    process.env.DEAD_KEY = "dead-key-0";
    process.env.MIDDLE_KEY = "middle-key-0";
    process.env.HEALTHY_KEY = "healthy-key-0";
    process.env.OTHER_KEY = "other-key-0";

    const { rl, keyRing, log, rs } = loadModules(buildDir);
    logApi = log;
    const keyRingStatePath = (routeId) =>
      join(scratch, ".pi", "agent", `.key-ring-state-${routeId}.json`);
    const routeStatePath = join(
      scratch,
      ".pi",
      "agent",
      ".provider-route-state.json",
    );
    /** The persisted route-state document, or null when nothing was written. */
    const readRouteStateDisk = () => {
      const raw = readIfExists(routeStatePath);
      return raw ? JSON.parse(raw) : null;
    };

    // Three routes serving one shared model id, in table order, plus a fourth
    // that owns the same model id but is NOT in the walk order (the route whose
    // death the walk did not choose).
    for (const [providerId, prefix] of [
      ["dead", "DEAD_KEY"],
      ["middle", "MIDDLE_KEY"],
      ["healthy", "HEALTHY_KEY"],
      ["other", "OTHER_KEY"],
    ]) {
      rl.registerRoute({
        providerId,
        keys: prefix,
        modelIds: [SHARED_MODEL],
        ring: keyRing.createKeyRing({
          prefix,
          stateFile: providerId,
          healthInRotationInfo: true,
        }),
      });
    }

    // The reset for every route-state test: the store's file must start absent.
    rmSync(routeStatePath, { force: true });

    // The engine, wired the way index.ts wires it: the walk order is the route
    // table, freshness is the bound it already consumes, the recorded deaths
    // are read from the store as data, and a shape death is written through the
    // store's own writer (the walk itself never touches a file).
    const routeDeathsFromStore = () => {
      const verdicts = new Map();
      for (const [routeId, entry] of Object.entries(
        rs.readRouteState().routes,
      )) {
        if (entry.deathClass === null) continue;
        verdicts.set(routeId, {
          class: entry.deathClass,
          modelId: entry.deathModelId ?? null,
          status: entry.deathStatus ?? null,
          at: entry.deathAt,
        });
      }
      return verdicts;
    };
    const engineFor = (order) =>
      rl.createRotationEngine({
        order,
        now: () => getNowMs(),
        probeFreshnessMs: FRESHNESS_MS,
        routeDeaths: routeDeathsFromStore,
        recordRouteDeath: (providerId, death) =>
          rs.recordDeath(providerId, death),
      });

    // The index.ts wiring for a message_end rotation hook.
    const hooksFor = (engine, fb) => ({
      rotation: {
        onRingExhausted: (providerId, errText, modelId) =>
          engine.maybeEngage(providerId, errText, modelId, fb.deps),
      },
    });
    installLogSink(log);

    const ctx = {
      rl,
      keyRing,
      engineFor,
      hooksFor,
      readRouteStateDisk,
      keyRingStatePath,
      routeStatePath,
    };
    await runShapeWalkCases(ctx);
    await runAllowanceCatalogCases(ctx);
    await runCapacityCases(ctx);
    await runTransportCases(ctx);
  } finally {
    logApi?.setProvidersLogSink?.(undefined);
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
