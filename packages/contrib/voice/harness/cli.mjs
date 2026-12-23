#!/usr/bin/env node
// Terminal entry point for the voice harness: run a scenario, compare two run
// files, or list the built-in scenarios. Exit 0 on success, 2 on a usage or
// scenario error with one line naming the offending path.
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { compareRuns } from "./metrics.mjs";
import { runScenario } from "./run.mjs";
import { validateScenario } from "./scenario.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const BUILTIN_NAMES = ["office", "owner-only"];
const USAGE =
  "usage: cli.mjs run <scenario.json | builtin:office | builtin:owner-only> [--json] [--out <file>] | compare <a.json> <b.json> [--json] | list [--json]";

class CliError extends Error {}

function readJsonFile(path, { scenario = false } = {}) {
  let text;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    throw new CliError(`${path}: ${err?.code ?? "unreadable"}`);
  }
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new CliError(
      `${path}: ${scenario ? "scenario " : ""}JSON invalid: ${err.message}`,
    );
  }
}

function loadScenario(spec) {
  if (spec.startsWith("builtin:")) {
    const name = spec.slice("builtin:".length);
    if (!BUILTIN_NAMES.includes(name)) {
      throw new CliError(`${spec}: unknown built-in scenario`);
    }
    const path = join(HERE, "scenarios", `${name}.json`);
    return { label: spec, scenario: readJsonFile(path, { scenario: true }) };
  }
  return { label: spec, scenario: readJsonFile(spec, { scenario: true }) };
}

function formatRun(run) {
  const lines = [];
  lines.push(`scenario: ${run.scenario?.name ?? "unknown"}`);
  lines.push(
    `turns: ${run.turns.length}  wallMsPerTurn: ${run.metrics.wallMsPerTurn}`,
  );
  for (const turn of run.turns) {
    const parts = [
      `#${turn.index}`,
      turn.speaker,
      turn.decision,
      turn.reason,
      `person=${turn.personId ?? "-"}`,
    ];
    if (typeof turn.bestScore === "number") {
      parts.push(`score=${turn.bestScore}`);
    }
    if (typeof turn.margin === "number") {
      parts.push(`margin=${turn.margin}`);
    }
    if (turn.addressee) {
      parts.push(
        `addressee=${turn.addressee.mode}/${turn.addressee.arm}:${turn.addressee.decision}`,
      );
    }
    parts.push(`ask=${turn.ask ? turn.ask.path : "none"}`);
    lines.push(parts.join(" "));
  }
  lines.push("metrics:");
  for (const [name, value] of Object.entries(run.metrics)) {
    lines.push(`  ${name}: ${JSON.stringify(value)}`);
  }
  return lines.join("\n");
}

function flattenDeltas(deltas) {
  const lines = [];
  for (const [name, value] of Object.entries(deltas)) {
    if (
      value &&
      typeof value === "object" &&
      !("delta" in value) &&
      !Array.isArray(value)
    ) {
      for (const [key, inner] of Object.entries(value)) {
        lines.push(
          `  ${name}.${key}: ${inner.a} -> ${inner.b} (delta ${inner.delta})`,
        );
      }
      continue;
    }
    lines.push(`  ${name}: ${value.a} -> ${value.b} (delta ${value.delta})`);
  }
  return lines;
}

function formatComparison(comparison) {
  const lines = [];
  lines.push(`changed turns: ${comparison.changedTurns.length}`);
  for (const change of comparison.changedTurns) {
    const from = change.from
      ? `${change.from.decision}/${change.from.reason}/${change.from.personId ?? "-"}`
      : "-";
    const to = change.to
      ? `${change.to.decision}/${change.to.reason}/${change.to.personId ?? "-"}`
      : "-";
    lines.push(
      `  #${change.index} ${change.speaker}: ${from} -> ${to} (${JSON.stringify(
        change.text,
      )})`,
    );
    if (
      JSON.stringify(change.from?.addressee) !==
        JSON.stringify(change.to?.addressee) ||
      JSON.stringify(change.from?.ask) !== JSON.stringify(change.to?.ask)
    ) {
      lines.push(
        `    addressee=${change.from?.addressee?.decision ?? "-"} -> ${
          change.to?.addressee?.decision ?? "-"
        }; ask=${change.from?.ask?.path ?? "none"} -> ${
          change.to?.ask?.path ?? "none"
        }`,
      );
    }
  }
  lines.push("metric deltas:");
  lines.push(...flattenDeltas(comparison.deltas));
  return lines.join("\n");
}

function parseRunArgs(args) {
  const rest = [];
  let json = false;
  let out = null;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--json") {
      json = true;
    } else if (arg === "--out") {
      const value = args[i + 1];
      if (!value || value.startsWith("--")) {
        throw new CliError("--out: missing file path");
      }
      out = value;
      i += 1;
    } else if (arg.startsWith("--")) {
      throw new CliError(`${arg}: unknown option`);
    } else {
      rest.push(arg);
    }
  }
  if (rest.length !== 1) {
    throw new CliError(`run: expected one scenario, got ${rest.length}`);
  }
  return { spec: rest[0], json, out };
}

async function runCommand(args) {
  const { spec, json, out } = parseRunArgs(args);
  const { label, scenario } = loadScenario(spec);
  try {
    validateScenario(scenario);
  } catch (err) {
    throw new CliError(`${label}: ${err.message}`);
  }
  const result = await runScenario(scenario);
  const serialized = JSON.stringify(result, null, 2) + "\n";
  if (out) {
    try {
      writeFileSync(out, serialized);
    } catch (err) {
      throw new CliError(`${out}: ${err?.code ?? "write failed"}`);
    }
  }
  if (json) {
    process.stdout.write(serialized);
  } else if (!out) {
    console.log(formatRun(result));
  } else {
    console.log(`wrote ${out}`);
  }
  return 0;
}

function compareCommand(args) {
  let json = false;
  const paths = [];
  for (const arg of args) {
    if (arg === "--json") json = true;
    else if (arg.startsWith("--")) throw new CliError(`${arg}: unknown option`);
    else paths.push(arg);
  }
  if (paths.length !== 2) {
    throw new CliError(`compare: expected two run files, got ${paths.length}`);
  }
  const a = readJsonFile(paths[0]);
  const b = readJsonFile(paths[1]);
  for (const [path, run] of [
    [paths[0], a],
    [paths[1], b],
  ]) {
    if (!run || !Array.isArray(run.turns)) {
      throw new CliError(`${path}: not a harness run (turns missing)`);
    }
  }
  const comparison = compareRuns(a, b);
  if (json) console.log(JSON.stringify(comparison, null, 2));
  else console.log(formatComparison(comparison));
  return 0;
}

function listCommand(args) {
  let json = false;
  for (const arg of args) {
    if (arg === "--json") json = true;
    else throw new CliError(`${arg}: unknown option`);
  }
  const entries = BUILTIN_NAMES.map((name) => ({
    spec: `builtin:${name}`,
    name,
  }));
  if (json) console.log(JSON.stringify(entries, null, 2));
  else for (const entry of entries) console.log(entry.spec);
  return 0;
}

export async function main(argv) {
  try {
    const [command, ...rest] = argv;
    if (!command) throw new CliError(USAGE);
    if (command === "run") return await runCommand(rest);
    if (command === "compare") return compareCommand(rest);
    if (command === "list") return listCommand(rest);
    throw new CliError(`${command}: unknown command; ${USAGE}`);
  } catch (err) {
    if (err instanceof CliError) {
      console.error(`voice-harness: ${err.message}`);
      return 2;
    }
    console.error(
      `voice-harness: ${String(err?.message ?? err).split("\n")[0]}`,
    );
    return 2;
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  process.exitCode = await main(process.argv.slice(2));
}
