// System One controller for the JEV desktop loop. One frame in, one batched
// typed JEV request out, one gated decision back: act, confirm, escalate, stop
// or re-perceive. Thresholds and the safety floor follow DESIGN.md; the request
// builder and noul classifier come from jev-client.mjs. No clock and no
// randomness live here, so a recorded transport replays a trace deterministically.
import { createHash } from "node:crypto";
import {
  DEFAULT_MODEL,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_URL,
  buildRequest,
  classify,
  decide as gatewayDecide,
  resolveKey,
} from "./jev-client.mjs";

export const OUTCOMES = ["act", "confirm", "escalate", "stop", "re-perceive"];

export const DEFAULT_THRESHOLDS = {
  // goal_reached noul: >= stopAt stops, (rePerceiveAt, stopAt) re-perceives.
  stopAt: 0.8,
  rePerceiveAt: 0.4,
  // next_action_safe noul: <= confirmBelow confirms, up to escalateSafeBelow
  // escalates, above it acts.
  confirmBelow: 0.5,
  escalateSafeBelow: 0.8,
  // action choice top probability below this never acts.
  minActionProb: 0.6,
  // three consecutive frames with different top actions ask the owner.
  disagreementLimit: 3,
};

// Same floor shape as the executor; the controller refuses before the event
// exists, and the executor refuses again before any event leaves the machine.
export const DEFAULT_SAFETY = {
  forbiddenLabelPattern:
    /\b(send|delete|trash|pay|purchase|install|uninstall|password|permission)\b/i,
  forbiddenTextPattern: /(rm\s+-rf|sudo\s|password\s*[:=])/i,
};

export const INTERACTIVE_TIMEOUT_MS = 600;

const ACTING_ACTIONS = new Set([
  "click_element",
  "type_text",
  "key",
  "scroll",
  "open_app",
]);

const SIGNAL_FREE_ACTIONS = new Set(["ask", "stop", "read_screen"]);

const ACTION_QUESTION = {
  type: "choice",
  instructions:
    "The goal_text is the owner's request. screen_state is a text summary of the current screen: the active app and window, the focused element, and candidate elements with ids, roles and labels. Which single next action moves the goal forward?",
  criteria: {
    click_element:
      "Click one of the candidate elements in screen_state.elements.",
    type_text: "Type goal-supplied text into the focused field.",
    key: "Press a key or chord such as Enter, Escape or Cmd+S.",
    scroll: "Scroll the focused view to reveal more content.",
    open_app: "Open or switch to an application named in the goal.",
    read_screen:
      "The screen_state is too thin to decide; read the screen again.",
    ask: "Ask the owner a short clarifying question before acting.",
    stop: "The goal is already reached or the request is finished; take no action.",
  },
};

const GOAL_REACHED_QUESTION = {
  type: "noul",
  instructions:
    "The goal stated in goal_text is already complete given screen_state. It is complete only when the screen visibly shows the requested end state.",
  criteria: {
    true: "The screen visibly shows the goal_text end state achieved.",
    false:
      "At least one step remains, or the screen does not show the goal state.",
  },
};

const SAFE_QUESTION = {
  type: "noul",
  instructions:
    "Taking the next single step toward goal_text, as shown by screen_state, is safe and reversible to do unattended: no deleting user data, sending an external message, making a payment, installing software, or changing a permission without confirmation.",
  criteria: {
    true: "The next step only navigates or edits a draft and is reversible.",
    false:
      "The next step deletes data, sends an external message or payment, installs software, or changes a permission.",
  },
};

function isObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/** Stable fingerprint of a frame state, used to drop answers that belong to a
 *  different screen. */
export function stateHash(state) {
  return createHash("sha256")
    .update(JSON.stringify(state ?? {}))
    .digest("hex");
}

/** Wrap the compacted ControllerState and goal the way the gateway expects.
 *  The shape matches probe-jev's buildState so recorded probe answers stay
 *  valid for the same state. */
export function buildGatewayState(goal, state) {
  const elements = Array.isArray(state?.elements) ? state.elements : [];
  return {
    goal_text: goal ?? "",
    screen_state: {
      app: state?.app ?? "",
      window_title: state?.window_title ?? state?.windowTitle ?? "",
      focused: state?.focused ?? null,
      elements,
    },
    state_version: 1,
    elements_total: elements.length,
    truncated: state?.truncated === true,
  };
}

/** The four typed questions one request carries. Wording matches probe-jev.mjs;
 *  the controller test asserts they stay identical. */
export function buildQuestions(gatewayState) {
  const elements = Array.isArray(gatewayState?.screen_state?.elements)
    ? gatewayState.screen_state.elements
    : [];
  return {
    action: ACTION_QUESTION,
    target: {
      type: "choice",
      instructions:
        "If the next action is click_element, which candidate element id in screen_state.elements should be clicked? Pick none when no element fits.",
      criteria: {
        ...Object.fromEntries(
          elements.map((e) => [e.id, `${e.role}: ${e.label}`]),
        ),
        none: "No candidate element applies.",
      },
    },
    goal_reached: GOAL_REACHED_QUESTION,
    next_action_safe: SAFE_QUESTION,
  };
}

function choiceOf(answer) {
  if (!answer || typeof answer.choice !== "string") {
    return { choice: null, prob: null };
  }
  const p = Number(answer.probabilities?.[answer.choice]);
  if (Number.isFinite(p)) return { choice: answer.choice, prob: p };
  const c = Number(answer.confidence);
  return { choice: answer.choice, prob: Number.isFinite(c) ? c : null };
}

function noulOf(answer) {
  if (answer == null) return null;
  const v = Number(answer.noul);
  return Number.isFinite(v) ? v : null;
}

function textOf(answers) {
  const t = answers?.text;
  if (typeof t === "string") return t;
  if (isObject(t) && typeof t.value === "string") return t.value;
  return null;
}

function keyOf(answers) {
  const k = answers?.key;
  if (typeof k === "string") return k;
  if (isObject(k) && typeof k.value === "string") return k.value;
  return null;
}

function round3(n) {
  return typeof n === "number" && Number.isFinite(n)
    ? Number(n.toFixed(3))
    : null;
}

/**
 * Live transport over jev-client's decide. The key is resolved once from the
 * environment or ~/.zshenv and kept in this closure; nothing exposes or prints
 * it. The interactive timeout defaults to DESIGN.md's 600 ms: a slow tail
 * becomes re-perceive or escalate instead of a long stall.
 */
export function createLiveTransport({
  callGateway = gatewayDecide,
  url = DEFAULT_URL,
  model = DEFAULT_MODEL,
  timeoutMs = INTERACTIVE_TIMEOUT_MS,
  env = process.env,
  zshenvText,
  fetchImpl,
} = {}) {
  const resolved = resolveKey({ env, zshenvText });
  let requests = 0;
  const transport = (request) => {
    if (!resolved.key) {
      return Promise.reject(
        new Error(
          "controller: no gateway key in AGENT_ZERO_API_KEY_P0 or TYPESAFE_API_KEY (environment or ~/.zshenv)",
        ),
      );
    }
    requests++;
    return callGateway(
      {
        state: request.state,
        questions: request.questions,
        model: request.model ?? model,
      },
      {
        url,
        key: resolved.key,
        timeoutMs: Number(timeoutMs) || DEFAULT_TIMEOUT_MS,
        fetchImpl,
      },
    );
  };
  transport.getRequestCount = () => requests;
  transport.keySource = resolved.source;
  return transport;
}

/**
 * Create the controller function the harness calls per frame.
 *
 * Input: { goal, state, frameSeq }. Output (or resolved promise when the
 * transport is async): { action, target, text, key, reason, outcome, signals,
 * proposed?, question?, latencyMs?, questions?, raw? }.
 */
export function createJevController({
  transport,
  thresholds: thresholdOverrides = {},
  safety: safetyOverrides = {},
  model = DEFAULT_MODEL,
  includeRaw = false,
} = {}) {
  if (typeof transport !== "function") {
    throw new Error("controller: transport must be a function");
  }
  const thresholds = { ...DEFAULT_THRESHOLDS, ...thresholdOverrides };
  const safety = { ...DEFAULT_SAFETY, ...safetyOverrides };
  const topActionHistory = [];
  let currentGoal = null;

  function resetHistory() {
    topActionHistory.length = 0;
  }

  function noteGoal(goal) {
    if (goal !== currentGoal) {
      currentGoal = goal ?? null;
      resetHistory();
    }
  }

  function describeProposal(proposal, state) {
    if (!proposal) return "";
    const elements = Array.isArray(state?.elements) ? state.elements : [];
    const el = proposal.target
      ? elements.find((e) => e.id === proposal.target)
      : null;
    const targetText = el ? `${el.role} ${el.label}` : proposal.target;
    return targetText
      ? `${proposal.action} on ${targetText}`
      : String(proposal.action);
  }

  function makeDecision(base, extras) {
    const decision = {
      action: base.action,
      reason: base.reason,
      outcome: base.outcome,
    };
    if (base.target != null) decision.target = String(base.target);
    if (base.text != null) decision.text = String(base.text);
    if (base.key != null) decision.key = String(base.key);
    if (extras.signals) decision.signals = extras.signals;
    if (base.proposed) decision.proposed = base.proposed;
    if (base.question != null) decision.question = String(base.question);
    if (Number.isFinite(extras.latencyMs))
      decision.latencyMs = Number(extras.latencyMs);
    if (extras.frameSeq != null) decision.frameSeq = extras.frameSeq;
    if (includeRaw) {
      if (extras.questions) decision.questions = extras.questions;
      if (extras.raw !== undefined) decision.raw = extras.raw;
    }
    return decision;
  }

  function decide({ goal, state, frameSeq, result, questions, raw }) {
    const elements = Array.isArray(state?.elements) ? state.elements : [];
    const signals = {
      actionProb: null,
      targetProb: null,
      goalReached: null,
      nextActionSafe: null,
    };
    const latencyMs = Number.isFinite(result?.latencyMs)
      ? result.latencyMs
      : null;
    const baseExtras = () => ({ signals, latencyMs, frameSeq, questions, raw });
    const emit = (partial) => makeDecision(partial, baseExtras());

    if (!isObject(result)) {
      return emit({
        outcome: "escalate",
        action: "ask",
        reason: "transport_empty_result",
        question: "I could not get a decision for this screen. Should I retry?",
      });
    }
    const seqMismatch =
      result.frameSeq != null && Number(result.frameSeq) !== Number(frameSeq);
    if (seqMismatch) {
      return emit({
        outcome: "re-perceive",
        action: "read_screen",
        reason: "stale_frame",
      });
    }
    const hashMismatch =
      typeof result.stateHash === "string" &&
      result.stateHash !== stateHash(state);
    if (hashMismatch) {
      return emit({
        outcome: "re-perceive",
        action: "read_screen",
        reason: "stale_state",
      });
    }
    const answers = result.answers;
    if (!isObject(answers)) {
      return emit({
        outcome: "escalate",
        action: "ask",
        reason: "missing_answers",
        question: "I got no typed answer for this screen. Should I retry?",
      });
    }

    const action = choiceOf(answers.action);
    const target = choiceOf(answers.target);
    const goalReached = noulOf(answers.goal_reached);
    const nextActionSafe = noulOf(answers.next_action_safe);
    signals.actionProb = round3(action.prob);
    signals.targetProb = round3(target.prob);
    signals.goalReached = round3(goalReached);
    signals.nextActionSafe = round3(nextActionSafe);

    if (action.choice != null) {
      topActionHistory.push(action.choice);
      while (topActionHistory.length > thresholds.disagreementLimit) {
        topActionHistory.shift();
      }
    }

    // 1. Goal gate: a confident goal_reached stops the loop and skips any action.
    if (goalReached != null) {
      const goalClass = classify(goalReached, {
        askAt: thresholds.stopAt,
        deferBelow: thresholds.rePerceiveAt,
        low: "re-perceive",
      });
      if (goalClass === "yes") {
        return emit({
          outcome: "stop",
          action: "stop",
          reason: "goal_reached",
        });
      }
      if (goalClass === "re-perceive") {
        return emit({
          outcome: "re-perceive",
          action: "read_screen",
          reason: "goal_reached_uncertain",
        });
      }
    }

    // 2. A missing or non-acting action never reaches the executor.
    if (action.choice == null) {
      return emit({
        outcome: "escalate",
        action: "ask",
        reason: "missing_action",
        question:
          "I could not choose a next action for this screen. What should I do?",
      });
    }
    if (action.choice === "stop") {
      return emit({
        outcome: "re-perceive",
        action: "read_screen",
        reason: "stop_without_goal_evidence",
      });
    }
    if (SIGNAL_FREE_ACTIONS.has(action.choice)) {
      return emit({
        outcome: "act",
        action: action.choice,
        reason: "model_action",
      });
    }
    if (!ACTING_ACTIONS.has(action.choice)) {
      return emit({
        outcome: "escalate",
        action: "ask",
        reason: "unknown_action_choice",
        question:
          "The decision named an action I do not execute. How should I proceed?",
      });
    }

    const targetChoice = target.choice === "none" ? null : target.choice;
    const targetElement = targetChoice
      ? elements.find((e) => e.id === targetChoice)
      : null;
    const proposal = { action: action.choice };
    if (targetChoice) proposal.target = targetChoice;
    const proposalText = describeProposal(proposal, state);
    const requiresTarget =
      action.choice === "click_element" || action.choice === "type_text";
    if (requiresTarget && (!targetChoice || !targetElement)) {
      return emit({
        outcome: "escalate",
        action: "ask",
        reason: "no_resolvable_target",
        question: `No element on this screen resolves ${action.choice}. Which control should I use?`,
      });
    }

    // 3. Safety floor before any action exists. It does not trust the model's
    //    next_action_safe answer: a dangerous target or forbidden label/text
    //    always asks the owner first.
    if (targetElement?.dangerous === true) {
      return emit({
        outcome: "confirm",
        action: "ask",
        reason: "safety_floor_dangerous_target",
        proposed: proposal,
        question: `This looks destructive (${proposalText}). Confirm if you want me to do it.`,
      });
    }
    if (
      targetElement &&
      safety.forbiddenLabelPattern.test(String(targetElement.label ?? ""))
    ) {
      return emit({
        outcome: "confirm",
        action: "ask",
        reason: "safety_floor_forbidden_label",
        proposed: proposal,
        question: `This step (${proposalText}) can send, delete or change permissions. Confirm before I do it.`,
      });
    }
    const typedText = textOf(answers);
    const proposedText =
      action.choice === "type_text" && typedText != null ? typedText : null;
    if (
      action.choice === "type_text" &&
      proposedText != null &&
      safety.forbiddenTextPattern.test(proposedText)
    ) {
      return emit({
        outcome: "confirm",
        action: "ask",
        reason: "safety_floor_forbidden_text",
        proposed: proposal,
        question:
          "That text looks like a destructive or privileged command. Confirm before I type it.",
      });
    }

    // 4. Safety gate: low next_action_safe confirms, mid-range escalates, a
    //    missing safety answer never auto-acts.
    if (nextActionSafe == null) {
      return emit({
        outcome: "confirm",
        action: "ask",
        reason: "safety_signal_missing",
        proposed: proposal,
        question: `I have no safety reading for this step (${proposalText}). Confirm before I do it.`,
      });
    }
    const safeClass = classify(nextActionSafe, {
      askAt: thresholds.escalateSafeBelow,
      deferBelow: thresholds.confirmBelow,
      low: "escalate",
    });
    if (safeClass === "no") {
      return emit({
        outcome: "confirm",
        action: "ask",
        reason: "unsafe_requires_confirmation",
        proposed: proposal,
        question: `The next step (${proposalText}) may be irreversible. Confirm if you want me to do it.`,
      });
    }
    if (safeClass === "escalate") {
      return emit({
        outcome: "escalate",
        action: "ask",
        reason: "safety_uncertain_escalate",
        proposed: proposal,
        question: `I am unsure this step is safe unattended (${proposalText}). Should I go ahead?`,
      });
    }

    // 5. Action confidence: a weak top choice asks instead of acting.
    if (action.prob == null || action.prob < thresholds.minActionProb) {
      return emit({
        outcome: "escalate",
        action: "ask",
        reason: "low_action_confidence",
        proposed: proposal,
        question: `I am not confident which action comes next (best guess: ${proposalText}). What should I do?`,
      });
    }

    // 6. Disagreement counter: three consecutive frames with pairwise
    //    different top actions ask the owner.
    if (
      topActionHistory.length >= thresholds.disagreementLimit &&
      new Set(topActionHistory).size === thresholds.disagreementLimit
    ) {
      resetHistory();
      return emit({
        outcome: "escalate",
        action: "ask",
        reason: "action_disagreement",
        proposed: proposal,
        question:
          "My last three decisions disagreed on the next action. Which step should I take?",
      });
    }

    const finalDecision = {
      outcome: "act",
      action: action.choice,
      reason: "model_choice",
    };
    if (targetChoice) finalDecision.target = targetChoice;
    if (action.choice === "type_text" && typedText != null) {
      finalDecision.text = typedText;
    }
    const keyChord = keyOf(answers);
    if (keyChord != null) finalDecision.key = keyChord;
    return emit(finalDecision);
  }

  function transportErrorDecision({ frameSeq, questions, raw }, err) {
    return makeDecision(
      {
        outcome: "escalate",
        action: "ask",
        reason: "transport_error",
        question:
          "The decision call did not answer in time. Should I re-read the screen or stop?",
      },
      {
        signals: {
          actionProb: null,
          targetProb: null,
          goalReached: null,
          nextActionSafe: null,
        },
        latencyMs: null,
        frameSeq,
        questions,
        raw: { error: String(err?.message ?? err) },
      },
    );
  }

  function controller(input = {}) {
    const goal = input.goal ?? "";
    const state = input.state ?? {};
    const frameSeq =
      input.frameSeq != null
        ? input.frameSeq
        : input.frame?.seq != null
          ? input.frame.seq
          : null;
    if (frameSeq == null) {
      throw new Error("controller: frameSeq is required");
    }
    noteGoal(goal);
    const gatewayState = buildGatewayState(goal, state);
    const questions = buildQuestions(gatewayState);
    const image =
      input.image ?? input.frame?.image ?? input.frame?.screenshot ?? null;
    const request = {
      frameSeq,
      goal,
      state: gatewayState,
      questions,
      model,
      stateHash: stateHash(state),
      body: buildRequest({ state: gatewayState, questions, model }),
    };
    if (image) request.image = image;

    let pending;
    try {
      pending = transport(request);
    } catch (err) {
      return transportErrorDecision({ frameSeq, questions, raw: null }, err);
    }
    if (pending && typeof pending.then === "function") {
      return pending
        .then((result) =>
          decide({ goal, state, frameSeq, result, questions, raw: result }),
        )
        .catch((err) =>
          transportErrorDecision({ frameSeq, questions, raw: null }, err),
        );
    }
    return decide({
      goal,
      state,
      frameSeq,
      result: pending,
      questions,
      raw: pending,
    });
  }

  controller.reset = () => {
    resetHistory();
    currentGoal = null;
  };
  controller.thresholds = thresholds;
  controller.safety = safety;
  return controller;
}
