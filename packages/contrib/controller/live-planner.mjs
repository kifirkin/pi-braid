// Live JEV-primary + VLM-assist planner composition for controller loops.
//
// Policy (owner directive P1): JEV is primary everywhere. In "adaptive" mode
// (default) JEV runs first on AX-rich screens and a sighted VLM planner assists
// only when the screen has too few non-chrome AX targets (canvas/games) or JEV
// fails/struggles (grid fallback, repeated re-perceive, repeated execution
// failures, low-confidence reasons). Safety confirmations and explicit owner
// questions are never rerouted around. "generative" mode always plans with VLM;
// "jev" mode is pure JEV (pass-through).
//
// Generative decisions pass the same safety floor (forbidden label/text,
// dangerous target) as controller.mjs and use fresh-screenshot `done`
// verification before ever emitting outcome "stop". Any VLM transport or schema
// failure falls back to JEV on the same frame when available rather than
// stranding the run.

import { readFileSync, statSync } from "node:fs";

import { DEFAULT_PLANNER } from "./config.mjs";
import { buildPlannerUserContent } from "./planner-prompt.mjs";
import {
  createGenerativePlannerTransport,
  extractJsonObject,
} from "./planner-transport.mjs";
import { validatePlannerAction } from "./planner-schema.mjs";
import { createPlannerAssistRouter } from "./planner-router.mjs";
import { createDoneVerifier } from "./planner-verify-done.mjs";
import { createSightedPlannerDecide } from "./sighted-planner.mjs";
import {
  launchBinaryPolicy,
  resolveSafetyPolicy,
  shellCommandPolicy,
} from "./safety-policy.mjs";

const MAX_DONE_REJECTIONS_BEFORE_OWNER = 4;
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;

function isObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function clonePlain(v) {
  return JSON.parse(JSON.stringify(v));
}

/** Screen-point bounds of the captured image for 0..1000 point mapping. */
export function captureBoundsForState(state) {
  const wb = isObject(state?.windowBounds) ? state.windowBounds : null;
  if (wb) {
    const w = Number(wb.w ?? wb.width);
    const h = Number(wb.h ?? wb.height);
    if (Number.isFinite(wb.x) && Number.isFinite(wb.y) && w > 4 && h > 4) {
      return { x: Number(wb.x), y: Number(wb.y), width: w, height: h };
    }
  }
  const sw = Number(state?.screen?.width);
  const sh = Number(state?.screen?.height);
  if (Number.isFinite(sw) && Number.isFinite(sh) && sw > 4 && sh > 4) {
    return { x: 0, y: 0, width: sw, height: sh };
  }
  return null;
}

/** Default JPEG frame reader -> data URL (bounded to 4MB, returns null on failure). */
export function frameImageDataUrl(frame) {
  const p =
    (typeof frame?.image?.path === "string" && frame.image.path) ||
    (typeof frame?.screenshot?.path === "string" && frame.screenshot.path) ||
    null;
  if (!p) return null;
  try {
    const st = statSync(p);
    if (!st.isFile() || st.size <= 0 || st.size > MAX_IMAGE_BYTES) return null;
    const b64 = readFileSync(p).toString("base64");
    return `data:${imageMimeFor(frame, p)};base64,${b64}`;
  } catch {
    return null;
  }
}

function imageMimeFor(frame, path) {
  const declared = frame?.image?.mime;
  if (typeof declared === "string" && declared.startsWith("image/")) {
    return declared;
  }
  const lower = String(path).toLowerCase();
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".webp")) return "image/webp";
  return "image/jpeg";
}

function cleanProposal(proposal) {
  return clonePlain(proposal);
}

/** Map one validated planner proposal to a loop-compatible controller decision. */
export function proposalToDecision(proposal, meta = {}) {
  const provider = meta.provider ?? "agent-zero";
  const model = meta.model ?? undefined;
  const reason =
    typeof meta.reason === "string" && meta.reason
      ? meta.reason
      : typeof proposal.reason === "string" && proposal.reason
        ? proposal.reason
        : "planner_vlm";
  const base = { provider, reason, ...(model ? { model } : {}) };
  const proposed = cleanProposal(proposal);

  switch (proposal.action) {
    case "type_text":
      return {
        ...base,
        outcome: "act",
        action: "type_text",
        text: proposal.text,
        ...(proposal.target ? { target: proposal.target } : {}),
        ...(proposal.afterKey ? { afterKey: proposal.afterKey } : {}),
        proposed,
      };
    case "key":
      return {
        ...base,
        outcome: "act",
        action: "key",
        key: proposal.key,
        ...(Number.isFinite(proposal.holdMs)
          ? { holdMs: proposal.holdMs }
          : {}),
        proposed,
      };
    case "click_element":
      return {
        ...base,
        outcome: "act",
        action: "click_element",
        target: proposal.target,
        proposed,
      };
    case "click_point":
      return {
        ...base,
        outcome: "act",
        action: "click_point",
        x: proposal.x,
        y: proposal.y,
        proposed,
      };
    case "scroll":
      return {
        ...base,
        outcome: "act",
        action: "scroll",
        dx: proposal.dx,
        dy: proposal.dy,
        proposed,
      };
    case "open_app":
      return {
        ...base,
        outcome: "act",
        action: "open_app",
        name: proposal.name,
        proposed,
      };
    case "focus_window":
      return {
        ...base,
        outcome: "act",
        action: "focus_window",
        title: proposal.title,
        ...(proposal.app ? { app: proposal.app } : {}),
        proposed,
      };
    case "launch_binary":
      // Returned as act; loop.mjs forces a channel confirmation with exact preview.
      return {
        ...base,
        outcome: "act",
        action: "launch_binary",
        binary: proposal.binary,
        args: [...proposal.args],
        ...(proposal.cwd ? { cwd: proposal.cwd } : {}),
        proposed,
      };
    case "run_shell":
      return {
        ...base,
        outcome: "act",
        action: "run_shell",
        command: proposal.command,
        proposed,
      };
    case "wait":
      return {
        ...base,
        outcome: "act",
        action: "wait",
        delayMs: proposal.delayMs,
        proposed,
      };
    case "sequence":
      return {
        ...base,
        outcome: "act",
        action: "sequence",
        steps: proposal.steps,
        proposed: { action: "sequence", steps: proposal.steps },
      };
    case "ask":
      return {
        ...base,
        reason: "model_ask",
        outcome: "escalate",
        action: "ask",
        question: proposal.question,
      };
    default:
      return { ...base, outcome: "re-perceive", action: "read_screen" };
  }
}

/** Apply deterministic safety policy to a validated proposal. Shared by
 *  legacy generative/adaptive modes and the default sighted planner. */
export function applyProposalSafety(proposal, state, safety) {
  const proposed = cleanProposal(proposal);
  const policy = resolveSafetyPolicy(safety);
  const yolo = policy.mode === "yolo";

  if (proposal.action === "run_shell") {
    const sp = shellCommandPolicy(proposal.command, policy);
    if (sp.action === "refuse") {
      return {
        outcome: "escalate",
        action: "ask",
        reason: sp.reason,
        question:
          "That shell command is blocked by a non-overridable safety floor. What safer approach should I use?",
      };
    }
    if (sp.action === "confirm") {
      return {
        outcome: "confirm",
        action: "ask",
        reason: sp.reason,
        proposed: cleanProposal({
          action: "run_shell",
          command: sp.command,
        }),
        question: sp.question,
      };
    }
    if (yolo) return null;
  }

  if (proposal.action === "launch_binary") {
    const lp = launchBinaryPolicy(
      {
        binary: proposal.binary,
        args: proposal.args ?? [],
        cwd: proposal.cwd,
      },
      policy,
    );
    if (lp.shellCommand) {
      const sp = shellCommandPolicy(lp.shellCommand, policy);
      if (sp.action === "refuse") {
        return {
          outcome: "escalate",
          action: "ask",
          reason: sp.reason,
          question:
            "That shell command is blocked by a non-overridable safety floor. What safer approach should I use?",
        };
      }
      if (sp.action === "confirm") {
        return {
          outcome: "confirm",
          action: "ask",
          reason: sp.reason,
          proposed: cleanProposal({
            action: "run_shell",
            command: sp.command,
          }),
          question: sp.question,
        };
      }
      return {
        outcome: "act",
        action: "run_shell",
        command: lp.shellCommand,
        proposed: cleanProposal({
          action: "run_shell",
          command: lp.shellCommand,
        }),
      };
    }
    if (lp.confirmable) {
      return {
        outcome: "confirm",
        action: "ask",
        reason: lp.reason,
        proposed,
        question: lp.question,
      };
    }
    if (!lp.ok) {
      return {
        outcome: "escalate",
        action: "ask",
        reason: lp.reason,
        question:
          "That binary launch was refused. Which app should I use instead?",
      };
    }
    if (yolo) return null;
  }

  if (yolo) return null;
  const elements = Array.isArray(state?.elements) ? state.elements : [];
  const targetElement = proposal.target
    ? elements.find((el) => isObject(el) && el.id === proposal.target)
    : null;
  // Dangerous targets and forbidden text are non-overridable hard refusals in
  // executor.mjs, so never offer an Allow that cannot execute: escalate
  // without a proposal so the loop asks the owner for a safer alternative.
  if (targetElement?.dangerous === true) {
    return {
      outcome: "escalate",
      action: "ask",
      reason: "safety_floor_dangerous_target",
      question:
        "That target is blocked by the safety floor and cannot be confirmed. What safer alternative should I use?",
    };
  }
  if (
    targetElement &&
    safety?.forbiddenLabelPattern instanceof RegExp &&
    safety.forbiddenLabelPattern.test(String(targetElement.label ?? ""))
  ) {
    return {
      outcome: "confirm",
      action: "ask",
      reason: "safety_floor_forbidden_label",
      proposed,
      question:
        "This step can send, delete or change permissions. Confirm before I do it.",
    };
  }
  if (
    proposal.action === "type_text" &&
    safety?.forbiddenTextPattern instanceof RegExp &&
    safety.forbiddenTextPattern.test(String(proposal.text ?? ""))
  ) {
    return {
      outcome: "escalate",
      action: "ask",
      reason: "safety_floor_forbidden_text",
      question:
        "That text is blocked by the safety floor and cannot be confirmed. What safer alternative should I use?",
    };
  }
  return null;
}

/**
 * Build a loop `decide` function composing JEV with the VLM assist router.
 * All side effects are injectable (`transport`, `doneVerifier`, `imageReader`).
 */
export function createLivePlannerDecide({
  jevDecide,
  config = {},
  env = process.env,
  fetchImpl = globalThis.fetch,
  transport = null,
  router = null,
  doneVerifier = null,
  imageReader = null,
  signal = null,
  safety = null,
  onEvent = null,
  captureFreshImage = null,
} = {}) {
  const requestedMode = config?.planner?.mode ?? DEFAULT_PLANNER.mode;
  if (requestedMode === "sighted") {
    return createSightedPlannerDecide({
      config,
      env,
      fetchImpl,
      transport,
      doneVerifier,
      imageReader,
      signal,
      safety,
      onEvent,
      captureFreshImage,
      applySafety: applyProposalSafety,
    });
  }
  if (typeof jevDecide !== "function") {
    throw new TypeError(
      "createLivePlannerDecide: jevDecide function is required",
    );
  }
  const plannerCfg = {
    ...DEFAULT_PLANNER,
    ...(isObject(config.planner) ? config.planner : {}),
  };
  const overlayActive = config?.overlay?.enabled === true;
  const mode = plannerCfg.mode;
  const transportInstance =
    transport ??
    createGenerativePlannerTransport({ ...plannerCfg, env, fetchImpl });
  const routerInstance =
    router ??
    createPlannerAssistRouter({
      mode,
      minNonChromeElements: plannerCfg.adaptiveMinNonChromeElements,
      maxFailuresBeforeAssist: plannerCfg.maxFailuresBeforeAssist,
      maxAssistStreakOnRichAx: plannerCfg.maxAssistStreakOnRichAx,
    });
  const verifyDoneFn =
    typeof doneVerifier === "function"
      ? doneVerifier
      : doneVerifier && typeof doneVerifier.verifyDone === "function"
        ? (args) => doneVerifier.verifyDone(args)
        : createDoneVerifier({
            complete: (args) => transportInstance.complete(args),
          });
  const readImage =
    typeof imageReader === "function" ? imageReader : frameImageDataUrl;

  let currentGoal = null;
  let doneRejections = 0;
  let lastRecoveryHint = null;
  const stats = {
    jevCalls: 0,
    vlmCalls: 0,
    vlmSuccesses: 0,
    vlmFallbacksToJev: 0,
  };

  function emitEvent(evt) {
    if (typeof onEvent !== "function") return;
    try {
      onEvent(evt);
    } catch {
      // Diagnostics must never break loop execution.
    }
  }

  function ensureGoal(goal) {
    const g = goal == null ? "" : String(goal);
    if (g !== currentGoal) {
      currentGoal = g;
      doneRejections = 0;
      lastRecoveryHint = null;
    }
  }

  async function runVlmStep({ goal: goalText, state, frame, ownerNotes }) {
    let imageDataUrl;
    try {
      imageDataUrl = readImage(frame);
    } catch {
      imageDataUrl = null;
    }
    const recentActions = Array.isArray(state?.recentActions)
      ? state.recentActions
      : Array.isArray(state?.recent_actions)
        ? state.recent_actions
        : [];
    const userContent = buildPlannerUserContent({
      goal: goalText,
      state,
      recentActions,
      hostTools: [],
      ownerNotes: Array.isArray(ownerNotes)
        ? ownerNotes.join("\n")
        : ownerNotes,
      recoveryHint: lastRecoveryHint,
      overlayActive,
      imageDataUrl,
      maxPromptElements: plannerCfg.maxPromptElements,
      maxRecentActions: plannerCfg.maxRecentActions,
    });
    stats.vlmCalls += 1;
    let r;
    try {
      r = await transportInstance.complete({
        userContent,
        signal,
        model: plannerCfg.model,
      });
    } catch (err) {
      r = { ok: false, reason: `exception_${err?.name ?? "Error"}` };
    }
    if (!r || r.ok !== true) {
      return {
        decision: null,
        fallbackReason: `planner_${String(r?.reason ?? "transport_error")}`,
      };
    }
    const rawParsed =
      r.parsed && typeof r.parsed === "object" && !Array.isArray(r.parsed)
        ? r.parsed
        : extractJsonObject(r.text);
    const validated = validatePlannerAction(rawParsed, {
      elements: Array.isArray(state?.elements) ? state.elements : [],
      captureBounds: captureBoundsForState(state),
      maxSequenceSteps: plannerCfg.maxSequenceSteps,
      maxSequenceDurationMs: plannerCfg.maxSequenceDurationMs,
    });
    if (!validated.ok) {
      lastRecoveryHint = `Previous planner output failed schema validation: ${String(validated.reason).slice(0, 120)}. Return one valid JSON action.`;
      return {
        decision: null,
        fallbackReason: `planner_invalid_${String(validated.reason)}`,
      };
    }
    stats.vlmSuccesses += 1;
    const proposal = validated.proposal;
    const modelLabel = r.model ?? plannerCfg.model;

    if (proposal.action === "done") {
      let verdict;
      try {
        verdict = await verifyDoneFn({
          goal: goalText,
          claim: proposal.answer,
          evidence: proposal.evidence,
          imageDataUrl,
          signal,
        });
      } catch {
        verdict = {
          reached: false,
          verified: false,
          reason: "done_verify_exception",
        };
      }
      if (verdict?.reached === true && verdict?.verified === true) {
        routerInstance.noteDecisionSource("generative");
        return {
          decision: {
            outcome: "stop",
            action: "stop",
            reason: "goal_reached",
            provider: "agent-zero",
            model: modelLabel,
            ...(typeof proposal.answer === "string" && proposal.answer
              ? { answer: proposal.answer }
              : {}),
          },
          usedVlm: true,
        };
      }
      doneRejections += 1;
      lastRecoveryHint = `Your done claim was NOT verified on screen (${String(verdict?.reason ?? "not verified").slice(0, 200)}). Continue working and verify the visible state before claiming done.`;
      routerInstance.noteDecisionSource("generative");
      if (doneRejections >= MAX_DONE_REJECTIONS_BEFORE_OWNER) {
        return {
          decision: {
            outcome: "escalate",
            action: "ask",
            reason: "planner_done_unverified",
            question:
              "I could not verify on screen that the goal is complete. Please check and tell me how to proceed.",
          },
          usedVlm: true,
        };
      }
      return {
        decision: {
          outcome: "re-perceive",
          action: "read_screen",
          reason: "planner_done_unverified",
          provider: "agent-zero",
          model: modelLabel,
        },
        usedVlm: true,
      };
    }

    const safetyDecision = applyProposalSafety(proposal, state, safety);
    if (safetyDecision) {
      routerInstance.noteDecisionSource("generative");
      return {
        decision: {
          ...safetyDecision,
          provider: "agent-zero",
          model: modelLabel,
        },
        usedVlm: true,
      };
    }

    lastRecoveryHint = null;
    routerInstance.noteDecisionSource("generative");
    return {
      decision: proposalToDecision(proposal, {
        provider: "agent-zero",
        model: modelLabel,
        reason: proposal.reason || "planner_vlm",
      }),
      usedVlm: true,
    };
  }

  const decide = async (input = {}) => {
    const goalText = input.goal;
    const state = isObject(input.state) ? input.state : {};
    const frame = isObject(input.frame) ? input.frame : {};
    const ownerNotes = input.ownerNotes ?? null;
    ensureGoal(goalText);

    if (mode === "jev") {
      stats.jevCalls += 1;
      return jevDecide({ goal: goalText, state, frame, ownerNotes });
    }

    const pre = routerInstance.beforeJev({ goal: goalText, state });
    if (pre.mode === "generative") {
      const vr = await runVlmStep({ goal: goalText, state, frame, ownerNotes });
      if (vr.decision) return vr.decision;
      stats.vlmFallbacksToJev += 1;
      emitEvent({
        type: "planner_assist_fallback_to_jev",
        reason: vr.fallbackReason,
      });
      routerInstance.noteDecisionSource("jev");
      stats.jevCalls += 1;
      return jevDecide({ goal: goalText, state, frame, ownerNotes });
    }

    stats.jevCalls += 1;
    const jevRaw = await jevDecide({
      goal: goalText,
      state,
      frame,
      ownerNotes,
    });
    const jevDecision = isObject(jevRaw?.decision) ? jevRaw.decision : jevRaw;
    const recentActions = Array.isArray(state?.recentActions)
      ? state.recentActions
      : [];
    const post = routerInstance.afterJev({
      goal: goalText,
      state,
      jevDecision,
      recentActions,
    });
    if (post.mode !== "generative") {
      routerInstance.noteDecisionSource("jev");
      return jevRaw;
    }

    const vr = await runVlmStep({ goal: goalText, state, frame, ownerNotes });
    if (vr.decision) return vr.decision;
    stats.vlmFallbacksToJev += 1;
    emitEvent({
      type: "planner_assist_fallback_to_jev",
      reason: vr.fallbackReason,
    });
    routerInstance.noteDecisionSource("jev");
    return jevRaw;
  };

  decide.getPlannerState = () => ({
    ...routerInstance.getState(),
    ...stats,
    doneRejections,
    lastRecoveryHint,
  });
  return decide;
}
