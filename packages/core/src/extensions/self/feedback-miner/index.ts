/**
 * Passive owner-feedback miner trigger.
 *
 * On session start and shutdown, starts the bounded miner in a detached child
 * when the persisted throttle allows it. Proposal-only: it writes candidate
 * records into the self-review store and never injects prompt text or edits
 * prompts, skills, or identity files. Non-seat delegated sessions and headless
 * children are skipped by the role marker guard.
 */

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { braidDir } from "../../../lib/config/braid-paths.js";
import { createLogger } from "../../../lib/core/logger.js";
import { SESSION_SHUTDOWN, SESSION_START } from "../../../lib/core/event-names.js";
import { isMinerDue } from "../../../lib/harness/owner-feedback-miner.js";

const log = createLogger("feedback-miner");

export const FEEDBACK_MINER_INTERVAL_MS = 4 * 60 * 60 * 1000;
export const FEEDBACK_MINER_TIMEOUT_MS = 15_000;
export const FEEDBACK_MINER_MAX_AGE_HOURS = 72;
export const FEEDBACK_MINER_SESSION_LIMIT = 120;

/** Resolve the package root from either dist/ or src/ module locations. */
function packageRoot(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
}

function minerScriptPath(): string | null {
  const override = process.env.BRAID_FEEDBACK_MINER_SCRIPT;
  if (override && override.trim() && existsSync(override)) return resolve(override);
  const packaged = join(packageRoot(), "scripts", "mine-owner-feedback.mjs");
  return existsSync(packaged) ? packaged : null;
}

function sessionsDir(): string {
  const agentDir = process.env.PI_CODING_AGENT_DIR;
  if (agentDir && isAbsolute(agentDir)) return join(agentDir, "sessions");
  return join(homedir(), ".pi", "agent", "sessions");
}

function isDisabled(): boolean {
  const value = String(process.env.BRAID_FEEDBACK_MINER ?? "")
    .trim()
    .toLowerCase();
  return value === "0" || value === "false" || value === "off" || value === "no";
}

/** Any non-empty role marker identifies a delegated or headless child. */
function isDelegatedRole(): boolean {
  const marker = process.env.BRAID_SESSION_ROLE;
  return typeof marker === "string" && marker.trim().length > 0;
}

interface TriggerState {
  schema?: number;
  lastRunAt?: string | null;
  lastMinedAt?: string | null;
  lastSpawnAt?: string;
  lastTriggerPid?: number;
  [key: string]: unknown;
}

function readTriggerState(statePath: string): TriggerState {
  try {
    if (!existsSync(statePath)) return {};
    const parsed = JSON.parse(readFileSync(statePath, "utf8"));
    return parsed && typeof parsed === "object" ? (parsed as TriggerState) : {};
  } catch {
    return {};
  }
}

function writeTriggerState(statePath: string, state: TriggerState): void {
  try {
    mkdirSync(dirname(statePath), { recursive: true });
    const tmp = `${statePath}.trigger-${process.pid}-${Date.now()}`;
    writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, "utf8");
    renameSync(tmp, statePath);
  } catch {
    // A failed throttle record must never break the host session.
  }
}

export function tryStartFeedbackMiner(nowMs = Date.now()): boolean {
  try {
    if (isDisabled()) return false;
    if (isDelegatedRole()) return false;
    const script = minerScriptPath();
    if (!script) return false;
    const storeDir = join(braidDir(), "self-review");
    const statePath = join(storeDir, "feedback-miner-state.json");
    const state = readTriggerState(statePath);
    const last = state.lastRunAt ?? state.lastSpawnAt;
    if (!isMinerDue(last, nowMs, FEEDBACK_MINER_INTERVAL_MS)) return false;
    writeTriggerState(statePath, {
      ...state,
      schema: 1,
      lastSpawnAt: new Date(nowMs).toISOString(),
      lastTriggerPid: process.pid,
    });
    const child = spawn(
      process.execPath,
      [
        script,
        "--self-review-store",
        storeDir,
        "--sessions",
        sessionsDir(),
        "--max-age-hours",
        String(FEEDBACK_MINER_MAX_AGE_HOURS),
        "--limit-sessions",
        String(FEEDBACK_MINER_SESSION_LIMIT),
        "--max-runtime-ms",
        String(FEEDBACK_MINER_TIMEOUT_MS - 1_000),
      ],
      { detached: true, stdio: "ignore" },
    );
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // Child already exited.
      }
    }, FEEDBACK_MINER_TIMEOUT_MS);
    timer.unref();
    child.on("error", (error) => {
      log.debug(`[feedback-miner] spawn skipped: ${error.message}`);
    });
    child.unref();
    return true;
  } catch (error) {
    log.debug(
      `[feedback-miner] trigger skipped: ${error instanceof Error ? error.message : String(error)}`,
    );
    return false;
  }
}

export default function feedbackMinerExtension(pi: ExtensionAPI): void {
  pi.on(SESSION_START, () => {
    tryStartFeedbackMiner();
  });
  pi.on(SESSION_SHUTDOWN, () => {
    tryStartFeedbackMiner();
  });
}
