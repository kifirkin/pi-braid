/**
 * Readability, semantics, media and best-effort motion/focus metadata for one
 * snapshot. Split from measure.ts to keep each audit module within bounds.
 */

import { hasText, isRendered, parsePx, round2, snippet } from "./helpers.js";
import type {
  ClippedTextFinding,
  ControlsReport,
  FontLoadFinding,
  HeadingEntry,
  MediaFinding,
  MediaReport,
  ReducedMotionReport,
  Snapshot,
  TinyTextFinding,
  UnlabeledControl,
} from "./types.js";

export interface SnapshotFindings {
  tinyText: TinyTextFinding[];
  clippedText: ClippedTextFinding[];
  headings: HeadingEntry[];
  missingH1: boolean;
  controls: ControlsReport;
  unlabeledControls: UnlabeledControl[];
  media: MediaReport;
  reducedMotion: ReducedMotionReport;
  focus: { focusVisibleRules: number | null };
  fontLoads: FontLoadFinding[];
}

export function measureSnapshotFindings(
  snapshot: Snapshot,
  minimumFontPx: number,
): SnapshotFindings {
  const nodes = snapshot.nodes;

  // Readability: visible text below the minimum size.
  const tinyText: TinyTextFinding[] = [];
  for (const node of nodes) {
    if (!isRendered(node) || !hasText(node)) continue;
    const size = parsePx(node.style.fontSize);
    if (size === null || size >= minimumFontPx) continue;
    tinyText.push({
      path: node.path,
      text: snippet(node.text.trim()),
      fontSizePx: round2(size),
    });
  }
  tinyText.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  // Clipped text: a text-bearing box whose content scrolls wider than its box.
  const clippedText: ClippedTextFinding[] = [];
  for (const node of nodes) {
    if (!isRendered(node) || !hasText(node)) continue;
    if (node.clientWidth <= 0) continue;
    if (node.scrollWidth <= node.clientWidth + 1) continue;
    clippedText.push({
      path: node.path,
      text: snippet(node.text.trim()),
      scrollWidth: node.scrollWidth,
      clientWidth: node.clientWidth,
    });
  }
  clippedText.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  // Semantics: heading outline, missing h1, controls with no accessible name.
  const headings: HeadingEntry[] = [];
  for (const node of nodes) {
    const match = /^h([1-6])$/.exec(node.tag);
    if (match === null || !isRendered(node)) continue;
    const text = (
      node.text.trim() !== "" ? node.text : (node.textContent ?? "")
    )
      .replace(/\s+/g, " ")
      .trim();
    headings.push({
      level: Number(match[1]),
      tag: node.tag,
      text,
      path: node.path,
    });
  }
  const missingH1 = !headings.some((heading) => heading.level === 1);

  const unlabeledControls: UnlabeledControl[] = [];
  let controlTotal = 0;
  let controlLabeled = 0;
  for (const node of nodes) {
    if (!node.interactive || !isRendered(node)) continue;
    controlTotal += 1;
    if (node.accessibleName === undefined) {
      // Older snapshots did not record accessible names: count only what text
      // proves rather than flagging unknown controls.
      if (node.text.trim() !== "") controlLabeled += 1;
      continue;
    }
    if (node.accessibleName.trim() === "") {
      unlabeledControls.push({ path: node.path, tag: node.tag });
    } else {
      controlLabeled += 1;
    }
  }
  unlabeledControls.sort((a, b) =>
    a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
  );
  const controls: ControlsReport = {
    total: controlTotal,
    labeled: controlLabeled,
    unlabeled: unlabeledControls.length,
  };

  // Media: images need alt and must load; videos need poster and controls.
  const mediaFindings: MediaFinding[] = [];
  let imageCount = 0;
  let videoCount = 0;
  for (const node of nodes) {
    if (!node.media) continue;
    const media = node.media;
    if (media.kind === "image") {
      imageCount += 1;
      const issues: MediaFinding["issues"] = [];
      if (media.hasAlt === false) issues.push("missing-alt");
      if (media.broken === true) issues.push("broken");
      if (issues.length > 0) {
        mediaFindings.push({
          path: node.path,
          kind: "image",
          issues,
        });
      }
    } else {
      videoCount += 1;
      const issues: MediaFinding["issues"] = [];
      if (media.hasPoster === false) issues.push("missing-poster");
      if (media.hasControls === false) issues.push("missing-controls");
      if (issues.length > 0) {
        mediaFindings.push({
          path: node.path,
          kind: "video",
          issues,
        });
      }
    }
  }
  mediaFindings.sort((a, b) =>
    a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
  );
  const media: MediaReport = {
    images: imageCount,
    videos: videoCount,
    findings: mediaFindings,
  };

  // Motion and static focus-rule metadata, only when the snapshot carries it.
  const recordedMotion = snapshot.reducedMotion;
  const reducedMotion: ReducedMotionReport = {
    supported: recordedMotion?.supported ?? null,
    prefersReducedMotion: recordedMotion?.prefersReducedMotion ?? null,
    activeAnimationCount: recordedMotion?.activeAnimationCount ?? null,
    definesReducedMotion: recordedMotion?.definesReducedMotion ?? null,
    finding:
      recordedMotion !== undefined &&
      recordedMotion.activeAnimationCount > 0 &&
      recordedMotion.definesReducedMotion === false,
  };
  const focus = {
    focusVisibleRules: snapshot.focus?.focusVisibleRules ?? null,
  };

  const fontLoads: FontLoadFinding[] = Object.entries(snapshot.fontChecks ?? {})
    .map(([family, loaded]) => ({ family, loaded }))
    .sort((a, b) => (a.family < b.family ? -1 : a.family > b.family ? 1 : 0));

  return {
    tinyText,
    clippedText,
    headings,
    missingH1,
    controls,
    unlabeledControls,
    media,
    reducedMotion,
    focus,
    fontLoads,
  };
}
