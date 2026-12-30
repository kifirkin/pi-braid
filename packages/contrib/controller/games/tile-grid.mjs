// Pure pixel/grid perception core for game profiles.
// Operates on plain buffers { data, width, height, channels? } with no native
// dependencies so every helper runs on Linux CI as well as macOS.
//
// Coordinate convention: buffers are row-major, top-left origin. `channels`
// defaults to 1 (luma) or 3/4 (RGB/RGBA). Tile origin values are in buffer
// pixels; descriptors are JSON-serializable.

export const DEFAULT_TILE_SIZE = 16;

function assertBuffer(buf, name = "buffer") {
  if (!buf || typeof buf !== "object") {
    throw new Error(`tile-grid: ${name} must be { data, width, height }`);
  }
  const { data, width, height } = buf;
  const channels =
    buf.channels ?? (data && data.length === width * height * 3 ? 3 : 1);
  if (!data || typeof data.length !== "number" || data.length < 0) {
    throw new Error(`tile-grid: ${name}.data must be an array-like buffer`);
  }
  if (
    !Number.isInteger(width) ||
    width <= 0 ||
    !Number.isInteger(height) ||
    height <= 0
  ) {
    throw new Error(
      `tile-grid: ${name} needs positive integer width and height`,
    );
  }
  if (![1, 3, 4].includes(channels)) {
    throw new Error(`tile-grid: ${name}.channels must be 1, 3 or 4`);
  }
  if (data.length < width * height * channels) {
    throw new Error(
      `tile-grid: ${name}.data is shorter than width*height*channels`,
    );
  }
  return { data, width, height, channels };
}

/** Convert any supported buffer to a 1-channel luma Uint8Array buffer. */
export function toLuma(buf) {
  const { data, width, height, channels } = assertBuffer(buf);
  if (channels === 1) {
    const out = data instanceof Uint8Array ? data : Uint8Array.from(data);
    return { data: out, width, height, channels: 1 };
  }
  const out = new Uint8Array(width * height);
  for (let i = 0, o = 0; i < out.length; i++, o += channels) {
    const r = data[o];
    const g = data[o + 1];
    const b = data[o + 2];
    out[i] = Math.round((r * 299 + g * 587 + b * 114) / 1000);
  }
  return { data: out, width, height, channels: 1 };
}

/** Extract one tile sub-buffer from a frame buffer. */
export function sliceTile(
  buf,
  tileW,
  tileH,
  col,
  row,
  originX = 0,
  originY = 0,
) {
  const frame = assertBuffer(buf, "frame");
  const tw = Math.max(1, Math.floor(tileW));
  const th = Math.max(1, Math.floor(tileH));
  const x0 = Math.floor(originX) + col * tw;
  const y0 = Math.floor(originY) + row * th;
  const data = new Uint8Array(tw * th * frame.channels);
  for (let y = 0; y < th; y++) {
    const sy = y0 + y;
    for (let x = 0; x < tw; x++) {
      const sx = x0 + x;
      const so = (sy * frame.width + sx) * frame.channels;
      const doff = (y * tw + x) * frame.channels;
      if (sy < 0 || sy >= frame.height || sx < 0 || sx >= frame.width) {
        for (let c = 0; c < frame.channels; c++) data[doff + c] = 0;
      } else {
        for (let c = 0; c < frame.channels; c++)
          data[doff + c] = frame.data[so + c];
      }
    }
  }
  return { data, width: tw, height: th, channels: frame.channels, col, row };
}

/** Popcount of a byte. */
export function popcount8(value) {
  let v = value & 0xff;
  let count = 0;
  while (v) {
    v &= v - 1;
    count += 1;
  }
  return count;
}

/** Hamming distance between two equal-length byte arrays (or hex strings). */
export function hammingBits(a, b) {
  const left = typeof a === "string" ? hexToBytes(a) : a;
  const right = typeof b === "string" ? hexToBytes(b) : b;
  if (!left || !right)
    throw new Error("tile-grid: hammingBits needs byte arrays or hex");
  const n = Math.min(left.length, right.length);
  let distance = 0;
  for (let i = 0; i < n; i++) distance += popcount8(left[i] ^ right[i]);
  distance += Math.abs(left.length - right.length) * 8;
  return distance;
}

export function bytesToHex(bytes) {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

export function hexToBytes(hex) {
  const clean = String(hex ?? "").trim();
  if (clean.length % 2 !== 0 || /[^0-9a-f]/i.test(clean)) {
    throw new Error("tile-grid: invalid hex bitmap");
  }
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

/**
 * Pack a tile into a 1-bit bitmap using an adaptive threshold (mean luma when
 * threshold is omitted). Bright pixels become 1 bits, MSB first. The output is
 * lighting-stable: scaling brightness preserves the same sign pattern while
 * exact RGB hashes would not.
 */
export function packBitsGray(tile, threshold = null) {
  const { data, width, height } =
    typeof tile === "object" && tile.data
      ? { ...tile, ...toLuma(tile) }
      : (() => {
          throw new Error("tile-grid: packBitsGray expects a tile buffer");
        })();
  const n = width * height;
  let th = threshold;
  if (th === null || th === undefined) {
    let sum = 0;
    for (let i = 0; i < n; i++) sum += data[i];
    th = sum / n;
  }
  const bytes = new Uint8Array(Math.ceil(n / 8));
  for (let i = 0; i < n; i++) {
    if (data[i] > th) bytes[i >> 3] |= 1 << (7 - (i & 7));
  }
  return bytes;
}

/** 16-bin normalized luma histogram (fractions sum to 1). */
export function lumaHistogram(luma, bins = 16) {
  const { data } = assertBuffer(luma, "luma");
  const hist = new Array(bins).fill(0);
  for (let i = 0; i < data.length; i++) {
    const bin = Math.min(bins - 1, Math.floor((data[i] / 256) * bins));
    hist[bin] += 1;
  }
  const total = data.length || 1;
  return hist.map((v) => v / total);
}

function tileDescriptor(frame, col, row, geom) {
  const {
    originX = 0,
    originY = 0,
    tileW = DEFAULT_TILE_SIZE,
    tileH = DEFAULT_TILE_SIZE,
  } = geom;
  const tile = sliceTile(frame, tileW, tileH, col, row, originX, originY);
  const luma = toLuma(tile);
  let sum = 0;
  let sumSq = 0;
  for (let i = 0; i < luma.data.length; i++) {
    const v = luma.data[i];
    sum += v;
    sumSq += v * v;
  }
  const n = luma.data.length || 1;
  const mean = sum / n;
  const variance = Math.max(0, sumSq / n - mean * mean);
  const bits = packBitsGray(luma);
  return {
    col,
    row,
    meanLuma: round2(mean),
    variance: round2(variance),
    hist16: lumaHistogram(luma).map((v) => round4(v)),
    bitsHex: bytesToHex(bits),
  };
}

function round2(v) {
  return Math.round(v * 100) / 100;
}
function round4(v) {
  return Math.round(v * 10000) / 10000;
}

/** Extract descriptors for every tile in a rectangular grid. */
export function extractTileGrid(frameBuf, options = {}) {
  const frame = assertBuffer(frameBuf, "frame");
  const {
    originX = 0,
    originY = 0,
    cols,
    rows,
    tileW = DEFAULT_TILE_SIZE,
    tileH = DEFAULT_TILE_SIZE,
  } = options;
  const c =
    Number.isInteger(cols) && cols > 0
      ? cols
      : Math.floor((frame.width - originX) / tileW);
  const r =
    Number.isInteger(rows) && rows > 0
      ? rows
      : Math.floor((frame.height - originY) / tileH);
  const tiles = [];
  for (let row = 0; row < r; row++) {
    for (let col = 0; col < c; col++) {
      tiles.push(
        tileDescriptor(frame, col, row, { originX, originY, tileW, tileH }),
      );
    }
  }
  return {
    cols: c,
    rows: r,
    tileW,
    tileH,
    originX,
    originY,
    tileCount: tiles.length,
    tiles,
  };
}

function histDistance(a, b) {
  const n = Math.min(a.length, b.length);
  let sum = 0;
  for (let i = 0; i < n; i++) sum += Math.abs(a[i] - b[i]);
  return sum;
}

/**
 * Classify a tile descriptor against templates by bit-hamming distance
 * (preferred) with histogram L1 fallback. Returns an honest `unknown` when the
 * best score falls under `minScore` or the margin between first and second
 * candidates falls under `minMargin`.
 */
export function classifyTile(desc, templates, options = {}) {
  const minScore = options.minScore ?? 0.55;
  const minMargin = options.minMargin ?? 0.04;
  if (!desc || !Array.isArray(templates) || templates.length === 0) {
    return { className: "unknown", score: 0, margin: 0 };
  }
  const useBits = typeof desc.bitsHex === "string";
  const ranked = [];
  for (const tpl of templates) {
    if (!tpl || typeof tpl.className !== "string") continue;
    let score;
    if (
      useBits &&
      typeof tpl.bitsHex === "string" &&
      tpl.bitsHex.length === desc.bitsHex.length
    ) {
      const bits = desc.bitsHex.length * 4;
      const distance = hammingBits(desc.bitsHex, tpl.bitsHex);
      score = 1 - distance / Math.max(1, bits);
    } else if (Array.isArray(desc.hist16) && Array.isArray(tpl.hist16)) {
      score = Math.max(0, 1 - histDistance(desc.hist16, tpl.hist16) / 2);
    } else {
      continue;
    }
    ranked.push({ className: tpl.className, score });
  }
  if (ranked.length === 0) return { className: "unknown", score: 0, margin: 0 };
  ranked.sort((a, b) => b.score - a.score);
  const best = ranked[0];
  const second = ranked[1]?.score ?? 0;
  const margin = best.score - second;
  if (best.score < minScore || (ranked.length > 1 && margin < minMargin)) {
    return {
      className: "unknown",
      score: round4(best.score),
      margin: round4(margin),
      bestCandidate: best.className,
    };
  }
  return {
    className: best.className,
    score: round4(best.score),
    margin: round4(margin),
  };
}

const ASCII_RAMP = [".", ":", "+", "#", "@"];

/**
 * Compact ASCII luma map for a region (or full frame) partitioned into
 * cols x rows cells. Useful for token-cheap VLM state summaries.
 */
export function quantizeLumaAscii(frameBuf, options = {}) {
  const luma = toLuma(frameBuf);
  const {
    cols = 32,
    rows = 16,
    originX = 0,
    originY = 0,
    width = luma.width - originX,
    height = luma.height - originY,
  } = options;
  const cellW = width / cols;
  const cellH = height / rows;
  const lines = [];
  for (let r = 0; r < rows; r++) {
    let line = "";
    for (let c = 0; c < cols; c++) {
      const x0 = Math.floor(originX + c * cellW);
      const x1 = Math.max(x0 + 1, Math.floor(originX + (c + 1) * cellW));
      const y0 = Math.floor(originY + r * cellH);
      const y1 = Math.max(y0 + 1, Math.floor(originY + (r + 1) * cellH));
      let sum = 0;
      let count = 0;
      for (let y = y0; y < y1 && y < luma.height; y++) {
        for (let x = x0; x < x1 && x < luma.width; x++) {
          sum += luma.data[y * luma.width + x];
          count += 1;
        }
      }
      const mean = count ? sum / count : 0;
      const idx = Math.min(
        ASCII_RAMP.length - 1,
        Math.floor((mean / 256) * ASCII_RAMP.length),
      );
      line += ASCII_RAMP[idx];
    }
    lines.push(line);
  }
  return lines.join("\n");
}

/**
 * Compare two frame buffers cell by cell and return changed tile cells.
 * A cell is changed when mean absolute luma difference exceeds threshold.
 */
export function diffRects(prevBuf, nextBuf, options = {}) {
  const prev = toLuma(prevBuf);
  const next = toLuma(nextBuf);
  if (prev.width !== next.width || prev.height !== next.height) {
    throw new Error(
      "tile-grid: diffRects requires buffers of equal dimensions",
    );
  }
  const {
    tileW = DEFAULT_TILE_SIZE,
    tileH = DEFAULT_TILE_SIZE,
    threshold = 8,
    originX = 0,
    originY = 0,
  } = options;
  const cols = Math.floor((prev.width - originX) / tileW);
  const rows = Math.floor((prev.height - originY) / tileH);
  const changed = [];
  for (let row = 0; row < rows; row++) {
    for (let col = 0; col < cols; col++) {
      let sum = 0;
      let count = 0;
      for (let y = 0; y < tileH; y++) {
        const sy = originY + row * tileH + y;
        if (sy >= prev.height) break;
        for (let x = 0; x < tileW; x++) {
          const sx = originX + col * tileW + x;
          if (sx >= prev.width) break;
          const idx = sy * prev.width + sx;
          sum += Math.abs(prev.data[idx] - next.data[idx]);
          count += 1;
        }
      }
      const meanDiff = count ? sum / count : 0;
      if (meanDiff > threshold) {
        changed.push({
          col,
          row,
          x: originX + col * tileW,
          y: originY + row * tileH,
          w: tileW,
          h: tileH,
          meanDiff: round2(meanDiff),
        });
      }
    }
  }
  return changed;
}

/**
 * Find the tile grid phase that minimizes the number of distinct tile bitmaps.
 * Game viewports that soft-scroll in pixel steps can shift the phase between
 * frames; callers use this to recover the current origin before extracting.
 */
export function detectGridOrigin(frameBuf, options = {}) {
  const frame = assertBuffer(frameBuf, "frame");
  const {
    tileW = DEFAULT_TILE_SIZE,
    tileH = DEFAULT_TILE_SIZE,
    cols = Math.floor(frame.width / tileW),
    rows = Math.floor(frame.height / tileH),
  } = options;
  const maxX = Math.max(0, Math.min(tileW - 1, frame.width - cols * tileW));
  const maxY = Math.max(0, Math.min(tileH - 1, frame.height - rows * tileH));
  // Sampling keeps phase search O(offsets * 16 tiles) instead of all tiles,
  // which matters for live 10 Hz perception loops.
  const sampleCols = Math.min(cols, 4);
  const sampleRows = Math.min(rows, 4);
  const colIndexes = Array.from({ length: sampleCols }, (_, i) =>
    sampleCols === cols
      ? i
      : Math.round((i * (cols - 1)) / Math.max(1, sampleCols - 1)),
  );
  const rowIndexes = Array.from({ length: sampleRows }, (_, i) =>
    sampleRows === rows
      ? i
      : Math.round((i * (rows - 1)) / Math.max(1, sampleRows - 1)),
  );
  let best = null;
  for (let oy = 0; oy <= maxY; oy++) {
    for (let ox = 0; ox <= maxX; ox++) {
      const seen = new Set();
      for (const r of rowIndexes) {
        for (const c of colIndexes) {
          const tile = sliceTile(frame, tileW, tileH, c, r, ox, oy);
          const bits = packBitsGray(toLuma(tile));
          seen.add(bytesToHex(bits));
        }
      }
      const score = seen.size;
      if (!best || score < best.uniqueTiles) {
        best = { originX: ox, originY: oy, uniqueTiles: score };
      }
    }
  }
  return best ?? { originX: 0, originY: 0, uniqueTiles: 0 };
}
