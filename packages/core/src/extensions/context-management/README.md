<!-- status: current -->

# Context Management Extension

Owns the active tool set: the role default a session starts on, and the curated
profiles it can be narrowed to on request, all through `pi.setActiveTools()`.

## Problem

The core package alone documents 40 tools in [TOOLS.md](../../../TOOLS.md); a
full install adds the contrib and third-party families on top. Most sessions
use only a subset, and a declaration costs every request whether or not the
session calls it.

## Solution

Two mechanisms, because they answer different questions:

- **Role default.** A session starts as `seat` or `worker` (the launch-time
  `BRAID_SESSION_ROLE` marker; unset means seat) and declares the family that
  role uses. Seat and worker share the registered hot set; the seat adds the
  protocol family it calls, and the worker does not carry it.
- **Named profiles.** A **tool profile** is a curated subset of the registered
  tools, optimized for a specific task category. A session asks for one with
  `set_tool_profile`, and the chosen profile is re-asserted before a run if the
  active set drifted from it.

Cold tools are registered with `exposure: "deferred"`, so they are not
declared by default and `tool_search` finds them by name. Deferral is what
makes a role default possible at all: a direct tool removed from the active set
is invisible to `tool_search` (pi filters its candidates by exposure), so
removing one would remove the capability instead of deferring it.

## Profiles

The **role defaults** are applied at session start and selected by the launch
marker, not by name:

| Role     | Declares                                                                    |
| -------- | --------------------------------------------------------------------------- |
| `seat`   | The seat family: dispatch, delegation, reasoning, self-observation, waiting |
| `worker` | Nothing beyond the registration-born set                                    |

`set_tool_profile` switches among the **named profiles**:

| Profile     | Use case                             |
| ----------- | ------------------------------------ |
| `full`      | Every registered tool, declared      |
| `lean`      | General-purpose coding & reasoning   |
| `research`  | Information gathering, web search    |
| `debugging` | Bug finding and fixing               |
| `browser`   | Web browsing, UI testing             |
| `deep`      | Deep code analysis, dependency graph |

The role family lists the seat's protocol tools keyed by role: deferred tools
plus the born-visible `subagent` and `subagent_control`, which the additive assertion restores if a
sibling's `setActiveTools` call drops it. The named profiles are exact sets.
See `PROFILES` and `ROLE_FAMILY` in `profiles.ts`.

## How It Works

1. A session is born with pi-core's default tool selection plus every tool
   the extensions register.
2. At session start the role default is applied: the role's deferred family is
   activated on top of the born set. It is additive, so it never removes a tool
   the operator or a sibling extension activated, and re-asserting it never
   takes away a tool the agent loaded through `tool_search`.
3. `set_tool_profile` applies a named profile through `pi.setActiveTools()`.
   The chosen profile is then re-asserted before each run when the active set
   has drifted from it, which pi-core's runtime build, `/reload` and sibling
   extensions all cause by re-activating every registered tool. Nothing is
   re-asserted while no profile was chosen.
4. Tools outside the profile are still registered in pi-core but hidden from
   the agent's system prompt (no tool descriptions, no parameter schemas).
5. The system prompt is rebuilt automatically after each profile switch.
6. An explicit tool list saved by `/tools` (`braid.contrib._global.enabled`)
   outranks the role default: the operator configured that set by hand, so
   background restoration yields to it. A live `set_tool_profile` call still
   applies, because the agent is the one asking.

## Why a role default and not a task profile

A profile applied at session start that guesses the _task_ is a silent loss: a
dispatch session that comes up on `lean` cannot open the Telegram poller,
cannot dispatch a worker, and cannot set a timer. The one fact readable at
session start is the role the process was launched in, so the default declares
what the role calls and leaves everything else one `tool_search` away. A task
guess still belongs to the session itself: `set_tool_profile` narrows further
on request.

## Usage

```bash
# Agent call (not a CLI command):
set_tool_profile profile=research
```

## Adding a Profile

Edit `PROFILES` in `profiles.ts`, then add the name to the `Type.Union` literals in
`createSetToolProfileTool` in `tool.ts`:

```typescript
const PROFILES: Record<string, string[]> = {
  my_profile: [
    "read",
    "edit",
    "write",
    "bash",
    "think",
    "verify",
    // ...
  ],
};
```

## Design Decisions

- **Named profiles are flat tool lists**, not additive layers. A profile
  replaces the active set entirely. This keeps the token count predictable.
- **`set_tool_profile` is in every named profile** (see the `PROFILES` table in
  `profiles.ts`), so a profile switch can never lock the agent out of switching
  to another profile. It stays registered whether or not it is active.
- **The role default is additive.** It only adds missing names (deferred seat
  tools and the born-visible `subagent` / `subagent_control` pair); a direct tool stays active and the
  role default never removes one.
- **Narrowing beyond the role default is never automatic.** The extension
  asserts only a profile the session asked for; with none asked for, the active
  set belongs to pi-core, to the operator's saved list, and to the sibling
  extensions.
