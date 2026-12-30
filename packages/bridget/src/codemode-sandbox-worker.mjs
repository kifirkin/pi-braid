/**
 * Worker-thread side of the codemode sandbox. Runs the model's JavaScript in a
 * dedicated vm context, proxies tools.<name>(args) calls to the parent thread,
 * and returns only the script's final output plus captured console logs.
 */
import { parentPort, workerData } from "node:worker_threads";
import vm from "node:vm";

const pending = new Map();
let nextId = 1;

parentPort.on("message", (msg) => {
  if (msg.type !== "toolResult") return;
  const entry = pending.get(msg.id);
  if (!entry) return;
  pending.delete(msg.id);
  if (msg.error) entry.reject(new Error(msg.error));
  else entry.resolve(msg.result);
});

const tools = {};
for (const name of workerData.toolNames ?? []) {
  tools[name] = (args = {}) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      parentPort.postMessage({ type: "toolCall", id, name, args });
    });
}

const logs = [];
const logsText = [];
const capture =
  (level) =>
  (...args) => {
    const line = args
      .map((a) => {
        if (typeof a === "string") return a;
        try {
          return JSON.stringify(a);
        } catch {
          return String(a);
        }
      })
      .join(" ");
    logs.push({ level, line });
    logsText.push(line);
    if (logsText.length > 200) logsText.shift();
  };

const sandbox = {
  tools,
  console: {
    log: capture("log"),
    warn: capture("warn"),
    error: capture("error"),
  },
  JSON,
  Math,
  Date,
  Promise,
  URL,
  TextEncoder,
  TextDecoder,
  structuredClone,
  setTimeout,
  clearTimeout,
};
sandbox.globalThis = sandbox;
const context = vm.createContext(sandbox);

try {
  const script = new vm.Script(`(async () => {\n${workerData.code}\n})()`, {
    filename: "codemode.js",
  });
  const result = await script.runInContext(context, {
    timeout: workerData.timeoutMs,
  });
  let output;
  if (typeof result === "string") output = result;
  else if (result === undefined || result === null) output = "";
  else {
    try {
      output = JSON.stringify(result);
    } catch {
      output = String(result);
    }
  }
  parentPort.postMessage({ type: "result", output, logs: logs.slice(-100) });
} catch (error) {
  parentPort.postMessage({
    type: "error",
    error: error?.stack ? String(error.stack) : String(error),
    logs: logs.slice(-100),
  });
}
