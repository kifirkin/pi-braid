/**
 * The shipped manifest loads `./dist/index.js`, so every package-root path a
 * runtime module resolves through `import.meta.url` must land on the package
 * tree from `dist/` exactly as it did from `src/`. Each arm imports the
 * compiled module and observes the path it computes:
 *
 *   1. `readBraidVersion` walks up from dist/extensions/... to the package
 *      manifest and reports its version and root;
 *   2. the `rlm` tool description names the shipped docs/RLM.md, resolved four
 *      levels above its own dist module;
 *   3. `explore_paths` without a session cwd falls back to the package tree;
 *   4. the entry itself reports the manifest version read from the package
 *      root beside `dist/`.
 *
 * HOME, BRAID_HOME and cwd are pinned before the dist imports so loading the
 * entry never touches the real agent tree.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const CORE_ROOT = realpathSync(resolve(HERE, "..", "..", ".."));
const manifest = JSON.parse(readFileSync(join(CORE_ROOT, "package.json"), "utf8"));

const HOME = mkdtempSync(join(tmpdir(), "dist-entry-home-"));
process.env.HOME = HOME;
process.env.PI_CODING_AGENT_DIR = join(HOME, ".pi", "agent");
process.env.BRAID_HOME = join(HOME, "braid");
delete process.env.BRAID_MODULES;
process.chdir(mkdtempSync(join(tmpdir(), "dist-entry-cwd-")));

const fromDist = (relative) =>
  import(pathToFileURL(join(CORE_ROOT, "dist", relative)).href);

test("readBraidVersion resolves the package root from dist", async () => {
  const { readBraidVersion } = await fromDist(
    "extensions/core/prompt-builder/instance-discovery.js",
  );
  const resolved = readBraidVersion();
  assert.equal(resolved.version, manifest.version);
  assert.equal(realpathSync(resolved.root), CORE_ROOT);
});

test("the rlm tool description points at the shipped reference doc from dist", async () => {
  const { createRlmTool } = await fromDist("extensions/core/codemode-rlm/index.js");
  const match = /the full reference is (.+?)\.$/.exec(createRlmTool().description);
  assert.ok(match, "the rlm description names its reference doc");
  assert.equal(realpathSync(match[1]), join(CORE_ROOT, "docs", "RLM.md"));
  assert.equal(existsSync(match[1]), true);
});

test("explore_paths falls back to the package tree when the session has no cwd", async () => {
  const { createExplorePathsTool } = await fromDist(
    "extensions/memory/memory-agent-bridge/explore-paths.js",
  );
  const result = await createExplorePathsTool().execute(
    "explore-paths-fixture",
    {
      hypothesis_1: "The bug might be in manifest.ts because it registers the extensions",
      hypothesis_2:
        "The bug might be in instance-discovery.ts because it walks up for the package root",
    },
    undefined,
    undefined,
    {},
  );
  const text = result.content.map((item) => item.text ?? "").join("\n");
  assert.match(text, /src\/extensions\/manifest\.ts/);
  assert.match(text, /src\/extensions\/core\/prompt-builder\/instance-discovery\.ts/);
});

test("the entry reports the manifest version it reads beside dist", async () => {
  const { formatLogBuffer } = await fromDist("lib/core/logger.js");
  const { default: braidExtension } = await fromDist("index.js");
  const pi = {
    registerTool: () => {},
    on: () => {},
    registerCommand: () => {},
    getAllTools: () => [],
  };
  await braidExtension(pi);
  const escaped = manifest.version.replace(/\./g, "\\.");
  assert.match(formatLogBuffer(), new RegExp(`pi-braid v${escaped} loading`));
});
