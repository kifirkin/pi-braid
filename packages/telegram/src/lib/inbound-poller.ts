/**
 * Inbound long-poll loop — the backward channel.
 *
 * Pulls updates via getUpdates with a persisted offset, filters to private
 * 1:1 chats from the allow-list, and hands accepted owner text messages to an
 * `onOwnerMessage` callback (wired to pi.sendUserMessage in index.ts — the
 * pi-core equivalent of agent-zero's `context.communicate(UserMessage(...))`).
 *
 * Message acceptance (mirrors agent-zero helpers/handler.py::_is_allowed):
 *  - must be a `message` update (not edited/channel_post)
 *  - chat must be `private` (the bot receives all private 1:1 chats)
 *  - must carry non-empty `text` OR a non-empty `photo` array OR a usable
 *    `voice`/`document` object (photo/voice/document inbound — the optional
 *    `caption` is carried; accepted media messages are downloaded to the
 *    media dir and delivered with the absolute path)
 *  - `from.id` must be in the allow-list; when the allow-list is empty and
 *    `bootstrap` is on, the first valid private sender (text, photo, voice, or
 *    document) is auto-allowed (owner chat id env OR first-message bootstrap).
 *
 * Offset semantics — confirm-on-read (Telegram Bot API behavior):
 *  The persisted offset advances to `max-seen update_id + 1` once a batch has
 *  been read, so Telegram never redelivers the same batch. Telegram offsets are
 *  monotonic and in-order — they cannot skip a failed update without dropping
 *  it — so accepted updates whose injection FAILS are moved to an in-memory
 *  retry buffer and retried on subsequent cycles (up to `maxRetries`), never
 *  lost. Rejected/foreign updates are fully dropped (no retry) so a spammer
 *  cannot wedge the queue.
 *
 * The poller is decoupled from pi-core: it only calls `onOwnerMessage` /
 * `onError` callbacks, so every behavioral rule is unit-testable against a
 * fake fetch with no pi runtime and no network.
 */

export * from "./inbound-poller/index.js";
