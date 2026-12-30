// Ascendancy 1995 turn-based 4X space strategy profile. Primarily mouse-driven
// star map and menus; HUD ROIs are calibration seeds pending live capture.
import { quantizeLumaAscii, toLuma } from "./tile-grid.mjs";
import { colorStats } from "./hud-roi.mjs";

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
      game: "ascendancy",
      error: "frame_buffer_required",
      templatesLoaded: false,
    };
  }
  const luma = toLuma(frameBuffer);
  const starmap =
    (frameBuffer.channels ?? 3) >= 3
      ? roiRgb(frameBuffer, [0, 20, 250, 160])
      : null;
  return {
    game: "ascendancy",
    templatesLoaded: false,
    templatesNote:
      "turn-based star map; OCR/panel readers need live calibration; reports geometry and color fractions",
    frame: { width: luma.width, height: luma.height },
    starmapColors: starmap
      ? colorStats(starmap, {
          bands: ["black", "blue", "white", "gold", "red", "green"],
        })
      : null,
    starmapAscii: quantizeLumaAscii(luma, {
      cols: 40,
      rows: 20,
      originX: 0,
      originY: 20,
      width: 250,
      height: 160,
    }),
  };
}

const profile = {
  id: "ascendancy",
  title: "Ascendancy (1995 4X space strategy)",
  processName: "dosbox-x",
  windowTitleHints: ["DOSBox-X"],
  launch: {
    binary: "dosbox-x",
    dosboxMode: "directory-mount",
    dosboxMount: "~/projects/dosbox/ASCEND",
    autoexec: ["mount c ${DOSBOX_MOUNT}", "c:", "ascend.exe"],
    conf: {
      sdl: {
        windowresolution: "640x400",
        output: "surface",
        autolock: false,
        aspect: false,
      },
      mixer: { nosound: true },
      cpu: { core: "simple", cycles: "fixed 12000" },
      render: { aspect: false },
    },
    notes:
      "User saves 01..04.SAV and resume.gam live in the game directory; isolate a temp copy before live play if writes matter. Turn-based, strong VLM strategist target.",
  },
  screen: {
    baseWidth: 320,
    baseHeight: 200,
    captureCalibration: {
      formula:
        "verify SVGA vs 320x200 mode from first capture; stored ROIs are normalized seeds",
      calibrationStatus: "seed-pending-live-mode-check",
    },
  },
  hud: {
    starMap: {
      roi: [0, 20, 250, 160],
      extractor: "colorFraction",
      meaning: "main starmap view",
      calibrationStatus: "seed",
    },
    resourceBar: {
      roi: [0, 0, 320, 20],
      extractor: "digits",
      meaning: "top resource/status strip",
      calibrationStatus: "seed",
    },
    objectPanel: {
      roi: [250, 20, 70, 160],
      extractor: "text",
      meaning: "selected system/colony/ship panel",
      calibrationStatus: "seed",
    },
    turnStrip: {
      roi: [0, 180, 320, 20],
      extractor: "text",
      meaning: "turn/status strip",
      calibrationStatus: "seed",
    },
  },
  controls: {
    mouse: {
      leftClick: "select star/system, menu buttons, confirm dialogs",
      rightClick: "context actions/cancel (verify in installed copy)",
    },
    keys: { escape: "menu/cancel", enter: "confirm dialog" },
    notes: [
      "Turn progression is discrete; emit one high-level action per turn while game is paused.",
    ],
  },
  missions: [
    {
      id: "ascendancy-early-colony",
      name: "Early colony mission",
      goalPrompt:
        "Select/found a colony, set production, start basic research, and end turns until the first ship is produced.",
      strategyHints: [
        "Read the object panel before choosing a colony action.",
        "Queue colony production first, then research; end turn after each decision.",
        "Verify ship count increments before claiming progress.",
      ],
      preconditions: [
        "main starmap visible",
        "one colony or colony ship available",
      ],
      victorySignals: [
        "colony production completed and ship/fleet count incremented on two fresh reads",
      ],
      lossSignals: ["colony destroyed or game over dialog"],
      budgetSteps: 120,
    },
    {
      id: "ascendancy-first-expansion",
      name: "First expansion",
      goalPrompt:
        "Send a scout/colony ship to a nearby star, found a second colony, and reach the next production/research milestone.",
      strategyHints: [
        "Use the starmap centroid and panel text to confirm selected star.",
        "End turns in a loop while watching fleet arrival.",
      ],
      preconditions: ["first colony established"],
      victorySignals: ["second colony founded and milestone panel shown"],
      lossSignals: ["lost colony or defeat dialog"],
      budgetSteps: 240,
    },
  ],
  safetyGuards: [
    "Preserve original saves: play on a temp copy of the game directory if the mission can write saves.",
    "One strategic action per turn; always re-read the panel after clicks.",
  ],
};

profile.extractState = extractState;

export default profile;
