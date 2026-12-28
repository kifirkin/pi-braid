export const PLANNER_ACTION_TYPES = Object.freeze([
  "type_text",
  "key",
  "click_element",
  "click_point",
  "open_app",
  "launch_binary",
  "run_shell",
  "scroll",
  "focus_window",
  "wait",
  "sequence",
  "ask",
  "done",
]);

const MODIFIER_ORDER = ["cmd", "ctrl", "alt", "shift"];
const MODIFIER_ALIASES = Object.freeze({
  command: "cmd",
  meta: "cmd",
  option: "alt",
  opt: "alt",
  control: "ctrl",
});
const KEY_ALIASES = Object.freeze({
  return: "enter",
  esc: "escape",
  page_up: "pageup",
  page_down: "pagedown",
});
const BASE_KEYS = new Set([
  "enter",
  "escape",
  "tab",
  "space",
  "backspace",
  "delete",
  "up",
  "down",
  "left",
  "right",
  "home",
  "end",
  "pageup",
  "pagedown",
]);
const DIRECTIONAL_KEYS = new Set(["up", "down", "left", "right"]);
const hasControlChars = (value) => {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 31 || code === 127) return true;
  }
  return false;
};
const ALLOWED_AFTER_KEYS = new Set(["enter", "tab", "escape"]);

const isPlainObject = (value) =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const clampInt = (value, min, max) =>
  Math.min(max, Math.max(min, Math.round(value)));

const fail = (reason) => ({ ok: false, reason });

function withReason(proposal, raw) {
  if (raw.reason !== undefined && raw.reason !== null) {
    proposal.reason = String(raw.reason).slice(0, 200);
  }
  return { ok: true, proposal };
}

function resolveElements(context) {
  if (Array.isArray(context.elements)) return context.elements;
  if (Array.isArray(context.screen_state?.elements)) {
    return context.screen_state.elements;
  }
  return undefined;
}

function findElement(elements, id) {
  if (!Array.isArray(elements)) return null;
  return elements.find((item) => item && String(item.id) === id) ?? null;
}

function normalizeAfterKeyValue(raw) {
  const value = raw.after_key ?? raw.afterKey;
  if (value === undefined || value === null || value === "none") {
    return { ok: true, afterKey: null };
  }
  if (typeof value === "string" && ALLOWED_AFTER_KEYS.has(value)) {
    return { ok: true, afterKey: value };
  }
  return fail("invalid_after_key");
}

function normalizeTextValue(raw) {
  const text = raw.text;
  if (
    typeof text !== "string" ||
    text.length < 1 ||
    text.length > 500 ||
    text.trim().length === 0 ||
    text.includes("\0")
  ) {
    return fail("invalid_text");
  }
  const after = normalizeAfterKeyValue(raw);
  if (!after.ok) return after;
  return { ok: true, text, afterKey: after.afterKey };
}

function normalizeModifiers(raw) {
  let list = [];
  if (raw.modifiers !== undefined && raw.modifiers !== null) {
    if (!Array.isArray(raw.modifiers)) return fail("invalid_modifiers");
    list = raw.modifiers;
  } else if (raw.modifier !== undefined && raw.modifier !== null) {
    list = [raw.modifier];
  }
  const seen = new Set();
  for (const entry of list) {
    if (typeof entry !== "string") return fail("invalid_modifiers");
    const lower = entry.trim().toLowerCase();
    const canonical = MODIFIER_ALIASES[lower] ?? lower;
    if (!MODIFIER_ORDER.includes(canonical)) {
      return fail("invalid_modifiers");
    }
    seen.add(canonical);
  }
  return {
    ok: true,
    modifiers: MODIFIER_ORDER.filter((name) => seen.has(name)),
  };
}

function normalizeKeyStep(raw) {
  if (!isPlainObject(raw) || typeof raw.key !== "string") {
    return fail("invalid_key");
  }
  const lower = raw.key.trim().toLowerCase();
  const baseKey = KEY_ALIASES[lower] ?? lower;
  if (
    !BASE_KEYS.has(baseKey) &&
    !(baseKey.length === 1 && /[a-z0-9]/.test(baseKey))
  ) {
    return fail("invalid_key");
  }
  const mods = normalizeModifiers(raw);
  if (!mods.ok) return mods;
  const holdRaw = raw.hold_ms ?? raw.holdMs;
  let holdMs;
  if (holdRaw === undefined || holdRaw === null) {
    holdMs = DIRECTIONAL_KEYS.has(baseKey) ? 120 : 30;
  } else if (typeof holdRaw === "number" && Number.isFinite(holdRaw)) {
    holdMs = clampInt(holdRaw, 5, 3000);
  } else {
    return fail("invalid_hold_ms");
  }
  return {
    ok: true,
    step: {
      kind: "key",
      key: [...mods.modifiers, baseKey].join("+"),
      holdMs,
    },
  };
}

function validateSequence(raw, context, maxSequenceSteps) {
  if (!Array.isArray(raw.steps) || raw.steps.length < 1) {
    return fail("invalid_sequence_steps");
  }
  if (raw.steps.length > maxSequenceSteps) {
    return fail("invalid_sequence_steps");
  }
  const maxDurationRaw = context.maxSequenceDurationMs;
  const maxDuration =
    typeof maxDurationRaw === "number" && Number.isFinite(maxDurationRaw)
      ? maxDurationRaw
      : 4000;
  const steps = [];
  let total = 0;
  for (const item of raw.steps) {
    if (!isPlainObject(item)) return fail("sequence_forbidden_step");
    if (item.kind === "key") {
      const keyResult = normalizeKeyStep(item);
      if (!keyResult.ok) return keyResult;
      steps.push(keyResult.step);
      total += keyResult.step.holdMs + 20;
    } else if (item.kind === "type_text") {
      const textResult = normalizeTextValue(item);
      if (!textResult.ok) return textResult;
      const step = { kind: "type_text", text: textResult.text };
      if (textResult.afterKey) step.afterKey = textResult.afterKey;
      steps.push(step);
      total += 20 + (textResult.afterKey ? 100 : 0);
    } else if (item.kind === "wait") {
      if (typeof item.ms !== "number" || !Number.isFinite(item.ms)) {
        return fail("invalid_wait_ms");
      }
      const ms = clampInt(item.ms, 20, 2000);
      steps.push({ kind: "wait", ms });
      total += 20 + ms;
    } else {
      return fail("sequence_forbidden_step");
    }
  }
  if (total > maxDuration) return fail("sequence_too_long");
  return { steps, total };
}

function validateInner(raw, context) {
  const action = raw.action;
  const elements = resolveElements(context);
  switch (action) {
    case "type_text": {
      const text = normalizeTextValue(raw);
      if (!text.ok) return text;
      const proposal = { action, text: text.text };
      if (text.afterKey) proposal.afterKey = text.afterKey;
      const targetRaw = raw.element_id ?? raw.target;
      if (targetRaw !== undefined && targetRaw !== null) {
        if (typeof targetRaw !== "string" || !targetRaw.trim()) {
          return fail("element_id_required");
        }
        const id = targetRaw.trim();
        if (Array.isArray(elements)) {
          const found = findElement(elements, id);
          if (!found) return fail("planner_unknown_element");
          proposal.target = String(found.id);
        } else {
          proposal.target = id;
        }
      }
      return { proposal };
    }
    case "key": {
      const key = normalizeKeyStep(raw);
      if (!key.ok) return key;
      return {
        proposal: {
          action,
          key: key.step.key,
          holdMs: key.step.holdMs,
        },
      };
    }
    case "click_element": {
      const idRaw = raw.element_id ?? raw.target;
      if (typeof idRaw !== "string" || !idRaw.trim()) {
        return fail("element_id_required");
      }
      const found = findElement(elements, idRaw.trim());
      if (!found) return fail("planner_unknown_element");
      return { proposal: { action, target: String(found.id) } };
    }
    case "click_point": {
      const { x, y } = raw;
      if (
        typeof x !== "number" ||
        !Number.isFinite(x) ||
        x < 0 ||
        x > 1000 ||
        typeof y !== "number" ||
        !Number.isFinite(y) ||
        y < 0 ||
        y > 1000
      ) {
        return fail("invalid_point");
      }
      const b = context.captureBounds ?? context.bounds;
      if (
        !isPlainObject(b) ||
        ![b.x, b.y, b.width, b.height].every(
          (v) => typeof v === "number" && Number.isFinite(v),
        ) ||
        b.width <= 4 ||
        b.height <= 4
      ) {
        return fail("invalid_bounds");
      }
      const minX = Math.round(b.x) + 2;
      const maxX = Math.round(b.x + b.width) - 2;
      const minY = Math.round(b.y) + 2;
      const maxY = Math.round(b.y + b.height) - 2;
      const px = Math.min(
        maxX,
        Math.max(minX, Math.round(b.x + (x / 1000) * b.width)),
      );
      const py = Math.min(
        maxY,
        Math.max(minY, Math.round(b.y + (y / 1000) * b.height)),
      );
      return { proposal: { action, x: px, y: py } };
    }
    case "open_app": {
      const nameRaw =
        raw.name !== undefined && raw.name !== null ? raw.name : raw.app;
      if (typeof nameRaw !== "string") return fail("invalid_app_name");
      const name = nameRaw.trim();
      if (name.length < 1 || name.length > 80) return fail("invalid_app_name");
      return { proposal: { action, name } };
    }
    case "launch_binary": {
      const { binary } = raw;
      if (
        typeof binary !== "string" ||
        !binary.trim() ||
        binary.length > 512 ||
        hasControlChars(binary)
      ) {
        return fail("invalid_binary");
      }
      let args = [];
      if (raw.args !== undefined && raw.args !== null) {
        if (
          !Array.isArray(raw.args) ||
          raw.args.length > 32 ||
          raw.args.some(
            (arg) =>
              typeof arg !== "string" ||
              arg.length > 1000 ||
              hasControlChars(arg),
          )
        ) {
          return fail("invalid_args");
        }
        args = [...raw.args];
      }
      const proposal = {
        action,
        binary: binary.trim(),
        args,
        requiresConfirmation: true,
      };
      if (raw.cwd !== undefined && raw.cwd !== null) {
        if (typeof raw.cwd !== "string" || hasControlChars(raw.cwd)) {
          return fail("invalid_cwd");
        }
        proposal.cwd = raw.cwd;
      }
      return { proposal };
    }
    case "run_shell": {
      if (
        typeof raw.command !== "string" ||
        !raw.command.trim() ||
        raw.command.trim().length > 1000 ||
        raw.command.includes("\0")
      ) {
        return fail("invalid_command");
      }
      return {
        proposal: {
          action,
          command: raw.command.trim(),
          requiresConfirmation: true,
        },
      };
    }
    case "scroll": {
      const { dx, dy } = raw;
      if (
        typeof dx !== "number" ||
        !Number.isFinite(dx) ||
        typeof dy !== "number" ||
        !Number.isFinite(dy)
      ) {
        return fail("invalid_scroll");
      }
      const cx = Math.max(-10, Math.min(10, Math.round(dx)));
      const cy = Math.max(-10, Math.min(10, Math.round(dy)));
      if (cx === 0 && cy === 0) return fail("scroll_zero");
      return { proposal: { action, dx: cx, dy: cy } };
    }
    case "focus_window": {
      const titleRaw = raw.title ?? raw.name;
      if (typeof titleRaw !== "string") return fail("invalid_title");
      const title = titleRaw.trim();
      if (title.length < 1 || title.length > 120) return fail("invalid_title");
      const proposal = { action, title };
      if (typeof raw.app === "string" && raw.app.trim()) {
        proposal.app = raw.app.trim().slice(0, 120);
      }
      return { proposal };
    }
    case "wait": {
      if (typeof raw.ms !== "number" || !Number.isFinite(raw.ms)) {
        return fail("invalid_wait_ms");
      }
      return {
        proposal: { action, delayMs: clampInt(raw.ms, 100, 3000) },
      };
    }
    case "sequence": {
      const stepsRaw = context.maxSequenceSteps;
      const maxSteps =
        typeof stepsRaw === "number" &&
        Number.isFinite(stepsRaw) &&
        stepsRaw >= 1
          ? Math.floor(stepsRaw)
          : 12;
      const seq = validateSequence(raw, context, maxSteps);
      if (seq.ok === false) return seq;
      return {
        proposal: {
          action,
          steps: seq.steps,
          estimatedDurationMs: seq.total,
        },
      };
    }
    case "ask": {
      if (typeof raw.question !== "string") return fail("invalid_question");
      const question = raw.question.trim();
      if (question.length < 3 || question.length > 400) {
        return fail("invalid_question");
      }
      return { proposal: { action, question } };
    }
    case "done": {
      if (typeof raw.evidence !== "string" || !raw.evidence.trim()) {
        return fail("evidence_required");
      }
      const answer = typeof raw.answer === "string" ? raw.answer.trim() : "";
      const evidence = raw.evidence.trim();
      if (answer.length < 1 || answer.length > 400)
        return fail("invalid_answer");
      if (evidence.length < 3 || evidence.length > 300) {
        return fail("invalid_evidence");
      }
      return { proposal: { action, answer, evidence } };
    }
    default:
      return fail("unknown_action");
  }
}

export function validatePlannerAction(raw, context = {}) {
  try {
    if (!isPlainObject(raw)) return fail("not_object");
    const ctx = isPlainObject(context) ? context : {};
    const result = validateInner(raw, ctx);
    if (result.ok === false) return result;
    return withReason(result.proposal, raw);
  } catch {
    // Bad model payloads must never throw into the planner loop.
    return fail("invalid_action");
  }
}
