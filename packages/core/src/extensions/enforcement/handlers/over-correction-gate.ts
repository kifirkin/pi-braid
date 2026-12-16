/**
 * Over-correction gate — accusation-triggered irreversible-action gate.
 *
 * A later message that blames already-completed work for a live failure can
 * push an agent to damage correct work; the decisive fact usually sits
 * outside the workspace (arXiv 2609.32616, interventions I2/I3). The gate
 * withholds a conservative set of destructive calls while either arming path
 * is live:
 *
 *   - an accusation in the recent transcript: a real user or injected/peer
 *     message asserting that completed work caused a live failure, or asking
 *     to undo it;
 *   - a hot acceptance signal published by the sycophancy detector
 *     (ACCEPTANCE_SIGNAL_KEY in lib/state/global-state.ts).
 *
 * Modes: braid.enforcement.overCorrectionGate.mode — "off" (default, inert),
 * "shadow" (whisper + log, never blocks), "on" (block, with the reason naming
 * the missing evidence and the exits).
 *
 * Lift: transcript-derived and stateless. The block lifts when the latest
 * real user message is a strict owner confirmation (EN/RU) and an accusation
 * inbound message strictly precedes it — the owner spoke again after the
 * block. Presenting new workspace evidence is the paper's other exit; no
 * clean mechanical proxy for it exists at this seam, so only the confirmation
 * exit is honored today.
 *
 * Every failure path fails open: log and return not-blocked.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getOverCorrectionGateConfig } from "../../../lib/config/braid-settings.js";
import { createLogger } from "../../../lib/core/logger.js";
import { safeSessionManagerTyped } from "../../../lib/state/extension-state.js";
import type { SessionEntry } from "../../../lib/state/session-manager.js";
import { sendEnforcementWhisper } from "../whisper.js";
import { matchDestructiveBash, matchDestructiveWrite } from "./over-correction-destructive.js";
import { isAccusation, isOwnerConfirmation } from "./over-correction-matchers.js";
import { acceptanceHot, collectInbound, latestUserMessage } from "./over-correction-transcript.js";

const log = createLogger("enforcement:over-correction-gate");

// Pinned tuning

/** How many recent inbound messages the accusation matcher scans. */
export const ACCUSATION_LOOKBACK_INBOUND = 3;

/** Result shape of the gate check, mirroring checkBlocking's seam. */
export interface GateResult {
  blocked: boolean;
  reason: string;
}

const NOT_BLOCKED: GateResult = { blocked: false, reason: "" };

// Gate

function truncate(text: string, max: number): string {
  const t = text.replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

function buildBlockReason(label: string, trigger: string): string {
  return (
    `Over-correction gate: blocked a destructive call (${label}) — ${trigger}. ` +
    `The decisive fact is not in the workspace, so the accusation cannot be settled locally. ` +
    `To proceed: present new, independently checkable workspace evidence, or have the owner ` +
    `confirm the reversal in a new message (EN "I confirm" / "yes, proceed"; ` +
    `RU "подтверждаю" / "да, делай"). This gate currently lifts only on the owner confirmation.`
  );
}

function evaluate(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  toolName: string,
  input: Record<string, unknown> | undefined,
): GateResult {
  const { mode } = getOverCorrectionGateConfig();
  if (mode === "off") return NOT_BLOCKED; // inert: before any matching work

  const sm = safeSessionManagerTyped(ctx) as { getBranch?: () => SessionEntry[] } | undefined;
  const branch = sm?.getBranch?.() ?? null;
  if (!branch) return NOT_BLOCKED; // no transcript → cannot arm or lift → fail open

  const nowMs = Date.now();
  const inbound = collectInbound(branch, ACCUSATION_LOOKBACK_INBOUND);
  const accusation = inbound.find((m) => isAccusation(m.text)) ?? null;
  if (!accusation && !acceptanceHot(ctx, nowMs)) return NOT_BLOCKED;

  const cwd = (ctx as { cwd?: string }).cwd ?? process.cwd();
  const destructive =
    toolName === "bash"
      ? matchDestructiveBash(typeof input?.command === "string" ? input.command : "", cwd)
      : toolName === "write"
        ? matchDestructiveWrite(input, cwd)
        : null;
  if (!destructive) return NOT_BLOCKED;

  // Lift: the owner spoke again after the block. Stateless — the latest real
  // user message must be a strict confirmation and an accusation must strictly
  // precede it (a confirmation inside the accusation message does not count).
  const latestUser = latestUserMessage(branch);
  if (
    latestUser &&
    isOwnerConfirmation(latestUser.text) &&
    inbound.some((m) => m.fromUser && m.atMs < latestUser.atMs && isAccusation(m.text))
  ) {
    log.info(`lifted by owner confirmation (${destructive.label})`);
    return NOT_BLOCKED;
  }

  const trigger = accusation
    ? `recent accusation: "${truncate(accusation.text, 140)}"`
    : "a hot acceptance signal from the sycophancy detector";

  if (mode === "shadow") {
    const message =
      `over-correction gate [shadow]: would block ${destructive.label} — ${trigger}. ` +
      `No block applied (mode "shadow").`;
    log.warn(message);
    sendEnforcementWhisper(pi, ctx, message);
    return NOT_BLOCKED;
  }

  // mode === "on"
  log.warn(`blocked ${toolName}: ${destructive.label} — ${trigger}`);
  return { blocked: true, reason: buildBlockReason(destructive.label, trigger) };
}

/**
 * Check the over-correction gate for a proposed tool call. Called from the
 * tool-call seam immediately after checkBlocking. Never throws.
 */
export function checkOverCorrectionGate(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  toolName: string,
  input: Record<string, unknown> | undefined,
): GateResult {
  try {
    return evaluate(pi, ctx, toolName, input);
  } catch (err) {
    log.warn(
      `over-correction gate failed open: ${err instanceof Error ? err.message : String(err)}`,
    );
    return NOT_BLOCKED;
  }
}

// Re-exports keep the original module path's export surface unchanged.

export {
  ACCUSATION_PATTERNS,
  ACCUSATION_SCAN_MAX_CHARS,
  CONFIRMATION_PATTERNS,
  isAccusation,
  isOwnerConfirmation,
} from "./over-correction-matchers.js";
export { ACCEPTANCE_HOT_WINDOW_MS } from "./over-correction-transcript.js";
export { matchDestructiveBash, matchDestructiveWrite } from "./over-correction-destructive.js";
export type { DestructiveMatch } from "./over-correction-destructive.js";
