---
version: alpha
name: Voice Bridge Call Sheet
description: Live voice-call monitor for the Fish realtime voice bridge, filmed as a 30-second promo.
colors:
  background: "#F4EFE5"
  surface: "#FBF8F1"
  surface-container: "#EAE2D3"
  on-surface: "#241F1A"
  on-surface-muted: "#5E564A"
  primary: "#B23A1C"
  primary-container: "#F6D9CC"
  on-primary-container: "#5A1706"
  secondary: "#0E5B55"
  secondary-container: "#CFE9E3"
  on-secondary-container: "#063531"
  tertiary: "#7E520B"
  tertiary-container: "#F5E3BC"
  on-tertiary-container: "#472A02"
  error: "#9E2B24"
typography:
  display:
    fontFamily: "Iowan Old Style"
    fontSize: 32px
    fontWeight: 600
    lineHeight: 40px
    letterSpacing: -0.01em
  headline:
    fontFamily: "Iowan Old Style"
    fontSize: 25px
    fontWeight: 600
    lineHeight: 32px
  title:
    fontFamily: "Avenir Next"
    fontSize: 20px
    fontWeight: 600
    lineHeight: 28px
  body:
    fontFamily: "Avenir Next"
    fontSize: 16px
    fontWeight: 400
    lineHeight: 24px
  label:
    fontFamily: "Avenir Next"
    fontSize: 14px
    fontWeight: 600
    lineHeight: 20px
  caption:
    fontFamily: "SF Mono"
    fontSize: 12px
    fontWeight: 500
    lineHeight: 16px
    letterSpacing: 0.06em
  metric:
    fontFamily: "SF Mono"
    fontSize: 20px
    fontWeight: 500
    lineHeight: 28px
spacing:
  xs: 4px
  sm: 8px
  md: 12px
  lg: 16px
  xl: 24px
  xxl: 32px
  hero: 48px
rounded:
  sm: 4px
  md: 8px
  lg: 12px
  full: 9999px
components:
  panel:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.on-surface}"
    rounded: "{rounded.lg}"
    padding: "{spacing.xl}"
  turn-card:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.on-surface}"
    rounded: "{rounded.lg}"
    padding: "{spacing.xl}"
  answer-block:
    backgroundColor: "{colors.secondary-container}"
    textColor: "{colors.on-secondary-container}"
    rounded: "{rounded.md}"
    padding: "{spacing.lg}"
  badge-ask:
    backgroundColor: "{colors.primary-container}"
    textColor: "{colors.on-primary-container}"
    typography: "{typography.caption}"
    rounded: "{rounded.full}"
    padding: "{spacing.xs}"
  badge-answer:
    backgroundColor: "{colors.secondary-container}"
    textColor: "{colors.on-secondary-container}"
    typography: "{typography.caption}"
    rounded: "{rounded.full}"
    padding: "{spacing.xs}"
  badge-attention:
    backgroundColor: "{colors.tertiary-container}"
    textColor: "{colors.on-tertiary-container}"
    typography: "{typography.caption}"
    rounded: "{rounded.full}"
    padding: "{spacing.xs}"
---

## Overview

Voice Bridge Call Sheet is the monitor a producer watches while a call runs on the
Fish realtime voice bridge, and the stage a 30-second recording is filmed on. The
register is the instrument: an operator opens it during a call and needs to read
the live turn without hunting. The work pattern is monitor, with a secondary learn
job: someone who was not on the call should understand one turn from the page alone.
The composition answers monitor: a vertical call sheet where time runs top to bottom
in the main column, and a "now" rail carries the microphone, speaker, Jev gauge,
latencies and system state.

The emotional target is a warm studio call sheet, not a cold telemetry wall: ink on
warm paper, one vermilion signal colour for the caller and one deep teal for Braid's
answer. The page is display-only; the operator does not click it while filming.

## Colors

`background` is the warm paper the sheet sits on (the majority of the page).
`surface` is the brighter card stock for a turn and a rail panel;
`surface-container` is the inset tone for hairline borders, waveform tracks and
quiet zones. `on-surface` is ink for the reading text; `on-surface-muted` carries
metadata such as timestamps and field labels. Both pass WCAG AA on all three
surfaces.

`primary` is vermilion: the caller's speech, the live microphone, the ask threshold
and the "live" state. `primary-container` / `on-primary-container` are the tinted
badge pair for live and ask moments. `secondary` is deep teal: Braid's answers,
committed turns, playback and the ask-to-answer path; `secondary-container` /
`on-secondary-container` are the answer block and the committed badge.
`tertiary` is ochre: attention, defer and cleared turns, with
`tertiary-container` / `on-tertiary-container` for those badges. `error` is a deeper
red used only for text, borders and the error dot on `surface`, never as a large
fill.

The palette holds fifteen named values because each one maps to a role the live
call actually changes: two surfaces, ink and muted ink, two signal hues with their
containers, one attention hue with its container, and an error ink. A sixth hue is
not admitted.

## Typography

Three families, each with a role the others cannot do. `Iowan Old Style` (with
Palatino and Georgia fallbacks) sets the title and the spoken transcript: the
conversation is the subject and reads like a printed call script. `Avenir Next`
sets interface labels and field values: the operator reads it without ceremony.
`SF Mono` sets clock times, event codes and numbers: telemetry looks like telemetry
and columns of figures align.

The scale is a 1.25-ish ladder: `display` 32/40 for the page title, `headline`
25/32 for the current turn's spoken line, `title` 20/28 for panel headings, `body`
16/24 for field values and secondary transcripts, `label` 14/20 for controls and
badges, `caption` 12/16 for tracked uppercase labels and timestamps, `metric`
20/28 for figures read at a glance. Headings sit at least one step above body and
never below 1.25× except the deliberate label/body proximity of a field row.

## Layout & Spacing

The spacing scale is 4, 8, 12, 16, 24, 32, 48 px. It covers every padding, gap and
margin on the page. The wide layout is a two-column sheet inside a 1720px cap:
the call column takes the larger share, the "now" rail a fixed 400px column, with a
32px gutter. The header spans both columns. The call column is a vertical timeline
with a mono time gutter and a hairline rail; turns enter at the bottom and the
page follows the newest turn. At 768px and below the rail drops under the call
column and its panels become a two-column stack, then one column at 390px. Nothing
scrolls horizontally; long spoken text wraps inside its block. Every interactive
target would be at least 44px, and this page has no controls to press.

## Elevation & Depth

Depth is paper, not glass: the page background is the lowest plane, cards and rail
panels are `surface` with a 1px `surface-container` hairline, and inset tracks are
`surface-container`. There is no drop shadow and no blur. The only "rises" are a
badge sitting inside a card and the answer block tinted with `secondary-container`;
both are flat colour steps. Live state is expressed by colour, a filled dot and
motion, never by raising an element.

## Shapes

Radii are 4px for meter bars and small insets, 8px for the answer block and inner
blocks, 12px for cards and panels, and 9999px for pills and chips. Corners stay
quiet: the page's identity lives in the serif transcript, mono telemetry and the
paper palette, not in geometry.

## Components

Panels are used for the five rail blocks and the turn cards (`panel`, `turn-card`).
Every panel has four states: **idle** (surface, muted headline, no dot), **live**
(primary dot and hairline, current data), **attention** (tertiary dot and badge,
e.g. defer or cleared) and **error** (error-coloured hairline and label). The
state is always carried by text as well as colour.

Badges (`badge-ask`, `badge-answer`, `badge-attention`) are 9999px pills with mono
uppercase captions. A badge names its state in words (`LIVE`, `ASK`, `SKIP`,
`DEFER`, `CLEARED`, `COMMITTED`, `DEMO`) so colour is never the only signal. <!-- doc-ref-exempt: UI badge captions, not source identifiers -->

The Jev gauge is a horizontal 0..1 scale drawn from `surface-container` with the
ask zone tinted `primary-container`, the defer zone tinted `tertiary-container`,
ticks at 0.3 and 0.7, and a needle in `primary` or `tertiary` according to the
action. The answer block uses `answer-block`: tinted `secondary-container` with
`on-secondary-container` text and a small `BRAID` caption, no accent stripe.

## Do's and Don'ts

Do let the serif conversation text lead each turn and keep telemetry in mono at
the edges. Do keep live motion small and eased: 320ms ease-out for a turn arriving
and 120ms linear for the meter, and replace both with an instant state change under
`prefers-reduced-motion`. Do write the state in words beside every colour change.

The brand refuses the dark dashboard default: no near-black canvas, no blue-violet
gradient, no glass blur, no glowing neon rings. It also refuses the other tells that
would make it generic: no three equal feature tiles, no coloured left rail on every
card, no icon topper above every heading, no stat monument, no bounce easing, and
no center stack of everything. The page's single accent rule is a horizontal
hairline timeline rail, not a stripe on card edges.

## Local voice pipeline engine

The local voice child (`local-voice-client.mjs`) feeds one session loop with
ASR and TTS seams. The microphone path is Parakeet TDT v3 int8
(`nemo_transducer`, `sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8`) behind a
Silero VAD gate; Whisper is available only with `LOCAL_VOICE_ASR_ENGINE=whisper`
or an explicit `LOCAL_VOICE_ASR_MODEL` directory. Parakeet files are
`encoder.int8.onnx` (with `encoder.int8.weights` beside it), `decoder.int8.onnx`,
`joiner.int8.onnx` and `tokens.txt`; `ort.config` switches the provider string
to `cpu:<model dir>/ort.config`. Missing Parakeet files fail `asr_init_failed`
instead of falling back to Whisper. Every ASR turn goes through Silero first:
zero segments return an empty transcript without touching the recognizer.

The reply path is one serial utterance queue with three engines sharing
`speak`, `flush`, `isActive` and `shutdown`:

| Provider              | Engine                                                   | Output                                             |
| --------------------- | -------------------------------------------------------- | -------------------------------------------------- |
| `fish-http` (default) | `createFishHttpTts`, `POST /v1/tts` with `model: s3-pro` | raw s16le PCM at 24 kHz, streamed chunk by chunk   |
| `local`               | `createSupertonicTts`, `sherpa.OfflineTts`               | sentence by sentence, 44.1 kHz resampled to 24 kHz |
| `piper`               | `createPiperTts`, resident `piper --output-raw`          | legacy fallback voice                              |

Fallback order is Fish HTTP, then Supertonic 3, then Piper. `flush()` aborts
the active request or generation, clears the player ring buffer, resolves the
pending `speak()` promise as `flushed`, bumps an epoch token so late chunks
never reach the player, and keeps the `echoTailMs` gate on natural completion.
A multi-sentence utterance stays synthesizing until its last sentence is done,
then waits `idleMs` since the last player write before settling as `idle`.
`firstByteTimeoutMs` bounds only the time from utterance start to the first
PCM byte, never the gap between sentences.

### Fish HTTP cost and failure contract

The spend ledger lives at `<local dir>/voice-tts-spend.json` (override
`LOCAL_VOICE_TTS_LEDGER_PATH`) and holds
`{ day, bytes, requests, updatedAt }` for the current UTC day. It is reread
before each request and written with temp file plus rename once 2xx headers
arrive; the full `Buffer.byteLength(text, "utf8")` count is charged even if a
barge-in cuts the stream. `estimatedUsd = bytes * pricePerMBytes / 1_000_000`
with default price `$15` per 1M UTF-8 bytes and daily budget `$0.25`. A corrupt
ledger is renamed to `voice-tts-spend.json.corrupt-<timestamp>` and treated as
zero bytes. Budget `0` disables Fish HTTP entirely.

| Condition                                                   | Fish state                          | Reply path                              |
| ----------------------------------------------------------- | ----------------------------------- | --------------------------------------- |
| Missing API key, budget exceeded, zero budget               | no request                          | local fallback                          |
| `402`, `401`, `403`, `400` (and other non-429 4xx)          | disabled for that UTC day           | local fallback                          |
| `429`, 5xx, network error, timeout                          | cooldown `fishTtsCooldownMs` (15 s) | local fallback                          |
| Failure before any PCM byte reached the player              | cooldown or day disable             | full sentence through local fallback    |
| Stream error after at least one PCM byte reached the player | cooldown                            | `stream_cut` stats, no second full read |
| Supertonic model missing or `generate` throws before audio  | unchanged                           | Piper fallback for that utterance       |

Credentials are read from `apiKey` or `FISH_API_KEY` / `FISH_AUDIO_API_KEY` and
never logged. Errors log status or reason only, never a response body.

### `voice.mode: "speech-http"` transport

`defaultVoiceClientPath` resolves `voice/speech-http-voice.mjs` when
`voice.mode` is `speech-http`. The child owns the microphone and speaker; the
parent (`controller/voice.mjs`) owns the speech turn client and the brain. IPC
is one JSON line per message on stdin/stdout:

| Direction       | Message             | Payload                                                                                                                                       |
| --------------- | ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| child to parent | `ask_audio`         | `id`, 16 kHz mono PCM16 `wavBase64` (input capped at `speechHttp.maxInputAudioSec`, default 15 s), `sampleRate: 16000`, `durationMs`, `barge` |
| child to parent | `shadow_transcript` | `id`, local Parakeet `text` for the same turn                                                                                                 |
| child to parent | `barge_in`          | `at` when speech onset cuts reply playback                                                                                                    |
| parent to child | `play_pcm`          | `id`, 24 kHz PCM16 `pcmBase64` streamed from `speech-turn-client`                                                                             |
| parent to child | `play_end`          | `id`, transcript after the last chunk                                                                                                         |
| parent to child | `stop_playback`     | flush player, local TTS, chime and queued local utterances                                                                                    |
| parent to child | `answer` / `say`    | short control and system replies spoken through local `createLocalVoiceTts`                                                                   |
| parent to child | `cue`               | start chime kind                                                                                                                              |

A parent `speech` turn plays directly through `play_pcm`/`play_end` and is
never re-spoken as `answer`. `desktop_task` stops playback and starts a
controller session with the task text; `control` handles `stop`,
`confirm_yes` and `confirm_no` (a yes/no with no unexpired pending file only
replies `There is no pending confirmation.`). A `fallback` result waits up to
800 ms for a matching `shadow_transcript` and routes that text through the
text pipeline; without one it replies "I did not catch that. Please repeat."
All `shadow_transcript` and `lastAsk` updates are gated on the liveness of the
latest turn id so a late transcript cannot overwrite a newer ask.

Spend is tracked only by the local integer micro-USD ledger at
`<stateDir>/voice-speech-spend.json`: daily budget default `$0.50`, per-minute
turn cap 20, input audio cap 15 s, history audio cap 120 s, idle timeout 20 s,
max request 60 s. No provider-side `spend_limit_usd` is set. The Fish live
Duplex WebSocket (`live-3`) is not shipped: a live probe showed it cannot
speak Russian (`language: "ru"` closes 4400; Russian text under `en` returns
`empty_text`).

### `voice.brain` configuration

`cfg.voice.brain` configures the OpenAI-compatible conversational brain and
router used by the text lane: `baseUrl`, `model` (default `qwen-3-8-flash`),
`fallbackModels`, `keyEnvs` (default `AGENT_ZERO_API_KEY_P0`), `maxTokens`
(default 300), `timeoutMs` (default 8000) and `reasoningEffort` (default
`"none"`). `reasoning_effort` is injected only when the request body does not
already carry it. The flash model was chosen by measurement: about 2.17 s
median decision latency against 5.39 s for the prior VLM chat model. Injected
`chatAnswer`, `chatBrain` or `chatDecider` options take precedence over
`voice.brain` and make no network call.
