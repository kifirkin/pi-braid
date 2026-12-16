/**
 * What the supervisor says to a node and how it reads what comes back: the
 * queue section and the prompts built around it (charter, message, recovery),
 * the child stderr report, the ask and done sentinels' parsers, and the
 * assistant text extractor.
 */

import { ASK_SENTINEL, DONE_SENTINEL } from "./driver-scripted.mjs";
import { DEFAULT_ANSWER } from "./supervisor-store.mjs";

/**
 * The queue section of one prompt: the lines it appends for the messages the
 * turn carries, and the ids those lines are.
 *
 * Both halves come out of one array here, and no other code builds the section
 * by hand, so the answer to "what did this turn carry?" is the section that went
 * into the prompt rather than a second reading of the finished text. That is the
 * difference between a delivery and a coincidence: a charter written beside a
 * queued message very often repeats the operator's instruction word for word,
 * and a body found by search is not a message the model was given.
 */
export function queueSection(header, pending) {
  const entries = pending.map((message) => ({ msgId: message.msg_id, line: `- ${message.body}` }));
  return { header, lines: entries.map((entry) => entry.line), entries };
}

/**
 * Which of the section's messages the prompt really carries.
 *
 * The builder already says what it appended, and the text has to agree: the
 * section's own sentence must be there, and so must the message's own line. A
 * turn kind that appends no section carries nothing, and a prompt that repeats a
 * body in another section - above all a charter - is not read as one.
 */
export function carriedBy(prompt, section) {
  if (section.entries.length === 0) return [];
  if (!prompt.includes(section.header)) return [];
  return section.entries.filter((entry) => prompt.includes(entry.line)).map((entry) => entry.msgId);
}

/** A prompt assembled around its queue section: the head, the section, the tail. */
function withSection(head, section, tail = []) {
  const lines = [...head];
  if (section.entries.length > 0) {
    if (lines.length > 0) lines.push("");
    lines.push(section.header, ...section.lines);
  }
  return { prompt: [...lines, ...tail].join("\n"), section };
}

/** The fleet preamble a node's first turn carries, before its charter body. */
export function charterPrompt(node, body, pending = []) {
  const lines = [
    `You are node ${node.node_id} of a fleet. Your charter follows.`,
    `Work the charter with your tools. One tool call per step, in order.`,
    `When the charter's steps are complete, end your turn with the single line ${DONE_SENTINEL}.`,
    `If you cannot continue without a decision from a human, end your turn with one line:`,
    `${ASK_SENTINEL} <question> | default: <the answer to use if nobody replies> | priority: <number, 0 when unsure>`,
    "",
    "CHARTER:",
    body.trim(),
  ];
  // A queued message is an operator's instruction for this node, and the first
  // turn is a turn: it rides along instead of waiting for a later one. The
  // charter keeps its shape, and the queue is a section of its own after it.
  return withSection(
    lines,
    queueSection("The operator sent this before your first turn. It applies to this turn as well:", pending),
  );
}

/** The between-turns turn: the queued messages, and nothing else to read. */
export function messagePrompt(pending) {
  return withSection([], queueSection("FLEET MESSAGE.", pending), ["", "Act on it, then end your turn."]);
}

/**
 * The recovery prompt is built from the journal, not from the charter. A node
 * that sees its own completed effects listed cannot be told to start over.
 *
 * `note` is the journal account, and it can be suppressed: the note-removal arm
 * measures what the resumed turn does when the prompt is silent about the
 * effects already applied. Nothing but that arm sets it to false.
 */
export function recoveryPrompt({ node, interruptedTurn, completed, unknown, pending, note = true }) {
  const lines = [
    `FLEET RESUME. Node ${node.node_id} keeps the same session. Turn ${interruptedTurn.turn_id} was interrupted while it was running.`,
  ];
  if (note && completed.length > 0) {
    lines.push("", "Effects already applied and recorded (do NOT repeat them):");
    for (const effect of completed) {
      lines.push(`- seq ${effect.seq} ${effect.tool_name} completed (idempotency ${effect.idempotency_key})`);
    }
  }
  if (note && unknown.length > 0) {
    lines.push("", "Effects whose outcome is unknown (the tool started and never reported):");
    for (const effect of unknown) {
      lines.push(`- seq ${effect.seq} ${effect.tool_name} unknown (idempotency ${effect.idempotency_key})`);
    }
    // The guard refuses a repeat of these, and the note has to say which gate is
    // closed: a node told to "check the world" without being told what will stop
    // it reads the line as a caution, and one that discovers the refusal by
    // hitting it spends a turn learning what the prompt could have said. The
    // release is named as an operator's decision because it is: a node that can
    // retire its own rows is policing itself.
    lines.push(
      "Re-issuing one of these is refused: an effect whose outcome is unknown counts as history the guard will not let you repeat, and releasing it is an operator's decision, not this turn's. Check the world before acting on these; never repeat a completed effect.",
    );
  }
  if (note && completed.length === 0 && unknown.length === 0) {
    lines.push("", "No effect had been recorded when the turn was interrupted.");
  }
  return withSection(lines, queueSection("Messages waiting for you:", pending), [
    "",
    "Continue the charter from its first unfinished step.",
  ]);
}

/**
 * How much of a child's stderr one turn's log line shows. The driver keeps the
 * last 8000 characters, and the whole of it stays on the driver object; a log
 * line is a report, not a transcript, so it is capped here and names what it
 * withheld rather than trailing off.
 */
const CHILD_STDERR_SHOWN = 400;

/**
 * The log line for a child that wrote to stderr, or null when it wrote nothing.
 *
 * A child's stderr is where a guard that failed open says so, and a fail-open
 * guard has no other visible product: it refuses nothing, records nothing, and
 * the turn looks exactly like one the guard watched and found clean. A wrong
 * FLEET_GUARD_ROOT, the likeliest way to be unguarded, leaves its only trace
 * here, so it is reported on every turn that produced any stderr at all.
 *
 * Collapsed to one line and tail-only, because the alternative is a noisy child
 * deciding how large the supervisor's log gets.
 */
export function childStderrReport(stderr, { limit = CHILD_STDERR_SHOWN } = {}) {
  const text = String(stderr ?? "");
  if (!text.trim()) return null;
  const collapsed = text.replace(/\s+/g, " ").trim();
  const over = Math.max(0, collapsed.length - limit);
  return {
    chars: text.length,
    withheld: over,
    shown: over > 0 ? `[${over} chars withheld] ${collapsed.slice(-limit)}` : collapsed,
  };
}

export function parseAsk(text) {
  const line = String(text ?? "")
    .split("\n")
    .find((candidate) => candidate.includes(ASK_SENTINEL));
  if (!line) return null;
  const rest = line.slice(line.indexOf(ASK_SENTINEL) + ASK_SENTINEL.length).trim();
  const [question, ...tail] = rest.split("|");
  let defaultAnswer = "";
  let priority = 0;
  for (const field of tail) {
    const [rawKey, ...rawValue] = field.split(":");
    const key = rawKey.trim().toLowerCase();
    const value = rawValue.join(":").trim();
    if (key === "default") defaultAnswer = value;
    if (key === "priority") priority = Number(value) || 0;
  }
  return { question: question.trim(), defaultAnswer: defaultAnswer || DEFAULT_ANSWER, priority };
}

export function isDone(text) {
  return String(text ?? "").includes(DONE_SENTINEL);
}

/** Text content of an assistant message, with thinking blocks dropped. */
export function assistantText(message) {
  const content = message?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((block) => block?.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("\n");
}
