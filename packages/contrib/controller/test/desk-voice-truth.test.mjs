import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
  VOICE_STATUS_LABELS,
  formatVoiceStatusLabel,
  formatVoiceStatusDetail,
  formatVoiceStatusTone,
} from "../desk/reducer.mjs";

const readDesk = (name) =>
  readFileSync(new URL(`../desk/${name}`, import.meta.url), "utf8");

const html = readDesk("index.html");
const appJs = readDesk("app.js");

const MATRIX = [
  {
    name: "null voice",
    voice: null,
    label: "Offline",
    tone: "neutral",
  },
  {
    name: "stopped voice",
    voice: { running: false, listening: false },
    label: "Offline",
    tone: "neutral",
  },
  {
    name: "error option wins",
    voice: { running: true, listening: true, connection: "open" },
    options: { error: true },
    label: "Error",
    tone: "error",
  },
  {
    name: "voice error reply",
    voice: {
      running: false,
      listening: false,
      lastReply: { text: "Voice error: child exited (1)" },
    },
    label: "Error",
    tone: "error",
  },
  {
    name: "child exit reason while stopped",
    voice: {
      running: false,
      listening: false,
      listeningReason: "child_exit",
      connection: null,
    },
    label: "Error",
    tone: "error",
  },
  {
    name: "child liveness stale while stopped",
    voice: {
      running: false,
      listening: false,
      listeningReason: "child_liveness_stale",
      connection: null,
    },
    label: "Error",
    tone: "error",
  },
  {
    name: "local child listening",
    voice: {
      running: true,
      listening: true,
      listeningReason: null,
      connection: "local",
    },
    label: "Listening locally",
    tone: "ok",
  },
  {
    name: "unknown connection never claims cloud",
    voice: {
      running: true,
      listening: true,
      listeningReason: null,
      connection: null,
    },
    label: "Listening locally",
    tone: "ok",
  },
  {
    name: "cloud socket live",
    voice: {
      running: true,
      listening: true,
      listeningReason: null,
      connection: "open",
    },
    label: "Listening (cloud)",
    tone: "ok",
  },
  {
    name: "idle sleep with reason and local mic on",
    voice: {
      running: true,
      listening: true,
      listeningReason: "idle_sleep",
      connection: "idle",
    },
    label: "Mic on, voice asleep",
    tone: "active",
  },
  {
    name: "idle sleep steady state with no reason",
    voice: {
      running: true,
      listening: true,
      listeningReason: null,
      connection: "idle",
    },
    label: "Mic on, voice asleep",
    tone: "active",
  },
  {
    name: "idle sleep with mic silent",
    voice: {
      running: true,
      listening: false,
      listeningReason: "idle_sleep",
      connection: "idle",
    },
    label: "Voice asleep",
    tone: "active",
  },
  {
    name: "mic stalled while silent",
    voice: {
      running: true,
      listening: false,
      listeningReason: "mic_stall",
      connection: "idle",
    },
    label: "Mic stalled",
    tone: "warn",
  },
  {
    name: "mic stalled while still marked listening",
    voice: {
      running: true,
      listening: true,
      listeningReason: "mic_stall",
      connection: "idle",
    },
    label: "Mic stalled",
    tone: "warn",
  },
  {
    name: "credit floor blocks cloud while local mic stays on",
    voice: {
      running: true,
      listening: true,
      listeningReason: "credit_floor",
      connection: "idle",
    },
    label: "Voice credit limit",
    tone: "warn",
  },
  {
    name: "daily budget blocks cloud",
    voice: {
      running: true,
      listening: true,
      listeningReason: "daily_budget",
      connection: "idle",
    },
    label: "Voice daily limit",
    tone: "warn",
  },
  {
    name: "session cap cooldown",
    voice: {
      running: true,
      listening: true,
      listeningReason: "max_session",
      connection: "idle",
    },
    label: "Voice cooling down",
    tone: "warn",
  },
  {
    name: "credit check unavailable",
    voice: {
      running: true,
      listening: true,
      listeningReason: "credit_check_unavailable",
      connection: "idle",
    },
    label: "Voice paused",
    tone: "warn",
  },
  {
    name: "connected but not listening",
    voice: { running: true, listening: false, connection: "open" },
    label: "Idle",
    tone: "active",
  },
  {
    name: "local model loading",
    voice: {
      running: true,
      listening: false,
      listeningReason: "model_loading",
      connection: "local",
    },
    label: "Idle",
    tone: "active",
  },
];

test("voice status matrix returns truthful labels, tones and details", () => {
  const details = new Set();
  for (const row of MATRIX) {
    const options = row.options ?? {};
    assert.equal(
      formatVoiceStatusLabel(row.voice, options),
      row.label,
      `${row.name}: label`,
    );
    assert.equal(
      formatVoiceStatusTone(row.voice, options),
      row.tone,
      `${row.name}: tone`,
    );
    const detail = formatVoiceStatusDetail(row.voice, options);
    assert.equal(typeof detail, "string", `${row.name}: detail type`);
    assert.ok(detail.length > 0, `${row.name}: detail is not empty`);
    assert.equal(detail.includes("  "), false, `${row.name}: no double space`);
    details.add(detail);
  }
  assert.ok(
    details.size >= 12,
    "distinct states produce distinct detail strings",
  );
});

test("non-listening faults never claim a bare Listening state", () => {
  const faults = [
    {
      running: true,
      listening: false,
      listeningReason: "mic_stall",
      connection: "idle",
    },
    {
      running: true,
      listening: true,
      listeningReason: "mic_stall",
      connection: "idle",
    },
    {
      running: true,
      listening: true,
      listeningReason: "credit_floor",
      connection: "idle",
    },
    {
      running: true,
      listening: false,
      listeningReason: "credit_floor",
      connection: "idle",
    },
    {
      running: true,
      listening: true,
      listeningReason: "daily_budget",
      connection: "idle",
    },
    {
      running: true,
      listening: true,
      listeningReason: "max_session",
      connection: "idle",
    },
  ];
  for (const voice of faults) {
    const label = formatVoiceStatusLabel(voice);
    assert.equal(
      /listening/i.test(label),
      false,
      `${voice.listeningReason} label must not say Listening: ${label}`,
    );
  }
});

test("idle_sleep, local and cloud details state the cost and socket truth", () => {
  const asleep = formatVoiceStatusDetail({
    running: true,
    listening: true,
    listeningReason: "idle_sleep",
    connection: "idle",
  });
  assert.match(asleep, /local mic/i);
  assert.match(asleep, /asleep/i);

  const local = formatVoiceStatusDetail({
    running: true,
    listening: true,
    connection: "local",
  });
  assert.match(local, /no cloud voice socket/i);

  const cloud = formatVoiceStatusDetail({
    running: true,
    listening: true,
    connection: "open",
  });
  assert.match(cloud, /billed/i);

  const credit = formatVoiceStatusDetail({
    running: true,
    listening: true,
    listeningReason: "credit_floor",
    connection: "idle",
  });
  assert.match(credit, /credit is below the floor/i);

  const stall = formatVoiceStatusDetail({
    running: true,
    listening: false,
    listeningReason: "mic_stall",
    connection: "idle",
  });
  assert.match(stall, /microphone stopped delivering audio/i);

  for (const detail of [asleep, local, cloud, credit, stall]) {
    assert.equal(typeof detail, "string");
  }
});

test("VOICE_STATUS_LABELS keeps the legacy keys and adds explicit truthful labels", () => {
  for (const key of ["listening", "idle", "offline", "error"]) {
    assert.equal(typeof VOICE_STATUS_LABELS[key], "string", key);
  }
  assert.equal(VOICE_STATUS_LABELS.offline, "Offline");
  assert.equal(VOICE_STATUS_LABELS.error, "Error");
  assert.equal(VOICE_STATUS_LABELS.listeningLocal, "Listening locally");
  assert.equal(VOICE_STATUS_LABELS.listeningCloud, "Listening (cloud)");
  assert.equal(VOICE_STATUS_LABELS.micOnVoiceAsleep, "Mic on, voice asleep");
  assert.equal(VOICE_STATUS_LABELS.micStalled, "Mic stalled");
  assert.equal(VOICE_STATUS_LABELS.creditLimit, "Voice credit limit");
});

test("Desk renders the voice detail line and wires truthful tone into pills", () => {
  assert.match(html, /id="voice-detail"/);
  assert.match(html, /id="voice-pill"/);
  assert.match(html, /class="chip chip-lead chip-neutral"/);
  assert.match(appJs, /formatVoiceStatusDetail/);
  assert.match(appJs, /formatVoiceStatusTone/);
  assert.match(appJs, /voiceToneClass/);
  assert.match(appJs, /voicePillLabel/);
  assert.match(appJs, /byId\("voice-detail"\)/);
  assert.match(appJs, /voicePill\.setAttribute\("title", detail\)/);
  assert.doesNotMatch(appJs, /\.style\b/);
  assert.doesNotMatch(appJs, /\.innerHTML\s*=/);
  assert.doesNotMatch(appJs, /innerHTML/);
});
