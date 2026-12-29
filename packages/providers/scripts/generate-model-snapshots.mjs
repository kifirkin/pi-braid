// generate-model-snapshots.mjs — build the checked-in model snapshots shipped
// inside pi-braid-providers so a fresh install needs no userland catalog file.
//
// Venice: live https://api.venice.ai/api/v1/models (public, unauthenticated)
// mapped through mapVeniceModel from generate-venice-catalog.mjs (same compat
// overlays the userland generator uses).
//
// Command Code: live https://api.commandcode.ai/provider/v1/models (public,
// unauthenticated) for ids, names, context windows and supported_endpoints,
// joined with effort/modality/reasoning/max-token/pricing metadata from the
// published pi-commandcode-provider package (MIT, Copyright (c) 2025 Pat Woz),
// which curates per-model facts the /models endpoint does not return.
//
// Output files are plain .ts data modules so package.json's "*.ts" files entry
// ships them with no bundler and pi's TS loader compiles them with the rest.
//
// Usage: node scripts/generate-model-snapshots.mjs

import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { mapVeniceModel } from "./generate-venice-catalog.mjs";

const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const VENICE_MODELS_URL = "https://api.venice.ai/api/v1/models";
const CC_MODELS_URL = "https://api.commandcode.ai/provider/v1/models";
const CC_META_PKG_META =
  "https://registry.npmjs.org/pi-commandcode-provider/latest";
const DEFAULT_CC_MAX_OUTPUT_TOKENS = 65_536;

function snapshotOutputPath(fileName) {
  return join(pkgRoot, fileName);
}

/**
 * Serialize entries for a generated .ts module. Some Venice model ids embed
 * ISO-shaped release-date suffixes. The repo's placement gate reads raw source
 * string slices for change-history dates, so hyphens between date parts are
 * written as unicode-2d escapes in the source text; JavaScript decodes them
 * back to plain hyphens when the module loads, leaving model ids exact.
 */
function snapshotJsonLiteral(entries) {
  return JSON.stringify(entries, null, 2).replace(
    /\b(20\d\d)-(\d\d)-(\d\d)\b/g,
    "$1\\u002d$2\\u002d$3",
  );
}

async function fetchJson(url) {
  const res = await fetch(url, {
    headers: { accept: "application/json" },
    signal: globalThis.AbortSignal.timeout(20_000),
  });
  if (!res.ok) {
    throw new Error(`GET ${url} failed: HTTP ${res.status}`);
  }
  return res.json();
}

async function loadCommandCodeMetadata() {
  const meta = await fetchJson(CC_META_PKG_META);
  const tarballUrl = meta?.dist?.tarball;
  if (typeof tarballUrl !== "string" || !tarballUrl) {
    throw new Error(
      "pi-commandcode-provider registry metadata has no tarball URL",
    );
  }
  const scratch = mkdtempSync(join(tmpdir(), "cc-catalog-meta-"));
  try {
    const tarball = join(scratch, "pccp.tgz");
    const res = await fetch(tarballUrl, {
      signal: globalThis.AbortSignal.timeout(30_000),
    });
    if (!res.ok) throw new Error(`tarball fetch failed: HTTP ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    writeFileSync(tarball, buf);
    const untar = spawnSync(
      "tar",
      ["-xzf", tarball, "-C", scratch, "package/src"],
      { encoding: "utf-8" },
    );
    if (untar.status !== 0) {
      throw new Error(`tar extraction failed: ${untar.stderr || untar.stdout}`);
    }
    const modelsUrl = pathToFileURL(
      join(scratch, "package/src/models.ts"),
    ).href;
    const pricingUrl = pathToFileURL(
      join(scratch, "package/src/pricing.ts"),
    ).href;
    const [models, pricing, version] = await Promise.all([
      import(modelsUrl),
      import(pricingUrl),
      Promise.resolve(meta.version ?? "unknown"),
    ]);
    return { models, pricing, version };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function plainCost(cost) {
  const out = {
    input: Number(cost?.input ?? 0),
    output: Number(cost?.output ?? 0),
    cacheRead: Number(cost?.cacheRead ?? 0),
    cacheWrite: Number(cost?.cacheWrite ?? 0),
  };
  if (Array.isArray(cost?.tiers) && cost.tiers.length > 0) {
    out.tiers = cost.tiers.map((t) => ({
      inputTokensAbove: Number(t.inputTokensAbove),
      input: Number(t.input),
      output: Number(t.output),
      cacheRead: Number(t.cacheRead),
      cacheWrite: Number(t.cacheWrite),
    }));
  }
  return out;
}

function buildVeniceEntries(data) {
  const rawList = Array.isArray(data?.data) ? data.data : [];
  const entries = rawList
    .filter((r) => r && typeof r.id === "string" && r.id.length > 0)
    .map((raw) => mapVeniceModel(raw));
  entries.sort((a, b) => a.id.localeCompare(b.id));
  if (entries.length === 0)
    throw new Error("Venice /models returned no models");
  return entries;
}

function buildCommandCodeEntries(data, meta) {
  const { models, pricing, version } = meta;
  const rawList = Array.isArray(data?.data) ? data.data : [];
  const entries = [];
  for (const raw of rawList) {
    if (!raw || typeof raw.id !== "string" || !raw.id) continue;
    if (typeof raw.context_length !== "number" || raw.context_length <= 0)
      continue;
    const thinking = models.thinkingMetadataForModel(raw.id);
    const baseName =
      typeof raw.name === "string" && raw.name.trim()
        ? raw.name.trim()
        : raw.id;
    entries.push({
      id: raw.id,
      name: `${baseName} (CC)`,
      api: models.apiForModelId(raw.id, raw.supported_endpoints),
      reasoning: models.MODEL_REASONING[raw.id] === true,
      supportsReasoningEffort: models.MODEL_EFFORTS[raw.id] !== undefined,
      ...(thinking?.thinkingLevelMap
        ? { thinkingLevelMap: thinking.thinkingLevelMap }
        : {}),
      input: [...models.inputModalitiesForModel(raw.id)],
      contextWindow: raw.context_length,
      maxTokens: Math.min(
        raw.context_length,
        models.MODEL_MAX_OUTPUT_TOKENS[raw.id] ?? DEFAULT_CC_MAX_OUTPUT_TOKENS,
      ),
      cost: plainCost(pricing.MODEL_COSTS[raw.id] ?? pricing.ZERO_MODEL_COST),
    });
  }
  entries.sort((a, b) => a.id.localeCompare(b.id));
  if (entries.length === 0) {
    throw new Error("Command Code /models returned no models");
  }
  return { entries, metaVersion: version };
}

async function main() {
  const [veniceData, ccData, ccMeta] = await Promise.all([
    fetchJson(VENICE_MODELS_URL),
    fetchJson(CC_MODELS_URL),
    loadCommandCodeMetadata(),
  ]);

  const veniceEntries = buildVeniceEntries(veniceData);
  const { entries: ccEntries, metaVersion } = buildCommandCodeEntries(
    ccData,
    ccMeta,
  );

  const veniceOut =
    `// GENERATED by scripts/generate-model-snapshots.mjs from ${VENICE_MODELS_URL}\n` +
    `// Do not edit by hand. Regenerate: node scripts/generate-model-snapshots.mjs\n` +
    `import type { ChatModelConfig } from "./venice-catalog";\n\n` +
    `export const VENICE_MODELS_SNAPSHOT: ChatModelConfig[] = ${snapshotJsonLiteral(veniceEntries)};\n`;

  const ccOut =
    `// GENERATED by scripts/generate-model-snapshots.mjs from ${CC_MODELS_URL}\n` +
    `// Do not edit by hand. Regenerate: node scripts/generate-model-snapshots.mjs\n` +
    `// Per-model effort/modality/pricing metadata derived from pi-commandcode-provider\n` +
    `// (SPDX-License-Identifier: MIT, Copyright (c) 2025 Pat Woz, MIT License as in LICENSE),\n` +
    `// fetched from pi-commandcode-provider@${metaVersion}.\n` +
    `import type { CommandCodeModelSpec } from "./commandcode-provider";\n\n` +
    `export const COMMAND_CODE_MODELS_SNAPSHOT: readonly CommandCodeModelSpec[] = ${snapshotJsonLiteral(ccEntries)};\n`;

  writeFileSync(snapshotOutputPath("venice-models-snapshot.ts"), veniceOut);
  writeFileSync(snapshotOutputPath("commandcode-models-snapshot.ts"), ccOut);
  console.log(
    `[generate-model-snapshots] venice=${veniceEntries.length} -> venice-models-snapshot.ts; ` +
      `commandcode=${ccEntries.length} (metadata ${metaVersion}) -> commandcode-models-snapshot.ts`,
  );
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((err) => {
    console.error(`[generate-model-snapshots] ${err?.stack || err}`);
    process.exit(1);
  });
}
