/**
 * Settings tests: parseSettings defaults and fallbacks, the probe-URL refusal
 * for Bot API call shapes, and the live settings source (re-read and last-good
 * on a broken read).
 */

import {
  createLiveSettings,
  DEFAULTS,
  parseSettings,
  probeUrlVerdict,
  type SettingsDocument,
} from "../settings.ts";
import { check } from "./harness.ts";

console.log("settings: parse, defaults, and out-of-range fallbacks");
{
  const defaults = parseSettings({});
  check("absent -> defaults, enabled", defaults.enabled);
  check(
    "the hysteresis default is at least three probes",
    defaults.outageThreshold >= 3,
    String(defaults.outageThreshold),
  );
  check(
    "defaults match the exported DEFAULTS",
    defaults.client === DEFAULTS.client &&
      defaults.probeIntervalMs === DEFAULTS.probeIntervalMs,
  );
  const off = parseSettings({
    braid: { contrib: { networkMonitor: false } },
  });
  check("false disables", !off.enabled);
  check("false keeps the documented defaults", off.client === DEFAULTS.client);
  const on = parseSettings({ braid: { contrib: { networkMonitor: true } } });
  check("true enables with defaults", on.enabled);
  const tuned = parseSettings({
    braid: {
      contrib: {
        networkMonitor: {
          client: "happ",
          outageThreshold: 5,
          autoWatch: false,
          logFile: "/tmp/nm.log",
          curlTimeoutSecs: "nope",
          maxAttemptsPerOutage: -2,
        },
      },
    },
  });
  check("object tunes the client", tuned.client === "happ");
  check("object tunes the threshold", tuned.outageThreshold === 5);
  check("object tunes autoWatch", tuned.autoWatch === false);
  check("object tunes logFile", tuned.logFile === "/tmp/nm.log");
  check(
    "non-numeric and non-positive values fall back",
    tuned.curlTimeoutSecs === DEFAULTS.curlTimeoutSecs &&
      tuned.maxAttemptsPerOutage === DEFAULTS.maxAttemptsPerOutage,
  );
}

console.log("settings: a probe URL that names a Bot API call is refused");
{
  check(
    "the documented default is a probe",
    probeUrlVerdict(DEFAULTS.reachabilityUrl).ok,
  );
  check(
    "a health path on another host is a probe",
    probeUrlVerdict("https://example.com/health").ok,
  );
  const withToken = probeUrlVerdict(
    "https://api.telegram.org/bot123456789:AAH-secret/sendMessage",
  );
  check("a bot token in the path is refused", withToken.ok === false);
  const withCall = probeUrlVerdict("https://api.telegram.org/sendMessage");
  check("a Bot API method in the path is refused", withCall.ok === false);
  check(
    "the refusal names the call it saw",
    withCall.ok === false && withCall.reason.includes("sendMessage"),
    withCall.ok ? "accepted" : withCall.reason,
  );
  check(
    "a non-http scheme is refused",
    probeUrlVerdict("file:///etc/passwd").ok === false,
  );
  const document = (reachabilityUrl: string): SettingsDocument => ({
    braid: { contrib: { networkMonitor: { reachabilityUrl } } },
  });
  const call = "https://api.telegram.org/bot123456789:AAH-secret/sendMessage";
  check(
    "a refused URL falls back to the default",
    parseSettings(document(call)).reachabilityUrl === DEFAULTS.reachabilityUrl,
  );
  const refusals: string[] = [];
  parseSettings(document(call), (reason) => refusals.push(reason));
  check(
    "the refusal is reported rather than silent",
    refusals.length === 1 && refusals[0].includes("reachabilityUrl refused"),
    refusals.join("|"),
  );
  const live = createLiveSettings(() => document(call));
  const current = live.current();
  check(
    "the live source keeps probing the safe URL",
    current.reachabilityUrl === DEFAULTS.reachabilityUrl,
  );
  check(
    "the live source reports the refused setting",
    (live.error() ?? "").includes("reachabilityUrl refused"),
    live.error() ?? "none",
  );
  const clean = createLiveSettings(() =>
    document("https://example.com/health"),
  );
  check(
    "an accepted URL keeps the configured value",
    clean.current().reachabilityUrl === "https://example.com/health" &&
      clean.error() === null,
    clean.error() ?? "none",
  );
}

console.log(
  "settings: a live source re-reads, and a broken read keeps last good",
);
{
  let doc: SettingsDocument = {
    braid: { contrib: { networkMonitor: false } },
  };
  let readError: Error | null = null;
  const live = createLiveSettings(() => {
    if (readError) throw readError;
    return doc;
  });
  const first = live.current();
  check("disabled is read at once", !first.enabled);
  // The incident: the write that should have stopped the monitor did nothing.
  doc = {
    braid: {
      contrib: {
        networkMonitor: { client: "happ", outageThreshold: 4 },
      },
    },
  };
  const second = live.current();
  check(
    "a later read sees the edit",
    second.enabled && second.client === "happ",
  );
  check("a later read sees the new knob", second.outageThreshold === 4);
  readError = new Error("settings.json: Unexpected end of JSON input");
  const duringFailure = live.current();
  check(
    "a broken read keeps the last good settings",
    duringFailure.client === "happ" && duringFailure.outageThreshold === 4,
  );
  check(
    "the failure is reported",
    (live.error() ?? "").includes("Unexpected end of JSON input"),
    live.error() ?? "",
  );
  // A corrupt file must never re-enable a disabled monitor.
  doc = { braid: { contrib: { networkMonitor: false } } };
  readError = null;
  check("disabled again", !live.current().enabled);
  readError = new Error("settings.json: EACCES");
  check("still disabled through a broken read", !live.current().enabled);
  readError = null;
  live.current();
  check("error clears on a clean read", live.error() === null);
  check(
    "missing document means defaults",
    createLiveSettings(() => null).current().enabled,
  );
}
