// Z (Bitmap Brothers 1996) profile. Controls verified from the installed
// INSTRUCT.TXT key guide; HUD ROIs are calibration seeds.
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
      game: "z",
      error: "frame_buffer_required",
      templatesLoaded: false,
    };
  }
  const luma = toLuma(frameBuffer);
  const minimapRgb =
    (frameBuffer.channels ?? 3) >= 3
      ? roiRgb(frameBuffer, [0, 148, 78, 52])
      : null;
  const barRgb =
    (frameBuffer.channels ?? 3) >= 3
      ? roiRgb(frameBuffer, [242, 176, 74, 22])
      : null;
  return {
    game: "z",
    templatesLoaded: false,
    templatesNote:
      "no captured Z sprite templates committed; reports minimap/status color fractions",
    frame: { width: luma.width, height: luma.height },
    minimapColors: minimapRgb
      ? colorStats(minimapRgb, {
          bands: ["red", "blue", "green", "white", "black"],
        })
      : null,
    strengthBarColors: barRgb
      ? colorStats(barRgb, { bands: ["red", "blue", "green", "black"] })
      : null,
    minimapAscii: quantizeLumaAscii(luma, {
      cols: 39,
      rows: 26,
      originX: 0,
      originY: 148,
      width: 78,
      height: 52,
    }),
  };
}

const profile = {
  id: "z",
  title: "Z (The Bitmap Brothers 1996)",
  processName: "dosbox-x",
  windowTitleHints: ["DOSBox-X"],
  launch: {
    binary: "dosbox-x",
    dosboxMode: "directory-mount",
    dosboxMount: "~/projects/dosbox/Z",
    autoexec: ["mount c ${DOSBOX_MOUNT}", "c:", "Z.BAT"],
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
      "Z.BAT runs ZED.EXE /CD. SVGA/VGA mode selection may depend on OPTIONS.CFG/SETVIDEO; calibrate native resolution after first live capture.",
  },
  screen: {
    baseWidth: 320,
    baseHeight: 200,
    captureCalibration: {
      formula:
        "verify VGA vs SVGA mode from first capture; store measured native size before trusting seeded ROIs",
      calibrationStatus: "seed-pending-live-mode-check",
    },
  },
  hud: {
    minimap: {
      roi: [0, 148, 78, 52],
      extractor: "colorFraction",
      meaning: "tile map with red/blue territory flags",
      calibrationStatus: "seed",
    },
    statusBar: {
      roi: [78, 176, 164, 24],
      extractor: "text",
      meaning: "command/status strip and elapsed clock",
      calibrationStatus: "seed",
    },
    armyStrengthBars: {
      roi: [242, 176, 74, 22],
      extractor: "bar",
      meaning: "army strength bars near bottom right",
      calibrationStatus: "seed",
    },
    elapsedClock: {
      roi: [78, 160, 58, 20],
      extractor: "digits",
      meaning: "elapsed battle clock",
      calibrationStatus: "seed",
    },
  },
  controls: {
    mouse: {
      leftClick:
        "main control button: select unit, confirm order, click target",
      rightMouseHold: "scroll view",
      middleClick: "toggle selected unit",
    },
    keys: {
      space: "toggle selected unit (or scroll to factory while placing a gun)",
      a: "select all units on screen into a multi group",
      shift: "add/remove clicked unit from multi group",
      delete: "dissolve current multi group",
      return: "scroll to own fort",
      f1: "cycle robots",
      f2: "cycle vehicles",
      f3: "cycle buildings",
      f4: "cycle guns",
      f5: "cycle units under attack",
      m: "game menu",
      l: "load menu",
      s: "save menu",
      p: "pause/unpause",
      ctrlR: "restart level",
      ctrlQ: "quit game",
      altX: "quit from main menu to DOS",
    },
    source: "Z/INSTRUCT.TXT (installed key guide)",
  },
  missions: [
    {
      id: "z-demo-mix",
      name: "Demo Mix (LEVEL06)",
      goalPrompt:
        "Defeat the opponent by destroying all enemy forces or entering/destroying the enemy fort.",
      strategyHints: [
        "Capture neutral territory flags by touching them with a friendly unit.",
        "Use 'A' to select all robots on screen and click a flag or enemy target.",
        "Take a factory territory to produce replacements.",
      ],
      preconditions: [
        "LEVEL06 map visible",
        "fort and starting robots present",
      ],
      victorySignals: [
        "enemy strength bar empty and victory screen visible",
        "enemy fort destroyed/entered",
      ],
      lossSignals: ["own fort destroyed", "game over screen"],
      budgetSteps: 900,
    },
    {
      id: "z-virgin-soldiers",
      name: "Virgin Soldiers",
      goalPrompt:
        "Capture neutral flags, take a factory/radar station, and destroy or enter the enemy fort.",
      strategyHints: [
        "Click a unit to select it, then move cursor over a target/factory; cursor icon shows Go To vs Attack.",
        "Keep one robot near the fort and cycle production from a controlled factory.",
        "Use F5 to cycle units under attack.",
      ],
      preconditions: ["first scenario loaded"],
      victorySignals: [
        "victory banner / enemy forces zero with own fort alive",
      ],
      lossSignals: ["fort destroyed", "defeat screen"],
      budgetSteps: 1200,
    },
  ],
  safetyGuards: [
    "Do not assume CPU time bars exist; INSTRUCT describes army-strength bars and an elapsed clock instead.",
    "Verify territory flag colors before ordering a capture.",
  ],
};

profile.extractState = extractState;

export default profile;
