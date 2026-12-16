/**
 * Rendering of the session corpus ask: cited passages, the population header
 * and the stale-index refusal.
 */

import type { CorpusFreshness } from "./corpus-index.js";
import type { AskResult } from "./ask-types.js";

/** Characters of a turn the answer prints before it trims. */
const PASSAGE_CHARS = 360;

/** One passage, trimmed around the best-matching term. */
function passage(text: string, matched: string[]): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (flat.length <= PASSAGE_CHARS) return flat;
  const anchor = matched.find((term) => flat.toLowerCase().includes(term)) ?? "";
  const at = anchor ? flat.toLowerCase().indexOf(anchor) : -1;
  if (at < 0) return `${flat.slice(0, PASSAGE_CHARS)}...`;
  const start = Math.max(0, at - Math.floor(PASSAGE_CHARS / 3));
  const end = Math.min(flat.length, start + PASSAGE_CHARS);
  return `${start > 0 ? "..." : ""}${flat.slice(start, end)}${end < flat.length ? "..." : ""}`;
}

/** How an answer names that build time. */
export function builtPhrase(built: { oldest: string; newest: string }): string {
  return built.oldest === built.newest
    ? `built ${built.newest}`
    : `shards built ${built.oldest} to ${built.newest}`;
}

function number(value: number): string {
  return value.toLocaleString("en-US");
}

/** `1 session file` / `2 session files`, with the count formatted. */
function plural(count: number, unit: string): string {
  return `${number(count)} ${unit}${count === 1 ? "" : "s"}`;
}

/**
 * The first line of an answer whose index is behind: the build time, how many
 * session files are newer than it, and the newest of them. The drift arrives
 * above the hits because a reader who has seen rows has already read them as a
 * reading of the current corpus.
 */
function driftLine(freshness: CorpusFreshness, built: string): string {
  const newest = freshness.newest_change ? `, newest ${freshness.newest_change}` : "";
  return (
    `**Index drift:** ${built}; ${plural(freshness.drift, "session file")} newer than it ` +
    `(${freshness.added} new, ${freshness.changed} changed${newest}). ` +
    `The hits below rank the indexed population only.`
  );
}

/**
 * The refusal: what the index is, how far behind it is, and the one command
 * that fixes it.
 *
 * No hits are shaped here. A ranking over a different corpus is not a slightly
 * old ranking - the term frequencies and the population being ranked are both
 * wrong - so the refusal is the result, and the row a reader would have skimmed
 * as an answer is never printed.
 */
export interface StaleRefusalInput {
  query: string;
  freshness: CorpusFreshness;
  /** Build time of the shards that would have answered. */
  built: { oldest: string; newest: string };
  /** Drift, in session files, at which the index stops answering. */
  staleRefusalFiles: number;
  /** The command that rebuilds this store, paths included. */
  rebuildCommand: string;
}

export function formatStaleRefusal(input: StaleRefusalInput): string {
  const f = input.freshness;
  const newest = f.newest_change ? `, newest ${f.newest_change}` : "";
  return [
    `**Ask refused: the corpus index is stale.**`,
    "",
    `"${input.query}" would be ranked against the shards ${builtPhrase(input.built)}, and ` +
      `${plural(f.drift, "session file")} on disk are newer than them ` +
      `(${f.added} new, ${f.changed} changed, ${f.removed} gone${newest}). ` +
      `Above ${number(input.staleRefusalFiles)} such files the term frequencies and the ` +
      `population being ranked are both wrong, so no hits are returned.`,
    "",
    `Rebuild the index, then ask again:`,
    "",
    "```",
    input.rebuildCommand,
    "```",
  ].join("\n");
}

/**
 * Render the answer: cited passages, or a refusal that names the population it
 * searched and the terms it found.
 */
export function formatAskResult(result: AskResult): string {
  const population =
    `${number(result.population.turns)} user turns from ` +
    `${number(result.population.sessions)} sessions across ` +
    `${result.population.projects.length} project(s)`;
  const built = builtPhrase({
    oldest: result.population.built_oldest,
    newest: result.population.built_newest,
  });
  // A fresh index says so in one clause on its own line; a stale one leads with
  // the drift, so the reader cannot reach the hits first.
  const current =
    result.freshness.drift > 0
      ? ""
      : result.freshness.removed > 0
        ? `; current, but ${plural(result.freshness.removed, "indexed session file")} gone from disk`
        : "; current (0 session files newer than the build)";
  const header = [
    ...(result.freshness.drift > 0 ? [driftLine(result.freshness, built)] : []),
    `**Ask:** ${result.query}`,
    `Index: ${population}; ${built}${current}.`,
    result.filters.project || result.filters.since
      ? `Filters: project=${result.filters.project ?? "all"}, since=${result.filters.since ?? "none"}`
      : "",
    result.self_excluded ? "Withheld: this session's own turns." : "",
  ].filter(Boolean);

  if (!result.answered) {
    const found =
      result.matched_terms.length > 0
        ? `terms found elsewhere in the population: ${result.matched_terms.join(", ")}`
        : "none of the query terms appear in the population";
    const missing =
      result.unmatched_terms.length > 0
        ? `terms not found: ${result.unmatched_terms.join(", ")}`
        : "every term was found, but no turn carries them together";
    return [
      ...header,
      "",
      "**The index cannot answer this.**",
      `Searched ${population}.`,
      `Result: ${found}; ${missing}.`,
      "Widen the words used, drop the project filter, or rebuild the index if the sessions are newer than the build.",
    ].join("\n");
  }

  const blocks = result.hits.map((hit, index) => {
    const where =
      `**${index + 1}.** ${hit.turn.project} - ${hit.turn.ts} - line ${hit.turn.line}\n` +
      `Session: \`${hit.turn.session}\``;
    return `${where}\n> ${passage(hit.turn.text, hit.matched)}`;
  });
  const lines = [
    ...header,
    "",
    `${result.hits.length} turn(s) carry the query, ranked by BM25:`,
    "",
    blocks.join("\n\n"),
  ];
  if (result.unmatched_terms.length > 0) {
    lines.push(
      "",
      `Terms found in no turn (the lexical index cannot see them): ${result.unmatched_terms.join(", ")}.`,
    );
  }
  return lines.join("\n");
}
