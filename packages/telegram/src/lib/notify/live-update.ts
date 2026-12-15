/**
 * LIVE-UPDATE tracked message.
 *
 * The live-update trick: instead of re-sending a new Telegram message for every
 * progress update (which spams the owner's chat), the tracker sends ONE pinned
 * message immediately when the owner's message arrives ("⚙️ Working… received
 * your message"), then EDITS that same message in place as work progresses, and
 * finally edits it to a "✅ Done" state and sends a SEPARATE beautiful
 * markdown summary via the (key-ring-backed) crafting model.
 *
 * Telegram's edit affordance keeps the edited message pinned at its original
 * position — no new-message spam, no reordering. `message_id` + `chat_id` are
 * persisted to a small JSON state file (`.braid/telegram-live-update.json`,
 * mirroring telegram-state.json) so a process reload can resume editing the
 * same message instead of starting over.
 *
 * Design decisions (see docs/live-update.md for the full list):
 *  - default ON via BRAID_TG_LIVE_UPDATE_ENABLED (explicit "0" disables);
 *  - sliding-window rate limit (default 4/min) applies to start/update edits —
 *    finish() is terminal and always attempts its done-edit + final summary;
 *  - start() is idempotent: an existing tracked message (incl. A persisted one
 *    from a prior run) is reused, never a duplicate;
 *  - the tracked message is keyed by CHAT, not by session or process. Every
 *    holder of the same chat shares ONE message and one persisted record, and
 *    the record's refcount decides when the message resolves: two seats on one
 *    chat produce one ack, and the seat that finishes first does not delete a
 *    message the other is still working behind. See `LiveUpdateState.holders`;
 *  - the tracker is pure-of-network: client calls and clock are injected so
 *    fixture tests run with zero real API calls.
 */

export * from "./live-update/index.js";
