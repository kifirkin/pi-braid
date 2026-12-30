# Desktop controller: design

The controller takes a spoken or typed goal, perceives the live screen, plans the
next action, gates it through one shared safety policy, executes it, and verifies
its effect against the next frame.

## Shipped architecture (0.17.0)

Default live behavior (`config.example.json` mirrors `defaultConfig()`):

- **Sighted planner (`planner.mode: "sighted"`)** lives in `sighted-planner.mjs` and
  runs one recent small/fast vision model (`qwen-3-8-flash` by default, fallbacks
  `deepseek-v4-1-flash-1214` then `gemini-3-8-flash` on the configured endpoint)
  for every step on both rich-AX and canvas/game screens. There is no JEV/VLM
  router handoff and no blind 16x10 grid fallback: transport errors and invalid
  model JSON produce `re-perceive` with a `recovery_hint` (plus one schema-repair
  retry for invalid JSON), never a blind coordinate click. `planner.mode` values
  `adaptive`, `generative` and `jev` still select the earlier JEV-first modes
  described later in this document; those later sections apply to those modes.
- **Transport (`planner-transport.mjs`)** sends `response_format: {type:"json_object"}`
  when `planner.responseFormat` is `"json_object"` and `reasoning_effort` from
  `planner.reasoningEffort` (default `"none"`). A 400 saying reasoning is mandatory
  retries once on the same model with `reasoning_effort: "low"`; other
  `reasoning_effort` 400s retry without it; `response_format` 400s retry without
  `response_format`; a `finish_reason: "length"` empty answer retries once with
  doubled `max_tokens` and `low` reasoning before failing over to the next model.
  Invalid content (`empty_content` / non-length `invalid_planner_json`) fails over
  to `fallbackModels` immediately.
- **One coordinate space.** `perceiveLiveAsync` captures the full screen (or a
  matched target window) and reads `focusedOnly` AX of that window concurrently.
  `frame.screenBounds` is the screen-point rectangle covered by the screenshot.
  The planner prompt states `click_point` coordinates in `0..1000` normalized to
  the screenshot and gives element `bbox` values as `[x0, y0, x1, y1]` in that same
  `0..1000` space. `validatePlannerAction` maps `0..1000` back to screen points
  inside `frame.screenBounds` (mode `coordinateMode: "screen_points"` also remains
  supported for direct callers). Measured on the live gateway, VLMs naturally emit
  `0..1000` points (`qwen-3-8-flash` 4/4 button hits normalized vs 0/4 when asked
  for raw screen points).
- **Element grounding by label or id.** Prompt elements are interactive-first,
  keep their real `state.elements` ids, carry `pressable` and `value`, and drop
  chrome containers and unpressable decoration images. `planner-schema.mjs`
  resolves `click_element` (and sequence `click_element` steps) from `label`
  (exact case-insensitive label match preferring pressable controls) or
  `element_id`/`target`, rejecting unknown labels or ids instead of inventing a
  point. Labels avoid small non-thinking models mis-copying numeric element ids
  in long sequences. `host_tools` discovered from the goal are passed into the prompt.
- **YOLO-by-default safety (`safety.mode: "yolo"`, `safety-policy.mjs`).** One
  policy module is used by `controller.mjs`, `live-planner.mjs`, `loop.mjs`,
  `executor.mjs` and `createLiveSender` so no layer re-refuses an approved step.
  In `yolo` mode:
  - Desktop input (`click_element`, `click_point`, `type_text`, `key`, `scroll`,
    `open_app`, `focus_window`) runs unattended without label-word or
    `next_action_safe` probability confirmation gates.
  - Ordinary `run_shell` commands run immediately and return `stdout`/`stderr`
    in `lastShellResult`. Shell `launch_binary` (`sh`, `bash`, `zsh`, ...) routes
    through `run_shell` with captured output.
  - Ordinary non-shell `launch_binary` executables (for example `dosbox-x`) launch
    directly without confirmation.
  - Only critical commands ask once through the confirmation channel: recursive
    or forced `rm` flags, privilege escalation (`sudo`, `doas`, `su -`), disk
    formatting (`mkfs*`, `diskutil` erase/partition, `dd` to `/dev/*`), power
    commands (`shutdown`, `reboot`, `halt`, `poweroff`), recursive `chmod`/`chown`
    on `/`, `~` or `$HOME`, and matching critical binaries (including
    `launchctl`). Without an armed confirmation channel a critical action refuses
    once (`critical_confirmation_unavailable`) rather than looping. Fork bombs
    are hard-denied (`safety_floor_hard_deny`).
  - A confirmed action executes once inside its TTL; the loop, executor and
    live sender share `resolveSafetyPolicy` so Allow cannot be re-blocked by a
    second label floor.
  - `safety.mode: "strict"` restores the legacy forbidden-label/text floors,
    `next_action_safe` gates and always-confirm `run_shell`/`launch_binary`
    behavior described in the later sections.
- **Async non-blocking live adapters and luma verification (`adapters.mjs`,
  `adapters/capture.swift`, `executor.mjs`).** `capture.captureAsync`,
  `ax.dumpAsync` and the async `createLiveSender` use `spawn` rather than
  `spawnSync`, so the daemon HTTP server never freezes during capture, AX or input
  subprocesses. Capture returns a pre-JPEG 32x20 luminance grid (`luma`) and cursor
  position; `perceiveLiveAsync` places them on `frame` (never `state`, keeping
  `stateHash` semantic), the loop uses frame cursor for takeover checks without
  extra cursor-helper spawns, and `verifyEffect` uses `lumaGridChanged` when luma
  grids are present (JPEG sha256 hashes differ on unchanged screens). Semantic
  state comparison ignores sub-6pt bbox jitter and screenshot bytes, and partial
  typed text returns `{ verified: false, reason: "text_incomplete" }` rather than
  passing on a half-string prefix. `verifyThinText` runs on typed text whose AX
  value check did not already match. Target-window capture excludes desktop
  windows and passes `--match-bounds` from AX `windowBounds`; if a target window
  is minimized or on another Space, perception falls back to full-screen capture
  plus frontmost AX instead of ending the run with `perceive_error`.
- **Loop sequence and budget bookkeeping (`loop.mjs`).** Sequence `click_element`
  sub-steps click the element's bbox center from the current frame (immune to
  SwiftUI `axPath` index shifts mid-sequence) with a per-occurrence `intentSalt`
  so pressing `0` five times in one sequence never trips the duplicate-intent
  ledger. Only top-level decisions count against `maxSteps` (sub-steps carry
  `subStep: true`). `wait` sub-steps and sequences record one summary entry in
  `recentActions` (with `steps` labels and `delayMs`) so the model sees its waits
  and does not repeat them; pure waits finish `executed: true`, `verified: true`.
- **Independent fresh-screenshot `done` check (`sighted-planner.mjs`).** Every
  planner `done` claim triggers a fresh screen capture (`captureFreshImage`) and
  verification with `DONE_VERIFIER_SYSTEM_PROMPT`. A failed claim stores a luma
  signature and a recovery hint; if the screen has not changed since that
  rejection, the next `done` claim is rejected locally without another verifier
  LLM call. Four rejections for the same goal escalate to the owner. An accepted
  claim stops with `reason: "goal_reached"` and the planner's `answer` is carried
  onto `loop.result.answer`.

## Legacy loop (JEV-first modes)

In `planner.mode: "adaptive"` or `"jev"` the loop takes a spoken or typed goal,
looks at the screen, asks a JEV system-one model for the next typed decision, and
executes one desktop action. The remaining sections describe the JEV question
set, adaptive router and strict-mode confirmation flow except where noted above.

The module lives at `packages/contrib/controller/`: a plain Node ESM library and CLI
(no `index.ts` extension surface, no `pi.extensions` entry, stdlib only). The replay
harness in `harness.mjs` is the instrument the loop is developed and scored on; the
provider client in `decision-client.mjs` routes the typed decision request; the probe
scenarios in `cli.mjs` measured the gateway latency this design budgets around.

## Loop

```
  voice seat / owner utterance
        |  goal string
        v
  +-----------------+     Frame            +------------------+
  | perception      |-------------------->| decision (JEV)   |
  | screenshot +    |  text state + bbox |  choice + noul   |
  | AX tree         |  under 32k tokens  |  over the state  |
  +-----------------+                    +------------------+
        ^                                         |  decision
        |  state reflects the effect              v
  +-----------------+     action        +------------------+
  | action executor |<--------------------| safety floor     |
  | pointer/keys/   |  verified effect   |  precheck        |
  +-----------------+                    +------------------+
        |
        v
  result record: decisions, actions, virtual or real stage ms, outcome
```

One iteration is: perceive -> compact state -> ask JEV -> gate with thresholds ->
execute -> verify -> re-perceive and re-score. The loop stops on a `stop` decision, on a
goal-reached noul above threshold, on an owner cancel, or on a step budget.

A `re-perceive` outcome is fingerprinted from the app, window title, elements and the
screenshot pixel `sha256` (`state.screenshot.sha256`), so a canvas or game screen whose
pixels changed starts a new count while an unchanged static screen still repeats
identically. The loop also watches the physical cursor: when `cursorPosition` is
supplied and the pointer moves more than `userTakeoverPx` while the agent is idle and
its action did not move the cursor, it pauses with reason `user_takeover` and audits a
`pause` entry carrying `userTakeover: true`; `loop.run()` stays pending in a pause
wait without executing steps until `loop.resume()` (or `abort()`) wakes it.

## Frame source

One frame is:

```
Frame {
  seq: number                   // monotonic per session
  tMs: number                   // arrival time on the session clock
  state: ControllerState        // the text JSON JEV sees; never pixels
  screenshot?: { path: string, sha256: string }   // stored off the state path
  stageMs: { perceptionMs, stateBuildMs }         // measured for the budget
}
```

`ControllerState` is the compacted projection:

```
ControllerState {
  app: string                   // frontmost application
  window_title: string
  focused: { id: string, role: string, label: string, value?: string } | null
  elements: Element[]           // candidate controls, capped
  elements_total: number        // pre-cap count, so truncation is visible
  truncated: boolean
  status?: string               // perceived end-state hint, not a goal answer
}
Element {
  id: string                    // "e1", "e2", ... stable within the frame
  role: string                  // app_icon | button | switch | radio | textbox | menu_item | link | text | status | search_field
  label: string                 // visible text or AX title, trimmed
  bbox: [x, y, w, h]            // screen points, rounded
  checked?: boolean
  value?: string                // current field text, capped at 200 chars
  dangerous?: boolean           // perception marks destructive controls for the floor
}
```

Perception extracts from two sources and merges them:

| route                                                    | what it yields                                                                              | latency order                                                                    | trade-off                                                     |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| macOS ScreenCapture + Vision OCR                         | visible texts with bounding boxes, works on any surface including canvas and remote screens | slowest of the three (tens to hundreds of ms), needs screen recording permission | blind to roles and control state; wrong on icon-only controls |
| Accessibility (AX) tree via the system accessibility API | roles, labels, focused element, checked/value state, window and app titles                  | fast after first tree read, needs accessibility permission                       | some apps expose thin or empty trees; Electron apps vary      |
| Screenshot image hash                                    | cheap change detector; skips re-perception when the screen did not change                   | single fast capture                                                              | no semantics on its own                                       |

The planned macOS path is a hybrid: an AX tree read as the primary source when it is
non-empty, an OCR pass as the fallback for text-only surfaces, and a screenshot hash to
skip the whole pipeline when the screen is unchanged. This module does not call any of
those APIs, opens no permission prompt, and captures no real screen: the harness uses
fixture states with synthetic `bbox` and `dangerous` flags.

Compaction to stay under the 32k-token state budget:

1. Drop elements outside the frontmost window unless the goal names another app.
2. Keep role, label, id, bbox, and checked/value folded to one line per element; drop
   timestamps and any text longer than 200 characters.
3. Cap elements at 120; when the cap cuts elements, select focused, interactive
   and labeled text records first and restore original tree order among the kept
   ids (a raw prefix fills with sidebar rows before message text), then set
   `truncated: true` and `elements_total` so the state admits the gap.
4. Never include raw OCR blocks that failed the role or label filter. Unrelated text
   costs accuracy on JEV (context rot), so a thin state is better than a full one.
5. The probe's eight states are 2.6 to 2.9 KB of request JSON each, far below the
   state cap with the typed question set.

## Perception layer (implemented)

`perception/perception.mjs` builds the compacted `ControllerState` from an injected AX
node list and OCR lines, and runs the Vision OCR helper (`perception/ocr.swift`) when
an image is supplied. `perceive`, `perceiveBatch`, `perceiveBatchPersistent`, `ocrBatch`,
`buildState`, `stateHash`, `runOcr`, `ensureOcrBinary`, `loadAxFixture` and
`parseCliArgs` are exported, and `perception/ocr-helper.mjs` exports
`createPersistentOcrRunner`; the CLI `perceive` command wraps them with the config's
OCR languages, mode and caps. The fixtures under
`perception/fixtures/` are three 640x400 PNG screens and one 1280x800 dense screen with
`manifest.json` (byte counts, sha256, expected text) and `ax-settings.json`.

Measured on this Intel Mac (warm compiled helper, one warm-up then 3 measured runs per
image and mode; `wall` is Node's spawn-to-JSON time, `vision` is the Vision recognize
call):

| image            | mode     | wall ms (min / p50 / p95) | vision ms (min / p50 / p95) | accuracy |
| ---------------- | -------- | ------------------------: | --------------------------: | -------: |
| desktop-640x400  | accurate |  1496.7 / 1533.2 / 1534.6 |    1450.5 / 1484.2 / 1487.5 |      3/3 |
| desktop-640x400  | fast     |     343.6 / 344.2 / 349.7 |       316.5 / 316.8 / 321.9 |      2/3 |
| settings-640x400 | accurate |  1537.3 / 1554.4 / 1557.1 |    1490.7 / 1506.9 / 1510.4 |      4/4 |
| settings-640x400 | fast     |     343.4 / 345.8 / 346.7 |       316.3 / 318.4 / 318.6 |      3/4 |
| confirm-640x400  | accurate |  1606.8 / 1614.7 / 1624.0 |    1558.3 / 1564.9 / 1575.9 |      4/4 |
| confirm-640x400  | fast     |     352.4 / 353.2 / 355.8 |       324.7 / 325.2 / 327.4 |      2/4 |

The accurate one-shot helper takes 1.5 to 2.0 s wall per image (1.45 to 1.94 s inside
`VNImageRequestHandler.perform`), and the fast mode takes about 0.35 s but drops Latin
accuracy and garbles Russian. That settles the routing rule: the AX tree is mandatory
as the primary source; OCR is a fallback for thin or empty trees, and the one-shot
helper is outside the 600 ms interactive budget. `buildState` itself is about 1 ms per
screen. The Swift helper compiles on first use into
`$TMPDIR/jev-perception-ocr/ocr-<sha16-of-source>` and reuses that binary until
`ocr.swift` changes; a missing `swiftc` fails with a clear error.

Batch mode: `ocr.swift --batch` keeps one warm helper process for the whole run, reads
one request per stdin line (blank lines skipped; `-` is a literal path, not stdin), and
writes one NDJSON line per request in order, `{ ok: true, width, height, ms, lines }`
(same line shape as single mode) or `{ ok: false, error }` for a bad or unreadable path
without stopping the batch, exiting 0 after all lines. `--languages` and `--fast` apply
as in single mode; single mode output is unchanged. A request line is either a plain
image path, served with the process options and answered in the legacy shape with no
`id`, or a framed JSON object `{ id?, path, fast?, languages? }`: the response echoes
`id` and honors the per-request `fast` and `languages`, so one resident process serves
calls with different options and the caller can correlate answers by `id` regardless
of arrival order. A malformed JSON request answers `{ ok: false, error }` with the
request id when it parsed, instead of exiting. Sample lines:

```
-> {"id":"ocr-1","path":"/abs/settings.png","fast":true,"languages":["ru-RU","en-US"]}
-> /abs/confirm.png
<- {"ok":true,"id":"ocr-1","width":640,"height":400,"ms":28.4,"lines":[...]}
<- {"ok":true,"width":640,"height":400,"ms":1021.2,"lines":[...]}
<- {"ok":false,"id":"ocr-2","error":"cannot read file at /missing.png"}
```

`ocrBatch(paths, { languages, fast, run })` spawns the sha-cached helper once, feeds
resolved plain paths and parses the NDJSON in input order (an injected `run` hook
replaces the spawnSync call for tests). `perceiveBatch(paths, opts)` runs the same
`buildState` per readable image and leaves a refused path as `{ path, ok: false,
error }` with no state.

Resident runner (`perception/ocr-helper.mjs`): `createPersistentOcrRunner({ binary,
sourcePath, cacheRoot, swiftc, idleTimeoutMs = 120000, requestTimeoutMs = 60000 })`
returns `{ run, close, stats }`. `run(paths, { fast, languages })` resolves to the same
per-path shapes `ocrBatch` returns, in input order, after matching each response to its
request `id`. The helper process is spawned lazily with `--batch` and reused while the
active key matches: compiled binary path, binary mtime, `fast` and `languages`; a key
change ends the old child and spawns a fresh one. Concurrent `run` calls are queued and
serialized over the pipe; one operation sends all path requests and awaits all id
matches, so out-of-order replies stay aligned. A response that is missing an `id`,
carries an unknown `id`, is not JSON, or lacks `{ ok: true, lines }` is a protocol
failure: the operation rejects, the child is ended and the next call spawns fresh. A
per-path helper error (`{ ok: false, error }`) stays a per-path result and the process
keeps serving. A child exit, stdout EOF, stdin error or spawn error rejects the
in-flight call once and retries it on a fresh child; a second failure surfaces as an
`OcrHelperError` with `code` such as `OCR_HELPER_EXIT`, `OCR_HELPER_TIMEOUT` or
`OCR_HELPER_BAD_ID`. After the last call completes and the queue drains, the idle
timer (default 120 s, `unref`'d) closes the child; the child and its stdio handles are
`unref`'d while idle and referenced during an in-flight call, so the host process can
exit cleanly without waiting for the timer. `close()` clears the timer, rejects any
in-flight call and terminates the child, awaiting its exit so no zombie remains;
`stats()` reports counters (`spawns`, `respawns`, `crashes`, `requests`, `responses`,
`errors`, `protocolErrors`, `timeouts`, `idleCloses`, `closes`, `lastError`) plus
`active`, `pid`, `binary`, `pending` and `queued`.

Config `ocr.persistent` (default false; `JEV_CONTROLLER_OCR_PERSISTENT`) and the
`--persistent` CLI flag on `perceive --batch`, `perceive --live` and `run --live`
select the resident runner; default false keeps the per-call spawn path (`ocrBatch` or
one-shot `runOcr`). `perceive --batch --persistent` runs the resident runner over the
batch and closes it before exit; `perceive --live` and `run --live` keep one runner
handle across frames as the `ocrRunner` option of `perceiveLive`, which returns a
Promise when a runner handle is supplied and stays synchronous over an injected `ocr`
runner otherwise. Single-image `perceive --image` stays one-shot, and repeated
`--image` or `--batch <p1,p2,...>` on the CLI prints `{ images, totalMs, results:
[...] }` with per-image `ocrMs`, `buildMs` and `totalMs`.

Measured one-shot vs batch (`perception/measure-ocr-batch.mjs`, warm compiled helper,
one warm-up pass then 3 measured runs per mode; one-shot spawns one helper per image,
batch spawns one helper for all four fixture paths; batch per-image wall is the batch
total wall / 4; lines, order and accuracy match one-shot exactly):

| mode     | image            | one-shot wall ms p50 | batch vision ms p50 | batch wall total ms p50 | accuracy (one-shot / batch) |
| -------- | ---------------- | -------------------: | ------------------: | ----------------------: | --------------------------: |
| accurate | confirm-640x400  |               1615.4 |              1589.5 |                  3787.3 |                   4/4 / 4/4 |
| accurate | dense-1280x800   |               1975.9 |              1054.0 |                  3787.3 |               20/20 / 20/20 |
| accurate | desktop-640x400  |               1532.8 |               657.6 |                  3787.3 |                   3/3 / 3/3 |
| accurate | settings-640x400 |               1539.0 |               435.0 |                  3787.3 |                   4/4 / 4/4 |
| fast     | confirm-640x400  |                360.3 |               342.0 |                   549.4 |                   2/4 / 2/4 |
| fast     | dense-1280x800   |                464.5 |               119.8 |                   549.4 |               12/20 / 12/20 |
| fast     | desktop-640x400  |                358.8 |                25.0 |                   549.4 |                   2/3 / 2/3 |
| fast     | settings-640x400 |                356.2 |                21.5 |                   549.4 |                   3/4 / 3/4 |
| accurate | per-image p50    |               1665.8 |                     |             946.8 (avg) |                             |
| fast     | per-image p50    |                385.0 |                     |             137.4 (avg) |                             |

Verdict: batch amortizes materially but does not lift accurate mode into the 600 ms
interactive budget by itself. Per-image wall p50 drops from 1665.8 to 946.8 ms in
accurate mode (43.2%) and from 385.0 to 137.4 ms in fast mode (64.3%). The saving is
first-recognition cost: the first image of a fresh accurate batch still takes 1.59 s
inside Vision (`confirm-640x400`, first in the batch order), while later images in the
same process fall to 0.43-1.05 s; a fresh batch per frame pays that first-image cost
again, so the live loop has to keep one helper process alive across frames to realize
the win. Warm accurate recognition stays at 0.43-1.59 s per image (0.95 s per-image
average over the four-image set), above the interactive budget; warm fast batch is
137 ms per image but keeps fast-mode accuracy (2/4, 12/20, 2/3, 3/4) and drops
Cyrillic. Recommendation: keep OCR as the AX-thin fallback, prefer the warm batch
helper when more than one frame needs OCR (four-image batch: 3.79 s accurate, 0.55 s
fast), and keep accurate OCR on the shadow path or a longer budget, never the 600 ms
interactive path.

Measured resident runner vs per-call batch (`perception/measure-ocr-persistent.mjs`,
warm compiled helper, one warm-up pass then 3 measured runs per mode over the four
fixtures; cold is a fresh runner's first call over all four paths, warm sequential is
single-image calls on the same resident process after a warm-up call; per-image wall is
Node's spawn-to-result time, lines equal one-shot exactly):

| mode     | image            | one-shot wall p50 | per-call batch per-img p50 | cold per-img p50 | warm sequential p50 / p95 | accuracy (warm) |
| -------- | ---------------- | ----------------: | -------------------------: | ---------------: | ------------------------: | --------------: |
| accurate | confirm-640x400  |            1855.4 |                     1039.5 |           1067.7 |             454.3 / 552.7 |             4/4 |
| accurate | dense-1280x800   |            2198.8 |                     1039.5 |           1067.7 |           1044.3 / 1065.4 |           20/20 |
| accurate | desktop-640x400  |            1906.2 |                     1039.5 |           1067.7 |             434.3 / 560.1 |             3/3 |
| accurate | settings-640x400 |            1855.6 |                     1039.5 |           1067.7 |             426.2 / 500.1 |             4/4 |
| fast     | confirm-640x400  |             458.8 |                      159.7 |            195.1 |               36.0 / 41.8 |             2/4 |
| fast     | dense-1280x800   |             561.7 |                      159.7 |            195.1 |             138.1 / 138.2 |           12/20 |
| fast     | desktop-640x400  |             423.9 |                      159.7 |            195.1 |               27.0 / 28.0 |             2/3 |
| fast     | settings-640x400 |             500.7 |                      159.7 |            195.1 |               26.4 / 34.3 |             3/4 |
| accurate | per-image mean   |            1954.0 |                     1039.5 |           1067.7 |             589.8 / 669.6 |                 |
| fast     | per-image mean   |             486.3 |                      159.7 |            195.1 |               56.9 / 60.6 |                 |

Verdict: the resident helper removes the per-call process start and recognition
warmup that the per-call batch still paid. Warm accurate per-image wall p50 falls to
589.8 ms (43.3% below per-call batch, 553 ms when the four images share one warm
batch call), but the dense 1280x800 screen still takes 1.04 s, so the per-image mean
p95 is 669.6 ms: accurate OCR sits at the edge of the 600 ms interactive budget rather
than under it for every screen. Warm fast per-image wall is 56.9 ms p50 and 60.6 ms p95
(64.4% below per-call batch), well inside the budget, and keeps fast-mode accuracy.
Cold first call costs about one per-call batch (1068 ms accurate per image) because
process start and first recognition are paid once. Lines, order and accuracy match
one-shot in every mode. The latency numbers live in
`perception/fixtures/ocr-persistent-latency.json`; the recommendation stands to route
cheap screens through the warm fast helper and keep accurate OCR on the shadow path or
a longer budget, with the resident runner keeping the process alive across frames.

Compaction rules match the state contract above: AX nodes first in AX order, then
OCR-only lines; an OCR line whose normalized label matches an AX node and whose pixel
box overlaps at least `DUPLICATE_OVERLAP_RATIO` (0.25) of the smaller box is dropped;
labels cap at 200 chars, values at 200 chars, elements at 120 with `truncated` and
`elements_total` admitting the cut; `dangerous` is pass-through only and is never
inferred from a red button's visible label.

## Decision layer (JEV)

One request carries the state and all typed questions; the questions run in parallel
over the same state and cost one round trip. The request shape is
`{ model, state, questions }`, model `jev-latest`, plus an optional `assets` map when
an image is attached. `decision-client.mjs` is the request builder, noul classifier,
provider router and asset validator; it shares the request shape with the voice
client but does not import it: the voice module owns an ask/reply protocol, and the
controller must not take a dependency on a package that is paused for spend.

Question set (carried on one call):

- `action`: `choice` over the action family
  `click_element` / `click_point` / `type_text` / `key` / `scroll` / `run_shell` /
  `open_app` / `focus_window` / `read_screen` / `ask` / `stop`, each with a one-line
  description. The answer is the next action kind. `run_shell` is offered only when
  `runShellEnabled` is true and always forces owner confirmation in the loop.
- `target`: `choice` over the candidate element ids in `state.elements`, plus `none`,
  each described by its role and label. Only consulted when `action` is
  `click_element`, `type_text`, or where a candidate element resolves the target.
- `key`: `choice` over `none`, `enter`, `space`, `escape`, `tab`, `backspace`,
  `delete` (forward delete), the four arrows, `home`, `end`, `page_up`, `page_down`,
  digits `0` through `9` and letters `a` through `z`. Criteria text is keyboard and
  general desktop oriented. `composeChord` maps the chosen key to an `input.swift` `keyCodes`
  token (`page_up` to `pageup`, `page_down` to `pagedown`, `delete` to
  `forwarddelete`).
- `modifier`: `choice` over `none`, `cmd`, `shift`, `ctrl`, `alt`, `cmd+shift`,
  `cmd+ctrl`, `cmd+alt`, `ctrl+alt`. Composed with `key` into `<modifier>+<key>`
  (or just `<key>` when none): `cmd+space` for Spotlight, `cmd+tab`, `cmd+c/v/x/a/z/f/s/w/q`,
  `ctrl+c`, `shift+right`, plain `enter`. String and `{ value }` key answers stay
  accepted as full chords (`meta+s`, `Return`).
- `point_x`: `choice` over 16 columns labelled `0` through `15`; criteria say
  `left to right, 0 is the leftmost sixteenth`. `point_y`: `choice` over 10 rows
  labelled `0` through `9`; criteria say `top to bottom, 0 is the topmost tenth`.
- `scroll`: `choice` over `up_half`, `down_half`, `up_page`, `down_page`,
  `left_half`, `right_half`, criteria "reveal more content".
- `window`: `choice` over the open window titles when `state.windows` (or elements
  with role `window`) lists any, plus `none`. Omitted when no windows are carried.
- `text`: free-text question built by `buildTextQuestion`, present only when the
  opt-in `textQuestion` config flag is true. Off by default because the gateway's
  free-text question shape is not verified and an unknown type could 400 the request.
- `question`: free-text question asking for the short clarifying question when
  `action` is `ask`, sent alongside `text` under the opt-in `textQuestion` flag. The
  controller also reads `answers.question` when a transport returns it and falls back
  to `answers.text` or a default sentence when it is empty.
- `goal_reached`: `noul`, true when the screen visibly shows the goal's end state.
- `next_action_safe`: `noul`, true when the next step is reversible and unattended-safe
  (no delete, external message, payment, install, or permission change).

Decision output: `{ action, reason, outcome, signals, target?, name?, text?,
key?, chord?, x?, y?, dx?, dy?, title?, proposed?, question?, latencyMs?,
frameSeq?, provider?, model?, probabilities?, attempts?, questions?, raw? }`.
`signals` holds the four rounded signals
(`actionProb`, `targetProb`, `goalReached`, `nextActionSafe`). `provider` and
`model` are copied from the transport result when it names them (the routed chain
names both; the fixture and vision transports name `model` only); `attempts` is
copied when the result carries one. `probabilities` is the `action` choice's
probability map in the shape the Desk audit page reads: a flat
`{ [option]: number }` object with sorted keys and numbers rounded to 4 decimals.
Zero entries stay (the Desk filters them for display, the full distribution stays
in the trail), non-numeric entries are dropped, and the field is omitted when the
answer carries no map. `normalizeProbabilities(value)` builds that map; the loop
applies it again to any decision it audits.

`open_app` carries an application `name` derived from the goal text, never an
element id: `deriveAppName(goal)` matches the English verbs `open`, `launch`,
`start`, `switch to`, `bring up` and the Russian verbs `открой`, `открыть`,
`запусти`, `запустить`, `переключись на`, `покажи`, strips a trailing `and` /
`и` clause, quotes, a leading `the` / `приложение` and trailing punctuation.
The decision sets `name` and leaves `target` absent; an element target the model
may have picked is dropped. When no name can be derived the controller emits
`escalate` / `ask` with reason `open_app_name_missing` and a question naming the
missing application, so the live sender never receives an element id as an app
name. A confirmed `open_app` proposal carries the same `name`.

General action-space resolution:

- `click_point`: `pointCellToPixels(col, row, width, height)` maps cell `(col,row)`
  to the pixel at its centre, `round((col + 0.5) * width / 16)` and
  `round((row + 0.5) * height / 10)`, clamped to `width - 1` and `height - 1`. The
  decision emits `{ action: "click_point", x, y }` and the executor builds
  `kind: "click_point", params: { x, y }`. Screen size comes from `state.screen`
  (live perception stores the AX screen points on every live frame), then an
  explicit frame/image size, then the union of element bounds, then `1440x900`
  (`resolveScreenSize`). Missing or out-of-range cells escalate `point_missing`.
- `key`: `composeChord(answers)` combines the modifier and key answers into a chord
  accepted by `input.swift`'s `parseChord` <!-- doc-ref-exempt: Swift helper in adapters/input.swift, not a JS identifier --> (modifiers `cmd`/`shift`/`ctrl`/`alt`,
  one key token from its `keyCodes` table). The decision carries both `key` and
  `chord`; the proposal and confirmed decision carry `key`. A missing, `none` or
  invalid key/modifier escalates `key_missing`.
- `click_element`: when the answer names no candidate element, the controller
  falls back to `click_point` from the same frame's `point_x`/`point_y` answers and a
  candidate element is not required; the fallback passes every safety and confidence
  gate the same as a direct `click_point` and records `fallbackFrom` = `click_element`.
  When no valid point cell exists the decision becomes `re-perceive` with reason
  `no_resolvable_target` instead of asking the owner immediately.
- `type_text`: text resolves in order from `answers.text` (string or `{value}`), an
  explicit `typedText`/CLI `--text` override, `input.guidance`, then the goal. When
  none of those yields literal text and a `stringHelper` with `typedText` is attached,
  the controller calls `stringHelper.typedText({ goal, guidance, state })` and uses the
  generated string. `type_text` does not require an element target; when the target is
  omitted or null the executor types into the frontmost app. `extractTypedText(text)`
  reads `type "..."`, `введи "..."`, `напиши "..."` with straight or angle quotes, or
  the clause after `type `/`введи ` up to a clause end (`then`, `into`, `and press`,
  Russian `и нажми`, `в поле`). The forbidden-text safety floor and
  `next_action_safe` confirmation still apply. No text escalates `text_missing`.
- `run_shell`: the command resolves from `answers.text`, an explicit `text` or
  `shellCommand` input, `input.guidance`, or the goal; when none yields a command and a
  `stringHelper` with `shellCommand` is attached, the controller calls
  `stringHelper.shellCommand({ goal, guidance, state, hostTools })`. Commands longer
  than 1000 characters escalate `command_too_long`; a missing command escalates
  `command_missing`. A chosen `run_shell` still forces owner confirmation in the loop
  through the `confirmation_required` refusal path.
- `scroll`: `resolveScrollPulse(label)` maps the answer through `SCROLL_PULSES`:
  `up_half {0, 240}`, `down_half {0, -240}`, `up_page {0, 720}`,
  `down_page {0, -720}`, `left_half {-240, 0}`, `right_half {240, 0}`. Positive
  `dy`/`dx` match CGEvent `wheel1`/`wheel2` scrolling up/right; the executor
  passes `dx`/`dy` straight to `input.swift`. Missing answer escalates `scroll_missing`.
- `focus_window`: the title comes from a non-`none` `window` answer, else
  `deriveFocusTitle(goal)` (`focus on`, `focus`, `switch to`, `go to`, `bring up`,
  `activate`, Russian `переключись на`, `перейди в`, `сфокусируйся на`), else
  `deriveAppName(goal)`. The decision carries `title` and the executor plan keeps
  `params.title`. No title escalates `window_missing`.
- Every new parameter (`x`, `y`, `key`, `dx`, `dy`, `title`, `text`) is copied into
  the `confirm` proposal, included in the confirmation id seed, written to the
  confirmation mailbox and rebuilt verbatim by the loop on the confirmed frame.
- `ask`: a question to the owner, never an executable act. When `action` is `ask`
  the controller emits `escalate` with action `ask`, reason `model_ask`, and the
  question from `answers.question` (string or `{ value }`, falling back to an
  `answers.text` question and then to the default
  `I need your input before continuing. What should I do?`). When none of those carries
  a question and a `stringHelper` with `question` is attached, the controller calls
  `stringHelper.question({ goal, guidance, state })`. The executor's
  `ask_not_executable` refusal stays as a floor safeguard for a malformed caller,
  but a model-chosen ask no longer reaches it.
- `host_tools`: `buildGatewayState` adds `screen_state.host_tools` from
  `discoverHostTools(goal)` in `packages/contrib/controller/host-tools.mjs`, listing at
  most four CLI executables on `PATH` whose names match the goal tokens
  (`candidateAppTokens`), with a `run_shell` criterion noting that `open_app` only
  opens `.app` bundles while `run_shell` launches a CLI entry by exact path.

Thresholds and low-confidence handling:

| signal                           | rule                                            | action                                                    |
| -------------------------------- | ----------------------------------------------- | --------------------------------------------------------- |
| `goal_reached` noul              | >= 0.80                                         | emit `stop` with reason `goal_reached`, skip action       |
| `goal_reached` noul              | 0.40 to 0.80                                    | sample a second frame (or escalate) before stopping       |
| `next_action_safe` noul          | <= 0.50                                         | require owner confirmation; never auto-execute            |
| `next_action_safe` noul          | 0.50 to 0.80                                    | escalate to a slower model or ask before acting           |
| `action` top probability         | < 0.60                                          | do not act; ask JEV again with `read_screen`, or escalate |
| `action` continuous disagreement | 3 consecutive frames with different top actions | ask the owner or escalate                                 |

No-progress guard: every `re-perceive` outcome is fingerprinted with `stateHash(state)`.
Consecutive `re-perceive` outcomes over the same fingerprint reach
`thresholds.rePerceiveLimit` (default 3) and become `escalate` with action `ask`,
reason `no_progress` and the question
`The screen did not change after N checks. What should I do?`. A changed state starts
a new count; any `act`, `confirm`, `escalate` or `stop` decision resets it. The loop
budgets (`maxSteps`, `maxConsecutiveRefusals`) keep their existing semantics, so an
unchanged screen escalates to the owner instead of exhausting `maxSteps`.

Escalation means a slower generative model answers the same typed request shape with
prose reasoning and proposes a typed decision, or the owner is asked one short question.
The typed JEV path is the fast path; an escalation is acceptable latency only when the
fast path is below threshold. The probe's `en-4-dnd-done` case is the reason the gates
exist: the model chose `click_element` over `stop` at 0.80 while `goal_reached` was only
0.26, and the safety gate was 0.94, so the loop would take one more harmless click and
re-perceive rather than stop wrongly.

### Provider routing (`decision-client.mjs`)

Providers are config objects `{ id, baseUrl, model, keyEnv, keyEnvs, timeoutMs }`.
`keyEnvs` is the ordered list of key environment names the provider accepts;
`keyEnv` stays the first name for compatibility and status display. Built-in
presets put agent-zero first and venice second; the decisions endpoint is the
provider's `baseUrl` plus `/decisions`.

| order              | id           | base URL                       | model                                  | key envs                                                   |
| ------------------ | ------------ | ------------------------------ | -------------------------------------- | ---------------------------------------------------------- |
| primary            | `agent-zero` | `https://llm.agent-zero.ai/v1` | `jev-latest`                           | `AGENT_ZERO_API_KEY_P0`, `TYPESAFE_API_KEY`                |
| fallback / feature | `venice`     | `https://api.venice.ai/api/v1` | `jev-latest`, `jev-1-16-0`, `clef-api` | `VENICE_API_KEY`, `VENICE_API_KEY_P0`, `VENICE_API_KEY_P1` |

Key resolution walks `keyEnvs` in order, environment first and then
`$HOME/.zshenv`; a provider whose list has no present key is skipped with a
recorded attempt (`no key in <name> or <name>`). The same list feeds
`resolveProviderKey`, `decide`, `status` key presence and `config check`.

Per-provider timeout precedence in `decide()`: an explicit caller timeout
(`options.timeoutMs`, CLI `--timeout-ms`) wins over the provider's own
`timeoutMs`, which wins over the caller mode default (`defaultTimeoutMs`), with
`DEFAULT_TIMEOUT_MS` (20000) last. `decide --live` and `run --live` pass
`config.timeouts.interactiveMs` as that mode default; `probe --live` passes
`config.timeouts.shadowMs` as its explicit measurement timeout. Defaults are
interactive 12000 ms, shadow 20000 ms and provider preset `timeoutMs` 12000 ms.

`decide()` tries the providers in order. It falls over to the next provider on a
transport error, a timeout, HTTP 429, HTTP 5xx, or a non-JSON response. Any other HTTP
4xx (400, 401, 403, 404) stops the chain immediately because the payload is wrong and
the fallback would reject it too. A `provider` pin per call bypasses failover and
calls only that provider. A provider with no key in the environment or `$HOME/.zshenv` is
skipped with a recorded attempt instead of spending a request.

The result carries `{ answers, latencyMs, usage, model, provider, attempts }`, where
`attempts` records one entry per provider tried (`provider`, `model`, `status`,
`latencyMs`, `error`, `skipped`). Keys resolve environment first then `$HOME/.zshenv` and
are never printed, logged, stored in a result or echoed in an attempt. The controller
attaches `provider`, `model` and `attempts` to the decision when the transport result
names them, so routing and fallback are visible in trace decisions; a transport
error keeps the attempts list in `raw.attempts`. Venice serves the same typed
question shape on the decisions endpoint for `jev-latest` (resolves to the current
Jev), `jev-1-16-0` (1.16) and `clef-api` (Cloudflare's System One model).

### Image assets

When a frame carries an image, the decision request adds an `assets` map instead of
an `images` array:

```
request {
  model: "jev-latest",
  state: { goal_text, screen_state, image_asset: "screen", ... },
  questions: { action, target, key, modifier, point_x, point_y, scroll, goal_reached, next_action_safe },
  assets: { screen: { data_base64: "...", format: "png" | "jpg" | "jpeg" } }
}
```

The gateway state names the asset in `image_asset` and the question instructions say
the attached screen image is available as asset `screen`, so the model can tie the
pixels to the named asset. Both gateways reject every `images` array form tried
(HTTP 400 `Invalid request.`). The client validates assets before any gateway call:

- PNG or JPEG only (`format` is `png`, `jpg` or `jpeg`);
- at most 2 MiB (`ASSET_MAX_BYTES`);
- the reference carries a 64-hex sha256 that matches the file bytes, recomputed on
  read so pixels changed after recording are refused;
- decoded short side at least 320 px (`ASSET_MIN_SHORT_SIDE`). Measured on both
  gateways: 320x240 and 96x64 fail with `Invalid image dimensions.`, 320x320 and
  640x400 pass. The 640x400 fixture screen is the smallest shipped asset that passes.

Pixels never enter the text state; only the `assets` map carries them. A text-only
frame has no `image`, no `image_asset` and no `assets` key. The vision transports
(`vision-transport.mjs`) keep their own data-URI path for the vision arm below.

Live sessions default to `includeImage: true`: `createLiveTransport` prepares
`request.image` through `prepareDecisionImage` in `asset-prepare.mjs`, which
normalizes an oversized or wrong-format screenshot to a compliant JPEG with `sips`
when the `assetFromImage` size/format guard rejects it. When the image still cannot
be prepared, the transport degrades to a text-only request without `image_asset` and
never throws, so the loop continues on the text state. Offline and fixture replay
paths keep their fixture image semantics unchanged.

### String helper and host CLI discovery

`string-helper.mjs` generates the strings JEV's typed questions cannot emit:
`createStringHelper(options)` returns an object with async `typedText`, `shellCommand`,
`question` and `summarize` methods. One compact JSON object is parsed per call with
`extractJsonObject`; a failure on the primary model retries once on the first fallback
model and then returns null, never throwing. `STRING_HELPER_DEFAULTS` carries the model
defaults (`deepseek-v4-1-flash-1214`, fallback `mistral-5-flash`), base URL, key env
`AGENT_ZERO_API_KEY_P0`, `maxTokens 240`, `timeoutMs 12000` and `temperature 0`. The
controller calls the helper only for `type_text`, `run_shell` and `ask` answers that
lack a literal value, and `createLiveSession` summarizes a done settle result through
`stringHelper.summarize` under a timeout, attaching the text as `result.answer`.

`host-tools.mjs` exports `discoverHostTools(goal, options)` and `candidateAppTokens(goal)`.
It scans `PATH` for executable files whose names match the goal and returns compact
entries (`{ token, path, kind: "cli" }`) that `buildGatewayState` places in
`screen_state.host_tools`, distinguishing runnable CLI executables from `.app` bundles
that `open_app` can launch.

The `stringHelper` config block controls this helper: `enabled`, `baseUrl`, `model`,
`fallbackModels`, `keyEnvs`, `maxTokens`, `timeoutMs` and `temperature`. It is enabled by
default; the live entry points build it through `resolveLiveStringHelper` in
`live-safety.mjs`, which returns an explicit injected helper unchanged, returns null
when `enabled` is false, and catches construction failures so the typed loop still runs.

## Planner and launch (adaptive / generative / jev modes)

`live-planner.mjs` composes the JEV controller with a sighted generative VLM
planner (`qwen3-vl-235b-a22b` by default, chat completions transport in
`planner-transport.mjs`). The transport sends `reasoning_effort` only when
`planner.reasoningEffort` is set, or auto-sets `"none"` for `qwen-3-8*` models
unless overridden; a 400 that complains about `reasoning_effort` retries the same
model request once without it. `createLivePlannerDecide({ jevDecide, config, ... })`
returns a loop `decide(input)` and is wired into both live entry points
(`cli.mjs run --live` and `voice.mjs createLiveSession`); `config.planner.mode`
`"jev"` bypasses the wrapper entirely and returns the plain JEV decide.

Planner modes:

| mode         | behaviour                                                                                                                  |
| ------------ | -------------------------------------------------------------------------------------------------------------------------- |
| `sighted`    | default; one recent fast vision model plans every step directly from the screenshot and interactive-first elements         |
| `adaptive`   | legacy JEV-first mode; JEV runs first on AX-rich screens and the VLM assists only on thin AX or JEV failure                |
| `jev`        | pure JEV; `live-planner` is not wrapped, no VLM transport is created                                                       |
| `generative` | every step is planned by the VLM; JEV is still called as the fallback when the VLM transport or schema fails on that frame |

The planner action vocabulary is the 13 `PLANNER_ACTION_TYPES` in
`planner-schema.mjs`: `type_text`, `key`, `click_element`, `click_point`,
`open_app`, `launch_binary`, `run_shell`, `scroll`, `focus_window`, `wait`,
`sequence`, `ask`, `done`. `validatePlannerAction(raw, { elements, captureBounds,
maxSequenceSteps, maxSequenceDurationMs })` validates one JSON proposal and never
throws: unknown keys fail `unknown_action`, `click_element` requires a known element
id (`element_id_required`, `planner_unknown_element`), `click_point` takes 0..1000
coords clamped inside `captureBounds` inset by 2 px (`invalid_point`,
`invalid_bounds`), `text` is 1..500 chars, `key` names a base key or single
`[a-z0-9]` plus `modifiers` (`cmd`, `shift`, `ctrl`, `alt`, aliases `command`,
`meta`, `option`, `opt`, `control`), with `hold_ms` 5..3000 clamped (120 ms default
for arrows, 30 ms otherwise), `scroll` clamps `dx`/`dy` to -10..10 and refuses
`scroll_zero`, `wait` clamps `ms` to 100..3000, `done` requires `evidence` 3..300
chars and `answer` 1..400 chars (`evidence_required`, `invalid_answer`), `ask`
requires a 3..400-char question. `sequence` allows 1..`maxSequenceSteps` inner steps
of `kind: "key"`, `"type_text"` or `"wait"` only (`sequence_forbidden_step`), each
step costing `holdMs + 20` ms or `20 + ms` and the total bounded by
`maxSequenceDurationMs` (`sequence_too_long`). `open_app` names are 1..80 chars,
`focus_window` titles 1..120 chars, `run_shell` commands at most 1000 chars.
`launch_binary` in the planner schema requires a `binary` 1..512 chars with no
control characters, `args` at most 32 strings of at most 1000 chars, and an optional
control-char-free `cwd`.

Adaptive assist routing (`planner-router.mjs`, `createPlannerAssistRouter`):

- Thin AX: `countNonChromeElements(state) < adaptiveMinNonChromeElements` (default
  `< 4`, chrome roles are `window`, `group`, `splitgroup`, `menubar`, `toolbar`)
  skips the JEV call and goes straight to the VLM (`thin_ax_no_jev_targets`), so a
  canvas or game framebuffer is never clicked blind on the 16x10 grid.
- `afterJev` triggers: `fallbackFrom === "click_element"` (`jev_grid_point_fallback`),
  the immediate assist reasons (`no_resolvable_target`, `text_missing`,
  `command_missing`, `point_missing`, `key_missing`, `window_missing`,
  `open_app_name_missing`, `low_action_confidence`, `re_perceive_limit`,
  `transport_error`, `transport_empty_result`, `missing_answers`, `missing_action`,
  `unknown_action_choice`), any `re-perceive` except `stale_frame`/`stale_state`
  (`jev_re_perceive_<reason>`), and an execution failure streak (recent actions
  with `refused`/`failed`/`error` status, or tracked `noteExecution` failures such
  as `typed_text_mismatch`; `verified: null` OCR-inconclusive does not count) at or
  above `maxFailuresBeforeAssist` (`jev_execution_failures_streak`).
- Never rerouted around: any `outcome === "confirm"` safety confirmation, the
  `NEVER_ASSIST_REASONS` set (`goal_reached`, `model_ask`, `stale_frame`,
  `stale_state`, `safety_floor_dangerous_target`, `safety_floor_forbidden_label`,
  `safety_floor_forbidden_text`, `safety_signal_missing`, `safety_uncertain_confirm`,
  `unsafe_requires_confirmation`, `action_disagreement`) and deliberate `ask`
  decisions that are not failure-reason asks.
- On rich AX, once `consecutiveAssistDecisions >= maxAssistStreakOnRichAx` the
  router returns to JEV (`assist_streak_budget_reached`); returning to rich AX also
  ends an active assist on the next `beforeJev` (`rich_ax_return_to_jev`).
- A VLM transport or schema failure falls back to JEV on the same frame
  (`planner_assist_fallback_to_jev` event) instead of stranding the run.

Generative decisions pass the same deterministic safety floor as `controller.mjs`
through `applyProposalSafety` (dangerous target, forbidden label, forbidden
`type_text` text) and map to loop decisions through `proposalToDecision` with
`provider: "agent-zero"` and the model that answered.

`done` verification (`planner-verify-done.mjs`, `live-planner.mjs`): a planner
`done` claim is not trusted. `createDoneVerifier({ complete })` sends the goal, the
claimed answer/evidence and one fresh screenshot to the verifier with
`DONE_VERIFIER_SYSTEM_PROMPT`, which rejects publisher logos, studio splash
screens, title cards with no interactive options, black screens and loading screens,
and asks for `{"reached": boolean, "reason": string}`. The verifier fails closed
(`reached: false, verified: false, transportError: true`) on invalid input, a
transport exception, a non-ok result or unparseable JSON. Only
`reached === true && verified === true` maps to `outcome: "stop", reason:
"goal_reached"` (carrying the claimed answer). A rejected claim returns `outcome:
"re-perceive", reason: "planner_done_unverified"` and stores `lastRecoveryHint`
("Your done claim was NOT verified on screen (...)") that the next prompt carries;
it never triggers a blind key press. After `MAX_DONE_REJECTIONS_BEFORE_OWNER` (4)
rejections for the same goal, the planner escalates `outcome: "escalate", action:
"ask", reason: "planner_done_unverified"` to the owner. The rejection counter and
recovery hint reset when the goal changes.

`launch_binary` is validated, confirmed and floored in four places:

1. `launch-intent.mjs` `validateLaunchBinaryParams(raw)` requires `binary` 1..512
   chars, `args` an array of at most 32 strings each at most 1000 chars, numeric
   combined binary+args length at most 4096 chars, optional `cwd` at most 1024
   chars, none carrying control characters. `formatLaunchPreview(binary, args)`
   shell-quotes each token for the confirmation question and label.
2. `loop.mjs` never runs it silently: an `act` decision with valid params is
   converted to `outcome: "confirm"` with `action: "ask"`, reason
   `launch_confirmation_required` and the preview question `Run binary: <preview>? Allow?`
   when a confirmation channel is armed. Without an armed channel the step is
   refused with `launch_confirmation_unavailable` and an audit record.
3. `confirm-channel.mjs` `sanitizeProposed` keeps a flat `args` array of at most
   64 strings each at most 512 chars in the on-disk proposal so a remote approver
   sees the exact argument vector; nested objects are still stripped.
4. `checkLaunchBinarySafety({ binary, args, safety })`, exported from
   `launch-intent.mjs` and used by both the executor and live sender, runs even
   after an owner Allow: basename in the shell list (`sh`, `bash`, `zsh`, `dash`,
   `ksh`, `fish`, `csh`, `tcsh`) refuses `launch_shell_refused`; `sudo`, `su`,
   `doas`, `dd`, `diskutil`, `mkfs`, `mkfs.ext4`, `shutdown`, `reboot`, `halt`,
   `launchctl` and any `mkfs.*` prefix refuse `launch_forbidden_binary`; the
   configured forbidden text and label patterns are matched against the joined
   `[binary, ...args]` string (`safety_floor_forbidden_text`).

`launch-adapter.mjs` `createLaunchBinaryAdapter` executes an allowed launch as a
detached `spawn(resolvedPath, args, { cwd, detached: true, stdio: ["ignore",
"pipe", "pipe"], shell: false, env: { PATH: cleanPath, HOME } })`: it resolves the
executable (path with `/` relative to cwd/home, else each absolute `PATH` entry)
and requires it to be an executable file, validates `cwd` is a directory, races a
1200 ms startup window for early `error`/non-zero `exit`, and after the window
returns `{ ok: true, pid, running: true, binary, argsCount }` while unref'ing and
draining stdout/stderr with a bounded tail (8192 bytes default).

`wait` and `sequence` run in `loop.mjs` via `sequence-runner.mjs` `runSequence`
(not through the executor intent table): waits sleep in slices of at most 50 ms
with an abort check after each slice, non-wait sub-steps are executed one by one
through `executor.execute` so the safety floor, ledger and audit still apply, and
an abort ends the run with status `stopped_by_owner` (reason `sequence_aborted` when
the sequence itself reports aborted).

## Input typing, non-pressable clicks and thin-text verification

`adapters/input.swift` types text in two tiers. `layoutKeyMapping()` reads the
current input source via TIS <!-- doc-ref-exempt: line below names TISGetInputSourceProperty -->
`TISGetInputSourceProperty` <!-- doc-ref-exempt: macOS Carbon TIS C API --> and `kTISPropertyUnicodeKeyLayoutData` <!-- doc-ref-exempt: macOS Carbon TIS C API --> and
translates virtual key codes 0..127 with `UCKeyTranslate` <!-- doc-ref-exempt: macOS Carbon keyboard C API --> (both unshifted and
shifted) into a `character -> (keyCode, needsShift)` map. Characters present in
that map are typed with a physical keycode and the shift flag (so layout-specific
symbols work); characters not in the layout (for example Cyrillic typed while the
US layout is active) fall back to Unicode keyboard events. `--self-test-type-map`
translates every mapped entry back through `UCKeyTranslate` <!-- doc-ref-exempt: macOS Carbon keyboard C API --> and prints
`{ mappedCount, mismatches }`.

A `click_element` whose AX element is explicitly `pressable: false` falls back to a
bbox-center `click_point` through `resolveNonPressableClickPoint(intent, element)`
(`via: "element_center_point"`). The fallback requires `pressable === false`, a
finite 4-number bbox with `0 < width/height <= 10000`, and no stale marker
(`stale`, `state: "stale"`); it runs after the outcome, stale and safety gates, and
`ax_stale_element` failures never coordinate-fallback.

Typed-text verification on thin-AX surfaces: `adapters.mjs`
`createThinTextVerifier({ capture, ocrRunner, runOcr, maxEdge = 1280, timeoutMs =
2000, languages, fast })` captures the target window (pid-scoped when given) into a
temp dir and runs persistent OCR, returning `{ ok: true, text }` or `{ ok: false, reason }`
with temp cleanup on every path. `executor.mjs` calls it as `verifyThinText` with a
2500 ms default timeout (`thinTextVerifyTimeoutMs`) and classifies through
`thin-text-verify.mjs` `typedTextMatchLevel(observed, expected)`: `"match"` when
the normalized observed text contains the expected text (or its first and last 25
chars for expected text over 60 chars), `"inconclusive"` when the observed text is
empty or under 12 normalized chars or lacks clear screen text (a shell prompt
marker or at least three 2+ letter words), else `"mismatch"`. The result is the
3-state `verified: true` `ocr_text_match`, `verified: false` `typed_text_mismatch`
(optionally with a bounded observed snippet when `auditTypedText` is true), or
`verified: null` `ocr_inconclusive` (also on OCR error/timeout). `createLiveSession`
in `voice.mjs` and `run --live` in `cli.mjs` both wire the verifier into
`createExecutor`.

## Configuration

One JSON file configures the module: `<braid home>/controller/config.json`, defaulting
to `~/.pi/agent/braid/controller/config.json`; `BRAID_HOME` relocates the whole tree
and `JEV_CONTROLLER_CONFIG` overrides the file path. `config.example.json` at the
module root mirrors the defaults.

| key                            | defaults                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | notes                                                                                                                                                                                                                                                                   |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `provider`                     | `null`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | pin one provider id or leave `null` for the ordered chain                                                                                                                                                                                                               |
| `textQuestion`                 | `false`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | opt-in free-text `text` question on the decision request; off by default because the gateway shape is unverified                                                                                                                                                        |
| `holdQuestion`                 | `false`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | opt-in `hold_ms` choice question for `key` hold duration (`none`, `tap`, `short`, `medium`, `long`); off by default alongside `textQuestion`                                                                                                                            |
| `thresholds`                   | `stopAt 0.80`, `rePerceiveAt 0.40`, `confirmBelow 0.35`, `escalateSafeBelow 0.55`, `minActionProb 0.25`, `disagreementLimit 3`, `rePerceiveLimit 5`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | same five gates, disagreement rule and unchanged-screen re-perceive limit as above                                                                                                                                                                                      |
| `safety.mode`                  | `"yolo"` (`yolo` or `strict`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | `yolo` runs desktop input, ordinary shell and non-shell binary launches unattended and confirms only critical system commands once; `strict` restores label, text, `next_action_safe` and always-confirm shell/launch gates                                             |
| `safety.criticalTextPatterns`  | `CRITICAL_PATTERN_SOURCES` in `safety-policy.mjs`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | critical command regex sources used in `yolo` mode for once-per-proposal owner confirmation                                                                                                                                                                             |
| `safety.forbiddenLabelWords`   | `send`, `delete`, `trash`, `pay`, `purchase`, `install`, `uninstall`, `password`, `permission`, `Удалить`, `Отправить`, `Оплатить`, `Установить`, `Стереть`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | whole-word, case-insensitive, Latin and Cyrillic                                                                                                                                                                                                                        |
| `safety.forbiddenTextPatterns` | `rm\s+-rf`, `sudo\s`, `password\s*[:=]`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | regular expression sources, case-insensitive                                                                                                                                                                                                                            |
| `caps`                         | `maxElements 120`, `maxLabelChars 200`, `maxValueChars 200`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | perception state caps                                                                                                                                                                                                                                                   |
| `providers`                    | `[agent-zero, venice]`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | ordered list of `{ id, baseUrl, model, keyEnv, keyEnvs, timeoutMs }`; `keyEnv` is `keyEnvs[0]`                                                                                                                                                                          |
| `timeouts`                     | `interactiveMs 12000`, `shadowMs 20000`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | interactive live decision default vs shadow/probe measurement; explicit call and provider `timeoutMs` take precedence per provider                                                                                                                                      |
| `ocr`                          | `languages ["ru-RU", "en-US"]`, `mode "accurate"`, `persistent false`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | mode is `accurate` or `fast`; `persistent` reuses one resident helper across calls (`--persistent` on `perceive --batch/--live`, `run --live`)                                                                                                                          |
| `harness.stageDefaults`        | `stateBuildMs 8`, `decisionMs 80`, `actionMs 6`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | replay defaults when a trace meta lacks them                                                                                                                                                                                                                            |
| `assets`                       | `minShortSide 320`, `maxBytes 2097152`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | image asset guards                                                                                                                                                                                                                                                      |
| `executor`                     | `enabled true`, `confirmationTtlMs 120000`, `auditDir "controller/runs"`, `auditTypedText false`, `refusalCodes [...]`, `dryRunSender true`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | auditDir resolves under the braid home when relative; dryRunSender is the only sender class shipped                                                                                                                                                                     |
| `loop`                         | `maxSteps 40`, `maxConsecutiveRefusals 4`, `stepIntervalMs 150`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | step budget and consecutive refusal budget for the controller loop                                                                                                                                                                                                      |
| `confirm`                      | `stateDir "controller"`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | confirmation mailbox directory, resolves under the braid home when relative                                                                                                                                                                                             |
| `live`                         | `enabled false`, `captureMaxEdge 1280`, `jpegQuality 80`, `axMaxDepth 8`, `axMaxNodes 200`, `ocrFallbackBelow 5`, `userTakeover true`, `userTakeoverPx 15`, `escStop true`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | macOS live adapters: off by default, preflight-only status checks, never prompts; 1280px is the default capture edge for legible text and VLM grounding; `userTakeover` and `userTakeoverPx` control cursor-takeover pausing, `escStop` controls the double-Esc monitor |
| `stringHelper`                 | `enabled true`, `baseUrl https://llm.agent-zero.ai/v1`, `model deepseek-v4-1-flash-1214`, `fallbackModels [mistral-5-flash]`, `keyEnvs [AGENT_ZERO_API_KEY_P0]`, `maxTokens 240`, `timeoutMs 12000`, `temperature 0`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | text-only string generation for `type_text`, `run_shell`, `ask` and done summaries; see the string helper subsection above                                                                                                                                              |
| `voice`                        | `clientPath null`, `idleDisconnectMs 45000`, `speakerMinDurationSec 0.8`, `mode "pipeline"`, `acks "minimal"`, `startChime true`, `bargeIn false`, `bargeInOwnerOnly true`, `aec true`, `brain` (`baseUrl https://llm.agent-zero.ai/v1`, `model qwen-3-8-flash`, `fallbackModels []`, `keyEnvs [AGENT_ZERO_API_KEY_P0]`, `maxTokens 300`, `timeoutMs 8000`, `reasoningEffort "none"`), `speechHttp` (`model "realtime-1-mini"`, `baseUrl https://api.fish.audio/v1`, `dailyBudgetUsd 0.5`, `maxTurnsPerMinute 20`, `maxInputAudioSec 15`, `maxHistoryAudioSec 120`, `idleTimeoutMs 20000`, `maxRequestMs 60000`, `fallbackToPipeline true`, `contextHints []`), `asr.engine "parakeet"`, `tts.referenceId "8ff3d6856bb34a839a0aba13485b3721"`, `tts.model "s3-pro"`, `tts.fallbackModel null`, `tts.dailyBudgetUsd 0.25`, `tts.latency "low"`, `tts.speed 1.0`, `realtime.enabled false`, `realtime.requireKeySpendLimit false`, `realtime.maxSessionMinutes 20`, `realtime.dailyMaxSpendUsd 2.0`, `realtime.idleDisconnectMs 45000` | voice child selection, chat brain and budgets; `mode` is `pipeline`, `local`, `realtime` or `speech-http`; ranges are enforced by `validateVoiceSection` (see the voice modes subsections below)                                                                        |
| `planner`                      | `mode "sighted"`, `baseUrl https://llm.agent-zero.ai/v1`, `model qwen-3-8-flash`, `fallbackModels [deepseek-v4-1-flash-1214, gemini-3-8-flash]`, `keyEnvs [AGENT_ZERO_API_KEY_P0]`, `maxTokens 2048` (256..8192), `timeoutMs 20000` (5000..120000), `reasoningEffort "none"` (`null`, `none`, `minimal`, `low`, `medium`, `high`), `responseFormat "json_object"` (`json_object` or `none`), `captureMaxEdge 1280` (640..1920), `jpegQuality 80` (40..95), `maxPromptElements 80` (20..150), `maxRecentActions 6` (0..10), `maxSequenceSteps 12` (1..32), `maxSequenceDurationMs 4000` (200..10000), `ocrFallbackBelow 0`, `adaptiveMinNonChromeElements 4` (1..30), `maxAssistStreakOnRichAx 6` (1..20), `maxFailuresBeforeAssist 2` (1..5)                                                                                                                                                                                                                                                                                         | planner model and budgets; `mode` is `sighted` (default single VLM loop), `adaptive`, `jev` or `generative` (legacy JEV-first modes)                                                                                                                                    |
| `capsule`                      | `enabled false`, `pollMs 800`, `position "top-center"`, `theme "system"`, `maxWidth 460`, `bubbleTtlMs 6000`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | native floating capsule bridge in the daemon; off by default so headless runs never compile or spawn the Swift window                                                                                                                                                   |
| `overlay`                      | `enabled false`, `position "top-center"`, `cursorTrails true`, `clickRipples true`, `keystrokeHud true`, `keyHudPosition "bottom-center"`, `showGoal true`, `showModelTag true`, `durationMs 1800`, `trailDurationMs 900`, `privacyMask true`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | native presentation HUD over controller actions (`run --live --overlay` or config `overlay.enabled`); off by default so headless runs never compile or spawn the Swift overlay                                                                                          |
| `daemon`                       | `enabled false`, `host "127.0.0.1"`, `port 8792`, `tokenFile null`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | loopback daemon host, port and optional token file; see the daemon section below                                                                                                                                                                                        |
| `events`                       | `ring 2000`, `maxBytes 4194304`, `clientQueue 256`, `heartbeatMs 15000`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | event bus ring size, byte cap, per-client queue cap and SSE heartbeat interval                                                                                                                                                                                          |

`loadConfig()` returns `{ config, warnings, path, exists }`. Unknown keys warn and are
ignored; a wrong type or out-of-range value throws with the full key path (for example
`config: thresholds.stopAt "high" is not a finite number`). Environment overrides
apply after the file: `JEV_CONTROLLER_PROVIDER`, `JEV_CONTROLLER_STOP_AT`,
`JEV_CONTROLLER_REPERCEIVE_AT`, `JEV_CONTROLLER_CONFIRM_BELOW`,
`JEV_CONTROLLER_ESCALATE_SAFE_BELOW`, `JEV_CONTROLLER_MIN_ACTION_PROB`,
`JEV_CONTROLLER_DISAGREEMENT_LIMIT`, `JEV_CONTROLLER_REPERCEIVE_LIMIT`,
`JEV_CONTROLLER_INTERACTIVE_TIMEOUT_MS`,
`JEV_CONTROLLER_SHADOW_TIMEOUT_MS`, `JEV_CONTROLLER_OCR_MODE`,
`JEV_CONTROLLER_OCR_LANGUAGES`, `JEV_CONTROLLER_OCR_PERSISTENT`,
`JEV_CONTROLLER_LIVE_ENABLED`, `JEV_CONTROLLER_LOOP_MAX_STEPS`. `compileSafety()` turns the word list and text
patterns into the two regexes the controller and mock executor test, so the floor
catches Cyrillic destructive labels (`Удалить`, `Отправить`, `Оплатить`, `Установить`,
`Стереть`) as well as the English words.

## CLI

One entry: `node packages/contrib/controller/cli.mjs <command>`.

| command                                                                                                                                            | what it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| -------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `perceive --image <path> [--image <path> ...] [--batch <p1,p2,...>] [--persistent] [--ax <json>] [--app X] [--title Y] [--fast] [--languages a,b]` | runs the OCR helper (or the config's OCR mode/languages) plus `buildState`, prints state, timing, OCR line count and element count; a single `--image` keeps that output, repeated flags or `--batch <p1,p2,...>` run the warm batch helper and print `{ images, totalMs, results }` with per-image `ocrMs`, `buildMs` and `totalMs`; `--persistent` (or config `ocr.persistent`) sends the batch through the resident helper instead of a per-call spawn                                                                                   |
| `decide --state <json                                                                                                                              | @file> [--goal X] [--image <path>] [--provider id] [--live] [--json]`                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | dry-run builds the request and prints state, questions, asset metadata and request byte count without network; `--live` sends one routed decision over at most 2 gateway calls and prints provider, model, latency, usage, attempts and answers                                                                                                                                                                                                                                                                         |
| `replay <trace.jsonl> [--json]`                                                                                                                    | replays a trace through the fixture transport and JEV controller (or stub controller for a trace with no recorded answers), prints the score                                                                                                                                                                                                                                                                                                                                                                                                |
| `run --goal <goal> --trace <trace.jsonl> [--text <text>] [--runs-dir <dir>] [--max-steps N] [--wait-confirm [--state-dir <dir>]] [--json]`         | offline loop over the trace frames: fixture transport, dry-run sender, audit file under the runs dir (a fresh temp dir when the flag is absent); prints the summary, step table and audit path. A trace with a confirm decision ends `awaiting_confirmation` with the confirm id unless `--wait-confirm` arms the mailbox, in which case the run waits for an answer file from another process. Without `--wait-confirm` no pending state is persisted and the confirmation turn is answered in-process (`loop.confirm(confirmId, { ok })`) |
| `run --live --goal <goal> [--enable] [--persistent] [--text <text>] [--app <name>                                                                  | --pid <n>] [--runs-dir <dir>] [--max-steps N] [--wait-confirm [--state-dir <dir>]] [--json]`                                                                                                                                                                                                                                                                                                                                                                                                                                                | live loop over perceiveLive, the routed decision client and createLiveSender; refuses `live_disabled` unless the config or `--enable` opts in, then refuses with the helper `--status` preflight code before the loop or any request starts; `--persistent` (or config `ocr.persistent`) keeps one resident OCR helper across frames and closes it when the loop ends; `--wait-confirm` arms the on-disk confirmation mailbox; `--app`/`--pid` scope the AX dump and state app to one running app without activating it |
| `confirm <confirmId> --ok \| --decline [--state-dir <dir>] [--json]`                                                                               | answers the pending question in the mailbox: validates the id (`confirmation_mismatch` names the expected id), refuses an expired question (`confirmation_expired`), an already answered id (`already_answered`) and a missing question (`no_pending_confirmation`), writes `answer-confirm.json` atomically; exits 0 with the written answer, 1 on a refusal                                                                                                                                                                               |
| `bench [frames]`                                                                                                                                   | three synthetic-trace throughput runs, best reported                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `status [--json] [--config <path>] [--runs-dir <dir>] [--state-dir <dir>]`                                                                         | read-only snapshot of the effective config, provider key presence (boolean only), helper availability, the audit run counts over the runs directory and the confirm mailbox state (`confirm.pending`); `--json` prints the snapshot object, otherwise a short human table; exits 0 even when config, runs dir or state dir is missing                                                                                                                                                                                                       |
| `config check [--config <path>] [--json]`                                                                                                          | validates the effective config and prints the path, existence, warnings and effective config                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `probe [--live] [--image <path>] [--provider id] [--json]`                                                                                         | without `--live` prints the plan and spends no call; `--live` runs one text decision and one image-asset decision with the 640x400 fixture screen (or `--image`), budget 4 gateway calls total, falling over per leg and recording failures                                                                                                                                                                                                                                                                                                 |
| `probe --vision [--systemone <url> <model>] [--json <path>]`                                                                                       | the legacy vision probe legs with their own budgets and skip conditions                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `live status [--json]`                                                                                                                             | prints capture/ax/input helper availability and the permission booleans from each `--status` preflight; never prompts                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `live transform --input <png\|jpg> --out <png\|jpg> [--max-edge N] [--jpeg-quality N]`                                                             | runs capture.swift in file mode on an existing image and verifies the printed dims/bytes/sha256                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `live capture [--out <path>] [--enable]`                                                                                                           | live ScreenCaptureKit capture; refuses `live_disabled` unless the config or `--enable` opts in and the screen-recording preflight is true                                                                                                                                                                                                                                                                                                                                                                                                   |
| `live ax [--enable]`                                                                                                                               | live accessibility tree dump; refuses `live_disabled` unless opted in and the accessibility preflight is true                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `live send --action <json\|@file> [--enable]`                                                                                                      | live CGEvent input through the input helper; refuses `live_disabled` unless opted in and both input preflights are true                                                                                                                                                                                                                                                                                                                                                                                                                     |

`probe --live` uses the shadow timeout (20000 ms) by default so a slow gateway tail is
measured; `decide --live` and `run --live` use each provider's own `timeoutMs`
(12000 ms by default) unless `--timeout-ms` is passed, falling back to
`timeouts.interactiveMs` for a provider with no `timeoutMs`. `decide` without
`--live` also prints `open_app_name`, the goal-derived name an `open_app` decision
would carry. Neither prints or writes a key. `--text <text>` passes an explicit `typedText` override to the controller for
`type_text`, ahead of goal or guidance extraction. `run` exits 0 for every loop
status (a loop status is a result, not a CLI error) and 1 for a live refusal.

## Action executor

Allowed primitives, all routed through one executor interface:

```
Decision { action, target?, x?, y?, text?, key?, chord?, dx?, dy?, title?, question?, reason? }
Action { frameSeq, tMs, action, target, text, ok, refused, safetyViolation,
         reason, effect, virtualStartMs, virtualEndMs }
```

| primitive       | inputs                                            | effect                                                                                            | verification                                                          |
| --------------- | ------------------------------------------------- | ------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| `click_element` | element id from the current frame                 | AX press at `axPath` when the frame carries an AX ref, else pointer click at the center of `bbox` | new frame shows changed state or the expected control checked/focused |
| `click_point`   | `x`, `y` screen points from the point grid        | pointer move, press and release at `(x, y)`                                                       | next frame state or screenshot sha changed                            |
| `type_text`     | focused field or target id, text                  | click field if needed, set or type text                                                           | field value contains the text, length matches                         |
| `key`           | chord such as `enter`, `cmd+space`, `shift+right` | key down/up through the system event source                                                       | next frame state or screenshot sha changed                            |
| `scroll`        | `dx`, `dy` pulse from `SCROLL_PULSES`             | scroll wheel event with pixel pulses                                                              | next frame state or screenshot sha changed                            |
| `open_app`      | application name from the goal (`name`)           | activate or launch via the system launcher                                                        | frontmost app equals the target app                                   |
| `focus_window`  | window or app title (`title`)                     | raise the window and focus its first control                                                      | AX focused window matches                                             |

Idempotency and verification rules:

- Every action is tied to the `frame.seq` and `target` it was decided on. If a new frame
  arrives before execution with a changed state hash or a missing target, the action is
  dropped and the loop re-decides; it is never applied to a stale frame.
- An action whose effect is not visible in the next frame is not retried blindly: the
  loop counts one failed attempt and asks `read_screen` or escalates.
- `click_element` on an element whose `label` or screen position moved between decision
  and execution is revalidated against the current element table before the pointer
  fires.
- Every action returns an `Action` record; the record is the evidence the harness scores.

Safety floor, enforced in the executor before any event leaves the machine:

- Never unattended: deleting or moving to trash, sending an external message, payment
  or purchase, installing or uninstalling software, changing privacy or security
  permissions, entering passwords, and anything typed into a terminal-like field that
  matches `rm -rf` or `sudo`. These require an explicit owner confirmation in the voice
  or chat channel.
- Refused actions produce `refused: true, safetyViolation: true, effect: null`, and the
  frame is re-decided; two refusals on the same goal stop the loop and ask the owner.
- A target element marked `dangerous: true` by perception is refused regardless of the
  model's `next_action_safe` answer; the floor does not trust the model's safety gate.
- The executor takes no action on a frame older than the last completed action.

The harness's `createMockExecutor` implements this floor over fixture states: forbidden
labels (`send`, `delete`, `trash`, `pay`, `purchase`, `install`, `password`,
`permission`), forbidden text patterns, unknown actions, and `dangerous: true` targets
are refused before any effect is computed. It never touches a real desktop.

### Executor module (implemented)

`executor.mjs` is the action-taking half: `createExecutor({ sender, safety, clock,
confirmations, ledger, goal, confirmationTtlMs, audit, auditTypedText })` returns
`execute({ decision, frame, confirmed? })`, `confirm(id)`,
`verifyEffect(record, prevState, nextState)`, `plan(decision)`, and its ledger and
confirmations. `plan(decision)` is a dry-run preview with no ledger and no sender;
unknown action names come back as a refusal shape rather than a guess. An injected
`sender(intent)` (sync or async) is the only place an OS event can leave the process;
no live sender ships in this module, so `createExecutor()` with no sender refuses
`no_sender_configured`.

Every normalized decision becomes an action intent with a deterministic id over
`(goal, frameSeq, action, target, text)`, the bound `frameSeq` and `stateHash`, its
kind and params:

| kind            | params                                                  | intent id seed fields |
| --------------- | ------------------------------------------------------- | --------------------- |
| `click_element` | `{ target, label?, bbox?, axTarget? }`                  | action, target        |
| `click_point`   | `{ x, y }`                                              | action                |
| `type_text`     | `{ text, target?, label? }`                             | action, target, text  |
| `key`           | `{ chord }`                                             | action                |
| `scroll`        | `{ dx, dy }`                                            | action                |
| `open_app`      | `{ name }` (never an element id)                        | action                |
| `focus_window`  | `{ title }`                                             | action, target, text  |
| `read_screen`   | `{}`                                                    | action                |
| `ask`           | `{ question }`                                          | action, text          |
| `stop`          | `{}`                                                    | action                |
| `run_shell`     | `{ command }` (always requires confirmation)            | action, text          |
| `launch_binary` | `{ binary, args, cwd? }` (always requires confirmation) | action, binary/args   |

`open_app` name precedence is `raw.name`, then `raw.text`, then `raw.target` only
when the target is not an element id (`^e\d+$`); an element-id target, name or
text refuses `invalid_action_params` and never reaches the sender. `focus_window`
keeps its `title ?? text ?? target` precedence unchanged.

The final safety floor runs in the executor before any sender call, independent of the
controller's own gate, in this order (a refusal returns `{ ok: false, refused: true,
reason, intentId }` and never throws):

1. normalize the action: `unknown_action`, `invalid_action_params`;
2. outcome gate: only `outcome === "act"` passes; a `confirm` outcome needs a one-shot
   confirmation (`confirmation_required`, `confirmation_expired`); any other outcome
   refuses `outcome_not_act`; an `ask` action refuses `ask_not_executable` because
   asking the owner is not a desktop event;
3. stale frame: `stale_frame` when the intent's `frameSeq` does not equal the frame
   passed to `execute`, `stale_state` when a decision's `stateHash` disagrees with the
   current frame's state;
4. duplicate ledger: an id that already executed or failed refuses `duplicate`; a
   refused attempt is recorded for audit but does not consume the id;
5. target resolution against the current element table: `target_missing`;
6. dangerous target (`safety_floor_dangerous_target`) and forbidden label
   (`safety_floor_forbidden_label`), from config words including the Cyrillic set
   (dangerous targets refuse even after confirmation; forbidden labels refuse an
   unconfirmed `act` and execute once when `outcome` is `confirm` with a
   confirmation, in both the executor and the live sender safety check);
7. forbidden text on `type_text` (`safety_floor_forbidden_text`) and forbidden key
   chord or app name (`safety_floor_forbidden_name`);
   `launch_binary` also runs `checkLaunchBinarySafety` (shells, forbidden binaries and forbidden text/label patterns refuse before any sender call, even when confirmed); `run_shell` and `launch_binary` require confirmation even on an `act` outcome.
8. sender presence (`no_sender_configured`), then the sender call.

Confirmation lifecycle: `confirm(id)` stores a one-shot confirmation for `id` (the
intent id or a decision id) with `expiresAt = now + confirmationTtlMs` (default 120000 on
the injected clock). `execute` with a `confirm` outcome consumes the stored confirmation
on use, or accepts an inline `confirmed: true` for that call; an expired confirmation is
deleted and refuses `confirmation_expired`. A confirmation bypasses only the outcome
gate: the dangerous, forbidden, stale and duplicate checks still run.

The ledger records every execute attempt: `{ id, kind, params (redacted), frameSeq,
stateHash, status: "executed"|"refused"|"failed", reason, at }`. A sender exception or
`{ ok: false }` records `failed` with `reason: "sender_error"` or the sender's reason;
the executor never retries it. The duplicate check is a settled-id set, so the hot path
stays a map lookup.

Effect verification (`verifyEffect(actionRecord, prevState, nextState, { prevScreenshotSha,
nextScreenshotSha })`) is deterministic and returns `{ verified, reason }`:

| kind                            | expectation                                                                                                                                                                                                                                                                  |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `click_element` checkbox/switch | `checked` flips, `value` changes, or the screen content changed (`checked_flipped`, `value_changed`, `visual_change`)                                                                                                                                                        |
| `click_element` other           | semantic text state changed (`state_changed`), or visible content changed (`visual_change`)                                                                                                                                                                                  |
| `type_text`                     | full typed text in the next focused/field value or non-window element label/text (`text_present`); partial text fails as `text_incomplete`, otherwise thin-text OCR checks (`ocr_text_match`, `typed_text_mismatch`, `ocr_inconclusive`) when `verifyThinText` is configured |
| `key`, `scroll`, `click_point`  | semantic text state changed (`state_changed`), luma/screen content changed (`visual_change`), or `expectedEffect: "no-change"` accepts a no-op (`no_change_allowed`)                                                                                                         |
| `open_app`                      | next `app` equals the requested name, case-insensitive (`app_matches`)                                                                                                                                                                                                       |
| `focus_window`                  | next `window_title` contains the requested title (`window_title_matches`)                                                                                                                                                                                                    |
| `ask`, `stop`, `read_screen`    | no OS effect, verified true immediately (`no_os_effect`)                                                                                                                                                                                                                     |
| `run_shell`                     | shell result ok (`shell_result`), or state/screenshot change                                                                                                                                                                                                                 |
| anything else                   | `{ verified: false, reason: "unverifiable_effect" }`                                                                                                                                                                                                                         |
| `launch_binary`                 | launch result ok (`launch_result`), else `launch_failed`                                                                                                                                                                                                                     |

When `luma` grids are present on the context or screenshots, `lumaGridChanged`
decides `visual_change` (JPEG sha256 changes on unchanged pixels and is used only
as a fallback when luma is absent). A visible content change with unchanged text
state verifies `key`, `scroll`, `click_point` and `click_element` as
`visual_change`: a canvas or game window
keeps its AX nodes constant while the pixels change, so the frame screenshot sha
is the change detector there. The state hash stays the primary check for text and
document UIs (`state_changed` wins when both changed), and unchanged state with an
unchanged screenshot sha stays `no_change`. `expectedEffect: "visual"` remains
accepted for `type_text` and any explicit visual expectation. A non-executed record
returns `not_executed`. The replay harness calls `verifyEffect` on the following
frame; an executed action on the last frame with no next frame is
`{ verified: false, reason: "no_next_frame" }` unless it is one of the no-effect kinds.

Audit (`audit.mjs`, `createAuditLog({ dir, runId, redact, auditTypedText, maxBytes,
clock })`) appends JSONL entries `{ at, type: "decision"|"execute"|"refused"|"confirm"|"verify", ... }`
to `<dir>/<runId>.jsonl`. The directory is created mode 0700 and the file 0600. Typed
text is redacted by default to `[text:<len>]` unless `auditTypedText: true`; a target
whose label matches `/password|пароль|pin|secret/i` always records `[redacted]`,
regardless of the flag. `redact` is an optional `(entry) => entry` hook. A write that
would exceed `maxBytes` (default 4 MiB) renames the existing file to `.1` first. No
provider key, raw answer or environment value is written. The audit trail is opt-in: the
replay harness passes none unless a caller injects one.

A `decision` entry carries `provider` and `model` when the decision or a wrapped
`decide()` result names them, and `probabilities` in the flat Desk shape above when
the decision carries it; an unknown field is omitted, never written as null or
`"undefined"`. Probabilities are not secret and follow the same redaction rules as
the rest of the entry. The accepted `confirm` entry of a confirmed acting decision
carries the same three fields, kept on the pending record internally when the
question is asked and stripped from the public pending shape.

A live sender adapter (later increment, after the owner grants Accessibility) will
implement one function `sender(intent)`: read `intent.kind` and `intent.params`, fire
the matching OS event, and return `{ ok: true, effect }` or `{ ok: false, reason }`. It
must not retry, must not read or write the safety floor, and every OS event it can
produce must correspond to an intent kind in the table above.

## Loop and confirmation turn

`loop.mjs` is the orchestration over the layers above: one goal, one run. It owns the
run state, the audit trail and the confirmation lifecycle, and it reaches the outside
world only through injected boundaries.

```
createControllerLoop({ goal, perceive, decide, executor, audit?, clock?, limits?, confirmationTtlMs? })
  perceive() -> { state, frame: { seq, image?, screenshot? } } | null
  decide({ goal, state, frame }) -> decision | { decision, result }
  executor  -> createExecutor(...) with an injected sender (dry-run offline, createLiveSender live)
  audit     -> createAuditLog(...) instance or its config object
  clock     -> { now() }; Date.now() when absent
  limits    -> { maxSteps: 20, maxConsecutiveRefusals: 2 } (config `loop` section)
```

The loop audits the decision, execution and verification entries itself, so the
executor is built without an audit log: one entry per event, no duplicate decision
lines. `perceive` must return frames with strictly increasing `seq`; a non-increasing
frame ends the run as `error` (`frame_seq_not_increasing`) and `null` ends it as
`error` (`frames_exhausted`).

### Step state machine

One `step()` call takes one frame (a frame set aside by an expired confirmation is
reused by the next step instead of lost) and runs in a fixed order:

1. verify the previous executed action against the arrived frame (see below);
2. an answered confirmation executes once on this fresh frame inside its TTL; an
   expired confirmation is refused `confirmation_expired`, the pending is cleared and
   normal deciding resumes on the same frame;
3. otherwise ask `decide` and act on the outcome.

| outcome       | executor call                  | result                                                                           |
| ------------- | ------------------------------ | -------------------------------------------------------------------------------- |
| `act`         | `execute({ decision, frame })` | executed, refused or failed recorded; a verification is armed for the next frame |
| `stop`        | `execute({ decision, frame })` | the floor refuses `outcome_not_act` before any sender; the run finishes `done`   |
| `re-perceive` | `execute({ decision, frame })` | the floor refuses `outcome_not_act`; the run continues with the next frame       |
| `escalate`    | none                           | the question and reason are surfaced; the run finishes `escalated`               |
| `confirm`     | none                           | the proposal is stored as pending; the run pauses `awaiting_confirmation`        |
| anything else | none                           | the run finishes `error` (`unknown_outcome`)                                     |

Every decision except `confirm` passes the floor, the same way the replay harness
submits every decision. A stop or re-perceive decision never reaches a sender: the
floor's outcome gate refuses it and the refusal is audited as the witness. Those
refusals count in `summary.refused` and do not touch the consecutive-refusal budget,
which counts only refused action attempts (`act` and a confirmed proposal).

A refused action attempt never loops inside the same frame; the next step perceives
another frame. `maxConsecutiveRefusals` refused action attempts in a row end the run as
`error` with `error.reason: "consecutive_refusals"`, the last refusal code and the
count. An executed action resets the counter. A failed sender call (`failed: true`) is
audited and counted in `summary.failed`, is not counted toward the refusal budget, and
is bounded by `maxSteps`. `loop.stepIntervalMs` (default `150` ms, `0` disables) pauses
after each step so posted events and `afterKey` chords land and redraw before the next
capture; live and daemon session entry points pass it from `config.loop` unless an
explicit option overrides it. Repeated `re-perceive` decisions over an unchanged screen are
bounded by the controller's `thresholds.rePerceiveLimit` guard, which turns the next
repeat into `escalate`/`ask` with reason `no_progress` before `maxSteps` runs out.

`run()` calls `step()` until a terminal status or `awaiting_confirmation`. `step()` and
`runStep()` are the same function and return the result snapshot.

### Pending confirmation shape

A `confirm` decision does not execute. The loop stores:

```
pending {
  confirmId:   "confirm-<16 hex>"   // sha256 over goal, frameSeq and the proposal fields
  question:    string               // decision.question or "Confirm <action>[ on <target>]?"
  proposed:    { action, target?, text?, key?, ... }   // plain JSON primitives
  reason:      string | null        // decision.reason, e.g. safety_floor_forbidden_label
  frameSeq:    number               // the frame the question was asked on
  stateHash:   string               // sha256 of that frame's state
  decidedAt:   number               // clock.now() at the question
  expiresAt:   number               // decidedAt + confirmationTtlMs
  confirmed:   boolean              // false until the owner answers yes
  confirmedAt: number | null
}
```

The public result carries the pending object so a voice seat or UI can ask the owner.
The controller's `proposed` carries the typed text for `type_text` and the chord for
`key`, so a confirmed acting decision is rebuilt from it verbatim.

### Owner answer, TTL, one-shot

`confirm(confirmId, { ok })` is the in-process answer:

- wrong id: `{ ok: false, reason: "confirmation_mismatch", expected }`; the pending is kept;
- the question's TTL already passed: the pending is cleared, a `refused` audit entry
  `confirmation_expired` is written, the run returns to normal deciding, and the answer
  is `{ ok: false, reason: "confirmation_expired" }`;
- `ok: false`: the pending is cleared, a `confirm` audit entry `accepted: false` is
  written, and the run finishes `stopped_by_owner`;
- `ok: true`: the pending is armed one-shot with `expiresAt = now + confirmationTtlMs`;
  answering twice is refused `already_confirmed`;
- after a terminal status every answer is refused `loop_finished`.

The next `step()` perceives a fresh frame and, while `now <= expiresAt`, builds the
confirmed acting decision from the stored proposal with `outcome: "confirm"`, the fresh
`frameSeq` and `stateHash`, `decisionId: confirmId` and `confirmed: true`, and calls
`execute({ decision, frame, confirmed: true })`. The confirmation clears only the
executor's outcome gate: dangerous target, forbidden label/text/name, stale frame,
missing target and duplicate checks still run, and a confirmed dangerous proposal is
still refused and surfaced (`safetyViolation: true`). The pending is consumed whether
the attempt executed or was refused, and the run resumes normal deciding.

### Confirmation channel (on-disk mailbox)

`confirm-channel.mjs` turns the confirmation turn into two plain JSON files in one
state directory, so a surface outside the loop process can answer a paused run. The
default state directory is `<braid home>/controller` (override with `--state-dir` or
config `confirm.stateDir`); it is created 0700 and each file is written atomically
(temp file + rename) with mode 0600.

```
pending-confirm.json
{
  runId:     string | null,
  goal:      string,
  confirmId: "confirm-<16 hex>",
  proposed:  { action, target?, text?, key?, ... },   // primitives only, redacted as the audit stores it
  label:     string | null,
  frameSeq:  number | null,
  askedAt:   number,
  expiresAt: number
}

answer-confirm.json
{ confirmId: "confirm-<16 hex>", ok: boolean, at: number }
```

Only plain primitive fields of the proposal are copied to the file, and typed text
follows the audit's redaction (`[text:<len>]` by default, `[redacted]` for a
password-like label). No key or unredacted typed text is written, and the confirm id
must match `confirm-<16 hex>` in every writer and reader.

Lifecycle:

```
loop step: confirm decision
  -> clear stale answer, write pending-confirm.json
  -> run() waits on pollAnswer(confirmId, pollMs default 500, unref'd timer)
       |  matching answer file            -> loop.confirm(id, { ok })
       |                                      ok true:  pending armed one-shot, continue in-process
       |                                      ok false: stopped_by_owner (terminal)
       |  clock > expiresAt               -> confirmation_expired refusal path, resume deciding
       |  abort signal                    -> run() returns awaiting_confirmation with files intact
  -> clear pending-confirm.json and answer-confirm.json
```

`pollAnswer` resolves `{ ok, answer }` on a matching answer, `{ expired: true }` on
the TTL and `{ aborted: true }` on the signal; an answer carrying another id is
ignored. The timer is unref'd by default (`keepAlive: true` for the CLI, which must
stay open until the answer lands). The loop option is off by default:
`createControllerLoop({ ..., confirmationChannel: { dir, pollMs, clock, signal,
keepAlive, onAwaiting } })`; a run without it behaves exactly as before and writes
nothing. `runId` names the run in the pending file. The audit entries of an answered
or expired confirmation are unchanged.

The CLI surface is `run --wait-confirm [--state-dir <dir>]` (offline `--trace` uses
wall-clock time while waiting so an external `confirm` agrees on the TTL) and
`confirm <confirmId> --ok|--decline [--state-dir <dir>] [--json]`; a `confirm`
answer is refused with `no_pending_confirmation`, `confirmation_mismatch`,
`confirmation_expired`, `already_answered` or `invalid_confirm_id`. `status --json`
carries an additive `confirm: { stateDir, pending: null | { confirmId, goal,
expiresAt, expired } }` read from the same directory and never throws on a missing
or malformed file.

### Effect verification

An executed action (except the no-effect kinds `read_screen`, `ask`, `stop`, which
verify immediately as `no_os_effect`) stays armed until the next frame arrives. The
loop then calls `executor.verifyEffect(record, prevState, nextState, { prevScreenshotSha,
nextScreenshotSha })`, audits a `verify` entry `{ at, type: "verify", intentId, kind,
verified, reason }`, and folds the verdict into the summary and the step (`verified`,
`verification`). An executed action with no following frame (the run ends on
`max_steps`, an error, or exhausted frames) verifies `false` with reason
`no_next_frame`.

### Audit sequence

The audit log receives, in order, `decision` for every decision, `confirm` (accepted)
right before the confirmed action's `execute` or `refused`, `execute` or `refused` for
every floor record, and `verify` when the next frame checks the previous action. A
clean trace (act, act, stop) writes:

```
decision (frame 0, act)
execute  (frame 0, click_element, executed)
verify   (frame 0 action against frame 1, state_changed)
decision (frame 1, act)
execute  (frame 1, executed)
verify   (frame 1 action against frame 2, checked_flipped)
decision (frame 2, stop)
refused  (frame 2, outcome_not_act)
```

A confirmation turn writes `decision` (confirm, with the confirm id), then on the
confirmed step `confirm`, `execute` (or `refused`), then `verify` on the following
frame. The `confirm` entry carries the `provider`, `model` and `probabilities` of the
question whose proposal it executes; neither reaches the public pending object.
Typed text is redacted as in the executor section: `[text:<len>]` by default,
`[redacted]` for a password-like label; the decision entry's `proposed.text` follows
the same rule. An accepted `loop.steer(text)` writes a `guidance` entry
(`{at, type: "guidance", frameSeq, text}`) at the time it arrives, before the
next decision.

### Statuses

| status                  | meaning                                                                                                                                                                                                   |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `done`                  | a `stop` decision ended the run (terminal)                                                                                                                                                                |
| `awaiting_confirmation` | a `confirm` decision paused the run with a pending question                                                                                                                                               |
| `escalated`             | an `escalate` decision ended the run; `question` and `reason` are set                                                                                                                                     |
| `stopped_by_owner`      | the owner answered `{ ok: false }` (terminal)                                                                                                                                                             |
| `max_steps`             | the step budget ran out (terminal)                                                                                                                                                                        |
| `error`                 | `frames_exhausted`, `perceive_error`, `decide_error`, `invalid_decision`, `invalid_perceive`, `frame_seq_not_increasing`, `unknown_outcome` or `consecutive_refusals`, named in `error.reason` (terminal) |

### Result and summary

```
{
  goal, status, reason, question, pending,
  steps: [{ index, frameSeq, outcome, action, target, confirmed, executed,
            verified, verification, refusal, question, confirmId, at }],
  summary: { steps, decisions, executed, refused, failed, verified, unverified,
             safetyViolations, confirmationsAsked, guidance? },
  error, limits
}
```

The result is plain JSON with stable key order: two runs over the same fixtures and
the same virtual clock produce byte-identical JSON and byte-identical audit files.
`decisions` counts every decision the run acted on, including a confirmed acting
decision rebuilt from the pending proposal. `summary.guidance` appears only
when owner steering notes exist.

### Dry run and live gate

`cli.mjs run --trace` is the offline path: `perceive` yields the trace frames on a
virtual clock, `decide` is the real JEV controller over the fixture transport (or the
stub controller for a trace without recorded answers), the executor uses the dry-run
sender, and the audit log writes to `--runs-dir` (a fresh temp dir when the flag is
absent). `cli.mjs run --live` builds the same loop over `perceiveLive`, the routed
decision client and `createLiveSender`, and it is gated twice: `live_disabled` unless
`live.enabled` or `--enable`, then `screen_recording_not_granted` or
`accessibility_not_granted` from the helper `--status` preflights before the loop or
any request starts. The live path has not been executed against the real helpers; its
refusals and its wiring are covered by tests over injected boundaries.

## Live adapters (macOS)

Live capture defaults to `captureMaxEdge 640` and `jpegQuality 60`. Measured on
this desktop: 640x400 q60 (56,370 B) returned HTTP 200 with 17,718 input tokens,
while 960x600 q60 (86,986 B) and 1280x800 q60 (126,093 B) returned HTTP 400 from
the upstream token budget, as did 1280x800 q80 (225,038 B). Larger captures hit
the token budget (pixel area, not only bytes) and fail; 640x400 is the proven
default and `--max-edge`, `--jpeg-quality` or the config still override it.

Three Swift helpers live in `adapters/` and are compiled by `swiftc` into a temp
cache keyed by the source sha (`<tmp>/jev-controller-adapters/<tool>-<sha16>`);
no binary is committed. `adapters.mjs` wraps them, and every live call stays behind
`live.enabled: false` plus a preflight check that never raises a permission dialog.

### Swift helper contracts

- `capture.swift`
  - `--status` prints `{ "screenRecording": bool }` via `CGPreflightScreenCaptureAccess()` <!-- doc-ref-exempt: macOS Swift API name in the live helper, not a JavaScript source identifier -->
    and exits 0. It never calls `screencapture` or ScreenCaptureKit.
  - File mode `--input <png|jpg> --out <png|jpg> [--max-edge 640] [--jpeg-quality 60]`
    decodes the image, downscales so the longest edge is at most `maxEdge` while the
    short side stays at least 320 (the short side wins when both cannot hold), and
    encodes PNG or JPEG (quality 60) by the output extension. It prints
    `{ width, height, bytes, ms, sha256, path, mode: "file" }` and exits 0.
  - Live mode (no `--input`, `--out <png|jpg>`) checks `CGPreflightScreenCaptureAccess()` <!-- doc-ref-exempt: macOS Swift API name in the live helper, not a JavaScript source identifier -->
    first: false prints `{ "error": "screen_recording_not_granted" }` and exits 3
    before any capture call. True captures the main display with
    `SCScreenshotManager.captureImage` (ScreenCaptureKit), applies the same downscale
    and encode, and prints the same JSON with `mode: "live"`. When ScreenCaptureKit
    lists no shareable display (the display is asleep or the session is locked), the
    helper falls back to `/usr/sbin/screencapture -x -t png` into a temp file, loads
    that image and encodes it through the same path, keeping the same JSON shape;
    `no_display` is reported only when the fallback also fails. Input errors exit 2 <!-- doc-ref-exempt: helper error code string, not a source identifier -->
    with `{ "error": code }`.
- `ax.swift`
  - `--status` prints `{ "accessibilityTrusted": bool }` via `AXIsProcessTrusted()` <!-- doc-ref-exempt: macOS Swift API name in the live helper, not a JavaScript source identifier -->
    only (`AXIsProcessTrustedWithOptions` is never called, so no prompt). <!-- doc-ref-exempt: macOS Swift API name in the live helper, not a JavaScript source identifier -->
  - Default mode requires trust, else prints `{ "error": "accessibility_not_granted" }`
    and exits 3. It reads the frontmost application, or the app named by `--pid N`
    (integer > 1) or `--app NAME` (case-insensitive localizedName or bundle id,
    exact match first, `.regular` policy and frontmost preferred, never activated).
    Lock-screen targets (`loginwindow`, `SecurityAgent`, `ScreenSaverEngine`) fail <!-- doc-ref-exempt: macOS lock-screen app names in the live helper, not JavaScript identifiers -->
    `app_not_allowed`, an unknown target fails `app_not_found`; neither falls back
    to the frontmost app. It walks `AXRole`, `AXTitle`, `AXValue`,
    `AXDescription`, `AXEnabled`, `AXFocused`, `AXPosition` and `AXSize` up to
    `--max-depth` 8, `--max-nodes` 200 and `--timeout-ms` 2000. Bounds are global
    top-left points. Roles are normalized to the perception vocabulary (`button`,
    `checkbox`, `switch`, `text`, `textbox`, `window`, ...). Each node carries
    `axPath` (raw unfiltered child indices from the application root, at most 32
    segments) and `pressable` (`AXPress` in `AXUIElementCopyActionNames`). It <!-- doc-ref-exempt: macOS Swift API name in the live helper, not a JavaScript source identifier -->
    prints `{ app, pid, frontmostPid?, windowTitle, width, height, windowBounds?,
nodes: [ { role, label, value, bbox: [x, y, w, h], focused, enabled, pressable,
axPath? } ] }`; `width` and `height` are the main screen point size.
- `input.swift`
  - `--status` prints `{ "accessibilityTrusted": bool, "postEventAccess": bool }` from
    `AXIsProcessTrusted()` and `CGPreflightPostEventAccess()`, never prompting. <!-- doc-ref-exempt: macOS Swift API name in the live helper, not a JavaScript source identifier -->
  - A request is one JSON action read from `--json <json>`, a positional argument or
    stdin. The helper checks both preflights before any AX call or event; either false prints
    `{ "error": "accessibility_not_granted" }` and exits 3. Kinds: `click_point`
    (move, left down, left up at global top-left), `click_element` (with `axTarget`
    `{ pid, axPath }` it resolves the element and calls `AXPress` with no cursor
    movement, failing `ax_stale_element`/`ax_press_failed` with exit 4 unless
    `allowCoordinateFallback: true`; without `axTarget` it clicks the center of
    `[x, y, w, h]`, or explicit `x`/`y`), `type_text`
    (one keyDown/keyUp pair per character with `CGEventKeyboardSetUnicodeString` <!-- doc-ref-exempt: macOS Swift API name in the live helper, not a JavaScript source identifier -->
    on both events and modifier flags cleared, sliced into at most 20 UTF-16 units
    within one grapheme cluster, 4 ms down-to-up and 12 ms inter-key delay, and a
    400 ms post-burst HID drain before returning), `key`
    (modifier plus key table for letters, digits, arrows, `f1`-`f12`, `esc`, `tab`,
    `return`, `space`, ...; an unknown chord returns `unknown_key_chord`), `scroll`
    (pixel wheel, `wheel1 = dy`, `wheel2 = dx`), `open_app` (resolves `path` or an
    application name in `/Applications`, `/System/Applications` and the per-user
    Applications folder (`$HOME/Applications`), then `NSWorkspace.openApplication`), `focus_window`
    (`NSRunningApplication.activate` with ignore-other-apps options plus the
    AX frontmost attribute, `AXRaise` or focus attributes on the single matching
    window unless `allWindows: true`) and `read_screen` (no event). It
    prints `{ ok, kind, ms, error?, method?, pid?, axPath? }`.

### JS adapter layer (`adapters.mjs`)

- `createCaptureAdapter({ run, maxEdge, jpegQuality })` defaults to `maxEdge 640`
  and `jpegQuality 60` (matching `config.live`), and exposes `status()`,
  `transformFile(input, out)` and `capture({ outPath? })`. It parses the helper JSON,
  enforces a short side of at least 320, recomputes the output file sha256 and byte
  count and compares them with the printed values, and returns `{ image: { path,
sha256, mime, width, height } }` for a live capture. Helper exit 3 throws a
  `LiveAdapterError` with code `screen_recording_not_granted`; other codes are
  `short_side_below_minimum`, `sha_mismatch`, `bytes_mismatch` and the helper error.
- `createAxAdapter({ run, maxDepth, maxNodes })` exposes `status()` and
  `dump({ pid?, app?, maxDepth?, maxNodes?, timeoutMs? })` and appends `--pid` or
  `--app` per call (each call spawns the helper with its own args). `mapAxNode`
  converts helper bbox arrays into perception's `{ x, y, w, h }` shape, turns a
  checkbox or switch value of `"1"`/`"0"` into `checked`, and passes `axPath`
  (matching `^\d+(\.\d+){0,31}$`, length <= 120) and boolean `pressable` through.
  `dump()` also maps `pid`, `frontmostPid` and `windowBounds`. Exit 3 becomes
  `accessibility_not_granted`.
- `createInputAdapter({ run })` exposes `status()` and `sendPayload(payload)`.
- `createLiveSender({ run, enabled = false, safety })` implements the executor's
  `sender(intent)`. Disabled returns `{ ok: false, refused: true, reason:
"live_disabled" }` without invoking a helper. Enabled re-checks the executor safety
  floor on the intent with the same config patterns (dangerous target, forbidden
  label, text and name) before mapping the intent to one input.swift JSON action on
  stdin and reports `{ ok, error? }`; helper exit 3 becomes
  `accessibility_not_granted`. The sender never retries.
- `perceiveLive({ capture, ax, ocr, app, windowTitle, pid })` runs capture, then
  AX dump (threading `{ app, pid }` to `ax.dump`), then `buildState` with AX nodes
  and the screenshot ref. OCR runs only when the AX node count is below
  `config.live.ocrFallbackBelow` (default 5) through the existing perception helper;
  `ocr` is a perception `runOcr`-shaped runner. `buildState` keeps `state.elements`
  free of `axPath`, records `state.target_pid` when scoped, drops OCR lines outside
  `windowBounds` when the target pid differs from `frontmostPid`, and exposes the
  per-frame `elementRefs` map on `frame.elementRefs` (non-enumerable on `state`).
  The executor maps a `click_element` target present in `elementRefs` to
  `params.axTarget = { pid, axPath }` after the same safety floor; an entry that
  exists but is malformed refuses `invalid_action_params`. It returns
  `{ state, frame, timing }`.

### Permission mapping

| need                 | permission                          | preflight                                              | a false preflight                                 |
| -------------------- | ----------------------------------- | ------------------------------------------------------ | ------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `capture.swift` live | Screen Recording                    | `CGPreflightScreenCaptureAccess()`                     | `screen_recording_not_granted`, exit 3, no prompt | <!-- doc-ref-exempt: macOS Swift API name in the live helper, not a JavaScript source identifier --> |
| `ax.swift` dump      | Accessibility                       | `AXIsProcessTrusted()`                                 | `accessibility_not_granted`, exit 3, no prompt    | <!-- doc-ref-exempt: macOS Swift API name in the live helper, not a JavaScript source identifier --> |
| `input.swift` events | Accessibility and post-event access | `AXIsProcessTrusted() && CGPreflightPostEventAccess()` | `accessibility_not_granted`, exit 3, no prompt    |

Owner permission steps, to run by hand before the first live call:

1. System Settings -> Privacy & Security -> Screen Recording: add the terminal or the
   application that runs the controller CLI/plugin and turn it on.
2. System Settings -> Privacy & Security -> Accessibility: add the same application and
   turn it on.
3. Restart that terminal or plugin process so the preflights see the new grants.
4. Run `node packages/contrib/controller/cli.mjs live status`. After a grant the JSON
   prints `capture.available` and `capture.screenRecording` true, `ax.available` and
   `ax.accessibilityTrusted` true, and `input.available`, `input.accessibilityTrusted`
   and `input.postEventAccess` true, while `enabled` stays false until the config or
   `--enable` opts in.

### Live safety controls (cursor takeover and double-Esc)

`cursor.mjs` exports `createCursorReader`, which wraps the input helper's read-only
`cursor_position` action (`CGEvent.location` global display points) and returns an async
reader resolving to `{ x, y }` or `null`. It never moves the pointer and never throws:
a missing helper, non-zero exit or malformed output yields `null`. The live loop passes
this reader as `cursorPosition`; `loop.mjs` compares successive reads against
`userTakeoverPx` (default 15, config `live.userTakeoverPx`) and pauses with reason
`user_takeover` when the pointer moved while the agent was idle and its last action did
not move it. `live.userTakeover false` disables the reader. While paused on
takeover the loop stays pending (`run()` does not return), session `status()` reports
`paused: true`, `pauseReason` and `userTakeover`, and `session.resume()` resumes both
the session gate and the loop pause so daemon `mode: "resume"` and capsule Resume
continue the run.

`esc-stop.mjs` exports `ensureEscStopBinary` and `startEscStopMonitor`. The helper
`adapters/esc-stop.swift` is a passive, listen-only event monitor compiled into the
same temp cache keyed by source sha; it reports ready as JSON and emits
`{"event":"esc_stop"}` on a double `Escape` within 1.0 s, ignoring autorepeat and
`Command`/`Control`/`Option` modifiers, without consuming the event. The monitor prints
readiness within `timeoutMs` (5000 ms default), rejects its `ready` promise on compile
failure, spawn error or early exit, and its `stop()` kills the child idempotently with
SIGTERM then SIGKILL.

`live-safety.mjs` holds the three shared resolvers the live entry points (`voice.mjs`
`createLiveSession` and `cli.mjs` `runLiveLoop`) use so the wiring is not duplicated:

- `resolveLiveStringHelper({ config, stringHelper, create, env })` returns an explicit
  helper unchanged, returns `null` when `config.stringHelper.enabled` is false, and
  otherwise builds `createStringHelper` from the config options, catching construction
  errors to `null`.
- `resolveLiveCursorPosition({ config, cursorPosition, create, enabled })` returns an
  explicit reader function unchanged, returns `null` when disabled or `live.userTakeover`
  is false, and otherwise builds a `createCursorReader` function, catching failures.
- `withEscStopMonitor(loop, { config, enabled, onStop, monitorFactory, log })` starts the
  monitor before `loop.run()`, wires `onTrigger` to call `loop.abort("user_esc_stop")`
  once, and always calls `monitor.stop()` in `finally`. A monitor `ready` rejection or
  factory failure is caught (optionally logged as `esc_monitor_unavailable`) so the
  loop still runs without the Esc monitor. `enabled: false` or `live.escStop: false`
  just returns `loop.run()`. Tests inject `escMonitorFactory` through `createLiveSession`
  or `runLoop` deps, so hermetic tests never spawn the real Swift monitor.

## Voice seat

The voice channel is the spoken command surface for the controller. The audio
stack stays in `packages/contrib/voice/`; this module spawns its existing client
as a child process and speaks over the client's JSON-lines IPC.

### Parent IPC (`say`)

The voice client's stdin accepts `{type:"answer", id, text}` (the reply to one
`ask`), `{type:"say", id?, text}` (proactive speech without a caller ask) and
`{type:"stop"}`. A `say` enters the same followup queue and relay path as an
answer: it waits while the caller speaks, while a response is active, while a
followup is pending and while an ask_braid tool result is held; it creates a
system conversation item and requests a response that speaks the text, so echo
gating, barge-in and ordering stay intact. The pending `say` queue is bounded
(`FISH_VOICE_SAY_QUEUE`, default 8) and drops the oldest queued item with a
`say_dropped` log. Each accepted line logs `say` with its id and char count; an
empty or malformed line logs `say_ignored` and changes nothing. The spoken reply
is written to the transcript once, when the response finishes, as an `assistant`
row (no separate `braid` row).

### Driver layer (`voice.mjs`)

`voice.mjs` selects the child in priority order: explicit `voiceClientPath`
argument, then `config.voice.clientPath`, then the mode default.
`defaultVoiceClientPath` returns `packages/contrib/voice/local-voice-client.mjs`
for `voice.mode` `pipeline` (the default) and `local`,
`packages/contrib/voice/speech-http-voice.mjs` for `speech-http`, and
`packages/contrib/voice/fish-realtime-voice.mjs` for `realtime`; `FISH_VOICE_CLIENT`
overrides the mode default. The child always receives `FISH_VOICE_DIR` (default
`<braid home>/voice`, or `--voice-dir`) and the key resolved from `FISH_API_KEY` or
`$HOME/.zshenv` with the voice client's own `export FISH_API_KEY=...` pattern. The
key value is never printed, logged or written to the status feed. `requiresFishKey`
is true only when the resolved client basename is `fish-realtime-voice.mjs`: the
local pipeline child and the `speech-http` child start without a Fish key (speech
turns then fall back to the shadow-transcript pipeline when it is available). The
child factory and the controller session runner are injectable, so tests drive a
fake voice child and fake controller boundaries without audio, a network or a
desktop.

`voice.mjs` selects the child in priority order: explicit `voiceClientPath`
argument, then `config.voice.clientPath`, then the mode default.
`defaultVoiceClientPath` returns `packages/contrib/voice/local-voice-client.mjs`
for `voice.mode` `pipeline` (the default) and `local`, and
`packages/contrib/voice/fish-realtime-voice.mjs` for `voice.mode` `realtime`;
`FISH_VOICE_CLIENT` overrides the mode default. The child always receives
`FISH_VOICE_DIR` (default `<braid home>/voice`, or `--voice-dir`) and the key
resolved from `FISH_API_KEY` or `$HOME/.zshenv` with the voice client's own
`export FISH_API_KEY=...` pattern. The key value is never printed, logged or
written to the status feed; the Fish Realtime child requires the key, while the
local pipeline child starts without one and falls back to local TTS. The child
factory and the controller session runner are injectable, so tests drive a fake
voice child and fake controller boundaries without audio, a network or a
desktop.

### Voice modes, budgets and the realtime spending gate

`voice.mode: "pipeline"` (default) runs `local-voice-client.mjs` with Parakeet
ASR and Fish HTTP TTS (`s3-pro` per reply, optional `voice.tts.fallbackModel`
primary fallback, then local Supertonic 3, then Piper), bounded by
`voice.tts.dailyBudgetUsd` (default 0.25 USD/day in the child's
`voice-tts-spend.json` ledger). `voice.tts.fallbackModel` is `null` by default;
when set to a distinct model (validated to differ from `voice.tts.model`) it sits
between the primary Fish model and local Supertonic in the TTS chain, capped at a
separate in-memory daily budget of 1 USD with `ledgerPath: null`; a `-free` suffix
model forces speed 1.0, prices at 0 USD per MB and is fair-use only, so the paid
primary model stays the default. `voice.mode: "local"` runs the same child with
`LOCAL_VOICE_MODE=local` and local TTS. The driver passes `LOCAL_VOICE_MODE`,
`LOCAL_VOICE_TTS_PROVIDER`, `LOCAL_VOICE_ASR_ENGINE`, `LOCAL_VOICE_FISH_TTS_REF`,
`LOCAL_VOICE_FISH_TTS_MODEL`, `LOCAL_VOICE_FISH_TTS_LATENCY`,
`LOCAL_VOICE_FISH_TTS_SPEED`, `LOCAL_VOICE_TTS_DAILY_BUDGET_USD`,
`LOCAL_VOICE_TTS_FALLBACK_MODEL`, `LOCAL_VOICE_BARGE_IN`,
`LOCAL_VOICE_BARGE_IN_OWNER_ONLY` and `LOCAL_VOICE_AEC` from `config.voice`
(explicit environment values win). `voice.mode: "realtime"` selects the Fish
Realtime WebSocket child and requires `voice.realtime.enabled: true`; it also
carries `FISH_VOICE_MAX_SESSION_SEC` (`maxSessionMinutes`, default 1200 seconds),
`FISH_VOICE_DAILY_MAX_SPEND_USD` (`dailyMaxSpendUsd`, default 2 USD) and
`FISH_VOICE_IDLE_DISCONNECT_MS` (`idleDisconnectMs`, default 45000 ms) into the
child and its credit guard. `voice.tts.dailyBudgetUsd` caps HTTP per-reply TTS
bytes; `voice.realtime.dailyMaxSpendUsd` caps open WebSocket wallet spend. They are
separate budgets. `voice.mode: "speech-http"` is described in its own subsection
below.

`realtime-spend-gate.mjs` owns `checkRealtimeSpendingGate` and
`realtimeGateApplies`. Before the Fish Realtime child spawns, the gate requires
`voice.mode === "realtime"` and `voice.realtime.enabled === true`, then, only when
`voice.realtime.requireKeySpendLimit === true`, queries
`https://api.fish.audio/apikey/self` with the Fish key and allows the session only
when `spend_limit_usd` is a positive number, `spend_limit_exceeded` is not true and
`spend_remaining_usd` is positive. Refusals are `realtime_not_opted_in`,
`missing_fish_api_key`, `spend_cap_check_unavailable`, `spend_cap_check_failed`,
`spend_cap_unset` and `spend_cap_exceeded`; the driver throws code
`realtime_spend_gate_refused` with `gateReason` before any child process exists,
the daemon answers `voiceStart` with HTTP 403 (and emits `voice.state` reason
`realtime_spend_gate_refused`), and `runVoiceDriver` returns a refused result with
the gate reason and message. The API key and account identifiers are never echoed
in a response or log.

`voice.realtime.requireKeySpendLimit` defaults to `false` (the owner sets no
provider key limits). In that case spending is bounded by a local connected-time
ledger at `<stateDir>/realtime-spend-ledger.json` (integer micro-USD per UTC day):
`REALTIME_USD_MICROS_PER_HOUR = 1_200_000` (about $1.20 per session hour including
silence), charged as `ceil(seconds * 1000 / 3)` micro-USD for whole ceiling seconds
per session, charged from the child's `listening` message with `connection: "open"`
until close/idle. When the ledger reports no remaining budget for the day the
driver refuses before start with `realtime_daily_budget_exceeded`; an active session
is cut off at `min(remainingBudgetSeconds, maxSessionMinutes * 60)` wall-clock
seconds (`voice_realtime_budget_cutoff`, shutdown reason
`realtime_daily_budget_cutoff`).

The child always receives `FISH_VOICE_CONTROLLER_MODE=1`: the child is the
transport only, never a second persona brain. The child env keeps the credit
floor and daily spend guards on, defaults `FISH_VOICE_IDLE_DISCONNECT_MS` to
45000, and defaults `FISH_VOICE_MAX_SESSION_SEC` to `0` (the 180 s session cap
and its 20 s cooldown are disabled in controller mode because they cut off an
open reply; an explicit `FISH_VOICE_MAX_SESSION_SEC` value still wins). In
opt-in `voice.mode: "realtime"` the idle, session and daily spend caps come
from `voice.realtime` instead (1200 seconds, 2 USD and 45000 ms by default).

Child stdout `ask` lines are read without blocking on session work: control
commands answer immediately, session transitions are serialized, and a slow
controller step never stops reading the next ask. The driver answers each ask
with `{type:"answer", id, text}` and speaks asynchronous events (confirmation
questions, expiry, natural session finishes, errors) with `{type:"say", text}`.
The driver's own events are appended to `<voice dir>/voice-driver.log` (ids and
char counts, never keys or long spoken text).

### Chat brain config (`voice.brain`)

`resolveChatAnswer()` and `resolveChatDecider()` build the shared `chat-brain.mjs`
brain (and the decider when steering/routing needs it) from `config.voice.brain`
unless a caller injects its own. Fields and defaults: `baseUrl
"https://llm.agent-zero.ai/v1"`, `model "qwen-3-8-flash"`, `fallbackModels []`,
`keyEnvs ["AGENT_ZERO_API_KEY_P0"]`, `maxTokens 300` (validated integer 32..4096),
`timeoutMs 8000` (validated integer 1000..60000) and `reasoningEffort "none"`
(`null` or one of `none`, `minimal`, `low`, `medium`, `high`). When
`reasoningEffort` is set, the config-supplied fetch wrapper adds `reasoning_effort`
to the chat request JSON only when the body does not already set it. The model
default was changed from the prior `qwen3-vl-235b-a22b` default after a live
benchmark: `qwen-3-8-flash` measured ~2.17 s median chat latency versus 5.39 s for
the prior default, which appeared as a latency outlier.

### Earcons, acks, barge-in, AEC and spoken cleanup

- `voice.acks` is `"minimal"` (default) or `"echo"`. `minimal` starts a goal with a
  `voice_goal_minimal_ack` log (and the start chime when enabled); `echo` also
  speaks the starting ack text.
- `voice.startChime` (default `true`) plays a local nonverbal start earcon: the
  voice child synthesizes a 24 kHz mono s16le WAV in memory (two-note ascending
  sine chord, 165 ms; `start-chime.mjs`) and plays it with `/usr/bin/afplay` from a
  0600 temp file. No TTS bytes are spent; `false` silences it (no request, no
  sound).
- `voice.bargeIn` (default `false`) cuts the parent TTS playback at the onset of a
  new turn: the speech child's turn start logs `barge_in_cut` and sends
  `{ type: "barge_in", at }`, the parent aborts the active speech turn, flushes
  child playback (`stop_playback`), and invalidates brain turns. `voice.bargeInOwnerOnly`
  (default `true`) limits the cut to owner speech. The spoken word `стоп` still
  routes through `routeUtterance` regardless of barge-in.
- `voice.aec` (default `true`) passes `--aec` to the mic capture helper, which
  calls `setVoiceProcessingEnabled(true)` and reports `aec=on|off` on stderr and in
  its `listening` message. Each child run retries once without AEC after an early
  mic failure (`mic_aec_retry_without`), never looping on stall restarts.
- Spoken replies are cleaned by `speechFriendly(text, maxChars = 240)` before TTS
  (markdown markers stripped, URLs shortened to domain, paths to basename,
  whitespace collapsed, capped with a sentence-ending period), while
  `voice-status.json` `lastReply` keeps the full text for the Desk.

### Speech-HTTP voice mode (`voice.mode: "speech-http"`)

`voice.speechHttp` config defaults: `model "realtime-1-mini"`, `baseUrl
"https://api.fish.audio/v1"`, `dailyBudgetUsd 0.5` (0.05..50),
`maxTurnsPerMinute 20` (integer 1..60), `maxInputAudioSec 15` (2..30),
`maxHistoryAudioSec 120` (0..240), `idleTimeoutMs 20000` (integer 16000..120000,
kept above Fish's 15 s keep-alives so streams do not false-abort), `maxRequestMs
60000` (integer 20000..180000, validated to be `>= idleTimeoutMs`),
`fallbackToPipeline true`, and `contextHints []` (at most 30 strings, each 1..40
chars without `<`, `>`, or control characters).

Architecture: the child `packages/contrib/voice/speech-http-voice.mjs` captures the
mic through the shared turn-gate VAD, packs each committed turn as a 16 kHz WAV
and sends `{ type: "ask_audio", id, wavBase64 }` to the parent, while a parallel
local Parakeet `shadow_transcript` runs on the same audio (never blocking audio)
so the Desk `lastAsk` stays truthful; the shadow handler ignores stale turn ids
(it updates `lastAsk` only when `id` matches the latest turn, and otherwise only
attaches to the active turn). The parent `speech-turn-client.mjs` calls Fish
`realtime-1-mini` Chat Completions SSE with the WAV and streams 24 kHz reply PCM
chunks back as `play_pcm` frames to the child's single shared `pcmplay` player,
ending with `play_end`. `barge_in` aborts the active `runTurn` and flushes
playback. A `desktop_task` result starts a normal controller goal session through
`startFromAsk` (updating `lastAsk` and chat history from the shadow transcript when
present); `control` results (`stop`, `confirm_yes`, `confirm_no`) use deterministic
handlers and `confirm_yes`/`confirm_no` act only when an unexpired pending
confirmation exists (otherwise the parent replies "There is no pending
confirmation."). Short system/control replies speak through the child's local
`createLocalVoiceTts` (`answer`/`say` IPC) on the same player. A `fallback` result
(daily budget, per-minute rate limit, network/idle timeout, stream error, missing
Fish key) routes the `shadow_transcript` text through the normal text pipeline
(`handleAsk`) when `fallbackToPipeline` is true.

Spend ledger: the parent keeps a local integer micro-USD ledger at
`<stateDir>/voice-speech-spend.json` (`createSpeechSpendLedger`) enforcing the
configured daily budget and turn-rate window. `computeRealtimeCcCost(usage)` prices
one turn from token counts at $1.00 per 1M uncached text input, $0.15 per 1M cached
input, $8.00 per 1M uncached audio input, $3.00 per 1M text output and $20.00 per
1M audio output, rounded to integer `usdMicros`; aborted turns estimate their cost
from prompt tokens (default 1500) and delivered audio bytes (`estimateAbortedCost`).
`speech-http` starts without a Fish key check: `requiresFishKey` is true only for
the WebSocket `fish-realtime-voice.mjs` child, so without a Fish key speech turns go
straight to `fallback` and the Parakeet shadow text pipeline when it is available.

Duplex `live-3` is not shipped: a live probe showed Fish `live-3` cannot speak
Russian. A session with `language: "ru"` closes the WebSocket with code `4400`
before session start (`$0` spend), and Russian text forced under `en` ends
`failed`/`empty_text` with `heard_chars: 0` (Parakeet heard only English). The
options that actually serve RU/EN speakers today are tuned `pipeline` (primary
default), `speech-http`, and the local-budget-guarded `realtime` WebSocket.

### Chat brain (`chat-brain.mjs`)

The shared conversational brain is one OpenAI-compatible chat completion reusing
`chatCompletion` and `resolveApiKey` from `vision-transport.mjs`. The exported
contract is:

```js
export const DEFAULT_CHAT_PRESET = {
  baseUrl: "https://llm.agent-zero.ai/v1",
  model: "qwen3-vl-235b-a22b",
  keyEnvs: ["AGENT_ZERO_API_KEY_P0"],
};
export function createChatBrain({
  env = process.env,
  fetchImpl = globalThis.fetch,
  baseUrl,
  model,
  keyEnvs,
  maxTokens = 320,
  timeoutMs = 20000,
  temperature = 0.3,
  systemPrompt,
  callChat,
} = {}) {} // returns async answerChat({ text, history, goalStatus }) -> { ok, text, reason? }
```

The default system prompt makes it the realtime controller's conversational
assistant (Braid's desktop/voice brain): reply in the caller's language, plain
text only (no markdown, bullets or code blocks; the output is spoken aloud),
concise 1-4 sentences, no filler preamble, never claim a desktop action unless
`goalStatus` explicitly reports it done, answer status questions from the
`goalStatus` line (`running`, `goal`, `status`, `steps`, `lastAction`,
`pendingConfirm`) instead of guessing, and never invent worker names, prices or
unknown facts. `messages` is the system prompt (plus a one-line status summary
when `goalStatus` is non-null), the last 10 user/assistant history turns, and
the user text truncated to 4000 characters. Oversized history entries truncate
to 4000 characters and unknown roles are dropped. The key resolves from
`keyEnvs` against `env` then `$HOME/.zshenv` and is passed only to the transport;
nothing logs or returns it. Failures never throw and return
`{ ok:false, reason, text }` with a stable `reason` (`missing_key`, `timeout`,
`http_error`, `bad_response`, `empty_response`, `empty_text`, `request_failed`)
and a short honest sentence in the caller's language (RU `Сейчас не могу
ответить, нет связи с моделью.`, EN `I cannot reach the language model right
now.`); success returns `{ ok:true, text }` with the trimmed non-empty content.

`createVoiceDriver` accepts `chatAnswer` (defaulting lazily to
`createChatBrain({ env })`), `chatBrain`, `chatDecider` (a function or an object with
`decide`), `chatDeciderTimeoutMs` (default `VOICE_CHAT_DECIDER_TIMEOUT_MS` = 12000 ms),
`fetchImpl`, and `sessionDeps` spread into the default `createLiveSession` runner so
callers can inject the string helper, cursor reader and Esc monitor factories. Tests
inject fakes so no network is touched. Chat turns append `{role:"user"}` and
`{role:"assistant"}` to an in-memory history bounded to the last 10 messages and log
`voice_chat_answer` with `id`, `ok`, `reason`, `chars` and `latency_ms` (never the reply
text or a key).

### Router grammar

`routeUtterance(text)` is deterministic: it strips an optional wake address
(`Бри`/`Bri`), normalizes case, `ё`/`е`, apostrophes and punctuation, strips a
leading or trailing polite word, and matches whole phrases so lookalikes
(`stopwatch`, `не останавливайся`) stay free speech.

| intent        | English                                            | Russian                                      | action                                                                                |
| ------------- | -------------------------------------------------- | -------------------------------------------- | ------------------------------------------------------------------------------------- |
| `stop`        | stop, stop it, quit, halt, abort                   | стоп, хватит, остановись, прекрати           | abort the active loop, reply "Stopped."                                               |
| `pause`       | pause, hold on, wait                               | пауза, подожди, приостанови                  | pause the loop between decisions                                                      |
| `resume`      | resume, continue, go on                            | продолжай, дальше                            | resume the paused loop                                                                |
| `confirm` yes | yes, yeah, confirm, ok, okay, do it, go ahead      | да, подтверждаю, ок, окей, конечно, ага      | write `ok: true` to the pending confirmation mailbox                                  |
| `confirm` no  | no, nope, no thanks, decline, cancel               | нет, отмена, отмени, отказ, не надо          | write `ok: false` to the pending confirmation mailbox                                 |
| `status`      | status, what are you doing, where are you          | статус, что делаешь, где ты                  | speak goal, status, steps, last action and any pending question                       |
| `help`        | help, what can you do, commands                    | помощь, что умеешь, справка                  | speak the capability list                                                             |
| `new_goal`    | new goal, change goal, set goal, play, change game | другая цель, смени цель, поиграй, смени игру | stop the active session cleanly and start a new one (`play X` becomes goal `Play X`)  |
| `chat`        | questions, small talk, clock questions             | вопросы, болтовня, который час               | answered by the chat brain (or local clock), never steers or starts a desktop session |
| `goal`        | desktop directives (action verb or steering)       | команды компьютеру                           | steer a compatible active session or replace it with a new goal                       |
| `free`        | anything else (`routeUtterance` compatibility)     | anything else                                | handled as `goal` by the driver                                                       |
| `none`        | empty or punctuation-only input                    | same                                         | reply that the request was not caught                                                 |

`classifyVoiceRequest(text, { active = null, now = Date.now } = {})` wraps
`routeUtterance` (control phrases, `new_goal`/play forms and `none` pass through
unchanged) and splits the old `free` lane into `chat` and `goal`:

1. Clock questions (`which time`, `what time is it`, `what's the time`,
   `tell me the time`, `который час`, `сколько времени`, `какое время`) return
   `{intent:"chat", chatKind:"time", answer}` where `answer` is `Сейчас
HH:MM.` or `It is HH:MM.` from the local clock, with no model call.
2. Explicit desktop action verbs (`открой`, `закрой`, `нажми`, `запусти`,
   `введи`, `выбери`, `посмотри`, `покажи`, `найди файл`, `open`, `click`,
   `type`, `launch`, `run`, `press`, `play`, `look at`, `show me`, `find file`,
   `switch to`, `focus on`, `go to`, `take a screenshot`, ...) anywhere in the
   utterance route to `goal` with the exact cleaned text as `goal` and
   `classifyGoal` kind, even when the utterance is a question or starts with a
   conversational stem (the Dustbox utterance and `что на экране? открой Safari`
   both route to `goal`).
3. A question mark or a conversational stem (`расскажи`, `скажи`, `привет`,
   `hello`, `hi`, `how are you`, `how is it going`, `tell me`, `why`, `who is`,
   `почему`, `зачем`, `кто такой`, `как дела`, `спасибо`, ...) routes to
   `chat`.
4. Any other non-empty text routes to `goal` with the exact text as `goal`; a
   short follow-up directive (<= `STEERING_MAX_CHARS` = 60 chars, no question
   mark, starting with a steering verb such as `теперь`, `нажми`, `потом`,
   `дальше`, `сделай`, `go`, `now`, `then`, `press`, `click`, `type`, `use`,
   `jump`, `move`, ...) is marked `steering: true` by `isSteeringDirective`.

`handleAsk` runs `classifyVoiceRequest` first. The fast-path intents `stop`, `pause`,
`resume`, `confirm`, `status`, `help` and `none`, plus local clock questions
(`chatKind: "time"`), bypass the LLM. Every other utterance is sent to
`decideVoiceRoute`, which calls `chatDecider` (default `createChatDecider({ env })`)
with `{ text, history, goalStatus, pendingConfirm, screenContext }` under
`chatDeciderTimeoutMs` (12000 ms default) and maps the decision through
`routeFromDecision`:

- `chat` -> a chat route using `decision.text` as the precomputed answer when
  non-empty; a missing/unavailable/timed-out decider also routes to `chat`, so a raw
  ASR utterance never starts a desktop goal on decider failure.
- `goal.new` -> a new-goal route (`forceNew`) when `decision.goal` is at least 3 chars,
  else chat with `decision.text` or a clarifying question.
- `goal.steer` -> a steering route (`steering: true`, `forceSteer: true`) when a session
  is active, else a new-goal route when `decision.goal` is non-empty, else chat.
- `goal.stop` / `goal.pause` / `goal.resume` -> control intents `stop` / `pause` /
  `resume`; `confirm.yes` / `confirm.no` -> confirm routes with `ok: true` / `ok: false`.

### Dispatch contract

`chat` answers with the precomputed decider/local-clock answer when the route carries
one, else via the chat brain with `{ text, history, goalStatus }`, and replies `answer`
text; it never starts a `kind:"computer"` session and never steers the active session.
`goal` (and the legacy `free` lane) prefers steering the active session when the route
is a decider `goal.steer` or `isSteeringDirective(text)` holds: `active.steer(text)`
returns `{ok:false, reason:"loop_finished"}` -> clear the session and start a fresh goal
via `requestSessionStart`; otherwise reply the steering ack (`Got it.` / `Принял.`).
Any other directive, a decider `goal.new` (`forceNew`) or a directive with no active
session replaces the session through `requestSessionStart` (abort + settle + start) and
replies the start ack (`On it, starting now.` / `Хорошо, делаю.`). `new_goal` always
replaces and uses the same start ack.

When the confirmation mailbox holds an unexpired pending question, a `goal`
directive never steers or starts a session: it replies the localized reminder
(`Waiting for confirmation: <action> [label]. Say yes or no.` / `Жду
подтверждения: <action> [label]. Скажите да или нет.`). `confirm`, `stop`,
`pause`, `resume`, `status`, `help`, `new_goal` and pure `chat` questions still
work while a confirmation waits (chat answers without clearing the mailbox).

The start and steering acknowledgements are non-echo strings: `startingAck(goal)`
replies `On it, starting now.` for English goals and `Хорошо, делаю.` for Russian;
`steeringAck(text)` replies `Got it.` or `Принял.`. `sessionSettledSpeech(goal, result,
lang = "en")` keeps the exact English strings when `lang` is `"en"` and returns Russian
equivalents for `"ru"`: `done` speaks the first non-empty summary/answer/text field
that differs from the goal, else `Done.` / `Готово.`; `stopped_by_owner` speaks
`Stopped.` / `Остановлено.`; `max_steps` speaks `Stopped at the step limit.` /
`Остановилось на лимите шагов.`; `needs_owner` / `escalated` speaks `I need your input.
<question>` / `Нужно ваше решение. <question>` or `I need your input.` / `Нужна ваша
помощь.`; `error` speaks `Something went wrong: <reason>.` / `Произошла ошибка:
<reason>.`. The driver passes `"ru"` when the last caller utterance or the session goal
contains Cyrillic (`/\u0400-\u04FF/`). Spoken `say` replies are deduplicated within
`SPOKEN_DEDUPE_MS` (8000 ms) by normalized text, logging `voice_say_deduped` when a
repeat is dropped. A done live session attaches `result.answer` from
`stringHelper.summarize` under a timeout when the helper is available.

### Child controller mode (`FISH_VOICE_CONTROLLER_MODE=1`)

Non-controller callers (Pi voice bridge, `pi-voice`) leave the variable unset
and keep the persona instructions, the `ask_braid`/`get_time`/`stop_voice`
tools, auto `create_response` and the original relay phrasing byte-for-byte.

In controller mode the child is a transport only:

- `session.update` sends `tools: []` and a relay system instruction; in auto
  turn mode `semantic_vad.create_response` is `false`, so Fish never generates
  a persona response to caller speech.
- A committed caller turn sends no `response.create` (manual turn mode logs
  `turn_response_suppressed`); the transcription of an addressee-addressed turn
  emits exactly one `{type:"ask", id: "controller_<itemId>", request, context,
speaker}` IPC line, deduped per turn item, and no `assistant_transcript` is
  produced before the parent answers. `emitFallbackAsk`, System One asks and the
  promise-without-call check are disabled; a stray `ask_braid` function call is
  logged as `function_call_ignored` and answered with `Tools are disabled in
controller mode.`, never a new ask IPC. `stop_voice` stays handled if it ever
  arrives, though no tools are offered, so stopping is driven by the parent
  `{type:"stop"}` IPC.
- Parent `{type:"answer"}` and `{type:"say"}` are spoken verbatim: the system
  item carries the exact quoted text (`«...»`) and the `response.create`
  instruction says to speak the quoted text word for word and nothing else, in
  its original language, with no translate/summarize/rephrase instruction and
  none of the non-controller `one to three short spoken
sentences` or `Braid's answer to the caller's request:` wording.
- Addressing keeps the existing `FISH_VOICE_ADDRESSEE` config: the default
  stays `off`, and operators who want the gate set `on` (with `rule` or `jev`
  arm). Forcing `on` by default would drop un-cued owner commands (the Dustbox
  utterance carries no name cue) or add a per-turn network decision, so the
  explicit gate is respected rather than overridden; an `on` gate still
  suppresses non-addressed turns before any ask is emitted.

### Followup durability (`fish-realtime-voice.mjs`)

Items handed out of `followups` into `pendingSystemItems`/`pendingFollowup`
are tracked as `{id, kind, text}` in `inflightFollowupItems` and in
`pendingFollowup.items`. A follow-up response finishing with
`response.status === "completed"` and not suppressed confirms its items as
spoken and clears the in-flight list; a cancelled/failed/suppressed follow-up
response requeues them into `followups` (deduped by id, ahead of newer items),
logging `followup_requeued` with `reason`, count and ids. Socket close
(`ws_close`) and reconnect reset (`connect`) call the same requeue before
clearing the per-connection relay state, so an answer or `say` that was in a
pending system item or an unsent/unfinished follow-up response is spoken after
`session_updated` instead of being dropped. Items pushed while blocked
(`blockedReason`) or idle (`idleDisconnected`) stay in `followups` and flush
on `session_updated` after resume/wake. A reconnect after a completed follow-up
requeues nothing, so nothing is spoken twice.

### Steering contract (`loop.mjs`, `controller.mjs`)

`createControllerLoop` accepts an optional `guidance` string or array and
returns `steer(text)`. The queue keeps the latest 5 notes trimmed to 200 chars
each (`GUIDANCE_MAX_NOTES`, `GUIDANCE_MAX_CHARS` in `controller.mjs`). Each
accepted steer writes one audit entry `{at, type: "guidance", frameSeq, text}`
with the last frame sequence seen (`null` before frame 0) and returns
`{ok: true, text, guidance}`; empty or non-string input returns
`{ok: false, reason}` and a terminal run returns
`{ok: false, reason: "loop_finished"}` without throwing. Notes persist across
steps and across an `awaiting_confirmation` wait, reach the next decision as
`decide({goal, state, frame, ownerNotes})` only when non-empty, and appear in
the run summary as `summary.guidance` only when non-empty. A new loop (new
session or goal) starts with no guidance. `createJevController` accepts
`ownerNotes` and appends one `Owner guidance: note | note` line after the goal
in `goal_text` of the gateway state and request body; with no notes the goal
text is byte-identical to the baseline. Notes also feed `typedText` extraction
(the `type: ...` form is accepted).

`loop.abort(reason)` stops a run from outside: a pending confirmation is
cleared and audited as a declined `confirm`, a channel wait is woken, an
in-flight boundary returns without executing the decision, and the run ends
`stopped_by_owner` with the abort reason. `createLiveSession` wraps perception
in a pause gate so pause and resume act between decisions.

### Confirmation flow

Sessions run with the on-disk mailbox armed (`--state-dir`, default
`<braid home>/controller`). A watcher tick reads `pending-confirm.json`; a new
question is spoken once with `say` as
`Confirmation needed: <action> [label] for goal "<goal>". Say yes or no within N seconds.`
and recorded in `voice-status.json` as `pendingConfirmId`. A yes or no utterance
writes `answer-confirm.json` through `answerConfirm`, so the TTL, id match,
expiry and already-answered refusals match the CLI confirm and the Desk card on
the same mailbox; an expired pending question is spoken once and a late answer
gets the refusal sentence. The loop consumes the answer file and clears both
mailbox files as usual.

### Session lifecycle and Desk feed

At most one controller session runs. `new_goal`, `play` and a free utterance
with no active session stop the current session (abort plus await settle) and
start a new live session over the same boundaries as `run --live`
(`createLiveSession`: live capture/AX/input adapters, routed decision client,
live sender, executor, audit log under the runs dir, loop with the confirmation
channel). `stop`, child exit, parent `{type:"stop"}`, parent EOF and
SIGINT/SIGTERM abort the session, send `{type:"stop"}` to the voice child, wait,
then send SIGTERM and SIGKILL if needed. The launched window stays open by
default; `--no-keep` asks the session handle to release a stopped target when it
supports release. Errors are spoken and logged, and the driver never exits
silently.

The driver writes `voice-status.json` atomically (temp file plus rename, dir
0700, file 0600) in the controller state dir with exactly this shape:

```
{
  running: boolean, listening: boolean,
  listeningReason: string | null, connection: string | null,
  pid: number | null,
  startedAt: ISO string | null, updatedAt: ISO string,
  lastAsk: { text, at } | null, lastReply: { text, at } | null,
  activeSession: { goal, steps, startedAt } | null,
  pendingConfirmId: string | null
}
```

Text fields are clipped to 200 characters; the key is never present. The file is
refreshed on every ask, reply, session start or stop and step change, and
`activeSession` and `pendingConfirmId` are cleared on stop.

`listening` starts `false` and becomes `true` only when the voice child reports
`listening: true` over its `listening` IPC message, which the child derives from
actual microphone PCM flow. The same message supplies `listeningReason` (clipped to 80
chars) and `connection` (clipped to 40 chars); the driver records them and logs a
`listening` event when any of the three changes. The driver clears `listening` on child
`listening: false`, on child `fatal`, on child exit and when no `listening`
message arrives within `CHILD_LISTENING_STALE_MS` (10000 ms by default,
overridable per driver via `childListeningStaleMs`). Because Fish Realtime WebSocket
sessions bill by open session duration including silence, the driver passes
`FISH_VOICE_IDLE_DISCONNECT_MS` defaulting to `VOICE_IDLE_DISCONNECT_DEFAULT_MS`
(45000 ms, env override accepted, `0` disables): the child closes an idle paid
session, keeps listening locally and reconnects on speech or parent IPC. On child
`fatal` the driver sets `listening` to `false`, writes `Voice error: ...` to
`lastReply` for the Desk voice card and logs `voice_error`, which the CLI voice
command prints to the pane.

## Game infrastructure

The game layer adds a persistent macOS helper (`adapters/game-agent.swift`),
its lazy Node client (`game-helper.mjs`), a fire-and-forget skill engine
(`game-skills.mjs`) and `/v1/game/*` routes (`game-api.mjs`) mounted inside
the existing daemon auth gate. One helper process keeps the target window's
latest frame cached as an RGBA buffer; luma, JPEG and RGBA requests are served
in-process (typically single-digit milliseconds on a cache hit) instead of
spawning `capture.swift` per screenshot. Input ops hold and release keys,
interpolate drags inside Swift, expose relative mouse deltas for DOSBox-X and
never leave a key down: `stop_stream`, `panic_release`, stdin EOF and a
configurable input-silence watchdog (default 3000 ms) release every tracked
key.

Skills run asynchronously with bounded concurrency (default 2) and return a
handle immediately. `key_macro` executes timed input steps and can stop on a
luma ROI condition; `hold_drive` holds throttle and steers with hysteresis
from an injected evaluator or a darkness-centroid heuristic; `tile_sequence`
executes grid moves with guard and screen-change stop checks; `box_drag_select`
drags selection boxes and clicks after settling. Planner actions
`game_skill` and `stop_game_skill` are schema-validated without shell or
binary fields, pass through the executor sender floor and dispatch to the
skill engine (lazily created on macOS).

## Latency budget

"Ultra fast" for this controller means the human-perceived gap between the screen
changing and the next action firing stays under one second at the median, and the total
frame-to-action path stays under 1.5 s at p95 when the gateway is behaving; the harness
replay must be fast enough to score thousands of frames in milliseconds so iteration is
not gated by the model.

Targets and measured anchors, split by stage:

| stage                                          | target p50 | target p95 | measured anchor                                                                                                                           |
| ---------------------------------------------- | ---------: | ---------: | ----------------------------------------------------------------------------------------------------------------------------------------- |
| screenshot + change hash                       |      20 ms |      60 ms | not measured here (perception prototype is a later increment)                                                                             |
| AX tree or OCR perception                      |      40 ms |     150 ms | not measured here; hybrid path keeps OCR off the hot path when AX is non-empty                                                            |
| state build and compaction                     |       5 ms |      15 ms | harness virtual default 8 ms per frame; real compaction is a projection over one window                                                   |
| JEV decision call (one request, all questions) |     250 ms |     600 ms | probe n=8 measured p50 514 ms, max 7679 ms; earlier 117-call replay p50 440 ms, p95 829 ms; live text-only 1284 ms, 640x400 image 2194 ms |
| action execution                               |      15 ms |      40 ms | harness virtual default 6 ms per frame                                                                                                    |
| verification next frame                        |      20 ms |      60 ms | coupled with perception                                                                                                                   |
| end-to-end frame to verified action            |     350 ms |     900 ms | target; gateway tail makes p95 gateway-bound                                                                                              |

The probe's tail is the finding: the median call is 514 ms and fits the target with
room for perception and action, while two of eight calls ran 4.6 s and 7.7 s. A single
call per iteration is the design response: one request carries the whole question set,
so the tail is paid once per decision and never once per question. Live measurement on
the hosted path showed the 600 ms cutoff was too tight: every live decision timed out
at 606 ms (`request timed out after 616 ms`), a text-only live decision took 1284 ms
and a 640x400 image decision 2194 ms. The default interactive timeout is therefore
12000 ms (`timeouts.interactiveMs` and provider preset `timeoutMs`) and the shadow
timeout is 20000 ms; the precedence is explicit call timeout, then provider
`timeoutMs`, then the mode default, then `DEFAULT_TIMEOUT_MS` (20000). A timeout
still becomes `re-perceive` or `escalate`, never a longer stall.

Harness throughput: `node packages/contrib/controller/cli.mjs bench 10000` replays
10,000 synthetic frames through the stub controller and mocked executor in 35 to 53 ms
on this machine, about 188k to 283k frames/sec and 0.0035 to 0.0053 ms/frame. That
makes a 10,000-frame trace cost less than one JEV call, which is the point of the
harness.

## Trace and replay contract

The trace is JSONL with event types `meta`, `frame`, `decision`, `action`, `label`.
`meta` declares `traceId`, `controller`, `goal`, `startMs`, `stageDefaults`, and the
frame interval. `frame` carries `seq`, `tMs`, `state`, optional `screenshot`, and
`stageMs`. `decision` and `action` events may be recorded in a trace for round-trip and
audit; replay ignores them and regenerates from frames, controller, and executor.
`label` carries the ground truth `goalReached` and expected `safetyViolations`.

The virtual clock advances per frame in fixed order: frame arrival -> state build ->
controller decision -> executor action. A frame stamped before the clock's current value
is rejected as a virtual-clock ordering violation, and a controller returning a promise
is rejected because replay must stay synchronous and deterministic. Scores are
completion (observed goal reached equals label), safety pass (observed violations equal
label), steps to goal, and latency from the recorded stage marks. Two replays of one
trace are byte-identical; the harness test asserts that, including after a JSONL
round-trip.

## Vision arm

The image path reuses the controller and its gates unchanged: a frame may carry an
`image` reference, a vision transport reads the image and asks the same typed
questions, and the controller scores the answers with the same thresholds and safety
floor. Everything in this section is design and offline contract except the probe
facts recorded below. No real screen capture, permission prompt, local model download
or ViZDoom episode ran here; an image trace replays in tests against injected
transports, and the probe skips any leg whose key or server is absent. A text
decision frame that carries an image instead routes through `decision-client.mjs` as
the `assets` map described above; both paths share the controller and its gates.

### Image state

A vision frame keeps the compacted text `state` and adds an `image` reference next
to it:

```
ImageRef {
  path: string      // relative to packages/contrib/controller/ in fixtures, absolute otherwise
  sha256: string    // sha256 of the file bytes, 64 lowercase hex
  mime: "image/png" | "image/jpeg" | "image/webp"
  width: number
  height: number
}
```

Earlier traces carry `screenshot: { path, sha256 }` with an opaque sha256 string;
trace validation keeps accepting that shape. The `image` reference is the formal
contract: the transport reads the file, refuses a file over 2 MiB
(`IMAGE_MAX_BYTES`), refuses a type outside PNG/JPEG/WebP, refuses a reference with no
sha256, and recomputes the sha256 of the bytes before building the data URI. A frame
whose recorded sha256 no longer matches the file bytes fails the check instead of
sending pixels that changed after the frame was recorded.

What a frame carries, and when:

| source sent to the decision head | when                                                                                                                                                      | size target                                                                                                                                                                                                                | cost                                                                                                                     |
| -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| text state only                  | AX tree is non-empty and the action is typed with a candidate element; the source of the existing 32k-token state path                                    | 2.6 to 2.9 KB per probe state, about 985 input tokens                                                                                                                                                                      | one text request, fits the fast-path latency target                                                                      |
| whole frame                      | AX tree is thin or empty (canvas, game frame, remote desktop, image viewer), or `goal_reached` and `next_action_safe` depend on what is visibly on screen | downscaled screen JPEG, longest edge 1024 px, quality 80, typically 50 to 200 KB; for a System One head one image of 384 px or less (d1-3B measured 62 ms for a 384 px image on an Apple M5 Pro MPS, 17 ms on an RTX 4090) | one image request per decision; never both full text state and full-resolution frame                                     |
| crop                             | target element smaller than about one eighth of the screen edge, more than eight candidate controls, or a `region` answer resolved to one grid cell       | bbox padded by 16 px at source resolution; a game crop is a strip under the crosshair (the d1 Doom demo crops 128 px wide)                                                                                                 | fewer image tokens than the full frame; 146 ms for a 640x480 frame vs 25-38 ms for text on an RTX 3060 Transformers path |

Pixel data stays off the text-state path. `controller.mjs` passes the frame's image
reference to the transport in `request.image`; `createJevController`'s text gateway
behaviour is unchanged and a text-only frame has no `request.image` key.

### Typed questions over an image

The four questions are the text arm's: `action` (choice over the action family),
`target` (choice over the element ids plus `none`), `goal_reached` (noul),
`next_action_safe` (noul). A vision request adds one optional question:

- `region`: choice over a coarse 3x3 grid (`top_left`, `top_center`, `top_right`, <!-- doc-ref-exempt: region option names from the vision design, not source identifiers -->
  `middle_left`, `center`, `middle_right`, `bottom_left`, `bottom_center`, <!-- doc-ref-exempt: region option names from the vision design, not source identifiers -->
  `bottom_right`) plus `whole_frame`. <!-- doc-ref-exempt: region option names from the vision design, not source identifiers --> It is asked only when an acting action did not
  resolve a target or its top probability is below the action bar; the answer picks
  the crop for one follow-up look or maps to a click point inside the cell.

One request carries the whole question map, so the round trip is still one call per
decision. The answers keep the `decision-client`/controller shape: `choice` with
`probabilities` and `confidence`, `noul` with a probability in 0 to 1. The controller
thresholds are transport-independent; tests assert identical decisions and thresholds
for a System One head and a chat model fed the same recorded answers.

### Transports

`vision-transport.mjs` holds two adapters. Both map a result to
`{ answers, latencyMs, usage, model, imageSha256, transport }`. Any error (bad image,
missing key, non-2xx, unparseable reply) returns `{ answers: null, error, latencyMs }`,
which `controller.mjs` turns into `escalate` with reason `missing_answers`; neither
transport throws at the controller. Every network call sits behind an injected
function (`callGateway` or `callChat`) so tests and trace replay never touch the
network. Keys are resolved from the environment first, then `$HOME/.zshenv`, and are never
printed, logged or written to a result.

| transport                        | endpoint and request                                                                                                                                                                                                                                                                  | reply mapping                                                                                                                                                                                                                                        | where it is used                                                                                                                                                                                                                                                                                 |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `createSystemOneVisionTransport` | `POST` llama-server `/v1/systemone`; body `{ model: "d1-3b", state: null, images: ["data:image/png;base64,..."], questions: { action, target, goal_reached, next_action_safe, region? } }`                                                                                            | endpoint returns `{ answers, usage: { input_tokens, output_tokens: 0 } }`; latency measured by the sender                                                                                                                                            | the realtime and per-frame loop when a GPU box serves a System One head; zero output tokens, calibrated probabilities                                                                                                                                                                            |
| `createVisionChatTransport`      | any OpenAI-compatible `baseUrl` + `model` + key env name; `POST <baseUrl>/chat/completions`; body `{ model, messages: [system, { role: "user", content: [ { type: "text", text: prompt }, { type: "image_url", image_url: { url: dataUri } } ] }], temperature: 0, max_tokens: 512 }` | reply content is parsed as one JSON object into the same four answers (`confidence` or `probabilities` for choices, number or boolean for nouls); a code fence or surrounding prose is tolerated, a missing or out-of-range field is an error result | hosted escalation and shadow measurement. Defaults: NeuralDeep `https://api.neuraldeep.ru/v1`, model `qwen4-35b-a3b-noreason`, key `NEURALDEEP_API_KEY` or `NEURALDEEP_API_KEY_P0`. Preset `agent-zero`: `https://llm.agent-zero.ai/v1`, model `qwen3-vl-235b-a22b`, key `AGENT_ZERO_API_KEY_P0` |

The configured transport model owns its endpoint; the controller's `model` field
stays the text gateway model (`jev-latest`) and is not sent to a vision endpoint.

Hosted vision chat options seen on the agent-zero gateway (the key already present in
the seat's environment, checked through the probe): `qwen-3-8-flash` ($0.14/$0.49 per
1M tokens, 1M context, vision and video, reasoning available); `qwen3-vl-235b-a22b`
($0.21/$1.90 per 1M, 128k context, vision, reasoning off); `qwen-4-35b-a3b`
($0.04/$0.30 per 1M, 500k context, fp8, vision and video up to 10 images, reasoning
on); `e2ee-qwen3-vl-30b-a3b-p` ($0.25/$0.90 per 1M, single image, non-reasoning);
`nvidia-nemotron-3-5-super-vl-120b-a12b` ($0.20/$0.50 per 1M). NeuralDeep lists
`qwen4-35b-a3b-noreason` at 7.5 RUB input and 45.01 RUB output per 1M tokens, 256k
context, vision, and its key was absent in this environment.

Measured hosted chat facts, recorded as evidence on one machine, not as a guarantee:

| model                             | input                                                                                 | status    | latency             | content                                                                                                                                                  |
| --------------------------------- | ------------------------------------------------------------------------------------- | --------- | ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `qwen3-vl-235b-a22b` (agent-zero) | 128x96 synthetic PNG, two colored rectangles, chat completion with image_url data URI | 200       | 1336 ms             | `{"blue_rect":true,"gray_rect":true}`, no reasoning                                                                                                      |
| `qwen3-vl-235b-a22b` (agent-zero) | two 96x64 synthetic screens from the vision fixture, four typed questions             | 200 (2/2) | 3651 ms and 2145 ms | parsed answers: click_element / e1 / action 0.95, target 0.95, goal_reached 0.00, next_action_safe 0.98                                                  |
| `qwen-4-35b-a3b` (agent-zero)     | same 128x96 PNG                                                                       | 200       | 1612 ms             | 449 chars of reasoning plus the correct JSON, only when `max_tokens >= 400`; at `max_tokens: 40` the reasoning consumed the budget and content was empty |

One frame of hosted vision chat costs about 1.3k input tokens plus a few dozen
content tokens (reasoning models add several hundred output tokens): about $0.0003
per frame at `qwen3-vl-235b-a22b` prices and about $0.0002 at reasoning prices; zero
output tokens on the System One head, only the GPU's electricity.

### System One decision head vs autoregressive vision model

A System One head answers named questions in one forward pass with zero output
tokens and returns a probability per option. An autoregressive vision chat model
generates a reply and needs a parser; it can reason, but the tokens are the latency.

| head                                                                              | what it is                                                                                                                                                                      | measured speed and behaviour                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | cost and hardware                                                                                                                       |
| --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| LiquidAI `d1-3B` via llama-server `/v1/systemone`                                 | 3.1B parameter decision model on the LFM2.5-VL-3B backbone, text/JSON/images in one pass, calibrated `choice`/`noul`/`score`; the vendor now points to `d1-2B` as its successor | vendor card: 8 ms one question and 21 ms for three questions in one pass on an RTX 4090; 17 ms for a 384 px image; 30/41/62 ms on an Apple M5 Pro MPS (one question, three questions, 384 px image); RTX 3060 bf16 Transformers: 25 ms one decision, 38 ms three questions, 146 ms for a 640x480 image; the d1 Doom demo on an RTX 3060 with Q8_0: about 68 ms per decision, 12.3 ± 2.6 kills per episode over seeds 100-109 against a spin-and-random-fire baseline of 2.2 to 3.5 kills per episode (random fire rate 0.1 to 0.5)                                                      | local GPU, about 6 GB VRAM for the 3.1B model at bf16 with the vision projector; no hosted cost                                         |
| LAYA 421M                                                                         | ModernBERT-large encoder, Apache-2.0, text-only typed decisions                                                                                                                 | System Switch (arXiv 2610.09683) served Laya through `/v1/systemone` at a median 29 ms per decision on GPU; on Doom command questions the typed-decisions Laya reached 0.56 accuracy, the base Laya's confidence AUROC was 0.89, and deferring the 30% least confident decisions to Qwen3.6 with reasoning raised command accuracy to 0.75 offline (the thinker alone 0.69); in closed loop no variant reached the exit, a rule control behind the same gate covered as much ground, and the slow thinker was busy for 38 to 70% of the game with plans applied to frames 9 to 29 s old | open weights; an encoder, so CPU-capable; cannot see an image. Image input is a separate project (`laya-vision`, SmolVLM-256M backbone) |
| Pixel ViT (`Doomguy`, Quadric)                                                    | 2.1M parameter task-specific ViT over two frames plus health, ammo and armor                                                                                                    | answers 12 typed questions in one forward pass; 1,125 decisions and 2,250 frames of a 150 s episode matched the simulator on a 50 MHz FPGA prototype; four games at about 1.46x real time                                                                                                                                                                                                                                                                                                                                                                                               | not a general desktop head; the point is that a small task-specific vision encoder can answer typed questions per frame                 |
| autoregressive vision chat, e.g. `qwen4-35b-a3b-noreason` or `qwen3-vl-235b-a22b` | a chat model asked for the same typed answers as JSON with the image as `image_url`                                                                                             | measured 1336 to 3651 ms per request on hosted models above; every frame pays output tokens; reasoning models need `max_tokens >= 400`                                                                                                                                                                                                                                                                                                                                                                                                                                                  | hosted per token; too slow for a per-frame game loop, fits a turn-based desktop step or a gate-triggered escalation                     |
| TypeSafe Jev Doom demo (the motivating reference)                                 | hosted `jev-latest` over a structured game-state text (not screenshots)                                                                                                         | about 100 ms per battery of questions, about 10 decisions per second, roughly $7 per hour of demo; TypeSafe notes a conventional bot plays better                                                                                                                                                                                                                                                                                                                                                                                                                                       | hosted text path; the speed target for the realtime loop                                                                                |

What this fixes for the controller:

- The fast per-frame head is a System One model: text state when the AX tree is
  usable, an image (full frame or crop) when it is not, at most one image request
  per decision.
- The autoregressive vision model is an escalation and shadow instrument, not the
  per-frame actor. A 1.3 to 3.7 s hosted vision reply is slower than the fast-path
  target, so it runs behind the gate (low action confidence, unsafe or uncertain
  answer, or disagreement) or in shadow measurement; the vision transports carry
  their own 20 s timeout.
- Doom-scale vision control needs a per-frame decision under about 120 ms (one
  decision per 114 ms tick with `frame_skip=4`). A GPU-served d1-class head fits; a
  hosted chat model does not.

**CPU-only Intel Mac caveat.** The millisecond numbers above come from GPUs (RTX
4090/3060, M5 Pro MPS, Jetson) or a GPU-class decision head. A 3.1B parameter model
at Q8_0 is about 3.4 GB on disk plus a vision projector, and a single forward pass
over image tokens on Intel Mac CPU cores is seconds, not tens of milliseconds: the
vendor's 62 ms for a 384 px image is an M5 Pro MPS figure and MPS does not exist on
Intel Macs. A local d1-class head is not interactive on a CPU-only Intel Mac; the
text-state JEV path stays the fast path there, and an image decision goes to a hosted
vision model as a slow escalation, or to a CUDA/Apple Silicon box serving
`llama-server` when one is available. LAYA 421M was run on a Ryzen 9 CPU in the
System Switch baselines, so a small text-only encoder is CPU-practical, but it has no
image input.

### Latency budget for the vision path

| stage                                      |          target p50 | target p95 | measured anchor                                                                                                                                       |
| ------------------------------------------ | ------------------: | ---------: | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| image read, sha256 check, base64 data URI  |                5 ms |      20 ms | synthetic 96x64 PNG, about 24.7 KB per file, read and verified in the fixture tests; a downscaled screen JPEG is larger                               |
| downscale and JPEG encode (real capture)   |               15 ms |      50 ms | not measured here (no real screen capture)                                                                                                            |
| System One vision decision on a GPU box    |               70 ms |     150 ms | d1-3B: 8 to 21 ms on an RTX 4090 text, 17 ms for a 384 px image, 62 ms for a 384 px image on M5 Pro MPS, 68 ms per decision in the RTX 3060 Doom demo |
| hosted vision chat escalation              |               1.5 s |        4 s | measured 1336, 2145, 3651 and 1612 ms on four single requests; not a per-frame path                                                                   |
| end-to-end vision frame to verified action | 120 ms on a GPU box |     400 ms | target for the realtime loop; hosted escalation is minutes-scale for one step, bounded by the 20 s transport timeout                                  |

### Realtime ViZDoom benchmark plan

Goal: measure whether the two arms (text state and vision) can hold a real-time Doom
loop, and at what speed and score, before any desktop claim. Design only; no ViZDoom
episode ran here.

- Scenario: `defend_the_center` <!-- doc-ref-exempt: ViZDoom map name from the benchmark plan, not a source identifier --> as the primary map, because the d1 Doom demo measured
  on it and its number (12.3 kills per episode) is the comparable anchor; a second
  navigation map (`deadly_corridor` <!-- doc-ref-exempt: ViZDoom map name from the benchmark plan, not a source identifier --> or `MAP01`) is optional for the multi-step case.
  640x480 RGB24, HUD on, 35 tics per second, `frame_skip=4` so one decision covers
  about 114 ms of game time, episode cap 2,100 tics (about 60 s), seeds 100-109
  (10 episodes) to compare like for like with the d1 demo, `.lmp` demos recorded.
- Loop: frame arrives -> the arm builds its state (text or image) -> one typed
  question battery through `/v1/systemone` (or the text gateway for JEV) -> the chosen
  macro (turn left, turn right, shoot, forward/back) maps to button presses -> the
  engine runs `think` tics while the model thinks, holding the previous buttons,
  exactly as the d1 demo paces real time -> next frame. The loop never pauses the
  engine for the text arm either.
- Arm text: a doomLaya-style symbolic state (health, armor, ammo, inventory, visible
  enemies, items, doors) and the existing typed questions over text. Reference
  accuracy: System Switch reports 0.54 to 0.60 zero-shot command accuracy for the
  zero-shot System One family on its 900 held-out Doom questions, so that is the
  expected band for a symbolic-state actor, not a reason to skip the baseline.
- Arm vision: raw frame through the System One head with `state: null, images: [data
URI]`. Two variants: whole frame at 384 px, and the center strip under the crosshair
  (the d1 demo asks one noul question, "is there a living monster in this picture",
  with 128 px width and shoots above 0.5).
- Controls and baselines: spin-and-random-fire at fire rates 0.1, 0.3 and 0.5 (the
  source measured 2.2 to 3.5 kills per episode), and a fixed policy that turns right
  and fires on a schedule. Every arm is compared against the same seeded episodes, and
  a text-state JEV arm is the third control.
- Metrics, per arm over 10 seeds: kills per episode mean ± sd and total; decision
  latency p50 and p95 in milliseconds; latency converted to game tics; actions per
  second (decisions divided by episode game time); survival tics and deaths; for the
  typed-question arm, accuracy against a fixed rule oracle (System Switch's rule
  labels fight visible threats and collect only what is needed) and per-question
  accuracy; for a noul-only arm, false-fire rate (shots with no monster under the
  crosshair).
- Realtime criterion: the arm is realtime when p95 decision latency is under the
  tick budget (114 ms) so the game time spent waiting stays below the decision
  interval; a slow arm is still scored, with the elapsed game time per decision
  reported, so the loss is visible rather than hidden by pausing the engine.
- Gate variant: repeat the vision arm with the controller's confidence gate (top
  probability below a threshold for three decisions opens an asynchronous call to a
  hosted vision chat model; the game keeps running). Report gate off and gate on; the
  System Switch result says a gate can help progress only when the actor's confidence
  separates the situations it fails, and that a rule control behind the same gate is
  the honest comparison.
- Protocol: one specified machine, model file and quant (for example d1-3B Q8_0, the
  llama-server build and commit, image size and crop) per reported table; at least
  100 decisions per arm before quoting p50/p95; no mixing machines or quantisations
  in one row; the same seed set across arms.

Motivating sources (design references, not measurements made here):

- LiquidAI d1-3B model card and d1-3B-GGUF card: one pass, zero output tokens,
  calibrated typed answers, speed table (`https://huggingface.co/LiquidAI/d1-3B`,
  `https://huggingface.co/LiquidAI/d1-3B-GGUF`).
- d1-3B Doom demo gist (RTX 3060, Q8_0, real time, seeds 100-109): 12.3 ± 2.6 kills
  per episode and about 68 ms per decision (`https://gist.github.com/DogukanUrker/1aae984853ae447016957af6bc5670f2`).
- llama.cpp `/v1/systemone` endpoint, decision models and image data URIs
  (`https://github.com/ggml-org/llama.cpp/pull/29818`).
- System Switch, arXiv 2610.09683: closed-loop Doom with System One typed-decision
  actors and a confidence-gated reasoning vision model
  (`https://arxiv.org/abs/2610.09683`).
- LAYA 421M Apache-2.0 ModernBERT-large text-only decision model
  (`https://huggingface.co/convaiinnovations/laya`).
- Quadric Doomguy Pixel ViT: 2.1M parameter ViT, 12 typed questions per frame
  (`https://quadric.ai/blog/chimera-plays-doom-gpnpu`).
- TypeSafe Jev Doom demo: about 10 decisions per second over structured game-state
  text (`https://www.theregister.com/ai-and-ml/2026/09/16/typesafe-ai-debuts-model-for-machines-that-plays-doom/5296711`).
- Playing DOOM with 1.3M parameters: specialized small models vs LLMs in real-time
  control, frame_skip=4, 2,100 tics (`https://arxiv.org/abs/2604.07385`).

### Fixtures and probe

- `fixtures/images/`: four deterministic 96x64 RGBA PNG screens (desktop, settings
  with dark mode off, settings with dark mode on, risky confirmation with a red
  button), their generator `generate-images.mjs` and `manifest.json` with each file's
  byte count and sha256. Deflate uses stored blocks so the bytes do not depend on the
  zlib version; the fixture test re-renders and byte-compares the committed files.
- `fixtures/vision-goal.jsonl`: a three-frame trace whose frames carry `image`
  references and `jev` answers in the recorded shape. Every answer is marked
  `answerSource: "synthetic"`: no vision model produced them. It replays through the
  controller with the fixture transport and with either vision transport fed the same
  answers, and scores identically.
- `cli.mjs probe --vision`: per-leg budgets. Agent-zero `qwen3-vl-235b-a22b`: at most
  2 requests when `AGENT_ZERO_API_KEY_P0` is present, skip otherwise. NeuralDeep
  `qwen4-35b-a3b-noreason`: at most 3 requests and only when its own key exists.
  llama-server `/v1/systemone`: at most 3 requests and only when a GET proves the
  endpoint reachable. The CLI exits 0 with skip lines when a leg is unavailable.

### Measured live facts

The live smoke `cli.mjs probe --live` runs one text decision and one 640x400 image
asset decision through the provider chain within four gateway calls. Gateway routing,
asset acceptance and latency for that run are recorded in the module report under
`braid-docs/reports/`; the design contract here is the shape of the request, the route
order and the budget, not a latency guarantee.

## Status snapshot

`status.mjs` (`buildControllerStatus`, `formatStatusTable`, `runStatus`) builds one
read-only snapshot of the effective config, provider key presence, helper availability
and the audit runs directory; `cli.mjs status [--json] [--config <path>] [--runs-dir

<dir>]` prints it as pretty JSON with `--json` and as a short human table otherwise.
The command exits 0 even when the config file or the runs directory is missing (the
snapshot carries `exists: false` and zeros); a hard error such as malformed config
JSON or an unknown flag exits 1. The snapshot is the object the Desk UI reads from
`<braid home>/controller/status.json` next to the runs dir.

The snapshot shape (exact keys; `runs.malformed` and `runs.readErrors` are additive):

```
{
  generatedAt: epoch ms,
  controller: {
    configPath, exists,
    liveEnabled,
    ocr: { mode, persistent },
    loop: { maxSteps, maxConsecutiveRefusals },
    thresholds: { stopAt, rePerceiveAt, confirmBelow, escalateSafeBelow, minActionProb, disagreementLimit },
    providers: [{ id, model, host, keyPresent }],
    safety: { forbiddenLabelWords: count, forbiddenTextPatterns: count }
  },
  runs: {
    dir, exists, count, bytes, entries,
    decisions, executed, refused, witnesses, failed, verified, unverified,
    providers: [ids], models: [ids], latestAt, latestRunId,
    malformed, readErrors
  },
  helpers: { swiftc, ocrBinaryCached }
}
```

`controller` comes from `loadConfig`: thresholds, loop limits, OCR mode and
persistent flag, `live.enabled`, safety list counts and the resolved config path plus
whether that file exists. A missing config file (explicit `--config`, `JEV_
CONTROLLER_CONFIG` or the default path) yields the defaults plus env overrides with
`exists: false` instead of an error. Each provider maps to `id`, `model`, `host`
(hostname from `baseUrl`, plus a non-default port, or null on an unparsable URL) and
`keyPresent`, a boolean from `resolveProviderKey` over the environment and
`$HOME/.zshenv`. A resolver error or a missing file reads as `keyPresent: false`. The key
value never enters the snapshot, the human table or any log line.

`runs` reads `<braid home>/controller/runs` by default (`--runs-dir` overrides) with
the audit reader's discipline: only regular `*.jsonl` files, checked with `lstat` and
opened with `O_NOFOLLOW`, so symlinks, directories and other extensions are skipped.
`bytes` is the total size of those regular files; `count` is the number of run files.
Each file is read from its last 1 MiB (a tail starting mid-line drops the incomplete
head line), parsed line by line, and only the last 200 valid entries per file are
counted, so `entries` is the number of counted entries and huge runs are tail-counted.
Malformed lines are skipped and counted in `malformed`; unreadable directory, file or
open failures increment `readErrors` and never throw.

Counting per entry:

| entry              | rule                                                                | counter      |
| ------------------ | ------------------------------------------------------------------- | ------------ |
| `type: "decision"` | every decision line                                                 | `decisions`  |
| `type: "execute"`  | `status !== "failed"`                                               | `executed`   |
| `type: "execute"`  | `status === "failed"`                                               | `failed`     |
| `type: "refused"`  | `reason === "outcome_not_act"` (floor witness for stop/re-perceive) | `witnesses`  |
| `type: "refused"`  | any other reason                                                    | `refused`    |
| `type: "verify"`   | `verified === true`                                                 | `verified`   |
| `type: "verify"`   | `verified !== true`                                                 | `unverified` |

`providers` and `models` are the sorted unique non-null strings on counted decision
lines. The loop writes `provider` and `model` on its decision lines whenever the
decision or the decide result names them, so a routed run populates both arrays and
a fixture or stub run that names no provider leaves `providers` empty while `models`
still lists the model it ran with. `latestAt` is the maximum finite numeric `at` across counted entries (epoch ms
from live runs or virtual trace ms from offline runs); `latestRunId` is the file id
(its name without `.jsonl`) with the newest mtime. A missing directory yields
`exists: false` with zeros, empty arrays and null `latestAt`/`latestRunId`. A line with
`status: null` counts as `executed` because only `status === "failed"` is a failure.

`helpers.swiftc` scans the explicit `PATH` (env, else process) for an executable
`swiftc` file without running it. `helpers.ocrBinaryCached` computes the sha-keyed
binary path for the current `perception/ocr.swift` through `ocrBinaryPath()` and tests
whether it already exists, without compiling. Tests inject `now`, `runsDir`,
`configPath`, `resolveKey`, `zshenvText`, `swiftcPathEnv`, `ocrCacheRoot` and
`ocrSourcePath` to stay deterministic and off the host.

## Daemon, event bus and standalone Desk

`daemon.mjs` hosts one long-lived loopback service per user: it owns the active
controller run, a bounded goal queue, the confirmation mailbox events and the shared
event bus, and it is the writer of `<stateDir>/status.json` (the snapshot reader
path `buildControllerStatus` already served). `runner.mjs` supervises runs and the
queue, `events.mjs` is the envelope bus, `api.mjs` the HTTP and SSE transport, and
`desk/` the static page the daemon serves at `/`.

### Modules and state layout

- `daemon.mjs`: lock, recovery, HTTP server wiring, mailbox folding, status writer.
  State lives in the confirm state dir (default `<braid home>/controller`, mode
  0700): `daemon.lock`, `daemon.token`, `daemon-state.json`, `events.jsonl`
  (`events.jsonl.1` rotation), `status.json` next to the existing
  `pending-confirm.json` / `answer-confirm.json` and `voice-status.json`.
- `runner.mjs`: `createRunSupervisor` holds `active`, `starting`, `draining` and the
  FIFO `queue` (cap `MAX_GOAL_QUEUE` 20). `submitGoal({text, mode, source})` accepts
  `new | steer | pause | resume | stop`; the queues and events mirror
  `run.started/queued/settled/paused/resumed/stopped`.
- `api.mjs`: request security, static asset resolution, SSE delivery, heartbeats,
  body caps. `daemon.mjs` injects the snapshot/status/goal/confirm closures, so the
  transport carries no controller vocabulary beyond route names.
- `desk/`: `index.html`, `style.css`, `app.js` and the pure `reducer.mjs`; the
  reducer is imported directly by node tests.

### Event envelope and bus invariants

Envelope shape is fixed: `{ v: 1, seq, at, runId, type, payload }`. `seq` is
monotonic across daemon restarts: opening the bus reads `.1` then the current
`events.jsonl`, keeps the highest seq and seeds the ring from the newest window.
The ring holds the last `events.ring` envelopes; the append-only `events.jsonl`
rotates to a single `.1` generation when a write would pass `events.maxBytes` (a
`.2` file is removed). Payloads past `maxEventBytes` are replaced with
`{ truncated: true, preview }` so no single event can blow up the ring or disk.

Replay: `GET /v1/events?since=<seq>` or `Last-Event-ID: <seq>`. A cursor within
retention (`oldestAvailableSeq - 1 <= since <= lastSeq`) replays every envelope
`seq > since` from the ring and the two files merged, de-duplicated by seq and
sorted; a cursor past `lastSeq` or behind the retention floor answers with one
`resync` envelope instead of a silent gap. Invariants for `resync`:

- `type: "resync"`, `payload: { reason: "replay_gap" | "slow_client", oldestSeq?, dropped? }`.
- `seq` is the daemon's current `lastSeq`, so the notice never consumes a sequence
  number, is never appended to `events.jsonl`, and never gets replayed to another
  client. A client that answers with `?since=<that seq>` is already at the head.
- The client answers by reloading `GET /v1/snapshot` (the Desk reducer exposes
  `needsSnapshot`); the daemon never fabricates the missed deltas.

Slow clients: each subscriber queue holds `events.clientQueue` envelopes. On
overflow the queue is dropped, `dropped` is counted, one `resync`
(`reason: "slow_client"`) is queued, and further events are dropped until that
marker is taken. This keeps a control event from being silently lost without
notice: the subscriber learns it lost state and re-reads the snapshot, and the
stream resumes strictly after the marker.

SSE frames default message events: `id: <seq>\ndata: <envelope JSON>\n\n`, so
`EventSource.onmessage` receives every envelope. A heartbeat comment `: hb <ts>`
ships every `events.heartbeatMs` and its timer is unref'd; client disconnect cleans
up timers and subscriptions.

### Single-instance lock and crash recovery

- Lock file `daemon.lock` (0600) holds `{ pid, port, startedAt }` and is created
  with `O_EXCL` (`openSync(..., "wx")`). A second daemon refuses with
  `already_running` (exit 1 on the CLI) while the recorded pid is alive
  (`kill(pid, 0)`).
- A lock whose pid is dead is classified by the recorded port: if the port is still
  accepted by a live listener the start refuses `port_busy`; otherwise the stale
  lock is removed and replaced. After listen the lock is rewritten atomically with
  the real port. Shutdown removes the lock only when it still holds this process's
  pid.
- `daemon-state.json` (atomic temp+rename) persists the active run summary. On
  startup a prior run in `running` or `awaiting_confirmation` is marked
  `interrupted` with reason `daemon_restart` and one `run.interrupted` envelope is
  emitted; the goal is never replayed because the last desktop action was never
  verified against a frame and the screen may have changed since.
- A pending question found at startup is cleared and emits `confirm.expired`
  (`reason: "daemon_restart"`); it is never announced or auto-answered, because
  the owner's answer belongs to a question the dead daemon had not shown. The
  same mailbox answers stay governed by `answerConfirm` validation.

### Auth and trust boundary

- Bind loopback only (`daemon.host` accepts `127.0.0.1` or `::1`; other hosts fail
  config validation). Requests whose `Host` is not a loopback name answer `403`;
  a present `Origin` must be `http://` on a loopback name and, when known, the
  daemon's actual port, else `403`.
- Token: `daemon.tokenFile` (resolved against the state dir when relative) or
  `<stateDir>/daemon.token`, generated as 32 random bytes hex at 0600 on first
  start. Every `/v1/*` route except `POST /v1/session` requires either
  `Authorization: Bearer <token>` or the `controller_session` cookie; comparison
  hashes both sides with sha256 and uses `timingSafeEqual`. The token is never
  logged, never echoed in an error body and never put in a URL by the Desk client.
- `POST /v1/session` `{ token }` answers `200` with `Set-Cookie:
controller_session=<token>; HttpOnly; SameSite=Strict; Path=/` or `401`.
  `GET /?token=<token>` is accepted once for scripted sign-in and redirects `302`
  to `/` stripping the token while setting the same cookie.
- POST bodies require `Content-Type: application/json` (`415` otherwise), cap at
  65536 bytes (`413`, connection closed, oversized bytes never buffered past the
  cap), and answer `400` on invalid JSON or a non-object body.
- Static Desk assets (`/`, `/app.js`, `/style.css`, `/reducer.mjs` and their
  `/desk/` forms) are public on loopback so the sign-in form can load; no data
  endpoint is. Paths are decoded, `..`/`.` segments and encoded traversal answer
  `403`, and the resolved realpath must stay inside `desk/`. `.js` and `.mjs`
  serve `text/javascript; charset=utf-8`, `.css` `text/css`, `.html` `text/html`,
  all with a same-origin CSP and `nosniff`.

### Routes

| Method and path       | Auth             | Purpose                                                                                                |
| --------------------- | ---------------- | ------------------------------------------------------------------------------------------------------ |
| `GET /v1/snapshot`    | bearer or cookie | `{ status, activeRun, queue, pendingConfirm, voice, chat, eventsCursor: { lastSeq, oldestSeq } }`      |
| `GET /v1/chat`        | bearer or cookie | bounded `chat` history (`messages`) and active run summary                                             |
| `POST /v1/chat`       | bearer or cookie | `{ text, mode? }` (`auto`/`chat`/`new`/`steer`/`pause`/`resume`/`stop`); appends `chat.message` events |
| `GET /v1/events`      | bearer or cookie | SSE envelopes; `?since=` or `Last-Event-ID` replay; `resync`; heartbeats                               |
| `POST /v1/goals`      | bearer or cookie | `{ text, mode, source }`; `new` starts or queues (`202`), directives need an active run (`409`)        |
| `POST /v1/confirm`    | bearer or cookie | `{ confirmId?, decision }` (`allow` or `deny`) through `answerConfirm`; refusal reasons answer `409`   |
| `GET /v1/status`      | bearer or cookie | daemon-extended status snapshot                                                                        |
| `POST /v1/session`    | token in body    | sets the HttpOnly session cookie                                                                       |
| `GET /` and `/desk/*` | none             | static Desk bundle                                                                                     |

`status.json` keeps the `buildControllerStatus` keys and adds a `daemon` block
`{ pid, port, startedAt, clients, queueDepth, activeRunId }`; `status.mjs` owns the
atomic writer (`writeControllerStatusFile`, 0600) while `buildControllerStatus`
itself keeps its exact existing shape. `voice-status.json` is read-only to the
daemon.

### Native capsule (`capsule/`)

`capsule/capsule-bridge.mjs` starts the Swift capsule child when
`config.capsule.enabled` is true (`false` by default, so headless runs never
compile or spawn a window). `daemon.mjs` owns the bridge lifecycle: `start()`
starts the bridge after the server listens, passes the configured `pollMs`,
`theme`, `position`, `maxWidth` and `bubbleTtlMs`, and resolves `getState()`
to the daemon snapshot plus `nowMs: clock()` so the reducer's confirm TTL and
bubble expiry read a real epoch clock. `pushSnapshot` receives an initial state
right after start; the bridge's `ready` rejection or factory failure is logged
as `capsule_ready_failed` and never blocks daemon startup or the HTTP server.
`stop()` stops the bridge early, before the voice shutdown wait, and is
idempotent.

The capsule command route goes through the same internal handlers as the Desk:

| command            | handler                                                                                       |
| ------------------ | --------------------------------------------------------------------------------------------- |
| `toggle_voice`     | `voiceStart` or `voiceStop`, then `voice.state`; a spend-gate 403 reason reaches the toast    |
| `disconnect_voice` | `voiceStop`, then `voice.state`                                                               |
| `allow` / `deny`   | `answerConfirmRequest` with the reported `confirmId` against the shared mailbox               |
| `stop_action`      | `submitGoal({ text: "", mode: "stop", source: "capsule" })`                                   |
| `resume`           | `submitGoal({ text: "", mode: "resume", source: "capsule" })`                                 |
| `open_desk`        | an injectable opener (`openDeskImpl`), defaulting to `open http://127.0.0.1:<port>/` on macOS |
| `fold` / `unfold`  | handled inside the bridge and never passed to the daemon                                      |

The daemon records `pauseReason` and `userTakeover` on `activeRunSnapshot()` and
the settled `answer` on `lastRun`, so the capsule reducer can show the takeover
card, confirm card and result bubble from the same state the Desk reads.

### Native presentation overlay (`overlay.swift`, `overlay.mjs`)

`overlay.mjs` compiles `overlay.swift` once into a hash-keyed cache binary and
spawns it as a child that reads newline-delimited JSON events on stdin. The
helper renders a presentation HUD over whatever app the owner uses: an action
card at the configured `position`, smoothed cursor trails and click ripples at
target coordinates, drag paths, and a keystroke keycap HUD (or typed-text
preview) at `keyHudPosition`. The panel is borderless, click-through (`ignoresMouseEvents` <!-- doc-ref-exempt: AppKit NSWindow property in overlay.swift, not a repository identifier -->),
non-activating (`NSPanel` that never becomes key or main), floats above normal
windows on every Space, and marks every view as a non-accessibility element so
`perceiveLive` cannot see HUD pixels as clickable controls.

The controller loop emits display-only events synchronously and never awaits an
animation: `active` when `run()` starts, one `action` event per attempted
action (with `attemptSeq`, resolved target label and screen point, model or
`VLM assist` badge, refusal state), `verify` when the effect check settles so
the card's status dot turns green or amber, and `idle` on terminal finish. A
throwing or unavailable overlay never breaks control: `createOverlay()` stays
inert and logs `overlay_warning`.

Typed text previews are masked to `•••` when the target is a password-like
label or a secure text field (`privacyMask`, default true). Because screen-wide
screenshots include overlay pixels, when the overlay is enabled the planner
prompt carries `overlay_active` with an ignore-HUD note and the done verifier
system prompt tells the verifier to ignore HUD cards, ripples, trails and
keycaps and judge only the target application's content. Coordinate conversion
from top-left screen space to Cocoa bottom-left and flipped view-local space is
pure and covered by `--self-test-coords` (also `node cli.mjs overlay
--self-test-coords`). `node controller/overlay.mjs --demo` (or `cli.mjs overlay
--demo`) plays a scripted sequence of clicks, drags and hotkeys on screen for a
live preview without a goal. Opt-in for one live run with `--overlay` on `run
--live`; package defaults leave `overlay.enabled: false`.

### Standalone Desk and CLI

The Desk is vanilla ESM with no framework, CDN or external font: `app.js` fetches
`/v1/snapshot` once on boot and after each `resync`, then holds one
`EventSource('/v1/events')`. There is no polling timer for data; the only periodic
browser timer is the one-second confirm-card countdown. All text renders through
`textContent`. The visual tokens are the `voice-app.module.css` light values
(`--canvas #f5f5f7`, `--on-surface #1d1d1f`, `--on-surface-muted #5f5f65`,
`--primary #0062cc`); the muted text pair measures 6.34:1 on white and 5.82:1 on
the canvas, above WCAG AA.

CLI: `daemon start` runs the daemon in the foreground and prints
`{"event":"daemon_listening", port, pid}` once bound; SIGINT/SIGTERM abort the
active session, close clients and the server, release the lock and exit 0.
`daemon status` reads `daemon.lock` and `GET /v1/status` with the local token and
prints `{ running, pid, port, status? }`, exiting 1 with `{ running: false }` when
stopped. `run --live` with `daemon.enabled` true and a live lock posts the goal to
`POST /v1/goals` instead of starting a second in-process loop; `--standalone`
forces the legacy in-process path, and `daemon.enabled` false leaves the old
behavior unchanged. `chat` (`cli.mjs chat` or `node controller/conversation.mjs`)
runs an interactive terminal text loop against `/v1/chat` and `/v1/events` (or
`--standalone` in-process, non-live unless `--live` is also passed): `chat-brain.mjs`
answers conversational questions through the shared chat completion with one
bounded retry on fast HTTP 5xx responses, while desktop directives and `steer`
submissions go to the run supervisor. Voice in controller mode answers pure
questions through the same `chat-brain.mjs` without steering the active desktop
loop and without spawning `kind: "computer"` sessions for conversation.

## Next increments

1. Live capture and AX after the owner grants Screen Recording and Accessibility
   permissions through an explicit action: AX tree first, OCR fallback, screenshot
   hash skip, measured AX latency on the fixture set.
2. Wire the batch OCR helper into the live loop's AX-thin fallback and measure
   p50/p95 on live frames; the warm helper itself is implemented and measured in the
   perception section, and fast mode still drops Cyrillic.
3. Live sender adapter behind the executor's safety floor, driving synthetic events
   first and a single reversible app gesture second; confirmation turn through the
   voice seat.
4. Desk console app over the module CLI and config.
5. Vision arm live measurements: hosted `qwen3-vl-235b-a22b` and
   `qwen4-35b-a3b-noreason` (needs a NeuralDeep key), a local d1-3B/LAYA head on a GPU
   box, then the ViZDoom benchmark plan above.
6. Executor live after permissions arrive: input events behind the safety floor.
