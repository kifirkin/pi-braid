# pi-braid-contrib

15 focused extensions for [pi](https://pi.dev): a real browser, repo analysis, guarded tool calls,
and the operational detail a long session needs, each loadable on its own.

## Install

```bash
pi install npm:pi-braid-contrib
```

## What you get

15 extensions, each loadable individually. One line per extension:

| Extension         | What it adds                                                                                                                                                                                                                                                          |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `browser`         | Native CDP browser automation: navigate, DOM snapshot, JS eval, screenshot, plus 7 advanced tools (cookies, readable content, tabs) opt-in via `braid.contrib.browserAdvanced`                                                                                        |
| `codebase`        | Repo explorer: directory tree with stats, import and export graph (dead ends, orphans, hubs, cycles), per-file impact analysis                                                                                                                                        |
| `design`          | Render a page at declared widths and measure it: contrast, colour coverage, type/space/colour/font-family values, tap targets, overflow and clipped text, tiny text, heading/control/media checks, best-effort motion/focus/font probes, and DESIGN.md token verdicts |
| `diff`            | Structured file and git-revision diffing: hunks with line numbers, change types, stats                                                                                                                                                                                |
| `git`             | One git subcommand from an argv array, read-only by default: a refusal list for the destructive shapes, `write: true` gated on a clean tree (`add` and `commit` excepted, since they clean it), capped output reported when truncated                                 |
| `healthcheck`     | Self-diagnostic: tools, extensions, shell, system resources, with recommendations                                                                                                                                                                                     |
| `network-monitor` | Probes a local tunnel client and reconnects it without root; an autonomous watcher toggles only after repeated failed probes                                                                                                                                          |
| `observatory`     | Session inspector: pi session status, registered tools, recorded lifecycle events                                                                                                                                                                                     |
| `path-security`   | Tiered classification of tool calls; warns by default, optional hard block of dangerous bash and write calls                                                                                                                                                          |
| `rate-limiter`    | Per-provider RPM and TPM limits with defaults and a fallback chain                                                                                                                                                                                                    |
| `repl`            | Persistent JavaScript with chunk, search, map and reduce over large data                                                                                                                                                                                              |
| `sleep`           | Pause N seconds, then resume on its own                                                                                                                                                                                                                               |
| `system-monitor`  | CPU, memory, disk and top processes                                                                                                                                                                                                                                   |
| `tool-config`     | Per-tool enable and disable lists behind `/tools`                                                                                                                                                                                                                     |
| `voice`           | Fish Realtime full-duplex voice interface: `/voice` starts and stops the child client that pipes the microphone to Fish Realtime and speaks the seat's answers                                                                                                        |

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

## Release 0.15.3 notes

Focus reliability on real macOS windows:

- `focus_window` and target-frontmost retries for actions now apply the AX
  frontmost attribute when `NSRunningApplication.activate` is ignored by macOS
  cooperative activation from a background helper. Previously `focus_window`
  failed with a target-not-frontmost error on SDL/unbundled apps such as DOSBox-X
  while
  Finder stayed frontmost; verified live that AX activation brings the target
  app frontmost immediately. The window-focus attribute fallback, `allWindows`
  behavior and screen-locked refusal are unchanged.

## Release 0.15.2 notes

Supersedes the unpublished `0.15.1` staging commit (whose CI failed on one
platform-dependent `focus_window` test expectation). Carries all `0.15.1` notes
below plus three fixes from live desktop E2E and CI:

- Cursor takeover pause/resume: when the pointer moves more than
  `live.userTakeoverPx` while the agent is idle, `loop.run()` now stays pending
  through the takeover pause instead of returning early, records the `pause`
  entry in the audit log (added to the audit entry type allowlist) instead of
  failing with an unknown entry type, and surfaces `paused`, `pauseReason` and
  `userTakeover` through session status onto daemon `activeRun`. Resuming (via
  `mode: "resume"` or capsule Resume) wakes the loop and continues steps.
- Function keys: `input.swift` `key` chords now include `f1` through `f12` (for
  example `ctrl+f9` and `f5`), which previously failed `unknown_key_chord` in DOS
  games, terminals and IDEs.
- Cross-platform `focus_window` `app` fallback: when `resolveAppName` cannot
  resolve a window title (for example off macOS), the fallback is the target
  window title rather than frontmost `state.app`, which may belong to a different
  app and sent `focusWindow` searching the wrong app's windows.
- Over-cap AX compaction priority: when `buildState` truncates at
  `caps.maxElements`, focused, interactive and labeled text elements are kept
  ahead of empty wrappers and sidebar prefixes, then restored to original tree
  order. On Mail's default caps (`maxElements 120`) this surfaces real message
  senders and subjects that prefix slicing dropped entirely.
- Native capsule label width: the pill's title label frame now allows 12 pt for
  the AppKit text cell's internal horizontal inset, fixing tail truncation of
  full labels (`type_text` and `You have control` now render complete).

## Release 0.15.1 notes

Desktop controller text entry, post-action settling and launch recovery fixes
verified end to end on live macOS:

- Per-character keyboard typing: `input.swift` `type_text` now posts one
  `keyDown`/`keyUp` pair per character (with `keyboardSetUnicodeString` on both
  events, modifier flags cleared and surrogate pairs kept inside one grapheme
  slice) instead of packing up to 20 UTF-16 units into a single event. Apps that
  read physical `keyDown` characters (Calculator, terminals, games) previously
  received only the first character of a multi-character string.
- Post-burst HID drain: `type_text` waits 400 ms after the last posted event
  before returning `ok`, so an immediate `afterKey` chord lands after the target
  app has consumed and drawn the typed burst instead of inside an unconsumed
  burst whose intermediate frame gets coalesced.
- Action and goal calibration: `type_text` and `click_element` criteria steer
  multi-character numbers, expressions and strings to keyboard entry while
  keeping single-button clicks on `click_element`; `goal_reached` accepts numeric
  formatting variants (`437 000` or `437,000` for `437000`); bidi marks and
  non-breaking spaces are normalized in gateway element labels and values.
- Loop step settle: `loop.stepIntervalMs` defaults to `150` ms (configurable,
  `0` disables) and is passed from config into live and daemon session loops so
  posted actions settle and redraw before the next capture.
- Launch and target recovery: CLI host-tool discovery matches unique name
  suffixes (for example `dosbox` to `dosbox-x`) and surfaces installed CLI paths
  to `run_shell` planning; `resolveMacAppName` accepts common Russian app names;
  unresolved `open_app` names and unresolved `click_element` targets on rich AX
  screens re-perceive once with a recovery hint instead of failing or blind
  clicking, window-scoped `click_point` honors `windowBounds`, `focus_window`
  forwards `app`, and the loop stops A-B-A-B oscillation over an unchanged screen
  with `no_progress`.

## Release 0.15.0 notes

Desktop controller voice pipeline, native macOS floating capsule and supervised
live safety controls:

- Voice modes (`voice.mode`): `pipeline` is now the default and runs
  `voice/local-voice-client.mjs` with Parakeet TDT v3 speech recognition (never
  Whisper fallback), Fish HTTP `s3-pro` TTS with the Bridget reference voice
  streamed per reply, a daily budget ledger (`voice.tts.dailyBudgetUsd`, default
  `$0.25`) and local Supertonic 3 fallback (Piper behind it). Fish HTTP TTS spends
  per utterance with zero idle WebSocket billing. `local` forces local TTS, and
  `realtime` selects the Fish Realtime WebSocket child only when explicitly
  configured.
- Realtime spending gate: starting a Fish Realtime WebSocket client requires a
  positive `spend_limit_usd` on the API key with remaining budget (checked via
  Fish `/apikey/self` before spawning the client, fail-closed when the check
  fails), plus a wall-clock session cap (`voice.realtime.maxSessionMinutes`,
  default 20 minutes), idle disconnect and daily spend cap. Uncapped realtime
  start is refused with a clear reason before any socket opens.
- Live loop resilience and input batching: `type_text` supports `afterKey`
  (enter, tab or escape in one step, verified after typing); steering withdraws
  any pending confirmation so a late Allow cannot execute; confirmed labels that
  match confirmable words execute after Allow while dangerous targets stay hard
  refusals; repeated identical no-op actions over unchanged screen state stop
  with a `needs_owner` question instead of spinning. JEV structured element
  state and image-asset preparation are wired for live runs.
- Desktop truth and visibility: cursor takeover pauses the loop and surfaces
  `userTakeover` and `pauseReason`; passive double-Esc stops runs through a
  non-blocking Swift monitor and surfaces a warning when Accessibility trust is
  missing (`accessibility_not_trusted`) instead of failing silently.
- Voice intent routing and natural speech: an LLM intent router separates chat
  from desktop goals and conversational replies from tool goals; local client
  replies speak once in natural phrasing rather than raw tool envelopes.
- Desk and native capsule UI: Desk shows truthful voice states (`idle_sleep`,
  local, cloud, mic stall, credit floor) with Skydive-inspired tokens, no mobile
  dock overlap, and the confirmation card reachable in the first mobile
  viewport. An optional nonactivating `NSPanel` floating capsule
  (`capsule.enabled`, default `false`) renders run, voice, confirmation and
  takeover states above windows and routes its Allow/Deny, Stop, Resume, voice
  and Open Desk commands through the exact daemon handlers Desk uses.

## Release 0.14.2 notes

Live desktop consolidation fixes verified end-to-end on a running desktop:

- `open_app` name fallback for goals without an `open` verb: `deriveAppName`
  and `createJevController` resolve explicit app mentions (`with calculator
app`, `in Mail`, app words such as `email` mapped to Mail) against installed
  macOS `.app` candidates via `resolveMacAppName` instead of failing
  `open_app_name_missing`.
- Confirmed labels actually execute after Allow. Labels matching
  `forbiddenLabelWords` (such as a button labeled Delete or Send) previously
  asked for confirmation in the controller, recorded Allow, and were then
  refused by both the executor and the live sender, exhausting refusal budget.
  They are now confirmable across all three layers: unconfirmed `act` refuses,
  and a confirmed `confirm` executes once. Dangerous targets and forbidden
  text/name patterns remain hard refusals even after confirmation.
- Anti-loop context and guard for stateless decisions. The loop passes its last
  ten action attempts into the next decision (`recent_actions` in screen state)
  with a contextual instruction not to repeat unchanged no-ops, strips bidi
  control marks from screen state labels and values, and stops `needs_owner`
  with reason `no_progress` and a question on the third identical physical
  action over unchanged screen state instead of spinning to `maxSteps`.
  Screen re-perception counting now hashes screen fields only. `focus_window`
  no longer carries an element target id.
- Structured element state for live sessions: `createJevController` gains
  `includeImage` (default `true`), and live desktop sessions pass
  `includeImage: false` so decisions use the structured accessibility element
  state rather than full-screen screenshots over background windows. The
  `run_shell` criterion description no longer gets appended to the main action
  instructions.
- `scanVoiceOwnerPids` voice-owner lock now matches actual node processes
  running a voice client script rather than any command line mentioning the
  script name, so shell wrappers, `pgrep` or `grep` commands no longer cause
  false `voice_owner_busy` refusals.

## Release 0.14.1 notes

Hotfix for live JEV gateway acceptance of controller decisions:

- Keep `runShellEnabled` requests on gateway-verified question types. Enabling
  the shell tool now adds `run_shell` to the `action` choice criteria only and
  never sends free-text questions, which the JEV gateway rejects with HTTP 400
  (accepted question types are `noul`, `choice` and `score`), which previously
  caused every run to fail its first step with `transport_error`.
- Resolve shell commands deterministically from an explicit literal: new
  `extractShellCommand` export extracts the text after a `command ...:` label
  and quoted or backticked commands after run, execute or shell. The controller
  checks a transport `text` answer, then `input.command` (or
  `input.shellCommand`), then owner guidance and goal text, and otherwise asks
  what to run with `command_missing` instead of inventing a command.
- Record a bounded `transportError` field (message plus provider status and
  error summary) on run audit decision entries when a decision call fails with
  `transport_error`, so failed runs show the provider HTTP status directly in
  the audit log.

## Release 0.14.0 notes

Controller consolidation into one general desktop controller:

- Game special-casing removed from the controller and CLI. `games.mjs`, the
  game-only thresholds and prompt builders, game CLI flags and commands and
  game-specific voice and test paths are deleted. Every desktop goal uses the
  general `createJevController`, loop, executor and capture pipeline, keeping
  window-scoped capture, key hold durations and screen-lock input refusal.
- Calibrated decision thresholds in `DEFAULT_THRESHOLDS` (minimum action
  probability 0.25, escalation safety 0.55, confirmation floor 0.35,
  re-perception limit 5) and loop limits (`maxSteps` 40, consecutive refusals
  4). Uncertain steps with a concrete proposal now raise confirmations
  instead of ending runs silently; runs with no proposal that need a human
  finish with status `needs_owner` and a `question`.
- One shared confirmation mailbox. Deny records a refusal and lets the loop
  continue within the refusal budget rather than killing the run. Voice, text
  chat and both Desk surfaces read and answer the same pending confirmation
  file, and pending records carry the confirmation question.
- General tools in `tools.mjs`: `resolveMacAppName` resolves app names to
  installed macOS applications, and `createRunShellTool` runs bounded shell
  commands behind an always-on confirmation gate (`run_shell`) that refuses
  to execute without a confirmation channel or without explicit Allow, and
  feeds bounded results into the next perception state.
- Grounded chat and routing. `createChatDecider` produces structured actions
  executed through the run supervisor, desktop imperatives route to real goal
  runs, and chat status answers include the last settled run (`lastRun`)
  with its status, reason, steps and question.
- Daemon-owned voice and Desk Voice card. The daemon starts and stops voice
  lazily via HTTP endpoints, refuses to open a second microphone when another
  voice client owns it, and routes spoken goals through the shared run
  supervisor. Desk adds the Voice card, mode helper text and Last run summary.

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
