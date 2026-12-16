/**
 * maintenance-census join: one row per module combining cost (LOC, files,
 * churn, harness guards) with use evidence (registered tools and calls,
 * inherited reach), plus the quadrant bucketing the report prints.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { rel, resolveSpecifier } from "./shared.mjs";
import { availabilityFor } from "./tree.mjs";
// ─── the join ───────────────────────────────────────────────────────────────

export function buildModuleRows({
  root,
  tree,
  churn,
  owned,
  unresolved,
  availability,
  guards,
  instruments,
  use,
  useWide,
}) {
  const callCounts = new Map(
    (use?.tools ?? []).map((tool) => [tool.name, tool.calls]),
  );
  const wideCounts = new Map(
    (useWide?.tools ?? []).map((tool) => [tool.name, tool.calls]),
  );
  const sessionCounts = new Map(
    (use?.tools ?? []).map((tool) => [tool.name, tool.sessions]),
  );
  const totalCalls = (use?.tools ?? []).reduce(
    (sum, tool) => sum + tool.calls,
    0,
  );
  const windowCalls = use?.join?.uniqueCalls ?? 0;

  const filesToModule = new Map();
  for (const module of tree.modules.values())
    for (const file of module.files) filesToModule.set(file.rel, module.key);

  const churnByModule = new Map();
  for (const module of tree.modules.values()) {
    const set = new Set(module.files.map((file) => file.rel));
    let commits = 0;
    for (const commit of churn)
      if (commit.files.some((file) => set.has(file))) commits += 1;
    churnByModule.set(module.key, commits);
  }

  // The import graph, pointing the way the use flows: an edge from a module to
  // the module it imports, then read backwards so a library's use is inherited
  // from whatever reaches it. Reading the edges forwards reports the bootstrap
  // file as the busiest module in the tree, which is how this rule was caught.
  const importedByOf = new Map();
  for (const module of tree.modules.values()) {
    for (const file of module.files) {
      const abs = join(root, file.rel);
      const text = readFileSync(abs, "utf8");
      for (const match of text.matchAll(/from\s+["']([^"']+)["']/g)) {
        const target = resolveSpecifier(abs, match[1]);
        if (!target) continue;
        const key = filesToModule.get(rel(root, target));
        if (!key || key === module.key) continue;
        if (!importedByOf.has(key)) importedByOf.set(key, new Set());
        importedByOf.get(key).add(module.key);
      }
    }
  }

  const rows = [];
  for (const module of tree.modules.values()) {
    const tools = owned.get(module.key) ?? [];
    const direct = tools.reduce(
      (sum, tool) => sum + (callCounts.get(tool.name) ?? 0),
      0,
    );
    const wide = tools.reduce(
      (sum, tool) => sum + (wideCounts.get(tool.name) ?? 0),
      0,
    );
    const sessions = tools.reduce(
      (sum, tool) => sum + (sessionCounts.get(tool.name) ?? 0),
      0,
    );
    const inferredFrom = new Set();
    // A tool-less module has no call of its own. What it does have is a set of
    // tools whose code path runs through it, and that set is the structural
    // fact. Summing the calls of those tools was tried and rejected: almost
    // every library reaches the module that registers `bash`, so sixteen
    // libraries each reported 75% of the corpus. That number cannot be true for
    // all of them at once, so what is printed is the count of tools that reach
    // the module, not a share of calls it cannot earn.
    const reaching = new Set(tools.map((tool) => tool.name));
    {
      const queue = [...(importedByOf.get(module.key) ?? [])];
      const seen = new Set(queue);
      while (queue.length) {
        const key = queue.shift();
        for (const tool of owned.get(key) ?? []) {
          reaching.add(tool.name);
          inferredFrom.add(key);
        }
        for (const next of importedByOf.get(key) ?? []) {
          if (!seen.has(next)) {
            seen.add(next);
            queue.push(next);
          }
        }
      }
    }
    const calls = direct;
    rows.push({
      ...module,
      commits: churnByModule.get(module.key) ?? 0,
      tools,
      calls,
      directCalls: direct,
      reach: reaching.size,
      reachingFrom: [...inferredFrom].sort(),
      importers: importedByOf.get(module.key)?.size ?? 0,
      sessions,
      useShare: totalCalls ? calls / totalCalls : 0,
      wideCalls: wide,
      availability: availabilityFor(root, module, availability),
      guards: [...(guards.get(module.key) ?? [])].sort(),
      docs: [...(instruments.docs.get(module.key) ?? [])].sort(),
      scripts: [...(instruments.scripts.get(module.key) ?? [])].sort(),
    });
  }
  rows.sort((a, b) =>
    a.package === b.package
      ? a.name < b.name
        ? -1
        : 1
      : a.package < b.package
        ? -1
        : 1,
  );
  return { rows, totalCalls, windowCalls, unresolved };
}

export function quadrantOf(row, options) {
  return `${row.commits >= options.hotCommits ? "hot" : "cold"}/${row.useShare >= options.nearZeroShare ? "used" : "near-zero"}`;
}

export function quadrants(rows, options) {
  const keys = ["hot/used", "hot/near-zero", "cold/used", "cold/near-zero"];
  const buckets = new Map(
    keys.map((key) => [key, { modules: 0, loc: 0, files: 0, commits: 0 }]),
  );
  for (const row of rows) {
    const bucket = buckets.get(quadrantOf(row, options));
    bucket.modules += 1;
    bucket.loc += row.loc;
    bucket.files += row.files.length;
    bucket.commits += row.commits;
  }
  return buckets;
}
