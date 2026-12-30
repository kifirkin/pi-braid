/**
 * Pure tool-outcome classification for degradation metrics.
 *
 * A shell command that runs and exits non-zero (grep finding nothing, a test
 * failing, a script returning exit 1) is an expected command outcome, not a
 * degraded runtime. Counting those exits as system errors made ordinary
 * development and test loops trip false degradation and rollback verdicts.
 * System errors are harness failures (timeouts, aborts, spawn ENOENT, missing
 * working directory, unclassifiable tool failures) and non-shell tool errors.
 *
 * Placement: generic mechanism only. No tool-specific command names, no
 * provider names, no project vocabulary.
 */

export type ToolOutcomeClass =
  | "ok"
  | "expected_exit_nonzero"
  | "policy_denied"
  | "tool_system_error";

export interface ToolOutcomeInput {
  toolName?: unknown;
  isError?: unknown;
  structuredContent?: unknown;
  details?: unknown;
  text?: unknown;
}

/** Concatenates text blocks from a tool result content array without dumping objects. */
export function toolOutcomeText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (block && typeof block === "object") {
      const t = (block as { text?: unknown; type?: unknown }).text;
      if (typeof t === "string") parts.push(t);
    }
  }
  return parts.join("\n");
}

const HARNESS_FAILURE_PATTERNS: readonly RegExp[] = [
  /Command timed out after \d+ seconds/i,
  /\bCommand aborted\b/i,
  /Command terminated without an exit code/i,
  /Working directory does not exist:/i,
  /\bspawn\b[\s\S]*?\bENOENT\b/i,
  /\bENOENT\b.*no such file/i,
];

const NONZERO_EXIT_LINE_RE = /^Command exited with code (\d+)\s*$/m;
const ARGV_TOOLS = new Set(["bash", "powershell", "run", "filter", "sink", "feed"]);
const ARGV_HARNESS_START_PATTERNS: readonly RegExp[] = [
  /^timed out after \d+ms: killed/,
  /^aborted: killed after \d+ms/,
  /^killed by \S+ after \d+ms/,
  /^could not start .+: /,
];
const ARGV_NONZERO_EXIT_LINE_RE = /^exit (\d+) \u00b7/m;

/**
 * Classify one tool execution outcome. Structured exit codes win first;
 * harness-level failure text is checked BEFORE exit-line fallback because a
 * timeout message can mention a secondary "shell exited with code N" line
 * from lingering background processes.
 */
export function classifyToolOutcome(input: ToolOutcomeInput): ToolOutcomeClass {
  if (!input.isError) return "ok";
  const name = String(input.toolName ?? "").toLowerCase();

  if (ARGV_TOOLS.has(name)) {
    const text = typeof input.text === "string" ? input.text : "";
    const sc =
      input.structuredContent && typeof input.structuredContent === "object"
        ? (input.structuredContent as { exit_code?: unknown })
        : undefined;
    const det =
      input.details && typeof input.details === "object"
        ? (input.details as {
            exit_code?: unknown;
            exitCode?: unknown;
            timed_out?: unknown;
            aborted?: unknown;
            signal?: unknown;
            spawn_error?: unknown;
          })
        : undefined;
    if (det) {
      if (
        det.timed_out === true ||
        det.aborted === true ||
        (det.signal !== null && det.signal !== undefined && String(det.signal).length > 0) ||
        typeof det.spawn_error === "string"
      ) {
        return "tool_system_error";
      }
    }
    if (ARGV_HARNESS_START_PATTERNS.some((re) => re.test(text))) {
      return "tool_system_error";
    }
    const rawCode = sc?.exit_code ?? det?.exit_code ?? det?.exitCode;
    if (typeof rawCode === "number" && Number.isInteger(rawCode)) {
      return rawCode === 0 ? "ok" : "expected_exit_nonzero";
    }

    for (const re of HARNESS_FAILURE_PATTERNS) {
      if (re.test(text)) return "tool_system_error";
    }
    if (/Command auto-denied:/i.test(text) || /Command denied by (?:policy|guard)/i.test(text)) {
      return "policy_denied";
    }
    const m = NONZERO_EXIT_LINE_RE.exec(text) ?? ARGV_NONZERO_EXIT_LINE_RE.exec(text);
    if (m) {
      const code = Number(m[1]);
      return code === 0 ? "ok" : "expected_exit_nonzero";
    }
    // Unclassifiable shell failure without an exit code: treat conservatively
    // as a system/tool failure rather than silently ignoring a broken shell.
    return "tool_system_error";
  }

  // Non-shell tools keep counting as tool errors so path/context drift signals
  // (read ENOENT, edit mismatch storms) remain visible to the detector.
  return "tool_system_error";
}
