/**
 * rotation-engine-walk-cases.mjs
 *
 * Walk order, models map, unconfigured/exhausted/absent routes, direct
 * id-sharing, engage failure, all-fail inert notice, bounded episode chain,
 * reset, default-pair parity and empty-order inert — the first ten blocks of
 * rotation-engine.test.mjs.
 */
import {
  GAMMA_ID,
  MAPPED_ID,
  VENICE_MODEL,
  check,
  engageDeps,
} from "./rotation-engine-harness.mjs";

export async function runWalkCases(ctx) {
  const { rl, engineFor } = ctx;
  // ── 1. First usable + serviceable wins; dead route + unusable skipped ──
  {
    const engine = engineFor(["agent-zero", "alpha", "gamma"]);
    const fb = engageDeps();
    const marker = await engine.maybeEngage(
      "agent-zero",
      "403 no quota left",
      VENICE_MODEL,
      fb.deps,
    );
    check(
      "walk: engage fires on the first usable+serviceable route after the dead one",
      typeof marker === "string" &&
        fb.calls.setModel.length === 1 &&
        fb.calls.setModel[0].provider === "alpha",
      JSON.stringify(fb.calls.setModel),
    );
    check(
      "walk: the dead route is never re-engaged",
      fb.calls.setModel.every((c) => c.provider !== "agent-zero"),
    );
    check(
      "walk: exactly ONE engage whisper on success",
      fb.calls.notify.length === 1 &&
        fb.calls.notify[0].includes("agent-zero") &&
        fb.calls.notify[0].includes("alpha"),
    );
  }

  // ── 2. models map: the engage switches to the route's OWN id ──────────
  {
    const engine = engineFor(["agent-zero", "alpha"]);
    const fb = engageDeps();
    await engine.maybeEngage("agent-zero", "403", VENICE_MODEL, fb.deps);
    check(
      "models map: engage uses the mapped id, not the dead turn's id",
      fb.calls.setModel.length === 1 &&
        fb.calls.setModel[0].model === MAPPED_ID &&
        fb.calls.setModel[0].model !== VENICE_MODEL,
      JSON.stringify(fb.calls.setModel),
    );
  }

  // ── 3. Unusable/unconfigured routes are skipped, walk continues ───────
  {
    // beta has modelIds [VENICE_MODEL] but no keys (total 0) → skipped;
    // gamma serves it through its models map.
    const engine = engineFor(["agent-zero", "beta", "gamma"]);
    const fb = engageDeps();
    const marker = await engine.maybeEngage(
      "agent-zero",
      "403",
      VENICE_MODEL,
      fb.deps,
    );
    check(
      "walk: an unconfigured route is passed over; the next serviceable one wins",
      typeof marker === "string" &&
        fb.calls.setModel.length === 1 &&
        fb.calls.setModel[0].provider === "gamma" &&
        fb.calls.setModel[0].model === GAMMA_ID,
      JSON.stringify(fb.calls.setModel),
    );
  }
  {
    // A ring whose only key is exhausted also reports usable 0 → skipped.
    process.env.EXHAUSTED_KEY = "exhausted-test-key-0";
    const exhausted = rl.createRouteRing({
      provider: "exhausted",
      keys: "EXHAUSTED_KEY",
    });
    exhausted.exhaustActiveKey();
    rl.registerRoute({
      providerId: "exhausted",
      keys: "EXHAUSTED_KEY",
      modelIds: [VENICE_MODEL],
      ring: exhausted,
    });
    const engine = engineFor(["agent-zero", "exhausted", "gamma"]);
    const fb = engageDeps();
    await engine.maybeEngage("agent-zero", "403", VENICE_MODEL, fb.deps);
    check(
      "walk: a fully-exhausted route (usable 0) is passed over",
      fb.calls.setModel.length === 1 &&
        fb.calls.setModel[0].provider === "gamma",
      JSON.stringify(fb.calls.setModel),
    );
    delete process.env.EXHAUSTED_KEY;
  }
  {
    // A route in the order that was never registered is passed over too.
    const engine = engineFor(["agent-zero", "ghost", "gamma"]);
    const fb = engageDeps();
    await engine.maybeEngage("agent-zero", "403", VENICE_MODEL, fb.deps);
    check(
      "walk: a route absent from the registration table is passed over",
      fb.calls.setModel.length === 1 &&
        fb.calls.setModel[0].provider === "gamma",
      JSON.stringify(fb.calls.setModel),
    );
  }

  // ── 4. Direct id-sharing (zero-map) ───────────────────────────────────
  {
    const engine = engineFor(["agent-zero", "venice-direct"]);
    const fb = engageDeps();
    await engine.maybeEngage("agent-zero", "403", VENICE_MODEL, fb.deps);
    check(
      "direct id-sharing: no models map → the shared id engages verbatim",
      fb.calls.setModel.length === 1 &&
        fb.calls.setModel[0].provider === "venice-direct" &&
        fb.calls.setModel[0].model === VENICE_MODEL,
      JSON.stringify(fb.calls.setModel),
    );
  }

  // ── 5. Engage failure → skip → next candidate ─────────────────────────
  {
    const engine = engineFor(["agent-zero", "delta", "gamma"]);
    const fb = engageDeps({ delta: false });
    const marker = await engine.maybeEngage(
      "agent-zero",
      "403",
      VENICE_MODEL,
      fb.deps,
    );
    check(
      "engage failure: a false setModel skips the route and the walk continues",
      typeof marker === "string" &&
        fb.calls.setModel.map((c) => c.provider).join(",") === "delta,gamma" &&
        fb.calls.notify.length === 1 &&
        fb.calls.notify[0].includes("gamma"),
      JSON.stringify(fb.calls),
    );
  }

  // ── 6. All-fail → no marker + ONE inert notice per episode attempt ────
  {
    const engine = engineFor(["agent-zero", "delta", "gamma"]);
    const fb = engageDeps({ delta: false, gamma: false });
    const marker = await engine.maybeEngage(
      "agent-zero",
      "403",
      VENICE_MODEL,
      fb.deps,
    );
    check(
      "all-fail: no retry marker (the turn keeps its real error)",
      marker === null,
    );
    check(
      "all-fail: ONE inert notice naming the model and the passed-over routes",
      fb.calls.notify.length === 1 &&
        fb.calls.notify[0].includes(VENICE_MODEL) &&
        fb.calls.notify[0].includes("engage failed: delta, gamma"),
      JSON.stringify(fb.calls.notify),
    );
    const again = await engine.maybeEngage(
      "agent-zero",
      "403",
      VENICE_MODEL,
      fb.deps,
    );
    check(
      "all-fail: a repeated death re-attempts but the inert notice stays once",
      again === null && fb.calls.notify.length === 1,
      JSON.stringify(fb.calls.notify),
    );
  }

  // ── 7. One engage per route per episode (the bounded walk) ────────────
  // The episode chain advances in one direction only: a death of the route
  // that OPENED the episode is inert (the walk never steps back onto a route
  // it did not choose), while the death of the route the walk engaged
  // continues the walk along the same order. The order here excludes the
  // dead route agent-zero, so the continuation lands on a route other than the
  // episode's own primary.
  {
    const engine = engineFor(["gamma", "delta"]);
    const fb = engageDeps();
    const first = await engine.maybeEngage(
      "agent-zero",
      "403",
      VENICE_MODEL,
      fb.deps,
    );
    check(
      "episode: the opening death engages the first eligible route (one whisper)",
      typeof first === "string" &&
        fb.calls.setModel.length === 1 &&
        fb.calls.setModel[0].provider === "gamma" &&
        fb.calls.notify.length === 1,
      JSON.stringify(fb.calls),
    );
    check("episode: engine reports engaged", engine.isEngaged() === true);

    const repeatedOpening = await engine.maybeEngage(
      "agent-zero",
      "403",
      VENICE_MODEL,
      fb.deps,
    );
    check(
      "episode: a second death from the route that opened the episode is inert",
      repeatedOpening === null &&
        fb.calls.setModel.length === 1 &&
        fb.calls.notify.length === 1,
      JSON.stringify(fb.calls),
    );

    const engagedDeath = await engine.maybeEngage(
      "gamma",
      "403",
      VENICE_MODEL,
      fb.deps,
    );
    check(
      "episode: the death of the route the walk engaged walks on",
      typeof engagedDeath === "string" &&
        fb.calls.setModel.map((c) => c.provider).join(",") === "gamma,delta" &&
        fb.calls.setModel[1].model === VENICE_MODEL &&
        fb.calls.notify.length === 2,
      JSON.stringify(fb.calls),
    );
  }

  // ── 8. Session reset re-arms the engine ───────────────────────────────
  {
    const engine = engineFor(["agent-zero", "gamma"]);
    const fb = engageDeps();
    await engine.maybeEngage("agent-zero", "403", VENICE_MODEL, fb.deps);
    engine.reset();
    check("reset: engine disengages", engine.isEngaged() === false);
    const after = await engine.maybeEngage(
      "agent-zero",
      "403",
      VENICE_MODEL,
      fb.deps,
    );
    check(
      "reset: the next death engages again with fresh state",
      typeof after === "string" &&
        fb.calls.setModel.length === 2 &&
        fb.calls.notify.length === 2,
      JSON.stringify(fb.calls),
    );
  }

  // ── 9. Default-pair parity (routes absent → agent-zero then venice-direct) ────
  {
    // The DEFAULT_ROUTES order index.ts uses when settings carry no `routes`
    // key. An agent-zero death must still serve venice-direct exactly as the legacy
    // lastResort { "agent-zero": venice-direct} map did.
    const engine = engineFor(["agent-zero", "venice-direct"]);
    const fb = engageDeps();
    const marker = await engine.maybeEngage(
      "agent-zero",
      "403 no quota left",
      VENICE_MODEL,
      fb.deps,
    );
    check(
      "default-pair parity: an agent-zero death engages venice-direct",
      typeof marker === "string" &&
        fb.calls.setModel.some(
          (c) => c.provider === "venice-direct" && c.model === VENICE_MODEL,
        ),
      JSON.stringify(fb.calls.setModel),
    );
  }

  // ── 10. Nothing to rotate to → silent inert (no notice, no marker) ────
  {
    const engine = engineFor(["agent-zero"]);
    const fb = engageDeps();
    const marker = await engine.maybeEngage(
      "agent-zero",
      "403",
      VENICE_MODEL,
      fb.deps,
    );
    check(
      "empty order: no other route exists → byte-identical silent inert",
      marker === null &&
        fb.calls.setModel.length === 0 &&
        fb.calls.notify.length === 0,
      JSON.stringify(fb.calls),
    );
  }
}
