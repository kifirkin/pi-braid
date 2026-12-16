/**
 * dead-code-census reachability: breadth-first reachability from the
 * production roots and from the test/script/command roots, plus the
 * reverse importer index over the shared edge graph.
 */
import { sep } from "node:path";
import { unique } from "./shared.mjs";

// ─── reachability ───────────────────────────────────────────────────────────

function bfs(edges, roots) {
  const seen = new Set();
  const queue = [...roots];
  const parent = new Map();
  while (queue.length) {
    const cur = queue.pop();
    if (seen.has(cur)) continue;
    seen.add(cur);
    for (const next of edges.get(cur) ?? []) {
      if (seen.has(next)) continue;
      if (!parent.has(next)) parent.set(next, cur);
      queue.push(next);
    }
  }
  return { seen, parent };
}

export function analyzeReachability({
  root,
  PROD_ENTRIES,
  TESTS,
  SCRIPTS,
  allCommandRoots,
  state,
}) {
  const { edges } = state;
  const inRepo = (p) =>
    p && p.startsWith(root + sep) && !p.includes("/node_modules/");
  const prodRoots = PROD_ENTRIES.filter(inRepo);
  // A file named in a package.json script is a declared entry too, but it is a
  // developer command, so it and everything it reaches belong to the harness side.
  const commandRoots = allCommandRoots.filter(inRepo);
  const testRoots = unique([...TESTS, ...SCRIPTS, ...commandRoots]).filter(
    inRepo,
  );

  const prod = bfs(edges, prodRoots);
  const all = bfs(edges, [...prodRoots, ...testRoots]);
  const reachableProd = new Set([...prod.seen].filter(inRepo));
  const reachableAll = new Set([...all.seen].filter(inRepo));

  // importers index
  const importers = new Map();
  for (const [from, tos] of edges)
    for (const to of tos) {
      if (!importers.has(to)) importers.set(to, new Set());
      importers.get(to).add(from);
    }

  return {
    prodRoots,
    commandRoots,
    testRoots,
    prod,
    all,
    reachableProd,
    reachableAll,
    importers,
  };
}
