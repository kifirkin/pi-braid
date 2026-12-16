/**
 * maintenance-census report: format the joined rows, quadrant buckets,
 * package totals, scripts, skills, settings, and symbols as the printed
 * text report. Pure formatting over already-read inputs.
 */
import { pct, table } from "./shared.mjs";
import { quadrantOf } from "./join.mjs";
// ─── output ─────────────────────────────────────────────────────────────────

function windowLine(use) {
  if (!use) return "no use input";
  const corpus = use.corpus ?? {};
  const span =
    corpus.firstTimestamp && corpus.lastTimestamp
      ? `${corpus.firstTimestamp.slice(0, 10)} to ${corpus.lastTimestamp.slice(0, 10)}`
      : "unknown span";
  return [
    `${corpus.files ?? 0} session files, ${corpus.sessionsWithCalls ?? 0} with a call, ${corpus.projectDirs ?? 0} project dirs`,
    `corpus span ${span}`,
    `window ${corpus.since ? corpus.since.slice(0, 10) : "open"} to ${corpus.until ? corpus.until.slice(0, 10) : "now"}`,
    `${use.join?.uniqueCalls ?? 0} unique calls`,
  ].join(" | ");
}

export function report({
  options,
  tree,
  joined,
  churnCount,
  use,
  useWide,
  scripts,
  invocations,
  skills,
  settings,
  symbols,
  boxes,
}) {
  const out = [];
  const rows = joined.rows;
  const over = rows
    .filter((row) => row.loc >= options.threshold)
    .sort((a, b) => b.loc - a.loc);
  const allLoc = rows.reduce((sum, row) => sum + row.loc, 0);
  const overLoc = over.reduce((sum, row) => sum + row.loc, 0);

  out.push("maintenance census: what each module costs, against what it does");
  out.push(
    options.noChurn
      ? "churn window: not read (--no-churn)"
      : `churn window: since ${options.churnSince}, ${churnCount} commits`,
  );
  out.push(`use window: ${windowLine(use)}`);
  if (useWide) out.push(`wide window: ${windowLine(useWide)}`);
  out.push(
    `modules: ${rows.length} production modules, ${over.length} at or above ${options.threshold} LOC (${pct(overLoc, allLoc, 1)} of ${allLoc} LOC)`,
  );
  out.push(
    `cuts: near-zero use = under ${(options.nearZeroShare * 100).toFixed(1)}% of the window's calls; hot = at least ${options.hotCommits} commits in the churn window`,
  );
  out.push("");

  out.push(`MODULES at or above ${options.threshold} production LOC, by LOC`);
  out.push(
    ...table(
      [
        "package",
        "module",
        "files",
        "loc",
        "commits",
        "tools",
        "calls",
        "reach",
        "use%",
        "guards",
        "named",
        "importers",
        "avail",
        "quadrant",
      ],
      over.map((row) => [
        row.package,
        row.name,
        row.files.length,
        row.loc,
        row.commits,
        row.tools.map((tool) => tool.name).join(",") || "-",
        row.directCalls,
        row.reach,
        (row.useShare * 100).toFixed(3),
        row.guards.length,
        row.docs.length + row.scripts.length,
        row.importers,
        row.availability,
        quadrantOf(row, options),
      ]),
      [
        "left",
        "left",
        "right",
        "right",
        "right",
        "left",
        "right",
        "right",
        "right",
        "right",
        "right",
        "right",
        "left",
        "left",
      ],
    ),
  );
  const tail = rows.filter((row) => row.loc < options.threshold);
  out.push(
    `tail: ${tail.length} modules under the threshold, ${tail.reduce((sum, row) => sum + row.loc, 0)} LOC, ${tail.reduce((sum, row) => sum + row.files.length, 0)} files`,
  );
  out.push("");

  out.push(
    "QUADRANTS over every module (LOC, files and churn are summed per bucket)",
  );
  const totalCommits = [...boxes.values()].reduce(
    (sum, bucket) => sum + bucket.commits,
    0,
  );
  out.push(
    ...table(
      [
        "quadrant",
        "modules",
        "loc",
        "loc%",
        "files",
        "file%",
        "commits",
        "churn%",
      ],
      [...boxes.entries()].map(([key, bucket]) => [
        key,
        bucket.modules,
        bucket.loc,
        pct(bucket.loc, allLoc, 1),
        bucket.files,
        pct(
          bucket.files,
          rows.reduce((sum, row) => sum + row.files.length, 0),
          1,
        ),
        bucket.commits,
        pct(bucket.commits, totalCommits, 1),
      ]),
      ["left", "right", "right", "right", "right", "right", "right", "right"],
    ),
  );
  out.push("");

  out.push("PACKAGES: harness LOC against production LOC");
  out.push(
    ...table(
      [
        "package",
        "prod files",
        "prod loc",
        "harness files",
        "harness loc",
        "harness/prod",
      ],
      [...tree.packages.entries()]
        .sort((a, b) => b[1].prodLoc - a[1].prodLoc)
        .map(([pkg, row]) => [
          pkg,
          row.prodFiles,
          row.prodLoc,
          row.harnessFiles,
          row.harnessLoc,
          row.prodLoc ? (row.harnessLoc / row.prodLoc).toFixed(2) : "n/a",
        ]),
      ["left", "right", "right", "right", "right", "right"],
    ),
  );
  out.push("");

  const toolToModule = new Map();
  for (const row of rows)
    for (const tool of row.tools)
      toolToModule.set(tool.name, `${row.package}:${row.name}`);
  out.push(
    `TOOLS by calls in the use window, top ${options.top}, with the module that registers them`,
  );
  out.push(
    ...table(
      ["tool", "calls", "share", "sessions", "error", "median chars", "module"],
      (use?.tools ?? [])
        .filter((tool) => /^[a-z][a-z0-9_]*$/.test(tool.name))
        .slice(0, options.top)
        .map((tool) => [
          tool.name,
          tool.calls,
          pct(tool.calls, joined.totalCalls, 2),
          tool.sessions,
          tool.errorRate === null || tool.errorRate === undefined
            ? "n/a"
            : pct(tool.errorRate, 1, 1),
          tool.medianChars ?? "n/a",
          toolToModule.get(tool.name) ?? "pi builtin or third party",
        ]),
      ["left", "right", "right", "right", "right", "right", "left"],
    ),
  );
  out.push("");

  out.push(
    "SCRIPTS: wired where, and how often the path appears in a command that ran",
  );
  out.push(
    ...table(
      ["script", "wired by", "ran"],
      scripts
        .map((script) => [
          script.path,
          script.wiredBy.length
            ? script.wiredBy.slice(0, 2).join(",")
            : "nothing",
          invocations ? (invocations.counts.get(script.path) ?? 0) : "not read",
        ])
        .sort(
          (a, b) =>
            (typeof b[2] === "number" ? b[2] : -1) -
            (typeof a[2] === "number" ? a[2] : -1),
        ),
      ["left", "left", "right"],
    ),
  );
  out.push(
    `scripts: ${scripts.length} files, ${scripts.filter((script) => script.wiredBy.length).length} wired, ${scripts.filter((script) => !script.wiredBy.length).length} wired nowhere`,
  );
  if (invocations)
    out.push(
      `corpus read for invocations: ${invocations.files} session files, ${invocations.calls} tool calls`,
    );
  out.push("");

  out.push(
    "SKILLS: durable counters against the catalog bytes each one injects per turn",
  );
  out.push(
    ...table(
      [
        "pack",
        "skill",
        "catalog chars",
        "suggested",
        "loaded",
        "claimed",
        "actual",
        "verdict",
      ],
      skills.map((skill) => [
        skill.pack,
        skill.name,
        skill.catalogChars,
        skill.counters ? skill.counters.suggested : "-",
        skill.counters ? skill.counters.loaded : "-",
        skill.counters ? skill.counters.claimed : "-",
        skill.counters ? skill.counters.actual : "-",
        skill.verdict ?? "-",
      ]),
      ["left", "left", "right", "right", "right", "right", "right", "left"],
    ),
  );
  out.push(
    `catalog cost per turn: ${skills.reduce((sum, skill) => sum + skill.catalogChars, 0)} chars over ${skills.length} skills (name plus description, the part the catalog injects)`,
  );
  out.push("");

  out.push(
    "SETTINGS: braid.* keys the operator sets, against the schema's declared key paths",
  );
  const covered = [...settings.setKeys.keys()].filter((key) =>
    settings.covers(key),
  );
  out.push(
    `declared key paths in the schema: ${settings.declared.size} (${settings.leaves} leaves); set by the operator: ${settings.setKeys.size}; of those, covered: ${covered.length}`,
  );
  out.push(
    `set but not covered by the schema: ${[...settings.setKeys.keys()].filter((key) => !settings.covers(key)).join(", ") || "none"}`,
  );
  out.push(
    `from braid/config.json rather than pi's settings.json: ${settings.fromConfig.size}`,
  );
  out.push("");

  out.push(
    `SYMBOLS: the ${symbols.length} largest dead-export candidates, with a same-name export elsewhere as a duplicate hint`,
  );
  out.push(
    ...table(
      ["symbol", "loc", "own refs", "file", "same name exported in"],
      symbols.map((symbol) => [
        symbol.name,
        symbol.loc,
        symbol.ownRefs,
        symbol.file,
        symbol.duplicateOf.join(",") || "-",
      ]),
      ["left", "right", "right", "left", "left"],
    ),
  );
  out.push("");

  if (joined.unresolved.length) {
    out.push(
      `UNRESOLVED registerTool sites (${joined.unresolved.length}): no tool name could be read from the expression`,
    );
    for (const site of joined.unresolved)
      out.push(`  ${site.site}  ${site.argument}`);
    out.push("");
  }
  return out.join("\n").replace(/\n+$/, "");
}
