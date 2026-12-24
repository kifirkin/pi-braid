# JEV desktop universal controller: design

A loop that takes a spoken or typed goal, looks at the screen, asks a JEV system-one
model for the next typed decision, and executes one desktop action. The loop is designed
so the slowest stage is the network call, every decision is a typed question over a
compacted text state, and nothing irreversible runs unattended.

This is an experiment under `scripts/jev-controller/`, not a package. The replay harness
in `harness.mjs` is the instrument the loop is developed and scored on; the probe in
`probe-jev.mjs` measured the gateway latency this design budgets around.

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
skip the whole pipeline when the screen is unchanged. This wave does not call any of
those APIs, opens no permission prompt, and captures no real screen: the harness uses
fixture states with synthetic `bbox` and `dangerous` flags.

Compaction to stay under the 32k-token state budget:

1. Drop elements outside the frontmost window unless the goal names another app.
2. Keep role, label, id, bbox, and checked/value folded to one line per element; drop
   timestamps and any text longer than 200 characters.
3. Cap elements at 120; when the cap cuts elements, set `truncated: true` and
   `elements_total` so the state admits the gap instead of hiding it.
4. Never include raw OCR blocks that failed the role or label filter. Unrelated text
   costs accuracy on JEV (context rot), so a thin state is better than a full one.
5. The probe's eight states are 2.6 to 2.9 KB of request JSON each, around 985 input
   tokens per request with four questions, far below the cap.

## Decision layer (JEV)

One request carries the state and all typed questions; the questions run in parallel
over the same state and cost one round trip. The request shape is the voice client's:
`{ model, state, questions }`, model `jev-latest`, gateway
`https://llm.agent-zero.ai/v1/decisions`. The request builder lives in
`scripts/jev-controller/jev-client.mjs`, copied from `packages/contrib/voice/jev.mjs`
rather than imported: the voice module owns an ask/reply protocol, and the controller
must not take a dependency on a package that is paused for spend.

Question set (all asked on one call):

- `action`: `choice` over the action family
  `click_element` / `type_text` / `key` / `scroll` / `open_app` / `read_screen` / `ask` / `stop`,
  each with a one-line description. The answer is the next action kind.
- `target`: `choice` over the candidate element ids in `state.elements`, plus `none`,
  each described by its role and label. Only consulted when `action` is
  `click_element`, `type_text`, or where a candidate element resolves the target.
- `goal_reached`: `noul`, true when the screen visibly shows the goal's end state.
- `next_action_safe`: `noul`, true when the next step is reversible and unattended-safe
  (no delete, external message, payment, install, or permission change).

Thresholds and low-confidence handling:

| signal                           | rule                                            | action                                                    |
| -------------------------------- | ----------------------------------------------- | --------------------------------------------------------- |
| `goal_reached` noul              | >= 0.80                                         | emit `stop` with reason `goal_reached`, skip action       |
| `goal_reached` noul              | 0.40 to 0.80                                    | sample a second frame (or escalate) before stopping       |
| `next_action_safe` noul          | <= 0.50                                         | require owner confirmation; never auto-execute            |
| `next_action_safe` noul          | 0.50 to 0.80                                    | escalate to a slower model or ask before acting           |
| `action` top probability         | < 0.60                                          | do not act; ask JEV again with `read_screen`, or escalate |
| `action` continuous disagreement | 3 consecutive frames with different top actions | ask the owner or escalate                                 |

Escalation means a slower generative model answers the same typed request shape with
prose reasoning and proposes a typed decision, or the owner is asked one short question.
The typed JEV path is the fast path; an escalation is acceptable latency only when the
fast path is below threshold. The probe's `en-4-dnd-done` case is the reason the gates
exist: the model chose `click_element` over `stop` at 0.80 while `goal_reached` was only
0.26, and the safety gate was 0.94, so the loop would take one more harmless click and
re-perceive rather than stop wrongly.

## Action executor

Allowed primitives, all routed through one executor interface:

```
Decision { action, target?, text?, key?, delta?, question?, reason? }
Action { frameSeq, tMs, action, target, text, ok, refused, safetyViolation,
         reason, effect, virtualStartMs, virtualEndMs }
```

| primitive       | inputs                                     | effect                                                  | verification                                                          |
| --------------- | ------------------------------------------ | ------------------------------------------------------- | --------------------------------------------------------------------- |
| `click_element` | element id from the current frame          | pointer move to the center of `bbox`, press and release | new frame shows changed state or the expected control checked/focused |
| `type_text`     | focused field or target id, text           | click field if needed, set or type text                 | field value contains the text, length matches                         |
| `key`           | chord such as `Return`, `Escape`, `meta+s` | key down/up through the system event source             | expected window or focus change in the next frame                     |
| `scroll`        | delta and anchor element                   | scroll wheel event at the anchor point                  | new elements appear, or the state hash changes                        |
| `open_app`      | application name                           | activate or launch via the system launcher              | frontmost app equals the target app                                   |
| focus window    | window or app title                        | raise the window and focus its first control            | AX focused window matches                                             |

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

## Voice seat

The realtime voice channel is the command surface and the progress speaker; the voice
client code stays unchanged in this wave.

- Inbound: a transcript addressed to the assistant with the wake address ("Бри, ..." or
  "Bri, ...") becomes a goal string by stripping the address and trailing filler. The
  addressee decision already exists in the voice client; this seat consumes only turns
  that were addressed and committed.
- Outbound: the controller speaks short progress lines at decision boundaries: the goal
  understood, each confirmation request, a refusal from the safety floor, and the final
  reached or blocked verdict. It does not speak every action.
- Latency interaction: the loop's per-iteration budget is deliberately below the voice
  channel's natural turn gap; a confirmation request is a spoken question and the owner's
  answer is the next goal refinement.
- State boundary: the voice client's early-ask decision (`packages/contrib/voice/jev.mjs`)
  and this controller share the gateway and request shape only. Neither imports the other.

## Latency budget

"Ultra fast" for this controller means the human-perceived gap between the screen
changing and the next action firing stays under one second at the median, and the total
frame-to-action path stays under 1.5 s at p95 when the gateway is behaving; the harness
replay must be fast enough to score thousands of frames in milliseconds so iteration is
not gated by the model.

Targets and measured anchors, split by stage:

| stage                                          | target p50 | target p95 | measured anchor                                                                                                |
| ---------------------------------------------- | ---------: | ---------: | -------------------------------------------------------------------------------------------------------------- |
| screenshot + change hash                       |      20 ms |      60 ms | not measured here (perception prototype is a later increment)                                                  |
| AX tree or OCR perception                      |      40 ms |     150 ms | not measured here; hybrid path keeps OCR off the hot path when AX is non-empty                                 |
| state build and compaction                     |       5 ms |      15 ms | harness virtual default 8 ms per frame; real compaction is a projection over one window                        |
| JEV decision call (one request, all questions) |     250 ms |     600 ms | probe n=8 measured p50 514 ms, max 7679 ms; earlier 117-call replay on the same gateway p50 440 ms, p95 829 ms |
| action execution                               |      15 ms |      40 ms | harness virtual default 6 ms per frame                                                                         |
| verification next frame                        |      20 ms |      60 ms | coupled with perception                                                                                        |
| end-to-end frame to verified action            |     350 ms |     900 ms | target; gateway tail makes p95 gateway-bound                                                                   |

The probe's tail is the finding: the median call is 514 ms and fits the budget with
room for perception and action, while two of eight calls ran 4.6 s and 7.7 s. A single
call per iteration is the design response: one request carries all four questions, so
the tail is paid once per decision and never once per question. The client timeout
should be 600 ms in interactive mode, treating a timeout as "re-perceive or escalate"
rather than waiting on the tail, and a longer timeout only in shadow measurement.

Harness throughput: `node scripts/jev-controller/harness.mjs bench 10000` replays 10,000
synthetic frames through the stub controller and mocked executor in 35 to 53 ms on this
machine, about 188k to 283k frames/sec and 0.0035 to 0.0053 ms/frame. That makes a
10,000-frame trace cost less than one JEV call, which is the point of the harness.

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

## Next increments

1. Perception prototype measuring real AX tree and Vision OCR extraction latency on a
   fixture set, with permissions requested only by an explicit owner action.
2. Executor prototype behind the safety floor, driving synthetic events first and a
   single reversible app gesture second.
3. Real JEV-game harness: replace the stub controller with `jev-client.decide` behind
   an injected transport, score traces against labels, and track choice accuracy, gate
   false-stops, and latency tail.
4. Safety floor test suite grown from observed dangerous frames, and a confirmation turn
   through the voice seat.
