/**
 * ring-health-render-cases.mjs
 *
 * Rendering cases: the `ring_health` text and hash-free summary, and the
 * recorded death with no probe (sections 7-8).
 */
import {
  FRESHNESS_MS,
  check,
  hashKey,
  inForce,
  localTime,
} from "./ring-health-harness.mjs";

export function runRenderCases(ctx) {
  const {
    caseDir,
    writeRing,
    routeHealth,
    formatRingHealth,
    summarizeRouteHealth,
    mods,
  } = ctx;

  // ── 7. Rendering ─────────────���──────────────────────────────────────
  // The line the `ring_health` tool hands the model and the hash-free
  // summary it hands `details`. Both are pure over a routeHealth report, so
  // they are pinned here with no pi runtime: the text is the observable
  // contract, and "no key material" is checked on both outputs. The window
  // these cases pass keeps every fixture death in force, so the pre-marker
  // text is pinned byte for byte (the currency cases are section 9).
  {
    const dir = caseDir("render");
    const key = ["sk", "ring", "render", "aaaaaaaaaaaaaaaa"].join("-");
    const hash = hashKey(key);
    writeRing(dir, "route-render", {
      version: 1,
      rev: 12,
      savedAt: 1700000000000,
      activeIndex: 0,
      entries: [
        {
          hash,
          exhausted: true,
          exhaustedAt: 1700000001000,
          retryCount: 3,
          exhaustedBy: process.pid,
          key,
        },
        {
          hash: "hash-usable",
          exhausted: false,
          exhaustedAt: 0,
          retryCount: 0,
        },
      ],
    });
    writeRing(dir, "route-bad", "{broken");

    const diagnosed = [];
    mods.log.setProvidersLogSink((m) => diagnosed.push(String(m)));
    let text;
    let summaries;
    let threw = null;
    try {
      const out = routeHealth({
        stateDir: dir,
        providers: ["route-missing"],
        routeState: {
          version: 1,
          rev: 1,
          savedAt: 1,
          routes: {
            "route-render": {
              lastProbe: {
                state: "degraded",
                at: 5,
                headroomPct: 7,
                remainingUsd: 0.8,
                resetAt: 1700003600000,
              },
              deathClass: "quota",
              deathAt: 4,
              deathKeyHash: "death-hash",
              failback: null,
              warmModels: [],
            },
            "route-sparse": {
              lastProbe: { state: "unavailable", at: 6, reason: "http 429" },
              deathClass: null,
              deathAt: 0,
              deathKeyHash: null,
              failback: null,
              warmModels: [],
            },
          },
        },
      });
      text = formatRingHealth(out, inForce, ["route-render", "route-sparse"]);
      summaries = summarizeRouteHealth(out, inForce);
    } catch (e) {
      threw = String((e && e.message) || e);
    } finally {
      mods.log.setProvidersLogSink(undefined);
    }

    const raw = text === undefined ? [] : text.split("\n");
    // The order line leads the text; splitting it off keeps the per-line pins
    // below addressing the body positions they always did (section 10 pins
    // the order line itself).
    const [orderLine, ...lines] = raw;
    check(
      "rendering a mixed report throws nothing",
      threw === null && lines.length === 7,
      JSON.stringify({ threw, lines }),
    );
    check(
      "the configured order leads the text",
      orderLine ===
        "route order (preference): route-render > route-sparse; a fresh session starts at the first healthy route",
      orderLine,
    );
    check(
      "the header states the surface is read-only",
      lines[0] ===
        "ring health (read-only: no probe, no rotation, no provider request, no write)",
      lines[0],
    );
    check(
      "a provider with no ring file renders as no ring state",
      lines[1] === "route-missing  ring: no ring state",
      lines[1],
    );
    check(
      "a malformed ring file renders as no ring state, with exactly ONE diagnostic",
      lines[4] === "route-bad  ring: no ring state" &&
        diagnosed.length === 1 &&
        diagnosed[0].includes("ignoring unreadable key-ring state file"),
      JSON.stringify({ line: lines[4], diagnosed }),
    );
    check(
      "a live ring renders its revision, save time, active index and usable/total",
      lines[2].startsWith(
        `route-render  ring: rev 12 saved ${localTime(1700000000000)} active #0 usable 1/2 keys [`,
      ),
      lines[2],
    );
    check(
      "each key renders as #i usable, or exhausted with its time and retries",
      lines[2].includes(
        `#0 exhausted ${localTime(1700000001000)} retries 3 | #1 usable`,
      ),
      lines[2],
    );
    check(
      "the route facts render state, headroom, balance, reset time and the recorded death",
      lines[2].endsWith(
        `route: degraded headroom 7% remaining $0.80 reset ${localTime(1700003600000)}` +
          ` death quota ${localTime(4)}`,
      ),
      lines[2],
    );
    check(
      "a probe lacking headroom, balance and reset renders placeholders and its reason",
      lines[3] ===
        'route-sparse  ring: no ring state  route: unavailable headroom - remaining - reset none reason "http 429"',
      lines[3],
    );
    check(
      "the summary line counts routes, rings and keys",
      lines[6] === "summary: routes 4, with ring state 1, keys usable 1/2",
      lines[6],
    );
    check(
      "the rendered text carries no key hash and no key value",
      !text.includes(hash) &&
        !text.includes(key) &&
        !text.includes("hash-usable") &&
        !text.includes("death-hash"),
      text,
    );
    check(
      "the summary carries the counts and drops every hash",
      summaries.length === 4 &&
        summaries[1].provider === "route-render" &&
        summaries[1].ring.present === true &&
        summaries[1].ring.rev === 12 &&
        summaries[1].ring.savedAt === 1700000000000 &&
        summaries[1].ring.activeIndex === 0 &&
        summaries[1].ring.usable === 1 &&
        summaries[1].ring.total === 2 &&
        summaries[1].ring.entries.length === 2 &&
        summaries[1].ring.entries[0].exhausted === true &&
        summaries[1].ring.entries[0].exhaustedAt === 1700000001000 &&
        summaries[1].ring.entries[0].retryCount === 3 &&
        summaries[1].route.state === "degraded" &&
        summaries[1].route.headroomPct === 7 &&
        summaries[1].route.remainingUsd === 0.8 &&
        summaries[1].route.resetAt === 1700003600000 &&
        summaries[1].route.reason === null &&
        summaries[1].route.deathClass === "quota" &&
        summaries[1].route.deathAt === 4 &&
        summaries[1].route.deathExpired === false &&
        summaries[2].route.deathClass === null &&
        summaries[2].route.reason === "http 429" &&
        summaries[2].route.headroomPct === null &&
        summaries[2].route.remainingUsd === null &&
        summaries[2].route.resetAt === null &&
        summaries[0].route === null &&
        summaries[3].ring.present === false &&
        !JSON.stringify(summaries).includes(hash) &&
        !JSON.stringify(summaries).includes(key),
      JSON.stringify(summaries),
    );
    const empty = formatRingHealth([], inForce, [], {
      state: "absent",
      savedAt: 0,
      days: {},
    });
    check(
      "an empty report renders the empty order, the header, the zero rotation table and a zeroed summary",
      empty ===
        "route order (preference): none configured\n" +
          "ring health (read-only: no probe, no rotation, no provider request, no write)\n" +
          "rotations, last 7 day(s): 0 total\n" +
          "  no rotations in this window\n" +
          "summary: routes 0, with ring state 0, keys usable 0/0",
      empty,
    );
  }

  // ── 8. A recorded death with no probe is still printed ──────────────────
  // The operator surface must show a recorded shape death even when the
  // route has no probe snapshot: the shape walk is that record's only writer.
  {
    const dir = caseDir("render-death-only");
    const out = routeHealth({
      stateDir: dir,
      providers: ["route-death-only"],
      routeState: {
        version: 1,
        rev: 1,
        savedAt: 1,
        routes: {
          "route-death-only": {
            lastProbe: null,
            deathClass: "request-shape",
            deathAt: 1700000002000,
            deathKeyHash: null,
            failback: null,
            warmModels: [],
          },
        },
      },
    });
    // One tick after the death: in force, so the death-only line renders
    // without the expiry marker.
    const inForceHere = { freshnessMs: FRESHNESS_MS, now: 1700000002001 };
    const [summary] = summarizeRouteHealth(out, inForceHere);
    check(
      "a recorded death without a probe appears in the printed summary",
      summary.route !== null &&
        summary.route.deathClass === "request-shape" &&
        summary.route.deathAt === 1700000002000 &&
        summary.route.state === "no probe" &&
        summary.route.deathExpired === false,
      JSON.stringify(summary),
    );
    const line = formatRingHealth(out, inForceHere, ["route-death-only"]).split(
      "\n",
    )[2];
    check(
      "the death-only line names the class and the death time",
      line ===
        `route-death-only  ring: no ring state  route: no probe headroom - ` +
          `remaining - reset none death request-shape ${localTime(1700000002000)}`,
      line,
    );
  }
}
