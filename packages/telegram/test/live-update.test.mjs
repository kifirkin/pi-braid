/**
 * live-update.test.mjs — LiveUpdateTracker (item 31), deterministic.
 *
 * NO network, NO real LLM: the client calls and clock are injected. Covers:
 *  - start(): immediate "Working…" send + persisted message_id/chat_id
 *  - update(): in-place edit, idempotent (no new-message spam), rate-limited
 *  - finish(): done-edit + SEPARATE final summary (crafted markdown / raw
 *    fallback), clear of tracked state
 *  - restart: a persisted tracked message is resumed (no duplicate)
 *  - failure paths: send-failed, no-chat, no-tracked-message
 */
import { test } from "node:test";

import { registerActivitySettleTests } from "./live-update/tests-activity-settle.mjs";
import { registerFinishTests } from "./live-update/tests-finish.mjs";
import { registerRestartDurabilityTests } from "./live-update/tests-restart-durability.mjs";
import { registerStartUpdateTests } from "./live-update/tests-start-update.mjs";
import { registerTerminateIdentityTests } from "./live-update/tests-terminate-identity.mjs";

registerStartUpdateTests({ test });
registerFinishTests({ test });
registerRestartDurabilityTests({ test });
registerActivitySettleTests({ test });
registerTerminateIdentityTests({ test });
