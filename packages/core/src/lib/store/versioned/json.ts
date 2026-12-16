/**
 * The JSON document reader: one document carrying its own top-level version,
 * with the legacy tolerance and ordered migration steps applied under the
 * shared version rule.
 */
import { existsSync, readFileSync } from "node:fs";

import { isRecord, reasonOf, stepOf, supportedVersions } from "./shared.js";
import { StoreRefusal } from "./types.js";
import type { JsonRead, JsonReadOptions } from "./types.js";

/**
 * Read one JSON document under the version rule.
 *
 * A missing file is not a refusal: it declares no version because it has no
 * content, and its summary says `present: false` so a caller can tell an absent
 * store from a broken one.
 */
export function readVersionedJson<T = unknown>(
  path: string,
  options: JsonReadOptions,
): JsonRead<T> {
  const supported = supportedVersions("readVersionedJson", options.supported);
  const highest = supported[supported.length - 1];

  if (!existsSync(path)) {
    return {
      data: null,
      summary: { path, present: false, version: null, found: null, legacy: null, migrated: [] },
    };
  }

  let source: string;
  try {
    source = readFileSync(path, "utf-8");
  } catch (error) {
    throw new StoreRefusal(
      `${path}: cannot be read: ${reasonOf(error)}`,
      path,
      null,
      supported,
      "content",
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(source);
  } catch (error) {
    throw new StoreRefusal(
      `${path}: is not JSON: ${reasonOf(error)}`,
      path,
      null,
      supported,
      "content",
    );
  }
  if (!isRecord(parsed)) {
    throw new StoreRefusal(`${path}: top level is not an object`, path, null, supported, "content");
  }

  const declared = parsed.version;
  let found: number | null = null;
  let legacy: { version: number; reason: string } | null = null;
  let from: number;

  if (declared === undefined || declared === null) {
    const declaration = options.legacy;
    if (declaration === undefined) {
      throw new StoreRefusal(
        `${path}: declares no version; this reader supports ${supported.join(", ")}`,
        path,
        null,
        supported,
        "version",
      );
    }
    const reason = typeof declaration.reason === "string" ? declaration.reason.trim() : "";
    if (reason === "") {
      throw new StoreRefusal(
        `${path}: a legacy declaration must carry a reason; a tolerance nobody can read is the ` +
          "silent path this reader refuses",
        path,
        null,
        supported,
        "version",
      );
    }
    const legacyVersion = declaration.version ?? 0;
    if (!Number.isInteger(legacyVersion) || legacyVersion < 0) {
      throw new StoreRefusal(
        `${path}: legacy version ${JSON.stringify(declaration.version)} is not a version`,
        path,
        null,
        supported,
        "version",
      );
    }
    legacy = { version: legacyVersion, reason };
    from = legacyVersion;
  } else {
    if (!Number.isInteger(declared) || (declared as number) < 0) {
      throw new StoreRefusal(
        `${path}: version ${JSON.stringify(declared)} is not a version; this reader supports ` +
          `${supported.join(", ")}`,
        path,
        null,
        supported,
        "version",
      );
    }
    found = declared as number;
    from = found;
  }

  if (!supported.includes(from)) {
    throw new StoreRefusal(
      `${path}: declares version ${from}${legacy === null ? "" : ` (read as legacy version ${from})`}` +
        `; this reader supports ${supported.join(", ")}`,
      path,
      found,
      supported,
      "version",
    );
  }

  const migrated: string[] = [];
  let data: unknown = parsed;
  for (let version = from; version < highest; version++) {
    data = stepOf(path, options.migrate, version, found ?? from, supported)(data);
    migrated.push(`${version}->${version + 1}`);
  }

  return {
    data: data as T,
    summary: { path, present: true, version: highest, found, legacy, migrated },
  };
}
