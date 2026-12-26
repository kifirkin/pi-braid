<!-- status: current -->

# Dispatch guard

A pi extension that makes `herdr_agent prompt` fire-and-forget: it rewrites `wait` to `false` before the call runs, records the rewrite, then verifies the target from the tool result and fires one agent-level Enter if the prompt landed staged in the input editor.

## Why it exists

`herdr_agent prompt` waits for the target agent's lifecycle to settle unless the call says otherwise, and a working agent does not settle. The dispatching turn then blocks inside the call until the target's whole run ends. The standing rule is to pass `wait: false`, and a timed-out wait does not mean the prompt failed, so the block buys nothing. This extension enforces the rule where it is decided rather than where it is remembered.

On herdr 0.9.3 the `agent prompt` hardening protects only prompts with `wait` truthy: with `wait: false`, `herdr_agent prompt` can return `Prompt submitted` success immediately while the prompt text sits unsubmitted in the target's input editor. All five concurrent pi workers dispatched in parallel sat unfired for about seven minutes at 0.0% context, with no session `.jsonl` written to disk. The verification hook below catches that state from the tool result.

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

### Verification on `tool_result`

After a fire-and-forget prompt (`input.wait === false`, original call not `wait: "settle"`, result not an error, `target` present) the extension probes the target at roughly 4s, 9s and 14s:

1. Each probe runs `herdr agent get <target>` and reads `result.agent.agent_status`; the session file path in `result.agent.agent_session.value` supplies the fresh-write check (`statSync` mtime at or after the prompt start). State `working`, or a fresh session write on any state other than `blocked`, confirms the turn is running and appends `dispatch guard: turn confirmed running for <target> (state=working)` or `(fresh session write)` to the tool result content.
2. If the target is still `idle` with no fresh session write after the first two probes, the extension sends one agent-level Enter as `herdr agent send-keys <target> enter` and runs the third probe.
   - Turn running now: appends `dispatch guard: prompt was staged-unfired; sent one Enter and turn is now running for <target>` and writes an `autoEnter` entry with `confirmed: true`.
   - Still not running: appends `dispatch guard: WARNING prompt still unfired for <target> after one Enter (state=<state>) - do NOT re-prompt; read the pane and check provider state before ending turn`, writes an `autoEnter` entry with `confirmed: false`, and raises one `warning` notify. It never sends a second Enter and never re-prompts.
3. State `done`, `blocked` or `unknown` never receives an Enter: the appended warning line names the state.
4. A probe that throws or exits non-zero is caught, never breaks the tool loop, and appends a short diagnostic line. The loop is bounded at three probes and at most one Enter, with a 1s per-command timeout, so a dispatch stays under an 18s budget.

Content already on the tool result is kept; the verdict is appended as one additional text block. Every other tool result passes through unchanged.

## What it records

The first rewrite of a session appends one custom entry holding the line, and every rewrite appends an entry with the running count, so a session file carries one line and a counter:

```jsonc
{
  "type": "custom",
  "customType": "dispatch-guard",
  "data": { "rewrites": 1, "notice": "dispatch guard: wait forced to false on prompt" },
}
{ "type": "custom", "customType": "dispatch-guard", "data": { "rewrites": 2 } }
```

Each auto-Enter attempt appends one entry with the target and whether the turn was confirmed running after it:

```jsonc
{
  "type": "custom",
  "customType": "dispatch-guard",
  "data": { "autoEnter": { "target": "reviewer", "fired": true, "confirmed": true } },
}
{ "type": "custom", "customType": "dispatch-guard", "data": { "autoEnter": { "target": "reviewer", "fired": true, "confirmed": false } } }
```

Custom entries stay out of the model's context. The operator also sees the rewrite line once per session through `ctx.ui.notify`, and a `warning` notify when an auto-Enter attempt was not confirmed running, because a custom entry is invisible in the transcript until an entry renderer is registered.

## Test

```bash
node packages/core/test/runtime/examples/test-dispatch-guard.mjs   # the fixture
npm run check:dispatch-guard                                       # the same run as a gate step
```

The fixture registers the extension into a stand-in `pi`, then calls the captured `tool_call` handler with the argument object the tool would receive and the `tool_result` handler with scripted `herdr` answers and a no-op sleep, so no real herdr call or sleep runs. It reads both what came back and what was recorded.
