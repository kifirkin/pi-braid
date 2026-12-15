/**
 * Client adapter tests: the shipped adapter facts, capability scoping
 * (probe/toggle refusals), well-formed toggle mechanisms, and the planned
 * commands for link and NE-profile toggles.
 */

import {
  isClientId,
  missingFacts,
  operableClient,
  probeClient,
  probeRefusal,
  toggleRefusal,
  TUNNEL_CLIENTS,
  wellFormedToggle,
} from "../clients.ts";
import { describeToggle, togglePlan } from "../tunnel.ts";
import { adapterOf, check, LINK_TOGGLE, NE_PROFILE_TOGGLE } from "./harness.ts";

console.log("adapters: capability-scoped, mechanism carried as data");
{
  const v = TUNNEL_CLIENTS.v2raytun;
  check("v2raytun probe refusal is null", probeRefusal(v) === null);
  check("v2raytun toggle refusal is null", toggleRefusal(v) === null);
  check("v2raytun narrows to an operable client", operableClient(v) !== null);
  check(
    "v2raytun bundle id is the host app's",
    v.bundleId === "com.databridges.privacy.v2RayTun",
    String(v.bundleId),
  );
  check(
    "v2raytun toggle is the app's deep links",
    v.toggle?.kind === "link" &&
      v.toggle.connect === "v2raytun://connect" &&
      v.toggle.disconnect === "v2raytun://disconnect",
  );
  check(
    "v2raytun process patterns match the live processes",
    v.appProcess === "v2RayTun" &&
      v.extensionProcess === "com.databridges.privacy.v2RayTun.snextension",
  );

  const h = TUNNEL_CLIENTS.happ;
  check("happ can be probed", probeRefusal(h) === null);
  check(
    "happ extension leg probes the appex bundle path",
    h.extensionProcess === "Happ.app/Contents/PlugIns/Tunnel.appex",
    String(h.extensionProcess),
  );
  check(
    "happ probe facts are the host-validated ones",
    h.bundleId === "su.ffg.happ" &&
      h.profileName === "Happ" &&
      h.appProcess === "Happ",
    `${h.bundleId}/${h.profileName}/${h.appProcess}`,
  );
  check(
    "happ toggle is its NE profile, not a deep link",
    h.toggle?.kind === "ne-profile" && h.toggle.profile === "Happ",
    JSON.stringify(h.toggle),
  );
  check("happ narrows to an operable client", operableClient(h) !== null);

  const i = TUNNEL_CLIENTS.incy;
  const iProbe = probeRefusal(i);
  const iToggle = toggleRefusal(i);
  check("incy cannot be probed on this host", iProbe !== null);
  check(
    "incy probe refusal names the machine facts",
    (iProbe ?? "").includes("bundleId") &&
      (iProbe ?? "").includes("appProcess"),
    iProbe ?? "",
  );
  check("incy cannot be toggled either", iToggle !== null);
  check(
    "incy toggle refusal names the missing probe facts",
    (iToggle ?? "").includes("bundleId"),
    iToggle ?? "",
  );
  check(
    "incy links are the documented ones",
    i.toggle?.kind === "link" &&
      i.toggle.connect === "incy://connect" &&
      i.toggle.disconnect === "incy://disconnect",
  );
  check(
    "incy refusal carries the install command",
    (iProbe ?? "").includes("brew install --cask incy"),
    iProbe ?? "",
  );
  check(
    "incy does not narrow to an operable client",
    operableClient(i) === null,
  );

  // Capability scoping: a probe-only client probes but never toggles.
  const probeOnly = adapterOf({
    id: "incy",
    toggle: null,
    validation: "fixture: no toggle mechanism",
  });
  check("probe-only client can be probed", probeClient(probeOnly) !== null);
  check(
    "probe-only client has no probe refusal",
    probeRefusal(probeOnly) === null,
  );
  check(
    "probe-only client cannot be toggled",
    toggleRefusal(probeOnly) !== null,
  );
  check(
    "probe-only client is not operable",
    operableClient(probeOnly) === null,
  );
  check(
    "probe capability ignores the extension process",
    missingFacts(adapterOf({ extensionProcess: null }), "probe").length === 0,
  );
  check(
    "toggle capability demands a mechanism",
    missingFacts(adapterOf({ toggle: null }), "toggle").join(",") ===
      "toggle mechanism",
    missingFacts(adapterOf({ toggle: null }), "toggle").join(","),
  );
  const emptyLink = adapterOf({
    toggle: { kind: "link", connect: "", disconnect: "x" },
  });
  check(
    "an empty link is not a mechanism",
    !wellFormedToggle(emptyLink.toggle),
  );
  check("an empty link refuses toggling", toggleRefusal(emptyLink) !== null);
  check(
    "a null mechanism refuses toggling",
    toggleRefusal(adapterOf({ toggle: null })) !== null,
  );
  check("a complete mechanism is well formed", wellFormedToggle(LINK_TOGGLE));

  check(
    "client id validation",
    isClientId("v2raytun") &&
      isClientId("happ") &&
      isClientId("incy") &&
      !isClientId("nope"),
  );
}

console.log("mechanism: link and NE-profile toggles plan different commands");
{
  const link = togglePlan(LINK_TOGGLE);
  check(
    "link toggle opens the disconnect link first",
    link.disconnect.cmd === "open" &&
      link.disconnect.args[0] === LINK_TOGGLE.disconnect,
  );
  check(
    "link toggle opens the connect link second",
    link.connect.cmd === "open" && link.connect.args[0] === LINK_TOGGLE.connect,
  );
  const ne = togglePlan(NE_PROFILE_TOGGLE);
  check(
    "NE-profile toggle stops the profile",
    ne.disconnect.cmd === "scutil" &&
      ne.disconnect.args.join(" ") === "--nc stop TestTunnel",
    ne.disconnect.args.join(" "),
  );
  check(
    "NE-profile toggle starts the profile",
    ne.connect.cmd === "scutil" &&
      ne.connect.args.join(" ") === "--nc start TestTunnel",
    ne.connect.args.join(" "),
  );
  check(
    "describeToggle reads like the commands it runs",
    describeToggle(NE_PROFILE_TOGGLE) ===
      "scutil --nc stop TestTunnel then scutil --nc start TestTunnel",
    describeToggle(NE_PROFILE_TOGGLE),
  );
  check(
    "describeToggle quotes a single-arg command",
    describeToggle(LINK_TOGGLE) ===
      'open "testtunnel://disconnect" then open "testtunnel://connect"',
    describeToggle(LINK_TOGGLE),
  );
}
