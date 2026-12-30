/**
 * Interactive subagent support: visible Herdr pane creation, agent startup,
 * name validation and read-only state helpers shared by the two tools.
 */

import { homedir } from "node:os";
import type { SubagentManager } from "./manager.js";
import {
  HerdrError,
  defaultExecHerdr,
  isHerdrNotFoundError,
  runHerdrJson,
  runHerdrText,
  truncateHerdrOutput,
} from "./herdr.js";
import type { HerdrAgentInfo, HerdrExecutor } from "./herdr.js";
import { SUBAGENT_ROLE_ENV, buildInteractivePiArgs, resolveProvidersExtension } from "./runner.js";
import type {
  HerdrLifecycleState,
  InteractiveLayout,
  InteractiveTaskRecord,
  SubagentThinking,
} from "./types.js";

export const AGENT_NAME_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/;
export const MAX_HERDR_TIMEOUT_MS = 600_000;
export const AGENT_START_TIMEOUT_MS = 45_000;

export function validateAgentName(name: string): string | null {
  if (!AGENT_NAME_PATTERN.test(name)) {
    return `invalid agent name "${name}": must match ${AGENT_NAME_PATTERN.source}`;
  }
  return null;
}

/** Derive a valid default agent name from the task id (already lowercase/hyphenated). */
export function deriveAgentName(taskId: string): string {
  const cleaned = taskId
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[-_]+|[-_]+$/g, "");
  const validStart = /^[a-z]/.test(cleaned) ? cleaned : `subagent-${cleaned || "task"}`;
  const bounded = validStart.slice(0, 32);
  return AGENT_NAME_PATTERN.test(bounded) ? bounded : "subagent";
}

export function resolveHerdrExecutor(
  manager: SubagentManager,
  injected?: HerdrExecutor,
): HerdrExecutor {
  return injected ?? manager.execHerdr ?? defaultExecHerdr;
}

export function agentState(info: HerdrAgentInfo | undefined): HerdrLifecycleState {
  const raw = info?.agent_status;
  if (
    raw === "idle" ||
    raw === "working" ||
    raw === "blocked" ||
    raw === "done" ||
    raw === "unknown"
  ) {
    return raw;
  }
  return "unknown";
}

export function agentNameOf(info: HerdrAgentInfo | undefined, fallback: string): string {
  return info?.name || info?.display_agent || info?.agent || fallback;
}

export function summarizeAgent(info: HerdrAgentInfo, fallbackName = ""): string {
  const name = agentNameOf(info, fallbackName || info.pane_id || "agent");
  const pane = info.pane_id ? `[${info.pane_id}]` : "[]";
  const state = agentState(info);
  const focused = info.focused ? ", focused" : "";
  const cwd = info.cwd ? ` ${info.cwd}` : "";
  return `${name}: ${pane} (${state}${focused})${cwd}`;
}

export async function resolveCurrentPaneId(
  exec: HerdrExecutor,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<string> {
  const fromEnv = env.HERDR_PANE_ID?.trim();
  if (fromEnv) return fromEnv;
  const response = await runHerdrJson<{ pane?: { pane_id?: string }; pane_id?: string }>(
    exec,
    ["pane", "current", "--current"],
    { env, ...(signal ? { signal } : {}), timeoutMs: 15_000 },
  );
  const result = response.result;
  const paneId = result?.pane?.pane_id ?? result?.pane_id ?? "";
  if (!paneId) throw new HerdrError("herdr pane current returned no pane id");
  return paneId;
}

export async function tryListLiveAgents(
  exec: HerdrExecutor,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<HerdrAgentInfo[]> {
  try {
    const response = await runHerdrJson<{ agents?: HerdrAgentInfo[] }>(exec, ["agent", "list"], {
      env,
      ...(signal ? { signal } : {}),
      timeoutMs: 15_000,
    });
    return Array.isArray(response.result?.agents) ? response.result.agents : [];
  } catch {
    return [];
  }
}

export async function getAgentInfo(
  exec: HerdrExecutor,
  env: NodeJS.ProcessEnv,
  target: string,
  signal?: AbortSignal,
): Promise<HerdrAgentInfo | undefined> {
  const response = await runHerdrJson<{ agent?: HerdrAgentInfo }>(exec, ["agent", "get", target], {
    env,
    ...(signal ? { signal } : {}),
    timeoutMs: 15_000,
  });
  return response.result?.agent;
}

export function usedAgentNames(
  manager: SubagentManager,
  liveAgents: HerdrAgentInfo[],
): Set<string> {
  const names = new Set<string>();
  for (const record of manager.listInteractive()) {
    if (record.status !== "closed") names.add(record.name);
  }
  for (const agent of liveAgents) {
    const name = agent.name || agent.agent || agent.display_agent;
    if (name) names.add(name);
  }
  return names;
}

export function chooseAgentName(
  manager: SubagentManager,
  requested: string | undefined,
  taskId: string,
  liveAgents: HerdrAgentInfo[],
): string {
  const used = usedAgentNames(manager, liveAgents);
  if (requested !== undefined && requested !== "") {
    const invalid = validateAgentName(requested);
    if (invalid) throw new Error(invalid);
    if (used.has(requested)) {
      throw new Error(`agent name "${requested}" is already in use; choose a different name.`);
    }
    return requested;
  }
  const base = deriveAgentName(taskId);
  if (!used.has(base)) return base;
  for (let n = 2; n < 1000; n++) {
    const suffix = `-${n}`;
    const candidate = `${base.slice(0, 32 - suffix.length)}${suffix}`;
    if (!used.has(candidate)) return candidate;
  }
  throw new Error(`no free agent name derived from task id "${taskId}"`);
}

export interface SpawnInteractiveOptions {
  task: string;
  cwd: string;
  model: string;
  tools: string;
  thinking: SubagentThinking;
  fullExtensions: boolean;
  layout: InteractiveLayout;
  focus: boolean;
  name?: string;
  wait?: boolean;
  signal?: AbortSignal;
}

export interface SpawnInteractiveDeps {
  manager: SubagentManager;
  env: NodeJS.ProcessEnv;
  execHerdr: HerdrExecutor;
  resolveProviders?: (env: NodeJS.ProcessEnv, home: string) => string | null;
  now?: () => number;
}

export interface SpawnInteractiveResult {
  record: InteractiveTaskRecord;
  startAgent?: HerdrAgentInfo;
  promptAgent?: HerdrAgentInfo;
}

async function closePaneBestEffort(
  exec: HerdrExecutor,
  paneId: string,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<void> {
  try {
    await runHerdrJson(exec, ["pane", "close", paneId], {
      env,
      ...(signal ? { signal } : {}),
      timeoutMs: 10_000,
    });
  } catch {
    // Best-effort cleanup: the pane may already be gone.
  }
}

/**
 * Create a Herdr pane, start a real interactive pi TUI agent inside it with
 * the lean providers runner arguments, and submit the initial task prompt.
 */
export async function spawnInteractiveTask(
  options: SpawnInteractiveOptions,
  deps: SpawnInteractiveDeps,
): Promise<SpawnInteractiveResult> {
  const { manager, env, execHerdr: exec } = deps;
  const signal = options.signal;
  if (env.HERDR_ENV !== "1") {
    throw new Error(
      "interactive subagent mode requires a Herdr session (HERDR_ENV=1 and HERDR_PANE_ID); start pi inside a Herdr pane or use the default headless mode",
    );
  }

  let currentPaneId: string;
  let currentWorkspaceId = env.HERDR_WORKSPACE_ID?.trim() || "";
  try {
    currentPaneId = await resolveCurrentPaneId(exec, env, signal);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(
      `interactive subagent mode requires a Herdr session: HERDR_PANE_ID is not set and the current pane could not be resolved (${detail})`,
      { cause: err },
    );
  }
  if (options.layout === "tab" && !currentWorkspaceId) {
    try {
      const paneResponse = await runHerdrJson<{
        pane?: { workspace_id?: string };
      }>(exec, ["pane", "get", currentPaneId], {
        env,
        ...(signal ? { signal } : {}),
        timeoutMs: 15_000,
      });
      currentWorkspaceId = paneResponse.result?.pane?.workspace_id?.trim() || "";
    } catch {
      // Tab creation can still fall back to the server's current workspace.
    }
  }

  const taskId = manager.allocateTaskId();
  const liveAgents = await tryListLiveAgents(exec, env, signal);
  const agentName = chooseAgentName(manager, options.name, taskId, liveAgents);

  let paneId: string;
  if (options.layout === "tab") {
    const args = ["tab", "create"];
    if (currentWorkspaceId) args.push("--workspace", currentWorkspaceId);
    args.push(
      "--cwd",
      options.cwd,
      "--env",
      `${SUBAGENT_ROLE_ENV}=worker`,
      options.focus ? "--focus" : "--no-focus",
    );
    const response = await runHerdrJson<{
      root_pane?: { pane_id?: string };
      pane?: { pane_id?: string };
    }>(exec, args, { env, ...(signal ? { signal } : {}), timeoutMs: 30_000 });
    paneId = response.result?.root_pane?.pane_id ?? response.result?.pane?.pane_id ?? "";
  } else {
    const args = [
      "pane",
      "split",
      currentPaneId,
      "--direction",
      options.layout,
      "--cwd",
      options.cwd,
      "--env",
      `${SUBAGENT_ROLE_ENV}=worker`,
      options.focus ? "--focus" : "--no-focus",
    ];
    const response = await runHerdrJson<{ pane?: { pane_id?: string } }>(exec, args, {
      env,
      ...(signal ? { signal } : {}),
      timeoutMs: 30_000,
    });
    paneId = response.result?.pane?.pane_id ?? "";
  }
  if (!paneId) {
    throw new Error("herdr did not return a pane id while creating the interactive pane");
  }

  const providersExtension = options.fullExtensions
    ? null
    : (deps.resolveProviders ?? resolveProvidersExtension)(env, homedir());
  const agentArgs = buildInteractivePiArgs({
    model: options.model,
    tools: options.tools,
    thinking: options.thinking,
    fullExtensions: options.fullExtensions,
    providersExtension,
  });

  const startArgs = [
    "agent",
    "start",
    agentName,
    "--kind",
    "pi",
    "--pane",
    paneId,
    "--timeout",
    String(AGENT_START_TIMEOUT_MS),
    "--",
    ...agentArgs,
  ];
  let startAgent: HerdrAgentInfo | undefined;
  try {
    const startResponse = await runHerdrJson<{ agent?: HerdrAgentInfo }>(exec, startArgs, {
      env,
      ...(signal ? { signal } : {}),
      timeoutMs: AGENT_START_TIMEOUT_MS + 15_000,
    });
    startAgent = startResponse.result?.agent;
  } catch (err) {
    await closePaneBestEffort(exec, paneId, env, signal);
    throw err;
  }

  const promptArgs = ["agent", "prompt", agentName, options.task];
  if (options.wait === true) promptArgs.push("--wait");
  let promptAgent: HerdrAgentInfo | undefined;
  try {
    const promptResponse = await runHerdrJson<{ agent?: HerdrAgentInfo }>(exec, promptArgs, {
      env,
      ...(signal ? { signal } : {}),
      timeoutMs: options.wait === true ? MAX_HERDR_TIMEOUT_MS : 30_000,
    });
    promptAgent = promptResponse.result?.agent;
  } catch (err) {
    await closePaneBestEffort(exec, paneId, env, signal);
    throw err;
  }

  const now = deps.now ?? Date.now;
  const createdAt = now();
  const initialState = agentState(promptAgent ?? startAgent);
  const record: InteractiveTaskRecord = {
    taskId,
    kind: "interactive",
    name: agentName,
    paneId,
    model: options.model,
    cwd: options.cwd,
    createdAt,
    status: "interactive",
    lastPromptAt: createdAt,
    lastKnownState: initialState,
  };
  manager.registerInteractive(record);
  return {
    record,
    ...(startAgent ? { startAgent } : {}),
    ...(promptAgent ? { promptAgent } : {}),
  };
}

export async function readAgentExcerpt(
  exec: HerdrExecutor,
  env: NodeJS.ProcessEnv,
  target: string,
  lines = 20,
  signal?: AbortSignal,
): Promise<{ text: string; truncated: boolean }> {
  const raw = await runHerdrText(
    exec,
    ["agent", "read", target, "--source", "recent-unwrapped", "--lines", String(lines)],
    { env, ...(signal ? { signal } : {}), timeoutMs: 15_000 },
  );
  const bounded = truncateHerdrOutput(raw, lines, 8 * 1024);
  return { text: bounded.text, truncated: bounded.truncated };
}

export { isHerdrNotFoundError };
