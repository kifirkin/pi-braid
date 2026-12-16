/**
 * route-walk-classes-allowance-catalog.mjs
 *
 * The spent-allowance, WAF-page, catalog-route attribution and inert-plan
 * cases of the route walk.
 */
import {
  SHARED_MODEL,
  check,
  deathEvent,
  engageDeps,
  shapeEvent,
} from "./route-walk-classes-harness.mjs";

export async function runAllowanceCatalogCases(ctx) {
  const { rl, keyRing, engineFor, hooksFor, readRouteStateDisk } = ctx;

  // ── Spent allowance: a usage-limit 429 is a key-class death ────────────
  // A spent subscription/plan refuses the turn until it resets; the 429
  // STATUS alone must never be what classifies, or every throttle would
  // exhaust a healthy key. The classifier reads the allowance family only.
  {
    const spentJson =
      '429: {"type":"GoUsageLimitError","message":"Go usage limit exceeded"}';
    const spentText = "429 Go usage limit exceeded";
    const throttled = "429 Too Many Requests - rate limit exceeded";

    check(
      "spent-allowance: a usage-limit 429 is key-class (JSON error body)",
      rl.classifyFailure(spentJson).class === "key",
      JSON.stringify(rl.classifyFailure(spentJson)),
    );
    check(
      "spent-allowance: a usage-limit 429 is key-class (bare text)",
      rl.classifyFailure(spentText).class === "key",
      JSON.stringify(rl.classifyFailure(spentText)),
    );
    check(
      "spent-allowance: a plain throttle 429 stays none (the 429 carve-out holds)",
      rl.classifyFailure(throttled).class === "none",
      JSON.stringify(rl.classifyFailure(throttled)),
    );
    check(
      "spent-allowance: an oversize payload still classifies payload, never key",
      rl.classifyFailure("429 context_length_exceeded: payload too large")
        .class === "payload",
      JSON.stringify(
        rl.classifyFailure("429 context_length_exceeded: payload too large"),
      ),
    );

    // End-to-end through the real handleMessageEnd + the wired rotation hook.
    // Fresh routes, so the shared rings the earlier cases used stay as they
    // are. `ul-spent` dies on the first case and `ul-live` serves the walk.
    for (const [providerId, prefix] of [
      ["ul-spent", "UL_SPENT_KEY"],
      ["ul-live", "UL_LIVE_KEY"],
    ]) {
      process.env[prefix] = `${providerId}-key-0`;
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

    const fb = engageDeps();
    const engine = engineFor(["ul-spent", "ul-live"]);
    const returned = await rl.handleMessageEnd(
      deathEvent("ul-spent", SHARED_MODEL, spentText),
      hooksFor(engine, fb),
    );
    check(
      "spent-allowance: the death exhausts the ring, rotates, and hands the turn the rotation marker",
      typeof returned?.message?.errorMessage === "string" &&
        returned.message.errorMessage.includes(
          "rotated to the next configured route",
        ) &&
        fb.calls.setModel.length === 1 &&
        fb.calls.setModel[0].provider === "ul-live" &&
        fb.calls.setModel[0].model === SHARED_MODEL &&
        rl.getKeyRingStatusForTest("ul-spent").usable === 0,
      JSON.stringify({
        returned: returned?.message?.errorMessage,
        calls: fb.calls.setModel,
        usable: rl.getKeyRingStatusForTest("ul-spent"),
      }),
    );

    // A third fresh route: the second case dies from `ul-live`, whose walk
    // must not count `ul-spent` (its ring is spent from the first case).
    process.env.UL_SPARE_KEY = "ul-spare-key-0";
    rl.registerRoute({
      providerId: "ul-spare",
      keys: "UL_SPARE_KEY",
      modelIds: [SHARED_MODEL],
      ring: keyRing.createKeyRing({
        prefix: "UL_SPARE_KEY",
        stateFile: "ul-spare",
        healthInRotationInfo: true,
      }),
    });
    const fb2 = engageDeps();
    const engine2 = engineFor(["ul-spent", "ul-live", "ul-spare"]);
    const returned2 = await rl.handleMessageEnd(
      deathEvent("ul-live", SHARED_MODEL, spentJson),
      hooksFor(engine2, fb2),
    );
    check(
      "spent-allowance: a pi-ai-fatal type name still engages the walk (future turns move route)",
      fb2.calls.setModel.length === 1 &&
        fb2.calls.setModel[0].provider === "ul-spare",
      JSON.stringify(fb2.calls.setModel),
    );
    check(
      "spent-allowance: no marker is appended for the fatal type name (history keeps the real error)",
      returned2 === undefined ||
        !returned2.message.errorMessage.includes(
          "rotated to the next configured route",
        ),
      JSON.stringify(returned2),
    );
  }

  // ── A WAF page is not a shape rejection ────────────────────────────────
  {
    const fb = engageDeps();
    const engine = engineFor(["dead", "middle", "healthy"]);
    const returned = await rl.handleMessageEnd(
      deathEvent(
        "healthy",
        SHARED_MODEL,
        "403 <!doctype html><html><head><title>Access denied</title></head></html>",
      ),
      hooksFor(engine, fb),
    );
    check(
      "waf: an edge page still takes the WAF branch (no shape walk, no shape marker)",
      fb.calls.setModel.length === 0 &&
        typeof returned?.message?.errorMessage === "string" &&
        !returned.message.errorMessage.includes("rejected this request") &&
        returned.message.errorMessage.includes("WAF"),
      JSON.stringify({ returned, calls: fb.calls }),
    );
  }

  // ── Catalog-route attribution: the descriptor's model map reaches the walk ──
  // A route whose model surface comes from the venice catalog (the gateway
  // and the direct route) registers through the composition root's own
  // mapping seam, and the walk resolves a dead turn's model id from that
  // registration. The incident this pins: a turn on opencode-go's own dotted
  // id (the id its `models` map produces) was refused with HTTP 400, and the
  // walk found no candidate because the catalog route's registration dropped
  // the descriptor's `models` map - so the one healthy route able to translate
  // that id was passed over, and the turn kept its error. The catalog id the
  // gateway serves is the translated one, which is why the map is the bridge
  // the walk needs.
  {
    const translated = "deepseek-v4-1-flash";
    const dotted = "deepseek-v4.1-flash";
    process.env.CAT_KEY = "cat-key-0";
    process.env.OC_FIX_KEY = "oc-fix-key-0";
    rl.registerCatalogRoute(
      {
        provider: "cat-gateway",
        keys: "CAT_KEY",
        modelIds: ["cat-extra"],
        models: { [dotted]: translated },
        venicePayload: true,
      },
      [translated],
      keyRing.createKeyRing({
        prefix: "CAT_KEY",
        stateFile: "cat-gateway",
        healthInRotationInfo: true,
      }),
      true,
    );
    rl.registerRoute({
      providerId: "opencode-go",
      keys: "OC_FIX_KEY",
      modelIds: [],
      models: { [dotted]: dotted },
      ring: keyRing.createKeyRing({
        prefix: "OC_FIX_KEY",
        stateFile: "opencode-go",
        healthInRotationInfo: true,
      }),
    });

    const registration = rl.getRouteRegistrationForTest("cat-gateway");
    check(
      "catalog route: the registration carries the catalog ids, the descriptor ids and the models map",
      registration !== null &&
        registration.modelIds.includes(translated) &&
        registration.modelIds.includes("cat-extra") &&
        registration.models?.[dotted] === translated &&
        registration.venicePayload === true,
      JSON.stringify(registration),
    );

    const fb = engageDeps();
    const engine = engineFor(["opencode-go", "cat-gateway"]);
    const returned = await rl.handleMessageEnd(
      shapeEvent("opencode-go", dotted, 400),
      hooksFor(engine, fb),
    );
    check(
      "catalog route: a shape rejection of a translated id engages the route's own id",
      fb.calls.setModel.length === 1 &&
        fb.calls.setModel[0].provider === "cat-gateway" &&
        fb.calls.setModel[0].model === translated,
      JSON.stringify(fb.calls.setModel),
    );
    check(
      "catalog route: the turn is handed the shape marker (the retry runs on the engaged route)",
      typeof returned?.message?.errorMessage === "string" &&
        returned.message.errorMessage.includes(
          "rotated to the next configured route",
        ) &&
        returned.message.errorMessage.includes("HTTP 400"),
      JSON.stringify(returned?.message?.errorMessage),
    );
    check(
      "catalog route: the failing route records its request-shape death for the freshness window",
      readRouteStateDisk()?.routes?.["opencode-go"]?.deathClass ===
        "request-shape" &&
        readRouteStateDisk()?.routes?.["opencode-go"]?.deathModelId ===
          dotted &&
        readRouteStateDisk()?.routes?.["opencode-go"]?.deathStatus === 400,
      JSON.stringify(readRouteStateDisk()?.routes?.["opencode-go"]),
    );
  }

  // ── An inert plan still records the failing route's shape death ────────
  // The recording happens before the walk decides, so a later request (and a
  // later session) passes the route over even when this walk had nowhere to
  // go. Without this the routing decision would depend on whether a fallback
  // happened to exist at the moment of the first rejection.
  {
    const dotted = "deepseek-v4.1-flash";
    rl.registerRoute({
      providerId: "oc-inert",
      keys: "OC_INERT_KEY",
      modelIds: [],
      models: { [dotted]: dotted },
      ring: keyRing.createKeyRing({
        prefix: "OC_INERT_KEY",
        stateFile: "oc-inert",
        healthInRotationInfo: true,
      }),
    });
    const fb = engageDeps();
    const engine = engineFor(["oc-inert", "dead"]);
    const returned = await rl.handleMessageEnd(
      shapeEvent("oc-inert", dotted, 400),
      hooksFor(engine, fb),
    );
    check(
      "inert plan: nothing is engaged and no retry marker is appended",
      fb.calls.setModel.length === 0 && returned === undefined,
      JSON.stringify({ returned, calls: fb.calls.setModel }),
    );
    check(
      "inert plan: the failing route still records its request-shape death",
      readRouteStateDisk()?.routes?.["oc-inert"]?.deathClass ===
        "request-shape" &&
        readRouteStateDisk()?.routes?.["oc-inert"]?.deathModelId === dotted &&
        readRouteStateDisk()?.routes?.["oc-inert"]?.deathStatus === 400,
      JSON.stringify(readRouteStateDisk()?.routes?.["oc-inert"]),
    );
  }
}
