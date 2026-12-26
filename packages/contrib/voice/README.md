# Voice bridge

Full-duplex voice front end for a Braid seat. The child process
`fish-realtime-voice.mjs` captures the microphone, streams it to the Fish
Realtime WebSocket, plays the spoken reply through `pcmplay`, and forwards
`ask_braid` tool calls to the listener over stdin/stdout JSON lines.

## Credit guard

Fish bills an open realtime WebSocket per wall-clock second, including silence,
and keeps billing past a zero wallet into negative balance. The child enforces
a local guard (`credit-guard.mjs`) because the Fish key has no server-side
spend limit.

Defaults:

| Setting                   | Env var                           | Default                         | Effect                                                                                                                                                          |
| ------------------------- | --------------------------------- | ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Minimum wallet credit     | `FISH_VOICE_MIN_CREDIT_USD`       | `0.50`                          | Refuses to open a session at or below this balance and closes an open session on the first poll that drops to it.                                               |
| Maximum session lifetime  | `FISH_VOICE_MAX_SESSION_SEC`      | `180`                           | Closes the socket with code 1000 after this many seconds of paid lifetime; at most `$0.06` per session at `$1.20` per hour. Set `0` to disable the cap.         |
| Session cooldown          | `FISH_VOICE_SESSION_COOLDOWN_SEC` | `20`                            | Reconnect hold after a session cap close. Local speech during the cooldown is buffered as pre-roll and replayed on wake.                                        |
| Daily spend ceiling       | `FISH_VOICE_DAILY_MAX_SPEND_USD`  | `1.00`                          | Sum of observed wallet drops for the local calendar day; top-ups add zero. Refuses a new session and closes an open one once reached.                           |
| Credit poll interval      | `FISH_VOICE_CREDIT_POLL_MS`       | `5000`                          | Wallet poll while a session is open.                                                                                                                            |
| Blocked recheck interval  | `FISH_VOICE_CREDIT_RECHECK_MS`    | `15000`                         | Wallet recheck while paused by the credit floor, daily ceiling, or a failed check.                                                                              |
| Consecutive failure limit | `FISH_VOICE_CREDIT_FAIL_LIMIT`    | `6`                             | A single failed poll is retried on the next tick; after this many consecutive failures the socket closes with code 1000 and reopen waits for a successful poll. |
| Wallet API base           | `FISH_VOICE_CREDIT_API_BASE`      | `https://api.fish.audio`        | Override for tests or a proxy.                                                                                                                                  |
| Guard state file          | `FISH_VOICE_CREDIT_STATE_FILE`    | `<voice dir>/credit-guard.json` | Persisted `{ day, spentTodayUsd, lastCredit, updatedAt }`, written atomically with mode 0600.                                                                   |
| Account id                | `FISH_VOICE_CREDIT_USER_ID`       | unset                           | Skips the `apikey/self` lookup and queries `wallet/<id>/api-credit` directly.                                                                                   |

The wallet lookup reads `GET /apikey/self` once for its `team_id` field, then
`GET /wallet/<team_id>/api-credit` and reads `available_credit`. Both requests
cost nothing and carry the API key only in the `Authorization` header.

Pauses are protective, not fatal: the child stays alive, keeps the local
microphone and VAD running, reports `listening: true` with `connection: "idle"`
and the pause reason (`credit_floor`, `daily_budget`, `max_session`,
`credit_check_unavailable`), and emits one `guard` IPC message on each state
transition. The desktop driver writes that message into `lastReply` for the
pause episode and logs it as `voice_guard`; `voice-status.json` keeps its
existing key set. Every pause resumes automatically once the condition clears
(balance above the floor, day rollover, cooldown expiry, or a successful
credit poll), and local speech during a pause wakes immediately when allowed.

### Tradeoffs

The guard is conservative on purpose:

- The floor is inclusive. A balance equal to `FISH_VOICE_MIN_CREDIT_USD` blocks
  a connection because the next billed second would cross it.
- Spend is measured from observed wallet drops, not from a token count. A top-up
  never lowers `spentTodayUsd`; a restart on the same local day restores the
  persisted total.
- While a check keeps failing, the guard fails closed. It refuses to open a new
  session unless a reading above the floor was observed within the last 60
  seconds and the failure count is below the limit.

### Escape hatch

`FISH_VOICE_CREDIT_GUARD=off` (also `0` or `false`) disables the guard
entirely, including the session cap and the daily ceiling. **Off means
unprotected:** an open session then bills for its full lifetime, including
silence, and can drive the wallet negative. Use it only with an external spend
limit or for local debugging.

The guard is on by default. When `FISH_VOICE_CREDIT_GUARD` is unset and the
configured WebSocket URL points at a loopback host (`127.0.0.1`, `localhost`,
`::1`), the child bypasses wallet polling so local test fixtures stay offline.
Set `FISH_VOICE_CREDIT_GUARD=on` (or `force`) to enforce the guard against a
loopback wallet server in tests.

## Files

- `fish-realtime-voice.mjs` - the voice child process.
- `credit-guard.mjs` - the pure credit/spend guard with injectable clock,
  fetch, and state path.
- `config.mjs` - `config.json` and environment precedence for language and
  speaker thresholds.
- `turn-gate.mjs` - local energy VAD and speaker gate for manual turns.
- `test/voice-credit-guard.test.mjs` - guard unit tests and loopback child
  integration tests.
