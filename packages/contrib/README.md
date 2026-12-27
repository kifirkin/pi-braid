# pi-braid-contrib

15 focused extensions for [pi](https://pi.dev): a real browser, repo analysis, guarded tool calls,
and the operational detail a long session needs, each loadable on its own.

## Install

```bash
pi install npm:pi-braid-contrib
```

## What you get

15 extensions, each loadable individually. One line per extension:

| Extension         | What it adds                                                                                                                                                                                                                          |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `browser`         | Native CDP browser automation: navigate, DOM snapshot, JS eval, screenshot, plus 7 advanced tools (cookies, readable content, tabs) opt-in via `braid.contrib.browserAdvanced`                                                        |
| `codebase`        | Repo explorer: directory tree with stats, import and export graph (dead ends, orphans, hubs, cycles), per-file impact analysis                                                                                                        |
| `design`          | Render a page at declared widths and measure it: contrast, colour coverage, type and space values, tap targets, overflow, and DESIGN.md token verdicts                                                                                |
| `diff`            | Structured file and git-revision diffing: hunks with line numbers, change types, stats                                                                                                                                                |
| `git`             | One git subcommand from an argv array, read-only by default: a refusal list for the destructive shapes, `write: true` gated on a clean tree (`add` and `commit` excepted, since they clean it), capped output reported when truncated |
| `healthcheck`     | Self-diagnostic: tools, extensions, shell, system resources, with recommendations                                                                                                                                                     |
| `network-monitor` | Probes a local tunnel client and reconnects it without root; an autonomous watcher toggles only after repeated failed probes                                                                                                          |
| `observatory`     | Session inspector: pi session status, registered tools, recorded lifecycle events                                                                                                                                                     |
| `path-security`   | Tiered classification of tool calls; warns by default, optional hard block of dangerous bash and write calls                                                                                                                          |
| `rate-limiter`    | Per-provider RPM and TPM limits with defaults and a fallback chain                                                                                                                                                                    |
| `repl`            | Persistent JavaScript with chunk, search, map and reduce over large data                                                                                                                                                              |
| `sleep`           | Pause N seconds, then resume on its own                                                                                                                                                                                               |
| `system-monitor`  | CPU, memory, disk and top processes                                                                                                                                                                                                   |
| `tool-config`     | Per-tool enable and disable lists behind `/tools`                                                                                                                                                                                     |
| `voice`           | Fish Realtime full-duplex voice interface: `/voice` starts and stops the child client that pipes the microphone to Fish Realtime and speaks the seat's answers                                                                        |

`/voice` starts and stops the bridge. It needs macOS and a Fish API key via `FISH_API_KEY` or `$HOME/.zshenv`; microphone capture defaults on macOS to the native CoreAudio helper `mic-capture.swift` (compiled once by `swiftc` into `<voice dir>/cache` via `ensureMicCaptureBinary` in `mic-capture.mjs`, emitting 24 kHz mono PCM directly from AVAudioEngine) and falls back to or can be forced to `ffmpeg` `avfoundation` with `FISH_VOICE_MIC_BACKEND=ffmpeg`. `FISH_VOICE_ECHO_GATE=0` disables microphone gating while the assistant speaks. Headphones are advised to avoid echo. While a session runs, a live panel above the editor shows the speaker gate, mic level, turn phase, Jev decision, latest exchange and connection state; `/voice panel` turns the panel off and on. Besides `answer` and `notice`, the parent IPC accepts `{type:"say", id?, text}` for proactive speech without a caller ask: it rides the followup queue (`FISH_VOICE_SAY_QUEUE`, default 8), waits out caller speech and active responses, logs a `say` event and writes the spoken line to the transcript once. The controller's voice driver spawns this client as a child and answers its asks over the same IPC.

Only one voice client runs per voice directory. On start it reads `fish-realtime-voice.pid` and sends SIGTERM only when the recorded pid is alive and its command line names `fish-realtime-voice.mjs`; a dead, reused or unrelated pid is left alone and logged as `stale_instance_skipped` with the reason. A `function_call_output` produced while the Fish socket is down is queued (bounded to 20 entries) and flushed once the session is ready again, so a dropped socket does not drop the model's tool results.

Microphone liveness is measured, never assumed: the client emits `{type:"listening", listening, connection, reason, ...}` IPC on transitions and every 5 s, with `listening` true only while PCM chunks actually arrive. A capture process producing zero bytes for `FISH_VOICE_MIC_STALL_MS` (default 5000) is restarted up to `FISH_VOICE_MIC_MAX_RESTARTS` times (default 3); a still-stalled mic emits `fatal` and exits with code 4 instead of sitting deaf. Speaker embeddings run on `speakerPcm` (the speech span from `turn-gate.mjs`, excluding pre-roll and trailing silence padding while `pcm` keeps the full turn for server commit); `FISH_VOICE_SPK_MIN_DURATION_SEC` defaults to 1.5 in the bridge client and 0.8 in the controller voice driver, matching the enrollment clip floor. Fish Realtime WebSocket sessions bill by session duration from session creation until close, including silence (see Fish pricing docs), so `FISH_VOICE_IDLE_DISCONNECT_MS` (default 0, off in the bridge client) closes the WebSocket after that many ms without billable activity (committed turns, responses or parent `say`/`answer`/`notice`) while keeping local mic listening active. Local speech onset (with pre-roll replay once the new session is ready) or a parent `say`/`answer`/`notice` reconnects the session. Failed WebSocket upgrades report status and `x-fish-error-code` in logs: 402 `insufficient_balance` is reported as credit exhaustion and 402 `api_key_spend_limit_exceeded` (and close code 4002) as the key's spend limit, never as a bad key; handshake refusals exit with non-zero code 3 (spend-limit close 4002 exits 0 as a policy stop).

## Library module

`controller/` is a library and CLI module with no `pi.extensions` entry: a JEV desktop
controller with agent-zero and venice provider routing, image assets, config, replay
harness, perception state builder and OCR helper. See
[`controller/README.md`](controller/README.md) for its API, CLI, config and tests.

## Configuration

The package declares all 15 entry files in `pi.extensions`, so pi discovers them once the package is
registered. Settings are read at extension load: restart the agent after changing one.

| Setting                                                          | Default                          | Effect                                                                                                                  |
| ---------------------------------------------------------------- | -------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `braid.contrib.browserAdvanced: true`                            | `false`                          | Enables the 7 advanced browser tools; the 4 core ones always load                                                       |
| `braid.contrib.pathSecurity: { block: true }`                    | `false` (soft-warn)              | Hard-blocks dangerous bash and write calls instead of warning                                                           |
| `braid.contrib.observatory: { record: true }`                    | `false`                          | Writes lifecycle events to `observatory/sessions/*.jsonl` under braid's state directory                                 |
| `braid.contrib.rateLimiter: { rpm, tpm, providers }`             | built-in defaults                | Per-provider ceilings and max wait; the hyphenated `rate-limiter` key is a deprecated alias                             |
| `braid.contrib.networkMonitor: { client, outageThreshold, ... }` | client `v2raytun`, threshold `3` | Tunnel watch and reconnect; the watcher toggles only after `outageThreshold` consecutive failed probes                  |
| `braid.contrib.networkMonitor.autoReconnect`                     | `true`                           | `false` refuses `tunnel_reconnect` unless `force: true`, and stops watcher reconnects                                   |
| `braid.contrib.networkMonitor.client`                            | `v2raytun`                       | Which tunnel client to probe and toggle (`v2raytun`, `happ`, `incy`); re-read on each probe, tool call and watcher tick |
| `braid.contrib.<name>: false`                                    | every extension enabled          | Disables one extension; a literal `false`, read at load                                                                 |

## Limits

- No sandbox. Each extension runs with your session's access; `path-security` narrows the blast
  radius of tool calls and warns by default.
- `system-monitor` reads CPU, memory and disk from the OS and shells out to `ps` for per-process
  detail.
- `network-monitor` targets three macOS tunnel clients, picked by the `client` setting: `v2raytun`,
  `happ`, `incy`.
- No skills. The skill catalog ships with `pi-braid`; the on-demand set is the `pi-braid-skills`
  package.

## Release 0.13.1 notes

Fixes for game window focus and test isolation found by real controller E2E:

- `input.swift` focus_window and scoped focusIfNeeded activation now pass
  activateIgnoringOtherApps (plus activateAllWindows on retry) and poll the
  workspace frontmost pid until the target pid is actually frontmost.
  Previously activate with empty options was ignored by macOS cooperative
  activation when another app such as a terminal held focus, and focus_window
  returned ok on AX window attribute success even when the app was not active,
  so later games in a batch refused every key with target_not_frontmost.
- `focus_window` fails with activate_failed when the target does not become
  frontmost within the bounded wait and refuses with screen_locked if the
  session locks during the wait; `run --game` also accepts `--dir` as an alias
  for `--games-dir`.
- Controller game tests build isolated temporary game libraries and pass
  explicit gamesDir / config.games.dir so they no longer depend on a real
  games folder under the user home directory on CI runners.

## Release 0.13.0 notes

Controller real-time DOSBox game play end to end:

- New games module (discoverGames, matchGame, buildDosboxConfig, launchGame,
  stopGame in games.mjs) discovers games under a configurable games.dir folder
  (curated exe and aliases, game.json override, heuristic fallback), copies the
  game directory into an isolated temporary run copy so originals stay
  untouched, writes a DOSBox-X configuration with quit warning disabled so exit
  never raises a confirmation modal, and stops the launched process cleanly on
  session exit.
- New CLI surface: `cli.mjs games` lists discovered games and
  `cli.mjs run --live --game <name>` runs the full launch, perceive, Jev decide,
  scoped input, verify and close loop in autopilot without external scripts.
  Voice sessions classified as game kind use the same game launch, autopilot
  loop and scoped close.
- Window-scoped capture (`capture --pid` or `--app`) captures only the target
  window via ScreenCaptureKit and returns its global window bounds; `perceiveLive`
  maps OCR elements into global points and records window coordinate scope, and
  click_point on window-scoped states resolves to global screen points. Game
  captures default to max edge 640 so the window image fits the decision gateway's
  proven 640x400 token budget.
- Key input now supports bounded holdMs durations with guaranteed release of all
  held modifiers and keys, and a duration choice question in game autopilot mode
  plus a minimum hold floor for directional arrow keys so characters walk instead
  of turning in place.
- Input helper safety: every acting event kind refuses with screen_locked when
  the macOS console session is locked or inactive; scoped key, click and type
  intents verify (or briefly focus and re-verify) the target pid is frontmost
  right before events post; game autopilot blocks cmd chords and never parks on
  owner confirmation prompts.

## Release 0.12.1 notes

Fixes for live controller input helpers:

- Fixed a crash (SIGSEGV masked as input_failed_1) in the compiled input
  helper on every click_element carrying an axTarget for a live application.
  Prevalidation called isForbiddenApp from top-level code above the
  forbiddenAppNames global initializer, reading uninitialised Set storage.
  The deny list is now a computed property with no stored backing storage, so it
  is safe from any call order.
- focus_window no longer fails with raise_failed on windows that reject
  AXRaise (such as Calculator returning kAXErrorFailure) while accepting
  focus attributes. It now applies AXFocusedWindow and AXMain fallback
  attributes after AXRaise, verifies focus, and reports the actual method in
  its JSON output (method: "ax_raise" or method: "ax_focus_attributes",
  plus raiseOk). Permission-denied (.apiDisabled) still refuses with
  accessibility_not_granted.
- Live sender failures now surface helper crash signals as
  input*signal*<SIG> (for example input_signal_SIGSEGV) and include
  non-JSON helper stderr detail in the returned error field instead of
  hiding a signal exit behind a generic input_failed_1.

## Release 0.12.0 notes

Controller Desk and chat routing update:

- Desk (`controller/desk/`) is rebuilt around one conversation thread and one
  composer with four explicit mode buttons (`Auto`, `Chat`, `Task`, `Steer`),
  one-click Pause/Resume/Stop buttons on a compact run card in the bottom dock,
  and a pinned approval card above the composer with 44px Allow and Deny
  buttons and a live expiry countdown. Replayed `run.started` events no longer
  reset live step or last-action facts, and the page polls snapshots while a
  run is active and the tab is visible. Queue items render their position once,
  activity rows show plain sentences without chat echoes, failed chat sends
  restore the unsent draft, and unauthenticated sessions show only the sign-in
  panel. Styling follows the bundled token contract `controller/desk/DESIGN.md`
  in light and dark colour schemes.
- Text routing (`controller/conversation.mjs`): `classifyTextInput` keeps how-to
  and capability questions and bare app mentions in the chat lane instead of
  starting desktop goals, while clause-opening imperatives still start desktop
  goals. `needsScreenContext` detects read-only screen questions and routes
  them to chat with a `screenContext` observation from a timeout-bounded
  `perceiveScreen` source. `createConversation` accepts `perceiveScreen`,
  `perceiveScreenTimeoutMs`, `config` and `configPath` options; when
  `live.enabled` is not `true` the default screen source returns
  `live_disabled` without importing desktop adapters.
- Chat brain (`controller/chat-brain.mjs`): `describeGoalStatus` now accepts
  both the voice flat shape and the conversation `{ activeRun, queue }` shape
  (previously text chat reported `running=false` during an active run), and
  pending confirmation state reaches the prompt. `describeScreenContext`
  renders bounded, control-character-stripped screen summaries inside
  delimited untrusted-data markers with a read-only instruction appended only
  when screen context is present.

## License

[MIT](LICENSE)
