// Standalone Controller Desk front-end: one snapshot fetch on boot and on
// resync, then a single EventSource for live envelopes. All event text is
// rendered with textContent so a payload can never inject markup.
import { createInitialState, reduce } from "./reducer.mjs";

const el = (id) => document.getElementById(id);

let state = createInitialState();
let eventSource = null;
let snapshotInFlight = false;
let snapshotQueued = false;
let countdownTimer = null;
let chatSending = false;
let pendingChatCounter = 0;

function byId(id) {
  return document.getElementById(id);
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

function describeEvent(envelope) {
  const payload =
    envelope &&
    typeof envelope.payload === "object" &&
    envelope.payload !== null
      ? envelope.payload
      : {};
  const parts = [];
  if (typeof payload.goal === "string" && payload.goal) {
    parts.push(`goal: ${payload.goal}`);
  } else if (typeof payload.text === "string" && payload.text) {
    parts.push(`text: ${payload.text}`);
  }
  if (payload.runId || envelope.runId) {
    parts.push(`run: ${payload.runId ?? envelope.runId}`);
  }
  if (payload.confirmId) parts.push(`confirm: ${payload.confirmId}`);
  if (payload.status) parts.push(`status: ${payload.status}`);
  if (payload.reason) parts.push(`reason: ${payload.reason}`);
  if (Number.isInteger(payload.position)) {
    parts.push(`position: ${payload.position}`);
  }
  if (payload.mode) parts.push(`mode: ${payload.mode}`);
  if (payload.at && typeof payload.at === "number") {
    parts.push(`at: ${formatClock(payload.at)}`);
  }
  return parts.join(" · ");
}

function renderLogin(visible) {
  const panel = byId("login-panel");
  if (panel) panel.hidden = !visible;
}

function renderHeader() {
  const connection = byId("connection-pill");
  if (connection) {
    connection.textContent = state.connection;
    connection.className = `pill ${
      state.connection === "connected"
        ? "pill-connected"
        : state.connection === "reconnecting"
          ? "pill-reconnecting"
          : state.connection === "offline"
            ? "pill-offline"
            : "pill-neutral"
    }`;
  }
  const run = state.activeRun;
  const runPill = byId("run-status-pill");
  if (runPill) {
    if (!run) {
      runPill.textContent = "no active run";
      runPill.className = "pill pill-neutral";
    } else {
      runPill.textContent = run.paused
        ? `${run.status} (paused)`
        : String(run.status ?? "running");
      runPill.className = `pill ${
        run.status === "error"
          ? "pill-error"
          : run.status === "awaiting_confirmation"
            ? "pill-warn"
            : "pill-ok"
      }`;
    }
  }
  const queuePill = byId("queue-pill");
  if (queuePill) {
    queuePill.textContent = `queue ${state.queue.length}`;
    queuePill.className = `pill ${state.queue.length > 0 ? "pill-warn" : "pill-neutral"}`;
  }
  const voicePill = byId("voice-pill");
  if (voicePill) {
    const voice = state.voice;
    let label = "voice offline";
    let cls = "pill-neutral";
    if (voice && voice.running === true) {
      label = voice.listening === true ? "voice listening" : "voice running";
      cls = voice.listening === true ? "pill-ok" : "pill-warn";
    } else if (voice && voice.running === false) {
      label = "voice offline";
      cls = "pill-offline";
    }
    voicePill.textContent = label;
    voicePill.className = `pill ${cls}`;
  }
}

function renderLive() {
  const run = state.activeRun;
  setText(
    byId("live-run-state"),
    run ? String(run.status ?? "running") : "idle",
  );
  setText(byId("live-goal"), run?.goal ? String(run.goal) : "-");
  setText(
    byId("live-steps"),
    run && Number.isInteger(run.steps) ? String(run.steps) : "0",
  );
  setText(byId("live-action"), run?.lastAction ? String(run.lastAction) : "-");
  const reply = state.voice?.lastReply;
  setText(byId("live-reply"), reply?.text ? String(reply.text) : "-");

  const list = byId("queue-list");
  if (list) {
    list.replaceChildren();
    for (const item of state.queue) {
      const li = document.createElement("li");
      li.textContent = `${item.position}. ${item.goal} (${item.source})`;
      list.appendChild(li);
    }
    if (state.queue.length === 0) {
      const li = document.createElement("li");
      li.textContent = "empty";
      list.appendChild(li);
    }
  }
}

function renderConfirm() {
  const card = byId("confirm-card");
  const pending = state.pendingConfirm;
  if (!card) return;
  if (!pending) {
    card.hidden = true;
    return;
  }
  card.hidden = false;
  const summary = byId("confirm-summary");
  const proposed = pending.proposed ?? {};
  const action = proposed.action ?? "action";
  const target = proposed.target != null ? ` on ${proposed.target}` : "";
  setText(
    summary,
    `${action}${target}${pending.label ? ` (${pending.label})` : ""}`,
  );
  const details = byId("confirm-details");
  if (details) {
    details.replaceChildren();
    const rows = [
      ["Confirm id", pending.confirmId ?? "-"],
      ["Goal", pending.goal || "-"],
      ["Question", pending.question ?? pending.proposed?.question ?? "-"],
      ["Risk", pending.risk ?? "confirmation required"],
    ];
    for (const [key, value] of Object.entries(proposed)) {
      rows.push([
        key,
        typeof value === "object" ? JSON.stringify(value) : String(value),
      ]);
    }
    for (const [name, value] of rows) {
      const dt = document.createElement("dt");
      dt.textContent = name;
      const dd = document.createElement("dd");
      dd.textContent = value;
      details.appendChild(dt);
      details.appendChild(dd);
    }
  }
  let expiry = "no expiry";
  if (typeof pending.expiresAt === "number") {
    const remainingMs = Math.max(0, pending.expiresAt - Date.now());
    expiry = `expires in ${Math.ceil(remainingMs / 1000)}s (${formatClock(pending.expiresAt)})`;
  }
  setText(byId("confirm-expiry"), expiry);
}

function renderChat() {
  const list = byId("chat-messages");
  if (!list) return;
  const nearBottom =
    list.scrollHeight - list.scrollTop - list.clientHeight < 48;
  list.replaceChildren();
  if (state.chat.length === 0) {
    const li = document.createElement("li");
    li.className = "chat-empty muted";
    li.textContent =
      "No messages yet. Ask a question or describe a desktop task.";
    list.appendChild(li);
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
        ? "you"
        : message.role === "assistant"
          ? "assistant"
          : "system";
    meta.textContent = message.pending
      ? `${who} · sending...`
      : `${who} · ${formatClock(message.at)}`;
    li.appendChild(bubble);
    li.appendChild(meta);
    list.appendChild(li);
  }
  if (nearBottom) list.scrollTop = list.scrollHeight;
}

function renderEvents() {
  const list = byId("event-list");
  if (!list) return;
  list.replaceChildren();
  for (const envelope of state.events) {
    const li = document.createElement("li");
    const time = document.createElement("span");
    time.className = "event-time";
    time.textContent = formatClock(envelope.at);
    const type = document.createElement("span");
    type.className = "event-type";
    type.textContent = String(envelope.type ?? "event");
    const detail = document.createElement("span");
    detail.className = "event-detail";
    detail.textContent = describeEvent(envelope);
    li.appendChild(time);
    li.appendChild(type);
    li.appendChild(detail);
    list.appendChild(li);
  }
  list.scrollTop = list.scrollHeight;
}

function render() {
  renderHeader();
  renderChat();
  renderLive();
  renderConfirm();
  renderEvents();
}

function dispatch(action) {
  state = reduce(state, action);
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
      renderLogin(true);
      return;
    }
    if (!response.ok) {
      dispatch({
        type: "error",
        message: `snapshot failed (${response.status})`,
      });
      return;
    }
    const snapshot = await response.json();
    renderLogin(false);
    dispatch({ type: "snapshot", snapshot });
    connectEvents();
  } catch {
    dispatch({ type: "sse.error" });
    dispatch({ type: "error", message: "daemon unreachable" });
  } finally {
    snapshotInFlight = false;
    if (snapshotQueued) {
      snapshotQueued = false;
      if (state.needsSnapshot) void fetchSnapshot();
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
    dispatch({ type: "event", envelope });
  };
  eventSource.onerror = () => {
    dispatch({ type: "sse.error" });
  };
}

function showGoalError(text) {
  setText(byId("goal-error"), text);
}

async function postJson(path, body) {
  return fetch(path, {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function handleGoalSubmit(event) {
  event.preventDefault();
  showGoalError("");
  const input = byId("goal-input");
  const modeSelect = byId("mode-select");
  const text = input ? input.value.trim() : "";
  const mode = modeSelect ? modeSelect.value : "new";
  if ((mode === "new" || mode === "steer") && !text) {
    showGoalError("text is required for new and steer");
    return;
  }
  let response;
  try {
    response = await postJson("/v1/goals", { text, mode, source: "desk" });
  } catch {
    showGoalError("daemon unreachable");
    return;
  }
  if (response.status === 401) {
    renderLogin(true);
    return;
  }
  let payload = {};
  try {
    payload = await response.json();
  } catch {
    payload = {};
  }
  if (!response.ok) {
    showGoalError(
      payload.reason ? String(payload.reason) : `refused (${response.status})`,
    );
    void fetchSnapshot();
    return;
  }
  if (input && (mode === "new" || mode === "steer")) input.value = "";
  void fetchSnapshot();
}

async function handleChatSubmit(event) {
  event.preventDefault();
  if (chatSending) return;
  setText(byId("chat-error"), "");
  const input = byId("chat-input");
  const modeSelect = byId("chat-mode");
  const text = input ? input.value.trim() : "";
  const mode = modeSelect ? modeSelect.value : "auto";
  if (!text) {
    setText(byId("chat-error"), "type a message first");
    return;
  }
  if (text.length > 4000) {
    setText(byId("chat-error"), "message is too long (max 4000 characters)");
    return;
  }
  chatSending = true;
  const sendButton = byId("chat-send");
  if (sendButton) sendButton.disabled = true;
  pendingChatCounter += 1;
  dispatch({
    type: "chat.pending",
    message: {
      id: `pending-${pendingChatCounter}`,
      role: "user",
      kind: "pending",
      text,
      at: Date.now(),
      mode,
    },
  });
  if (input) input.value = "";
  try {
    const response = await postJson("/v1/chat", { text, mode });
    if (response.status === 401) {
      dispatch({ type: "chat.clear-pending" });
      renderLogin(true);
      return;
    }
    let payload = {};
    try {
      payload = await response.json();
    } catch {
      payload = {};
    }
    if (!response.ok) {
      dispatch({ type: "chat.clear-pending" });
      setText(
        byId("chat-error"),
        payload.reason
          ? String(payload.reason)
          : `refused (${response.status})`,
      );
      return;
    }
    if (Array.isArray(payload.messages)) {
      dispatch({ type: "chat.snapshot", messages: payload.messages });
    } else {
      dispatch({ type: "chat.clear-pending" });
    }
  } catch {
    dispatch({ type: "chat.clear-pending" });
    setText(byId("chat-error"), "daemon unreachable");
  } finally {
    chatSending = false;
    if (sendButton) sendButton.disabled = false;
  }
}

async function handleConfirm(decision) {
  const pending = state.pendingConfirm;
  if (!pending || !pending.confirmId) return;
  setText(byId("confirm-error"), "");
  let response;
  try {
    response = await postJson("/v1/confirm", {
      confirmId: pending.confirmId,
      decision,
    });
  } catch {
    setText(byId("confirm-error"), "daemon unreachable");
    return;
  }
  if (response.status === 401) {
    renderLogin(true);
    return;
  }
  let payload = {};
  try {
    payload = await response.json();
  } catch {
    payload = {};
  }
  if (!response.ok) {
    setText(
      byId("confirm-error"),
      payload.reason ? String(payload.reason) : `refused (${response.status})`,
    );
    void fetchSnapshot();
    return;
  }
  void fetchSnapshot();
}

async function handleLoginSubmit(event) {
  event.preventDefault();
  const input = byId("token-input");
  const token = input ? input.value.trim() : "";
  setText(byId("login-error"), "");
  let response;
  try {
    response = await postJson("/v1/session", { token });
  } catch {
    setText(byId("login-error"), "daemon unreachable");
    return;
  }
  if (!response.ok) {
    setText(byId("login-error"), "token rejected");
    return;
  }
  if (input) input.value = "";
  await fetchSnapshot();
}

function startCountdown() {
  if (countdownTimer) return;
  countdownTimer = setInterval(() => {
    if (state.pendingConfirm) renderConfirm();
  }, 1000);
}

function init() {
  const goalForm = el("goal-form");
  const chatForm = el("chat-form");
  const confirmAllow = el("confirm-allow");
  const confirmDeny = el("confirm-deny");
  const loginForm = el("login-form");
  goalForm?.addEventListener("submit", handleGoalSubmit);
  chatForm?.addEventListener("submit", handleChatSubmit);
  confirmAllow?.addEventListener("click", () => void handleConfirm("allow"));
  confirmDeny?.addEventListener("click", () => void handleConfirm("deny"));
  loginForm?.addEventListener("submit", handleLoginSubmit);
  startCountdown();
  render();
  void fetchSnapshot();
}

if (typeof document !== "undefined") init();
