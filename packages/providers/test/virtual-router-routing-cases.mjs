/**
 * virtual-router-routing-cases.mjs
 *
 * User selection and retry cases for virtual-router.test.mjs: routing by route
 * health across a healthy/exhausted ring (section 1) and rerouting off a spent
 * or dead failed route (section 3).
 */
import {
  FRESHNESS_MS,
  NOW,
  check,
  entry,
  snapshot,
} from "./virtual-router-harness.mjs";

export function runSelectionCases(vr) {
  // ── 1. User selection across healthy/exhausted ring ────────────────────
  console.log("# 1. user selection by health");
  {
    const healthy = entry("route-a", { ring: { usable: 1, total: 2 } });
    const spentRing = entry("route-b", { ring: { usable: 0, total: 2 } });
    const third = entry("route-c");
    const opts = {
      logicalModelId: "shared/flash",
      now: NOW,
      freshnessMs: FRESHNESS_MS,
    };

    const first = vr.selectRouteByHealth(
      snapshot([healthy, spentRing, third]),
      opts,
    );
    check(
      "first healthy route wins",
      first && first.provider === "route-a" && first.modelId === "shared/flash",
      JSON.stringify(first),
    );

    const afterSpend = vr.selectRouteByHealth(
      snapshot([
        entry("route-a", { ring: { usable: 0, total: 2 } }),
        spentRing,
        third,
      ]),
      opts,
    );
    check(
      "spent ring takes the route out",
      afterSpend && afterSpend.provider === "route-c",
      JSON.stringify(afterSpend),
    );

    const noRingState = vr.selectRouteByHealth(
      snapshot([entry("route-a", { ring: null }), third]),
      opts,
    );
    check(
      "absent ring state fails open",
      noRingState && noRingState.provider === "route-a",
      JSON.stringify(noRingState),
    );

    const freshDeath = entry("route-a", {
      deathClass: "request-shape",
      deathAt: NOW - 1000,
      deathModelId: "shared/flash",
    });
    const afterDeath = vr.selectRouteByHealth(
      snapshot([freshDeath, third]),
      opts,
    );
    check(
      "fresh model-scoped death parks the route",
      afterDeath && afterDeath.provider === "route-c",
      JSON.stringify(afterDeath),
    );

    const otherModelDeath = entry("route-a", {
      deathClass: "request-shape",
      deathAt: NOW - 1000,
      deathModelId: "shared/other",
    });
    const notParked = vr.selectRouteByHealth(
      snapshot([otherModelDeath, third]),
      opts,
    );
    check(
      "a death for another model does not park the route",
      notParked && notParked.provider === "route-a",
      JSON.stringify(notParked),
    );

    const staleDeath = entry("route-a", {
      deathClass: "request-shape",
      deathAt: NOW - FRESHNESS_MS - 1,
      deathModelId: "shared/flash",
    });
    const afterStale = vr.selectRouteByHealth(
      snapshot([staleDeath, third]),
      opts,
    );
    check(
      "a stale death no longer parks the route",
      afterStale && afterStale.provider === "route-a",
      JSON.stringify(afterStale),
    );

    const offSwitch = vr.selectRouteByHealth(snapshot([staleDeath, third]), {
      ...opts,
      freshnessMs: 0,
      now: NOW,
    });
    check(
      "freshnessMs 0 turns the death leg off",
      offSwitch && offSwitch.provider === "route-a",
      JSON.stringify(offSwitch),
    );

    const translated = entry("route-b", {
      modelIds: [],
      models: { "shared/flash": "route-b/flash-x" },
    });
    const mapped = vr.selectRouteByHealth(
      snapshot([spentRing, translated]),
      opts,
    );
    check(
      "models map translates the dispatch id",
      mapped &&
        mapped.provider === "route-b" &&
        mapped.modelId === "route-b/flash-x",
      JSON.stringify(mapped),
    );

    const noneServe = vr.selectRouteByHealth(
      snapshot([entry("route-a", { modelIds: [], models: {} })]),
      opts,
    );
    check("no route serving the id selects nothing", noneServe === null);

    const unhealthyFallback = vr.selectAnyRoute(
      snapshot([
        entry("route-a", { ring: { usable: 0, total: 1 } }),
        entry("route-b", { ring: { usable: 0, total: 1 } }),
      ]),
      opts,
    );
    check(
      "selectAnyRoute ignores health for the last resort",
      unhealthyFallback && unhealthyFallback.provider === "route-a",
      JSON.stringify(unhealthyFallback),
    );
  }
}

export function runRetryCases(vr) {
  // ── 3. Retry moves off a spent route ──────────────────────────────────
  console.log("# 3. retry off a spent route");
  {
    const opts = {
      now: NOW,
      freshnessMs: FRESHNESS_MS,
      logicalModelId: null,
    };
    const spent = entry("route-a", {
      ring: { usable: 0, total: 2 },
      models: { "shared/flash": "route-a/flash" },
    });
    const healthy = entry("route-b", {
      models: { "shared/flash": "route-b/flash" },
    });
    const moved = vr.selectRetryRoute(snapshot([spent, healthy]), {
      ...opts,
      failedProvider: "route-a",
      failedModelId: "shared/flash",
    });
    check(
      "spent failed route reroutes through the models map",
      moved &&
        moved.provider === "route-b" &&
        moved.modelId === "route-b/flash",
      JSON.stringify(moved),
    );

    const healthyFailed = entry("route-a", {
      models: { "shared/flash": "route-a/flash" },
    });
    const stayed = vr.selectRetryRoute(snapshot([healthyFailed, healthy]), {
      ...opts,
      failedProvider: "route-a",
      failedModelId: "shared/flash",
    });
    check("a healthy failed route stays put", stayed === null);

    const exclusivelyServed = vr.selectRetryRoute(
      snapshot([
        spent,
        entry("route-b", { modelIds: [], models: { "other/only": "x" } }),
      ]),
      { ...opts, failedProvider: "route-a", failedModelId: "shared/flash" },
    );
    check("no other route serves the id ⇒ stay", exclusivelyServed === null);

    const unknownRoute = vr.selectRetryRoute(snapshot([healthy]), {
      ...opts,
      failedProvider: "ghost",
      failedModelId: "shared/flash",
    });
    check("an unknown failed route stays put", unknownRoute === null);

    const deadScoped = entry("route-a", {
      deathClass: "request-shape",
      deathAt: NOW - 10,
      deathModelId: "shared/flash",
      models: { "shared/flash": "route-a/flash" },
    });
    const movedOffDeath = vr.selectRetryRoute(snapshot([deadScoped, healthy]), {
      ...opts,
      failedProvider: "route-a",
      failedModelId: "shared/flash",
    });
    check(
      "a dead (not spent) failed route also moves",
      movedOffDeath && movedOffDeath.provider === "route-b",
      JSON.stringify(movedOffDeath),
    );
  }
}
