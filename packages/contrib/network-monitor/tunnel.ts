/**
 * Tunnel core logic - client-agnostic rootless probe + mechanism-driven reconnect.
 *
 * Pure and dependency-injected: exec and sleep are passed in so tests can
 * mock them without touching a real tunnel. No pi imports here; the
 * extension entry point (index.ts) owns settings and tool registration, and
 * the per-client facts (bundle id, process patterns, profile name, toggle
 * mechanism) arrive as data from the adapter table (clients.ts). This module
 * carries no vendor name.
 *
 * Probe ladder (cheapest first), all facts supplied via ProbeOptions:
 *   1. NE roster: `scutil --nc list` -> every profile owned by the client's
 *      bundle id; the connected one is used, so a stale anchor profile cannot
 *      pin the verdict to DOWN. Route reachability is the ground truth.
 *   2. NE status (anchor profile): `scutil --nc status "<name>"` -> first line
 *   3. Reachability: `curl -sS --max-time N -o /dev/null -w '%{http_code}' <url>`
 *   4. App alive:    `pgrep -x <app process>`
 *   5. Extension:    `pgrep -f <extension process pattern>`; a client that
 *      ships no separate extension process skips this leg (extensionAlive
 *      is null, reported as not applicable rather than dead).
 *
 * Reconnect (rung 1):
 *   probe first (an up tunnel is never bounced) -> run the client's toggle
 *   mechanism (deep links via `open`, or the NE profile via `scutil --nc
 *   stop|start`) -> pause -> connect side -> poll up to connectTimeout ->
 *   verify the route answers. The toggle cycle runs under a cross-process
 *   lockfile so concurrent pi processes serialize instead of double-toggling.
 *   No killall, no system-extension toggle, no config file edits (the vendor
 *   regenerates configs on connect).
 *
 * Autonomous watcher (autoWatch): the same probe on a cadence, but pointed at
 * a confirmation sequence rather than at the first bad probe. The outage
 * threshold is `outageThreshold` consecutive failed probes; probes are spaced
 * by the cadence the planner reports. Below the threshold the watcher logs
 * and does nothing; at the threshold it runs the reconnect loop, bounded by
 * maxAttemptsPerOutage and spaced by reconnectCooldownMs, and then stands
 * down until the route is reachable again. A distress signal (a provider or
 * watchdog observation) only opens the confirmation sequence: it probes
 * immediately, and a signal by itself toggles nothing.
 */

export * from "./tunnel-probe.ts";
export * from "./tunnel-reconnect.ts";
export * from "./tunnel-watcher.ts";
