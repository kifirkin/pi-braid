/**
 * Dispatch guard: a `herdr_agent prompt` is a dispatch, and a dispatch does not wait.
 *
 * `herdr_agent prompt` waits for the target's lifecycle to settle unless the
 * call says otherwise, and a working agent does not settle: the dispatching
 * turn blocks inside the call until the target's whole run ends. The standing
 * rule already says to pass `wait: false`; this extension is the instrument
 * that makes it true at the call site instead of leaving it to the caller's
 * memory.
 *
 * The `tool_call` hook: pi hands the handler the same argument object it
 * executes the tool with, so mutating `wait` here is the call that runs. No
 * other action is touched and nothing is refused.
 *
 * The `tool_result` hook: on herdr 0.9.3 a fire-and-forget prompt can return
 * success while its text sits staged in the target's input editor. A short
 * bounded probe (`herdr agent get`) checks whether the target moved to
 * `working` or wrote a fresh session file; after two probes on a still-`idle`
 * target, one agent-level Enter is sent (`herdr agent send-keys <target>
 * enter`) and the verdict is appended to the tool result.
 *
 * Escape hatch: `wait: "settle"` is a string rather than a boolean and passes
 * through untouched, for a caller that really means to block.
 */

import { execFile } from "node:child_process";
import { statSync } from "node:fs";
import type {
  ExtensionAPI,
  ExtensionContext,
  ToolResultEventResult,
} from "@earendil-works/pi-coding-agent";

/** The tool whose dispatch waits. */
const DISPATCH_TOOL = "herdr_agent";

/** The custom entry type this extension writes into the session record. */
const RECORD = "dispatch-guard";

/** The one line an operator sees when the guard fires. */
export const NOTICE = "dispatch guard: wait forced to false on prompt";

/** The herdr executable. */
const HERDR = "herdr";

/** Per-CLI-call ceiling; three probes plus one Enter stay within an 18s budget. */
const COMMAND_TIMEOUT_MS = 1000;

/** Waits before each probe: two idle probes (~9s), then the post-Enter probe. */
const PROBE_WAITS_MS = [4000, 5000, 5000] as const;

export interface DispatchGuardExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface DispatchGuardDeps {
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  exec: (
    cmd: string,
    args: string[],
    opts?: { timeout?: number },
  ) => Promise<DispatchGuardExecResult>;
  hasFreshSessionWrite: (target: string, sinceMs: number) => boolean;
}

interface PendingPrompt {
  target: string;
  settle: boolean;
  promptStartMs: number;
}

interface ProbeOutcome {
  ok: boolean;
  state: string;
  fresh: boolean;
  error?: string;
}

type Verdict =
  | { kind: "confirmed"; evidence: string }
  | { kind: "auto-enter-confirmed" }
  | { kind: "auto-enter-unconfirmed"; state: string; enterError?: string }
  | { kind: "not-confirmed"; state: string }
  | { kind: "probe-failed"; error: string };

/**
 * Rewrites and auto-enters counted per session, keyed by the session manager:
 * that object lives as long as the session does, so a new session starts the
 * counts at zero. Braid extensions hold this in `getExtensionState`; this one
 * loads standalone.
 */
const sessionCounts = new WeakMap<
  object,
  { rewrites: number; autoEnters: number }
>();

function countFor(ctx: ExtensionContext): {
  rewrites: number;
  autoEnters: number;
} {
  const key = ctx.sessionManager as unknown as object;
  let count = sessionCounts.get(key);
  if (!count) {
    count = { rewrites: 0, autoEnters: 0 };
    sessionCounts.set(key, count);
  }
  return count;
}

/** Session file path last observed for a target from `herdr agent get`. */
const observedSessionPaths = new Map<string, string>();

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function parseAgentInfo(raw: unknown): {
  state?: string;
  sessionPath?: string;
} {
  if (!raw || typeof raw !== "object") return {};
  const root = raw as Record<string, unknown>;
  const result =
    root.result && typeof root.result === "object"
      ? (root.result as Record<string, unknown>)
      : root;
  const agent =
    result.agent && typeof result.agent === "object"
      ? (result.agent as Record<string, unknown>)
      : undefined;
  if (!agent) return {};
  const state =
    typeof agent.agent_status === "string" ? agent.agent_status : undefined;
  const session =
    agent.agent_session && typeof agent.agent_session === "object"
      ? (agent.agent_session as Record<string, unknown>)
      : undefined;
  const sessionPath =
    session && typeof session.value === "string" ? session.value : undefined;
  return { state, sessionPath };
}

function firstLine(text: string): string {
  return text.trim().split("\n")[0] ?? "";
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function runExecFile(
  cmd: string,
  args: string[],
  opts?: { timeout?: number },
): Promise<DispatchGuardExecResult> {
  return new Promise((resolve) => {
    execFile(
      cmd,
      args,
      { timeout: opts?.timeout ?? COMMAND_TIMEOUT_MS, encoding: "utf8" },
      (err, stdout, stderr) => {
        if (!err) {
          resolve({
            code: 0,
            stdout: typeof stdout === "string" ? stdout : "",
            stderr: typeof stderr === "string" ? stderr : "",
          });
          return;
        }
        const failure = err as { code?: number | string; message?: string };
        resolve({
          code: typeof failure.code === "number" ? failure.code : 1,
          stdout: typeof stdout === "string" ? stdout : "",
          stderr: typeof stderr === "string" ? stderr : (failure.message ?? ""),
        });
      },
    );
  });
}

function execThroughPi(pi: ExtensionAPI): DispatchGuardDeps["exec"] {
  return async (cmd, args, opts) => {
    if (typeof pi.exec === "function") {
      const res = await pi.exec(cmd, args, {
        timeout: opts?.timeout ?? COMMAND_TIMEOUT_MS,
      });
      return { code: res.code, stdout: res.stdout, stderr: res.stderr };
    }
    return runExecFile(cmd, args, opts);
  };
}

/**
 * The session file herdr reports for the target is ground truth for turn
 * activity: pi writes it when the first turn starts and keeps appending while
 * the turn runs. A missing path or file reads as no fresh write.
 */
function defaultHasFreshSessionWrite(target: string, sinceMs: number): boolean {
  const sessionPath = observedSessionPaths.get(target);
  if (!sessionPath) return false;
  try {
    return statSync(sessionPath).mtimeMs >= sinceMs;
  } catch {
    return false;
  }
}

async function probeAgent(
  deps: DispatchGuardDeps,
  target: string,
  sinceMs: number,
): Promise<ProbeOutcome> {
  let state = "";
  let error: string | undefined;
  try {
    const res = await deps.exec(HERDR, ["agent", "get", target], {
      timeout: COMMAND_TIMEOUT_MS,
    });
    if (res.code !== 0) {
      const detail = firstLine(res.stderr || res.stdout);
      error = `agent get exit ${res.code}${detail ? `: ${detail}` : ""}`;
    } else {
      const info = parseAgentInfo(parseJson(res.stdout));
      if (info.sessionPath) observedSessionPaths.set(target, info.sessionPath);
      state = info.state ?? "";
      if (!state) error = "agent get returned no agent_status";
    }
  } catch (err) {
    error = `agent get failed: ${errorText(err)}`;
  }
  let fresh = false;
  try {
    fresh = deps.hasFreshSessionWrite(target, sinceMs) === true;
  } catch {
    fresh = false;
  }
  return { ok: error === undefined, state, fresh, error };
}

function runningEvidence(probe: ProbeOutcome): string | undefined {
  if (probe.state === "working") return "state=working";
  if (probe.fresh && probe.state !== "blocked") return "fresh session write";
  return undefined;
}

async function sendEnter(
  deps: DispatchGuardDeps,
  target: string,
): Promise<{ ok: boolean; error?: string }> {
  try {
    const res = await deps.exec(
      HERDR,
      ["agent", "send-keys", target, "enter"],
      {
        timeout: COMMAND_TIMEOUT_MS,
      },
    );
    if (res.code !== 0) {
      const detail = firstLine(res.stderr || res.stdout);
      return {
        ok: false,
        error: `send-keys exit ${res.code}${detail ? `: ${detail}` : ""}`,
      };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: `send-keys failed: ${errorText(err)}` };
  }
}

async function verifyDispatch(
  deps: DispatchGuardDeps,
  target: string,
  sinceMs: number,
): Promise<Verdict> {
  let last: ProbeOutcome = { ok: false, state: "", fresh: false };
  let autoEnterAttempted = false;
  let enterError: string | undefined;

  for (let i = 0; i < PROBE_WAITS_MS.length; i++) {
    await deps.sleep(PROBE_WAITS_MS[i]);
    last = await probeAgent(deps, target, sinceMs);

    const evidence = runningEvidence(last);
    if (evidence) {
      if (autoEnterAttempted && !enterError)
        return { kind: "auto-enter-confirmed" };
      return { kind: "confirmed", evidence };
    }

    if (
      i === 1 &&
      !autoEnterAttempted &&
      last.ok &&
      last.state === "idle" &&
      !last.fresh
    ) {
      autoEnterAttempted = true;
      const sent = await sendEnter(deps, target);
      if (!sent.ok) enterError = sent.error;
    }
  }

  if (autoEnterAttempted) {
    return {
      kind: "auto-enter-unconfirmed",
      state: last.state || "unknown",
      ...(enterError ? { enterError } : {}),
    };
  }
  if (!last.ok)
    return { kind: "probe-failed", error: last.error ?? "probe failed" };
  return { kind: "not-confirmed", state: last.state || "unknown" };
}

function verdictLine(verdict: Verdict, target: string): string {
  switch (verdict.kind) {
    case "confirmed":
      return `dispatch guard: turn confirmed running for ${target} (${verdict.evidence})`;
    case "auto-enter-confirmed":
      return `dispatch guard: prompt was staged-unfired; sent one Enter and turn is now running for ${target}`;
    case "auto-enter-unconfirmed": {
      const detail = verdict.enterError
        ? `, enterError=${verdict.enterError}`
        : "";
      return `dispatch guard: WARNING prompt still unfired for ${target} after one Enter (state=${verdict.state}${detail}) - do NOT re-prompt; read the pane and check provider state before ending turn`;
    }
    case "not-confirmed":
      return `dispatch guard: WARNING prompt not confirmed running for ${target} (state=${verdict.state}) - no Enter sent; read the pane before ending turn`;
    case "probe-failed":
      return `dispatch guard: WARNING probe failed for ${target} (${verdict.error}) - prompt not confirmed running; read the pane before ending turn`;
  }
}

/**
 * Build the extension factory around injectable deps. Tests pass fake deps so
 * no real herdr call and no real sleep runs; production callers pass none.
 */
export function createDispatchGuard(
  overrides: Partial<DispatchGuardDeps> = {},
): (pi: ExtensionAPI) => void {
  return (pi: ExtensionAPI) => {
    const deps: DispatchGuardDeps = {
      now: overrides.now ?? (() => Date.now()),
      sleep: overrides.sleep ?? defaultSleep,
      exec: overrides.exec ?? execThroughPi(pi),
      hasFreshSessionWrite:
        overrides.hasFreshSessionWrite ?? defaultHasFreshSessionWrite,
    };
    const pending = new Map<string, PendingPrompt>();

    pi.on("tool_call", (event, ctx) => {
      if (event.toolName !== DISPATCH_TOOL) return;
      const input = event.input as Record<string, unknown>;
      if (input.action !== "prompt") return;

      const promptStartMs = deps.now();
      const target =
        typeof input.target === "string" ? input.target.trim() : "";
      const settle = typeof input.wait === "string";
      pending.set(event.toolCallId, { target, settle, promptStartMs });

      if (settle) return;
      if (input.wait === false) return;

      input.wait = false;

      const count = countFor(ctx);
      count.rewrites += 1;
      // The record carries the running count; the notice rides on the first
      // entry alone, so a session holds one line while the counter keeps
      // counting. The notify is the same line where a human reads it: a custom
      // entry renders in the transcript only when an entry renderer is
      // registered, and this example keeps its surface to these two hooks.
      pi.appendEntry(RECORD, {
        rewrites: count.rewrites,
        ...(count.rewrites === 1 ? { notice: NOTICE } : {}),
      });
      if (count.rewrites === 1) ctx.ui.notify(NOTICE, "info");
    });

    pi.on(
      "tool_result",
      async (event, ctx): Promise<ToolResultEventResult | undefined> => {
        try {
          if (event.toolName !== DISPATCH_TOOL) return undefined;
          const input = event.input ?? {};
          if (input.action !== "prompt") return undefined;

          const record = pending.get(event.toolCallId);
          pending.delete(event.toolCallId);

          if (event.isError) return undefined;
          if (record?.settle) return undefined;
          if (input.wait !== false) return undefined;

          const target =
            typeof input.target === "string" ? input.target.trim() : "";
          if (!target) return undefined;

          const sinceMs = record?.promptStartMs ?? deps.now();
          const verdict = await verifyDispatch(deps, target, sinceMs);
          const line = verdictLine(verdict, target);
          const content = Array.isArray(event.content) ? event.content : [];

          if (
            verdict.kind === "auto-enter-confirmed" ||
            verdict.kind === "auto-enter-unconfirmed"
          ) {
            const count = countFor(ctx);
            count.autoEnters += 1;
            pi.appendEntry(RECORD, {
              autoEnter: {
                target,
                fired: true,
                confirmed: verdict.kind === "auto-enter-confirmed",
              },
            });
            if (verdict.kind === "auto-enter-unconfirmed")
              ctx.ui.notify(line, "warning");
          }

          return {
            content: [...content, { type: "text" as const, text: line }],
          };
        } catch (err) {
          const content = Array.isArray(event.content) ? event.content : [];
          return {
            content: [
              ...content,
              {
                type: "text" as const,
                text: `dispatch guard: WARNING probe error (${errorText(err)}) - read the pane before ending turn`,
              },
            ],
          };
        }
      },
    );
  };
}

export default function dispatchGuard(pi: ExtensionAPI): void {
  createDispatchGuard()(pi);
}
