---
name: pane-topology
description: "Use when work needs more than one terminal surface, or when a pane, tab or agent has to be read or driven: the containment model (workspaces hold tabs, tabs hold panes, panes hold processes), opaque ID handling, the read sources that recover output, the two control surfaces the herdr_layout, herdr_pane and herdr_agent tools expose (a raw terminal channel and a coding-agent channel), agent lifecycle states, and the orchestrator procedures that keep a multi-pane wave honest about its progress. Load when actually splitting, reading or driving a pane, not on first mention."
triggers:
  - "pane topology"
  - "split a pane"
  - "terminal panes"
  - "driving panes"
  - "herdr_layout"
  - "herdr_pane"
  - "herdr_agent"
validated: 2026-09-07
verdict: KEEP
---

# Pane Topology

A containment model and two control surfaces over it. The model is the part a
model needs before it touches anything: what a terminal multiplexer contains,
what an identifier points at, and what a read can recover. The surfaces are
`herdr_layout` (shape and inspect the topology), `herdr_pane` (raw terminal
control) and `herdr_agent` (drive a recognized coding agent in a pane).

This file is the deep form; each tool descriptor carries one line. Where a
fact is Herdr's - its CLI quirks, its version behavior, its lifecycle states,
its issue numbers - the fact says Herdr, because that is where it is true. The
rest is the model, and a different multiplexer keeps the model and replaces
the facts.

Herdr itself is used **only when the user explicitly mentions Herdr**. If you
are reading this, that gate has already been satisfied.

## The containment model

Three levels, and every operation names one of them. Herdr calls them
workspaces, tabs and panes; the shape is what matters:

- Creating a workspace or tab also creates its root pane; splitting an
  existing pane creates another pane. There is no "create empty container".
- Layout actions (`herdr_layout`) never start an agent or an ordinary
  command - they only shape and inspect topology.
- A pane exists whether or not an agent occupies it. `herdr_agent start`
  requires an existing, available shell pane and never creates, splits, or
  moves layout.
- Herdr recognizes coding agents occupying panes and exposes them by name, so
  an agent is addressable two ways: by name, or by the pane hosting it.

## IDs are opaque: read, never construct

Identifiers (`w1`, `w1:t1`, `w1:p1` shapes) are opaque stable handles. Read
them from tool results:

- `workspace_create` returns the workspace, its tab, and the root pane.
- `tab_create` returns the tab and the root pane.
- `pane_split` returns the new pane.

Never predict or reuse IDs from earlier outputs after a move or close:
closed IDs are not reused, and a pane moved into another workspace gets a
new workspace-qualified ID. Closed panes and tabs should be treated as gone.

## Caller context and focus

Creation defaults to the caller's current working directory and preserves
the UI focus. `pane_split` defaults to the caller's pane and picks right or
down from its geometry - split a wide pane right, a narrow or tall pane
down, and avoid repeated same-direction splits that produce unusably narrow
columns or short rows.

Keep the user's focus where it is unless they asked to switch context. Do
not close workspaces, tabs, panes, or sessions you did not create unless
the user explicitly asks. The one exception is the pane of the agent you
replaced: a process cannot close the pane it runs in, so during a
mastership transfer the incoming seat owns that close and runs
`herdr_pane close <pane>` on the outgoing seat's pane. The exception covers
that pane and nothing else - worker panes you did not spawn, tabs, and
workspaces still wait for the user's word. The transfer procedure, including
when it is worth its cost, is in the subagent-orchestration skill.

## Panes: raw terminal control

`herdr_pane` targets opaque pane IDs and deliberately does not validate
agent identity or interpret agent lifecycle. Use it for shells, tests,
servers, builds, logs, and other ordinary processes.

- `run` submits a command atomically with Enter; `send_text` types literal
  text without pressing Enter; `send_keys` writes logical terminal keys
  (`esc`, `enter`, `ctrl+c`, ...).
- On `pi-herdr` 0.4.1, `run`, `send_text` and `send_keys` all call `herdr pane ...`
  through the exit-code-only CLI wrapper (not the JSON-parsing wrapper) and return
  cleanly (`Submitted command...`, `Sent ...`). Only read/get/wait_output paths
  parse JSON stdout. If an older wrapper ever surfaces `Expected JSON output from
herdr pane ...` after a landed write, treat that error as indeterminate - read
  the pane and confirm what actually landed before any recovery send.
- `wait_output` searches the selected snapshot immediately - output that
  already exists can match without waiting. Use a literal `match` or a Rust
  `regex`; omit `timeout` for an indefinite wait.
- Read sources: `visible` (rendered viewport), `recent` (rendered output
  with soft wraps), `recent-unwrapped` (soft wraps joined - prefer for logs
  and transcripts), `detection` (bottom-buffer snapshot used for agent
  detection). Use `format: ansi` only when styling is evidence.
- Reads are truncated (about 2000 lines / 50KB). Increasing `--lines` cannot
  recover alternate-screen content (full-screen UIs); if a completed
  response is not in scrollback, ask the process to write its full output to
  a file in a temp directory and read that file instead.
- `--lines` is unreliable on recent and recent-unwrapped reads: the CLI can
  return an empty snapshot with a clean exit even when scrollback holds the
  content (visible reads with `--lines` return normally). Omit `--lines` for
  recent sources or switch to `--source visible`; `wait_output` with
  `--lines` can likewise miss matches the same command without it finds.
- The pane running the current agent process refuses to close itself.

## Agents: lifecycle control

`herdr_agent` drives a recognized coding agent in an existing pane. Use
`prompt`, `wait` and `read` for lifecycle work. One measured exception on pi
TUI: pressing Enter to submit the composer goes through raw pane `herdr_pane`
`send_keys`, never `herdr_agent` `send_keys` (see "Verify staged, then fire").

- **Targets** are a unique live agent name or the pane ID currently hosting
  that agent - never terminal IDs or bare agent-kind labels. Names must
  match `[a-z][a-z0-9_-]{0,31}`, be unique among live agents, and follow the
  pane's current occupant; a name is cleared when the agent exits or is
  released.
- **Names do not survive a server restart.** They live in the herdr server's
  memory, so restored panes come back nameless and a name-targeted call answers
  `agent target X not found` while the same pane hosts a live agent (observed
  2026-09-20 after a machine-sleep restart). Keep your own registry (worker id →
  pane id), and after any restart target panes by ID. Read `not found` as "the
  name is gone", never as "the worker is gone".
- **Naming discipline**: encode wave + role in the name (a wave tag plus the pane's role); never reuse a live
  agent's name; a replacement worker gets a fresh name, not the dead one's; the tool clears the
  name on exit - do not re-register it for a different agent.
- **Lifecycle states**: `working`, `blocked`, `done`, `idle`, `unknown`.
  `prompt` and `wait` default to the first settled `idle`, `done`, or
  `blocked` state - that default is enough for normal helper work; do not
  restate it with `until`.
- **Dispatch is fire-and-forget**: pass `wait: false` whenever you prompt an
  agent you will babysit (timers plus `get` checks). The default `wait: true`
  blocks the calling turn until the agent settles - on a long run that is the
  whole run - and a timed-out wait does NOT mean the prompt failed; check `get`
  before re-sending. Only prompt with the default when blocking is the intent.
  (Observed 2026-10-09: a helper that had read only the native `herdr` docs
  omitted `wait:false` and hung its dispatcher; the native `herdr` skill can be
  model-disabled, leaving this skill as the operating surface.)
- `idle` means ready for input with the tab seen in the focused UI; `done`
  is the same underlying readiness after unseen background work finishes.
  Focusing the tab (or targeting the pane/agent) marks it seen; CLI reads do
  not. `blocked` means an approval or question UI was recognized - inspect
  with `get`/`read` before sending input. `unknown` means an agent is
  present but unclassified: uncertain, never completed.
- `send_keys` validates all keys before writing any bytes. On pi TUI its Enter
  does NOT submit the composer (it inserts a newline or is swallowed; verified
  2026-12-26 on herdr 0.9.3). Use `herdr_pane` `send_keys` on the pane ID to submit.

## Field procedures (orchestrator-proven)

### Fresh restart beats nudge-resume

When a worker agent keeps dying to provider errors (repeated kills,
balance/auth failures, transport resets), stop nudging the broken agent.
Start a fresh agent in a fresh pane and hand it a compact resume prompt:
what the task was, what is done, where the artifacts are. Nudge-resume
stacks retries on a session whose context may already be poisoned; a fresh
agent costs one pane and inherits a clean state.

### Verify staged, then fire

Before pressing Enter on a prompt you did not just stage yourself, confirm the
text actually staged in the target pane - read the pane and look for your
prompt text sitting in an idle input area. A blind Enter can submit a stale,
partial, or foreign line. `send_text` stages without Enter.

On herdr 0.9.3, `herdr_agent` `prompt` with `wait: false` does NOT reliably fire
either: it can leave the whole prompt staged in the composer and still return
`Prompt submitted`. And pi's TUI truncates long prompt pastes (observed around
1022 characters, sometimes left staged without firing). So for interactive pi
workers, never paste a multi-kilobyte brief into the TUI: write the brief to a
file, pass a short pointer prompt (at most about 900 characters) naming that
file, then send Enter on the pane channel.

Verified interactive sequence (2026-12-26, herdr 0.9.3):

1. Wait for TUI boot to finish loading extensions before prompting:
   `herdr_agent` `action: "wait"`, `target: "<paneId>"`, `until: ["idle"]`,
   `timeout: 90000`. Target by pane ID when the agent name is not learned yet
   (name lookup can answer `agent target X not found` on a fresh pane).
2. `herdr_agent` `action: "prompt"`, `target: "<paneId>"`, `wait: false`, with
   the short pointer prompt. It returns `Prompt submitted` even while the text
   only sits in the editor.
3. AFTER the `prompt` call has returned (sequentially, never in the same
   parallel tool batch), send ONE `herdr_pane` call: `action: "send_keys"`,
   `pane: "<paneId>"`, `keys: ["enter"]`. Use pane-level `herdr_pane` for Enter:
   `herdr_agent` `send_keys` (`herdr agent send-keys`) does NOT submit pi's
   composer on this build.
4. Confirm ground truth: the worker session `.jsonl` under
   `~/.pi/agent/sessions/--<cwd-slug>--/` contains the prompt text as a user turn
   AND grows with assistant/tool entries, or `herdr_pane` `read` shows a
   `Working` spinner. Right after raw pane Enter, `herdr_agent` `get` / `list`
   can report a stale `idle` for several seconds because raw pane keys bypass
   herdr's agent-prompt hook - never treat that lone `idle` as failure and never
   send a second Enter on it.

### Staged-not-fire: the post-prompt recovery default

A `prompt` (or `run`) sometimes only STAGES the text: wait reports "no observed state change
within 5000ms", the state_change_seq is frozen, the agent stays idle. The prompt is sitting in
the input area, unfired. Confirmed repeatedly across worker and orchestrator panes, including
an orchestrator's own receive path.

On herdr 0.9.3 (re-confirmed 2026-12-26), the `agent prompt` submission hardening (#3506,
#3685, #2788) applies only to prompts with `wait` truthy: the CLI requires observed
working/blocked activity only with `--wait`, and an approval or question dialog rejects
with `agent_blocked` before any text is sent. With `wait: false`, which braid's
`dispatch-guard` forces on dispatches, `herdr_agent prompt` returned `Prompt submitted`
success immediately while leaving the text in the target's input editor. Five
concurrent pi workers dispatched in parallel sat unfired for about seven minutes at 0.0%
context, with no session `.jsonl` written to disk. Pi writes the session `.jsonl` when the
first turn starts (its filename timestamp is the process boot time), and the footer's
`active` text is a braid extension status badge, not a turn-running indicator.

`dispatch-guard`'s `tool_result` device observes and warns, and NEVER sends keys
(auto-Enter was removed 2026-12-26: agent-level `send-keys` does not submit pi's
composer, blind Enter can fire foreign text, and stale `idle` after a real Enter
induced duplicate keys). After a `herdr_agent prompt` with `wait: false` it probes
`herdr agent get` plus the session file mtime at about 4s and 9s. A `working` state
or a fresh session write (on any state other than `blocked`) appends `turn confirmed
running`. Still `idle` with no fresh write after both probes appends a `WARNING
prompt not confirmed running ... no keys sent` line with the pane-level Enter steps,
writes one `{ unfired: { target, state } }` custom entry and raises one `warning`
notify. `done`, `blocked` and `unknown` get a warning naming the state, also with no
keys.

Recovery, in order:

1. Do NOT re-prompt - a re-prompt stacks a second message on top of the staged one.
2. Verify by ground truth first, not a lone `get` label: the session `.jsonl` has
   your prompt user turn and is growing, `herdr_pane` `read` shows `Working`, or
   `node scripts/workers.mjs` (repo path
   `packages/core/scripts/workers.mjs`) shows no `NOT-FIRED` flag and
   `check-dispatch.mjs` passes.
3. If still unfired, read the pane screen and confirm YOUR prompt text is sitting
   in an idle input box (not a dialog, not foreign text, not mid-boot). Then send
   ONE pane-level Enter: `herdr_pane` `action: "send_keys"`, `pane: "<paneId>"`,
   `keys: ["enter"]`. Never `herdr_agent` `send_keys` for Enter.
4. Re-check the session `.jsonl` user turn / growing entries or the `Working`
   spinner after ~5-15s. Do not judge by an immediate `herdr_agent get` `idle`.

The CLI's stall error names the observed status and the frozen
state_change_seq but not the pane, and the submitted text may still be
staged in the input area - which is why a successful prompt result alone is
never proof of execution; confirm with a session write or a settled wait.

Treat this as the default follow-up after every prompt timeout, not an edge case.

### False done: lifecycle 'done' is not work done

A turn aborted by a provider error (WAF 403, empty response) settles the lifecycle to `done`
with zero work done and zero deliverables. Worst observed: an agent reported done 3× in a row
with spend frozen at $0.009.

Every checkpoint verifies:

- spend delta since the last checkpoint (pane read),
- deliverable existence on disk (`ls`),
- git status, for implementation waves.

Lifecycle status alone is never evidence of progress.

### Liveness under fragile windows (provider instability)

- After ANY early death, run a SHORT liveness timer (240s), not the normal 900s babysit -
  early death needs early detection.
- Liveness check, in order: (1) the worker's session file - last entry timestamp, `stopReason`,
  `errorMessage`; (2) pane read (`recent-unwrapped`) - spend growth = alive, frozen spend with
  403 fragments in the tail suggests death. After a restart the pane's counters and lifecycle
  state are RESTORED, not live, so frozen spend alone proves nothing. Do not wait for lifecycle
  states.
- Two deaths in the same session: test session-poisoning with a FRESH pane, fresh session, and a
  neutral prompt (no error vocabulary). If the fresh session also dies after several clean
  turns, the cause is key/pool-level, not history-level.
- Cooldown relaunches: 10 min between attempts. If death repeats after cooldown, the flag is
  persistent - STOP retrying (each retry costs a turn and pollutes logs), defer the wave,
  escalate the diagnosis.
- During an active provider flag: NO NEW WORKERS - fresh sessions draw from the shared key pool.
  Worker-dependent queue freezes; orchestrator-native work continues.

### Stall-check order: the transcript is the oracle, not the pane

Observed 2026-09-20: a pane reported `working` after a machine-sleep restart; the orchestrator
read its frozen spend counters as a dead stream, sent Escape, and aborted a LIVE resuming turn
(the transcript then showed `stopReason: "aborted"`, and the worker needed a re-prompt). The
`working` state was restored state from before the restart - the run it belonged to had died the
evening before with a provider error.

Before Escape, in order:

1. Read the worker's session file: the last entry's timestamp and the last assistant entry's
   `stopReason` / `errorMessage`. An entry landing within the last minutes = live; a tail that
   has not moved across the gap = terminal.
2. A frozen context/spend counter is NOT a stall criterion - counters are restored with the
   session and cannot distinguish a live turn from a dead one.
3. Text sitting in the input area is a staged-prompt problem (see above), not a stall.
4. Escape only when the transcript shows a terminal state AND nothing new for the full timeout.
   Prefer a steer or a fresh restart over Escape: Escape destroys in-flight reasoning.
5. **Escape is the right tool for a frozen maintenance phase, not for a turn.** A pane stuck at
   `Auto-compacting...` (or any similar braid maintenance phase) with byte-identical counters and
   cost across two checks minutes apart, and a transcript that has not moved, is a stalled
   compaction: its summarizer stream died and nothing will retry. Pressing Escape there cancels the
   maintenance phase only and the agent resumes immediately - observed 2026-09-20, where a worker
   that had been frozen for 25 minutes was writing again within seconds of the cancel. Two checks
   minutes apart are what separate this from a genuinely slow phase; one sample proves nothing.

### Babysit cadence (timer tool)

- Normal research/impl worker: 900s cadence, `tag` = wave/worker id, count-bounded (max 8 fires,
  then re-arm manually). Cancel the timer explicitly when the wave closes - a stale babysit
  fired twice after its wave closed once already.
- Early-death risk: 240s liveness first, then 900s cadence once spend grows.
- Content per fire: pane read (spend/state), deliverable ls, ONE Telegram line to the owner.

### Workspace-per-project

All wave workers live in one Herdr workspace, cwd = the project root; deliverables go to the
orchestrator-owned docs repo; the git tree stays untouched (git status empty verified at every
close). If a file turns up dirty, verify before blaming a worker: auto-mechanics (e.g. a
doc-status manifest) can dirty a file on their own - git restore if stale.

### Pane hygiene when coordinated work finishes

When a batch of delegated work completes: collect final outputs first
(reads survive a close, in-flight state does not), then have idle agents
exit, close the panes you created, and consolidate the tab back to what the
user had. Leave the user's own focus pane untouched. An orphaned agent
left running holds a name, a pane, and possibly a bill.

## Relation to the other surfaces

- The one-line per-tool guidance in the prompt (ownership-priority renderer)
  is the always-visible form; this skill is the on-demand deep form.
- `herdr_layout` results are the single source of topology truth; everything
  else takes IDs from there.
- Orchestration-level concerns (spawn patterns, worker lifecycles, mastership
  transfer, context handoff between agents) live in the subagent-orchestration
  skill; this file only covers the terminal topology underneath them.
