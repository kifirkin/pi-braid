// Game profile registry. Profiles are caller-passed plain objects: the skill
// engine reads `getProfile(name)` directly and does not depend on any
// controller daemon state. Exported profile shape:
//   { id, title, processName, windowTitleHints, launch, screen, hud, controls,
//     missions: [{ id, name, goalPrompt, strategyHints, preconditions,
//                  victorySignals, lossSignals, budgetSteps }],
//     safetyGuards, extractState(frameBuffer) }
import supaplex from "./supaplex.mjs";
import dune2 from "./dune2.mjs";
import z from "./z.mjs";
import nfs from "./nfs.mjs";
import ascendancy from "./ascendancy.mjs";

const PROFILES = new Map([
  [supaplex.id, supaplex],
  [dune2.id, dune2],
  [z.id, z],
  [nfs.id, nfs],
  [ascendancy.id, ascendancy],
]);

export const PROFILE_IDS = [...PROFILES.keys()];

export function listProfiles() {
  return PROFILE_IDS.map((id) => {
    const p = PROFILES.get(id);
    return { id: p.id, title: p.title, missionCount: p.missions.length };
  });
}

export function getProfile(name) {
  const key = String(name ?? "")
    .trim()
    .toLowerCase();
  const profile = PROFILES.get(key);
  if (!profile) {
    throw new Error(`unknown game profile: ${name}`);
  }
  return profile;
}

function expandHome(value, home) {
  const text = String(value ?? "");
  if (text === "~") return home;
  if (text.startsWith("~/")) return `${home}/${text.slice(2)}`;
  return text;
}

/**
 * Resolve a profile's launch block into a concrete DOSBox-X command line.
 * `dosboxRoot` (or env BRAID_DOSBOX_ROOT) overrides the default
 * "~/projects/dosbox" prefix; `home` overrides os.homedir() for tests.
 * The mounted directory is `dosboxMount` when present, otherwise
 * `${dosboxRoot}/${dir}` derived from the tilde-free path suffix.
 */
export function resolveLaunch(profile, options = {}) {
  const home = options.home ?? process.env.HOME ?? "";
  const defaultRoot = "~/projects/dosbox";
  const rootRaw =
    options.dosboxRoot ?? process.env.BRAID_DOSBOX_ROOT ?? defaultRoot;
  const root = expandHome(rootRaw, home);
  let mountRaw = profile.launch.dosboxMount ?? root;
  if (options.dosboxRoot && mountRaw.startsWith("~/projects/dosbox")) {
    mountRaw = mountRaw.replace("~/projects/dosbox", root);
  } else if (options.dosboxRoot && mountRaw.startsWith(defaultRoot)) {
    mountRaw = mountRaw.slice(defaultRoot.length)
      ? root + mountRaw.slice(defaultRoot.length)
      : root;
  }
  const mount = expandHome(mountRaw, home);
  const autoexec = profile.launch.autoexec.map((line) =>
    line.replaceAll("${DOSBOX_MOUNT}", mount),
  );
  const conf = profile.launch.conf ?? {};
  const confLines = [];
  for (const [section, entries] of Object.entries(conf)) {
    confLines.push(`[${section}]`);
    for (const [key, value] of Object.entries(entries)) {
      confLines.push(`${key}=${value}`);
    }
    confLines.push("");
  }
  confLines.push("[autoexec]");
  confLines.push(...autoexec);
  const args = ["-nomenu", "-c", `mount c ${mount}`, "-c", "c:"];
  for (const line of autoexec.slice(2)) args.push("-c", line);
  return {
    binary: profile.launch.binary,
    args,
    confContent: confLines.join("\n") + "\n",
    mountDir: mount,
    notes: profile.launch.notes,
  };
}

/**
 * Convert a native game coordinate to a window capture image pixel. The
 * capture geometry records the captured image size and the titlebar height in
 * capture pixels; content fills the remaining image area.
 */
export function nativeToImagePoint(profile, point, capture = {}) {
  const { imageWidth, imageHeight, titleBarPx = 0 } = capture;
  const { baseWidth, baseHeight } = profile.screen;
  if (!imageWidth || !imageHeight) {
    throw new Error(
      "nativeToImagePoint needs capture.imageWidth and capture.imageHeight",
    );
  }
  const contentW = imageWidth;
  const contentH = imageHeight - titleBarPx;
  return {
    x: Math.round((point.x / baseWidth) * contentW),
    y: Math.round(titleBarPx + (point.y / baseHeight) * contentH),
  };
}

/** Inverse of nativeToImagePoint. */
export function imageToNativePoint(profile, point, capture = {}) {
  const { imageWidth, imageHeight, titleBarPx = 0 } = capture;
  const { baseWidth, baseHeight } = profile.screen;
  if (!imageWidth || !imageHeight) {
    throw new Error(
      "imageToNativePoint needs capture.imageWidth and capture.imageHeight",
    );
  }
  const contentW = imageWidth;
  const contentH = imageHeight - titleBarPx;
  return {
    x: ((point.x - 0) / contentW) * baseWidth,
    y: ((point.y - titleBarPx) / contentH) * baseHeight,
  };
}

/** Convert a native coordinate to a global macOS screen point for input. */
export function nativeToScreenPoint(profile, point, geometry = {}) {
  const {
    windowX = 0,
    windowY = 0,
    windowWidth,
    windowHeight,
    capturePixels,
  } = geometry;
  if (!windowWidth || !windowHeight) {
    throw new Error(
      "nativeToScreenPoint needs windowWidth and windowHeight in points",
    );
  }
  const scaleX = capturePixels?.width ? capturePixels.width / windowWidth : 1;
  const scaleY = capturePixels?.height
    ? capturePixels.height / windowHeight
    : 1;
  const titlePx = capturePixels?.titleBarPx ?? 0;
  const image = nativeToImagePoint(profile, point, {
    imageWidth: windowWidth * scaleX,
    imageHeight: windowHeight * scaleY,
    titleBarPx: titlePx,
  });
  return {
    x: Math.round(windowX + image.x / scaleX),
    y: Math.round(windowY + image.y / scaleY),
  };
}

export { supaplex, dune2, z, nfs, ascendancy };
