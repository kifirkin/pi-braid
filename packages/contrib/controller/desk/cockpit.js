// Skydive Cockpit front-end for the controller daemon. Every control calls a
// real daemon route; when an optional game endpoint is absent the corresponding
// button stays disabled with an honest tooltip. All text is rendered with
// textContent so payloads can never inject markup.
(function () {
  "use strict";

  var STATE_POLL_MS = 2500;
  var REFRESH_DEBOUNCE_MS = 250;
  var FRAME_ACTIVE_MS = 200;
  var FRAME_IDLE_MS = 1000;
  var GAME_PROBE_MS = 2000;
  var MAX_FEED_EVENTS = 250;

  var el = function (id) {
    return document.getElementById(id);
  };
  var state = {
    authRequired: false,
    connection: "connecting",
    data: null,
    events: [],
    eventSeqs: new Set(),
    lastSeq: 0,
    sheet: null,
    pendingConfirm: null,
    confirmFocusedId: null,
    showGrid: true,
    showBoxes: true,
    showRipples: true,
    gameAvailable: false,
    gameSkills: [],
    screenError: "",
    controlError: "",
    confirmError: "",
    loginError: "",
    stateInFlight: false,
    stateQueued: false,
    refreshTimer: null,
    eventSource: null,
    frameBusy: false,
    lastFrameAt: 0,
    frameSize: "",
    submitting: false,
    controlBusy: false,
    confirmBusy: false,
    feedExpanded: false,
  };
  var overlay = {
    frame: null,
    ripples: [],
    lastPoint: null,
    lastBox: null,
    lastKey: null,
    lastFrameAt: 0,
  };
  var reducedMotion =
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  function setText(node, text) {
    if (node) node.textContent = text == null ? "" : String(text);
  }

  function setValueWithTitle(id, text) {
    var node = el(id);
    if (!node) return;
    var value = text == null ? "" : String(text);
    node.textContent = value;
    node.title = value;
  }

  function isMobileViewport() {
    return (
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(max-width: 760px)").matches
    );
  }

  function isObject(value) {
    return value !== null && typeof value === "object" && !Array.isArray(value);
  }

  function finite(value) {
    return typeof value === "number" && Number.isFinite(value) ? value : null;
  }

  function shortStr(value, max) {
    if (typeof value !== "string") return null;
    var text = value.trim();
    if (!text) return null;
    return text.length > max ? text.slice(0, max) : text;
  }

  function formatClock(at) {
    if (typeof at !== "number" || !Number.isFinite(at)) return "--:--:--";
    var date = new Date(at);
    var pad = function (v) {
      return String(v).padStart(2, "0");
    };
    return (
      pad(date.getHours()) +
      ":" +
      pad(date.getMinutes()) +
      ":" +
      pad(date.getSeconds())
    );
  }

  function humanize(reason) {
    if (typeof reason !== "string" || !reason.trim()) return "";
    if (!/^[a-z][a-z0-9_]*$/.test(reason)) return reason;
    return reason.replace(/_/g, " ").replace(/\b\w/g, function (ch) {
      return ch.toUpperCase();
    });
  }

  function refusalText(payload, fallback) {
    if (isObject(payload)) {
      var reason =
        shortStr(payload.error, 200) || shortStr(payload.reason, 120);
      if (reason) return humanize(reason);
    }
    return fallback;
  }

  function applyTheme(theme) {
    var next = theme === "light" ? "light" : "dark";
    document.documentElement.setAttribute("data-theme", next);
    try {
      window.localStorage.setItem("controller-cockpit-theme", next);
    } catch (err) {
      /* storage may be blocked; theme still applies for this page */
    }
    var button = el("theme-toggle");
    if (button)
      button.textContent = next === "dark" ? "DAYLIGHT" : "FLIGHT DECK";
  }

  function loadTheme() {
    var stored = null;
    try {
      stored = window.localStorage.getItem("controller-cockpit-theme");
    } catch (err) {
      stored = null;
    }
    applyTheme(stored === "light" ? "light" : "dark");
  }

  /* ── Feed conversion (mirrors desk-event-reducer eventToFeedItem) ─────── */

  function actionTitle(payload) {
    var kind =
      shortStr(payload.action, 80) || shortStr(payload.kind, 60) || "action";
    var label =
      shortStr(payload.label, 120) ||
      (payload.target != null ? shortStr(String(payload.target), 120) : null) ||
      shortStr(payload.title, 120);
    if (label) return kind + ": " + label;
    var chord = shortStr(payload.chord, 40);
    return chord ? kind + ": " + chord : kind;
  }

  function normalizeScreen(payload) {
    if (!isObject(payload)) return null;
    var screen = isObject(payload.screen) ? payload.screen : null;
    if (!screen) return null;
    var width = finite(screen.width);
    var height = finite(screen.height);
    return width && height && width > 0 && height > 0
      ? { width: width, height: height }
      : null;
  }

  function normPoint(payload) {
    if (!isObject(payload)) return null;
    var point = isObject(payload.point) ? payload.point : null;
    if (!point) return null;
    var x = finite(point.x);
    var y = finite(point.y);
    if (x === null || y === null) return null;
    var nx = finite(point.nx);
    var ny = finite(point.ny);
    if (nx === null || ny === null) {
      var screen = normalizeScreen(payload);
      if (screen) {
        nx = Math.max(0, Math.min(1000, Math.round((x / screen.width) * 1000)));
        ny = Math.max(
          0,
          Math.min(1000, Math.round((y / screen.height) * 1000)),
        );
      } else {
        nx = null;
        ny = null;
      }
    }
    return { x: x, y: y, nx: nx, ny: ny };
  }

  function normBox(payload) {
    if (!isObject(payload)) return null;
    var bbox = Array.isArray(payload.bbox) ? payload.bbox : null;
    if (!bbox || bbox.length < 4) return null;
    var screen = normalizeScreen(payload);
    if (!screen) return null;
    var bx = finite(bbox[0]);
    var by = finite(bbox[1]);
    var bw = finite(bbox[2]);
    var bh = finite(bbox[3]);
    if (bx === null || by === null || bw === null || bh === null) return null;
    return {
      nx: Math.max(0, Math.min(1000, Math.round((bx / screen.width) * 1000))),
      ny: Math.max(0, Math.min(1000, Math.round((by / screen.height) * 1000))),
      nw: Math.max(0, Math.min(1000, Math.round((bw / screen.width) * 1000))),
      nh: Math.max(0, Math.min(1000, Math.round((bh / screen.height) * 1000))),
    };
  }

  function toFeedItem(event) {
    if (!isObject(event)) return null;
    var payload = isObject(event.payload) ? event.payload : {};
    var base = {
      seq: event.seq,
      at: event.at,
      type: event.type,
      kind: "system",
      tag: "EVENT",
      text: "",
      code: null,
      verdict: null,
      model: null,
      provider: null,
      latencyMs: null,
      point: null,
      box: null,
      stepIndex: null,
      subStep: false,
      keyLabel: null,
    };
    var type = event.type;
    if (type === "planner.decision") {
      base.kind = "thought";
      base.tag = "THOUGHT";
      base.text =
        shortStr(payload.reason, 500) ||
        shortStr(payload.question, 300) ||
        shortStr(payload.action, 80) ||
        "Planner decision";
      base.model = shortStr(payload.model, 100);
      base.provider = shortStr(payload.provider, 80);
      base.latencyMs = finite(payload.latencyMs);
      base.stepIndex = Number.isInteger(payload.stepIndex)
        ? payload.stepIndex
        : null;
      return base;
    }
    if (type === "action.executed") {
      var outcome = shortStr(payload.outcome, 40) || "executed";
      var actionJson = {
        action:
          shortStr(payload.action, 80) ||
          shortStr(payload.kind, 60) ||
          "action",
      };
      if (shortStr(payload.target, 120))
        actionJson.target = shortStr(payload.target, 120);
      if (shortStr(payload.label, 160))
        actionJson.label = shortStr(payload.label, 160);
      if (shortStr(payload.chord, 40))
        actionJson.chord = shortStr(payload.chord, 40);
      if (shortStr(payload.text, 120))
        actionJson.text = shortStr(payload.text, 120);
      if (shortStr(payload.command, 200))
        actionJson.command = shortStr(payload.command, 200);
      base.kind = "action";
      base.tag = payload.subStep === true ? "SUBSTEP" : "ACTION";
      base.text = actionTitle(payload);
      base.code = JSON.stringify(actionJson);
      base.verdict = {
        label: outcome.toUpperCase(),
        tone:
          outcome === "executed"
            ? "ok"
            : outcome === "refused"
              ? "warn"
              : "muted",
      };
      base.model = shortStr(payload.model, 100);
      base.latencyMs = finite(payload.latencyMs);
      base.point = normPoint(payload);
      base.box = normBox(payload);
      base.stepIndex = Number.isInteger(payload.stepIndex)
        ? payload.stepIndex
        : null;
      base.subStep = payload.subStep === true;
      base.keyLabel =
        shortStr(payload.chord, 40) || shortStr(payload.text, 24) || null;
      return base;
    }
    if (type === "verify.result") {
      var verified = payload.verified === true;
      var reason = shortStr(payload.reason, 80) || "unverified";
      base.kind = "verify";
      base.tag = "VERIFY";
      base.text = reason;
      base.verdict = {
        label: reason.replace(/_/g, " ").toUpperCase(),
        tone: verified ? "ok" : "warn",
      };
      base.stepIndex = Number.isInteger(payload.stepIndex)
        ? payload.stepIndex
        : null;
      base.subStep = payload.subStep === true;
      return base;
    }
    if (
      type === "confirm.requested" ||
      type === "confirm.resolved" ||
      type === "confirm.expired"
    ) {
      base.kind = "system";
      base.tag =
        type === "confirm.requested"
          ? "CRITICAL CONFIRM"
          : type === "confirm.resolved"
            ? "CONFIRM RESOLVED"
            : "CONFIRM EXPIRED";
      base.text =
        type === "confirm.requested"
          ? shortStr(payload.goal, 300) || "Approval needed"
          : type === "confirm.resolved"
            ? payload.ok === true
              ? "Allowed once"
              : "Denied"
            : "Expired: " + (shortStr(payload.reason, 80) || "ttl");
      base.code = isObject(payload.proposed)
        ? JSON.stringify(payload.proposed)
        : null;
      return base;
    }
    if (typeof type === "string" && type.indexOf("run.") === 0) {
      base.kind = "system";
      base.tag = "RUN";
      if (type === "run.started") {
        base.text =
          "Mission started: " + (shortStr(payload.goal, 240) || "goal");
      } else if (type === "run.settled") {
        base.text =
          "Run settled: " +
          (shortStr(payload.status, 60) || "done") +
          (shortStr(payload.reason, 80)
            ? " (" + shortStr(payload.reason, 80) + ")"
            : "");
      } else if (type === "run.paused") {
        base.text = "Run paused";
      } else if (type === "run.resumed") {
        base.text = "Run resumed";
      } else if (type === "run.stopped") {
        base.text =
          "Stop requested" +
          (shortStr(payload.reason, 80)
            ? " (" + shortStr(payload.reason, 80) + ")"
            : "");
      } else if (type === "run.queued") {
        base.text = "Queued: " + (shortStr(payload.goal, 200) || "goal");
      } else if (type === "run.interrupted") {
        base.text =
          "Run interrupted: " + (shortStr(payload.reason, 80) || "interrupted");
      } else if (type === "run.phase") {
        base.text =
          "Run phase: " +
          (shortStr(payload.status, 60) || "unknown") +
          (shortStr(payload.reason, 80)
            ? " (" + shortStr(payload.reason, 80) + ")"
            : "");
      } else {
        base.text = type;
      }
      return base;
    }
    if (type === "planner.error" || type === "perceive.error") {
      base.tag = "ERROR";
      base.text =
        shortStr(payload.message, 240) || shortStr(payload.reason, 120) || type;
      return base;
    }
    if (type === "steer.sent") {
      base.tag = "STEER";
      base.text = shortStr(payload.text, 300) || "Steer instruction";
      return base;
    }
    base.tag = "SYSTEM";
    base.text = shortStr(payload.text, 300) || String(type || "event");
    return base;
  }

  /* ── State + event stream ──────────────────────────────────────────────── */

  function mergeEvents(list) {
    if (!Array.isArray(list)) return;
    for (var i = 0; i < list.length; i++) {
      var event = list[i];
      if (!isObject(event) || !Number.isInteger(event.seq)) continue;
      if (state.eventSeqs.has(event.seq)) continue;
      state.eventSeqs.add(event.seq);
      state.events.push(event);
      if (event.seq > state.lastSeq) state.lastSeq = event.seq;
    }
    state.events.sort(function (a, b) {
      return a.seq - b.seq;
    });
    if (state.events.length > MAX_FEED_EVENTS) {
      var dropped = state.events.splice(
        0,
        state.events.length - MAX_FEED_EVENTS,
      );
      for (var j = 0; j < dropped.length; j++) {
        state.eventSeqs.delete(dropped[j].seq);
      }
    }
  }

  function applyState(data) {
    if (!isObject(data)) return;
    state.authRequired = false;
    state.data = data;
    if (Array.isArray(data.events)) mergeEvents(data.events);
    primeOverlayFromEvents();
    if (data.eventsCursor && Number.isInteger(data.eventsCursor.lastSeq)) {
      state.lastSeq = Math.max(state.lastSeq, data.eventsCursor.lastSeq);
    }
    if ("pendingConfirm" in data) {
      state.pendingConfirm = isObject(data.pendingConfirm)
        ? data.pendingConfirm
        : null;
    }
    if (isObject(data.telemetry) && Array.isArray(data.telemetry.skills)) {
      state.gameSkills = data.telemetry.skills;
    }
    renderAll();
  }

  function showLogin(required) {
    state.authRequired = required === true;
    var panel = el("login-panel");
    var workspace = el("workspace");
    if (panel) panel.hidden = !state.authRequired;
    if (workspace) workspace.hidden = state.authRequired;
    if (state.authRequired && state.eventSource) {
      state.eventSource.close();
      state.eventSource = null;
    }
    renderHeader();
  }

  function scheduleRefresh() {
    if (state.refreshTimer) return;
    state.refreshTimer = setTimeout(function () {
      state.refreshTimer = null;
      void fetchState();
    }, REFRESH_DEBOUNCE_MS);
  }

  async function fetchState() {
    if (state.stateInFlight) {
      state.stateQueued = true;
      return;
    }
    state.stateInFlight = true;
    try {
      var response = await fetch("/v1/desk/state", {
        credentials: "same-origin",
        cache: "no-store",
      });
      if (response.status === 401) {
        showLogin(true);
        return;
      }
      if (!response.ok) {
        state.connection = "offline";
        renderHeader();
        return;
      }
      var data = await response.json();
      applyState(data);
      connectEvents();
    } catch (err) {
      state.connection = "offline";
      renderHeader();
    } finally {
      state.stateInFlight = false;
      if (state.stateQueued) {
        state.stateQueued = false;
        if (!state.authRequired) void fetchState();
      }
    }
  }

  function connectEvents() {
    if (state.authRequired || state.eventSource) return;
    var source = new EventSource(
      "/v1/desk/events?after=" + encodeURIComponent(String(state.lastSeq)),
    );
    state.eventSource = source;
    source.onopen = function () {
      state.connection = "connected";
      renderHeader();
    };
    source.onmessage = function (message) {
      var event;
      try {
        event = JSON.parse(message.data);
      } catch (err) {
        return;
      }
      handleDeskEvent(event);
    };
    source.onerror = function () {
      state.connection = "reconnecting";
      renderHeader();
    };
  }

  function handleDeskEvent(event) {
    if (!isObject(event)) return;
    if (event.type === "desk.resync") {
      scheduleRefresh();
      return;
    }
    if (Number.isInteger(event.seq)) {
      if (state.eventSeqs.has(event.seq)) return;
      state.eventSeqs.add(event.seq);
      state.events.push(event);
      if (event.seq > state.lastSeq) state.lastSeq = event.seq;
      if (state.events.length > MAX_FEED_EVENTS) {
        var dropped = state.events.shift();
        if (dropped) state.eventSeqs.delete(dropped.seq);
      }
    }
    var payload = isObject(event.payload) ? event.payload : {};
    if (event.type === "confirm.requested") {
      state.pendingConfirm = {
        confirmId: payload.confirmId,
        goal: payload.goal,
        proposed: payload.proposed,
        label: payload.label,
        question: payload.question,
        expiresAt: payload.expiresAt,
        expired: false,
      };
      state.confirmError = "";
    } else if (
      event.type === "confirm.resolved" ||
      event.type === "confirm.expired"
    ) {
      if (
        !state.pendingConfirm ||
        !payload.confirmId ||
        state.pendingConfirm.confirmId === payload.confirmId
      ) {
        state.pendingConfirm = null;
      }
      state.confirmError = "";
    }
    if (event.type === "action.executed") updateOverlay(event);
    renderFeed();
    renderConfirm();
    renderHeader();
    renderControls();
    scheduleRefresh();
  }

  /* ── Rendering ─────────────────────────────────────────────────────────── */

  function renderLogin() {
    var error = el("login-error");
    setText(error, state.loginError);
  }

  function renderHeader() {
    var data = state.data;
    var active = isObject(data && data.activeRun) ? data.activeRun : null;
    var lastRun = isObject(data && data.lastRun) ? data.lastRun : null;
    var mission = isObject(data && data.mission) ? data.mission : null;
    var title = el("mission-title");
    var eyebrow = el("mission-eyebrow");
    if (active) {
      setText(title, active.goal || "Active mission");
      setText(
        eyebrow,
        "ACTIVE MISSION" +
          (active.source ? " // " + String(active.source).toUpperCase() : "") +
          (active.runId ? " // " + String(active.runId).slice(0, 16) : ""),
      );
    } else if (lastRun) {
      setText(title, lastRun.goal || "Last run");
      setText(
        eyebrow,
        "LAST RUN // " +
          String(lastRun.status || "done").toUpperCase() +
          (lastRun.source ? " // " + String(lastRun.source).toUpperCase() : ""),
      );
    } else {
      setText(title, "Idle / Ready to start mission");
      setText(eyebrow, "IDLE // RUN PLAN");
    }
    var connLabel = el("connection-label");
    var connPill = el("connection-pill");
    if (state.connection === "connected") {
      setText(connLabel, "CONNECTED");
      if (connPill) connPill.className = "pill ok";
    } else if (state.connection === "reconnecting") {
      setText(connLabel, "RECONNECTING");
      if (connPill) connPill.className = "pill warn";
    } else if (state.connection === "offline") {
      setText(connLabel, "OFFLINE");
      if (connPill) connPill.className = "pill danger";
    } else {
      setText(connLabel, "CONNECTING");
      if (connPill) connPill.className = "pill live";
    }
    var runLabel = "IDLE";
    var runClass = "pill";
    if (state.pendingConfirm) {
      runLabel = "AWAITING CONFIRM";
      runClass = "pill warn";
    } else if (active) {
      if (active.paused === true) {
        runLabel = "PAUSED";
        runClass = "pill warn";
      } else {
        var status = String(active.status || "running").toUpperCase();
        runLabel = status;
        runClass =
          status === "ERROR" || status === "FAILED"
            ? "pill danger"
            : status === "AWAITING_CONFIRMATION"
              ? "pill warn"
              : "pill ok";
      }
    } else if (lastRun) {
      runLabel =
        "IDLE // LAST: " + String(lastRun.status || "done").toUpperCase();
      runClass = "pill";
    }
    setText(el("run-label"), runLabel);
    var pillRun = el("pill-run");
    if (pillRun) pillRun.className = runClass;
    var safety =
      data && data.telemetry && data.telemetry.safetyMode === "yolo"
        ? "YOLO"
        : "STRICT";
    setText(el("safety-label"), safety);
    var pillSafety = el("pill-safety");
    if (pillSafety) {
      pillSafety.className = safety === "YOLO" ? "pill warn" : "pill ok";
    }
    var banner = el("stage-banner");
    if (banner) {
      if (state.pendingConfirm) {
        banner.hidden = false;
        banner.className = "stage-banner warn";
        banner.textContent = "AWAITING CONFIRMATION // CRITICAL COMMAND";
      } else if (active && active.paused === true) {
        banner.hidden = false;
        banner.className = "stage-banner warn";
        banner.textContent = "PAUSED // FRAME STREAM LIVE";
      } else if (active && active.status === "stopped_by_owner") {
        banner.hidden = false;
        banner.className = "stage-banner danger";
        banner.textContent = "MISSION STOPPED // OWNER STOP";
      } else if (!active) {
        banner.hidden = false;
        banner.className = "stage-banner";
        banner.textContent = lastRun
          ? "IDLE // READY FOR NEXT MISSION"
          : "IDLE // READY TO START MISSION";
      } else {
        banner.hidden = true;
      }
    }
    var canvas = el("screen-canvas");
    if (canvas) {
      canvas.setAttribute(
        "aria-label",
        active
          ? "Live screen frame for active run: " +
              String(active.goal || "mission").slice(0, 120) +
              ". Overlays show action target boxes, click ripples and coordinate grid."
          : "Live screen frame with no active run. Overlays are idle.",
      );
    }
    renderLogin();
  }

  function goalNode(item) {
    var li = document.createElement("li");
    li.className = "goal-item status-" + (item.status || "pending");
    var dot = document.createElement("span");
    dot.className = "goal-dot";
    dot.setAttribute("aria-hidden", "true");
    var body = document.createElement("div");
    var title = document.createElement("div");
    title.className = "goal-title";
    title.textContent = item.title || item.action || "step";
    body.appendChild(title);
    var detailParts = [];
    if (item.target && item.target !== item.title)
      detailParts.push(item.target);
    if (item.reason) detailParts.push(item.reason);
    if (item.verification) detailParts.push("verify: " + item.verification);
    if (item.kind) detailParts.push(item.kind);
    if (detailParts.length > 0) {
      var evidence = document.createElement("div");
      evidence.className = "goal-evidence";
      evidence.textContent = detailParts.join(" · ");
      body.appendChild(evidence);
    }
    var badge = document.createElement("span");
    badge.className = "goal-badge";
    badge.textContent = item.status || "pending";
    li.appendChild(dot);
    li.appendChild(body);
    li.appendChild(badge);
    if (Array.isArray(item.substeps) && item.substeps.length > 0) {
      var sublist = document.createElement("ol");
      sublist.className = "goal-substeps";
      for (var i = 0; i < item.substeps.length; i++) {
        sublist.appendChild(goalNode(item.substeps[i]));
      }
      li.appendChild(sublist);
    }
    return li;
  }

  function renderMission() {
    var mission =
      state.data && isObject(state.data.mission) ? state.data.mission : null;
    var tree = el("goal-tree");
    var empty = el("mission-empty");
    var count = el("mission-count");
    var progressText = el("progress-text");
    var progressBar = el("progress-bar");
    if (!tree) return;
    tree.replaceChildren();
    if (!mission) {
      if (empty) empty.hidden = false;
      setText(count, "0 steps");
      setText(progressText, "0 / 0");
      if (progressBar) {
        progressBar.max = 1;
        progressBar.value = 0;
      }
      return;
    }
    var counts = isObject(mission.counts) ? mission.counts : {};
    var steps = Number.isInteger(counts.steps) ? counts.steps : 0;
    var topLevel = Number.isInteger(counts.topLevelActions)
      ? counts.topLevelActions
      : 0;
    var verified = Number.isInteger(counts.verified) ? counts.verified : 0;
    setText(count, steps + " steps · " + topLevel + " top-level actions");
    setText(progressText, verified + " / " + steps);
    if (progressBar) {
      progressBar.max = Math.max(1, steps);
      progressBar.value = Math.min(verified, Math.max(1, steps));
    }
    var roots = Array.isArray(mission.tree) ? mission.tree : [];
    if (roots.length === 0) {
      if (empty) {
        empty.hidden = false;
        empty.textContent = mission.idle
          ? "No active run. Start a mission below, or inspect the last run."
          : mission.title
            ? "No action events recorded for this run yet."
            : "Waiting for run actions.";
      }
      return;
    }
    if (empty) empty.hidden = true;
    var frag = document.createDocumentFragment();
    for (var i = 0; i < roots.length; i++) frag.appendChild(goalNode(roots[i]));
    tree.appendChild(frag);
  }

  function renderTelemetry() {
    var telemetry =
      state.data && isObject(state.data.telemetry)
        ? state.data.telemetry
        : null;
    if (!telemetry) return;
    var model = telemetry.model
      ? telemetry.model + (telemetry.provider ? " · " + telemetry.provider : "")
      : "-";
    setValueWithTitle("tele-model", model);
    setValueWithTitle(
      "tele-avg",
      telemetry.avgLatencyMs == null
        ? "-"
        : Math.round(telemetry.avgLatencyMs) + " ms",
    );
    setValueWithTitle(
      "tele-p50",
      telemetry.p50LatencyMs == null
        ? "-"
        : Math.round(telemetry.p50LatencyMs) + " ms",
    );
    setValueWithTitle(
      "tele-verify",
      telemetry.verifyTotal > 0
        ? telemetry.verifyPassed +
            " / " +
            telemetry.verifyTotal +
            " (" +
            Math.round((telemetry.verifyPassRate || 0) * 100) +
            "%)"
        : "-",
    );
    setValueWithTitle(
      "tele-safety",
      telemetry.safetyMode === "yolo" ? "YOLO" : "STRICT",
    );
    setValueWithTitle("tele-steps", String(telemetry.steps || 0));
    setValueWithTitle("tele-events", String(telemetry.events || 0));
    setValueWithTitle("tele-queue", String(telemetry.queueDepth || 0));
  }

  function renderGame() {
    var status = el("game-status");
    var skills = el("game-skills");
    var stopSkill = el("game-skill-stop");
    var release = el("game-release");
    if (status) {
      status.textContent = state.gameAvailable
        ? "Game stream available"
        : "Game endpoints unavailable";
    }
    if (skills) {
      if (
        state.gameAvailable &&
        Array.isArray(state.gameSkills) &&
        state.gameSkills.length > 0
      ) {
        var names = [];
        for (var i = 0; i < state.gameSkills.length; i++) {
          var item = state.gameSkills[i];
          if (typeof item === "string") names.push(item);
          else if (isObject(item)) {
            names.push(
              shortStr(item.handle, 40) ||
                shortStr(item.name, 40) ||
                shortStr(item.id, 40) ||
                "skill",
            );
          }
        }
        skills.textContent = "Skills: " + names.join(", ");
      } else {
        skills.textContent = "";
      }
    }
    var disabled = !state.gameAvailable;
    var title = disabled
      ? "Game endpoints unavailable until /v1/game/skills answers"
      : "";
    if (stopSkill) {
      stopSkill.disabled = disabled;
      stopSkill.title = title;
    }
    if (release) {
      release.disabled = disabled;
      release.title = title;
    }
  }

  function renderControls() {
    var active =
      state.data && isObject(state.data.activeRun)
        ? state.data.activeRun
        : null;
    var pause = el("btn-pause");
    var stop = el("btn-stop");
    var steerInput = el("steer-input");
    var steerBtn = el("btn-steer");
    if (pause) {
      pause.disabled = !active;
      pause.textContent = active && active.paused === true ? "RESUME" : "PAUSE";
    }
    if (stop) stop.disabled = !active;
    if (steerInput) steerInput.disabled = !active;
    if (steerBtn) steerBtn.disabled = !active;
    var start = el("start-mission");
    if (start) start.disabled = state.submitting;
    setText(el("control-error"), state.controlError);
    renderGame();
  }

  function renderConfirm() {
    var card = el("confirm-card");
    if (!card) return;
    var pending =
      isObject(state.pendingConfirm) && !state.pendingConfirm.expired
        ? state.pendingConfirm
        : null;
    if (!pending) {
      card.hidden = true;
      state.confirmFocusedId = null;
      return;
    }
    card.hidden = false;
    var proposed = isObject(pending.proposed) ? pending.proposed : {};
    var command =
      shortStr(proposed.command, 500) ||
      shortStr(proposed.action, 120) ||
      JSON.stringify(proposed);
    setText(
      el("confirm-title"),
      shortStr(pending.label, 160) || "Approval needed",
    );
    setText(el("confirm-command"), command);
    var metaParts = [];
    if (pending.goal)
      metaParts.push("goal: " + String(pending.goal).slice(0, 160));
    if (pending.question)
      metaParts.push(String(pending.question).slice(0, 200));
    if (proposed.target != null)
      metaParts.push("target: " + String(proposed.target));
    if (proposed.action) metaParts.push("action: " + String(proposed.action));
    if (pending.confirmId) metaParts.push("id: " + String(pending.confirmId));
    setText(el("confirm-meta"), metaParts.join(" · "));
    var remainingMs =
      typeof pending.expiresAt === "number"
        ? pending.expiresAt - Date.now()
        : null;
    var ttl = el("confirm-ttl");
    var bar = el("confirm-bar");
    if (remainingMs !== null) {
      if (remainingMs <= 0) {
        setText(ttl, "EXPIRED");
      } else {
        setText(ttl, Math.ceil(remainingMs / 1000) + "s");
      }
      if (bar) {
        var total =
          typeof pending.askedAt === "number" &&
          pending.expiresAt > pending.askedAt
            ? pending.expiresAt - pending.askedAt
            : 15000;
        bar.value = Math.max(0, Math.min(100, (remainingMs / total) * 100));
      }
    } else {
      setText(ttl, "-");
    }
    setText(el("confirm-error"), state.confirmError);
    var allow = el("confirm-allow");
    var deny = el("confirm-deny");
    if (allow) allow.disabled = state.confirmBusy;
    if (deny) deny.disabled = state.confirmBusy;
    if (state.confirmFocusedId !== pending.confirmId && allow) {
      state.confirmFocusedId = pending.confirmId || "pending";
      try {
        allow.focus({ preventScroll: true });
      } catch (err) {
        /* focus is best-effort */
      }
    }
  }

  function buildFeedCard(item) {
    var card = document.createElement("article");
    card.className = "feed-item kind-" + (item.kind || "system");
    var meta = document.createElement("div");
    meta.className = "feed-meta";
    var tag = document.createElement("span");
    tag.className = "feed-tag";
    tag.textContent = item.tag || "EVENT";
    meta.appendChild(tag);
    var time = document.createElement("span");
    time.textContent = formatClock(item.at);
    meta.appendChild(time);
    if (item.model) {
      var model = document.createElement("span");
      model.className = "feed-model";
      model.textContent =
        item.model +
        (item.latencyMs != null
          ? " · " + Math.round(item.latencyMs) + " ms"
          : "");
      meta.appendChild(model);
    }
    card.appendChild(meta);
    if (item.text) {
      var text = document.createElement("p");
      text.className = "feed-text";
      text.textContent = item.text;
      card.appendChild(text);
    }
    if (item.code) {
      var code = document.createElement("pre");
      code.className = "feed-code";
      code.textContent = item.code;
      card.appendChild(code);
    }
    var row = document.createElement("div");
    row.className = "feed-row";
    if (item.verdict) {
      var verdict = document.createElement("span");
      verdict.className = "verdict " + (item.verdict.tone || "muted");
      verdict.textContent = item.verdict.label;
      row.appendChild(verdict);
    }
    if (item.stepIndex !== null && item.stepIndex !== undefined) {
      var step = document.createElement("span");
      step.textContent = "step " + item.stepIndex;
      row.appendChild(step);
    }
    if (item.subStep) {
      var sub = document.createElement("span");
      sub.textContent = "subStep: true";
      row.appendChild(sub);
    }
    if (item.point) {
      var pt = document.createElement("span");
      pt.textContent =
        "point " +
        item.point.x +
        "," +
        item.point.y +
        (item.point.nx != null
          ? " · norm " + item.point.nx + "," + item.point.ny
          : "");
      row.appendChild(pt);
    }
    if (row.childNodes.length > 0) card.appendChild(row);
    return card;
  }

  function renderFeed() {
    var list = el("feed-list");
    if (!list) return;
    var nearBottom =
      list.scrollHeight - list.scrollTop - list.clientHeight < 80;
    var items = [];
    for (var i = 0; i < state.events.length; i++) {
      var item = toFeedItem(state.events[i]);
      if (item) items.push(item);
    }
    var empty = el("feed-empty");
    if (empty) empty.hidden = items.length > 0;
    var frag = document.createDocumentFragment();
    for (var j = 0; j < items.length; j++) {
      frag.appendChild(buildFeedCard(items[j]));
    }
    list.replaceChildren();
    if (items.length === 0) {
      var placeholder = document.createElement("div");
      placeholder.className = "caption";
      placeholder.textContent = "Waiting for first planner event...";
      list.appendChild(placeholder);
    } else {
      list.appendChild(frag);
    }
    setText(
      el("feed-count"),
      items.length + (items.length === 1 ? " event" : " events"),
    );
    var mobile = isMobileViewport();
    var toggle = el("feed-toggle");
    if (toggle) {
      var canCollapse = mobile && items.length > 5;
      toggle.hidden = !canCollapse;
      toggle.textContent = state.feedExpanded
        ? "Show latest 5"
        : "Show all " + items.length;
      toggle.setAttribute(
        "aria-expanded",
        state.feedExpanded ? "true" : "false",
      );
    }
    list.classList.toggle("collapsed", mobile && !state.feedExpanded);
    if (nearBottom) list.scrollTop = list.scrollHeight;
  }

  function renderAll() {
    renderHeader();
    renderMission();
    renderTelemetry();
    renderFeed();
    renderControls();
    renderConfirm();
  }

  /* ── Overlay canvas + live screen frames ──────────────────────────────── */

  function updateOverlay(event) {
    var payload = isObject(event.payload) ? event.payload : {};
    var point = normPoint(payload);
    var box = normBox(payload);
    if (!point && box) {
      point = {
        nx: box.nx + box.nw / 2,
        ny: box.ny + box.nh / 2,
        x: 0,
        y: 0,
      };
    }
    if (point) {
      overlay.lastPoint = {
        nx: point.nx,
        ny: point.ny,
        at: Date.now(),
      };
      if (state.showRipples) {
        overlay.ripples.push({
          nx: point.nx,
          ny: point.ny,
          birth: Date.now(),
        });
        if (overlay.ripples.length > 12) overlay.ripples.shift();
      }
    }
    if (box) overlay.lastBox = box;
    if (shortStr(payload.chord, 40) || shortStr(payload.text, 24)) {
      overlay.lastKey = {
        label: shortStr(payload.chord, 40) || shortStr(payload.text, 24),
        at: Date.now(),
      };
    }
  }

  function primeOverlayFromEvents() {
    for (var i = state.events.length - 1; i >= 0; i--) {
      var event = state.events[i];
      if (event && event.type === "action.executed") {
        var payload = isObject(event.payload) ? event.payload : {};
        var point = normPoint(payload);
        var box = normBox(payload);
        if (point) {
          overlay.lastPoint = { nx: point.nx, ny: point.ny, at: 0 };
        } else if (box) {
          overlay.lastPoint = {
            nx: box.nx + box.nw / 2,
            ny: box.ny + box.nh / 2,
            at: 0,
          };
        }
        if (box) overlay.lastBox = box;
        break;
      }
    }
  }

  function drawCanvas() {
    var canvas = el("screen-canvas");
    if (!canvas) return;
    var ctx = canvas.getContext("2d");
    if (!ctx) return;
    var w = canvas.width;
    var h = canvas.height;
    ctx.clearRect(0, 0, w, h);
    if (overlay.frame) {
      ctx.drawImage(overlay.frame, 0, 0, w, h);
    } else {
      ctx.fillStyle = "#0a0f15";
      ctx.fillRect(0, 0, w, h);
      ctx.fillStyle = "#9FB2C4";
      ctx.font = "16px ui-monospace, monospace";
      ctx.textAlign = "center";
      ctx.fillText(
        state.screenError
          ? "Live screen unavailable"
          : "Waiting for screen frame...",
        w / 2,
        h / 2,
      );
      ctx.textAlign = "start";
    }
    var now = Date.now();
    if (state.showGrid) {
      ctx.strokeStyle = "rgba(56, 217, 238, 0.22)";
      ctx.lineWidth = 1;
      ctx.font = "11px ui-monospace, monospace";
      ctx.fillStyle = "rgba(232, 242, 250, 0.8)";
      for (var gx = 0; gx <= 10; gx++) {
        var x = Math.round((gx / 10) * w) + 0.5;
        ctx.beginPath();
        ctx.moveTo(x, 0);
        ctx.lineTo(x, h);
        ctx.stroke();
        if (gx > 0 && gx < 10) ctx.fillText(String(gx * 100), x + 3, 13);
      }
      for (var gy = 0; gy <= 10; gy++) {
        var y = Math.round((gy / 10) * h) + 0.5;
        ctx.beginPath();
        ctx.moveTo(0, y);
        ctx.lineTo(w, y);
        ctx.stroke();
        if (gy > 0 && gy < 10) ctx.fillText(String(gy * 100), 3, y - 3);
      }
    }
    if (
      state.showBoxes &&
      overlay.lastBox &&
      (reducedMotion ||
        now - (overlay.lastPoint ? overlay.lastPoint.at : 0) < 5200)
    ) {
      var b = overlay.lastBox;
      var bx = (b.nx / 1000) * w;
      var by = (b.ny / 1000) * h;
      var bw = (b.nw / 1000) * w;
      var bh = (b.nh / 1000) * h;
      ctx.strokeStyle = "#38D9EE";
      ctx.lineWidth = 2;
      ctx.strokeRect(bx, by, bw, bh);
      ctx.fillStyle = "rgba(56, 217, 238, 0.85)";
      ctx.fillRect(
        bx,
        Math.max(0, by - 14),
        Math.min(120, Math.max(24, bw)),
        14,
      );
      ctx.fillStyle = "#070B10";
      ctx.font = "10px ui-monospace, monospace";
      ctx.fillText("TARGET", bx + 4, Math.max(10, by - 3));
    }
    if (overlay.lastPoint && overlay.lastPoint.nx != null) {
      var px = (overlay.lastPoint.nx / 1000) * w;
      var py = (overlay.lastPoint.ny / 1000) * h;
      ctx.strokeStyle = "#F6C453";
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(px - 12, py);
      ctx.lineTo(px + 12, py);
      ctx.moveTo(px, py - 12);
      ctx.lineTo(px, py + 12);
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(px, py, 16, 0, Math.PI * 2);
      ctx.stroke();
    }
    if (state.showRipples && overlay.ripples.length > 0) {
      var alive = [];
      for (var i = 0; i < overlay.ripples.length; i++) {
        var ripple = overlay.ripples[i];
        var age = now - ripple.birth;
        if (age > 900) continue;
        alive.push(ripple);
        var progress = age / 900;
        var rx = (ripple.nx / 1000) * w;
        var ry = (ripple.ny / 1000) * h;
        ctx.strokeStyle =
          "rgba(56, 217, 238, " + (1 - progress).toFixed(3) + ")";
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(rx, ry, 8 + progress * 36, 0, Math.PI * 2);
        ctx.stroke();
      }
      overlay.ripples = alive;
    }
    if (overlay.lastKey && (reducedMotion || now - overlay.lastKey.at < 2600)) {
      var label = overlay.lastKey.label;
      ctx.font = "12px ui-monospace, monospace";
      var tw = ctx.measureText(label).width + 18;
      ctx.fillStyle = "rgba(12, 19, 27, 0.9)";
      ctx.strokeStyle = "#38D9EE";
      ctx.lineWidth = 1;
      ctx.strokeRect(12, h - 36, tw, 24);
      ctx.fillRect(12, h - 36, tw, 24);
      ctx.fillStyle = "#E8F2FA";
      ctx.fillText(label, 21, h - 20);
    }
  }

  function animationLoop() {
    if (!document.hidden) drawCanvas();
    if (typeof window.requestAnimationFrame === "function" && !reducedMotion) {
      window.requestAnimationFrame(animationLoop);
    }
  }

  function setScreenError(message) {
    state.screenError = message || "";
    var node = el("screen-error");
    if (node) {
      node.hidden = !state.screenError;
      node.textContent = state.screenError
        ? "Live screen unavailable: " + state.screenError
        : "";
    }
  }

  function applyFrame(bitmap, width, height) {
    overlay.frame = bitmap;
    overlay.lastFrameAt = Date.now();
    var canvas = el("screen-canvas");
    if (canvas && width > 0 && height > 0) {
      if (canvas.width !== width || canvas.height !== height) {
        canvas.width = width;
        canvas.height = height;
      }
    }
    state.frameSize = width > 0 && height > 0 ? width + "×" + height : "";
    var meta = el("viewport-meta");
    if (meta) {
      meta.textContent =
        (state.frameSize ? state.frameSize + " · " : "") +
        "/v1/desk/screen.jpg";
    }
    setScreenError("");
    drawCanvas();
  }

  async function loadFrame() {
    if (state.frameBusy || document.hidden || state.authRequired) return;
    state.frameBusy = true;
    try {
      var response = await fetch("/v1/desk/screen.jpg?t=" + Date.now(), {
        credentials: "same-origin",
        cache: "no-store",
      });
      if (response.status === 401) {
        showLogin(true);
        return;
      }
      if (!response.ok) {
        var payload = {};
        try {
          payload = await response.json();
        } catch (err) {
          payload = {};
        }
        setScreenError(
          (isObject(payload) && (payload.reason || payload.error)) ||
            "HTTP " + response.status,
        );
        return;
      }
      var blob = await response.blob();
      if (typeof createImageBitmap === "function") {
        var bitmap = await createImageBitmap(blob);
        applyFrame(bitmap, bitmap.width, bitmap.height);
      } else {
        var url = URL.createObjectURL(blob);
        var image = new Image();
        image.onload = function () {
          applyFrame(image, image.naturalWidth, image.naturalHeight);
          URL.revokeObjectURL(url);
        };
        image.onerror = function () {
          setScreenError("frame_decode_failed");
          URL.revokeObjectURL(url);
        };
        image.src = url;
      }
    } catch (err) {
      setScreenError("screen_unreachable");
    } finally {
      state.frameBusy = false;
    }
  }

  function frameTick() {
    if (document.hidden || state.authRequired) return;
    var active = state.data && isObject(state.data.activeRun);
    var interval = active ? FRAME_ACTIVE_MS : FRAME_IDLE_MS;
    var now = Date.now();
    if (now - state.lastFrameAt >= interval) {
      state.lastFrameAt = now;
      void loadFrame();
    }
  }

  /* ── Controls ──────────────────────────────────────────────────────────── */

  async function postJson(path, body) {
    return fetch(path, {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body || {}),
    });
  }

  async function readJson(response) {
    try {
      return await response.json();
    } catch (err) {
      return {};
    }
  }

  async function probeGame() {
    if (state.authRequired) return;
    try {
      var response = await fetch("/v1/game/skills", {
        credentials: "same-origin",
        cache: "no-store",
      });
      if (response.status === 404) {
        state.gameAvailable = false;
        state.gameSkills = [];
      } else if (response.ok) {
        var data = await readJson(response);
        state.gameAvailable = true;
        if (Array.isArray(data)) state.gameSkills = data;
        else if (isObject(data) && Array.isArray(data.skills)) {
          state.gameSkills = data.skills;
        } else if (isObject(data) && Array.isArray(data.handles)) {
          state.gameSkills = data.handles;
        } else {
          state.gameSkills = [];
        }
      } else {
        state.gameAvailable = false;
        state.gameSkills = [];
      }
    } catch (err) {
      state.gameAvailable = false;
      state.gameSkills = [];
    }
    renderGame();
  }

  async function gameAction(path) {
    state.controlError = "";
    try {
      var response = await postJson(path, {});
      if (response.status === 404) {
        state.gameAvailable = false;
        state.controlError = "Game endpoint is not installed yet.";
        renderControls();
        return false;
      }
      if (response.status === 401) {
        showLogin(true);
        return false;
      }
      var payload = await readJson(response);
      if (!response.ok) {
        state.controlError = refusalText(
          payload,
          "Game action refused (" + response.status + ").",
        );
        renderControls();
        return false;
      }
      renderControls();
      scheduleRefresh();
      return true;
    } catch (err) {
      state.controlError = "Controller unreachable.";
      renderControls();
      return false;
    }
  }

  async function releaseHeldKeys() {
    try {
      var response = await postJson("/v1/game/release", {});
      if (response.status === 404) state.gameAvailable = false;
    } catch (err) {
      /* best-effort panic release after stop */
    }
    renderControls();
  }

  async function runControl(mode) {
    if (state.controlBusy) return;
    state.controlBusy = true;
    state.controlError = "";
    renderControls();
    try {
      var response = await postJson("/v1/goals", {
        text: "",
        mode: mode,
        source: "cockpit",
      });
      if (response.status === 401) {
        showLogin(true);
        return;
      }
      var payload = await readJson(response);
      if (!response.ok && response.status !== 202) {
        state.controlError = refusalText(
          payload,
          "Could not " + mode + " the run (" + response.status + ").",
        );
      } else {
        state.controlError = "";
        if (mode === "stop") await releaseHeldKeys();
        await fetchState();
      }
    } catch (err) {
      state.controlError = "Controller unreachable.";
    } finally {
      state.controlBusy = false;
      renderControls();
    }
  }

  async function handleMissionSubmit(event) {
    event.preventDefault();
    if (state.submitting) return;
    var input = el("goal-input");
    var text = input ? input.value.trim() : "";
    state.controlError = "";
    if (!text) {
      state.controlError = "Enter a mission goal first.";
      renderControls();
      return;
    }
    state.submitting = true;
    renderControls();
    try {
      var response = await postJson("/v1/goals", {
        text: text,
        mode: "new",
        source: "cockpit",
      });
      if (response.status === 401) {
        showLogin(true);
        return;
      }
      var payload = await readJson(response);
      if (!response.ok && response.status !== 202) {
        state.controlError = refusalText(
          payload,
          "Could not start the mission (" + response.status + ").",
        );
      } else {
        if (input) input.value = "";
        state.controlError =
          response.status === 202
            ? "Queued behind the active run (position " +
              String(payload.position || "?") +
              ")."
            : "";
        await fetchState();
      }
    } catch (err) {
      state.controlError = "Controller unreachable.";
    } finally {
      state.submitting = false;
      renderControls();
    }
  }

  async function handleSteerSubmit(event) {
    event.preventDefault();
    var input = el("steer-input");
    var text = input ? input.value.trim() : "";
    if (!text) {
      state.controlError = "Enter a steer instruction first.";
      renderControls();
      return;
    }
    state.controlError = "";
    try {
      var response = await postJson("/v1/goals", {
        text: text,
        mode: "steer",
        source: "cockpit",
      });
      if (response.status === 401) {
        showLogin(true);
        return;
      }
      var payload = await readJson(response);
      if (!response.ok) {
        state.controlError = refusalText(
          payload,
          "Steer refused (" + response.status + ").",
        );
      } else {
        if (input) input.value = "";
        state.controlError = "";
        scheduleRefresh();
      }
    } catch (err) {
      state.controlError = "Controller unreachable.";
    }
    renderControls();
  }

  async function handleConfirm(decision) {
    var pending = state.pendingConfirm;
    if (!pending || !pending.confirmId || state.confirmBusy) return;
    state.confirmBusy = true;
    state.confirmError = "";
    renderConfirm();
    try {
      var response = await postJson("/v1/confirm", {
        confirmId: pending.confirmId,
        decision: decision,
      });
      if (response.status === 401) {
        showLogin(true);
        return;
      }
      var payload = await readJson(response);
      if (!response.ok) {
        state.confirmError = refusalText(
          payload,
          "Approval refused (" + response.status + ").",
        );
        scheduleRefresh();
      } else {
        state.confirmError = "";
        state.pendingConfirm = null;
        await fetchState();
      }
    } catch (err) {
      state.confirmError = "Controller unreachable.";
    } finally {
      state.confirmBusy = false;
      renderConfirm();
    }
  }

  async function handleLoginSubmit(event) {
    event.preventDefault();
    var input = el("token-input");
    var token = input ? input.value.trim() : "";
    state.loginError = "";
    if (!token) {
      state.loginError = "Enter the daemon token.";
      renderLogin();
      return;
    }
    try {
      var response = await postJson("/v1/session", { token: token });
      if (!response.ok) {
        state.loginError =
          response.status === 401
            ? "Token rejected. Check the daemon token and try again."
            : "Sign-in failed (" + response.status + ").";
        renderLogin();
        return;
      }
      if (input) input.value = "";
      state.loginError = "";
      showLogin(false);
      await fetchState();
    } catch (err) {
      state.loginError = "Controller unreachable.";
      renderLogin();
    }
  }

  function setToggle(id, key) {
    var button = el(id);
    if (!button) return;
    button.addEventListener("click", function () {
      state[key] = !state[key];
      button.setAttribute("aria-pressed", state[key] ? "true" : "false");
      drawCanvas();
    });
  }

  function init() {
    loadTheme();
    var loginForm = el("login-form");
    if (loginForm) loginForm.addEventListener("submit", handleLoginSubmit);
    var missionForm = el("mission-form");
    if (missionForm)
      missionForm.addEventListener("submit", handleMissionSubmit);
    var steerForm = el("steer-form");
    if (steerForm) steerForm.addEventListener("submit", handleSteerSubmit);
    var pause = el("btn-pause");
    if (pause) {
      pause.addEventListener("click", function () {
        var active =
          state.data && isObject(state.data.activeRun)
            ? state.data.activeRun
            : null;
        if (!active) return;
        void runControl(active.paused === true ? "resume" : "pause");
      });
    }
    var stop = el("btn-stop");
    if (stop)
      stop.addEventListener("click", function () {
        void runControl("stop");
      });
    var allow = el("confirm-allow");
    if (allow)
      allow.addEventListener("click", function () {
        void handleConfirm("allow");
      });
    var deny = el("confirm-deny");
    if (deny)
      deny.addEventListener("click", function () {
        void handleConfirm("deny");
      });
    var themeToggle = el("theme-toggle");
    if (themeToggle) {
      themeToggle.addEventListener("click", function () {
        var current = document.documentElement.getAttribute("data-theme");
        applyTheme(current === "light" ? "dark" : "light");
      });
    }
    var skillStop = el("game-skill-stop");
    if (skillStop) {
      skillStop.addEventListener("click", function () {
        void gameAction("/v1/game/skill/stop");
      });
    }
    var release = el("game-release");
    if (release) {
      release.addEventListener("click", function () {
        void gameAction("/v1/game/release");
      });
    }
    setToggle("toggle-grid", "showGrid");
    setToggle("toggle-boxes", "showBoxes");
    setToggle("toggle-ripples", "showRipples");
    var feedToggle = el("feed-toggle");
    if (feedToggle) {
      feedToggle.addEventListener("click", function () {
        state.feedExpanded = !state.feedExpanded;
        renderFeed();
      });
    }
    var feedResizeTimer = null;
    window.addEventListener("resize", function () {
      clearTimeout(feedResizeTimer);
      feedResizeTimer = setTimeout(renderFeed, 150);
    });
    document.addEventListener("keydown", function (event) {
      if (event.key === "Escape" && state.pendingConfirm) {
        event.preventDefault();
        void handleConfirm("deny");
      }
    });
    document.addEventListener("visibilitychange", function () {
      if (document.visibilityState === "visible" && !state.authRequired) {
        void fetchState();
        state.lastFrameAt = 0;
      }
    });
    setInterval(frameTick, 100);
    setInterval(function () {
      if (!document.hidden && !state.authRequired) void fetchState();
    }, STATE_POLL_MS);
    setInterval(function () {
      void probeGame();
    }, GAME_PROBE_MS);
    setInterval(function () {
      if (state.pendingConfirm) renderConfirm();
    }, 500);
    if (reducedMotion) setInterval(drawCanvas, 500);
    else animationLoop();
    renderAll();
    void fetchState();
    void probeGame();
  }

  if (typeof document !== "undefined") init();
})();
