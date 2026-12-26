<!-- status: current -->

# Dispatch guard

A pi extension that makes `herdr_agent prompt` fire-and-forget: it rewrites `wait` to `false` before the call runs, records the rewrite, then probes the target from the tool result and warns if the turn never started. It never sends keys.

## Why it exists

`herdr_agent prompt` waits for the target agent's lifecycle to settle unless the call says otherwise, and a working agent does not settle. The dispatching turn then blocks inside the call until the target's whole run ends. The standing rule is to pass `wait: false`, and a timed-out wait does not mean the prompt failed, so the block buys nothing. This extension enforces the rule where it is decided rather than where it is remembered.

On herdr 0.9.3 the `agent prompt` hardening protects only prompts with `wait` truthy: with `wait: false`, `herdr_agent prompt` can return `Prompt submitted` success immediately while the prompt text sits unsubmitted in the target's input editor. Five concurrent pi workers dispatched in parallel sat unfired for about seven minutes at 0.0% context, with no session `.jsonl` written to disk. The probe on `tool_result` catches that state from evidence instead of trusting `Prompt submitted`.

## Why the guard never sends Enter

Earlier versions sent one `herdr agent send-keys <target> enter` automatically on a still-`idle` probe. That device was removed for three measured reasons (2026-12-26):

1. Agent-level `herdr agent send-keys` (`herdr_agent` `action: "send_keys"`) does not submit pi's TUI composer: it inserts a newline or is swallowed, so the agent stays idle and no session `.jsonl` is written. Only pane-level `herdr_pane` `send_keys` with `keys: ["enter"]` reaches pi's submit key on that build.
2. Sending Enter without reading the editor first is blind: a dialog, a stale line, or a turn that already started by other means can receive a stray newline or submit foreign text.
3. Right after a real pane-level Enter, `herdr agent get` can report a stale `idle` for several seconds (raw pane keys bypass herdr's agent-prompt hook). Treating that `idle` as failure sends a duplicate Enter and queues extra input.

So the guard only observes and reports. The human or seat model performs submission deliberately and verifies it on session evidence.

## Install

Project-scoped, beside the project's other local extensions:

```bash
cp -r examples/dispatch-guard <project>/.pi/extensions/dispatch-guard
```

Or point pi at the file from `settings.json`:

```jsonc
{ "extensions": ["file:/absolute/path/to/examples/dispatch-guard/index.ts"] }
```

Project-local `.pi/extensions` entries load once the project is trusted, and discovery reads one level deep, so `<project>/.pi/extensions/dispatch-guard/index.ts` is found as written. The guard arms for the whole project; a global install (`~/.pi/agent/extensions/`) arms every project. A new process or session picks it up.

The `package.json` beside the entry declares the module type, so node reads the TypeScript entry as ESM rather than reparsing it. It carries no `pi.extensions` field, which is what keeps pi's discovery on the `index.ts` path.

## What it does

| Call                                                   | Result                                                                        |
| ------------------------------------------------------ | ----------------------------------------------------------------------------- |
| `herdr_agent` `prompt`, `wait` absent                  | `tool_call`: executed with `wait: false`, line, record; `tool_result`: probes |
| `herdr_agent` `prompt`, `wait: true`                   | `tool_call`: executed with `wait: false`, line, record; `tool_result`: probes |
| `herdr_agent` `prompt`, `wait: false`                  | `tool_call`: untouched, no line, no record; `tool_result`: probes             |
| `herdr_agent` `prompt`, `wait: "settle"`               | untouched on both hooks: the escape hatch                                     |
| any other `herdr_agent` action, any other tool         | untouched, arguments identical; `tool_result` passthrough                     |
| failed result (`isError: true`), prompt without target | `tool_result` passthrough, no probes                                          |

The escape hatch exists for the rare caller that really means to block: a string is not a boolean, so `wait: "settle"` is not rewritten and its result is not probed. Note the boundary: the tool declares `wait` as a boolean, and pi validates arguments before any hook runs, so a model-issued string is refused there and never reaches the guard. The hatch matters to a caller that reaches the handler outside that validation.

### Verified prompt submission on pi TUI (herdr 0.9.3)

The sequence the guard's warning points to, verified interactively on 2026-12-26:

1. Wait for the TUI to finish loading extensions before prompting: `herdr_agent` `action: "wait"`, `target: "<paneId>"`, `until: ["idle"]`, `timeout: 90000`. Target by pane ID when the agent name is not registered yet.
2. Send a short pointer prompt (at most about 900 characters; write the full brief to disk and pass its path, because long TUI prompt pastes can truncate) with `herdr_agent` `action: "prompt"`, `wait: false`.
3. After the `prompt` call has returned (never in the same parallel tool batch), send one pane-level Enter: `herdr_pane` `action: "send_keys"`, `pane: "<paneId>"`, `keys: ["enter"]`. If anything other than your expected prompt could be in the editor, read the pane screen first and never press Enter blindly.
4. Confirm the turn on ground truth: the session `.jsonl` holds your prompt text as a user message and keeps growing with assistant and tool entries, or `herdr_pane` `read` shows a `Working` spinner. Do not trust a lone `herdr_agent` `get` reporting `idle` right after raw pane Enter, and never send a second Enter on that stale label alone. Never re-prompt on top of staged text: a re-prompt stacks a second message in the editor.

### Probe on `tool_result`

After a fire-and-forget prompt (`input.wait === false`, original call not `wait: "settle"`, result not an error, `target` present) the extension probes twice, at roughly 4s and 9s:

1. Each probe runs `herdr agent get <target>` and reads `result.agent.agent_status`; the session file path in `result.agent.agent_session.value` supplies the fresh-write check (`statSync` mtime at or after the prompt start). State `working`, or a fresh session write on any state other than `blocked`, confirms the turn is running and appends `dispatch guard: turn confirmed running for <target> (state=working)` or `(fresh session write)` to the tool result content. The first matching probe stops the loop.
2. If both probes finish with state `idle` and no fresh session write, no keys are sent:
   - the tool result gains `dispatch guard: WARNING prompt not confirmed running for <target> (state=idle, no fresh session write); no keys sent ...` with the manual pane-level Enter steps (naming the pane ID directly when `target` is a pane ID);
   - one custom entry `{ unfired: { target, state } }` is appended;
   - one `warning` notify carries the same line.
3. States `done`, `blocked` and `unknown` with no running evidence also get no keys and no `unfired` entry: the appended warning line names the state and says `no keys sent`.
4. A probe that throws or exits non-zero is caught, never breaks the tool loop, and appends a short `probe failed` diagnostic line ending in `no keys sent`. The loop is bounded at two probes with a 1s per-command timeout, so a dispatch stays under a 12s budget.

Content already on the tool result is kept; the verdict is appended as one additional text block. Every other tool result passes through unchanged.

## What it records

The first rewrite of a session appends one custom entry holding the line, and every rewrite appends an entry with the running count, so a session file carries one line and a counter:

```jsonc
{ "type": "custom", "customType": "dispatch-guard", "data": { "rewrites": 1, "notice": "dispatch guard: wait forced to false on prompt" } }
{ "type": "custom", "customType": "dispatch-guard", "data": { "rewrites": 2 } }
```

An unconfirmed `idle` target with no fresh session write after both probes appends one `unfired` entry:

```jsonc
{
  "type": "custom",
  "customType": "dispatch-guard",
  "data": { "unfired": { "target": "wC5:pF2", "state": "idle" } },
}
```

Custom entries stay out of the model's context. The operator sees the rewrite line once per session through `ctx.ui.notify` (`info`) and the staged-unfired warning line through `ctx.ui.notify` (`warning`).

## Test

```bash
node packages/core/test/runtime/examples/test-dispatch-guard.mjs   # the fixture
npm run check:dispatch-guard                                       # the same run as a gate step
```

The fixture registers the extension into a stand-in `pi`, then calls the captured `tool_call` and `tool_result` handlers with scripted `herdr` answers and a no-op sleep, so no real herdr call or sleep runs. It asserts that zero `send-keys` commands ever run in any state, that no `autoEnter` entry is written, that `send-keys` and auto-Enter code do not appear in `index.ts`, and that removing the guard removes the staged-unfired warning entirely. Because those assertions fail if the probe-and-warn device or the no-key rule is broken, the fixture is the verification command for `NEVER-AGAIN.md` row 10.
