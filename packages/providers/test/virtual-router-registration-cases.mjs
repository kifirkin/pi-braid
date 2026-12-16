/**
 * virtual-router-registration-cases.mjs
 *
 * Registration cases for virtual-router.test.mjs: the collision guard,
 * capability non-raising, the routed model and the snapshot reuse window
 * (section 5 and cache reuse).
 */
import {
  FRESHNESS_MS,
  NOW,
  check,
  entry,
  model,
  snapshot,
} from "./virtual-router-harness.mjs";

export function runRegistrationCases(vr) {
  // ── 5. Registration: collision guard + capability non-raising ──────────
  console.log("# 5. registration");
  {
    const logs = [];
    const pi = {
      virtual: [],
      registerVirtualModel(def) {
        this.virtual.push(def);
      },
    };
    const baseDeps = {
      provider: "prov",
      hasPhysicalModel: () => false,
      readSnapshot: () => snapshot([]),
      logicalModelId: () => "shared/flash",
      freshnessMs: FRESHNESS_MS,
      cacheTtlMs: 0,
      now: () => NOW,
      log: (m) => logs.push(m),
    };
    vr.registerAutoRouter(pi, baseDeps);
    check("registers one virtual model", pi.virtual.length === 1);
    const def = pi.virtual[0];
    check(
      "definition names the provider and the auto id",
      def.provider === "prov" && def.id === "auto",
    );
    check(
      "definition offers both canonical top names",
      def.thinkingLevels.includes("xhigh") &&
        def.thinkingLevels.includes("max"),
      JSON.stringify(def.thinkingLevels),
    );
    check(
      "definition declares no limits or input types",
      def.contextWindow === undefined &&
        def.maxTokens === undefined &&
        def.input === undefined,
    );

    const piSkipped = {
      virtual: [],
      registerVirtualModel(def2) {
        this.virtual.push(def2);
      },
    };
    vr.registerAutoRouter(piSkipped, {
      ...baseDeps,
      hasPhysicalModel: (id) => id === "auto",
    });
    check("collision skips registration", piSkipped.virtual.length === 0);
    check(
      "collision logs exactly once",
      logs.length === 1,
      JSON.stringify(logs),
    );

    // route(): the returned model is the registry's OWN object.
    const registryModel = model("route-a", "route-a/flash", {
      thinkingLevelMap: { high: "high", xhigh: "xhigh" },
    });
    const ctx = {
      modelRegistry: {
        find: (p, id) =>
          p === "route-a" && id === "route-a/flash" ? registryModel : undefined,
      },
    };
    const virtualModel = {
      provider: "prov",
      id: "auto",
      reasoning: false,
      thinkingLevelMap: {},
    };
    const liveSnapshot = snapshot([
      entry("route-a", { models: { "shared/flash": "route-a/flash" } }),
    ]);
    const routePi = {
      virtual: [],
      registerVirtualModel(d) {
        this.virtual.push(d);
      },
    };
    vr.registerAutoRouter(routePi, {
      ...baseDeps,
      readSnapshot: () => liveSnapshot,
    });
    const routeDef = routePi.virtual[0];
    const request = {
      model: virtualModel,
      thinkingLevel: "xhigh",
      reason: "user",
      messages: [],
    };
    const routed = routeDef.route(request, ctx);
    check(
      "user request returns the registry's own physical model",
      routed.model === registryModel,
      routed.model && routed.model.id,
    );
    check(
      "and resolves the level against that model",
      routed.thinkingLevel === "xhigh",
      routed.thinkingLevel,
    );
    check(
      "state names the chosen route and why",
      routed.state &&
        routed.state.route === "route-a" &&
        routed.state.model === "route-a/flash" &&
        routed.state.why === "user-health",
      JSON.stringify(routed.state),
    );

    // continuation returns the previous model object unchanged.
    const prevModel = model("route-b", "route-b/flash", {
      thinkingLevelMap: { high: "high", max: "max" },
    });
    const cont = routeDef.route(
      {
        model: virtualModel,
        thinkingLevel: "max",
        reason: "continuation",
        previous: { model: prevModel, thinkingLevel: "max" },
        state: routed.state,
      },
      ctx,
    );
    check(
      "continuation returns the previous model object unchanged",
      cont.model === prevModel,
      cont.model && cont.model.id,
    );
    check(
      "continuation keeps the top ceiling on the other spelling",
      cont.thinkingLevel === "max",
      cont.thinkingLevel,
    );
    const contAgain = routeDef.route(
      {
        model: virtualModel,
        thinkingLevel: "max",
        reason: "continuation",
        previous: { model: prevModel, thinkingLevel: "max" },
        state: cont.state,
      },
      ctx,
    );
    check(
      "an unchanged choice does not churn the stored state",
      contAgain.state === undefined,
      JSON.stringify(contAgain.state),
    );

    // retry moves off a spent route in the glue too.
    const spentSnapshot = snapshot([
      entry("route-a", {
        ring: { usable: 0, total: 2 },
        modelIds: [],
        models: { "route-a/flash": "route-a/flash" },
      }),
      entry("route-b", {
        modelIds: [],
        models: { "route-a/flash": "route-b/flash" },
      }),
    ]);
    const retryPi = {
      virtual: [],
      registerVirtualModel(d) {
        this.virtual.push(d);
      },
    };
    vr.registerAutoRouter(retryPi, {
      ...baseDeps,
      readSnapshot: () => spentSnapshot,
    });
    const retryDef = retryPi.virtual[0];
    const retryModels = new Map([
      ["route-b/route-b/flash", model("route-b", "route-b/flash")],
    ]);
    const retryCtx = {
      modelRegistry: { find: (p, id) => retryModels.get(`${p}/${id}`) },
    };
    const moved = retryDef.route(
      {
        model: virtualModel,
        thinkingLevel: "high",
        reason: "retry",
        failed: {
          model: model("route-a", "route-a/flash"),
          thinkingLevel: "high",
        },
      },
      retryCtx,
    );
    check(
      "retry off a spent route lands on the next healthy route",
      moved.model.id === "route-b/flash" && moved.state.why === "retry-moved",
      JSON.stringify(moved.state),
    );

    // `auto` configured as the default model: the router's base id must come
    // from the route table, so the request still lands on a physical model.
    const autoPi = {
      virtual: [],
      registerVirtualModel(d) {
        this.virtual.push(d);
      },
    };
    const autoTarget = model("route-a", "route-a/flash");
    const autoSnapshot = snapshot([
      entry("route-a", {
        modelIds: [],
        models: { "shared/flash": "route-a/flash" },
      }),
    ]);
    vr.registerAutoRouter(autoPi, {
      ...baseDeps,
      readSnapshot: () => autoSnapshot,
      logicalModelId: () => "auto",
    });
    const autoCtx = {
      modelRegistry: {
        find: (p, id) =>
          p === "route-a" && id === "route-a/flash" ? autoTarget : undefined,
      },
    };
    const autoRouted = autoPi.virtual[0].route(
      {
        model: { provider: "prov", id: "auto", reasoning: false },
        thinkingLevel: "high",
        reason: "user",
        messages: [],
      },
      autoCtx,
    );
    check(
      "auto as the configured default routes to the physical model",
      autoRouted.model === autoTarget,
      autoRouted.model && autoRouted.model.id,
    );
    check(
      "and never back to the virtual model itself",
      autoRouted.model.id !== "auto",
      autoRouted.model && autoRouted.model.id,
    );
    check(
      "state names the physical route it chose",
      autoRouted.state &&
        autoRouted.state.route === "route-a" &&
        autoRouted.state.model === "route-a/flash",
      JSON.stringify(autoRouted.state),
    );
  }

  // ── Snapshot reuse window ─────────────────────────────────────────────
  console.log("# cache reuse");
  {
    let reads = 0;
    let clock = NOW;
    const pi = {
      virtual: [],
      registerVirtualModel(d) {
        this.virtual.push(d);
      },
    };
    vr.registerAutoRouter(pi, {
      provider: "prov",
      hasPhysicalModel: () => false,
      readSnapshot: () => {
        reads++;
        return snapshot([entry("route-a")]);
      },
      logicalModelId: () => "shared/flash",
      freshnessMs: FRESHNESS_MS,
      cacheTtlMs: 5000,
      now: () => clock,
    });
    const def = pi.virtual[0];
    const ctx = {
      modelRegistry: {
        find: (p, id) => model(p, id, { thinkingLevelMap: { high: "high" } }),
      },
    };
    const base = {
      model: { provider: "prov", id: "auto", reasoning: false },
      thinkingLevel: "high",
      reason: "user",
    };
    def.route(base, ctx);
    def.route(base, ctx);
    check(
      "within the window the snapshot is read once",
      reads === 1,
      String(reads),
    );
    clock += 6000;
    def.route(base, ctx);
    check("past the window it is read again", reads === 2, String(reads));
    def.route(
      { ...base, reason: "retry", failed: { model: model("route-a", "x") } },
      ctx,
    );
    check(
      "a retry reads fresh even inside the window",
      reads === 3,
      String(reads),
    );
  }
}
