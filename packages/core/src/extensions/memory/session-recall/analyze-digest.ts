/**
 * Session Recall - analyze session digest.
 *
 * Owns `summarizeSession` (read one session file, extract events, count
 * messages and turns) and `buildCompressedSummary`, which renders the bounded
 * ~1-2K token digest: key events, whisper counts and samples, tools-used and
 * the session path, each capped so a session of any size stays inside the
 * budget.
 */

import { readFile } from "node:fs/promises";
import type { SessionEvent, SessionSummary } from "./analyze-events.js";
import { extractEvent, truncate } from "./analyze-events.js";

// Session summary builder

/**
 * Load a session file and build a structured summary.
 */
export async function summarizeSession(
  sessionPath: string,
  project: string,
  date: string,
): Promise<SessionSummary> {
  const events: SessionEvent[] = [];
  const toolsUsed = new Set<string>();
  let errorCount = 0;
  let messageCount = 0;
  let turnCount = 0;
  let lastRole = "";

  try {
    const content = await readFile(sessionPath, "utf-8");
    const lines = content.split("\n");

    for (const line of lines) {
      if (!line.trim()) continue;
      messageCount++;

      const event = extractEvent(line);
      if (event) {
        events.push(event);
        if (event.toolName) toolsUsed.add(event.toolName);
        if (event.isError) errorCount++;
        if (event.type === "finalize" || event.type === "verify") {
          // These are notable events worth tracking
        }
      }

      try {
        const entry = JSON.parse(line);
        if (entry.type === "message") {
          const role = entry.message?.role;
          if (role === "user" && lastRole !== "user") turnCount++;
          lastRole = role;
        }
      } catch {
        // Malformed session line — skip it; turn counting tolerates gaps.
      }
    }
  } catch {
    // File read error — return what we have
  }

  const compressed = buildCompressedSummary(
    sessionPath,
    project,
    date,
    events,
    [...toolsUsed],
    errorCount,
    messageCount,
    turnCount,
  );

  return {
    path: sessionPath,
    date,
    project,
    messageCount,
    turnCount,
    events,
    toolsUsed: [...toolsUsed].sort(),
    errorCount,
    compressed,
  };
}

/**
 * The digest samples at most this many whispers, one per source family, so a
 * session steered hundreds of times by one subsystem does not crowd out the
 * others' first lines.
 */
const WHISPER_SAMPLE_LIMIT = 4;

/**
 * The by-source breakdown names at most this many sources; the remaining ones
 * are stated as a count. Without it the line grows with the session's source
 * vocabulary, which is open-ended.
 */
const WHISPER_SOURCE_LIMIT = 4;

/**
 * Source labels are clipped so a single long customType cannot blow the line
 * the breakdown and the samples render on. Real corpus names top out at 26.
 */
const WHISPER_SOURCE_NAME_LIMIT = 60;

/**
 * The Key events section keeps at most this many event lines. A tool-dense
 * session lists one event per tool call, so the count is what holds the
 * section inside the digest's token budget.
 */
const KEY_EVENT_LIMIT = 40;

/**
 * Rendered event lines are clipped at this length. Every extracted field is
 * already ellipsized, but a verify call's criteria summary and a tool name are
 * taken as-is; the cap keeps a single pathological line from dwarfing the
 * digest.
 */
const KEY_EVENT_LINE_LIMIT = 300;

/**
 * The `Tools used:` line names at most this many distinct tools. Tool names
 * are open-ended (plugins and MCP servers mint their own), so a session that
 * mints a name per call would grow the line without bound; no measured
 * session exceeds the cap (the corpus maximum is 40 distinct names).
 */
const TOOLS_USED_LIMIT = 40;

/**
 * A tool name is clipped at this length, so one pathological name cannot take
 * the whole line. Clean names in the measured corpus top out at 22 chars;
 * every longer name is a parse artifact (captured shell text, stray markup).
 */
const TOOLS_NAME_LIMIT = 40;

/**
 * The `Session:` line renders paths up to this length verbatim; longer paths
 * keep their longest whole trailing segments behind an `…` marker. The file
 * name and the directories nearest it are what identify a session, and the
 * marker makes the elision readable. Measured session paths top out at 208
 * chars.
 */
const SESSION_PATH_LIMIT = 256;

/**
 * Keep at most KEY_EVENT_LIMIT key events. The session's conclusion comes
 * first (finalize), then its failures, then its verifications, then the plain
 * tool-call stream; stream order decides within each class. The kept subset is
 * rendered in stream order, so the list still reads as the session's
 * narrative, and the dropped count is exact.
 */
function capKeyEvents(keyEvents: SessionEvent[]): { kept: SessionEvent[]; omitted: number } {
  if (keyEvents.length <= KEY_EVENT_LIMIT) return { kept: keyEvents, omitted: 0 };
  const rank = (e: SessionEvent): number => {
    if (e.type === "finalize") return 0;
    if (e.isError) return 1;
    if (e.type === "verify") return 2;
    return 3;
  };
  const byRank = [0, 1, 2, 3].flatMap((r) => keyEvents.filter((e) => rank(e) === r));
  const chosen = new Set(byRank.slice(0, KEY_EVENT_LIMIT));
  return { kept: keyEvents.filter((e) => chosen.has(e)), omitted: keyEvents.length - chosen.size };
}

/**
 * Keep the tools the session actually invoked when the vocabulary exceeds the
 * cap: rank by invocation count (ties keep first-seen order) so a sprayed tail
 * of one-off names is what gets dropped. The dropped count is exact.
 */
function capToolsUsed(
  toolsUsed: string[],
  events: SessionEvent[],
): { kept: string[]; omitted: number } {
  if (toolsUsed.length <= TOOLS_USED_LIMIT) return { kept: toolsUsed, omitted: 0 };
  const calls = new Map<string, number>();
  for (const ev of events) {
    const invoked = ev.type === "tool_call" || ev.type === "verify" || ev.type === "finalize";
    if (invoked && ev.toolName) calls.set(ev.toolName, (calls.get(ev.toolName) ?? 0) + 1);
  }
  const ranked = [...toolsUsed].sort((a, b) => (calls.get(b) ?? 0) - (calls.get(a) ?? 0));
  return { kept: ranked.slice(0, TOOLS_USED_LIMIT), omitted: toolsUsed.length - TOOLS_USED_LIMIT };
}

/**
 * Render a session path inside SESSION_PATH_LIMIT chars. A longer path keeps
 * its longest whole-segment suffix (the file name and the directories nearest
 * it) behind an `…<separator>` marker; a single segment longer than the
 * window falls back to a raw character tail.
 */
function renderSessionPath(sessionPath: string): string {
  if (sessionPath.length <= SESSION_PATH_LIMIT) return sessionPath;
  const budget = SESSION_PATH_LIMIT - 2;
  const tail = sessionPath.slice(sessionPath.length - budget);
  const sep = tail.search(/[/\\]/);
  return sep >= 0 ? `…${tail[sep]}${tail.slice(sep + 1)}` : `…${tail}`;
}

/**
 * Compress a session's events into a ~1-2K token structured summary.
 */
function buildCompressedSummary(
  sessionPath: string,
  project: string,
  date: string,
  events: SessionEvent[],
  toolsUsed: string[],
  errorCount: number,
  messageCount: number,
  turnCount: number,
): string {
  const lines: string[] = [];

  lines.push(`Session: ${renderSessionPath(sessionPath)}`);
  lines.push(`Date: ${date}, Project: ${project}`);
  lines.push(`Messages: ${messageCount}, Turns: ${turnCount}`);
  const { kept: keptTools, omitted: omittedTools } = capToolsUsed(toolsUsed, events);
  const renderedTools = keptTools.map((name) => truncate(name, TOOLS_NAME_LIMIT)).join(", ");
  lines.push(
    omittedTools > 0
      ? `Tools used: ${renderedTools}, ... (${omittedTools} more tools)`
      : `Tools used: ${renderedTools || "(none)"}`,
  );
  if (errorCount > 0) lines.push(`Errors: ${errorCount}`);
  lines.push("");

  const keyEvents = events.filter(
    (e) => e.type === "tool_call" || e.type === "verify" || e.type === "finalize" || e.isError,
  );

  if (keyEvents.length > 0) {
    const { kept, omitted } = capKeyEvents(keyEvents);
    lines.push("Key events:");
    for (const ev of kept) {
      const prefix = ev.isError ? "  [ERROR]" : `  [${ev.type}]`;
      const detail = ev.detail ? ` — ${ev.detail}` : "";
      lines.push(truncate(`${prefix} ${ev.summary}${detail}`, KEY_EVENT_LINE_LIMIT));
    }
    if (omitted > 0) {
      lines.push(`  ... (${omitted} more events)`);
    }
    lines.push("");
  }

  // Injected instructions (whispers) are frequent (p99 of sessions with any
  // whisper carries ~250, the corpus max ~2900), so count them by source and
  // sample one per source instead of dumping a transcript that would dwarf
  // this digest.
  const whisperEvents = events.filter((e) => e.type === "whisper");
  if (whisperEvents.length > 0) {
    lines.push(`Injected instructions (whispers): ${whisperEvents.length}`);
    const bySource = new Map<string, number>();
    for (const ev of whisperEvents) {
      const source = ev.whisperSource ?? "(unspecified)";
      bySource.set(source, (bySource.get(source) ?? 0) + 1);
    }
    const bySourceSorted = [...bySource.entries()].sort((a, b) => b[1] - a[1]);
    const namedSources = bySourceSorted.slice(0, WHISPER_SOURCE_LIMIT);
    const omittedSources = bySourceSorted.length - namedSources.length;
    const breakdown = namedSources
      .map(([source, count]) => `${truncate(source, WHISPER_SOURCE_NAME_LIMIT)} ${count}`)
      .join(", ");
    lines.push(
      omittedSources > 0
        ? `  By source: ${breakdown}, ... (${omittedSources} more sources)`
        : `  By source: ${breakdown}`,
    );

    const sampledSources = new Set<string>();
    const sample: SessionEvent[] = [];
    for (const ev of whisperEvents) {
      const source = ev.whisperSource ?? "(unspecified)";
      if (sampledSources.has(source)) continue;
      sampledSources.add(source);
      sample.push(ev);
      if (sample.length >= WHISPER_SAMPLE_LIMIT) break;
    }
    for (const ev of sample) {
      const source = ev.whisperSource
        ? `[${truncate(ev.whisperSource, WHISPER_SOURCE_NAME_LIMIT)}] `
        : "";
      lines.push(`  ${source}${ev.summary}`);
    }
    if (whisperEvents.length > sample.length) {
      lines.push(`  ... (${whisperEvents.length - sample.length} more whispers)`);
    }
    lines.push("");
  }

  // Show a sample of thinking/message events (up to 5)
  const thinkingEvents = events.filter((e) => e.type === "thinking" || e.type === "message");
  if (thinkingEvents.length > 0) {
    const sample = thinkingEvents.slice(0, 5);
    lines.push("Key decisions/messages:");
    for (const ev of sample) {
      lines.push(`  ${ev.summary}`);
    }
    if (thinkingEvents.length > 5) {
      lines.push(`  ... (${thinkingEvents.length - 5} more messages)`);
    }
    lines.push("");
  }

  return lines.join("\n");
}
