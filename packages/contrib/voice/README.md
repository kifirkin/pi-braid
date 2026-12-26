# Voice bridge

Voice front ends for a Braid seat. The controller spawns one child that speaks
a stdin/stdout JSON-line contract (`ask`, `listening`, `fatal` out; `answer`,
`say`, `stop` in). Two children implement it:

- `fish-realtime-voice.mjs` captures the microphone, streams it to the Fish
  Realtime WebSocket, plays the spoken reply through `pcmplay`, and forwards
  `ask_braid` tool calls to the listener.
- `local-voice-client.mjs` runs the same contract fully offline (RU+EN):
  sherpa-onnx whisper plus silero VAD for ASR, resident `piper` TTS through
  `pcmplay`. See "Local voice client" below.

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

## Local voice client (RU+EN, offline)

`local-voice-client.mjs` is a second voice child that speaks the same child IPC
contract with no network, no Fish key and no per-session cost. The microphone
is transcribed locally by whisper (auto RU/EN language detection) after a
silero VAD gate, and the reply is spoken by resident `piper --output-raw`
voices through `pcmplay`; Cyrillic reply text selects the RU voice, anything
else the EN voice. Speaker identity reuses `speaker-id.mjs` and
`voice-memory.mjs`, the addressee gate reuses `addressee.mjs`
(`FISH_VOICE_ADDRESSEE*` and `config.json`), and the parent still routes asks
with `routeUtterance`.

Enable it by pointing the controller at the local client:

```sh
FISH_VOICE_CLIENT="$PWD/packages/contrib/voice/local-voice-client.mjs" \
  node packages/contrib/controller/cli.mjs voice --enable
```

A client path other than `fish-realtime-voice.mjs` needs no `FISH_API_KEY`
(`requiresFishKey` in `controller/voice.mjs`); the default Fish client still
refuses to start without the key. No config field was added.

### Models

The model directory defaults to `<voice dir>/models` (`$FISH_VOICE_DIR/models`,
normally `~/.pi/agent/braid/voice/models`) and is overridden by
`LOCAL_VOICE_MODELS_DIR`. Expected layout:

| Path under models dir                                               | Env override            | Source                                                              |
| ------------------------------------------------------------------- | ----------------------- | ------------------------------------------------------------------- |
| `sherpa-onnx-whisper-base/` (encoder/decoder int8 or fp32, tokens)  | `LOCAL_VOICE_ASR_MODEL` | sherpa-onnx `asr-models` release `sherpa-onnx-whisper-base.tar.bz2` |
| `silero_vad.onnx`                                                   | `LOCAL_VOICE_VAD_MODEL` | sherpa-onnx `asr-models` release                                    |
| `vits-piper-ru_RU-dmitri-medium/ru_RU-dmitri-medium.onnx` (+ .json) | `LOCAL_VOICE_RU_VOICE`  | sherpa-onnx `tts-models` release or an installed piper voice        |
| `vits-piper-en_US-lessac-low/en_US-lessac-low.onnx` (+ .json)       | `LOCAL_VOICE_EN_VOICE`  | sherpa-onnx `tts-models` release                                    |
| `3dspeaker_speech_campplus_sv_en_voxceleb_16k.onnx` (optional)      | `LOCAL_VOICE_SPK_MODEL` | the speaker model the Fish child already uses                       |

Every override accepts an absolute path, or a path relative to the models dir.
A missing ASR, VAD or TTS file makes the child exit 2 with one machine-readable
`{"type":"fatal","code":"models_missing","missing":[...]}` line on stdout and a
plain line on stderr. The speaker model is optional: when it is absent speaker
gating is off and the turn gate commits unlabelled. `piper` defaults to
a user-local piper install when present, else `piper` from PATH
(`LOCAL_VOICE_PIPER_BIN` overrides).

### Settings

| Env var                                                    | Default           | Effect                                                                     |
| ---------------------------------------------------------- | ----------------- | -------------------------------------------------------------------------- |
| `LOCAL_VOICE_DIR`                                          | `$FISH_VOICE_DIR` | Directory for `local-voice.log` and `local-transcript.jsonl`               |
| `LOCAL_VOICE_LOG`, `LOCAL_VOICE_TRANSCRIPT`                | under local dir   | File overrides                                                             |
| `LOCAL_VOICE_THREADS`                                      | `4`               | Whisper thread count                                                       |
| `LOCAL_VOICE_ASR_MAX_TOKENS_PER_SECOND`                    | `12`              | Per-stream token cap; the 6 tok/s default truncates short Russian commands |
| `LOCAL_VOICE_TTS_IDLE_MS`                                  | `700`             | Quiet gap that ends one piper utterance                                    |
| `LOCAL_VOICE_ECHO_TAIL_MS`                                 | `350`             | Mic mute tail after playback ends                                          |
| `LOCAL_VOICE_BARGE_IN`                                     | off               | `1` lets a verified owner turn flush playback                              |
| `LOCAL_VOICE_HEARTBEAT_MS`                                 | `5000`            | `listening` refresh cadence; the driver flips stale after 10 s             |
| `LOCAL_VOICE_MIC_STALL_MS`, `LOCAL_VOICE_MIC_MAX_RESTARTS` | `5000`, `3`       | Mic watchdog and restart budget                                            |
| `LOCAL_VOICE_INPUT_FILE`                                   | unset             | Feed raw 24 kHz s16le PCM at 1x instead of the microphone (smoke)          |
| `LOCAL_VOICE_MIC_BINARY`                                   | unset             | Run a node script instead of the CoreAudio helper (tests)                  |
| `LOCAL_VOICE_NO_AUDIO`                                     | off               | Load TTS but skip `pcmplay` playback                                       |
| `LOCAL_VOICE_INPUT_DEVICE`                                 | `:0`              | Device for `mic-capture`                                                   |

`FISH_VOICE_LANGUAGE`, `FISH_VOICE_VAD_*`, `FISH_VOICE_SPK_*`,
`FISH_VOICE_ADDRESSEE*` and `<voice dir>/config.json` apply to this child as
they do to the Fish child (`config.mjs`).

### Self-test

```sh
node packages/contrib/voice/local-voice-client.mjs --self-test                # model paths and presence
node packages/contrib/voice/local-voice-client.mjs --self-test --wav clip.wav # whisper transcript and timings
node packages/contrib/voice/local-voice-client.mjs --self-test --say "Стоп."  # piper first-byte and audio stats
```

For a smoke run against models extracted elsewhere, point
`LOCAL_VOICE_MODELS_DIR` at that directory (with the layout above) and override
`LOCAL_VOICE_RU_VOICE` / `LOCAL_VOICE_EN_VOICE` for voices installed elsewhere.

## Files

- `fish-realtime-voice.mjs` - the Fish voice child process.
- `local-voice-client.mjs` - the local whisper + piper voice child process.
- `test/local-voice-client.test.mjs` - local child tests on injected fakes
  (config, fatal on missing models, IPC sequence, language, silero/whisper and
  piper seams).
- `credit-guard.mjs` - the pure credit/spend guard with injectable clock,
  fetch, and state path.
- `config.mjs` - `config.json` and environment precedence for language and
  speaker thresholds.
- `turn-gate.mjs` - local energy VAD and speaker gate for manual turns.
- `test/voice-credit-guard.test.mjs` - guard unit tests and loopback child
  integration tests.
