/**
 * Low-level Telegram Bot API client built on the global fetch Node ships.
 *
 * Zero npm dependencies. Every method takes an injectable fetch (defaults to
 * `globalThis.fetch`) so tests can substitute a recorded-fixture fake without
 * touching the network.
 *
 * Mirrors the agent-zero `_telegram_integration` plugin's `helpers/telegram_client.py`
 * against `https://api.telegram.org/bot<token>/<method>` using plain fetch
 * instead of aiogram.
 *
 * Split into parts under `./telegram-client/`: `types.ts` (wire and result
 * types), `transport.ts` (base url, URL builder, envelope parser, error class,
 * blob conversion), `outbound.ts` (send/edit/callback/action/voice calls),
 * `inbound.ts` (getUpdates, getFile, downloadFile, getMe, testToken),
 * `client.ts` (TelegramClient interface and the bound-fetch factory) and
 * `index.ts` (the public re-export surface). The export surface of this path
 * is unchanged.
 */
export * from "./telegram-client/index.js";
