import test from "node:test";
import assert from "node:assert/strict";

import {
  CAPSULE_COMMANDS,
  formatCapsuleReason,
  computeCapsuleState,
} from "../capsule/reducer.mjs";

function deepFreeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value)) deepFreeze(value[key]);
  }
  return value;
}

function state(input) {
  return computeCapsuleState(input);
}

test("CAPSULE_COMMANDS is frozen and lists the nine intents", () => {
  assert.equal(Object.isFrozen(CAPSULE_COMMANDS), true);
  assert.deepEqual(
    [...CAPSULE_COMMANDS],
    [
      "toggle_voice",
      "disconnect_voice",
      "stop_action",
      "fold",
      "unfold",
      "allow",
      "deny",
      "resume",
      "open_desk",
    ],
  );
});

test("ready is the default when every input is empty", () => {
  const vm = state({});
  assert.equal(vm.state, "ready");
  assert.equal(vm.label, "Ready");
  assert.deepEqual(vm.activeButtons, ["toggle_voice"]);
  assert.equal(vm.badgeTone, "neutral");
  assert.equal(vm.confirmId, null);
  assert.equal(vm.bubble, null);
  assert.equal(vm.voiceRunning, false);
});

test("confirm beats working and listening states", () => {
  const vm = state({
    nowMs: 10_000,
    voice: { running: true, listening: true, connection: "local" },
    run: { runId: "r1", status: "running", goal: "Open DOSBox", stepCount: 3 },
    pendingConfirm: {
      confirmId: "confirm-aaaaaaaaaaaaaaaa",
      question: "Run this shell command? ls -la",
      expiresAt: 28_000,
    },
  });
  assert.equal(vm.state, "confirm");
  assert.equal(vm.confirmId, "confirm-aaaaaaaaaaaaaaaa");
  assert.equal(vm.sublabel, "Expires 18s");
  assert.equal(vm.expiresAtMs, 28_000);
  assert.deepEqual(vm.activeButtons, ["allow", "deny", "fold"]);
  assert.ok(vm.detail.includes("ls -la"));
});

test("takeover beats working and listening when userTakeover is set", () => {
  const vm = state({
    voice: { running: true, listening: true, connection: "local" },
    run: {
      runId: "r2",
      status: "paused",
      goal: "Type a command",
      userTakeover: true,
    },
  });
  assert.equal(vm.state, "takeover");
  assert.equal(vm.label, "You have control");
  assert.equal(vm.sublabel, "Paused");
  assert.equal(vm.badgeTone, "blue");
  assert.ok(vm.activeButtons.includes("resume"));
  assert.ok(vm.activeButtons.includes("stop_action"));
});

test("pauseReason user_takeover also selects takeover", () => {
  const vm = state({
    run: {
      status: "paused",
      goal: "Do a thing",
      paused: true,
      pauseReason: "user_takeover",
    },
  });
  assert.equal(vm.state, "takeover");
});

test("confirm still wins over takeover", () => {
  const vm = state({
    run: { status: "paused", userTakeover: true, goal: "Goal" },
    pendingConfirm: {
      confirmId: "confirm-bbbbbbbbbbbbbbbb",
      question: "Confirm click?",
      expiresAt: 5000,
    },
    nowMs: 4000,
  });
  assert.equal(vm.state, "confirm");
});

test("working labels a 160-char goal within maxLabelChars", () => {
  const goal = "A".repeat(160);
  const vm = state({
    run: {
      runId: "r3",
      status: "running",
      goal,
      stepCount: 4,
    },
  });
  assert.equal(vm.state, "working");
  assert.ok(vm.label.length <= 36);
  assert.ok(vm.label.endsWith("..."));
  assert.equal(vm.sublabel, "Step 4");
  assert.ok(vm.activeButtons.includes("stop_action"));
  assert.equal(vm.badgeTone, "blue");
  assert.ok(!vm.label.includes("undefined"));
});

test("working uses lastAction when present and respects maxLabelChars", () => {
  const vm = state({
    maxLabelChars: 16,
    run: {
      status: "running",
      goal: "Long goal text that is not shown",
      lastAction: "Clicking the Start button now",
      steps: 2,
    },
  });
  assert.equal(vm.state, "working");
  assert.ok(vm.label.length <= 16);
  assert.equal(vm.sublabel, "Step 2");
});

test("working folded swaps fold for unfold", () => {
  const vm = state({
    folded: true,
    run: { status: "running", goal: "Open app", stepCount: 1 },
  });
  assert.equal(vm.state, "working");
  assert.deepEqual(vm.activeButtons, ["stop_action", "unfold"]);
  assert.equal(vm.folded, true);
});

test("fold never hides confirm card", () => {
  const vm = state({
    folded: true,
    pendingConfirm: {
      confirmId: "confirm-cccccccccccccccc",
      question: "Confirm click?",
      expiresAt: 9000,
    },
    nowMs: 1000,
  });
  assert.equal(vm.state, "confirm");
  assert.equal(vm.folded, false);
  assert.ok(vm.activeButtons.includes("allow"));
  assert.ok(vm.activeButtons.includes("deny"));
});

test("fold never hides takeover state", () => {
  const vm = state({
    folded: true,
    run: { status: "paused", goal: "Work", pauseReason: "user_takeover" },
  });
  assert.equal(vm.state, "takeover");
  assert.equal(vm.folded, false);
  assert.ok(vm.activeButtons.includes("resume"));
});

test("terminal run status is ignored instead of shown as working", () => {
  const vm = state({
    run: { status: "done", goal: "Finished", runId: "r9" },
  });
  assert.equal(vm.state, "ready");
});

test("awaiting_confirmation without pending object shows working", () => {
  const vm = state({
    run: { status: "awaiting_confirmation", goal: "Waiting on screen" },
  });
  assert.equal(vm.state, "working");
});

test("truthful local listening state carries Local badge", () => {
  const vm = state({
    voice: { running: true, listening: true, connection: "local" },
  });
  assert.equal(vm.state, "listening_local");
  assert.equal(vm.label, "Listening");
  assert.equal(vm.sublabel, "Local");
  assert.equal(vm.badgeTone, "mint");
  assert.equal(vm.voiceRunning, true);
  assert.ok(vm.activeButtons.includes("disconnect_voice"));
  assert.ok(vm.activeButtons.includes("stop_action"));
});

test("idle_sleep renders Cloud asleep local listening", () => {
  const vm = state({
    voice: {
      running: true,
      listening: true,
      connection: "idle",
      listeningReason: "idle_sleep",
    },
  });
  assert.equal(vm.state, "listening_local");
  assert.equal(vm.label, "Mic listening");
  assert.equal(vm.sublabel, "Cloud asleep");
  assert.equal(vm.badgeTone, "mint");
  assert.ok(!vm.label.includes("Voice live"));
});

test("cloud live socket renders listening_cloud", () => {
  const vm = state({
    voice: { running: true, listening: true, connection: "open" },
  });
  assert.equal(vm.state, "listening_cloud");
  assert.equal(vm.label, "Voice live");
  assert.equal(vm.sublabel, "Cloud");
  assert.equal(vm.badgeTone, "blue");
  assert.ok(vm.activeButtons.includes("disconnect_voice"));
});

test("legacy Fish null connection with running listening is cloud live", () => {
  const vm = state({
    voice: { running: true, listening: true, connection: null },
  });
  assert.equal(vm.state, "listening_cloud");
  assert.equal(vm.badgeTone, "blue");
});

test("mic_stall never claims healthy listening", () => {
  const vm = state({
    voice: {
      running: true,
      listening: true,
      connection: "local",
      listeningReason: "mic_stall",
    },
  });
  assert.equal(vm.state, "voice_error");
  assert.equal(vm.label, "Mic stalled");
  assert.equal(vm.badgeTone, "warn");
  assert.deepEqual(vm.activeButtons, ["toggle_voice"]);
  assert.notEqual(vm.state, "listening_local");
  assert.notEqual(vm.state, "listening_cloud");
});

test("credit_floor never claims healthy listening", () => {
  const vm = state({
    voice: {
      running: true,
      listening: true,
      connection: "open",
      listeningReason: "credit_floor",
    },
  });
  assert.equal(vm.state, "voice_error");
  assert.equal(vm.label, "Voice credit limit");
  assert.equal(vm.badgeTone, "warn");
  assert.deepEqual(vm.activeButtons, ["toggle_voice"]);
});

test("voice running but not listening shows Voice on with disconnect", () => {
  const vm = state({
    voice: { running: true, listening: false, connection: "local" },
  });
  assert.equal(vm.state, "ready");
  assert.equal(vm.label, "Voice on");
  assert.equal(vm.sublabel, "Idle");
  assert.deepEqual(vm.activeButtons, ["disconnect_voice"]);
  assert.equal(vm.voiceRunning, true);
});

test("voice_error from child_exit and Voice error reply", () => {
  const exited = state({
    voice: {
      running: false,
      listening: false,
      listeningReason: "child_exit",
    },
  });
  assert.equal(exited.state, "voice_error");
  assert.equal(exited.label, "Voice stopped");
  assert.equal(exited.badgeTone, "error");
  assert.deepEqual(exited.activeButtons, ["toggle_voice"]);
  const reply = state({
    voice: {
      running: false,
      lastReply: { text: "Voice error: microphone permission denied" },
    },
  });
  assert.equal(reply.state, "voice_error");
  assert.equal(reply.badgeTone, "error");
});

test("confirm card shows TTL, echoes confirmId and keeps full command", () => {
  const command = `echo ${"x".repeat(280)}`;
  const vm = state({
    nowMs: 1_000_000,
    pendingConfirm: {
      confirmId: "confirm-dddddddddddddddd",
      proposed: { action: "run_shell", command },
      expiresAt: 1_018_400,
    },
  });
  assert.equal(vm.state, "confirm");
  assert.equal(vm.sublabel, "Expires 19s");
  assert.equal(vm.confirmId, "confirm-dddddddddddddddd");
  assert.equal(vm.expiresAtMs, 1_018_400);
  assert.ok(vm.detail.length <= 180);
  assert.ok(vm.detail.length < command.length);
  assert.ok(vm.fullDetail.includes(command));
  for (const field of ["label", "sublabel", "detail", "fullDetail"]) {
    assert.equal(vm[field].includes("undefined"), false, field);
    assert.equal(vm[field].includes("[object Object]"), false, field);
  }
});

test("expired confirm card renders Expires 0s without negative TTL", () => {
  const vm = state({
    nowMs: 20_000,
    pendingConfirm: {
      confirmId: "confirm-eeeeeeeeeeeeeeee",
      question: "Confirm click?",
      expiresAt: 10_000,
    },
  });
  assert.equal(vm.state, "confirm");
  assert.equal(vm.sublabel, "Expires 0s");
});

test("confirm proposal composition covers type_text with afterKey", () => {
  const vm = state({
    nowMs: 0,
    pendingConfirm: {
      confirmId: "confirm-ffffffffffffffff",
      proposed: { action: "type_text", text: "380000+15%", afterKey: "enter" },
      expiresAt: 5000,
    },
  });
  assert.equal(vm.state, "confirm");
  assert.ok(vm.detail.includes("380000+15%"));
  assert.ok(vm.detail.includes("enter"));
  assert.equal(vm.detail.includes("undefined"), false);
});

test("confirm proposal without question composes from action and label", () => {
  const vm = state({
    pendingConfirm: {
      confirmId: "confirm-1111111111111111",
      proposed: { action: "click", target: "e4" },
      label: "Start",
      expiresAt: 5000,
    },
  });
  assert.equal(vm.state, "confirm");
  assert.ok(vm.detail.includes("click"));
  assert.ok(vm.detail.includes("Start"));
});

test("confirm suppresses a bubble even when a lastOutcome exists", () => {
  const vm = state({
    nowMs: 5000,
    pendingConfirm: {
      confirmId: "confirm-2222222222222222",
      question: "Run this?",
      expiresAt: 9000,
    },
    lastOutcome: {
      status: "done",
      answer: "Done.",
      runId: "r10",
      finishedAtMs: 4000,
    },
  });
  assert.equal(vm.state, "confirm");
  assert.equal(vm.bubble, null);
});

test("done outcome produces an ok bubble with key and ttl", () => {
  const vm = state({
    nowMs: 8000,
    lastOutcome: {
      status: "done",
      answer: "Opened the calculator",
      runId: "r11",
      finishedAtMs: 5000,
    },
  });
  assert.equal(vm.state, "ready");
  assert.deepEqual(vm.bubble, {
    tone: "ok",
    text: "Opened the calculator",
    key: "r11",
    ttlMs: 6000,
  });
});

test("stale outcome older than 6s yields no bubble", () => {
  const vm = state({
    nowMs: 12000,
    lastOutcome: {
      status: "done",
      answer: "Old news",
      runId: "r12",
      finishedAtMs: 5000,
    },
  });
  assert.equal(vm.bubble, null);
});

test("done outcome without answer falls back to Done.", () => {
  const vm = state({
    nowMs: 1000,
    lastOutcome: { status: "completed", runId: "r13", finishedAtMs: 900 },
  });
  assert.equal(vm.bubble.text, "Done.");
});

test("failed outcome bubble uses error tone and mapped reason", () => {
  const vm = state({
    nowMs: 1000,
    lastOutcome: {
      status: "error",
      reason: "consecutive_refusals",
      runId: "r14",
      finishedAtMs: 900,
    },
  });
  assert.equal(vm.bubble.tone, "error");
  assert.equal(vm.bubble.text, "Too many unclear steps");
});

test("needs_owner bubble uses question and warn tone", () => {
  const vm = state({
    nowMs: 1000,
    lastOutcome: {
      status: "needs_owner",
      question: "Which window did you mean?",
      runId: "r15",
      finishedAtMs: 900,
    },
  });
  assert.equal(vm.bubble.tone, "warn");
  assert.equal(vm.bubble.text, "Which window did you mean?");
});

test("bubble text clips to 140 chars", () => {
  const vm = state({
    nowMs: 1000,
    lastOutcome: {
      status: "done",
      answer: "A".repeat(300),
      runId: "r16",
      finishedAtMs: 900,
    },
  });
  assert.equal(vm.bubble.text.length, 140);
  assert.ok(vm.bubble.text.endsWith("..."));
});

test("stopped_by_owner maps user_esc_stop honestly", () => {
  const vm = state({
    nowMs: 1000,
    lastOutcome: {
      status: "stopped_by_owner",
      reason: "user_esc_stop",
      runId: "r17",
      finishedAtMs: 900,
    },
  });
  assert.equal(vm.bubble.tone, "warn");
  assert.equal(vm.bubble.text, "Stopped with Escape");
});

test("formatCapsuleReason maps known codes and humanizes unknown", () => {
  const known = [
    "user_takeover",
    "user_esc_stop",
    "no_resolvable_target",
    "open_app_name_missing",
    "owner_declined",
    "withdrawn_by_steer",
    "max_steps_reached",
    "consecutive_refusals",
    "done",
  ];
  for (const code of known) {
    const text = formatCapsuleReason(code);
    assert.ok(text.length > 0, code);
    assert.equal(text.includes("_"), false, code);
    assert.equal(text, text.toLowerCase() === text ? text : text, code);
  }
  assert.equal(formatCapsuleReason("some_new_code"), "some new code");
  assert.equal(formatCapsuleReason(""), "");
  assert.equal(formatCapsuleReason(null), "");
});

test("output round-trips through JSON and input is not mutated", () => {
  const samples = [
    {},
    { voice: { running: true, listening: true, connection: "local" } },
    { voice: { running: true, listening: true, connection: "open" } },
    {
      voice: {
        running: true,
        listening: true,
        connection: "idle",
        listeningReason: "idle_sleep",
      },
    },
    { voice: { running: true, listening: true, listeningReason: "mic_stall" } },
    {
      voice: {
        running: true,
        listening: true,
        listeningReason: "credit_floor",
      },
    },
    { voice: { running: false, listeningReason: "child_liveness_stale" } },
    { run: { status: "running", goal: "Open Calculator", stepCount: 2 } },
    { folded: true, run: { status: "running", goal: "Open Calculator" } },
    { run: { status: "paused", goal: "Work", userTakeover: true } },
    {
      run: { status: "running", goal: "Work" },
      pendingConfirm: {
        confirmId: "confirm-3333333333333333",
        question: "Confirm click?",
        expiresAt: 5000,
      },
    },
    {
      pendingConfirm: {
        confirmId: "confirm-4444444444444444",
        proposed: { action: "run_shell", command: "echo hi" },
        expiresAt: 5000,
      },
    },
    {
      pendingConfirm: {
        confirmId: "confirm-5555555555555555",
        proposed: { action: "type_text", text: "abc", afterKey: "enter" },
        expiresAt: 5000,
      },
    },
    {
      nowMs: 2000,
      lastOutcome: {
        status: "done",
        answer: "Done.",
        runId: "a",
        finishedAtMs: 1000,
      },
    },
    {
      nowMs: 2000,
      lastOutcome: {
        status: "error",
        reason: "unknown_code",
        runId: "b",
        finishedAtMs: 1000,
      },
    },
    {
      nowMs: 2000,
      lastOutcome: {
        status: "needs_owner",
        question: "Which one?",
        runId: "c",
        finishedAtMs: 1000,
      },
    },
    {
      nowMs: 9000,
      lastOutcome: {
        status: "done",
        answer: "Stale",
        runId: "d",
        finishedAtMs: 1000,
      },
    },
    { activeSession: { goal: "Voice session run", steps: 3 } },
    { voice: { running: true, listening: false, connection: "local" } },
    { run: { status: "done", goal: "Terminal" } },
  ];
  for (const sample of samples) {
    const frozen = deepFreeze(sample);
    const vm = computeCapsuleState(frozen);
    const roundtrip = JSON.parse(JSON.stringify(vm));
    assert.deepEqual(roundtrip, vm);
    assert.equal(Object.isFrozen(vm), false);
  }
});
