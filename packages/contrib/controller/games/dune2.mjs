// Dune II profile. HUD rectangles are documented seeds pending live pixel
// calibration; extractState degrades honestly when templates are absent.
import { quantizeLumaAscii, toLuma } from "./tile-grid.mjs";
import { colorStats } from "./hud-roi.mjs";

function roiLuma(frame, rect) {
  const luma = toLuma(frame);
  const [x, y, w, h] = rect;
  const data = new Uint8Array(w * h);
  for (let row = 0; row < h; row++) {
    for (let col = 0; col < w; col++) {
      const sx = x + col;
      const sy = y + row;
      data[row * w + col] =
        sx >= 0 && sy >= 0 && sx < luma.width && sy < luma.height
          ? luma.data[sy * luma.width + sx]
          : 0;
    }
  }
  return { data, width: w, height: h, channels: 1 };
}

function roiRgb(frame, rect) {
  const channels = frame.channels ?? 3;
  if (channels < 3) return null;
  const [x, y, w, h] = rect;
  const data = new Uint8Array(w * h * 3);
  for (let row = 0; row < h; row++) {
    for (let col = 0; col < w; col++) {
      const sx = x + col;
      const sy = y + row;
      const si = (sy * frame.width + sx) * channels;
      const di = (row * w + col) * 3;
      const inBounds =
        sx >= 0 && sy >= 0 && sx < frame.width && sy < frame.height;
      data[di] = inBounds ? frame.data[si] : 0;
      data[di + 1] = inBounds ? frame.data[si + 1] : 0;
      data[di + 2] = inBounds ? frame.data[si + 2] : 0;
    }
  }
  return { data, width: w, height: h, channels: 3 };
}

export function extractState(frameBuffer) {
  if (!frameBuffer || !frameBuffer.data) {
    return {
      game: "dune2",
      error: "frame_buffer_required",
      templatesLoaded: false,
    };
  }
  const luma = toLuma(frameBuffer);
  const channels = frameBuffer.channels ?? 3;
  const hasColor = channels >= 3;
  const sidebar = hasColor ? roiRgb(frameBuffer, [224, 0, 96, 200]) : null;
  const credits = roiLuma(frameBuffer, [224, 12, 58, 12]);
  const minimap = hasColor ? roiRgb(frameBuffer, [230, 144, 84, 52]) : null;
  return {
    game: "dune2",
    templatesLoaded: false,
    templatesNote:
      "no captured Dune II tile templates committed; extractState reports geometry and color fractions only",
    frame: { width: luma.width, height: luma.height },
    creditsRoiMeanLuma: Math.round(
      credits.data.reduce((a, b) => a + b, 0) /
        Math.max(1, credits.data.length),
    ),
    sidebarColors: sidebar
      ? colorStats(sidebar, {
          bands: ["black", "gray", "gold", "red", "blue", "white"],
        })
      : null,
    minimapColors: minimap
      ? colorStats(minimap, {
          bands: ["gold", "blue", "red", "green", "black"],
        })
      : null,
    minimapAscii: quantizeLumaAscii(luma, {
      cols: 84,
      rows: 26,
      originX: 230,
      originY: 144,
      width: 84,
      height: 52,
    }),
  };
}

const profile = {
  id: "dune2",
  title: "Dune II: The Building of a Dynasty",
  processName: "dosbox-x",
  windowTitleHints: ["DOSBox-X"],
  launch: {
    binary: "dosbox-x",
    dosboxMode: "directory-mount",
    dosboxMount: "~/projects/dosbox/DUNE2",
    autoexec: ["mount c ${DOSBOX_MOUNT}", "c:", "DUNE2.EXE"],
    conf: {
      sdl: {
        windowresolution: "640x400",
        output: "surface",
        autolock: false,
        aspect: false,
      },
      mixer: { nosound: true },
      cpu: { core: "simple", cycles: "fixed 6000" },
      render: { aspect: false },
    },
    notes:
      "Tested launch shape from inventory: direct directory mount then DUNE2.EXE. Skip intro/mentat with Escape/Enter/Space.",
  },
  screen: {
    baseWidth: 320,
    baseHeight: 200,
    captureCalibration: {
      formula:
        "native->image scales with image content size; verify titlebar offset per capture (DOSBox-X client is 640x400 points at 2x retina)",
      calibrationStatus: "seed-pending-live-pixel-check",
    },
  },
  hud: {
    playfield: {
      roi: [0, 0, 224, 200],
      extractor: "tileGrid",
      meaning: "main map viewport",
    },
    credits: {
      roi: [224, 12, 58, 12],
      extractor: "digits",
      meaning: "spice credits counter in sidebar",
      calibrationStatus: "seed",
    },
    sidebar: {
      roi: [224, 0, 96, 200],
      extractor: "colorFraction",
      meaning: "build icons, power/credits, alerts",
    },
    minimap: {
      roi: [230, 144, 84, 52],
      extractor: "colorFraction",
      meaning: "radar minimap",
      calibrationStatus: "seed",
    },
    alerts: {
      roi: [224, 110, 96, 34],
      extractor: "text",
      meaning: "message/alert strip",
      calibrationStatus: "seed",
    },
  },
  controls: {
    mouse: {
      leftClick:
        "select unit/building, confirm sidebar icon, issue move/attack order on map",
      rightClick:
        "context order/cancel (verify against the installed copy before relying on drag-select)",
      minimapClick: "jump camera to location",
    },
    keys: {
      escape: "menu",
      f1_f8: "sidebar build category shortcuts (verify in installed copy)",
    },
    notes: [
      "Original Dune II (1992) predates drag-box unit selection of Dune 2000; select a unit with a click, then click its target/action. Do not assume StarCraft-style box select.",
      "Exact hotkey table and mouse capture mode need live verification on the installed DUNE2.EXE.",
    ],
  },
  missions: [
    {
      id: "dune2-atreides-1",
      name: "Atreides Scenario 1: harvest and secure the base",
      goalPrompt:
        "Build power/refinery/harvester, harvest spice, defend the base and clear enemy presence.",
      strategyHints: [
        "Click sidebar icons to queue refinery then harvester; keep credits above zero.",
        "Use the minimap to locate spice fields and enemy structures.",
        "Select units and click targets; avoid relying on box selection.",
      ],
      preconditions: [
        "House Atreides selected",
        "mission 1 started and sidebar visible",
      ],
      victorySignals: [
        "mission-complete / score dialog visible",
        "enemy presence on minimap reaches zero with dialog",
      ],
      lossSignals: ["mission failed dialog", "base destroyed"],
      budgetSteps: 600,
    },
    {
      id: "dune2-atreides-2",
      name: "Early campaign expansion",
      goalPrompt:
        "Defend the base while expanding production and destroying the enemy base.",
      strategyHints: [
        "Keep one harvester cycling.",
        "Queue turrets on approach lanes.",
        "Push with grouped tanks.",
      ],
      preconditions: ["scenario 2 reached"],
      victorySignals: ["mission complete dialog on two fresh captures"],
      lossSignals: ["mission failed dialog"],
      budgetSteps: 900,
    },
  ],
  safetyGuards: [
    "Never issue destructive clicks without reading the screen after any sidebar build.",
    "Verify mouse capture mode with a known sidebar click before combat orders.",
  ],
};

profile.extractState = extractState;

export default profile;
