/**
 * maintenance-census side sections: the skills catalog against durable
 * counters (`readSkills`), settings keys against the schema's declared
 * paths (`readSettingsKeys`), and the largest dead-export symbols
 * (`readSymbols`).
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { countLines, rel } from "./shared.mjs";
// ─── skills ─────────────────────────────────────────────────────────────────

function parseFrontmatter(text) {
  const match = /^---\n([\s\S]*?)\n---\n/.exec(text);
  if (!match) return {};
  const fields = {};
  let key = null;
  for (const line of match[1].split("\n")) {
    const pair = /^([A-Za-z][\w-]*):\s*(.*)$/.exec(line);
    if (pair) {
      key = pair[1];
      fields[key] = pair[2].trim();
      continue;
    }
    if (key && /^\s+\S/.test(line))
      fields[key] = `${fields[key]} ${line.trim()}`.trim();
  }
  return fields;
}

export function readSkills(root, usage) {
  const rows = [];
  for (const [pack, base] of [
    ["core", "packages/core/skills"],
    ["pack", "packages/skills/skills"],
  ]) {
    const abs = join(root, base);
    if (!existsSync(abs)) continue;
    for (const entry of readdirSync(abs, { withFileTypes: true }).sort(
      (a, b) => (a.name < b.name ? -1 : 1),
    )) {
      if (!entry.isDirectory()) continue;
      const skillPath = join(abs, entry.name, "SKILL.md");
      if (!existsSync(skillPath)) continue;
      const text = readFileSync(skillPath, "utf8");
      const fields = parseFrontmatter(text);
      const name = fields.name || entry.name;
      const description = (fields.description ?? "").replace(
        /^["']|["']$/g,
        "",
      );
      const counters = usage[name] ?? null;
      rows.push({
        pack,
        name,
        path: rel(root, skillPath),
        bodyLines: countLines(text),
        catalogChars: name.length + description.length,
        status: fields.status ?? null,
        verdict: fields.verdict ?? null,
        counters,
      });
    }
  }
  return rows.sort((a, b) =>
    a.pack === b.pack ? (a.name < b.name ? -1 : 1) : a.pack === "core" ? -1 : 1,
  );
}

// ─── settings keys ──────────────────────────────────────────────────────────

function flattenLeaves(value) {
  const leaves = new Map();
  const walk = (node, path) => {
    if (node === null || typeof node !== "object" || Array.isArray(node)) {
      leaves.set(path, node);
      return;
    }
    for (const [key, child] of Object.entries(node))
      walk(child, path ? `${path}.${key}` : key);
  };
  walk(value, "");
  return leaves;
}

/**
 * The schema's declared key paths, and the question that matters for a live
 * settings file: is this key covered? Three shapes cover a key, and treating
 * only the first as coverage reports drift that is not there:
 *
 *   - `properties` names the segment;
 *   - an ancestor declares `patternProperties`, which is how `braid.contrib`
 *     admits one key per extension;
 *   - an ancestor is an object whose `properties` is empty, which is how
 *     `braid.modules` admits one key per extension id.
 *
 * Anything else is a key the schema does not describe, which is a fact about
 * the schema and the reader, not a defect in either.
 */
function readSchemaCoverage(schema) {
  const paths = new Set();
  let leaves = 0;
  const collect = (node, prefix) => {
    if (!node || typeof node !== "object" || !node.properties) return;
    for (const [key, child] of Object.entries(node.properties)) {
      const path = prefix ? `${prefix}.${key}` : key;
      paths.add(path);
      const hasChildren =
        child &&
        typeof child === "object" &&
        (child.properties || child.items?.properties);
      if (hasChildren) collect(child, path);
      else leaves += 1;
      if (child?.items) collect(child.items, path);
    }
  };
  collect(schema, "");
  const covers = (key) => {
    let node = schema;
    for (const segment of key.split(".")) {
      const child = node?.properties?.[segment];
      if (!child) {
        if (node?.patternProperties) return true;
        if (
          node?.type === "object" &&
          Object.keys(node.properties ?? {}).length === 0
        )
          return true;
        return false;
      }
      node = child;
    }
    return true;
  };
  return { paths, leaves, covers };
}

export function readSettingsKeys(settingsPath, configPath, schemaPath) {
  let schema = null;
  if (schemaPath && existsSync(schemaPath)) {
    try {
      schema = readSchemaCoverage(JSON.parse(readFileSync(schemaPath, "utf8")));
    } catch {
      /* a schema that does not parse leaves the declared set empty, and the row says so */
    }
  }
  const declared = schema ? schema.paths : new Set();
  const covers = schema ? schema.covers : () => false;
  const setKeys = new Map();
  const read = (path, label) => {
    if (!path || !existsSync(path)) return;
    let parsed;
    try {
      parsed = JSON.parse(readFileSync(path, "utf8"));
    } catch {
      return;
    }
    for (const [key, value] of flattenLeaves(parsed)) {
      if (!key.startsWith("braid.")) continue;
      setKeys.set(key, { value, file: label });
    }
  };
  read(settingsPath, "settings.json");
  const fromSettings = new Set(setKeys.keys());
  read(configPath, "braid/config.json");
  const fromConfig = new Set(
    [...setKeys.keys()].filter((key) => !fromSettings.has(key)),
  );
  return {
    declared,
    leaves: schema ? schema.leaves : 0,
    covers,
    setKeys,
    fromConfig,
  };
}

// ─── symbols ────────────────────────────────────────────────────────────────

export function readSymbols(deadCodeJson, top, root) {
  const exportsByName = new Map();
  for (const symbol of deadCodeJson?.symbols?.deadExports ?? []) {
    const list = exportsByName.get(symbol.name) ?? [];
    list.push(symbol.file);
    exportsByName.set(symbol.name, list);
  }
  return [...(deadCodeJson?.symbols?.deadExports ?? [])]
    .sort((a, b) => b.loc - a.loc)
    .slice(0, top)
    .map((symbol) => ({
      name: symbol.name,
      loc: symbol.loc,
      ownRefs: symbol.ownRefs,
      file: rel(root, symbol.file) || symbol.file,
      duplicateOf: (exportsByName.get(symbol.name) ?? [])
        .filter((file) => file !== symbol.file)
        .map((file) => rel(root, file)),
    }));
}
