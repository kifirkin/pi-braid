// Pure HUD / ROI extractors: luma statistics, named color fractions, bar fill
// ratios and a deterministic bitmap-font digit reader. No native deps.

import { toLuma } from "./tile-grid.mjs";

function normRoi(roi) {
  if (!roi || typeof roi !== "object") {
    throw new Error("hud-roi: ROI must be { data, width, height }");
  }
  const channels =
    roi.channels ??
    (roi.data && roi.data.length === roi.width * roi.height * 3
      ? 3
      : roi.data && roi.data.length === roi.width * roi.height * 4
        ? 4
        : 1);
  return { data: roi.data, width: roi.width, height: roi.height, channels };
}

/** Mean luma of a ROI buffer (0..255). */
export function meanLuma(roi) {
  const l = toLuma(normRoi(roi));
  let sum = 0;
  for (let i = 0; i < l.data.length; i++) sum += l.data[i];
  return l.data.length ? sum / l.data.length : 0;
}

/** Standard deviation of luma in a ROI buffer. */
export function stdLuma(roi) {
  const l = toLuma(normRoi(roi));
  if (!l.data.length) return 0;
  let sum = 0;
  let sumSq = 0;
  for (let i = 0; i < l.data.length; i++) {
    const v = l.data[i];
    sum += v;
    sumSq += v * v;
  }
  const mean = sum / l.data.length;
  return Math.sqrt(Math.max(0, sumSq / l.data.length - mean * mean));
}

/** Named RGB color-band predicates with tolerance-bounded matching. */
export const COLOR_BANDS = {
  black: (r, g, b) => r < 40 && g < 40 && b < 40,
  white: (r, g, b) => r > 190 && g > 190 && b > 190,
  gray: (r, g, b) =>
    Math.abs(r - g) < 24 && Math.abs(g - b) < 24 && r > 45 && r < 190,
  red: (r, g, b) => r > 120 && r > g * 1.6 && r > b * 1.6,
  green: (r, g, b) => g > 90 && g > r * 1.25 && g > b * 1.15,
  blue: (r, g, b) => b > 100 && b > r * 1.3 && b > g * 1.15,
  gold: (r, g, b) =>
    r > 150 && g > 110 && b < 110 && r >= g * 0.9 && g > b * 1.5,
  yellow: (r, g, b) => r > 170 && g > 170 && b < 120,
};

/**
 * Fraction of pixels in each named color band. Brightness tolerance is built
 * into the predicates; pass `bands` to restrict the computation.
 */
export function colorStats(roi, options = {}) {
  const buf = normRoi(roi);
  if (buf.channels < 3)
    throw new Error("hud-roi: colorStats requires an RGB/RGBA buffer");
  const names = options.bands ?? Object.keys(COLOR_BANDS);
  const counts = Object.fromEntries(names.map((n) => [n, 0]));
  const total = buf.width * buf.height || 1;
  for (let i = 0, o = 0; i < total; i++, o += buf.channels) {
    const r = buf.data[o];
    const g = buf.data[o + 1];
    const b = buf.data[o + 2];
    for (const name of names) {
      const fn = COLOR_BANDS[name];
      if (fn && fn(r, g, b)) counts[name] += 1;
    }
  }
  return Object.fromEntries(
    Object.entries(counts).map(([k, v]) => [
      k,
      Math.round((v / total) * 10000) / 10000,
    ]),
  );
}

/**
 * Fill ratio of a bar ROI. Works on luma or RGB input. A column (horizontal
 * bar) or row (vertical bar) counts as filled when its mean luma exceeds a
 * threshold derived from the roi min/max unless `threshold` is given.
 * Returns a fraction 0..1 and integer filled/empty counts.
 */
export function barFillRatio(
  roiLuma,
  width = null,
  height = null,
  options = {},
) {
  let buf;
  if (typeof roiLuma === "object" && roiLuma !== null && roiLuma.data) {
    buf = toLuma(roiLuma);
  } else {
    buf = toLuma({
      data: roiLuma,
      width,
      height,
      channels: options.channels ?? 1,
    });
  }
  const horizontal = options.horizontal !== false;
  const direction = options.direction ?? (horizontal ? "ltr" : "btt");
  const lines = horizontal ? buf.width : buf.height;
  const span = horizontal ? buf.height : buf.width;
  const means = new Array(lines).fill(0);
  for (let line = 0; line < lines; line++) {
    let sum = 0;
    for (let j = 0; j < span; j++) {
      const x = horizontal ? line : j;
      const y = horizontal ? j : line;
      sum += buf.data[y * buf.width + x];
    }
    means[line] = span ? sum / span : 0;
  }
  let min = Infinity;
  let max = -Infinity;
  for (const m of means) {
    if (m < min) min = m;
    if (m > max) max = m;
  }
  if (max - min < 1 && options.threshold === undefined) {
    const flat = max > 128 ? 1 : 0;
    return {
      ratio: flat,
      edgeRatio: flat,
      filled: flat ? lines : 0,
      empty: flat ? 0 : lines,
      threshold: Math.round(min * 100) / 100,
      means: means.map((m) => Math.round(m * 10) / 10),
    };
  }
  const threshold = options.threshold ?? (min + max) / 2;
  const inverted = options.highMeansEmpty === true;
  let filledCount = 0;
  for (const m of means) {
    const isFilled = inverted ? m <= threshold : m >= threshold;
    if (isFilled) filledCount += 1;
  }
  const forward = direction === "ltr" || direction === "ttb";
  const ordered = forward ? means : [...means].reverse();
  let run = 0;
  for (const m of ordered) {
    const isFilled = inverted ? m <= threshold : m >= threshold;
    if (!isFilled) break;
    run += 1;
  }
  return {
    ratio: Math.round((filledCount / (lines || 1)) * 10000) / 10000,
    edgeRatio: Math.round((run / (lines || 1)) * 10000) / 10000,
    filled: filledCount,
    empty: lines - filledCount,
    threshold: Math.round(threshold * 100) / 100,
    means: means.map((m) => Math.round(m * 10) / 10),
  };
}

// Clean 3x5 bitmap digits ('#' = lit pixel). Rows are 5 chars each.
export const FONT_3X5 = {
  0: ["###", "#.#", "#.#", "#.#", "###"],
  1: [".#.", "##.", ".#.", ".#.", "###"],
  2: ["###", "..#", "###", "#..", "###"],
  3: ["###", "..#", "###", "..#", "###"],
  4: ["#.#", "#.#", "###", "..#", "..#"],
  5: ["###", "#..", "###", "..#", "###"],
  6: ["###", "#..", "###", "#.#", "###"],
  7: ["###", "..#", ".#.", ".#.", ".#."],
  8: ["###", "#.#", "###", "#.#", "###"],
  9: ["###", "#.#", "###", "..#", "###"],
};

function resampleGlyph(binary, x0, y0, runW, runH, targetW, targetH) {
  const bits = new Uint8Array(targetW * targetH);
  for (let gy = 0; gy < targetH; gy++) {
    for (let gx = 0; gx < targetW; gx++) {
      const sx =
        x0 + Math.min(runW - 1, Math.floor(((gx + 0.5) * runW) / targetW));
      const sy =
        y0 + Math.min(runH - 1, Math.floor(((gy + 0.5) * runH) / targetH));
      bits[gy * targetW + gx] = binary.data[sy * binary.width + sx] ? 1 : 0;
    }
  }
  return bits;
}

function buildBitsFont(font) {
  const out = {};
  for (const [ch, rows] of Object.entries(font)) {
    const w = rows[0].length;
    const h = rows.length;
    const bits = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++)
        bits[y * w + x] = rows[y][x] === "#" || rows[y][x] === "1" ? 1 : 0;
    }
    out[ch] = { w, h, bits };
  }
  return out;
}

function glyphDistance(bits, glyph) {
  let distance = 0;
  for (let i = 0; i < bits.length; i++) {
    if (bits[i] !== glyph.bits[i]) distance += 1;
  }
  return distance;
}

export const FONT_5X7 = {
  0: ["01110", "10001", "10011", "10101", "11001", "10001", "01110"],
  1: ["00100", "01100", "00100", "00100", "00100", "00100", "01110"],
  2: ["01110", "10001", "00001", "00010", "00100", "01000", "11111"],
  3: ["11110", "00001", "00001", "01110", "00001", "00001", "11110"],
  4: ["00010", "00110", "01010", "10010", "11111", "00010", "00010"],
  5: ["11111", "10000", "11110", "00001", "00001", "10001", "01110"],
  6: ["00110", "01000", "10000", "11110", "10001", "10001", "01110"],
  7: ["11111", "00001", "00010", "00100", "01000", "01000", "01000"],
  8: ["01110", "10001", "10001", "01110", "10001", "10001", "01110"],
  9: ["01110", "10001", "10001", "01111", "00001", "00010", "01100"],
};

const FONT_W = 3;
const FONT_H = 5;
const FONT_3X5_BITS = buildBitsFont(FONT_3X5);
const FONT_5X7_BITS = buildBitsFont(FONT_5X7);

function matchGlyph(binary, x0, y0, runW, runH) {
  let best = { ch: "?", distance: Infinity, confidence: 0, font: null };
  for (const [fontName, font, tw, th] of [
    ["3x5", FONT_3X5_BITS, FONT_W, FONT_H],
    ["5x7", FONT_5X7_BITS, 5, 7],
  ]) {
    const bits = resampleGlyph(binary, x0, y0, runW, runH, tw, th);
    for (const [ch, glyph] of Object.entries(font)) {
      const distance = glyphDistance(bits, glyph);
      const confidence = 1 - distance / (tw * th);
      if (
        confidence > best.confidence ||
        (confidence === best.confidence && distance < best.distance)
      ) {
        best = { ch, distance, confidence, font: fontName };
      }
    }
  }
  return best;
}

/**
 * Read bitmap-font digits from a ROI by column-projection segmentation and
 * nearest-glyph matching against built-in 3x5 and 5x7 fonts (scaled glyphs are
 * resampled). Returns { text, digits, confidence, glyphs }.
 */
export function extractDigitsAscii(roi, options = {}) {
  const buf = toLuma(normRoi(roi));
  const { threshold = null, minConfidence = 0.7 } = options;
  let min = 255;
  let max = 0;
  for (let i = 0; i < buf.data.length; i++) {
    const v = buf.data[i];
    if (v < min) min = v;
    if (v > max) max = v;
  }
  const th =
    threshold === null || threshold === undefined ? (min + max) / 2 : threshold;
  if (max === min) {
    return { text: "", digits: null, confidence: 0, glyphs: [] };
  }
  const binary = {
    width: buf.width,
    height: buf.height,
    data: new Uint8Array(buf.width * buf.height),
  };
  for (let i = 0; i < buf.data.length; i++)
    binary.data[i] = buf.data[i] >= th ? 1 : 0;
  const activeCols = new Array(buf.width).fill(false);
  for (let x = 0; x < buf.width; x++) {
    for (let y = 0; y < buf.height; y++) {
      if (binary.data[y * buf.width + x]) {
        activeCols[x] = true;
        break;
      }
    }
  }
  const runs = [];
  let start = -1;
  for (let x = 0; x <= buf.width; x++) {
    const active = x < buf.width && activeCols[x];
    if (active && start < 0) start = x;
    if (!active && start >= 0) {
      runs.push([start, x - start]);
      start = -1;
    }
  }
  const glyphs = [];
  let text = "";
  for (const [x0, runW] of runs) {
    if (runW < 1) continue;
    let y0 = buf.height;
    let y1 = -1;
    for (let x = x0; x < x0 + runW; x++) {
      for (let y = 0; y < buf.height; y++) {
        if (binary.data[y * buf.width + x]) {
          if (y < y0) y0 = y;
          if (y > y1) y1 = y;
        }
      }
    }
    if (y1 < y0) continue;
    const runH = y1 - y0 + 1;
    // A single narrow vertical stroke is the bitmap "1" in several DOS HUD
    // fonts; resampling it to a 5x7 serif glyph would distort the match.
    const match =
      runW <= 2 && runH >= 4
        ? { ch: "1", confidence: 0.9, font: "stroke" }
        : matchGlyph(binary, x0, y0, runW, runH);
    const ch = match.confidence >= minConfidence ? match.ch : "?";
    text += ch;
    glyphs.push({
      x: x0,
      width: runW,
      y: y0,
      height: runH,
      char: ch,
      confidence: Math.round(match.confidence * 1000) / 1000,
      font: match.font,
    });
  }
  const known = glyphs.filter((g) => g.char !== "?");
  const confidence = glyphs.length
    ? glyphs.reduce((sum, g) => sum + g.confidence, 0) / glyphs.length
    : 0;
  return {
    text,
    digits:
      known.length === glyphs.length && glyphs.length > 0 ? Number(text) : null,
    confidence: Math.round(confidence * 1000) / 1000,
    glyphs,
  };
}

/** Standard 5x7 bitmap text renderer used by tests and synthetic fixtures. */

/** Render text with FONT_5X7 into a 1-pixel-per-bit luma ROI (lit=255). */
export function renderBitmapText(text, options = {}) {
  const scale = options.scale ?? 1;
  const gap = options.gap ?? 1;
  const glyphs = [...String(text)].map((ch) => FONT_5X7[ch]).filter(Boolean);
  const width = Math.max(
    1,
    glyphs.reduce((sum, g) => sum + (g[0].length + gap) * scale, 0) -
      gap * scale,
  );
  const height = 7 * scale;
  const data = new Uint8Array(width * height);
  let cursorX = 0;
  for (const glyph of glyphs) {
    for (let y = 0; y < 7; y++) {
      for (let x = 0; x < 5; x++) {
        if (glyph[y][x] !== "1") continue;
        for (let dy = 0; dy < scale; dy++) {
          for (let dx = 0; dx < scale; dx++) {
            const px = cursorX + x * scale + dx;
            const py = y * scale + dy;
            if (px < width && py < height) data[py * width + px] = 255;
          }
        }
      }
    }
    cursorX += (5 + gap) * scale;
  }
  return { data, width, height, channels: 1 };
}
