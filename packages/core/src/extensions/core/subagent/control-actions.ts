/**
 * Action handlers for `subagent_control`: keep the tool schema module small
 * and make each Herdr operation directly readable and testable.
 */

import type { SubagentManager } from "./manager.js";
import {
  HerdrError,
  isHerdrNotFoundError,
  runHerdrJson,
  runHerdrText,
  truncateHerdrOutput,
} from "./herdr.js";
import type { HerdrAgentInfo, HerdrExecutor } from "./herdr.js";
import {
  MAX_HERDR_TIMEOUT_MS,
  agentNameOf,
  agentState,
  getAgentInfo,
  resolveCurrentPaneId,
  summarizeAgent,
  tryListLiveAgents,
  validateAgentName,
} from "./interactive.js";
import type {
  InteractiveTaskRecord,
  SubagentControlDetails,
  SubagentControlParams,
} from "./types.js";

export interface ControlActionDeps {
  manager: SubagentManager;
  env: NodeJS.ProcessEnv;
  exec: HerdrExecutor;
  now: () => number;
  signal?: AbortSignal;
}

export interface ControlActionResult {
  text: string;
  details: SubagentControlDetails;
  isError: boolean;
}

function clampTimeout(value: number): number {
  if (!Number.isFinite(value)) return MAX_HERDR_TIMEOUT_MS;
  return Math.min(MAX_HERDR_TIMEOUT_MS, Math.max(1, Math.trunc(value)));
}

function extractAgent(response: { result?: unknown }): HerdrAgentInfo | undefined {
  const result = response.result as ({ agent?: HerdrAgentInfo } & HerdrAgentInfo) | undefined;
  if (!result) return undefined;
  if (result.agent && typeof result.agent === "object") return result.agent;
  if (typeof result.agent_status === "string" || typeof result.pane_id === "string") {
    return result as HerdrAgentInfo;
  }
  return undefined;
}

function requireInteractive(
  manager: SubagentManager,
  taskId: string | undefined,
  action: string,
): InteractiveTaskRecord {
  if (!taskId || !taskId.trim()) {
    throw new Error(`'task_id' is required for action "${action}"`);
  }
  const id = taskId.trim();
  const record = manager.getInteractive(id);
  if (record) return record;
  const headless = manager.getTask(id);
  if (headless) {
    throw new Error(
      `task_id "${id}" is a headless background task with no Herdr pane; subagent_control actions apply only to interactive tasks. Query or wait on it with subagent task_id="${id}".`,
    );
  }
  throw new Error(
    `unknown task_id "${id}"; use subagent_control action="list" to see interactive tasks.`,
  );
}

function agentDisplayInfo(agent: HerdrAgentInfo | undefined): Record<string, unknown> | undefined {
  if (!agent) return undefined;
  return {
    name: agent.name,
    agent: agent.agent,
    displayAgent: agent.display_agent,
    state: agentState(agent),
    paneId: agent.pane_id,
    workspaceId: agent.workspace_id,
    tabId: agent.tab_id,
    focused: agent.focused,
    cwd: agent.cwd,
    ...(agent.title ? { title: agent.title } : {}),
  };
}

function textResult(
  text: string,
  details: SubagentControlDetails,
  isError = false,
): ControlActionResult {
  return { text, details, isError };
}

export async function runControlAction(
  params: SubagentControlParams,
  deps: ControlActionDeps,
): Promise<ControlActionResult> {
  const { manager, env, exec, now, signal } = deps;
  const action = params.action;
  try {
    switch (action) {
      case "list": {
        const records = manager.listInteractive();
        const liveAgents = await tryListLiveAgents(exec, env, signal);
        const agents = records.map((record) => {
          const live =
            liveAgents.find((agent) => agent.name === record.name) ??
            liveAgents.find((agent) => agent.pane_id === record.paneId);
          const state = live ? agentState(live) : (record.lastKnownState ?? "unknown");
          if (live) record.lastKnownState = state;
          return {
            taskId: record.taskId,
            name: record.name,
            paneId: record.paneId,
            state,
            model: record.model,
            cwd: record.cwd,
          };
        });
        const headlessTasks = manager.listTasks().map((task) => ({
          taskId: task.taskId,
          status: task.status,
          model: task.model,
          background: task.background,
        }));
        const lines = agents.map(
          (agent) =>
            `${agent.taskId} name=${agent.name} pane=${agent.paneId} state=${agent.state} model=${agent.model} cwd=${agent.cwd}`,
        );
        if (lines.length === 0) lines.push("No interactive subagents.");
        lines.push(`headless tasks: ${headlessTasks.length}`);
        return textResult(lines.join("\n"), {
          action: "list",
          agents,
          headless: { count: headlessTasks.length, tasks: headlessTasks },
        });
      }
      case "status": {
        const record = requireInteractive(manager, params.task_id, action);
        let agent;
        try {
          agent = await getAgentInfo(exec, env, record.name, signal);
        } catch (err) {
          if (isHerdrNotFoundError(err)) {
            record.status = "closed";
            record.lastKnownState = "closed";
            const message = err instanceof Error ? err.message : String(err);
            return textResult(
              `Interactive subagent ${record.taskId} (${record.name}) in pane ${record.paneId} is no longer available: ${message}`,
              {
                action: "status",
                taskId: record.taskId,
                name: record.name,
                paneId: record.paneId,
                state: "closed",
                status: "closed",
                model: record.model,
                cwd: record.cwd,
              },
            );
          }
          throw err;
        }
        const state = agentState(agent);
        record.lastKnownState = state;
        const paneId = agent?.pane_id ?? record.paneId;
        const title = agent?.title ?? agent?.display_agent ?? agent?.agent ?? record.name;
        const text = `${record.taskId}: name=${agentNameOf(agent, record.name)} pane=${paneId} state=${state} title=${title} model=${record.model} cwd=${record.cwd}`;
        const info = agentDisplayInfo(agent);
        return textResult(text, {
          action: "status",
          taskId: record.taskId,
          status: "interactive",
          name: record.name,
          paneId,
          state,
          model: record.model,
          cwd: record.cwd,
          ...(agent?.title ? { title: agent.title } : { title }),
          ...(info ? { agent: info } : {}),
        });
      }
      case "prompt": {
        const record = requireInteractive(manager, params.task_id, action);
        const promptText = params.text;
        if (!promptText || !promptText.trim()) {
          throw new Error("'text' is required for action \"prompt\"");
        }
        const wait = params.wait === true;
        if (!wait && params.until?.length) {
          throw new Error("'until' requires wait: true for action \"prompt\"");
        }
        if (!wait && params.timeout_ms != null) {
          throw new Error("'timeout_ms' requires wait: true for action \"prompt\"");
        }
        const args = ["agent", "prompt", record.name, promptText];
        if (wait) args.push("--wait");
        for (const status of params.until ?? []) args.push("--until", status);
        if (params.timeout_ms != null) {
          args.push("--timeout", String(clampTimeout(params.timeout_ms)));
        }
        const timeoutMs =
          wait && params.timeout_ms != null
            ? clampTimeout(params.timeout_ms) + 5000
            : wait
              ? MAX_HERDR_TIMEOUT_MS
              : 30_000;
        const response = await runHerdrJson(exec, args, {
          env,
          ...(signal ? { signal } : {}),
          timeoutMs,
        });
        const agent = extractAgent(response);
        const state = agent ? agentState(agent) : (record.lastKnownState ?? "unknown");
        if (agent) record.lastKnownState = state;
        record.lastPromptAt = now();
        const summary = agent ? summarizeAgent(agent, record.name) : record.name;
        const info = agentDisplayInfo(agent);
        return textResult(`${wait ? "Prompt settled" : "Prompt submitted"}: ${summary}`, {
          action: "prompt",
          taskId: record.taskId,
          status: "interactive",
          name: record.name,
          paneId: agent?.pane_id ?? record.paneId,
          state,
          model: record.model,
          cwd: record.cwd,
          waited: wait,
          ...(info ? { agent: info } : {}),
        });
      }
      case "wait": {
        const record = requireInteractive(manager, params.task_id, action);
        const args = ["agent", "wait", record.name];
        for (const status of params.until ?? []) args.push("--until", status);
        if (params.timeout_ms != null) {
          args.push("--timeout", String(clampTimeout(params.timeout_ms)));
        }
        const timeoutMs =
          params.timeout_ms != null ? clampTimeout(params.timeout_ms) + 5000 : MAX_HERDR_TIMEOUT_MS;
        const response = await runHerdrJson(exec, args, {
          env,
          ...(signal ? { signal } : {}),
          timeoutMs,
        });
        const agent = extractAgent(response);
        const state = agent ? agentState(agent) : (record.lastKnownState ?? "unknown");
        record.lastKnownState = state;
        const summary = agent ? summarizeAgent(agent, record.name) : record.name;
        const info = agentDisplayInfo(agent);
        return textResult(
          `Agent settled: ${summary}\nUse subagent_control action="read" for output.`,
          {
            action: "wait",
            taskId: record.taskId,
            status: "interactive",
            name: record.name,
            paneId: agent?.pane_id ?? record.paneId,
            state,
            model: record.model,
            cwd: record.cwd,
            ...(info ? { agent: info } : {}),
          },
        );
      }
      case "read": {
        const record = requireInteractive(manager, params.task_id, action);
        const source = params.source ?? "recent-unwrapped";
        const format = params.format ?? "text";
        const lines =
          params.lines != null ? Math.min(2000, Math.max(1, Math.trunc(params.lines))) : undefined;
        const args = ["agent", "read", record.name, "--source", source];
        if (lines != null) args.push("--lines", String(lines));
        args.push("--format", format);
        const raw = await runHerdrText(exec, args, {
          env,
          ...(signal ? { signal } : {}),
          timeoutMs: 30_000,
        });
        const bounded = truncateHerdrOutput(raw, 2000);
        return textResult(bounded.text, {
          action: "read",
          taskId: record.taskId,
          status: "interactive",
          name: record.name,
          paneId: record.paneId,
          source,
          ...(lines != null ? { lines } : {}),
          format,
          truncated: bounded.truncated,
          text: bounded.text,
        });
      }
      case "keys": {
        const record = requireInteractive(manager, params.task_id, action);
        if (!params.keys || params.keys.length === 0) {
          throw new Error("'keys' is required for action \"keys\"");
        }
        await runHerdrText(exec, ["agent", "send-keys", record.name, ...params.keys], {
          env,
          ...(signal ? { signal } : {}),
          timeoutMs: 15_000,
        });
        return textResult(`Sent ${params.keys.join(" ")} to ${record.name}`, {
          action: "keys",
          taskId: record.taskId,
          status: "interactive",
          name: record.name,
          paneId: record.paneId,
          keys: params.keys,
        });
      }
      case "focus": {
        const record = requireInteractive(manager, params.task_id, action);
        const response = await runHerdrJson(exec, ["agent", "focus", record.name], {
          env,
          ...(signal ? { signal } : {}),
          timeoutMs: 15_000,
        });
        const agent = extractAgent(response);
        const state = agent ? agentState(agent) : (record.lastKnownState ?? "unknown");
        if (agent) record.lastKnownState = state;
        const summary = agent ? summarizeAgent(agent, record.name) : record.name;
        const info = agentDisplayInfo(agent);
        return textResult(`Focused ${summary}`, {
          action: "focus",
          taskId: record.taskId,
          status: "interactive",
          name: record.name,
          paneId: agent?.pane_id ?? record.paneId,
          state,
          ...(info ? { agent: info } : {}),
        });
      }
      case "rename": {
        const record = requireInteractive(manager, params.task_id, action);
        const newName = params.text?.trim();
        if (!newName) {
          throw new Error("'text' is required for action \"rename\" (the new agent name)");
        }
        const invalid = validateAgentName(newName);
        if (invalid) throw new Error(invalid);
        if (
          manager
            .listInteractive()
            .some(
              (other) =>
                other.taskId !== record.taskId &&
                other.status !== "closed" &&
                other.name === newName,
            )
        ) {
          throw new Error(`agent name "${newName}" is already in use; choose a different name.`);
        }
        const liveAgents = await tryListLiveAgents(exec, env, signal);
        if (
          liveAgents.some(
            (agent) =>
              (agent.name || agent.display_agent || agent.agent) === newName &&
              agent.pane_id !== record.paneId,
          )
        ) {
          throw new Error(`agent name "${newName}" is already in use; choose a different name.`);
        }
        const previousName = record.name;
        const response = await runHerdrJson(exec, ["agent", "rename", previousName, newName], {
          env,
          ...(signal ? { signal } : {}),
          timeoutMs: 15_000,
        });
        const agent = extractAgent(response);
        const state = agent ? agentState(agent) : (record.lastKnownState ?? "unknown");
        if (agent) record.lastKnownState = state;
        record.name = newName;
        const info = agentDisplayInfo(agent);
        return textResult(`Renamed agent ${previousName} to ${newName}`, {
          action: "rename",
          taskId: record.taskId,
          status: "interactive",
          name: newName,
          previousName,
          paneId: record.paneId,
          state,
          ...(info ? { agent: info } : {}),
        });
      }
      case "close": {
        const record = requireInteractive(manager, params.task_id, action);
        let callerPane = env.HERDR_PANE_ID?.trim() || "";
        if (!callerPane) {
          try {
            callerPane = await resolveCurrentPaneId(exec, env, signal);
          } catch {
            callerPane = "";
          }
        }
        if (callerPane && record.paneId === callerPane) {
          throw new Error(
            `refusing to close pane ${record.paneId}: it is the pane this pi session is running in`,
          );
        }
        let alreadyClosed = false;
        try {
          await runHerdrText(exec, ["pane", "close", record.paneId], {
            env,
            ...(signal ? { signal } : {}),
            timeoutMs: 15_000,
          });
        } catch (err) {
          if (isHerdrNotFoundError(err)) alreadyClosed = true;
          else throw err;
        }
        manager.deleteInteractive(record.taskId);
        record.status = "closed";
        return textResult(
          alreadyClosed
            ? `Pane ${record.paneId} was already closed; removed interactive task ${record.taskId}.`
            : `Closed pane ${record.paneId} for interactive task ${record.taskId} (${record.name}).`,
          {
            action: "close",
            taskId: record.taskId,
            status: "closed",
            name: record.name,
            paneId: record.paneId,
            removed: true,
            alreadyClosed,
          },
        );
      }
    }
  } catch (err) {
    const message =
      err instanceof HerdrError ? err.message : err instanceof Error ? err.message : String(err);
    return textResult(
      `subagent_control error: ${message}`,
      {
        action,
        ...(params.task_id ? { taskId: params.task_id } : {}),
        status: "error",
        error: message,
      },
      true,
    );
  }
}
