/**
 * virtual-router-second-entry-cases.mjs
 *
 * Second provider entry cases for virtual-router.test.mjs: per-provider
 * registration, its own route answer, the spent/dead walk to the translated
 * gateway id, per-provider collision skip and level resolution (section 7).
 */
import {
  FRESHNESS_MS,
  NOW,
  check,
  entry,
  model,
  snapshot,
} from "./virtual-router-harness.mjs";

export function runSecondEntryCases(vr) {
  // ── 7. A second entry: same policy, its own provider id ───────────────
  console.log("# 7. second provider entry");
  {
    // The owner's table puts opencode-go ahead of the agent-zero gateway; the same
    // router is registered once per provider id, so a session that starts on
    // the second entry gets the same health walk. What this pins is that the
    // two entries are independent: their collision guards, their snapshots
    // and their answers, including the translated id the gateway needs.
    const shared = snapshot([
      entry("opencode-go", {
        modelIds: [],
        models: { "deepseek-v4.1-flash": "deepseek-v4.1-flash" },
      }),
      entry("agent-zero", {
        modelIds: [],
        models: { "deepseek-v4.1-flash": "deepseek-v4-1-flash" },
      }),
    ]);
    const registry = new Map([
      [
        "opencode-go/deepseek-v4.1-flash",
        model("opencode-go", "deepseek-v4.1-flash"),
      ],
      [
        "agent-zero/deepseek-v4-1-flash",
        model("agent-zero", "deepseek-v4-1-flash"),
      ],
    ]);
    const ctx = {
      modelRegistry: {
        find: (provider, id) => registry.get(`${provider}/${id}`),
      },
    };
    const piFor = () => ({
      virtual: [],
      registerVirtualModel(d) {
        this.virtual.push(d);
      },
    });
    const deps = (provider, overrides = {}) => ({
      provider,
      hasPhysicalModel: () => false,
      readSnapshot: () => shared,
      logicalModelId: () => "deepseek-v4.1-flash",
      freshnessMs: FRESHNESS_MS,
      cacheTtlMs: 0,
      now: () => NOW,
      ...overrides,
    });
    const request = {
      model: { provider: "opencode-go", id: "auto", reasoning: false },
      thinkingLevel: "high",
      reason: "user",
      messages: [],
    };

    const gatewayPi = piFor();
    vr.registerAutoRouter(gatewayPi, deps("agent-zero"));
    const secondPi = piFor();
    vr.registerAutoRouter(secondPi, deps("opencode-go"));
    check(
      "each provider id gets its own definition",
      gatewayPi.virtual.length === 1 &&
        gatewayPi.virtual[0].provider === "agent-zero" &&
        secondPi.virtual.length === 1 &&
        secondPi.virtual[0].provider === "opencode-go",
    );

    const first = secondPi.virtual[0].route(request, ctx);
    check(
      "the second entry answers from its own provider's route",
      first.model === registry.get("opencode-go/deepseek-v4.1-flash") &&
        first.state?.why === "user-health",
      JSON.stringify(first.state),
    );

    // The route the second entry leads with goes spent: the same entry walks
    // to the gateway, which serves the request through its own translated id.
    const spent = snapshot([
      entry("opencode-go", {
        ring: { usable: 0, total: 1 },
        modelIds: [],
        models: { "deepseek-v4.1-flash": "deepseek-v4.1-flash" },
      }),
      entry("agent-zero", {
        modelIds: [],
        models: { "deepseek-v4.1-flash": "deepseek-v4-1-flash" },
      }),
    ]);
    const walkedPi = piFor();
    vr.registerAutoRouter(
      walkedPi,
      deps("opencode-go", { readSnapshot: () => spent }),
    );
    const walked = walkedPi.virtual[0].route(request, ctx);
    check(
      "a spent leading route walks to the gateway's translated id",
      walked.model === registry.get("agent-zero/deepseek-v4-1-flash"),
      JSON.stringify(walked.state),
    );

    // A retry after the leading route's recorded shape death moves the
    // request the same way: off the dead route, onto the translated id.
    const deadLead = snapshot([
      entry("opencode-go", {
        modelIds: [],
        models: { "deepseek-v4.1-flash": "deepseek-v4.1-flash" },
        deathClass: "request-shape",
        deathAt: NOW - 10,
        deathModelId: "deepseek-v4.1-flash",
      }),
      entry("agent-zero", {
        modelIds: [],
        models: { "deepseek-v4.1-flash": "deepseek-v4-1-flash" },
      }),
    ]);
    const retryPi = piFor();
    vr.registerAutoRouter(
      retryPi,
      deps("opencode-go", { readSnapshot: () => deadLead }),
    );
    const retried = retryPi.virtual[0].route(
      {
        ...request,
        reason: "retry",
        failed: {
          model: model("opencode-go", "deepseek-v4.1-flash"),
          thinkingLevel: "high",
        },
      },
      ctx,
    );
    check(
      "a retry off the second entry's dead route lands on the gateway",
      retried.model === registry.get("agent-zero/deepseek-v4-1-flash") &&
        retried.state?.why === "retry-moved",
      JSON.stringify(retried.state),
    );

    // Collision is per provider: a physical `auto` on one entry skips only
    // that entry, and the other entry still registers.
    const collidedPi = piFor();
    vr.registerAutoRouter(
      collidedPi,
      deps("opencode-go", { hasPhysicalModel: (id) => id === "auto" }),
    );
    const stillA0 = piFor();
    vr.registerAutoRouter(stillA0, deps("agent-zero"));
    check(
      "a physical `auto` on the second provider skips only its entry",
      collidedPi.virtual.length === 0 && stillA0.virtual.length === 1,
    );

    // The requested level resolves against the target the second entry
    // picked, not against the entry's own declaration.
    const levelRegistry = new Map([
      [
        "opencode-go/deepseek-v4.1-flash",
        model("opencode-go", "deepseek-v4.1-flash", {
          thinkingLevelMap: { high: "high", max: "max" },
        }),
      ],
    ]);
    const levelCtx = {
      modelRegistry: {
        find: (provider, id) => levelRegistry.get(`${provider}/${id}`),
      },
    };
    const levelPi = piFor();
    vr.registerAutoRouter(levelPi, deps("opencode-go"));
    const top = levelPi.virtual[0].route(
      { ...request, thinkingLevel: "xhigh" },
      levelCtx,
    );
    check(
      "the second entry resolves the level against its own target",
      top.thinkingLevel === "max",
      top.thinkingLevel,
    );

    // `auto` as the configured base is never the base for the second entry
    // either: it derives from the table the same way.
    const autoBasePi = piFor();
    vr.registerAutoRouter(
      autoBasePi,
      deps("opencode-go", { logicalModelId: () => "auto" }),
    );
    const derived = autoBasePi.virtual[0].route(request, ctx);
    check(
      "a configured `auto` base derives from the table, never the virtual id",
      derived.model.id === "deepseek-v4.1-flash" &&
        derived.model.id !== "auto" &&
        derived.model.provider === "opencode-go",
      JSON.stringify(derived.state),
    );
  }
}
