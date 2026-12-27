// Image preparation for JEV decision requests. A frame screenshot can be
// missing, unreadable, over the gateway byte guard, unsupported format or
// carry a stale digest; none of those may turn a decision into a transport
// error. A valid image passes through unchanged. Anything else is bounded to
// a JPEG in a cache directory keyed by the source digest and retried; when
// the image still cannot be made compliant the caller gets image null and the
// decision runs text-only.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { assetFromImage } from "./decision-client.mjs";

const CONVERT_CACHE_DIR = "jev-controller-asset-cache";

function sha256OfBytes(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function readableBytes(filePath) {
  try {
    return readFileSync(filePath);
  } catch {
    return null;
  }
}

function defaultConvert(sourcePath, destPath) {
  // sips is an argv array, never a shell string; a non-zero status or a
  // missing output means conversion failed.
  const result = spawnSync(
    "sips",
    [
      "-s",
      "format",
      "jpeg",
      "-s",
      "formatOptions",
      "72",
      "-Z",
      "1600",
      sourcePath,
      "--out",
      destPath,
    ],
    { encoding: "utf8" },
  );
  if (result.error || result.status !== 0) {
    throw new Error("asset-prepare: sips conversion failed");
  }
  return destPath;
}

function normalizedRef(image, baseDir) {
  if (typeof image === "string") {
    const trimmed = image.trim();
    if (!trimmed) return null;
    const sourcePath = isAbsolute(trimmed)
      ? trimmed
      : resolve(baseDir, trimmed);
    return { path: trimmed, sha256: null, sourcePath };
  }
  if (!image || typeof image !== "object" || Array.isArray(image)) return null;
  if (typeof image.path !== "string" || !image.path.trim()) return null;
  const sourcePath = isAbsolute(image.path)
    ? image.path
    : resolve(baseDir, image.path);
  const ref = { ...image, path: image.path };
  if (typeof ref.sha256 !== "string" || !ref.sha256) ref.sha256 = null;
  return { ...ref, sourcePath };
}

/**
 * Build the `{ image, assets }` pair a live transport sends with a decision
 * request. Synchronous so the transport keeps its request shape; `assetBuilder`
 * and `convert` are injectable so tests never touch the filesystem tools.
 *
 * Returns `{ image, assets }` on success and `{ image: null, assets: undefined }`
 * when the image is missing, unreadable or cannot be made compliant. Never
 * throws.
 */
export function prepareDecisionImage(image, options = {}) {
  const empty = { image: null, assets: undefined };
  try {
    const baseDir =
      typeof options.baseDir === "string" && options.baseDir
        ? options.baseDir
        : process.cwd();
    const name =
      typeof options.name === "string" && options.name
        ? options.name
        : "screen";
    const assetBuilder =
      typeof options.assetBuilder === "function"
        ? options.assetBuilder
        : assetFromImage;

    const entry = normalizedRef(image, baseDir);
    if (!entry) return empty;
    const sourceBytes = readableBytes(entry.sourcePath);
    if (!sourceBytes) return empty;
    const sourceSha = sha256OfBytes(sourceBytes);
    const refSha = entry.sha256 ?? sourceSha;
    const ref = { ...entry, sha256: refSha };
    delete ref.sourcePath;

    try {
      const built = assetBuilder(ref, { name, baseDir });
      if (built && built.assets) {
        return { image: ref, assets: built.assets };
      }
    } catch {
      // Fall through to the bounded JPEG conversion path.
    }

    const cacheDir =
      typeof options.cacheDir === "string" && options.cacheDir
        ? options.cacheDir
        : join(tmpdir(), CONVERT_CACHE_DIR);
    mkdirSync(cacheDir, { recursive: true });
    const destPath = join(cacheDir, `${sourceSha}.jpg`);
    const convert =
      typeof options.convert === "function" ? options.convert : defaultConvert;
    let convertedPath;
    try {
      convertedPath = convert(entry.sourcePath, destPath);
    } catch {
      return empty;
    }
    const outputPath =
      typeof convertedPath === "string" && convertedPath.trim()
        ? convertedPath
        : destPath;
    const convertedBytes = readableBytes(
      isAbsolute(outputPath) ? outputPath : resolve(baseDir, outputPath),
    );
    if (!convertedBytes) return empty;
    const convertedRef = {
      path: outputPath,
      sha256: sha256OfBytes(convertedBytes),
    };
    try {
      const built = assetBuilder(convertedRef, { name, baseDir });
      if (built && built.assets) {
        return { image: convertedRef, assets: built.assets };
      }
    } catch {
      return empty;
    }
    return empty;
  } catch {
    return empty;
  }
}
