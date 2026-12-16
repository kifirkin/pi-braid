/**
 * Shared runner and fixture for the check-write-scope fixture: builds a
 * throwaway repo with one planted file, runs the write-scope check against it
 * and removes the tree.
 */
import { spawnSync } from "node:child_process";
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "../../../..");
const SCRIPT = join(ROOT, "scripts", "check-write-scope.mjs");
const LIB = join(ROOT, "scripts", "lib");
/** Build a throwaway repo with one planted file, run the check, remove it. */
export function runCase(relPath, content, extras = {}) {
  const tree = mkdtempSync(join(tmpdir(), "writescan-"));
  try {
    const scriptsDir = join(tree, "packages/core/scripts");
    mkdirSync(join(scriptsDir, "lib"), { recursive: true });
    copyFileSync(SCRIPT, join(scriptsDir, "check-write-scope.mjs"));
    copyFileSync(join(LIB, "collect-files.mjs"), join(scriptsDir, "lib", "collect-files.mjs"));
    cpSync(join(LIB, "write-scope"), join(scriptsDir, "lib", "write-scope"), { recursive: true });
    for (const [path, text] of Object.entries(extras)) {
      const extra = join(tree, path);
      mkdirSync(dirname(extra), { recursive: true });
      writeFileSync(extra, text + "\n");
    }
    if (relPath) {
      const planted = join(tree, relPath);
      mkdirSync(dirname(planted), { recursive: true });
      writeFileSync(planted, content + "\n");
    }

    const r = spawnSync(
      "node",
      [join(scriptsDir, "check-write-scope.mjs")],
      { cwd: tree, encoding: "utf8" },
    );
    return { status: r.status, out: (r.stdout ?? "") + (r.stderr ?? "") };
  } finally {
    rmSync(tree, { recursive: true, force: true });
  }
}

export const CLEAN = `import { writeFileSync } from "node:fs";
export function save(path: string, text: string): void {
  writeFileSync(path, text);
}`;
