/**
 * inbound-poller.test.mjs — allow-list filtering, bootstrap, confirm-on-read
 * offset persistence, retry-on-injection-failure. Driven through a fake
 * getUpdates server. NO network, no real timers (pollOnce only).
 */
import { test, beforeEach } from "node:test";

import { resetStateFile } from "./inbound-poller/helpers.mjs";
import { registerPollCoreTests } from "./inbound-poller/tests-poll-core.mjs";
import { registerThrottleTests } from "./inbound-poller/tests-throttle.mjs";
import { registerTunnelWatchdogTests } from "./inbound-poller/tests-tunnel-watchdog.mjs";
import { registerCallbackRouteTests } from "./inbound-poller/tests-callbacks.mjs";
import { registerPauseGateTests } from "./inbound-poller/tests-pause-gate.mjs";

beforeEach(() => {
  resetStateFile();
});

registerPollCoreTests({ test });
registerThrottleTests({ test });
registerTunnelWatchdogTests({ test });
registerCallbackRouteTests({ test });
registerPauseGateTests({ test });
