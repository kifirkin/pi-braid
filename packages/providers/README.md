# pi-braid-providers

Key rotation, provider failover, and route health for the [pi](https://github.com/earendil-works/pi)
coding agent: several keys per provider, a dead key retired instead of retried, and a failover to a
healthier route when a provider's ring runs dry.

## Install

```bash
pi install npm:pi-braid-providers
```

Works out of the box once keys are in the environment: export `COMMAND_CODE_API_KEY` (or
`COMMAND_CODE_API_KEY_P0..P9`), `AGENT_ZERO_API_KEY` (or `AGENT_ZERO_API_KEY_P0..P9`), and/or
`VENICE_API_KEY` (or `VENICE_API_KEY_P0..P9`), start pi, and open `/model`. Model catalogs for
Command Code and Venice ship inside the package, so no `venice-models.json` and no separate
Command Code extension are needed. A route whose ring has no keys and no stored credential does
not appear in `/model`.

To choose which routes exist and in what rotation order, name them in `braid.providers.routes`
(see Configuration).

## What you get

| Surface            | What it gives you                                                                                                                                                                                                                                    |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Multi-key rotation | Numbered keys per provider, falling back to the bare variable. On a quota, auth or 403 error the active key is retired and the next request uses the next healthy one                                                                                |
| Persisted state    | Key-ring state on disk, so a restart skips keys already known dead instead of retrying the same 403                                                                                                                                                  |
| Turn retry         | When a turn fails and a fresh key remains, the next key serves the retry; fatal account errors are never disguised as retryable                                                                                                                      |
| Failover           | An ordered route table, walked one rotation per episode, with one notice to the owner and a bounded fail-back probe that returns when the dead route recovers; an opt-in cross-model fallback moves a key-dead turn to another model the owner lists |
| Route health       | `ring_health` reports each ring and each route's last probe: read-only, key hashes only, never writes                                                                                                                                                |
| Request guard      | `braid.context.presendGuard` flushes oversized strings to disk above 90% of a known window, so a large request shrinks instead of being rejected                                                                                                     |

## Configuration

### Routes

`braid.providers.routes` is an ordered array; array order is rotation order. Each entry names the
provider id pi will expose, the environment variable prefix its keys load from, and optionally the
model ids it serves and a non-billable status probe:

```json
{
  "braid": {
    "providers": {
      "routes": [
        {
          "provider": "venice-direct",
          "keys": "VENICE_API_KEY",
          "probe": {
            "url": "https://api.venice.ai/api/v1/api_keys/rate_limits",
            "balanceFloorUsd": 1
          }
        }
      ]
    }
  }
}
```

A route is recognized by the model ids it declares, so a route you did not configure is never
routed to. With no `routes` key, three built-in routes apply in order: `agent-zero` (the agent-zero
gateway over Venice's models), `venice-direct` (Venice's own API), and `commandcode` (Command
Code's Provider API). A configured `routes` array replaces that default list entirely.

Provider ids this package builds itself, with full key-ring rotation on every request:

- `agent-zero`: serves the shared Venice model catalog on the agent-zero gateway. Base URL is
  `route.baseUrl`, else `AGENT_ZERO_BASE_URL`, else a userland `venice-models.json` `baseUrl`, else
  `https://llm.agent-zero.ai/v1`.
- `venice-direct` (or `venice` when a route names `"provider": "venice"`): serves Venice's own API
  at `https://api.venice.ai/api/v1` (override with `route.baseUrl`) using `VENICE_API_KEY` keys.
  Both ids speak Venice's API; only one of them is in the default table so `VENICE_API_KEY` does
  not list every model twice.
- `commandcode`: serves Command Code's Provider API at `https://api.commandcode.ai/provider/v1`
  (override with `route.baseUrl` or `COMMANDCODE_API_BASE`). Models use their native wire
  automatically (`anthropic-messages` for Claude, `openai-responses` where advertised, otherwise
  `openai-completions`). If `pi-commandcode-provider` is listed in `packages` in `settings.json`,
  that extension owns `commandcode` and this built-in provider steps aside (see Environment).

`route.models` is the rotation alias map (a model id that died elsewhere mapped to this route's
model id), not the model list. `route.modelIds` adds extra model ids attributed to the route.
`route.baseUrl` overrides the endpoint base URL of a built-in route (`http://` or `https://`).
For Venice models only, a well-formed userland `~/.pi/agent/venice-models.json` (or
`VENICE_CATALOG_FILE`) with `baseUrl` and `models` overrides the bundled model list; a malformed
file falls back to the bundled catalog and raises a warning naming the file.

A route's `probe` declares a status endpoint that is checked with the route's own key, at
registration and on a bounded interval afterwards; the check is never a billable call, and its
result steers routing only while it is fresher than `braid.providers.probeFreshnessMs`.

### Model chains

`braid.providers.chains` defines ordered model fallback chains. Each valid entry registers a
selectable virtual model `braid/<name>` (for example `braid/seat`). Chain legs are tried in array
order: `legs[0]` is primary, and the next healthy leg takes over when the primary fails. A failed
leg cools down for a class-dependent window (quota/auth longest, rate limit medium, transient
shortest), and the next user request returns to the primary as soon as its cooldown expires.

```json
{
  "braid": {
    "providers": {
      "chains": [
        {
          "name": "seat",
          "legs": [
            { "provider": "kimi-coding", "model": "k3.2-flash" },
            { "provider": "agent-zero", "model": "kimi-k3-2-flash" },
            {
              "provider": "commandcode",
              "model": "deepseek/deepseek-v4.1-flash"
            }
          ]
        }
      ]
    }
  }
}
```

A leg whose provider is not one of this package's routes (such as `kimi-coding` with an OAuth
credential) is treated as externally credentialed and is never skipped for having no key ring.
Invalid chain entries are skipped with named diagnostics. `auto` is reserved for the health router.

### Settings

| Key                                  | Default                                      | Effect                                                                                                         |
| ------------------------------------ | -------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `braid.providers.routes`             | `agent-zero`, `venice-direct`, `commandcode` | Ordered route table; a configured array replaces the default routes entirely                                   |
| `braid.providers.probeFreshnessMs`   | `900000` (15 minutes)                        | How long a recorded probe or death may steer routing; `0` disables probe steering                              |
| `braid.providers.modelFallback`      | unset                                        | Ordered model ids a key-dead turn may move to when no route serves its model id; unset keeps today's behaviour |
| `braid.providers.chains`             | unset                                        | Ordered fallback chains registered as `braid/<name>` virtual models                                            |
| `braid.context.presendGuard.enabled` | `true`                                       | The 90% request guard described above                                                                          |

### Environment

Keys: `AGENT_ZERO_API_KEY` for `agent-zero`, `VENICE_API_KEY` for `venice-direct` (and `venice`), and
`COMMAND_CODE_API_KEY` for `commandcode` (or whatever `route.keys` names). Numbered suffixes (`_P0`
through `_P9`) add rotation keys, and the bare variable is used when no numbered key exists. On
these built-in routes every request resolves its key from the ring, so a key rejected with 401 or
403 is retired and the next request uses the next usable key.

Endpoint overrides by environment: `AGENT_ZERO_BASE_URL` for `agent-zero`, `COMMANDCODE_API_BASE`
for `commandcode` (`route.baseUrl` wins over both).

A route whose provider is not built here (or `commandcode` when you explicitly install
`pi-commandcode-provider` in `packages`) cannot have its auth re-pointed at the ring. When only a
numbered key (`<PREFIX>_P0`...) is exported, the first one present is copied into the bare
`<PREFIX>` variable at load, so that provider's own key lookup finds it; a bare value already set
is never overwritten. In that mode the TUI notice that the route "is served by another extension"
is expected and informational, and keys rotate between routes on failure rather than per request
inside that external provider (`pi-commandcode-provider` also supplies OAuth `/login` and its
custom transport when you choose it).

## Limits

- It is not a proxy or a gateway you can point other tools at: it plugs into pi's model registry.
- A route you did not configure is never routed to.
- Fatal account errors (quota, billing, balance) stop the turn rather than rotate.
- Ring and route state live directly under `~/.pi/agent/`, not under `braid/`:
  `.key-ring-state-<provider>.json` and `.provider-route-state.json`. Key material is never
  written, only key hashes.

## For maintainers

The route table internals, the probe adapter table, the state store protocol and the failure
classes are in [AGENTS.md](https://github.com/kifirkin/pi-braid/blob/main/packages/providers/AGENTS.md),
which the tarball does not carry.

## License

[MIT](LICENSE)

Third-party notice: the Command Code per-model effort, modality and pricing metadata in
`commandcode-models-snapshot.ts` is derived from `pi-commandcode-provider` by Pat Woz,
Copyright (c) 2025 Pat Woz, used under the MIT License.
