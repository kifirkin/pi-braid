/**
 * Root and platform-block readers: cognitive-nudge suppression and raw nudge
 * overrides, the over-correction gate, close-gate well-formedness, the memory
 * write gate and reserved provenance, and the owner time zone.
 */

import { createLogger } from "../../core/logger.js";
import { MAX_ENTRIES, RESERVED_PROVENANCE_DEFAULTS } from "../../memory/constants.js";
import {
  MEMORY_WRITE_GATE_DEFAULTS,
  WRITE_GATE_SITES,
  type MemoryWriteGateConfig,
  type MemoryWriteGateMode,
  type WriteGateSite,
} from "../../memory/write-quality.js";
import { readSettings } from "./read-settings.js";

const _log = createLogger("braid-settings");

/**
 * Whether cognitive nudges (enforcement whispers, heartbeat suggestions,
 * feedback reminders) should be suppressed entirely.
 *
 * Controlled by braid.suppressNudges in settings.json.
 * Default: false - nudges are ENABLED by default.
 *
 * A user who wants to skip Y/n prompts would set that in pi's native settings -
 * this flag only affects braid's own cognitive nudges.
 */
export function areCognitiveNudgesDisabled(): boolean {
  const settings = readSettings();
  if (settings.braid?.suppressNudges !== undefined) {
    return settings.braid.suppressNudges === true;
  }
  // Default: nudges are enabled (safe default - braid's value prop is ON)
  return false;
}

/**
 * Read the raw braid.enforcement.nudgeConfigs block from settings.json.
 *
 * Returns an UNVALIDATED shape. Callers must pass the result through
 * NudgeManager.validateNudgeConfig() (or parseNudgeConfigOverrides())
 * before constructing a NudgeManager - the validation lives next to
 * the NudgeType schema to keep the type knowledge in one place.
 *
 * Returns {} when:
 *   - settings.json doesn't exist
 *   - the braid key isn't present
 *   - the enforcement key isn't present
 *   - nudgeConfigs is missing or not an object
 */
export function getRawNudgeConfigOverrides(): Record<string, unknown> {
  const settings = readSettings();
  const raw = settings.braid?.enforcement?.nudgeConfigs;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {};
  }
  return raw as Record<string, unknown>;
}

// ── over-correction gate (braid.enforcement.overCorrectionGate) ──────────
// The gate withholds a conservative set of destructive calls while a recent
// accusation or a hot acceptance signal is live (see
// extensions/enforcement/handlers/over-correction-gate.ts). Shipped default:
// off — the gate is inert until an operator opts in.

/** Gate modes: off (inert), shadow (whisper only), on (whisper + block). */
export type OverCorrectionGateMode = "off" | "shadow" | "on";

export interface OverCorrectionGateConfig {
  mode: OverCorrectionGateMode;
}

/** Default mode: off — the shipped default is inert. */
export const OVER_CORRECTION_GATE_DEFAULTS: OverCorrectionGateConfig = { mode: "off" };

/** Warned once per process about an invalid overCorrectionGate.mode. */
let _warnedInvalidOverCorrectionGate = false;

function _warnInvalidOverCorrectionGate(value: unknown): void {
  if (_warnedInvalidOverCorrectionGate) return;
  _warnedInvalidOverCorrectionGate = true;
  _log.warn(
    "Invalid braid.enforcement.overCorrectionGate in settings.json - ignoring and " +
      'using the default (mode "off"). Expected { mode: "off" | "shadow" | "on" }.',
    { value },
  );
}

/**
 * Pure resolver for braid.enforcement.overCorrectionGate. Absent block ⇒
 * mode "off". A non-object block or a mode outside the enum warns once and
 * falls back to "off", so a typo can never enable the gate. Kept pure so
 * the default merge is unit-testable without touching live settings.json.
 */
export function resolveOverCorrectionGate(raw: unknown): OverCorrectionGateConfig {
  if (raw === undefined || raw === null) return { ...OVER_CORRECTION_GATE_DEFAULTS };
  if (typeof raw !== "object" || Array.isArray(raw)) {
    _warnInvalidOverCorrectionGate(raw);
    return { ...OVER_CORRECTION_GATE_DEFAULTS };
  }
  const mode = (raw as { mode?: unknown }).mode;
  if (mode === "off" || mode === "shadow" || mode === "on") return { mode };
  _warnInvalidOverCorrectionGate(mode);
  return { ...OVER_CORRECTION_GATE_DEFAULTS };
}

/**
 * Read the effective over-correction gate config from settings.json, fresh
 * on every call (no caching), like the other readers. Default: mode "off".
 */
export function getOverCorrectionGateConfig(): OverCorrectionGateConfig {
  return resolveOverCorrectionGate(readSettings().braid?.enforcement?.overCorrectionGate);
}

// ── close-gate well-formedness (braid.orchestrator.closeGateWellFormedness) ──
// The close path reads every recorded gate evidence row {cmd, exit} against
// four string predicates before the row is stamped (see
// lib/orchestrator/workers.ts). Shipped default: shadow, so a failing row is
// logged and the close proceeds, and a first ship cannot refuse honest closes.

/** Close-gate modes: off (inert), shadow (log only), enforce (refuse). */
export type CloseGateWellFormednessMode = "off" | "shadow" | "enforce";

export interface CloseGateWellFormednessConfig {
  mode: CloseGateWellFormednessMode;
}

/** Default mode: shadow; the validator logs before it is allowed to refuse. */
export const CLOSE_GATE_WELL_FORMEDNESS_DEFAULTS: CloseGateWellFormednessConfig = {
  mode: "shadow",
};

/** Warned once per process about an invalid closeGateWellFormedness value. */
let _warnedInvalidCloseGateWellFormedness = false;

function _warnInvalidCloseGateWellFormedness(value: unknown): void {
  if (_warnedInvalidCloseGateWellFormedness) return;
  _warnedInvalidCloseGateWellFormedness = true;
  _log.warn(
    "Invalid braid.orchestrator.closeGateWellFormedness in settings.json - ignoring " +
      'and using the default (mode "shadow"). Expected "off" | "shadow" | "enforce".',
    { value },
  );
}

/**
 * Pure resolver for braid.orchestrator.closeGateWellFormedness. Absent value
 * ⇒ mode "shadow". A value outside the enum warns once and falls back to
 * "shadow", so a typo can neither silently disarm the validator (off) nor
 * arm it (enforce). Kept pure so the default merge is unit-testable without
 * touching live settings.json.
 */
export function resolveCloseGateWellFormedness(raw: unknown): CloseGateWellFormednessConfig {
  if (raw === undefined || raw === null) return { ...CLOSE_GATE_WELL_FORMEDNESS_DEFAULTS };
  if (raw === "off" || raw === "shadow" || raw === "enforce") return { mode: raw };
  _warnInvalidCloseGateWellFormedness(raw);
  return { ...CLOSE_GATE_WELL_FORMEDNESS_DEFAULTS };
}

/**
 * Read the effective close-gate well-formedness mode from settings.json,
 * fresh on every call (no caching), like the other readers. Default: mode
 * "shadow".
 */
export function getCloseGateWellFormedness(): CloseGateWellFormednessConfig {
  return resolveCloseGateWellFormedness(
    readSettings().braid?.orchestrator?.closeGateWellFormedness,
  );
}

/**
 * Read the braid.memory.writeGate block from settings.json.
 *
 * Returns MEMORY_WRITE_GATE_DEFAULTS (gate ON, mode "enforce") when the block
 * is absent or any field is invalid — junk is not written unless an operator
 * explicitly opts the gate out. Settings-only by design: no env vars
 * (settings-over-env).
 */
export function getMemoryWriteGateConfig(): MemoryWriteGateConfig {
  const settings = readSettings();
  return resolveMemoryWriteGateConfig(
    settings.braid?.memory?.writeGate as RawWriteGateBlock | undefined,
  );
}

/** Raw settings block as read from JSON — every field validated in the resolver. */
interface RawWriteGateBlock {
  enabled?: unknown;
  cooldownMs?: unknown;
  mode?: unknown;
  sites?: unknown;
}

/**
 * Pure resolver for the braid.memory.writeGate block. Absent/partial/invalid
 * fields fall back to MEMORY_WRITE_GATE_DEFAULTS (mode "enforce", sites empty
 * = every site gated). Unknown site keys and non-boolean opt-outs are dropped,
 * so a typo cannot silently disable a writer. Kept pure so the default merge
 * is unit-testable without touching live settings.json.
 */
export function resolveMemoryWriteGateConfig(raw?: RawWriteGateBlock): MemoryWriteGateConfig {
  const enabled =
    typeof raw?.enabled === "boolean" ? raw.enabled : MEMORY_WRITE_GATE_DEFAULTS.enabled;
  const cooldownMs =
    typeof raw?.cooldownMs === "number" && raw.cooldownMs >= 0
      ? raw.cooldownMs
      : MEMORY_WRITE_GATE_DEFAULTS.cooldownMs;
  const mode: MemoryWriteGateMode =
    raw?.mode === "warn" || raw?.mode === "enforce" ? raw.mode : MEMORY_WRITE_GATE_DEFAULTS.mode;
  return { enabled, cooldownMs, mode, sites: normalizeWriteGateSites(raw?.sites) };
}

/** Keep only known site names with boolean values; absent = gated. */
function normalizeWriteGateSites(raw: unknown): Partial<Record<WriteGateSite, boolean>> {
  const sites: Partial<Record<WriteGateSite, boolean>> = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return sites;
  for (const site of WRITE_GATE_SITES) {
    const value = (raw as Record<string, unknown>)[site];
    if (typeof value === "boolean") sites[site] = value;
  }
  return sites;
}

/** A reserved partition: which source prefix is protected, and for how many slots. */
export interface ReservedProvenanceConfig {
  prefix: string;
  slots: number;
}

/**
 * Pure resolver for the braid.memory.reservedProvenance block. Absent or
 * malformed fields fall back to RESERVED_PROVENANCE_DEFAULTS (partition off),
 * so a typo cannot start holding slots for a class nobody named. `slots` is
 * clamped to MAX_ENTRIES: a reservation at or above the cap would leave the
 * general pool no room at all. Kept pure so the merge is testable without
 * touching live settings.json.
 */
export function resolveReservedProvenance(raw?: {
  prefix?: unknown;
  slots?: unknown;
}): ReservedProvenanceConfig {
  const prefixValue = typeof raw?.prefix === "string" ? raw.prefix.trim() : "";
  const prefix = prefixValue || RESERVED_PROVENANCE_DEFAULTS.prefix;
  const slotsValue = raw?.slots;
  const slots =
    typeof slotsValue === "number" && Number.isInteger(slotsValue) && slotsValue >= 0
      ? Math.min(slotsValue, MAX_ENTRIES)
      : RESERVED_PROVENANCE_DEFAULTS.slots;
  return { prefix, slots };
}

/**
 * Read braid.memory.reservedProvenance from settings.json, fresh on every call
 * (no caching), like the other readers. Default: no partition.
 */
export function getMemoryReservedProvenance(): ReservedProvenanceConfig {
  const settings = readSettings();
  return resolveReservedProvenance(settings.braid?.memory?.reservedProvenance);
}

/**
 * The owner time zone for all braid-facing time rendering (lib/utils/local-time.ts).
 * braid.timezone in settings.json when set to a non-empty string; otherwise
 * DEFAULT_TIME_ZONE (Europe/Moscow). Never throws; an invalid IANA name is
 * the caller's concern (local-time.ts validates and falls back).
 */
export const DEFAULT_TIME_ZONE = "Europe/Moscow";

export function getOwnerTimeZone(): string {
  const settings = readSettings();
  const tz = settings.braid?.timezone;
  return typeof tz === "string" && tz.trim() ? tz.trim() : DEFAULT_TIME_ZONE;
}
