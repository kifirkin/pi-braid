# controller

A JEV-based desktop controller library and CLI for pi-braid-contrib: it compacts a
screen state, asks a typed decision model for the next action, gates the answer
through thresholds and a safety floor, and replays traces deterministically through
a harness. Plain Node ESM, stdlib only, no `index.ts` extension surface and no
`pi.extensions` entry: this module is imported or run through its CLI, not loaded as
a pi extension.

## Layout

| path                                                                             | role                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `controller.mjs`                                                                 | `createJevController`, `createLiveTransport`, state/questions builders, thresholds, safety floor                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `decision-client.mjs`                                                            | decision request builder, provider routing (agent-zero, venice), image asset validation, key resolution                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `config.mjs`, `config.example.json`                                              | defaults, strict validation, env overrides, safety regex compilation, config path under the braid home                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `executor.mjs`                                                                   | action intents, final safety floor, one-shot confirmations, action ledger, effect verification                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `loop.mjs`                                                                       | controller loop over injected boundaries: perceive, decide, floor, execute, verify, confirmation turn; owner steering queue (`steer`, `guidance` audit entries) and `abort`; audit decision lines carry provider, model and Desk-shaped probabilities when known; optional `limits.stepIntervalMs` and `limits.maxDurationMs` (default 0 = off) and immediate stop on `screen_locked`                                                                                                                                                                                           |
| `games.mjs`                                                                      | DOSBox game discovery (`discoverGames`, `matchGame`, curated exe/aliases + `game.json` override + heuristic), `dosboxBinary`, isolated `/tmp` run-copy config (`buildDosboxConfig` with `quit warning = false`), `launchGame` and `stopGame` lifecycle helpers, and `DEFAULT_GAMES_DIR` / `CURATED_GAMES`                                                                                                                                                                                                                                                                       |
| `voice.mjs`                                                                      | spoken controller driver: spawns the Fish voice client, routes EN/RU asks, steers or runs one live session (`createLiveSession`), answers the confirmation mailbox and writes `voice-status.json` for the Desk                                                                                                                                                                                                                                                                                                                                                                  |
| `confirm-channel.mjs`                                                            | on-disk confirmation mailbox: `pending-confirm.json` / `answer-confirm.json` in a 0700 directory (files 0600), atomic writes, tolerant reads, `pollAnswer`, answer validation                                                                                                                                                                                                                                                                                                                                                                                                   |
| `audit.mjs`                                                                      | JSONL audit log with redaction, file modes and size rotation                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `harness.mjs`                                                                    | trace schema and validation, virtual clock, stub controller, mock executor, fixture transport, replay scoring, bench                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `vision-transport.mjs`                                                           | System One and vision-chat transports for the vision arm (image data URI path)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `perception/perception.mjs`, `perception/ocr.swift`, `perception/ocr-helper.mjs` | Vision OCR helper wrapper (single image, warm `--batch` and framed request protocol, resident runner), and `buildState` compaction from AX nodes and OCR lines                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `adapters.mjs`, `adapters/*.swift`                                               | live capture, accessibility tree (frontmost or targeted `--pid`/`--app`, with `axPath`/`pressable`) and input helpers compiled with `swiftc`, adapters, the gated live sender and `perceiveLive`                                                                                                                                                                                                                                                                                                                                                                                |
| `cli.mjs`                                                                        | one CLI entry: `perceive`, `decide`, `replay`, `run`, `confirm`, `voice`, `chat`, `bench`, `status`, `config check`, `probe`, `daemon start`, `daemon status`                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `conversation.mjs`, `chat-brain.mjs`                                             | text conversation lane: `createConversation` auto/chat/new/steer routing into `run` supervisor or chat model (`chat-brain.mjs` shared with voice), clause-level `classifyTextInput` intent routing (bare app mentions and how-to questions stay in chat), `needsScreenContext` read-only screen questions (`perceiveScreen` injection, live-disabled short-circuit and prompt-injection delimiters), `goalStatus`/`pendingConfirm` status context, `POST`/`GET /v1/chat`, and terminal chat (`cli.mjs chat` or `node conversation.mjs`, `--standalone` for non-live local loop) |
| `status.mjs`                                                                     | `buildControllerStatus` snapshot over the effective config, provider key presence, runs dir counts, helper availability and the confirm mailbox pending state; `writeControllerStatusFile` atomic `status.json` writer                                                                                                                                                                                                                                                                                                                                                          |
| `daemon.mjs`                                                                     | loopback daemon: single-instance lock, crash recovery, HTTP server wiring, goal submission, mailbox events, atomic `daemon-state.json` / `status.json`                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `runner.mjs`                                                                     | `createRunSupervisor`: one active session at a time, bounded FIFO goal queue, `new/steer/pause/resume/stop` directives and `run.*` lifecycle events                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `events.mjs`                                                                     | event bus: `{ v, seq, at, runId, type, payload }` envelopes, in-memory ring, append-only `events.jsonl` with `.1` rotation, bounded payloads, `since` replay, `resync` notices, slow-subscriber policy                                                                                                                                                                                                                                                                                                                                                                          |
| `api.mjs`                                                                        | transport: loopback Host/Origin checks, bearer token and HttpOnly session cookie auth, body caps, `/v1/*` routes, SSE frames and heartbeats, static Desk assets with traversal refusal                                                                                                                                                                                                                                                                                                                                                                                          |
| `desk/`                                                                          | standalone Desk page (`index.html`, `style.css`, `app.js`), token contract (`DESIGN.md`) and its pure reducers (`reducer.mjs`), served by the daemon at `/`                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `fixtures/`, `perception/fixtures/`                                              | traces, synthetic images and screens with manifests                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `test/`                                                                          | node:test suites; `node --test packages/contrib/controller/test/*.test.mjs`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `DESIGN.md`                                                                      | full design contract, measured facts, latency budget, open items                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |

## Exports

- `decision-client.mjs`: `DEFAULT_PROVIDERS`, `PROVIDER_PRESETS`, `buildRequest`,
  `classify`, `decide`, `resolveKey`, `resolveProviderKey`, `assetFromImage`,
  `imageRefFromPath`, `imageDimensions`, `buildRequest`, `DEFAULT_URL`,
  `DEFAULT_MODEL`, `INTERACTIVE_TIMEOUT_MS`, `SHADOW_TIMEOUT_MS`, `ASSET_MAX_BYTES`,
  `ASSET_MIN_SHORT_SIDE`.
- `controller.mjs`: `createJevController`, `createLiveTransport`,
  `deriveAppName`, `deriveFocusTitle`, `buildGatewayState`, `buildQuestions`,
  `buildTextQuestion`, `extractTypedText`, `composeChord`, `pointCellToPixels`,
  `resolveScreenSize`, `resolveScrollPulse`, `listWindowTitles`, `stateHash`,
  `normalizeProbabilities`, `normalizeOwnerNotes`, `composeGoalWithGuidance`,
  `GUIDANCE_MAX_NOTES`, `GUIDANCE_MAX_CHARS`, `OWNER_GUIDANCE_LABEL`,
  `KEY_MODIFIERS`, `KEY_OPTIONS`, `SCROLL_PULSES`, `POINT_COLUMNS`, `POINT_ROWS`,
  `DEFAULT_SCREEN`, `DEFAULT_THRESHOLDS`, `GAME_THRESHOLDS`,
  `GAME_ALLOWED_ACTIONS`, `GAME_APP_NAME`, `HOLD_MS_BY_OPTION`,
  `HOLD_MS_OPTIONS`, `GAME_DIRECTIONAL_MIN_HOLD_MS`, `resolveHoldMs`,
  `createGameScopedSender`, `buildGameGoal`, `DEFAULT_SAFETY`, `OUTCOMES`,
  `INTERACTIVE_TIMEOUT_MS`, `ASSET_NAME`.
  `createJevController` also accepts `autopilot: true` and `allowedActions`:
  game/autopilot mode adds the `hold_ms` choice question, passes up to six
  `recent_actions` in state, floors directional arrow holds to
  `GAME_DIRECTIONAL_MIN_HOLD_MS` (150 ms), blocks `cmd` chords, maps `click_point`
  on window-scoped captures back to global screen points and re-perceives
  instead of parking on `ask`/`confirm` for low-confidence steps. `buildQuestions`
  also accepts `{ gameMode: true }`.
- `config.mjs`: `loadConfig`, `validateConfig`, `applyEnvOverrides`, `defaultConfig`,
  `compileSafety`, `defaultConfigPath`, `resolveConfigPath`, `resolveAuditDir`,
  `resolveConfirmStateDir`, `braidRoot`, `DEFAULT_CONFIRM`, `DEFAULT_GAMES`.
- `games.mjs`: `DEFAULT_GAMES_DIR`, `CURATED_GAMES`, `normalizeGameName`,
  `discoverGames`, `matchGame`, `dosboxBinary`, `buildDosboxConfig`,
  `prepareGameSession`, `launchGame`, `stopGame`.
- `confirm-channel.mjs`: `writePending`, `readPending`, `clearPending`,
  `writeAnswer`, `readAnswer`, `clearAnswer`, `answerConfirm`, `pollAnswer`,
  `isPendingExpired`, `getConfirmChannelCounters`, `resetConfirmChannelCounters`,
  `PENDING_FILE`, `ANSWER_FILE`, `CONFIRM_ID_PATTERN`, `DEFAULT_POLL_MS`, `DIR_MODE`,
  `FILE_MODE`.
- `executor.mjs`: `createExecutor`, `plan`, `verifyEffect`, `INTENT_KINDS`,
  `REFUSAL_CODES`, `NO_EFFECT_KINDS`, `DEFAULT_SAFETY_WORDS`,
  `DEFAULT_SAFETY_TEXT_PATTERNS`; `audit.mjs`: `createAuditLog`, `redactParams`,
  `redactText`, `AUDIT_ENTRY_TYPES`, `DEFAULT_AUDIT_MAX_BYTES`.
- `loop.mjs`: `createControllerLoop`, `LOOP_STATUSES`, `TERMINAL_STATUSES`,
  `DEFAULT_LOOP_LIMITS`, `DEFAULT_CONFIRMATION_TTL_MS`. `createControllerLoop` takes
  `runId`, an optional `guidance` string or array and an optional
  `confirmationChannel: { dir, pollMs, clock, signal, keepAlive, onAwaiting }` (off by
  default); the loop returns `steer(text)` (bounded latest five notes of 200 chars,
  audited as `type: "guidance"`, passed to `decide` as `ownerNotes` and the gateway goal
  text as an `Owner guidance:` line only when present) and `abort(reason)` (stops a
  running or awaiting run as `stopped_by_owner` and clears the mailbox).
- `voice.mjs`: `createVoiceDriver`, `createLiveSession`, `runVoiceDriver`, `prepareVoice`,
  `buildVoicePlan`, `routeUtterance`, `classifyGoal`, `describePending`,
  `describeProposal`, `formatStatusText`, `sessionSettledSpeech`, `confirmRefusalText`,
  `writeVoiceStatus`, `readVoiceStatus`, `normalizeVoiceStatus`, `resolveFishKey`,
  `resolveVoiceDir`, `resolveVoiceStateDir`, `resolveVoiceRunsDir`,
  `defaultVoiceClientPath`, `defaultSpawnVoiceChild`, `VOICE_STATUS_FILE`,
  `VOICE_DRIVER_LOG`, `HELP_TEXT`, `STATUS_TEXT_MAX`.
- `harness.mjs`: `replayTrace`, `validateTrace`, `parseTraceJsonl`, `traceToJsonl`,
  `readTrace`, `writeTrace`, `createFixtureTransport`, `createMockExecutor`,
  `stubController`, `benchmarkReplay`, `buildSyntheticTrace`, `buildPassingTrace`,
  `buildSafetyTrace`, `buildFailingTrace`, `scoreRun`, `replayDigest`.
- `vision-transport.mjs`: `createSystemOneVisionTransport`,
  `createVisionChatTransport`, `imageDataUri`, `chatCompletion`, `systemOneDecide`,
  `buildVisionChatPrompt`, `parseVisionChatReply`, `VISION_CHAT_PRESETS`.
- `perception/perception.mjs`: `perceive`, `perceiveBatch`, `perceiveBatchPersistent`,
  `ocrBatch`, `buildState`, `stateHash`, `runOcr`, `ensureOcrBinary`, `loadAxFixture`,
  `isValidAxPath`, `normalizeWindowBounds`, `parseCliArgs`; `perception/ocr-helper.mjs`: `createPersistentOcrRunner`,
  `OcrHelperError`, `DEFAULT_IDLE_TIMEOUT_MS`, `DEFAULT_REQUEST_TIMEOUT_MS`.
- `conversation.mjs`: `createConversation`, `classifyTextInput`, `needsScreenContext`,
  `summarizeScreenState`, `runConversationCli`, `CHAT_MODES`, `MAX_INPUT_CHARS`.
- `chat-brain.mjs`: `createChatBrain` (returns `answerChat`), `describeGoalStatus`,
  `describeScreenContext`, `DEFAULT_CHAT_PRESET`, `SCREEN_OBSERVATION_INSTRUCTION`.
- `adapters.mjs`: `createCaptureAdapter`, `createAxAdapter`, `createInputAdapter`,
  `createLiveSender`, `perceiveLive`, `mapAxNode`, `ensureAdapterBinary`,
  `adapterBinaryPath`, `LiveAdapterError`.
- `status.mjs`: `buildControllerStatus`, `formatStatusTable`, `runStatus`,
  `writeControllerStatusFile`, `STATUS_FILE`, `providerHost`, `executableOnPath`,
  `ocrBinaryCached`, `parseStatusArgs`.
- `daemon.mjs`: `createControllerDaemon`, `readDaemonLock`, `lockPathFor`,
  `isPidAlive`, `resolveDaemonStateDir`, `resolveDaemonRunsDir`, `LOCK_FILE`,
  `STATE_FILE`, `GOAL_MODES`, `CONFIRM_DECISIONS`, `MAX_GOAL_QUEUE`.
- `runner.mjs`: `createRunSupervisor`, `GOAL_MODES`, `MAX_GOAL_QUEUE`.
- `events.mjs`: `createEventBus`, `EVENT_ENVELOPE_VERSION`, `EVENTS_FILE`,
  `EVENTS_ROTATED_FILE`, `RESYNC_EVENT_TYPE`, `DEFAULT_MAX_EVENT_BYTES`.
- `api.mjs`: `createApiHandler`, `loadOrCreateDaemonToken`, `readDaemonToken`,
  `resolveTokenPath`, `tokensEqual`, `requestAuthorized`, `requestOriginAllowed`,
  `parseAuthority`, `MAX_BODY_BYTES`, `TOKEN_FILE`, `SESSION_COOKIE`,
  `SSE_HEARTBEAT_MS`, `DEFAULT_DESK_DIR`.
- `desk/reducer.mjs`: `createInitialState`, `reduce`, `MAX_EVENTS`.
- `cli.mjs`: `runDaemon`, `runDaemonStatus`, plus the existing command functions.

## Action space

The controller acts as a generalist at the computer, not only on named AX
elements:

- `click_point` maps `point_x` (16 columns) and `point_y` (10 rows) to a screen
  pixel via `round((col + 0.5) * width / 16)` and `round((row + 0.5) * height / 10)`,
  clamped to the screen bounds; screen size comes from `state.screen` (live
  perception stores the AX screen points), a frame/image size, the union of
  element bounds, or the 1440x900 fallback. Missing cells escalate `point_missing`.
- `key` composes a `modifier` (`none`, `cmd`, `shift`, `ctrl`, `alt`, `cmd+shift`,
  `cmd+ctrl`, `cmd+alt`, `ctrl+alt`) with a `key` (`enter`, `space`, `escape`,
  `tab`, `backspace`, `delete`, arrows, `home`, `end`, `page_up`, `page_down`,
  digits, `a`..`z`) into an `input.swift` chord such as `cmd+space`, `cmd+c`,
  `cmd+tab`, `shift+right` or `enter`. Missing or invalid answers escalate
  `key_missing`.
- `type_text` takes text from `answers.text`, an explicit `typedText`/`--text`
  override, owner guidance, or the goal via `extractTypedText` (`type "..."`,
  `введи "..."`, `напиши "..."`, or the clause after `type `/`введи `). Missing
  text escalates `text_missing`; the opt-in `textQuestion` config flag (default
  `false`) adds a free-text question for a verified gateway shape.
- `scroll` maps `up_half`/`down_half`/`up_page`/`down_page`/`left_half`/`right_half`
  to `SCROLL_PULSES` `dx`/`dy` (240 half, 720 full; positive `dy` is up and
  positive `dx` right in `input.swift`'s CGEvent wheel mapping); missing escalates
  `scroll_missing`.
- `focus_window` takes a title from the `window` choice question over
  `state.windows` (or window-role elements), else `deriveFocusTitle(goal)` or
  `deriveAppName(goal)`; missing escalates `window_missing`. Activation uses
  `NSRunningApplication.activate(options: [])` and `AXRaise` on the single target
  window; an explicit `allWindows: true` restores the old activate-all behavior.
- `click_element` is AX-first when the frame carries an AX identity for the
  target. `buildState` keeps `state.elements` lean and returns the per-element
  `elementRefs` map (`id -> { pid, axPath, role, label, bbox, pressable }`) on the
  frame, never in the state prompt. The executor copies the matching `{ pid,
axPath }` into `params.axTarget` and `input.swift` resolves the element from
  `AXUIElementCreateApplication(pid)` and performs `AXPress` with zero cursor
  movement. A stale path (`ax_stale_element`), unsupported or failed press
  (`ax_press_failed`), or malformed reference fails closed as a failed/refused
  step with no coordinate fallback; only an OCR element without an `elementRefs`
  entry keeps the legacy center-of-bbox click, and `allowCoordinateFallback:
true` must be explicit on an intent to permit it.
- Every new parameter survives a confirmation: `x`, `y`, `dx`, `dy`, `title`,
  `key`/`chord` and `text` are copied into the proposal, the confirmation id seed
  and the confirmed decision.

## AX-scoped perception

`perceive --live --app <name>` (or `--pid <n>`) and `run --live --app <name>`
(`--pid <n>`) target one running application without activating it: `ax.swift`
resolves the process from `NSWorkspace.runningApplications` (exact name or
bundle identifier preferred, `.regular` policy and the frontmost match among
others), refuses `loginwindow`, `SecurityAgent` and `ScreenSaverEngine` with <!-- doc-ref-exempt: macOS lock-screen app names in the live helper, not JavaScript identifiers -->
`app_not_allowed`, and fails closed with `app_not_found` rather than falling
back to the frontmost app. Each AX node carries an `axPath` (raw unfiltered
child indices from the application root, at most 32 segments) and `pressable`
(`AXPress` in `AXUIElementCopyActionNames`); the dump also reports `pid`, <!-- doc-ref-exempt: macOS Swift API name in the live helper, not a JavaScript source identifier -->
`frontmostPid` and `windowBounds`.

When the target pid differs from the frontmost app, the frame records
`state.target_pid` and drops OCR lines outside `windowBounds` so screen text
from other windows never enters the target app's element table. `perceiveLive`
returns `frame.elementRefs` alongside `frame.state`; the JEV request serializes
only `state` fields and never `axPath` or `pressable`.

Effect verification treats a changed frame screenshot sha as `visual_change` for
`key`, `click_point`, `scroll` and `click_element` when the AX/OCR state hash is
unchanged, while `state_changed` stays primary for text and document UIs.

## Provider routing and image assets

`decide()` tries `providers` in order. Defaults are agent-zero primary
(`https://llm.agent-zero.ai/v1`, model `jev-latest`, key envs
`AGENT_ZERO_API_KEY_P0`, `TYPESAFE_API_KEY`) then venice fallback
(`https://api.venice.ai/api/v1`, models `jev-latest`, `jev-1-16-0`, `clef-api`, key
envs `VENICE_API_KEY`, `VENICE_API_KEY_P0`, `VENICE_API_KEY_P1`); `keyEnv` keeps
the first name for compatibility and status display. It falls over on transport
errors, timeouts, HTTP 429/5xx and non-JSON replies; any other 4xx stops the chain
because the payload itself is wrong. `provider` pins one provider and bypasses
failover. Per-provider timeout precedence is explicit caller timeout
(`--timeout-ms`), then the provider's own `timeoutMs`, then the mode default
(`timeouts.interactiveMs` for `decide --live`/`run --live`, `timeouts.shadowMs` for
`probe --live`), then `DEFAULT_TIMEOUT_MS`; defaults are 12000 ms interactive and
20000 ms shadow. Results carry `provider`, `model`, `latencyMs`, `usage`, `answers`
and `attempts`; keys are resolved from the environment then `$HOME/.zshenv` and
never printed, logged or stored.

An attached image travels as an entry in the request `assets` map
(`{ name: { data_base64, format } }`), never as an `images` array (both gateways
reject it with HTTP 400). The client refuses an asset before any network call when it
is not PNG/JPEG, exceeds 2 MiB, lacks a matching 64-hex sha256, or decodes to a short
side under 320 px.

## CLI

Run from the repository root with Node 24 or newer:

```bash
node packages/contrib/controller/cli.mjs config check --json
node packages/contrib/controller/cli.mjs perceive --image packages/contrib/controller/perception/fixtures/settings-640x400.png --ax packages/contrib/controller/perception/fixtures/ax-settings.json --app Settings --title Settings
node packages/contrib/controller/cli.mjs perceive --batch packages/contrib/controller/perception/fixtures/settings-640x400.png,packages/contrib/controller/perception/fixtures/confirm-640x400.png
node packages/contrib/controller/cli.mjs perceive --batch packages/contrib/controller/perception/fixtures/settings-640x400.png,packages/contrib/controller/perception/fixtures/confirm-640x400.png --persistent
node packages/contrib/controller/cli.mjs decide --state '{"app":"Settings","window_title":"Appearance","focused":null,"elements":[{"id":"e1","role":"switch","label":"Dark mode","checked":false}]}' --goal "turn on dark mode" --image packages/contrib/controller/perception/fixtures/settings-640x400.png
node packages/contrib/controller/cli.mjs decide --state @state.json --goal "turn on dark mode" --live --json
node packages/contrib/controller/cli.mjs replay packages/contrib/controller/fixtures/clean-goal.jsonl --json
node packages/contrib/controller/cli.mjs run --goal "Открой настройки и включи тёмную тему" --trace packages/contrib/controller/fixtures/clean-goal.jsonl --runs-dir /tmp/jev-runs --json
node packages/contrib/controller/cli.mjs run --goal "Отправь Ане в Telegram, что я опоздаю на десять минут" --trace packages/contrib/controller/fixtures/risky-confirm.jsonl --wait-confirm --state-dir /tmp/jev-confirm --runs-dir /tmp/jev-runs --json
node packages/contrib/controller/cli.mjs confirm confirm-e9c79b18e3daf111 --ok --state-dir /tmp/jev-confirm --json
node packages/contrib/controller/cli.mjs perceive --live --app Calculator --enable
node packages/contrib/controller/cli.mjs run --live --goal "turn on dark mode" --text "search query"
node packages/contrib/controller/cli.mjs run --live --goal "toggle the setting" --app Calculator
node packages/contrib/controller/cli.mjs voice --dry-run --json
node packages/contrib/controller/cli.mjs voice --enable --voice-dir ~/.pi/agent/braid/voice --runs-dir ~/.pi/agent/braid/controller/runs --state-dir ~/.pi/agent/braid/controller
node packages/contrib/controller/cli.mjs executor plan --decision-json '{"outcome":"act","action":"click_element","target":"e1"}'
node packages/contrib/controller/cli.mjs bench 10000
node packages/contrib/controller/cli.mjs status --json
node packages/contrib/controller/cli.mjs status --runs-dir ~/.pi/agent/braid/controller/runs --state-dir ~/.pi/agent/braid/controller
node packages/contrib/controller/cli.mjs probe --live --json
node packages/contrib/controller/cli.mjs live status
node packages/contrib/controller/cli.mjs live transform --input packages/contrib/controller/perception/fixtures/dense-1280x800.png --out /tmp/frame.jpg
node packages/contrib/controller/cli.mjs daemon start --config ~/.pi/agent/braid/controller/config.json
node packages/contrib/controller/cli.mjs daemon status --state-dir ~/.pi/agent/braid/controller
node packages/contrib/controller/cli.mjs run --live --goal "turn on dark mode" --standalone
node packages/contrib/controller/cli.mjs games --json
node packages/contrib/controller/cli.mjs run --live --game "Prince of Persia" --goal "walk right and explore" --max-steps 20 --duration-ms 120000 --no-sound --enable --runs-dir /tmp/jev-game-run --json
```

`games` lists games discovered under the `games.dir` config folder (default
points at `projects/dosbox` under the user home directory; set `games.dir` or
pass `--dir` to `games` or `--games-dir` (alias `--dir`) to `run` to point at
another games library). `run --live --game <name>` (also implies `--live`) runs an
end-to-end game session owned by the controller: it resolves `<name>` with
`matchGame`, launches `dosbox-x` on an isolated temporary copy of the game
directory (`quit warning = false` so exit never opens a quit modal; `--no-sound`
sets mixer `nosound`), waits for the window and focuses it by pid, runs the
controller loop in `autopilot` with window-scoped capture (`--pid` on the capture
helper, capped by `games.captureMaxEdge` so the game image itself fits the
gateway's 640x400 budget instead of shrinking the whole desktop), scoped input
(`targetPid`/`pid` and `focusIfNeeded` verified atomically in `input.swift` right
before key events post) and visual verification, and stops the launched DOSBox
process on exit unless `--keep` is given. Per-frame controller screenshots are
copied into `<runs-dir>/frames/` and listed in `frameScreenshots`. Voice sessions
classified as `kind: "game"` use the same launch, game autopilot loop and
scoped close (`stopGame` on `--no-keep` instead of sending `cmd+q`).

`input.swift` refuses every event action (`key`, `type_text`, `click_point`,
`click_element`, `scroll`, `open_app`, `focus_window`) with `screen_locked` when
the macOS console session is locked or inactive. When `pid` and `focusIfNeeded`
are present on `key`/`click_point`/`type_text`, it verifies (or briefly activates
and re-verifies) that exact pid is frontmost right before posting and refuses
with `target_not_frontmost` otherwise. <!-- doc-ref-exempt: helper error code string from input.swift, not a JS export --> Focus requests and focusIfNeeded activation pass activateIgnoringOtherApps and poll the workspace frontmost pid until that pid is actually frontmost (focus_window fails with activate_failed rather than reporting ok from AX window attributes alone); screen_locked during the wait refuses immediately. `key` also accepts `holdMs` (0..3000) and
releases all held modifiers and the main key via `defer`.

In `perceiveLive`, when capture returns window bounds (`capture --pid` or
`--app`), OCR boxes are computed in window point space and shifted by the window
origin so element bboxes stay in global points, `state.captureScope` is
`"window"` and `state.screen` is the window size. When `pid` is set on
`perceiveLive`, AX and capture selectors use pid only (adapters reject passing
both `pid` and `app` to `ax`).

`decide` without `--live` prints the dry-run request preview (including
`open_app_name`, the goal-derived name an `open_app` decision would carry) and
spends no network call; `--live` sends one routed decision over at most two gateway calls. `probe`
without `--live` prints the plan; `probe --live` runs one text decision and one
640x400 asset decision with the budget of four gateway calls total, falling over per
leg and recording any failure. `probe --vision` keeps the legacy vision-probe legs
with their own budgets and skip conditions. `run --trace` drives the controller loop
offline over the trace frames with the fixture transport, a dry-run sender and an
audit file under `--runs-dir` (a fresh temp dir when absent); a confirm decision ends
it `awaiting_confirmation` with the confirm id, and the answer is given in-process
(`loop.confirm(confirmId, { ok })`). With `--wait-confirm [--state-dir <dir>]` the
loop arms the on-disk mailbox (`pending-confirm.json` / `answer-confirm.json` under
the state dir, default `<braid home>/controller`) and waits for another process to
answer; `confirm <confirmId> --ok|--decline [--state-dir <dir>] [--json]` validates
the pending id, refuses an expired, already answered or absent question, writes the
answer file and exits 0 (1 on a refusal); the loop then continues in-process on
`--ok`, ends `stopped_by_owner` on `--decline`, or goes through the
`confirmation_expired` path, clearing both files in each case. `run --live` is the same loop over the macOS
helpers, the routed decision client and the live sender; `--text <text>` passes an
explicit `typedText` override ahead of goal or guidance extraction; `--app <name>`
and `--pid <n>` scope the AX dump (and state app label) to one running application
without activating it, refusing `loginwindow`/`SecurityAgent`/`ScreenSaverEngine` <!-- doc-ref-exempt: macOS lock-screen app names in the live helper, not JavaScript identifiers -->
and invalid pids, while `perceive --live` accepts the same two flags; it refuses `live_disabled`
unless the config or `--enable` opts in, then refuses with the helper preflight code
before the loop or any request starts. `run` exits 0 for every loop status and 1 for
a live refusal. `daemon start [--state-dir <dir>] [--config <path>]` runs the
daemon in the foreground: it prints one JSON line
`{"event":"daemon_listening", port, pid}` when the loopback socket is bound and
stays until SIGINT/SIGTERM, which path aborts the active session, closes SSE
clients and the server, releases its own lock and exits 0; a live lock prints a
structured `already_running` JSON line to stderr and exits 1, and a foreign
listener on the configured port refuses `port_busy` the same way. `daemon status
[--state-dir <dir>] [--config <path>]` reads `daemon.lock` and `GET /v1/status`
with the local token file, printing `{ running, pid, port, status? }` and exiting
0; with no live lock it prints `{ running: false }` and exits 1. `run --live` with
`daemon.enabled` true and a live lock posts the goal to `POST /v1/goals` and
prints the daemon's response instead of starting a second in-process loop;
`--standalone` forces the legacy in-process path, and `daemon.enabled` false
keeps `run --live` unchanged. `voice --dry-run [--json]` validates the config, resolves the voice
client path, voice/state/runs directories and key presence (boolean only, never the key)
and prints the plan without spawning a child or touching the network, exiting 0 even
without a key. `voice --enable` (or `live.enabled` in the config) starts the driver: it
spawns the Fish voice client, routes spoken asks (stop, pause, resume, status, help,
yes/no confirmations, new goal/play, or steering guidance), runs at most one live
controller session over the same boundaries as `run --live`, writes
`<state-dir>/voice-status.json` atomically (exact Desk shape `{running, listening, pid,
startedAt, updatedAt, lastAsk, lastReply, activeSession: {goal, steps, startedAt} |
null, pendingConfirmId}`, text clipped to 200 chars, file 0600) and logs driver events to
`<voice-dir>/voice-driver.log`; it refuses `live_disabled` and `missing_fish_api_key`
before spawning any child (exit 1). `listening` in `voice-status.json` reflects child-reported mic flow (never static true) and expires to false if child liveness stops arriving; `FISH_VOICE_IDLE_DISCONNECT_MS` defaults to 45000 for the controller voice child so an idle paid Fish session closes while local mic capture keeps listening and wakes on speech; speaker matching uses `speakerPcm` without silence padding and `FISH_VOICE_SPK_MIN_DURATION_SEC` default 0.8; child `fatal` messages set `lastReply` to `Voice error: ...` on the Desk card and print a `voice_error` line in the pane. `--no-keep` closes a game-kind session target after
a stop; the default leaves launched windows open. `live status` prints helper
availability and permission booleans from preflight checks only; `live transform`
runs the capture helper in file mode; `live capture`, `live ax`, `live send` and
`perceive --live` refuse `live_disabled` unless the config or `--enable` opts in
and the preflight booleans are true. `status` builds the read-only snapshot of the
effective config, provider key presence (boolean only, never a key value), helper
availability and the counts over the runs directory, plus the additive `confirm.pending`
object read from the confirm state dir (`--state-dir <dir>` overrides it); `--json` prints the object and
without it a short human table, exiting 0 even when the config or runs dir is missing.
Keys are never printed.

## Daemon

`daemon.mjs` hosts one loopback service (default `127.0.0.1:8792`, config `daemon`
block) that owns the active controller run, a bounded FIFO goal queue (cap 20), the
confirmation mailbox events, the shared event bus and the standalone Desk.
State lives in the controller state dir (default `<braid home>/controller`, mode
0700): `daemon.lock`, `daemon.token`, `daemon-state.json`, `events.jsonl` (with one
`.1` rotation), and the daemon-written `status.json` next to the existing mailbox
and `voice-status.json` files. `voice-status.json` is read-only to the daemon.

Auth and sign-in: the bearer token is read from `daemon.tokenFile` (relative paths
resolve against the state dir) or `<stateDir>/daemon.token`; the daemon generates 32
random hex bytes at 0600 on first start. Scripts and curl send
`Authorization: Bearer <token>`. The Desk signs in by posting the token to
`POST /v1/session` `{ token }`, which answers `200` with an HttpOnly,
SameSite=Strict `controller_session` cookie (or `401`); the browser then relies on
the cookie for `GET /v1/snapshot` and `EventSource('/v1/events')`, and no token is
stored in localStorage or put in the URL by the page. `GET /?token=<token>` is
also accepted for scripted sign-in and redirects `302` to `/` stripping the token
while setting the cookie. Every request must carry a loopback `Host`; a present
`Origin` must be loopback on the daemon's port. Token values are never logged or
echoed into error bodies.

Endpoints (`/v1/*` except `POST /v1/session` require bearer or cookie):

| method and path    | purpose                                                                                                                                               |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /v1/snapshot` | status, activeRun, queue, pendingConfirm, voice, chat, `eventsCursor: { lastSeq, oldestSeq }`                                                         |
| `GET /v1/chat`     | `chat` snapshot (`messages`, active run summary)                                                                                                      |
| `POST /v1/chat`    | `{ text, mode? }` with mode `auto`, `chat`, `new`, `steer`, `pause`, `resume` or `stop`; returns `{ ok, result }` and emits `chat.message` SSE events |
| `GET /v1/events`   | SSE envelopes; `?since=<seq>` or `Last-Event-ID` replay; `resync` notices; heartbeat comment every 15 s                                               |
| `POST /v1/goals`   | `{ text, mode, source }` with mode `new`, `steer`, `pause`, `resume` or `stop`; `new` queues (`202`) when a run is active                             |
| `POST /v1/confirm` | `{ confirmId?, decision: "allow" \| "deny" }` through `answerConfirm`; refusals answer `409` with the reason                                          |
| `GET /v1/status`   | status snapshot with the additive `daemon` block                                                                                                      |
| `POST /v1/session` | token in body, sets the HttpOnly session cookie                                                                                                       |
| `GET /` + assets   | static Desk (`/app.js`, `/style.css`, `/reducer.mjs`, `/desk/*`), no data access                                                                      |

Events carry the fixed envelope `{ v: 1, seq, at, runId, type, payload }`. `seq` is
monotonic across daemon restarts. SSE frames are default message events (`id: <seq>`

- `data: <envelope JSON>`), so `EventSource.onmessage` receives everything. A slow
  subscriber (queue over `events.clientQueue`) has its queue reset, its drops counted
  and one `resync` envelope (`reason: "slow_client"`) queued; a cursor behind the
  retention floor or ahead of the daemon gets one `resync` envelope
  (`reason: "replay_gap"`) whose `seq` equals the current head and which is never
  appended to the log. The client answers a `resync`
  by re-fetching `GET /v1/snapshot`; replay never fabricates missed deltas.

Crash recovery: on start a persisted active run in `running` or
`awaiting_confirmation` is marked interrupted (`run.interrupted`, reason
`daemon_restart`) and never replayed; a pending question left in the mailbox is
cleared with `confirm.expired` (`daemon_restart`) and never auto-answered. The
desktop actions and confirmations therefore keep one invariant: an action whose
effect was never verified is not executed again, and a question asked before a
restart is never auto-resolved.

## Configuration

The effective config is `<braid home>/controller/config.json` (default
`~/.pi/agent/braid/controller/config.json`, `BRAID_HOME` relocates it,
`JEV_CONTROLLER_CONFIG` overrides the path). `config.example.json` mirrors the
defaults: thresholds, safety forbidden words including Cyrillic `Удалить`,
`Отправить`, `Оплатить`, `Установить`, `Стереть`, caps, providers (with `keyEnv`
and `keyEnvs` lists: agent-zero `AGENT_ZERO_API_KEY_P0`/`TYPESAFE_API_KEY`, venice
`VENICE_API_KEY`/`VENICE_API_KEY_P0`/`VENICE_API_KEY_P1`), timeouts
(`interactiveMs 12000`, `shadowMs 20000`), OCR languages, mode and `persistent`
(default `false`; resident helper across calls when true), harness stage defaults,
asset guards, the `textQuestion` flag (default `false`; opt-in free-text question),
and the executor section (`enabled`, `confirmationTtlMs`,
`auditDir`, `auditTypedText`, `refusalCodes`, `dryRunSender`), the `loop` section
(`maxSteps 20`, `maxConsecutiveRefusals 2`), the `confirm` section (`stateDir
"controller"`, resolved under the braid home), and the `live` section (`enabled
false`, `captureMaxEdge 640`, `jpegQuality 60`, `axMaxDepth`, `axMaxNodes`,
`ocrFallbackBelow`, disabled by default; 640x400 is the proven capture size
because larger captures hit the upstream token budget and return HTTP 400), the `daemon`
section (`enabled false`, `host "127.0.0.1"`, `port 8792`, `tokenFile null`; `host`
accepts only `127.0.0.1` or `::1` and every other host fails validation) and the
`events` section (`ring 2000`, `maxBytes 4194304`, `clientQueue 256`,
`heartbeatMs 15000`), and the `games` section (`dir "~/projects/dosbox"`,
`dosboxBinary null`, `cycles 3000`, `sound true`, `windowWidth 960`,
`windowHeight 600`, `captureMaxEdge 640`, `minActionProb 0.2`, `maxSteps 120`,
`maxDurationMs 300000`, `stepIntervalMs 250`, `maxConsecutiveRefusals 5`,
`launchTimeoutMs 15000`). Unknown keys warn;
wrong types or out-of-range values fail naming the key path. `JEV_CONTROLLER_*`
environment variables override thresholds, timeouts, OCR mode/languages/persistent, the
provider pin, `JEV_CONTROLLER_LIVE_ENABLED`, `JEV_CONTROLLER_LOOP_MAX_STEPS`,
`JEV_CONTROLLER_DAEMON_ENABLED`, `JEV_CONTROLLER_DAEMON_HOST`,
`JEV_CONTROLLER_DAEMON_PORT`, `JEV_CONTROLLER_DAEMON_TOKEN_FILE` and the
`JEV_CONTROLLER_EVENTS_RING` / `_MAX_BYTES` / `_CLIENT_QUEUE` / `_HEARTBEAT_MS`
fields. See `DESIGN.md` for the full table.

## Tests

```bash
node --test packages/contrib/controller/test/*.test.mjs
```

The suites cover the voice driver (EN/RU router table, loop steering and abort, the
Desk status shape and atomic mode, a fake voice child over the parent IPC, confirmation
mailbox yes/no and expiry, session switching and shutdown, CLI dry run and planted
tamper controls), the controller gates and safety floor, the executor intents, floor,
confirmations, ledger, effect verification and audit log, harness determinism and
scoring, vision transports and fixtures, perception OCR (single, batch and the resident
helper protocol: shared spawn, id correlation, split lines, respawn, error path,
close, options and mtime keys, config default) and state compaction,
configuration defaults and validation, provider routing and asset guards, the live
capture/AX/input adapters (Swift compile, `--status` preflights and the file capture
transform, plus injected-runner adapter tests), the controller loop (step state
machine, confirmation turn, TTL and one-shot, effect verification, audit sequence,
limits, CLI `run` offline path and live gate), the status snapshot and its `status`
CLI command, the confirmation mailbox (file modes and atomic writes, tolerant reads,
pollAnswer timers/expiry/abort, loop wait mode, confirm CLI paths, status pending and
planted tamper controls), the general action space (`click_point` grid mapping,
chords against `input.swift`'s key table, text extraction sources, scroll pulses,
`focus_window` titles, confirmation carry-through and planted tamper controls),
the CLI commands, the daemon (single-instance lock including stale and port-busy
classification, crash recovery of interrupted runs and pending confirms, FIFO goal
queue and directive modes, mailbox events, `status.json` writing), the event bus
(envelope shape, restart recovery, replay and `resync`, `.1` rotation, payload
bounding, slow-subscriber queue), the HTTP API (auth failures, session cookie and
redirect, Host/Origin checks, content type and size caps, static traversal refusal,
SSE replay via `since` and `Last-Event-ID`, action checks, `resync` on ahead
cursors, heartbeats) and the Desk reducer. Daemon tests inject a fake session
runner and use temporary state dirs and port 0. No test touches
the network, a real screen or a live input event.
