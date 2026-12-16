#!/usr/bin/env node
/**
 * maintenance-census.mjs - join what a module costs to keep to what it does.
 *
 * Two audits already answer half each. `scripts/dead-code-census.mjs` measures
 * what is unreachable, statically. `packages/core/scripts/tool-usage-census.mjs`
 * measures what was called, from the session corpus. Neither joins them, and
 * neither is about modules: an extension of ten thousand lines and one of two
 * hundred can each own a single tool. This reader prints one row per module,
 * with the cost on one side (production LOC, files, commits in the churn
 * window, harness files that import it) and the evidence of use on the other
 * (calls to the tools that module registers, in a stated window).
 *
 * ## The model, stated so it can be argued with
 *
 * 1. **A module is a directory, and which directories count is fixed here.**
 *    Under `packages/core/src` and `packages/telegram/src` a directory is a
 *    unit when it holds an `index.ts` (the extension entry) or when it is a
 *    direct child of `lib/` (a library unit). Under `packages/contrib` a direct
 *    child of the package root is a unit, because that package has no `src/`.
 *    A unit's subdirectories belong to it: `extensions/enforcement/handlers/*`
 *    is part of `enforcement`, which is what the manifest loads as one
 *    extension. `test/`, `scripts/` and `docs/` are never units. Production
 *    files outside every unit are counted into one `<package> (root)` row.
 *    `packages/providers` has no directory units at all (16 flat files), so it
 *    is measured as one row. A nested unit is not discovered: the deepest
 *    enclosing unit owns the file.
 *
 * 2. **Production is `.ts` minus tests minus declarations.** `.d.ts` is
 *    excluded so the totals match `dead-code-census.mjs`, which is what the
 *    deltas are measured against. Files under `test/`, `*.test.ts`, `dist/`,
 *    `node_modules/` and `fixtures/` are harness, not production. A file named
 *    `test.ts` is production: this tree has one, and the static census counts
 *    it as production reached only by a harness.
 *
 * 3. **A module's use is the calls to the tools it registers.** The mapping is
 *    read from the tree, not from prose: every `pi.registerTool(...)` site is
 *    resolved to a tool name, following a factory call or a local binding for
 *    up to four hops. A site that cannot be resolved is printed, never dropped.
 *    A module that registers no tool is a library; its use is *inferred* from
 *    the modules that import it, and the row says `(i)` so the two kinds of
 *    evidence are never read as one.
 *
 * 4. **Call counts are not counted here.** They are read from
 *    `tool-usage-census.mjs --json`. That reader owns the join between a call
 *    and its result, the deduplication rule and the window; a second counter
 *    would be a second answer. What this reader owns is the module side.
 *
 * 5. **A tool name in message text is not a call, and a path in prose is not an
 *    invocation.** The one corpus read this script does itself (script
 *    invocations, below) looks at `arguments` of `toolCall` parts only, never
 *    at message content, so a session that discusses `scripts/foo.mjs` in
 *    prose contributes nothing.
 *
 * 6. **A harness import is a guard, not a use.** A module imported only by a
 *    test is reported as guarded and its use is still zero. The two columns are
 *    separate on purpose: reading one as the other is the trap this join
 *    exists to avoid.
 *
 * ## Inputs, each named on the command line
 *
 *   --use <file>          tool-usage-census --json, the recent window (required)
 *   --use-wide <file>     the same reader over a wider window (optional)
 *   --dead-code <file>    dead-code-census --json (optional: symbol sections)
 *   --corpus <dir>        session corpus, read directly for script invocations
 *   --skills-usage <file> the durable skill counters (optional)
 *   --settings <file>     pi's settings.json, read for the braid.* keys it sets
 *   --braid-config <file> braid's own config.json, same question
 *   --schema <file>       the generated braid schema, the declared key paths
 *   --churn-since <iso>   start of the churn window (default: 90 days back)
 *   --threshold <n>       production LOC a module needs to reach the table (500)
 *   --near-zero-share <x> use share below which a module is near-zero (0.001)
 *   --hot-commits <n>     commits in the churn window that make a module hot (3)
 *   --top <n>             rows per ranked section (20)
 *   --json <file>         write the joined rows as JSON
 *   --quiet               JSON only
 *
 * The output carries no timestamp and no absolute path: two runs over the same
 * inputs print the same bytes, which is how the determinism claim is checked.
 *
 * Exit codes: 0 report printed, 2 usage error, unreadable input or no git.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  harnessFileList,
  readHarnessImports,
  readInstrumentEvidence,
} from "./maintenance-census/harness.mjs";
import {
  buildModuleRows,
  quadrantOf,
  quadrants,
} from "./maintenance-census/join.mjs";
import { report } from "./maintenance-census/report.mjs";
import {
  readScriptCensus,
  readScriptInvocations,
} from "./maintenance-census/script-census.mjs";
import {
  readSettingsKeys,
  readSkills,
  readSymbols,
} from "./maintenance-census/sections.mjs";
import {
  readChurn,
  readManifest,
  readTree,
} from "./maintenance-census/tree.mjs";
import { readToolOwnership } from "./maintenance-census/tools.mjs";

const REPO_ROOT = resolve(import.meta.dirname, "..");

const USAGE = `usage: maintenance-census.mjs --use <tool-usage.json> [options]

  --use <file>           tool-usage-census --json, recent window (required)
  --use-wide <file>      the same reader over a wider window
  --dead-code <file>     dead-code-census --json
  --corpus <dir>         session corpus, read for script invocations
  --skills-usage <file>  skills-usage.json (durable skill counters)
  --settings <file>      pi settings.json (braid.* keys the operator sets)
  --braid-config <file>  braid config.json (same question)
  --schema <file>        packages/core/schema/braid.schema.json
  --root <dir>           tree to measure (default: this script's repo)
  --no-churn             skip the git read (a fixture tree has no history)
  --corpus-until <iso>   ignore session files modified after this instant
  --churn-since <iso>    churn window start (default: 90 days before now)
  --threshold <n>        production LOC for a module row (default 500)
  --near-zero-share <x>  use share treated as near zero (default 0.001)
  --hot-commits <n>      commits in the window that make a module hot (default 3)
  --top <n>              rows per ranked section (default 20)
  --json <file>          write the joined rows as JSON
  --quiet                JSON only
  -h, --help             print this text`;

// ─── arguments ──────────────────────────────────────────────────────────────

function parseArgs(argv) {
  const options = {
    use: null,
    useWide: null,
    deadCode: null,
    corpus: null,
    skillsUsage: null,
    settings: null,
    braidConfig: null,
    schema: null,
    root: null,
    noChurn: false,
    corpusUntil: null,
    churnSince: new Date(Date.now() - 90 * 86400000).toISOString().slice(0, 10),
    threshold: 500,
    nearZeroShare: 0.001,
    hotCommits: 3,
    top: 20,
    json: null,
    quiet: false,
    help: false,
  };
  const numeric = (flag, value, predicate, expect) => {
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || !predicate(parsed))
      throw new Error(`${flag} expects ${expect}`);
    return parsed;
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      const value = argv[i + 1];
      if (value === undefined) throw new Error(`${arg} needs a value`);
      i += 1;
      return value;
    };
    switch (arg) {
      case "--use":
        options.use = next();
        break;
      case "--use-wide":
        options.useWide = next();
        break;
      case "--dead-code":
        options.deadCode = next();
        break;
      case "--corpus":
        options.corpus = next();
        break;
      case "--skills-usage":
        options.skillsUsage = next();
        break;
      case "--settings":
        options.settings = next();
        break;
      case "--braid-config":
        options.braidConfig = next();
        break;
      case "--schema":
        options.schema = next();
        break;
      case "--root":
        options.root = next();
        break;
      case "--no-churn":
        options.noChurn = true;
        break;
      case "--corpus-until":
        options.corpusUntil = Date.parse(next());
        if (Number.isNaN(options.corpusUntil))
          throw new Error("--corpus-until is not a date");
        break;
      case "--churn-since":
        options.churnSince = next();
        if (Number.isNaN(Date.parse(options.churnSince)))
          throw new Error("--churn-since is not a date");
        break;
      case "--threshold":
        options.threshold = numeric(
          arg,
          next(),
          (n) => n >= 0,
          "a non-negative number",
        );
        break;
      case "--near-zero-share":
        options.nearZeroShare = numeric(
          arg,
          next(),
          (n) => n > 0 && n < 1,
          "a share between 0 and 1",
        );
        break;
      case "--hot-commits":
        options.hotCommits = numeric(
          arg,
          next(),
          (n) => n >= 0,
          "a non-negative number",
        );
        break;
      case "--top":
        options.top = numeric(arg, next(), (n) => n >= 1, "a positive number");
        break;
      case "--json":
        options.json = next();
        break;
      case "--quiet":
        options.quiet = true;
        break;
      case "-h":
      case "--help":
        options.help = true;
        break;
      default:
        throw new Error(`unknown argument: ${arg}`);
    }
  }
  return options;
}

// ─── main ───────────────────────────────────────────────────────────────────

function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error.message}\n\n${USAGE}\n`);
    return 2;
  }
  if (options.help) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  if (!options.use) {
    process.stderr.write(
      `--use <tool-usage-census --json> is required: this reader joins, it does not count calls\n\n${USAGE}\n`,
    );
    return 2;
  }
  const readJson = (path, label) => {
    if (!path) return null;
    const abs = resolve(path);
    if (!existsSync(abs)) {
      process.stderr.write(`${label} not readable: ${abs}\n`);
      return null;
    }
    try {
      return JSON.parse(readFileSync(abs, "utf8"));
    } catch (error) {
      process.stderr.write(`${label} is not JSON: ${error.message}\n`);
      return null;
    }
  };
  const use = readJson(options.use, "--use");
  if (!use) return 2;
  const useWide = readJson(options.useWide, "--use-wide");
  const deadCode = readJson(options.deadCode, "--dead-code");
  if (options.useWide && !useWide) return 2;

  const root = options.root ? resolve(options.root) : REPO_ROOT;
  if (!existsSync(root)) {
    process.stderr.write(`--root not readable: ${root}\n`);
    return 2;
  }
  let churn = [];
  if (!options.noChurn) {
    try {
      churn = readChurn(root, options.churnSince);
    } catch (error) {
      process.stderr.write(`git log failed in ${root}: ${error.message}\n`);
      return 2;
    }
  }
  const tree = readTree(root);
  const { owned, unresolved } = readToolOwnership(tree.modules, root);
  const availability = readManifest(root);
  const guards = readHarnessImports(root, tree.modules, harnessFileList(root));
  const instruments = readInstrumentEvidence(root, tree.modules, owned);
  const joined = buildModuleRows({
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
  });
  const boxes = quadrants(joined.rows, options);
  const scripts = readScriptCensus(root);
  let invocations = null;
  if (options.corpus) {
    if (!existsSync(options.corpus)) {
      process.stderr.write(`corpus not readable: ${options.corpus}\n`);
      return 2;
    }
    invocations = readScriptInvocations(
      resolve(options.corpus),
      scripts.map((script) => script.path),
      options.corpusUntil,
    );
  }
  const usage =
    options.skillsUsage && existsSync(options.skillsUsage)
      ? JSON.parse(readFileSync(options.skillsUsage, "utf8"))
      : {};
  const skills = readSkills(root, usage);
  const settings = readSettingsKeys(
    options.settings,
    options.braidConfig,
    options.schema,
  );
  const symbols = readSymbols(deadCode, options.top, root);

  const payload = {
    churnSince: options.churnSince,
    churnRead: !options.noChurn,
    commitsInWindow: churn.length,
    cuts: {
      threshold: options.threshold,
      nearZeroShare: options.nearZeroShare,
      hotCommits: options.hotCommits,
    },
    window: {
      since: use.corpus?.since ?? null,
      until: use.corpus?.until ?? null,
      uniqueCalls: use.join?.uniqueCalls ?? 0,
      sessions: use.corpus?.files ?? 0,
      sessionsWithCalls: use.corpus?.sessionsWithCalls ?? 0,
      wideSince: useWide?.corpus?.since ?? null,
      wideUntil: useWide?.corpus?.until ?? null,
    },
    modules: joined.rows.map((row) => ({
      package: row.package,
      module: row.name,
      dir: row.dir,
      files: row.files.length,
      loc: row.loc,
      commits: row.commits,
      tools: row.tools.map((tool) => ({
        name: tool.name,
        site: tool.site,
        calls: use.tools?.find((entry) => entry.name === tool.name)?.calls ?? 0,
        wide:
          useWide?.tools?.find((entry) => entry.name === tool.name)?.calls ?? 0,
      })),
      directCalls: row.directCalls,
      reach: row.reach,
      reachingFrom: row.reachingFrom,
      importers: row.importers,
      useShare: Number(row.useShare.toFixed(8)),
      availability: row.availability,
      guards: row.guards,
      docs: row.docs,
      scripts: row.scripts,
      quadrant: quadrantOf(row, options),
    })),
    quadrants: Object.fromEntries(boxes),
    packages: Object.fromEntries(tree.packages),
    scripts: scripts.map((script) => ({
      ...script,
      ran: invocations ? (invocations.counts.get(script.path) ?? 0) : null,
      sessions: invocations
        ? (invocations.sessionsWith.get(script.path)?.size ?? 0)
        : null,
    })),
    invocations: invocations
      ? { files: invocations.files, calls: invocations.calls }
      : null,
    skills: skills.map((skill) => ({
      pack: skill.pack,
      name: skill.name,
      catalogChars: skill.catalogChars,
      counters: skill.counters,
      verdict: skill.verdict,
    })),
    settings: {
      declared: settings.declared.size,
      set: [...settings.setKeys.entries()].map(([key, detail]) => ({
        key,
        file: detail.file,
      })),
      declaredLeaves: settings.leaves,
      undeclared: [...settings.setKeys.keys()].filter(
        (key) => !settings.covers(key),
      ),
    },
    symbols,
    unresolved: joined.unresolved,
  };

  if (options.json)
    writeFileSync(
      resolve(options.json),
      `${JSON.stringify(payload, null, 2)}\n`,
      "utf8",
    );
  if (!options.quiet) {
    process.stdout.write(
      `${report({ options, tree, joined, churnCount: churn.length, use, useWide, scripts, invocations, skills, settings, symbols, boxes })}\n`,
    );
  }
  return 0;
}

process.exitCode = main();
