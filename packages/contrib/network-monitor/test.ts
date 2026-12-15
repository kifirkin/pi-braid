/**
 * Mocked tests for the client-agnostic tunnel core (tunnel.ts), the per-client
 * adapter table (clients.ts), and the live settings source (settings.ts).
 *
 * Run with: node --experimental-strip-types packages/contrib/network-monitor/test.ts
 * (from the pi-braid root). No real tunnel is touched: exec and sleep are
 * fully mocked. This is the build-time gate; the live reconnect test is the
 * orchestrator's job with the owner present.
 *
 * The mechanism tests use a synthetic client (the FACTS fixture in
 * test/harness.ts) so the shared layer's tests carry no vendor name; the
 * adapter tests assert the shipped facts and the fail-closed gate. The v2raytun
 * fixture values match the adapter's own, so a drift between them is visible.
 *
 * The parts run in order through dynamic imports: each part's top-level awaits
 * settle before the next one loads, and the summary prints once at the end.
 */

import { finish } from "./test/harness.ts";

await import("./test/probe.ts");
await import("./test/clients.ts");
await import("./test/reconnect.ts");
await import("./test/settings.ts");
await import("./test/watcher.ts");
await import("./test/watcher-runtime.ts");

finish();
