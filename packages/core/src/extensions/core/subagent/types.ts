/**
 * Shared types for the `subagent` tool. The tool runs one self-contained task
 * in an isolated headless pi child and returns only its distilled result.
 */

export type SubagentStatus = "completed" | "timeout" | "error" | "running";
export type SubagentThinking = "off" | "low" | "medium" | "high";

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
  status: SubagentStatus | "busy";
  model?: string;
  exitCode?: number | null;
  durationMs?: number;
  inputTokens?: number;
  outputTokens?: number;
  costUsd?: number;
  active?: number;
  leanProvidersExtension?: boolean;
  fullExtensions?: boolean;
}
