// Supaplex 6.3 SpeedFix game profile. Grid geometry and tile templates were
// calibrated against live DOSBox-X captures of the installed game: native
// framebuffer 320x200, 16x16 tiles, 20x10 visible viewport, HUD at y>=168.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  classifyTile,
  detectGridOrigin,
  extractTileGrid,
  quantizeLumaAscii,
  toLuma,
} from "./tile-grid.mjs";
import { extractDigitsAscii } from "./hud-roi.mjs";

const TEMPLATE_PATH = fileURLToPath(
  new URL("./data/supaplex-tiles.json", import.meta.url),
);

let templateCache = null;
let templateLoadError = null;

export function loadSupaplexTemplates() {
  if (templateCache || templateLoadError) return templateCache;
  try {
    const parsed = JSON.parse(readFileSync(TEMPLATE_PATH, "utf8"));
    templateCache = Array.isArray(parsed.templates) ? parsed.templates : null;
  } catch (error) {
    templateLoadError = error;
    templateCache = null;
  }
  return templateCache;
}

function cropRoi(frame, rect) {
  const { originX = 0, originY = 0, width, height, channels = 1 } = frame;
  const [x, y, w, h] = rect;
  const out = new Uint8Array(w * h * channels);
  for (let row = 0; row < h; row++) {
    for (let col = 0; col < w; col++) {
      const sx = x + col;
      const sy = y + row;
      const si = ((sy - originY) * width + (sx - originX)) * channels;
      const di = (row * w + col) * channels;
      for (let c = 0; c < channels; c++) {
        const inBounds =
          sx >= 0 && sy >= 0 && sx < width + originX && sy < height + originY;
        out[di + c] = inBounds ? (frame.data[si + c] ?? 0) : 0;
      }
    }
  }
  return { data: out, width: w, height: h, channels };
}

/** Extract compact Supaplex state from a native 320x200 (or luma) frame. */
export function extractState(frameBuffer, geom = {}) {
  if (!frameBuffer || !frameBuffer.data) {
    return {
      game: "supaplex",
      error: "frame_buffer_required",
      templatesLoaded: false,
    };
  }
  const luma = toLuma(frameBuffer);
  const channels = frameBuffer.channels ?? 3;
  const templates = loadSupaplexTemplates();
  const gridGeom = { tileW: 16, tileH: 16, cols: 19, rows: 10 };
  const origin =
    Number.isInteger(geom.originX) && Number.isInteger(geom.originY)
      ? { originX: geom.originX, originY: geom.originY }
      : luma.width === 320 && luma.height === 200
        ? detectGridOrigin(luma, gridGeom)
        : { originX: 8, originY: 8 };
  const grid = extractTileGrid(luma, {
    originX: origin.originX,
    originY: origin.originY,
    cols: 19,
    rows: 10,
    tileW: 16,
    tileH: 16,
  });
  const counts = {};
  const hazards = [];
  const infotrons = [];
  const exits = [];
  let murphy = null;
  if (templates) {
    for (const tile of grid.tiles) {
      const result = classifyTile(tile, templates, {
        minScore: 0.72,
        minMargin: 0.04,
      });
      const name = result.className;
      counts[name] = (counts[name] ?? 0) + 1;
      if (name === "murphy") murphy = { col: tile.col, row: tile.row };
      if (name === "infotron") infotrons.push({ col: tile.col, row: tile.row });
      if (name === "exit") exits.push({ col: tile.col, row: tile.row });
      if (
        name === "snik-snak" ||
        name === "electron" ||
        name === "bug" ||
        name === "zonk"
      ) {
        hazards.push({ col: tile.col, row: tile.row, kind: name });
      }
    }
  } else if (channels >= 3) {
    // Fallback red-face detector when templates are unavailable on disk.
    for (const tile of grid.tiles) {
      const x0 = origin.originX + tile.col * 16;
      const y0 = origin.originY + tile.row * 16;
      let r = 0;
      let g = 0;
      let b = 0;
      let n = 0;
      for (let y = y0; y < y0 + 16 && y < luma.height; y++) {
        for (let x = x0; x < x0 + 16 && x < luma.width; x++) {
          const i = (y * luma.width + x) * channels;
          r += frameBuffer.data[i];
          g += frameBuffer.data[i + 1];
          b += frameBuffer.data[i + 2];
          n += 1;
        }
      }
      if (
        n &&
        r / n > 90 &&
        g / n < 70 &&
        b / n < 70 &&
        r / n > (g / n) * 1.8
      ) {
        murphy = { col: tile.col, row: tile.row };
      }
    }
  }
  let hud = { templatesLoaded: Boolean(templates) };
  if (channels >= 1 && luma.width === 320 && luma.height === 200) {
    const counter = extractDigitsAscii(cropRoi(frameBuffer, [271, 190, 25, 8]));
    const level = extractDigitsAscii(cropRoi(frameBuffer, [10, 190, 22, 8]));
    hud = {
      infotronsRemaining: counter.digits,
      infotronsText: counter.text,
      levelNumber: level.digits,
      levelText: level.text,
      statusBarPresent: true,
    };
  }
  return {
    game: "supaplex",
    templatesLoaded: Boolean(templates),
    grid: {
      originX: origin.originX,
      originY: origin.originY,
      cols: 19,
      rows: 10,
      tileW: 16,
      tileH: 16,
    },
    murphy,
    visibleInfotrons: infotrons.length,
    infotronCells: infotrons.slice(0, 12),
    visibleExit: exits.length > 0,
    exitCells: exits.slice(0, 4),
    hazardsVisible: hazards.length,
    hazardCells: hazards.slice(0, 12),
    tileCounts: counts,
    hud,
    minimapAscii: quantizeLumaAscii(luma, {
      cols: 19,
      rows: 10,
      width: 304,
      height: 160,
      originX: origin.originX,
      originY: origin.originY,
    }),
  };
}

const profile = {
  id: "supaplex",
  title: "Supaplex 6.3 SpeedFix",
  processName: "dosbox-x",
  windowTitleHints: ["DOSBox-X", "SPFIX63"],
  launch: {
    binary: "dosbox-x",
    dosboxMode: "directory-mount",
    dosboxMount: "~/projects/dosbox/SUPLX/SUPAPLEX",
    autoexec: ["mount c ${DOSBOX_MOUNT}", "c:", "spfix63.exe"],
    conf: {
      sdl: {
        windowresolution: "640x400",
        output: "surface",
        autolock: false,
        aspect: false,
      },
      mixer: { nosound: true },
      cpu: { core: "simple", cycles: "fixed 2750" },
      render: { aspect: false },
    },
    notes:
      "Launch with -conf <generated conf> -nomenu and mount the game directory directly as C:. Tested: window opens at 640x400 client, 320x200 native framebuffer, no dialogs. Menu path to play: new player -> type name -> click OK.",
  },
  screen: {
    baseWidth: 320,
    baseHeight: 200,
    framebufferWidth: 320,
    framebufferHeight: 200,
    captureCalibration: {
      windowPoints: [640, 428],
      capturePixelsAtRetina2x: [1280, 856],
      titleBarPixelsAtRetina2x: 56,
      nativeScaleAtRetina2x: 4,
      formula:
        "imageX = nativeX * 4; imageY = 56 + nativeY * 4; windowPoint = [winX + imageX/2, winY + imageY/2]",
    },
    grid: {
      tileW: 16,
      tileH: 16,
      cols: 20,
      rows: 10,
      playfield: [0, 0, 320, 160],
      calibratedOriginExample: { originX: 8, originY: 8 },
      note: "Camera soft-scrolls in pixel steps; origin detected per frame by minimize-unique-bitmaps (observed 8,8 and 8,0).",
    },
  },
  hud: {
    playfield: {
      roi: [8, 8, 304, 160],
      extractor: "tileGrid",
      meaning: "visible 19x10 tile window around Murphy",
    },
    statusBar: {
      roi: [0, 168, 320, 32],
      extractor: "colorFraction",
      meaning: "bottom status strip",
    },
    infotronCounter: {
      roi: [271, 190, 25, 8],
      extractor: "digits",
      meaning:
        "infotrons still needed (live OCR verified: 019 at level start, 018 after one pickup)",
      calibrationStatus: "verified-live",
    },
    levelNumber: {
      roi: [10, 190, 22, 8],
      extractor: "digits",
      meaning: "current level number",
      calibrationStatus: "verified-layout",
    },
  },
  controls: {
    keys: {
      arrows: "move Murphy one tile",
      spaceHoldThenArrow: "eat/pick adjacent tile without moving",
      spaceHold: "drop a carried red disk after a short hold",
      rightShift: "show carried red disk count",
      p: "pause",
      numLock: "second pause toggle",
      escape: "quit level (suicide) and return to menu",
    },
    mouse: { leftClick: "menu items, OK button, level list" },
    source: "README.TXT in SUPAPLEX install directory",
  },
  missions: [
    {
      id: "supaplex-level-1",
      name: "WARM UP",
      goalPrompt:
        "Collect all 19 visible infotrons in level 1 and reach the exit.",
      strategyHints: [
        "Read the 19x10 tile grid each step; treat zonks as solid blockers until push space is verified.",
        "Collect the 8 infotrons on the right side of the zonk pillar first, then solve the pillar crossing.",
        "Use the infotron counter ROI (271,190,25,8) to confirm each pickup.",
      ],
      preconditions: ["level 1 visible, status bar reads 001 WARM UP"],
      victorySignals: [
        "infotron counter reaches 000 then Murphy steps onto exit tile",
        "level-complete transition followed by new board checksum (level advance)",
      ],
      lossSignals: ["blue HARD LUCK screen", "menu with LEVEL FAILED message"],
      budgetSteps: 400,
    },
    {
      id: "supaplex-level-2",
      name: "EXIT!",
      goalPrompt:
        "Zero infotrons required: navigate the wall maze to the exit.",
      strategyHints: [
        "Level 2 is a 60x24 wall maze; parse the maze and BFS to the exit tile.",
        "No hazards or pickups; batch arrow steps.",
      ],
      preconditions: ["level 2 visible, status bar reads 002 EXIT!"],
      victorySignals: [
        "level-complete transition to level 3",
        "level number changes from 002",
      ],
      lossSignals: ["HARD LUCK screen", "timer or menu reset"],
      budgetSteps: 450,
    },
    {
      id: "supaplex-level-3",
      name: "STONE-AGE",
      goalPrompt:
        "Collect 60 infotrons while avoiding moving snik-snaks and reach an exit.",
      strategyHints: [
        "Use board solver with hazard lookahead; never enter a tile adjacent to an active snik-snak.",
        "Drop zonks on snik-snaks or detour around moving enemies.",
      ],
      preconditions: ["level 3 visible"],
      victorySignals: [
        "infotron counter 000 and exit entered",
        "level advances to 004",
      ],
      lossSignals: ["HARD LUCK screen", "Murphy death animation"],
      budgetSteps: 900,
    },
  ],
  safetyGuards: [
    "Do not step into tiles classified as snik-snak, electron, bug or zonk unless a push-safety check passes.",
    "Re-read the grid after any camera soft-scroll before planning the next move.",
    "Stop and report on HARD LUCK / LEVEL FAILED screens instead of pressing random keys.",
  ],
};

profile.extractState = extractState;

export default profile;
