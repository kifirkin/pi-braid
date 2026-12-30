// The Need for Speed (1994 DOS) profile. Menu-driven UI with real-time
// driving; HUD ROIs are calibration seeds pending live capture verification.
import { quantizeLumaAscii, toLuma } from "./tile-grid.mjs";
import { barFillRatio, colorStats } from "./hud-roi.mjs";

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

export function extractState(frameBuffer) {
  if (!frameBuffer || !frameBuffer.data) {
    return {
      game: "nfs",
      error: "frame_buffer_required",
      templatesLoaded: false,
    };
  }
  const luma = toLuma(frameBuffer);
  const dashboard =
    (frameBuffer.channels ?? 3) >= 3
      ? roiRgb(frameBuffer, [176, 144, 144, 56])
      : null;
  const roadLuma = roiLuma(frameBuffer, [48, 0, 224, 112]);
  // Road brightness centroid: bright pixels in the upper road view estimate
  // the road heading for proportional steering.
  let sumWeight = 0;
  let sumX = 0;
  for (let y = 0; y < roadLuma.height; y++) {
    for (let x = 0; x < roadLuma.width; x++) {
      const v = roadLuma.data[y * roadLuma.width + x];
      if (v > 140) {
        sumWeight += v;
        sumX += x * v;
      }
    }
  }
  const roadCentroidX = sumWeight
    ? Math.round((sumX / sumWeight) * 10) / 10
    : null;
  return {
    game: "nfs",
    templatesLoaded: false,
    templatesNote:
      "speedometer digits are seven-segment-like; calibrate dedicated glyph templates before OCR",
    frame: { width: luma.width, height: luma.height },
    dashboardColors: dashboard
      ? colorStats(dashboard, {
          bands: ["black", "red", "gold", "white", "green"],
        })
      : null,
    roadBrightnessBar: barFillRatio(
      roiLuma(frameBuffer, [64, 20, 192, 8]),
      null,
      null,
      { horizontal: true },
    ),
    roadCentroidX,
    roadCentroidNormalized:
      roadCentroidX === null
        ? null
        : Math.round((roadCentroidX / Math.max(1, roadLuma.width)) * 1000) /
          1000,
    roadAscii: quantizeLumaAscii(luma, {
      cols: 28,
      rows: 10,
      originX: 48,
      originY: 0,
      width: 224,
      height: 112,
    }),
  };
}

const profile = {
  id: "nfs",
  title: "The Need for Speed (DOS 1994)",
  processName: "dosbox-x",
  windowTitleHints: ["DOSBox-X"],
  launch: {
    binary: "dosbox-x",
    dosboxMode: "directory-mount",
    dosboxMount: "~/projects/dosbox/NFS",
    autoexec: ["mount c ${DOSBOX_MOUNT}", "c:", "NFS.BAT"],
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
      "NFS.BAT runs TNFS SB. Use NFSVESA.BAT if the VESA path is needed; skip FMV intros with Escape/Enter/Space and drive menus with the mouse.",
  },
  screen: {
    baseWidth: 320,
    baseHeight: 200,
    captureCalibration: {
      formula:
        "verify native mode from first capture (VESA 320x200 path assumed); seeded ROIs are normalized to 320x200",
      calibrationStatus: "seed-pending-live-mode-check",
    },
  },
  hud: {
    roadView: {
      roi: [0, 0, 320, 144],
      extractor: "colorFraction",
      meaning: "road view; steering centroid from bright road mask",
      calibrationStatus: "seed",
    },
    speedometer: {
      roi: [198, 156, 84, 32],
      extractor: "digits",
      meaning: "speed readout",
      calibrationStatus: "seed",
    },
    dashboard: {
      roi: [176, 144, 144, 56],
      extractor: "colorFraction",
      meaning: "dash gauges and speed digits",
      calibrationStatus: "seed",
    },
    positionLap: {
      roi: [6, 4, 132, 34],
      extractor: "text",
      meaning: "position/lap/timer overlay",
      calibrationStatus: "seed",
    },
    rearViewMirror: {
      roi: [128, 4, 64, 24],
      extractor: "colorFraction",
      meaning: "rear-view mirror frame",
      calibrationStatus: "seed",
    },
  },
  controls: {
    keys: {
      up: "throttle (must support continuous keyDown/keyUp)",
      down: "brake/reverse",
      left: "steer left (holdable)",
      right: "steer right (holdable)",
      space: "handbrake (verify in installed key config)",
      c: "camera toggle (verify)",
      escape: "menu/exit",
    },
    mouse: { leftClick: "front-end menus, car/track selection, confirmations" },
    source: "NFS/Leeme.txt and CRKBONUS.TXT; key bindings configurable in menu",
  },
  missions: [
    {
      id: "nfs-single-race",
      name: "Single Race on first available track",
      goalPrompt:
        "Choose car/track via menus, then drive 2-3 laps and finish first.",
      strategyHints: [
        "Hold Up throttle continuously below target speed; steer proportionally toward road centroid.",
        "Brake/release throttle before hard curves and off-road excursions.",
        "Skip FMV intros with Escape/Enter/Space before navigating menus.",
      ],
      preconditions: ["front-end menu visible", "single race selected"],
      victorySignals: [
        "results screen shows position 1",
        "lap counter complete on two fresh captures with saved screenshots",
      ],
      lossSignals: [
        "results screen position >1",
        "did not finish / race reset",
      ],
      budgetSteps: 3600,
    },
    {
      id: "nfs-tournament-event",
      name: "Tournament first event",
      goalPrompt:
        "Finish the first tournament event in a scoring position and advance the bracket.",
      strategyHints: [
        "Use the same 10 Hz drive_cruise loop with conservative speed limits.",
        "Read results table after every race.",
      ],
      preconditions: ["tournament menu entered"],
      victorySignals: ["scoring finish and next tournament bracket screen"],
      lossSignals: ["eliminated screen", "results outside scoring positions"],
      budgetSteps: 5400,
    },
  ],
  safetyGuards: [
    "Never rely on one-shot 60ms key holds for throttle/steering; use keyDown/keyUp state across ticks.",
    "Stop driving on results screen; do not confuse crossing a line with a win.",
  ],
};

profile.extractState = extractState;

export default profile;
