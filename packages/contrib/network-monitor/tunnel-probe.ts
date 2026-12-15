/**
 * Tunnel probe core: injectable exec/sleep dependency surface, toggle
 * mechanism to argv planning, and the client-agnostic probe ladder.
 *
 * Split out of tunnel.ts; the entry re-exports every symbol named here.
 */

import { execFile } from "node:child_process";
import type { ToggleMechanism } from "./clients.ts";

// Dependency surface (injectable for tests)

export interface ExecResult {
  stdout: string;
  stderr: string;
  code: number;
}

export type ExecFn = (cmd: string, args: string[]) => Promise<ExecResult>;
export type SleepFn = (ms: number) => Promise<void>;

export interface Deps {
  exec: ExecFn;
  sleep: SleepFn;
}

/** Real exec via execFile. Rejects on spawn errors, resolves on any exit code. */
export function defaultExec(cmd: string, args: string[]): Promise<ExecResult> {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: 15_000 }, (err, stdout, stderr) => {
      const code = err ? ((err as { code?: number }).code ?? 1) : 0;
      resolve({ stdout: String(stdout), stderr: String(stderr), code });
    });
  });
}

export function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Toggle mechanism -> commands

export interface ToggleCommand {
  cmd: string;
  args: string[];
}

/** The disconnect/connect command pair a toggle mechanism runs, as argv. */
export interface TogglePlan {
  disconnect: ToggleCommand;
  connect: ToggleCommand;
}

/**
 * Turn a client's toggle mechanism into the two OS commands the reconnect
 * flow runs. Mechanism selection lives here, so a vendor that toggles through
 * its NE profile and a vendor that toggles through deep links need no
 * separate code path.
 */
export function togglePlan(mechanism: ToggleMechanism): TogglePlan {
  if (mechanism.kind === "link") {
    return {
      disconnect: { cmd: "open", args: [mechanism.disconnect] },
      connect: { cmd: "open", args: [mechanism.connect] },
    };
  }
  return {
    disconnect: { cmd: "scutil", args: ["--nc", "stop", mechanism.profile] },
    connect: { cmd: "scutil", args: ["--nc", "start", mechanism.profile] },
  };
}

/** One-line description of a toggle mechanism, for logs and dry runs. */
export function describeToggle(mechanism: ToggleMechanism): string {
  const plan = togglePlan(mechanism);
  const one = (c: ToggleCommand): string =>
    c.args.length === 1
      ? `${c.cmd} "${c.args[0]}"`
      : `${c.cmd} ${c.args.join(" ")}`;
  return `${one(plan.disconnect)} then ${one(plan.connect)}`;
}

// Probe

export type ProfileStatus =
  | "Connected"
  | "Disconnected"
  | "Connecting"
  | "Disconnecting"
  | "unknown";

export interface ProbeOptions {
  /** Verdict-line label (the client's display name). */
  displayName: string;
  /** NE bundle id whose profiles the roster step filters on. */
  bundleId: string;
  /** Anchor NE profile name for `scutil --nc status`. */
  profileName: string;
  /** `pgrep -x` pattern for the client app process. */
  appProcess: string;
  /** `pgrep -f` pattern for a separate extension process; null skips the leg. */
  extensionProcess: string | null;
  reachabilityUrl: string;
  curlTimeoutSecs: number;
}

export interface ProfileInfo {
  name: string;
  status: ProfileStatus;
  raw: string;
}

export interface ProbeResult {
  /** Display label the verdict line leads with. */
  displayName: string;
  /** Status of the reported profile: Connected when any client profile is. */
  profileStatus: ProfileStatus;
  /** Which NE profile the reported status came from. */
  profileName: string;
  profileRaw: string;
  /** Every client-owned NE profile seen, anchor profile first. */
  profiles: ProfileInfo[];
  reachabilityCode: string;
  reachable: boolean;
  appAlive: boolean;
  /** Extension liveness; null when the client ships no separate process. */
  extensionAlive: boolean | null;
  /** Tunnel unusable: the probe URL is unreachable (route is ground truth). */
  down: boolean;
  /** Profile Connected but the probe URL is unreachable: stale-route drop. */
  routeOnlyDrop: boolean;
  detail: string;
}

const KNOWN_STATUSES: ProfileStatus[] = [
  "Connected",
  "Disconnected",
  "Connecting",
  "Disconnecting",
];

function parseProfileStatus(firstLine: string): ProfileStatus {
  const trimmed = firstLine.trim();
  for (const s of KNOWN_STATUSES) {
    if (trimmed === s) return s;
  }
  return "unknown";
}

/**
 * Parse `scutil --nc list` for profiles belonging to `bundleId`. Line shape:
 *   * (Connected)  <uuid> VPN (<bundle-id>) "<name>" ...
 * Names come from the OS; no profile name is assumed here.
 */
export function parseNcList(stdout: string, bundleId: string): ProfileInfo[] {
  const out: ProfileInfo[] = [];
  for (const line of stdout.split("\n")) {
    const m = line.match(
      /^\*?\s*\(([^)]+)\)\s+\S+\s+\S+\s+\(([^)]+)\)\s+"([^"]+)"/,
    );
    if (!m || m[2] !== bundleId) continue;
    const status = parseProfileStatus(m[1]);
    out.push({ name: m[3], status, raw: m[1] });
  }
  return out;
}

export async function probeTunnel(
  opts: ProbeOptions,
  deps: Deps,
): Promise<ProbeResult> {
  const extLeg =
    opts.extensionProcess === null
      ? Promise.resolve<ExecResult | null>(null)
      : deps.exec("pgrep", ["-f", opts.extensionProcess]);
  const [nc, curl, app, ext] = await Promise.all([
    deps.exec("scutil", ["--nc", "status", opts.profileName]),
    deps.exec("curl", [
      "-sS",
      "--max-time",
      String(opts.curlTimeoutSecs),
      "-o",
      "/dev/null",
      "-w",
      "%{http_code}",
      opts.reachabilityUrl,
    ]),
    deps.exec("pgrep", ["-x", opts.appProcess]),
    extLeg,
  ]);

  const anchorRaw = nc.stdout.split("\n")[0] ?? "";
  const anchor: ProfileInfo = {
    name: opts.profileName,
    status: parseProfileStatus(anchorRaw),
    raw: anchorRaw,
  };

  // Enumerate the client's own profiles so a stale anchor (some clients keep
  // a disconnected profile beside the live one) cannot hide a connected
  // tunnel.
  const profiles: ProfileInfo[] = [anchor];
  const listed = await deps.exec("scutil", ["--nc", "list"]);
  if (listed.code === 0) {
    for (const p of parseNcList(listed.stdout, opts.bundleId)) {
      if (p.name === anchor.name) continue;
      const st = await deps.exec("scutil", ["--nc", "status", p.name]);
      const raw = st.stdout.split("\n")[0] ?? "";
      profiles.push({ name: p.name, status: parseProfileStatus(raw), raw });
    }
  }

  const selected = profiles.find((p) => p.status === "Connected") ?? anchor;
  const reachabilityCode = (curl.stdout.trim() || "000").slice(0, 3);
  const reachable = reachabilityCode === "200" || reachabilityCode === "302";
  const appAlive = app.code === 0;
  const extensionAlive = ext === null ? null : ext.code === 0;
  const down = !reachable;
  const routeOnlyDrop = selected.status === "Connected" && down;

  const profileText =
    profiles.length > 1
      ? `NE profiles: ${profiles.map((p) => `${p.name}=${p.status}`).join(", ")}`
      : `NE status: ${selected.status}`;
  const extensionText =
    extensionAlive === null
      ? "extension: n/a (client ships no separate process)"
      : `extension: ${extensionAlive ? "alive" : "dead"}`;
  const detail = [
    profileText,
    `reachability ${opts.reachabilityUrl}: HTTP ${reachabilityCode}${reachable ? "" : " (down)"}`,
    `app: ${appAlive ? "alive" : "dead"}`,
    extensionText,
  ].join(" | ");

  return {
    displayName: opts.displayName,
    profileStatus: selected.status,
    profileName: selected.name,
    profileRaw: selected.raw,
    profiles,
    reachabilityCode,
    reachable,
    appAlive,
    extensionAlive,
    down,
    routeOnlyDrop,
    detail,
  };
}

/**
 * Verdict line plus the probe detail. Profile state and route reachability
 * are reported as separate facts; the verdict never says DOWN while the probe
 * URL answers.
 */
export function probeText(r: ProbeResult): string {
  if (r.down) {
    const lead = r.routeOnlyDrop ? "route-only drop: " : "";
    return [
      `${r.displayName}: DOWN (${lead}route unreachable; NE profile ${r.profileStatus})`,
      r.detail,
    ].join("\n");
  }
  return [
    `${r.displayName}: UP (route reachable; NE profile ${r.profileStatus})`,
    r.detail,
  ].join("\n");
}
