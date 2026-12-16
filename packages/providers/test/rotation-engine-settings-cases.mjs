/**
 * rotation-engine-settings-cases.mjs
 *
 * The `braid.providers` settings surface: `probeFreshnessMs` resolution
 * (default, explicit, off switch, unusable diagnosed) and `modelFallback`
 * resolution (default, order preserved, duplicates dropped, invalid entries
 * diagnosed by index).
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { check } from "./rotation-engine-harness.mjs";

export function runSettingsCases(ctx) {
  const { rl, scratch } = ctx;
  // ── braid.providers.probeFreshnessMs on the settings surface ────────
  {
    const dir = join(scratch, ".pi", "agent");
    mkdirSync(dir, { recursive: true });
    const settingsFile = join(dir, "settings.json");
    const readWith = (providers) => {
      writeFileSync(settingsFile, JSON.stringify({ braid: { providers } }));
      return rl.readProvidersSettingsFromSettings();
    };
    check(
      "settings: probeFreshnessMs defaults to 15 minutes, silently",
      (() => {
        rmSync(settingsFile, { force: true });
        const s = rl.readProvidersSettingsFromSettings();
        return s.probeFreshnessMs === 900_000 && s.diagnostics.length === 0;
      })(),
    );
    check(
      "settings: an explicit probeFreshnessMs survives resolution",
      readWith({
        routes: [{ provider: "agent-zero", keys: "A0_KEY" }],
        probeFreshnessMs: 60_000,
      }).probeFreshnessMs === 60_000,
    );
    check(
      "settings: 0 and a negative value are the off switch, kept verbatim",
      readWith({
        routes: [{ provider: "agent-zero", keys: "A0_KEY" }],
        probeFreshnessMs: 0,
      }).probeFreshnessMs === 0 &&
        readWith({
          routes: [{ provider: "agent-zero", keys: "A0_KEY" }],
          probeFreshnessMs: -1,
        }).probeFreshnessMs === -1,
    );
    check(
      "settings: an unusable probeFreshnessMs keeps the default and is diagnosed",
      (() => {
        const s = readWith({
          routes: [{ provider: "agent-zero", keys: "A0_KEY" }],
          probeFreshnessMs: "15m",
        });
        return (
          s.probeFreshnessMs === 900_000 &&
          s.diagnostics.length === 1 &&
          s.diagnostics[0] === "probeFreshnessMs: must be a finite number"
        );
      })(),
    );
    check(
      "settings: probeFreshnessMs is read on the legacy path too",
      (() => {
        const s = readWith({
          lastResort: { "agent-zero": "venice-direct" },
          probeFreshnessMs: 120_000,
        });
        return (
          s.probeFreshnessMs === 120_000 &&
          s.routesConfigured === false &&
          s.diagnostics.length === 1 &&
          s.diagnostics[0].includes("lastResort")
        );
      })(),
    );
    check(
      "settings: modelFallback defaults to empty, silently",
      (() => {
        rmSync(settingsFile, { force: true });
        const s = rl.readProvidersSettingsFromSettings();
        return s.modelFallback.length === 0 && s.diagnostics.length === 0;
      })(),
    );
    check(
      "settings: an explicit modelFallback keeps its order and drops duplicates",
      JSON.stringify(
        readWith({
          routes: [{ provider: "agent-zero", keys: "A0_KEY" }],
          modelFallback: ["model/b", "model/a", "model/b"],
        }).modelFallback,
      ) === '["model/b","model/a"]',
    );
    check(
      "settings: a non-array modelFallback is inert and diagnosed",
      (() => {
        const s = readWith({
          routes: [{ provider: "agent-zero", keys: "A0_KEY" }],
          modelFallback: "model/b",
        });
        return (
          s.modelFallback.length === 0 &&
          s.diagnostics.length === 1 &&
          s.diagnostics[0] === "modelFallback: must be an array of model ids"
        );
      })(),
    );
    check(
      "settings: an invalid fallback entry is dropped and named by index",
      (() => {
        const s = readWith({
          routes: [{ provider: "agent-zero", keys: "A0_KEY" }],
          modelFallback: ["model/a", 5, "  "],
        });
        return (
          JSON.stringify(s.modelFallback) === '["model/a"]' &&
          s.diagnostics.length === 2 &&
          s.diagnostics[0] ===
            "modelFallback[1]: must be a non-empty model id" &&
          s.diagnostics[1] === "modelFallback[2]: must be a non-empty model id"
        );
      })(),
    );
    rmSync(settingsFile, { force: true });
  }
}
