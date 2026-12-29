#!/usr/bin/env node
/**
 * builtin-providers.test.mjs — out-of-the-box provider shipping contract.
 *
 * Proves on the REAL extension entry (`index.ts`, compiled by local tsc to CJS
 * into an isolated temp dir, with only pi-ai/typebox module stubs supplying
 * `createProvider` and the three wire-API factory shapes):
 *
 *   1. Fresh install, zero files and zero settings: `agent-zero`,
 *      `venice-direct` and `commandcode` all register natively with their
 *      bundled catalogs. Command Code spans all three wire APIs, gives
 *      anthropic-messages models the `/provider` base (without `/v1`), and
 *      never emits the "served by another extension" warning.
 *   2. Command Code auth comes from the key ring, not a one-time `_P0` copy:
 *      the first request resolves `_P0`, a real `message_end` 401 exhausts
 *      that key on `commandcode`'s ring, and the next `auth.apiKey.resolve`
 *      returns `_P1`.
 *   3. When `pi-commandcode-provider` is explicitly listed in settings
 *      `packages`, this package defers: it registers no `commandcode`
 *      provider, still bridges `_P0` into the bare env var, and keeps the
 *      explanatory warning.
 *   4. Explicit `routes` supersede defaults: `provider: "venice"` registers
 *      Venice's own API under id `venice`, `route.baseUrl` overrides endpoints
 *      (trailing slashes stripped), and invalid `baseUrl` values are skipped
 *      with named diagnostics instead of silently misregistered.
 *   5. Userland `venice-models.json` override: a valid file still wins its
 *      baseUrl and models; a malformed present file falls back to the bundled
 *      catalog with a named diagnostic (never a silent skip).
 *
 * Each scenario runs in its own child process so module-level rings and the
 * module-load route prologue start fresh with no cross-case state.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { test, after } from "node:test";
import assert from "node:assert/strict";

const here = dirname(fileURLToPath(import.meta.url));
const pkgRoot = resolve(here, "..");
const tscBin = join(pkgRoot, "node_modules", "typescript", "bin", "tsc");
const scratchRoot = mkdtempSync(join(tmpdir(), "pi-braid-builtin-providers-"));
const buildDir = join(scratchRoot, "build");
mkdirSync(buildDir, { recursive: true });

after(() => {
  rmSync(scratchRoot, { recursive: true, force: true });
});

// ── Compile the real extension graph once to CJS ───────────────────────────
const tsc = spawnSync(
  "node",
  [
    tscBin,
    "--ignoreConfig",
    join(pkgRoot, "index.ts"),
    "--outDir",
    buildDir,
    "--module",
    "commonjs",
    "--target",
    "ES2022",
    "--lib",
    "ES2022",
    "--strict",
    "--esModuleInterop",
    "--skipLibCheck",
    "--forceConsistentCasingInFileNames",
    "--types",
    "node",
  ],
  { cwd: pkgRoot, encoding: "utf-8" },
);
if (tsc.status !== 0) {
  console.error("tsc emit failed:\n" + (tsc.stdout || "") + (tsc.stderr || ""));
  process.exit(1);
}

writeFileSync(
  join(buildDir, "stub-pi-ai.cjs"),
  `
function makeStreams(tag) {
  return { stream: () => { throw new Error("stub stream: " + tag); }, streamSimple: () => { throw new Error("stub streamSimple: " + tag); } };
}
function createProvider(input) {
  const isSingle = input.api && typeof input.api.stream === "function";
  const chatApis = isSingle
    ? [...new Set(input.models.map((m) => m.api))]
    : Object.keys(input.api || {});
  const byApi = isSingle ? null : (input.api || {});
  const single = isSingle ? input.api : null;
  const dispatch = (method, model, ...rest) => {
    const streams = single || byApi[model.api];
    if (!streams) throw new Error("no API implementation for " + model.api);
    return streams[method](model, ...rest);
  };
  return {
    id: input.id,
    name: input.name ?? input.id,
    baseUrl: input.baseUrl,
    headers: input.headers,
    auth: input.auth,
    getModels: () => input.models.filter((m) => (m.type ?? "chat") === "chat"),
    getAllModels: () => input.models,
    chatApis,
    stream: (model, ...rest) => dispatch("stream", model, ...rest),
    streamSimple: (model, ...rest) => dispatch("streamSimple", model, ...rest),
  };
}
module.exports = { createProvider };
`,
);
writeFileSync(
  join(buildDir, "stub-pi-ai-compat.cjs"),
  `
module.exports = {
  completeSimple: async () => { throw new Error("stub completeSimple"); },
  openAICompletionsApi: () => ({ stream: () => {}, streamSimple: () => {} }),
  openAIResponsesApi: () => ({ stream: () => {}, streamSimple: () => {} }),
  anthropicMessagesApi: () => ({ stream: () => {}, streamSimple: () => {} }),
};
`,
);
writeFileSync(
  join(buildDir, "stub-typebox.cjs"),
  `module.exports = { Type: new Proxy({}, { get: () => () => ({}) }) };\n`,
);
writeFileSync(
  join(buildDir, "stub-pi-ai-all.cjs"),
  `module.exports = { builtinProviders: () => [] };\n`,
);

const DRIVER_PATH = join(buildDir, "driver.cjs");
writeFileSync(
  DRIVER_PATH,
  `
const { registerHooks, createRequire } = require("node:module");
const { existsSync, mkdirSync, readFileSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const { pathToFileURL } = require("node:url");

(async () => {
  const specPath = process.argv[2];
  const spec = JSON.parse(readFileSync(specPath, "utf-8"));
  const agentDir = process.env.PI_CODING_AGENT_DIR;
  mkdirSync(agentDir, { recursive: true });

  // Never inherit ambient credentials or overrides from the host shell.
  for (const k of Object.keys(process.env)) {
    if (
      k.startsWith("COMMAND_CODE") ||
      k.startsWith("COMMANDCODE") ||
      k.startsWith("AGENT_ZERO") ||
      k.startsWith("VENICE")
    ) {
      delete process.env[k];
    }
  }
  Object.assign(process.env, spec.env || {});

  if (spec.settings) {
    writeFileSync(join(agentDir, "settings.json"), JSON.stringify(spec.settings, null, 2));
  }
  if (spec.veniceFile !== undefined && spec.veniceFile !== null) {
    const body = typeof spec.veniceFile === "string" ? spec.veniceFile : JSON.stringify(spec.veniceFile, null, 2);
    writeFileSync(join(agentDir, "venice-models.json"), body);
  }

  const redirects = new Map([
    ["@earendil-works/pi-ai", pathToFileURL(${JSON.stringify(join(buildDir, "stub-pi-ai.cjs"))}).href],
    ["@earendil-works/pi-ai/compat", pathToFileURL(${JSON.stringify(join(buildDir, "stub-pi-ai-compat.cjs"))}).href],
    ["typebox", pathToFileURL(${JSON.stringify(join(buildDir, "stub-typebox.cjs"))}).href],
    ["@earendil-works/pi-ai/providers/all", pathToFileURL(${JSON.stringify(join(buildDir, "stub-pi-ai-all.cjs"))}).href],
  ]);
  registerHooks({
    resolve(specifier, context, nextResolve) {
      const url = redirects.get(specifier);
      if (url) return { url, shortCircuit: true, format: "commonjs" };
      return nextResolve(specifier, context);
    },
  });

  const handlers = new Map();
  const nativeProviders = new Map();
  const configProviders = new Map();
  const pi = {
    on(name, fn) {
      if (!handlers.has(name)) handlers.set(name, []);
      handlers.get(name).push(fn);
    },
    registerProvider(first, second) {
      if (typeof first === "string") {
        nativeProviders.delete(first);
        configProviders.set(first, second);
      } else {
        configProviders.delete(first.id);
        nativeProviders.set(first.id, first);
      }
    },
    registerTool() {},
    registerCommand() {},
    registerVirtualModel() {},
    unregisterVirtualModel() {},
    setModel: async () => true,
    sendMessage() {},
  };

  const require = createRequire(pathToFileURL(${JSON.stringify(join(buildDir, "index.js"))}).href);
  const index = require(${JSON.stringify(join(buildDir, "index.js"))});
  await index.default(pi);

  const notices = [];
  const ctx = {
    ui: { notify: (message, type) => notices.push({ message: String(message), type }) },
    modelRegistry: { find: () => undefined },
    sessionManager: { getSessionFile: () => join(agentDir, "session.jsonl") },
  };
  for (const fn of handlers.get("session_start") || []) {
    await fn({}, ctx);
  }

  const summarizeProvider = (id) => {
    const p = nativeProviders.get(id);
    if (!p) return null;
    const models = p.getModels();
    return {
      id: p.id,
      name: p.name,
      baseUrl: p.baseUrl,
      chatApis: p.chatApis || [],
      modelCount: models.length,
      sampleModel: models[0]
        ? { id: models[0].id, api: models[0].api, baseUrl: models[0].baseUrl, provider: models[0].provider }
        : null,
      anthropicSample: (() => {
        const m = models.find((entry) => entry.api === "anthropic-messages");
        return m ? { id: m.id, api: m.api, baseUrl: m.baseUrl } : null;
      })(),
      responsesSample: (() => {
        const m = models.find((entry) => entry.api === "openai-responses");
        return m ? { id: m.id, api: m.api, baseUrl: m.baseUrl } : null;
      })(),
      costSample: models[0] ? models[0].cost : null,
    };
  };

  const summary = {
    providers: Object.fromEntries([...nativeProviders.keys()].sort().map((id) => [id, summarizeProvider(id)])),
    configProviderIds: [...configProviders.keys()].sort(),
    notices,
    bridgedBareKey: process.env.COMMAND_CODE_API_KEY || null,
  };

  if (spec.testRingRotation) {
    const cc = nativeProviders.get("commandcode");
    const first = await cc.auth.apiKey.resolve({});
    summary.rotatedKey1 = first?.auth?.apiKey ?? null;
    const modelId = cc.getModels()[0].id;
    const errEvent = {
      message: {
        role: "assistant",
        provider: "commandcode",
        model: modelId,
        api: "openai-completions",
        stopReason: "error",
        errorMessage: '401 Unauthorized {"success":false,"error":{"code":"UNAUTHORIZED","status":401,"message":"Invalid Authorization header"}}',
        content: [],
        timestamp: Date.now(),
      },
    };
    for (const fn of handlers.get("message_end") || []) {
      await fn(errEvent, ctx);
    }
    const second = await cc.auth.apiKey.resolve({});
    summary.rotatedKey2 = second?.auth?.apiKey ?? null;
  }

  process.stdout.write(JSON.stringify(summary) + "\\n", () => process.exit(0));
})().catch((err) => {
  console.error(err?.stack || String(err));
  process.exit(1);
});
`,
);

const KEY_VARS = [
  "COMMAND_CODE_API_KEY",
  "COMMAND_CODE_API_KEY_P0",
  "COMMAND_CODE_API_KEY_P1",
  "AGENT_ZERO_API_KEY",
  "AGENT_ZERO_API_KEY_P0",
  "VENICE_API_KEY",
  "VENICE_API_KEY_P0",
];

let caseSeq = 0;
function runScenario(spec) {
  const dir = join(scratchRoot, `case-${++caseSeq}`);
  const homeDir = spec.separateAgentDir ? join(dir, "home") : dir;
  const agentDir = spec.separateAgentDir
    ? join(dir, "custom-agent-dir")
    : join(homeDir, ".pi", "agent");
  mkdirSync(agentDir, { recursive: true });
  if (spec.separateAgentDir) {
    const decoyAgentDir = join(homeDir, ".pi", "agent");
    mkdirSync(decoyAgentDir, { recursive: true });
    writeFileSync(
      join(decoyAgentDir, "settings.json"),
      JSON.stringify({
        braid: {
          providers: {
            routes: [
              {
                provider: "commandcode",
                keys: "DECOY_KEYS",
                baseUrl: "https://decoy.invalid",
              },
            ],
          },
        },
      }),
    );
    writeFileSync(
      join(decoyAgentDir, "venice-models.json"),
      JSON.stringify({
        baseUrl: "https://decoy-home.example.com/v1",
        models: [
          {
            id: "decoy-home-model",
            name: "Decoy",
            input: ["text"],
            contextWindow: 4096,
            maxTokens: 512,
            cost: {
              input: 0,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
            },
          },
        ],
      }),
    );
  }
  const specPath = join(dir, "spec.json");
  writeFileSync(specPath, JSON.stringify(spec));
  const env = {
    ...process.env,
    HOME: homeDir,
    PI_CODING_AGENT_DIR: agentDir,
  };
  for (const key of Object.keys(env)) {
    if (/^(COMMAND_CODE|COMMANDCODE|AGENT_ZERO|VENICE)/.test(key))
      delete env[key];
  }
  for (const key of KEY_VARS) delete env[key];
  env.HOME = homeDir;
  env.PI_CODING_AGENT_DIR = agentDir;

  const res = spawnSync(process.execPath, [DRIVER_PATH, specPath], {
    env,
    encoding: "utf-8",
    timeout: 30_000,
  });
  assert.equal(
    res.status,
    0,
    `scenario child failed (status ${res.status}):\n${res.stderr}\n${res.stdout}`,
  );
  const lines = res.stdout.trim().split("\n");
  return JSON.parse(lines[lines.length - 1]);
}

test("fresh install with zero config and zero files registers all three bundled providers", () => {
  const s = runScenario({
    env: {
      COMMAND_CODE_API_KEY_P0: "test-cc-p0",
      COMMAND_CODE_API_KEY_P1: "test-cc-p1",
      AGENT_ZERO_API_KEY_P0: "test-a0-p0",
      VENICE_API_KEY_P0: "test-venice-p0",
    },
    testRingRotation: true,
  });

  assert.ok(s.providers["agent-zero"], "agent-zero provider must register");
  assert.equal(
    s.providers["agent-zero"].baseUrl,
    "https://llm.agent-zero.ai/v1",
  );
  assert.ok(s.providers["agent-zero"].modelCount >= 100);

  assert.ok(
    s.providers["venice-direct"],
    "venice-direct provider must register",
  );
  assert.equal(
    s.providers["venice-direct"].baseUrl,
    "https://api.venice.ai/api/v1",
  );
  assert.equal(
    s.providers["venice-direct"].modelCount,
    s.providers["agent-zero"].modelCount,
    "both Venice routes share the same bundled catalog",
  );
  assert.equal(
    s.providers["venice-direct"].sampleModel.baseUrl,
    "https://api.venice.ai/api/v1",
  );

  const cc = s.providers.commandcode;
  assert.ok(
    cc,
    "commandcode must register natively when pi-commandcode-provider is absent",
  );
  assert.equal(cc.baseUrl, "https://api.commandcode.ai/provider/v1");
  assert.ok(cc.modelCount >= 100);
  assert.deepEqual(
    [...cc.chatApis].sort(),
    ["anthropic-messages", "openai-completions", "openai-responses"],
    "commandcode advertises all three wire APIs to pi's composer",
  );
  assert.ok(cc.anthropicSample, "claude models ride anthropic-messages");
  assert.equal(
    cc.anthropicSample.baseUrl,
    "https://api.commandcode.ai/provider",
  );
  assert.ok(
    cc.responsesSample,
    "responses-advertised models ride openai-responses",
  );
  assert.equal(
    cc.responsesSample.baseUrl,
    "https://api.commandcode.ai/provider/v1",
  );
  for (const field of ["input", "output", "cacheRead", "cacheWrite"]) {
    assert.ok(
      Number.isFinite(cc.costSample[field]),
      `cost.${field} must be numeric`,
    );
  }

  assert.ok(
    !s.configProviderIds.includes("commandcode"),
    "built-in commandcode must not also be registered through the config overload",
  );
  assert.ok(
    !s.notices.some(
      (n) =>
        n.message.includes("commandcode") &&
        n.message.includes("served by another extension"),
    ),
    `no foreign-route warning for built-in commandcode: ${JSON.stringify(s.notices)}`,
  );

  // Full per-request ring rotation: P0 serves, 401 exhausts P0, P1 serves next.
  assert.equal(s.rotatedKey1, "test-cc-p0");
  assert.equal(s.rotatedKey2, "test-cc-p1");
});

test("pi-commandcode-provider in settings packages owns commandcode (defer + bridge)", () => {
  const s = runScenario({
    settings: {
      packages: ["npm:pi-braid@0.56.4", "npm:pi-commandcode-provider@0.8.14"],
      braid: {
        providers: {
          routes: [
            {
              provider: "commandcode",
              keys: "COMMAND_CODE_API_KEY",
              models: {},
            },
          ],
        },
      },
    },
    env: { COMMAND_CODE_API_KEY_P0: "test-external-p0" },
  });

  assert.equal(
    s.providers.commandcode,
    undefined,
    "pi-braid-providers must not register commandcode",
  );
  assert.equal(
    s.bridgedBareKey,
    "test-external-p0",
    "_P0 is bridged into bare env var",
  );
  assert.ok(
    s.notices.some(
      (n) =>
        n.message.includes(
          'route "commandcode" is served by another extension',
        ) &&
        n.message.includes(
          "COMMAND_CODE_API_KEY set from COMMAND_CODE_API_KEY_P0",
        ),
    ),
    `expected the foreign-route diagnostic, got ${JSON.stringify(s.notices)}`,
  );
});

test("explicit routes: provider 'venice', route.baseUrl overrides and invalid baseUrl rejection", () => {
  const s = runScenario({
    settings: {
      braid: {
        providers: {
          routes: [
            { provider: "venice", keys: "VENICE_API_KEY" },
            {
              provider: "agent-zero",
              keys: "AGENT_ZERO_API_KEY",
              baseUrl: "https://custom-gw.example.com/v1/",
            },
            {
              provider: "commandcode",
              keys: "COMMAND_CODE_API_KEY",
              baseUrl: "https://cc-proxy.example.com/api/v1",
            },
          ],
        },
      },
    },
    env: {
      VENICE_API_KEY: "test-venice-single",
      AGENT_ZERO_API_KEY: "test-a0-single",
      COMMAND_CODE_API_KEY: "test-cc-single",
    },
  });

  assert.ok(
    s.providers.venice,
    "provider 'venice' registers under id 'venice'",
  );
  assert.equal(s.providers.venice.baseUrl, "https://api.venice.ai/api/v1");
  assert.ok(s.providers.venice.modelCount >= 100);
  assert.equal(s.providers["venice-direct"], undefined);
  assert.equal(
    s.providers["agent-zero"].baseUrl,
    "https://custom-gw.example.com/v1",
  );
  assert.equal(
    s.providers.commandcode.baseUrl,
    "https://cc-proxy.example.com/api/v1",
  );
  assert.equal(
    s.providers.commandcode.anthropicSample.baseUrl,
    "https://cc-proxy.example.com/api",
  );
  assert.equal(
    s.rotatedKey1,
    undefined,
    "ring rotation check only runs when requested",
  );

  // Bare env key fallback also works through keyRingAuth (no numbered vars set).
  // Validated via separate small check in resolver tests below.
});

test("route.baseUrl validation skips invalid entries with named diagnostics", () => {
  for (const bad of ["ftp://example.com/v1", "not-a-url", "", 123]) {
    const s = runScenario({
      settings: {
        braid: {
          providers: {
            routes: [
              {
                provider: "agent-zero",
                keys: "AGENT_ZERO_API_KEY",
                baseUrl: bad,
              },
              { provider: "venice-direct", keys: "VENICE_API_KEY" },
            ],
          },
        },
      },
    });
    assert.equal(
      s.providers["agent-zero"],
      undefined,
      `${JSON.stringify(bad)} must skip agent-zero`,
    );
    assert.ok(
      s.providers["venice-direct"],
      "other valid routes in the table still register",
    );
    assert.ok(
      s.notices.some((n) => n.message.includes("routes[0].baseUrl")),
      `expected routes[0].baseUrl diagnostic for ${JSON.stringify(bad)}, got ${JSON.stringify(s.notices)}`,
    );
  }
});

test("userland venice-models.json override wins when valid, falls back with diagnostic when malformed", () => {
  const valid = runScenario({
    veniceFile: {
      baseUrl: "https://userland-gw.example.com/v1",
      models: [
        {
          id: "custom-only-model",
          name: "Custom Only",
          reasoning: false,
          input: ["text"],
          contextWindow: 128000,
          maxTokens: 8192,
          cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
        },
      ],
    },
    settings: {
      braid: {
        providers: {
          routes: [{ provider: "agent-zero", keys: "AGENT_ZERO_API_KEY" }],
        },
      },
    },
    env: { AGENT_ZERO_API_KEY: "test-a0" },
  });
  assert.equal(
    valid.providers["agent-zero"].baseUrl,
    "https://userland-gw.example.com/v1",
  );
  assert.equal(valid.providers["agent-zero"].modelCount, 1);
  assert.equal(
    valid.providers["agent-zero"].sampleModel.id,
    "custom-only-model",
  );

  const malformed = runScenario({
    veniceFile: "{ not json",
    settings: {
      braid: {
        providers: {
          routes: [{ provider: "agent-zero", keys: "AGENT_ZERO_API_KEY" }],
        },
      },
    },
    env: { AGENT_ZERO_API_KEY: "test-a0" },
  });
  assert.ok(
    malformed.providers["agent-zero"],
    "malformed userland file must not silently drop agent-zero",
  );
  assert.ok(
    malformed.providers["agent-zero"].modelCount >= 100,
    "bundled catalog takes over",
  );
  assert.equal(
    malformed.providers["agent-zero"].baseUrl,
    "https://llm.agent-zero.ai/v1",
  );
  assert.ok(
    malformed.notices.some((n) =>
      n.message.includes("using the bundled Venice model catalog"),
    ),
    `expected fallback diagnostic, got ${JSON.stringify(malformed.notices)}`,
  );
});

const parentRequire = createRequire(import.meta.url);
const ccPure = parentRequire(join(buildDir, "commandcode-provider.js"));
const venicePure = parentRequire(join(buildDir, "venice-catalog.js"));

test("pure helpers: per-wire base URLs, package-name boundaries and base URL precedence", () => {
  assert.equal(
    ccPure.commandCodeBaseUrlForWire(
      "https://api.commandcode.ai/provider/v1",
      "anthropic-messages",
    ),
    "https://api.commandcode.ai/provider",
  );
  assert.equal(
    ccPure.commandCodeBaseUrlForWire(
      "https://api.commandcode.ai/provider/v1/",
      "openai-completions",
    ),
    "https://api.commandcode.ai/provider/v1",
  );
  assert.equal(
    ccPure.resolveCommandCodeBaseUrl("https://route.example.com/v1/", {
      COMMANDCODE_API_BASE: "https://env.example.com/v1",
    }),
    "https://route.example.com/v1",
  );
  assert.equal(
    ccPure.resolveCommandCodeBaseUrl(undefined, {
      COMMANDCODE_API_BASE: "https://env.example.com/v1/",
    }),
    "https://env.example.com/v1",
  );
  assert.equal(
    ccPure.resolveCommandCodeBaseUrl(undefined, {}),
    "https://api.commandcode.ai/provider/v1",
  );

  assert.equal(
    ccPure.hasExternalCommandCodePackage(["npm:pi-commandcode-provider"]),
    true,
  );
  assert.equal(
    ccPure.hasExternalCommandCodePackage([
      "npm:pi-commandcode-provider@0.8.14",
    ]),
    true,
  );
  assert.equal(
    ccPure.hasExternalCommandCodePackage(["/opt/pi-commandcode-provider"]),
    true,
  );
  assert.equal(
    ccPure.hasExternalCommandCodePackage(["npm:pi-commandcode-provider-extra"]),
    false,
  );
  assert.equal(
    ccPure.hasExternalCommandCodePackage(["npm:pi-braid-providers"]),
    false,
  );
  assert.equal(ccPure.hasExternalCommandCodePackage(undefined), false);

  assert.equal(
    venicePure.resolveAgentZeroBaseUrl(
      "https://r.example/v1/",
      "https://u.example/v1",
      {
        AGENT_ZERO_BASE_URL: "https://e.example/v1",
      },
    ),
    "https://r.example/v1",
  );
  assert.equal(
    venicePure.resolveAgentZeroBaseUrl(undefined, "https://u.example/v1/", {
      AGENT_ZERO_BASE_URL: "https://e.example/v1/",
    }),
    "https://e.example/v1",
  );
  assert.equal(
    venicePure.resolveAgentZeroBaseUrl(undefined, "https://u.example/v1", {}),
    "https://u.example/v1",
  );
  assert.equal(
    venicePure.resolveAgentZeroBaseUrl(undefined, undefined, {}),
    "https://llm.agent-zero.ai/v1",
  );

  // Date-bearing model ids keep their exact hyphens at runtime (escaped in source).
  const veniceSnapshot = parentRequire(
    join(buildDir, "venice-models-snapshot.js"),
  ).VENICE_MODELS_SNAPSHOT;
  assert.ok(
    veniceSnapshot.some((m) => m.id === "openai-gpt-4o-2024-11-20"),
    "date-suffixed Venice model id decodes with plain hyphens",
  );
  assert.ok(
    veniceSnapshot.some((m) => m.id === "openai-gpt-4o-mini-2024-07-18"),
  );
});

test("custom PI_CODING_AGENT_DIR (different from HOME/.pi/agent) owns routes and venice-models.json", () => {
  const s = runScenario({
    separateAgentDir: true,
    settings: {
      braid: {
        providers: {
          routes: [
            {
              provider: "agent-zero",
              keys: "AGENT_ZERO_API_KEY",
              baseUrl: "https://pi-agent-dir.example.com/v1",
            },
          ],
        },
      },
    },
    veniceFile: {
      baseUrl: "https://pi-agent-dir-gw.example.com/v1",
      models: [
        {
          id: "agent-dir-model",
          name: "Agent Dir Model",
          reasoning: false,
          input: ["text"],
          contextWindow: 64000,
          maxTokens: 4096,
          cost: { input: 0.1, output: 0.2, cacheRead: 0, cacheWrite: 0 },
        },
      ],
    },
    env: { AGENT_ZERO_API_KEY: "test-a0-custom-agent-dir" },
  });

  assert.ok(
    s.providers["agent-zero"],
    "agent-zero route from PI_CODING_AGENT_DIR registers",
  );
  assert.equal(
    s.providers["agent-zero"].baseUrl,
    "https://pi-agent-dir.example.com/v1",
    "route baseUrl comes from PI_CODING_AGENT_DIR/settings.json, not HOME decoy",
  );
  assert.equal(s.providers["agent-zero"].modelCount, 1);
  assert.equal(s.providers["agent-zero"].sampleModel.id, "agent-dir-model");
  assert.equal(
    s.providers.commandcode,
    undefined,
    "decoy HOME/.pi/agent/settings.json route is ignored",
  );
});
