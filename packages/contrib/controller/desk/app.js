// Standalone Controller Desk front-end: one snapshot fetch on boot and on
// resync, a single EventSource for live envelopes, and a guarded snapshot poll
// while a run is active so step count and last action stay current. All event
// and message text is rendered with textContent so a payload can never inject
// markup, and no element is styled from script (the CSP blocks inline styles).
import {
  createInitialState,
  reduce,
  formatModeHint,
  formatComposerPlaceholder,
  humanizeReason,
  humanizeStatus,
  formatLastResult,
  formatRunStatus,
  formatRunControlLabel,
  describeEventSummary,
  eventTone,
  shortRunId,
  formatConfirmSummary,
  formatMessageTag,
  formatVoiceStatusLabel,
  formatVoiceStatusDetail,
  formatVoiceStatusTone,
  formatVoiceAge,
} from "./reducer.mjs";

const MODES = ["auto", "chat", "new", "steer"];
const SNAPSHOT_POLL_MS = 2500;
const EVENT_REFRESH_MS = 500;
const CHAT_TIMEOUT_MS = 90000;
const CHAT_MAX_CHARS = 4000;

const el = (id) => document.getElementById(id);

let state = createInitialState();
let eventSource = null;
let snapshotInFlight = false;
let snapshotQueued = false;
let countdownTimer = null;
let pollTimer = null;
let eventRefreshTimer = null;
let chatSending = false;
let pendingChatCounter = 0;
let composerMode = "auto";
let confirmInFlight = false;
let runControlInFlight = false;
let voiceInFlight = false;
let voiceActionError = "";
let stopRequestedRunId = null;
let scrollToLatest = false;

function byId(id) {
  return document.getElementById(id);
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function setText(node, text) {
  if (node) node.textContent = text;
}

function formatClock(at) {
  if (typeof at !== "number" || !Number.isFinite(at)) return "--:--:--";
  const date = new Date(at);
  const pad = (value) => String(value).padStart(2, "0");
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function isStopping(run) {
  if (!run || stopRequestedRunId === null) return false;
  return (run.runId ?? "__active__") === stopRequestedRunId;
}

function voiceToneClass(tone) {
  if (tone === "ok") return "chip-ok";
  if (tone === "warn") return "chip-warn";
  if (tone === "error") return "chip-error";
  if (tone === "active") return "chip-active";
  return "chip-neutral";
}

function voicePillLabel(label) {
  if (label === "Offline") return "Voice off";
  if (label === "Idle") return "Voice on";
  if (label === "Error") return "Voice error";
  return label;
}

function ensurePolling() {
  if (state.activeRun && !pollTimer) {
    pollTimer = setInterval(() => {
      if (state.activeRun && document.visibilityState !== "hidden") {
        void fetchSnapshot();
      }
    }, SNAPSHOT_POLL_MS);
  } else if (!state.activeRun && pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

function scheduleEventRefresh() {
  if (eventRefreshTimer) clearTimeout(eventRefreshTimer);
  eventRefreshTimer = setTimeout(() => {
    eventRefreshTimer = null;
    void fetchSnapshot();
  }, EVENT_REFRESH_MS);
}

function renderLogin() {
  const panel = byId("login-panel");
  if (panel) panel.hidden = !state.authRequired;
  const workspace = byId("workspace");
  if (workspace) workspace.hidden = state.authRequired === true;
}

function renderHeader() {
  const connection = byId("connection-pill");
  if (connection) {
    let label = "Signing in...";
    let cls = "chip-neutral";
    if (state.authRequired) {
      label = "Signing in...";
    } else if (state.connection === "connected") {
      label = "Connected";
      cls = "chip-ok";
    } else if (state.connection === "reconnecting") {
      label = "Reconnecting";
      cls = "chip-warn";
    } else if (state.connection === "offline") {
      label = "Offline";
      cls = "chip-error";
    }
    connection.textContent = label;
    connection.className = `chip ${cls}`;
  }
  const runPill = byId("run-status-pill");
  if (runPill) {
    if (!state.activeRun) {
      runPill.textContent = "Idle";
      runPill.className = "chip chip-lead chip-neutral";
    } else {
      const label = formatRunStatus(state.activeRun, {
        stopping: isStopping(state.activeRun),
      });
      let cls = "chip-active";
      if (
        label === "Paused" ||
        label === "Needs approval" ||
        label === "Stopping..." ||
        label === "Stopped"
      ) {
        cls = "chip-warn";
      } else if (label === "Failed") {
        cls = "chip-error";
      } else if (label === "Running") {
        cls = "chip-ok";
      }
      runPill.textContent = label;
      runPill.className = `chip chip-lead ${cls}`;
    }
  }
  const queuePill = byId("queue-pill");
  if (queuePill) {
    queuePill.textContent = `Queue: ${state.queue.length}`;
    queuePill.className = "chip chip-neutral";
  }
  const voicePill = byId("voice-pill");
  if (voicePill) {
    const voice = isObject(state.voice) ? state.voice : null;
    const voiceError = Boolean(voiceActionError);
    const statusLabel = formatVoiceStatusLabel(voice, { error: voiceError });
    const detail = formatVoiceStatusDetail(voice, { error: voiceError });
    voicePill.textContent = voicePillLabel(statusLabel);
    voicePill.className = `chip ${voiceToneClass(
      formatVoiceStatusTone(voice, { error: voiceError }),
    )}`;
    voicePill.setAttribute("title", detail);
  }
}

function renderChat() {
  const list = byId("chat-messages");
  if (!list) return;
  const nearBottom =
    list.scrollHeight - list.scrollTop - list.clientHeight < 64;
  const shouldScroll = scrollToLatest || nearBottom;
  list.replaceChildren();
  const empty = byId("chat-empty");
  if (empty) empty.hidden = state.chat.length > 0;
  const count = byId("chat-count");
  if (count) {
    const total = state.chat.length;
    count.textContent = `${total} ${total === 1 ? "message" : "messages"}`;
  }
  for (const message of state.chat) {
    const li = document.createElement("li");
    li.className = `chat-row chat-role-${message.role}${
      message.pending ? " chat-pending" : ""
    }`;
    if (message.id) li.dataset.messageId = message.id;
    const bubble = document.createElement("div");
    bubble.className = "chat-bubble";
    bubble.textContent = message.text;
    const meta = document.createElement("div");
    meta.className = "chat-meta";
    const who =
      message.role === "user"
        ? "You"
        : message.role === "assistant"
          ? "Controller"
          : "System";
    const label = document.createElement("span");
    label.textContent = message.pending
      ? `${who} · Sending...`
      : `${who} · ${formatClock(message.at)}`;
    meta.appendChild(label);
    const tag = message.pending ? "" : formatMessageTag(message);
    if (tag) {
      const tagEl = document.createElement("span");
      tagEl.className = "chat-tag";
      tagEl.textContent = tag;
      meta.appendChild(tagEl);
    }
    li.appendChild(bubble);
    li.appendChild(meta);
    list.appendChild(li);
  }
  if (chatSending) {
    const li = document.createElement("li");
    li.className = "chat-row chat-role-assistant chat-thinking";
    li.setAttribute("role", "status");
    const thinking = document.createElement("div");
    thinking.className = "chat-thinking-text";
    thinking.textContent = "Controller is thinking...";
    li.appendChild(thinking);
    list.appendChild(li);
  }
  if (shouldScroll && list.lastChild) {
    list.scrollTop = list.scrollHeight;
  }
  scrollToLatest = false;
}

function renderLive() {
  const run = state.activeRun;
  setText(
    byId("live-run-state"),
    run ? formatRunStatus(run, { stopping: isStopping(run) }) : "Idle",
  );
  setText(
    byId("live-goal"),
    run && run.goal ? String(run.goal) : "No active task",
  );
  const steps = run && Number.isInteger(run.steps) ? run.steps : 0;
  setText(byId("live-steps"), `${steps} ${steps === 1 ? "step" : "steps"}`);
  setText(
    byId("live-action"),
    run && run.lastAction ? String(run.lastAction) : "-",
  );
  const lastLine =
    !run && state.lastRun ? formatLastResult(state.lastRun) : "-";
  setText(byId("live-result"), lastLine || "-");

  const list = byId("queue-list");
  if (list) {
    list.replaceChildren();
    if (state.queue.length === 0) {
      const li = document.createElement("li");
      li.className = "queue-empty";
      li.textContent = "Queue is empty";
      list.appendChild(li);
    } else {
      for (const item of state.queue) {
        const li = document.createElement("li");
        li.className = "queue-item";
        const position = document.createElement("span");
        position.className = "queue-position";
        position.textContent = String(item.position);
        const body = document.createElement("span");
        body.className = "queue-body";
        const goal = document.createElement("span");
        goal.className = "queue-goal";
        goal.textContent = item.goal || "Untitled task";
        const source = document.createElement("span");
        source.className = "queue-source";
        source.textContent = item.source || "unknown";
        body.appendChild(goal);
        body.appendChild(source);
        li.appendChild(position);
        li.appendChild(body);
        list.appendChild(li);
      }
    }
  }
}

function renderLastRun() {
  const section = byId("last-run-section");
  if (!section) return;
  const lastRun = state.activeRun ? null : state.lastRun;
  const show = isObject(lastRun);
  section.hidden = !show;
  if (!show) return;
  setText(byId("last-run-status"), humanizeStatus(lastRun.status));
  const reason =
    typeof lastRun.reason === "string" && lastRun.reason.trim()
      ? humanizeReason(lastRun.reason)
      : "-";
  setText(byId("last-run-reason"), reason);
  const steps = Number.isInteger(lastRun.steps) ? lastRun.steps : 0;
  setText(byId("last-run-steps"), `${steps} ${steps === 1 ? "step" : "steps"}`);
  const question =
    typeof lastRun.question === "string" && lastRun.question.trim()
      ? lastRun.question.trim()
      : "";
  const questionLabel = byId("last-run-question-label");
  const questionValue = byId("last-run-question");
  if (questionLabel) questionLabel.hidden = !question;
  if (questionValue) {
    questionValue.hidden = !question;
    setText(questionValue, question || "-");
  }
}

function voiceEntryLine(entry) {
  if (!isObject(entry) || typeof entry.text !== "string") return "-";
  const text = entry.text.trim();
  if (!text) return "-";
  const age = formatVoiceAge(entry.at);
  return age ? `${text} (${age})` : text;
}

function voiceIsRunning(voice) {
  return Boolean(
    isObject(voice) &&
    (voice.running === true || voice.managedByDaemon === true),
  );
}

function renderVoice() {
  const voice = isObject(state.voice) ? state.voice : null;
  const voiceError = Boolean(voiceActionError);
  const label = formatVoiceStatusLabel(voice, { error: voiceError });
  const detail = formatVoiceStatusDetail(voice, { error: voiceError });
  const tone = formatVoiceStatusTone(voice, { error: voiceError });
  const chip = byId("voice-card-status");
  if (chip) {
    chip.textContent = label;
    chip.className = `chip ${voiceToneClass(tone)}`;
  }
  setText(byId("voice-detail"), detail);
  setText(byId("voice-heard"), voiceEntryLine(voice?.lastAsk));
  setText(byId("voice-said"), voiceEntryLine(voice?.lastReply));
  const session =
    voice && isObject(voice.activeSession) ? voice.activeSession : null;
  const goalText =
    session && typeof session.goal === "string" ? session.goal.trim() : "";
  const goalLabel = byId("voice-goal-label");
  const goalValue = byId("voice-goal");
  if (goalLabel && goalValue) {
    goalLabel.hidden = !goalText;
    goalValue.hidden = !goalText;
    setText(goalValue, goalText || "-");
  }
  const stepsLabel = byId("voice-steps-label");
  const stepsValue = byId("voice-steps");
  if (stepsLabel && stepsValue) {
    const steps =
      session && Number.isInteger(session.steps) ? session.steps : null;
    stepsLabel.hidden = steps === null;
    stepsValue.hidden = steps === null;
    setText(
      stepsValue,
      steps === null ? "-" : `${steps} ${steps === 1 ? "step" : "steps"}`,
    );
  }
  const button = byId("voice-toggle");
  if (button) {
    button.textContent = voiceIsRunning(voice) ? "Stop voice" : "Start voice";
    button.disabled = voiceInFlight;
  }
  setText(byId("voice-error"), voiceActionError);
}

function renderRunCard() {
  const card = byId("run-card");
  if (!card) return;
  const run = state.activeRun;
  if (!run) {
    card.hidden = true;
    return;
  }
  card.hidden = false;
  const statusLabel = formatRunStatus(run, { stopping: isStopping(run) });
  const chip = byId("run-card-status");
  if (chip) {
    let cls = "chip-active";
    if (
      statusLabel === "Paused" ||
      statusLabel === "Needs approval" ||
      statusLabel === "Stopping..." ||
      statusLabel === "Stopped"
    ) {
      cls = "chip-warn";
    } else if (statusLabel === "Failed") {
      cls = "chip-error";
    } else if (statusLabel === "Running") {
      cls = "chip-ok";
    }
    chip.textContent = statusLabel;
    chip.className = `chip ${cls}`;
  }
  setText(byId("run-card-goal"), run.goal ? String(run.goal) : "Untitled task");
  const steps = Number.isInteger(run.steps) ? run.steps : 0;
  const action = run.lastAction ? String(run.lastAction) : "-";
  setText(
    byId("run-card-meta"),
    `${steps} ${steps === 1 ? "step" : "steps"} · Last: ${action}`,
  );
  const pause = byId("run-pause");
  const stop = byId("run-stop");
  const terminal = [
    "stopped_by_owner",
    "stopped",
    "error",
    "failed",
    "done",
    "completed",
  ].includes(run.status);
  const disableControls = runControlInFlight || isStopping(run) || terminal;
  if (pause) {
    pause.textContent = formatRunControlLabel(run);
    pause.disabled = disableControls;
  }
  if (stop) {
    stop.textContent = "Stop";
    stop.disabled = disableControls;
  }
}

function renderConfirm() {
  const card = byId("confirm-card");
  if (!card) return;
  const pending = state.pendingConfirm;
  if (!pending) {
    card.hidden = true;
    confirmInFlight = false;
    return;
  }
  card.hidden = false;
  setText(byId("confirm-summary"), formatConfirmSummary(pending));
  const details = byId("confirm-details");
  if (details) {
    details.replaceChildren();
    const proposed =
      pending.proposed && typeof pending.proposed === "object"
        ? pending.proposed
        : {};
    const question = pending.question ?? proposed.question;
    const risk = pending.risk ?? proposed.risk;
    const rows = [["Goal", pending.goal || "-"]];
    if (question) rows.push(["Question", String(question)]);
    rows.push(["Risk", risk ? String(risk) : "Confirmation required"]);
    for (const [name, value] of rows) {
      const dt = document.createElement("dt");
      dt.textContent = name;
      const dd = document.createElement("dd");
      dd.textContent = value;
      details.appendChild(dt);
      details.appendChild(dd);
    }
  }
  let expiry = "No expiry";
  if (
    typeof pending.expiresAt === "number" &&
    Number.isFinite(pending.expiresAt)
  ) {
    const remainingMs = pending.expiresAt - Date.now();
    expiry =
      remainingMs <= 0
        ? "Expired"
        : `Expires in ${Math.ceil(remainingMs / 1000)}s`;
  }
  setText(byId("confirm-expiry"), expiry);
  const allow = byId("confirm-allow");
  const deny = byId("confirm-deny");
  if (allow) allow.disabled = confirmInFlight;
  if (deny) deny.disabled = confirmInFlight;
}

function renderEvents() {
  const list = byId("event-list");
  if (!list) return;
  const previousScrollTop = list.scrollTop;
  const nearBottom =
    list.scrollHeight - list.scrollTop - list.clientHeight < 48;
  list.replaceChildren();
  const visible = state.events.filter(
    (envelope) => envelope && envelope.type !== "chat.message",
  );
  if (visible.length === 0) {
    const li = document.createElement("li");
    li.className = "event-empty";
    li.textContent = "No activity yet";
    list.appendChild(li);
    return;
  }
  for (const envelope of visible) {
    const li = document.createElement("li");
    li.className = "event-item";
    const dot = document.createElement("span");
    dot.className = `event-dot event-dot-${eventTone(envelope)}`;
    dot.setAttribute("aria-hidden", "true");
    const body = document.createElement("div");
    body.className = "event-body";
    const summary = document.createElement("p");
    summary.className = "event-summary";
    summary.textContent = describeEventSummary(envelope);
    body.appendChild(summary);
    const parts = [];
    if (typeof envelope.at === "number" && Number.isFinite(envelope.at)) {
      parts.push(formatClock(envelope.at));
    }
    const payload =
      envelope.payload && typeof envelope.payload === "object"
        ? envelope.payload
        : {};
    const runId = shortRunId(envelope.runId ?? payload.runId);
    if (runId) parts.push(runId);
    if (parts.length > 0) {
      const meta = document.createElement("p");
      meta.className = "event-meta";
      meta.textContent = parts.join(" · ");
      body.appendChild(meta);
    }
    li.appendChild(dot);
    li.appendChild(body);
    list.appendChild(li);
  }
  if (nearBottom) list.scrollTop = list.scrollHeight;
  else list.scrollTop = previousScrollTop;
}

function render() {
  renderLogin();
  renderHeader();
  renderChat();
  renderLive();
  renderLastRun();
  renderVoice();
  renderRunCard();
  renderConfirm();
  renderEvents();
  ensurePolling();
}

function dispatch(action) {
  state = reduce(state, action);
  if (!state.activeRun) {
    stopRequestedRunId = null;
  } else if (
    stopRequestedRunId !== null &&
    (state.activeRun.runId ?? "__active__") !== stopRequestedRunId
  ) {
    stopRequestedRunId = null;
  }
  if (state.authRequired && eventSource) {
    eventSource.close();
    eventSource = null;
  }
  render();
  if (state.needsSnapshot) void fetchSnapshot();
}

async function fetchSnapshot() {
  if (snapshotInFlight) {
    snapshotQueued = true;
    return;
  }
  snapshotInFlight = true;
  try {
    const response = await fetch("/v1/snapshot", {
      credentials: "same-origin",
      cache: "no-store",
    });
    if (response.status === 401) {
      dispatch({ type: "auth.required" });
      return;
    }
    if (!response.ok) {
      dispatch({
        type: "error",
        message: `Snapshot failed (${response.status}).`,
      });
      return;
    }
    const snapshot = await response.json();
    dispatch({ type: "snapshot", snapshot });
    connectEvents();
  } catch {
    dispatch({ type: "sse.error" });
    dispatch({ type: "error", message: "Controller unreachable." });
  } finally {
    snapshotInFlight = false;
    if (snapshotQueued) {
      snapshotQueued = false;
      if (!state.authRequired) void fetchSnapshot();
    }
  }
}

function connectEvents() {
  if (eventSource) return;
  eventSource = new EventSource("/v1/events");
  eventSource.onopen = () => {
    dispatch({ type: "sse.open" });
  };
  eventSource.onmessage = (message) => {
    let envelope;
    try {
      envelope = JSON.parse(message.data);
    } catch {
      return;
    }
    const type =
      envelope && typeof envelope.type === "string" ? envelope.type : "";
    if (
      type === "run.stopped" ||
      type === "run.settled" ||
      type === "run.interrupted"
    ) {
      stopRequestedRunId = null;
    }
    if (type === "voice.state") voiceActionError = "";
    dispatch({ type: "event", envelope });
    if (
      type === "run.started" ||
      type === "run.resumed" ||
      type === "run.paused" ||
      type === "run.stopped" ||
      type === "run.settled" ||
      type === "run.interrupted" ||
      type === "voice.state"
    ) {
      scheduleEventRefresh();
    }
  };
  eventSource.onerror = () => {
    dispatch({ type: "sse.error" });
  };
}

function refusalText(payload, fallback) {
  const reason =
    payload && typeof payload.reason === "string" ? payload.reason.trim() : "";
  if (!reason) return fallback;
  if (/^[a-z][a-z0-9_]*$/.test(reason)) {
    const readable = humanizeReason(reason);
    return readable && readable.trim() ? readable : fallback;
  }
  return reason;
}

async function postJson(path, body, options = {}) {
  const request = {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  };
  if (
    options.timeoutMs &&
    typeof AbortSignal !== "undefined" &&
    typeof AbortSignal.timeout === "function"
  ) {
    request.signal = AbortSignal.timeout(options.timeoutMs);
  }
  return fetch(path, request);
}

function autosizeComposer() {
  const input = byId("chat-input");
  if (!input) return;
  const value = input.value || "";
  const explicitLines = value.split("\n").length;
  const wrappedLines = Math.ceil(value.length / 44);
  const rows = Math.max(1, Math.min(5, Math.max(explicitLines, wrappedLines)));
  if (input.rows !== rows) input.rows = rows;
}

function restoreDraft(text) {
  const input = byId("chat-input");
  if (!input) return;
  input.value = text;
  autosizeComposer();
  if (!state.authRequired) input.focus({ preventScroll: true });
}

function applyComposerMode(nextMode) {
  const mode = MODES.includes(nextMode) ? nextMode : "auto";
  composerMode = mode;
  for (const button of document.querySelectorAll(".mode-button")) {
    const active = button.dataset.mode === mode;
    button.setAttribute("aria-pressed", active ? "true" : "false");
  }
  const hidden = byId("chat-mode");
  if (hidden) hidden.value = mode;
  setText(byId("mode-hint"), formatModeHint(mode));
  const input = byId("chat-input");
  if (input) input.placeholder = formatComposerPlaceholder(mode);
}

function fillFromStarter(button) {
  const input = byId("chat-input");
  if (!input) return;
  const mode = button.dataset.fillMode || "auto";
  const text = button.dataset.fillText || button.textContent.trim();
  applyComposerMode(mode);
  input.value = text;
  autosizeComposer();
  setText(byId("chat-error"), "");
  input.focus({ preventScroll: true });
  input.setSelectionRange(text.length, text.length);
}

async function handleChatSubmit(event) {
  event.preventDefault();
  if (chatSending) return;
  setText(byId("chat-error"), "");
  const input = byId("chat-input");
  const text = input ? input.value.trim() : "";
  if (!text) {
    setText(byId("chat-error"), "Type a message first.");
    if (input) input.focus();
    return;
  }
  if (text.length > CHAT_MAX_CHARS) {
    setText(
      byId("chat-error"),
      `Message is too long (max ${CHAT_MAX_CHARS} characters).`,
    );
    return;
  }
  chatSending = true;
  const sendButton = byId("chat-send");
  if (sendButton) sendButton.disabled = true;
  pendingChatCounter += 1;
  scrollToLatest = true;
  dispatch({
    type: "chat.pending",
    message: {
      id: `pending-${pendingChatCounter}`,
      role: "user",
      kind: "pending",
      text,
      at: Date.now(),
      mode: composerMode,
    },
  });
  if (input) {
    input.value = "";
    input.rows = 1;
    input.focus({ preventScroll: true });
  }
  let response;
  try {
    response = await postJson(
      "/v1/chat",
      { text, mode: composerMode },
      { timeoutMs: CHAT_TIMEOUT_MS },
    );
  } catch (error) {
    const timedOut = Boolean(
      error && (error.name === "TimeoutError" || error.name === "AbortError"),
    );
    chatSending = false;
    if (sendButton) sendButton.disabled = false;
    dispatch({ type: "chat.clear-pending" });
    restoreDraft(text);
    setText(
      byId("chat-error"),
      timedOut
        ? "The model took too long to answer. Your message is back in the box - try again."
        : "Controller unreachable. Your message is back in the box - try again.",
    );
    return;
  }
  let payload = {};
  try {
    payload = await response.json();
  } catch {
    payload = {};
  }
  chatSending = false;
  if (sendButton) sendButton.disabled = false;
  if (response.status === 401) {
    dispatch({ type: "chat.clear-pending" });
    restoreDraft(text);
    dispatch({ type: "auth.required" });
    return;
  }
  if (!response.ok) {
    dispatch({ type: "chat.clear-pending" });
    restoreDraft(text);
    setText(
      byId("chat-error"),
      refusalText(payload, `Message refused (${response.status}).`),
    );
    return;
  }
  setText(byId("chat-error"), "");
  if (Array.isArray(payload.messages)) {
    dispatch({ type: "chat.snapshot", messages: payload.messages });
  } else {
    dispatch({ type: "chat.clear-pending" });
  }
}

async function handleRunControl(mode) {
  const run = state.activeRun;
  if (!run || runControlInFlight) return;
  setText(byId("run-error"), "");
  runControlInFlight = true;
  if (mode === "stop") stopRequestedRunId = run.runId ?? "__active__";
  render();
  let response;
  try {
    response = await postJson("/v1/goals", {
      text: "",
      mode,
      source: "desk",
    });
  } catch {
    runControlInFlight = false;
    if (mode === "stop") stopRequestedRunId = null;
    setText(byId("run-error"), "Controller unreachable. Try again.");
    render();
    return;
  }
  if (response.status === 401) {
    runControlInFlight = false;
    if (mode === "stop") stopRequestedRunId = null;
    dispatch({ type: "auth.required" });
    return;
  }
  let payload = {};
  try {
    payload = await response.json();
  } catch {
    payload = {};
  }
  if (!response.ok) {
    runControlInFlight = false;
    if (mode === "stop") stopRequestedRunId = null;
    setText(
      byId("run-error"),
      refusalText(payload, `Could not ${mode} the run (${response.status}).`),
    );
    render();
    void fetchSnapshot();
    return;
  }
  await fetchSnapshot();
  runControlInFlight = false;
  render();
}

async function handleVoiceToggle() {
  if (voiceInFlight) return;
  const running = voiceIsRunning(state.voice);
  const path = running ? "/v1/voice/stop" : "/v1/voice/start";
  voiceActionError = "";
  voiceInFlight = true;
  renderVoice();
  let response;
  try {
    response = await postJson(path, {});
  } catch {
    voiceInFlight = false;
    voiceActionError = "Controller unreachable. Try again.";
    renderVoice();
    return;
  }
  if (response.status === 401) {
    voiceInFlight = false;
    dispatch({ type: "auth.required" });
    return;
  }
  let payload = {};
  try {
    payload = await response.json();
  } catch {
    payload = {};
  }
  if (!response.ok) {
    voiceInFlight = false;
    const base = refusalText(
      payload,
      running
        ? `Could not stop voice (${response.status}).`
        : `Could not start voice (${response.status}).`,
    );
    const detail =
      typeof payload.error === "string" && payload.error.trim()
        ? payload.error.trim()
        : "";
    voiceActionError = detail ? `${base}: ${detail}` : base;
    renderVoice();
    void fetchSnapshot();
    return;
  }
  await fetchSnapshot();
  voiceInFlight = false;
  renderVoice();
}

async function handleConfirm(decision) {
  const pending = state.pendingConfirm;
  if (!pending || !pending.confirmId || confirmInFlight) return;
  setText(byId("confirm-error"), "");
  confirmInFlight = true;
  renderConfirm();
  let response;
  try {
    response = await postJson("/v1/confirm", {
      confirmId: pending.confirmId,
      decision,
    });
  } catch {
    confirmInFlight = false;
    setText(byId("confirm-error"), "Controller unreachable. Try again.");
    renderConfirm();
    return;
  }
  if (response.status === 401) {
    confirmInFlight = false;
    dispatch({ type: "auth.required" });
    return;
  }
  let payload = {};
  try {
    payload = await response.json();
  } catch {
    payload = {};
  }
  if (!response.ok) {
    confirmInFlight = false;
    setText(
      byId("confirm-error"),
      refusalText(payload, `Approval refused (${response.status}).`),
    );
    renderConfirm();
    void fetchSnapshot();
    return;
  }
  await fetchSnapshot();
  confirmInFlight = false;
  renderConfirm();
}

async function handleLoginSubmit(event) {
  event.preventDefault();
  const input = byId("token-input");
  const token = input ? input.value.trim() : "";
  setText(byId("login-error"), "");
  if (!token) {
    setText(byId("login-error"), "Enter the daemon token.");
    return;
  }
  let response;
  try {
    response = await postJson("/v1/session", { token });
  } catch {
    setText(byId("login-error"), "Controller unreachable. Try again.");
    return;
  }
  if (!response.ok) {
    setText(
      byId("login-error"),
      response.status === 401
        ? "Token rejected. Check the daemon token and try again."
        : `Sign-in failed (${response.status}).`,
    );
    return;
  }
  if (input) input.value = "";
  dispatch({ type: "auth.clear" });
  await fetchSnapshot();
}

function startCountdown() {
  if (countdownTimer) return;
  countdownTimer = setInterval(() => {
    if (state.pendingConfirm) renderConfirm();
  }, 1000);
}

function init() {
  const chatForm = el("chat-form");
  const confirmAllow = el("confirm-allow");
  const confirmDeny = el("confirm-deny");
  const loginForm = el("login-form");
  const runPause = el("run-pause");
  const runStop = el("run-stop");
  const voiceToggle = el("voice-toggle");
  const chatInput = el("chat-input");

  chatForm?.addEventListener("submit", handleChatSubmit);
  confirmAllow?.addEventListener("click", () => void handleConfirm("allow"));
  confirmDeny?.addEventListener("click", () => void handleConfirm("deny"));
  loginForm?.addEventListener("submit", handleLoginSubmit);
  runPause?.addEventListener("click", () => {
    if (!state.activeRun) return;
    void handleRunControl(state.activeRun.paused === true ? "resume" : "pause");
  });
  runStop?.addEventListener("click", () => void handleRunControl("stop"));
  voiceToggle?.addEventListener("click", () => void handleVoiceToggle());
  for (const button of document.querySelectorAll(".mode-button")) {
    button.addEventListener("click", () =>
      applyComposerMode(button.dataset.mode),
    );
  }
  for (const chip of document.querySelectorAll(".starter-chip")) {
    chip.addEventListener("click", () => fillFromStarter(chip));
  }
  if (chatInput) {
    chatInput.addEventListener("input", autosizeComposer);
    chatInput.addEventListener("keydown", (event) => {
      if (
        event.key !== "Enter" ||
        event.shiftKey ||
        event.isComposing ||
        event.repeat
      ) {
        return;
      }
      event.preventDefault();
      if (chatForm && typeof chatForm.requestSubmit === "function") {
        chatForm.requestSubmit();
      }
    });
  }
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && state.activeRun) {
      void fetchSnapshot();
    }
  });
  startCountdown();
  applyComposerMode("auto");
  render();
  void fetchSnapshot();
}

if (typeof document !== "undefined") init();
