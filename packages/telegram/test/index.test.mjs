/**
 * index.test.mjs — extension surface that doesn't need a live pi runtime:
 * the if-has-token guard predicate, the env alias shim (BRAID_TG_* canonical,
 * TELEGRAM_* owner-side fallback), inbound message formatting, and the
 * BRAID_TG_POLL_DISABLED inbound-poller opt-out.
 * (Tool registration details require a pi ExtensionAPI; we drive the factory
 * with a minimal fake `pi` + recorded-fixture fetch so the opt-out behavior —
 * poller NOT started when the flag is set, poller STILL started when absent —
 * is exercised end-to-end with no token leaked to the network.
 */
import { registerEnvFormatTests } from "./index-env-format.mjs";
import { registerPollerControlTests } from "./index-poller-control.mjs";
import { registerLogsLifecycleTests } from "./index-logs-lifecycle.mjs";
import { registerCommandsToolsTests } from "./index-commands-tools.mjs";
import { registerSttTests } from "./index-stt.mjs";
import { registerLiveUpdateBasicTests } from "./index-live-update-basic.mjs";
import { registerLiveUpdateFinishTests } from "./index-live-update-finish.mjs";
import { registerLiveUpdateTerminalTests } from "./index-live-update-terminal.mjs";
import { registerLiveUpdateSafetyTests } from "./index-live-update-safety.mjs";
import { registerCallbackRoutingTests } from "./index-callback-routing.mjs";

registerEnvFormatTests();
registerPollerControlTests();
registerLogsLifecycleTests();
registerCommandsToolsTests();
registerSttTests();
registerLiveUpdateBasicTests();
registerLiveUpdateFinishTests();
registerLiveUpdateTerminalTests();
registerLiveUpdateSafetyTests();
registerCallbackRoutingTests();
