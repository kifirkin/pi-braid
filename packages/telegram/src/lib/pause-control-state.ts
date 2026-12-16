/**
 * Pause-control state: the persisted pause flag.
 *
 * A sibling part of the pause-control module (`./pause-control.ts` is the
 * entry and re-exports this surface). Owns the `PauseState` shape, the
 * `braid.telegram.pauseStateFile` override, the write/read path resolution,
 * and load/save/get of the flag on disk.
 */

import { readFile, writeFile, rename, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { existsSync, readFileSync } from "node:fs";
import { defaultPauseStateFile, legacyPauseStateFile } from "./state-paths.js";

export interface PauseState {
  paused: boolean;
  /** Epoch ms of the last pause/resume transition (0 when never changed). */
  updatedAt: number;
}

/** settings.json (pi-native) — braid.telegram block, mirrors braid-settings.ts. */
const SETTINGS_PATH = join(homedir(), ".pi", "agent", "settings.json");

interface BraidSettings {
  braid?: {
    telegram?: {
      /** Override for the pause-state file path (default: defaultPauseStateFile()). */
      pauseStateFile?: string;
    };
  };
}

/** The `braid.telegram.pauseStateFile` override, or undefined. Never throws. */
function configuredPauseStateFile(): string | undefined {
  try {
    if (existsSync(SETTINGS_PATH)) {
      const parsed = JSON.parse(
        readFileSync(SETTINGS_PATH, "utf8"),
      ) as BraidSettings;
      const override = parsed?.braid?.telegram?.pauseStateFile;
      if (typeof override === "string" && override.trim())
        return override.trim();
    }
  } catch {
    // non-fatal — fall through to the default
  }
  return undefined;
}

/**
 * Write resolution: `braid.telegram.pauseStateFile` when configured, else the
 * braid-root default. Every write goes here — the pre-move agent-dir file is
 * read-only history. Null when no absolute root resolves: the caller refuses
 * to persist instead of writing beside the cwd.
 */
export function resolvePauseStateFile(): string | null {
  return configuredPauseStateFile() ?? defaultPauseStateFile();
}

/**
 * Read resolution: the configured override, else the braid-root file when it
 * exists, else the pre-move agent-dir file when that exists (so a pause set
 * before the relocation keeps holding), else the braid-root path (a miss the
 * caller treats as "not paused"). Null when no absolute root resolves.
 */
export function resolvePauseStateReadFile(): string | null {
  const configured = configuredPauseStateFile();
  if (configured) return configured;
  const current = defaultPauseStateFile();
  if (current !== null && existsSync(current)) return current;
  const legacy = legacyPauseStateFile();
  if (legacy !== null && existsSync(legacy)) return legacy;
  return current;
}

/** Read the pause state; a missing/corrupt file means "not paused" (never throws). */
export async function loadPauseState(
  stateFile: string | null,
): Promise<PauseState> {
  if (stateFile === null) return { paused: false, updatedAt: 0 };
  try {
    const raw = await readFile(stateFile, "utf8");
    const parsed = JSON.parse(raw) as Partial<PauseState>;
    return {
      paused: parsed?.paused === true,
      updatedAt: Number(parsed?.updatedAt) || 0,
    };
  } catch {
    return { paused: false, updatedAt: 0 };
  }
}

/**
 * Persist the pause state ATOMICALLY (write-temp-rename): the JSON is written
 * to `<stateFile>.tmp` first, then renamed over the target, so a crash
 * mid-write can never leave a truncated state file behind.
 */
export async function savePauseState(
  stateFile: string,
  state: PauseState,
): Promise<void> {
  const dir = dirname(stateFile);
  try {
    await mkdir(dir, { recursive: true });
  } catch {
    // parent may already exist; write will surface real errors
  }
  const tmp = `${stateFile}.tmp`;
  await writeFile(tmp, JSON.stringify(state, null, 2) + "\n", "utf8");
  await rename(tmp, stateFile);
}

/**
 * Exported read seam for the CONSUMER (orchestrator): check the persisted
 * pause flag before processing inbound. `stateFile` defaults to the resolved
 * settings/default path. Never throws.
 */
export async function getPauseState(
  stateFile: string | null = resolvePauseStateReadFile(),
): Promise<PauseState> {
  return loadPauseState(stateFile);
}
