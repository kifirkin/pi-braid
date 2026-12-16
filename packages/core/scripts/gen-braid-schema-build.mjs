/**
 * gen-braid-schema-build.mjs — schema assembly: build the nested schema tree
 * from validated rows, render it byte-stably, and derive the full schema over
 * the reader texts.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { CONST_SOURCES, READER_FILES, REPO_ROOT } from "./gen-braid-schema-readers.mjs";
import { MECHANICAL_ROWS } from "./gen-braid-schema-mechanical-rows.mjs";
import { OVERLAY_ROWS } from "./gen-braid-schema-overlay-rows.mjs";
import { resolveRowDefault } from "./gen-braid-schema-extract.mjs";

// ── Schema assembly ─────────────────────────────────────────────────────────

function leafNode(row, value) {
  const node = { type: row.type, description: row.description };
  if (value !== null) node.default = value;
  if (row.enum) node.enum = row.enum;
  node["x-source"] = `${row.read.file}:${row.__sourceLine ?? row.read.line}`;
  return node;
}

/**
 * Build the nested schema tree from validated rows. The `<ext>` segment
 * becomes a patternProperties entry so any extension name accepts the
 * per-tool `enabled` list. Order-independent: a node that is both a leaf
 * (the toggle row) and a parent (tuned-object fields) keeps both roles.
 */
export function buildSchemaTree(validatedRows) {
  const root = {};
  const braid = {
    type: "object",
    description: "Braid settings under the top-level braid key.",
    properties: {},
  };
  root.braid = braid;
  for (const { row, value } of validatedRows) {
    const segments = row.path.split(".");
    segments.shift(); // "braid" — the root node is fixed
    let owner = braid; // node whose .properties holds the children
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i];
      const last = i === segments.length - 1;
      if (seg === "<ext>") {
        owner = wildcard(patternPropertiesOf(owner));
        continue;
      }
      if (last) setLeaf(owner.properties, seg, leafNode(row, value));
      else owner = descend(owner.properties, seg);
    }
  }
  return sortNode(root);
}

function patternPropertiesOf(owner) {
  if (!owner.__patternProperties) {
    owner.__patternProperties = { "^.+$": { type: "object", properties: {} } };
  }
  return owner.__patternProperties;
}

function wildcard(patternProps) {
  return patternProps["^.+$"];
}

/** Child node for an intermediate segment; a leaf gains .properties, not a clobber. */
function descend(siblings, seg) {
  if (!siblings[seg]) siblings[seg] = { type: "object", properties: {} };
  if (!siblings[seg].properties) siblings[seg].properties = {};
  return siblings[seg];
}

/** Leaf placement; an existing subtree keeps its children under the leaf fields. */
function setLeaf(siblings, seg, leaf) {
  const prev = siblings[seg];
  siblings[seg] = prev && prev.properties ? { ...leaf, properties: prev.properties } : leaf;
}

/** Sort keys deeply and strip the internal patternProperties marker. */
function sortNode(node) {
  if (Array.isArray(node)) return node;
  if (node && typeof node === "object") {
    const out = {};
    for (const key of Object.keys(node).sort()) {
      if (key === "__patternProperties") {
        out.patternProperties = {};
        for (const p of Object.keys(node.__patternProperties).sort()) {
          out.patternProperties[p] = sortNode(node.__patternProperties[p]);
        }
        continue;
      }
      out[key] = sortNode(node[key]);
    }
    return out;
  }
  return node;
}

/** Render the full schema document (byte-stable). */
export function renderSchema(tree) {
  const doc = {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    title: "braid settings (settings.json → braid.*)",
    description:
      "Derived from the braid.* readers by packages/core/scripts/gen-braid-schema.mjs; regenerate rather than edit by hand.",
    type: "object",
    properties: tree,
  };
  return `${JSON.stringify(doc, null, 2)}\n`;
}

/** Load the reader texts keyed by repo-relative path, failing on a missing file. */
export function loadReaderTexts(readerFiles = READER_FILES, root = REPO_ROOT) {
  const texts = new Map();
  for (const rel of readerFiles) {
    const abs = join(root, rel);
    if (!existsSync(abs)) {
      throw new Error(`reader file missing: ${rel} — add it or remove it from the allowlist`);
    }
    texts.set(rel, readFileSync(abs, "utf8"));
  }
  return texts;
}

/** Full derivation over the reader texts: validate every row, build, render. */
export function generateSchema({ readerFiles = READER_FILES, rows, constSources = CONST_SOURCES } = {}, root = REPO_ROOT) {
  const texts = loadReaderTexts(readerFiles, root);
  const mechanical = rows?.mechanical ?? MECHANICAL_ROWS;
  const overlay = rows?.overlay ?? OVERLAY_ROWS;
  const all = [...mechanical.map((r) => ({ ...r, __kind: "mechanical" })), ...overlay.map((r) => ({ ...r, __kind: "overlay" }))];
  const validated = all.map((row) => ({ row, value: resolveRowDefault(row, texts, constSources), kind: row.__kind }));
  const counts = {
    total: validated.length,
    mechanical: validated.filter((v) => v.kind === "mechanical").length,
    overlay: validated.filter((v) => v.kind === "overlay").length,
  };
  return { text: renderSchema(buildSchemaTree(validated)), counts };
}
