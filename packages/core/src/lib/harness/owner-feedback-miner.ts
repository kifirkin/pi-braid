/**
 * Pure precision guards and clustering for the session feedback miner.
 *
 * The miner reads session JSONL entries and turns repeated owner corrections
 * into proposed changes. It never writes runtime configuration or prompt text.
 */

const ACK_PHRASES = new Set([
  "ok",
  "okay",
  "continue",
  "retry",
  "amazing",
  "nice",
  "let's continue",
  "lets continue",
  "да",
  "продолжай",
  "ретрай",
  "ок",
  "хорошо",
]);

const MARKER_SOURCES = [
  "why you",
  "not what",
  "всё ещё",
  "все еще",
  "не так",
  "don['’]?t",
  "dont",
  "why",
  "stop",
  "again",
  "forgot",
  "wrong",
  "broken",
  "still",
  "actually",
  "instead",
  "hassle",
  "manually",
  "почему",
  "не",
  "опять",
  "исправь",
  "хватит",
  "зачем",
  "снова",
].sort((a, b) => b.length - a.length);

const CORRECTION_MARKER_RE = new RegExp(
  `(?<![\\p{L}\\p{N}_])(?:${MARKER_SOURCES.join("|")})(?![\\p{L}\\p{N}_])`,
  "iu",
);

const STACK_TRACE_LINE_RE =
  /^\s*(?:at\s+.+\(?.*:\d+:\d+\)?|Traceback\b|File ".*", line \d+|\w*Error:\s)/;

const SECRET_RULES = [
  /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi,
  /\bAuthorization\s*:\s*(?:[A-Za-z]+\s+)?\S+/gi,
  /\bapi[_-]?key\s*[:=]\s*\S+/gi,
  /\bsk-[A-Za-z0-9_-]{8,}\b/g,
  /\b[0-9a-fA-F]{32,}\b/g,
  /\b[A-Za-z0-9+/]{32,}={0,2}\b/g,
];

export interface CandidateText {
  text: string;
  quote: string;
  normalized: string;
  tokens: string[];
}

export interface ExtractedCandidate extends CandidateText {
  sessionFile: string;
  line: number;
  timestamp: string;
}

export interface SessionInput {
  sessionFile: string;
  entries?: unknown[];
  candidates?: ExtractedCandidate[];
}

export interface ClusterEvidence {
  sessionFile: string;
  line: number;
  timestamp: string;
  quote: string;
}

export interface MinedProposal {
  signature: string;
  clusterId: string;
  theme: string;
  evidence: ClusterEvidence[];
  suggested_layer: string;
  suggested_change: string;
  confidence: number;
  status: "proposed";
  sessions: number;
  firstSeen: string;
  lastSeen: string;
}

export interface MineResult {
  proposals: MinedProposal[];
  observations: number;
  candidates: number;
}

export function normalizeSpaces(text: unknown): string {
  return String(text ?? "")
    .replace(/\s+/g, " ")
    .trim();
}

export function redactSecrets(text: unknown): string {
  let out = String(text ?? "");
  for (const rule of SECRET_RULES) {
    out = out.replace(rule, "[REDACTED]");
  }
  return out;
}

export function truncateQuote(text: unknown, max = 140): string {
  const value = String(text ?? "");
  if (value.length <= max) return value;
  return `${value.slice(0, Math.max(0, max - 1))}…`;
}

/** Extract plain text from a user message entry; null for every other shape. */
export function extractUserMessageText(entry: unknown): string | null {
  if (!entry || typeof entry !== "object") return null;
  const record = entry as Record<string, any>;
  const message =
    record.type === "message" || record.message
      ? record.message
      : record.role === "user"
        ? record
        : null;
  if (!message || typeof message !== "object") return null;
  if (message.role !== "user") return null;
  if (record.type && record.type !== "message") return null;
  if (!record.type && record.customType) return null;

  const content = message.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return null;
  const parts: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    if (block.type === "tool_result" || block.type === "toolResult") return null;
    if (block.type === "text" && typeof block.text === "string") parts.push(block.text);
  }
  return parts.length > 0 ? parts.join("\n") : null;
}

export function isWhisperEnvelope(text: unknown): boolean {
  return String(text ?? "")
    .slice(0, 120)
    .includes("[braid-whisper");
}

export function isWorkerBriefText(text: unknown): boolean {
  const value = String(text ?? "");
  if (/\bBRAID_SESSION_ROLE\s*=/.test(value)) return true;
  if (/^You are\s+`[^`]+`/m.test(value)) return true;
  if (/\bRead the file\s+\S*prompts\//i.test(value)) return true;
  if (/\bRead the brief at\b/i.test(value)) return true;
  if (/^\s*(?:Tool result|\[tool_result\]|tool_result\s*:)/im.test(value)) return true;
  return false;
}

/** Remove fenced code, log-like lines, paths, JSON and stack traces. */
export function cleanCandidateText(text: unknown): string {
  let value = String(text ?? "");
  value = value.replace(/```[\s\S]*?```/g, " ");
  value = value.replace(/~~~[\s\S]*?~~~/g, " ");
  const kept: string[] = [];
  for (const rawLine of value.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith("/") || line.startsWith("{") || line.startsWith(">")) continue;
    if (STACK_TRACE_LINE_RE.test(line)) continue;
    if (/^\s*(?:Tool result|\[tool_result\]|tool_result\s*:)/i.test(line)) continue;
    kept.push(line);
  }
  return normalizeSpaces(kept.join(" "));
}

export function hasCorrectionMarker(text: unknown): boolean {
  return CORRECTION_MARKER_RE.test(String(text ?? ""));
}

export function countTokens(text: unknown): number {
  const trimmed = String(text ?? "").trim();
  return trimmed ? trimmed.split(/\s+/).length : 0;
}

export function isPureAcknowledgement(text: unknown): boolean {
  const normalized = normalizeSpaces(
    String(text ?? "")
      .toLowerCase()
      .replace(/[.!?,;:]+/g, " "),
  );
  return ACK_PHRASES.has(normalized);
}

export function normalizeForCluster(text: unknown): string {
  return String(text ?? "")
    .toLowerCase()
    .replace(/\d+/g, "#")
    .replace(/[^\p{L}\p{N}_#]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function clusterTokens(text: unknown): string[] {
  const normalized = normalizeForCluster(text);
  return normalized ? normalized.split(" ") : [];
}

function jaccard(a: string[], b: string[]): number {
  if (a.length === 0 && b.length === 0) return 1;
  const setA = new Set(a);
  const setB = new Set(b);
  let intersection = 0;
  for (const token of setA) if (setB.has(token)) intersection += 1;
  const union = setA.size + setB.size - intersection;
  return union === 0 ? 1 : intersection / union;
}

function hashText(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

export function clusterSignature(layer: string, theme: string, normalizedText: string): string {
  return `feedback|${layer}|${theme}|${hashText(normalizedText)}`;
}

export function isOwnerCorrectionCandidate(text: unknown): CandidateText | null {
  if (typeof text !== "string" || text.trim().length === 0) return null;
  if (isWhisperEnvelope(text)) return null;
  if (isWorkerBriefText(text)) return null;
  const cleaned = cleanCandidateText(text);
  if (!cleaned) return null;
  if (isPureAcknowledgement(cleaned) && !hasCorrectionMarker(cleaned)) return null;
  if (!hasCorrectionMarker(cleaned)) return null;
  if (countTokens(cleaned) <= 4) return null;
  const redacted = normalizeSpaces(redactSecrets(cleaned));
  if (!redacted) return null;
  return {
    text: redacted,
    quote: truncateQuote(redacted, 140),
    normalized: normalizeForCluster(redacted),
    tokens: clusterTokens(redacted),
  };
}

export function extractCandidates(entries: unknown, sessionFile: string): ExtractedCandidate[] {
  const candidates: ExtractedCandidate[] = [];
  if (!Array.isArray(entries)) return candidates;
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    const raw = extractUserMessageText(entry);
    if (raw === null) continue;
    const candidate = isOwnerCorrectionCandidate(raw);
    if (!candidate) continue;
    const timestamp =
      entry && typeof entry === "object"
        ? ((entry as Record<string, any>).timestamp ??
          (entry as Record<string, any>).message?.timestamp ??
          "")
        : "";
    const explicitLine =
      entry &&
      typeof entry === "object" &&
      typeof (entry as Record<string, any>).__line === "number"
        ? ((entry as Record<string, any>).__line as number)
        : null;
    candidates.push({
      sessionFile,
      line: explicitLine ?? i + 1,
      timestamp: String(timestamp ?? ""),
      ...candidate,
    });
  }
  return candidates;
}

function layerFromText(text: string): string {
  const lower = text.toLowerCase();
  if (
    /\b(?:desktop|controller|mouse|keyboard|click|dosbox|window|screen|ui)\b|контроллер|мышь|клавиатур/.test(
      lower,
    )
  ) {
    return "controller";
  }
  if (
    /\b(?:delegate|delegation|subagent|orchestrate|manually|hassle|memory|recall|semantic|store)\b|делегир|память/.test(
      lower,
    )
  ) {
    return "identity";
  }
  if (
    /\b(?:watchdog|degrad|whisper|signal|notice|error burst|exitcode|false alarm|noise|spam)\b|сигнал|деград/.test(
      lower,
    )
  ) {
    return "enforcement";
  }
  if (/\b(?:skill|template|workflow|procedure)\b|навык/.test(lower)) {
    return "skill";
  }
  return "gate";
}

function themeFromText(text: string, layer: string): string {
  const lower = text.toLowerCase();
  if (/\b(?:delegate|delegation|subagent|orchestrate|manually|hassle)\b|делегир/.test(lower)) {
    return "delegation";
  }
  if (/\b(?:watchdog|degrad|exitcode|false alarm)\b|деград/.test(lower)) {
    return "signal-noise";
  }
  if (/\b(?:desktop|controller|mouse|keyboard|dosbox|window|screen|ui)\b|контроллер/.test(lower)) {
    return "controller-reliability";
  }
  if (/\b(?:memory|recall|semantic|store)\b|память/.test(lower)) {
    return "memory-hygiene";
  }
  if (/\b(?:compaction|context)\b/.test(lower)) return "context-hygiene";
  return layer === "controller" ? "controller-reliability" : "general-correction";
}

function suggestedChange(layer: string, theme: string): string {
  if (layer === "identity") {
    return "Tighten the identity rule for this behavior and pin it with a prompt-budget test.";
  }
  if (layer === "enforcement") {
    return "Adjust the enforcement signal or latch behind the false or noisy correction and add a regression fixture.";
  }
  if (layer === "controller") {
    return "Fix the controller surface named in the correction and cover it with a headless test.";
  }
  if (layer === "skill") {
    return "Update the skill guidance for the corrected workflow.";
  }
  return `Add or correct a gate/test for the ${theme} correction and run the full check chain.`;
}

function confidenceFor(sessions: number, maxTokens: number): number {
  const sessionBoost = Math.min(0.15, 0.05 * Math.max(0, sessions - 2));
  const detailBoost = maxTokens > 8 ? 0.05 : 0;
  return Math.min(0.95, Math.max(0.7, 0.7 + sessionBoost + detailBoost));
}

function candidatesForSession(session: SessionInput): ExtractedCandidate[] {
  if (Array.isArray(session.candidates)) return session.candidates;
  return extractCandidates(session.entries, session.sessionFile);
}

export function mineOwnerFeedbackFromCandidates(
  sessions: SessionInput[],
  minSessions = 2,
): MineResult {
  const allCandidates: ExtractedCandidate[] = [];
  for (const session of sessions) {
    allCandidates.push(...candidatesForSession(session));
  }

  const unique: ExtractedCandidate[] = [];
  for (const candidate of allCandidates) {
    const duplicate = unique.some(
      (seen) =>
        seen.sessionFile === candidate.sessionFile &&
        (seen.normalized === candidate.normalized ||
          jaccard(seen.tokens, candidate.tokens) >= 0.85),
    );
    if (!duplicate) unique.push(candidate);
  }

  const clusters: Array<ExtractedCandidate & { members: ExtractedCandidate[] }> = [];
  for (const candidate of unique) {
    const cluster = clusters.find(
      (entry) =>
        entry.normalized === candidate.normalized ||
        jaccard(entry.tokens, candidate.tokens) >= 0.85,
    );
    if (cluster) {
      cluster.members.push(candidate);
    } else {
      clusters.push({ ...candidate, members: [candidate] });
    }
  }

  const proposals: MinedProposal[] = [];
  let observations = 0;
  for (const cluster of clusters) {
    const sessionsSeen = [...new Set(cluster.members.map((member) => member.sessionFile))];
    if (sessionsSeen.length < minSessions) {
      observations += 1;
      continue;
    }
    const evidence: ClusterEvidence[] = cluster.members.map((member) => ({
      sessionFile: member.sessionFile,
      line: member.line,
      timestamp: member.timestamp,
      quote: member.quote,
    }));
    const layer = layerFromText(cluster.text);
    const theme = themeFromText(cluster.text, layer);
    const signature = clusterSignature(layer, theme, cluster.normalized);
    const timestamps = evidence
      .map((entry) => entry.timestamp)
      .filter((value) => value.length > 0)
      .sort();
    proposals.push({
      signature,
      clusterId: signature,
      theme,
      evidence,
      suggested_layer: layer,
      suggested_change: suggestedChange(layer, theme),
      confidence: confidenceFor(sessionsSeen.length, cluster.tokens.length),
      status: "proposed",
      sessions: sessionsSeen.length,
      firstSeen: timestamps[0] ?? "",
      lastSeen: timestamps[timestamps.length - 1] ?? "",
    });
  }

  proposals.sort(
    (a, b) =>
      b.confidence - a.confidence ||
      b.sessions - a.sessions ||
      a.signature.localeCompare(b.signature),
  );
  return { proposals, observations, candidates: unique.length };
}

export function mineOwnerFeedback(sessions: SessionInput[]): MineResult {
  return mineOwnerFeedbackFromCandidates(sessions);
}

export * from "./owner-feedback-records.js";
