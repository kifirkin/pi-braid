#!/usr/bin/env node
/**
 * Bridget CLI: start, stop, status, send, attach, tasks.
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defaultIsPidAlive } from "./store.mjs";
import { readLock, resolveHome, startDaemon } from "./daemon.mjs";

const SELF = fileURLToPath(import.meta.url);

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === "--foreground" || token === "--wait") {
      flags[token.slice(2)] = true;
    } else if (token === "--home" || token === "--port") {
      flags[token.slice(2)] = argv[++i];
    } else if (token.startsWith("--home=")) {
      flags.home = token.slice("--home=".length);
    } else if (token.startsWith("--port=")) {
      flags.port = token.slice("--port=".length);
    } else {
      positional.push(token);
    }
  }
  return { positional, flags };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function fetchJson(url, options = {}) {
  const response = await fetch(url, {
    ...options,
    headers: { "content-type": "application/json", ...(options.headers || {}) },
    signal: options.signal || AbortSignal.timeout(5000),
  });
  return response.json();
}

async function waitForLock(home, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const lock = readLock(home);
    if (lock && lock.port && defaultIsPidAlive(lock.pid)) return lock;
    await sleep(100);
  }
  throw new Error("bridget daemon did not become ready in time");
}

async function requireLock(home) {
  const lock = readLock(home);
  if (!lock) throw new Error(`no bridget daemon running for home ${home}`);
  return lock;
}

async function cmdStart(home, flags) {
  const port = flags.port ? Number(flags.port) : undefined;
  if (flags.foreground) {
    const daemon = await startDaemon({
      home,
      port,
      handleSignals: true,
      exitOnStop: true,
    });
    console.log(
      JSON.stringify(
        {
          ok: true,
          pid: process.pid,
          port: daemon.port,
          home: daemon.home,
          dbPath: daemon.dbPath,
          model: daemon.model,
        },
        null,
        2,
      ),
    );
    return;
  }
  const args = [SELF, "start", "--foreground", "--home", home];
  if (flags.port) args.push("--port", String(flags.port));
  const child = spawn(process.execPath, args, {
    detached: true,
    stdio: "ignore",
    env: process.env,
  });
  child.unref();
  const lock = await waitForLock(home);
  const status = await fetchJson(`http://127.0.0.1:${lock.port}/v1/status`);
  console.log(
    JSON.stringify(
      {
        ok: true,
        pid: lock.pid,
        port: lock.port,
        home,
        dbPath: lock.dbPath,
        model: status.model,
      },
      null,
      2,
    ),
  );
}

async function cmdStop(home) {
  const lock = readLock(home);
  if (!lock || !defaultIsPidAlive(lock.pid)) {
    console.log(JSON.stringify({ ok: true, running: false }));
    return;
  }
  if (lock.port) {
    try {
      await fetchJson(`http://127.0.0.1:${lock.port}/v1/stop`, {
        method: "POST",
        body: "{}",
      });
    } catch {
      // Fall through to signal-based shutdown if the HTTP stop endpoint is gone.
    }
  }
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && defaultIsPidAlive(lock.pid)) await sleep(100);
  if (defaultIsPidAlive(lock.pid)) {
    try {
      process.kill(lock.pid, "SIGTERM");
    } catch {
      // Process may have exited just before the signal.
    }
    const grace = Date.now() + 3000;
    while (Date.now() < grace && defaultIsPidAlive(lock.pid)) await sleep(100);
  }
  console.log(
    JSON.stringify({
      ok: true,
      running: defaultIsPidAlive(lock.pid),
      pid: lock.pid,
    }),
  );
}

async function cmdStatus(home) {
  const lock = readLock(home);
  if (!lock) {
    console.log(JSON.stringify({ ok: true, running: false }));
    return;
  }
  try {
    const status = await fetchJson(`http://127.0.0.1:${lock.port}/v1/status`);
    console.log(
      JSON.stringify({ ok: true, running: true, ...status }, null, 2),
    );
  } catch (error) {
    console.log(
      JSON.stringify(
        { ok: false, running: false, pid: lock.pid, error: error.message },
        null,
        2,
      ),
    );
    process.exitCode = 1;
  }
}

async function cmdSend(home, flags, text) {
  if (!text) throw new Error("usage: bridget send [--wait] <text>");
  const lock = await requireLock(home);
  const result = await fetchJson(`http://127.0.0.1:${lock.port}/v1/message`, {
    method: "POST",
    body: JSON.stringify({ text }),
  });
  if (!result.ok) throw new Error(result.error || "message rejected");
  if (!flags.wait) {
    console.log(JSON.stringify(result));
    return;
  }
  const reply = await new Promise((resolve, reject) => {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
      reject(new Error("timed out waiting for planner reply"));
    }, 120_000);
    const done = (value) => {
      clearTimeout(timer);
      controller.abort();
      resolve(value);
    };
    streamEvents(lock.port, controller.signal, (event) => {
      if (event.type === "planner_message" && event.turnId === result.turnId)
        done(event.text);
    }).catch((error) => {
      if (error?.name !== "AbortError") reject(error);
    });
  });
  console.log(reply);
}

async function streamEvents(port, signal, onEvent) {
  const response = await fetch(`http://127.0.0.1:${port}/v1/events`, {
    headers: { accept: "text/event-stream" },
    signal,
  });
  if (!response.ok || !response.body)
    throw new Error(`SSE connect failed: ${response.status}`);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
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
          onEvent(JSON.parse(line.slice(5).trim()));
        } catch {
          // Ignore malformed SSE frames from external proxies.
        }
      }
    }
  }
}

async function cmdAttach(home) {
  const lock = await requireLock(home);
  const controller = new AbortController();
  process.on("SIGINT", () => controller.abort());
  process.on("SIGTERM", () => controller.abort());
  try {
    await streamEvents(lock.port, controller.signal, (event) => {
      if (event.type === "planner_delta") {
        process.stdout.write(event.delta);
      } else if (event.type === "planner_message") {
        process.stdout.write(`\n[${event.kind || "message"}] ${event.text}\n`);
      } else {
        process.stdout.write(`[${event.type}] ${JSON.stringify(event)}\n`);
      }
    });
  } catch (error) {
    if (error?.name !== "AbortError") throw error;
  }
}

async function cmdTasks(home) {
  const lock = await requireLock(home);
  const result = await fetchJson(`http://127.0.0.1:${lock.port}/v1/tasks`);
  console.log(JSON.stringify(result, null, 2));
}

async function main() {
  const { positional, flags } = parseArgs(process.argv.slice(3));
  const command = process.argv[2];
  const home = resolveHome({ home: flags.home });
  if (command === "start") return cmdStart(home, flags);
  if (command === "stop") return cmdStop(home);
  if (command === "status") return cmdStatus(home);
  if (command === "send") return cmdSend(home, flags, positional.join(" "));
  if (command === "attach") return cmdAttach(home);
  if (command === "tasks") return cmdTasks(home);
  console.error(
    "usage: bridget <start|stop|status|send|attach|tasks> [--home dir] [--port n]",
  );
  process.exitCode = 2;
}

if (!existsSync(SELF)) process.exit(1);
main().catch((error) => {
  console.error(
    JSON.stringify({ ok: false, error: error?.message ?? String(error) }),
  );
  process.exit(1);
});
