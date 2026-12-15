/**
 * Probe tests: probeTunnel's verdicts over the fake exec (reachability is ground
 * truth, extension liveness, sibling profile selection) and the probeText and
 * parseNcList output.
 */

import { TUNNEL_CLIENTS } from "../clients.ts";
import { parseNcList, probeText, probeTunnel } from "../tunnel.ts";
import {
  baseOpts,
  check,
  FACTS,
  firstLine,
  makeDeps,
  TWO_PROFILE_LIST,
} from "./harness.ts";

console.log("probe: connected + reachable + both alive");
{
  const { deps, calls } = makeDeps({
    ncStatus: "Connected",
    curlCode: "302",
    appExit: 0,
    extExit: 0,
  });
  const r = await probeTunnel(baseOpts, deps);
  check("status Connected", r.profileStatus === "Connected", r.profileStatus);
  check("reachable", r.reachable, r.reachabilityCode);
  check("app alive", r.appAlive);
  check("extension alive", r.extensionAlive === true);
  check("not down", !r.down);
  check("not routeOnlyDrop", !r.routeOnlyDrop);
  check(
    "app pattern comes from the options",
    calls.some((c) => c === `pgrep -x ${FACTS.appProcess}`),
    calls.join(","),
  );
  check(
    "extension pattern comes from the options",
    calls.some((c) => c === `pgrep -f ${FACTS.extensionProcess}`),
    calls.join(","),
  );
  check(
    "verdict line carries the display name",
    firstLine(probeText(r)).startsWith(`${FACTS.displayName}: UP`),
    firstLine(probeText(r)),
  );
}

console.log(
  "probe: a client with no separate extension process skips that leg",
);
{
  const { deps, calls } = makeDeps({
    ncStatus: "Connected",
    curlCode: "302",
    appExit: 0,
    extExit: 0,
  });
  const r = await probeTunnel({ ...baseOpts, extensionProcess: null }, deps);
  check(
    "no pgrep -f ran",
    calls.every((c) => !c.startsWith("pgrep -f")),
    calls.join(","),
  );
  check("extension liveness is not applicable", r.extensionAlive === null);
  check(
    "detail says not applicable",
    r.detail.includes("extension: n/a"),
    r.detail,
  );
  check("still up when the route answers", !r.down);
}

console.log(
  "probe: an appex path pattern with no live process is dead, not skipped",
);
{
  // Happ's extension leg: the appex bundle path is the pattern the probe
  // hands to `pgrep -f`, and a host where that process is gone must report
  // the leg dead rather than fall back to the not-applicable path.
  const pattern = TUNNEL_CLIENTS.happ.extensionProcess ?? "";
  const { deps, calls } = makeDeps({
    ncStatus: "Connected",
    curlCode: "302",
    appExit: 0,
    extExit: 1,
  });
  const r = await probeTunnel({ ...baseOpts, extensionProcess: pattern }, deps);
  check(
    "the appex pattern is the one probed",
    pattern.length > 0 && calls.some((c) => c === `pgrep -f ${pattern}`),
    calls.join(","),
  );
  check("extension liveness is false, not n/a", r.extensionAlive === false);
  check(
    "detail does not claim not applicable",
    !r.detail.includes("extension: n/a"),
    r.detail,
  );
}

console.log("probe: disconnected -> down");
{
  const { deps } = makeDeps({
    ncStatus: "Disconnected",
    curlCode: "000",
    appExit: 0,
    extExit: 0,
  });
  const r = await probeTunnel(baseOpts, deps);
  check("status Disconnected", r.profileStatus === "Disconnected");
  check("down", r.down);
  check("not reachable", !r.reachable);
}

console.log("probe: connected but unreachable -> route-only drop");
{
  const { deps } = makeDeps({
    ncStatus: "Connected",
    curlCode: "000",
    appExit: 0,
    extExit: 0,
  });
  const r = await probeTunnel(baseOpts, deps);
  check("down (route is ground truth)", r.down);
  check("routeOnlyDrop", r.routeOnlyDrop, String(r.routeOnlyDrop));
}

console.log("probe: app and extension dead");
{
  const { deps } = makeDeps({
    ncStatus: "Connected",
    curlCode: "302",
    appExit: 1,
    extExit: 1,
  });
  const r = await probeTunnel(baseOpts, deps);
  check("app dead", !r.appAlive);
  check("extension dead", r.extensionAlive === false);
}

console.log("probe: unknown status line");
{
  const { deps } = makeDeps({
    ncStatus: "weird output",
    curlCode: "302",
    appExit: 0,
    extExit: 0,
  });
  const r = await probeTunnel(baseOpts, deps);
  check("status unknown", r.profileStatus === "unknown", r.profileStatus);
  check("not down while the route answers", !r.down);
}

console.log("probe: connected sibling profile wins over the stale anchor");
{
  const { deps } = makeDeps({
    ncStatus: "Disconnected",
    curlCode: "302",
    appExit: 0,
    extExit: 0,
    ncList: TWO_PROFILE_LIST,
    ncProfiles: { "TestTunnel 2": "Connected" },
  });
  const r = await probeTunnel(baseOpts, deps);
  check(
    "reports the connected sibling",
    r.profileName === "TestTunnel 2",
    r.profileName,
  );
  check("status Connected", r.profileStatus === "Connected");
  check(
    "both profiles enumerated",
    r.profiles.length === 2,
    String(r.profiles.length),
  );
  check("not down", !r.down);
  const text = probeText(r);
  check(
    "verdict UP, never DOWN",
    text.startsWith("TestTunnel: UP") && !text.includes("DOWN"),
    firstLine(text),
  );
}

console.log(
  "probe: profile Disconnected + route up -> UP with both facts separate",
);
{
  const { deps } = makeDeps({
    ncStatus: "Disconnected",
    curlCode: "302",
    appExit: 0,
    extExit: 0,
  });
  const r = await probeTunnel(baseOpts, deps);
  check("reachable", r.reachable);
  check("not down", !r.down);
  check("not routeOnlyDrop", !r.routeOnlyDrop);
  const text = probeText(r);
  check(
    "never DOWN when the URL answers",
    !text.includes("DOWN"),
    firstLine(text),
  );
  check(
    "profile fact still reported",
    text.includes("NE profile Disconnected"),
    firstLine(text),
  );
}

console.log("probe: profile Connected + route dead -> route-only drop is DOWN");
{
  const { deps } = makeDeps({
    ncStatus: "Connected",
    curlCode: "000",
    appExit: 0,
    extExit: 0,
  });
  const r = await probeTunnel(baseOpts, deps);
  check("down", r.down);
  check("routeOnlyDrop", r.routeOnlyDrop);
  const text = probeText(r);
  check(
    "verdict names the route-only drop",
    text.includes("DOWN") && text.includes("route-only drop"),
    firstLine(text),
  );
}

console.log(
  "probe: scutil --nc list parsing uses OS names, not an assumed one",
);
{
  const parsed = parseNcList(TWO_PROFILE_LIST, FACTS.bundleId);
  check("two app profiles parsed", parsed.length === 2, String(parsed.length));
  check(
    "names come from the list",
    parsed.map((p) => p.name).join(",") === "TestTunnel 2,TestTunnel",
    parsed.map((p) => p.name).join(","),
  );
  check(
    "statuses parsed",
    parsed[0].status === "Connected" && parsed[1].status === "Disconnected",
  );
}
