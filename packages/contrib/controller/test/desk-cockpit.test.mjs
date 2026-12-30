import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createApiHandler } from "../api.mjs";
import { defaultConfig } from "../config.mjs";
import { createControllerDaemon } from "../daemon.mjs";
import {
  MAX_DESK_EVENTS,
  appendEvent,
  buildDeskSnapshot,
  buildMission,
  computeTelemetry,
  eventToFeedItem,
  extractBox,
  extractPoint,
  formatSseFrame,
  normalizeDeskEvent,
} from "../desk-event-reducer.mjs";
import { createDeskEventHub } from "../desk-events.mjs";
import { createDeskScreenProvider } from "../desk-screen.mjs";

const readDesk = (name) =>
  readFileSync(new URL(`../desk/${name}`, import.meta.url), "utf8");

function tempDir(t, prefix = "jev-cockpit-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function actionEvent(seq, payload, runId = "run-1") {
  return {
    seq,
    at: 1000 + seq,
    runId,
    type: payload.subStep ? "action.executed" : "action.executed",
    payload,
  };
}

test("desk event reducer appends a bounded ring and normalizes malformed input", () => {
  let ring = [];
  assert.equal(normalizeDeskEvent(null), null);
  assert.equal(normalizeDeskEvent({ payload: {} }), null);
  for (let i = 1; i <= MAX_DESK_EVENTS + 25; i++) {
    ring = appendEvent(ring, {
      seq: i,
      at: i,
      type: "planner.decision",
      payload: { stepIndex: i, action: "click_point" },
    });
  }
  assert.equal(ring.length, MAX_DESK_EVENTS);
  assert.equal(ring[0].seq, 26);
  assert.equal(ring[ring.length - 1].seq, MAX_DESK_EVENTS + 25);
  const unchanged = appendEvent(ring, { type: "" });
  assert.equal(unchanged.length, ring.length);
});

test("extractPoint and extractBox normalize screen coordinates to 0..1000", () => {
  const point = extractPoint({
    point: { x: 960, y: 480 },
    screen: { width: 1920, height: 1080 },
  });
  assert.deepEqual(point, { x: 960, y: 480, nx: 500, ny: 444 });
  const explicit = extractPoint({ point: { x: 10, y: 20, nx: 1200, ny: -5 } });
  assert.deepEqual(explicit, { x: 10, y: 20, nx: 1000, ny: 0 });
  assert.equal(extractPoint({}), null);
  assert.equal(extractPoint({ point: { x: 10, y: 20 } }).nx, null);
  const box = extractBox({
    bbox: [192, 108, 384, 216],
    screen: { width: 1920, height: 1080 },
  });
  assert.equal(box.norm.x, 100);
  assert.equal(box.norm.y, 100);
  assert.equal(box.norm.w, 200);
  assert.equal(box.norm.h, 200);
  assert.equal(extractBox({ bbox: [1, 2, 3] }), null);
});

test("buildMission maps real actions, verify results and subSteps without inventing objectives", () => {
  const events = [
    actionEvent(1, {
      stepIndex: 1,
      action: "click_point",
      outcome: "executed",
      point: { x: 100, y: 100 },
      screen: { width: 1000, height: 1000 },
      model: "qwen3-vl",
      latencyMs: 400,
    }),
    {
      seq: 2,
      at: 1002,
      runId: "run-1",
      type: "verify.result",
      payload: { stepIndex: 1, verified: true, reason: "visual_change" },
    },
    actionEvent(3, {
      stepIndex: 2,
      action: "run_sequence",
      outcome: "executed",
      label: "train troopers",
    }),
    actionEvent(4, {
      stepIndex: 3,
      subStep: true,
      action: "click_point",
      target: "e2",
      outcome: "executed",
      point: { x: 200, y: 200 },
      screen: { width: 1000, height: 1000 },
    }),
    {
      seq: 5,
      at: 1005,
      runId: "run-1",
      type: "verify.result",
      payload: { stepIndex: 3, verified: false, reason: "no_change" },
    },
    { seq: 6, at: 1006, runId: "run-1", type: "unknown.type", payload: {} },
  ];
  const mission = buildMission({
    events,
    activeRun: {
      runId: "run-1",
      goal: "Capture the refinery",
      source: "cockpit",
      status: "running",
      paused: false,
      steps: 4,
    },
  });
  assert.equal(mission.title, "Capture the refinery");
  assert.equal(mission.status, "running");
  assert.equal(mission.active, true);
  assert.equal(mission.steps.length, 3);
  assert.equal(mission.tree.length, 2);
  assert.equal(mission.tree[0].status, "verified");
  assert.equal(mission.tree[0].verification, "visual_change");
  assert.equal(mission.tree[1].substeps.length, 1);
  assert.equal(mission.tree[1].substeps[0].subStep, true);
  assert.equal(mission.tree[1].substeps[0].status, "failed");
  assert.equal(mission.counts.steps, 4);
  assert.equal(mission.counts.topLevelActions, 2);
  assert.equal(mission.counts.verified, 1);
  assert.equal(mission.counts.derivedFrom, undefined);
  assert.equal(mission.derivedFrom, "actions");

  const idle = buildMission({ events: [], activeRun: null, lastRun: null });
  assert.equal(idle.status, "idle");
  assert.equal(idle.idle, true);
  assert.equal(idle.title, null);
  assert.deepEqual(idle.steps, []);
});

test("computeTelemetry derives latency, verify pass rate, models and safety mode", () => {
  const events = [
    {
      seq: 1,
      at: 1,
      runId: "run-1",
      type: "planner.decision",
      payload: { model: "qwen3-vl", provider: "agent-zero", latencyMs: 100 },
    },
    {
      seq: 2,
      at: 2,
      runId: "run-1",
      type: "planner.decision",
      payload: { model: "qwen3-vl", provider: "agent-zero", latencyMs: 500 },
    },
    {
      seq: 3,
      at: 3,
      runId: "run-1",
      type: "verify.result",
      payload: { verified: true, reason: "visual_change" },
    },
    {
      seq: 4,
      at: 4,
      runId: "run-1",
      type: "verify.result",
      payload: { verified: false, reason: "no_change" },
    },
  ];
  const telemetry = computeTelemetry({
    events,
    activeRun: { runId: "run-1", steps: 2 },
    safetyMode: "yolo",
    queue: [{ position: 1 }],
  });
  assert.equal(telemetry.model, "qwen3-vl");
  assert.equal(telemetry.provider, "agent-zero");
  assert.deepEqual(telemetry.models, ["qwen3-vl"]);
  assert.equal(telemetry.avgLatencyMs, 300);
  assert.equal(telemetry.p50LatencyMs, 100);
  assert.equal(telemetry.verifyTotal, 2);
  assert.equal(telemetry.verifyPassed, 1);
  assert.equal(telemetry.verifyPassRate, 0.5);
  assert.equal(telemetry.safetyMode, "yolo");
  assert.equal(telemetry.steps, 2);
  assert.equal(telemetry.queueDepth, 1);
  assert.equal(telemetry.game, null);
});

test("eventToFeedItem and formatSseFrame handle known and unknown events safely", () => {
  const thought = eventToFeedItem({
    seq: 1,
    at: 10,
    type: "planner.decision",
    payload: { reason: "click the button", model: "qwen3-vl", latencyMs: 210 },
  });
  assert.equal(thought.kind, "thought");
  assert.equal(thought.tag, "THOUGHT");
  assert.equal(thought.text, "click the button");
  assert.equal(thought.latencyMs, 210);
  const action = eventToFeedItem({
    seq: 2,
    at: 20,
    type: "action.executed",
    payload: {
      action: "click_point",
      outcome: "refused",
      point: { x: 500, y: 250 },
      screen: { width: 1000, height: 500 },
      bbox: [400, 200, 200, 100],
    },
  });
  assert.equal(action.kind, "action");
  assert.equal(action.verdict.label, "REFUSED");
  assert.equal(action.point.nx, 500);
  assert.equal(action.point.ny, 500);
  assert.equal(action.box.norm.w, 200);
  const verify = eventToFeedItem({
    seq: 3,
    at: 30,
    type: "verify.result",
    payload: { verified: false, reason: "no_change", stepIndex: 2 },
  });
  assert.equal(verify.kind, "verify");
  assert.equal(verify.verdict.tone, "warn");
  const unknown = eventToFeedItem({
    seq: 4,
    at: 40,
    type: "something.new",
    payload: { text: "hello" },
  });
  assert.equal(unknown.kind, "system");
  assert.equal(unknown.text, "hello");
  assert.equal(eventToFeedItem(null), null);
  const frame = formatSseFrame({
    seq: 7,
    at: 77,
    type: "test.x",
    payload: { a: 1 },
  });
  assert.match(frame, /^id: 7\ndata: \{/);
  assert.match(frame, /\n\n$/);
  assert.equal(formatSseFrame({}), "");
});

test("desk hub assigns monotonic sequence numbers, replays after, and caps clients", () => {
  let clock = 100;
  const hub = createDeskEventHub({ now: () => ++clock, maxClients: 16 });
  const first = hub.emit("run.started", { goal: "test" }, { runId: "run-1" });
  const second = hub.emit(
    "action.executed",
    { action: "click_point" },
    { runId: "run-1" },
  );
  assert.equal(first.seq, 1);
  assert.equal(second.seq, 2);
  assert.equal(hub.ingestEnvelope({ type: "chat.message", payload: {} }), null);
  assert.equal(
    hub.ingestEnvelope({ type: "run.paused", payload: { runId: "run-1" } }).seq,
    3,
  );
  assert.equal(hub.ingestLoopEvent({ type: "bogus" }), null);
  const loop = hub.ingestLoopEvent({
    type: "verify.result",
    payload: { verified: true },
    runId: "run-1",
  });
  assert.equal(loop.seq, 4);

  return (async () => {
    const sub = hub.subscribe({ after: 1 });
    const replay = await sub.next();
    assert.equal(replay.seq, 2);
    sub.close();

    const live = hub.subscribe({ after: hub.lastSeq });
    const liveEvent = hub.emit(
      "steer.sent",
      { text: "go left" },
      { runId: "run-1" },
    );
    const got = await live.next();
    assert.equal(got.seq, liveEvent.seq);
    assert.equal(got.type, "steer.sent");

    const held = [live];
    for (let i = 0; i < 15; i++)
      held.push(hub.subscribe({ after: hub.lastSeq }));
    assert.equal(hub.clientCount, 16);
    assert.equal(hub.subscribe({ after: hub.lastSeq }), null);
    for (const client of held) client.close();
    assert.equal(hub.clientCount, 0);

    const snapshot = hub.snapshot({
      daemonVersion: "1.0.0",
      status: { controller: {} },
      activeRun: null,
      lastRun: null,
      events: hub.ring,
    });
    assert.equal(snapshot.ok, true);
    assert.equal(snapshot.activeRun, null);
    assert.equal(snapshot.mission.idle, true);
    assert.equal(snapshot.mission.status, "idle");
    assert.ok(Array.isArray(snapshot.events));
    assert.ok(snapshot.events.length <= 200);
    assert.equal(snapshot.capabilities.screenUrl, "/v1/desk/screen.jpg");
    assert.equal(buildDeskSnapshot().activeRun, null);
  })();
});

test("desk screen provider prefers game frame then falls back to capture and reports missing permission", async (t) => {
  const dir = tempDir(t);
  const jpeg = join(dir, "frame.jpg");
  writeFileSync(jpeg, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));

  const calls = [];
  const captureFactory = () => ({
    status: () => ({ screenRecording: true }),
    capture: () => {
      calls.push("capture");
      return { image: { path: jpeg, width: 640, height: 400 } };
    },
  });
  const gameFrames = [
    new Response(Buffer.from([0xff, 0xd8, 0x01, 0xff, 0xd9]), {
      status: 200,
      headers: { "content-type": "image/jpeg" },
    }),
    new Response(JSON.stringify({ ok: false }), {
      status: 404,
      headers: { "content-type": "application/json" },
    }),
  ];
  const provider = createDeskScreenProvider({
    getPort: () => 8792,
    getToken: () => "token",
    fetchImpl: async () => gameFrames.shift(),
    captureFactory,
    minCaptureIntervalMs: 0,
  });
  const fromGame = await provider.screenJpeg();
  assert.equal(fromGame.status, 200);
  assert.equal(fromGame.source, "game");
  assert.equal(fromGame.body[2], 0x01);
  const fromCapture = await provider.screenJpeg();
  assert.equal(fromCapture.status, 200);
  assert.equal(fromCapture.source, "capture");
  assert.equal(calls.length, 1);

  const denied = createDeskScreenProvider({
    getPort: () => 0,
    getToken: () => null,
    captureFactory: () => ({
      status: () => ({ screenRecording: false }),
      capture: () => {
        throw new Error("should not capture");
      },
    }),
  });
  const missing = await denied.screenJpeg();
  assert.equal(missing.status, 503);
  assert.match(missing.body.toString("utf8"), /screen_recording_not_granted/);
});

function startTestApi(t, options = {}) {
  const hub = createDeskEventHub();
  const daemon = {
    deskEvents: hub,
    deskState: () => hub.snapshot({ daemonVersion: "9.9.9", activeRun: null }),
    deskScreenJpeg: async () => ({
      status: 200,
      contentType: "image/jpeg",
      body: Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
    }),
    ...options,
  };
  const api = createApiHandler({
    daemon,
    token: "test-token",
    getPort: () => port,
    deskHeartbeatMs: 50,
  });
  let port = 0;
  const server = createServer(api.handle);
  return new Promise((resolveStart) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      port = address.port;
      t.after(async () => {
        api.closeSseClients();
        await new Promise((done) => server.close(done));
        hub.close();
      });
      resolveStart({ hub, api, port });
    });
  });
}

test("HTTP desk state, SSE stream, screen bytes and Cockpit static assets are served behind auth", async (t) => {
  const { hub, port } = await startTestApi(t);
  const auth = { Authorization: "Bearer test-token" };

  const unauth = await fetch(`http://127.0.0.1:${port}/v1/desk/state`);
  assert.equal(unauth.status, 401);
  const stateResponse = await fetch(`http://127.0.0.1:${port}/v1/desk/state`, {
    headers: auth,
  });
  assert.equal(stateResponse.status, 200);
  const state = await stateResponse.json();
  assert.equal(state.ok, true);
  assert.equal(state.activeRun, null);
  assert.equal(state.daemonVersion, "9.9.9");

  const screen = await fetch(`http://127.0.0.1:${port}/v1/desk/screen.jpg`, {
    headers: auth,
  });
  assert.equal(screen.status, 200);
  assert.equal(screen.headers.get("content-type"), "image/jpeg");
  assert.equal(screen.headers.get("cache-control"), "no-store");
  const bytes = Buffer.from(await screen.arrayBuffer());
  assert.equal(bytes[0], 0xff);

  const badAfter = await fetch(
    `http://127.0.0.1:${port}/v1/desk/events?after=abc`,
    { headers: auth },
  );
  assert.equal(badAfter.status, 400);

  hub.emit("run.started", { goal: "cook dinner" }, { runId: "run-1" });
  const controller = new AbortController();
  const sse = await fetch(`http://127.0.0.1:${port}/v1/desk/events?after=0`, {
    headers: auth,
    signal: controller.signal,
  });
  assert.equal(sse.status, 200);
  assert.match(sse.headers.get("content-type"), /text\/event-stream/);
  const reader = sse.body.getReader();
  let text = "";
  const deadline = Date.now() + 1500;
  while (Date.now() < deadline && !text.includes("run.started")) {
    const chunk = await reader.read();
    if (chunk.done) break;
    text += new TextDecoder().decode(chunk.value);
  }
  assert.match(text, /: connected/);
  assert.match(text, /"type":"run.started"/);
  assert.match(text, /"goal":"cook dinner"/);
  controller.abort();
  try {
    await reader.cancel();
  } catch {
    /* stream already cancelled */
  }

  for (const [path, type] of [
    ["/cockpit", /text\/html/],
    ["/cockpit.html", /text\/html/],
    ["/cockpit.css", /text\/css/],
    ["/cockpit.js", /text\/javascript/],
  ]) {
    const asset = await fetch(`http://127.0.0.1:${port}${path}`);
    assert.equal(asset.status, 200, path);
    assert.match(asset.headers.get("content-type"), type);
  }
});

test("Cockpit markup, CSS and JS are local, CSP-safe and wired to real endpoints", () => {
  const html = readDesk("cockpit.html");
  const css = readDesk("cockpit.css");
  const js = readDesk("cockpit.js");
  assert.doesNotMatch(html, /\sstyle\s*=/i);
  assert.doesNotMatch(html, /\son[a-z]+\s*=/i);
  assert.doesNotMatch(html, /https?:\/\/(?!127\.0\.0\.1)/);
  assert.doesNotMatch(css, /https?:\/\//);
  const scriptTags = [...html.matchAll(/<script\b[^>]*>/g)].map((m) => m[0]);
  assert.equal(scriptTags.length, 1);
  assert.match(scriptTags[0], /src="\/cockpit\.js"/);
  assert.equal(html.includes("<style"), false);
  for (const id of [
    "mission-form",
    "goal-input",
    "start-mission",
    "btn-pause",
    "btn-stop",
    "steer-form",
    "steer-input",
    "confirm-card",
    "confirm-allow",
    "confirm-deny",
    "screen-canvas",
    "goal-tree",
    "feed-list",
    "game-skill-stop",
    "game-release",
    "telemetry",
  ]) {
    assert.match(html, new RegExp(`\\bid="${id}"`), `missing #${id}`);
  }
  for (const route of [
    "/v1/desk/state",
    "/v1/desk/events",
    "/v1/desk/screen.jpg",
    "/v1/goals",
    "/v1/confirm",
    "/v1/game/skills",
    "/v1/game/release",
    "/v1/game/skill/stop",
  ]) {
    assert.ok(js.includes(route), `JS calls ${route}`);
  }
  assert.doesNotMatch(js, /\.innerHTML\s*=/);
  assert.doesNotMatch(js, /insertAdjacentHTML/);
  assert.match(css, /#0B0F14/i);
  assert.match(css, /#E6EDF5/i);
  assert.match(css, /prefers-reduced-motion/);
  assert.match(css, /max-width:\s*760px/);
  assert.match(css, /grid-template-columns:\s*minmax\(0,\s*1fr\)/);
});

test("Cockpit mobile layout enforces 44px tap targets, wraps headings and keeps button contrast", () => {
  const css = readDesk("cockpit.css");
  const mobileStart = css.indexOf("@media (max-width: 760px)");
  assert.ok(mobileStart >= 0, "mobile media query exists");
  const mobile = css.slice(mobileStart, css.indexOf("\n}", mobileStart) + 2);
  assert.match(mobile, /min-height:\s*44px/);
  assert.match(mobile, /min-width:\s*44px/);
  for (const selector of [
    ".ghost-btn",
    ".ctrl-btn",
    ".confirm-actions .btn",
    ".login-row input",
    ".steer-form input",
  ]) {
    assert.ok(
      mobile.includes(selector),
      `mobile tap-target rule covers ${selector}`,
    );
  }
  assert.match(
    mobile,
    /\.mission-title h1\s*\{[^}]*overflow-wrap:\s*anywhere/s,
  );
  assert.match(mobile, /\.mission-title h1\s*\{[^}]*white-space:\s*normal/s);
  assert.match(mobile, /\.mission-title h1\s*\{[^}]*overflow:\s*visible/s);
  assert.match(mobile, /\.steer-form\s*\{[^}]*flex-wrap:\s*wrap/s);
  assert.doesNotMatch(css, /\.app\s*\{[^}]*min-width:\s*\d{3,}px/s);
  assert.doesNotMatch(css, /\.deck\s*\{[^}]*min-width:\s*\d{3,}px/s);

  const hex = (value) => {
    const n = Number.parseInt(value.slice(1), 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  };
  const luminance = (value) => {
    const channels = hex(value).map((channel) => {
      const c = channel / 255;
      return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
  };
  const contrast = (a, b) => {
    const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
    return (hi + 0.05) / (lo + 0.05);
  };
  const token = (block, name) => {
    const match = block.match(new RegExp(`${name}:\\s*(#[0-9a-fA-F]{6})`));
    assert.ok(match, `token ${name} exists`);
    return match[1];
  };
  const lightMarker = 'html[data-theme="light"]';
  const dark = css.slice(0, css.indexOf(lightMarker));
  const light = css.slice(css.indexOf(lightMarker));
  for (const [name, block] of [
    ["dark", dark],
    ["light", light],
  ]) {
    assert.ok(
      contrast(token(block, "--accent"), token(block, "--ink-on-accent")) >=
        4.5,
      `${name} accent button contrast`,
    );
    assert.ok(
      contrast(token(block, "--warn"), token(block, "--ink-on-warn")) >= 4.5,
      `${name} warn button contrast`,
    );
  }
});

test("Cockpit CSS keeps the 12px type floor, 44px desktop targets and wrapping telemetry", () => {
  const css = readDesk("cockpit.css");
  const html = readDesk("cockpit.html");
  for (const match of css.matchAll(/font-size:\s*([0-9.]+)px/g)) {
    assert.ok(
      Number(match[1]) >= 12,
      `font-size ${match[1]}px is below the 12px floor`,
    );
  }
  const base = css.slice(0, css.indexOf("@media"));
  for (const selector of [
    ".ghost-btn",
    ".ctrl-btn",
    ".confirm-actions .btn",
    ".login-row input",
    ".steer-form input",
  ]) {
    const start = base.indexOf(`${selector} {`);
    assert.ok(start >= 0, `base rule ${selector} exists`);
    const block = base.slice(start, base.indexOf("}", start));
    assert.match(block, /min-height:\s*44px/, `${selector} min-height`);
  }
  assert.match(base, /\.tele-value\s*\{[^}]*overflow-wrap:\s*anywhere/s);
  assert.match(html, /\bid="feed-toggle"/);
  assert.match(css, /:focus-visible/);
});

test("daemon wires run events and steer into the desk state and hub", async (t) => {
  const root = tempDir(t);
  const stateDir = join(root, "state");
  const config = defaultConfig();
  config.confirm.stateDir = stateDir;
  config.executor.auditDir = join(stateDir, "runs");
  config.daemon = {
    enabled: true,
    host: "127.0.0.1",
    port: 0,
    tokenFile: null,
  };
  config.events = { ...config.events, heartbeatMs: 80 };
  let settleResolve;
  const settled = new Promise((resolveSettled) => {
    settleResolve = resolveSettled;
  });
  const handle = {
    settled,
    steer: (text) => ({ ok: true, text }),
    pause: () => {},
    resume: () => {},
    abort: (reason) => {
      queueMicrotask(() =>
        settleResolve({ status: "stopped_by_owner", reason }),
      );
    },
    status: () => ({
      status: "running",
      reason: null,
      paused: false,
      steps: 1,
      lastAction: "click_point",
      pending: null,
      question: null,
    }),
  };
  const runner = { start: async () => handle };
  const daemon = createControllerDaemon({
    config,
    env: { HOME: root, BRAID_HOME: root, PATH: "" },
    stateDir,
    sessionRunner: runner,
  });
  const started = await daemon.start();
  t.after(async () => {
    await daemon.stop();
  });
  const token = readFileSync(join(stateDir, "daemon.token"), "utf8").trim();
  const auth = { Authorization: `Bearer ${token}` };
  const newGoal = await fetch(`http://127.0.0.1:${started.port}/v1/goals`, {
    method: "POST",
    headers: { ...auth, "Content-Type": "application/json" },
    body: JSON.stringify({
      text: "open settings",
      mode: "new",
      source: "cockpit",
    }),
  });
  assert.equal(newGoal.status, 200);
  const steer = await fetch(`http://127.0.0.1:${started.port}/v1/goals`, {
    method: "POST",
    headers: { ...auth, "Content-Type": "application/json" },
    body: JSON.stringify({
      text: "focus first field",
      mode: "steer",
      source: "cockpit",
    }),
  });
  assert.equal(steer.status, 200);
  await new Promise((resolve) => setTimeout(resolve, 30));
  const response = await fetch(
    `http://127.0.0.1:${started.port}/v1/desk/state`,
    { headers: auth },
  );
  assert.equal(response.status, 200);
  const state = await response.json();
  assert.equal(state.activeRun.goal, "open settings");
  assert.equal(state.mission.title, "open settings");
  assert.ok(state.events.some((event) => event.type === "run.started"));
  assert.ok(state.events.some((event) => event.type === "steer.sent"));
  assert.ok(state.telemetry.events >= 2);
  assert.equal(state.telemetry.safetyMode, "yolo");
});
