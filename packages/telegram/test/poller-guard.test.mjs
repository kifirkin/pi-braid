/**
 * poller-guard.test.mjs — the two ownership nets around the Telegram poller:
 * (1) the session-role gate (BRAID_SESSION_ROLE=worker registers no tool, no
 * command and no turn_end sender, and never starts the poller) and (2) the
 * machine-wide ownership lock, whose liveness is a rule over an instance
 * identity and a heartbeat rather than a bare pid: a holder on another boot is
 * never displaced while it heartbeats, a holder that stopped heartbeating is
 * taken over even while its pid answers alive, and every verdict is reported
 * with a reason an operator can classify. Drives the factory with a fake
 * ExtensionAPI and recorded-fixture fetch, like index.test.mjs.
 */
import { test } from "node:test";

import { registerIdentityTests } from "./poller-guard/tests-identity.mjs";
import { registerAcquireArmTests } from "./poller-guard/tests-acquire-arms.mjs";
import { registerFactoryTests } from "./poller-guard/tests-factory.mjs";
import { registerHeartbeatTests } from "./poller-guard/tests-heartbeat.mjs";
import { registerLegacyTests } from "./poller-guard/tests-legacy.mjs";
import { registerDurabilityTests } from "./poller-guard/tests-durability.mjs";

registerIdentityTests({ test });
registerAcquireArmTests({ test });
registerFactoryTests({ test });
registerHeartbeatTests({ test });
registerLegacyTests({ test });
registerDurabilityTests({ test });
