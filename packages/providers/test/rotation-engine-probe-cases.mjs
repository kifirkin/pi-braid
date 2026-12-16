/**
 * rotation-engine-probe-cases.mjs
 *
 * Probe steering: skip a route measured `unavailable` while that verdict is
 * fresh, report the skip once, and leave stale, degraded, absent, off-switch
 * and no-reader states on the pre-steering walk. Also the live-shaped parity
 * check and the steering-only no-route diagnostic.
 */
import {
  GAMMA_ID,
  NOW,
  VENICE_MODEL,
  check,
  engageDeps,
} from "./rotation-engine-harness.mjs";

export async function runProbeCases(ctx) {
  const { rl, log } = ctx;
  // ── Probe steering (R1): skip only what is measured unable, only while
  // the measurement is fresh. The verdict arrives as DATA — a per-route map
  // the caller resolves — so the engine never touches the state file.
  const lines = [];
  log.setProvidersLogSink((message, type) => lines.push({ message, type }));
  const skipLines = () =>
    lines.filter(
      (l) =>
        l.message.includes("venice-direct") &&
        l.message.includes("no balance") &&
        l.message.includes("passed over"),
    );
  /** One agent-zero death with the given probe deps; returns the routes engaged. */
  const engagedRoute = async (probeDeps) => {
    const engine = rl.createRotationEngine({
      order: ["agent-zero", "venice-direct"],
      now: () => NOW,
      ...probeDeps,
    });
    const fb = engageDeps();
    await engine.maybeEngage("agent-zero", "403", VENICE_MODEL, fb.deps);
    return fb.calls.setModel.map((c) => c.provider).join(",") || "";
  };

  // A fresh `unavailable` verdict moves the walk on, reported once.
  {
    const states = new Map([
      [
        "venice-direct",
        { state: "unavailable", at: NOW - 1_000, reason: "no balance" },
      ],
    ]);
    const engine = rl.createRotationEngine({
      order: ["agent-zero", "venice-direct", "gamma"],
      now: () => NOW,
      probeFreshnessMs: 900_000,
      probeStates: () => states,
    });
    const fb = engageDeps();
    const marker = await engine.maybeEngage(
      "agent-zero",
      "403",
      VENICE_MODEL,
      fb.deps,
    );
    check(
      "probe steering: a fresh unavailable verdict is skipped and the walk continues",
      typeof marker === "string" &&
        fb.calls.setModel.length === 1 &&
        fb.calls.setModel[0].provider === "gamma" &&
        fb.calls.setModel[0].model === GAMMA_ID,
      JSON.stringify(fb.calls.setModel),
    );
    check(
      "probe steering: the skip is reported once, naming the route and the recorded reason",
      skipLines().length === 1 && skipLines()[0].message.includes("no balance"),
      JSON.stringify(lines),
    );
    engine.reset();
    const again = await engine.maybeEngage(
      "agent-zero",
      "403",
      VENICE_MODEL,
      fb.deps,
    );
    check(
      "probe steering: a repeated walk re-skips silently (never a line per attempt)",
      typeof again === "string" &&
        fb.calls.setModel.length === 2 &&
        skipLines().length === 1,
      JSON.stringify(lines),
    );
  }

  // Staleness, degraded, no data, the off switch: engaged as before.
  {
    const unavailable = (ageMs) => () =>
      new Map([
        [
          "venice-direct",
          { state: "unavailable", at: NOW - ageMs, reason: "no balance" },
        ],
      ]);
    check(
      "probe steering: a verdict exactly at the freshness bound is engaged as before",
      (await engagedRoute({
        probeFreshnessMs: 900_000,
        probeStates: unavailable(900_000),
      })) === "venice-direct",
    );
    check(
      "probe steering: a verdict older than the bound is engaged as before",
      (await engagedRoute({
        probeFreshnessMs: 900_000,
        probeStates: unavailable(900_001),
      })) === "venice-direct",
    );
    check(
      "probe steering: degraded stays eligible (the live pool's shape)",
      (await engagedRoute({
        probeFreshnessMs: 900_000,
        probeStates: () =>
          new Map([["venice-direct", { state: "degraded", at: NOW - 1_000 }]]),
      })) === "venice-direct",
    );
    check(
      "probe steering: a route with no recorded probe is never skipped",
      (await engagedRoute({
        probeFreshnessMs: 900_000,
        probeStates: () => new Map(),
      })) === "venice-direct",
    );
    check(
      "probe steering: probeFreshnessMs 0 ignores the probe entirely (off switch)",
      (await engagedRoute({
        probeFreshnessMs: 0,
        probeStates: unavailable(1_000),
      })) === "venice-direct",
    );
    check(
      "probe steering: a negative probeFreshnessMs ignores the probe too",
      (await engagedRoute({
        probeFreshnessMs: -1,
        probeStates: unavailable(1_000),
      })) === "venice-direct",
    );
    check(
      "probe steering: no probe reader at all leaves the walk untouched",
      (await engagedRoute({})) === "venice-direct",
    );
  }

  // Parity acceptance: the probe state shaped like today's live file cannot
  // move the live route choices. The shape that matters is which routes carry
  // a record and in what state — venice-direct and openrouter each recorded
  // `degraded`, agent-zero carries none (it has no probe endpoint by design) — over
  // the live route order, with verdicts young enough to be actionable.
  {
    const liveShape = () =>
      new Map([
        ["venice-direct", { state: "degraded", at: NOW - 30_000 }],
        ["openrouter", { state: "degraded", at: NOW - 30_000 }],
      ]);
    const liveOrder = ["agent-zero", "venice-direct", "openrouter"];
    const walk = async (engine, deadRoute) => {
      const fb = engageDeps();
      const marker = await engine.maybeEngage(
        deadRoute,
        "403 no quota left",
        VENICE_MODEL,
        fb.deps,
      );
      return { marker, calls: fb.calls };
    };
    // One fresh engine per death: the engage is ONE per episode (hysteresis),
    // so reusing an engine would make the second death inert in both arms.
    const steered = () =>
      rl.createRotationEngine({
        order: liveOrder,
        now: () => NOW,
        probeFreshnessMs: 900_000,
        probeStates: liveShape,
      });
    const preSteering = () =>
      rl.createRotationEngine({ order: liveOrder, now: () => NOW });

    const steeredA0 = await walk(steered(), "agent-zero");
    check(
      "parity: the live-shaped probe state picks venice-direct — the frozen pre-change choice",
      typeof steeredA0.marker === "string" &&
        steeredA0.calls.setModel.length === 1 &&
        steeredA0.calls.setModel[0].provider === "venice-direct" &&
        steeredA0.calls.setModel[0].model === VENICE_MODEL,
      JSON.stringify(steeredA0.calls.setModel),
    );

    const preA0 = await walk(preSteering(), "agent-zero");
    check(
      "parity: an agent-zero death has a byte-identical engage trace with and without probe steering",
      preA0.marker === steeredA0.marker &&
        JSON.stringify(preA0.calls) === JSON.stringify(steeredA0.calls),
      `pre=${JSON.stringify(preA0.calls)} steered=${JSON.stringify(steeredA0.calls)}`,
    );

    // With venice-direct dead, agent-zero is the candidate that carries NO probe
    // record — the live state must leave it exactly as eligible as before.
    const steeredDirect = await walk(steered(), "venice-direct");
    const preDirect = await walk(preSteering(), "venice-direct");
    check(
      "parity: a route with no probe record (agent-zero) is engaged identically with and without steering",
      typeof steeredDirect.marker === "string" &&
        steeredDirect.calls.setModel.length === 1 &&
        steeredDirect.calls.setModel[0].provider === "agent-zero" &&
        preDirect.marker === steeredDirect.marker &&
        JSON.stringify(preDirect.calls) === JSON.stringify(steeredDirect.calls),
      `pre=${JSON.stringify(preDirect.calls)} steered=${JSON.stringify(steeredDirect.calls)}`,
    );
  }

  // Probe steering as the ONLY reason nothing is eligible: the existing
  // no-route path and its diagnostic stand, with the reason named.
  {
    const engine = rl.createRotationEngine({
      order: ["agent-zero", "venice-direct"],
      now: () => NOW,
      probeFreshnessMs: 900_000,
      probeStates: () =>
        new Map([
          [
            "venice-direct",
            { state: "unavailable", at: NOW - 1_000, reason: "http 503" },
          ],
        ]),
    });
    const fb = engageDeps();
    const marker = await engine.maybeEngage(
      "agent-zero",
      "403",
      VENICE_MODEL,
      fb.deps,
    );
    check(
      "probe steering: no route left eligible → the existing no-route diagnostic stands",
      marker === null &&
        fb.calls.setModel.length === 0 &&
        fb.calls.notify.length === 1 &&
        fb.calls.notify[0].includes(VENICE_MODEL) &&
        fb.calls.notify[0].includes(
          "probe-measured unavailable: venice-direct",
        ),
      JSON.stringify(fb.calls),
    );
  }
}
