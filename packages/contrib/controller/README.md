# controller

A JEV-based desktop controller library and CLI for pi-braid-contrib: it compacts a
screen state, asks a typed decision model for the next action, gates the answer
through thresholds and a safety floor, and replays traces deterministically through
a harness. Plain Node ESM, stdlib only, no `index.ts` extension surface and no
`pi.extensions` entry: this module is imported or run through its CLI, not loaded as
a pi extension.

## Layout

| path                                                                                                                                                                                 | role                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `controller.mjs`                                                                                                                                                                     | `createJevController`, `createLiveTransport`, state/questions builders, thresholds, safety floor                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `decision-client.mjs`                                                                                                                                                                | decision request builder, provider routing (agent-zero, venice), image asset validation, key resolution                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `config.mjs`, `config.example.json`                                                                                                                                                  | defaults, strict validation, env overrides, safety regex compilation, config path under the braid home                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `executor.mjs`                                                                                                                                                                       | action intents, final safety floor, one-shot confirmations, action ledger, effect verification                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `loop.mjs`                                                                                                                                                                           | controller loop over injected boundaries: perceive, decide, floor, execute, verify, confirmation turn; owner steering queue (`steer`, `guidance` audit entries) and `abort`; audit decision lines carry provider, model and Desk-shaped probabilities when known; optional `limits.stepIntervalMs` and `limits.maxDurationMs` (default 0 = off) and immediate stop on `screen_locked`                                                                                                                                                                                           |
| `sighted-planner.mjs`, `safety-policy.mjs`, `planner-router.mjs`, `planner-schema.mjs`, `planner-prompt.mjs`, `planner-transport.mjs`, `planner-verify-done.mjs`, `live-planner.mjs` | `sighted-planner.mjs` (default `sighted` mode) plans every step with one recent fast vision model; legacy `adaptive` (`planner-router.mjs`, `planner-prompt.mjs`), `jev` and `generative` remain selectable; shared `safety-policy.mjs` (`yolo` default critical-only confirmation and `strict`), `planner-schema.mjs` (label or `element_id` clicks, 0..1000 click points, click/key/type sequences), `planner-transport.mjs` (`response_format` and reasoning-effort retry/failover), `planner-verify-done.mjs` and `live-planner.mjs`                                        |
| `launch-intent.mjs`, `launch-adapter.mjs`                                                                                                                                            | `launch_binary` parameter validation, preview formatting and shared hard-floor safety checks; detached argv launcher (`spawn` with `shell: false`, PATH resolution, cwd check, startup window)                                                                                                                                                                                                                                                                                                                                                                                  |
| `sequence-runner.mjs`, `thin-text-verify.mjs`                                                                                                                                        | bounded keyboard/type/wait macro runner with `<=50ms` abort slices; pure typed-text vs OCR match classifier                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `tools.mjs`                                                                                                                                                                          | general desktop helpers: app-name resolution to installed macOS .app names (resolveMacAppName) and a non-interactive bounded shell runner (createRunShellTool)                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `voice.mjs`                                                                                                                                                                          | spoken controller driver: selects the voice client by `voice.mode` (`local-voice-client.mjs` for `pipeline`/`local`, `fish-realtime-voice.mjs` for `realtime`, `speech-http-voice.mjs` for `speech-http`), routes EN/RU asks, steers or runs one live session (`createLiveSession`), runs the `speech-http` turn client for Fish `realtime-1-mini`, answers the confirmation mailbox, and writes `voice-status.json` for the Desk                                                                                                                                               |
| `confirm-channel.mjs`                                                                                                                                                                | on-disk confirmation mailbox: `pending-confirm.json` / `answer-confirm.json` in a 0700 directory (files 0600), atomic writes, tolerant reads, `pollAnswer`, answer validation                                                                                                                                                                                                                                                                                                                                                                                                   |
| `audit.mjs`                                                                                                                                                                          | JSONL audit log with redaction, file modes and size rotation                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `harness.mjs`                                                                                                                                                                        | trace schema and validation, virtual clock, stub controller, mock executor, fixture transport, replay scoring, bench                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `vision-transport.mjs`                                                                                                                                                               | System One and vision-chat transports for the vision arm (image data URI path)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `perception/perception.mjs`, `perception/ocr.swift`, `perception/ocr-helper.mjs`                                                                                                     | Vision OCR helper wrapper (single image, warm `--batch` and framed request protocol, resident runner), and `buildState` compaction from AX nodes and OCR lines                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `adapters.mjs`, `adapters/*.swift`                                                                                                                                                   | live capture, accessibility tree (frontmost or targeted `--pid`/`--app`, with `axPath`/`pressable`) and input helpers compiled with `swiftc`, adapters, the gated live sender and `perceiveLive`                                                                                                                                                                                                                                                                                                                                                                                |
| `adapters/game-agent.swift`, `game-helper.mjs`, `game-skills.mjs`, `game-api.mjs`                                                                                                    | persistent NDJSON game agent (cached window frames, luma/JPEG/RGBA encoding, held keys, drag, relative deltas, watchdog and panic release), lazy Node client, fire-and-forget reflex skill engine (`hold_drive`, `tile_sequence`, `key_macro`, `box_drag_select`) and `/v1/game/*` routes for target, frames, MJPEG, skills and panic release                                                                                                                                                                                                                                   |
| `cli.mjs`                                                                                                                                                                            | one CLI entry: `perceive`, `decide`, `replay`, `run`, `confirm`, `voice`, `chat`, `bench`, `status`, `config check`, `probe`, `daemon start`, `daemon status`                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `conversation.mjs`, `chat-brain.mjs`                                                                                                                                                 | text conversation lane: `createConversation` auto/chat/new/steer routing into `run` supervisor or chat model (`chat-brain.mjs` shared with voice), clause-level `classifyTextInput` intent routing (bare app mentions and how-to questions stay in chat), `needsScreenContext` read-only screen questions (`perceiveScreen` injection, live-disabled short-circuit and prompt-injection delimiters), `goalStatus`/`pendingConfirm` status context, `POST`/`GET /v1/chat`, and terminal chat (`cli.mjs chat` or `node conversation.mjs`, `--standalone` for non-live local loop) |
| `status.mjs`                                                                                                                                                                         | `buildControllerStatus` snapshot over the effective config, provider key presence, runs dir counts, helper availability and the confirm mailbox pending state; `writeControllerStatusFile` atomic `status.json` writer                                                                                                                                                                                                                                                                                                                                                          |
| `daemon.mjs`                                                                                                                                                                         | loopback daemon: single-instance lock, crash recovery, HTTP server wiring, goal submission, mailbox events, atomic `daemon-state.json` / `status.json`                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `runner.mjs`                                                                                                                                                                         | `createRunSupervisor`: one active session at a time, bounded FIFO goal queue, `new/steer/pause/resume/stop` directives and `run.*` lifecycle events                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `events.mjs`                                                                                                                                                                         | event bus: `{ v, seq, at, runId, type, payload }` envelopes, in-memory ring, append-only `events.jsonl` with `.1` rotation, bounded payloads, `since` replay, `resync` notices, slow-subscriber policy                                                                                                                                                                                                                                                                                                                                                                          |
| `api.mjs`                                                                                                                                                                            | transport: loopback Host/Origin checks, bearer token and HttpOnly session cookie auth, body caps, `/v1/*` routes, SSE frames and heartbeats, static Desk assets with traversal refusal                                                                                                                                                                                                                                                                                                                                                                                          |
| `desk/`                                                                                                                                                                              | standalone Desk page (`index.html`, `style.css`, `app.js`), token contract (`DESIGN.md`) and its pure reducers (`reducer.mjs`): conversation thread with Auto/Chat/Task/Steer composer, active run card, `Last run` summary, Voice card with Start/Stop voice, approval card, served by the daemon at `/`                                                                                                                                                                                                                                                                       |
| `fixtures/`, `perception/fixtures/`                                                                                                                                                  | traces, synthetic images and screens with manifests                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `test/`                                                                                                                                                                              | node:test suites; `node --test packages/contrib/controller/test/*.test.mjs`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `DESIGN.md`                                                                                                                                                                          | full design contract, measured facts, latency budget, open items                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |

## Exports

- `decision-client.mjs`: `DEFAULT_PROVIDERS`, `PROVIDER_PRESETS`, `buildRequest`,
  `classify`, `decide`, `resolveKey`, `resolveProviderKey`, `assetFromImage`,
  `imageRefFromPath`, `imageDimensions`, `buildRequest`, `DEFAULT_URL`,
  `DEFAULT_MODEL`, `INTERACTIVE_TIMEOUT_MS`, `SHADOW_TIMEOUT_MS`, `ASSET_MAX_BYTES`,
  `ASSET_MIN_SHORT_SIDE`.
- `controller.mjs`: `createJevController`, `createLiveTransport`,
  `deriveAppName`, `deriveFocusTitle`, `buildGatewayState`, `buildQuestions`,
  `buildTextQuestion`, `extractTypedText`, `extractShellCommand`, `composeChord`,
  `resolveScreenSize`, `resolveScrollPulse`, `listWindowTitles`, `stateHash`,
  `normalizeProbabilities`, `normalizeOwnerNotes`, `composeGoalWithGuidance`,
  `GUIDANCE_MAX_NOTES`, `GUIDANCE_MAX_CHARS`, `OWNER_GUIDANCE_LABEL`,
  `KEY_MODIFIERS`, `KEY_OPTIONS`, `SCROLL_PULSES`, `POINT_COLUMNS`, `POINT_ROWS`,
  `pointCellToPixels`, `DEFAULT_SCREEN`, `DEFAULT_THRESHOLDS`, `HOLD_MS_BY_OPTION`,
  `HOLD_MS_OPTIONS`, `resolveHoldMs`, `DEFAULT_SAFETY`, `OUTCOMES`,
  `INTERACTIVE_TIMEOUT_MS`, `ASSET_NAME`.
  `createJevController` accepts `runShellEnabled` (boolean, default `false`):
  when true, `buildQuestions` adds `run_shell` to the action `choice` criteria
  without adding any free-text question (the gateway accepts only `noul`,
  `choice` and `score` types). The shell command comes from `answers.text` if a
  transport returns one, then `input.command` (or `input.shellCommand`), then an
  explicit literal in the owner guidance or goal via `extractShellCommand`
  (`command ...: <cmd>` or run/execute with a quoted command); without one it
  escalates `command_missing` rather than inventing a command. Key intents
  carry `holdMs` (0..3000; directional arrows default to 120 ms, other single
  keys to 30 ms). `buildQuestions` also accepts `{ runShellEnabled: true }`.
- `game-helper.mjs`: `createGameHelper`, `ensureGameBinary`, `gameBinaryPath`,
  `GameLineBuffer`, `parseResponseLine`, `GameHelperError`, `GAME_AGENT_SOURCE`.
- `game-skills.mjs`: `createSkillEngine`, `SKILL_KINDS`, `decodeLuma`, `roiMean`,
  `darknessCentroid`, `DEFAULT_STREAM_FPS`, `DEFAULT_MAX_CONCURRENT_SKILLS`.
- `game-api.mjs`: `createGameApi`, `mountGameRoutes`, `DEFAULT_GAME_CONFIG`,
  `MAX_MJPEG_CLIENTS`.
- `config.mjs`: `loadConfig`, `validateConfig`, `applyEnvOverrides`, `defaultConfig`,
  `compileSafety`, `defaultConfigPath`, `resolveConfigPath`, `resolveAuditDir`,
  `resolveConfirmStateDir`, `braidRoot`, `DEFAULT_CONFIRM`, `DEFAULT_TOOLS`,
  `DEFAULT_VOICE`, `DEFAULT_THRESHOLDS`, `DEFAULT_LOOP`.
- `tools.mjs`: exports resolveMacAppName, createRunShellTool.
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
- `planner-router.mjs`: `createPlannerAssistRouter`, `countNonChromeElements`, `isThinAxState`, `computeFailureStreakFromRecentActions`, `CHROME_AX_ROLES`, `DEFAULT_ASSIST_MIN_NONCHROME`;
  `planner-schema.mjs`: `PLANNER_ACTION_TYPES`, `validatePlannerAction`; `planner-prompt.mjs`: `PLANNER_SYSTEM_PROMPT`, `buildPlannerUserContent`;
  `planner-transport.mjs`: `createGenerativePlannerTransport`, `extractJsonObject`, `resolveReasoningEffort`; `planner-verify-done.mjs`: `createDoneVerifier`,
  `DONE_VERIFIER_SYSTEM_PROMPT`; `live-planner.mjs`: `createLivePlannerDecide`, `proposalToDecision`, `applyProposalSafety`, `captureBoundsForState`, `frameImageDataUrl`.
- `launch-intent.mjs`: `validateLaunchBinaryParams`, `formatLaunchPreview`, `checkLaunchBinarySafety`;
  `launch-adapter.mjs`: `createLaunchBinaryAdapter`; `sequence-runner.mjs`: `runSequence`;
  `thin-text-verify.mjs`: `typedTextMatchLevel`, `normalizeTypedText`, `boundedObservedSnippet`.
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
  `STATE_FILE`, `GOAL_MODES`, `CONFIRM_DECISIONS`, `MAX_GOAL_QUEUE`,
  `VOICE_STATE_EVENT_MS`, `VOICE_SHUTDOWN_TIMEOUT_MS`, `scanVoiceOwnerPids`;
  the daemon handle exposes `voiceStart` and `voiceStop`.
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
  `key_missing`. Key intents carry `holdMs` from the opt-in `holdQuestion` flag (default `false`), which adds a `hold_ms` choice question (`none`, `tap`, `short`, `medium`, `long`).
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

- `launch_binary` starts one executable from validated params (`binary` 1..512 chars, `args` up to 32 strings of <=1000 chars with combined binary+args
  length <=4096, optional `cwd` <=1024 chars, no control characters). The loop converts an `act` into a channel confirmation showing
  `Run binary: <binary> <args>? Allow?` when `safety.mode` is `strict`. Under the default `safety.mode: "yolo"`, non-shell binaries launch directly, shell binaries (`sh`, `bash`, `zsh`, etc.) run through `run_shell` with captured output, and only critical binaries ask once via the mailbox (refusing with `critical_confirmation_unavailable` when no channel is armed). In `strict` mode without an armed channel it refuses `launch_confirmation_unavailable`.
  The executor runs `checkLaunchBinarySafety` even after owner Allow: shells (`sh`, `bash`, `zsh`, `dash`, `ksh`, `fish`, `csh`, `tcsh`) refuse `launch_shell_refused`,
  `sudo`, `su`, `doas`, `dd`, `diskutil`, `mkfs*`, `shutdown`, `reboot`, `halt`, `launchctl` refuse `launch_forbidden_binary`, and the forbidden text/label patterns
  apply to the joined argv. Spawn always passes an argv array with `shell: false`.
- `wait` and `sequence` (inner steps `key`, `type_text`, `wait` only) run in `loop.mjs` through `runSequence` with `<=50ms` abort slices; non-wait sub-steps call
  `executor.execute` one by one so the floor still applies, and an abort ends the run `stopped_by_owner`.
- Non-pressable AX targets: a `click_element` whose element is marked `pressable: false` with a valid bbox falls back to a bbox-center `click_point`
  (`resolveNonPressableClickPoint`, `via: "element_center_point"`) after the normal confirm/stale/safety checks; a stale element (`ax_stale_element`) never
  falls back to coordinates.
- `type_text` verification: the live executor can verify typed text against OCR on thin-AX surfaces through `createThinTextVerifier` (window-scoped capture +
  persistent OCR); the 3-state result is `verified: true` `ocr_text_match`, `verified: false` `typed_text_mismatch` (only on substantial clear screen text),
  or `verified: null` `ocr_inconclusive`.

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
node packages/contrib/controller/cli.mjs run --live --goal "turn on dark mode" --standalone --overlay
node packages/contrib/controller/cli.mjs overlay --demo
node packages/contrib/controller/cli.mjs run --live --goal "fill the form" --pid 1234 --duration-ms 60000 --step-interval-ms 250 --enable
```

`run --live` over `--pid`/`--app` uses window-scoped capture: `capture.swift`
captures only the target window and returns its global bounds, `perceiveLive`
maps OCR boxes into global points and records `state.captureScope` `"window"`,
so `click_point` on a window-scoped state resolves to global screen points and
the image fits the gateway budget with `live.captureMaxEdge` (default 640).
`--duration-ms` and `--step-interval-ms` set the loop's general `maxDurationMs`
and `stepIntervalMs` limits (both off by default when omitted). General
`key` intents may carry `holdMs` (0..3000) with guaranteed release of every held
modifier and key through `defer`, and directional arrows default to 120 ms while
other keys default to 30 ms.

Thresholds are calibrated for general desktop work: `stopAt 0.8`,
`rePerceiveAt 0.4`, `confirmBelow 0.35`, `escalateSafeBelow 0.55`,
`minActionProb 0.25`, `disagreementLimit 3`, `rePerceiveLimit 5`; loop defaults
are `maxSteps 40` and `maxConsecutiveRefusals 4`. A low-confidence proposal, a
low-safety next action or an ask with a concrete proposal becomes a confirmation
instead of ending the run: the loop writes `pending-confirm.json` into the shared
confirmation mailbox and parks in `awaiting_confirmation` until an Allow/Deny
answer lands (`answer-confirm.json`) from the Desk card, `cli.mjs confirm` or a
spoken yes/no. Only an escalation with no concrete proposal stops the run with
status `needs_owner` and its question recorded in the run result.

`open_app` resolves the requested name against the installed macOS `.app`
bundles (generic aliases first, then exact or unique fuzzy match) so the helper
opens the real application name instead of inventing one. `deriveAppName` reads
the name after an open verb first; when the goal names no open verb (for example
"calculate 380000+15% with calculator app"), `createJevController` also resolves
explicit `<noun> app`, prepositional and common app-word mentions through
`resolveMacAppName` (`resolveAppName` option on `deriveAppName` and
`createJevController` overrides resolution for tests), so the action opens
Calculator or Mail instead of failing `open_app_name_missing`. When the `tools`
config enables `runShell` (default on, `timeoutMs 15000`, `maxOutputBytes 8192`),
the controller may propose the shell action run_shell; it never executes
without confirmation in `safety.mode: "yolo"` (default): ordinary commands run
unattended and return `last_shell_result`, while only critical commands (`rm`
with recursive/force flags, privilege escalation `sudo`/`doas`, disk formatting
`mkfs`, `diskutil` erase, `dd` to `/dev/*`, power commands `shutdown`/`reboot`/`halt`,
recursive `chmod`/`chown` on root/home) ask once through the confirmation channel
and refuse cleanly when no channel is armed. With `safety.mode: "strict"` the
executor requires a confirmation carrying the exact command and refuses with
shell_confirmation_unavailable when no channel is armed. Commands run non-interactively under
`/bin/sh` with a hard timeout and bounded stdout/stderr, and the next decision
state carries last_shell_result so the model can read the output.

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
before spawning any child (exit 1). `listening` in `voice-status.json` reflects child-reported mic flow (never static true) and expires to false if child liveness stops arriving; `FISH_VOICE_IDLE_DISCONNECT_MS` defaults to 45000 for the controller voice child so an idle paid Fish session closes while local mic capture keeps listening and wakes on speech; speaker matching uses `speakerPcm` without silence padding and `FISH_VOICE_SPK_MIN_DURATION_SEC` default 0.8; child `fatal` messages set `lastReply` to `Voice error: ...` on the Desk card and print a `voice_error` line in the pane. `--no-keep` asks the driver to release
a stopped session target when the session supports it; the default leaves
launched windows open. `live status` prints helper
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
and `voice-status.json` files. `daemon-state.json` persists the active run and
the last settled run (lastRun) so a restarted daemon keeps the Desk `Last run`
summary and a fresh snapshot carries `lastRun` alongside `activeRun`.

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

| method and path           | purpose                                                                                                                                                                                                       |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /v1/snapshot`        | status, activeRun, lastRun, queue, pendingConfirm, voice, chat, `eventsCursor: { lastSeq, oldestSeq }`                                                                                                        |
| `GET /v1/chat`            | `chat` snapshot (`messages`, active run summary)                                                                                                                                                              |
| `POST /v1/chat`           | `{ text, mode? }` with mode `auto`, `chat`, `new`, `steer`, `pause`, `resume` or `stop`; returns `{ ok, result }` and emits `chat.message` SSE events                                                         |
| `GET /v1/events`          | SSE envelopes; `?since=<seq>` or `Last-Event-ID` replay; `resync` notices; heartbeat comment every 15 s                                                                                                       |
| `POST /v1/goals`          | `{ text, mode, source }` with mode `new`, `steer`, `pause`, `resume` or `stop`; `new` queues (`202`) when a run is active                                                                                     |
| `POST /v1/confirm`        | `{ confirmId?, decision: "allow" \| "deny" }` through `answerConfirm`; refusals answer `409` with the reason                                                                                                  |
| `POST /v1/voice/start`    | lazily creates and owns the single voice driver (`200` with `alreadyRunning` when one is active, `409` voice_owner_busy when another voice child runs, `400` with a safe preflight reason on failure)         |
| `POST /v1/voice/stop`     | shuts the daemon-owned voice driver down cleanly and clears it (`200` with `alreadyStopped` when none is active)                                                                                              |
| `GET /v1/status`          | status snapshot with the additive `daemon` block                                                                                                                                                              |
| `POST /v1/session`        | token in body, sets the HttpOnly session cookie                                                                                                                                                               |
| `GET /` + assets          | static Desk (`/app.js`, `/style.css`, `/reducer.mjs`, `/desk/*`), no data access                                                                                                                              |
| `GET /v1/desk/state`      | Skydive Cockpit snapshot: real `status`, `activeRun`, `lastRun`, `pendingConfirm`, `mission`, `telemetry`, `events` (last 200) and `capabilities`                                                             |
| `GET /v1/desk/events`     | Skydive Cockpit SSE stream; `?after=<seq>` or `Last-Event-ID` replays the retained desk ring, live events follow, heartbeat every 15 s, max 16 clients                                                        |
| `GET /v1/desk/screen.jpg` | live screen frame (`no-store`): proxies `GET /v1/game/frame.jpg` when the game infra answers, else captures via the existing ScreenCaptureKit capture path; returns 503 JSON when screen recording is missing |
| `GET /cockpit`            | static Skydive Cockpit (`/cockpit.html`, `/cockpit.css`, `/cockpit.js`) with the run plan tree, live screen canvas and overlays, telemetry, confirm card and real controls                                    |

Events carry the fixed envelope `{ v: 1, seq, at, runId, type, payload }`. `seq` is
monotonic across daemon restarts. SSE frames are default message events (`id: <seq>`

- `data: <envelope JSON>`), so `EventSource.onmessage` receives everything. A slow
  subscriber (queue over `events.clientQueue`) has its queue reset, its drops counted
  and one `resync` envelope (`reason: "slow_client"`) queued; a cursor behind the
  retention floor or ahead of the daemon gets one `resync` envelope
  (`reason: "replay_gap"`) whose `seq` equals the current head and which is never
  appended to the log. The client answers a `resync`
  by re-fetching `GET /v1/snapshot`; replay never fabricates missed deltas.

Skydive Cockpit: open `http://127.0.0.1:8792/cockpit` (the existing Desk stays at `/` and links to it). The Cockpit uses the dark flight-deck palette with a daylight toggle, a three-column layout that collapses to one column at phone width, and a live screen canvas with coordinate grid, target box, click ripples and keycap overlays. It polls `/v1/desk/screen.jpg` at up to 5 fps while the run is active (1 fps idle, paused when the tab is hidden), subscribes to `/v1/desk/events`, and pulls derived mission and telemetry from `/v1/desk/state`. Controls call real routes only: Start mission (`POST /v1/goals` mode `new`), Pause/Resume (`mode` `pause`/`resume`), Stop (`mode` `stop`, followed by a best-effort `POST /v1/game/release`), Steer (`mode` `steer`), Allow once/Deny on the critical confirmation card (`POST /v1/confirm`), and the game strip (`GET /v1/game/skills` polled every 2 s; Stop skill and Release keys disabled with a tooltip until `/v1/game/skills` answers). The Cockpit never fabricates an active run: when idle it shows `Idle / Ready to start mission` and the last run summary when one exists.

Voice management: the daemon owns at most one voice driver but never starts it
at boot. `POST /v1/voice/start` first runs a read-only process scan for another
voice child (fish-realtime-voice.mjs or local-voice-client.mjs) and refuses with
`409` voice_owner_busy and its pids when one runs; a missing key or other
preflight failure answers `400` with a safe reason and no secret values. The
driver resolves its directories with `resolveVoiceDir`, uses the same shared
chat brain and the same supervisor active slot as Desk and CLI runs so voice
goals emit `run.started`/`run.settled` and write the same audit files, and
publishes `voice.state` bus events on start, stop, driver transitions and a 2 s
interval while active. `snapshot().voice` merges the persisted status with the
live driver status and `managedByDaemon: true`; with no driver it reports
`running: false`, `listening: false`, `managedByDaemon: false` so a stale
`voice-status.json` from an earlier day never shows voice as active.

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
asset guards, and the `textQuestion` / `holdQuestion` flags (both `false`; opt-in
free-text `text` question and `hold_ms` key-hold question), the executor section
(`enabled`, `confirmationTtlMs`, `auditDir`, `auditTypedText`, `refusalCodes`,
`dryRunSender`), the `loop` section (`maxSteps 40`, `maxConsecutiveRefusals 4`),
the `tools` section (`runShell` with `enabled true`, `timeoutMs 15000`,
`maxOutputBytes 8192`), the `planner` section (mode `adaptive`, model
`qwen3-vl-235b-a22b`, fallback `qwen-3-8-flash`, `maxTokens 1536`, `timeoutMs`
25000, `captureMaxEdge 1280`, `jpegQuality 75`, sequence and adaptive-assist
budgets), the `voice` section (`clientPath null`, `idleDisconnectMs 45000`,
`speakerMinDurationSec 0.8`, mode `pipeline`, `acks "minimal"`, `startChime true`,
`bargeIn false`, `bargeInOwnerOnly true`, `aec true`, `brain` and `speechHttp`
blocks, `asr`, `tts`, `realtime`), the `confirm` section (`stateDir "controller"`,
resolved under the braid home), the `live` section (`enabled false`,
`captureMaxEdge 640`, `jpegQuality 60`, `axMaxDepth`, `axMaxNodes`,
`ocrFallbackBelow`, disabled by default; 640x400 is the proven capture size because
larger captures hit the upstream token budget and return HTTP 400), the `capsule`
section (`enabled false`, `pollMs 800`, `position "top-center"`, `theme "system"`,
`maxWidth 460`, `bubbleTtlMs 6000`), the `overlay` section (`enabled false`,
`position "top-center"`, `cursorTrails true`, `clickRipples true`,
`keystrokeHud true`, `keyHudPosition "bottom-center"`, `showGoal true`,
`showModelTag true`, `durationMs 1800`, `trailDurationMs 900`,
`privacyMask true`; the Skydive-style presentation HUD, see DESIGN.md), the
`daemon` section (`enabled false`,
`host "127.0.0.1"`, `port 8792`, `tokenFile null`; `host` accepts only
`127.0.0.1` or `::1` and every other host fails validation) and the `events`
section (`ring 2000`, `maxBytes 4194304`, `clientQueue 256`, `heartbeatMs`
15000), and the `game` section (`enabled true`, `streamFps 8`,
`keyWatchdogMs 3000`, `maxConcurrentSkills 2`; `enabled false` returns 503
from `/v1/game/*`). A legacy `games` section in an existing config file is
ignored and stripped silently rather than rejected. Unknown keys warn;
wrong types or out-of-range values fail naming the key path. `JEV_CONTROLLER_*`
environment variables override thresholds, timeouts, OCR mode/languages/persistent, the
provider pin, `JEV_CONTROLLER_LIVE_ENABLED`, `JEV_CONTROLLER_LOOP_MAX_STEPS`,
`JEV_CONTROLLER_DAEMON_ENABLED`, `JEV_CONTROLLER_DAEMON_HOST`,
`JEV_CONTROLLER_DAEMON_PORT`, `JEV_CONTROLLER_DAEMON_TOKEN_FILE` and the
`JEV_CONTROLLER_EVENTS_RING` / `_MAX_BYTES` / `_CLIENT_QUEUE` / `_HEARTBEAT_MS`
fields. See `DESIGN.md` for the full table.

## Game infrastructure

`game-agent.swift` is one long-lived NDJSON process per controller: it captures
the target window on a background timer (default 100 ms, minimum 50 ms), caches
one RGBA buffer, and answers `frame` with luma, JPEG or RGBA bytes in-process
and without spawning Swift helpers per call. Input ops cover `key_down`,
`key_up`, `key_tap`, `mouse_down`, `mouse_up`, `move_to`, `relative_move`
(sets cursor delta and mouse event delta fields) and interpolated `drag`. Held
keys are tracked and released on `stop_stream`, `panic_release`, stdin EOF and
an input-silence watchdog (default 3000 ms). Mouse events in `input.swift` and
`game-agent.swift` use an explicit `hidSystemState` event source and carry
`deltaX`/`deltaY` fields on every move so SDL2 and DOSBox-X accept clicks and
update their internal cursor position; `click_point` and `click_element` also
accept `holdMs` (clamped 60..1000 ms) and `doubleClick`.

`game-skills.mjs` runs fire-and-forget skills (`key_macro`, `hold_drive`,
`tile_sequence`, `box_drag_select`) asynchronously with bounded concurrency
(default 2), cancellation, progress and telemetry. Game offsets come from the
caller profile, never hardcoded coordinates.

Daemon routes under `/v1/game/*` (same loopback origin and bearer/cookie auth
as the rest of `/v1`): `POST /v1/game/target`, `GET /v1/game/frame` (JSON
base64), `GET /v1/game/frame.jpg` (binary JPEG with `X-Width`, `X-Height` and
`X-Bounds`), `GET /v1/game/frames.mjpeg` (at most 3 concurrent clients),
`POST /v1/game/skill`, `GET /v1/game/skill?id=...`, `POST /v1/game/skill/stop`,
`GET /v1/game/skills` and `POST /v1/game/release`.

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
cursors, heartbeats) and the Desk reducer, the planner router/schema/transport/done verifier and live-planner composition, the launch_binary intent and adapter, sequence runner, thin-text OCR match, keyboard-layout type map, non-pressable click fallback, and the speech-http turn client/spend ledger. Daemon tests inject a fake session
runner and use temporary state dirs and port 0. No test touches
the network, a real screen or a live input event.
