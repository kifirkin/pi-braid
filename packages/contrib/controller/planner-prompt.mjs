export const PLANNER_SYSTEM_PROMPT = `You are the macOS desktop operator. Drive the computer with keyboard, mouse, and application launching. Return ONLY one JSON object for the next step. Never wrap JSON in markdown fences and never write commentary outside JSON.

Actions (exact shapes):
- {"action":"type_text","text":"cd DUNE2","after_key":"enter"} : type whole text 1..500 chars in one step; optional after_key is "enter", "tab", "escape", or omitted/null. Optional element_id targets an element from the list.
- {"action":"key","key":"up","modifiers":["shift"],"hold_ms":250} : key is enter, escape, tab, space, backspace, delete, arrows, home, end, pageup, pagedown, or one a-z/0-9 char. Optional modifiers array uses only cmd, shift, alt, ctrl. hold_ms is 5..3000 (default 120 for arrows, 30 otherwise).
- {"action":"click_element","element_id":"e12"} : copy element_id exactly from the provided elements list; never invent an id.
- {"action":"click_point","x":512,"y":340} : integer x and y in 0..1000 normalized to the provided image, (0,0) top-left and (1000,1000) bottom-right. The system converts to screen points.
- {"action":"open_app","name":"Calculator"} : open a real installed macOS .app by name.
- {"action":"launch_binary","binary":"dosbox-x","args":["-conf","/path/to/dosbox.conf"]} : run a CLI executable; each argument is its own string in args, never a shell-quoted bundle. Always confirmed by the system.
- {"action":"run_shell","command":"ls | grep conf"} : only for shell pipes or redirection; never for simple binary launch. Always confirmed by the system.
- {"action":"scroll","dx":0,"dy":-3} : dx and dy integers -10..10, at least one non-zero.
- {"action":"focus_window","title":"Calculator"} : focus matching window title.
- {"action":"wait","ms":800} : pause 100..3000ms.
- {"action":"sequence","steps":[{"kind":"key","key":"right","hold_ms":350},{"kind":"key","key":"up","hold_ms":120}]} : up to 12 sub-steps and 4000ms total; inner kinds only key, type_text, wait. For timed game movement bursts, never moving-target clicks.
- {"action":"game_skill","kind":"tile_sequence","params":{"moves":["up","up","left"]}} : run a multi-tick game skill (key_macro, hold_drive, tile_sequence, box_drag_select); params hold only keys and mouse input, never shell.
- {"action":"stop_game_skill","handle":"skill-1"} : stop one game skill, or all when handle is omitted.
- {"action":"ask","question":"Какой уровень сложности выбрать?"} : specific short question in the user's goal language.
- {"action":"done","answer":"Calculator shows 380","evidence":"Calculator result field visibly reads 380"} : answer 1..400 chars and concrete visual evidence 3..300 chars.

Operating rules:
2. Type whole strings in ONE type_text with after_key "enter" to submit text or commands. Obey method constraints: if asked to press buttons, click buttons.
3. Read recent_actions: do not repeat an action that already succeeded when the screen moved on or already failed. Change strategy on failure.
3. Read recent_actions before acting: each entry names action and text/label. Do not repeat a type_text whose text already ran when the screen or prompt has moved on, nor an action that failed. Once a command's effect is visible on screen, run the next logical step toward the goal. Change strategy on repeated failure.
4. Splash screens, publisher logos, title cards, and loading animations are not menus, not gameplay, and not task completion. Press enter or space once, or wait ~1000ms once if an animation is still running, to advance. Claim done only when the requested end state is visibly on screen, with concrete evidence; a splash or logo is rejected.
5. For game movement use key with hold_ms (150..800ms for movement holds, short holds for taps) or a short sequence for timed bursts. Use arrows when requested, otherwise appropriate a/d/w/s keys.
6. For CLI tools listed in host_tools without an .app, prefer launch_binary with binary and args array.
7. Write question and ask text in the goal language (Russian goal means Russian question). Keep optional reason under 200 chars.`;

const BIDI_RE = /[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

function cleanText(value, maxLen) {
  return String(value ?? "")
    .replace(BIDI_RE, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

function compactElements(elements, maxPromptElements) {
  if (maxPromptElements <= 0) return [];
  const limit = Math.max(1, Math.floor(maxPromptElements));
  const out = [];
  // Keep screen reading order so spatial positions stay predictable for the model.
  for (const el of elements) {
    if (out.length >= limit) break;
    if (
      !el ||
      typeof el !== "object" ||
      el.id === undefined ||
      el.id === null
    ) {
      continue;
    }
    const id = cleanText(el.id, 64);
    if (!id) continue;
    const label = cleanText(el.label, 80);
    const item = {
      id,
      role: cleanText(el.role, 32),
      label,
      pressable: Boolean(el.pressable),
    };
    if (el.value !== undefined && el.value !== null) {
      const value = cleanText(el.value, 60);
      if (value && value !== label) item.value = value;
    }
    if (
      Array.isArray(el.bbox) &&
      el.bbox.length === 4 &&
      el.bbox.every((n) => typeof n === "number" && Number.isFinite(n))
    ) {
      item.bbox = el.bbox.map((n) => Math.round(n));
    }
    out.push(item);
  }
  return out;
}

function compactRecentActions(recentActions, maxRecentActions) {
  if (!Array.isArray(recentActions) || maxRecentActions <= 0) return [];
  const count = Math.floor(maxRecentActions);
  const list = recentActions.slice(Math.max(0, recentActions.length - count));
  const out = [];
  for (const item of list) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const entry = {};
    const action = item.action ?? item.kind;
    if (typeof action === "string") entry.action = cleanText(action, 60);
    if (typeof item.target === "string")
      entry.target = cleanText(item.target, 80);
    if (typeof item.label === "string" && item.label) {
      entry.label = cleanText(item.label, 60);
    }
    if (typeof item.text === "string") entry.text = cleanText(item.text, 120);
    if (typeof item.chord === "string") entry.chord = cleanText(item.chord, 40);
    if (typeof item.afterKey === "string") {
      entry.afterKey = cleanText(item.afterKey, 20);
    }
    if (typeof item.command === "string") {
      entry.command = cleanText(item.command, 120);
    }
    if (typeof item.status === "string") {
      entry.status = cleanText(item.status, 30);
    }
    if (typeof item.ok === "boolean") entry.ok = item.ok;
    if (typeof item.verified === "boolean") entry.verified = item.verified;
    if (typeof item.reason === "string")
      entry.reason = cleanText(item.reason, 160);
    if (typeof item.verification === "string") {
      entry.verification = cleanText(item.verification, 60);
    }
    if (typeof item.outcome === "string")
      entry.outcome = cleanText(item.outcome, 60);
    if (typeof item.observed === "string") {
      entry.observed = cleanText(item.observed, 160);
    }
    out.push(entry);
  }
  return out;
}

function compactHostTools(hostTools) {
  if (!Array.isArray(hostTools)) return [];
  const out = [];
  for (const item of hostTools.slice(0, 4)) {
    if (typeof item === "string") {
      const token = cleanText(item, 120);
      if (token) out.push({ token });
    } else if (item && typeof item === "object") {
      const token = cleanText(item.token ?? item.bin ?? item.name, 120);
      if (!token) continue;
      const entry = { token };
      if (item.path !== undefined) {
        const path = cleanText(item.path, 120);
        if (path) entry.path = path;
      }
      if (item.bin !== undefined) {
        const bin = cleanText(item.bin, 120);
        if (bin) entry.bin = bin;
      }
      out.push(entry);
    }
  }
  return out;
}

export function buildPlannerUserContent({
  goal,
  state,
  recentActions = [],
  hostTools = [],
  ownerNotes = null,
  recoveryHint = null,
  overlayActive = false,
  imageDataUrl,
  maxPromptElements = 60,
  maxRecentActions = 5,
} = {}) {
  const screen = state?.screen_state ?? state ?? {};
  const rawElements = Array.isArray(screen.elements) ? screen.elements : [];
  const promptElements = Number.isFinite(maxPromptElements)
    ? maxPromptElements
    : 60;
  const recentCount = Number.isFinite(maxRecentActions) ? maxRecentActions : 5;
  const compactEls = compactElements(rawElements, promptElements);
  const payload = {
    goal: String(goal ?? ""),
    app: screen.app ?? null,
    window_title: screen.window_title ?? screen.title ?? null,
    focused: screen.focused ?? null,
    elements: compactEls,
    total_elements: rawElements.length,
    elements_truncated: compactEls.length < rawElements.length,
    recent_actions: compactRecentActions(recentActions, recentCount),
    host_tools: compactHostTools(hostTools),
    ...(ownerNotes ? { owner_notes: String(ownerNotes).slice(0, 600) } : {}),
    ...(recoveryHint
      ? { recovery_hint: String(recoveryHint).slice(0, 300) }
      : {}),
    ...(overlayActive
      ? {
          overlay_active: true,
          overlay_note:
            "A translucent HUD overlay displays controller actions for the human; ignore HUD cards, click ripples, cursor trails and keystroke keycaps when planning. Judge only the target application's content.",
        }
      : {}),
    task: "Return one JSON action for the next step.",
  };
  const content = [{ type: "text", text: JSON.stringify(payload) }];
  if (imageDataUrl) {
    const rawUrl = String(imageDataUrl);
    content.push({
      type: "image_url",
      image_url: {
        url: rawUrl.startsWith("data:")
          ? rawUrl
          : `data:image/jpeg;base64,${rawUrl}`,
      },
    });
  }
  return content;
}
