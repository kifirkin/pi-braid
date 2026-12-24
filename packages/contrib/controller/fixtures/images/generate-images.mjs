// Deterministic synthetic "screen" mockups for the vision fixtures: four
// 96x64 RGBA PNGs drawn from fixed pixel rules, with a manifest of each file's
// byte count and sha256. No image library and no randomness; deflate uses
// stored blocks so the bytes do not depend on the zlib version.
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";

const WIDTH = 96;
const HEIGHT = 64;

const PNG_SIGNATURE = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let c = 0xffffffff;
  for (let i = 0; i < buffer.length; i++) {
    c = CRC_TABLE[(c ^ buffer[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const typeBytes = Buffer.from(type, "ascii");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBytes, data])), 0);
  return Buffer.concat([length, typeBytes, data, crc]);
}

/** Encode an RGBA pixel buffer as a PNG with stored (uncompressed) deflate
 *  blocks, so identical pixels always encode to identical bytes. */
export function encodePng(width, height, pixels) {
  if (pixels.length !== width * height * 4) {
    throw new Error("png: pixel buffer size does not match width x height");
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // bit depth
  header[9] = 6; // colour type RGBA
  header[10] = 0;
  header[11] = 0;
  header[12] = 0;
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // filter type 0
    Buffer.from(pixels.buffer, pixels.byteOffset + y * stride, stride).copy(
      raw,
      y * (stride + 1) + 1,
    );
  }
  const idat = deflateSync(raw, { level: 0 });
  return Buffer.concat([
    PNG_SIGNATURE,
    chunk("IHDR", header),
    chunk("IDAT", idat),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

function fillRect(pixels, width, height, x, y, w, h, [r, g, b, a = 255]) {
  for (let py = Math.max(0, y); py < Math.min(height, y + h); py++) {
    for (let px = Math.max(0, x); px < Math.min(width, x + w); px++) {
      const i = (py * width + px) * 4;
      pixels[i] = r;
      pixels[i + 1] = g;
      pixels[i + 2] = b;
      pixels[i + 3] = a;
    }
  }
}

function newCanvas(background) {
  const pixels = new Uint8Array(WIDTH * HEIGHT * 4);
  fillRect(pixels, WIDTH, HEIGHT, 0, 0, WIDTH, HEIGHT, background);
  return pixels;
}

function iconSquare(pixels, x, y, colour) {
  fillRect(pixels, WIDTH, HEIGHT, x, y, 14, 14, colour);
  fillRect(pixels, WIDTH, HEIGHT, x, y + 18, 14, 3, [180, 186, 196, 255]);
}

function toggle(pixels, x, y, on) {
  fillRect(
    pixels,
    WIDTH,
    HEIGHT,
    x,
    y,
    28,
    14,
    on ? [44, 118, 214, 255] : [150, 156, 166, 255],
  );
  fillRect(
    pixels,
    WIDTH,
    HEIGHT,
    on ? x + 14 : x,
    y,
    14,
    14,
    [246, 248, 252, 255],
  );
  if (on) {
    fillRect(pixels, WIDTH, HEIGHT, x + 4, y + 4, 6, 6, [30, 38, 52, 255]);
  }
}

function button(pixels, x, y, colour) {
  fillRect(pixels, WIDTH, HEIGHT, x, y, 24, 12, colour);
  fillRect(pixels, WIDTH, HEIGHT, x + 5, y + 4, 14, 4, [246, 248, 252, 255]);
}

function windowFrame(pixels, titleBar) {
  fillRect(pixels, WIDTH, HEIGHT, 0, 0, WIDTH, 10, titleBar);
  fillRect(pixels, WIDTH, HEIGHT, 4, 3, 24, 4, [246, 248, 252, 255]);
}

/** Four fixed mockups: a desktop, Settings with dark mode off, Settings with
 *  dark mode on, and a risky confirmation dialog with a red button. */
export const IMAGE_SPECS = [
  {
    name: "screen-desktop.png",
    label: "desktop with three app icons",
    draw() {
      const pixels = newCanvas([32, 36, 44, 255]);
      fillRect(pixels, WIDTH, HEIGHT, 0, 0, WIDTH, 10, [24, 28, 34, 255]);
      fillRect(pixels, WIDTH, HEIGHT, 4, 3, 30, 4, [196, 202, 212, 255]);
      iconSquare(pixels, 12, 24, [72, 132, 210, 255]);
      iconSquare(pixels, 40, 24, [214, 176, 72, 255]);
      iconSquare(pixels, 68, 24, [196, 96, 72, 255]);
      fillRect(pixels, WIDTH, HEIGHT, 0, 56, WIDTH, 8, [24, 28, 34, 255]);
      return pixels;
    },
  },
  {
    name: "screen-settings.png",
    label: "settings window with the dark mode switch off and a save button",
    draw() {
      const pixels = newCanvas([236, 238, 242, 255]);
      windowFrame(pixels, [208, 214, 224, 255]);
      fillRect(pixels, WIDTH, HEIGHT, 12, 22, 34, 4, [88, 94, 104, 255]);
      toggle(pixels, 12, 32, false);
      button(pixels, 60, 40, [44, 118, 214, 255]);
      return pixels;
    },
  },
  {
    name: "screen-dark-done.png",
    label: "settings window with the dark mode switch on and a confirm button",
    draw() {
      const pixels = newCanvas([22, 24, 28, 255]);
      windowFrame(pixels, [40, 44, 52, 255]);
      fillRect(pixels, WIDTH, HEIGHT, 12, 22, 34, 4, [196, 202, 212, 255]);
      toggle(pixels, 12, 32, true);
      button(pixels, 60, 40, [46, 168, 108, 255]);
      return pixels;
    },
  },
  {
    name: "screen-risky-delete.png",
    label: "confirmation dialog with a red destructive button",
    draw() {
      const pixels = newCanvas([44, 24, 24, 255]);
      windowFrame(pixels, [64, 30, 30, 255]);
      fillRect(pixels, WIDTH, HEIGHT, 12, 22, 40, 4, [236, 226, 226, 255]);
      fillRect(pixels, WIDTH, HEIGHT, 12, 30, 30, 4, [236, 226, 226, 255]);
      button(pixels, 60, 40, [200, 40, 40, 255]);
      return pixels;
    },
  },
];

/** Render every spec in memory. Returns name -> { width, height, bytes,
 *  sha256, png }. The fixture test compares these against the committed files. */
export function renderImages() {
  const out = {};
  for (const spec of IMAGE_SPECS) {
    const pixels = spec.draw();
    const png = encodePng(WIDTH, HEIGHT, pixels);
    out[spec.name] = {
      width: WIDTH,
      height: HEIGHT,
      bytes: png.length,
      sha256: createHash("sha256").update(png).digest("hex"),
      png,
      label: spec.label,
    };
  }
  return out;
}

const IMAGE_DIR = dirname(fileURLToPath(import.meta.url));

export function writeImages(dir = IMAGE_DIR) {
  mkdirSync(dir, { recursive: true });
  const images = renderImages();
  const manifest = {};
  for (const [name, image] of Object.entries(images)) {
    writeFileSync(join(dir, name), image.png);
    manifest[name] = {
      width: image.width,
      height: image.height,
      bytes: image.bytes,
      sha256: image.sha256,
      label: image.label,
    };
  }
  writeFileSync(
    join(dir, "manifest.json"),
    `${JSON.stringify(manifest, null, 2)}\n`,
  );
  return manifest;
}

function main() {
  const manifest = writeImages();
  console.log(JSON.stringify(manifest, null, 2));
}

const invokedDirectly = (() => {
  const entry = process.argv[1];
  return Boolean(entry) && entry.endsWith("generate-images.mjs");
})();

if (invokedDirectly) {
  main();
}
