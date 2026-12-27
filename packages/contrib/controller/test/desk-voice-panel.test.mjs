import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
  createInitialState,
  reduce,
  formatVoiceStatusLabel,
  formatVoiceAge,
} from "../desk/reducer.mjs";

const readDesk = (name) =>
  readFileSync(new URL(`../desk/${name}`, import.meta.url), "utf8");

const html = readDesk("index.html");
const css = readDesk("style.css");
const appJs = readDesk("app.js");
const reducer = readDesk("reducer.mjs");

test("Voice card exposes a text status chip, Heard/Said rows and one direct toggle", () => {
  const section = html.match(
    /<section\b[^>]*\bid="voice-section"[^>]*>([\s\S]*?)<\/section>/,
  );
  assert.ok(section, "voice section present");
  const body = section[1];
  assert.match(body, /<h2 id="voice-heading">Voice<\/h2>/);
  assert.match(body, /id="voice-card-status"/);
  assert.match(body, /<dt>Heard<\/dt>/);
  assert.match(body, /id="voice-heard"/);
  assert.match(body, /<dt>Said<\/dt>/);
  assert.match(body, /id="voice-said"/);
  assert.match(body, /id="voice-goal"/);
  assert.match(body, /id="voice-steps"/);
  assert.match(body, /id="voice-toggle"/);
  assert.match(body, /Start voice/);
  assert.match(body, /id="voice-error"/);
  assert.match(body, /role="alert"/);
  assert.doesNotMatch(body, /<button\b[^>]*\bdisabled\b/);
  assert.doesNotMatch(body, /\sstyle\s*=/i);
});

test("Last run block sits in the inspector with status, reason, steps and question", () => {
  const section = html.match(
    /<section\b[^>]*\bid="last-run-section"[^>]*>([\s\S]*?)<\/section>/,
  );
  assert.ok(section, "last run section present");
  assert.match(section[0], /\bhidden\b/);
  const body = section[1];
  assert.match(body, /<h2 id="last-run-heading">Last run<\/h2>/);
  assert.match(body, /<dt>Status<\/dt>/);
  assert.match(body, /id="last-run-status"/);
  assert.match(body, /<dt>Reason<\/dt>/);
  assert.match(body, /id="last-run-reason"/);
  assert.match(body, /<dt>Steps<\/dt>/);
  assert.match(body, /id="last-run-steps"/);
  assert.match(body, /id="last-run-question-label"/);
  assert.match(body, /id="last-run-question"/);
});

test("Desk styles voice actions with tokens only and keeps 44px touch targets", () => {
  assert.match(
    css,
    /\.voice-actions\s*\{[^}]*display:\s*flex;[^}]*gap:\s*8px;/,
  );
  assert.match(css, /button\s*\{[^}]*min-height:\s*44px;/);
  assert.match(
    css,
    /:focus-visible\s*\{[^}]*outline:\s*2px solid var\(--focus\);/,
  );
});

test("Desk script posts voice start/stop without inline styles or HTML sinks", () => {
  assert.match(appJs, /postJson\(path, \{\}\)/);
  assert.match(appJs, /"\/v1\/voice\/start"/);
  assert.match(appJs, /"\/v1\/voice\/stop"/);
  assert.match(appJs, /button\.disabled = voiceInFlight/);
  assert.match(appJs, /voice-error/);
  assert.doesNotMatch(appJs, /\.style\b/);
  assert.doesNotMatch(appJs, /\.innerHTML\s*=/);
  assert.doesNotMatch(appJs, /\.outerHTML\s*=/);
  assert.doesNotMatch(reducer, /innerHTML/);
});

test("reducer accepts a wrapped voice.state payload and helper labels cover every state", () => {
  let state = createInitialState();
  state = reduce(state, {
    type: "event",
    envelope: {
      v: 1,
      seq: 1,
      at: 10,
      runId: null,
      type: "voice.state",
      payload: {
        voice: {
          running: true,
          listening: false,
          managedByDaemon: true,
          lastReply: { text: "Ready.", at: "2026-01-01T00:00:00.000Z" },
        },
        reason: "voice_start",
      },
    },
  });
  assert.equal(state.voice.running, true);
  assert.equal(state.voice.listening, false);
  assert.equal(state.voice.managedByDaemon, true);
  assert.equal("reason" in state.voice, false);

  for (const [voice, expected] of [
    [null, "Offline"],
    [{ running: false, listening: false }, "Offline"],
    [{ running: true, listening: true }, "Listening locally"],
    [
      { running: true, listening: true, connection: "open" },
      "Listening (cloud)",
    ],
    [
      {
        running: true,
        listening: true,
        listeningReason: "idle_sleep",
        connection: "idle",
      },
      "Mic on, voice asleep",
    ],
    [{ running: true, listening: false }, "Idle"],
    [
      { running: false, lastReply: { text: "Voice error: child exited" } },
      "Error",
    ],
  ]) {
    assert.equal(formatVoiceStatusLabel(voice), expected);
  }
  assert.equal(
    formatVoiceAge(
      "2026-01-01T00:00:00.000Z",
      Date.parse("2026-01-01T00:00:12.000Z"),
    ),
    "12s ago",
  );
});
