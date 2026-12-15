/**
 * Browser screenshots - bounded, DPR-neutralized capture and the screenshot
 * file writer.
 */

import { createLogger } from "../logger.js";
import { browserScreenshotsDir } from "../state-paths.js";
import type { Static } from "typebox";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  computeCapturePlan,
  MAX_SCREENSHOT_DIM,
  type ViewportMetrics,
} from "./capture-plan.js";
import type { CdpClient } from "./cdp.js";
import { screenshotParams } from "./params.js";
import { ensureTab } from "./tabs.js";
import { resolveJpegQuality } from "./tool-inputs.js";

const log = createLogger("browser");

/**
 * Get the screenshots directory, creating it if needed. Null when no absolute
 * braid root resolves: the caller reports the refusal instead of writing
 * beside the cwd.
 */
function getScreenshotsDir(): string | null {
  const dir = browserScreenshotsDir();
  if (dir === null) return null;
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return dir;
}

/** Warned once per process: a screenshot loop must not repeat this line. */
let warnedNoRoot = false;

/** The refusal a missing (non-absolute) braid root produces. */
function warnNoRoot(what: string): void {
  if (warnedNoRoot) return;
  warnedNoRoot = true;
  log.warn(
    `[browser] ${what}: braid state root is underivable (BRAID_HOME unset and no absolute home); nothing was written beside the cwd`,
  );
}

/**
 * Save base64 image data to a file and return the path + decoded byte size.
 * Null when no absolute braid root resolves (nothing is written). Exported
 * so the containment test can drive the real write without a live browser.
 */
export function saveScreenshotToFile(
  base64Data: string,
  format: string,
): { filePath: string; bytes: number } | null {
  const dir = getScreenshotsDir();
  if (dir === null) {
    warnNoRoot("screenshot not saved");
    return null;
  }
  const timestamp = Date.now();
  const filename = `screenshot_${timestamp}.${format}`;
  const filepath = path.join(dir, filename);
  const buffer = Buffer.from(base64Data, "base64");
  fs.writeFileSync(filepath, buffer);
  return { filePath: filepath, bytes: buffer.byteLength };
}

/**
 * Read viewport metrics (CSS px + DPR + scroll offsets) from the page.
 * Falls back to sane defaults if evaluation fails (e.g. about:blank races).
 */
async function readViewportMetrics(
  client: CdpClient,
): Promise<ViewportMetrics> {
  const fallback: ViewportMetrics = {
    width: 1280,
    height: 720,
    dpr: 1,
    scrollX: 0,
    scrollY: 0,
  };
  try {
    const res = (await client.send("Runtime.evaluate", {
      expression:
        "JSON.stringify({ width: window.innerWidth, height: window.innerHeight, dpr: window.devicePixelRatio, scrollX: window.scrollX, scrollY: window.scrollY })",
      returnByValue: true,
    })) as { result?: { value?: string } };
    if (typeof res.result?.value !== "string") return fallback;
    const parsed = JSON.parse(res.result.value) as Partial<ViewportMetrics>;
    return {
      width: typeof parsed.width === "number" ? parsed.width : fallback.width,
      height:
        typeof parsed.height === "number" ? parsed.height : fallback.height,
      dpr: typeof parsed.dpr === "number" ? parsed.dpr : fallback.dpr,
      scrollX:
        typeof parsed.scrollX === "number" ? parsed.scrollX : fallback.scrollX,
      scrollY:
        typeof parsed.scrollY === "number" ? parsed.scrollY : fallback.scrollY,
    };
  } catch {
    return fallback;
  }
}

export async function browserScreenshot(
  input: Static<typeof screenshotParams>,
) {
  const tab = await ensureTab();
  const client = tab.client;

  // Bounded, DPR-neutralized capture. Defaults target the ~100-300KB
  // size class: jpeg quality 75, deviceScaleFactor 1, long edge ≤ 1440px.
  // Validation admits only the two literals, so this fallback covers the
  // absent key alone.
  const format = input.format === "png" ? "png" : "jpeg";
  const quality = resolveJpegQuality(input.quality);

  const metrics = await readViewportMetrics(client);

  // Neutralize device pixel ratio (Retina 2x → 1x) for the capture only.
  let dsfNeutralized = false;
  try {
    await client.send("Emulation.setDeviceMetricsOverride", {
      width: Math.ceil(metrics.width),
      height: Math.ceil(metrics.height),
      deviceScaleFactor: 1,
      mobile: false,
    });
    dsfNeutralized = true;
  } catch (err) {
    log.warn(
      "setDeviceMetricsOverride unavailable, compensating via clip scale:",
      err,
    );
  }

  try {
    const plan = computeCapturePlan(metrics, dsfNeutralized);
    const result = (await client.send("Page.captureScreenshot", {
      format,
      quality,
      captureBeyondViewport: true,
      clip: {
        x: plan.x,
        y: plan.y,
        width: plan.width,
        height: plan.height,
        scale: plan.scale,
      },
    })) as { data?: string };

    if (!result?.data) {
      return {
        content: [
          {
            type: "text" as const,
            text: "Screenshot failed: captureScreenshot returned no image data",
          },
        ],
        details: { url: tab.url, tabId: tab.id, format, quality },
        isError: true,
      };
    }

    // Save to file; the agent reads it via the describe_image tool
    let filePath: string | undefined;
    let bytes = 0;
    try {
      const saved = saveScreenshotToFile(result.data, format);
      if (saved !== null) {
        filePath = saved.filePath;
        bytes = saved.bytes;
      }
    } catch (err) {
      log.error("Failed to save screenshot:", err);
    }

    const sizeKB = (bytes / 1024).toFixed(1);
    const dims = `${plan.captureWidthPx}x${plan.captureHeightPx}px`;
    const formatLabel = format === "png" ? "PNG" : `JPEG q${quality}`;
    const readHint = filePath
      ? ` Read it with describe_image (image_path: "${filePath}").`
      : " (Warning: saving to disk failed — no file path available.)";
    const text =
      `Screenshot captured: ${dims} ${formatLabel}, ${bytes} bytes (${sizeKB}KB).` +
      (filePath ? ` Saved to: ${filePath}.` : "") +
      readHint;

    return {
      content: [{ type: "text" as const, text }],
      details: {
        url: tab.url,
        tabId: tab.id,
        format,
        quality,
        bytes,
        widthPx: plan.captureWidthPx,
        heightPx: plan.captureHeightPx,
        dpr: metrics.dpr,
        dprNeutralized: dsfNeutralized,
        maxDim: MAX_SCREENSHOT_DIM,
        filePath,
      },
    };
  } finally {
    if (dsfNeutralized) {
      try {
        await client.send("Emulation.clearDeviceMetricsOverride");
      } catch {
        /* ok — restore best-effort */
      }
    }
  }
}
