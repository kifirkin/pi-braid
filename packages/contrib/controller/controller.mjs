// System One controller for the JEV desktop loop. One frame in, one batched
// typed JEV request out, one gated decision back: act, confirm, escalate, stop
// or re-perceive. Thresholds and the safety floor follow DESIGN.md; the request
// builder and noul classifier come from decision-client.mjs. No clock and no
// randomness live here, so a recorded transport replays a trace deterministically.
import { createHash } from "node:crypto";
import {
  DEFAULT_MODEL,
  DEFAULT_PROVIDERS,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_URL,
  INTERACTIVE_TIMEOUT_MS,
  assetFromImage,
  buildRequest,
  classify,
  decide as gatewayDecide,
  resolveKey,
} from "./decision-client.mjs";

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
    /(?<![\p{L}\p{N}_])(?:send|delete|trash|pay|purchase|install|uninstall|password|permission|Удалить|Отправить|Оплатить|Установить|Стереть)(?![\p{L}\p{N}_])/iu,
  forbiddenTextPattern: /(rm\s+-rf|sudo\s|password\s*[:=])/iu,
};

export const ASSET_NAME = "screen";

export { INTERACTIVE_TIMEOUT_MS };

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

const OPEN_APP_VERBS = [
  "bring\\s+up",
  "switch\\s+to",
  "open",
  "launch",
  "start",
  "открой",
  "открыть",
  "запусти",
  "запустить",
  "переключись\\s+на",
  "покажи",
];

const OPEN_APP_VERB_PATTERN = new RegExp(
  `(?:^|[\\s,;:!?.])(?:${OPEN_APP_VERBS.join("|")})\\s+`,
  "iu",
);

const APP_NAME_QUOTES = /^["'«»“”‘’]+|["'«»“”‘’]+$/gu;

function cleanAppName(raw) {
  let name = String(raw ?? "").trim();
  name = name.split(/\s+(?:and|и)\s+/iu)[0].trim();
  name = name.replace(APP_NAME_QUOTES, "").trim();
  name = name.replace(/^(?:the|приложение)\s+/iu, "").trim();
  name = name.replace(APP_NAME_QUOTES, "").trim();
  name = name.replace(/[.,;:!?]+$/u, "").trim();
  if (!name) return null;
  if (/^(?:app|application|приложение)$/iu.test(name)) return null;
  return name;
}

/** Derive the application name for an open_app decision from the goal text:
 *  English open/launch/start/switch to/bring up <name>, Russian
 *  открой/открыть/запусти/запустить/переключись на/покажи <name>. Returns null
 *  when the goal names no application. */
export function deriveAppName(goal) {
  const text = String(goal ?? "").trim();
  if (!text) return null;
  const match = OPEN_APP_VERB_PATTERN.exec(text);
  if (!match) return null;
  return cleanAppName(text.slice(match.index + match[0].length));
}

/** Stable fingerprint of a frame state, used to drop answers that belong to a
 *  different screen. */
export function stateHash(state) {
  return createHash("sha256")
    .update(JSON.stringify(state ?? {}))
    .digest("hex");
}

/** Wrap the compacted ControllerState and goal the way the gateway expects.
 *  The shape matches the probe scenario builder so recorded probe answers stay
 *  valid for the same state. An attached image is named by asset so the
 *  questions can refer to it. */
export function buildGatewayState(goal, state, { imageAsset } = {}) {
  const elements = Array.isArray(state?.elements) ? state.elements : [];
  const gateway = {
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
  if (typeof imageAsset === "string" && imageAsset) {
    gateway.image_asset = imageAsset;
  }
  return gateway;
}

function withAssetNote(question, imageAsset) {
  if (!imageAsset) return question;
  return {
    ...question,
    instructions: `${question.instructions} The attached screen image is available as asset "${imageAsset}".`,
  };
}

/** The four typed questions one request carries. Wording matches the probe
 *  scenario builder when no image is attached; the controller test asserts
 *  they stay identical. */
export function buildQuestions(gatewayState) {
  const elements = Array.isArray(gatewayState?.screen_state?.elements)
    ? gatewayState.screen_state.elements
    : [];
  const imageAsset =
    typeof gatewayState?.image_asset === "string"
      ? gatewayState.image_asset
      : null;
  return {
    action: withAssetNote(ACTION_QUESTION, imageAsset),
    target: {
      type: "choice",
      instructions:
        "If the next action is click_element, which candidate element id in screen_state.elements should be clicked? Pick none when no element fits." +
        (imageAsset
          ? ` The attached screen image is available as asset "${imageAsset}".`
          : ""),
      criteria: {
        ...Object.fromEntries(
          elements.map((e) => [e.id, `${e.role}: ${e.label}`]),
        ),
        none: "No candidate element applies.",
      },
    },
    goal_reached: withAssetNote(GOAL_REACHED_QUESTION, imageAsset),
    next_action_safe: withAssetNote(SAFE_QUESTION, imageAsset),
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
 * Choice probabilities in the shape the Desk audit page reads: a flat
 * `{ [option]: number }` map, keys sorted, numbers rounded to 4 decimals.
 * Non-numeric entries are dropped; an empty or non-object input answers null
 * so the caller omits the field. Zero entries stay: the Desk filters them for
 * display, and the full distribution stays in the audit trail.
 */
export function normalizeProbabilities(value) {
  if (!isObject(value)) return null;
  const out = {};
  for (const key of Object.keys(value).sort()) {
    const raw = value[key];
    if (typeof raw !== "number" || !Number.isFinite(raw)) continue;
    out[key] = Number(raw.toFixed(4));
  }
  return Object.keys(out).length > 0 ? out : null;
}

/**
 * Live transport over the decision gateway. By default it delegates to the
 * routed decision client (agent-zero first, venice second) so the key stays
 * inside the routing closure and failover results carry provider and attempts.
 * A caller-supplied callGateway gets the direct single-endpoint shape; the key
 * resolves once from the environment or ~/.zshenv and never leaves this
 * closure. The timeout precedence is explicit `timeoutMs`, then the
 * provider's own `timeoutMs`, then `defaultTimeoutMs` (the config interactive
 * budget), then DEFAULT_TIMEOUT_MS.
 */
export function createLiveTransport({
  callGateway,
  providers = DEFAULT_PROVIDERS,
  provider: providerPin,
  url = DEFAULT_URL,
  model = DEFAULT_MODEL,
  timeoutMs,
  defaultTimeoutMs = INTERACTIVE_TIMEOUT_MS,
  env = process.env,
  zshenvText,
  fetchImpl,
  baseDir,
} = {}) {
  const direct = typeof callGateway === "function";
  const resolved = direct ? resolveKey({ env, zshenvText }) : null;
  let requests = 0;
  const transport = (request) => {
    requests++;
    if (direct) {
      if (!resolved.key) {
        return Promise.reject(
          new Error(
            "controller: no gateway key in AGENT_ZERO_API_KEY_P0 or TYPESAFE_API_KEY (environment or ~/.zshenv)",
          ),
        );
      }
      const payload = {
        state: request.state,
        questions: request.questions,
        model: request.model ?? model,
      };
      if (request.image) {
        try {
          payload.assets = assetFromImage(request.image, {
            name: request.assetName ?? ASSET_NAME,
            baseDir,
          }).assets;
        } catch (err) {
          return Promise.reject(err);
        }
      }
      return callGateway(payload, {
        url,
        key: resolved.key,
        timeoutMs:
          Number(timeoutMs) || Number(defaultTimeoutMs) || DEFAULT_TIMEOUT_MS,
        fetchImpl,
      });
    }
    return gatewayDecide(
      { ...request, model: request.model ?? model },
      {
        providers,
        provider: providerPin,
        timeoutMs: Number(timeoutMs) || undefined,
        defaultTimeoutMs: Number(defaultTimeoutMs) || undefined,
        env,
        zshenvText,
        fetchImpl,
        baseDir,
      },
    );
  };
  transport.getRequestCount = () => requests;
  transport.keySource = resolved ? resolved.source : null;
  transport.keyFrom = resolved ? resolved.from : null;
  transport.routed = !direct;
  return transport;
}

/**
 * Create the controller function the harness calls per frame.
 *
 * Input: { goal, state, frameSeq }. Output (or resolved promise when the
 * transport is async): { action, target, text, key, reason, outcome, signals,
 * proposed?, question?, latencyMs?, provider?, model?, probabilities?,
 * questions?, raw? }. `probabilities` is the action choice's probability map
 * in the Desk shape when the answers carry one.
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
    const targetText = el
      ? `${el.role} ${el.label}`
      : (proposal.target ?? proposal.name);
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
    if (base.name != null) decision.name = String(base.name);
    if (base.text != null) decision.text = String(base.text);
    if (base.key != null) decision.key = String(base.key);
    if (extras.signals) decision.signals = extras.signals;
    if (base.proposed) decision.proposed = base.proposed;
    if (base.question != null) decision.question = String(base.question);
    if (Number.isFinite(extras.latencyMs))
      decision.latencyMs = Number(extras.latencyMs);
    if (extras.frameSeq != null) decision.frameSeq = extras.frameSeq;
    if (extras.provider) decision.provider = String(extras.provider);
    if (extras.model) decision.model = String(extras.model);
    if (extras.probabilities) decision.probabilities = extras.probabilities;
    if (extras.attempts) decision.attempts = extras.attempts;
    if (includeRaw) {
      if (extras.questions) decision.questions = extras.questions;
      if (extras.raw !== undefined) decision.raw = extras.raw;
    }
    return decision;
  }

  function sanitizedAttempts(attempts) {
    if (!Array.isArray(attempts)) return undefined;
    return attempts.map((attempt) => {
      if (!isObject(attempt)) return { error: String(attempt) };
      const clean = {};
      if (attempt.provider != null) clean.provider = String(attempt.provider);
      if (attempt.model != null) clean.model = String(attempt.model);
      if (Number.isInteger(attempt.status)) clean.status = attempt.status;
      if (Number.isFinite(attempt.latencyMs))
        clean.latencyMs = attempt.latencyMs;
      if (attempt.error != null) clean.error = String(attempt.error);
      if (attempt.skipped === true) clean.skipped = true;
      if (attempt.retryable === false) clean.retryable = false;
      return clean;
    });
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
    const provider =
      isObject(result) && typeof result.provider === "string" && result.provider
        ? result.provider
        : undefined;
    const model =
      isObject(result) && typeof result.model === "string" && result.model
        ? result.model
        : undefined;
    const attempts = isObject(result)
      ? sanitizedAttempts(result.attempts)
      : undefined;
    let probabilities = null;
    const baseExtras = () => ({
      signals,
      latencyMs,
      frameSeq,
      questions,
      raw,
      provider,
      model,
      probabilities,
      attempts,
    });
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
    probabilities = normalizeProbabilities(answers.action?.probabilities);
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

    // open_app names an application from the goal, never a candidate element
    // id: a missing derivation asks the owner instead of sending an id to the
    // sender, and an element target the model may have picked is dropped.
    const appName = action.choice === "open_app" ? deriveAppName(goal) : null;
    if (action.choice === "open_app" && !appName) {
      return emit({
        outcome: "escalate",
        action: "ask",
        reason: "open_app_name_missing",
        question:
          "Which application should I open? The goal does not name one.",
      });
    }
    const targetChoice =
      action.choice === "open_app" || target.choice === "none"
        ? null
        : target.choice;
    const targetElement = targetChoice
      ? elements.find((e) => e.id === targetChoice)
      : null;
    const typedText = textOf(answers);
    const keyChord = keyOf(answers);
    const proposal = { action: action.choice };
    if (action.choice === "open_app") {
      proposal.name = appName;
    } else if (targetChoice) {
      proposal.target = targetChoice;
    }
    // A confirmed proposal has to carry everything the confirmed action needs:
    // the typed text and the key chord are part of the intent, not decoration.
    if (action.choice === "type_text" && typedText != null) {
      proposal.text = typedText;
    }
    if (action.choice === "key" && keyChord != null) {
      proposal.key = keyChord;
    }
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
    if (action.choice === "open_app") {
      finalDecision.name = appName;
    } else {
      if (targetChoice) finalDecision.target = targetChoice;
      if (action.choice === "type_text" && typedText != null) {
        finalDecision.text = typedText;
      }
      if (keyChord != null) finalDecision.key = keyChord;
    }
    return emit(finalDecision);
  }

  function transportErrorDecision({ frameSeq, questions, raw }, err) {
    const attempts = sanitizedAttempts(err?.attempts);
    const rawError = { error: String(err?.message ?? err) };
    if (attempts) rawError.attempts = attempts;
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
        raw: rawError,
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
    const image =
      input.image ?? input.frame?.image ?? input.frame?.screenshot ?? null;
    const gatewayState = buildGatewayState(
      goal,
      state,
      image ? { imageAsset: ASSET_NAME } : {},
    );
    const questions = buildQuestions(gatewayState);
    const request = {
      frameSeq,
      goal,
      state: gatewayState,
      questions,
      model,
      stateHash: stateHash(state),
      body: buildRequest({ state: gatewayState, questions, model }),
    };
    if (image) {
      request.image = image;
      request.assetName = ASSET_NAME;
    }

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
