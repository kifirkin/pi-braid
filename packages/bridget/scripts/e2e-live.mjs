#!/usr/bin/env node
/**
 * Live end-to-end proof for the Bridget daemon.
 *
 * Uses a throwaway BRIDGET_HOME, a dynamically chosen free port, and the real
 * Command Code model backend. Writes the full SSE event log to --events-out
 * (or <home>/events.jsonl) for the implementation report.
 */
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = fileURLToPath(new URL(".", import.meta.url));
const PKG_DIR = join(SCRIPT_DIR, "..");
const CLI = join(PKG_DIR, "src", "cli.mjs");

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--events-out") out.eventsOut = argv[++i];
  }
  return out;
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(fn, { timeoutMs = 20_000, label = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await sleep(50);
  }
  throw new Error(`timed out waiting for ${label}`);
}

function startDaemonProcess({ home, port, logPath }) {
  const out = [];
  const child = spawn(
    process.execPath,
    [CLI, "start", "--foreground", "--home", home, "--port", String(port)],
    {
      env: { ...process.env, BRIDGET_HOME: home },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (d) => out.push(d));
  child.stderr.on("data", (d) => out.push(d));
  child.on("close", () => {
    try {
      writeFileSync(logPath, out.join(""));
    } catch {
      // Log capture is diagnostic only.
    }
  });
  return child;
}

async function waitReady(home, port) {
  return waitFor(
    async () => {
      try {
        const response = await fetch(`http://127.0.0.1:${port}/v1/status`, {
          signal: AbortSignal.timeout(1000),
        });
        if (!response.ok) return null;
        const status = await response.json();
        return status.ok ? status : null;
      } catch {
        return null;
      }
    },
    { timeoutMs: 20_000, label: "daemon readiness" },
  );
}

async function connectEvents(port, events) {
  const controller = new AbortController();
  const response = await fetch(`http://127.0.0.1:${port}/v1/events`, {
    headers: { accept: "text/event-stream" },
    signal: controller.signal,
  });
  if (!response.ok || !response.body)
    throw new Error(`SSE failed: ${response.status}`);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const pump = (async () => {
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let index;
        while ((index = buffer.indexOf("\n\n")) !== -1) {
          const frame = buffer.slice(0, index);
          buffer = buffer.slice(index + 2);
          for (const line of frame.split("\n")) {
            if (!line.startsWith("data:")) continue;
            try {
              const event = JSON.parse(line.slice(5).trim());
              event._receivedAt = Date.now();
              events.push(event);
            } catch {
              // Ignore heartbeat or malformed frame.
            }
          }
        }
      }
    } catch {
      // Stream closed during shutdown.
    }
  })();
  return { controller, pump };
}

async function postMessage(port, text) {
  const startedAt = Date.now();
  const response = await fetch(`http://127.0.0.1:${port}/v1/message`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text }),
  });
  const body = await response.json();
  if (!body.ok)
    throw new Error(`POST /v1/message failed: ${JSON.stringify(body)}`);
  return { ...body, startedAt };
}

async function stopDaemon(port, child) {
  try {
    await fetch(`http://127.0.0.1:${port}/v1/stop`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
      signal: AbortSignal.timeout(2000),
    });
  } catch {
    // Fall through to signal shutdown.
  }
  const exited = await Promise.race([
    new Promise((resolve) => child.once("close", () => resolve(true))),
    sleep(5000).then(() => false),
  ]);
  if (!exited) {
    try {
      child.kill("SIGTERM");
    } catch {
      // Already gone.
    }
    await Promise.race([
      new Promise((resolve) => child.once("close", resolve)),
      sleep(3000),
    ]);
  }
  if (child.exitCode === null && child.signalCode === null) {
    try {
      child.kill("SIGKILL");
    } catch {
      // Already gone.
    }
  }
}

const options = parseArgs(process.argv.slice(2));
const home = mkdtempSync(join(tmpdir(), "bridget-e2e-"));
const eventsOut = options.eventsOut || join(home, "events.jsonl");
const report = { home, timings: {}, steps: [], eventsPath: eventsOut };
const children = [];
const sseControllers = [];

try {
  const port1 = await freePort();
  const daemon1 = startDaemonProcess({
    home,
    port: port1,
    logPath: join(home, "daemon1.log"),
  });
  children.push(daemon1);
  await waitReady(home, port1);
  const events = [];
  const sse = await connectEvents(port1, events);
  sseControllers.push(sse.controller);
  await waitFor(() => events.some((e) => e.type === "connected"), {
    timeoutMs: 5000,
    label: "SSE connect",
  });

  // Step 1: remember a fact and spawn a slow background worker.
  const step1Text =
    "Remember that my secret codename is QUASAR-77. Also spawn a background worker task that sleeps 10 seconds in bash and then computes 17*23 and replies with only the product. Acknowledge immediately without waiting for the task.";
  const msg1 = await postMessage(port1, step1Text);
  report.timings.postAck1Ms = Date.now() - msg1.startedAt;
  const reply1 = await waitFor(
    () =>
      events.find(
        (e) => e.type === "planner_message" && e.turnId === msg1.turnId,
      ),
    { timeoutMs: 60_000, label: "step 1 planner reply" },
  );
  const reply1Ms = reply1._receivedAt - msg1.startedAt;
  const tasksAfterReply = await (
    await fetch(`http://127.0.0.1:${port1}/v1/tasks`)
  ).json();
  const activeTask = tasksAfterReply.tasks.find(
    (t) => t.task_text.includes("17*23") || t.task_text.includes("sleep"),
  );
  report.timings.step1ReplyMs = reply1Ms;
  report.steps.push({
    step: 1,
    turnId: msg1.turnId,
    replyMs: reply1Ms,
    reply: reply1.text,
    taskId: activeTask?.task_id ?? null,
    taskStatusAtReply: activeTask?.status ?? null,
  });
  if (!activeTask) throw new Error("step 1 did not spawn a background task");
  if (activeTask.status !== "running" && activeTask.status !== "queued") {
    throw new Error(
      `step 1 task should still be active at reply time, got ${activeTask.status}`,
    );
  }
  if (reply1Ms >= 9000)
    throw new Error(
      `step 1 reply took ${reply1Ms}ms, not substantially below the 10s task`,
    );

  // Step 2: answer a memory + arithmetic question while the worker is still running.
  const msg2 = await postMessage(
    port1,
    "What is my secret codename, and what is 6*7? Reply briefly.",
  );
  const reply2 = await waitFor(
    () =>
      events.find(
        (e) => e.type === "planner_message" && e.turnId === msg2.turnId,
      ),
    { timeoutMs: 60_000, label: "step 2 planner reply" },
  );
  const reply2Ms = reply2._receivedAt - msg2.startedAt;
  report.timings.step2ReplyMs = reply2Ms;
  report.steps.push({
    step: 2,
    turnId: msg2.turnId,
    replyMs: reply2Ms,
    reply: reply2.text,
  });
  if (!reply2.text.includes("QUASAR-77"))
    throw new Error(`step 2 reply missing codename: ${reply2.text}`);
  if (!reply2.text.includes("42"))
    throw new Error(`step 2 reply missing 42: ${reply2.text}`);

  // Step 3: wait for the background task completion and proactive notification.
  const completed = await waitFor(
    () =>
      events.find(
        (e) => e.type === "task_completed" && e.taskId === activeTask.task_id,
      ),
    { timeoutMs: 120_000, label: "task completion" },
  );
  const notification = await waitFor(
    () =>
      events.find(
        (e) =>
          e.type === "planner_message" &&
          e.kind === "task_notification" &&
          e.taskId === activeTask.task_id,
      ),
    { timeoutMs: 60_000, label: "task notification message" },
  );
  report.timings.taskCompletedMs = completed._receivedAt - msg1.startedAt;
  report.steps.push({
    step: 3,
    taskId: activeTask.task_id,
    taskResult: completed.result,
    notification: notification.text,
  });
  if (!String(completed.result ?? "").includes("391")) {
    throw new Error(
      `worker result missing 391: ${JSON.stringify(completed.result)}`,
    );
  }
  if (!notification.text.includes("391")) {
    throw new Error(`task notification missing 391: ${notification.text}`);
  }

  // Step 4: graceful stop, fresh daemon on the same BRIDGET_HOME / SQLite DB.
  sse.controller.abort();
  await stopDaemon(port1, daemon1);
  const port2 = await freePort();
  const daemon2 = startDaemonProcess({
    home,
    port: port2,
    logPath: join(home, "daemon2.log"),
  });
  children.push(daemon2);
  await waitReady(home, port2);
  const events2 = [];
  const sse2 = await connectEvents(port2, events2);
  sseControllers.push(sse2.controller);
  await waitFor(() => events2.some((e) => e.type === "connected"), {
    timeoutMs: 5000,
    label: "SSE reconnect",
  });
  const msg3 = await postMessage(port2, "What is my secret codename?");
  const reply3 = await waitFor(
    () =>
      events2.find(
        (e) => e.type === "planner_message" && e.turnId === msg3.turnId,
      ),
    { timeoutMs: 60_000, label: "step 4 planner reply after restart" },
  );
  const reply3Ms = reply3._receivedAt - msg3.startedAt;
  report.timings.step4ReplyAfterRestartMs = reply3Ms;
  report.steps.push({
    step: 4,
    turnId: msg3.turnId,
    replyMs: reply3Ms,
    reply: reply3.text,
  });
  if (!reply3.text.includes("QUASAR-77")) {
    throw new Error(
      `step 4 reply after restart missing codename: ${reply3.text}`,
    );
  }
  sse2.controller.abort();
  await stopDaemon(port2, daemon2);

  const allEvents = [...events, ...events2];
  writeFileSync(
    eventsOut,
    allEvents.map((e) => JSON.stringify(e)).join("\n") + "\n",
  );
  report.ok = true;
  report.eventCount = allEvents.length;
  console.log(JSON.stringify(report, null, 2));
} catch (error) {
  report.ok = false;
  report.error = String(error?.stack ?? error);
  for (const controller of sseControllers) {
    try {
      controller.abort();
    } catch {
      // Already aborted.
    }
  }
  for (const child of children) {
    try {
      child.kill("SIGTERM");
    } catch {
      // Already exited.
    }
  }
  for (const name of ["daemon1.log", "daemon2.log"]) {
    const path = join(home, name);
    if (existsSync(path))
      report[name] = readFileSync(path, "utf8").slice(-4000);
  }
  console.log(JSON.stringify(report, null, 2));
  process.exitCode = 1;
} finally {
  await sleep(300);
  for (const child of children) {
    try {
      if (child.exitCode === null && child.signalCode === null)
        child.kill("SIGKILL");
    } catch {
      // Already exited.
    }
  }
  try {
    rmSync(home, { recursive: true, force: true });
  } catch {
    // Temp cleanup is best effort.
  }
}
