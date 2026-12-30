import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import {
  bytesToHex,
  classifyTile,
  detectGridOrigin,
  diffRects,
  extractTileGrid,
  hexToBytes,
  packBitsGray,
  quantizeLumaAscii,
  sliceTile,
  toLuma,
} from "../games/tile-grid.mjs";
import {
  barFillRatio,
  colorStats,
  extractDigitsAscii,
  meanLuma,
  renderBitmapText,
  stdLuma,
} from "../games/hud-roi.mjs";
import {
  PROFILE_IDS,
  getProfile,
  imageToNativePoint,
  listProfiles,
  nativeToImagePoint,
  resolveLaunch,
} from "../games/profiles.mjs";

const TEMPLATE_URL = new URL(
  "../games/data/supaplex-tiles.json",
  import.meta.url,
);

function tileBuffer(pattern, size = 16) {
  // pattern: function (x, y) -> 0..255
  const data = new Uint8Array(size * size);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) data[y * size + x] = pattern(x, y);
  }
  return { data, width: size, height: size, channels: 1 };
}

function buildFrame(tiles, cols, rows) {
  const width = cols * 16;
  const height = rows * 16;
  const data = new Uint8Array(width * height);
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const tile = tiles[r * cols + c];
      for (let y = 0; y < 16; y++) {
        for (let x = 0; x < 16; x++) {
          data[(r * 16 + y) * width + (c * 16 + x)] = tile.data[y * 16 + x];
        }
      }
    }
  }
  return { data, width, height, channels: 1 };
}

const basePattern = (x, y) => ((x * 3 + y * 5) % 7 < 3 ? 40 : 190);
const wallPattern = (x, y) => (x < 8 && y < 8 ? 220 : 20);
const crystalPattern = (x, y) =>
  Math.abs(x - 8) + Math.abs(y - 8) < 5 ? 240 : 15;
const novelPattern = (x, y) => ((x + y) % 2 === 0 ? 220 : 25);

test("tile-grid toLuma converts RGB buffers and preserves luma buffers", () => {
  const rgb = {
    data: new Uint8Array([255, 0, 0, 0, 255, 0]),
    width: 2,
    height: 1,
    channels: 3,
  };
  const luma = toLuma(rgb);
  assert.equal(luma.width, 2);
  assert.equal(luma.data[0], Math.round((255 * 299) / 1000));
  assert.equal(luma.data[1], Math.round((255 * 587) / 1000));
  const existing = {
    data: new Uint8Array([1, 2, 3, 4]),
    width: 2,
    height: 2,
    channels: 1,
  };
  assert.equal(toLuma(existing).data, existing.data);
});

test("tile-grid sliceTile returns the requested sub-buffer and zero pads out of bounds", () => {
  const frame = buildFrame(
    [basePattern, wallPattern].map((p) => tileBuffer(p)),
    2,
    1,
  );
  const tile = sliceTile(frame, 16, 16, 1, 0);
  assert.equal(tile.width, 16);
  assert.equal(tile.height, 16);
  assert.equal(tile.data[0], wallPattern(0, 0));
  const padded = sliceTile(frame, 16, 16, 5, 0);
  assert.equal(padded.data[0], 0);
});

test("packBitsGray is brightness stable and hex round-trips", () => {
  const tile = tileBuffer(basePattern);
  const bits = packBitsGray(tile);
  const scaled = tileBuffer((x, y) => Math.min(255, basePattern(x, y) * 1.3));
  assert.equal(bytesToHex(packBitsGray(scaled)), bytesToHex(bits));
  assert.deepEqual(hexToBytes(bytesToHex(bits)), bits);
  const uniform = packBitsGray(tileBuffer(() => 0));
  assert.equal(bytesToHex(uniform), "0".repeat(64));
});

test("extractTileGrid + classifyTile classify synthetic dirt/wall/crystal and return unknown on novel pattern", () => {
  const templates = [
    {
      className: "base",
      bitsHex: bytesToHex(packBitsGray(tileBuffer(basePattern))),
    },
    {
      className: "wall",
      bitsHex: bytesToHex(packBitsGray(tileBuffer(wallPattern))),
    },
    {
      className: "crystal",
      bitsHex: bytesToHex(packBitsGray(tileBuffer(crystalPattern))),
    },
  ];
  const frame = buildFrame(
    [
      tileBuffer(basePattern),
      tileBuffer(wallPattern),
      tileBuffer(crystalPattern),
      tileBuffer(novelPattern),
      tileBuffer(basePattern),
      tileBuffer(wallPattern),
    ],
    3,
    2,
  );
  const grid = extractTileGrid(frame, {
    originX: 0,
    originY: 0,
    cols: 3,
    rows: 2,
    tileW: 16,
    tileH: 16,
  });
  assert.equal(grid.tiles.length, 6);
  const classes = grid.tiles.map(
    (tile) => classifyTile(tile, templates).className,
  );
  assert.deepEqual(classes.slice(0, 3), ["base", "wall", "crystal"]);
  assert.equal(classes[3], "unknown");
  assert.deepEqual(classes.slice(4), ["base", "wall"]);
  assert.equal(grid.tiles[0].bitsHex.length, 64);
  assert.equal(grid.tiles[0].hist16.length, 16);
  // histograms exist and sum to 1
  assert.ok(
    Math.abs(grid.tiles[0].hist16.reduce((a, b) => a + b, 0) - 1) < 1e-6,
  );
});

test("classifyTile rejects ambiguous ties and empty template lists", () => {
  const tile = tileBuffer(basePattern);
  const bitsHex = bytesToHex(packBitsGray(tile));
  const ambiguous = classifyTile(
    { bitsHex, hist16: new Array(16).fill(1 / 16) },
    [
      { className: "a", bitsHex },
      { className: "b", bitsHex },
    ],
  );
  assert.equal(ambiguous.className, "unknown");
  assert.equal(classifyTile({ bitsHex }, []).className, "unknown");
});

test("diffRects reports only changed tiles", () => {
  const frameA = buildFrame(
    [
      tileBuffer(basePattern),
      tileBuffer(basePattern),
      tileBuffer(basePattern),
      tileBuffer(basePattern),
    ],
    2,
    2,
  );
  const frameB = buildFrame(
    [
      tileBuffer(basePattern),
      tileBuffer(wallPattern),
      tileBuffer(basePattern),
      tileBuffer(basePattern),
    ],
    2,
    2,
  );
  const changed = diffRects(frameA, frameB, {
    tileW: 16,
    tileH: 16,
    threshold: 8,
  });
  assert.equal(changed.length, 1);
  assert.deepEqual(
    { col: changed[0].col, row: changed[0].row },
    { col: 1, row: 0 },
  );
  assert.deepEqual(
    changed,
    diffRects(frameA, frameB, { tileW: 16, tileH: 16, threshold: 8 }),
  );
  assert.equal(diffRects(frameA, frameA).length, 0);
});

test("detectGridOrigin finds the phase with the fewest distinct tiles", () => {
  const frame = buildFrame(
    [
      tileBuffer(basePattern),
      tileBuffer(basePattern),
      tileBuffer(basePattern),
      tileBuffer(basePattern),
    ],
    2,
    2,
  );
  const shifted = {
    data: new Uint8Array(34 * 34),
    width: 34,
    height: 34,
    channels: 1,
  };
  for (let y = 0; y < 32; y++)
    for (let x = 0; x < 32; x++)
      shifted.data[(y + 2) * 34 + x + 2] = frame.data[y * 32 + x];
  const best = detectGridOrigin(shifted, {
    tileW: 16,
    tileH: 16,
    cols: 2,
    rows: 2,
  });
  assert.equal(best.originX, 2);
  assert.equal(best.originY, 2);
  assert.equal(best.uniqueTiles, 1);
});

test("quantizeLumaAscii produces requested dimensions with luma ramp characters", () => {
  const dark = {
    data: new Uint8Array(16).fill(10),
    width: 4,
    height: 4,
    channels: 1,
  };
  const bright = {
    data: new Uint8Array(16).fill(250),
    width: 4,
    height: 4,
    channels: 1,
  };
  assert.equal(quantizeLumaAscii(dark, { cols: 2, rows: 2 }), "..\n..");
  assert.equal(quantizeLumaAscii(bright, { cols: 2, rows: 2 }), "@@\n@@");
});

test("barFillRatio reads 0%, 50% and 100% synthetic bars within 5%", () => {
  function bar(fillRatio) {
    const width = 100;
    const height = 8;
    const data = new Uint8Array(width * height);
    const filledCols = Math.round(width * fillRatio);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++)
        data[y * width + x] = x < filledCols ? 220 : 30;
    }
    return { data, width, height, channels: 1 };
  }
  assert.ok(Math.abs(barFillRatio(bar(0)).ratio - 0) <= 0.05);
  assert.ok(Math.abs(barFillRatio(bar(0.5)).ratio - 0.5) <= 0.05);
  assert.ok(Math.abs(barFillRatio(bar(0.5)).edgeRatio - 0.5) <= 0.05);
  assert.ok(Math.abs(barFillRatio(bar(1)).ratio - 1) <= 0.05);
  // vertical bar filled from the bottom upwards
  const vw = 8;
  const vh = 100;
  const verticalData = new Uint8Array(vw * vh);
  for (let y = 0; y < vh; y++) {
    for (let x = 0; x < vw; x++)
      verticalData[y * vw + x] = y >= vh / 2 ? 220 : 30;
  }
  const vertical = barFillRatio(
    { data: verticalData, width: vw, height: vh, channels: 1 },
    null,
    null,
    { horizontal: false, direction: "btt" },
  );
  assert.ok(Math.abs(vertical.ratio - 0.5) <= 0.05);
  assert.ok(Math.abs(vertical.edgeRatio - 0.5) <= 0.05);
});

test("hud-roi luma stats and named color fractions", () => {
  const gray = {
    data: new Uint8Array([50, 50, 150, 150]),
    width: 2,
    height: 2,
    channels: 1,
  };
  assert.equal(meanLuma(gray), 100);
  assert.ok(Math.abs(stdLuma(gray) - 50) < 1e-6);
  const rgb = {
    data: new Uint8Array([255, 0, 0, 0, 0, 255, 255, 200, 0, 0, 0, 0]),
    width: 2,
    height: 2,
    channels: 3,
  };
  const stats = colorStats(rgb, { bands: ["red", "blue", "gold", "black"] });
  assert.equal(stats.red, 0.25);
  assert.equal(stats.blue, 0.25);
  assert.equal(stats.gold, 0.25);
  assert.equal(stats.black, 0.25);
});

test("extractDigitsAscii reads rendered bitmap text at scale 1 and 2", () => {
  assert.equal(extractDigitsAscii(renderBitmapText("019")).text, "019");
  assert.equal(extractDigitsAscii(renderBitmapText("120")).text, "120");
  assert.equal(
    extractDigitsAscii(renderBitmapText("42", { scale: 2 })).text,
    "42",
  );
  const blank = { data: new Uint8Array(20), width: 10, height: 2, channels: 1 };
  assert.equal(extractDigitsAscii(blank).text, "");
});

test("profile registry exposes valid profiles for all five games", () => {
  assert.deepEqual(PROFILE_IDS, [
    "supaplex",
    "dune2",
    "z",
    "nfs",
    "ascendancy",
  ]);
  assert.equal(listProfiles().length, 5);
  for (const id of PROFILE_IDS) {
    const profile = getProfile(id);
    assert.equal(profile.id, id);
    assert.equal(profile.processName, "dosbox-x");
    assert.ok(profile.title.length > 0);
    assert.ok(
      Array.isArray(profile.windowTitleHints) &&
        profile.windowTitleHints.length > 0,
    );
    assert.ok(
      profile.launch &&
        Array.isArray(profile.launch.autoexec) &&
        profile.launch.autoexec.length > 0,
    );
    assert.ok(profile.launch.conf && typeof profile.launch.conf === "object");
    assert.ok(
      profile.screen &&
        profile.screen.baseWidth > 0 &&
        profile.screen.baseHeight > 0,
    );
    assert.ok(profile.hud && Object.keys(profile.hud).length > 0);
    assert.ok(
      profile.controls && profile.controls.keys && profile.controls.mouse,
    );
    assert.ok(Array.isArray(profile.missions) && profile.missions.length >= 2);
    for (const mission of profile.missions) {
      assert.ok(mission.id && mission.name);
      assert.ok(
        typeof mission.goalPrompt === "string" && mission.goalPrompt.length > 0,
      );
      assert.ok(
        Array.isArray(mission.victorySignals) &&
          mission.victorySignals.length > 0,
      );
      assert.ok(
        Array.isArray(mission.lossSignals) && mission.lossSignals.length > 0,
      );
      assert.ok(
        Array.isArray(mission.strategyHints) &&
          mission.strategyHints.length > 0,
      );
      assert.ok(
        Number.isInteger(mission.budgetSteps) && mission.budgetSteps > 0,
      );
    }
    assert.ok(
      Array.isArray(profile.safetyGuards) && profile.safetyGuards.length > 0,
    );
    assert.equal(typeof profile.extractState, "function");
  }
  assert.throws(() => getProfile("no-such-game"), /unknown game profile/);
});

test("profile extractState returns compact JSON-serializable state on a blank frame", () => {
  const blank = {
    data: new Uint8Array(320 * 200 * 3),
    width: 320,
    height: 200,
    channels: 3,
  };
  for (const id of PROFILE_IDS) {
    const profile = getProfile(id);
    const state = profile.extractState(blank);
    assert.equal(state.game, id);
    assert.equal(typeof state.templatesLoaded, "boolean");
    const serialized = JSON.stringify(state);
    assert.ok(
      serialized.length < 4000,
      `${id} state should stay compact (${serialized.length})`,
    );
  }
  const supaplexState = getProfile("supaplex").extractState(blank);
  assert.equal(supaplexState.templatesLoaded, true);
});

test("resolveLaunch expands DOSBox mount without hardcoded home paths", () => {
  const profile = getProfile("supaplex");
  const launch = resolveLaunch(profile, {
    home: "/var/tmp/tester",
    dosboxRoot: "/opt/dosbox",
  });
  assert.equal(launch.binary, "dosbox-x");
  assert.equal(launch.mountDir, "/opt/dosbox/SUPLX/SUPAPLEX");
  assert.ok(launch.args.includes(`mount c ${launch.mountDir}`));
  assert.ok(launch.confContent.includes("[autoexec]"));
  assert.ok(launch.confContent.includes("spfix63.exe"));
});

test("native/window coordinate mapping round-trips Supaplex 2x retina geometry", () => {
  const profile = getProfile("supaplex");
  const capture = { imageWidth: 1280, imageHeight: 856, titleBarPx: 56 };
  const image = nativeToImagePoint(profile, { x: 8, y: 8 }, capture);
  assert.deepEqual(image, { x: 32, y: 88 });
  const native = imageToNativePoint(profile, image, capture);
  assert.ok(Math.abs(native.x - 8) < 1e-6);
  assert.ok(Math.abs(native.y - 8) < 1e-6);
  const screen = nativeToImagePoint(profile, { x: 160, y: 100 }, capture);
  assert.deepEqual(screen, { x: 640, y: 456 });
});

test("committed supaplex tile templates classify reconstructed fixtures deterministically", () => {
  const parsed = JSON.parse(readFileSync(fileURLToPath(TEMPLATE_URL), "utf8"));
  assert.equal(parsed.tileSize, 16);
  assert.ok(Array.isArray(parsed.templates) && parsed.templates.length >= 8);
  for (const tpl of parsed.templates) {
    assert.equal(typeof tpl.className, "string");
    assert.equal(tpl.bitsHex.length, 64);
    assert.ok(Array.isArray(tpl.rawValues));
  }
  const expected = ["base", "zonk", "infotron"];
  for (const name of expected) {
    const tpl = parsed.templates.find((t) => t.className === name);
    assert.ok(tpl, `missing template ${name}`);
    const bits = hexToBytes(tpl.bitsHex);
    const tileData = new Uint8Array(256);
    for (let i = 0; i < 256; i++) {
      const bit = (bits[i >> 3] >> (7 - (i & 7))) & 1;
      tileData[i] = bit ? 220 : 25;
    }
    const frame = buildFrame(
      [{ data: tileData, width: 16, height: 16, channels: 1 }],
      1,
      1,
    );
    const grid = extractTileGrid(frame, {
      cols: 1,
      rows: 1,
      tileW: 16,
      tileH: 16,
    });
    assert.equal(classifyTile(grid.tiles[0], parsed.templates).className, name);
  }
  const novelBits = bytesToHex(packBitsGray(tileBuffer(novelPattern)));
  const novelDesc = { bitsHex: novelBits, hist16: new Array(16).fill(1 / 16) };
  assert.equal(classifyTile(novelDesc, parsed.templates).className, "unknown");
});
