#!/usr/bin/env node
/**
 * route-output-cap.test.mjs
 *
 * A route's output ceiling: declared with the route, applied to every model
 * entry this package builds for it, and reported when it corrects the
 * catalogue.
 *
 * Covers:
 *   1. `resolveRoutesConfig` carries `maxOutputTokens` onto the route, and an
 *      entry that declares none resolves to the shape it had before the field
 *      existed (no `maxOutputTokens` key at all).
 *   2. The same resolver SKIPS an entry whose ceiling is present but is not a
 *      positive integer, with one diagnostic naming the entry's index and the
 *      field. A skipped entry is not registered at all: a route that silently
 *      lost its ceiling fails every request the ceiling existed to save.
 *   3. `toModels` clamps a catalogue value above the route's ceiling.
 *   4. `toModels` passes the catalogue value through untouched when the route
 *      declares no ceiling — the planted control. A porthole into a changed
 *      builder is only a check if it fails when the passthrough regresses.
 *   5. `toModels` never raises a catalogue value below the ceiling, and never
 *      reports a correction that did not happen.
 *   6. A clamp is reported once per route and model rather than once per call,
 *      and the line names the route, the model id, the catalogue value and the
 *      applied value.
 *
 * Harness: as the other suites in this package — the REAL modules are compiled
 * with the package's own local tsc (CJS emit) into
 * <repoRoot>/.output-cap-build/ and driven with no network. index.ts imports
 * pi-ai (ESM-only) and typebox at runtime, so the fixture redirects exactly
 * those specifiers to local stubs through `module.registerHooks`; the model
 * builder under test needs neither. HOME is redirected to an isolated temp dir
 * so key-ring persistence and settings reads never touch ~/.pi/agent.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const pkgRoot = resolve(here, "..");
const repoRoot = resolve(pkgRoot, "..", "..");
const tscBin = join(pkgRoot, "node_modules", "typescript", "bin", "tsc");
// Built at the repo ROOT, not under packages/providers: the providers
// package.json has "type": "module" (which would make emitted .js load as ESM
// and break CJS "exports"), while the repo root has no "type" (CJS default).
// The dir is transient and cleaned after every run.
const buildDir = join(repoRoot, ".output-cap-build");

// The catalogue the fixture builds model entries from: one model whose vendor
// figure the endpoint under test refuses, and one that already fits.
const OVERSIZED = {
  id: "cap-model-oversized",
  name: "Oversized",
  contextWindow: 1000000,
  maxTokens: 262144,
};
const FITTING = { id: "cap-model-fitting", name: "Fitting", maxTokens: 65536 };
const ROUTE_CEILING = 131072;

let failures = 0;
let total = 0;
function check(name, cond, extra) {
  total++;
  if (cond) console.log(`  ok - ${name}`);
  else {
    failures++;
    console.error(`  FAIL - ${name}${extra ? " (" + extra + ")" : ""}`);
  }
}

/**
 * Runtime stubs for the two third-party packages index.ts imports (pi-ai is
 * ESM-only and typebox ships ESM builds). Neither is exercised here: the test
 * builds model entries and reads a route table, and every provider call sits
 * inside the extension factory this fixture never runs.
 */
const STUBS = {
  "@earendil-works/pi-ai": `module.exports = { createProvider: (config) => config };`,
  "@earendil-works/pi-ai/compat": `module.exports = {
  completeSimple: () => {
    throw new Error("stub: the output-ceiling fixture never calls a provider");
  },
  openAICompletionsApi: () => ({}),
};`,
  typebox: `module.exports = {
  Type: new Proxy({}, { get: () => () => ({}) }),
};`,
};

/** Write one stub per specifier and redirect those specifiers at load time. */
function installStubs() {
  const redirects = new Map();
  for (const [specifier, source] of Object.entries(STUBS)) {
    const file = join(
      buildDir,
      `stub-${specifier.replace(/[^a-z0-9]+/gi, "-")}.cjs`,
    );
    writeFileSync(file, source + "\n");
    redirects.set(specifier, pathToFileURL(file).href);
  }
  registerHooks({
    resolve(specifier, context, nextResolve) {
      const url = redirects.get(specifier);
      if (url) return { url, shortCircuit: true, format: "commonjs" };
      return nextResolve(specifier, context);
    },
  });
}

/** Compile the extension entry (and everything it imports) to CJS and load it. */
function loadModules() {
  rmSync(buildDir, { recursive: true, force: true });
  mkdirSync(buildDir, { recursive: true });

  const args = [
    tscBin,
    "--ignoreConfig", // sources passed on CLI; the package tsconfig.json is intentionally bypassed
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
  ];
  const tsc = spawnSync("node", args, { cwd: pkgRoot, encoding: "utf-8" });
  if (tsc.status !== 0) {
    console.error(
      "tsc emit failed:\n" + (tsc.stdout || "") + (tsc.stderr || ""),
    );
    process.exit(1);
  }
  if (!process.env.PI_BRAID_PROVIDER_QUIET && tsc.stdout)
    console.log(tsc.stdout.trim());

  installStubs();
  const require = createRequire(import.meta.url);
  return {
    index: require(join(buildDir, "index.js")),
    rl: require(join(buildDir, "ring-lifecycle.js")),
  };
}

async function run() {
  const scratch = mkdtempSync(join(tmpdir(), "pi-braid-output-cap-"));
  const previousHome = process.env.HOME;
  try {
    process.env.HOME = scratch;
    const { index, rl } = loadModules();
    const { toModels, createOutputCeilingReporter } = index;
    const { resolveRoutesConfig } = rl;

    // ── 1. The resolver carries the ceiling ────────────────────────────────
    {
      const resolved = resolveRoutesConfig([
        {
          provider: "cap-route",
          keys: "CAP_ROUTE_API_KEY",
          maxOutputTokens: ROUTE_CEILING,
        },
      ]);
      check(
        "resolver carries maxOutputTokens onto the route",
        resolved.routes.length === 1 &&
          resolved.routes[0].maxOutputTokens === ROUTE_CEILING,
        JSON.stringify(resolved.routes),
      );
      check(
        "a valid ceiling raises no diagnostic",
        resolved.diagnostics.length === 0,
        resolved.diagnostics.join(" | "),
      );

      const bare = resolveRoutesConfig([
        { provider: "cap-route", keys: "CAP_ROUTE_API_KEY" },
      ]);
      check(
        "a route that declares no ceiling keeps its previous shape",
        bare.routes.length === 1 &&
          !Object.prototype.hasOwnProperty.call(
            bare.routes[0],
            "maxOutputTokens",
          ),
        JSON.stringify(bare.routes),
      );
    }

    // ── 2. A ceiling that is not a positive integer skips the entry ───────
    for (const value of ["131072", 0, -1, 1.5]) {
      const resolved = resolveRoutesConfig([
        {
          provider: "cap-route",
          keys: "CAP_ROUTE_API_KEY",
          maxOutputTokens: value,
        },
      ]);
      const label = JSON.stringify(value);
      check(
        `maxOutputTokens ${label} skips the entry`,
        resolved.routes.length === 0,
        JSON.stringify(resolved.routes),
      );
      check(
        `maxOutputTokens ${label} yields exactly one diagnostic`,
        resolved.diagnostics.length === 1,
        JSON.stringify(resolved.diagnostics),
      );
      check(
        `maxOutputTokens ${label} diagnostic names the index and the field`,
        resolved.diagnostics.length === 1 &&
          /^routes\[0\]\.maxOutputTokens: /.test(resolved.diagnostics[0]),
        resolved.diagnostics[0],
      );
    }
    {
      // The index in the diagnostic is the entry's own position, not a constant.
      const resolved = resolveRoutesConfig([
        {
          provider: "cap-route",
          keys: "CAP_ROUTE_API_KEY",
          maxOutputTokens: ROUTE_CEILING,
        },
        {
          provider: "cap-route-2",
          keys: "CAP_ROUTE_2_API_KEY",
          maxOutputTokens: -1,
        },
      ]);
      check(
        "a skipped entry is the only one missing, named by its own index",
        resolved.routes.length === 1 &&
          resolved.routes[0].provider === "cap-route" &&
          resolved.diagnostics.length === 1 &&
          /^routes\[1\]\.maxOutputTokens: /.test(resolved.diagnostics[0]),
        `${JSON.stringify(resolved.routes)} / ${resolved.diagnostics.join(" | ")}`,
      );
    }

    // ── 3. The builder clamps to the route's ceiling ───────────────────────
    {
      const models = toModels(
        "cap-route",
        "https://endpoint.invalid",
        [OVERSIZED],
        ROUTE_CEILING,
      );
      check(
        "catalogue 262144 under a route ceiling of 131072 yields 131072",
        models.length === 1 && models[0].maxTokens === ROUTE_CEILING,
        JSON.stringify(models.map((m) => m.maxTokens)),
      );
    }

    // ── 4. The planted control: no ceiling, no correction ─────────────────
    {
      const models = toModels("cap-route", "https://endpoint.invalid", [
        OVERSIZED,
      ]);
      check(
        "catalogue 262144 with no route ceiling yields 262144",
        models.length === 1 && models[0].maxTokens === OVERSIZED.maxTokens,
        JSON.stringify(models.map((m) => m.maxTokens)),
      );
    }

    // ── 5. A ceiling raises nothing and reports nothing it did not change ─
    {
      const lines = [];
      const report = createOutputCeilingReporter((message) =>
        lines.push(message),
      );
      const models = toModels(
        "cap-route",
        "https://endpoint.invalid",
        [FITTING, OVERSIZED],
        ROUTE_CEILING,
        report,
      );
      check(
        "a model below the ceiling keeps its catalogue value",
        models[0].maxTokens === FITTING.maxTokens,
        JSON.stringify(models.map((m) => m.maxTokens)),
      );
      check(
        "a model above the ceiling is clamped",
        models[1].maxTokens === ROUTE_CEILING,
        JSON.stringify(models.map((m) => m.maxTokens)),
      );
      check(
        "only the corrected model is reported",
        lines.length === 1,
        JSON.stringify(lines),
      );
    }

    // ── 6. One line per route and model, naming both numbers ──────────────
    {
      const lines = [];
      const report = createOutputCeilingReporter((message) =>
        lines.push(message),
      );
      for (let pass = 0; pass < 2; pass++) {
        toModels(
          "cap-route",
          "https://endpoint.invalid",
          [OVERSIZED],
          ROUTE_CEILING,
          report,
        );
      }
      check(
        "a route and model corrected twice is reported once",
        lines.length === 1,
        JSON.stringify(lines),
      );
      const line = lines[0] ?? "";
      check(
        "the line names the route, the model, the catalogue value and the applied value",
        line.includes("cap-route") &&
          line.includes(OVERSIZED.id) &&
          line.includes(String(OVERSIZED.maxTokens)) &&
          line.includes(String(ROUTE_CEILING)),
        line,
      );

      // Two routes correcting the same model id are two corrections, not one.
      const perRoute = [];
      const reportPerRoute = createOutputCeilingReporter((message) =>
        perRoute.push(message),
      );
      toModels(
        "cap-route",
        "https://endpoint.invalid",
        [OVERSIZED],
        ROUTE_CEILING,
        reportPerRoute,
      );
      toModels(
        "cap-route-2",
        "https://endpoint.invalid",
        [OVERSIZED],
        ROUTE_CEILING,
        reportPerRoute,
      );
      check(
        "the same model id on two routes is two corrections",
        perRoute.length === 2,
        JSON.stringify(perRoute),
      );
    }

    // ── 7. The correction reaches the owner at session start ───────────────
    {
      // A catalogue whose vendor figure the endpoint refuses, and the one
      // route that declares what the endpoint takes. The extension is driven
      // the way pi drives it: the factory registers, and session_start is the
      // first context carrying the notify sink the load-time collector could
      // not have used.
      mkdirSync(join(scratch, ".pi", "agent"), { recursive: true });
      writeFileSync(
        join(scratch, ".pi", "agent", "venice-models.json"),
        JSON.stringify({
          baseUrl: "https://endpoint.invalid",
          models: [OVERSIZED],
        }),
      );
      writeFileSync(
        join(scratch, ".pi", "agent", "settings.json"),
        JSON.stringify({
          braid: {
            providers: {
              routes: [
                {
                  provider: "agent-zero",
                  keys: "AGENT_ZERO_API_KEY",
                  maxOutputTokens: ROUTE_CEILING,
                  venicePayload: true,
                },
              ],
            },
          },
        }),
      );

      const handlers = new Map();
      const fakePi = {
        on: (name, handler) => handlers.set(name, handler),
        registerProvider: () => {},
        registerTool: () => {},
        registerVirtualModel: () => {},
        setModel: () => true,
        sendMessage: () => {},
      };
      await index.default(fakePi);

      const notices = [];
      handlers.get("session_start")(
        {},
        { ui: { notify: (message, type) => notices.push({ message, type }) } },
      );
      const corrections = notices.filter((notice) =>
        notice.message.includes(OVERSIZED.id),
      );
      check(
        "the extension reports the correction once the notify sink exists",
        corrections.length === 1,
        JSON.stringify(notices),
      );
      const reported = corrections[0] ?? { message: "", type: "" };
      check(
        "the report names the route, the model, the catalogue value and the applied value",
        reported.message.includes("agent-zero") &&
          reported.message.includes(OVERSIZED.id) &&
          reported.message.includes(String(OVERSIZED.maxTokens)) &&
          reported.message.includes(String(ROUTE_CEILING)),
        reported.message,
      );
      check(
        "the report is raised as a warning",
        reported.type === "warning",
        reported.type,
      );
    }
  } finally {
    process.env.HOME = previousHome;
    rmSync(buildDir, { recursive: true, force: true });
    rmSync(scratch, { recursive: true, force: true });
  }

  console.log(`\n${total - failures}/${total} checks passed`);
  if (failures > 0) {
    console.error(`FAIL - ${failures} check(s) failed`);
    process.exit(1);
  }
  console.log("PASS");
}

await run();
