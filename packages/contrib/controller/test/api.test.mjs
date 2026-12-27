import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createApiHandler } from "../api.mjs";
import { defaultConfig } from "../config.mjs";
import { createControllerDaemon } from "../daemon.mjs";
import { writePending } from "../confirm-channel.mjs";
import {
  MAX_CHAT_MESSAGES,
  MAX_EVENTS,
  createInitialState,
  reduce,
} from "../desk/reducer.mjs";

function tempDir(t, prefix = "jev-api-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function baseEnv(root) {
  return { HOME: root, BRAID_HOME: root, PATH: "" };
}

function testConfig(stateDir, overrides = {}) {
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
  return { ...config, ...overrides };
}

function makeFakeHandle(goal, ctx) {
  let currentStatus = "running";
  let paused = false;
  let settleResolve;
  const settled = new Promise((resolveSettled) => {
    settleResolve = resolveSettled;
  });
  const calls = { steer: [], pause: 0, resume: 0, abort: [] };
  const handle = {
    runId: ctx?.runId ?? null,
    goal,
    auditPath: join(ctx?.runsDir ?? "", `${ctx?.runId ?? "run"}.jsonl`),
    calls,
    settled,
    steer(text) {
      calls.steer.push(text);
      return { ok: true, text };
    },
    pause() {
      paused = true;
      calls.pause++;
    },
    resume() {
      paused = false;
      calls.resume++;
    },
    abort(reason) {
      calls.abort.push(reason);
      currentStatus = "stopped_by_owner";
      queueMicrotask(() =>
        settleResolve({ status: "stopped_by_owner", reason }),
      );
      return { ok: true, status: "stopped_by_owner", reason };
    },
    status() {
      return {
        status: currentStatus,
        reason: null,
        paused,
        steps: 0,
        lastAction: null,
        pending: null,
        question: null,
      };
    },
    finish(result = { status: "done" }) {
      currentStatus = result.status ?? "done";
      settleResolve(result);
    },
  };
  return handle;
}

function makeFakeRunner() {
  const starts = [];
  const handles = [];
  return {
    starts,
    handles,
    async start(goal, ctx) {
      starts.push({ goal, ctx });
      const handle = makeFakeHandle(goal, ctx);
      handles.push(handle);
      return handle;
    },
  };
}

function rawRequest(
  port,
  {
    method = "GET",
    path = "/",
    headers = {},
    body = null,
    timeoutMs = 3000,
  } = {},
) {
  return new Promise((resolveRequest, rejectRequest) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port,
        method,
        path,
        headers: {
          ...(body !== null
            ? { "Content-Length": Buffer.byteLength(body) }
            : {}),
          ...headers,
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () =>
          resolveRequest({
            status: res.statusCode,
            headers: res.headers,
            text: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      },
    );
    const timer = setTimeout(() => {
      req.destroy(new Error("raw request timeout"));
    }, timeoutMs);
    req.on("error", (err) => {
      clearTimeout(timer);
      rejectRequest(err);
    });
    req.on("response", () => clearTimeout(timer));
    if (body !== null) req.write(body);
    req.end();
  });
}

async function apiFetch(
  port,
  path,
  { token = null, method = "GET", body = null, headers = {} } = {},
) {
  const authHeaders = token ? { Authorization: `Bearer ${token}` } : {};
  return fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: {
      ...authHeaders,
      ...(body !== null ? { "Content-Type": "application/json" } : {}),
      ...headers,
    },
    body:
      body !== null && typeof body !== "string" ? JSON.stringify(body) : body,
  });
}

function parseSseBlock(block) {
  const frame = { comment: null, id: null, data: null, lines: [] };
  for (const line of block.split("\n")) {
    frame.lines.push(line);
    if (line.startsWith(":")) {
      frame.comment = line.slice(1).trim();
    } else if (line.startsWith("id:")) {
      frame.id = Number(line.slice(3).trim());
    } else if (line.startsWith("data:")) {
      const value = line.slice(5).trimStart();
      frame.data = frame.data === null ? value : `${frame.data}\n${value}`;
    }
  }
  return frame;
}

async function openSse(port, { token, query = "", headers = {} } = {}) {
  const controller = new AbortController();
  const response = await fetch(`http://127.0.0.1:${port}/v1/events${query}`, {
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    signal: controller.signal,
  });
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const frames = [];
  let done = false;
  function extract() {
    let index;
    while ((index = buffer.indexOf("\n\n")) >= 0) {
      const block = buffer.slice(0, index);
      buffer = buffer.slice(index + 2);
      if (block.trim()) frames.push(parseSseBlock(block));
    }
  }
  async function readMore() {
    if (done) return false;
    const { value, done: streamDone } = await reader.read();
    if (streamDone) {
      done = true;
      return false;
    }
    buffer += decoder.decode(value, { stream: true });
    extract();
    return true;
  }
  async function nextFrame(timeoutMs = 2000) {
    const started = Date.now();
    while (frames.length === 0) {
      const remaining = timeoutMs - (Date.now() - started);
      if (remaining <= 0) throw new Error("sse frame timeout");
      let timer;
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("sse frame timeout")),
          remaining,
        );
      });
      let more;
      try {
        more = await Promise.race([readMore(), timeout]);
      } finally {
        clearTimeout(timer);
      }
      if (!more && frames.length === 0) throw new Error("sse stream closed");
    }
    return frames.shift();
  }
  async function nextEvent(timeoutMs = 2000) {
    while (true) {
      const frame = await nextFrame(timeoutMs);
      if (frame.data === null) continue;
      return { frame, envelope: JSON.parse(frame.data) };
    }
  }
  async function waitClosed(timeoutMs = 2000) {
    const started = Date.now();
    while (!done && Date.now() - started < timeoutMs) {
      const remaining = timeoutMs - (Date.now() - started);
      let timer;
      const timeout = new Promise((resolve) => {
        timer = setTimeout(resolve, remaining);
      });
      let more;
      try {
        more = await Promise.race([readMore(), timeout]);
      } catch {
        done = true;
        break;
      } finally {
        clearTimeout(timer);
      }
      if (!more) break;
    }
    return done;
  }
  return {
    response,
    nextFrame,
    nextEvent,
    waitClosed,
    close() {
      controller.abort();
    },
  };
}

async function waitFor(predicate, { timeoutMs = 1500, intervalMs = 10 } = {}) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return true;
    await new Promise((resolveWait) => setTimeout(resolveWait, intervalMs));
  }
  throw new Error("waitFor timed out");
}

async function startDaemon(
  t,
  { configOverrides = {}, daemonOverrides = {} } = {},
) {
  const root = tempDir(t);
  const stateDir = join(root, "state");
  const env = baseEnv(root);
  const runner = makeFakeRunner();
  const logs = [];
  const daemon = createControllerDaemon({
    config: testConfig(stateDir, configOverrides),
    env,
    stateDir,
    sessionRunner: runner,
    log: (kind, data) => logs.push({ kind, data }),
    ...daemonOverrides,
  });
  const started = await daemon.start();
  t.after(async () => {
    await daemon.stop();
  });
  const token = readFileSync(join(stateDir, "daemon.token"), "utf8").trim();
  return {
    root,
    stateDir,
    env,
    runner,
    logs,
    daemon,
    port: started.port,
    token,
  };
}

function validPending(stateDir, overrides = {}) {
  const now = Date.now();
  const pending = {
    confirmId: `confirm-${"ab".repeat(8)}`,
    runId: "run-confirm",
    goal: "send the message",
    proposed: { action: "click_element", target: "e1" },
    label: "Send",
    frameSeq: 2,
    askedAt: now,
    expiresAt: now + 60000,
    ...overrides,
  };
  writePending(stateDir, pending);
  return pending;
}

test("auth rejects missing or wrong tokens, issues the HttpOnly session cookie, and never logs the token", async (t) => {
  const { port, token, logs } = await startDaemon(t);
  const bodies = [];

  const noAuth = await apiFetch(port, "/v1/snapshot");
  assert.equal(noAuth.status, 401);
  bodies.push(await noAuth.text());
  const wrongBearer = await apiFetch(port, "/v1/snapshot", { token: "wrong" });
  assert.equal(wrongBearer.status, 401);
  bodies.push(await wrongBearer.text());
  const wrongCookie = await apiFetch(port, "/v1/snapshot", {
    headers: { Cookie: "controller_session=wrong" },
  });
  assert.equal(wrongCookie.status, 401);
  const goodBearer = await apiFetch(port, "/v1/snapshot", { token });
  assert.equal(goodBearer.status, 200);
  const snapshot = await goodBearer.json();
  assert.ok(snapshot.eventsCursor.lastSeq >= 1);

  const sessionNoType = await apiFetch(port, "/v1/session", {
    method: "POST",
    body: { token },
    headers: { "Content-Type": "text/plain" },
  });
  assert.equal(sessionNoType.status, 415);
  const sessionWrong = await apiFetch(port, "/v1/session", {
    method: "POST",
    body: { token: "nope" },
  });
  assert.equal(sessionWrong.status, 401);
  const sessionOk = await apiFetch(port, "/v1/session", {
    method: "POST",
    body: { token },
  });
  assert.equal(sessionOk.status, 200);
  const setCookie = sessionOk.headers.get("set-cookie");
  assert.match(setCookie, /controller_session=/);
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /SameSite=Strict/);
  assert.match(setCookie, /Path=\//);
  const cookieHeader = setCookie.split(";")[0];
  const withCookie = await apiFetch(port, "/v1/snapshot", {
    headers: { Cookie: cookieHeader },
  });
  assert.equal(withCookie.status, 200);

  const relocated = await rawRequest(port, {
    path: `/?token=${token}`,
    headers: { Host: `127.0.0.1:${port}` },
  });
  assert.equal(relocated.status, 302);
  assert.equal(relocated.headers.location, "/");
  assert.match(String(relocated.headers["set-cookie"]), /HttpOnly/);
  assert.equal(relocated.headers.location.includes("token"), false);
  const badRelocated = await rawRequest(port, {
    path: "/?token=wrong",
    headers: { Host: `127.0.0.1:${port}` },
  });
  assert.equal(badRelocated.status, 401);

  const allText = JSON.stringify([...logs, ...bodies]);
  assert.equal(
    allText.includes(token),
    false,
    "token never appears in logs or error bodies",
  );
});

test("host and origin checks reject non-loopback authorities before auth", async (t) => {
  const { port, token } = await startDaemon(t);
  const auth = { Authorization: `Bearer ${token}` };

  const evilHost = await rawRequest(port, {
    path: "/v1/snapshot",
    headers: { ...auth, Host: "evil.example" },
  });
  assert.equal(evilHost.status, 403);
  const loopbackHost = await rawRequest(port, {
    path: "/v1/snapshot",
    headers: { ...auth, Host: `127.0.0.1:${port}` },
  });
  assert.equal(loopbackHost.status, 200);
  const localhostHost = await rawRequest(port, {
    path: "/v1/snapshot",
    headers: { ...auth, Host: `localhost:${port}` },
  });
  assert.equal(localhostHost.status, 200);
  const ipv6Host = await rawRequest(port, {
    path: "/v1/snapshot",
    headers: { ...auth, Host: `[::1]:${port}` },
  });
  assert.equal(ipv6Host.status, 200);

  const evilOrigin = await rawRequest(port, {
    path: "/v1/snapshot",
    headers: { ...auth, Origin: "http://evil.example" },
  });
  assert.equal(evilOrigin.status, 403);
  const wrongPort = await rawRequest(port, {
    path: "/v1/snapshot",
    headers: { ...auth, Origin: "http://127.0.0.1:9999" },
  });
  assert.equal(wrongPort.status, 403);
  const nullOrigin = await rawRequest(port, {
    path: "/v1/snapshot",
    headers: { ...auth, Origin: "null" },
  });
  assert.equal(nullOrigin.status, 403);
  const goodOrigin = await rawRequest(port, {
    path: "/v1/snapshot",
    headers: { ...auth, Origin: `http://127.0.0.1:${port}` },
  });
  assert.equal(goodOrigin.status, 200);
  const localhostOrigin = await rawRequest(port, {
    path: "/v1/snapshot",
    headers: { ...auth, Origin: `http://localhost:${port}` },
  });
  assert.equal(localhostOrigin.status, 200);
});

test("POST bodies enforce JSON content type, parse errors and the 64 KiB cap", async (t) => {
  const { port, token } = await startDaemon(t);

  const wrongType = await apiFetch(port, "/v1/goals", {
    token,
    method: "POST",
    body: { text: "hi", mode: "new" },
    headers: { "Content-Type": "text/plain" },
  });
  assert.equal(wrongType.status, 415);
  const badJson = await apiFetch(port, "/v1/goals", {
    token,
    method: "POST",
    body: "{not json",
    headers: { "Content-Type": "application/json" },
  });
  assert.equal(badJson.status, 400);
  const arrayBody = await apiFetch(port, "/v1/goals", {
    token,
    method: "POST",
    body: "[]",
    headers: { "Content-Type": "application/json" },
  });
  assert.equal(arrayBody.status, 400);

  const bigBody = JSON.stringify({ text: "x".repeat(70000), mode: "new" });
  const tooLarge = await rawRequest(port, {
    method: "POST",
    path: "/v1/goals",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Host: `127.0.0.1:${port}`,
    },
    body: bigBody,
    timeoutMs: 3000,
  });
  assert.equal(tooLarge.status, 413);
  assert.equal(JSON.parse(tooLarge.text).reason, "payload_too_large");
});

test("static Desk assets are public, correctly typed and traversal is refused", async (t) => {
  const { port } = await startDaemon(t);

  const index = await apiFetch(port, "/");
  assert.equal(index.status, 200);
  assert.match(index.headers.get("content-type"), /text\/html/);
  assert.match(
    index.headers.get("content-security-policy"),
    /default-src 'self'/,
  );
  const html = await index.text();
  assert.match(html, /Controller Desk/);
  assert.match(html, /src="\/app\.js"/);
  assert.match(html, /href="\/style\.css"/);

  for (const [path, type] of [
    ["/app.js", /text\/javascript/],
    ["/style.css", /text\/css/],
    ["/reducer.mjs", /text\/javascript/],
    ["/desk/app.js", /text\/javascript/],
    ["/desk/style.css", /text\/css/],
  ]) {
    const asset = await apiFetch(port, path);
    assert.equal(asset.status, 200, path);
    assert.match(asset.headers.get("content-type"), type);
  }

  for (const path of [
    "/desk/..%2f..%2fpackage.json",
    "/%2e%2e/%2e%2e/package.json",
    "/desk/../daemon.mjs",
    "/desk/missing.js",
  ]) {
    const result = await rawRequest(port, {
      path,
      headers: { Host: `127.0.0.1:${port}` },
    });
    assert.ok(
      result.status === 403 || result.status === 404,
      `${path} answered ${result.status}`,
    );
    assert.equal(result.text.includes("pi-braid-contract"), false);
  }
});

test("snapshot, status, goals and confirm endpoints work over HTTP with bearer auth", async (t) => {
  const { port, token, stateDir, runner, daemon } = await startDaemon(t);

  const snapshotResponse = await apiFetch(port, "/v1/snapshot", { token });
  assert.equal(snapshotResponse.status, 200);
  const snapshot = await snapshotResponse.json();
  for (const key of [
    "status",
    "activeRun",
    "lastRun",
    "queue",
    "pendingConfirm",
    "voice",
    "eventsCursor",
  ]) {
    assert.ok(key in snapshot, `snapshot has ${key}`);
  }
  assert.equal(snapshot.activeRun, null);
  assert.equal(snapshot.lastRun, null);
  assert.deepEqual(snapshot.queue, []);
  assert.equal(snapshot.pendingConfirm, null);
  assert.equal(snapshot.voice.running, false);
  assert.equal(snapshot.voice.listening, false);
  assert.equal(snapshot.voice.managedByDaemon, false);

  const statusResponse = await apiFetch(port, "/v1/status", { token });
  assert.equal(statusResponse.status, 200);
  const status = await statusResponse.json();
  assert.equal(status.daemon.port, port);
  assert.ok(status.controller);
  assert.ok(status.runs);
  assert.ok(status.helpers);

  const newGoal = await apiFetch(port, "/v1/goals", {
    token,
    method: "POST",
    body: { text: "open settings", mode: "new", source: "desk" },
  });
  assert.equal(newGoal.status, 200);
  const started = await newGoal.json();
  assert.equal(started.accepted, true);
  assert.equal(started.queued, false);
  assert.equal(typeof started.runId, "string");
  assert.equal(runner.starts.length, 1);

  const queued = await apiFetch(port, "/v1/goals", {
    token,
    method: "POST",
    body: { text: "then dark mode", mode: "new", source: "desk" },
  });
  assert.equal(queued.status, 202);
  const queuedBody = await queued.json();
  assert.equal(queuedBody.queued, true);
  assert.equal(queuedBody.position, 1);

  const steer = await apiFetch(port, "/v1/goals", {
    token,
    method: "POST",
    body: { text: "click the switch", mode: "steer" },
  });
  assert.equal(steer.status, 200);
  assert.deepEqual(runner.handles[0].calls.steer, ["click the switch"]);
  const pause = await apiFetch(port, "/v1/goals", {
    token,
    method: "POST",
    body: { mode: "pause" },
  });
  assert.equal(pause.status, 200);
  const resume = await apiFetch(port, "/v1/goals", {
    token,
    method: "POST",
    body: { mode: "resume" },
  });
  assert.equal(resume.status, 200);
  const stop = await apiFetch(port, "/v1/goals", {
    token,
    method: "POST",
    body: { mode: "stop" },
  });
  assert.equal(stop.status, 200);
  assert.deepEqual(runner.handles[0].calls.abort, ["owner_stop"]);

  const invalidMode = await apiFetch(port, "/v1/goals", {
    token,
    method: "POST",
    body: { text: "x", mode: "bogus" },
  });
  assert.equal(invalidMode.status, 400);

  const noPending = await apiFetch(port, "/v1/confirm", {
    token,
    method: "POST",
    body: { decision: "allow" },
  });
  assert.equal(noPending.status, 409);
  assert.equal((await noPending.json()).reason, "no_pending_confirmation");
  const badDecision = await apiFetch(port, "/v1/confirm", {
    token,
    method: "POST",
    body: { confirmId: "confirm-0123456789abcdef", decision: "nope" },
  });
  assert.equal(badDecision.status, 400);

  const pending = validPending(stateDir);
  const withPending = await apiFetch(port, "/v1/snapshot", { token });
  const pendingSnapshot = await withPending.json();
  assert.equal(pendingSnapshot.pendingConfirm.confirmId, pending.confirmId);
  assert.equal(pendingSnapshot.pendingConfirm.proposed.action, "click_element");
  const confirmed = await apiFetch(port, "/v1/confirm", {
    token,
    method: "POST",
    body: { confirmId: pending.confirmId, decision: "allow" },
  });
  assert.equal(confirmed.status, 200);
  assert.deepEqual(await confirmed.json(), {
    ok: true,
    confirmId: pending.confirmId,
    decision: "allow",
  });
  const again = await apiFetch(port, "/v1/confirm", {
    token,
    method: "POST",
    body: { confirmId: pending.confirmId, decision: "allow" },
  });
  assert.equal(again.status, 409);
  const types = daemon.events.ring.map((event) => event.type);
  assert.ok(types.includes("confirm.requested"));
  assert.ok(types.includes("confirm.resolved"));
});

test("SSE streams live default-message envelopes, replays by since and Last-Event-ID, resyncs ahead cursors and sends heartbeats", async (t) => {
  const { port, token, daemon, runner } = await startDaemon(t, {
    configOverrides: {
      events: {
        ring: 2000,
        maxBytes: 4194304,
        clientQueue: 256,
        heartbeatMs: 80,
      },
    },
  });

  const unauth = await apiFetch(port, "/v1/events");
  assert.equal(unauth.status, 401);

  const sse = await openSse(port, { token });
  assert.equal(sse.response.status, 200);
  assert.match(sse.response.headers.get("content-type"), /text\/event-stream/);
  const connected = await sse.nextFrame();
  assert.equal(connected.comment, "connected");
  const heartbeat = await sse.nextFrame(1500);
  assert.match(heartbeat.comment ?? "", /^hb \d+$/);

  const goal = await apiFetch(port, "/v1/goals", {
    token,
    method: "POST",
    body: { text: "live goal", mode: "new", source: "desk" },
  });
  assert.equal(goal.status, 200);
  const runId = (await goal.json()).runId;
  const { frame, envelope } = await sse.nextEvent();
  assert.equal(envelope.type, "run.started");
  assert.equal(envelope.runId, runId);
  assert.equal(envelope.payload.goal, "live goal");
  assert.equal(frame.id, envelope.seq);
  for (const key of ["v", "seq", "at", "runId", "type", "payload"]) {
    assert.ok(key in envelope, `envelope has ${key}`);
  }
  assert.equal(
    frame.lines.some((line) => line.startsWith("event:")),
    false,
    "frames use default message events",
  );
  sse.close();
  await waitFor(() => daemon.statusSnapshot().daemon.clients === 0);

  const alpha = daemon.events.emit("test.alpha", { n: 1 });
  const beta = daemon.events.emit("test.beta", { n: 2 });

  const replay = await openSse(port, {
    token,
    query: `?since=${alpha.seq - 1}`,
  });
  const firstReplay = await replay.nextEvent();
  assert.equal(firstReplay.envelope.seq, alpha.seq);
  assert.equal(firstReplay.envelope.type, "test.alpha");
  const secondReplay = await replay.nextEvent();
  assert.equal(secondReplay.envelope.seq, beta.seq);
  assert.equal(secondReplay.envelope.type, "test.beta");
  replay.close();

  const headerReplay = await openSse(port, {
    token,
    headers: { "Last-Event-ID": String(alpha.seq) },
  });
  const replayedByHeader = await headerReplay.nextEvent();
  assert.equal(replayedByHeader.envelope.seq, beta.seq);
  assert.equal(replayedByHeader.envelope.type, "test.beta");
  const gamma = daemon.events.emit("test.gamma", { n: 3 });
  const liveAfterHeader = await headerReplay.nextEvent();
  assert.equal(liveAfterHeader.envelope.seq, gamma.seq);
  assert.equal(liveAfterHeader.envelope.type, "test.gamma");
  headerReplay.close();
  await waitFor(() => daemon.statusSnapshot().daemon.clients === 0);

  const lastBefore = daemon.events.lastSeq;
  const ahead = await openSse(port, {
    token,
    query: `?since=${lastBefore + 50}`,
  });
  const resync = await ahead.nextEvent();
  assert.equal(resync.envelope.type, "resync");
  assert.equal(resync.envelope.payload.reason, "replay_gap");
  assert.equal(resync.envelope.seq, lastBefore);
  assert.equal(resync.frame.id, lastBefore);
  assert.equal(
    daemon.events.lastSeq,
    lastBefore,
    "resync does not consume a sequence",
  );
  ahead.close();

  const badSince = await apiFetch(port, "/v1/events?since=abc", { token });
  assert.equal(badSince.status, 400);

  const closing = await openSse(port, { token });
  await closing.nextFrame();
  await daemon.stop();
  assert.equal(await closing.waitClosed(1500), true);
  void runner;
});

test("Desk reducer tracks snapshot, run lifecycle, confirmations, resync and the 100-entry event ring", () => {
  let state = createInitialState();
  assert.equal(state.connection, "connecting");
  assert.equal(state.needsSnapshot, false);

  state = reduce(state, { type: "sse.error" });
  assert.equal(state.connection, "reconnecting");
  state = reduce(state, { type: "sse.open" });
  assert.equal(state.connection, "connected");

  state = reduce(state, {
    type: "snapshot",
    snapshot: {
      status: { daemon: { pid: 1 } },
      activeRun: null,
      queue: [{ position: 1, goal: "queued goal", source: "desk" }],
      pendingConfirm: null,
      voice: { running: true, listening: false },
      eventsCursor: { lastSeq: 7, oldestSeq: 1 },
    },
  });
  assert.equal(state.snapshotLoaded, true);
  assert.equal(state.eventsCursor.lastSeq, 7);
  assert.equal(state.queue.length, 1);
  assert.equal(state.voice.running, true);

  const event = (seq, type, payload = {}, runId = null) =>
    reduce(state, {
      type: "event",
      envelope: { v: 1, seq, at: 1000 + seq, runId, type, payload },
    });

  state = event(8, "run.queued", { position: 2, goal: "later", source: "cli" });
  assert.deepEqual(
    state.queue.map((item) => item.goal),
    ["queued goal", "later"],
  );
  state = event(
    9,
    "run.started",
    { runId: "run-1", goal: "queued goal", source: "desk" },
    "run-1",
  );
  assert.equal(state.activeRun.runId, "run-1");
  assert.equal(state.activeRun.status, "running");
  assert.deepEqual(
    state.queue.map((item) => item.goal),
    ["later"],
  );
  assert.equal(state.queue[0].position, 1);
  state = event(10, "run.paused", { runId: "run-1" }, "run-1");
  assert.equal(state.activeRun.paused, true);
  state = event(11, "run.resumed", { runId: "run-1" }, "run-1");
  assert.equal(state.activeRun.paused, false);
  state = event(
    12,
    "run.stopped",
    { runId: "run-1", reason: "owner_stop" },
    "run-1",
  );
  assert.equal(state.activeRun.status, "stopped_by_owner");
  assert.equal(state.activeRun.reason, "owner_stop");
  state = event(
    13,
    "run.settled",
    { runId: "run-1", status: "stopped_by_owner" },
    "run-1",
  );
  assert.equal(state.activeRun, null);
  assert.equal(state.eventsCursor.lastSeq, 13);

  const confirmEvent = (seq, type, payload) => event(seq, type, payload);
  state = confirmEvent(14, "confirm.requested", {
    confirmId: "confirm-0123456789abcdef",
    goal: "send it",
    proposed: { action: "click_element", target: "e1" },
    expiresAt: 999999,
  });
  assert.equal(state.pendingConfirm.confirmId, "confirm-0123456789abcdef");
  state = confirmEvent(15, "confirm.resolved", {
    confirmId: "confirm-ffffffffffffffff",
    ok: true,
  });
  assert.ok(state.pendingConfirm, "a mismatched confirm id leaves the card");
  state = confirmEvent(16, "confirm.resolved", {
    confirmId: "confirm-0123456789abcdef",
    ok: true,
  });
  assert.equal(state.pendingConfirm, null);
  state = confirmEvent(17, "confirm.requested", {
    confirmId: "confirm-bbbbbbbbbbbbbbbb",
    goal: "delete it",
    proposed: { action: "click_element", target: "e2" },
  });
  assert.ok(state.pendingConfirm);
  state = confirmEvent(18, "confirm.expired", {
    confirmId: "confirm-bbbbbbbbbbbbbbbb",
    reason: "expired",
  });
  assert.equal(state.pendingConfirm, null);

  state = event(19, "resync", { reason: "replay_gap", oldestSeq: 1 });
  assert.equal(state.needsSnapshot, true);
  state = reduce(state, {
    type: "snapshot",
    snapshot: { eventsCursor: { lastSeq: 19, oldestSeq: 1 }, queue: [] },
  });
  assert.equal(state.needsSnapshot, false);

  state = reduce(state, {
    type: "event",
    envelope: {
      v: 1,
      seq: 20,
      at: 1020,
      runId: "run-x",
      type: "run.started",
      payload: { runId: "run-x", goal: "x" },
    },
  });
  assert.equal(state.activeRun.runId, "run-x");
  state = event(
    21,
    "run.interrupted",
    { runId: "run-x", reason: "daemon_restart" },
    "run-x",
  );
  assert.equal(state.activeRun, null);

  for (let i = 0; i < MAX_EVENTS + 25; i++) {
    state = reduce(state, {
      type: "event",
      envelope: {
        v: 1,
        seq: 30 + i,
        at: 2000 + i,
        runId: null,
        type: "tick",
        payload: { i },
      },
    });
  }
  assert.equal(state.events.length, MAX_EVENTS);
  assert.equal(state.events[0].seq, 30 + 25);
  assert.equal(state.events[state.events.length - 1].seq, 30 + MAX_EVENTS + 24);
});

test("stop closes open SSE clients and releases the lock", async (t) => {
  const { port, token, daemon, stateDir } = await startDaemon(t);
  const sse = await openSse(port, { token });
  await sse.nextFrame();
  assert.equal(daemon.statusSnapshot().daemon.clients, 1);
  await daemon.stop();
  assert.equal(await sse.waitClosed(1500), true);
  assert.equal(daemon.statusSnapshot().daemon.clients, 0);
  assert.equal(existsSync(join(stateDir, "daemon.lock")), false);
});

function makeChatAnswer(record = []) {
  return async (request) => {
    record.push(request);
    return { ok: true, text: `reply: ${request.text}` };
  };
}

test("chat endpoints enforce auth, origin, content type and validation and expose history", async (t) => {
  const chatRequests = [];
  const { port, token, stateDir } = await startDaemon(t, {
    daemonOverrides: { chatAnswer: makeChatAnswer(chatRequests) },
  });

  const unauthGet = await apiFetch(port, "/v1/chat");
  assert.equal(unauthGet.status, 401);
  const unauthPost = await apiFetch(port, "/v1/chat", {
    method: "POST",
    body: { text: "hi", mode: "chat" },
  });
  assert.equal(unauthPost.status, 401);

  const evilOrigin = await rawRequest(port, {
    method: "POST",
    path: "/v1/chat",
    headers: {
      Authorization: `Bearer ${token}`,
      Origin: "http://evil.example",
      "Content-Type": "application/json",
      Host: `127.0.0.1:${port}`,
    },
    body: JSON.stringify({ text: "hi", mode: "chat" }),
  });
  assert.equal(evilOrigin.status, 403);
  assert.equal(JSON.parse(evilOrigin.text).reason, "forbidden_origin");

  const wrongType = await apiFetch(port, "/v1/chat", {
    token,
    method: "POST",
    body: { text: "hi", mode: "chat" },
    headers: { "Content-Type": "text/plain" },
  });
  assert.equal(wrongType.status, 415);

  const badJson = await apiFetch(port, "/v1/chat", {
    token,
    method: "POST",
    body: "{not json",
    headers: { "Content-Type": "application/json" },
  });
  assert.equal(badJson.status, 400);
  assert.equal((await badJson.json()).reason, "invalid_json");

  const emptyText = await apiFetch(port, "/v1/chat", {
    token,
    method: "POST",
    body: { text: "   ", mode: "chat" },
  });
  assert.equal(emptyText.status, 400);
  assert.equal((await emptyText.json()).reason, "text_required");

  const longText = await apiFetch(port, "/v1/chat", {
    token,
    method: "POST",
    body: { text: "x".repeat(4001), mode: "chat" },
  });
  assert.equal(longText.status, 400);
  assert.equal((await longText.json()).reason, "text_too_long");

  const bigBody = JSON.stringify({ text: "x".repeat(70000), mode: "chat" });
  const tooLarge = await rawRequest(port, {
    method: "POST",
    path: "/v1/chat",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Host: `127.0.0.1:${port}`,
    },
    body: bigBody,
  });
  assert.equal(tooLarge.status, 413);
  assert.equal(JSON.parse(tooLarge.text).reason, "payload_too_large");

  const badMode = await apiFetch(port, "/v1/chat", {
    token,
    method: "POST",
    body: { text: "hi", mode: "bogus" },
  });
  assert.equal(badMode.status, 400);
  assert.equal((await badMode.json()).reason, "invalid_mode");

  const methodNotAllowed = await apiFetch(port, "/v1/chat", {
    token,
    method: "DELETE",
  });
  assert.equal(methodNotAllowed.status, 405);

  const ok = await apiFetch(port, "/v1/chat", {
    token,
    method: "POST",
    body: { text: "привет", mode: "chat" },
  });
  assert.equal(ok.status, 200);
  const payload = await ok.json();
  assert.equal(payload.ok, true);
  assert.equal(payload.result.ok, true);
  assert.equal(payload.result.kind, "reply");
  assert.equal(payload.result.text, "reply: привет");
  assert.ok(Array.isArray(payload.messages));
  assert.equal(payload.messages.length, 2);
  assert.equal(payload.messages[0].role, "user");
  assert.equal(payload.messages[0].text, "привет");
  assert.equal(payload.messages[1].role, "assistant");
  assert.equal(payload.messages[1].text, "reply: привет");
  assert.equal(chatRequests.length, 1);
  assert.equal(chatRequests[0].text, "привет");
  assert.deepEqual(chatRequests[0].history, []);
  assert.deepEqual(chatRequests[0].goalStatus, {
    activeRun: null,
    queue: [],
    lastRun: null,
  });

  const historyResponse = await apiFetch(port, "/v1/chat", { token });
  assert.equal(historyResponse.status, 200);
  const historyBody = await historyResponse.json();
  assert.equal(historyBody.ok, true);
  assert.deepEqual(
    historyBody.chat.messages.map((message) => message.id),
    ["m1", "m2"],
  );
  assert.deepEqual(historyBody.chat.activeSession, {
    activeRun: null,
    queue: [],
  });

  const snapshotResponse = await apiFetch(port, "/v1/snapshot", { token });
  const snapshot = await snapshotResponse.json();
  assert.equal(snapshot.chat.messages.length, 2);

  // The cookie session from /v1/session authorizes chat identically.
  const session = await apiFetch(port, "/v1/session", {
    method: "POST",
    body: { token },
  });
  const cookieHeader = session.headers.get("set-cookie").split(";")[0];
  const viaCookie = await apiFetch(port, "/v1/chat", {
    method: "POST",
    body: { text: "hello again", mode: "chat" },
    headers: { Cookie: cookieHeader },
  });
  assert.equal(viaCookie.status, 200);
  const viaCookieBody = await viaCookie.json();
  assert.equal(viaCookieBody.result.text, "reply: hello again");
  assert.equal(viaCookieBody.messages.length, 4);
  assert.ok(existsSync(join(stateDir, "daemon.token")));
});

test("chat.message events stream over SSE and replay by since", async (t) => {
  const { port, token } = await startDaemon(t, {
    daemonOverrides: { chatAnswer: makeChatAnswer() },
  });
  const sse = await openSse(port, { token });

  const response = await apiFetch(port, "/v1/chat", {
    token,
    method: "POST",
    body: { text: "привет", mode: "chat" },
  });
  assert.equal(response.status, 200);

  const first = await sse.nextEvent();
  assert.equal(first.envelope.type, "chat.message");
  assert.equal(first.envelope.payload.id, "m1");
  assert.equal(first.envelope.payload.role, "user");
  assert.equal(first.envelope.payload.kind, "chat");
  assert.equal(first.envelope.payload.text, "привет");
  assert.equal(first.frame.id, first.envelope.seq);

  const second = await sse.nextEvent();
  assert.equal(second.envelope.type, "chat.message");
  assert.equal(second.envelope.payload.id, "m2");
  assert.equal(second.envelope.payload.role, "assistant");
  assert.equal(second.envelope.payload.kind, "reply");
  assert.equal(second.envelope.payload.text, "reply: привет");
  assert.ok(second.envelope.seq > first.envelope.seq);
  sse.close();

  const replay = await openSse(port, {
    token,
    query: `?since=${first.envelope.seq - 1}`,
  });
  const replayedFirst = await replay.nextEvent();
  assert.equal(replayedFirst.envelope.type, "chat.message");
  assert.equal(replayedFirst.envelope.seq, first.envelope.seq);
  assert.equal(replayedFirst.envelope.payload.id, "m1");
  const replayedSecond = await replay.nextEvent();
  assert.equal(replayedSecond.envelope.seq, second.envelope.seq);
  assert.equal(replayedSecond.envelope.payload.id, "m2");
  replay.close();
});

test("chat routes answer 503 chat_unavailable when the handler has no conversation", async (t) => {
  const daemon = {
    snapshot: () => ({ activeRun: null, queue: [] }),
    statusSnapshot: () => ({ daemon: {} }),
    submitGoal: async () => ({ status: 200, body: {} }),
    answerConfirm: async () => ({ status: 200, body: {} }),
  };
  const api = createApiHandler({ daemon, token: "test-token" });
  const server = createServer(api.handle);
  await new Promise((resolveListen) =>
    server.listen(0, "127.0.0.1", resolveListen),
  );
  t.after(() => new Promise((resolveClose) => server.close(resolveClose)));
  const port = server.address().port;
  const auth = { Authorization: "Bearer test-token" };

  const get = await fetch(`http://127.0.0.1:${port}/v1/chat`, {
    headers: auth,
  });
  assert.equal(get.status, 503);
  assert.deepEqual(await get.json(), {
    ok: false,
    reason: "chat_unavailable",
  });

  const post = await fetch(`http://127.0.0.1:${port}/v1/chat`, {
    method: "POST",
    headers: { ...auth, "Content-Type": "application/json" },
    body: JSON.stringify({ text: "hi", mode: "chat" }),
  });
  assert.equal(post.status, 503);
  assert.equal((await post.json()).reason, "chat_unavailable");
});

test("Desk reducer handles chat messages, dedup, optimistic rows, snapshot replace and the chat bound", () => {
  let state = createInitialState();
  assert.deepEqual(state.chat, []);

  state = reduce(state, {
    type: "snapshot",
    snapshot: {
      eventsCursor: { lastSeq: 1, oldestSeq: 1 },
      queue: [],
      chat: {
        messages: [
          { id: "m1", role: "user", kind: "chat", text: "hello", at: 10 },
          {
            id: "m2",
            role: "assistant",
            kind: "reply",
            text: "<b>not markup</b>",
            at: 11,
          },
          { id: "m2", role: "assistant", kind: "reply", text: "dup", at: 12 },
        ],
        activeSession: { activeRun: null, queue: [] },
      },
    },
  });
  assert.deepEqual(
    state.chat.map((message) => message.id),
    ["m1", "m2"],
  );
  assert.equal(state.chat[1].text, "<b>not markup</b>");

  const event = (seq, type, payload) =>
    reduce(state, {
      type: "event",
      envelope: { v: 1, seq, at: 100 + seq, runId: null, type, payload },
    });

  state = event(2, "chat.message", {
    id: "m3",
    role: "assistant",
    kind: "reply",
    text: "live",
    at: 13,
  });
  assert.deepEqual(
    state.chat.map((message) => message.id),
    ["m1", "m2", "m3"],
  );
  // Same id arriving twice never double-renders.
  state = event(3, "chat.message", {
    id: "m3",
    role: "assistant",
    kind: "reply",
    text: "live",
    at: 13,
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
  // The server's user message replaces the optimistic row and its id dedups.
  state = event(4, "chat.message", {
    id: "m4",
    role: "user",
    kind: "chat",
    text: "optimistic",
    at: 15,
  });
  assert.equal(state.chat.length, 4);
  assert.equal(state.chat[3].id, "m4");
  assert.equal(state.chat[3].pending, undefined);

  state = reduce(state, {
    type: "chat.pending",
    message: {
      id: "pending-2",
      role: "user",
      kind: "pending",
      text: "x",
      at: 16,
    },
  });
  state = reduce(state, { type: "chat.clear-pending" });
  assert.equal(
    state.chat.some((message) => message.pending === true),
    false,
  );

  // A fresh snapshot replaces the list instead of appending to it.
  state = reduce(state, {
    type: "snapshot",
    snapshot: {
      eventsCursor: { lastSeq: 4, oldestSeq: 1 },
      queue: [],
      chat: {
        messages: [
          { id: "m9", role: "assistant", kind: "reply", text: "fresh", at: 20 },
        ],
      },
    },
  });
  assert.deepEqual(
    state.chat.map((message) => message.id),
    ["m9"],
  );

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
  assert.equal(
    state.chat[0].id,
    `x${MAX_CHAT_MESSAGES + 4 - (MAX_CHAT_MESSAGES - 1)}`,
  );
  assert.equal(state.chat.at(-1).id, `x${MAX_CHAT_MESSAGES + 4}`);
});

test("voice endpoints require auth and forward start and stop to the daemon", async (t) => {
  let busy = true;
  const drivers = [];
  const { port, token, daemon } = await startDaemon(t, {
    daemonOverrides: {
      voiceOwnerCheck: () =>
        busy ? { busy: true, pids: [901] } : { busy: false, pids: [] },
      voiceDriverFactory: (opts) => {
        const state = { running: true, listening: true, pid: 6060 };
        const driver = {
          opts,
          status: () => ({ ...state }),
          done: new Promise(() => {}),
          shutdown: async (reason) => {
            state.running = false;
            state.listening = false;
            return { ok: true, reason };
          },
        };
        drivers.push(driver);
        return driver;
      },
    },
  });

  const unauth = await apiFetch(port, "/v1/voice/start", {
    method: "POST",
    body: {},
  });
  assert.equal(unauth.status, 401);
  const unauthStop = await apiFetch(port, "/v1/voice/stop", {
    method: "POST",
    body: {},
  });
  assert.equal(unauthStop.status, 401);

  const wrongMethod = await apiFetch(port, "/v1/voice/start", { token });
  assert.equal(wrongMethod.status, 405);
  assert.equal((await wrongMethod.json()).reason, "method_not_allowed");

  const busyStart = await apiFetch(port, "/v1/voice/start", {
    token,
    method: "POST",
    body: {},
  });
  assert.equal(busyStart.status, 409);
  const busyBody = await busyStart.json();
  assert.equal(busyBody.ok, false);
  assert.equal(busyBody.reason, "voice_owner_busy");
  assert.deepEqual(busyBody.pids, [901]);
  assert.equal(drivers.length, 0);

  busy = false;
  const started = await apiFetch(port, "/v1/voice/start", {
    token,
    method: "POST",
    body: {},
  });
  assert.equal(started.status, 200);
  const startedBody = await started.json();
  assert.equal(startedBody.ok, true);
  assert.equal(startedBody.voice.managedByDaemon, true);
  assert.equal(drivers.length, 1);

  const snapshotResponse = await apiFetch(port, "/v1/snapshot", { token });
  const snapshot = await snapshotResponse.json();
  assert.equal(snapshot.voice.managedByDaemon, true);
  assert.equal(snapshot.voice.running, true);
  assert.equal("lastRun" in snapshot, true);

  const stopped = await apiFetch(port, "/v1/voice/stop", {
    token,
    method: "POST",
    body: {},
  });
  assert.equal(stopped.status, 200);
  const stoppedBody = await stopped.json();
  assert.equal(stoppedBody.ok, true);
  assert.equal(stoppedBody.voice.managedByDaemon, false);
  assert.equal(stoppedBody.voice.running, false);
  assert.equal(daemon.snapshot().voice.managedByDaemon, false);
  const voiceEvents = daemon.events.ring.filter(
    (event) => event.type === "voice.state",
  );
  assert.ok(voiceEvents.length >= 2);
});
