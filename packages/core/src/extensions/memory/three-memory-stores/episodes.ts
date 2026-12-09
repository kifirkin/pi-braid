/**
 * Episode Store - case-based reasoning from past tasks.
 *
 * Paper: 2604.14475 Evo-MedAgent
 * Key finding: Episode memory outperforms single memory.
 * MCQ accuracy 0.68 -> 0.79.
 */

import { createLogger } from "../../../lib/core/logger.js";
import { eventBus } from "../../../lib/events/event-bus.js";
import type { MemoryStoresState, Episode } from "./types.js";
import { nextId } from "../../../lib/utils/id.js";
import { subjectWordExclusions } from "../../../lib/memory/subject-word-sets.js";
import { queueEpisodeAppend } from "./episodes-disk.js";

const log = createLogger("three-memory-stores:episodes");

/**
 * Sanitize a string by decoding literal `\uXXXX` escape sequences that
 * may have been written by a previous code path that double-encoded
 * unicode. The agent-facing `recall_search` and `episodes_search`
 * displays otherwise show literal `\u2192` instead of the real character
 * `->`. Applied at load time AND at write time (in `addEpisode`) so both
 * existing data files and new writes are healed.
 *
 * The previous implementation used `JSON.parse('"' + s + '"')` for safety
 * (verify round-trip changes the value before accepting). That approach
 * silently FAILED for any string containing raw newline/control characters
 * -- which is the common case for task and solution fields that contain
 * multi-line text. JSON.parse throws on raw \n inside string literals.
 * The sanitizer returned the input unchanged, so the literal `\u2192`
 * remained in agent-facing output.
 *
 * Current implementation: regex-replace each `\uXXXX` with the decoded
 * code point. Detection: only run if the string contains at least one
 * `\uXXXX` pattern. The safety trade-off: legitimate backslash-u text
 * (rare in episode data) would also be decoded. Acceptable for this
 * store; episode content is model output and natural language, not
 * regex patterns.
 */
export function unescapeUnicodeIfDoubleEncoded(s: string): string {
  if (typeof s !== "string") return s;
  if (!/\\u[0-9a-fA-F]{4}/.test(s)) return s;
  return s.replace(/\\u([0-9a-fA-F]{4})/g, (_match, hex: string) =>
    String.fromCodePoint(parseInt(hex, 16)),
  );
}

/**
 * Apply unescapeUnicodeIfDoubleEncoded to all string-bearing fields of
 * an episode. Used at load time and write time to ensure no literal
 * `\u2192` sequences leak into agent-facing output.
 */
export function sanitizeEpisode(ep: Episode): Episode {
  return {
    ...ep,
    task: unescapeUnicodeIfDoubleEncoded(ep.task),
    solution: unescapeUnicodeIfDoubleEncoded(ep.solution),
    // outcome is a small enum, not affected
    // toolSequence, tags, etc. are arrays - recurse over string entries
    toolSequence: ep.toolSequence?.map(unescapeUnicodeIfDoubleEncoded),
    tags: ep.tags?.map(unescapeUnicodeIfDoubleEncoded),
    project: unescapeUnicodeIfDoubleEncoded(ep.project),
    strategicSOP: ep.strategicSOP ? unescapeUnicodeIfDoubleEncoded(ep.strategicSOP) : undefined,
    functionalSOP: ep.functionalSOP?.map(unescapeUnicodeIfDoubleEncoded),
    atomicSOP: ep.atomicSOP?.map(unescapeUnicodeIfDoubleEncoded),
  };
}

export function addEpisode(
  state: MemoryStoresState,
  task: string,
  solution: string,
  outcome: Episode["outcome"],
  toolSequence: string[],
  tags: string[] = [],
  project?: string,
  strategicSOP?: string,
  functionalSOP?: string[],
  atomicSOP?: string[],
): Episode {
  const outcomeScore = { success: 1.0, partial: 0.5, failure: 0.2 }[outcome];
  const uniqueTools = new Set(toolSequence).size;
  const toolDiversity = toolSequence.length > 0 ? uniqueTools / toolSequence.length : 0;
  const reasoningDensity =
    toolSequence.length > 0 ? Math.min(1, solution.length / (toolSequence.length * 200)) : 0.5;
  const quality =
    Math.round(outcomeScore * (toolDiversity * 0.4 + 0.6) * (reasoningDensity * 0.4 + 0.6) * 100) /
    100;

  // Sanitize string fields before storing so newly-added episodes
  // never reintroduce literal \uXXXX sequences.
  // The load-time sanitizer in index.ts:loadPastEpisodes handles
  // already-stored entries.
  const episode: Episode = sanitizeEpisode({
    id: nextId("ep"),
    task,
    solution,
    outcome,
    similarity: 0,
    timestamp: Date.now(),
    toolSequence,
    tags,
    project: project ?? "unknown",
    sessionId: state.currentSessionId || "unknown",
    quality,
    strategicSOP,
    functionalSOP,
    atomicSOP,
  });
  state.episodes.push(episode);

  // Append-on-write durability: the episode reaches episodes.jsonl within
  // milliseconds of this call, not at session shutdown. Fire-and-forget: a
  // failed append degrades to a logged warning, and the shutdown compaction
  // (compactEpisodesFile) re-lands the whole in-memory snapshot as fallback.
  queueEpisodeAppend(episode).catch((err) =>
    log.warn(`episode ${episode.id} append failed: ${err}`),
  );

  if (state.episodes.length > 500) {
    pruneEpisodes(state);
  }

  log.debug(`Added episode: "${task.slice(0, 50)}..." (${outcome}, quality=${quality})`);
  return episode;
}

// Memory Condensation (Decocted Experience 2604.03213)

export function condenseInsights(episode: Episode, maxTokens = 150): string {
  const outcomeLabel =
    episode.outcome === "success"
      ? "SUCCESS"
      : episode.outcome === "failure"
        ? "FAILURE"
        : "PARTIAL";
  const toolSummary =
    episode.toolSequence.length > 0
      ? `[${episode.toolSequence.slice(0, 5).join(" -> ")}${episode.toolSequence.length > 5 ? ` (+${episode.toolSequence.length - 5} more)` : ""}]`
      : "";

  const insight = episode.solution
    .split(/[.!?]\n/)
    .map((s) => s.trim())
    .filter((s) => s.length > 10 && s.length < 200)
    .slice(0, 3)
    .join(". ");

  const condensed = `* ${episode.task.slice(0, 80)} [${outcomeLabel}] ${toolSummary}\n  Insight: ${insight.slice(0, maxTokens * 3)}`;
  return condensed.length > maxTokens * 4 ? condensed.slice(0, maxTokens * 4) + "..." : condensed;
}

export function retrieveEpisodes(
  state: MemoryStoresState,
  query: string,
  limit: number = 3,
  currentProject?: string,
): Episode[] {
  const queryLower = query.toLowerCase();
  const now = Date.now();
  const scored = state.episodes
    .map((ep) => {
      const baseScore = computeSimilarity(queryLower, ep);
      const CROSS_PROJECT_PENALTY = -0.7;
      const crossProjectPenalty =
        currentProject && ep.project && ep.project !== currentProject ? CROSS_PROJECT_PENALTY : 0;
      const projectBonus = currentProject && ep.project === currentProject ? 0.2 : 0;
      const ageHours = (now - ep.timestamp) / 3600000;
      const ageBonus = Math.max(0, 1 - ageHours / 168) * 0.1;
      return {
        ep,
        score: baseScore + projectBonus + ageBonus + crossProjectPenalty,
        isCrossProject: crossProjectPenalty < 0,
      };
    })
    .filter((s) => s.score > 0.1)
    .sort((a, b) => b.score - a.score);

  // One entry per content, then the limit: two rows that say the same thing
  // are one answer, and a store that has carried copies (the stock held 39 of
  // one entry on 2026-12-09) would otherwise spend every slot of a top-3 on the
  // same episode and hide the three that differ. Order is kept, so the first
  // copy of a group is the one scored highest.
  const seen = new Set<string>();
  const chosen: typeof scored = [];
  for (const candidate of scored) {
    const key = `${candidate.ep.task.trim().toLowerCase()}\u0000${candidate.ep.solution.trim().toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    chosen.push(candidate);
    if (chosen.length >= limit) break;
  }

  return chosen.map((s) => {
    const ageHours = (Date.now() - s.ep.timestamp) / 3600000;
    const memoryConfidence = Math.max(0.1, 1 - ageHours / 504);
    return { ...s.ep, similarity: s.score, memoryConfidence };
  });
}

export function computeSimilarity(query: string, episode: Episode): number {
  const queryWords = new Set(query.split(/\s+/).filter((w) => w.length > 2));
  if (queryWords.size === 0) return 0;

  const taskWords = new Set(
    episode.task
      .toLowerCase()
      .split(/\s+/)
      .filter((w) => w.length > 2),
  );
  const solutionWords = new Set(
    episode.solution
      .toLowerCase()
      .split(/\s+/)
      .filter((w) => w.length > 2),
  );
  const tagWords = new Set(
    episode.tags.flatMap((t) => t.toLowerCase().split(/\s+/)).filter((w) => w.length > 2),
  );

  let matches = 0;
  for (const word of queryWords) {
    if (taskWords.has(word)) matches += 3;
    if (solutionWords.has(word)) matches += 1;
    if (tagWords.has(word)) matches += 2;
  }

  return matches / (queryWords.size * 3);
}

// RUMS Retrieval (paper 2604.14473)

export function estimatePMI(
  queryWord: string,
  episode: Episode,
  backgroundFreq: Map<string, number>,
  totalDocs: number,
): number {
  const pWord = backgroundFreq.get(queryWord) ?? 1;
  let pWordGivenEpisode = 0;
  if (queryWord.length >= 3) {
    if (episode.task.toLowerCase().includes(queryWord)) pWordGivenEpisode += 0.7;
    if (episode.solution.toLowerCase().includes(queryWord)) pWordGivenEpisode += 0.5;
    if (episode.tags.some((t) => t.toLowerCase().includes(queryWord))) pWordGivenEpisode += 0.3;
  }
  if (pWordGivenEpisode === 0) return 0;
  return Math.log((pWordGivenEpisode * totalDocs) / Math.max(pWord, 1));
}

/**
 * What the episode's solution field actually is, as a label.
 *
 * `repairFromToolSequence` fills a dead solution field with the tools that ran
 * (write-quality.ts), so a stored "solution" is sometimes a record of the run
 * rather than an answer. Labelling it `Solution:` asserts the entry answered
 * something it did not; the reader is handed a step log and told it is a
 * finding. One home for the label, because two renderers print it.
 */
export function solutionLabel(solution: string | undefined): "Solution" | "Steps" {
  return /^Ran: /.test(String(solution ?? "").trim()) ? "Steps" : "Solution";
}

/** How many subject terms a recall query may carry. */
export const RECALL_SUBJECT_TERM_LIMIT = 6;

/**
 * Words that appear in nearly every prompt braid receives, so they name the
 * furniture of a brief (its gates, its paths, its own headings) rather than the
 * subject the turn is about. A subject term drawn from this list matches every
 * episode and decides nothing.
 *
 * Vocabularies owned by another domain are not repeated here: an owner
 * contributes its words to the shared registry
 * (`lib/memory/subject-word-sets.ts`) when it starts, and this module asks the
 * registry for the union at the point of use. One list, no copy to drift from
 * it, and no import of the owning extension. Registration is optional, so a
 * process whose contributors never started has none of their words and treats
 * them as eligible terms.
 */
export const SUBJECT_TERM_FILLER: ReadonlySet<string> = new Set([
  "brief",
  "briefs",
  "report",
  "reports",
  "read",
  "write",
  "writes",
  "only",
  "readonly",
  "file",
  "files",
  "test",
  "tests",
  "run",
  "runs",
  "node",
  "npm",
  "main",
  "repo",
  "repository",
  "branch",
  "worktree",
  "commit",
  "push",
  "path",
  "paths",
  "task",
  "tasks",
  "session",
  "sessions",
  "spec",
  "impl",
  "verify",
  "audit",
  "gate",
  "gates",
  "package",
  "packages",
  "core",
  "src",
  "lib",
  "docs",
  "scripts",
  "index",
  "type",
  "types",
  "version",
  "final",
  "message",
  "result",
  "block",
  "json",
  "list",
  "call",
  "before",
  "after",
  "first",
  "must",
  "never",
  "then",
  "with",
  "that",
  "this",
  "from",
  "your",
  "you",
  "into",
  "when",
  "what",
  "which",
]);

/**
 * The prompt with every path reduced to its last segment.
 *
 * A directory name is the filesystem's word, and every prompt carries the same
 * ones; the basename often is the subject (a brief's name, a module, a
 * fixture). Keeping the basename and dropping the directory keeps the subject
 * and loses the furniture.
 */
function withoutPathDirectoryNames(prompt: string): string {
  return String(prompt ?? "")
    .split(/\s+/)
    .map((word) => {
      const cleaned = word.replace(/[),.;:'"`\]]+$/g, "");
      if (!cleaned.includes("/")) return word;
      const base = cleaned.split("/").filter(Boolean).pop() ?? "";
      return base ? word.replace(cleaned, base) : word;
    })
    .join(" ");
}

/**
 * The subject of a turn, as query terms.
 *
 * A recall answers a turn, so the terms it may be justified by are the ones
 * the turn names: hyphenated names (a subsystem, a document, a defect with a
 * compound name) and long words first, since those are the tokens a past
 * session's episode is likely to have written down as well. Filler (see
 * SUBJECT_TERM_FILLER) is dropped because it matches everything.
 *
 * Returned in prompt order so the query reads as the turn does; the caller
 * only ever concatenates it.
 */
export function subjectTermsFromPrompt(
  prompt: string,
  limit: number = RECALL_SUBJECT_TERM_LIMIT,
): string[] {
  const seen = new Set<string>();
  const excluded = subjectWordExclusions();
  const candidates: Array<{ term: string; order: number }> = [];
  const words = withoutPathDirectoryNames(prompt)
    .toLowerCase()
    .split(/[^\p{L}\p{N}-]+/u)
    .filter(Boolean);
  for (let i = 0; i < words.length; i++) {
    const word = words[i].replace(/^-+|-+$/g, "");
    if (word.length < 4) continue;
    if (SUBJECT_TERM_FILLER.has(word) || excluded.has(word)) continue;
    if (word.includes("-") && word.length < 5) continue;
    if (seen.has(word)) continue;
    seen.add(word);
    candidates.push({ term: word, order: i });
  }
  const ranked = [...candidates]
    .sort((a, b) => {
      const score = (c: { term: string }) => c.term.length + (c.term.includes("-") ? 8 : 0);
      const diff = score(b) - score(a);
      return diff !== 0 ? diff : a.order - b.order;
    })
    .slice(0, limit);
  const terms: string[] = [];
  for (const candidate of ranked.sort((a, b) => a.order - b.order)) {
    terms.push(candidate.term);
    // A long compound names both the subject and when it was filed (a brief's
    // file name): its head is what a past session wrote down, its tail dates
    // the filing. The head goes in as a term of its own so the recall can match
    // the thing rather than only the filing.
    const parts = candidate.term.split("-").filter(Boolean);
    if (parts.length >= 3) {
      const head = `${parts[0]}-${parts[1]}`;
      if (head.length >= 5 && !terms.includes(head)) terms.push(head);
    }
  }
  return terms.slice(0, limit + 2);
}

/**
 * The query one recall runs: the turn's subject, then the task class the tool
 * history grouped the work into.
 *
 * One home for the shape, because both episodic and semantic recall are asked
 * the same question - "what do we know about what this turn is doing" - and two
 * formatters produced two different questions for the same turn: a string of
 * tool-class words ("command_execution task pattern") that names no subject at
 * all. The class stays in the query because a turn's tools do date the work it
 * belongs to; it is just no longer the whole question.
 */
export function buildRecallQuery(taskClass: string, subjectTerms: readonly string[] = []): string {
  const subject = subjectTerms.slice(0, RECALL_SUBJECT_TERM_LIMIT).join(" ");
  return `${subject} ${taskClass}`.trim().replace(/\s+/g, " ");
}

export function computeRUMS(
  query: string,
  episode: Episode,
  backgroundFreq: Map<string, number>,
  totalDocs: number,
): number {
  const queryWords = query
    .toLowerCase()
    .split(/\W+/)
    .filter((w) => w.length > 2);
  if (queryWords.length === 0) return 0;

  let pmiSum = 0;
  let validWords = 0;
  for (const word of queryWords) {
    const pmi = estimatePMI(word, episode, backgroundFreq, totalDocs);
    if (pmi > 0) {
      pmiSum += pmi;
      validWords++;
    }
  }
  const avgPMI = validWords > 0 ? pmiSum / validWords : 0;
  const pmiScore = Math.min(avgPMI / 5, 1) * 0.6;
  const outcomeScore =
    episode.outcome === "success" ? 0.2 : episode.outcome === "partial" ? 0.1 : 0.0;
  const ageDays = (Date.now() - episode.timestamp) / (24 * 60 * 60 * 1000);
  const recencyScore = Math.max(0, 1 - ageDays / 30) * 0.2;
  const solutionTokens = episode.solution.split(/\W+/).filter((w) => w.length > 3).length;
  const specificityScore = Math.min(solutionTokens / 20, 1) * 0.1;

  // A recall is justified by the query or it is not a recall. Outcome, recency
  // and solution length describe the episode, not its relation to the question,
  // and they total 0.5 - more than the 0.4 admission floor both call sites use -
  // so as additive terms they admitted an episode that shared no word with the
  // query. Multiplied, they can only order episodes the query already matched,
  // and an episode matching nothing scores nothing.
  //
  // The lexical half is two measurements, because neither alone holds: how deep
  // the rarest shared word goes (the PMI, which is what ranks) and how much of
  // the question the episode contains (the share of query words present, which
  // keeps a query whose words are all ubiquitous from scoring 0 - a store where
  // every document carries every word has no rarity to reward, and the recall
  // still has to answer it).
  if (validWords === 0) return 0;
  const presence = validWords / queryWords.length;
  const lexical = pmiScore + 0.2 * presence;
  const priors = outcomeScore + recencyScore + specificityScore;
  return lexical * (1 + priors);
}

export function retrieveByRUMS(
  state: MemoryStoresState,
  query: string,
  limit: number = 3,
  currentSessionId: string,
  currentProject?: string,
  projectScope?: "current" | "all",
): Episode[] {
  if (state.episodes.length === 0) return [];

  const backgroundFreq = new Map<string, number>();
  const totalDocs = state.episodes.length;
  for (const ep of state.episodes) {
    const words = new Set(
      (ep.task + " " + ep.solution + " " + ep.tags.join(" "))
        .toLowerCase()
        .split(/\W+/)
        .filter((w) => w.length > 2),
    );
    for (const word of words) {
      backgroundFreq.set(word, (backgroundFreq.get(word) ?? 0) + 1);
    }
  }

  let candidates = state.episodes.map((ep) => ({
    ep,
    score: computeRUMS(query, ep, backgroundFreq, totalDocs),
    crossProject: false,
  }));

  // Cross-project handling when a current project is known: the tool contract
  // says projectScope "current" is the default,
  // so projectScope is treated as "current" unless explicitly "all".
  //
  // Policy ("current project wins"):
  //   - Same-project / unverifiable-project episodes keep their face score.
  //   - Cross-project episodes (project set AND != currentProject, including
  //     legacy "unknown" writes that can no longer be attributed) are PENALIZED
  //     so same-project content ranks above them, and are only RETAINED when
  //     clearly valuable (penalized score > CROSS_PROJECT_KEEP_THRESHOLD).
  //   - Any cross-project episode that survives is labeled `_crossProject: true`
  //     so callers/whisper can surface it honestly instead of as current-project.
  if (currentProject) {
    const CROSS_PROJECT_PENALTY = 0.35;
    const CROSS_PROJECT_KEEP_THRESHOLD = 0.6;
    const scoped = projectScope === "all";

    candidates = candidates.map((c) => {
      const crossProject = !c.ep.project || c.ep.project !== currentProject;
      if (scoped) return { ...c, crossProject };
      return {
        ...c,
        crossProject,
        score: crossProject ? c.score - CROSS_PROJECT_PENALTY : c.score,
      };
    });

    if (!scoped) {
      // Drop cross-project episodes that are not clearly valuable after the
      // penalty. Same-project episodes are never dropped by this filter.
      candidates = candidates.filter((c) => {
        if (!c.crossProject) return true;
        return c.score > CROSS_PROJECT_KEEP_THRESHOLD;
      });
    }
  }

  const results = candidates
    .filter((s) => s.score > 0.05)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((s) => ({ ...s.ep, similarity: s.score }));

  // Mark cross-session episodes (for display/auto-whisper filtering)
  // but do NOT filter them out - user-initiated memory tool needs them.
  // Callers that want filtering (e.g. auto-whisper) should do it at the call site.
  // Label cross-project survivors so they are surfaced as cross-project, not
  // as if they belonged to the current project (THREE-MEMORY-STORE RECALL FIX).
  const crossProjectIds = new Set(candidates.filter((c) => c.crossProject).map((c) => c.ep.id));
  for (const ep of results) {
    (ep as Record<string, unknown>)._crossSession =
      ep.sessionId && ep.sessionId !== currentSessionId;
    (ep as Record<string, unknown>)._crossProject = crossProjectIds.has(ep.id);
  }
  log.debug(`RUMS retrieved ${results.length} episodes for "${query.slice(0, 30)}..."`);
  return results;
}

function pruneEpisodes(state: MemoryStoresState): void {
  const before = state.episodes.length;
  const removed = before - Math.min(before, 500);

  if (removed > 0) {
    // Emit memory_evict event so context-lifecycle can adjust proposal thresholds
    eventBus.emit({
      type: "memory_evict",
      reason: "episode_prune",
      count: removed,
    });
  }

  state.episodes = state.episodes.slice(-500);
}
