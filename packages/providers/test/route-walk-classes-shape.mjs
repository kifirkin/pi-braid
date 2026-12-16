/**
 * route-walk-classes-shape.mjs
 *
 * The shape-class walk cases: the class-triggered rotation, the recorded route
 * death and its freshness, convergence, the one-directional bound, the bounded
 * key episode chain, payload recovery and its precedence.
 */
import {
  FRESHNESS_MS,
  NOW,
  SHARED_MODEL,
  check,
  deathEvent,
  engageDeps,
  getLogLines,
  keyEvent,
  readIfExists,
  setNowMs,
  shapeEvent,
  shapeSkipLines,
} from "./route-walk-classes-harness.mjs";

export async function runShapeWalkCases(ctx) {
  const {
    rl,
    engineFor,
    hooksFor,
    readRouteStateDisk,
    keyRingStatePath,
    routeStatePath,
  } = ctx;

  // ── Class-triggered walk: the shape class reaches the walk ─────────────
  {
    const fb = engageDeps();
    const engine = engineFor(["dead", "middle", "healthy"]);
    const hooks = hooksFor(engine, fb);
    const ringBefore = rl.getKeyRingStatusForTest("middle");
    const ringFileBefore = readIfExists(keyRingStatePath("middle"));

    const returned = await rl.handleMessageEnd(
      shapeEvent("middle", SHARED_MODEL, 400),
      hooks,
    );

    check(
      "shape: the rejected request still hands the turn a retry marker",
      typeof returned?.message?.errorMessage === "string" &&
        returned.message.errorMessage.includes("Provider returned error") &&
        returned.message.errorMessage.includes("HTTP 400"),
      JSON.stringify(returned),
    );
    check(
      "shape: the marker does not claim the key ring is exhausted",
      typeof returned?.message?.errorMessage === "string" &&
        !returned.message.errorMessage.includes("key ring is exhausted"),
      JSON.stringify(returned?.message?.errorMessage),
    );
    check(
      "shape: the walk engages the next eligible route",
      fb.calls.setModel.length === 1 &&
        fb.calls.setModel[0].provider === "dead" &&
        fb.calls.setModel[0].model === SHARED_MODEL,
      JSON.stringify(fb.calls.setModel),
    );
    check(
      "shape: the route's key ring is untouched (same usable count, same state file)",
      JSON.stringify(rl.getKeyRingStatusForTest("middle")) ===
        JSON.stringify(ringBefore) &&
        readIfExists(keyRingStatePath("middle")) === ringFileBefore,
      `${JSON.stringify(rl.getKeyRingStatusForTest("middle"))} vs ${JSON.stringify(ringBefore)}`,
    );
  }

  // ── The route death record: class, status, model id, no key hash ───────
  {
    const onDisk = readRouteStateDisk();
    const entry = onDisk?.routes?.middle;
    check(
      "record: the rejected (route, request) pair is persisted under the redirected HOME",
      !!entry,
      JSON.stringify(onDisk?.routes),
    );
    check(
      "record: the class names the shape death and the status/model id are stored",
      entry?.deathClass === "request-shape" &&
        entry?.deathStatus === 400 &&
        entry?.deathModelId === SHARED_MODEL &&
        entry?.deathAt === NOW,
      JSON.stringify(entry),
    );
    check(
      "record: no key hash is stored (no key was at fault)",
      entry?.deathKeyHash === null || entry?.deathKeyHash === undefined,
      JSON.stringify(entry),
    );
  }

  // ── A fresh shape death is passed over; past the bound it is eligible ──
  {
    const fb = engageDeps();
    const engine = engineFor(["middle", "healthy"]);
    await rl.handleMessageEnd(
      shapeEvent("other", SHARED_MODEL, 400),
      hooksFor(engine, fb),
    );
    check(
      "freshness: a fresh shape death for the same (model id, status) is passed over",
      fb.calls.setModel.length === 1 &&
        fb.calls.setModel[0].provider === "healthy",
      JSON.stringify(fb.calls.setModel),
    );
    check(
      "freshness: the pass-over is reported once through the throttled skip channel",
      shapeSkipLines().length === 1 &&
        shapeSkipLines()[0].message.includes("middle"),
      JSON.stringify(getLogLines()),
    );
    check(
      "freshness: the engaged route's own death record is written too",
      JSON.parse(readIfExists(routeStatePath) ?? "null")?.routes?.other
        ?.deathStatus === 400,
    );

    setNowMs(NOW + FRESHNESS_MS + 1);
    const staleFb = engageDeps();
    const staleEngine = engineFor(["middle", "healthy"]);
    await rl.handleMessageEnd(
      shapeEvent("other", SHARED_MODEL, 400),
      hooksFor(staleEngine, staleFb),
    );
    check(
      "freshness: past the bound the recorded route is eligible again",
      staleFb.calls.setModel.length === 1 &&
        staleFb.calls.setModel[0].provider === "middle",
      JSON.stringify(staleFb.calls.setModel),
    );
    setNowMs(NOW);
  }

  // ── Convergence: two routes agreeing on the status stop the walk ───────
  {
    const fb = engageDeps();
    const engine = engineFor(["dead", "middle", "healthy"]);
    const hooks = hooksFor(engine, fb);
    const first = await rl.handleMessageEnd(
      shapeEvent("middle", SHARED_MODEL, 400),
      hooks,
    );
    check(
      "convergence setup: the first leg engages a second route",
      typeof first?.message?.errorMessage === "string" &&
        fb.calls.setModel.map((c) => c.provider).join(",") === "dead",
      JSON.stringify(fb.calls.setModel),
    );
    const engaged = fb.calls.setModel.length;
    const second = await rl.handleMessageEnd(
      shapeEvent("dead", SHARED_MODEL, 400),
      hooks,
    );
    check(
      "convergence: the engaged route's same-status death stops the walk",
      second === undefined && fb.calls.setModel.length === engaged,
      JSON.stringify({ second, calls: fb.calls.setModel }),
    );
    const notices = () =>
      fb.calls.notify.filter((t) =>
        t.includes("the request itself is at fault"),
      );
    check(
      "convergence: the notice names the agreement, the status and the routes tried",
      notices().length === 1 &&
        notices()[0].includes("HTTP 400") &&
        notices()[0].includes("middle") &&
        notices()[0].includes("dead") &&
        notices()[0].includes("stopped on purpose"),
      JSON.stringify(fb.calls.notify),
    );
    check(
      "convergence: the notice never suggests a credential fix",
      notices().length === 1 &&
        !/credential|api.?key|quota/i.test(notices()[0]),
      JSON.stringify(notices()),
    );
    await rl.handleMessageEnd(shapeEvent("dead", SHARED_MODEL, 400), hooks);
    check(
      "convergence: a repeated agreement neither re-engages nor repeats the notice",
      notices().length === 1 && fb.calls.setModel.length === engaged,
      JSON.stringify(fb.calls),
    );
  }

  // ── Bound: the episode never walks back onto its own origin ────────────
  // The route that opened the episode already refused this request once, so
  // it is the fail-back target and never a candidate again. The statuses here
  // differ on purpose; the design's per-episode bound (at most |order| - 1
  // engages) holds only if the origin is excluded from the walk itself, not
  // just from the fresh-(model id, status) skip.
  {
    const fb = engageDeps();
    const engine = engineFor(["dead", "middle", "healthy"]);
    const hooks = hooksFor(engine, fb);

    const opening = await rl.handleMessageEnd(
      shapeEvent("dead", SHARED_MODEL, 404),
      hooks,
    );
    check(
      "bound: the opening death engages the next eligible route",
      typeof opening?.message?.errorMessage === "string" &&
        fb.calls.setModel.map((c) => c.provider).join(",") === "middle",
      JSON.stringify(fb.calls.setModel),
    );

    // `middle` refuses the same model with a DIFFERENT status, so the fresh
    // (model id, status) skip cannot be what keeps `dead` out of the plan.
    await rl.handleMessageEnd(shapeEvent("middle", SHARED_MODEL, 409), hooks);
    check(
      "bound: the walk moves on instead of back onto the route that opened it",
      fb.calls.setModel.map((c) => c.provider).join(",") === "middle,healthy",
      JSON.stringify(fb.calls.setModel),
    );

    const engaged = fb.calls.setModel.length;
    const walked = await rl.handleMessageEnd(
      shapeEvent("healthy", SHARED_MODEL, 417),
      hooks,
    );
    check(
      "bound: an episode engages at most |order| - 1 routes, then goes inert",
      walked === undefined && fb.calls.setModel.length === engaged,
      JSON.stringify({ walked, calls: fb.calls.setModel }),
    );
  }

  // ── Bounded episode chain: only the served route's death walks on ──────
  {
    const fb = engageDeps();
    const engine = engineFor(["dead", "middle", "healthy"]);
    const hooks = hooksFor(engine, fb);

    const first = await rl.handleMessageEnd(
      keyEvent("dead", SHARED_MODEL),
      hooks,
    );
    check(
      "episode: the opening key death engages the next eligible route",
      typeof first?.message?.errorMessage === "string" &&
        first.message.errorMessage.includes(
          "rotated to the next configured route",
        ) &&
        fb.calls.setModel.length === 1 &&
        fb.calls.setModel[0].provider === "middle",
      JSON.stringify(fb.calls.setModel),
    );
    check(
      "episode: the key class still exhausts the ring (the walk is additive)",
      rl.getKeyRingStatusForTest("dead").usable === 0,
    );

    const second = await rl.handleMessageEnd(
      keyEvent("middle", SHARED_MODEL),
      hooks,
    );
    check(
      "episode: the death of the route the walk engaged walks on",
      typeof second?.message?.errorMessage === "string" &&
        second.message.errorMessage.includes(
          "rotated to the next configured route",
        ) &&
        fb.calls.setModel.map((c) => c.provider).join(",") === "middle,healthy",
      JSON.stringify(fb.calls.setModel),
    );

    const engaged = fb.calls.setModel.length;
    const whispers = fb.calls.notify.length;
    const notChosen = await rl.handleMessageEnd(
      keyEvent("other", SHARED_MODEL),
      hooks,
    );
    check(
      "anti-storm: a death of a route the walk did not choose stays inert",
      notChosen === undefined &&
        fb.calls.setModel.length === engaged &&
        fb.calls.notify.length === whispers,
      JSON.stringify({ notChosen, calls: fb.calls }),
    );
    const primaryAgain = await rl.handleMessageEnd(
      keyEvent("dead", SHARED_MODEL),
      hooks,
    );
    check(
      "anti-storm: the route that OPENED the episode dying again stays inert",
      primaryAgain === undefined &&
        fb.calls.setModel.length === engaged &&
        fb.calls.notify.length === whispers,
      JSON.stringify({ primaryAgain, calls: fb.calls }),
    );

    setNowMs(NOW + rl.FAILBACK_PROBE_INTERVAL_MS);
    const outcome = await engine.maybeFailBack(fb.probeDeps);
    check(
      "episode: the fail-back target is still the route that opened the episode",
      outcome === "failed-back" &&
        fb.calls.probe.length === 1 &&
        fb.calls.probe[0].source === "dead" &&
        fb.calls.probe[0].modelId === SHARED_MODEL,
      JSON.stringify({ outcome, probe: fb.calls.probe }),
    );
  }

  // ── Payload class keeps its own recovery (no ring, no walk) ────────────
  {
    const fb = engageDeps();
    const engine = engineFor(["dead", "middle", "healthy"]);
    const ringBefore = rl.getKeyRingStatusForTest("healthy");
    const returned = await rl.handleMessageEnd(
      deathEvent(
        "healthy",
        SHARED_MODEL,
        "400 context_length_exceeded: the payload is too large",
      ),
      hooksFor(engine, fb),
    );
    check(
      "payload: a context-window error leaves the ring and the walk alone",
      returned === undefined &&
        fb.calls.setModel.length === 0 &&
        JSON.stringify(rl.getKeyRingStatusForTest("healthy")) ===
          JSON.stringify(ringBefore),
      JSON.stringify({ returned, calls: fb.calls }),
    );
  }

  // ── Precedence: payload beats key when an error carries both signals ───
  // `isKeyRotationError` reads the `403` in `403 context_length_exceeded` as
  // a key problem, but the request is what is too large. Payload is classified
  // first on purpose, so the ring stays untouched and the payload recovery is
  // the path that runs, not a key exhaustion followed by a walk onto another
  // route that would refuse the same oversized body. The `dead` ring's state
  // file (written by the key-class episode above) anchors the contrast: a key
  // death does write one, this overlap must not.
  {
    const fb = engageDeps();
    const engine = engineFor(["dead", "middle", "healthy"]);
    const ringBefore = rl.getKeyRingStatusForTest("healthy");
    const keyRingFileBefore = readIfExists(keyRingStatePath("healthy"));
    const keyClassWroteState = readIfExists(keyRingStatePath("dead"));

    const overlap = "403 context_length_exceeded: the payload is too large";
    check(
      "precedence: a 403 that also names a context-window error classifies as payload",
      rl.classifyFailure(overlap).class === "payload",
      JSON.stringify(rl.classifyFailure(overlap)),
    );

    const returned = await rl.handleMessageEnd(
      deathEvent("healthy", SHARED_MODEL, overlap),
      hooksFor(engine, fb),
    );
    check(
      "precedence: no key is mutated and the ring's usable count is unchanged",
      rl.getKeyRingStatusForTest("healthy").usable === 1 &&
        JSON.stringify(rl.getKeyRingStatusForTest("healthy")) ===
          JSON.stringify(ringBefore),
      `${JSON.stringify(rl.getKeyRingStatusForTest("healthy"))} vs ${JSON.stringify(ringBefore)}`,
    );
    check(
      "precedence: no key-ring state is written (a key-class death does write one)",
      readIfExists(keyRingStatePath("healthy")) === keyRingFileBefore &&
        keyRingFileBefore === null &&
        keyClassWroteState !== null,
      JSON.stringify({
        before: keyRingFileBefore,
        after: readIfExists(keyRingStatePath("healthy")),
        keyClassFile: keyClassWroteState !== null,
      }),
    );
    check(
      "precedence: the payload recovery path runs (no walk, no marker, no whisper)",
      returned === undefined &&
        fb.calls.setModel.length === 0 &&
        fb.calls.notify.length === 0,
      JSON.stringify({ returned, calls: fb.calls }),
    );
  }
}
