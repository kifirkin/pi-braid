/**
 * Session Recall - analyze event types and JSONL extraction.
 *
 * Owns the structured event shape (`SessionEvent`), the session summary record
 * (`SessionSummary`), and `extractEvent`, which turns one session JSONL line
 * into an event (tool result, tool call, verify, finalize, thinking, message,
 * or injected whisper). No file I/O and no clock here.
 */

// Types

export interface SessionEvent {
  type:
    | "tool_call"
    | "tool_result"
    | "verify"
    | "finalize"
    | "error"
    | "whisper"
    | "thinking"
    | "message";
  /** Human-readable description of the event. */
  summary: string;
  /** Tool name (for tool_call / tool_result). */
  toolName?: string;
  /** Injecting subsystem for whisper events (the entry's customType). */
  whisperSource?: string;
  /** Shortened arguments or result snippet. */
  detail?: string;
  /** Whether the event was an error. */
  isError?: boolean;
  /** Verification result: pass / warn / fail. */
  verdict?: "pass" | "warn" | "fail";
}

export interface SessionSummary {
  /** Path to the session file. */
  path: string;
  date: string;
  project: string;
  /** Total number of messages in the session. */
  messageCount: number;
  /** Number of turns (user → assistant exchanges). */
  turnCount: number;
  /** Extracted events. */
  events: SessionEvent[];
  /** Tools used (deduplicated, sorted). */
  toolsUsed: string[];
  /** Number of errors encountered. */
  errorCount: number;
  /** Compressed text summary (~1-2K tokens). */
  compressed: string;
}

// Event extraction

/**
 * Parse a single JSONL line and extract structured event data.
 * Returns null for lines that don't contain actionable events.
 */
export function extractEvent(jsonLine: string): SessionEvent | null {
  try {
    const entry = JSON.parse(jsonLine);
    if (entry.type === "custom_message") return extractWhisperEvent(entry);
    if (entry.type !== "message") return null;

    const msg = entry.message as {
      role: string;
      content?: Array<{ type?: string; text?: string; name?: string; arguments?: string }>;
      toolCallId?: string;
      toolName?: string;
      isError?: boolean;
    };

    const role = msg.role;

    // Tool result messages
    if (role === "toolResult" && msg.toolName) {
      const isError = msg.isError === true;
      const contentText = extractContentText(msg.content);
      return {
        type: "tool_result",
        summary: `Tool result: ${msg.toolName}`,
        toolName: msg.toolName,
        detail: truncate(contentText, 120),
        isError,
      };
    }

    // Assistant messages may contain tool calls, thinking, or text
    if (role === "assistant" && msg.content) {
      for (const block of msg.content) {
        if (block.type === "toolCall" && block.name) {
          const name = block.name;
          const args = block.arguments || "";
          const isVerify = name === "verify";
          const isFinalize = name === "finalize";

          if (isVerify) {
            const verdict: "pass" | "warn" | "fail" | undefined = undefined;
            try {
              const parsed = JSON.parse(typeof args === "string" ? args : "{}");
              const criteria = parsed.criteria;
              if (criteria) {
                return {
                  type: "verify",
                  summary: `Verify: ${Array.isArray(criteria) ? criteria.join(", ") : criteria}`,
                  toolName: "verify",
                  detail: truncate(typeof args === "string" ? args : JSON.stringify(args), 200),
                  verdict,
                };
              }
            } catch {
              // unparseable arguments, use raw
            }
            return {
              type: "verify",
              summary: `Verify call`,
              toolName: "verify",
              detail: truncate(typeof args === "string" ? args : JSON.stringify(args), 200),
              verdict,
            };
          }

          if (isFinalize) {
            let summary = "Finalize";
            try {
              const parsed = JSON.parse(typeof args === "string" ? args : "{}");
              if (parsed.summary) {
                summary = `Finalize: ${truncate(parsed.summary, 100)}`;
              }
            } catch {
              // Unparseable finalize args — the plain "Finalize" title is
              // correct for the entry either way.
            }
            return {
              type: "finalize",
              summary,
              toolName: "finalize",
              detail: truncate(typeof args === "string" ? args : JSON.stringify(args), 150),
            };
          }

          return {
            type: "tool_call",
            summary: `Tool call: ${name}`,
            toolName: name,
            detail: truncate(typeof args === "string" ? args : JSON.stringify(args), 150),
          };
        }

        if (block.type === "thinking" && block.text) {
          const text = block.text;
          const intent = text.length > 200 ? text.slice(0, 200) + "..." : text;
          return {
            type: "thinking",
            summary: truncate(intent, 150),
          };
        }

        if (block.type === "text" && block.text) {
          return {
            type: "message",
            summary: truncate(block.text, 150),
          };
        }
      }
    }

    // User messages
    if (role === "user" && msg.content) {
      const text = extractContentText(msg.content);
      if (text) {
        return {
          type: "message",
          summary: truncate(text, 150),
        };
      }
    }

    return null;
  } catch {
    return null;
  }
}

/**
 * `custom_message` entries are the session's injected instructions: steers,
 * enforcement nudges, timer wakes. They stay a distinct event type because
 * pi folds their content into the model's user context, and because the
 * whisper record is what the session was told: a digest reader must be able
 * to tell an injected instruction from something the human typed.
 */
function extractWhisperEvent(entry: {
  customType?: unknown;
  content?: unknown;
}): SessionEvent | null {
  const content = entry.content;
  const text =
    typeof content === "string"
      ? content
      : Array.isArray(content)
        ? content
            .filter(
              (block): block is { type?: string; text?: string } =>
                !!block && typeof block === "object",
            )
            .filter((block) => block.type === "text")
            .map((block) => block.text ?? "")
            .join(" ")
        : "";
  if (!text.trim()) return null;
  return {
    type: "whisper",
    summary: truncate(text, 150),
    whisperSource: typeof entry.customType === "string" ? entry.customType : undefined,
  };
}

/**
 * Extract text content from the content array (used by tool results and user messages).
 */
function extractContentText(content: Array<{ type?: string; text?: string }> | undefined): string {
  if (!content) return "";
  return content
    .filter((c) => c.type === "text")
    .map((c) => c.text)
    .join(" ")
    .trim();
}

export function truncate(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  return text.slice(0, maxLen) + "...";
}
