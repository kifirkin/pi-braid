/**
 * Orchestrator extension — shared parameter and result types for the
 * `orchestrate` tool, its action handlers, and the output builder.
 */

import type { JsonValue } from "@earendil-works/pi-ai";
import type { GateRowExpectation } from "../../lib/orchestrator/index.js";

/** Parameters as the `orchestrate` tool declares them; each action reads its slice. */
export interface OrchestrateParams {
  action: string;
  workerId?: string;
  slug?: string;
  files?: string[];
  branch?: string;
  baseBranch?: string;
  cwd?: string;
  spec?: string;
  outputFile?: string;
  pane?: string;
  workspace?: string;
  workerSession?: string;
  status?: string;
  priority?: number | null;
  dependsOn?: string[];
  phase?: string;
  lastStep?: string;
  requestId?: string;
  outcome?: string;
  gates?: Array<{
    cmd: string;
    exit: number;
    stamp?: string;
    expect?: GateRowExpectation;
  }>;
  includeClosed?: boolean;
  includeStats?: boolean;
  fleet?: boolean;
  liveStatus?: string;
  forcedBySeat?: boolean;
}

/** Uniform tool-result shape the orchestrate actions return. */
export interface ToolResult {
  content: Array<{ type: "text"; text: string }>;
  details: Record<string, unknown>;
  structuredContent?: JsonValue;
}
