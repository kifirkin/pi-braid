# Voice bridge

Voice front ends for a Braid seat. The controller spawns one child that speaks
a stdin/stdout JSON-line contract (`ask`, `listening`, `fatal` out; `answer`,
`say`, `stop` in). Two children implement it:

- `fish-realtime-voice.mjs` captures the microphone, streams it to the Fish
  Realtime WebSocket, plays the spoken reply through `pcmplay`, and forwards
  `ask_braid` tool calls to the listener.
- `local-voice-client.mjs` runs the same contract with local ASR (RU+EN):
  sherpa-onnx Parakeet TDT v3 int8 by default, silero VAD as the speech gate,
  and natural TTS through Fish HTTP (`s3-pro`) with a hard daily spend cap,
  falling back to local Supertonic 3 and then Piper. See "Local voice client"
  below.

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
contract. The microphone is transcribed locally by Parakeet TDT v3 int8
(`nemo_transducer`, auto RU/EN and 25 European languages) after a silero VAD
gate; Whisper remains available on explicit opt-in. Replies use a TTS stack:

1. `fish-http` (default): `POST https://api.fish.audio/v1/tts` with `s3-pro`
   and reference voice `8ff3d6856bb34a839a0aba13485b3721`, streamed raw PCM at
   24 kHz. A hard daily UTF-8 byte ledger caps spend (`$0.25` per UTC day at
   the documented `$15` per 1M UTF-8 bytes). Missing key, exhausted budget,
   `402`/`401`/`403`/`400` (Fish disabled for that UTC day), `429`/`5xx`,
   network failure or timeout (15 s cooldown) route that utterance to the
   local fallback without dropping the reply.
2. `local`: Supertonic 3 int8 through `sherpa.OfflineTts`, synthesized sentence
   by sentence and streamed into the player at 24 kHz. Missing model files or
   a synthesis error fall back to Piper.
3. `piper`: explicit legacy resident `piper --output-raw` voices.

Cyrillic reply text selects the RU voice, anything else the EN voice. Speaker
identity reuses `speaker-id.mjs` and `voice-memory.mjs`, the addressee gate
reuses `addressee.mjs` (`FISH_VOICE_ADDRESSEE*` and `config.json`), and the
parent still routes asks with `routeUtterance`. Every engine shares one
serial queue, barge-in flush with late-audio discard, and an `echoTailMs`
playback gate.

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

| Path under models dir                                                                                      | Env override                 | Source                                           |
| ---------------------------------------------------------------------------------------------------------- | ---------------------------- | ------------------------------------------------ |
| `sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8/` (encoder/decoder/joiner int8, tokens, optional `ort.config`) | `LOCAL_VOICE_ASR_MODEL`      | sherpa-onnx Parakeet TDT v3 int8                 |
| `sherpa-onnx-whisper-base/` (encoder/decoder int8 or fp32, tokens)                                         | `LOCAL_VOICE_ASR_MODEL`      | explicit `LOCAL_VOICE_ASR_ENGINE=whisper` opt-in |
| `silero_vad.onnx`                                                                                          | `LOCAL_VOICE_VAD_MODEL`      | sherpa-onnx `asr-models` release                 |
| `sherpa-onnx-supertonic-3-tts-int8-2026-05-11/` (7 model files)                                            | `LOCAL_VOICE_SUPERTONIC_DIR` | sherpa-onnx Supertonic 3 int8                    |
| `vits-piper-ru_RU-dmitri-medium/ru_RU-dmitri-medium.onnx` (+ .json)                                        | `LOCAL_VOICE_RU_VOICE`       | Piper fallback voice for Russian                 |
| `vits-piper-en_US-lessac-low/en_US-lessac-low.onnx` (+ .json)                                              | `LOCAL_VOICE_EN_VOICE`       | Piper fallback voice for English                 |
| `3dspeaker_speech_campplus_sv_en_voxceleb_16k.onnx` (optional)                                             | `LOCAL_VOICE_SPK_MODEL`      | the speaker model the Fish child already uses    |

Every override accepts an absolute path, or a path relative to the models dir.
The Parakeet external weight file (`encoder.int8.weights`) must stay beside
`encoder.int8.onnx`. When `ort.config` is present, the recognizer is configured
with `provider: "cpu:<dir>/ort.config"` (it keeps peak memory near 167 MiB);
otherwise plain `cpu`. Parakeet missing files fail `asr_init_failed` and never
silently fall back to Whisper. A missing ASR, VAD or Piper file makes the child
exit 2 with one machine-readable
`{"type":"fatal","code":"models_missing","missing":[...]}` line on stdout and a
plain line on stderr. The speaker model is optional: when it is absent speaker
gating is off and the turn gate commits unlabelled. `piper` defaults to
a user-local piper install when present, else `piper` from PATH
(`LOCAL_VOICE_PIPER_BIN` overrides).

### Settings

| Env var                                                      | Default                            | Effect                                                                       |
| ------------------------------------------------------------ | ---------------------------------- | ---------------------------------------------------------------------------- |
| `LOCAL_VOICE_DIR`                                            | `$FISH_VOICE_DIR`                  | Directory for `local-voice.log` and `local-transcript.jsonl`                 |
| `LOCAL_VOICE_LOG`, `LOCAL_VOICE_TRANSCRIPT`                  | under local dir                    | File overrides                                                               |
| `LOCAL_VOICE_THREADS`                                        | `4`                                | Whisper thread count                                                         |
| `LOCAL_VOICE_ASR_MAX_TOKENS_PER_SECOND`                      | `12`                               | Per-stream token cap; the 6 tok/s default truncates short Russian commands   |
| `LOCAL_VOICE_TTS_IDLE_MS`                                    | `700`                              | Quiet gap that ends one piper utterance                                      |
| `LOCAL_VOICE_ECHO_TAIL_MS`                                   | `350`                              | Mic mute tail after playback ends                                            |
| `LOCAL_VOICE_BARGE_IN`                                       | off                                | `1` lets a verified owner turn flush playback                                |
| `LOCAL_VOICE_HEARTBEAT_MS`                                   | `5000`                             | `listening` refresh cadence; the driver flips stale after 10 s               |
| `LOCAL_VOICE_MIC_STALL_MS`, `LOCAL_VOICE_MIC_MAX_RESTARTS`   | `5000`, `3`                        | Mic watchdog and restart budget                                              |
| `LOCAL_VOICE_INPUT_FILE`                                     | unset                              | Feed raw 24 kHz s16le PCM at 1x instead of the microphone (smoke)            |
| `LOCAL_VOICE_MIC_BINARY`                                     | unset                              | Run a node script instead of the CoreAudio helper (tests)                    |
| `LOCAL_VOICE_NO_AUDIO`                                       | off                                | Load TTS but skip `pcmplay` playback                                         |
| `LOCAL_VOICE_INPUT_DEVICE`                                   | `:0`                               | Device for `mic-capture`                                                     |
| `LOCAL_VOICE_ASR_ENGINE`                                     | `parakeet`                         | `parakeet` (default) or `whisper` (explicit opt-in)                          |
| `LOCAL_VOICE_MODE`                                           | `pipeline`                         | `pipeline`, `local` (sets `ttsProvider=local` unless overridden), `realtime` |
| `LOCAL_VOICE_TTS_PROVIDER`                                   | `fish-http`                        | `fish-http`, `local` (Supertonic then Piper), or `piper`                     |
| `LOCAL_VOICE_SUPERTONIC_SID`, `LOCAL_VOICE_SUPERTONIC_SPEED` | `0`, `1.0`                         | Supertonic voice id and speed                                                |
| `LOCAL_VOICE_FISH_TTS_MODEL`                                 | `s3-pro`                           | Fish TTS model header (`s3-pro`, `s3-pro-free`, `s2-pro`)                    |
| `LOCAL_VOICE_FISH_TTS_REF`                                   | `8ff3d6856bb34a839a0aba13485b3721` | Fish reference voice id                                                      |
| `LOCAL_VOICE_FISH_TTS_LATENCY`                               | `balanced`                         | `low` or `balanced`                                                          |
| `LOCAL_VOICE_FISH_TTS_SPEED`                                 | `1.0`                              | Clamped 0.5 to 2.0                                                           |
| `LOCAL_VOICE_TTS_DAILY_BUDGET_USD`                           | `0.25`                             | Hard UTC-day Fish spend cap; `0` disables Fish HTTP                          |
| `LOCAL_VOICE_FISH_TTS_PRICE_USD_PER_M_BYTES`                 | `15`                               | Price used to turn UTF-8 bytes into estimated USD                            |
| `LOCAL_VOICE_FISH_TTS_TIMEOUT_MS`                            | `10000`                            | Header/first-byte and stall-gap timeout; aborts the fetch                    |
| `LOCAL_VOICE_FISH_TTS_COOLDOWN_MS`                           | `15000`                            | Cooldown after network, timeout, 429 or 5xx failure                          |
| `LOCAL_VOICE_TTS_LEDGER_PATH`                                | `<local dir>/voice-tts-spend.json` | JSON ledger `{ day, bytes, requests, updatedAt }`, written atomically        |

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
`--self-test` never starts the microphone or `pcmplay`. With
`LOCAL_VOICE_TTS_PROVIDER=piper`, `--say` keeps the legacy Piper synthesis
path; the default provider routes `--say` through the Fish/local stack with no
audio device opened. `LOCAL_VOICE_NO_AUDIO=1` applies the same no-player mode
to the full client.

## Files

- `fish-realtime-voice.mjs` - the Fish voice child process.
- `local-voice-client.mjs` - the local Parakeet + Fish/Supertonic/Piper voice child process.
- `asr-engines.mjs` - Parakeet TDT v3 int8 and Whisper recognizer factories over one Silero-gated decode contract.
- `tts-engines.mjs` - Supertonic local TTS, Fish HTTP TTS with spend ledger and fallback, and shared utterance runtime.
- `test/local-voice-client.test.mjs` - local child tests on injected fakes
  (config, fatal on missing models, IPC sequence, language, silero/whisper and
  piper seams).
- `test/parakeet-asr.test.mjs` - Parakeet config selection, constructor shape,
  VAD gate and decode/error branches on a fake sherpa module.
- `test/pipeline-tts.test.mjs` - Fish HTTP streaming, spend budget, fallback
  policy, flush/barge-in, Supertonic synthesis order and facade delegation.
- `credit-guard.mjs` - the pure credit/spend guard with injectable clock,
  fetch, and state path.
- `config.mjs` - `config.json` and environment precedence for language and
  speaker thresholds.
- `turn-gate.mjs` - local energy VAD and speaker gate for manual turns.
- `test/voice-credit-guard.test.mjs` - guard unit tests and loopback child
  integration tests.
