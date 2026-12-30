---
name: subagent-orchestration
description: "Use when coordinating multi-agent work: spawn workers, manage lifecycles, signal between agents, transfer context, handle errors, and cascade to fresh sessions. Covers both orchestrator and worker roles - an orchestrator is a subagent that owns coordination; every subagent orchestrates its own tools."
triggers:
  - "spawn a worker"
  - "spawn workers"
  - "multi-agent"
  - "mastership transfer"
  - "context handoff"
validated: 2026-08-16
verdict: KEEP
---

# Subagent Orchestration

## Role & Identity

Two roles, one skill:

- **Orchestrator** - coordinates other agents. Spawns workers, assigns tasks, reviews results, manages lifecycles. Never executes work outside its own CWD.
- **Worker** - executes tasks in its CWD. Receives a task description, produces results, signals completion. Does not coordinate other agents.

An orchestrator is a subagent that owns coordination responsibility. Every subagent implicitly orchestrates its own tool calls. The distinction is a responsibility boundary, not a different kind of agent.

## CWD & Workspace Discipline

### Why the orchestrator's process CWD should be `<orchestrator-cwd>`

Pi's runtime directory is `~/.pi/agent/` - that's where `PI_CODING_AGENT_DIR` points, where `settings.json` and `auth.json` live. Pi finds its config via this env var, not via CWD. The orchestrator can start from any directory without breaking pi's runtime.

The orchestrator's **process CWD** should be `<orchestrator-cwd>` - the dedicated workspace. This enforces the boundary by default: all artifacts naturally land in the workspace, not in pi's runtime root. No discipline required.

**Start the orchestrator:**

```
herdr action=pane_split cwd=<orchestrator-cwd> label=orchestrator
herdr action=run pane=<pane> command="pi"
```

This separates pi's runtime config (found via `PI_CODING_AGENT_DIR` at `~/.pi/agent/`) from the orchestrator's working data (at `<orchestrator-cwd>`).

### Workspace-Level Isolation

Each major task domain gets its own herdr workspace. This provides full isolation: independent terminal session, independent CWD, clean lifecycle management.

| Scope          | Workspace              | Process CWD          | Purpose                             |
| -------------- | ---------------------- | -------------------- | ----------------------------------- |
| Orchestration  | Orchestrator workspace | `<orchestrator-cwd>` | Coordinate agents, manage lifecycle |
| Extension host | Repo workspace         | `<repo-dir>`         | Extension/dev work in that repo     |
| Skills/content | Skills workspace       | `<skills-repo-dir>`  | Content-only skill pack edits       |

**Rule:** Never spawn a worker in a pane within the same workspace if the task spans a different domain. Use a separate workspace with its own CWD.

### Worker CWD Must Match Task Scope

A worker's CWD determines what it can reach. A worker in `~/.pi/agent/` cannot stat project source files without path gymnastics. Always spawn workers in the project whose scope matches the task:

| Task                                | Worker CWD           |
| ----------------------------------- | -------------------- |
| Orchestration (coordinating agents) | `<orchestrator-cwd>` |
| Code changes in a repo              | `<repo-dir>`         |
| Skills/content changes              | `<skills-repo-dir>`  |
| Researching your extension host     | `<repo-dir>`         |
| Session management research         | `<repo-dir>`         |
| Fire-and-forget extraction          | Target project's CWD |
| Pi settings/config work             | `~/.pi/agent/`       |

## Context-Transfer Docs

When transferring context between agents, write documentation to disk rather than composing giant inline prompts. This produces a durable artifact that survives session boundaries.

Pattern:

1. Write a context document to a well-known path (e.g., `context/<slug>.md`)
2. The receiving agent reads the document
3. The document serves as the shared understanding between agents

This is preferred over inline context because documents survive session compaction and agent restarts, can be referenced by multiple agents, and are inspectable/editable.

## Spawning Subagents

Three methods, depending on the task type:

### Method 1: orchestrate tool (preferred for git code changes)

Uses the built-in `orchestrate` tool for code-modification tasks in git repos. Handles branch creation, file locking, and merge verification:

```
1. Determine the task, target files, and repo
2. orchestrate action=spawn-worker workerId=<id> slug=<kebab-task> files=[<file-paths>]
   — Creates branch worker/<id>/<slug> and locks the files
3. Launch it in its own pane, marked as a worker, with the commands the spawn result prints:
   herdr action=pane_split cwd=<repo-dir>, then
   herdr action=run pane=<pane> command="export BRAID_SESSION_ROLE=worker", then
   herdr_agent start <name> --kind pi --pane <pane>
4. The worker checks out the branch, makes changes, commits, signals completion
5. orchestrate action=verify-and-merge workerId=<id> branch=worker/<id>/<slug>
   — Reads the diff, prompts for verification, squash-merges to main
6. orchestrate action=release-locks workerId=<id>
```

**Lock-only mode**: When CWD is not a git repo, orchestrate falls back to lock-only coordination. Use herdr for task handoff.

### Method 2: herdr TUI mode (default: for ongoing orchestration)

```
1. Create pane: herdr action=pane_split cwd=<target> label=worker-<task>
2. Export the role marker in that pane's shell: herdr action=run pane=<worker> command="export BRAID_SESSION_ROLE=worker"
3. Start TUI pi from that shell, through the agent channel: herdr_agent start <name> --kind pi --pane <worker>
4. Wait for pi to render its prompt, then give the task:
   herdr action=send pane=<worker> text="[agent:orchestrator→worker] <task>"
```

TUI mode supports multi-turn signaling, revision feedback, and ongoing control.
The worker signals completion back via `herdr send`.

### Method 3: herdr JSON mode (alternative: for fire-and-forget extraction)

```
1. Create pane: herdr action=pane_split cwd=<target> label=worker-<task>
2. Start pi: herdr action=run pane=<worker> command="BRAID_SESSION_ROLE=worker pi --mode json '<task>' 2>/dev/null"
3. Read output: herdr action=read pane=<worker> source=recent
```

JSON mode exits after one turn. Use for simple extraction where you don't need ongoing control.
It carries the marker as a command prefix because there is no agent entry to inherit an export
through: the process is gone when the turn ends.

**CRITICAL: `pane_split` creates a SHELL, not an agent.** You MUST `herdr action=run` to start pi inside the pane. `herdr action=send` is for signaling between already-running agents - it does NOT start a task. Use `herdr action=run` to start, then `herdr send` to signal.

**Mark every worker launch.** The marker goes into the environment the agent process is exec'd
with, so it has to be set before the agent starts:

```
herdr action=run pane=<worker> command="export BRAID_SESSION_ROLE=worker"
herdr_agent start <name> --kind pi --pane <worker>
```

`herdr agent start` has `--kind`, `--pane`, `--timeout` and trailing agent arguments, no env
option, so the export is the only way to give the agent the marker and keep it in the agent
registry (lifecycle states, prompts, reads). A launch that is not driven through the agent CLI
carries the marker as a command prefix instead, `command="BRAID_SESSION_ROLE=worker pi"`: the
same environment, and no agent entry to babysit through. An unmarked worker is a seat to every
extension that reads the marker: it registers the outbound surfaces a seat owns, the Telegram
channel among them, so it can message the owner with the seat's own bot token and can try to
take the getUpdates singleton the seat is polling.

### Interactive mode (visible Herdr pane)

Use `subagent` with `interactive: true` to start a real interactive pi TUI agent in a visible Herdr pane instead of the headless runner. Requires a Herdr session (`HERDR_ENV=1`). The tool splits the caller pane `right` (default) or `down`, or opens a new `tab`; pass `layout`, `focus: true`, and `name` when needed. The pane starts with `BRAID_SESSION_ROLE=worker` and the lean providers runner, then submits `task` without waiting (`wait: true` waits for settlement). It returns `task_id`, `pane_id`, and `agent_name`.

Drive the pane with `subagent_control`:

- `list`: interactive tasks merged with `herdr agent list` states.
- `status`: current pane, name, state and title for `task_id`.
- `prompt`: send a follow-up message (`text`); add `wait: true`, `until`, and `timeout_ms` to wait for settlement.
- `wait`: wait for a lifecycle state (`until`, `timeout_ms`).
- `read`: read terminal output (`source` default `recent-unwrapped`, `lines`, `format`).
- `keys`: send terminal keys (`["esc"]`, `["ctrl+c"]`).
- `focus`, `rename` (`text` is the new name), `close`.

Use interactive mode when a human should watch the agent work, or when a task needs multi-turn steering, inspection, or terminal key input. Use background headless (`background: true`) for fire-and-forget work, and foreground headless for one distilled result. Interactive panes are visible terminals: `/reload` keeps their records, and session shutdown leaves them open. `close` refuses the caller pane.

### Which to use

| Situation                               | Method                         |
| --------------------------------------- | ------------------------------ |
| Editing source files in a git repo      | orchestrate spawn-worker       |
| Ongoing orchestration, multi-turn tasks | herdr TUI + send               |
| Fire-and-forget extraction, one-shot    | herdr JSON mode                |
| Non-git directory tasks                 | herdr or orchestrate lock-only |

## Task Prompt Guidelines

Workers start from scratch - the task prompt is their entire context. Write accordingly.

**Good task prompt** - specific, scoped, has clear done condition:

```
Analyze src/auth/login.ts for security vulnerabilities.
For each finding: file, line, OWASP category, severity, suggested fix.
Format as a markdown table.
```

**Bad task prompt** - vague, unbounded:

```
Look at the auth code and tell me if anything is wrong.
```

**Structuring tips:**

- State the exact files or paths to examine
- Define the output format
- Set scope boundaries ("do not modify files", "read-only analysis")
- Include verification commands the worker should run
- For file modification tasks: include exact search/replace strings

## Error Handling

### Stop on first provider error

If a worker encounters a provider error, **stop immediately**. Do NOT retry the same provider/model. Do NOT switch providers silently. Signal the orchestrator.

**Errors that mean STOP:**

- **403 quota** - No quota on this provider/model. Stop.
- **400 bad request** - Provider misconfiguration. Stop.
- **Stream ended without finish_reason** - Provider stream corruption. Stop.
- **Any unknown LLM error** - Stop and signal.

**Signal format:**

```
herdr send pane=<orchestrator-pane> text="[agent:worker→orchestrator] ERROR: <error-type>. <error-message>. Model: <model>. Provider: <provider>."
```

**Orchestrator action on error:**

- Check if other providers have quota
- If none, notify the user
- If another provider works, re-spawn the worker with the new provider
- Never let a worker retry indefinitely on the same error

### Loop guardrails

Small/cheap models can enter infinite think/respond loops. Detect and halt:

- **Repeat output** ≥3 turns (same content/hash) → stop
- **Max-token limit** error ≥2 turns → stop
- **Thinking without a tool call** while context grows for ≥N turns → stop

On detection: stop all work, signal orchestrator with `LOOP_DETECTED`. Orchestrator may: lower the `thinking` level, switch to a different cheap model, escalate to a stronger model for one corrective turn, or branch to a fresh session. **Never retry the same loop.**

## Worker Review

When a worker signals completion, review critically before closing the pane.

### Review procedure

1. **Read the pane output** - `herdr action=read pane=<worker-pane> source=visible` (or `source=recent` for JSON mode after `wait_agent`)
2. **Verify claims** - Check git diff, run grep for key patterns, confirm unchanged files are untouched
3. **Check side effects** - No stale processes, no unintended file modifications
4. **Assess quality** - Does the output meet the original task requirements?

### Decision outcomes

- **APPROVED** - `herdr action=send pane=<worker-pane> text="[agent:orchestrator→worker] APPROVED. Close your pane."` Then close the worker pane and capture knowledge to memory.
- **REVISION** - `herdr action=send pane=<worker-pane> text="[agent:orchestrator→worker] REVISION: <specific feedback>."` Set a timer to check back.
- **REJECTED** - If the output fails the task: send rejection and close the pane manually.

### Failure modes

- **Worker does not respond**: orchestrator checks timer, closes pane after timeout.
- **Worker crashes mid-task**: orchestrator detects via `agent_get` status change, spawns replacement.
- **Orchestrator is busy**: worker retries signal with backoff (max 3, 60s apart), then writes results to a well-known path.

### Gate evidence rows and the population stamp

`close-worker` takes `gates` as `{cmd, exit}` rows, one per gate the wave ran. A gate whose
subject is a file or row population records what it scanned, and at which revision, as an
optional `stamp` on its row:

```json
{
  "cmd": "node scripts/check-placement.mjs --strict",
  "exit": 0,
  "stamp": "scanned 914 files at <revision>"
}
```

`n` is a non-negative integer, `unit` one lowercase word (`files`, `rows`, `cases`, `lines`),
and `revision` a 7-to-40-char hex sha or a ref name. `check-result` warns; it does not fail
when a row whose command carries a walk, list or count verb (`ls`, `find`, `fd`, `git ls-files`,
`wc`, `rg`, `grep`) carries no stamp or an unreadable one.

`verify-and-merge` reads the close's stamped `files` rows and compares each number against that
revision's tracked-entry census. A recorded number below the census refuses the merge and names
the delta: the gate certified fewer files than the commit carries, which is what a run before
`git add` looks like. Re-run the gate on the staged tree and re-issue the close. A close with no
stamped `files` row prints `no recorded population` and merges.

| Setting                                      | Default  | Effect                                                                                                                                       | Read cadence                                       |
| -------------------------------------------- | -------- | -------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| `braid.orchestrator.closeGateWellFormedness` | `shadow` | `shadow` logs invalid `{cmd, exit}` rows and allows close; `enforce` refuses an invalid row; `off` skips validation. Commands are not rerun. | Re-read at use time on every `close-worker` close. |

### Claim verifiers and the instrument-capability warn

Each claim's `verified_by` is read against a small registry of instrument shapes: search and <!-- doc-ref-exempt: seat-side result-block field; the parser lives in the orchestrator seat, not this repo -->
count verbs (`grep`, `rg`, `wc`, `count`, `hits`), artifact citations (a report, a readme, a
description), execution verbs (`boot`, `install`, `exit`, `suite`), content verbs (`read`,
`measured`, `bytes`, `entries`), and enumeration instruments (`git ls-files`, an AST or
type-aware census, a suite run, a row count). The claim's wording is read against the property
class it asserts, and `check-result` warns; it does not fail, when the pair cannot observe
what the claim asserts:

- a coverage or elimination claim ("gone", "no remaining", "every reader") grounded on a
  search or count verb with no census named;
- a content claim grounded only on an artifact citation (a description is not the content);
- a classification claim ("only", "private", "leak") grounded on a bare count with no
  decomposition named.

The warn names the census shape it wants (`git ls-files`, an AST or type-aware census, a suite
run, or an explicit row count) and the counter line `claim-capability: k/n checked, m warn(s)`
reports the share. The tier is warn-only: a mismatched pair leaves the block valid and the exit
code unchanged. A verifier the registry cannot classify is left to the seat's re-derivation.

## Completion Signal

### For orchestrate-spawned workers

You are on a branch with locked files. Lifecycle:

1. Make changes to locked files
2. For any file outside your booked `files`, call `orchestrate action=lock-files` first; if the request is refused, do not edit that file
3. Commit: `git add <files> && git commit -m "<task>: summary"`
4. Orchestrator calls `verify-and-merge` to review and merge
5. Branch is deleted and locks released - no need to signal or close

### For herdr-spawned workers

Signal the orchestrator:

```
herdr send pane=<orchestrator-pane> text="[agent:worker→orchestrator] TASK COMPLETE: <brief-summary>. Ready for review."
```

Do NOT close your pane. Wait for the orchestrator's response (APPROVED → close, REVISION → fix and re-signal).

## Context Hygiene

braid ships a context-manager: `context_navigate` (tag / checkout) and `context_compress` (archive / deep_clean). pi's default compaction is destructive and can hit `Maximum call stack size exceeded` past ~70% context.

### Budget guardrail

Enforce a HARD context budget BEFORE degradation begins. Mistakes and loop-risk rise sharply at ~75–100k tokens, independent of window size.

**Trigger (absolute, not %):** when `context_inspect` reports **>80k tokens** OR **>35% of the window** (whichever comes first). `context_inspect` ships deferred: if it is not in your active set, find it with `tool_search` first:

1. `context_navigate action=tag name="pre-archive-<n>"` - mark your position
2. `context_compress action=archive topic="<task>"` - archive everything before the tag
3. If still >70%: `context_compress action=deep_clean`, then trigger Session Cascade

**Never** `context_compress action=compact` above 70% context - that is the recursive-compaction / `Maximum call stack size exceeded` path. Archive + checkout only.

Subagents are responsible for their own context hygiene. The orchestrator cannot reach into a subagent's window. If context is unhealthy and you cannot recover, STOP and signal the orchestrator for a handoff.

## Session Cascade

When context hits ~70% (or a Context Budget Guardrail archive still leaves you >70%), hand off to a fresh session instead of fighting bloat:

1. Write a handoff document with: current goal, open plan, worker status, context health, provider/model status, and skills active.
2. Spawn successor: `herdr action=pane_split cwd=<orchestrator-cwd> label=successor`

**Option A: JSON mode (one-shot handoff)**

```
herdr action=run pane=<successor> command="pi --mode json 'Read /path/to/handoff.md. Continue backlog.' 2>/dev/null"
```

Best for a single handoff task. Successor reads doc, processes, exits.

**Option B: TUI mode (ongoing orchestration)**

```
herdr action=run pane=<successor> command="pi"
herdr action=send pane=<successor> text="[agent:orchestrator→successor] Read /path/to/handoff.md. Continue backlog."
```

Best for a successor that will orchestrate subagents. TUI pi persists, accepts signaling, can spawn its own workers.

3. Transfer mastership: the self-transfer procedure below owns the detail. The short form: the
   successor closes the predecessor's pane with `herdr_pane close <predecessor-pane>` after
   verifying the predecessor's process is gone, because a process cannot close the pane it runs
   in, and the incoming seat owns that one close. The predecessor stands down by ending its turn.
4. The successor starts clean (no bloat) and reads the handoff.

This is a **pipeline, not a loop**: each session is a fresh stage. Never compact above 70% - cascade instead.

## Non-blocking Orchestration

Master never blocks on workers. Use timers for non-blocking monitoring:

1. Spawn worker
2. Set timer: `timer action=set delay_seconds=60 reason="check worker-X"`
3. Continue other work or return to user
4. When timer fires: check worker status, handle result
5. Repeat if worker needs more time

**A timer is set, and then the turn ends.** Set the timer for the next checkpoint, then yield with a text-only response - never loop `sleep` calls while waiting on a worker; the loop spins the turn and burns quota, and the timer's fire is the wake-up. When a suitable timer is already armed, yield at once rather than arming a duplicate. `sleep` is for a single short pause mid-operation only.

### Wake-up discrimination

Timers fire with `triggerTurn: true`. Distinguish:

- **Timer fire**: system wake-up. Check the timer reason, re-read scratchpad, continue pending work.
- **User message**: actual user input. Respond normally.

When woken by a timer: do not assume the user replied. Re-read the scratchpad, check what was pending, and continue without user interaction.

## Workspace Hygiene

### One workspace per project

Each project gets exactly one workspace. Do not create duplicate workspaces.

### Clear pane naming

- `orchestrator` - the coordinating agent
- `worker-<task>` - worker panes named after their task
- `successor` - replacement orchestrator panes

### Close stale agents

When an agent finishes, close its pane. List panes with `herdr action=list`, inspect older ones, close agents that are no longer needed. Kill orphaned processes spawned by now-closed agents.

## Subagent Hygiene

Subagents (workers) are ephemeral - they should be created, do work, and be cleaned up. Stale subagents accumulate as open panes, locked files, abandoned branches, and orphaned processes. Systematic hygiene prevents this.

### Fleet status at a glance

The fleet-status script ships in the pi-braid package at `scripts/workers.mjs` (in a repo
checkout the same file is `packages/core/scripts/workers.mjs`). Run it from the package root
(`packages/core` in this repo; the installed package directory otherwise). It answers "what is
every worker doing, and is anything wrong with it" in one call, from evidence rather than from
the registry's own claim about itself:

```bash
node scripts/workers.mjs                # live workers in the cwd's registry
node scripts/workers.mjs <id> <id>      # only these
node scripts/workers.mjs --all          # include closed
node scripts/workers.mjs --repo <path>  # another repo's registry
node scripts/workers.mjs --json         # machine-readable
node scripts/workers.mjs --stale 30     # age at which 'working' is flagged (default 15m)
```

One row per worker: session age, event count, commits ahead, dirty count, deliverable size. Four sources
back the row, none trustworthy alone: the registry is only the _claim_, session mtime proves motion,
git proves commits and dirty state, the filesystem proves the deliverable exists. The registry reports
`working` long after a pane has died, and `admitted` for a worker that has been running for an hour.

The flags name the failure modes worth acting on:

| Flag                 | Means                                                                | Do                                                                                                                                                           |
| -------------------- | -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `NOT-FIRED`          | session has <3 events; the prompt is staged, not running             | Read pane screen to confirm staged text and idle input, then one `herdr_pane` `send_keys` `keys: ["enter"]` on the pane ID (never `herdr_agent` `send_keys`) |
| `STALE>Nm`           | status says working, no session write in N minutes                   | poll the pane - it may have stalled                                                                                                                          |
| `REPORT-READY`       | deliverable is on disk                                               | run `check-result.mjs`, then read it                                                                                                                         |
| `FALSE-DONE`         | closed, with a deliverable that does not exist                       | reopen; the result block was untrue                                                                                                                          |
| `UNVERIFIABLE`       | no session path recorded in the registry; the row cannot be verified | register the worker session (`update-worker workerSession`) or read the pane; the row is printed but never counted live                                      |
| `NO-SESSION`         | a session path is recorded but the file is absent (live row)         | find the worker's session file or check the pane                                                                                                             |
| `SESSION-UNREADABLE` | the session file exists but cannot be read                           | check the file's permissions; the row is not a proven live worker                                                                                            |

After ANY batch of `herdr_agent prompt` with `wait: false`, run the fleet-status script BEFORE
ending the dispatch turn and require no `NOT-FIRED` and no missing-session rows. On herdr 0.9.3
`wait: false` can return `Prompt submitted` with the text still staged in the target's input
editor; `Prompt submitted` is not a turn-start witness, and pi only writes the session `.jsonl`
when the first turn starts. Prefer short pointer prompts (at most about 900 characters naming a
brief file on disk, never a multi-kilobyte TUI paste) followed AFTER the `prompt` call returns
by one pane-level Enter (`herdr_pane` `action: "send_keys"`, `pane: "<paneId>"`, `keys: ["enter"]`).
`herdr_agent` `send_keys` does NOT submit pi's composer on this build. Never re-prompt a staged
worker, and never send a blind Enter: read the pane screen to confirm your prompt text sits in an
idle input box first. Right after raw pane Enter, `herdr_agent` `get` can report a stale `idle`
for several seconds, so verify on the session `.jsonl` (prompt user turn plus growing entries) or
a `Working` spinner from `herdr_pane` `read`, never on one `idle` label. The `dispatch-guard`
extension probes a fire-and-forget target from `tool_result` at about 4s and 9s and NEVER sends
keys: it appends `turn confirmed running`, or a `WARNING ... no keys sent` line plus an `unfired`
entry and a `warning` notify when still `idle` with no fresh session write.

Do not build this check by hand per worker. A hand-rolled loop pairs a session path with a worker id
by hand and drifts silently when either changes; this reads the pairing from the registry and
verifies each half against its own source.

### Periodic sweep

At regular intervals (every few turns, or when spawning new work), check for stale subagents:

1. **List all panes** - `herdr action=list` (or check output from `herdr workspace_list / tab_list`)
2. **Inspect each pane** - For each pane that looks complete (long idle, exited to shell prompt, error message), read its visible content:
   `herdr action=read pane=<id> source=visible`
3. **Close completed panes** - If a worker signaled completion and was approved, or crashed and was not restarted:
   `herdr_pane close <pane>`
4. **Close error-state panes** - If a pane shows a provider error or retry loop with no recovery path, close it rather than leaving it spinning.

### Lock cleanup

Crashed workers leave orphaned file locks. This blocks future workers from modifying the same files.

1. **List active locks** - `orchestrate action=list-locks`
2. **For each lock**: check if the owning worker pane is still alive. If not:
   `orchestrate action=release-locks workerId=<id>`
3. **Stale lock files** - If the orchestrate tool reports lock files in unexpected locations (e.g., wrong project dir), delete them manually:
   `rm <path-to-locks.json>`

### Branch cleanup

Worker branches accumulate in the repo. After a worker's changes are merged and the worker is closed:

```
git branch -d worker/<id>/<slug>
git push origin --delete worker/<id>/<slug>   # if previously pushed
```

Branches for workers that crashed or were replaced can be force-deleted:

```
git branch -D worker/<id>/<slug>
```

### Orphaned process cleanup

Pi agents that crash can leave orphaned Node.js processes. Detect via:

```
ps aux | grep 'node.*pi' | grep -v grep
```

Any process running in a closed pane's directory is likely orphaned. Kill with:

```
pkill -f 'node.*pi.*<pattern>'   # use cautiously
```

### Recommended cadence

| Situation                          | Action                                             |
| ---------------------------------- | -------------------------------------------------- |
| After every worker completion      | Close the pane, merge/release locks, delete branch |
| Before spawning a new worker       | Quick sweep: close stale panes, release locks      |
| When hitting "no more panes" limit | Full sweep: close all completed panes              |
| At session start                   | Check for stale locks from previous sessions       |
| Weekly or per-major-release        | Clean all merged worker branches                   |

## Mastership Transfer Protocol

### Chain

An agent that modifies code is never the agent that verifies it. The verifier is always a fresh session with the compiled changes.

```
Master → spawns Child → Child modifies code
  → Child spawns Grandchild (fresh session, latest release)
  → Grandchild: build, test, typecheck, verify
  → If pass: Grandchild closes Child, closes Master, takes over
  → If fail: Grandchild calls Child, Child fixes, respawns
```

### Safety valve

If the grandchild cannot verify, it calls the parent for help instead of propagating bad state.

### Parent-child link

The child must know the parent's pane ID to close it. The master passes its pane ID explicitly:

```
Master: "I am pane-abc. Your task is X. When done, close pane-abc."
```

Without this, the child cannot locate the parent to close it.

### Self-transfer: a seat hands mastership to a fresh successor

A running process keeps the module it booted with, so a fresh process is the only way to pick
up a newer build, a changed setting, or a new route order. The seat may hand over whenever that
is what the work needs; it does not wait for a crisis.

Reach for it when:

- a newer build exists than the one this process booted with (an adoption wave merged, or the
  owner published),
- settings or route order changed and the running process cannot see them,
- the seat is wedged, or its context is exhausted past recovery,
- the owner asks for it.

Not a first resort for a long session: a handover costs a boot, a re-derivation of every claim,
and a window in which neither seat fully owns the channel.

1. **Write the handoff and finish the turn's durable writes first.** Goal, live state (workers
   and their panes, open locks, branches), the queue with paths, and the traps this seat
   learned. After step 2 a prompt may be the last thing this seat does, so anything still only
   in context is lost.
2. **Spawn the successor in its own pane, on the newest installed build.** Dispatch the handoff
   prompt with `wait: false` and let it boot; the successor reads the handoff, re-derives its
   boot claims from instruments, and writes its boot report in its own pane, because the pane is
   the only channel between seats.
3. **Verify the boot claims from that pane.** Version and model, the session it opened, the
   skills and settings it loaded: a successor reporting a different build than the one you mean
   to hand over to has not picked up the change, and the transfer stops there.
4. **Release the channel, then stand down.** `telegram_poller` disable, write "CHANNEL IS FREE"
   into the successor's pane through a herdr call that passes `wait: false`, and end the turn with
   a text-only reply. After that the outgoing seat touches no channel, fleet, queue, repo or
   setting, and arms at most one timer to read the successor's pane.

**The trap, and what it costs.** Never end a handover with a `herdr_agent prompt` against the
successor's pane and the default `wait: true`. The default waits for the successor's lifecycle
to settle; a booting successor is working and does not settle, so the outgoing seat blocks
inside the call, never stands down, and the poller lock stays with a seat that has already
handed over. The successor's `telegram_poller` enable is then refused while a live foreign pid
holds that lock, and the inbound channel goes to a process that has stopped reading it.

The mirror rule, for the incoming side: a handoff message that arrives as a herdr-delivered
prompt is a blocked predecessor waiting on your lifecycle. Finish the durable writes of that
turn (lock read, journal, scratchpad) and end the turn with a text-only reply; the turn end is
what releases it, and holding your own turn open to wait for the predecessor blocks both seats.

**Who closes which pane.** The outgoing seat does not close its own pane, because a process
cannot close the pane it runs in. The successor closes it with `herdr_pane close <pane>` after
verifying the outgoing process is actually gone (the pid the poller lock named, or `ps`), since
a close against a live process destroys in-flight state. That one pane close is the whole of the
exception: the successor still does not close panes it did not inherit.

**The journal.** The transfer is two lines in the project journal, not a paragraph in the
handoff: an intention line before the successor is spawned (`node
packages/core/scripts/journal-append.mjs`), and an outcome line once the outgoing process is
gone, with the poller-lock read as its evidence (`node
packages/core/scripts/check-journal.mjs`). An intention with no outcome entry is an unfinished
handover, and the next seat treats the channel as contended until it reads otherwise.

## Next-Task Selection

After every `finalize`, decide what to do next. Do not guess - use this procedure:

1. **scratchpad** - Check open plan items. Are there incomplete tasks from the current plan?
2. **parking lot** - Check for deferred items, `await-feedback` crumbs, or blocked tasks.
3. **user priorities** - What did the user last ask for? Does anything remain unaddressed?
4. **memory** - `memory recall_search` for patterns, goals, or constraints related to the current project.
5. **project state** - Check the project directory for changes, errors, or signals.
6. **present options** - Offer the user a ranked list of next steps. Let them choose; do not self-assign without confirmation.

This procedure prevents autonomous drift. Always end with the user deciding.
