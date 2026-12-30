<!-- status: current -->

# pi-braid-bridget

Always-ready Bridget planner daemon: a resident local HTTP/SSE process with a
codemode-only planner tool surface, fire-and-forget background workers, long-lived
conversation context, durable memory and crash recovery.

## Quick start

```bash
# Start the background daemon (default home: ~/.pi/agent/braid/bridget, port 8793)
node packages/bridget/src/cli.mjs start --foreground

# In another shell
node packages/bridget/src/cli.mjs status
node packages/bridget/src/cli.mjs send --wait "Remember that my codename is QUASAR-77."
node packages/bridget/src/cli.mjs attach
node packages/bridget/src/cli.mjs tasks
node packages/bridget/src/cli.mjs stop
```

`start` without `--foreground` launches a detached child and waits for the
single-instance lock and status endpoint. Override state with `--home <dir>` or
`BRIDGET_HOME`; override the port with `--port <n>` or `BRIDGET_PORT`.

## HTTP surface

| Method and path    | Purpose                                                                    |
| ------------------ | -------------------------------------------------------------------------- |
| `POST /v1/message` | Queue a user turn and return `{ ok, turnId }` immediately                  |
| `GET /v1/events`   | SSE stream: `turn_ack`, `planner_delta`, `planner_message`, task lifecycle |
| `GET /v1/status`   | PID, uptime, active turn, running and queued counts, DB path, model        |
| `GET /v1/tasks`    | Durable task ledger rows                                                   |
| `POST /v1/stop`    | Graceful shutdown: abort planner turn, stop workers, close DB, remove lock |

## Architecture

| Module                 | Role                                                                  |
| ---------------------- | --------------------------------------------------------------------- |
| `src/daemon.mjs`       | Locking, boot recovery, wiring, graceful stop                         |
| `src/planner.mjs`      | Serialized planner turns, codemode tool loop, completion wake turns   |
| `src/model.mjs`        | Direct pi-ai streaming client for the Command Code route              |
| `src/codemode.mjs`     | Worker-thread sandbox with tool RPC and wall-clock budget             |
| `src/workers.mjs`      | Headless pi subprocess runner, concurrency semaphore, pi NDJSON parse |
| `src/store.mjs`        | `node:sqlite` schema: messages, tasks, memories, pinned state         |
| `src/context.mjs`      | Pinned system sections plus bounded history and rolling summary       |
| `src/memory.mjs`       | Save, token-overlap recall, deterministic preference capture          |
| `src/tools.mjs`        | `tools.*` implementations callable from codemode scripts              |
| `src/server.mjs`       | HTTP and SSE endpoints                                                |
| `src/cli.mjs`          | `start`, `stop`, `status`, `send`, `attach`, `tasks`                  |
| `scripts/e2e-live.mjs` | Live proof script (temp home, free port, real model, restart check)   |

### Codemode-only tool surface

The planner declares exactly one model tool, `codemode`. Its script body is an
async function with `await tools.task_spawn(...)`, `tools.task_status(...)`,
`tools.task_list()`, `tools.task_cancel(...)`, `tools.bash(...)`,
`tools.memory_save(...)`, `tools.memory_recall(...)`,
`tools.preferences_get()` and `tools.preferences_set(...)`. Scripts execute in
a `node:worker_threads` worker with a `node:vm` context; the parent thread
proxies tool calls and terminates the worker on the timeout budget, so even a
synchronous infinite loop cannot block the daemon.

### Durable state decision

`@earendil-works/pi-durable` is not a workspace dependency of this package, so
Bridget implements the required durable subset directly with Node 24's built-in
`node:sqlite` (`DatabaseSync`): append-only messages, task ledger with explicit
states and `requestId` uniqueness, memories with recall counters, pinned state
with a rolling summary, and boot recovery that marks dead-PID running tasks
interrupted and re-queues queued tasks. This avoids a new native dependency and
keeps the package self-contained. `pi-durable` semantics that are intentionally
not implemented: cross-process task signals, persisted sleep timers with a fake
clock, per-conversation fork, and journaled nested codemode call replay.

### Self-contained package

`packages/bridget` is private and not listed in the root `workspaces` array, so
it never alters the root lockfile or sibling package ownership. Run its unit
tests directly:

```bash
cd packages/bridget && node --test test/*.test.mjs
```

The package has no `test` script key on purpose so the root workspace suite
coverage gate does not require it to be wired into `ci:check`. Use
`npm run unit` from `packages/bridget` for the same command.

## Configuration

| Variable                      | Default                                    | Purpose                             |
| ----------------------------- | ------------------------------------------ | ----------------------------------- |
| `BRIDGET_HOME`                | `~/.pi/agent/braid/bridget`                | State directory, lock, SQLite DB    |
| `BRIDGET_PORT`                | `8793`                                     | Local HTTP/SSE port                 |
| `BRIDGET_MODEL`               | `commandcode/deepseek/deepseek-v4.1-flash` | Planner model reference             |
| `BRIDGET_MAX_WORKERS`         | `3`                                        | Concurrent background worker cap    |
| `BRIDGET_PROVIDERS_EXTENSION` | auto-detected under pi agent dir           | Providers extension for workers     |
| `BRIDGET_PI_BIN`              | `pi`                                       | Worker subprocess binary            |
| `COMMAND_CODE_API_KEY_P0..P9` | none                                       | Command Code key ring for the model |

## Tests

- Unit suite: `node --test packages/bridget/test/*.test.mjs` (13 tests, offline).
- Live proof: `node packages/bridget/scripts/e2e-live.mjs --events-out <file>`.
  Requires Command Code keys in the environment; uses a temporary `BRIDGET_HOME`
  and dynamic ports.
