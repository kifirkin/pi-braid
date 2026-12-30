/**
 * Deterministic `--shard <index>/<total>` selection for the test runners.
 *
 * Fixtures are sorted by a stable FNV-1a hash of their forward-slashed path
 * relative to the test root and dealt round-robin across the shards. The
 * mapping does not depend on walk order or process settings, and every file
 * lands in exactly one shard, so the shards are a deterministic, complete,
 * disjoint partition of the population.
 */

/**
 * Parse `--shard <index>/<total>`, `--shard=<index>/<total>` or PI_TEST_SHARD.
 * Returns null when absent; an unusable value is fatal rather than silently
 * widening or emptying the run.
 */
export function readShard(argv, env = process.env) {
  let raw = env.PI_TEST_SHARD ?? "";
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--shard") {
      raw = argv[i + 1] ?? "";
      break;
    }
    if (argv[i].startsWith("--shard=")) {
      raw = argv[i].slice("--shard=".length);
      break;
    }
  }
  if (raw === "") return null;
  const match = /^(\d+)\/(\d+)$/.exec(raw.trim());
  const index = match ? Number(match[1]) : NaN;
  const total = match ? Number(match[2]) : NaN;
  if (
    !match ||
    !Number.isInteger(index) ||
    !Number.isInteger(total) ||
    total < 1 ||
    index < 1 ||
    index > total
  ) {
    console.error(`invalid shard="${raw}" - expected <index>/<total> with 1 <= index <= total`);
    process.exit(1);
  }
  return { index, total };
}

/** Stable FNV-1a hash of a fixture path relative to the test root. */
export function pathHash(file) {
  const key = file.split("\\").join("/");
  let hash = 0x811c9dc5;
  for (let i = 0; i < key.length; i += 1) {
    hash ^= key.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash;
}

/** The fixtures a shard owns, preserving the caller's order. */
export function shardFiles(files, shard) {
  if (!shard) return files;
  const ordered = [...files].sort(
    (a, b) => pathHash(a) - pathHash(b) || (a < b ? -1 : a > b ? 1 : 0),
  );
  const owned = new Set();
  for (let i = 0; i < ordered.length; i += 1) {
    if (i % shard.total === shard.index - 1) owned.add(ordered[i]);
  }
  return files.filter((file) => owned.has(file));
}
