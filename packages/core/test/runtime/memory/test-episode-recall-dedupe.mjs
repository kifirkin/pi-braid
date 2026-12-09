/**
 * The recall keeps one entry per content.
 *
 * The episode store has carried exact copies of one entry (the stock held a
 * group of 39 on 2026-12-09, and 9.9% of usable entries sat in duplicate groups).
 * The recall scored every copy, sorted, and sliced to the limit, so a top-3 could
 * be three copies of one episode and hide the three that differed. The fix is a
 * read: the first copy of a group keeps its slot, later ones are skipped, and the
 * limit is filled with the next distinct entry.
 *
 * Hermetic: the function is pure over the state it is given; no store is read.
 */

import { strict as assert } from "node:assert";

const { retrieveEpisodes } = await import(
  "../../../dist/extensions/memory/three-memory-stores/index.js"
);

const at = Date.parse("2026-12-08T00:00:00Z");
const episode = (id, task, solution) => ({
  id,
  task,
  solution,
  outcome: "success",
  similarity: 0,
  timestamp: at,
  toolSequence: [],
  tags: [],
  project: "/p",
  sessionId: "s",
});

const copies = Array.from({ length: 6 }, (_, index) =>
  episode(`copy-${index}`, "fix the worker registry key", "Ran: bash -> read -> edit"),
);
const others = [
  episode("a", "fix the worker registry key spelling", "Ran: bash -> edit"),
  episode("b", "fix the worker registry realpath", "Ran: read -> edit"),
];
const state = { episodes: [...copies, ...others] };

const got = retrieveEpisodes(state, "fix the worker registry key", 3, "/p");
assert.equal(got.length, 3, "the limit is still filled");
assert.equal(
  new Set(got.map((entry) => `${entry.task}\u0000${entry.solution}`)).size,
  3,
  "no two slots carry the same content",
);
assert.equal(
  got.filter((entry) => entry.solution === "Ran: bash -> read -> edit").length,
  1,
  "six copies of one entry take one slot, not three",
);
assert.equal(got[0].solution, "Ran: bash -> read -> edit", "the first copy keeps the group's slot");

// A smaller limit is respected, and a store of distinct entries is untouched.
assert.equal(retrieveEpisodes(state, "fix the worker registry key", 2, "/p").length, 2);
const distinct = retrieveEpisodes({ episodes: others }, "fix the worker registry", 3, "/p");
assert.equal(distinct.length, 2, "two distinct entries both survive");

console.log("episode recall dedupe: every case held");
