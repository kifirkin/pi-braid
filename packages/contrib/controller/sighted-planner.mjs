// Unified sighted desktop planner (default `planner.mode: "sighted"`).
//
// One recent small/fast vision model plans each step directly from a legible
// screenshot, an interactive-first element list, real host_tools and recent
// action outcomes, returning one strict JSON action. There is no JEV/VLM
// ping-pong, no grid blind-click fallback, and no separate LLM call to decide
// what text to type. Coordinates use one space: global screen points, shared
// by click_point, element bboxes, coordinate_space and the attached image.

import { readFileSync, rmSync, statSync } from "node:fs";

import { DEFAULT_PLANNER } from "./config.mjs";
import {
  createGenerativePlannerTransport,
  extractJsonObject,
} from "./planner-transport.mjs";
import { validatePlannerAction } from "./planner-schema.mjs";
import {
  DONE_VERIFIER_SYSTEM_PROMPT,
  createDoneVerifier,
} from "./planner-verify-done.mjs";
import { lumaGridChanged } from "./executor.mjs";
import { discoverHostTools } from "./host-tools.mjs";

const MAX_DONE_REJECTIONS_BEFORE_OWNER = 4;
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;

const INTERACTIVE_ROLES = new Set([
  "button",
  "menuitem",
  "menubaritem",
  "menuitemcheckbox",
  "menuitemradio",
  "menu button",
  "menubutton",
  "link",
  "textbox",
  "textfield",
  "text field",
  "searchfield",
  "search field",
  "combobox",
  "comboboxpopup",
  "popupbutton",
  "popup button",
  "checkbox",
  "radio",
  "radiobutton",
  "switch",
  "tab",
  "slider",
  "stepper",
]);

const CONTAINER_CHROME_ROLES = new Set([
  "window",
  "group",
  "splitgroup",
  "scrollarea",
  "menubar",
  "toolbar",
  "scrollbar",
  "valueindicator",
  "column",
  "ruler",
  "unknown",
]);

export const SIGHTED_PLANNER_SYSTEM_PROMPT = [
  "You are the macOS desktop operator. Drive the computer with mouse, keyboard, and app launching. Return ONLY one JSON object for the next step. Never wrap JSON in markdown fences and never write commentary outside JSON.",
  "",
  "Actions (exact JSON shapes):",
  '- {"action":"type_text","text":"hello","after_key":"enter"} : type whole text 1..500 chars in one step; after_key optional ("enter", "tab", "escape"). Optional element_id targets an element id from elements.',
  '- {"action":"key","key":"enter","modifiers":["cmd"],"hold_ms":80} : key is enter, escape, tab, space, backspace, delete, up, down, left, right, home, end, pageup, pagedown, or one a-z/0-9 char. modifiers optional array from cmd, shift, alt, ctrl. hold_ms optional 5..3000.',
  '- {"action":"click_element","label":"Percent"} : click a control by its exact label from elements (preferred when label is non-empty, e.g. "3", "Add", "Save"). Or use {"action":"click_element","element_id":"e12"} copying a real element id from elements.',
  '- {"action":"click_point","x":512,"y":340} : click at integer coordinates 0..1000 normalized to the screenshot: (0,0) is top-left of the screenshot and (1000,1000) is bottom-right of the screenshot.',
  '- {"action":"sequence","steps":[{"kind":"click_element","label":"3"},{"kind":"click_element","label":"8"},{"kind":"key","key":"enter"}]} : batch multiple known clicks/keys/types into ONE step (1..12 sub-steps). Inner kind is click_element (with label or element_id), key (with key, optional hold_ms), type_text (with text, optional after_key), or wait (with ms up to 5000). Use for keypad/button sequences and fixed multi-key bursts on static controls, not moving targets.',
  '- {"action":"open_app","name":"Calculator"} : open or bring up an installed macOS .app by name.',
  '- {"action":"launch_binary","binary":"dosbox-x","args":["-c","..."]} : run a CLI executable by binary name or path with args array (each arg a separate string, never shell-quoted bundle).',
  '- {"action":"run_shell","command":"ls -la"} : run a shell command via /bin/sh (returns stdout/stderr to you next step). Use for shell pipelines, finding files/games, or CLI tools without .app bundles.',
  '- {"action":"scroll","dx":0,"dy":-3} : dx and dy integers -10..10, at least one non-zero (negative dy scrolls down).',
  '- {"action":"focus_window","title":"Calculator"} : bring a window forward.',
  '- {"action":"wait","ms":800} : pause 100..5000ms for animations, intros or app launch. Do not chain many separate wait steps: if the screen is still an intro or cutscene after two waits, press escape or enter once to skip it.',
  '- {"action":"ask","question":"..."} : ask owner a short specific question in the goal language, only when truly blocked on information only they know.',
  '- {"action":"done","answer":"437000","evidence":"Calculator display visibly shows 437000"} : claim completion; answer 1..400 chars and concrete visual evidence 3..300 chars. Verified against a fresh screenshot before stopping.',
  "",
  "Operating rules:",
  "1. Prefer click_element with a matching label or element_id from elements (respect pressable: false by using click_point inside that element's bbox [x0,y0,x1,y1] when an AX press would fail). Use click_point on canvas, game, or custom-drawn surfaces or when the target is not listed. Pick click_point coordinates inside the target's bbox in 0..1000 space and the screenshot.",
  "2. Respect the goal's method constraints. When the goal asks to press buttons or keypad keys, click buttons by their exact `label` (batch known labels into sequences of click_element steps with label, one clean batch per logical chunk, never padded with extra buttons) rather than typing an expression into a text field. Copy labels verbatim from elements; do not invent labels that are not listed. Otherwise follow the fastest reliable path.",
  '3. Type whole strings in ONE type_text with after_key "enter" to submit commands in a prompt, terminal, search box, or form. Never type one character at a time.',
  "4. Read recent_actions and host_tools before acting. Do not repeat an action that already succeeded or produced the state you wanted. If the last action failed or the screen did not change, change strategy: focus the target window/app first, pick a different element_id, use click_point from the screenshot, or use a keyboard shortcut.",
  "5. Read numbers and text directly from the screenshot pixels as well as elements (some apps like Calculator draw the big result only on canvas, not in AX). Ignore digit-grouping spaces when comparing numbers ('437 000' equals '437000'). If the screenshot ALREADY visibly satisfies the goal's end state, return done IMMEDIATELY; never clear or re-run a finished computation.",
  "5b. Splash screens, publisher logos, title cards, and loading animations are not menus, not gameplay, and not task completion. Advance with one key enter/space or one short wait.",
  "6. Keep optional reason under 160 chars and never include secrets in reasons.",
].join("\n");

function isObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function cleanText(value, maxLen) {
  return String(value ?? "")
    .replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

function bboxOf(el) {
  const b = el?.bbox;
  if (
    Array.isArray(b) &&
    b.length >= 4 &&
    b.every((n) => Number.isFinite(Number(n)))
  ) {
    return b.slice(0, 4).map((n) => Math.round(Number(n)));
  }
  if (isObject(b)) {
    const vals = [b.x, b.y, b.w ?? b.width, b.h ?? b.height].map(Number);
    if (vals.every(Number.isFinite)) return vals.map((n) => Math.round(n));
  }
  return null;
}

function bboxToNorm1000(b, bounds) {
  const [x, y, w, h] = b;
  const bx = Number(bounds?.x ?? 0);
  const by = Number(bounds?.y ?? 0);
  const bw = Number(bounds?.width ?? 1440) || 1440;
  const bh = Number(bounds?.height ?? 900) || 900;
  const clamp = (v) => Math.max(0, Math.min(1000, Math.round(v)));
  return [
    clamp(((x - bx) / bw) * 1000),
    clamp(((y - by) / bh) * 1000),
    clamp(((x + w - bx) / bw) * 1000),
    clamp(((y + h - by) / bh) * 1000),
  ];
}

/** Interactive-first prompt element list. Keeps original state element ids so
 *  click_element / sequence element_id resolve in executor and loop. */
export function projectSightedElements(
  elements,
  maxPromptElements = 80,
  bounds = null,
) {
  const list = Array.isArray(elements) ? elements : [];
  const limit =
    Number.isFinite(maxPromptElements) && maxPromptElements > 0
      ? Math.floor(maxPromptElements)
      : 80;
  const scored = [];
  for (let i = 0; i < list.length; i += 1) {
    const el = list[i];
    if (!isObject(el) || el.id === undefined || el.id === null) continue;
    const role = String(el.role ?? "text").toLowerCase();
    const label = cleanText(el.label, 90);
    const value = el.value != null ? cleanText(el.value, 80) : "";
    const pressable = el.pressable === true;
    if (CONTAINER_CHROME_ROLES.has(role) && !pressable) continue;
    if (role === "image" && !pressable) continue;
    let tier = 0;
    if (INTERACTIVE_ROLES.has(role) || pressable) tier = 3;
    else if (
      label &&
      (role === "row" ||
        role === "cell" ||
        role === "tab" ||
        role === "outline")
    )
      tier = 2;
    else if (label) tier = 1;
    else continue;
    const bbox = bboxOf(el);
    scored.push({ el, tier, index: i, bbox, label, value, pressable, role });
  }
  scored.sort((a, b) => {
    if (b.tier !== a.tier) return b.tier - a.tier;
    const ay = a.bbox ? Math.round(a.bbox[1] / 24) : 0;
    const by = b.bbox ? Math.round(b.bbox[1] / 24) : 0;
    if (ay !== by) return ay - by;
    const ax = a.bbox ? a.bbox[0] : 0;
    const bx = b.bbox ? b.bbox[0] : 0;
    if (ax !== bx) return ax - bx;
    return a.index - b.index;
  });
  const kept = scored.slice(0, limit).sort((a, b) => a.index - b.index);
  return {
    items: kept.map((s) => ({
      id: String(s.el.id),
      role: cleanText(s.role, 32),
      label: s.label,
      pressable: s.pressable,
      ...(s.value && s.value !== s.label ? { value: s.value } : {}),
      ...(typeof s.el.checked === "boolean" ? { checked: s.el.checked } : {}),
      ...(s.bbox
        ? { bbox: bounds ? bboxToNorm1000(s.bbox, bounds) : s.bbox }
        : {}),
    })),
    total: list.length,
    truncated: scored.length > limit,
  };
}

export function sightedScreenBounds(state, frame) {
  const fb = frame?.screenBounds;
  if (isObject(fb)) {
    const x = Number(fb.x);
    const y = Number(fb.y);
    const width = Number(fb.width ?? fb.w);
    const height = Number(fb.height ?? fb.h);
    if (
      [x, y, width, height].every(Number.isFinite) &&
      width > 4 &&
      height > 4
    ) {
      return { x, y, width, height };
    }
  }
  const sw = Number(state?.screen?.width);
  const sh = Number(state?.screen?.height);
  if (Number.isFinite(sw) && sw > 4 && Number.isFinite(sh) && sh > 4) {
    return { x: 0, y: 0, width: sw, height: sh };
  }
  return { x: 0, y: 0, width: 1440, height: 900 };
}

function compactRecent(recentActions, maxRecentActions) {
  if (!Array.isArray(recentActions) || maxRecentActions <= 0) return [];
  return recentActions.slice(-maxRecentActions).map((item) => {
    if (!isObject(item)) return {};
    const out = {};
    const action = item.action ?? item.kind;
    if (typeof action === "string") out.action = cleanText(action, 40);
    if (item.target != null) out.target = cleanText(item.target, 30);
    if (typeof item.label === "string" && item.label)
      out.label = cleanText(item.label, 50);
    if (typeof item.text === "string") out.text = cleanText(item.text, 100);
    if (typeof item.chord === "string") out.chord = cleanText(item.chord, 30);
    if (typeof item.key === "string") out.key = cleanText(item.key, 30);
    if (typeof item.command === "string")
      out.command = cleanText(item.command, 100);
    if (Number.isFinite(item.delayMs)) out.delayMs = item.delayMs;
    if (Array.isArray(item.steps))
      out.steps = item.steps.slice(0, 12).map((x) => cleanText(x, 32));
    if (typeof item.status === "string")
      out.status = cleanText(item.status, 20);
    if (typeof item.verified === "boolean") out.verified = item.verified;
    else if (item.verified === null) out.verified = null;
    if (typeof item.reason === "string" && item.reason)
      out.reason = cleanText(item.reason, 100);
    if (typeof item.verification === "string" && item.verification)
      out.verification = cleanText(item.verification, 50);
    return out;
  });
}

export function buildSightedUserContent({
  goal,
  state = {},
  frame = {},
  recentActions = [],
  hostTools = [],
  ownerNotes = null,
  recoveryHint = null,
  overlayActive = false,
  imageDataUrl = null,
  maxPromptElements = 80,
  maxRecentActions = 6,
  extraInstruction = null,
} = {}) {
  const screen = isObject(state?.screen_state) ? state.screen_state : state;
  const bounds = sightedScreenBounds(state, frame);
  const proj = projectSightedElements(
    Array.isArray(screen.elements) ? screen.elements : [],
    maxPromptElements,
    bounds,
  );
  const tools = (Array.isArray(hostTools) ? hostTools : [])
    .slice(0, 4)
    .map((t) =>
      isObject(t)
        ? {
            token: cleanText(t.token ?? t.name, 60),
            ...(t.path ? { path: cleanText(t.path, 120) } : {}),
          }
        : { token: cleanText(t, 60) },
    );
  const payload = {
    goal: String(goal ?? ""),
    app: cleanText(screen.app, 80) || null,
    window_title:
      cleanText(screen.window_title ?? screen.windowTitle, 100) || null,
    focused: isObject(screen.focused)
      ? {
          id: screen.focused.id ?? null,
          role: screen.focused.role ?? null,
          label: cleanText(screen.focused.label, 80),
          ...(screen.focused.value !== undefined
            ? { value: cleanText(screen.focused.value, 80) }
            : {}),
        }
      : null,
    coordinate_space:
      "click_point x and y are integers 0..1000 normalized to the screenshot: (0,0) is top-left of the screenshot and (1000,1000) is bottom-right of the screenshot. Every element bbox below is [x0, y0, x1, y1] (top-left corner to bottom-right corner) in that exact same 0..1000 space.",
    bbox_format: "x0,y0,x1,y1 normalized 0..1000",
    elements: proj.items,
    elements_total: proj.total,
    elements_truncated: proj.truncated,
    recent_actions: compactRecent(recentActions, maxRecentActions),
    host_tools: tools,
    ...(isObject(state.lastShellResult)
      ? {
          last_shell_result: {
            command: cleanText(state.lastShellResult.command, 160),
            exitCode: state.lastShellResult.exitCode ?? null,
            stdout: cleanText(state.lastShellResult.stdout, 600),
            stderr: cleanText(state.lastShellResult.stderr, 400),
          },
        }
      : {}),
    ...(ownerNotes
      ? {
          owner_notes: cleanText(
            Array.isArray(ownerNotes) ? ownerNotes.join("; ") : ownerNotes,
            500,
          ),
        }
      : {}),
    ...(recoveryHint ? { recovery_hint: cleanText(recoveryHint, 300) } : {}),
    ...(extraInstruction
      ? { instruction_for_this_step: String(extraInstruction).slice(0, 400) }
      : {}),
    ...(overlayActive
      ? {
          overlay_active: true,
          overlay_note:
            "A translucent HUD overlay shows action cards for the human; ignore HUD cards, click ripples and cursor trails when planning. Judge only target application content.",
        }
      : {}),
    task: "Return one JSON action for the next step.",
  };
  const content = [{ type: "text", text: JSON.stringify(payload) }];
  if (typeof imageDataUrl === "string" && imageDataUrl) {
    content.push({
      type: "image_url",
      image_url: {
        url: imageDataUrl.startsWith("data:")
          ? imageDataUrl
          : `data:image/jpeg;base64,${imageDataUrl}`,
      },
    });
  }
  return content;
}

function defaultImageReader(frame) {
  const p =
    (typeof frame?.image?.path === "string" && frame.image.path) ||
    (typeof frame?.screenshot?.path === "string" && frame.screenshot.path) ||
    null;
  if (!p) return null;
  try {
    const st = statSync(p);
    if (!st.isFile() || st.size <= 0 || st.size > MAX_IMAGE_BYTES) return null;
    const mime = String(p).toLowerCase().endsWith(".png")
      ? "image/png"
      : "image/jpeg";
    return `data:${mime};base64,${readFileSync(p).toString("base64")}`;
  } catch {
    return null;
  }
}

export function createSightedPlannerDecide({
  config = {},
  env = process.env,
  fetchImpl = globalThis.fetch,
  transport = null,
  doneVerifier = null,
  imageReader = null,
  signal = null,
  safety = null,
  onEvent = null,
  captureFreshImage = null,
  applySafety = null,
  hostToolsProvider = null,
} = {}) {
  const plannerCfg = {
    ...DEFAULT_PLANNER,
    ...(isObject(config.planner) ? config.planner : {}),
  };
  const modeCfg = plannerCfg;
  const transportInstance =
    transport ??
    createGenerativePlannerTransport({
      ...modeCfg,
      responseFormat:
        modeCfg.responseFormat === "json_object" ? "json_object" : null,
      systemPrompt: SIGHTED_PLANNER_SYSTEM_PROMPT,
      env,
      fetchImpl,
    });
  const verifyDoneFn =
    typeof doneVerifier === "function"
      ? doneVerifier
      : doneVerifier && typeof doneVerifier.verifyDone === "function"
        ? (args) => doneVerifier.verifyDone(args)
        : createDoneVerifier({
            complete: (args) =>
              transportInstance.complete({
                ...args,
                systemPrompt: DONE_VERIFIER_SYSTEM_PROMPT,
                model: modeCfg.model,
              }),
          });
  const readImage =
    typeof imageReader === "function" ? imageReader : defaultImageReader;
  const overlayActive = config?.overlay?.enabled === true;

  let currentGoal = null;
  let doneRejections = 0;
  let lastRejectedDoneLuma = null;
  let lastRecoveryHint = null;
  const stats = {
    calls: 0,
    schemaRepairs: 0,
    schemaFailures: 0,
    transportErrors: 0,
    doneVerified: 0,
    doneRejected: 0,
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
      lastRejectedDoneLuma = null;
      lastRecoveryHint = null;
    }
  }

  function runSafety(proposal, state) {
    if (typeof applySafety === "function") {
      return applySafety(proposal, state, safety);
    }
    return null;
  }

  function decisionForProposal(proposal, modelLabel) {
    const provider = "agent-zero";
    const reason =
      typeof proposal.reason === "string" && proposal.reason
        ? proposal.reason
        : "planner_sighted";
    const base = {
      provider,
      reason,
      ...(modelLabel ? { model: modelLabel } : {}),
    };
    switch (proposal.action) {
      case "type_text":
        return {
          ...base,
          outcome: "act",
          action: "type_text",
          text: proposal.text,
          ...(proposal.target ? { target: proposal.target } : {}),
          ...(proposal.afterKey ? { afterKey: proposal.afterKey } : {}),
          proposed: { ...proposal },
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
          proposed: { ...proposal },
        };
      case "click_element":
        return {
          ...base,
          outcome: "act",
          action: "click_element",
          target: proposal.target,
          proposed: { ...proposal },
        };
      case "click_point":
        return {
          ...base,
          outcome: "act",
          action: "click_point",
          x: proposal.x,
          y: proposal.y,
          proposed: { ...proposal },
        };
      case "scroll":
        return {
          ...base,
          outcome: "act",
          action: "scroll",
          dx: proposal.dx,
          dy: proposal.dy,
          proposed: { ...proposal },
        };
      case "open_app":
        return {
          ...base,
          outcome: "act",
          action: "open_app",
          name: proposal.name,
          proposed: { ...proposal },
        };
      case "focus_window":
        return {
          ...base,
          outcome: "act",
          action: "focus_window",
          title: proposal.title,
          ...(proposal.app ? { app: proposal.app } : {}),
          proposed: { ...proposal },
        };
      case "launch_binary":
        return {
          ...base,
          outcome: "act",
          action: "launch_binary",
          binary: proposal.binary,
          args: [...(proposal.args ?? [])],
          ...(proposal.cwd ? { cwd: proposal.cwd } : {}),
          proposed: { ...proposal },
        };
      case "run_shell":
        return {
          ...base,
          outcome: "act",
          action: "run_shell",
          command: proposal.command,
          proposed: { ...proposal },
        };
      case "wait":
        return {
          ...base,
          outcome: "act",
          action: "wait",
          delayMs: proposal.delayMs,
          proposed: { ...proposal },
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

  async function askTransport(userContent, callSignal = signal) {
    stats.calls += 1;
    try {
      return await transportInstance.complete({
        userContent,
        signal: callSignal,
        model: modeCfg.model,
      });
    } catch (err) {
      return { ok: false, reason: `exception_${err?.name ?? "Error"}` };
    }
  }

  async function handleDone({
    goalText,
    proposal,
    modelLabel,
    frame,
    callSignal,
  }) {
    let freshDataUrl = null;
    let freshLuma = frame?.luma ?? null;
    if (typeof captureFreshImage === "function") {
      try {
        const fresh = await captureFreshImage();
        if (isObject(fresh)) {
          freshDataUrl = fresh.dataUrl ?? fresh.imageDataUrl ?? null;
          if (typeof fresh.luma === "string") freshLuma = fresh.luma;
        } else if (typeof fresh === "string") {
          freshDataUrl = fresh;
        }
      } catch {
        freshDataUrl = null;
      }
    }
    if (!freshDataUrl) {
      try {
        freshDataUrl = readImage(frame);
      } catch {
        freshDataUrl = null;
      }
    }

    // Unchanged screen since a rejected done claim cannot pass a second time:
    // reject locally without burning another verifier model call.
    if (
      lastRejectedDoneLuma &&
      freshLuma &&
      lumaGridChanged(lastRejectedDoneLuma, freshLuma) === false
    ) {
      doneRejections += 1;
      stats.doneRejected += 1;
      lastRecoveryHint =
        "Screen did not change since your last rejected done claim. Perform an action that changes visible state toward the goal before claiming done.";
      if (doneRejections >= MAX_DONE_REJECTIONS_BEFORE_OWNER) {
        return {
          outcome: "escalate",
          action: "ask",
          reason: "planner_done_unverified",
          question:
            "I could not verify on screen that the goal is complete. Please check and tell me how to proceed.",
        };
      }
      return {
        outcome: "re-perceive",
        action: "read_screen",
        reason: "planner_done_unverified",
        provider: "agent-zero",
        model: modelLabel,
      };
    }

    let verdict;
    try {
      verdict = await verifyDoneFn({
        goal: goalText,
        claim: proposal.answer,
        evidence: proposal.evidence,
        imageDataUrl: freshDataUrl,
        signal: callSignal ?? signal,
      });
    } catch {
      verdict = {
        reached: false,
        verified: false,
        reason: "done_verify_exception",
      };
    }

    if (verdict?.reached === true && verdict?.verified === true) {
      stats.doneVerified += 1;
      lastRecoveryHint = null;
      return {
        outcome: "stop",
        action: "stop",
        reason: "goal_reached",
        provider: "agent-zero",
        model: modelLabel,
        ...(typeof proposal.answer === "string" && proposal.answer
          ? { answer: proposal.answer }
          : {}),
      };
    }

    doneRejections += 1;
    stats.doneRejected += 1;
    if (freshLuma) lastRejectedDoneLuma = freshLuma;
    lastRecoveryHint = `Your done claim was NOT verified on screen (${String(verdict?.reason ?? "not verified").slice(0, 200)}). Continue working and verify visible state before claiming done.`;
    if (doneRejections >= MAX_DONE_REJECTIONS_BEFORE_OWNER) {
      return {
        outcome: "escalate",
        action: "ask",
        reason: "planner_done_unverified",
        question:
          "I could not verify on screen that the goal is complete. Please check and tell me how to proceed.",
      };
    }
    return {
      outcome: "re-perceive",
      action: "read_screen",
      reason: "planner_done_unverified",
      provider: "agent-zero",
      model: modelLabel,
    };
  }

  const decide = async (input = {}) => {
    const goalText = input.goal ?? "";
    const runSignal = input.signal ?? signal;
    const state = isObject(input.state) ? input.state : {};
    const frame = isObject(input.frame) ? input.frame : {};
    const ownerNotes = input.ownerNotes ?? null;
    ensureGoal(goalText);

    const stateElements = Array.isArray(state.elements) ? state.elements : [];
    const screenBounds = sightedScreenBounds(state, frame);
    const recentActions = Array.isArray(state.recentActions)
      ? state.recentActions
      : Array.isArray(state.recent_actions)
        ? state.recent_actions
        : [];
    let hostTools = [];
    try {
      hostTools =
        typeof hostToolsProvider === "function"
          ? (hostToolsProvider(goalText) ?? [])
          : (discoverHostTools(goalText) ?? []);
    } catch {
      hostTools = [];
    }

    let imageDataUrl = null;
    try {
      imageDataUrl = readImage(frame);
    } catch {
      imageDataUrl = null;
    }

    const baseArgs = {
      goal: goalText,
      state,
      frame,
      recentActions,
      hostTools,
      ownerNotes,
      recoveryHint: lastRecoveryHint,
      overlayActive,
      imageDataUrl,
      maxPromptElements: modeCfg.maxPromptElements,
      maxRecentActions: modeCfg.maxRecentActions,
    };

    const validateCtx = {
      elements: stateElements,
      screenBounds,
      captureBounds: screenBounds,
      coordinateMode: "norm1000",
      allowClickSequence: true,
      maxSequenceSteps: modeCfg.maxSequenceSteps,
      maxSequenceDurationMs: modeCfg.maxSequenceDurationMs,
    };

    let r = await askTransport(buildSightedUserContent(baseArgs), runSignal);
    if (!r || r.ok !== true) {
      stats.transportErrors += 1;
      emitEvent({
        type: "sighted_planner_transport_error",
        reason: r?.reason ?? "transport_error",
      });
      return {
        outcome: "re-perceive",
        action: "read_screen",
        reason: "planner_transport_error",
        provider: "agent-zero",
        model: modeCfg.model,
      };
    }

    let rawParsed =
      r.parsed && isObject(r.parsed) ? r.parsed : extractJsonObject(r.text);
    let validated = validatePlannerAction(rawParsed, validateCtx);

    if (!validated.ok) {
      stats.schemaRepairs += 1;
      const repairInstruction = `Previous response failed schema validation: ${String(validated.reason).slice(0, 100)}. Return exactly ONE valid JSON object matching one of the documented action shapes. click_point x and y must be integers in 0..1000 normalized to the screenshot.`;
      r = await askTransport(
        buildSightedUserContent({
          ...baseArgs,
          recoveryHint: repairInstruction,
          extraInstruction: repairInstruction,
        }),
        runSignal,
      );
      if (r && r.ok === true) {
        rawParsed =
          r.parsed && isObject(r.parsed) ? r.parsed : extractJsonObject(r.text);
        validated = validatePlannerAction(rawParsed, validateCtx);
      } else {
        validated = { ok: false, reason: r?.reason ?? "transport_error" };
      }
    }

    if (!validated.ok) {
      stats.schemaFailures += 1;
      lastRecoveryHint = `Your previous planner output failed schema validation (${String(validated.reason).slice(0, 80)}). Output exactly one valid JSON action.`;
      emitEvent({
        type: "sighted_planner_invalid_action",
        reason: String(validated.reason),
      });
      return {
        outcome: "re-perceive",
        action: "read_screen",
        reason: "planner_invalid_action",
        provider: "agent-zero",
        model: modeCfg.model,
      };
    }

    const proposal = validated.proposal;
    const modelLabel = r.model ?? modeCfg.model;

    if (proposal.action === "done") {
      return handleDone({
        goalText,
        proposal,
        modelLabel,
        frame,
        callSignal: runSignal,
      });
    }

    const safetyDecision = runSafety(proposal, state);
    if (safetyDecision) {
      return {
        ...safetyDecision,
        provider: safetyDecision.provider ?? "agent-zero",
        model: safetyDecision.model ?? modelLabel,
      };
    }

    lastRecoveryHint = null;
    return decisionForProposal(proposal, modelLabel);
  };

  decide.getPlannerState = () => ({
    mode: "sighted",
    model: modeCfg.model,
    ...stats,
    doneRejections,
    lastRecoveryHint,
  });
  return decide;
}

/** Fresh-screenshot reader for independent done verification: captures a new
 *  full-screen frame, encodes a data URL and returns its luma signature so
 *  unchanged screens can skip repeat verifier calls. Temp file removed. */
export function createFreshCaptureReader(captureAdapter) {
  return async function readFreshImage() {
    const target = { maxEdge: 1280, jpegQuality: 80 };
    const fresh =
      typeof captureAdapter?.captureAsync === "function"
        ? await captureAdapter.captureAsync(target)
        : captureAdapter?.capture(target);
    const p = fresh?.image?.path;
    if (typeof p !== "string" || !p) return null;
    try {
      const bytes = readFileSync(p);
      return {
        dataUrl: `data:image/jpeg;base64,${bytes.toString("base64")}`,
        luma: typeof fresh.image?.luma === "string" ? fresh.image.luma : null,
      };
    } finally {
      try {
        rmSync(p, { force: true });
      } catch {
        // Temp cleanup best effort.
      }
    }
  };
}
