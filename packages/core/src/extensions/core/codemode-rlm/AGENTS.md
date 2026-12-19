<!-- status: current -->

# codemode-rlm - the `rlm` tool: a script over declared source files

Registers `rlm`: one QuickJS script per call (`@earendil-works/pi-codemode`'s
`CodemodeSandbox` built with an empty tool table) over a set of declared source
files, with host-side byte paging, a host-side literal search and budgeted leaf
model calls. The script's only capability is the `rlm.*` namespace and the
one-line `ctx` prelude bound to it; there is no file system, no network, no
process and no nested tool inside the VM. The model-facing reference is
`packages/core/docs/RLM.md`.

The module is opt-in (`disabledByDefault` in the manifest) and depends on no
other extension. It does not replace or wrap pi's `codemode`, and `codemode`
scripts cannot reach `rlm`.

## Files

| File         | Owns                                                                                                                                                             |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `index.ts`   | The tool definition, the parameters, the pre-run refusals, slot admission, the sandbox run, the result assembly and the extension entry point.                   |
| `limits.ts`  | The bounds, `readLimit` (refuse naming the bound, never clamp), the per-call budget and its view. No I/O.                                                        |
| `sources.ts` | The root check, the source walk, byte paging, the literal search. The only module that opens a file for the script's sake.                                       |
| `leaf.ts`    | The host-owned leaf prompt, the model chain through `lib/ai/model-resolver.ts`, the first JSON object of a reply, and the `LeafCaller` seam a fixture replaces.  |
| `sandbox.ts` | Slot admission, the one-line `ctx` prelude, `composeScript`, and the sandbox construction. No file I/O.                                                          |
| `globals.ts` | The `rlm.sources`, `rlm.pages`, `rlm.search`, `rlm.sub` and `rlm.budget` globals: argument checks, budget checks, the `details` call rows, and the usage totals. |
| `result.ts`  | The header, the output layout, the error tail, the token bound with its dropped-characters marker, and the `details` row shape. No I/O.                          |

## What does NOT belong here

- **Nested tools.** `tools` is always empty. A script that needs another tool
  is a `codemode` script, not this one; `codemode-guard` and pi's `codemode`
  are untouched by this module.
- **A file system, a network or a timer inside the VM.** The sandbox's own
  globals (`text`, `console`, `store`, `load`, `tools`) come from pi-codemode
  and stay as they are; anything else a script can reach goes through
  `globals.ts`, which runs on the host.
- **A path outside the root.** `resolveRootPath` is the one gate: an absolute
  path outside, a `..` escape and a symlink leaving the root are refused by
  name, and a directory walk skips what it will not follow with a reason in
  `skipped`.
- **A silent clamp.** A parameter past its bound is refused with a line naming
  the bound (`readLimit`); a script call past its budget is refused with the
  limit and what is left. The one partial result is the search scan budget,
  which reports `truncated` and names every file it did not finish in
  `unscanned`.
- **Persistence between calls.** Nothing is stored: the budget, the sources and
  the source list die with the call.
- **A setting.** The bounds are constants in `limits.ts`; the only environment
  read is `PI_RLM_MAX_WORKERS`, the slot count for the whole process.

## The prelude is one line

`composeScript` glues `RLM_PRELUDE_LINE` to the script's first line. A script
with an `// @options:` line has that line replaced by an empty line by
`parseCodemodeSource`, so the prelude becomes line 1 and the script keeps its
own numbers. That is what makes a `Script error:` stack point at the line the
model wrote. Do not add a newline to the prelude, and do not rewrite the
script's text on the way in.

## The slot pool is process-wide

`slots` in `sandbox.ts` counts the sandbox threads this process runs, not one
session's: two sessions in one process share the limit, which is why the state
is a `const` holder at module scope rather than a `getExtensionState` bucket.
The sandbox's `acquireWorker` hook takes the reservation the call already made
and hands back the release callback, which runs when the thread actually exits;
the call's `finally` releases the reservation only when the sandbox never took
it.

## Failure modes, named

- A script that spins ends at the deadline with `kind: "timeout"`; the message
  names the millisecond count the VM was given.
- An allocation past the heap limit throws `InternalError: out of memory`
  inside the script; the host process is untouched and later calls still run.
- A call that cannot take a slot within its wait bound fails with `Script
failed` and a message naming the held slot, not a script error.
- A host global that refuses throws an `Error` whose message the script can
  catch; the same call leaves a row with `status: "error"` in `details.calls`.
