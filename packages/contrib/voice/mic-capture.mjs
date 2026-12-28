// Build and cache the native CoreAudio microphone helper. AVAudioEngine reads
// the CoreAudio HAL directly; ffmpeg's avfoundation input can block inside CMIO
// plugin registry discovery while holding a paid voice session open.
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const MIC_CAPTURE_SOURCE = fileURLToPath(
  new URL("./mic-capture.swift", import.meta.url),
);

function binaryPath(cacheDir, hash) {
  return join(cacheDir, `mic-capture-${hash}`);
}

export function micCaptureBinaryPath({
  sourcePath = MIC_CAPTURE_SOURCE,
  cacheDir,
} = {}) {
  if (typeof cacheDir !== "string" || !cacheDir.trim()) {
    throw new Error("mic capture: cacheDir is required");
  }
  const hash = createHash("sha256")
    .update(readFileSync(sourcePath))
    .digest("hex")
    .slice(0, 16);
  return binaryPath(cacheDir, hash);
}

/** Compile once into cacheDir keyed by source sha256; binaryOverride skips swiftc. */
export function ensureMicCaptureBinary({
  sourcePath = MIC_CAPTURE_SOURCE,
  cacheDir,
  swiftc = "swiftc",
  binaryOverride = null,
} = {}) {
  if (typeof binaryOverride === "string" && binaryOverride.trim()) {
    return { binary: binaryOverride.trim(), compiled: false };
  }
  const binary = micCaptureBinaryPath({ sourcePath, cacheDir });
  if (existsSync(binary)) {
    chmodSync(binary, 0o755);
    return { binary, compiled: false };
  }
  mkdirSync(dirname(binary), { recursive: true, mode: 0o700 });
  const tempOut = `${binary}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  try {
    const result = spawnSync(
      swiftc,
      [
        "-O",
        "-o",
        tempOut,
        sourcePath,
        "-framework",
        "AVFoundation",
        "-framework",
        "CoreAudio",
      ],
      { encoding: "utf8", timeout: 120_000 },
    );
    if (result.error) {
      throw new Error(`swiftc could not run: ${result.error.message}`);
    }
    if (result.status !== 0) {
      const detail = String(result.stderr ?? "")
        .trim()
        .slice(-400);
      throw new Error(
        `swiftc failed with exit ${result.status}${detail ? `: ${detail}` : ""}`,
      );
    }
    chmodSync(tempOut, 0o755);
    renameSync(tempOut, binary);
    return { binary, compiled: true };
  } catch (err) {
    try {
      if (existsSync(tempOut)) rmSync(tempOut, { force: true });
    } catch {}
    throw err;
  }
}

/** `--stall-ms` defaults to 0 because the Node parent watchdog owns stall policy. */
export function micCaptureArgs({
  device = null,
  stallMs = 0,
  aec = false,
} = {}) {
  const args = [
    "--stall-ms",
    String(Math.max(0, Math.round(Number(stallMs) || 0))),
  ];
  const d = typeof device === "string" ? device.trim() : "";
  if (d && d !== ":0" && d !== "default") args.push("--device", d);
  if (aec === true) args.push("--aec");
  return args;
}
