/**
 * Shared types for the `subagent` and `subagent_control` tools. Headless runs
 * execute one self-contained task in an isolated pi child; interactive runs
 * drive visible coding-agent panes through Herdr.
 */

export type SubagentStatus = "completed" | "timeout" | "error" | "running";
export type SubagentThinking = "off" | "low" | "medium" | "high";
export type InteractiveLayout = "right" | "down" | "tab";
export type HerdrLifecycleState = "idle" | "working" | "blocked" | "done" | "unknown";
export type HerdrReadSource = "visible" | "recent" | "recent-unwrapped";
export type HerdrOutputFormat = "text" | "ansi";
export type SubagentControlAction =
  | "list"
  | "status"
  | "prompt"
  | "wait"
  | "read"
  | "keys"
  | "focus"
  | "close"
  | "rename";

export interface SubagentParams {
  task?: string;
  task_id?: string;
  model?: string;
  cwd?: string;
  tools?: string;
  thinking?: SubagentThinking;
  background?: boolean;
  wait_ms?: number;
  timeout_ms?: number;
  full_extensions?: boolean;
  interactive?: boolean;
  layout?: InteractiveLayout;
  focus?: boolean;
  name?: string;
  wait?: boolean;
}

export interface InteractiveTaskRecord {
  taskId: string;
  kind: "interactive";
  name: string;
  paneId: string;
  model: string;
  cwd: string;
  createdAt: number;
  status: "interactive" | "closed";
  lastPromptAt?: number;
  lastKnownState?: string;
}

export interface SubagentControlParams {
  task_id?: string;
  action: SubagentControlAction;
  text?: string;
  wait?: boolean;
  until?: HerdrLifecycleState[];
  timeout_ms?: number;
  source?: HerdrReadSource;
  lines?: number;
  keys?: string[];
  format?: HerdrOutputFormat;
}

export interface WorkerRunOptions {
  taskId: string;
  task: string;
  cwd: string;
  model: string;
  tools: string;
  thinking: SubagentThinking;
  fullExtensions: boolean;
  timeoutMs: number;
  signal?: AbortSignal;
}

export interface WorkerRunResult {
  taskId: string;
  status: Exclude<SubagentStatus, "running">;
  model: string;
  exitCode: number | null;
  durationMs: number;
  text: string;
  inputTokens?: number;
  outputTokens?: number;
  costUsd?: number;
  providersExtension: string | null;
  leanProvidersExtension: boolean;
  fullExtensions: boolean;
}

export interface SubagentToolDetails {
  taskId?: string;
  status: SubagentStatus | "busy" | "interactive" | "closed";
  model?: string;
  exitCode?: number | null;
  durationMs?: number;
  inputTokens?: number;
  outputTokens?: number;
  costUsd?: number;
  active?: number;
  leanProvidersExtension?: boolean;
  fullExtensions?: boolean;
  interactive?: boolean;
  paneId?: string;
  agentName?: string;
  state?: string;
  layout?: InteractiveLayout;
}

export interface SubagentControlDetails {
  action?: SubagentControlAction | "error";
  taskId?: string;
  status?: SubagentStatus | "interactive" | "closed" | "error";
  error?: string;
  name?: string;
  paneId?: string;
  state?: string;
  model?: string;
  cwd?: string;
  agents?: Array<{
    taskId: string;
    name: string;
    paneId: string;
    state: string;
    model: string;
    cwd: string;
  }>;
  headless?: { count: number; tasks: Array<Record<string, unknown>> };
  text?: string;
  keys?: string[];
  source?: HerdrReadSource;
  format?: HerdrOutputFormat;
  lines?: number;
  truncated?: boolean;
  waited?: boolean;
  previousName?: string;
  removed?: boolean;
  [key: string]: unknown;
}
