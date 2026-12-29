<!-- status: current -->

# Changelog

Curated release notes, newest first. This replaces the earlier auto-generated
per-commit dump (5.5k lines). The commit-by-commit record lives in git — the
public `main` is one consolidated commit since the 2026-10-12 consolidation;
the per-iteration series it replaces is archived locally (see "Repository
history" below). Milestones before the 2026-08-29 monorepo snapshot are
summarized below without per-commit references. Deep narrative history is in
[`packages/core/docs/HISTORY.md`](packages/core/docs/HISTORY.md).

Two tag roles, one namespace per package. The namespaces are enforced by
`packages/core/scripts/tag-prerelease.mjs` and `check-release.mjs`: core owns
the bare `v`, every sibling owns `<workspace>-v*`, so a tag names its package
and a tag on one line cannot block another.

- **Core** — legacy `v0.1.1 … v0.39.0`, then the `0.40.0` line: iteration tags
  `v0.40.0-main.N` (package.json `0.40.0-main.N`), release tag `v0.40.0`
  (package.json `0.40.0`). Ordering: `v0.39.0 < v0.40.0-main.1 < v0.40.0`.
- **Providers** — `1.0.x` line; iteration tags `providers-v1.0.x-main.N`,
  release tag `providers-v1.0.x`.
- **Telegram** — `0.1.x` line; iteration tags `telegram-v0.1.x-main.N`,
  release tag `telegram-v0.1.x`.
- **Skills** — `0.2.x` line; iteration tags `skills-v0.2.x-main.N`, release tag
  `skills-v0.2.x`.
- **Contrib** — `0.1.x` line; iteration tags `contrib-v0.1.x-main.N`, release
  tag `contrib-v0.1.x`.

Nothing is retagged retroactively. The legacy core names (`v0.1.4`, `v0.2.0` …)
stay core history and no longer occupy a sibling's release name: past a bare
`v`, the tag path reads only the package's own namespace.

## Repository history

`main` is a linear history above the tag line described above; `git rev-list --count main` states how
many commits it holds.

Two rewrites are visible to anyone holding an older clone, and both preserved content byte for byte:

- the 2026-10-12 consolidation replaced the per-iteration series (380 commits) with one consolidated
  commit; that series is kept outside this repository, in a local-only ref
  (`refs/archive/main-pre-squash`) plus an all-refs bundle, so a public clone has the consolidated line
  only;
- the 2026-10-29 subject rewrite changed 16 commit messages and nothing else: the generated
  `Merge branch '<internal branch name>'` subjects became the subject of the commit that landed, and two
  older hand-written subjects lost a prefix. Every tree hash is unchanged and the tags were re-pointed,
  so fetching this history can report a forced update. Packed artifacts from releases before it name a
  `build-info` commit from the old history, and that commit no longer resolves here.

This file and [`packages/core/docs/HISTORY.md`](packages/core/docs/HISTORY.md) are the reader-facing
record; the tag scheme above applies unchanged.

---

## Core 0.56.4: compaction cooldown, quiet summarizer thinking switch, connect timeout and offload retention (2026-12-29)

Four targeted reliability fixes from the high-load self-review. Native `threshold` compactions below 85% context usage now defer for a 5-minute cooldown after the last landed compaction (`BRAID_AUTO_COMPACT_MIN_INTERVAL_MS` overrides, 0 disables) when no retry cycle is active, closing the 36-69s re-compaction loop where pi-core's update prompt kept appending to a growing prior summary. Overflow recovery, manual `/compact` and critical usage above 85% are never deferred, and the skip is tagged `cancelSource: "extension"` so the no-progress fail-safe ignores it.

Summarizer thinking-off now switches `agent.state.thinkingLevel` in memory without appending `thinking_level_change` entries to the session branch (two fewer transcript nodes per native compaction, and no transcript left at `off` if the process dies mid-summarization). The polyfill extension re-applies pi-core's global `EnvHttpProxyAgent` with `connect.timeout` set to 25s instead of undici's 10s default on `session_start` (`httpConnectTimeoutMs` setting or `BRAID_HTTP_CONNECT_TIMEOUT_MS` override, 0 disables), leaving `globalThis.fetch` and proxy handling untouched. Context-manager gains a rate-limited offload retention sweep (14-day default TTL via `BRAID_OFFLOAD_TTL_DAYS`, 0 disables, at most once per 6 hours via a stamp file): it removes only unreferenced `.txt` regular files in immediate session directories, never follows symlinks, and protects files referenced by the live branch or session logs from the last 7 days.

---

## Contrib 0.16.3: adaptive controller verification, gateway schema limits and bounded pause recovery (2026-12-29)

Fixes the root causes behind adaptive-loop stalls on Calculator and DOSBox-X Dune II. Thin-text verification timed out at 2s although warm window OCR takes about 2.1s; defaults are now 6s (`createThinTextVerifier` and `thinTextVerifyTimeoutMs`), so DOS prompts match as `ocr_text_match` instead of `ocr_inconclusive`. `type_text` scopes `pid` and `focusIfNeeded` to the target element or window so typing lands in the intended app rather than the frontmost window, and live `click_element` requests allow coordinate fallback: `input.swift` falls back to the bbox center when AX element resolution fails (`ax_stale_element`), and `click_point` never refuses on a stale `axPath`.

Planner state and string-helper previously dropped the typed payload from `recent_actions` (VLM received empty objects and retyped commands blindly) and string-helper could not read DOS prompt text (it skipped `cd DUNE2` and typed `dune2` at `C:\>`). Loop attempt records now carry `action`, `text`, `chord`, `afterKey` and `command` into `compactRecentActions`; string-helper receives window OCR prompt text and folder-before-program ordering guidance; `type_text` `text_present` no longer matches window-title labels (which made typing `DUNE2` verify against the DOSBox window title and retype into the running game menu).

JEV question `instructions` are capped at 420 characters (gateway rejects lengths above 428 with HTTP 400; the recent-actions and host-tools notes previously pushed `instructions` to ~845 chars and caused `transport_error` on follow-up steps), and HTTP error bodies are surfaced in error detail. `transport_error` assist is exempt from the rich-AX VLM streak budget cap. Standalone live `cli.mjs run` bounds `user_takeover` pause waits (`maxPauseMs` 8s, up to 3 auto-resumes) so a non-interactive run never waits forever for `resume()`, while interactive `loop.run` keeps unbounded pause semantics by default.

---

## Core 0.56.3: parallel CI gates, faster suite imports and a fast developer loop (2026-12-29)

`ci:check` now runs its static gates through `scripts/run-ci-gates.mjs` in a bounded parallel pool, builds core and telegram in parallel, and builds once: `PI_BUILD_DONE=1` lets the core runner skip the redundant rebuild when the chain already ran `build:clean`, while a bench still builds its own manifest. The duplicate close-gate invocation left the chain (both files still run inside the core suite and as `npm run test:close-gate`), providers and telegram suites run in parallel, and `check:ci-chain` reads the coordinator plan so every declared `check:*` script stays reached. `npm run test:fast` adds the developer inner loop: incremental core build, parallel workspace typechecks, static import graph from changed files and the fixed config sanity set.

The settings reader resolves pi's agent directory locally (same `PI_CODING_AGENT_DIR` override, tilde and file URL rules) instead of importing the pi coding agent runtime at module load, and the core runtime suite pool is capped at the machine's own parallelism after a wider pool was measured to inflate fixture durations and time out timing-sensitive tests. Suite fixture startup drops from about 1.5s to about 0.5s and the 454-fixture suite runs in about 3m47s on this 4-core box instead of 5m6s. Full SOLO `npm run ci:check` measured 7m42s against 14m39s before.

---

## Contrib 0.16.2: Skydive-style floating action overlay and parallel contrib tests (2026-12-29)

The controller gains an opt-in presentation overlay: `overlay.swift` renders a borderless click-through, non-activating native HUD from controller telemetry while `overlay.mjs` compiles it into a hash-keyed cache binary, shapes events, and ships `--demo` and `--self-test-coords`. The HUD draws an action card with goal caption, model or `VLM assist` badge and status dot, smoothed cursor trails, click ripples with label chips, drag paths, and a keystroke keycap or typed-text preview HUD. Typed text renders as masked dots for password-like labels and secure text fields when `privacyMask` is on. The loop emits display-only `active`, `action`, `verify` and `idle` events synchronously and never fails control when the overlay is unavailable; the planner prompt carries an `overlay_active` note and the done verifier ignores HUD pixels. `overlay` joins the validated config with `enabled: false`, `run --live --overlay` enables it for one run, and `overlay --demo` previews it without a goal.

Live click_element targets now merge the perception frame's `elementRefs` pressable flag, so a non-pressable row routes through the bbox-center `click_point` fallback (`element_center_point`) instead of failing AX press; previously only injected state elements carried the flag and live System Settings rows returned `ax_press_failed`.

The contrib test chain now runs through `packages/contrib/scripts/run-tests.mjs`, which keeps the same flag groups and explicit file lists, enumerates controller tests explicitly, refuses when a test file is missing from the plan, and runs independent tasks in a bounded pool while serialising the wall-clock-sensitive voice fixtures. The controller package gains `packages/contrib/controller/test/overlay.test.mjs` covering formatting, coordinate conversion, privacy masking, config validation, binary caching, pipe lifecycle and loop event emission.

---

## Providers 1.1.9: parallel provider test runner (2026-12-29)

The provider suite runs through `packages/providers/test/run-tests.mjs`, which pools every `*.test.mjs` file with a per-file temporary directory and process-group cleanup. The same tests and assertions run; only the process scheduling changed.

---

## Telegram 0.3.8: parallel telegram test runner and dist manifest (2026-12-29)

The telegram suite runs through `packages/telegram/test/run-tests.mjs` in a bounded pool, skips its own dist rebuild when the chain already built this tree (`PI_BUILD_DONE=1`), and keeps its tsbuildinfo outside `dist` so the published `files` list ships `dist/` and every declared extension entry.

---

## Core 0.56.2: Windows-safe global npm root, pi lookup and branch deletion (2026-12-28)

Fixes GitHub issue #1 (reported by sayoub): on Windows `execSync` runs through `cmd.exe`, where POSIX redirection and the `true` command do not exist. Global npm root lookup now runs `npm root -g` with stderr ignored through stdio options so it returns the global root and prints nothing on failure; running `pi` lookup uses `where pi` on Windows and `which pi` on POSIX with stderr ignored and splits `PATH` with `path.delimiter` so Windows drive letters survive (also recognizing `pi.exe` and `pi.cmd` and checking `.bin` paths with either separator); worker branch deletion uses shell-free `execFileSync` argv for `git branch -D`, so branches are actually deleted on Windows while nonexistent branches still fail without throwing. Covered by new unit, temporary-repo and source-guard tests.

---

## Contrib 0.16.1: verified failures drive VLM assist and cleaner type_text extraction (2026-12-28)

In adaptive planner mode the VLM-assist failure streak read `recentActions` from the loop, but loop entries were written once at execution time with status `executed` and never updated when next-frame verification failed (`verified: false`, for example `text_missing`). The assist streak therefore stayed at zero on typed-text failures and JEV repeated bad typing without VLM assistance. `applyVerify` now folds explicit verification failures into the matching `recentActions` entry (setting `status` to `failed` with the verification reason, while `verified` true marks it verified and OCR-inconclusive `verified` null stays neutral), and `computeFailureStreakFromRecentActions` counts `verified === false` items. On the real loop this now triggers VLM assist at `maxFailuresBeforeAssist`. `extractTypedText` also strips a trailing explanatory parenthetical and trailing comma or semicolon from unquoted goal clauses, so a goal clause like `1.15 (digits ...), then ...` produces the literal `1.15` to type instead of typing the instruction words. Covered by a new loop-plus-planner test file and explicit controller regression suites.

---

## Core 0.56.1: summarizing settle-only compaction, clean exit filtering, calmer whispers (2026-12-28)

Supersedes an unpublished 0.56.0 cut with the live-branch density fallback for minimal `getBranch()` harnesses and `SESSION_COMPACT` / `SESSION_TREE` constants.

Automatic context-pressure compaction now queues summarizing compaction only when the session is idle and leaves pi-core native threshold and overflow retries to pi-core instead of cancelling them into manual cuts. Turn-end hygiene stands down when native auto-compaction is enabled and, when native auto-compaction is off, nudges without compacting on `turn_end` and queues idle compaction on next prompt without `triggerTurn`. Explicit `context_compress(action="compact")` is never refused above 70% context (it skips only below 32K tokens), and near-duplicate pressure advice recommends summarizing compaction over raw `slide`.

Spans beyond the 16-chunk summarizer budget now summarize a bounded prefix while leaving unsummarized entries live from the new boundary, and deterministic fallbacks build per-message extracts of user goals, tool calls and outcomes while carrying the prior summary instead of blind sliding cuts. Idle compaction dispatch is single-flight with a bounded auto-arm cooldown, and every compaction path populates `details.readFiles` and `details.modifiedFiles` so instruction-file re-injection keeps its file record. Chunked summaries prefer the configured `utilityModel` role when set and retry on the session model on failure, keeping `reasoning` off.

Tool-failure tracking now separates plain non-zero shell exit codes (such as `grep` exit 1 or a failing test command) from real tool errors: shell exit codes increment their own `commandExitNonzero` counter and never feed `errorRate` or the error streak, degradation windows skip entries without tool output and enforce a minimum sample size, and recovery requires sustained clean intervals. Auto-recovery messages park without waking idle turns, require a sustained degraded window and cooldown, and no longer suggest `finalize()` or write `Performance recovered to healthy` into model context. Empty-completion warnings ignore `error` and `aborted` turns. API-error whispers have a single owner that ignores synthetic model-fallback retry text and never suggests `memory_store`; duplicate and density/rotation/drift nudges now measure live post-compaction entries, park without waking idle sessions and never present `finalize()` as context relief; delayed heartbeat batches render one summary header.

---

## Contrib 0.16.0: JEV-primary planner with VLM assist, launch and sequence, and voice modes (2026-12-28)

Controller gains a top-level `planner` config section (`mode: "adaptive"` by default: JEV stays primary and a sighted VLM planner assists on thin AX screens, grid fallback, owner-question/cancellation-free recovery reasons or repeated execution failures; `"jev"` and `"generative"` modes also supported). Both live entry points compose `createLivePlannerDecide` around JEV: the 13-action planner schema validates and normalizes coordinates and bounds, fresh-screenshot `done` verification rejects publisher splash logos and loading screens (rejected `done` returns to perceive with recovery context and escalates to the owner after four rejections), VLM transport or schema failure falls back to JEV on the same frame, and hard safety-floor refusals escalate without offering a non-working Allow button.

New planner `launch_binary` action validates binary, `args` (up to 32 strings) and `cwd`, always asks the owner through the confirmation channel (preview `Run binary: ...? Allow?`, refused when no channel is armed, `args` string arrays preserved on disk), and enforces a hard floor refusing shells and `sudo`/`dd`/`diskutil`/`launchctl` even after owner Allow using argv `spawn` with `shell: false`. `sequence` (`key`, `type_text`, `wait` sub-steps) and `wait` run through `runSequence` with <=50 ms abort slices and per-sub-step safety floor. Keyboard typing in `adapters/input.swift` maps layout characters via UCKeyTranslate physical keycodes and shift, falling back to Unicode events for characters outside the active layout (such as Cyrillic on a US layout). Non-pressable `click_element` targets (`pressable: false`) fall back to bounding-box center `click_point` after safety/stale checks, and live `createExecutor` runs 3-state OCR `verifyThinText` verification (`ocr_text_match`, `typed_text_mismatch`, `ocr_inconclusive`).

Voice defaults and modes: `pipeline` remains primary (`s3-pro` TTS at `latency: "low"`, `fallbackModel: null`, Parakeet local ASR, `acks: "minimal"` and `startChime: true` local earcon, spoken TTS cleaned via `speechFriendly` while Desk `lastReply` keeps full text, and top-level `holdQuestion` opt-in for JEV `hold_ms`). Fish Realtime WebSocket mode (`realtime`) uses an opt-in local micro-USD spend ledger under `<stateDir>/realtime-spend-ledger.json` (`requireKeySpendLimit: false` default), pre-start daily-budget refusal and wall-clock cutoff at remaining budget or session cap; Duplex `live-3` is not shipped because live probes showed it cannot speak Russian. New `voice.brain` section defaults chat brain and route decider calls to `qwen-3-8-flash` with `reasoningEffort: "none"`. New `voice.mode: "speech-http"` with `voice.speechHttp` settings runs a `realtime-1-mini` audio turn client in the parent: the child captures mic audio through VAD, emits 16 kHz `ask_audio` and parallel local Parakeet `shadow_transcript` (turn-id staleness guard on `lastAsk` and fallback to the text pipeline), and the parent streams 24 kHz PCM `play_pcm` chunks to a single shared player. Turns enforce a local micro-USD ledger `<stateDir>/voice-speech-spend.json`, per-minute and audio-duration limits and idle/request timeouts without provider-side limits; `bargeIn` (default `false` across voice modes), `bargeInOwnerOnly` and `aec` (`mic-capture` VoiceProcessing with one automatic non-AEC retry and `aec=on|off` truth reporting) apply across local modes.

---

## Core 0.55.5: dispatch guard verifies prompts without blind Enter (2026-12-26)

`examples/dispatch-guard/` keeps forcing `wait: false` on `herdr_agent prompt`
dispatches, but its `tool_result` hook now only observes and warns: two bounded
probes (`herdr agent get` plus session-file mtime) confirm a running turn or append
a `no keys sent` warning with manual pane-level Enter recovery steps. Automatic
agent-level `send-keys` is removed because it does not submit pi's TUI composer,
can fire on stale `idle` labels, and risks submitting foreign editor content. The
`pane-topology` and `subagent-orchestration` skills and the `workers.mjs` legend
now document the verified sequence: short pointer prompt (at most ~900 characters
naming a brief file), one sequential `herdr_pane` `send_keys` Enter on the pane ID,
and confirmation through the session `.jsonl` rather than a lone `idle` label.

The cross-process owner-token lock (`owner-lock`) now serializes acquire,
stale reclaim, release and heartbeat inside an atomic `mkdir` guard directory
and publishes whole records via hard link, closing a stale-reclaim race where
moving a fresh winner's lock aside let a second contender acquire.

---

## Contrib 0.11.0: AX-scoped controller actions, text chat lane, and controller voice brain (2026-12-26)

Controller perception can target one running application by `--pid` or `--app`
without activating it, and `click_element` uses `AXPress` through a side-channel
`elementRefs` map with no cursor movement and fail-closed stale-element handling.
The controller daemon and standalone Desk gain a text conversation lane
(`POST`/`GET /v1/chat`, `chat.message` SSE events, and `cli.mjs chat` / `node
controller/conversation.mjs`) sharing the new `chat-brain.mjs` answerer with the
voice driver. Controller voice runs its child in a single-brain controller mode:
one ask per caller turn, verbatim parent replies, followup persistence across
reconnects, no 180 s session-cap speech blackout by default (credit floor and
daily budget guards remain on), and chat-versus-desktop intent routing instead of
spawning desktop runs or blind steering for conversational questions.

## Telegram 0.3.7: load the prebuilt dist extension entry (2026-12-26)

`pi.extensions` now points to `./dist/index.js` and `dist/` ships in the package,
so pi loads the prebuilt extension instead of transpiling TypeScript sources at
startup.

## Core 0.55.4: load braid's extension from prebuilt dist on startup (2026-12-26)

`pi.extensions` now points to `./dist/index.js` instead of `./src/index.ts` so pi
loads the prebuilt extension bundle rather than re-transpiling braid's TypeScript
source tree through jiti on every start. Root build and test scripts build the
telegram workspace alongside core so pack-closure checks hold on fresh checkouts.

## Contrib 0.10.0: controller daemon and Desk, loop recovery, and a local RU+EN voice child (2026-12-26)

The controller gained a loopback daemon, an event bus and a standalone Desk console;
the voice seat gained a local non-Fish child (`packages/contrib/voice/local-voice-client.mjs`,
sherpa-onnx Whisper + silero VAD + resident piper, spoken over the existing child IPC)
and no longer requires `FISH_API_KEY` when `FISH_VOICE_CLIENT` names a local client. The
controller loop escalates instead of re-perceiving an unchanged screen until `maxSteps`
(new `thresholds.rePerceiveLimit` setting, default 3), and a model-chosen `ask` becomes
a real escalation carrying its question instead of an `ask_not_executable` refusal.
Voice capture, speaker identity and the Fish credit guard were hardened.

## Providers 1.1.8: an exhausted ring fails retryably (2026-12-26)

An exhausted key ring now returns a retryable failure without a sentinel key entry
instead of a hard error.

## Core 0.55.3: atomic guards for shared state, owner-scoped timers, bounded archive retries (2026-12-26)

Shared state paths that raced under long-running seats now serialize behind one owner-lock
guard (chain-lock mutations, memory/state stores, worker close/crud/lock paths). Babysit
timer records are owner-scoped and pruned; scratchpad state and learnings whispers are
isolated per session; the chunked archive summarizer retries and bounds a failed chunk
instead of dropping the whole range, and its recovery helpers moved into their own module
(`compaction-chunked-recovery.ts`) to stay under the file-size cap.

## Core 0.53.2: the seat named itself from the one file that already knew (2026-12-02)

Every message this process sends over Telegram opened with `unknown role`, and had since the field was
added. The header read one observation, the `BRAID_SESSION_ROLE` marker, and a seat is never launched
with one: the owner's own conversation therefore carried `unknown role (oracle)` on every line while a
file on the same machine named that very pid as the holder of the channel.

The role now has two observations, strongest first. The marker still decides wherever it exists,
including its current shape for a value this build does not know; only an absent marker lets the
poller lock speak, and only when its record parses and names this process's pid. A missing,
unreadable, truncated, malformed or foreign lock observes nothing and leaves the field exactly as an
absent marker left it, and the read throws nothing: the line is attached to every outbound message and
must not be able to fail a send. The lock's path arrives from the caller, which resolves it the way
the poller does, so a fixture supplies its own and `poller-lock.ts` keeps sole ownership of writing it.

One fix, no new tool, flag, setting or default: the bump is a patch.

## Core 0.53.1: three signals that described their own state wrongly (2026-11-30)

`run`, `filter`, `sink` and `feed` flagged any exit code but 0 as a tool error, so a failing test
suite read to the agent as a broken tool: the same signal a timeout or a refused argument produces,
and a reason to reach back for the shell. A program that returned a status is a result whatever that
status is; the error flag now stays for the tool not delivering one, a spawn error, a timeout, an
abort or a signal the program did not choose. The rule lived in four copies and now lives once, in
`run-tool/run.ts`, which the four import.

`session ask` printed the index's staleness under the hits, so a ranking built over a month-old
corpus read as an answer about this week. The drift was also counted over every session file on disk
while the loaded shard covered one project: a one-project index built seconds earlier reported 3,138
of 4,221 files as drift, which is the whole of the other 499 projects. Drift now walks the population
the loaded shards claim, and the verb refuses above one exported bound (`ASK_STALE_REFUSAL_FILES`,
100 session files) with the drift, the build time and a rebuild command. At or below it the first
line of the answer names the build time, how many files are newer and the newest of them.

`scratchpad` resolved a reference by exact id or exact text, so a reader who quoted a fragment of a
long row was told the row did not exist while it sat in the list. Resolution is one shared rule in
`utils.ts`: exact id, then exact normalized text, then a unique substring. An ambiguous fragment
changes nothing and lists every candidate by id with the first sixty characters of its text; a
fragment that matches nothing keeps the wording each action already used. `mark_done`'s own
comparison and `remove_constraint`'s id-or-description match fold into the same resolver.

Three fixes and no new tool, flag, setting or default: the bump is a patch.

## Core 0.53.0: three argv tools close the pipe, the redirect and the hand-off (2026-11-26)

A census of 121,097 bash calls over 60 days found three shapes no tool held: filtering a producer's
stream (22,013 calls, 18.2%), redirecting one into a file (19,308, 15.9%), and feeding one program's
stdout into another (17,844, 14.7%). `run` covered the bare command, the heredoc and the output cap,
so a model that wanted any of those three had to build a shell string, which is the surface the argv
tools exist to keep closed.

`filter` runs `head`, `tail`, `grep` or `wc -l` over a producer in-process. `sink` writes stdout,
stderr or both to files and reports each path with its byte count. `feed` passes one argv program's
bytes into another's stdin with no shell between them. Each takes argv arrays, refuses the same five
operators `run` refuses, and names the element it refused: `argv[1]` for a single-stage call,
`from[1]` or `to[1]` for a `feed` stage. `feed` hands bytes, not text; a UTF-8 round trip over a
one-mebibyte payload changes its digest, and the fixture reddens on exactly that.

The cap, the capture pipeline and the offload remain one implementation, in `run-tool/run.ts`, and
all four tools call it; the destructive-verb guard remains one verb set in
`lib/tools/workspace-guard.ts`, reached through the same `findRefusal`. The fixture at
`packages/core/test/runtime/core/test-argv-tools.mjs` compares each tool against the shell form it
replaces in the same directory, byte for byte where bytes can be equal and by the integer where they
cannot (`wc -l` pads its count to eight columns in BSD, so the count and the whitespace are asserted
separately).

## Core 0.52.0: a close can record the gate that failed, and resolves it where it ran (2026-11-24)

Two of the five predicates that judge a recorded gate row judged the row, not the check. Predicate (d)
refused every non-zero exit under a completed outcome, so the one row that proves a check can refuse —
a planted control — was the row a close would not store; it had to be described in prose, in a commit
message or a summary, where nothing downstream reads it and the register cannot tell a close whose
gates were proven able to fail from one whose gates were never tried. Predicate (b) resolved the first
token from the orchestrator's own directory, so a worker's `./native/build/<binary>` was refused
after running exactly as written, and the workaround was an absolute path under `/tmp` that a later
reader cannot re-run.

A gate row now carries `expect?: "pass" | "fail"`, defaulting to pass. Under a completed outcome a
fail row's non-zero exit is accepted and stored with the code it produced, its zero exit is refused
with a detail saying the falsifier proves nothing, and a row that declares nothing or declares pass
keeps today's refusal and today's detail string character for character. The value is shape-checked
where `stamp` is checked, so an unreadable expectation is refused before any write instead of
silently reading as pass, and predicates (a), (b), (c) and (e) judge a falsifier as the command it
is. Predicate (b) resolves in the directory the command ran in and names that directory when the
token does not resolve there; with no recorded cwd it keeps this process's look-up, and a directory
that no longer exists is named rather than swallowed.

Both rules are judged against recorded instances each predicate must refuse and against their honest
forms, so a rule that stopped refusing anything fails its own case. The (d) census and its date range were recorded at the time, and the seat
observed the (b) defect on a real close before the fix: a gate row naming
`./native/build/digmo-tract-test` was refused for not resolving, in a worktree where it resolved.

## Core 0.51.3: a wake re-derives its fact before it wakes the seat (2026-11-24)

The orchestrator arms a single-fire timer when a live worker has no standing timer whose reason names
it, and the wake carries what that check returned at arm time. Checkpoint timers are single-shot, so
every fire leaves its worker uncovered for one turn, and the device armed a cadence whose sentence was
already false when it landed: in one evening eight wakes arrived between two and six minutes after the
seat had armed its own checkpoint naming the same worker, each costing a turn that had nothing to do.
The settle-time withdrawal cannot close the gap, because the stranded cadence fires before the next
settle withdraws it.

`scheduleTimer` now takes an optional fire-time predicate. It is consulted inside `fireTimer` and in
both redelivery paths, after the store's own bookkeeping and before any text is built. A refusal
withholds the wake, writes one line at the fire's own level, and completes the fire with nothing
retried; a predicate that throws delivers and logs the throw, because a callback that cannot answer
has not shown the wake false. The orchestrator's cadence answers by re-deriving coverage through the
same function its arm path uses, so the two cannot disagree. A timer armed without a predicate takes
the path it always took, and a timer recovered after a restart carries none, since a closure cannot be
persisted.

The reproduction drives the whole stack in one process and fails on the unpatched tree in five of nine
cases, with the four positive controls green there and here: a cadence nobody covers still fires with
its reason, and a parked redelivery still lands when nothing names the worker.

## Core 0.51.2: a compaction boundary never moves behind the one it supersedes (2026-11-22)

A session that compacts successfully can come out of it with a larger context than it went in with. pi projects a session
to its last compaction entry and then every entry from that entry's `firstKeptEntryId` forward, so a compaction that writes
its boundary in front of the previous compaction's boundary hands back every message the previous one had folded. One seat's
session carried 28 compactions, 25 of which wrote a boundary behind the previous compaction entry; the last of them moved the
boundary from entry 6597 to entry 101, and the live set went from 441 messages to 5082, from 168 462 tokens before that
compaction to 583 671 in the next request.

That is also what turned a slow session into a dead one. The next span was 5256 entries, the bounded summarizer plans at most
960 messages, and its over-count refusal carried no failure class, so the controller fell through to pi-core's single
unbounded summarizer, which length-stopped against the model's output limit, which armed the bounded recovery, which met the
same span again: 87 cycles. The refusal now carries `summary-cap`, which is the class that makes the never-fall-through
route reachable, and every boundary write (archive range, slide window, coalesced slide, deterministic cut, high-context
cut, summary-cap recovery) is floored at the previous compaction's own `firstKeptEntryId` and carries that compaction's
summary forward under a labelled line, so a superseded compaction's context is not lost with its entry.

The floor is the anchor and not the compaction entry's index, and that distinction is the defect the first cut shipped: a
boundary at the entry drops the entries between the anchor and the entry, which were live and which nothing summarizes.
Measured on the same session: the entry floor drops 2585 live messages across its seven behind-anchor compactions (the last
row 441 to 288), the anchor floor drops none. `test-compaction-boundary-monotonic.mjs` holds the shape with a fixture whose
anchor sits strictly before its own entry, and asserts live-before equals live-after rather than merely not growing.
Reverting the clamp reddens 17 assertions; reverting the floor from the anchor to the entry reddens 15.

## Core 0.51.1: a close is attributed on a filesystem that records whole seconds, and 0.51.0's content is in the ledger (2026-11-22)

0.51.0 was tagged and pushed, and its publish stopped at the first gate: `check-release-content` refused it because the
release commit carried no ledger entry, so nothing had recorded which files the version was. The gap is in the ritual, not
in the gate: `release:content:record` belongs in the release commit, and the 0.51.0 entry is written now, from a worktree at
the tag, so the ledger tells the truth about a tag that exists even though nothing was published under it.

CI then failed a case that passes on an APFS disk: a legacy row closed by the session that admitted it reported no closer.
The mechanism is a timestamp, measured rather than guessed: `findClosingCall` kept a session file only when its mtime was at
or after the row's spawn, and the derivation gave the right answer only on a filesystem that records sub-second times. Give
the fixture's session a whole-second mtime, as ext4 with small inodes and several overlay filesystems do, and two of the
eleven cases fail with the same null closer CI reported; the fixture now holds that shape as a case of its own, and the
rule absorbs the granularity with the skew the call timestamps already use. A second case holds the other end: a session
file written ten minutes before the row spawned is still skipped, so the tolerance is bounded rather than open. Reverting
the tolerance alone reddens the coarse case and nothing else.

## Core 0.51.0: a governed line may not state a number no entry proves, and the surface record follows pi 1.6.0 (2026-11-22)

The documentation check had a hole in the shape of a sentence. `check-source-claims` proved that every number an entry
captures appears where the entry says it does, and said nothing about numbers written outside any entry: a doc line could
carry a figure invented yesterday, a count from another checkout, or a round number chosen to sound measured, and the
checker stayed silent because no entry claimed it. `19dfe13` closes that by refusing any digit run on a governed line
that falls outside the union of the spans the entries prove, and the refusal names the number, the line, and the two
repairs: enrol it with an entry of its own, or keep it off the governed line. The census reads numerals and exempts none,
so a digit inside an identifier is refused like a count, while a number written as a word is still read as a value when an
entry captures it. Sixteen runtime cases hold the gate, four of which redden the moment the rule is disabled.

The journal learned to file a closure it cannot re-derive instead of failing on it (`fee108d`): a closure that cites a path
living in another checkout is a true record of a closure, not a broken one, so `check-journal` declares it and reports the
declaration rather than turning the whole digest red.

The surface record moved to pi-core 1.6.0 (`0c837ce`). The release changed exactly four things braid names: three `render()`
methods on `SettingsList`, `Text` and `Container` now return `readonly string[]`, `registerMarkdownTransformer` gained an
optional options argument, and `Container.mouseLayout` is gone. Braid's only custom component returns a fresh array per
render and no braid code names `mouseLayout` <!-- doc-ref-exempt: the member pi 1.6.0 removed, named as the change itself -->, so the record moved by the three signatures pi changed and the typecheck
and the full chain agree with it. `pi-surface.json` now states 29 surfaces and 82 symbols against 1.6.0 with every recorded signature unchanged, and
`check-pi-surface` is the command that prints that line; it is the form in which a future upgrade can be refused rather
than discovered.

## Core 0.50.1: a babysit cadence stops naming workers that have closed (2026-11-21)

A timer was armed once with a sentence naming every uncovered worker and then left to recur. The sentence stayed true
for at most three minutes and then became a lie, delivered every five minutes for hours: nine wakes in four minutes
naming three workers that had already closed, four such cadences alive at once, and a delivery at 05:19 that said "no
timer naming them" about a timer the seat had armed 194 seconds earlier.

The measurement that changed the diagnosis: the matcher was never wrong. Every cadence was armed while the session
held no timer naming its workers; the seat armed its own timer 72 to 105 seconds later and the store says so. `pending`
is read once, at the turn end, and `scheduleTimer` freezes the reason, so the one fact that could contradict the
sentence is never consulted again while the cadence lives.

`43e67f4` arms it once (`recurring: false`), re-derives the uncovered set at the next turn end, and withdraws any
babysit timer whose reason names a worker the registry no longer holds open, reporting the withdrawal. Seven cases in
`test-babysit-cadence.mjs`, including the half a withdraw-everything implementation would fail: a timer naming a live
worker survives a turn end untouched.

## Core 0.50.0: the rules the fleet kept in its head are now instruments (2026-11-21)

Two constraints were written in memory, repeated in briefs, and violated whenever two things happened at once. Both
are now mechanisms, and one gate stopped believing a row it never re-ran.

**One full chain at a time** (`38aec2c`). `packages/core/scripts/chain-lock.mjs` holds a lock at
`~/.pi/agent/braid/locks/full-chain.lock` with the holder's pid, host, start time, reason and command; `acquire` refuses
a second caller and names the holder with its age; `release` is refused to anyone but the holder or a dead pid; a lock
whose process is gone is reclaimed and named as stale. `ci:check` acquires it first and releases it in a trap, so a
caller that forgets the instrument still cannot run two chains at once. Measured live before the merge: free, held for
the chain's duration, free after a green run. Twenty-one cases in `test-chain-lock.mjs`, including two spawned children
racing where exactly one wins. The failure it replaces is on record: four chains at once drove this box to a load
average of 36, and an earlier night to 110.

**A worker may not close its own row** (`0df46fd`). Observed twice in one night: a worker ran `close-worker` naming
itself, supplied its own gate rows, and the registry recorded `status: completed`. The handler now resolves the caller
and refuses when the caller is the worker the row names, and every accepted closure stamps `closedBy {kind, pid, at}`.
A row closed without that stamp reports as `closed-unverified` — which is what the two rows from that night now say,
including one whose gates array is empty while a checkpoint claims the result block was verified. Eleven cases in
`test-close-attribution.mjs`, with the honest half covered too: a seat closing another worker's row still succeeds and
stamps `seat`.

**The gates stop believing their own input** (`3a36ec2`). `adversarial-instruments.mjs` found `check-result` passing a
gate row whose command exits 1, because claim-row parity compares two fields the same worker wrote, and because it cited
a `gate-sampler.mjs` that does not exist anywhere in the tree. The gate now warns when the sampler is absent, naming the
path and saying no row's exit was re-run; two refusals (`no assistant messages in session`, `no result-schema JSON block`)
now name the session they are about; and `check-regressions` refuses a baseline whose `fixtures` array is empty instead
of comparing nothing and printing OK. `check:journal` joins the chain, and the tracked journal's five legacy rows are
declared by seq with a reason each, so a sixth fails while the five stay visible. After the change the adversarial run
reads 27 cases, 25 pass, 2 fail — and both remaining failures are the two the wave declared out of scope: a design
question about governing a pair of numerals in one sentence, and a fixture import that does not name the build it needs.

## Core 0.49.0: what a session owes the next one, and what a checker owes a broken world (2026-11-21)

A compaction that succeeds returns the bodies it dropped (`20b29d1`). The detector was already there and only
whispered "re-read": `packages/core/src/extensions/memory/context-manager/handlers/compaction-curator.ts` now takes
the `readFiles` pi records for the compaction, intersects them with `AGENTS.md`, `CLAUDE.md` and `DESIGN.md`, and
returns their bodies whole within 6 KB per file and 24 KB in total; a file past the ceiling is named as omitted
rather than truncated, and an instruction body still present in the projection produces nothing. The same path returns
delivered skill bodies and counts them in `SkillStats.returned` and `SkillStats.reloads`, which are separate series on
purpose. Six cases in `packages/core/test/runtime/lib/test-compaction-reinject.mjs`; the fixture reads `dist`, so a
build comes first.

Evidence from a tree with no repository now attests by content (`441a402`). `packages/core/scripts/tree-digest.mjs`
hashes every tracked path as `<relpath>\0<size>\0<sha256>`, sorted, with exclusions declared, and
`check-result.mjs` accepts `source_revision: "tree:<64 hex>"` only when the digest equals the tree the gate sees. The
hex path is untouched, and a bare `no-vcs` is refused with a message naming both accepted forms. Seventeen cases,
including the control that matters: two trees differing by one byte must differ, and a rename changes the digest
because the path is on the line.

A pi upgrade is now a readable diff (`9915aa0`). `packages/core/scripts/check-pi-surface.mjs --record` writes
`packages/core/pi-surface.json`: 29 surfaces, 82 symbols and 686 members with normalized signatures; `--check` fails
on a removed symbol or a moved signature and lists additions without failing, and the default mode prints the
dependency-range reconciliation the repository never had. Its first real run, against the runtime install rather than
the workspace, named one signature change (`registerMarkdownTransformer` gained an optional parameter) and two additive
members — recorded against 1.5.0 while the runtime was 1.5.2. `packages/core/docs/PI-UPGRADE.md` carries the playbook
and that diff as the worked example.

A preference that must fire at a moment now fires there (`3a782d1`). `packages/core/src/lib/preferences/store.ts`
holds a versioned store; `prompt-builder/preferences-section.ts` renders one section per surface present in the
session's tool set, so a Telegram rule appears when that tool is enabled and not otherwise, and a rule that names no
surface renders in its own block labelled unbound. `check-preferences.mjs` refuses a contradictory pair, an undeclared
unbound rule, and a rendered file that disagrees with the store in either direction; `--render` is the only writer. A
preference retrieved by fuzzy recall was the fragility the owner named: the rule existed and fired only when the prompt
happened to resemble it.

Process-global slots declare what they hold (`d138c0a`). `lib/state/slot.ts` gives a slot a key, a version, an owner
and a parse; a value written by a build declaring another version is refused with both versions and the writer's
identity in the message, and a value that fails its parse is refused with what was expected and what arrived.
`slot-registry.ts` reports the census and subscriber counts, and `check-global-slots.mjs` refuses a new
`__braid_`-keyed slot outside the registry. Two of the twelve slots are migrated — the route-exhaustion slot the
providers package writes and core reads, and the custom-model-keys slot the source tree and the dist copy both touch —
with their explanatory comments moved, not deleted.

On-disk stores declare a version and refuse what they cannot read (`ec3d97b`). `lib/store/versioned.ts` reads JSON and
JSONL under a declared version, runs migrations in order, refuses an unknown version naming both, and accepts an
unversioned file only when a legacy acceptance is declared — counting it. A JSONL row that fails to parse is counted
and returned, never skipped; a row missing declared fields is `partial`. `check-store-versions.mjs` prints the census
of every store the machine holds and fails on one nobody declared. The measurement that motivated it: this machine's
`memory/episodes.jsonl` had 958 rows of which 121 never carried the three SOP fields that every reader now assumes.

Every checker runs against a broken world (`5cd66a0`). `packages/core/scripts/adversarial-instruments.mjs` builds
one broken world per case — a missing file, an empty file, a directory where a file belongs, unparseable JSON, a
repository with no commits, a corrupt lock — runs the checker through its command line, and requires a non-zero exit
whose message names the missing thing. Its first run on this tree produced 25 cases, 19 passing and **6 findings**:
three checkers exit 0 on a world that should refuse them, and three exit non-zero without naming what was missing.
That list is the deliverable; a runner that reports green would have been the failure.

Also in this release: the curated notes for 0.46.0, 0.47.0 and 0.48.0, which shipped without entries; and the
`LOCAL_DEV.md` fixture census re-derived from the checker's own output after each merge rather than adjusted by hand,
which it needed four times in one night.

## Core 0.48.0: a dead route says so once, a suite remembers what passed, and a provider can be emulated (2026-11-20)

When every key for a route was spent, the failure surfaced as a provider error and the next attempt discovered the same
spent keys in the same silence. `7e42826` publishes the exhausted route from `packages/providers` into a process-global
slot (`ROUTE_EXHAUSTION_SLOT_KEY` in `lib/state/global-state.ts`, the cross-bundle slot pattern the file documents at
length) and `packages/core/src/extensions/self/auto-recovery/index.ts` raises exactly one whisper per episode naming
the route and its counts, so a rotation is visible once instead of inferred from a stack of 429s.
`node providers/test/ring-health.test.mjs` and `node packages/core/test/runtime/lib/test-degradation-recovery.mjs`
carry the legs.

A wave could pass every fixture it touched and still break a fixture elsewhere in the suite, and nobody noticed for a
full afternoon. `aabbd54` adds `packages/core/scripts/check-regressions.mjs`: `--baseline` snapshots each fixture's
outcome together with the revision it was taken at, `--check` refuses any fixture that used to pass and now fails or
disappeared, and `--exempt` demands a written `why` so an exception is a decision rather than a habit. On this tree the
baseline enumerated 390 fixtures, 390 passed, none timed out — the instrument's first real measurement, taken at the
merge that introduced it. `1777e1a` keeps its own label vocabulary out of the fixture and `d099558` keeps a timeout
distinguishable from a failure.

Testing anything through a real provider means a key, a bill and a network that decides whether today is a good day.
`7cca9b3` adds `packages/core/scripts/emulated-provider.mjs`, a local OpenAI-shaped endpoint that can answer whole, cut
a stream before `[DONE]`, or return 429, plus `GET /v1/models` (`35fda44`) because pi asks for the catalog before it
sends anything: a session pointed at the mock without that route exits `Unknown provider "emulated"` and makes zero
requests, which is the failure the first version had. `node --test
packages/core/test/runtime/loader/test-emulated-provider.mjs` runs the three behaviours, and `LOCAL_DEV.md` names the
`models.json` requirement, since a provider declared in `settings.json` is never read.

Providers 1.1.0 carries the exhaustion publishing; the export is additive.

## Core 0.47.0: the window reaches the model that runs, the arm is repaid before it re-fires, and a null cwd is not a directory (2026-11-20)

`braid.context.contextLimitTokens` was written onto a virtual model entry while pi's threshold checks the model the
route actually resolves, so a session could believe it held 384k and be compacted at a tenth of that. `3ae356b`
reaches the routed physical model through `ctx.modelRegistry.find(provider, id)`, writes the configured window onto it
and re-applies at `turn_end`; the bound is named in the commit: a custom provider declared in `models.json` returns a
fresh object per read, so the value is re-applied rather than assumed to stick.

A compaction that fired because usage rose was re-arming on the next tick even when the reclaim had already dropped
usage, which produced the repeated compactions the owner felt as a loop. `c84e7ee` records, per fire,
`firedPercent`, `firedKept` and `firedDropped` <!-- doc-ref-exempt: historical entry naming fields removed by current auto-arm fix -->, and arms again only when usage has grown since the last fire or entries
were dropped; the explicit tool path stays ungated because a person asking is not a threshold.

`bash-cwd` turned `cwd: null` into `<current dir>/null` because the handler tested `params.cwd !== undefined` and then
resolved it; `5a22346` makes a cwd that names no directory absent, refuses one that names a file in a single line, and
keeps the string `"null"` reachable as `./null`, with the schema declaring `anyOf: [string, null]`.

Two reads got sharper. `d9f050e` reads a provider failure's HTTP status before its prose, anchored to numeric arms, so a
429 body that also says "context length" is classified by what happened; the replay over 1,109 recorded error turns is
in the commit, and 403 deliberately stays on the wording path because five pinned rows depend on that distinction.
`b9aed29` feeds modules the live task text and tool names (`toolCallsSinceLastTick` was `[]` at the scheduler's call
site) and makes a path miss prefer the errno token pi returns instead of reporting a miss as an absence.

The replay probe now records what a gateway does with a stripped reasoning field, empty string included (`56fe7d8`),
measured live at 200/200/200 across the three shapes.

Providers 1.0.9 carries the failure-status read.

## Core 0.46.0: an image policy, a citation that must be a run, and a pointer that honors supersession (2026-11-20)

Images were the last artifact class with no policy: any wave could add a screenshot to the tree and nothing said which
ones belong in a release. The image-policy commit makes the decision explicit, with the fixture that keeps it from
drifting.

A claim that cites a run had to be a recorded run (`7cc8cca`): the result gate now refuses a claim whose `verified_by`
names something the session never executed, which is the failure mode where a green block is assembled from a grep that
happens to match.

The session-start pointer followed supersession edges (`1063f68`), so a reader arriving cold lands on the newest
statement of an intent rather than the first one written. The thinking replay probe learned to record what a gateway
accepts (`62ae341`) and to send the gateway's session header (`917b136`), and `LOCAL_DEV.md` gained the rule that the
fixture count it states moves with the population (`b461b46`), after a fixture-adding merge left the documentation's
integers stale and reddened `check:source-claims`.

## Core 0.45.12: relevance is a judgement call, and the turn end leaves nothing unwatched (2026-11-19)

The suggestion whisper decided relevance by testing authored trigger phrases as word-bounded occurrences in
the prompt. The repository's 34 skill files declare 210 phrases and all 210 are ASCII, which `awk '/^triggers:/{t=1;next} t&&/^  - /{n++; if ($0 ~ /[^ -~]/) bad++} t&&!/^  - /{t=0} END{print n" phrases, "bad+0" non-ASCII"}' $(git ls-files '*SKILL.md')` prints as `210 phrases, 0 non-ASCII`; a task written in Cyrillic could match none of them by construction. `307485a` deletes the matcher and asks the utility model the house already keeps for small judgement calls (`skills-tool/ranker.ts`): the prompt cut at `RANKER_PROMPT_CHARS`, the catalog as `name - first sentence` rows, at most `RANKER_LIMIT` `{name, why}` entries parsed strictly against the catalog, so an unknown name yields no suggestion rather than a repaired one. Cost sets the shape, because the call sits in front of the turn it informs: one call per turn at most, none under `RANKER_MIN_PROMPT_CHARS`, a repeated prompt answered from the session cache, `RANKER_TIMEOUT_MS` with no retry ladder behind it. A missing model, a transport error, a timeout or an unparseable answer yields silence, one recorded reason and a `rankedFailed` count, and no phrase fallback survives anywhere in the path. `skill_stats` reports `ranker {ranked, rankedCached, rankedFailed, lastFailure}`. Deleted with the matcher: `applicability.ts`, the best-match claim, the closest-rows notice and the whisper's keyword scoring; the deterministic scorer stays, read by `list_skills` alone. The four bounds are `grep -nE 'RANKER_(PROMPT_CHARS|MIN_PROMPT_CHARS|LIMIT|TIMEOUT_MS) =' packages/core/src/extensions/core/skills-tool/ranker.ts`, and the legs in `node --test packages/core/test/runtime/core/test-skill-ranker.mjs` are the contract.

A dispatched worker was watched by a timer the seat armed by hand after the dispatch, so a turn that ended
on the dispatch armed nothing. `f07f9d5` takes the arm at `turn_end`, where the state it acts on (a session
settling with a live worker no pending timer names) first becomes true: one timer, tagged
`orchestrator-babysit`, whose reason names every uncovered worker, `SETTLE_ARM_DEFAULTS` giving the first
fire and the recurrence, and `broker.orchestrator {settleArm, settleDelayMs, settleIntervalMs}` overriding
them field by field. A fleet with no live row withdraws the babysit timers instead of arming another, and a
throw inside the handler is a log line, never a broken turn.
`grep -nA4 'const SETTLE_ARM_DEFAULTS' packages/core/src/extensions/orchestrator/index.ts` prints the two
delays.

The same commit ends the pane a closed worker's row names, after the row is closed, so a refused close
never touches a pane. herdr is asked for the pane's state before it is closed: a pane it reports `working`
or `blocked` is left running, this process's own pane is out of reach, a pane holding a different agent
session than the row records is refused with both paths named, a pane that is already gone counts as
cleared, and a herdr that cannot answer costs a line in the close report rather than the close.
`node --test packages/core/test/runtime/orchestrator/test-close-worker-closes-pane.mjs` carries one leg per
way the act could be wrong, and
`node --test packages/core/test/runtime/orchestrator/test-settle-arms-babysit-timer.mjs` holds the arm.

## Core 0.45.11: the commit chain stops reading the ledger, and a compaction names the body it dropped (2026-11-19)

The release ledger refuses a recorded version whose packed content has moved, and only a version bump
satisfies it, so `release:content:check` as a `ci:check` leg reddened every commit that touched shipped
content until a release happened. `58a653b` removes that leg from the chain: `node -p "require('./package.json').scripts['ci:check']" | grep -c release:content` prints `0`. The gate itself is unchanged and stays on the release path: `release:content:check` and `release:content:recorded` remain defined, `check-ci-chain.mjs` still holds every `check:*` entry to a command that runs on every commit, and the publish workflow still runs `--check --require-recorded` per workspace before its registry read. The version bump is the seat's act at merge, and a worker cannot make it.

The catalog survives a compaction; a `SKILL.md` body does not. A body read at the start of a session is
summarized or offloaded away, and the counters kept saying `loaded` while the text was gone. `00b059d`
remembers every body that reached the transcript (a detected read, or a whisper that carried it whole) with
the file it came from, and at a compaction asks, per skill, whether the model's active context still
carries that body. The presence check reads pi's session projection (`buildSessionProjection()`) rather
than the raw entry list, because the raw list keeps every entry a compaction summarized away and would
find every body present. A body that is gone gets one steer line naming the skill and its file, once per
skill per session, and moves a durable `reloads` counter that `skill_stats` reports per skill and in its
totals. A body still in context says nothing, a second compaction reporting the same absence says nothing,
and a send the injection path suppresses counts nothing.
`node --test packages/core/test/runtime/core/test-skill-reload-after-compaction.mjs` holds the legs,
including the one that reads the counter back from the usage store in a fresh process.

## Core 0.45.10: one tick, one whisper envelope (2026-11-18)

A tick evaluates the policy set once, and every propose action it returned called `queueProposal`, which
appended its own custom message. The token ladder raises soft and advisory together, and the density
signals raise a decision count beside a duplicate count, so the same observation reached the agent as
separate envelopes milliseconds apart against ordinary advisories minutes to hours apart. `7acf021`
separates admission from delivery. Admission still decides per proposal, with the real-need gate, the
same-class dedupe and the per-turn caps, and collects what it admits; one `emitTickProposals` call per tick
renders that collection into one body behind one envelope and one end marker, so a resumed session replays
one entry for the one situation the tick observed. The lead clause is the highest-priority proposal whole,
and later clauses keep their own action and figure; past `PROPOSAL_MERGE_BUDGET_CHARS` the lead still ships
whole and the tail degrades to the action it would have demanded, so a clause loses detail and never its
proposal. A one-proposal tick renders byte-identically to the pre-merge body. The stored record keeps one
proposal shape: the lead owns the details, the siblings ride in `merged_proposals`, the dedupe map seeds
from them on replay, the outcome pass closes them with the lead, and rejecting the body declines every
class it named. `grep -nE 'MAX_PROPOSALS_PER_TURN = |PROPOSAL_MERGE_BUDGET_CHARS =' packages/core/src/extensions/memory/context-lifecycle/index.ts` prints both bounds, and `node --test packages/core/test/runtime/lib/test-context-lifecycle-tick-merge.mjs` fails if two envelopes leave a tick.

## Core 0.45.9: the advisory counts what it observes, and the notice has an action behind it (2026-11-18)

The context-lifecycle advisory fired on turn count and asserted intent: the counter behind a message that
said navigation proposals were ignored was turns since a context-management tool, so turns of reading,
testing or writing code were tallied as non-compliance. `f13eb4b` makes the counter count what it counts.
Escalation is tallied only at or above the act arm, `USAGE_TOKENS_CRITICAL()`, where the advisory stops
being optional; below the arm the light advisory repeats at most once per
`CONTEXT_LIFECYCLE_ADVISORY_REPEAT_TURNS` and nothing is tallied as a refusal, while the auto-tag that
fires with it runs either way. The escalation message states the observation, names the two calls that
reset the count (`context_compress(action="archive")` and `context_navigate(action="checkout", target=...)`)
and says that either one does.

The rotation notice had the same shape and no action behind it: it fired on turn count alone and offered
`finalize()`, which ends the session, first. Turn count alone no longer fires it; past
`MAX_TURNS_SINCE_ROTATION` the session file also has to be above `ROTATION_TURNS_MIN_SIZE_BYTES`, which
`grep -nE 'MAX_TURNS_SINCE_ROTATION =|ROTATION_TURNS_MIN_SIZE_BYTES =|MAX_SESSION_SIZE_BYTES =' packages/core/src/extensions/memory/context-manager/handlers/rotation.ts` prints as the turn bound, the size floor and the ceiling it is a tenth of. The offered actions are now `context_compress(action="archive")`, then `memory_store`, then `finalize()`.

Advisory strings name only instruments the agent can call. Cold tools are registered deferred, so "inspect
with `context_inspect`" asks for a call that needs `tool_search` first; every compress advisory that names
the tool carries that path in the same message, and the structured `nextStep` hints that named it bare are
gone. The arm is `grep -nE 'CONTEXT_LIFECYCLE_ADVISORY_REPEAT_TURNS =' packages/core/src/lib/detection/context-thresholds.ts` beside `grep -nE 'ACT_ARM_TOKEN_CEILING =' packages/core/src/lib/detection/context-usage.ts`. `node --test packages/core/test/runtime/lib/test-context-lifecycle-advisory-arm.mjs` holds the arm gate and the pacing window against the real handler set, `test-rotation-notice-actions.mjs` beside it holds the notice's trigger and action order against a real session file, and `test-context-advisory-reachability.mjs` derives its cold set from the tool declarations rather than restating it.

## Contrib — 0.1.4 (2026-11-04: the cold rehearsal measures what it boots)

- **The spawn is timed where it happens.** It sat outside the timed check, so a
  step that installs 211 packages and calls a model reported 0ms, a duration no
  reader should believe and a cost the report then hid.
- **The child is the managed CLI, not whatever launched the probe.** The path came
  from `process.argv[1]`, which is the pi CLI only when pi launched the process; a
  rehearsal started from a script re-executed its own entry point and reported the
  resulting module error as a probe failure.
- **Credential resolution state is copied with the config.** Without the provider
  key-ring and route files a fresh home answers "No API key found for the selected
  model" and the probe never runs, which is also the true cause of a silent run
  this instrument once reported as unexplained.
- **A silent attempt buys exactly one retry**, because one attempt's silence does
  not say why: the retry named the missing credential outright.

## Skills — 0.2.5 (2026-11-04: the contract reads both skill trees)

- **One implementation, two populations.** `skills-contract` now scans the pack and
  the core tree, prints both counts, and fails closed on a tree that yields no
  `SKILL.md`. Phrase uniqueness is checked across both: one phrase names one skill.
- **The tool allowlist stays pack-scoped**, because a core skill legitimately names
  tools the pack cannot reach. A foreign tool named by a pack skill still fails.
- **The gate is in the chain**, so the core tree can no longer drift out of the
  contract; a new fixture covers both trees, the scoping and the absent-versus-empty
  populations.

## Contrib — the pi-braid-contrib bundle gains a `git` tool (2026-11-11)

A census of 4,387 session files counted 27,200 `git` calls through the shell, 9,551 of them a single
read-only subcommand: the largest class that needs no shell semantics at all. The new `git` tool takes
an argv array, never a command string, and refuses an argument carrying a shell metacharacter before
anything spawns. Read-only subcommands run freely; anything else needs `write: true`, which is gated
rather than trusted — the call refuses on a dirty tree and names the dirty paths, because that is the
state where an agent's tidy-up becomes someone's lost work. A data table refuses the destructive
shapes (`push --force`, `reset --hard`, `clean -fdx`, `filter-branch`, `reflog expire`,
`gc --prune=now`, `branch -D` of an unmerged branch) with its own message each. Output is bounded and
reports its truncation in bytes and lines; a non-zero exit is a result, not an exception.

Adding a thirteenth extension moves the counts six source claims pin to the manifest, and the
schema's recorded line for the `braid.contrib.*` reader; `check:doc-drift` and `check:schema` demanded
both repairs in the same commit.

## Release — a missing version is absence, not a failure (2026-11-12)

The registry gate failed the first release it ran on, and it was right to be looked at: a version that had
just been published was not yet served, `npm pack` answered `ETARGET` rather than `E404`, the read counted
as unanswerable, and the verify step exited 2 while the publish itself had succeeded. Absence now covers both
codes npm uses, and only a read that answers neither is unanswerable, with the three meanings pinned by
tests that carry the real `ETARGET` body.

The fix exposed a second defect on the way in: the script ran its CLI on import, so the test that imports it
to reach one pure function packed every workspace, `npm pack` ran this package's `prepack`, the prepack
rebuilt `dist`, and for the fourteen seconds of that rebuild every fixture in the pooled run that imports
`dist` failed with a module-not-found - nine files, in a run where the same commit passed in a clean
checkout. The CLI now runs only when the file is the program.

## Skills — one design loop, and a gate that refuses a private literal (2026-11-12)

Two changes in one release, both about a check that did not exist.

**The design loop.** The four design skills now name one loop - measure with `design_audit` at 320, 390,
768 and 1440, name the identity decisions, build, re-measure, compare - written once in the validator and
referenced by the creator, the token contract and the landing skill rather than restated in four voices. Two
properties are new: a design claim without a pasted before/after table does not count, and the loop no longer
terminates at "no findings" - a finished page must show three identity decisions, which is the check that
separates a designed page from an undressed template that happens to be clean. Selection is measured rather
than asserted: a sixteen-prompt fixture scores the shipped catalog before and after (10 of 16 design prompts
selected nothing before; 14 of 16 select a design skill now, with 0 of 12 guardrail prompts selecting one and
a control arm that selects none when the four skills are removed), and the labelled relevance set holds at
recall@2 13/24 with the same 2/7 slot spend.

**The private-literal gate.** A leak is refused before it is pushed: the tracked tree, the commits a branch
adds (subject, body, author and committer addresses) and a tag's annotation, with the pattern list as a
module built from fragments so the gate does not refuse its own source. An allowance covers a declared line
and is printed, so it cannot hide a second one.

## Release — a published version names a content, and CI now compares it (2026-11-12)

The publish loop skips a workspace whose version is already on the registry, so a fix that landed in a
workspace whose version did not move was published as nothing. Three fixes were in that state and stayed
unshipped for a day while CI was green.

`release-ledger.json` now holds, per `name@version`, a digest of the packed file contents and the commit it
was released from, and two things refuse without it: `npm run ci:check` (a recorded version whose content
moved is a refusal that names the changed paths and the remedy) and the publish workflow after it publishes
(`release:content:verify` compares the registry's own answer against the ledger). A version the ledger does
not hold is a new version and says so. The digest is per file rather than per tarball, because npm's packing
is not byte-reproducible here: the same tree packs to the same file contents and a different tarball, and
the fixture proves both halves of that sentence.

## Skills — a recovery table that lists classes, not one command per platform (2026-11-12)

The macOS row of the VPN skill's recovery table named the client's URL links and nothing else, while the
Windows and Linux rows named their operating system's commands. That shape - one command per platform -
reads as complete: a reader who finds their platform's row stops looking. It cost hours, because the
installed client carried no connect link while an OS-visible NetworkExtension profile was startable by
name the whole time.

The section now enumerates four classes of control surface (the OS profile, the client's links, the
client's CLI, process state for diagnosis only) in an order that says why it is that order, and the stop
condition - hand the machine to its owner - is allowed only with the four-class table filled in: the
command run and its answer per class. The arm-state roster is labelled for what it is, evidence derived
from installs on one machine, against a procedure that carries over to a machine nobody has seen.

## Skills — the VPN skill names the surface that actually starts a tunnel (2026-11-12)

A VPN profile was disconnected for hours and the operator clicked Connect by hand, because the skill's
recovery table pointed at the client's URL schemes and the client's bundle carries only
`happ://disconnect`. The operating system was the answer: macOS NetworkExtension profiles are enumerated
and driven by name with `scutil --nc`, and `scutil --nc start "Happ"` brought the profile up in seconds.
The skill now names that surface first on macOS, keeps the client links as the fallback for a client that
tunnels inside its own process, and its roster records Happ as validated with what was observed rather
than a vendor claim.

## Contrib — a design audit that measures a rendered page (2026-11-12)

The measurement everything in the design program is judged by, as a tool: `design_audit` renders a page at
declared widths and reports, per width, the dominant colours with their coverage, the contrast ratio of
every text-bearing element against its effective background with the failing pairs named by selector path,
the distinct font sizes, weights, line-heights, spacings, radii and shadows in use with whether the project's
`DESIGN.md` holds each value, tap targets under 44 px, and elements that overflow their container. The
measurement is a pure function over a DOM snapshot, so the gate runs on recorded fixtures instead of a live
browser: a page with seven planted defects reports exactly those seven, a page with none reports zero, and
two runs over the same snapshot are byte-identical. On the dating app's built page it found four sub-44 px
targets, one off-grid spacing used eight times, and four icon wrappers overflowing their boxes, and it
reports one skipped element rather than guessing: a heading painted by a gradient clipped to its glyphs.

## Release — three fixes that never left the monorepo (2026-11-12)

The publisher skips a workspace whose version is already on the registry, and three fixes landed in
workspaces whose versions did not move. Green CI, a published core tarball, and nothing shipping is the
result: the transport class in the provider's failure classifier, the poller heartbeat's non-fatal write,
and the contrib git tool were all on `main` and in no tarball anyone installs.

Steady versions do not mean steady content. The guard is now visible as a defect of the release process
rather than of any one change: before this entry, `pi-braid-providers` 1.0.6, `pi-braid-telegram` 0.1.9
and `pi-braid-contrib` 0.1.4 were each their published version and each carried a change the published
tarball did not have. All three move here, with the fixes they already hold:

- `pi-braid-providers` 1.0.7: a port is not an HTTP status, and a connect timeout or a reset classifies
  as transport instead of a shape refusal, so the route walk stops rotating away from a provider that
  refused nothing.
- `pi-braid-telegram` 0.1.10: a poller-lock write that cannot land is reported on the heartbeat handle
  instead of throwing out of a timer and ending the process.
- `pi-braid-contrib` 0.1.5: the git tool, argv-only and read-only by default.

## Core 0.44.4, Telegram 0.2.0, Contrib 0.3.0 — a message names the process that sent it (2026-11-15)

Two agents writing through one bot were indistinguishable in the owner's chat, and a reply reaches whichever
process holds the poller. Every message the Telegram package sends now opens with one line rendered from what
the sending process can observe, `[braid · worker · pi-braid · session 01a1da43 · pid 98675]`: the role
marker, the working directory's name, the short session id and the pid. It is attached in `planOutbound`, the
boundary every owner-facing message already crosses, so a new send path cannot forget it and no caller can
label a message as another process's. An unobservable field says so and a marker the build does not know is
reported raw rather than upgraded to a role the code does not have; a body split into parts carries the line
once, in the first part.

The same gate closed a hole it had opened for itself: `rich:true` or a bare `parse_mode` exempted any body
from the 280-character rule, so a wall of prose could ship past it by asking for the format instead of using
it. Past the cap a sender-facing body must now carry structure a reader can see, and the refusal names the
length, the rule and the remedy. Automatic sources keep their delivery, because a refused crafted summary
has no sender to rewrite it.

Three smaller changes landed in the same window. The tracked ack is keyed by chat and resolves only when the
last holder ends, so two seats cannot both decide the chat has none; the adherence meter folds crossings
into at most one digest per hour and states how many it suppressed. A forwarded message carries its origin
now, read into the four kinds with the fields each actually carries, and two clocks are kept apart:
`forwardedAt` is arrival here, `originDate` is publication there, and `timeSource` says which one a consumer
holds, so a hand-copied message cannot inherit a forwarded timestamp. The `t.me` link is rebuilt from ids
only, with the `/c/` form for a channel-range id, and no link at all rather than a guess. And
`scripts/check-telegram-senders.mjs` walks the repository, the skills tree and the orchestrator's scripts,
comparing every file that can reach the Bot API with an allowlist where each row states why the file exists
and which gate it passes; an unlisted sender exits non-zero and names the file.

The journal checker stopped calling correct records fabrications: a supersedes target in a rotated sibling
was DANGLING and an evidence path recorded in another repository's coordinates was ABSENT. A seq now
resolves across the live file and its rotated siblings through one path helper the writer and the checker
both import, and a reference whose first component is not this tree's is UNRESOLVED and informational,
naming the root tried and the raw string given. Every run ends with one line counting findings by class, so
a checker that got quieter instead of more honest shows up as a shifted count.

Telegram moves a minor because a delivered body gains a line the caller did not author and the gate's answer
to a rich body over the cap flips from delivery to refusal. Contrib moves a minor for the same shape: its
network monitor's probe URL can no longer name a Bot API call or carry a bot token, since a configurable
endpoint is the one way a file that posts nothing can post, and the refusal is reported through the settings
error channel. Core stays a patch: the checker fix and the census script are not things a caller calls, and
`braid.schema.json` is regenerated with only its `x-source` line references moved.

Core ships at 0.44.4, and the three numbers before it are why. The 0.44.1 tag's own workflow never got past
its gates: the census sweeps three roots, two of which live under the operator's home, and it read a root a
runner does not have as a row that stopped being true, so both home rows came back stale on every CI machine
while passing on the machine that wrote them. Presence is now decided once per root, a row under an absent
root is reported as not checked rather than clean or stale, and `test-telegram-senders-census.mjs` holds both
halves: an absent root leaves its rows alone, while a root that IS present and holds a listed file that
reaches nothing still fails. That fixture also moved the suite's own census, which `LOCAL_DEV.md` states as
a number, so 0.44.2 was recorded and superseded before it could be published. Then 0.44.3's run died on that
same fixture's last arm, which asserted the operator's home instead of what every machine shares: the arm
now states the property it was meant to hold, that the shipped tree passes wherever the roots are. The tags
for 0.44.1 and 0.44.3 stay where they are, each with its failed run beside it.

## Core 0.45.8: a suggestion is claimed on the work's evidence, and the catalog read stops paging (2026-11-17)

A worker dispatch was answered with `braid-reference`'s whole body as "the best match": on the recorded
dispatch that produced the report, it scored 10 with 6 signals against the 23-skill catalog while the
brief's subject was a percentage table. The mechanism was the weak legs: a point for any _substring_ of a
prompt word found in a skill's description, so the winner was whichever description shared the most
ordinary words with the prompt, and braid's own skills describe braid's own plumbing. The scored text now
drops absolute paths (they name a machine, not a task) and the dispatch protocol's vocabulary (50 words,
defined once in `skills-tool/process-vocabulary.ts`), so the brief's subject is what is weighed.

The claim and the payload became a decision rather than a rank. `decideSuggestion` returns a pick only
when the top row leads the runner-up by two points and stands on identity evidence, an authored phrase
naming the work or a keyword in the identity part of the skill's name; anything weaker yields a notice
that names the closest rows, prints the terms each one matched, and points at the catalog in the prompt.
Only a pick may say "best match" or carry a body, and its line prints the terms it stands on, so the
message can be checked against its own evidence. A row that matched only dispatch vocabulary
(`orchestrator registry`) is reported and named as such instead of being expanded.

`list_skills` answers the whole catalog by default, in the order the prompt renders it (each pack
directory, rows by name), identical call to call; `page`/`pageSize` window it when asked, and
`rank: "relevance"` is now the explicit request for the ranked view with its verdict. A bare call used
to return page 1 of 10 in the cache's order, so five tools saw five different subsets of one catalog.

Recall on the 24-prompt labelled set falls 13/24 to 11/24, and both lost hits were won by the
dispatch's own vocabulary (`worker` for `placement-discipline`, `result` for `agent-testing`); the
fixture's floor moves with the cases named. `check-placement` gained one exclusion, for the vocabulary
module, and its budget rises to 24.

## Core 0.45.7: a decision names its recommendation, and the tap says whether it was taken (2026-11-17)

The telegram package gains the marker. `telegram_send` options may say which button the agent recommends, and the
answer line the owner's tap returns now says which option was recommended and whether the tap took it. The
recommendation is recovered from the keyboard the message actually carried rather than from a record of what was
sent, because `callback_data` is the only thing a tap carries and its 64-byte cap leaves no room for a flag.
Deleting the mark from the keyboard builder fails three fixture cases; hardcoding the answer-side flag fails one.
`packages/telegram` moves a minor, 0.2.1 to 0.3.0, because a caller can observe a new field.

Core moves a patch with no behaviour of its own: the bare `v<core version>` tag is the vehicle that publishes the
sibling, so the version moves to give that tag something to name. No prompt string, tool signature or catalog
entry changes.

## Core 0.45.6: the run row names where program source travels (2026-11-16)

The `run` guideline described argv and a shell-less execution but never said where a program's source text
goes. An agent writing a Python body reached for `python3 -c` in bash, or tried it as argv and met the
refusal of a shell operator in an argv element. The row now carries the shape: source text belongs in
`stdin`, so `python3` with `-` and the body in `stdin` is accepted, while `python3` with `-c` is refused,
because argv is executed without a shell. `TOOLS.md` mirrors the string through the existing sync contract,
and the prompt fixture asserts the property by name, so deleting the sentence fails a test rather than a
review.

The census gained the arm that measures whether that shape moves: for a `--since` window it prints run calls
carrying `stdin`, bash calls whose program is `python` or `python3` with `-c` or a heredoc, and the ratio
between them, with the class definition printed beside the numbers. Over the live corpus at release it counted
12,300 python-source bash calls and no run call carrying `stdin`; a window with no run call says so instead of
printing a ratio over nothing.

Core moves a patch: one prompt string, mirrored in its catalog, and a measurement script that is not packed.
No tool signature moves.

## Core 0.45.5: the memory store's cap and its eviction order (2026-11-16)

The semantic store is one file written by every live process, and two of its promises were false. The cap was
checked against each writer's own snapshot before the merge that decides what the file holds, so a writer that
loaded 199 entries while another process brought the file to 200 reached 200 in its own snapshot after one write,
saw nothing to trim, and the merge persisted 201; the live store was found at 203 entries against a cap of 200,
and two long-lived snapshots grew a copy to 207 in eight alternating writes. The cap is now applied to the merged
population inside the write lock, which is the only population whose length the file will have, and `pruneMemories`
still owns the rule.

The eviction order compared utility with a pair-wise tolerance of 0.1 and fell through to recency inside it, which
is not transitive: 0.84 beat 0.75 on recency, 0.75 beat 0.66 on recency, and 0.84 beat 0.66 on utility, so one
population produced 40 different orders from 40 input permutations and a 0.94-utility entry could sort below a 0.66
one. The order is now a key rather than a comparison - utility bucket, then timestamp, then id - so every
permutation sorts to one sequence and the entry that leaves is the one the rule names.

Also in this line: `examples/dispatch-guard/` ships with its own `check:dispatch-guard` chain leg. It is a pi
extension whose `tool_call` handler rewrites `wait` to `false` on `herdr_agent prompt` and leaves every other call
byte-identical, because a dispatch that waits blocks the turn the rule exists to protect.

## Core 0.45.3: the shell keeps its working directory across calls (2026-11-16)

Every `bash` call started a fresh shell in the session's cwd, so callers spent their opening tokens
re-establishing a directory they had already set: 49,024 of 70,736 calls in the session corpus begin
with `cd`, 17,266,308 of 24,166,019 bytes of command text. The tool now registers under pi's own name
and delegates to pi's definition with a spawn hook that pins the directory the call resolved to: an
explicit `cwd`, else the session's persisted directory, else the session start. A call that exits 0
leaves its last `cd` behind, resolved against the directory it ran in; a failed call moves nothing; a
persisted directory that was removed falls back to the session start and the result says so; and a
result that ran outside the session start ends with one `[cwd ...]` line naming what the next call
inherits.

The parser declines every shape where the text no longer says where the shell ended up: a `cd` in a
subshell, a command substitution, a pipeline, a background job, a control-flow or function body, or an
argument the shell would expand. A wrong directory is worse than a missing one, and commands are never
rewritten, so a declined `cd` is still the caller's. Quotes, comments and heredoc bodies are text, so
`git commit -m "… cd …"` and a `python3 - <<'PY'` body are not read.

Measured by replaying the corpus through the shipped state machine (1,034 session files, 961 with
`bash` calls) and re-executing 600 eligible calls in both arms. The reachable ceiling is 91.61% of
`cd`-first calls (44,913 whose directory is a single leading `cd` and nothing else); the floor is
5.81%, the calls whose directory comes from a mid-line `cd`, a pipe or an expansion. Dropping the
prefix exactly when the persisted directory already equals its target takes the share from 69.31% to
16.43% and the command text down by 1,481,278 bytes; the 7,514 calls that remain between those two
numbers are the ones that move the session between trees, and expressing such a move with `cwd` rather
than a `cd` reaches the 5.81% floor. Re-executed in both arms, 600 calls kept their exit code apart
from one, which succeeded in the inherited directory where it had failed at the session start. The
changed-directory population (9.21% of calls) failed less often before the change than the corpus
average (4.05% against 5.11%), and each of its calls is the one that carries the `[cwd ...]` line.

Core moves a patch: the tool gains an optional argument and a session field, and no caller's command
changes.

## Core 0.45.2: a release may not be tagged before its content is recorded (2026-11-16)

`v0.45.1` was tagged and pushed with a version the release ledger had never recorded, so Publish refused
at its first step and nothing reached the registry: `pi-braid@0.45.1 has no ledger entry, so its content was
never recorded`. The refusal was correct and two layers late. `check-release-content.mjs` has carried a
`--require-recorded` mode for exactly this, and no chain leg ran it: the default check reports an unrecorded
version as `no ledger entry: a new version to publish`, which is the right answer for a tree mid-bump and the
wrong answer for a tree about to be tagged. `npm run release:content:recorded` is now a leg of `ci:check`, so a
version with no ledger entry reddens on the push instead of on the tag. The tag `v0.45.1` stays where it is,
beside its failed run, as `v0.44.1` and `v0.44.3` do.

## Core 0.45.1: the close gate is a file in the repository, and three of its reads refuse (2026-11-16)

`check-result.mjs` validates the result block every worker close ends with, and it lived in the orchestrator's
live tree: no diff, no review, no CI leg, and no test any release ran. The repository already leaned on it from
the other side. A vocabularies test read the file through the home directory to keep the validator's spec and
status literals in step with the exported ones, so that assertion could only be green on a machine that
carried the tree, and a red there could as easily mean the tree had moved as the literals had drifted. The gate
and the sibling it spawns (the freshness read over the revision a block names) are now `packages/core/scripts/`,
with both harnesses beside them in `packages/core/test/runtime/scripts/`, and `npm run check:close-gate` is a leg
of `ci:check`. The old paths keep forwarders that pass argv, stdout and the exit code through, so a brief that
names one still works, and the checkout stays the one place a rule changes.

The move required two things a live tree never had to answer. The repositories a `source_revision` is resolved
against were two hardcoded checkouts under one home directory, which a clone cannot honour; they are data now,
tried in the order `--repo`, `BRAID_GATE_REPOS`, `$PWD`, and the checkout the gate itself lives in, with the
forwarder supplying the machine's own list. And the harness fixtures named those checkouts; they build their own
repositories now, so a verdict is attributable to the rule under test rather than to a tree the machine happens
to have.

Three reads that warned now refuse, each keyed to what the block claims about itself. A `source_revision` that
no visible repository holds is a failure, because a revision that exists nowhere attests no tree and seven hex
characters are the whole of what a fabricated one has to get right. A `completed` block's figure must name the
instrument that produced it, in `verified_by` or a `command` field. A `completed` block may not carry a
gate-evidence row over a population with an absent or unreadable `stamp`, since the merge path compares that
record against the census the revision it names holds and a row it cannot read is a number nothing can test.
Completion, not the spec kind, is the line: a research close and an impl close both state finished facts, and
the same worker produces either. Under `partial`, `blocked` or `error` all three stay warnings, because an
incomplete result is allowed to say what it does not know.

The stamp grammar has one rule that costs more than the others, and the refusal states it: the unit is one
lowercase word. A record like `scanned 42 tests in packages/telegram at 130129c` reads to a person and parses to
nothing, which is why the population stamp and its parse have to agree on that word. The measurement of the
change counted what that costs, over the 929 result blocks on disk with the gate run on each: 407 passed before,
101 pass now, and the 306 newly refused split into 247 whose revision resolves nowhere, 91 with an undisclosed
figure, and 54 with an unreadable population record, overlapping where a block breaks more than one rule. The
360 blocks that were already failing keep their reasons unchanged, 162 more were already red and gained one of
these, and nothing that failed before passes now. A second instrument, a structural re-implementation of the
three rules over the same blocks, agrees with the gate on every block.

Thirty-two of the refused revisions do exist, in a repository the gate was not told about, and one of them is a
worker's own project checkout rather than pi-braid at all: that is the case `--repo` and `BRAID_GATE_REPOS`
exist for, and the refusal names both. The new rule also caught a fixture that had been passing while it tested
nothing: its census case stamped `scanned 2 tracked entries at <sha>`, a two-word unit the parser refuses, so the
comparison it claimed to exercise had never run. One word for the unit, and it runs.

## Core 0.45.0: one program and its argv, without a shell (2026-11-16)

The bash census measured 223,137 bash calls out of 504,124 tool calls in a frozen corpus, and ranked the
argv-shaped replacements it could support. `run` is the first of them and the largest: one program and its
arguments, no shell in between. It takes `argv` plus a required `timeout_ms`, with optional `cwd`, `env`,
`stdin` and `max_output_bytes`. stdout and stderr come back separately, each capped; a stream past the cap
keeps its head and its tail, states how many bytes it dropped, and leaves the full text in a file the
result names. A program that outlives the timeout is killed with its process group, and no call can hang
the session.

What it refuses is what a shell would have interpreted: an argument carrying `|`, `&&`, `;`, a backtick or
`$(`, a shell invoked with `-c`, and a glob at a path-segment boundary (`*.md`, `src/*`). The refusals
are the design, not a limitation: a tool that accepts those grows back into the shell the census was
trying to retire, and each refusal names the element and the tool that owns the case (`bash` for a
pipeline, `find` or `grep` for a pattern). A `*` inside an argument, such as a grep filter or a sed
quantifier, is left to the program. There is no TTY and no shell profile, and a glob is never expanded.

The destructive guard is narrow and shared: six verbs (`rm`, `mv`, `dd`, `chmod`, `shred`, `truncate`) are
refused when a path argument resolves outside the session workspace, and the resolution is canonical on
both sides, so a symlink out of the workspace is caught. The mechanism lives in
`packages/core/src/lib/tools/workspace-guard.ts` and takes the verb set as an argument; a later `git` tool passes its own
set to the same guard rather than copying it.

The differential control behind the release ran 120 commands sampled from the live corpus through `/bin/bash
-c` and through the tool, and all 120 agreed on exit code, stdout and stderr. The sample rule and the
per-reason exclusion counts are printed by `packages/core/test/manual/run-differential.mjs`, which reads
the corpus and is not part of the suite. `run-census.mjs` beside it re-measures the class the tool absorbs
and, with `--since`, the adoption in sessions started after a deploy.

Core moves a minor: a new tool surface a caller can reach, and nothing existing changes shape.

## Core 0.44.5, Telegram 0.2.1: a label names the session, and the digest reads as a sentence (2026-11-15)

The identity line said `session unknown` on every message a seat sent. pi DELETES `PI_SESSION_ID`
from the environment it hands an extension and re-injects it only into bash children, so the label's
`process.env` read could never succeed, while the adherence digest beside it printed the real id from
the extension context. The session now comes from that context: the Telegram factory registers a
getter (`setIdentitySessionSource`) bound to the live `ExtensionContext` it already keeps for
`isIdle`, and the label prefers it to the environment, which stays the fallback the standalone
`node src/lib/identity.ts` command still has. The memo is keyed on the id the getter answers with, so
one session reads one line, a label rendered before the first `session_start` corrects itself, and a
reload inside one process relabels to the session that now sends.

The adherence digest was nine labelled lines, and the owner read it as a field dump. It is now one
thing that happened: a bold subject naming the rung and how many rules are in it, one sentence
carrying the counts and quoting the rule in full with the internal source token after it in
parentheses rather than in front, and one time stamp. Two fields are gone. The truncated session id,
because the message already opens with a label that names the session. The report path, because the
reader receives this on a chat client and the report is where the counts live, not somewhere to
navigate to. A digest that folded several crossings now says so and names how many, and a rule is no
longer clipped to 64 characters: a fragment of a regex told the owner nothing, and above the plain
cap the body carries the format the outbound gate asks for.

Both changes are fixes to what the owner sees, so both move a patch: core 0.44.5 and Telegram 0.2.1.
The new function is internal wiring between the package's own modules, not a documented command. The
three digest shapes are frozen in `packages/telegram/test/fixtures/adherence-digest-bodies.json`
because the two packages cannot import each other: the producer's fixture asserts the renderer emits
those lines, and the Telegram fixture pushes the same bytes through the gate and Telegram's own
parser.

## Core 0.44.0, Contrib 0.2.0, Providers 1.0.8 — the ruler gains eyes, and refusals learn to speak (2026-11-12)

`design_audit` could measure a rendered page and say nothing about whether it looked cheap. The same
adapter's full-page PNGs now go to the model the session resolves for vision, one call per width, in
`visual_judge` beside the audit. The result names the model that answered, its route, the tokens and the
elapsed time, because an opinion with no author is not a report; the default rubric asks for named
observations and forbids scores, since a judge that answers 7/10 has measured nothing.

The generic half stayed in `lib/ai`, where the retry ladder, the pre-send budget and the key-ring
feedback already live. `callLlm` gained an optional image part and `callVision` is the named entry that
refuses a text-only model or a malformed part before a request is built, so an image is priced at the
budget where the text estimator had counted it as free. `resolveVisionModel` and `searchVisionModel`
share one walk, so a refusal prints every rung it passed over and why it was skipped.

A test-harness defect fell out on the way, and it was the kind that hides: contrib's fixtures import core as
`pi-braid/lib`, which in a checkout resolves through `node_modules` to whichever pi-braid is installed
rather than the tree under test, so a core export added in the same tree was invisible and the failure read
as a broken import. The shared hook maps that specifier to this tree's build, and an arm compares the
build's mtime against the newest core source, because a hook that reads an artifact can otherwise report a
green suite about code the tree no longer contains. Touching a source without rebuilding reddens it;
removing the export from the artifact reddens it naming the export; reverting the image part fails one arm
of twelve.

Contrib moves a minor because a new tool is something a caller notices, core because `pi-braid/lib` gained
five names; providers carries the rotation census at 1.0.8 and is unchanged here.

## Core — a prefix is ranked, never qualifying on its own (2026-11-11)

The same defect as the class noun, one leg over: `improve` starts `improvement`, so the token-prefix leg
of the matcher counted a plain English word as a qualifying name hit. Measured on the shipped scorer, a
design complaint ("please improve the landing page, it looks generic and flat") selected
`cv-improvement` with score 2 and reason `name`, while `visual-creator` scored zero. A prefix hit now
adds its points and is ranked, and it no longer sets the qualifying flag: a word that only starts a name
token cannot carry a match by itself, and the corpus-frequency gate still refuses a common prefix. The
design complaint scores zero against the same skill, the labelled set holds at recall@2 13/24 with the
same 2/7 slot spend, and a rare prefix beside a real token still contributes its two points.

## Core — a skill's class noun stopped qualifying it on its own (2026-11-11)

A question about search quality was answered with `cv-improvement`: the word `improvements` stems to a
whole token of that name, and the exact-token leg of the matcher was exempt from both the rarity gate and
the two-signal bar, so one ordinary English word bought a slot. The exemption now holds only for a name
whose token is not the prompt's own class noun: such a token is ranked but never counted toward the bar,
so `cv-improvement` needs a second real signal and `meta-improvement` no longer rides the same word. The
labelled set records the cost honestly: recall@2 moved 14/24 to 13/24, one pair (`doc-identifier-audit`,
reached by the same class-noun shape via `audit`), and the report shows that no knob in the matcher
separates that pair from the defect, so restoring it is curation's job, not the matcher's. Slots spent on
prompts with no applicable skill fell 3/7 to 2/7 and the reported prompt now admits nothing.

## Telegram — a heartbeat that could not write did not just fail, it ended the process (2026-11-11)

`startPollerHeartbeat` refreshed the poller lock from a `setInterval` callback that called
`writeLock`, which called `writeFileSync` with no handler. On a full disk that write raised `ENOSPC`
inside the timer, reached the uncaught-exception handler, and the agent exited: one timestamp that
could not be written cost the seat its channel, its poller and an in-flight turn. The lock is now
written to a staging file and renamed, so a failed beat cannot truncate the record that names the
holder; a write failure is returned instead of thrown and recorded on the heartbeat handle, which keeps
its schedule and clears the record on the next successful beat. Proven in a child process: the module
before this change exits 1 with `Timeout.beat` and an uncaught `EACCES`, the module after it survives
two denied beats, reports the code, keeps the record byte-identical, and advances the heartbeat once the
directory is writable again.

## Core — a fixture identifier that a draw could shorten below the store's floor (2026-11-11)

The cognitive-memory fixture built its unique content from `Math.random().toString(36).slice(2, 12)`,
which returns fewer than ten characters whenever the draw's base-36 expansion ends in a run of zeroes:
0.72% of 200,000 draws, measured, and `delete_me_` plus a nine-character suffix is nineteen characters,
one below the store's twenty-character floor. The store then refused the write and the suite reported
a duplicate-content failure in a test about deletion. The publisher's gate run hit that draw. The
suffix is now padded to a fixed width, so the tightest content sits two characters above the floor,
and the planted one-character draw that reproduces the old failure is recorded in the release notes
rather than left to chance.

## Providers — a port is not an HTTP status, and a timeout is not a refusal (2026-11-11)

`classifyFailure` read the first three-digit run in an error text as an HTTP status, so a connect
timeout whose text carried `host:443` arrived as a shape rejection with "HTTP 443" and the walk
rotated the route away from a provider that had not refused anything. Driven through the sources: the
literal transport error now classifies `transport`, `status 403 from 10.0.0.1:443` still classifies
`key` with status 403, a bare `ECONNRESET at 203.0.113.7:443` classifies `transport`, and `HTTP 400`
still classifies `shape`. A status is accepted only where the text frames it as one, and a transport
failure means no key exhausted, no rotation and no marker claiming a refusal: the route's health is
the connectivity watchdog's business, not the rotation walk's.

## Core — 0.43.45 (2026-11-11: a re-read is a covered range, not a repeated path)

The re-read whisper keyed `recentlyReadFiles` on the path, so a second slice of one document in a turn
was reported as already in context: over the session corpus, 238 of the checkable flags were different
ranges of the same file and 6 were the same range again. The record is now a bounded set of line
windows per path, and a read is waste only when the range it asks for is fully covered by what is
already in context since the last edit, write or command. A slice past the read tool's default window
is not covered by a read that returned only the first 2000 lines, and the per-path bound drops the
oldest window, which can hide a repeat but can never invent one.

## Core — 0.43.44 (2026-11-10: the version that carries the telegram release)

No core change. The `pi-braid-telegram` bump to 0.1.9 rides on a core version so the release line
stays ordered; the fix itself is described in the Telegram section below.

## Telegram — 0.1.9 (2026-11-10: the lock names the boot by the kernel's id, not the clock)

`kern.boottime` is the wall clock minus uptime, so a clock step moves it and two processes on one
boot compute different instance identities. A handover then reads the lock as held across
namespaces and the channel cannot be taken: measured twice, the second time after a restart moved
the boot time by two seconds. The lock now prefers `/proc/sys/kernel/random/boot_id`, then
`kern.bootsessionuuid` on darwin, and keeps `kern.boottime` only as the documented last resort.

The fix was written and has been carried inside core since 0.43.30, but the standalone extension
the agent loads is this package, and it had not been published since 0.1.8: the running poller's
lock still carried a boottime identity. This release is the fix reaching the process that uses it.

## Telegram — 0.1.8 (2026-11-04: a pre-identity lock is judged by its pid, so a dead holder cannot wedge the channel)

- **The legacy arm has three outcomes instead of a permanent refusal.** A lock
  written before identity existed carries only a pid; the rule read its absent
  heartbeat as "cannot judge" and refused forever, even when the holder had died.
  A dead pid now acquires as `stale-legacy` and the takeover rewrites the record in
  the identity shape, so the next seat never meets a legacy file.
- **A recycled pid is not the holder.** A live pid whose process started after the
  record was written acquires as `stale-legacy-recycled`; the comparison is why the
  channel cannot be wedged twice by the same defect, once when the holder dies and
  once when the operating system hands its number to someone else.
- **The refusal that remains names the file and the way out.** `held-legacy` covers
  a dated live pid and an undatable one, and the message carries the path and the
  note that a clean disable releases it, because a refusal an operator cannot act on
  is a support ticket.

## Core — 0.43.43 (2026-11-10: the matched skill arrives whole, once)

The auto-inject whisper used to carry a 300-character excerpt of the best-matching skill and a
pointer to the file, so a session that never followed the pointer had three hundred characters of a
skill that is often twenty kilobytes. The best match now arrives whole: its body is delivered in the
whisper up to `FULL_BODY_MAX_CHARS` (12,000 characters, about 3,000 tokens at the pack's divisor),
frontmatter stripped, cut once at a word boundary when the body runs past the cap, with a line that
names the file and the remainder. Ranks two and three stay bounded at `MAX_EXCERPT_CHARS`, so the
whisper cannot grow with the number of matches, and a skill delivered in full once is not delivered
again in the same session.

Measured, not estimated: the payload at the cap is 11,880 characters and 2,970 estimated tokens over
the pointer row it replaces. The delivery is counted beside `suggested` in the session counters and
in `skills-usage.json`, so the effect is readable from the counters rather than felt.

The identity paragraph in `loading-guidance.ts` is unchanged: it remains the fallback for a skill no
trigger matched.

## Core — 0.43.42 (2026-11-10: ten commands, one per object)

- **The six `/modules-*` names are gone.** They forwarded to `/modules` for three releases (0.43.39 to
  0.43.41) and are now deleted, so one object answers to one name. `/modules` keeps its verbs (`on`, `off`,
  `toggle`, `reset`, `all on|off`, `list`) and its text form in RPC mode; its header now says that a contrib
  extension is toggled through `braid.contrib` in settings, because this list reads the core manifest only.
- **`/browser` replaces `browser-start`, `browser-connect`, `browser-disconnect` and `browser-tabs`.** No
  argument opens one manager: the endpoint, the connection and the active tab as facts, then an action list
  for connect, start, start with a profile, disconnect and the tabs. A headless caller gets the same facts as
  text and never a component. With `braid.contrib.browserAdvanced` off the tab rows are absent by
  configuration, and the manager says that and names the setting instead of leaving the reader to guess.
- **`/analytics` replaces `analytics`, `analytics:all` and `analytics:ab`.** No argument asks the scope (this
  session, all sessions, A-B) and prints the same block as before; `session`, `all` and `ab` are the verbs a
  script uses. Headless prints the session scope and names the two other verbs.
- **`/tools status` replaces `tool-status`**, printing exactly the line the old command printed; the
  no-argument `/tools` list is unchanged.
- **The registered set is 22 names → 10**, and the four objects the inventory found carrying more than one
  command (modules 7, browser 4, analytics 3, tools 2) carry one each.

## Core — 0.43.39 (2026-11-09: one command per object, and a menu bar for the services)

- **`/modules` replaces six commands.** A registry that offered `modules-list`, `-enable`, `-disable`,
  `-toggle`, `-reset` and `-status` offered six names for one object; it now offers one command with verbs
  (`on`, `off`, `toggle`, `reset`, `all on|off`, `list`), a `SettingsList` in the TUI and the same rows as
  text in RPC mode. The six old names forward for one release, so a script that calls them keeps working.
- **Four commands stop answering RPC mode with silence.** `tools` and `utility-model` printed into a void
  when no component could render; both now notify the same information, and the TUI path is unchanged.
  `utility-model`, `logs`, `telegram` and the modules command gained argument completion, and the
  constructor-arity probe is replaced by the 1.5.0 selector signature it was probing for.
- **Three tests that did not exist**: the exact registered set, the two modes reaching one writer, and each
  command's RPC shape. A planted revert per half reddens them.

## Skills — 0.2.6 / Core 0.43.38

- **The whisper in an exported session was JSON, not prose.** A context-lifecycle proposal was stored as a
  content array of two text parts, and pi-core's export template falls back to `JSON.stringify` for a
  non-string custom message, so an exported HTML showed `[{"type":"text",…},{"type":"text","text":"[braid-whisper-end]"}]`
  where the reader expected a suggestion. The channel now stores text, envelope first and marker last, which
  is also exactly what the agent reads on resume.
  (2026-11-09: a landing page is a set of mechanisms and a set of refusals)

- **`landing-page` joins the pack.** The family-tree landing was rebuilt against a professional reference
  and the knowledge that made it safe existed only in that wave's report: the rail-and-panel switcher whose
  no-script form is jump links, the timeline drawn as a line with stops, price tiers on shared rows, the
  header action that survives 320px, and the rule that a form with no endpoint is a lie.
- **The refusals are the load-bearing half.** A page whose promise is that every fact has a source cannot
  open with a testimonial from a client nobody served, an invented number, or a contact nobody answers. The
  skill states that before it states any technique.
- **It names the gate that text checks cannot replace**: a headless browser at 320, 375, 768 and 1280 asking
  whether the document is wider than its viewport, and whether any element's box crosses an edge from
  outside every clipping ancestor.

## Core — 0.43.37 (2026-11-08: the shapes were rare, and the instrument policed the wrong text)

- **Measured over the shipped corpus, the seven sentence shapes fired in 8 of 61 files.** 21 hits in
  41,575 words — and 11 of those were the catalogue quoting the shapes it forbids, so the file that defines
  the failure was the file that scored worst. The prose that makes the complaint is not built out of those
  seven shapes; it is built out of long sentences, asides and em-dashes, which the instrument counts
  separately and which nothing has yet acted on.
- **The instrument read comments, not prompts.** Over `packages/*/src/**/*.ts` the voice check scores the
  comments beside a prompt; the strings the agent actually reads were outside its reach until they were
  extracted, and over extracted strings its empty-sentence counter collapses into fragments. A gate placed
  on that path would have policed documentation and passed the prompt.
- **`check-voice.mjs` stays advisory, and the reason is a number.** After the rewrite the only files with a
  hit are the three that must not change — the catalogue, the identity, and a skill whose before/after
  example is deliberate. A threshold low enough to catch a regression fires on honest prose; a threshold
  above the catalogue catches nothing. The band between those two numbers is empty.
- **Eight files rewritten anyway**, each removing the shape it carries rather than paraphrasing it:
  `skill-usage`'s process narration, `paper-writer`'s importance paragraph, `subagent-orchestration`,
  `adversarial-engagement`, `socratic-irony`, the shared engagement fundamentals, and two prompt-builder
  sections.

## Core — 0.43.36 (2026-11-08: the digest reads the window it prints)

- **Two readers of one file disagreed about the same intention.** The checker treats a past
  `expires_at` as a line that aged where it sits, while `--digest` still listed that intention as open
  work — the one surface a successor reads first. The digest now drops an intention whose window closed
  before the reading and prints the stamp on one whose window is still live, because when it closes is
  part of what the next seat has to act on.
- **The window stays the owner's**: nothing here writes a stamp or changes a status; it reads the one
  the writer already recorded.

## Core — 0.43.35 (2026-11-08: a merge report that leads with its own verdict)

- **Two paths merged nothing and told a reader two different stories.** The refusal family opened with
  `NOT merged:` while the already-contained path opened by naming the worker and buried "Nothing merged"
  mid-sentence, under a `(deleted)` line and a diff summary that follows every outcome. A seat read that
  block as a completion and had merged nothing. Every outcome now opens with one of three tokens —
  `MERGED:`, `NOTHING merged:`, `NOT merged:` — across all eighteen return sites, so the first line says
  which of the three happened.
- **A no-op names where the work actually is.** When the named branch's tip is the base itself, the report
  reads every other `worker/<id>/*` branch and names any that carries a commit the base does not hold,
  with its tip and the command that merges it. That is the shape a split branch leaves behind: the
  registry row keeps the branch the tool created, the work landed on one the seat made by hand.
- **Three outcomes, three tokens, one vocabulary**, held by the verify-and-merge verdict fixture: the
  split-branch no-op, the refusal, and a fast-forward twelve commits ahead that must still report
  `MERGED:` first.

## Core — 0.43.34 (2026-11-07: a receipt that names a session file must name one that exists)

- **A close receipt is meant to be re-runnable, and a hand-typed path is not.** Three closes in one
  day recorded a session path that had never existed; the string looked exactly like the real thing and
  nothing but a reader noticed. The close-gate reader gains predicate (e): a row that names a `.jsonl`
  file which is not on disk is refused with the path, in shadow mode as a logged line and in enforce
  mode before any write. Outputs a step produces are not references and are not judged, so a command
  that creates a file is untouched.
- **The recorded instance joins the pinned table**, with its repaired form naming the path through the
  variable the operator actually has.

## Core — 0.43.33 (2026-11-07: a refusal that names the cell moves the model, not the key)

- **The serving cell's capacity is a fact about the model, not about a credential.** Two refusals —
  `prefill_cap_refused`, `the cell is at capacity` — were unclassified; the ring read the status beside
  them and spent a key, then rotated onto a second route that refused the same turn identically, burning
  that quota too. `classifyFailure` now answers `capacity` before the key test, `isKeyRotationError`
  refuses the vocabulary, and the route the turn lands on is chosen by model id through the route
  table's own translation.
- **A per-model death, and it is short.** When no other route serves the id the walk records a
  `model-capacity` death scoped to that id with its own freshness bound, so the diagnostic names the cell
  and the minutes instead of asking an operator to fix a credential.
- **The structural harvest ships beside it.** `mechanism-harvest.mjs` reads pi's session JSONL and emits
  repair-shaped windows — a failing tool result, then a mutation naming the same file or token — with a
  census that adds up (7,933 windows over the corpus, 417 of them file-backed). It is repo-only and never
  published. Its known blind edge is pinned by a fixture rather than rounded off.

## Core — 0.43.32 (2026-11-06: the identity says what makes a sentence noise)

- **Four rules, one of them a test.** The writing block now carries what the reader pays for: a
  sentence with no fact, name, number or action is noise; never tell the reader why the previous
  sentence matters; do not frame an ordinary thing as a revelation; when a concrete word and an
  abstract one both fit, the concrete one is the claim.
- **The catalogue lives in the skill, not the identity.** `tone-quality` names seven shapes — the
  importance paragraph, the revelation frame, the empty intensifier, process narration, the dead
  metaphor, the deleted actor, the clause chain — each with a before and an after drawn from our own
  text, and a line on what the shape costs the reader. The identity stays English and generic; the
  Russian patterns belong to the skill that owns them.
- **An instrument counts them.** `check-voice.mjs` reports per file and per thousand words: hits by
  pattern id, sentences past thirty words, sentences carrying no digit, name or quotation, the em-dash
  rate and the mean sentence length. It exits 0 and stays advisory; a later release sets a threshold
  with numbers rather than adjectives.

## Core — 0.43.31 (2026-11-06: an intent can name when it stops applying)

- **The writer refused a field its reader already printed.** The session-start
  pointer parses `expires_at` off an open intent and prints `EXPIRED` once it has
  passed, while `journal-append` admitted the stamp on `constraint` only, so that
  branch could fire on a hand-edited line and nowhere else. `intent` now carries
  it optionally, through the same one-row set that keeps a constraint's window
  required; every other kind keeps today's refusal, and a stamp at or before
  write time is refused on both kinds, so a past stamp on disk can only be a line
  that aged.
- **The checker holds the same line.** `isStamp` (shape plus `Date.parse`) is one
  predicate instead of three copies, a past stamp on an intent is not a finding,
  an unparseable one still is, and the refactor changed no verdict on the live
  journal.
- **The signal needed no change and got none.** The discoverability fixture now
  proves `EXPIRED` from a line the writer produced rather than from a hand-written
  one. Twenty-five, twenty-six and thirteen journal cases green; the planted
  revert reddens exactly the intent case and nothing else; placement reports zero
  hits over 1092 files.

## Core — 0.43.30 (2026-11-06: the poller lock names the boot the way the kernel does)

- **The boot identity no longer follows the clock.** `readBootIdentity()` read
  `sysctl -n kern.boottime`, which is the wall clock minus uptime; a two-second
  clock step renamed the boot under a running process, so a mastership handover
  between two processes on one boot was refused as `held-across-namespace`. The
  order is now `/proc/sys/kernel/random/boot_id`, then `kern.bootsessionuuid`
  (darwin's name for the same fact), then `kern.boottime` only as a documented
  last resort, then the recorded fallback.
- **The read is injectable**, so a fixture can hand two differing boottime
  readings and one stable boot-session id and observe which source the identity
  took. Five cases pin the stability across a clock step, the boottime
  degradation, the procfs precedence, the fallback, and the same-instance arm
  the incident needed: a live holder on this boot now refuses as
  `held-same-instance` instead of being judged foreign.
- **The acquisition arms, the reason vocabulary and the heartbeat rule are
  unchanged**; the change is confined to the function that names the boot.

## Core — 0.43.29 (2026-11-06: the journal pointer names the intent that is still open)

- **A line count cannot tell a pending install from forty closed outcomes.** The
  session-start pointer was built from the number of journal lines, so a project
  holding a handoff printed the same sentence as a project holding a finished
  week. It now reads the journal, selects the entries whose `kind` is `intent`
  and whose `status` is `open`, and names up to three of them with their age in
  hours, `+N more open` beyond that, under a 480-character ceiling: the intent
  whose `expires_at` has passed is printed as `EXPIRED` with the same age, and
  the sentence asks for what ending it takes.

- **Nothing open means nothing new, and a broken line is not a crash.** With no
  open intent the pointer is byte-identical to the sentence the old code
  produced, which the fixture asserts in full rather than by substring. A line
  that is not JSON, an entry without `kind`, and an unparseable `expires_at` are
  skipped, so a hand-edited journal still yields the count.

- **Measured on a journal that already had handoffs waiting.** Against this
  machine's own project journal the pointer printed three intents 72 hours old,
  which is the class of thing the old sentence hid. Twelve fixtures cover the
  named, expired, overflowing, closed-only and malformed cases; the planted
  revert disables the selection and eight of them redden; the core chain reports
  343 fixtures passed and placement reports 0 hits with 269 excluded.

## Core — 0.43.28 (2026-11-06: the queue is read from the registry, not remembered by the seat)

- **A registry that records what a worker does but not where it sits in a queue
  makes the seat the queue.** The entry now carries `priority` (lower runs
  sooner, unranked last) and `dependsOn`, admission refuses an unknown id, a
  self-dependency and an edge that would close a loop (the refusal prints the
  loop), and `update-worker` may move a rank but never a dependency, because a
  worker that gains a dependency after it started is a second unit of work
  wearing the first one's id.

- **`blocked` is computed, never stored.** A row waiting on an id that has not
  delivered reports `blocked` with the blocking ids named, while the stored
  lifecycle status is reported beside it and never overwritten. Satisfaction is
  `merged` or `completed` and nothing else: a worker that closed, errored,
  stalled or was caught false-done did not deliver the thing the next one waits
  for. A closed row still satisfies its dependents, so the listing reads
  satisfaction against the whole registry before it filters.

- **The listing is actionable order and the old registry still loads.** Rows
  with no unsatisfied dependency come first by rank, ties by admission time and
  id, and blocked rows follow with a `blocked-by:` marker. A registry written by
  0.43.27 has neither field, normalizes to unranked and wait-free on read, and
  writes nothing back.

- **Measured before the merge.** 17 fixtures in the new file, red and green
  around every refusal; the planted revert disables cycle detection and two of
  them redden; the core chain reports 343 fixtures passed; placement reports 0
  hits with 269 excluded; and the satisfaction rule was re-derived outside the
  suite on one registry built by hand, where a dependency in `closed`, `error`,
  `stalled` or `false-done` blocks its dependent and `merged` releases it.

## Core — 0.43.27 (2026-11-05: the ship list stays as it was, and a dropped promise is a failed gate)

- **A case nobody listens to is not a passing case.** Half the fixtures here
  predate the `node:test` rule and carry a helper that calls `fn()` and moves on;
  handed an `async` case it drops the promise, prints its green line and exits 0
  before the case can fail. `packages/core/scripts/check-async-cases.mjs` scans
  every fixture for that shape and fails on a call site that passes an async
  case, while accepting a helper that chains or awaits. Measured before wiring:
  442 fixtures, 51 helpers that drop the promise, 0 async cases handed to one, so
  the gate closes a shape rather than a current pile of failures.

- **A repository tool is not a package entry point.** 0.43.26's notes name
  `packages/core/scripts/prepare-worktree.mjs`, which lives in the repository. An
  attempt to add it to `files[]` was reverted: the fleet pack gate's rule is that
  the tarball ships no `scripts/` entry from outside `scripts/fleet/**`, and the
  gate failed on the addition with the extra path named. The note needs no
  correction; the package needs no new file.

## Core — 0.43.26 (2026-11-05: a new fixture imports node:test, and a worktree resolves what the primary resolves)

- **A rule where there was only habit.** 278 of the 440 test files under
  `packages/` carry hand-rolled runners, each re-deciding exit codes, failure
  reporting and whether to await a case. A census of them could not reliably tell
  a discarded async case from one handled through `.then(fn)`, which is the shape
  where a failing case is counted green.
- **New work only.** An existing hand-rolled runner moves to `node:test` when
  another change already opens that file, so the convention does not turn into a
  278-file backlog nobody finishes.
- **A prepared worktree resolves what the primary resolves.**
  `packages/core/scripts/prepare-worktree.mjs` links every `node_modules` the primary carries,
  including the package-local installs under `packages/*/node_modules`, then
  proves each link by asking node to resolve a real dependency from inside the
  package directory. A detached worktree carries source only, so a chain that
  spawns a package-local `tsc` failed with `MODULE_NOT_FOUND` for a reason the
  change was not, and three workers in one day read that as a broken branch.
  The fixture's control checks out the same ref with plain `git worktree add` and
  requires resolution to fail there, so a passing run cannot be the
  environment's doing.

## Core — 0.43.25 (2026-11-04: the context backstop leaves a countable trace)

- **The 0.90W backstop records that it fired.** The site called the drain and
  wrote nothing, so "how often does it fire in real sessions" had no instrument
  and could not be answered at all. Each fire now appends one line to
  `metrics/context-backstop.jsonl` with the token count, the window, the derived
  ratio and the session.
- **The write cannot break a turn.** A counter that throws inside the turn_end
  pipeline would trade a measurable claim for a torn request, so the append is
  wrapped and an uncounted fire is the failure mode.
- **The fixture asserts the trace, not the intent.** The existing backstop case
  now requires exactly one line per fire and checks the ratio against the
  recorded tokens; removing the call reddens it.

## Core — 0.43.24 (2026-11-04: carries the poller lock's legacy arm)

- **No core code changed.** The version moves so the tree's derived development
  version sorts above `v0.43.23`, and the release that installs the Telegram fix also
  carries the core packages at one version.

## Core — 0.43.23 (2026-11-04: 21 core skills declare their phrases where the matcher reads them)

- **The core skill tree follows the contract it documents.** Of 23 skills, 21 moved
  from a legacy `trigger:` key, a body `## trigger:` heading the validator refuses,
  or no phrase at all, into a frontmatter `triggers:` list. Seven of them had no
  phrase the matcher could read.
- **Three descriptions lose a `Triggers:` tail** the reader silently drops past 200
  characters, and five are rewritten to name the situation they serve. No body text
  changed: the migration moved declarations and nothing else.
- **Reach is not proven by a green gate.** The contract counts, lengths and
  uniqueness; it cannot test whether a phrase appears in anything a person would
  type. Measured on the trigger leg alone, five of eight natural prompts in a
  third-party sample matched no phrase, so the next round belongs to adoption data
  rather than another guess.

## Contrib — 0.1.3 (2026-11-03: the health check rehearses a machine that has no state)

- **A `coldstart` category answers the question the other categories cannot.** Every existing probe
  tests the machine the agent runs on, which is the machine least likely to be broken. The new category
  copies the config manifest into a throwaway home, points `BRAID_HOME` at an empty directory inside it,
  and runs one real process that asks memory, scratchpad, orchestration and bash to answer from nothing.
  It is opt-in, because it spawns a process and a health check nobody runs is worse than none.
- **A rehearsal that writes where it measures fails.** The live braid home is fingerprinted before and
  after, so a probe cannot report a sandbox it did not keep. A boot that fetched pinned packages is a
  warning rather than a pass, because that is what makes a first start slow and network-dependent.
- **The probe reports its own blind spot.** Empty state and a broken path produce the same empty answer,
  so the probe is asked to say which empties it could not tell apart, and the report carries that
  sentence instead of a page of greens.

## Telegram — 0.1.7 (2026-11-03: the poller lock judges liveness by instance and heartbeat, not by a pid)

- **A pid is not evidence across boots.** The lock now records the instance it belongs to (hostname plus
  boot identity) and a heartbeat the holder refreshes on an interval, and the acquisition rule decides on
  those: same instance with a current heartbeat refuses, a heartbeat past the window is taken over, and a
  holder from another boot is judged by its heartbeat alone because its pid says nothing here.
- **A refusal an operator can act on.** The verdict carries a machine-readable reason, and the rendered
  refusal names the holder's identity, pid, start time, role and heartbeat age, so a live holder, a stuck
  holder, a dead container and a garbled file are tellable apart from the message.
- **The upgrade step is a manual one, and named as such.** A lock file written before the identity existed
  carries no heartbeat, so it refuses rather than guesses, and an operator removes it. That refusal is
  deliberate: a record with no evidence cannot distinguish a crashed predecessor from a live container,
  and a silent second poller splits the owner's messages.

## Core — 0.43.22 (2026-11-03: a cold start can be measured before the new machine exists)

- **The health check documents its cold-start half.** `healthcheck`'s skill now carries the reading order
  for the new category: isolation before verdict, verdict before the subsystem rows, and a hang as the
  answer no retry fixes. It also names what a clean machine will not have at all, which no state handling
  can supply: the orchestrator workspace with its briefs, userland skills, and the pane multiplexer.

## Core — 0.43.21 (2026-11-03: a failed synthesizer falls back to text, not to a worse voice)

- **The voice skill stops offering the offline voices as a substitute for a reply.** When the primary
  synthesizer fails, the reply goes out as text with the outage named in one clause, and voice is
  retried on the next turn. The rule is the owner's judgement measured the hard way: a fallback voice
  note was rejected by ear ("не работает так"), while the outage it was covering had already cleared
  on its own. The offline paths stay documented for audio that is not the reply to a message, which is
  what they were always good for.

## Core — 0.43.20 (2026-11-03: the gates learn to see what is being written)

- **The doc gates see the file being written.** `trackedMarkdown` enumerates untracked, non-ignored
  files as well as tracked ones, so a new page no longer passes the local chain and then fails on the
  commit, or worse on CI after the push. A fixture proves an ignored file stays out of the scan.
- **A fixture's own date is data, not provenance.** `check-placement` keeps its ISO-date rule
  everywhere except inside a `test/` tree, where the literal is what the test reads rather than a
  process timestamp nothing reads.
- **The poller lock's exit hook releases only a lock it still holds.** It unlinked by path, so a
  process exiting after a handover deleted the successor's lock and two seats could each believe they
  owned the channel. `releaseHeldLockAtExit` goes through the ownership-checked release; two tests
  cover the successor case and the ordinary one.
- **The journal writer continues its sequence across a rotated archive.** Rotation moves a prefix out
  of the live file, and a writer reading only that file restarted the chain at one, which breaks the
  checker's archive boundary. The writer now reads `journal-YYYY.jsonl` for its floor; a fixture
  covers the first entry after a rotation.

- **The version also satisfies the release gate.** `release:check` derives an iteration version from
  the manifest and refuses a tree whose derived version sorts at or below the highest tag in the
  namespace, so a commit past `v0.43.19` turns the chain red until the manifest moves. The publish
  workflow runs that chain before it publishes anything, so a sibling release landing between core
  tags has to reopen the core line rather than carry a gate it cannot satisfy.

## Skills — 0.2.4 (2026-11-03: the pack learns to bring a tunnel back)

- **A tunnel-recovery skill, generalized past one machine.** `tunnel-control` states the failure before
  the fix: a GUI client's network extension can die while the app stays up, leaving routes through a
  device that no longer carries traffic, so one service times out while everything else resolves. The
  procedure puts reachability ahead of the client's own status, gives a probe ladder per platform, and
  recovers through the client's own control surface, never by killing a process or touching the system
  extension. The arm table is the load-bearing part: a row is usable only with the date its facts were
  derived from an install, and the pack's content scan now refuses a row that claims VALIDATED without
  one, so a capability cannot be promoted by editing prose.
- **One arm is measured and the rest say so.** The macOS row carries the date its facts were derived;
  Happ, Incy, Windows and Linux ship as `UNVALIDATED` with the reason, and the skill's first rule is
  that an unvalidated arm is probe-only.

## Skills — 0.2.3 (2026-11-03: the pack learns to read a CV)

- **A skill for CV work, prose only.** `cv-improvement` carries a metric set with the formula and the failing
  value for each, a failure catalogue keyed to the shape a wrong draft takes, the order to fix them in, and
  the honesty rules that keep a rewrite from inventing a claim. It ships no code and declares no tool family,
  because the judgment is the deliverable. Its phrase list is drawn from wording a user types rather than
  from the subject: the recorded CV prompt that motivated the skill scored zero against the first draft, since
  `cv` is below the matcher's keyword floor and no phrase occurred verbatim, so `my own cv` is a phrase now
  and the near-misses that share its vocabulary still return nothing.
- **The pack's own docs are derived rather than remembered.** `AGENTS.md` names the trigger cap the reader
  actually enforces, the README table lists every shipped skill with its status, `Unvalidated` among them,
  and the README's heading count is a gated claim that fails when the stated number and the directory census
  disagree.

## Core — 0.43.19 (2026-11-03: the pack learns how to write a skill)

- **A skill for writing skills, taken from the two best public teachers and finished with this repository's
  own contract.** The doctrine (a failing baseline before any writing, the form matched to the failure type,
  a description that states conditions rather than the workflow) comes from `obra/superpowers`;
  the should-fire and should-not-fire evaluation set comes from `anthropics/skills`. Neither could supply the
  format half, because both are written for a runtime that has no phrase matcher, no phrase caps and no
  contract script. The landed file passes the shared contract against a planted control that fails by name,
  declares eleven phrases of which none is shared, and carries the six gates in the order a change meets
  them.
- **`meta-improvement` keeps the half it owns.** Its authoring Part 1 moves out with the phrases that
  described it, so one phrase still names one skill; what remains is the experiment loop, with a pointer to
  the new file for everything about the file itself.
- **One clause was reworded to keep a route.** The 23rd skill pushed the word `edit` to the corpus-common
  cut at five of twenty-three documents, and the verify-worker prompt stopped reaching
  `subagent-verification` because of it. The description now says "an ordinary text change", the fixture was
  left alone rather than re-pinned to the new behaviour, and the open item is that the cut was derived at
  twenty-two documents and has not been re-measured at twenty-three.

## Core — 0.43.18 (2026-11-03: braid follows the 1.5.0 harness, and its home link leaves the repository)

- **The harness pins move to 1.5.0 and the three surfaces it changed are handled where they live.** 1.5.0
  validates tool schemas through `pi-schema`, and a `StringEnum` now loses its static type at its one read,
  so the action union is named in the module that reads it; `pi-ai` no longer re-exports typebox's `Type`, so
  the providers builder imports it from the package that owns it and declares the peer floor; and the
  release's fatal-error vocabulary gains one token, mirrored in the two lists that already hold that class of
  literal. Two fixtures pin the behaviour rather than the version: a JSON-Schema coercion case and a cost
  reader that keeps `total` and `totalFromProvider` apart.
- **The package's home link points at the deck, not the repository.** npm metadata is read per version, so
  this release carries the move: `homepage` is `https://kifirkin.github.io` while `repository` stays the
  monorepo, which is why the package page showed the same destination twice.

## Core — 0.43.17 (2026-11-02: a worker session stops being able to message the owner)

- **The telegram extension is a factory-level gate now, and the launch that sets it exists.** The worker
  role used to withhold only the poller control and the pull-inbox: `telegram_send`, both process-global
  send seams and two lifecycle senders stayed registered, and nothing in `packages/` wrote the marker the
  extension reads, so "workers never contact the owner" was prompt discipline. A worker session now returns
  from the factory before anything is registered (the read-only poller liveness probe stays, and reads
  false), and the orchestrator's spawn instruction prints the launch that carries the marker: split the
  pane, `export BRAID_SESSION_ROLE=worker` in its shell, then start the agent, which inherits the variable
  and stays addressable in the agent registry; the command-prefix form is documented for one-shot runs.
  Verified live rather than argued: a worker launched this way sees `worker` in its own environment, the
  consumer test is a census of registered tools and send keys in both roles, and a spawned-child test
  proves the marker in the environment is what the factory reads. Residual, stated: a launch that does not
  set the marker still looks like a seat.

## Core — 0.43.16 (2026-11-02: a skill stops claiming phrases the reader throws away)

- **The trigger caps now fit what authors actually write, and a violation fails loudly.** The reader kept
  12 phrases per skill and dropped the rest in silence, so three skills were claiming words that could
  never match: `braid-reference` authored 16, `pi-reference` 15, `voice-replies` 13, and
  `subagent-verification` had a 66-character phrase against a 64 cap. A question about `polyfill` or
  `braid install paths` did not reach the skill that advertises it. The caps are 16 and 66, and the
  justification is measured rather than argued: a phrase compiles to one word-bounded substring test over
  the prompt, reaches no prompt, and costs the same at any length — 4.35 µs at 50 characters, 4.34 at 66,
  4.32 at 98. So the old numbers bounded shape, not hazard, and the shape they bounded was wrong. A new
  fixture reads the authored files itself and fails naming a skill that overflows, because the reader
  cannot answer the question once the cap has already spent the list.
- **The TypeBox surface is pinned to JSON Schema, so the announced pi-schema swap stays an import edit.**
  A fixture refuses any constructor outside the eight the tree uses, the six features JSON Schema cannot
  carry, and any imported symbol beyond `Type` and a type-only `Static`. The point is timing: the way a
  mechanical swap becomes a rewrite is somebody reaching for `Type.Refine` for a good local reason six
  weeks before the dependency moves.
- **The skills block is priced the way an agent reads it.** The only gate that priced it measured one
  pack; an agent reads the union. Every pack is now discovered from its manifest, each prices separately,
  and one composition over the union prints the total, with controls proving the number moves when a row
  moves and that the union is never the sum of separate renders.

## Core — 0.43.12 (2026-11-01: a skill that says it is retired stops being advertised)

- **A retired skill no longer competes with its successor.** Four skills in the packs declare
  `status: merged` and nothing read the declaration, so `code-search` was still listed beside
  `code-refactoring` — two entries for one job, no sign which was current. A declared status of
  `merged`, `archived` or `deprecated` now rides the exclusion the cache already had, so the catalog,
  the suggestion whisper, the at-use line, both catalog accessors and `list_skills` agree without a
  second concept. The file stays on disk and an explicit read of it still resolves: the skill stops
  being advertised, it does not become unreadable. The status comes from the frontmatter parse the
  trigger phrases already paid for, so no skill file is read a third time.
- **The budget gate it disturbed now tests the rule rather than its own reflection.** One existing
  measurement asserted that every skill in the pack appears in one catalog page; with a retired skill
  legitimately absent, the writer's first repair compared the page to the module's own accessor, which
  is the same code on both sides and cannot catch a _wrong_ exclusion. The assertion instead derives the
  expected population from the SKILL.md files themselves, so a skill retired for no reason in its
  frontmatter reddens the gate. The seat verified that by planting one.

## Core — 0.43.11 (2026-11-01: an owner ruling becomes findable, and the pointer rule stops licensing the skip)

- **The pointer rule no longer licenses skipping the read.** The sentence it carried — `The prompt already
covering the domain is the only reason to skip the read` — named the wrong test: a prompt that covers a
  domain carries a description, a catalog line or an excerpt, and the body is what the agent is supposed
  to read. So it authorised skipping in precisely the case where a summary and the body part company, and
  it called that the _only_ reason, denying the legitimate one. It now reads `If the body itself is
already in this prompt you have read it; if you have only a description or an excerpt, you have not.` A
  new fixture asserts this against the assembled prompt, reddens on three planted licences including the
  retired sentence, and re-runs the whole check against a rebuilt copy of the module with the old
  sentence restored. The behavioural effect is unmeasured and the report says so: this subsystem's claims
  are structural until a probe with a control arm runs.
- **Owner rulings are filed where recall can reach them, and split by layer.** A backfill reads the
  session corpus, decides which user turns are the owner stating a standing instruction, and writes each
  one into the semantic store with a pointer that re-reads the original transcript line. The classifier
  is split along the line the placement gate draws: the generic decision grammar stays in the memory
  layer, and everything braid-shaped — whisper envelopes, a seat's dispatch anatomy, pasted-brief
  headings, session machinery, role vocabulary — lives in the orchestration domain layer that already
  owns those words. A generic layer holding them is what refused this work the first time, at nine
  literal hits with the exclusion budget full.
- **A ruling's tags are derived from the store, because a flat bonus does not pay for rarity.** A
  pre-registered measurement over ten questions found only three reachable answers and reached two of
  them. The rule that did it is the opposite of the intuition: a tag's bonus is a constant, so how rare a
  token is buys the entry nothing, and the only property worth maximising is whether a later question
  names it — which is what store frequency measures. Measured against five control entries, both
  reachable questions then hold rank one. The price is stated rather than hidden: across the twenty
  questions that have an answer in the store, non-expected rulings appear in the top five 33 times
  against 25 before, because a common tag fires on more queries. Four provenance scoring policies were
  then measured as a replacement and none pays: they are inert on this store, and the one shape that
  bites costs more noise and still leaves the target at rank two.

## Core — 0.43.9 (2026-10-31: a query is read as tokens, and the store can be told what to keep)

- **A question could not match a word it contained.** Recall split a query on whitespace alone, so a
  question ending in `APIs?` carried the token `apis?` and never matched the stored word `apis`: the
  content was invisible to the matcher, and no amount of weighting could reach it, because a token the
  matcher cannot see cannot be weighted. Measured on a 260-entry store, that single defect kept a correct
  answer out of a five-item result list entirely; it now returns at rank one. The query is tokenized on
  non-alphanumeric characters as well as whitespace, and the test plants the revert: restoring the old
  splitter reddens exactly the punctuation case and nothing else.
- **Function words stop counting as evidence, and rare words start.** Every query word longer than two
  characters scored the same, so `which`, `should` and `when` each counted as a hit and a long entry
  outranked a short precise one. A generic English stop list and `idf(w) = ln(1 + N/df)` now weight the
  terms, and the effect was measured against a control of five ordinary entries chosen by margin rather
  than by taste: all five hold rank one, and the leader-to-runner-up margins widen from 1.10–1.92× to
  2.06–3.55×. The honest attribution is in the report: the stop list and the weights alone moved no rank,
  because tokenization was the defect; they sharpen what tokenization made reachable.
- **What the store keeps can be configured, and by default nothing changes.** `pruneMemories` ordered
  every entry by utility alone, so a backfilled provenance entry scored 0.53 against a floor of 0.605 and
  a prune one hour after the write kept four of sixty. A reserved partition — entries whose `source`
  starts with a configured prefix may occupy up to a configured number of slots — ships **off**, and with
  nothing configured the prune returns an element-identical id sequence to the previous build at one
  minute, one hour and one day after the write. Configured at twenty slots it keeps twenty of sixty, and
  the cost is stated rather than hidden: twenty ordinary entries leave the store, the reserve is a hard
  cap rather than a home for all sixty, and which twenty survive among utility ties is the shipped
  comparator's order, not anything about the entry.
- **The retrieval goal it was aimed at is one third reached, and the reason is not lexical.** Ten questions
  were pre-registered; a presence scan then showed only three of them name an answer that both exists in
  the corpus and survives the classifier, so the ceiling for any reordering was three. One is now at rank
  one. The second cannot be reached by any scoring change: the winner and the correct ruling match exactly
  the same two query terms, and the 1.5× gap is utility (0.815 against 0.670) plus a project boost the
  ruling cannot earn plus an access boost its rival has. That is a policy question about provenance
  entries, not a ranking question, and it is named here so the next change starts from the measurement.

## Core — 0.43.8 (2026-10-31: the harness stops accusing work that happened, and starts answering from the archive)

- **An unterminated page cannot delete the evidence tail any more.** A redaction of a detected HTML page
  ended at the end of the whole outbound prompt whenever the page arrived without its closing tag, and that
  sanitizer runs on every internal LLM body, judges included. One unterminated page inside one tool result
  deleted 85 of 140 evidence lines and all four ground-truth sections before the model saw them, and a
  verification judge, whose schema has no way to say "cannot verify", then reported work-not-done against a
  delivered project. The span now ends at the end of the enclosing line or at a page cap far above any
  observed page, whichever comes first, and a clamped span logs one line naming the byte count so a tail loss
  is visible instead of silent. The judge's prompt also puts git history, the deliverables manifest and the
  code-changes flag ahead of the bounded sections, so a future bound degrades evidence rather than truth. The
  module had no test before; it has one now, and it carries both directions, including the control that an
  oversized unterminated page is still redacted up to the cap.
- **The loop whisper counts calls, not tool names.** The detector kept an array of tool names and fired on
  sixteen consecutive equal names, so a chain of seventeen different shell commands was indistinguishable from
  seventeen identical retries, and the message claimed "no progress" while looking at nothing but names. In
  the archive that whisper appears in 485 of 2,526 sessions, and both owner-run sessions examined were false
  accusations: twenty distinct commands in one, seventeen in the other. A call now has an identity (name plus
  normalized arguments); consecutive identical calls still fire, two alternating calls still fire, a long
  chain of distinct calls never does, and the sentence names the repeated call and its count instead of
  claiming progress it cannot observe.
- **The archive's own words are queryable.** Every user turn in the session corpus is a quarter of one
  percent of it: 20,484 turns totalling 9.66 MB across 3,833 sessions and 341 projects, out of an archive of
  3.8 GB. A derived index of exactly those turns is built in under two seconds and refreshed by file mtime, and
  a `session ask` verb answers a question from them with citations, excluding the calling session by
  construction. Recall at three is eight of ten on a pre-registered question set, with both misses shown and
  mechanised, and the two existing search verbs are byte-identical when the index is absent.
- **A skill names the family it governs, and the harness says so once, after the call.** A refusal was
  designed, measured and killed: simulated over 703 sessions and 107,463 tool calls, 2 of 30 refused calls
  changed course. The mechanism that ships instead is an at-use inform, one line after a completed call in a
  declared family when the body was never read, off by default, with its falsifier pre-registered: it must beat
  the suggestion channel's own 18.8% read-follow conversion or it is noise to be deleted. Its own verdict is
  undecided at zero informs, and 20 informs with 8 conversions is what would decide it.
- **The obligation rate exists and discriminates.** Per session and per skill, `suggested`, `listed`, `read`,
  `called`, `applied`, where a call made before the read cannot be credited and a read with no call still
  satisfies; an applicable skill with no leg row is counted unsatisfied rather than dropped. `allSatisfied`
  over the sessions that carry both a verdict and a leg row, reported beside the read rate with that
  denominator stated rather than implied, and a gap under five points marks the metric as worthless.

## Core — 0.43.7 (2026-10-30: an ignored skill is visible, and two rates say whether the obligation held)

- **A skill that applied and was ignored is now distinguishable from one that never applied.** The
  subsystem could tell whether an agent read a skill and could not tell whether it should have. It now
  records, per session and per skill, a verdict with the phrase that decided it and where the skill
  declares it: `read`, `ignored`, or `not-applicable`, plus a census row naming the installed skills whose
  files declare no condition at all. The record is additive by construction: a new record kind on the
  existing store, refused by the adoption reader so the two cannot silently merge, and an existing
  reader's output is byte-identical when the record is absent. `ignored` over `read + ignored` is the
  rate nobody could compute before, and it is computable from the record alone.
- **The condition is the author's own declaration, not a coincidence.** Applicability reads the trigger
  phrases the injector already matches, with the injector's own word-boundary rule, so the verdict can
  never disagree with the whisper about whether a phrase is present; 1,098 phrase/text pairs over both
  installed packs were checked for that agreement. The addition is polarity: "do not research this" is a
  session where research did not apply. The negation rule is one cue, not a composed one, so a double
  negative reads as negation and the ignored rate is a lower bound; that is pinned by a test with its
  reason rather than left as a surprise.
- **A skill declares the tool family its body directs, and the session records what it did with it.** Three
  of the shipped skills declare a family, five declare none because a body that governs no tool family
  genuinely has none, and the contract reports both numbers rather than padding the count. The per-session
  leg records `suggested`, `listed`, `read`, `called`, `applied`, where `applied` is ordered: a call made
  before the read cannot be credited, and a read with no call still satisfies. An applicable skill with no
  leg row is counted unsatisfied rather than dropped, which keeps the ignored population inside the
  denominator.
- **The obligation rate ships with its own falsifier.** `allSatisfied` over the sessions that carry both a
  verdict and a leg row, reported beside the read rate with that denominator stated rather than implied,
  and a gap below five points marks the metric as non-discriminating. On a constructed population the two
  rates separate three satisfied sessions from four that all read, so the number distinguishes what it
  claims to.
- **The label vocabulary refuses both spellings on both surfaces.** The source gate's vocabulary was
  uppercase while the spelling seats actually typed was lowercase, so 73 handles sat in 22 fixture files
  the gate never saw, plus 23 glued spellings inside them and 11 more in two files the sweep could not
  name. They are renamed to the fixtures' own subjects, the shared set now matches either case, and the
  history gate's two redundant patterns are gone so one subject yields one problem line. A planted token
  reddens the gate at a named line and column; a word character before a handle, two digits, four digits,
  and an ISO calendar week are none of them hits.
- **A refusal was designed, measured, and killed by its own test.** The candidate enforcement was to refuse
  the first call in a declared family once when the body was never read. Simulated over 703 sessions and
  107,463 tool calls with the production functions imported, 2 of 30 refused calls changed course (6.7%,
  interval 1.8 to 21.3%), 0 of 30 on a stricter reading, and the gate could reach at most 8% of the calls
  it governs. The best case in the data refutes the shape: the model read the body when the body mattered,
  after the work it needed, without a gate. What ships is the measurement that makes that answer
  possible; what does not ship is the gate.

## Core — 0.43.6 (2026-10-29: the rule says one thing, and a merge states what landed)

- **The identity block contradicted itself, and the contradiction is gone.** One sentence forbade
  internal labels in commit messages while the next sanctioned the commit subject as a seat for them, so
  the rule could be quoted in either direction and nothing could be gated against it. It now says one
  thing: a branch name may carry an internal handle for the operator, a commit subject must not. The
  file gate's own comment, the design research behind the rule, and the open-source readiness audit all
  already said subjects stay clean; the block was the outlier.
- **A merge states what landed.** Git derives `Merge branch '<name>'` from the branch name, so every
  merge out of a worker branch published a handle nobody chose to write: 14 of the 24 merge commits then
  in this repository carried that shape, and no gate read commit messages. The merge path now passes the
  landed commit's own subject, and refuses the merge when it cannot read one, because the fallback is
  precisely the derived subject. A probe through the real tool on a two-parent merge shows the landed
  subject before and after; against a build with the change reverted it prints the derived one.
- **History has a gate now.** `check:commit-subjects` reads every commit since the newest tag reachable
  from HEAD, merges included, and refuses internal-label tokens and the branch namespace a merge subject
  inherits. Its range re-anchors at each release, and the summary line carries the range, the baseline tag
  and the head, so a recorded population names the revision it certifies. Both workflows now fetch full
  history, because a shallow clone has no tag to anchor the range, and the gate fails closed rather than
  certifying nothing.
- **One vocabulary, two surfaces.** The label patterns the source gate used moved into a module both
  gates read, so a token added once is refused in files and in history. The source gate's behaviour is
  unchanged, proven by the same planted token caught at the same line and column either side of the
  extraction.
- **The spelling seats actually typed is refused.** The shared vocabulary is uppercase, and the lowercase
  form slid through: it is refused in history now, where the population has no fixture strings to
  confuse it, with three near-miss cases in the fixture proving a word character before the handle, two
  digits, and a four-digit run are not hits. The source surface keeps the uppercase vocabulary until the
  lowercase strings inside fixture names are swept, which is tracked rather than assumed.
- **The fixture builds its own repositories.** A tag and a clean range, a planted label reported with its
  sha, token and subject while a clean commit beside it stays unreported, a tagless tree refused with a
  reason, the subject git itself derives from a worker branch, and the lowercase spelling with its
  near-misses. The label tokens are composed at runtime, so the fixture does not plant what it tests.

## Core — 0.43.5 (2026-10-28: the runtime suite runs eight files at once, and a planted hang still dies at its cap)

- **The core suite stopped waiting on one file at a time.** Its 320 files ran serially in 640s; eight in flight measured
  157s here, a 3.9x drop, with every file's own result unchanged: 320 passed either way. Results print in fixture
  order, so the fixture lines of two runs of the same tree still match and a failing file's own output stays under
  its line; the summary tail carries the run's wall clock, so that line differs whenever the run did.
- **Width sixteen is past the knee, and the numbers say why.** It bought 8 to 14 seconds of makespan over eight and
  cost 82% more total work, 2,490s against 1,364s, doubling the median file's duration from 3.5s to 7.3s and turning
  eight files red. The default is the machine's own parallelism capped at eight, and `--jobs 1` restores the serial
  order a bisect needs.
- **The default cap moved from 30s to 60s because the cap was making the verdict.** A file's own duration grows by
  1.03x to 2.5x beside seven others, and the slowest file without an allowance of its own takes 21.5s alone; in the
  pooled run measured for this release `fleet/test-drain-contention.mjs` took 33.9s, which a 30s cap kills as a
  timeout the code did not earn. The three declared allowances stay: they bound wedges, not durations.
- **The pool cleans up after itself.** SIGINT and SIGTERM kill every live file group before the runner exits, so a
  cancelled run leaves no detached children; a `PI_TEST_ROOT` that resolves to nothing is a failure instead of a
  green run of zero files; `--timings` and `--timings-json` expose the durations a width has to be argued from.
- **The new fixture pins the contract, and it was made to fail before it was trusted.** It checks the three outcome
  classes, the exit code, that a hang is killed at its cap rather than awaited, and that two one-second files at
  width two overlap. At width one the two pool assertions redden and print the numbers that explain it: 2,278ms for
  the pair, and 2,188ms of summed file duration inside a 2,192ms run.
- **A telegram fixture stopped inheriting the machine's own poller state, and its five siblings followed.**
  `busy-steer.test.mjs` failed deterministically on any machine where a live pi process held the poller ownership
  lock, because the extension correctly refuses to start a second `getUpdates` consumer and every delivery wait then
  starved on a poller that never polled. It now pins `BRAID_HOME`, the lock path and the session role for the whole
  case, and so do `coalesce`, `inbound-queue-durability`, `collision-aware`, `collision-idle-ctx` and `index`, which
  inherited the same state: the whole telegram suite now runs green beside a live seat, where five of its files
  previously failed up to twenty cases each. A refused start names its three causes instead of starving mute.
- **The runner names what it is waiting on, and the width it was given.** A run that has printed nothing for 30
  seconds says once which file is holding the line, so an ordered flush that stalls on one slow file is visible
  instead of looking like a hung suite. The contract fixture now also pins `--jobs` by census: a runner that ignores
  the flag is caught, where before it passed every check in the file.
- **Four claims the runner made about itself were wrong, and the sentences moved rather than the behaviour.** An
  invalid `PI_TEST_TIMEOUT_MS` now warns like its siblings instead of silently keeping the default; the loader
  allowance is 200s because twelve cases over five lanes is three waves of a 60s driver cap, not two; `SKIP` is keyed
  by path relative to the test root, and its dead entry for a file that exists nowhere is gone; and the verdict's
  reliance on the file's output pipes closing, not just its exit, is now stated and pinned by a fixture, because a
  helper holding the inherited stdout keeps the file open past its own exit.
- **Three fixtures were printing a verdict their cases had not earned.** Their local `test()` helper called an
  `async` case and discarded the promise, so the case ran detached: a rejected case was marked as passing, the tally
  read `0 failed`, and only Node's default unhandled-rejection handler made the exit non-zero. With nothing keeping
  the loop alive past the summary, the same file printed `7 passed, 0 failed` and exited 0. Both halves are fixed -
  the helper awaits its case and the call sites await the helper - and a rejecting case now fails the file.
- **A cleanup kill no longer fails a case because the process left first.** `fleet/test-cli.mjs` failed under a loaded
  pooled run with `kill ESRCH`, because the supervisor had already exited when the signal arrived. A gone process is
  what that cleanup wanted, so `ESRCH` is accepted there and any other errno still fails the case; the four kill
  sites share the one helper.
- **The suite's tally stopped counting modules it never judged.** The run counted every walked `.mjs` as a passed
  fixture, so three shared modules that assert nothing and the root aggregator added five to a number readers
  compare between runs. They are now declared in `packages/core/test/runtime/fixture-manifest.json` with a reason each, the run
  lists them beside the count instead of running them, and `check:suite-coverage` fails in both directions: a
  counted module that cannot fail, and a declaration for a module the tree no longer carries.
- **A run that is interrupted leaves nothing behind.** `SIGINT` and `SIGTERM` killed every live file group but not
  the per-file temp sandbox the runner creates, so every interrupted run stranded one directory. The handler now
  sweeps them too, and both signals keep their exit codes.
- **The telegram suite stopped leaving 246 directories per run.** Its runner spawned each file with no `TMPDIR`, so
  every per-case tree a fixture made landed in the machine's real temp directory and stayed. Each file now gets its
  own sandbox, removed when it settles and on a signal, with the per-file `BRAID_HOME` and poller lock derived from
  it so nothing a child writes to temp lands outside it.
- **Two fixtures stopped deciding their verdict from a fixed sleep.** They waited a guessed number of milliseconds
  for a chain of deferrals and then read a count, which failed 19 times in 130 loaded attempts; they now poll for
  arrival, hold until the count stops moving so a double send is still caught, and say which way a count went wrong.
- **`scripts/prompt-capture.mjs` renders a build's assembled prompt and diffs two captures.** Two captures of one
  build are byte-identical, each hunk is labelled with its prompt region, and the header lists the surfaces the
  pinning hides. The misdirection audit's third probe pointed at a two-build prompt diff no tool could produce;
  it names this one now.
- **Two files earned a longer allowance from measurement rather than from their idle duration.** `test-pack-provenance`
  and `test-braid-home-containment` sit at 48.3s and 47.2s beside seven other files under load and at 28.1s and
  21.9s one at a time, so a pool on a box slower than this one would have killed them for the box's weather.

## Core — 0.43.4 (2026-10-28: the pane guide is named for the model, and a seat can hand over)

- **The skill about panes is named for what it teaches.** Workspaces, tabs, panes, opaque ids, read sources and the
  agent lifecycle are not Herdr's inventions, so a skill named after Herdr read as a product scope rather than a
  model. It is `pane-topology` now: the containment model leads, every fact that is Herdr's stays named as Herdr's,
  and the triggers include the three tool names, so a model that has the tools but not the product word still finds
  it. Three trimmed tool descriptions, the prompt-builder table row and the six fixtures that pin the shipped name
  follow the rename.
- **`subagent-orchestration` carries the self-transfer procedure**: what opens a handover (a newer build, changed
  settings, an exhausted seat), the ordered steps, which side closes which pane, and the `wait:false` trap with what
  it costs, since a blocked predecessor holds the channel after it has already handed over.
- **`test-skills-floor` no longer requires a naming coincidence.** Its trigger assertion held only because one skill
  was named after the multiplexer whose tools share its prefix; it now carries a positive control and asserts
  whichever of the two renderings the real inputs produce.

## Core — 0.43.3 (2026-10-28: one description, two intros, and a gate that keeps them honest)

- **The registry page and the repository page open with the same claim.** The npm README still opened with a summary
  the manifest no longer carried, so the two surfaces described one product in two sets of words. Both files carry the
  manifest description between `<!-- braid:intro:start -->` and `<!-- braid:intro:end -->`, wrapped for reading.
- **A gate holds them together.** `npm run check:readme-sync` compares the two blocks to each other and to
  `packages/core/package.json` with whitespace normalised, and names the character where a pair diverges. A drift in
  either direction fails the chain, so the next edit to the description has to reach both pages in the same commit.
- **`braid` is a keyword on every package in the family**, so the five registry entries share one discoverable term
  instead of four different word lists.

## Core — 0.43.2 (2026-10-28: the artifact check waits out the publish it is checking)

- **A 404 seconds after our own publish is a lag, not absence.** npm acknowledged the `0.43.1` publish, a read forty
  seconds later answered 404, and the version became servable four minutes forty-six seconds after the
  acknowledgement. The packument is served with `cache-control: max-age=300`, so that window is a cache refresh rather
  than a broken publish. The comparison step read the 404 as "not on the registry, nothing to compare", exited 0, and
  the job went green without comparing anything. The read is now retried inside a bounded grace window (360 seconds
  over 15-second intervals: 25 reads, 24 sleeps of the window, both parameters env-overridable). The bound is a count
  of reads, not a deadline, so a slow read cannot hide an attempt.
- **A green run can no longer be read as a verified one.** Every branch that cannot obtain the artifact emits
  `::warning title=Registry artifact not verified::` naming the fact and the reads spent, and appends one line to the
  run summary that distinguishes verified equal, differs, and not verified. A failure that is not a 404 is reported at
  once: waiting does not change what it says about the registry, and the window covers propagation only.
- **The artifact's own verdict is now on the run page.** A run whose step skipped its comparison carries a warning and a
  summary line that say so, which is the difference between "the release was checked" and "the step ran".
- **The package description names the suite the way the repository names it.** One character, no behaviour.

## Core — 0.43.1 (2026-10-28: the artifact check says what it ignored instead of failing silently)

- **A step that cannot fail the job can no longer fail it silently.** The runner invokes the artifact-check body as
  `bash -e`, and the body read the comparison's exit status on the line after the comparison. A difference returned 1,
  `-e` ended the step there, and the `::warning::` the step exists to print was never reached: the `0.43.0` run went
  red with no output at all. The body now opts out of the runner's shell options explicitly and captures every status
  it inspects inside an `if`. A fixture drives the body extracted from `.github/workflows/publish.yml` itself under
  `bash -e`, so a copy of the body cannot pass while the workflow runs something else.
- **The comparison ignores three environment-derived fields, and names each with its reason.** `branch` says how the
  packer checked the tree out (a tag is detached in CI), `packedAt` is a clock, and `shaShort` is git's abbreviation
  length, which is a property of the clone's object database: 8 characters here, 7 in a fresh checkout of one commit.
  The equality line now prints the fields it replaced and why, so an equality reached by normalising reads differently
  from one reached by comparing everything. A field present on only one side stays a difference, which keeps "delete a
  field to make a pair compare equal" itself a difference. `name`, `version`, `sha` and `dirty` are still substance.
- **The short sha has a stated length.** The provenance writer asks git for exactly eight characters instead of
  inheriting whatever abbreviation the clone needed. The comparison normalises the field anyway, because artifacts
  packed before this release carry seven.
- Three other places read bare `git rev-parse --short` for a version suffix, a prerelease tag and a placement stamp.
  None of them is compared against another environment's value, so they are left alone and named here rather than
  changed in passing.

## Core — 0.43.0 (2026-10-28: a long session stops killing itself, and the pages stop describing what is not there)

One release for everything after `0.42.1`. The versions between were base bumps: they were never tagged, so no reader
could install them, and their sections are folded here.

### Core

- **The context meter measures what the provider counts.** It reported "the tokens that will be sent on the next
  request" while computing a character walk at four characters per token over a partial span. A live session read 51%
  while the wire carried 1,147,002 tokens against a 1,048,576 window, so the arm thresholds, the 0.90W backstop and the
  emergency offload were all reading a number that could not reach them. The estimate now calibrates against the
  provider's own usage (median of the last eight pairs, ratio clamped) and every rendered number carries its
  provenance, `measured` or `estimated`. The measured error: 78.9% of the branch's mass outside the walk, 2.55
  characters per token against the assumed 4.00, and 14 image blocks counted as zero.
- **A request that cannot fit is refused before it is sent.** `presend-budget` compares the calibrated payload plus the
  requested output budget against the resolved window and refuses with one line naming the numbers, the window, the
  overage and the remedy. It runs the chunked compaction once, re-measures, and only then allows the send. A
  context-length 400 is classified as request-shape and is never retried as transient.
- **The compaction queue drains only where the loop cannot dispatch.** The `turn_end` drain and the arm-time fire are
  gone; arming only queues, and `agent_settled` is the unconditional drain. Below the 0.90W backstop a queued steer at
  a turn boundary started a request the armed drain then aborted, which the session reported as an API error. The
  0.90W backstop survives as the one deliberate exception, because a run kept alive by continuous steers never settles
  and overflow costs more than the turn the deliberate abort can lose.
- **A self-started wake stops feeding a failing route.** A monotonic per-session counter of consecutive run-ending
  provider errors is asked through the existing turn-start predicate; above the threshold, timer wakes, watchdog
  escalations and waking whispers are demoted to non-waking delivery. The content still arrives and one line announces
  the episode. Five existing signals re-open the gate, plus a floor sparser than the observed retry cadence.
- **One delivery prints one snapshot.** A heartbeat could print a configured tier boundary (`Context at 30%`) beside a
  live measurement, and an agent then repeated the contradiction in its own reasoning. A delivery now carries a single
  measurement taken at delivery, its label is that measurement, percentages carry the meter's provenance word, numbers
  that change no decision are dropped, and a collapsed family is re-labelled from the newest arrival rather than the
  first.
- **The publish step compares the artifact it served.** `pack-compare` unpacks the checkout's pack and the registry
  tarball for the same version and reports what differs. The step reads the registry, never a rendering surface: its
  first version inferred from the job's step summary and reported success while comparing nothing.
- **Gates report the population they actually scanned.** `check-placement` and `check-doc-links` skipped their own
  file, so the first printed `1017 of 1018` and a worker transcribing that line into gate evidence was refused by the
  merge rule. Both now count their own file and list it as a documented exclusion from matching, and a fixture asserts
  the two numbers stay equal.

### The package surface

- **The skills README describes the skills that ship.** It documented a 31-row catalogue while the package carries
  eight, so most of the page described another package's files and one row described a skill that exists in no tree.
  The page now has one row per shipped skill, taken from each `SKILL.md`'s own trigger, and it names which three carry
  `status: deprecated` and where their successors live.
- **Descriptions say what a reader can do.** "Standalone", "markdown-only" and "no runtime dependencies" are true of
  every package in the catalogue and useful to no reader; the private gateway no longer appears in published metadata.
  Internal material left the public pages rather than being softened in place.
- **Every count on the surface is derived.** Where a README states a number, the report carries the command that
  produced it.
- **Two skills could not fire, and now they can.** `adversarial-engagement` and `socratic-irony` carried trigger tails
  of 222 and 212 characters against the trigger parser's 200-character cutoff, so both loaded with zero triggers.
  Rewritten, they parse ten and six phrases, and a pack fixture fails on a description that cannot fire or on a tool
  name no installed package declares.
- **`design-system` uses the CLI it had called aspirational.** `@google/design.md` is published; the skill had been
  building a manual workaround around its supposed absence.

### Removed

- **`/vision-model` and `/max-power-model` are removed.** Both shipped with a one-release warning and two have passed
  since. Image analysis resolves through the current model when it accepts images, else the merged role's first
  image-capable entry, and `model-resolver` no longer reads the vision key at all.

### Also in this line

- **`SETUP.md` told readers the pi peers were unconstrained.** All five manifests carry `^1.2.0`; a wildcard accepts
  any pi, a caret says which SDK surface the extension was written against.
- **A test fixture no longer hangs instead of reporting.** `fleet/test-drain-atomicity` attached its exit listener after
  the kill, so a child that finished first left the promise unsettled and node exited 13 with every assertion green.

## Core — 0.42.1 (2026-10-27: the package carries its changelog, a publish checks what it served, and two measured friction classes lose their cause)

### Core

- **The changelog ships with the package.** `npm`'s `files` allowlist is package-relative and the repository keeps
  one changelog at its root, above `packages/core`, so no allowlist entry could name it and an installed `pi-braid`
  carried no changelog at all. A `prepack` step now stages that file at the package root and a `postpack` step removes
  it, so the artifact carries the released tree's own notes rather than a second copy that can drift. The staged path
  is gitignored, so an interrupted pack cannot leave a checkout reading as dirty, and the bytes in the tarball are the
  bytes of the root file.
- **A publish now compares what it served.** `pack-compare.mjs` unpacks two tarballs, normalises the one field that
  cannot be reproducible (`build-info.json`'s `packedAt`) and reports what else differs, with three exit codes so
  "equal", "different" and "could not read" stay distinguishable. `publish.yml` runs it after the publish and after
  the release entry, tag runs only, and **warns** rather than fails: a byte comparison would be permanently red here
  (two packs of one tree differ in hash and size), while the content comparison is exact. The step becomes blocking
  when it has a record of being right on this repository.
- **The provenance writer must be last.** A lifecycle step of the package's own (the changelog staging above) may now
  run before the writer, and the checker identifies the writer by the script that reaches the shared generator rather
  than by whichever `node` script the body runs first. A body that still leaves a command after the writer is refused,
  because anything after it can mutate the record it computed.
- **A missed path names the cheaper instrument.** One steer line per turn, in the whisper family that already
  carries error bursts, when a tool result shows the path did not exist: it names the path and the instrument that
  would have found it (`ls`, `find`, `explore_paths`). Measured before this change: missing-path failures were the
  largest single tool class in this machine's transcripts, two thirds of them in sessions that never listed a tree.
- **Two schemas stop making the model guess.** `list_skills` treats a paging-only call as `action: "list"` instead of
  failing, and argument validation now names the values it would have accepted (the `think` tool's enum and its
  required `decision` field were the two most frequent victims) instead of only saying validation failed.

### Also in this line

- **The session scanner can name its window.** `session-scan.mjs` gained `--since <ISO>`, filtering on each session's
  own recorded start rather than the file's modification time, and every report now prints the cutoff it applied. A
  resumed session's mtime moves while its first prompt does not, which is why a release-window measurement could not
  be re-cut to the same population before this.

## Core — 0.42.0 (2026-10-25: the skills catalog is in the prompt, and work that moves re-points it)

### Core

- **The skills catalog is rendered in the prompt** - the `skills-loading` section
  now lists every visible skill as one `- name: description` row, with the read
  path derived from the skills' own file paths, so a domain match is in front of
  the model instead of behind a tool call it has to decide to make. A thin
  opening prompt carries no domain vocabulary for the keyword scorer, and the
  measured consequence on the class of sessions those prompts open is a skill
  load rate of zero. The section measures 8,903 bytes / 2,226 estimated tokens on
  this repository's 22-skill pack at this repository's own 58-character skills
  path, and 11,366 bytes / 2,842 tokens on a live 27-skill two-pack catalog (a
  55-character install path plus the user-global skills directory), against 756
  bytes / 189 tokens before it: braid suppresses pi's own catalog, so the floor is
  an addition of 8,147 to 10,610 bytes on every request rather than a swap. Both
  are renders, not constants. The section states the catalog's own read root, so
  the byte count follows that root one byte per character — the 55-character
  install path renders 8,900, a 66-character local-packages path 8,911, and a
  path 43 characters longer renders 43 bytes longer — and the worked examples it
  derives from the active tool set move it too: a different tool representing a
  family the section already illustrates is a byte (8,902 with `herdr_agent`
  where this render names `herdr_layout`), and a family joining or leaving the
  active set is a whole example.
- **Work that moves re-points the catalog** - a drift trigger in the `tool_result`
  handler fires one steer line when the session's own read/edit/write calls
  accumulate entries in a new work area, so a catalog rendered against one
  directory re-points at itself when the work moves. Its bounds (two entries,
  twelve calls between fires, three per session, quiet for the same window after
  a skill surface) sit beside the text they point at.
- **The floor has an instrument** - `packages/core/test/runtime/core/session-scan.mjs`
  scans session transcripts and reports the thin-prompt read rate, drift latency,
  and the bytes of skill surface injected per session; the floor text, the drift
  sequence, the instrument and its twin labelled cases are each pinned by a test.

## Core — 0.41.2 (2026-10-25: the runtime floor is Node 24, and a red file prints its own output)

### Core

- **The declared runtime floor is Node 24** - `engines` promised `>=22.19.0` in
  all six manifests while the release ran on the 24 line, so the gate that
  reports red and the gate that decides a release were never the same runtime.
  The floor is `>=24.0.0` in the six manifests, the `ci.yml` matrix runs the line
  `publish.yml` uses, and three requirement tables, two sentences of the telegram
  README and one comment in its client follow it. `node:sqlite` says it is
  experimental, once per process at import, on every 24 release before 24.15, so
  on the floor `fleet status` answered correctly and still wrote a warning nobody
  documented: `journal.mjs` withholds that one warning for the length of its
  import, and is now the fleet's only importer of the module. The CI job's
  timeout goes from 15 to 30 minutes, the allowance the release path already
  gives the same chain.
- **A failing test file prints its own output** - the runner named a red file and
  its totals and dropped the assertion text with the child's streams, so reading
  a red run meant repeating it, through a container on CI. A failing or timed-out
  file now prints the end of its own output under its line, bounded to 40 lines
  and 4,000 characters, with the number of lines it left out and the command that
  prints the rest.

## Core — 0.41.1 (2026-10-25: delivery by the queue section, a lease column nothing reads, a store version)

### Core

- **A queued message is retired only by the section that carried it** - the
  carrier tested the body anywhere in the prompt, so a charter that repeated the
  instruction word for word was read as a delivery even with the queue section
  dropped. Each prompt builder now returns the section it appended together with
  that section's ids, and the carrier checks the section's own sentence and each
  message's line against the prompt. A turn kind that appends nothing carries
  nothing, and the same plant leaves the row `recorded` with no delivery columns.
- **The lease keeps `expires_at`, and no code reads it** - `liveLease` filtered on
  state alone, so a lease a minute past its expiry still kept a second supervisor
  off the node. Making the column authoritative would hand one node to two
  drivers, since a legitimate tick ran 32.7s under write contention against the
  30s the column is written with. It stays nullable and unwritten because the
  schema-1 build names it in its lease INSERT, so dropping it would leave every
  store this build writes unopenable by a rollback.
- **The store records the shape it has and refuses a newer one** - a store
  carrying a schema version above this build's is refused with one sentence,
  rather than opened and failing inside a statement.
- **A deferral is recorded beside the store** - a maintenance pass that met the
  write lock deferred in memory only, the tick then threw `database is locked`
  from the sweep after it, and an overdue ask stayed open with nothing an operator
  could read. Both passes now share a bounded wait and record the deferral in
  `store-deferred.json`, the one place writable while the journal is not; the
  first pass that gets through copies it into the journal and removes the file,
  and `status` prints the deferral it can read and exits non-zero on a store it
  cannot open, so the reason the fleet is idle survives the state that produced
  it.

## Core — 0.41.0 / Telegram — 0.1.6 (2026-10-24: the supervisor fleet ships)

### Core

- **The fleet ships as a command** - `packages/core/scripts/fleet` was in the
  repository and in no tarball: the manifest's allowlist stopped at `dist`,
  `src`, `docs`, `skills` and four top-level files, so the supervisor and its
  four operator commands existed only in a checkout. The allowlist now names
  `scripts/fleet/**`, and a `bin` entry puts them on PATH as `pi-braid-fleet`,
  named for the package because a bare `fleet` can be shadowed by unrelated
  tooling. That entry exposed an entry-point test that could only be true in a
  checkout: npm links a bin as a symlink, so `process.argv[1]` keeps the link's
  spelling while `import.meta.url` names its target, which had made an installed
  command load, match nothing and exit 0 in silence. The guide is
  `packages/core/docs/FLEET.md`.
- **The duplicated-effect guard refuses before the call runs** - a tool call whose
  effect may already have applied is refused, within the run being resumed; a
  queued message is consumed only when a turn's prompt carried it; and tier A is
  written only from a driver's own delivery event rather than guessed at, so a
  steer that was not delivered leaves its message to the next turn.
- **The control channel and the asks** - the control channel keeps its ownership
  straight in and out, an expired ask is claimed and its default queued in one
  transaction, a live owner keeps its turn, and an idle supervisor leaves.
- **A drain waits out the store lock instead of throwing** - the journal installs
  its busy handler before anything that can block, and the drain records what it
  did when it gets through.
- **Packaging is held to a real artifact** - `test-pack-ships.mjs` packs the
  manifest through `npm pack`, reads the tarball's file list, extracts it outside
  the repository, and drives the four commands and a supervisor start from there.

### Telegram

- **The owner's reply reaches the envelope** - `IncomingOwnerMessage` carries an
  optional `replyTo`: the replied message id, whether that message was ours or the
  owner's, and a one-line excerpt capped at 120 characters, read once from the
  update the poller already holds and inherited by every delivery variant (plain
  text, photo, voice, document, and text+document). The envelope renders it
  directly under the sender line, as prose the agent can quote back rather than a
  field to parse, and the excerpt comes from `reply_to_message` itself rather than
  a `getMessage` round trip, so the receive path gains no new failure mode. A
  missing or malformed reply field degrades the reference and leaves the delivery
  untouched.

## Core — 0.40.6 (2026-10-23: version truth, post-compaction resume, the journal, fleet v0, self-tooling fixes)

### Core

- **The instance line names the running pi-core** - it read `pi-core vunknown` on
  every session: the version came from a filesystem walk that resolves the running
  entrypoint and searches its ancestors, and the managed install keeps that
  entrypoint as a plain shell shim in `bin/` with the package in a sibling
  `install/releases/<version>/node_modules` subtree, so the walk always
  exhausted. It now reads the `VERSION` export, which names the library braid is
  loaded into; the walk still supplies the binary, the package folder, and a
  fallback version when the export is absent. The same pass re-derives the
  extension-API guard's frozen surface from the installed declarations (seven
  members it lacked) and removes a fabricated `ExtensionContext` augmentation
  that declared members existing in neither version, inviting calls that would
  compile and do nothing.
- **The journal** - an append-only record a replacement seat can act on. The
  writer owns the sequence number, assigned under the scratchpad's cross-process
  store lock, the write time and the provenance, and refuses a decision without
  its reason, a constraint without an expiry, or an evidence list that is empty
  and not flagged unverified; supersession appends, leaving the earlier line
  byte-identical. A separate checker with its own parser fails per structural
  defect, and with `STALE` when a task was closed with no entry for it. The path
  is derived once, so the writer, the checker and the session-start pointer
  cannot name different files.
- **Deferred compaction obeys one turn-boundary rule** - the rule that decides
  whether a deferred `ctx.compact()` may abort a run at a turn end existed twice,
  as a local predicate and as an inline copy, and both read a missing stop reason
  as loop-done. It moves to `lib/events/turn-boundary.ts`, an allow-list over
  `stopReason`; an unreadable or unrecognized boundary parks, and a caller holding
  no boundary keeps the prior contract. The heartbeat's hand-off into the arm path
  had no witness (deleting the argument left the suite green), so a fixture now
  drives the real scheduler handler and reddens on exactly that deletion.
- **The post-compaction resume** - `resume.json` is filled from the scratchpad
  checkpoint log, and the resume wake stays above the whisper cap that had been
  swallowing it.
- **Fleet v0** - a journal-backed supervisor with four commands and a crash drill
  that measures duplication, in `packages/core/scripts/fleet`.
- **The presend guard joins by normalized id and can cap request bytes** - the
  guard looked a request's model id up under the catalog's own spelling, so a
  route sending `deepseek-v4.1-flash` against a catalog id `deepseek-v4-1-flash`
  resolved to no window, and the arm that exists to stop a doomed send never ran
  for that model. The index answers exact ids first and a lowercased dash-form key
  second, dropping a normalized key that two catalog models would answer
  differently with. A declared `maxRequestBytes` adds a byte arm over the
  serialized payload, and one warn line per request above `reportBytesAbove`
  carries the byte count, the model id and whether a cap exists.
- **One compact instance line** - the line repeated the working directory pi
  injects natively as `<cwd>` and had lost the fields that made older blocks
  useful. It carries the loaded braid install root, the session model and
  provider, the PID, the session id and true skill and memory counts under a
  320-byte cap. The rule is written at the renderer and pinned by fixtures: the
  system prompt is a cached prefix, so only process-stable facts belong there, and
  the volatile statistics stay in the `system_info` tool.
- **Three self-tooling reports that were untrue** - the heartbeat's verification
  counter recognised tool names, so a session whose investigation ran through
  `bash` probes counted as zero; the orchestrator's population-stamp parser
  accepted one lowercase word as a unit, so a real stamp read as unreadable and a
  merge ran with no recorded population; and the turn-end hygiene latch re-armed
  against a 50% bar while the arm that fired was 45%, so one whisper re-injected
  on every turn and the percent ladder never rendered from 45% upward.
- **Reach before the read** - `list_skills` rows carry the price of the read they
  name (lines, bytes, chars, estimated tokens, the file's headings with line
  numbers, and the section count). The heading parse is fence-aware, because 45
  of the pack's 293 heading-shaped lines sit inside code blocks, and measurements
  are memoized on mtime and size, with read failures left uncached.
- **A local voice path, measured** - `scripts/voice-spike/` holds the recorder,
  the resident synthesiser and the batch harness that time the speech path end to
  end on this machine: native throughout (`whisper.cpp`, AudioQueue), because
  neither torch nor onnxruntime installs on Intel macOS.

## Core — 0.40.5 (2026-10-20: package discovery metadata)

### Core

- **The published manifest carries the discovery keyword** - `pi-coding-agent` is
  what npm-driven package directories index on. It had been added to the repo root
  manifest, which is private and never publishes, so the shipped `pi-braid` package
  carried `pi-package` but not this one while all four sibling packages carried both.
  The keyword now lives in `packages/core/package.json`, the manifest the registry
  receives. No code, no behavior, no API change.

## Core — 0.40.3 / Contrib — 0.1.2 (2026-10-20: blank tool inputs, npm: entry resolution)

Two packages moved since the 0.40.2 train. Skills, providers and telegram are
unchanged, and the publish workflow skips them as already on the registry.

### Core

- **npm-pinned extensions are discovered again** - `discoverTopLevelExtensions`
  resolved `npm:` specs only inside the managed install tree of the pi runtime,
  so a workspace whose extensions are pinned by `npm:` name (the supported
  install path) resolved nothing and braid reported no top-level extensions at
  all. The managed root is now searched ahead of the global root and the global
  root is kept as the fallback; a live probe went from 0 discovered to 9 against
  real settings.
- **Blank tool inputs are read as absent, and blank required inputs are refused
  by name** - a client that emits every schema key sends `""` for the unused
  ones. In eight tools that blank was consumed as a value: a blank `limit` and a
  blank `minAge` converted to `0` and disabled the cap they were meant to apply,
  a blank `tag` was stored and rendered as an empty group, a blank `claimId`
  became the tracking key for the rest of the session, a blank `summary` recorded
  an unfindable task as done, a blank `output` answered "no topic drift" for a
  check that never ran, blank `explore_paths` hypotheses produced an empty report
  instead of a usable error. Optional selectors now fall back to their documented
  defaults and required ones are refused with the parameter named.
- **Schema pointers and source contracts stop binding to line numbers** - the
  schema generator resolved each row's evidence on one exact line, so any edit
  above that line failed the build for a key that had not changed; three rows had
  already drifted and `release:check` was blocked behind them. The named line is
  tried first and the file is searched after it, the evidence must still live in
  the named file, and the published `x-source` names the line it was found on.
  The browser screenshot contract asserted a constant that had moved into the
  shared resolver, and its replacement form was satisfied by the import line
  alone; it now asserts the delegation, the resolver's fallback expression and
  the shipped default.
- **Ecosystem crawlers can find the package** - the root manifest carries the
  `pi-coding-agent` keyword the sibling packages already carried, which is what
  the `pi-package` directory source indexes on.

### Contrib

- **Blank tool inputs across the contrib modules** - the browser tools, the
  codebase and diff tools and the healthcheck tool read a blank selector as a
  value, so an empty `query`, an empty path or an empty quality reached the
  implementation; each now resolves through one shared input reader that treats
  a blank field as absent. JPEG capture quality continues to default to 75.

## Core — 0.40.2 / Telegram — 0.1.5 / Providers — 1.0.6 / Contrib — 0.1.1 (2026-10-17: orchestrator close gates, npm-first docs, multi-client tunnels)

The four packages whose shipped content moved since the 0.40.1 train.
`pi-braid-skills` 0.2.2 is the first single-package release of the npm
trusted-publishing path, sequenced separately from this train (its own section
below); its outcome decides whether this section is ever tagged.

### Core

- **The release path is the publish workflow** - `CONTRIBUTING.md` step 5 and
  the `release-pipeline` skill name the tag that releases: `npm install` at the
  root after the manifest bumps, `npm run ci:check` before the tag, an annotated
  `v<core version>` published by `.github/workflows/publish.yml` through npm
  trusted publishing (OIDC, no token in any repository file), and the iteration
  tags (`v<version>-main.N`, `<workspace>-v<version>`) that never publish.
- **Orchestrator close gates** - a close's `files` row that carries a
  population stamp is read against the tree at the revision the stamp names,
  and a count below that revision's tracked-entry census refuses the merge
  before any ref moves; a recorded production write is refused unless the same
  close records every preflight piece its class names; every gate row is read
  for well-formedness at close, in shadow mode by default under the new
  `braid.orchestrator.closeGateWellFormedness` setting. The tool surface prints
  the population comparison beside the outcome line.
- **Provenance in the tarball** - `prepack`/`postpack` write `build-info.json`
  (package name, packed version, commit sha and branch, dirty flag, pack time)
  into every artifact and remove it afterwards, and each manifest's `files`
  allowlist ships it. `packages/core/docs/LOCAL_DEV.md` states the reading rule: `sha` plus
  `dirty == false` is what says a tarball is a clean checkout of a named
  commit.
- **Peer ranges state the pi floor** - the manifests carry `^1.2.0` for the
  `@earendil-works/*` peers and `^1.1.38` for `typebox` instead of `*`, and the
  update pipeline rewrites those ranges alongside the exact pins, so the floor
  moves with the runtime instead of drifting behind it.
- **Docs** - `CONTRIBUTING.md` leads with `pi install npm:pi-braid` (one
  command, no clone, no build) before the contributor flow; cross-package links
  label their target by repository path; the README badge states the peer rule
  instead of a stale minimum; the `TOOLS.md` document rewrites its enablement
  reference, adds a Command catalog of extension slash commands, and gains a
  `network-monitor` row naming `braid.contrib.networkMonitor`; `ROADMAP.md`
  records the per-package tag namespaces and the `tunnel-control` verdict.

### Telegram

- **HTML parse mode auto-selects only on a tag Telegram parses** -
  `hasHtmlTags` now requires a well-formed tag whose name is in Telegram's tag
  set, so a body carrying `<n>` or `<b/>` goes out as plain text, where those
  characters reach the reader literally, instead of selecting HTML and being
  refused whole as an unsupported start tag.
- **Docs and manifest** - the README leads with the `pi install` one-liner, and
  the manifest carries the provenance pair and the peer ranges above.

### Providers

- **README and manifest only** - no source file changed in this release: the
  delta is the README's `pi install npm:pi-braid-providers` one-liner and the
  manifest's version, peer ranges (`*` to `^1.2.0`), provenance pair and
  `build-info.json` entry. The release spends a version number on prose and
  manifest metadata rather than on source.

### Contrib

- **`network-monitor` speaks two clients** - the v2RayTun-only probe becomes a
  client-adapter split (`clients.ts`, `tunnel.ts`), so the watcher reconnects
  v2RayTun over app deep links and Happ over its network-extension profile
  (`scutil --nc stop|start`); `outageThreshold` (default three consecutive
  failed probes) keeps one failed probe from toggling the tunnel, and the
  `braid.contrib.networkMonitor` block is re-read while the extension runs.
- **The per-module off switch holds on both loading paths** - the new shipped
  `module-toggle.ts` reads `braid.contrib.<name>` inside each extension's own
  factory, because pi loads the `pi.extensions` entries directly and never runs
  the bundle; only a literal `false` disables, and an absent key or an
  unreadable settings file reads as enabled.
- **Docs and manifest** - the README's module table names the second client and
  its settings table gains the `networkMonitor` row and the literal-`false`
  rule; the manifest carries the provenance pair and the peer ranges above.

## Skills — 0.2.2 (2026-10-17: pack provenance and README repairs)

- **Provenance in the tarball** — `prepack`/`postpack` write `build-info.json` (name, version, full and short commit sha, branch, dirty flag, pack time) into the pack and remove it after, and the manifest's `files` list ships it, so a packed `pi-braid-skills` names the commit it was packed from.
- **Cross-package README paths** — the prose that says where sibling skills live labels them by their repository path (`packages/core/skills/…`), the form the link rows and the other READMEs already use, instead of the checkout-relative `../core/skills/…`.
- **`v2raytun-reconnect` becomes `tunnel-control`** — the skill gains its second and third clients (Happ, Incy; the v2RayTun arm is validated, the other two refuse until validated), and the README row carries the new name, the three-client description and the `KEEP` verdict.

## Core — 0.40.1 / Providers — 1.0.5 / Skills — 0.2.1 (2026-10-15: gallery metadata repairs)

- **Core README badge** — the pi-coding-agent minimum states `1.2.0` (the current pi line), not the stale `0.85`.
- **Cross-package README links** — links that left their own package in the `pi-braid` and `pi-braid-skills` READMEs now point at the repository on GitHub, so they resolve on the package gallery instead of breaking or landing on unrelated content.
- **Providers manifest** — `pi-braid-providers` declares an `exports` entry, matching its sibling packages.
- **Release date** — the first-public-release heading below carries the true publication date, 2026-10-15.

## Core — 0.40.0 / Telegram — 0.1.4 / Providers — 1.0.4 / Skills — 0.2.0 / Contrib — 0.1.0 (2026-10-15: first public release)

The first npm publication: all five packages go out together at the versions
above.

### Core

- **Prerelease tags come from the derivation, and a check guards the pair** —
  `packages/core/scripts/tag-prerelease.mjs` writes the annotated
  `v<derived version>` tag at HEAD, refusing a detached HEAD, a dirty tree, an
  existing tag, a name that is not a version, and a version that does not sort
  strictly above the highest existing `v*` tag. The derivation moves to
  `packages/core/scripts/lib/version-derivation.mjs`, which the publish path
  imports, so a tarball and its tag cannot disagree about the version they
  name; `release:check` joins `ci:check` and validates the tag against
  `package.json` (annotated, agreeing, ordered per semver.org 2.0.0, build
  metadata ignored). The core base moves to `0.40.0`, above the last released
  tag, and the tag scheme is the one recorded at the top of this file.
- **Vision and document tools offloaded to installed packages** — the contrib
  `vision` extension (`analyze_image`) and `read-document` extension
  (`read_document`, `render_pdf_page`) are removed. Image and document
  capabilities come from the installed `@getpipher/vision` (`describe_image`)
  and `pi-docparser` (`document_parse`, `document_search`,
  `document_screenshot`) instead. Every internal reference — the path-security
  read allowlist, the enforcement investigation/routing/probe sets, SOP
  extraction, the task-boundary signal, heartbeat verification sets, browser
  guidance, tool profiles, and the docs — points at the replacement names, and
  the now-unused `pdf-parse` dependency is dropped.
- **Role merge: maxPowerModel folds into utilityModel** — one key, one
  resolver, one auxiliary tier per chain. Every caller chain drops the
  duplicate tier: verify/hypothesize/think try the merged role first, the
  judges and claim extraction keep it as the cheap first tier, and
  `judge-budget` walks session → utility. The classifier's four
  `modelPreference` values collapse to two orders: `quality` (session first)
  and everything else (role first); `max` and `speed` stay accepted but now
  equal `balanced`. The `"max-power"` tier label leaves
  `ClassificationResult` and critic stats.
- **maxPowerModel deprecated alias** — a settings file that only carries the
  legacy key still loads it under `utilityModel` for one release, with a
  once-per-process notice; the first role write removes the legacy key in the
  same settings transaction, and `/max-power-model` set/show/clear operate on
  the canonical key.
- **visionModel deprecated alias** — `resolveVisionModel` keeps its name and
  the legacy key keeps priority for one release. Without it the chain is the
  session model when image-capable → the merged role's first image-capable,
  route-usable entry → the first available image-capable model. The
  `/vision-model` command warns on use and is removed next release.

- **pi 1.2.0 across the family** — the pinned `@earendil-works/pi-agent-core`,
  `@earendil-works/pi-ai` and `@earendil-works/pi-coding-agent` family moves
  to `1.2.0` in the root manifest and the providers package. The
  whisper-delivery branch test re-points its third-branch stub at 1.2.0's
  run-start entry and asserts that entry exists on the prototype before
  stubbing it, so the next rename is a named failure in the fixture instead
  of a stack trace from inside pi-core (`8dd7fd82`, `c6d40853`).
- **Runtime state resolves through the braid root at call time** — every
  writer that folded `os.homedir()` into a module-load constant now resolves
  `BRAID_HOME` (else `<home>/.pi/agent/braid`) per call, so a pin set after
  import is honoured; a relative or blank `HOME`/`BRAID_HOME` is refused
  with the offending variable named instead of creating state inside the
  current project. The write-decision log, episode, scratchpad, semantic,
  orchestrator lock and worker registries, checkpoints, error log, evidence
  pool, degradation state, analytics metrics, hints, workspace snapshots and
  skills-adoption stores all follow; the adherence, telemetry, tags and
  sessions sinks move under the root; the heartbeat report compares
  realpaths for its entry guard; the error-tracking listener drains its
  refused store at warn instead of surfacing an unhandled rejection; and
  readers that can miss (the error list, the semantic load, the adoption
  rollup) degrade instead of throwing (`5bbdb77f`, `eead4ff3`, `30bcb697`,
  `45066f58`).
- **Module toggles persist in braid's store** — a toggle writes
  `braid.modules` to `braidDir()/projects/<project>/module-overrides.json`
  (temp-file-plus-rename, siblings preserved) instead of creating
  `<cwd>/.pi/settings.json` in a stranger's repository. Reads merge pi's
  agent-directory settings file with braid's store, later wins per key; the
  project-scoped `braid.modules` block is no longer a source, because it is
  pi's file behind pi's project-trust gate and that answer is not available
  while extensions load (`5bbdb77f`, `eead4ff3`).
- **State paths are held by checks, not convention** — a new
  `check-write-scope` scan fails the chain on a production write whose
  target can resolve into the cwd unless the call carries a reasoned
  allowlist entry; containment children drive each package's real writers
  under a pinned `BRAID_HOME` and assert the project tree and the default
  HOME tree stay untouched; and the four copies of the braid-root rule
  (core, telegram, providers, contrib) are compared shape by shape, so one
  package's guard cannot drift from the others (`e91ca9d6`, `f14cb5ef`,
  `f029fb35`).
- **Rotation size notice lands at the turn-end flush** — while a run is
  streaming the notice is sent as a park-class steer, so it is delivered at
  the same turn end instead of queuing on the one-message-per-run-stop lane
  (median delivery latency on the session corpus was about 12 minutes, and
  most notices landed after the agent had already acted on them). An
  unresolved-advisory registry, retired by the message append events, keeps
  a second notice of the same kind from stacking, with a 30-minute TTL for a
  lost event and a clean map at session shutdown; the notice body states the
  age rule, so a header stamp older than the last `context_compress` or
  `finalize` reads as already satisfied (`5038b448`).
- **Once-per-session whisper slot claimed before the first await** — the
  guard was read before an awaited delivery batch and written after it, so
  two overlapping prompt builds both delivered every once-per-session
  whisper and a session start could see the hygiene line twice; the slot is
  now claimed synchronously at block entry (`26fd5e0f`).
- **Doc references and instruction strings are derived, then repaired** —
  `check-doc-drift` derives its subject set from the docs' inline code spans
  and resolves every strong identifier against the source, with a
  `doc-ref-exempt` annotation for deliberate mentions and recorded host and
  package names; a new `check-instruction-strings` walk of emitted string
  units fails on a tool name that is not registered, an action outside its
  tool's enum, or an action quoted for a tool with no action parameter. Both
  run inside `ci:check` and print their counts. The pre-existing findings
  were recorded as baselines (seven doc-reference rows, eleven instruction
  rows) and then repaired: the tool descriptions name
  `context_compress(action=archive)` and `context_navigate(action=...)`
  instead of the retired names, and the docs point at the live `signals.ts`
  exports, the `tool_call` event, `ClassificationResult`,
  `setGlobalLogLevel` and `typeRoots` (`195a8c89`, `199883e0`).

### Telegram

- **MarkdownV2 emphasis converts to HTML, one entity per pair** — a body
  carrying `**bold**`, `__underline__`, `~strikethrough~` or `||spoiler||`
  under `parse_mode: "Markdown"` shipped its markers literal, because the
  guard checked delimiter balance rather than dialect; the delivery format
  now rewrites balanced pairs to `<b>`, `<u>`, `<s>`, `<tg-spoiler>` and
  `<code>`, escapes HTML-reserved characters outside author markup and code
  spans, and reports a per-kind conversion count. A `__x__` pair emits `<u>`
  (it used to emit `<i>`, which no MarkdownV2 pair means); unbalanced or
  identifier-like markers stay literal; the parse_mode schema and tool
  descriptions name the legacy dialect and point at HTML; and an over-cap
  render splits to fit instead of failing at the API (`7e649f5c`,
  `22fe46e6`).
- **State root** — media and pause state move from pi's agent directory to
  `braidDir()/telegram`, with a read fallback to the pre-move files; the
  voice download, poller lock, media, pause and live-update defaults resolve
  through the same root and refuse a root that is not absolute
  (`e91ca9d6`, `f14cb5ef`).
- **Peer dependencies declared** — `@earendil-works/pi-ai` (whose `/compat`
  subpath the pinned `1.2.0` exports) and `typebox` join
  `@earendil-works/pi-coding-agent` as peers, matching core and contrib, so
  a strict-layout install resolves every value import the shipped sources
  make (`typebox` had been a devDependency only).

### Providers

- **State files refuse a root they cannot resolve** — the
  `HOME || USERPROFILE || "."` fallback is gone; a base that is not absolute
  is refused and the caller warns or stays in memory instead of writing
  beside the cwd, the presend flush skips with one warn when the root is
  underivable, and the presend root, key ring and route state resolve
  `BRAID_HOME` at call time (`5bbdb77f`, `eead4ff3`, `f14cb5ef`,
  `f029fb35`).

### Contrib

- **State paths follow the package's braid-root mirror** — observatory
  recordings, browser screenshots, the scraping profile, the reconnect lock
  and the healthcheck probes resolve through the mirror and refuse a
  relative or blank home; the healthcheck writers resolve core's live
  `healthcheckDir()` through `pi-braid/lib` instead of binding the default
  at module load, and the report CLI refuses a relative root with exit 2
  (`e91ca9d6`, `f2413cde`, `f029fb35`).
- **`pi-braid` declared as a peer** — the shipped sources import
  `pi-braid/lib` for the shared classifier, the event and session-start
  helpers, `getExtensionState` and `healthcheckDir`; the package now
  declares the dependency instead of relying on the monorepo's tsconfig
  path mapping.

## Core — 0.3.2-main.18 (2026-09-18: configured context window end to end)

Everything since core `0.3.2-main.17` ships in this release; telegram is
unchanged at `0.1.4-main.3`.

### Core

- **Configured context window enforced end to end** — the configured cap
  (`braid.context.contextLimitTokens`) is plumbed into the session model at
  run start so pi-core's own threshold compaction and overflow detection
  execute the cap; the turn-end act's deterministic slide fires regardless
  of `compaction.enabled`; the single pending-compaction slot became a
  bounded drain-and-coalesce queue that keeps archive anchors; one shared
  token formatter across whispers, context_inspect, and tool feedback; and
  read-only surfaces read other extensions' state through the real session
  store (`6dfd3f67`).
- **Memory write gate** — a review-before-write predicate now fronts the
  episode writers: signal-free tasks are rejected, dead solution fields are
  repaired from the task, and exact/near-repeat (task, solution) pairs are
  deduped against recent episodes (`32de2aba`, `5c319a77`, `2a5ef5fe`).
  Configurable via `braid.memory.writeGate` (enforce/warn, per-site opt-outs);
  an append-only write-decision log plus metrics and junk-scan scripts make
  gate health measurable (`0b1aa6c9`, `cd5e2387`).
- **Recalled memory fencing** — memories recalled into a session are fenced
  as non-user context, so stored notes can no longer masquerade as operator
  instructions (`f76c2d80`).
- **Context management** — live context usage is measured per turn and acted
  on before sessions grow (`698c168e`); compactions only run when the agent
  loop is done (`84b3fad9`); slide and archive move the live working set
  (`7dc0eb25`); a manual compaction is a full stop — the queued flush replay
  is held and swallowed so no assistant turn resumes from pre-compaction
  input (`7203dd73`).
- **Prompt identity refresh** — senior-craft wording, new
  PLACEMENT_DISCIPLINE and SELF_AUDIT blocks, policy sections relocated
  (`0a5246ba`); scanner-clean self-audit wording (`803a45ae`); mirror guard
  and result schema in worker identity (`b66f69ef`).
- **Orchestrator tooling** — worker registry with atomic writes and a
  duplicate guard (`f1bd20ca`); structured worker lifecycle actions and a
  check-worker verdict (`312e7cb7`); the verification judge gained a
  self-state claim class — delivery/liveness claims must cite a probe,
  honest hedging stays exempt (`dad58772`).
- **Skills** — settings-driven session profiles and a boot hint
  (`5226e368`); one-shot skills-boot whisper (`7b8fdad6`); new
  probe-evaluation, misdirection-audit, and placement-discipline skills
  (`3832df99`); the skills package joined the local publish pipeline
  (`6f6b6b66`).
- **Timer recovery scoped to the owning session** — persisted-timer
  restoration no longer crosses session boundaries (`7d3c6f89`).
- **Classifier empty-label fix** on reasoning-capable session models
  (`7e0813f6`); edge/WAF challenge-page dumps redacted from internal request
  bodies (`959ce4e0`).
- **Coverage** — root typecheck and lint now cover all four code packages,
  with surfaced findings fixed (`103f7e79`); dead verification module
  dropped (`c7d5ace1`).
- **Hygiene** — whole-tree private-data scan (`1929e02b`); placement checker
  for provenance tokens, domain literals, and home paths (`8a1b408c`);
  session provenance stripped from comments, tests, and docs, with
  comment-discipline and commit-subject rules added to CONTRIBUTING
  (`599ae15f`); knip dead-code detector adopted report-only (`737f6363`).
- **Docs** — compaction message-loss investigation preserved as a historical
  record (`050e80f9`); skill/suite counts drift-proofed (`61b35d1e`,
  `b6b80f8d`); setup requirements and security policy corrected
  (`9d9b166f`).

### Telegram

- **Voice STT hardening** — an ordered key pool (explicit key, `BRAID_TG_STT_KEYS`, macOS keyring, env candidates) advances on 401/403/429 and quota-class failures and remembers the winner; transcription is bounded to two passes with an ffmpeg-amplified retry; the chat-mode model default moved to a stable performer; the failure line carries diagnostics, never key material (`38bb5ba6`).
- **Long-by-default owner messages** — settings-driven caps replace the one-size truncation (`e8190b4b`).
- **Awareness catalog honesty** — the TG inbound row reports the live poller state instead of asserting unconditional reachability (`82bd2f83`).

### Providers

- **OpenRouter removed** — venice (a0 proxy) is the only registered provider (`bc672e35`).
- **Reasoning-model fixes** — thinking "off" maps to wire-level none (`fcb3e4d9`); developer-role-incompatible qwen backends are marked per model (`0656aa36`).
- **Venice catalog robustness** — cost is always emitted as a finite number so unpriced models can't break the usage path (`0ec40974`).

## Core — 0.3.2-main.17 / Telegram — 0.1.4-main.3 (2026-09-11: swallow-catch triage, dead-export removal, poller self-heal)

- **Swallow-catch triage** — 176 repo-wide swallow sites triaged to zero unexplained; 4 real silent persistence failures now logged (timer savePendingTimers/persistTimerToDisk, enforcement tag persist, budget double-swallow), 39 boilerplate catch comments upgraded to real whys (`fccfef81`); **dead-export removal** — 68 unreferenced exports deleted across 35 files, −717 lines (`6f0daebb` + `ae7a05d4`/`22036a12` follow-ups).
- **Poller self-heal across reloads** — pi-core emits session_shutdown on every agent-session reload; the telegram poller now survives it (intent flag + session_start re-arm) and telegram_send warns when the inbound poller is off at send time (`2937941e`).

## Core — 0.3.2-main.16 (2026-09-11: scanner HOME hardening, legacy-comment cleanup)

- **Scanner HOME hardening** — `check-private-data` throws on missing HOME, providers typescript pin aligned to 6.0.2 (`5f404c82`); **legacy-comment cleanup** — deleted legacy echo comments and step narration from `src/**`, shrinking the shipped dist (`ffd3f2df`).

## Core — 0.3.2-main.15 (2026-09-11: wake-retry hardening, wake-window proof, publish-readiness fixes)

- **Wake-retry hardening** — wake outcome timeout 60s→240s; redelivery deferred during
  pi-core auto-retry via bounded `retryHoldUntil`; wake attempts capped 5→3 with
  `braid.timers.maxWakeAttempts` setting; wake-gate arms on idle input only (`1b0cfed1`).
- **Wake-window proof** — empirical stress fixture (407 lines) proving the prompt-entry
  wake window closed under load: no lost wake, no double delivery, no cross-run leak, hold
  semantics verified. Scheduling pi-core-independence audit: 10 paths INDEPENDENT, 1 ADAPTED,
  2 accepted tested invariants; zero code changes required (`498b3a73`).
- **Publish-readiness** — core tarball: dead `CHANGELOG.md` files entry removed, `docs/`
  now shipped; skills catalog corrected 23→27 in README/AGENTS/SETUP (`effd859e`).

## Telegram — 0.1.4-main.2 (2026-09-11)

- **telegram_send description rewrite** — 1659→983 chars, decision-first with worked
  examples; targets concise-path misprediction (7 mispredicts observed 2026-09-10) (`c22f79c7`).

## Core — 0.3.2-main.14 (2026-09-09: skills rollup, judge chunked evidence, WAF excerpt redaction, surface discipline)

- **Skills rollup** — claimed-vs-actual load counters split, `scoreSkill` retuned,
  needs-refresh descriptions refreshed (`e47e1036`); durable per-session adoption
  records + monthly adoption-rate rollup split worker|orchestrator (`334afdd4`).
- **Judge chunked evidence** — RLM-style chunk summaries for task evidence beyond
  the cap (`955ce1c2`).
- **WAF excerpt redaction** — Venice WAF challenge-page excerpts stripped from
  stored history and the warn sink (`c8255b33`, providers-side `ring-lifecycle.ts`).
- **Surface discipline** — `SURFACE_DISCIPLINE` identity block with lockstep test
  and slop diff-scanner shadow (`bed9b39a`).

## Core — 0.3.2-main.13 (2026-09-05: prompt-builder hygiene + stale-toolResult offloader)

- **Prompt-builder hygiene** — the resources catalog section collapsed to a `list_skills` pointer,
  memory-section counts removed, threshold literals cut from the prompt (they live in the owning
  config), and herdr tool one-liners gated behind herdr availability (−1001 chars baseline).
- **Stale-toolResult offloader** — new `braid.context.staleToolResultOffload` setting, **default
  OFF**: stale tool results are offloaded losslessly to disk and replaced in-context by a stub;
  idempotent and bounded.
- **Hermetic test re-baseline** — 97/97 suites pass with temp-HOME fixtures (no dependence on the
  live agent home).
- **Durable skill adoption counters** — per-skill suggested/loaded counts + lastAt persist across
  sessions in `skills-usage.json`; `skill_stats` gains an all-time section; best-effort writes that
  can never break the suggestion path.
- **Prettier drift cleared repo-wide**; `format:check` added to `ci:check` (root and core);
  config-example documents both context settings (`contextLimitTokens`, `staleToolResultOffload`).
- **Telegram voice STT 401 fix** — chat-mode STT now derives its default baseUrl from the
  userland venice catalog (`venice-catalog-base-url.ts`, mirroring the providers reader) so the
  deployed gateway-era `A0_VENICE_API_KEY` pairs with the gateway that accepts it;
  `BRAID_TG_STT_BASE_URL` still wins, transcriptions mode unchanged.
- **Small-correctness batch** — `prompt_inspect` includeTools/includeSkills now actually
  exclude their sections in braid-composed prompts (the old patterns never matched the braid
  prompt shape and always reported "0 lines removed"); `v2raytun_reconnect`'s rendered one-liner
  no longer truncates mid-sentence; the watchdog tunnel canary probes `getMe` on getUpdates
  failure so sibling-consumer conflicts no longer bark tunnel-down at healthy pollers;
  `context_inspect` surfaces last-compaction loss counters (compacted → kept) in the loss line;
  `context_compress` deep_clean feedback reports an estimated cut like archive/slide.

---

## Core — 0.3.2-main.12 (2026-09-04: config-tunable context limit)

A config-tunable context limit — `braid.context.contextLimitTokens`
(in `~/.pi/agent/settings.json`) caps the effective window braid computes against, while the
provider catalog keeps model truth. One pure resolver (`resolveContextLimitTokens` /
`getResolvedContextWindow` in `lib/config/braid-settings.ts`) owns the precedence: owner cap →
model/provider window → caller default; invalid values are ignored with a once-per-process
warning. All three window consumers read through it:

- **Density evaluator hardcode fixed** — the fast density path divided by a hardcoded 100k
  window and fired density triggers ~3x too early at a 262k window; it now uses the resolved
  effective window (100k only when neither the cap nor the provider window is known).
- **Percent math honors the cap** — context tiers and percent-of-window gates divide by the
  effective window, so percent advisories stay meaningful under an owner cap instead of
  referencing a window the owner has deliberately shrunk.
- New config test `test-context-limit-config.mjs` covers resolver precedence and consumer
  wiring.

---

## Core — 0.3.2-main.11 (2026-09-03: token-gated advisories, heartbeat self-state, rollback guard)

Token-gated advisories plus a heartbeat self-state line, fixing three confirmed production
findings from long-session audits — most importantly that percent-of-window gating is
unreachable on 1M-token windows, where a measured session fired zero high-context advisories
across 154 turns at 150-238k tokens. The agent's self-identity now states honesty explicitly:
"an honest self-aware agent with a metacognitive suite and extras on top of pi."

- **Token-gated advisory path** — the context-lifecycle proposal real-need gate and the
  urgent-bypass were percent-of-window only; at a 1M window they are unreachable. Gates now
  open on EITHER arm — percent (sub-1M windows) or tokens (min(percent, token) semantics):
  actionable at ≥ USAGE_TOKENS_CRITICAL (100k), urgent at ≥ HYGIENE_AUTO_COMPACT_HARD_BACKSTOP
  (140k), escalated wording (archive-or-handoff) at ≥ new USAGE_TOKENS_ESCALATE (200k) — single
  owner context-thresholds.ts. The compact-nudge message and the context-manager audit
  recommendations / branching trigger carry the same token arms. Acting path (auto-compact
  ACT ladder) untouched.
- **Heartbeat self-state line** — every heartbeat summary (tick batcher and the delayed-flush
  builder) gains ONE ≤40-token self-state line right after the clock:
  `self-state: ctx 213K tok · cache 96% · dup 39 · tps-ema 87`. Context tokens are a live read;
  cache-hit share (cacheRead/(input+cacheRead)) is captured per assistant message and lands in
  the context-heartbeat JSONL telemetry; near-duplicate count comes from the density evaluator;
  tok/s trend is the existing EMA. An unavailable metric renders `n/a`, never zero.
- **Auto-rollback test-debug guard** — new `lib/detection/test-burst.ts`
  keeps a bounded per-session ring of tool outcomes fed from the enforcement tool_result handler
  and classifies test-runner bursts (runner commands, pass/fail counts, assertion errors).
  autoRollback — the single DECISION point — now withholds the destructive rewind when the burst
  is test-dominated (≥3 errors, every one test-marked, ZERO non-test failures) and downgrades to
  whisper-only: the degradation advisory still fires (heartbeat + enforcement paths),
  degradation state is not cleared, and genuine degradation with non-test errors rolls back
  exactly as before.
- **Tests (metric pinning)** — `test-advisory-token-gate.mjs` (source scan: advisory gates
  reference token constants; functional: proposal fires at 20%/120k tokens, suppressed at 20%/80k,
  urgent at ≥140k), `test-heartbeat-self-state.mjs` (line format, n/a tolerance, summary
  integration, cache telemetry), `test-test-burst-rollback-guard.mjs` (classifier cases,
  suppression on test-dominated bursts, no suppression when errors span non-test tools,
  autoRollback end-to-end both ways).

---

## Core — 0.3.2-main.10 (2026-09-03: time-awareness)

One owner-timezone clock for everything braid renders, plus the telegram truncation contract
and inbound timestamps. Companion telegram release `0.1.4-main.1`.

- **One local-time formatter** — new `lib/utils/local-time.ts`:
  `formatLocalTime()` renders `HH:MM TZ (UTC±X)` (with optional `YYYY-MM-DD` date) in
  the owner time zone — `braid.timezone` in settings.json, default `Europe/Moscow` —
  and `formatWhisperClock()` renders the compact `HH:MM TZ` header form. Fixed-offset
  abbreviation map (MSK, YEKT, …) because CLDR renders Europe/Moscow as "GMT+3". Every
  braid-facing time string now routes through it; the scattered
  `toLocaleTimeString()` call sites (timer set/list text, timer-reminder "Fired at:")
  are gone.
- **Whisper header timestamps** — the central envelope builder
  `formatWhisperEnvelope()` (whisper-format.ts) renders
  `[braid-whisper - <subsystem> @ 17:05 MSK]`, so every `sendTrackedMessage` whisper
  and the telegram inbound builders carry the generation/send clock: the agent can
  tell a fresh whisper from a stale re-injection. A source-tree scan test pins that
  no hand-built envelope literal can bypass the formatter.
- **Fresh clock** — every heartbeat summary (both builders) prepends
  `now: <YYYY-MM-DD HH:MM TZ (UTC±X)>`; the prompt-builder gains a 30-minute datetime
  drift guard: when >30 min have passed since the last datetime anchor, a one-line
  `datetime-refresh` whisper re-anchors the clock (the re-anchor IS the rate limit —
  exactly one refresh per window). Fixes long sessions reasoning on a
  session-start-stale clock.
- **Timer honesty** — timer fire text now reads
  `set for 16:58 MSK (UTC+3), fired 17:05 MSK (UTC+3) — drift 7m`; the
  set-confirmation and `timer list` render the owner-TZ wall clock with the date.
- **Reachability catalog** — the once-per-session hygiene whisper gains a
  6-channel "can reach you" block (enforcement whispers, heartbeat, watchdog, timers,
  context-lifecycle proposals, TG inbound) with rough cadences, ≤80 tokens.
- **Identity reword** — IDENTITY_INTRO now reads "You are Braid, a
  self-aware agent with a metacognitive suite and extras on top of pi"; README
  taglines match.
- **Telegram truncation contract (telegram 0.1.4-main.1)** —
  `telegram_send` gains explicit `limit` (chars) and `strategy` ("truncate" | "error")
  params. Over-limit WITHOUT an explicit choice now errors to the agent (stating the
  limit + the options: rich:true / shorter text / explicit strategy) — the silent hard
  truncation fallback is gone (zero silent truncations; the crafting distillation
  stays). An explicit `strategy: "truncate"` is the only hard-truncate path and skips
  crafting; `rich:true` split-to-fit is unchanged. Tool description states the limits
  explicitly.
- **Telegram inbound timestamps** — `TelegramUpdate.date` now renders as
  `@ HH:MM TZ` in the `[braid-whisper - telegram]` header of BOTH inbound builders
  (poller + agentic inbox), using the telegram-local mirror of the core formatter
  (the package cannot import core — established watchdog-tunnel mirror pattern;
  parity pinned by its own test).
- Version bump: `0.3.2-main.10`. Telegram version: `0.1.4-main.1` (corrected: a
  `0.1.3-main.1` would have been a semver downgrade from `0.1.4-main.0`).

---

## Core — 0.3.2-main.9 (2026-09-03: context-hygiene enforcement)

- **Real heartbeat telemetry** — the heartbeat tick fed
  `recordTurnMetrics` constants (`avgTurnDurationMs: 1000`, `inputTokens: 0`,
  `memoryUsagePercent: 50`); the entire degradation pipeline ran on
  placeholders. New `lib/telemetry/context-heartbeat.ts` collects live
  context tokens/percent/window (`ctx.getContextUsage`), RSS + heap,
  session-file size, per-class char deltas since the previous tick (density
  walk), injected-whisper pressure, and tokens/sec from the assistant
  message window — one append-only scalar-only JSONL line per tick at
  `~/.pi/agent/braid/telemetry/context-heartbeat.jsonl`. A second hook emits
  the same line on the watchdog engine's wall-clock cadence so idle processes
  are covered. Sink failures are non-fatal; entries are scalar-whitelisted at
  the boundary.
- **Watchdog flap latch + escalation budget** — preserved the
  owner-endorsed first-bark wake-up; killed the repeat storm (measured:
  143 escalations, 55 byte-identical, 33.6k chars = 5.1% of peak context).
  A transient close no longer re-fires the threshold bark nor resets the
  milestone ladder; re-arm requires a 3-consecutive success streak (healthy
  evaluations or LLM successes). A per-session per-condition injection
  budget (12, `WATCHDOG_ESCALATION_BUDGET_PER_SESSION`) leaves only the
  500-milestone rung active once exhausted. Tunnel recovers via its genuine
  `up` event (explicit success); turn-stall's long-cooldown behavior is
  unchanged.
- **Token re-arm for turn-end auto-compact** — the 15-turn
  cooldown allowed 190-415k-token regrowth between compactions (measured
  peaks 191-261k). The turn-end ACT now re-arms whenever tokens ≥ 100k and
  ≥ 3 turns passed since the last attempt, plus an UNCONDITIONAL hard
  backstop at ≥ 140k tokens (`HYGIENE_AUTO_COMPACT_HARD_BACKSTOP`) that
  ignores all spacing — bounds runaway single-tool-result growth. Pre-save
  resume.json + compact mechanics untouched.
- **Auth/balance health recovery** — `recordLlmSuccess` never
  cleared the `auth`/`balance` modes and the probe tick only fired on
  errors, so one 401 burst latched a session forever and heartbeat
  consolidation was skipped permanently (live: the orchestrator session
  latched auth ~19 minutes). Both modes now clear via a bounded probe
  (5-min quiet window → next success proves recovery; a fresh 401
  re-latches instantly — initial escalation NOT weakened) or a 10-success
  streak. New `consolidationSkipsByMode` counter on SessionHealthState
  tracks skipped consolidations per mode.

---

## Core — 0.3.2-main.8 (2026-08-29: pre-publication polish)

- **OOM crash fix (2026-09-01 hotfix)** — pi-core 0.84.4 removed
  `settingsManager` from ExtensionContext; the degradation-detector
  `isCtx()` guard keyed on it, so every heartbeat tick treated the ENTIRE
  ctx object as a metrics entry — embedding the full session graph AND the
  modelRegistry (credentials) into `degradation.json` until
  `JSON.stringify` exceeded the V8 string limit ("Invalid string length")
  and processes grew to multi-GB heaps overnight. Fix: ctx detection now
  keys on `sessionManager`/`modelRegistry` (present in both old and new
  pi-core); metrics entries are built by a scalar WHITELIST copy instead of
  spreading the argument; async-storage refuses to serialize state files
  above 10MB (skips with a loud error instead of OOM-ing); regression test
  `test-degradation-ctx-guard.mjs` pins all three invariants. The polluted
  87MB→525MB `degradation.json` was purged (it also contained live API keys
  — credential sprawl closed).

- **Tool-instruction ownership inversion** — per-tool inventory lines resolve
  by priority: the tool's OWNING package `promptGuidelines` (pi-core native
  seam) → static `TOOL_GUIDELINES` (strategy-only `when / when-not / key
args / caveat` one-liners for all 32 documented tools, synced 1:1 with
  `TOOLS.md` via lockstep test) → `EXTERNAL_TOOL_GUIDELINES` last-resort map
  for unpatched third-party packages (herdr, pi-smart-fetch) → first sentence
  of the tool's own description. No duplication with description text.
- **SKILLS_LOADING strategy contract** — pointer rule (catalog
  one-liner is metadata, not content), mid-task re-list trigger (paginated
  catalog), never-act-from-memory rule, and an explicit when-not test.
  Mechanics (offset clause) deduplicated into the `read` guideline.
- **Telegram double-message fix** — agent-delivery flag: explicit
  `telegram_send` marks the message delivered; live-update `finish()`
  suppresses its auto summary when flagged (`0.1.3-main.0` companion).
- **Watchdog tolerance widened** — poll timeout 30→50 s, `tunnelFailures`
  3→5 (config-overridable).

## Core — 0.3.2-main.7 (2026-08-27)

- prompt-builder archaeology debloat — removed dead whisper/pointer material.
- Compaction originals archive is fully lossless and append-only.
- Telegram inline-keyboard pause/resume landed in the same release.
- Companion telegram release 0.1.3-main.0 shipped together.

## Core — 0.3.2-main.1 … 0.3.2-main.6 (2026-07-27 → 2026-08-25)

- **Monorepo migration** — all five packages (`core`, `skills`, `contrib`,
  `providers`, `telegram`) under npm workspaces; 333 duplicate root files
  removed.
- **API key ring** — generalized multi-key provider rotation with exponential
  backoff, persisted exhaustion state, and self-healing turn retry.
- provider registration rewritten on `createProvider` + request-time key-ring
  auth resolution.
- prompt-builder overhaul — discovery stance, tool-usage pipelines, and a
  once-per-session awareness whisper.
- **Compaction upgrades** — speaker attribution and sliding-window compaction
  (`action=slide`).
- **Skills verdicts applied** — KEEP/IMPROVE/DEPRECATE/MOVE from the
  skills-usage research, with freshness markers.
- `packages/lib` retired into `core/src/lib`; `packages/telegram` added as a
  workspace.

## Core — v0.3.x (v0.3.0 → v0.3.2, 2026-07-23 → 2026-07-25)

- Versioned **local publish pipeline** (`publish-local.mjs`) — `base-branch.iteration`
  scheme, auto-reverts the version bump.
- **v0.3.2** release plus a compact >70% release guard.
- Definition-of-Done invariant and turn-end hygiene/discoverability
  improvements.

## Core — legacy v0.1.1 … v0.39.0 (2026-04-17 → 2026-05-15)

The pre-monorepo line that built the foundation. Highlights:

- Repo carved out of the pi-mono/pi-braid lineage (2026-04-13).
- **Native `web_fetch` + CDP browser automation** with zero external deps.
- Typed **event bus** for cross-extension signals — proactive context
  projection and analytics.
- **Three-memory-stores** — episodes / semantic / heuristics deep merge with
  cross-search and session recall.
- prompt-builder decomposed into `PromptSection` fragments + pointer blocks;
  behavior-modes system dropped for static identity invariants.
- Skills reorg across core/contrib/pack boundaries and contrib split out then
  re-merged.
- pi-ai v0.80 compat — Models-instance holder replaces direct child access.

---

## Providers — 1.0.4-main.1 (2026-09-09: WAF excerpt redaction)

- **WAF excerpt redaction** — Venice WAF challenge-page excerpts no longer reach
  stored history or the warn sink (`c8255b33`); direct-call warn excerpts redacted
  and the self-heal test synthesizes its WAF body (`63782887`); release bump to
  `1.0.4-main.1` from flat `1.0.3` (`e6d9f984`).

---

## Telegram — 0.1.4-main.0 (2026-09-01)

- **Idempotent edit fix** — `editMessageText` treats Telegram's 400
  "message is not modified" as success instead of warning (re-tapping the
  pause-control status button is a no-op, not a failure); regression test
  added.
- **Poller/inbox discipline in promptGuidelines** — `telegram_inbox` and
  `telegram_poller` now carry the getUpdates-singleton rule: while the
  poller runs, manual inbox calls conflict (expected, not a bug); the
  owner's `/telegram enable|disable` commands own the same singleton —
  never blindly re-enable over an explicit disable.

## Telegram — 0.1.x (0.1.0 → 0.1.3-main.0)

- **0.1.0** — bidirectional channel: fetch-based client, `telegram_send`
  tool, inbound long-poll injector.
- **0.1.1** — release refresh.
- **0.1.2** — voice inbound + STT; photo inbound.
- **0.1.3-main.0** — inline-keyboard **pause/resume** control.
