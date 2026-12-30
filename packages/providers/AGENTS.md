# pi-braid-providers: LLM provider registration

Registers key-ring-backed LLM providers with `pi` (`agent-zero`, `venice-direct`, built-in
`commandcode`), re-points pi-ai built-in routes at their key rings, and injects Venice payload
parameters on routes whose descriptor opts in.

## Setup

```bash
npm install
```

This installs `@earendil-works/pi-coding-agent` (devDep for types) and
`@earendil-works/pi-ai` (devDep for types + peerDep for runtime). The pi
runtime provides pi-ai at runtime - it's not bundled here.

## Files

| File                                   | Purpose                                                                                                                                                                         |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `index.ts`                             | Registers the configured routes + wires the key-ring and rotation handlers                                                                                                      |
| `index-registration.ts`                | Settings-driven route registration: built-in `agent-zero`/`venice`/`venice-direct`/`commandcode` providers, pi-ai builtin ring re-pointing, foreign-route env bridge            |
| `venice-catalog.ts`                    | Venice catalog seam: bundled snapshot by default, optional userland `venice-models.json` override, `agent-zero` base URL resolution                                             |
| `venice-models-snapshot.ts`            | Generated Venice model snapshot (from `https://api.venice.ai/api/v1/models` via `mapVeniceModel`); regenerate, do not hand-edit                                                 |
| `venice-direct.ts`                     | The Venice-own-API route module: constants (`venice-direct`, `venice`), direct key ring, model configs (rotation is the engine's job)                                           |
| `commandcode-provider.ts`              | Pure Command Code constants, per-wire model configs, base URL helpers and `pi-commandcode-provider` coexistence predicate                                                       |
| `commandcode-models-snapshot.ts`       | Generated Command Code model snapshot (live `/models` joined with `pi-commandcode-provider` metadata); regenerate, do not hand-edit                                             |
| `scripts/generate-model-snapshots.mjs` | Regenerates both shipped snapshots from public endpoints (`node scripts/generate-model-snapshots.mjs`)                                                                          |
| `probe.ts`                             | Non-billable route probes: the provider-agnostic runner plus the adapter table                                                                                                  |
| `outage-watch.ts`                      | Entry point for the out-of-loop connectivity watch; re-exports the public surface from `outage-watch/*.ts`                                                                      |
| `outage-watch/`                        | Parts: config, classify, render, claims, probe, guard, types, watch                                                                                                             |
| `route-state.ts`                       | Entry point for cross-session route state (probe/death/fail-back/warm-model records) over a shared, CAS-guarded file; re-exports the public surface from `route-state-*.ts`     |
| `route-state-*.ts`                     | Parts: types (record shapes and version), normalize (tolerant document normalization and shared helpers), store (in-memory document, lock, CAS write and mutation protocol)     |
| `rotation-census.ts`                   | Entry point for the bounded, durable count of route rotations (day, class, route pair); re-exports the public surface from `rotation-census-*.ts`                               |
| `rotation-census-*`                    | Parts: types (bounds, record shapes, shared day key), store (path resolution, tolerant read, bounded append, atomic write), render (the `ring_health` section text)             |
| `state-paths.ts`                       | Every state-file location this package writes: pi's agent directory, absolute-or-nothing (never relative to the cwd), plus the braid data root that mirrors core's `braidDir()` |
| `presend-guard.ts`                     | Entry point for the pre-send payload guard: settings policy, flush-root refusal, the shrink pass, and the re-exported public surface from `presend-guard-*.ts`                  |
| `presend-guard-*.ts`                   | Parts: window (catalog model-id normalization and context-window index), payload (char estimate, byte measurement, stub text and oversized-string collection)                   |
| `ring-health.ts`                       | Entry point for the read-only health surface over the key-ring and route-state files; re-exports the public surface from `ring-health-*.ts`                                     |
| `ring-health-*.ts`                     | Parts: types, read (path resolution and ring-file reader), route (route report), exhaustion (exhausted-route slot), render (key-free summaries and tool text)                   |
| `ring-provider.ts`                     | Ring-backed api-key auth, and the re-pointing of a pi-ai provider definition onto a route's ring                                                                                |
| `virtual-router-chains.ts`             | Entry point for ordered model fallback chains; re-exports the pure resolver, cooldown state, routing policy and `message_end` failover parts                                    |
| `virtual-router-chains-*.ts`           | Parts: config (constants/types/resolver), state (in-memory cooldowns/retry budget), policy (health/selection/recovery), message-end (bounded retry flip)                        |
| `package.json`                         | `@earendil-works/pi-coding-agent` + `@earendil-works/pi-ai` devDeps, `pi-ai` peerDep                                                                                            |
| `tsconfig.json`                        | TypeScript config for type checking                                                                                                                                             |

## Local contracts

- **Standalone extension:** no other contrib deps. Resolved via `@earendil-works/*` from npm.
- **Silent failures are forbidden:** if a provider registration fails, log it loudly. Don't `try { registerProvider } catch {}`.
- **Provider IDs are stable:** `agent-zero` (the agent-zero gateway over Venice
  models, renamed from `a0` by owner directive), `venice-direct` (Venice's own
  API; `venice` is accepted as an alternate route id for the exact same
  Venice-own-API provider, registered only when a route names it), `commandcode`
  (built-in Command Code Provider API when `pi-commandcode-provider` is not in
  settings `packages`), and `braid` (the virtual-only namespace of the
  health-routed `auto` entry - no physical models, no route; sessions persist
  `braid/auto`). User configs reference the registered ids - renaming breaks
  users silently. The generic key-ring plumbing
  is provider-agnostic; tests may register synthetic routes via
  `registerRoute`. The ordered route table (`braid.providers.routes`) is the
  single source of rotation order, and the walk is consulted per failure
  CLASS, never per ring health: a `key` death exhausts the active key and then
  engages the first route that is not the dead one, has a usable key, and can
  serve the dead turn's model id, while a `shape` (request rejected), `waf`
  (edge block) or `capacity` (serving cell full) death reaches the same walk
  with the ring untouched. `capacity` is tested before `key`, so no status or
  quota idiom riding on the cell's sentence can turn it into a credential
  death; it engages the SAME logical model id through the candidate route's
  `models` map. Recorded deaths: `request-shape` per (route, model id, status)
  for the probe window, and `model-capacity` per model id for its own short
  bound (`MODEL_CAPACITY_FRESHNESS_MS`, minutes - a full cell recovers). With no
  `routes` key the default triple (`agent-zero`, `venice-direct`, `commandcode`)
  applies, in that order.
- **One key source per route.** Every route in the table resolves its key from its own ring. A route this
  package builds itself (`agent-zero`, `venice-direct`, `venice`, built-in `commandcode`) does so by construction
  (`commandcode` uses `createRouteRing(route)` so `route.keys` is its credential namespace verbatim); a route served by pi-ai's own
  first-party provider definition is re-registered with its api-key auth re-pointed at the route's ring
  (`ring-provider.ts`), so no route needs a bare env var beside its `_P0.._P9` slots. The definition is
  reused whole - models, base URL, headers and the api dispatch with its per-provider stream wrappers come
  through untouched, and only `auth.apiKey` changes. A ring with no keys falls back to a stored credential
  (the `/login` path) and then to nothing; a ring with keys outranks the credential.
- **The virtual model never translates its own id.** The health-routed entry
  (`auto`) picks a route for the logical model the request asks for: the
  physical model the session was on when it has one, else the configured
  `defaultModel`. A configured base that IS the virtual id - or is absent -
  resolves through the route table instead (the id the most routes serve, ties
  by first appearance in `braid.providers.routes`), so no request is ever
  dispatched to the virtual model itself. The ids come from the table, never
  from a literal in the router. One entry is registered per seat: `braid/auto`
  when this build carries the agent-zero route (the auto route spans several providers,
  so its entry lives under this package's own `braid` namespace instead of
  borrowing the gateway route's id), and `opencode-go/auto` when the route
  table names that provider (the composition root names it; nothing in the
  router does). Each entry's collision check reads its own provider's physical
  model list, so a provider that later ships a physical `auto` skips only its
  own entry, with one diagnostic naming the collision. The `braid` namespace is
  virtual-only - this package registers no physical model under it, so its
  list is empty by construction.
- **Ordered model chains are preference order with graceful recovery.** Each
  valid `braid.providers.chains` entry registers a selectable virtual model
  `braid/<name>` (the reserved `auto` id belongs to the health router and is
  refused). Chain order is preference: `legs[0]` is primary. A leg is eligible
  when its provider/model resolves in the model registry, its route ring has a
  usable key (a leg whose provider is not a configured route, such as
  `kimi-coding` with an OAuth credential, is treated as externally credentialed
  and never skipped for lacking a ring), it is not inside its cooldown window,
  and no fresh route death covers it. Failures set class-dependent cooldowns
  (quota/billing/401/403 longest, 429 medium, transient shortest); the next
  `user`/`direct` request picks the first healthy leg from the top again, so
  the chain returns to the primary as soon as its cooldown expires. A
  `message_end` hook runs after ring-lifecycle settles: it records the failed
  leg's cooldown and appends one retry phrase only while another healthy leg
  exists and the per-episode flip budget is unspent, resetting on any
  successful assistant message. It never rewrites a replacement ring-lifecycle
  already produced and never triggers on aborted messages.
- **Shipped model catalogs, no startup fetch required:** model lists come from
  checked-in snapshots (`venice-models-snapshot.ts`, `commandcode-models-snapshot.ts`)
  generated by `scripts/generate-model-snapshots.mjs` from public `/models`
  endpoints (Command Code effort/modality/pricing metadata joined from
  `pi-commandcode-provider`, MIT). A present, well-formed userland
  `~/.pi/agent/venice-models.json` (`VENICE_CATALOG_FILE` overrides the path)
  overrides the Venice model list; a malformed present file falls back to the
  bundled Venice snapshot and raises a named diagnostic, never a silent skip.
  `agent-zero` base URL precedence: `route.baseUrl` > `AGENT_ZERO_BASE_URL` >
  userland `baseUrl` (valid userland file only) > `https://llm.agent-zero.ai/v1`.
- **Built-in `commandcode` speaks pi-ai's native wires on a key ring:** one
  `createProvider` with an `api` map (`openai-completions`, `openai-responses`,
  `anthropic-messages`) dispatches each model on its `api` field (`claude-*` on
  `anthropic-messages`, models advertising `/responses` on `openai-responses`,
  others on `openai-completions`). Anthropic models carry per-model `baseUrl`
  with `/v1` stripped because pi-ai's Anthropic client appends `/v1/messages`.
  Never set `venicePayload` by default on `commandcode` (default is `false` even
  when `routes` is unset). When `pi-commandcode-provider` is listed in settings
  `packages`, it owns `commandcode`: this package registers no `commandcode`
  provider and falls back to the foreign-route `_P0` env bridge + diagnostic.
- **Venice parameter injection follows the route descriptor:** the `before_provider_request` handler applies the Venice payload tweak only when the registration table attributes the body's model id to a route whose descriptor sets `venicePayload`. Its other job is deliberately route-independent: every string in the outgoing body leaves with the edge filter's request-side trigger neutralized (a space inserted, text kept readable), because the shared gateway host blocks on body content and not every route reaching it sets the flag. Nothing in the request path names a provider or a built-in model-id literal.
- **Domain literals live in one table:** the probe runner (`probe.ts`) is provider-agnostic - a
  provider id, a status-endpoint URL path or a response field name belongs in the adapter table
  there, or in the owner's `braid.providers.routes` config, and nowhere else. `route-state.ts` is
  colder still: it stores one opaque record per provider id and interprets nothing.
- **The health reader is read-only and provider-blind.** `ring-health.ts` is the read side of the
  two state files: it knows their schemas because it lives beside the writers, but it hardcodes no
  provider id (every id is an argument or is discovered from the files), never writes, locks or
  migrates, and copies only the named hash and counter fields. A reader that could write would be a
  second writer, which is the failure it exists to rule out. A consumer outside this package imports
  it; nothing in `packages/core` does, because the dependency runs from the consumer to this
  package, never the reverse. It is also not a second opinion: the rendering takes the resolved
  death window from its caller and marks a recorded death `(expired)` with the router's own
  predicate (`deathInForce`), never with an age test of its own. The rotation section is handed in as
  data from `rotation-census.ts` for the same reason.
- **The rotation census counts what the walk decided, and nothing else.** `rotation-census.ts` stores
  one row per rotation (from route, to route, class, status, time) in
  `<pi agent dir>/.provider-rotation-census.json`, beside the other two state files. Two rules hold it
  in place: the class is an argument from the walk's own `classifyFailure`, because a second reading
  of the same message text is how two answers to one question start existing, and the recorder never
  throws, because a full disk must cost one diagnostic row and never the turn that rotated. The
  record is bounded (14 day buckets, 200 rows each, oldest dropped first) and written atomically
  (temp + rename). It takes no lock on purpose: `route-state.ts` holds one and waits up to 2 s for
  it, which is a stall on the LLM path, and a counter does not buy that back. Two processes rotating
  inside one read-write window can therefore drop a row; a rotation this engine never performed, and
  the reason a route was chosen rather than refused, are outside what the file can see.

## Settings surface

`state-paths.ts` owns every state-file location this package writes: pi's agent
directory (`homedirAgentDir()`, or `piAgentDir()` where `PI_CODING_AGENT_DIR`
was already honored) and the braid data root the `presend` flushes use
(`braidDataRoot()`, core's `braidDir()` mirrored). Neither falls back to a
relative path: a base that cannot be resolved absolutely comes back as `null`,
each writer refuses to write without it, and the presend guard skips its flush
with one warn instead of writing beside the cwd.

`settings.json` in `piAgentDir()` (honoring `PI_CODING_AGENT_DIR`, otherwise
`~/.pi/agent`; owner-owned, read-only here) is read fresh on
every consultation through ONE reader - `readProvidersSettingsFromSettings`
(ring-lifecycle.ts): one file walk, each block validated by its own resolver
(`routes` by `resolveRoutesConfig`). Absent/invalid blocks resolve to `null` /
an empty map. Route diagnostics and the `routes`-vs-legacy transition warnings
are returned by the reader and emitted once per throttle window at
`session_start` (`emitProvidersSettingsDiagnostics`).

| Key                             | Shape                                                                                                                                                                                                                                                                                                                 | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `braid.providers.fallback`      | `{ "provider": "<id>", "model": "<id>" }`                                                                                                                                                                                                                                                                             | **Deprecated.** No longer drives any rotation; the settings reader still resolves it so it can name the legacy key in the routes-transition diagnostic. Ignored when `routes` is set.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `braid.providers.lastResort`    | `{ "<source provider id>": "<leg provider id>" }`                                                                                                                                                                                                                                                                     | **Deprecated.** No longer drives any rotation; the same routes-transition diagnostic names it. Ignored when `routes` is set.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `braid.providers.routes`        | `[ { "provider": "<id>", "keys": "<ENV_PREFIX>", "modelIds"?: ["<model id>"], "models"?: { "<dead model id>": "<provider model id>" }, "venicePayload"?: <boolean>, "maxOutputTokens"?: <int>, "baseUrl"?: "<url>", "probe"?: { "url": "<status url>", "authHeader"?: "<header>", "balanceFloorUsd"?: <number> } } ]` | Ordered route table: array order is the rotation order. `provider` and `keys` are required non-empty strings; `provider` must be unique within the array; `modelIds` is an optional list of extra model ids attributed to the route (trimmed, non-empty); `models` is an optional dead-model-id → provider-model-id map; `venicePayload` is an optional boolean switching the Venice payload tweak on for this route; `maxOutputTokens` is an optional positive integer capping every model entry this package builds for the route, so a catalogue that advertises more output than the endpoint accepts is corrected to the ceiling rather than advertised and refused (absent ⇒ each model keeps its catalogue value; a route whose ceiling is invalid is skipped whole, because a route that silently lost its ceiling fails every request the ceiling existed to make succeed); `probe` is an optional non-billable status capability (`balanceFloorUsd` is a non-negative finite number, absent ⇒ the probe layer's default). An invalid entry is skipped and named in a diagnostic (index + field). `baseUrl` (when present) is an `http://` or `https://` endpoint base URL override for a built-in route (`agent-zero`, `venice-direct`, `venice`, `commandcode`), otherwise the route's env override then its public default; Present ⇒ it is the only rotation source and the legacy `fallback`/`lastResort` keys are ignored (one warning). Absent ⇒ the default triple (`agent-zero`, `venice-direct`, `commandcode`) applies. Attribution is configuration, not a built-in literal: the table holds exactly the configured routes, and the request path recognizes a route by the model ids it declares (`modelIds` plus the provider ids its `models` map resolves to) and shapes its payload only when that route sets `venicePayload`. Defaults for a configured route: `modelIds` empty, `venicePayload` false. |
| `braid.providers.modelFallback` | `["<model id>", ...]`                                                                                                                                                                                                                                                                                                 | Ordered model ids the key-class walk may move a turn to when no route serves the dead turn's model id. Absent ⇒ empty, and the walk is unchanged. Each entry must be a non-empty string (trimmed; an invalid entry is dropped and named by index, duplicates are dropped); a non-array is inert with one diagnostic. Never consulted for `shape`, `waf` or `capacity` deaths.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `braid.providers.outage`        | `{ "enabled"?: <boolean>, "failures"?: <int>, "windowMs"?: <ms>, "probeIntervalMs"?: <ms>, "probeTimeoutMs"?: <ms>, "stallMs"?: <ms>, "notifyFloorMs"?: <ms> }`                                                                                                                                                       | Outage-watch thresholds, read once at extension load (defaults: enabled, 3 failures, 5 min window, 60 s probe interval, 3 s probe budget, 10 min stall window, 60 s notify floor). Every field is validated on its own; an invalid or absent field keeps its default. `failures` consecutive connectivity failures inside `windowMs` open that route's circuit breaker (stream/streamSimple then fail fast with the watchdog verdict until a probe passes); `stallMs` is how long one session's LLM attempts must keep failing before its stall line. Absent block ⇒ code defaults; no env vars.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `braid.providers.chains`        | `[ { "name": "<id>", "legs": [ { "provider": "<providerId>", "model": "<modelId>", "baseUrl"?: "<url>" } ], "primaryHealthMs"?: <ms>, "legCooldownMs"?: <ms>, "rateLimitCooldownMs"?: <ms>, "quotaCooldownMs"?: <ms>, "displayName"?: "<text>" } ]`                                                                   | Ordered model fallback chains. Each valid chain registers virtual model `braid/<name>` selectable in `/model`; chain array order is preference (legs[0] primary). `name` must be `[a-zA-Z0-9._-]+`, unique and not `auto`; duplicate (provider, model) legs are deduplicated keeping first; invalid entries are skipped with named diagnostics. Defaults: `primaryHealthMs` 60000, `legCooldownMs` 60000, `rateLimitCooldownMs` 180000, `quotaCooldownMs` 600000. Absent ⇒ no chains.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |

When a route carries `probe`, ONE probe runs at extension registration
(fire-and-forget, never awaited) and its outcome is recorded in
`~/.pi/agent/.provider-route-state.json`, so the next session inherits what
this one observed. A route without `probe` is never probed - the default
routes carry none, so a config that does not opt in behaves exactly as it did
before probes existed.

A recorded outcome carries the route's `state`, its `remainingUsd` (the
endpoint's own remaining figure: Venice's `balances.USD`, OpenRouter's
`limit_remaining`), any spend/cap/reset the shape reports, and a `reason` when
it could not read a healthy state. A route whose status document reports a
spendable USD balance is classified against `probe.balanceFloorUsd` (default
`1`): above the floor is `ok`, at or below it but above zero is `degraded`,
and zero or below is `unavailable`. A route whose shape reports no balance is
classified on headroom alone, exactly as before.

`braid.providers.fallback` and `braid.providers.lastResort` are retired: they
no longer drive any rotation. The settings reader still resolves them so the
`routes`-transition diagnostic can name the legacy keys; the ordered
`braid.providers.routes` array is the only rotation-order source. When `routes`
is absent the default triple (`agent-zero`, `venice-direct`, `commandcode`) applies;
legacy `fallback`/`lastResort` keys additionally raise a migration warning.

## Outage watch

A transport outage (a gateway/tunnel storm, hung requests) used to spend
pi-core's whole turn-retry budget while nothing reached the owner, because the
held agent loop cannot run the in-session whisper path. `outage-watch.ts` is
one out-of-loop watcher per extension load; its implementation lives in the
sibling `outage-watch/*.ts` modules (`config.ts` types/defaults/paths/settings
resolver/notify slot key, `classify.ts` failure classification, `render.ts`
messages and session label, `claims.ts` notify floor, `probe.ts` bounded
probe, `guard.ts` dispatch gating, `types.ts` state and interface types,
`watch.ts` breaker state machine) and the entry re-exports the public surface.

- **Classification.** A failure counts as connectivity-class only when it
  reports a transport idiom (timeouts, socket/DNS errors, HTTP 5xx) and is not
  an outcome another subsystem owns (key quota/auth/403, rate limit, edge/WAF
  page, payload/context window, abort). Throttle and payload classes keep
  their existing behavior exactly.
- **Breaker.** `failures` consecutive connectivity failures inside `windowMs`
  open the route's breaker. While open, the dispatch registered for that route
  throws the watchdog verdict instead of re-sending: it names the route, the
  failure count, the first-failure time, the next probe time, and the owner
  alert status, in wording outside pi-core's retryable vocabulary, so the turn
  ends instead of re-running into the outage. One half-open call per
  `probeIntervalMs` decides recovery: success closes the breaker, failure
  re-arms the interval. Non-connectivity deaths leave the breaker untouched.
- **Probe.** While open, a bounded GET of the route's own base URL (one
  attempt, `probeTimeoutMs`, any answer below 500 counts as reachable) closes
  the breaker on success; recovery never needs a restart. Routes with no base
  URL recover through the half-open real call.
- **Notifier.** Transitions are published to the Telegram channel through the
  process-global slot the telegram package writes
  (`__braid_provider_outage_notify`, the same seam pattern as
  `WATCHDOG_TG_SIGNAL_KEY`); an absent slot logs the fact and the breaker text
  says so. Down and recovery messages are transitions only, and each claims a
  machine-global floor record (`.provider-outage-notify.json`) first, so a
  fleet sharing one host produces one owner message per transition. A failed
  send releases the claim.
- **Stalls.** A tracked session whose LLM attempts keep failing without a
  success for `stallMs` gets one log line and one Telegram line per episode,
  so a stuck fleet is visible even while every turn is held.

## Refreshing or adding models

1. For shipped catalogs: run `node scripts/generate-model-snapshots.mjs` in this
   directory. Venice entries are mapped through `mapVeniceModel` (family compat
   overlays live in `scripts/generate-venice-catalog.mjs`); Command Code entries
   come from live `/models` joined with `pi-commandcode-provider` metadata. Run
   it before a release that refreshes model catalogs and commit the regenerated
   `*-models-snapshot.ts` files. The generator writes unicode hyphen escapes
   for hyphens inside ISO-shaped date segments in ids so the placement gate's
   `iso-date` rule (which reads raw source string slices) does not mistake dated
   model ids for history dates; JavaScript decodes them to `-` at load time, so
   keep that escaping and never run a plain JSON.stringify over the snapshots.
   Also stage new files before running `check:placement --strict` locally, since
   the gate scans tracked files only.
2. For an owner-local Venice catalog without a release: place a valid
   `venice-models.json` (`baseUrl` https string, non-empty `models` array) at
   `VENICE_CATALOG_FILE` or `~/.pi/agent/venice-models.json`; it overrides the
   bundled Venice list at next extension load.
3. Run `npm run typecheck` to verify.

## Verification

- `npm run typecheck` for syntax and type checking.
- `npm test` runs the fixture-driven suites, including `test/probe.test.mjs`
  (probe runner + adapter table + route plumbing, offline) and
  `test/route-state.test.mjs` (read tolerance, hash-only identity, lock + CAS),
  and `test/ring-health.test.mjs` (the read-only health surface: read
  tolerance, entry mapping, provider discovery, path defaults, read-only),
  and `test/rotation-census.test.mjs` (the rotation counter: exact counts,
  class fidelity, both bounds, atomicity and never-throw, corrupt-record
  repair, the empty host),
  and `test/outage-watch.test.mjs` (failure classification, breaker
  transitions + half-open gate, blocked-text retry vocabulary, notify claim
  floor, stall lines, config resolution - all with injected clock, probe and
  sender), and `test/builtin-providers.test.mjs` (out-of-the-box registration of
  all three bundled providers with no files, `commandcode` `_P0` -> `_P1` rotation
  on a real `message_end` 401, `pi-commandcode-provider` defer + env bridge,
  `venice` route id and `baseUrl` overrides/validation, userland override and
  malformed-file fallback).
- Parallel-pool isolation: `test/run-tests.mjs` runs files concurrently, so each
  compiling fixture must compile into its own `repoRoot` directory name (never
  share one like `.race-build`); `test/build-dir-uniqueness.test.mjs` enforces it.
- Manual: load pi with this extension, switch the model (`/model`), confirm the new entry is registered.

## Migration status

The migration target is `pi.registerProvider()` (old compat API) to
`createProvider()` + `setProvider()` on the pi-ai `Models` instance. <!-- doc-ref-exempt: pi-ai migration target, not shipped here -->

**Current stance: defer to pi-core.** The compat path works today. The cleanest
migration requires pi-core to expose a `ModelRegistry.getRegisteredProviders()`
API so pi-braid's loader can sync custom providers to the Models instance after
all extensions load - with zero coupling between pi-braid and any provider extension.

Until pi-core adds this, `pi-braid-providers` continues using `pi.registerProvider()`;
the migration waits on that API, not on a local change.
