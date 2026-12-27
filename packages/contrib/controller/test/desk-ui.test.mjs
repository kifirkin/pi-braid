import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
  MAX_CHAT_MESSAGES,
  MAX_EVENTS,
  createInitialState,
  reduce,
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
  formatModeHint,
  formatComposerPlaceholder,
  formatVoiceStatusLabel,
  formatVoiceAge,
} from "../desk/reducer.mjs";

const readDesk = (name) =>
  readFileSync(new URL(`../desk/${name}`, import.meta.url), "utf8");

const html = readDesk("index.html");
const css = readDesk("style.css");
const appJs = readDesk("app.js");
const designMd = readDesk("DESIGN.md");

test("run.started is idempotent for the same runId and snapshot steps survive replays", () => {
  let state = createInitialState();
  state = reduce(state, {
    type: "snapshot",
    snapshot: {
      eventsCursor: { lastSeq: 5, oldestSeq: 1 },
      queue: [],
      activeRun: {
        runId: "run-1",
        goal: "Open Calculator and compute 12+30",
        source: "desk",
        startedAt: 1000,
        status: "running",
        reason: null,
        paused: false,
        steps: 3,
        lastAction: "click_element: Equals",
        pending: null,
        question: null,
        auditPath: null,
      },
    },
  });
  assert.equal(state.activeRun.steps, 3);

  state = reduce(state, {
    type: "event",
    envelope: {
      v: 1,
      seq: 6,
      at: 2000,
      runId: "run-1",
      type: "run.started",
      payload: { runId: "run-1", goal: "Open Calculator and compute 12+30" },
    },
  });
  assert.equal(state.activeRun.runId, "run-1");
  assert.equal(state.activeRun.steps, 3);
  assert.equal(state.activeRun.lastAction, "click_element: Equals");
  assert.equal(state.activeRun.startedAt, 1000);
  assert.equal(state.activeRun.status, "running");

  state = reduce(state, {
    type: "event",
    envelope: {
      v: 1,
      seq: 7,
      at: 2100,
      runId: "run-2",
      type: "run.started",
      payload: { runId: "run-2", goal: "open Settings", source: "voice" },
    },
  });
  assert.equal(state.activeRun.runId, "run-2");
  assert.equal(state.activeRun.steps, 0);
  assert.equal(state.activeRun.lastAction, null);
  assert.equal(state.activeRun.startedAt, 2100);
});

test("run.stopped and run.settled keep a bounded lastRun summary", () => {
  let state = createInitialState();
  state = reduce(state, {
    type: "snapshot",
    snapshot: {
      eventsCursor: { lastSeq: 1, oldestSeq: 1 },
      queue: [],
      activeRun: {
        runId: "run-7",
        goal: "open Settings",
        status: "running",
        paused: false,
        steps: 4,
        lastAction: "click_element: General",
        startedAt: 100,
      },
    },
  });
  state = reduce(state, {
    type: "event",
    envelope: {
      v: 1,
      seq: 2,
      at: 200,
      runId: "run-7",
      type: "run.stopped",
      payload: { runId: "run-7", reason: "owner_stop" },
    },
  });
  assert.equal(state.activeRun.status, "stopped_by_owner");
  assert.equal(state.activeRun.reason, "owner_stop");
  assert.equal(state.lastRun.goal, "open Settings");
  assert.equal(state.lastRun.status, "stopped_by_owner");
  assert.equal(state.lastRun.reason, "owner_stop");
  assert.equal(state.lastRun.steps, 4);
  assert.equal(state.lastRun.lastAction, "click_element: General");
  assert.equal(state.lastRun.at, 200);

  state = reduce(state, {
    type: "event",
    envelope: {
      v: 1,
      seq: 3,
      at: 300,
      runId: "run-7",
      type: "run.settled",
      payload: { runId: "run-7", status: "stopped_by_owner" },
    },
  });
  assert.equal(state.activeRun, null);
  assert.equal(state.lastRun.goal, "open Settings");
  assert.equal(state.lastRun.steps, 4);
  assert.equal(state.lastRun.lastAction, "click_element: General");
  assert.equal(state.lastRun.reason, "owner_stop");

  const before = state.lastRun;
  state = reduce(state, {
    type: "event",
    envelope: {
      v: 1,
      seq: 4,
      at: 400,
      runId: null,
      type: "run.stopped",
      payload: {},
    },
  });
  assert.equal(state.activeRun, null);
  assert.deepEqual(state.lastRun, before);
});

test("run.settled falls back to payload goal and keeps the prior step count", () => {
  let state = createInitialState();
  state = reduce(state, {
    type: "snapshot",
    snapshot: {
      eventsCursor: { lastSeq: 1, oldestSeq: 1 },
      queue: [],
      activeRun: {
        runId: "run-8",
        goal: "close the window",
        status: "running",
        paused: false,
        steps: 2,
        lastAction: "key_press: Escape",
      },
    },
  });
  state = reduce(state, {
    type: "event",
    envelope: {
      v: 1,
      seq: 2,
      at: 500,
      runId: "run-8",
      type: "run.settled",
      payload: { runId: "run-8", goal: "close the window", status: "done" },
    },
  });
  assert.equal(state.activeRun, null);
  assert.equal(state.lastRun.status, "done");
  assert.equal(state.lastRun.reason, null);
  assert.equal(state.lastRun.steps, 2);
  assert.equal(state.lastRun.lastAction, "key_press: Escape");
  assert.equal(state.lastRun.goal, "close the window");
  assert.equal(state.lastRun.at, 500);
});

test("authRequired follows 401 and cleared snapshot, and pausing drives control labels", () => {
  let state = createInitialState();
  assert.equal(state.authRequired, false);
  state = reduce(state, { type: "auth.required" });
  assert.equal(state.authRequired, true);
  state = reduce(state, { type: "auth.clear" });
  assert.equal(state.authRequired, false);
  state = reduce(state, { type: "auth.required" });
  state = reduce(state, { type: "login" });
  assert.equal(state.authRequired, false);

  state = reduce(state, { type: "auth.required" });
  state = reduce(state, {
    type: "snapshot",
    snapshot: {
      eventsCursor: { lastSeq: 2, oldestSeq: 1 },
      queue: [],
      activeRun: {
        runId: "run-9",
        goal: "x",
        status: "running",
        paused: false,
        steps: 1,
        lastAction: "click",
      },
    },
  });
  assert.equal(state.authRequired, false);
  assert.equal(formatRunControlLabel(state.activeRun), "Pause");
  assert.equal(formatRunStatus(state.activeRun), "Running");

  state = reduce(state, {
    type: "event",
    envelope: {
      v: 1,
      seq: 3,
      at: 10,
      runId: "run-9",
      type: "run.paused",
      payload: { runId: "run-9" },
    },
  });
  assert.equal(state.activeRun.paused, true);
  assert.equal(formatRunControlLabel(state.activeRun), "Resume");
  assert.equal(formatRunStatus(state.activeRun), "Paused");

  state = reduce(state, {
    type: "event",
    envelope: {
      v: 1,
      seq: 4,
      at: 20,
      runId: "run-9",
      type: "run.resumed",
      payload: { runId: "run-9" },
    },
  });
  assert.equal(state.activeRun.paused, false);
  assert.equal(formatRunControlLabel(state.activeRun), "Pause");
  assert.equal(formatRunStatus(state.activeRun), "Running");
});

test("queue normalization, chat dedup and bounds stay intact", () => {
  let state = createInitialState();
  state = reduce(state, {
    type: "snapshot",
    snapshot: {
      eventsCursor: { lastSeq: 1, oldestSeq: 1 },
      queue: [
        { position: 1, goal: "queued goal", source: "desk" },
        null,
        { goal: "no position" },
      ],
      chat: {
        messages: [
          { id: "m1", role: "user", kind: "goal", text: "hello", at: 10 },
          {
            id: "m2",
            role: "assistant",
            kind: "reply",
            text: "<b>not markup</b>",
            at: 11,
          },
          { id: "m2", role: "assistant", kind: "reply", text: "dup", at: 12 },
        ],
      },
    },
  });
  assert.equal(state.queue.length, 2);
  assert.equal(state.queue[0].position, 1);
  assert.equal(state.queue[1].position, 2);
  assert.deepEqual(
    state.chat.map((message) => message.id),
    ["m1", "m2"],
  );
  assert.equal(state.chat[1].text, "<b>not markup</b>");

  state = reduce(state, {
    type: "event",
    envelope: {
      v: 1,
      seq: 2,
      at: 101,
      runId: null,
      type: "chat.message",
      payload: {
        id: "m3",
        role: "assistant",
        kind: "reply",
        text: "live",
        at: 13,
      },
    },
  });
  state = reduce(state, {
    type: "event",
    envelope: {
      v: 1,
      seq: 3,
      at: 102,
      runId: null,
      type: "chat.message",
      payload: {
        id: "m3",
        role: "assistant",
        kind: "reply",
        text: "live",
        at: 13,
      },
    },
  });
  assert.deepEqual(
    state.chat.map((message) => message.id),
    ["m1", "m2", "m3"],
  );

  state = reduce(state, {
    type: "chat.pending",
    message: {
      id: "pending-1",
      role: "user",
      kind: "pending",
      text: "optimistic",
      at: 14,
    },
  });
  assert.equal(state.chat.length, 4);
  assert.equal(state.chat[3].pending, true);
  state = reduce(state, {
    type: "event",
    envelope: {
      v: 1,
      seq: 4,
      at: 103,
      runId: null,
      type: "chat.message",
      payload: {
        id: "m4",
        role: "user",
        kind: "chat",
        text: "optimistic",
        at: 15,
      },
    },
  });
  assert.equal(state.chat.length, 4);
  assert.equal(state.chat[3].id, "m4");
  assert.equal(state.chat[3].pending, undefined);

  state = reduce(state, { type: "chat.clear-pending" });
  for (let i = 0; i < MAX_CHAT_MESSAGES + 5; i++) {
    state = reduce(state, {
      type: "event",
      envelope: {
        v: 1,
        seq: 10 + i,
        at: 200 + i,
        runId: null,
        type: "chat.message",
        payload: {
          id: `x${i}`,
          role: i % 2 === 0 ? "user" : "assistant",
          kind: "reply",
          text: `t${i}`,
          at: 200 + i,
        },
      },
    });
  }
  assert.equal(state.chat.length, MAX_CHAT_MESSAGES);
  assert.equal(state.chat.at(-1).id, `x${MAX_CHAT_MESSAGES + 4}`);

  for (let i = 0; i < MAX_EVENTS + 5; i++) {
    state = reduce(state, {
      type: "event",
      envelope: {
        v: 1,
        seq: 500 + i,
        at: 500 + i,
        runId: null,
        type: "tick",
        payload: { i },
      },
    });
  }
  assert.equal(state.events.length, MAX_EVENTS);
});

test("presenter helpers turn statuses, reasons, events and approvals into readable text", () => {
  assert.equal(humanizeReason("owner_stop"), "Stopped by you");
  assert.equal(humanizeReason("no_progress"), "Stopped: no visible progress");
  assert.equal(humanizeReason("done"), "Finished");
  const unknownReason = humanizeReason("brand_new_reason_code");
  assert.equal(unknownReason.includes("_"), false);
  assert.ok(unknownReason.length > 0);
  assert.equal(humanizeReason(null), "");
  assert.equal(humanizeStatus("done"), "Finished");
  assert.equal(humanizeStatus("stopped_by_owner"), "Stopped by you");
  assert.equal(humanizeStatus("awaiting_confirmation"), "Needs approval");
  assert.equal(
    formatRunStatus({ status: "awaiting_confirmation" }),
    "Needs approval",
  );
  assert.equal(formatRunStatus(null), "Idle");

  assert.equal(
    formatLastResult({
      status: "stopped_by_owner",
      reason: "owner_stop",
      goal: "open Settings",
    }),
    "Stopped by you - open Settings",
  );
  assert.equal(
    formatLastResult({ status: "done", goal: "open Settings" }),
    "Finished - open Settings",
  );
  assert.equal(
    formatLastResult({
      status: "stopped_by_owner",
      reason: "no_progress",
      goal: "open Settings",
    }),
    "Stopped: no visible progress - open Settings",
  );
  assert.doesNotMatch(
    formatLastResult({
      status: "stopped_by_owner",
      reason: "owner_stop",
      goal: "open Settings",
    }),
    /owner_stop/,
  );

  assert.equal(
    describeEventSummary({
      type: "run.started",
      payload: { goal: "open Settings" },
    }),
    "Task started: open Settings",
  );
  assert.equal(
    describeEventSummary({
      type: "run.queued",
      payload: { goal: "later", position: 2 },
    }),
    "Queued: later (#2)",
  );
  assert.equal(describeEventSummary({ type: "run.paused" }), "Run paused");
  assert.equal(describeEventSummary({ type: "run.resumed" }), "Run resumed");
  assert.equal(describeEventSummary({ type: "run.stopped" }), "Stop requested");
  assert.equal(
    describeEventSummary({ type: "run.settled", payload: { status: "done" } }),
    "Task finished: Finished",
  );
  assert.equal(
    describeEventSummary({ type: "run.interrupted" }),
    "Run interrupted",
  );
  assert.equal(
    describeEventSummary({ type: "confirm.requested" }),
    "Approval requested",
  );
  assert.equal(
    describeEventSummary({ type: "confirm.resolved", payload: { ok: true } }),
    "Approval answered: allowed",
  );
  assert.equal(
    describeEventSummary({
      type: "confirm.resolved",
      payload: { decision: "deny" },
    }),
    "Approval answered: denied",
  );
  assert.equal(
    describeEventSummary({ type: "confirm.expired" }),
    "Approval expired",
  );
  assert.equal(
    describeEventSummary({ type: "daemon.started" }),
    "Daemon started",
  );
  assert.equal(
    describeEventSummary({ type: "daemon.stopping" }),
    "Daemon stopping",
  );
  assert.equal(describeEventSummary({ type: "custom.thing" }), "Custom thing");
  assert.equal(eventTone({ type: "run.started" }), "ok");
  assert.equal(eventTone({ type: "confirm.requested" }), "warn");
  assert.equal(
    eventTone({ type: "run.settled", payload: { status: "done" } }),
    "ok",
  );
  assert.equal(eventTone({ type: "custom.thing" }), "neutral");

  assert.equal(shortRunId("run-1042-abcdef"), "run-1042-a");
  assert.equal(
    formatConfirmSummary({
      proposed: { action: "click_element", target: "e1" },
      label: "Save",
    }),
    "Click on e1 (Save)",
  );
  assert.equal(
    formatConfirmSummary({
      proposed: { action: "click_element", target: "Calculator Equals button" },
      label: "Click Equals",
    }),
    "Click on Calculator Equals button",
  );
  assert.doesNotMatch(
    formatConfirmSummary({
      proposed: { action: "type_text", target: "e1", text: "hello" },
    }),
    /[{}]/,
  );
  assert.match(formatModeHint("chat"), /never touches your Mac/);
  assert.match(formatComposerPlaceholder("new"), /Describe what to do/);
  assert.equal(formatMessageTag({ kind: "reply" }), "");
  assert.equal(formatMessageTag({ kind: "goal" }), "Task");
  assert.equal(formatMessageTag({ kind: "steer" }), "Steer");
  assert.equal(formatMessageTag({ kind: "control" }), "Control");
});

test("Desk markup keeps one composer, CSP-safe script and required element IDs", () => {
  const forms = [...html.matchAll(/<form\b[^>]*\bid="([^"]+)"/g)].map(
    (match) => match[1],
  );
  assert.deepEqual(forms.sort(), ["chat-form", "login-form"]);
  assert.equal(html.includes("goal-form"), false);
  assert.equal(html.includes("goal-input"), false);
  assert.equal(html.includes("composer-panel"), false);
  assert.equal(html.includes("mode-select"), false);

  assert.doesNotMatch(html, /\sstyle\s*=/i);
  assert.doesNotMatch(html, /\son[a-z]+\s*=/i);
  assert.doesNotMatch(appJs, /\.style\b/);
  assert.doesNotMatch(appJs, /\.innerHTML\s*=/);
  assert.doesNotMatch(appJs, /\.outerHTML\s*=/);
  assert.doesNotMatch(html, /visually-hidden/);
  assert.doesNotMatch(css, /visually-hidden/);
  const denyTag = html.match(/<button\b[^>]*\bid="confirm-deny"[^>]*>/);
  assert.ok(denyTag);
  assert.match(denyTag[0], /button-secondary/);
  assert.doesNotMatch(denyTag[0], /button-danger/);
  assert.match(
    css,
    /\.mode-button\[aria-pressed="true"\]\s*\{[^}]*background:\s*var\(--primary\);[^}]*color:\s*var\(--on-primary\);/,
  );

  const scripts = [...html.matchAll(/<script\b[^>]*>/g)].map(
    (match) => match[0],
  );
  assert.equal(scripts.length, 1);
  for (const tag of scripts) {
    assert.match(tag, /\bsrc="\/app\.js"/);
    assert.doesNotMatch(tag, /<script[^>]*>[\s\S]*<\/script>/);
  }
  assert.match(html, /src="\/app\.js"/);
  assert.match(html, /href="\/style\.css"/);
  assert.match(html, /Controller Desk/);

  const requiredIds = [
    "login-panel",
    "login-form",
    "token-input",
    "login-error",
    "workspace",
    "connection-pill",
    "run-status-pill",
    "queue-pill",
    "voice-pill",
    "chat-count",
    "chat-messages",
    "chat-empty",
    "inspector",
    "live-run-state",
    "live-goal",
    "live-steps",
    "live-action",
    "live-result",
    "last-run-section",
    "last-run-status",
    "last-run-reason",
    "last-run-steps",
    "last-run-question",
    "voice-section",
    "voice-heading",
    "voice-card-status",
    "voice-heard",
    "voice-said",
    "voice-goal",
    "voice-steps",
    "voice-toggle",
    "voice-error",
    "queue-list",
    "event-list",
    "confirm-card",
    "confirm-summary",
    "confirm-details",
    "confirm-expiry",
    "confirm-allow",
    "confirm-deny",
    "confirm-error",
    "run-card",
    "run-card-status",
    "run-card-goal",
    "run-card-meta",
    "run-pause",
    "run-stop",
    "run-error",
    "chat-form",
    "chat-input",
    "chat-send",
    "chat-mode",
    "mode-hint",
    "chat-error",
  ];
  for (const id of requiredIds) {
    assert.match(html, new RegExp(`\\bid="${id}"`), `missing element #${id}`);
  }

  const chatMessagesTag = html.match(/<ol\b[^>]*\bid="chat-messages"[^>]*>/);
  assert.ok(chatMessagesTag);
  assert.match(chatMessagesTag[0], /\brole="log"/);
  assert.match(chatMessagesTag[0], /\baria-live="polite"/);

  const textareaTag = html.match(/<textarea\b[^>]*\bid="chat-input"[^>]*>/);
  assert.ok(textareaTag);
  assert.match(textareaTag[0], /\brows="1"/);
  assert.match(textareaTag[0], /\bmaxlength="4000"/);
  assert.match(textareaTag[0], /\baria-label="Message to controller"/);

  const hiddenModeTag = html.match(/<input\b[^>]*\bid="chat-mode"[^>]*>/);
  assert.ok(hiddenModeTag);
  assert.match(hiddenModeTag[0], /\btype="hidden"/);
  assert.match(hiddenModeTag[0], /\bvalue="auto"/);

  const modeTtlTags = [
    ...html.matchAll(/<button\b[^>]*\bdata-mode="([^"]+)"[^>]*>/g),
  ];
  const modes = modeTtlTags.map((match) => match[1]).sort();
  assert.deepEqual(modes, ["auto", "chat", "new", "steer"]);
  let pressedTrue = 0;
  for (const match of modeTtlTags) {
    const tag = match[0];
    const pressed = tag.match(/\baria-pressed="(true|false)"/);
    assert.ok(pressed, "mode button carries aria-pressed");
    if (pressed[1] === "true") pressedTrue += 1;
  }
  assert.equal(pressedTrue, 1);

  const starterButtons = [
    ...html.matchAll(/<button\b[^>]*\bclass="starter-chip"[^>]*>/g),
  ];
  assert.ok(starterButtons.length >= 2);
  for (const match of starterButtons) {
    assert.match(match[0], /\btype="button"/);
  }

  const confirmTag = html.match(/<section\b[^>]*\bid="confirm-card"[^>]*>/);
  assert.ok(confirmTag);
  assert.match(confirmTag[0], /\bhidden\b/);
  const runCardTag = html.match(/<section\b[^>]*\bid="run-card"[^>]*>/);
  assert.ok(runCardTag);
  assert.match(runCardTag[0], /\bhidden\b/);
  const loginTag = html.match(/<section\b[^>]*\bid="login-panel"[^>]*>/);
  assert.ok(loginTag);
  assert.match(loginTag[0], /\bhidden\b/);
});

test("Voice card, Last run block and composer mode mapping are present in the Desk", () => {
  assert.match(html, /<h2 id="voice-heading">Voice<\/h2>/);
  const voiceButton = html.match(/<button\b[^>]*\bid="voice-toggle"[^>]*>/);
  assert.ok(voiceButton);
  assert.match(voiceButton[0], /type="button"/);
  assert.match(voiceButton[0], /button-secondary/);
  assert.match(html, /Start voice/);
  const lastRunTag = html.match(/<section\b[^>]*\bid="last-run-section"[^>]*>/);
  assert.ok(lastRunTag);
  assert.match(lastRunTag[0], /\bhidden\b/);
  assert.match(html, /<h2 id="last-run-heading">Last run<\/h2>/);

  const buttons = [
    ...html.matchAll(
      /<button\b[^>]*\bdata-mode="([^"]+)"[^>]*>\s*([A-Za-z]+)\s*<\/button>/g,
    ),
  ].map((match) => [match[2], match[1]]);
  assert.deepEqual(Object.fromEntries(buttons), {
    Auto: "auto",
    Chat: "chat",
    Task: "new",
    Steer: "steer",
  });

  assert.match(appJs, /\/v1\/voice\/start/);
  assert.match(appJs, /\/v1\/voice\/stop/);
  assert.match(appJs, /handleVoiceToggle/);
  assert.match(appJs, /type === "voice\.state"/);
  assert.match(appJs, /type === "run\.settled"/);
  assert.match(appJs, /renderLastRun\(\)/);
  assert.match(appJs, /renderVoice\(\)/);
  assert.doesNotMatch(appJs, /insertAdjacentHTML/);
  assert.doesNotMatch(appJs, /document\.write\(/);
});

test("reducer applies voice.state and snapshot lastRun without dropping prior summaries", () => {
  let state = createInitialState();
  state = reduce(state, {
    type: "snapshot",
    snapshot: {
      eventsCursor: { lastSeq: 3, oldestSeq: 1 },
      queue: [],
      activeRun: null,
      lastRun: {
        runId: "run-prev",
        goal: "open settings",
        status: "needs_owner",
        reason: "re_perceive_limit",
        steps: 3,
        question: "Which window did you mean?",
      },
      voice: {
        running: false,
        listening: false,
        managedByDaemon: false,
      },
    },
  });
  assert.equal(state.lastRun.runId, "run-prev");
  assert.equal(state.lastRun.question, "Which window did you mean?");
  assert.equal(state.voice.managedByDaemon, false);

  state = reduce(state, {
    type: "event",
    envelope: {
      v: 1,
      seq: 4,
      at: 100,
      runId: null,
      type: "voice.state",
      payload: {
        running: true,
        listening: true,
        managedByDaemon: true,
        reason: "voice_start",
        lastAsk: { text: "open calculator", at: "2026-01-01T00:00:00.000Z" },
      },
    },
  });
  assert.equal(state.voice.running, true);
  assert.equal(state.voice.listening, true);
  assert.equal(state.voice.managedByDaemon, true);
  assert.equal("reason" in state.voice, false);
  assert.equal(state.voice.lastAsk.text, "open calculator");

  // A snapshot whose lastRun is null keeps the event-derived summary.
  state = reduce(state, {
    type: "snapshot",
    snapshot: {
      eventsCursor: { lastSeq: 4, oldestSeq: 1 },
      queue: [],
      activeRun: null,
      lastRun: null,
      voice: { running: false, listening: false, managedByDaemon: false },
    },
  });
  assert.equal(state.lastRun.runId, "run-prev");
  assert.equal(state.voice.running, false);
});

test("run.settled carries the active run question into lastRun and voice helpers report labels and ages", () => {
  let state = createInitialState();
  state = reduce(state, {
    type: "snapshot",
    snapshot: {
      eventsCursor: { lastSeq: 1, oldestSeq: 1 },
      queue: [],
      activeRun: {
        runId: "run-q",
        goal: "click the right button",
        status: "running",
        paused: false,
        steps: 2,
        lastAction: "click_element",
        question: "Which button?",
      },
    },
  });
  state = reduce(state, {
    type: "event",
    envelope: {
      v: 1,
      seq: 2,
      at: 500,
      runId: "run-q",
      type: "run.settled",
      payload: {
        runId: "run-q",
        status: "needs_owner",
        reason: "re_perceive_limit",
      },
    },
  });
  assert.equal(state.activeRun, null);
  assert.equal(state.lastRun.runId, "run-q");
  assert.equal(state.lastRun.status, "needs_owner");
  assert.equal(state.lastRun.reason, "re_perceive_limit");
  assert.equal(state.lastRun.steps, 2);
  assert.equal(state.lastRun.question, "Which button?");

  assert.equal(formatVoiceStatusLabel(null), "Offline");
  assert.equal(
    formatVoiceStatusLabel({ running: false, listening: false }),
    "Offline",
  );
  assert.equal(
    formatVoiceStatusLabel({ running: true, listening: true }),
    "Listening locally",
  );
  assert.equal(
    formatVoiceStatusLabel({ running: true, listening: false }),
    "Idle",
  );
  assert.equal(
    formatVoiceStatusLabel(
      { running: false, lastReply: { text: "Voice error: boom" } },
      { error: false },
    ),
    "Error",
  );
  assert.equal(
    formatVoiceStatusLabel({ running: true }, { error: true }),
    "Error",
  );
  assert.equal(
    formatVoiceAge(
      "2026-01-01T00:00:00.000Z",
      Date.parse("2026-01-01T00:00:04.000Z"),
    ),
    "4s ago",
  );
  assert.equal(
    formatVoiceAge(
      "2026-01-01T00:00:00.000Z",
      Date.parse("2026-01-01T00:03:00.000Z"),
    ),
    "3m ago",
  );
  assert.equal(formatVoiceAge("not-a-date"), "");
  assert.equal(
    describeEventSummary({
      type: "voice.state",
      payload: { running: true, listening: true },
    }),
    "Voice listening",
  );
  assert.equal(
    describeEventSummary({ type: "voice.state", payload: { running: false } }),
    "Voice off",
  );
  assert.equal(
    eventTone({ type: "voice.state", payload: { running: true } }),
    "ok",
  );
});

test("Desk CSS stays inside the DESIGN.md color, type, weight, radius and spacing tokens", () => {
  const designColors = new Set();
  for (const line of designMd.split("\n")) {
    const match = line.match(/^\s{2}[a-z0-9-]+:\s*"(#[0-9A-Fa-f]{6})"/);
    if (match) designColors.add(match[1].toUpperCase());
  }
  assert.ok(designColors.size > 0, "DESIGN.md carries color tokens");
  assert.ok(designColors.has("#155BE0"));
  assert.ok(designColors.has("#121213"));

  const cssHexes = [...css.matchAll(/#[0-9A-Fa-f]{6}\b/g)].map((match) =>
    match[0].toUpperCase(),
  );
  assert.ok(cssHexes.length > 0);
  for (const hex of new Set(cssHexes)) {
    assert.ok(designColors.has(hex), `${hex} is in DESIGN.md colors`);
  }

  const fontSizes = [...css.matchAll(/font-size:\s*([0-9.]+)px/g)].map(
    (match) => Number(match[1]),
  );
  assert.ok(fontSizes.length > 0);
  for (const size of new Set(fontSizes)) {
    assert.ok([12, 14, 16, 20].includes(size), `font-size ${size}px`);
  }

  const lineHeights = [...css.matchAll(/line-height:\s*([0-9.]+)px/g)].map(
    (match) => Number(match[1]),
  );
  for (const height of new Set(lineHeights)) {
    assert.ok([16, 20, 24, 28].includes(height), `line-height ${height}px`);
  }

  const fontWeights = [...css.matchAll(/font-weight:\s*(\d+)/g)].map((match) =>
    Number(match[1]),
  );
  assert.ok(fontWeights.length > 0);
  for (const weight of new Set(fontWeights)) {
    assert.ok([400, 500, 600].includes(weight), `font-weight ${weight}`);
  }

  const radiusVars = [...css.matchAll(/--radius-[a-z]+:\s*([0-9.]+)px/g)].map(
    (match) => Number(match[1]),
  );
  assert.ok(radiusVars.length > 0);
  for (const radius of new Set(radiusVars)) {
    assert.ok([8, 16, 9999].includes(radius), `radius token ${radius}px`);
  }
  const literalRadii = [...css.matchAll(/border[a-z-]*radius:\s*([0-9.]+)px/g)];
  assert.equal(literalRadii.length, 0, "border radii use variables");

  const spacingDeclarations = [
    ...css.matchAll(
      /^\s*(?:padding|margin|gap|row-gap|column-gap)(?:-[a-z]+)?\s*:\s*([^;]+);/gm,
    ),
  ];
  assert.ok(spacingDeclarations.length > 0);
  const allowedSpacing = [0, 4, 8, 12, 16, 24, 32];
  for (const declaration of spacingDeclarations) {
    for (const value of declaration[1].matchAll(/(-?\d+(?:\.\d+)?)px/g)) {
      const px = Number(value[1]);
      assert.ok(
        allowedSpacing.includes(px),
        `spacing ${px}px in ${declaration[0].trim()}`,
      );
    }
  }
  const spacingVars = [...css.matchAll(/--space-[a-z]+:\s*([0-9.]+)px/g)].map(
    (match) => Number(match[1]),
  );
  assert.ok(spacingVars.length > 0);
  for (const px of new Set(spacingVars)) {
    assert.ok(allowedSpacing.includes(px), `spacing token ${px}px`);
  }

  const definedVars = new Set(
    [...css.matchAll(/^\s*(--[a-z0-9-]+)\s*:/gm)].map((match) => match[1]),
  );
  const referencedVars = new Set(
    [...css.matchAll(/var\((--[a-z0-9-]+)\)/g)].map((match) => match[1]),
  );
  assert.ok(referencedVars.size > 0);
  for (const ref of referencedVars) {
    assert.ok(definedVars.has(ref), `custom property ${ref} is defined`);
  }

  const boxShadows = [...css.matchAll(/box-shadow:\s*([^;]+);/g)].map((match) =>
    match[1].trim(),
  );
  assert.ok(boxShadows.length > 0);
  for (const value of boxShadows) {
    assert.equal(value, "var(--shadow-hairline)");
  }
  assert.doesNotMatch(css, /gradient\s*\(/);
  assert.doesNotMatch(css, /backdrop-filter\s*:/);
  assert.match(css, /@media\s*\(prefers-color-scheme:\s*dark\)/);
  assert.match(css, /color-scheme:\s*light/);
  assert.match(css, /color-scheme:\s*dark/);
  for (const darkHex of ["#121213", "#1B1B1B", "#87BEFF", "#FF8A7E"]) {
    assert.match(
      css,
      new RegExp(darkHex, "i"),
      `dark token ${darkHex} present`,
    );
  }
});
