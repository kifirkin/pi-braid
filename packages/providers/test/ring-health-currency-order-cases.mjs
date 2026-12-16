/**
 * ring-health-currency-order-cases.mjs
 *
 * Death-currency and route-order cases: the expiry marker checked against the
 * router's own gate, and the configured preference order line (sections 9-10).
 */
import {
  FRESHNESS_MS,
  check,
  inForce,
  localTime,
} from "./ring-health-harness.mjs";

export function runCurrencyOrderCases(ctx) {
  const {
    caseDir,
    writeRing,
    routeHealth,
    formatRingHealth,
    summarizeRouteHealth,
    deathInForce,
  } = ctx;

  // ── 9. Death currency ───────────────────────────────────────────────────
  // The operator surface must not report a death the router has stopped
  // acting on: a route that died days ago and has served every turn since
  // would otherwise read as down. The marker is the gate's own verdict, so
  // this section checks the text against `deathInForce` itself - a second
  // age test in the renderer cannot pass here. The bound is the router's
  // (`now - deathAt < freshnessMs`): a death exactly AT the bound is out.
  {
    const dir = caseDir("render-currency");
    const NOW = 1_700_000_000_000;
    const deathAtOf = {
      "route-in-window": NOW - 1,
      "route-at-bound": NOW - FRESHNESS_MS,
      "route-past": NOW - FRESHNESS_MS - 1,
      "route-untimed": 0,
    };
    const entry = (deathAt) => ({
      lastProbe: null,
      deathClass: "request-shape",
      deathAt,
      deathKeyHash: null,
      deathModelId: null,
      failback: null,
      warmModels: [],
    });
    const probeOnly = {
      lastProbe: { state: "ok", at: NOW },
      deathClass: null,
      deathAt: 0,
      deathKeyHash: null,
      deathModelId: null,
      failback: null,
      warmModels: [],
    };
    const out = routeHealth({
      stateDir: dir,
      providers: [...Object.keys(deathAtOf), "route-probe-only"],
      routeState: {
        version: 1,
        rev: 1,
        savedAt: 1,
        routes: {
          ...Object.fromEntries(
            Object.entries(deathAtOf).map(([id, at]) => [id, entry(at)]),
          ),
          // A probe with no death: nothing to expire, so no marker.
          "route-probe-only": probeOnly,
        },
      },
    });

    const window = { freshnessMs: FRESHNESS_MS, now: NOW };
    const order = [...Object.keys(deathAtOf), "route-probe-only"];
    const lineOf = (id) =>
      formatRingHealth(out, window, order)
        .split("\n")
        .find((l) => l.startsWith(`${id}  `));
    const gate = (deathAt) =>
      deathInForce("request-shape", deathAt, {
        freshnessMs: FRESHNESS_MS,
        now: NOW,
      });
    const marked = (line) => line.includes(" (expired)");

    const inWindow = lineOf("route-in-window");
    check(
      "a death inside the window renders unmarked, byte for byte",
      inWindow ===
        `route-in-window  ring: no ring state  route: no probe headroom - ` +
          `remaining - reset none death request-shape ${localTime(NOW - 1)}`,
      inWindow,
    );

    const atBound = lineOf("route-at-bound");
    check(
      "a death exactly at the bound is marked expired, like the gate it mirrors",
      atBound ===
        `route-at-bound  ring: no ring state  route: no probe headroom - ` +
          `remaining - reset none death request-shape ${localTime(NOW - FRESHNESS_MS)} (expired)` &&
        gate(NOW - FRESHNESS_MS) === false,
      atBound,
    );

    const past = lineOf("route-past");
    check(
      "a death past the window is marked expired",
      past ===
        `route-past  ring: no ring state  route: no probe headroom - ` +
          `remaining - reset none death request-shape ${localTime(NOW - FRESHNESS_MS - 1)} (expired)`,
      past,
    );

    const untimed = lineOf("route-untimed");
    check(
      "a recorded death with no time is marked expired",
      untimed ===
        "route-untimed  ring: no ring state  route: no probe headroom - " +
          "remaining - reset none death request-shape unknown (expired)",
      untimed,
    );

    check(
      "a route with a probe and no death is never marked expired",
      lineOf("route-probe-only") ===
        "route-probe-only  ring: no ring state  " +
          "route: ok headroom - remaining - reset none",
      lineOf("route-probe-only"),
    );

    // The anti-drift check: the marker is the gate's verdict for the same
    // record, not a rule of its own.
    check(
      "every line's marker agrees with the router's own gate",
      Object.entries(deathAtOf).every(
        ([id, at]) => marked(lineOf(id)) === !gate(at),
      ) && gate(NOW - 1) === true,
      JSON.stringify(Object.entries(deathAtOf).map(([id]) => [id, lineOf(id)])),
    );

    const summaries = summarizeRouteHealth(out, window);
    const summaryOf = (id) => summaries.find((s) => s.provider === id).route;
    check(
      "the details summary carries the same verdict",
      summaryOf("route-in-window").deathExpired === false &&
        summaryOf("route-at-bound").deathExpired === true &&
        summaryOf("route-past").deathExpired === true &&
        summaryOf("route-untimed").deathExpired === true &&
        summaryOf("route-probe-only").deathExpired === false,
      JSON.stringify(summaries.map((s) => [s.provider, s.route])),
    );

    const offLine = (id) =>
      formatRingHealth(out, { freshnessMs: 0, now: NOW }, order)
        .split("\n")
        .find((l) => l.startsWith(`${id}  `));
    check(
      "the off switch expires every recorded death, in-window ones included",
      marked(offLine("route-in-window")) &&
        marked(offLine("route-at-bound")) &&
        marked(offLine("route-past")) &&
        marked(offLine("route-untimed")) &&
        !marked(offLine("route-probe-only")),
      JSON.stringify(offLine("route-in-window")),
    );
  }

  // ── 10. Route order line ────────────────────────────────────────────────
  // The text's first line states the configured preference order, handed in
  // by the caller that owns the route table (the same array the rotation
  // engine walks). The report's own order is the union of route-state keys
  // and ring files, so a line derived from the report instead of the argument
  // shows up here: the fixture rings are discovered in an order the configured
  // order does not share.
  {
    const dir = caseDir("render-order");
    for (const id of ["route-a", "route-b", "route-c"]) {
      writeRing(dir, id, {
        version: 1,
        rev: 1,
        savedAt: 1,
        activeIndex: 0,
        entries: [
          {
            hash: `hash-${id}`,
            exhausted: false,
            exhaustedAt: 0,
            retryCount: 0,
          },
        ],
      });
    }
    const report = routeHealth({
      stateDir: dir,
      routeState: { version: 1, rev: 1, savedAt: 1, routes: {} },
    });
    const reported = report.map((route) => route.provider);
    check(
      "the fixture separates the configured order from the reported order",
      reported.join(",") === "route-a,route-b,route-c",
      JSON.stringify(reported),
    );

    const text = formatRingHealth(report, inForce, ["route-c", "route-a"]);
    const [first, header, ...rest] = text.split("\n");
    check(
      "the text's first line is the configured order, first to last",
      first ===
        "route order (preference): route-c > route-a; a fresh session starts at the first healthy route",
      first,
    );
    // The same report rendered with the report's own order as the argument
    // yields that order: the line is the argument's, and a renderer that read
    // the order off the ring list would fail one of these two.
    const asReportOrder = formatRingHealth(report, inForce, reported).split(
      "\n",
    )[0];
    check(
      "the order line follows the configured order, not the report's",
      first !== asReportOrder &&
        asReportOrder ===
          "route order (preference): route-a > route-b > route-c; a fresh session starts at the first healthy route",
      JSON.stringify({ configured: first, asReportOrder }),
    );
    check(
      "the per-route lines keep the report's own order and the header its wording",
      header ===
        "ring health (read-only: no probe, no rotation, no provider request, no write)" &&
        rest
          .slice(0, reported.length)
          .every((line, i) => line.startsWith(`${reported[i]}  `)),
      JSON.stringify({ header, rest }),
    );

    const single = formatRingHealth(report, inForce, ["route-b"]);
    check(
      "a one-route config prints the one name it was given",
      single.split("\n")[0] ===
        "route order (preference): route-b; a fresh session starts at the first healthy route",
      single.split("\n")[0],
    );

    const noneFirst = formatRingHealth(report, inForce, []).split("\n")[0];
    check(
      "an empty order says so rather than naming a reported route",
      noneFirst === "route order (preference): none configured" &&
        !["route-a", "route-b", "route-c"].some((id) => noneFirst.includes(id)),
      noneFirst,
    );
  }
}
