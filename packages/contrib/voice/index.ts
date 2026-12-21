// `/voice`: start and stop the Fish Realtime full-duplex voice bridge, relaying
// ask_braid requests to the seat and spoken answers back to the child client.

import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import readline from "node:readline";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createLogger } from "../logger.js";
import { readToggleVerdict } from "../module-toggle.js";
import { braidDir } from "../state-paths.js";
import { formatVoiceRequest, isVoiceRequest } from "./format.js";
import { createPanelWidget } from "./tui-panel-host.js";
import type {
  ChildCommand,
  ChildMessage,
  NotifyLevel,
  PendingAsk,
  SpeakerInfo,
  VoiceContext,
  VoicePaths,
} from "./types.js";

const log = createLogger("voice");

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));
// The fourth stdio slot is the IPC channel; @types/node has no ipc overload.
type PipeStdio = ["pipe", "pipe", "pipe"];
const HOME = homedir();

function resolveVoicePaths(): VoicePaths | null {
  let dir = process.env.FISH_VOICE_DIR;
  if (!dir) {
    const root = braidDir();
    if (root === null) return null;
    dir = join(root, "voice");
  }
  return {
    dir,
    client:
      process.env.FISH_VOICE_CLIENT ||
      join(MODULE_DIR, "fish-realtime-voice.mjs"),
    autostartFlag: join(dir, "autostart"),
    bridgeLog: process.env.FISH_VOICE_BRIDGE_LOG || join(dir, "bridge.log"),
  };
}

function assistantText(
  message: { content?: unknown } | null | undefined,
): string {
  const content = message?.content;
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    const candidate = part as { type?: unknown; text?: unknown };
    if (candidate.type === "text" && typeof candidate.text === "string") {
      parts.push(candidate.text);
    }
  }
  return parts.join("").trim();
}

export default function voiceExtension(pi: ExtensionAPI): void {
  const toggle = readToggleVerdict(["voice"]);
  if (toggle.disabled) {
    log.info(
      `[voice] disabled via settings (braid.contrib.${toggle.key}: false).`,
    );
    return;
  }

  const paths = resolveVoicePaths();
  const progressMs =
    Number(process.env.FISH_VOICE_PROGRESS_MS) > 0
      ? Number(process.env.FISH_VOICE_PROGRESS_MS)
      : 5000;

  let child: ChildProcess | null = null;
  let notify: ((text: string, level: NotifyLevel) => void) | null = null;
  let pending: PendingAsk | null = null;
  let lastAssistantText = "";
  let queue: Array<{
    id: string;
    request: string;
    context?: string;
    speaker?: SpeakerInfo;
  }> = [];
  let stoppedByOwner = false;
  const panel = createPanelWidget();

  function blog(kind: string, data?: unknown): void {
    if (paths === null) return;
    try {
      const line = `${new Date().toISOString()} ${kind}${data === undefined ? "" : " " + JSON.stringify(data)}\n`;
      appendFileSync(paths.bridgeLog, line);
    } catch {
      /* bridge logging is best effort */
    }
  }

  function say(text: string, level: NotifyLevel = "info"): void {
    try {
      if (notify) notify(text, level);
    } catch {
      /* UI notify is best effort */
    }
  }

  function writeChild(message: ChildCommand): boolean {
    if (!child?.stdin?.writable) return false;
    try {
      child.stdin.write(JSON.stringify(message) + "\n");
      return true;
    } catch {
      return false;
    }
  }

  function clearance(entry: PendingAsk | null): void {
    if (!entry) return;
    if (entry.timer) clearTimeout(entry.timer);
    if (entry.progressTimer) clearTimeout(entry.progressTimer);
    entry.timer = null;
    entry.progressTimer = null;
  }

  function scheduleProgress(
    entry: PendingAsk,
    delay: number,
  ): ReturnType<typeof setTimeout> {
    return setTimeout(() => {
      if (pending !== entry) return;
      const sent = writeChild({ type: "notice", id: entry.id });
      entry.progressCount += 1;
      blog("progress_notice", {
        id: entry.id,
        sent,
        count: entry.progressCount,
      });
      if (pending === entry && entry.progressCount < 15) {
        entry.progressTimer = scheduleProgress(
          entry,
          entry.progressCount < 3 ? 12000 : 30000,
        );
      }
    }, delay);
  }

  function finishPending(answer: string): void {
    if (!pending) return;
    const current = pending;
    pending = null;
    clearance(current);
    lastAssistantText = "";
    const sent = writeChild({ type: "answer", id: current.id, text: answer });
    blog("finish", {
      id: current.id,
      chars: String(answer ?? "").length,
      sent,
    });
    if (!sent)
      say(
        "Voice answer could not be delivered (voice process is gone).",
        "warning",
      );
    if (queue.length) {
      const next = queue.shift();
      if (next) dispatchAsk(next);
    }
  }

  function dispatchAsk(message: {
    id: string;
    request: string;
    context?: string;
    speaker?: SpeakerInfo;
  }): void {
    const entry: PendingAsk = {
      id: message.id,
      request: message.request,
      armed: false,
      timer: null,
      progressTimer: null,
      progressCount: 0,
    };
    pending = entry;
    lastAssistantText = "";
    blog("dispatch", {
      id: message.id,
      hasContext: Boolean(message.context),
      queued: queue.length,
      speaker: message.speaker
        ? {
            personId: message.speaker.personId,
            name: message.speaker.name ?? null,
            confidence: message.speaker.confidence ?? null,
          }
        : null,
    });
    entry.timer = setTimeout(() => {
      if (pending === entry)
        finishPending(
          "(Braid did not answer within 10 minutes; it may still be working on it.)",
        );
    }, 600000);
    entry.progressTimer = scheduleProgress(entry, progressMs);
    try {
      pi.sendUserMessage(
        formatVoiceRequest(message.request, message.context, message.speaker),
        {
          deliverAs: "steer",
        },
      );
      say("Voice question sent to Braid.", "info");
    } catch (err) {
      const text = `Braid could not accept the request: ${err instanceof Error ? err.message : String(err)}`;
      clearance(entry);
      const sent = writeChild({ type: "answer", id: message.id, text });
      blog("dispatch_failed", {
        id: message.id,
        error: String(err),
        sent,
      });
      pending = null;
      if (queue.length) {
        const next = queue.shift();
        if (next) dispatchAsk(next);
      }
    }
  }

  function handleAsk(message: {
    id: string;
    request: string;
    context?: string;
    speaker?: SpeakerInfo;
  }): void {
    blog("ask_in", {
      id: message.id,
      pending: pending?.id ?? null,
      speakerPersonId: message.speaker?.personId ?? null,
    });
    if (pending) queue.push(message);
    else dispatchAsk(message);
  }

  function onChildLine(line: string): void {
    let message: ChildMessage;
    try {
      message = JSON.parse(line) as ChildMessage;
    } catch {
      return;
    }
    try {
      if (message.type === "ask") handleAsk(message);
      else if (message.type === "stop_requested") {
        stopVoice("spoken stop");
      } else if (message.type === "fatal") {
        say(`Fish voice failed: ${message.message}`, "error");
        stopVoice("fatal");
      } else if (message.type === "closed") {
        say(
          `Fish voice closed (${message.code}${message.reason ? ` ${message.reason}` : ""}). Type /voice to restart.`,
          "warning",
        );
      }
    } catch (err) {
      blog("child_line_error", { error: String(err) });
    }
  }

  function startVoice(_ctx: VoiceContext, turnMode?: "manual" | "auto"): void {
    if (child) return;
    if (paths === null) {
      say(
        "Fish voice needs an absolute braid home (set BRAID_HOME or FISH_VOICE_DIR).",
        "error",
      );
      return;
    }
    stoppedByOwner = false;
    const node = /node(?:\.exe)?$/i.test(process.execPath)
      ? process.execPath
      : "node";
    const env: NodeJS.ProcessEnv = { ...process.env };
    if (!env.FISH_VOICE_DIR) env.FISH_VOICE_DIR = paths.dir;
    if (turnMode) env.FISH_VOICE_TURN_MODE = turnMode;
    if (!env.FISH_API_KEY) {
      try {
        const z = readFileSync(join(HOME, ".zshenv"), "utf8");
        const m = /^\s*export\s+FISH_API_KEY=(.*)$/m.exec(z);
        if (m) env.FISH_API_KEY = m[1].trim().replace(/^(['"])(.*)\1$/, "$2");
      } catch {
        /* a missing or unreadable zshenv is fine */
      }
    }
    const proc = spawn(node, [paths.client], {
      env,
      stdio: ["pipe", "pipe", "pipe", "ipc"] as unknown as PipeStdio,
      detached: true,
    });
    child = proc;
    panel.begin();
    say(
      "Fish voice starting. Use headphones to avoid echo; speak after the chimeless start. Type /voice to stop.",
      "info",
    );

    const lines = readline.createInterface({ input: proc.stdout });
    lines.on("line", onChildLine);
    proc.on("message", (message) => panel.handleMessage(message));
    proc.stderr.on("data", (data: Buffer) => {
      const text = data.toString().trim();
      if (text) say(`Fish voice stderr: ${text.slice(0, 300)}`, "warning");
    });
    proc.on("error", (err: Error) => {
      say(`Fish voice could not start: ${err.message}`, "error");
      if (child === proc) child = null;
    });
    proc.on("exit", (code, signal) => {
      lines.close();
      if (child === proc) child = null;
      if (!stoppedByOwner)
        say(
          `Fish voice exited (${code ?? signal ?? "unknown"}). Type /voice to restart.`,
          "warning",
        );
      try {
        clearance(pending);
        pending = null;
        queue = [];
        lastAssistantText = "";
        panel.end();
      } catch (err) {
        blog("exit_handler_error", { error: String(err) });
      }
    });
  }

  function signalChild(
    proc: ChildProcess | null,
    signal: NodeJS.Signals,
  ): void {
    if (
      !proc ||
      proc.pid === undefined ||
      proc.exitCode !== null ||
      proc.signalCode !== null
    )
      return;
    try {
      process.kill(-proc.pid, signal);
    } catch {
      try {
        proc.kill(signal);
      } catch {
        /* the child is already gone */
      }
    }
  }

  function stopVoice(reason = "stopped"): void {
    stoppedByOwner = true;
    const proc = child;
    child = null;
    try {
      clearance(pending);
      pending = null;
      queue = [];
      lastAssistantText = "";
      panel.end();
      if (proc) {
        try {
          proc.stdin?.write(JSON.stringify({ type: "stop" }) + "\n");
        } catch {
          /* child stdin may already be closed */
        }
        signalChild(proc, "SIGTERM");
        setTimeout(() => {
          if (proc.exitCode === null && proc.signalCode === null) {
            signalChild(proc, "SIGKILL");
            blog("stop_kill", { pid: proc.pid });
          }
        }, 2000).unref?.();
      }
      blog("stopped", {
        reason,
        hadProc: Boolean(proc),
        pid: proc?.pid ?? null,
      });
    } catch (err) {
      blog("stop_error", { error: String(err) });
    }
    if (reason !== "shutdown") say("Fish voice stopped.", "info");
  }

  pi.registerCommand("voice", {
    description: "Start or stop the Fish Realtime full-duplex voice interface",
    handler: async (args, ctx) => {
      notify = (text, level) => ctx.ui.notify(text, level);
      panel.attach(ctx.ui);
      const arg = String(args ?? "")
        .trim()
        .toLowerCase();
      if (arg === "panel") {
        say(panel.toggle() ? "Voice panel on." : "Voice panel off.", "info");
        return;
      }
      if (arg === "stop") {
        if (child) stopVoice("command stop");
        else say("Fish voice is not running.", "info");
        return;
      }
      if (arg === "manual" || arg === "auto") {
        if (child) stopVoice("command mode switch");
        startVoice(ctx, arg);
        return;
      }
      if (child) stopVoice("command toggle");
      else startVoice(ctx);
    },
  });

  pi.on("turn_start", async () => {
    if (pending && !pending.armed) {
      pending.armed = true;
      blog("turn_start_armed", { id: pending.id });
    }
  });

  pi.on("message_end", async (event) => {
    if (!pending) return;
    if (event.message?.role === "user") {
      const content = assistantText(event.message);
      if (isVoiceRequest(content) && !pending.armed) {
        pending.armed = true;
        blog("user_msg_armed", { id: pending.id });
      }
      return;
    }
    if (event.message?.role !== "assistant") return;
    const text = assistantText(event.message);
    if (!text) return;
    try {
      if (pending.armed) {
        blog("message_end_resolve", { id: pending.id, chars: text.length });
        finishPending(text);
      } else {
        lastAssistantText = text;
      }
    } catch (err) {
      blog("message_end_error", { error: String(err) });
    }
  });

  pi.on("agent_settled", async (event) => {
    if (!pending) return;
    try {
      if (!pending.armed) {
        blog("settled_unarmed", {
          id: pending.id,
          lastChars: lastAssistantText.length,
        });
        return;
      }
      const answer =
        lastAssistantText.trim() ||
        (event?.aborted
          ? "(Braid aborted the request.)"
          : "(Braid returned no text.)");
      finishPending(answer);
    } catch (err) {
      blog("settled_error", { error: String(err) });
    }
  });

  pi.on("session_shutdown", async () => {
    stopVoice("shutdown");
  });

  pi.on("session_start", async (_event, ctx) => {
    if (ctx?.ui?.notify) notify = (text, level) => ctx.ui.notify(text, level);
    if (ctx?.ui) panel.attach(ctx.ui);
    if (paths && existsSync(paths.autostartFlag)) {
      try {
        unlinkSync(paths.autostartFlag);
      } catch {
        /* the flag is consumed on a best-effort basis */
      }
      startVoice(ctx);
    }
  });
}
