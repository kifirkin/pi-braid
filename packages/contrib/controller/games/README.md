# Game profiles, tile extractors and calibration data

Pure-JS perception helpers and per-game profiles for the controller. Everything
under `games/` runs on Linux CI with Node stdlib only; no DOSBox, Swift or native
modules are required for tests.

## Modules

| file                                                              | role                                                                                                                                                                                         |
| ----------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tile-grid.mjs`                                                   | buffer helpers (`toLuma`, `sliceTile`), 1-bit adaptive tile bitmaps (`packBitsGray`, `hammingBits`), `extractTileGrid`, `classifyTile`, `quantizeLumaAscii`, `diffRects`, `detectGridOrigin` |
| `hud-roi.mjs`                                                     | `meanLuma`, `stdLuma`, `colorStats` with named color bands, `barFillRatio`, deterministic `extractDigitsAscii` (built-in 3x5 and 5x7 bitmap fonts), `renderBitmapText` for fixtures          |
| `profiles.mjs`                                                    | registry `getProfile(name)`, `listProfiles()`, `PROFILE_IDS`, `resolveLaunch`, coordinate helpers `nativeToImagePoint` / `imageToNativePoint` / `nativeToScreenPoint`                        |
| `supaplex.mjs`, `dune2.mjs`, `z.mjs`, `nfs.mjs`, `ascendancy.mjs` | per-game profile objects                                                                                                                                                                     |
| `data/supaplex-tiles.json`                                        | 16x16 adaptive-bit tile templates captured from a live Supaplex level-1 frame and matched to `LEVELS.DAT` sprite codes                                                                       |
| `data/calibration.json`                                           | measured capture/HUD calibration notes and verified OCR samples                                                                                                                              |

## Profile shape

Each profile is a plain object; callers (skill engine, planner, loop) receive it
from `getProfile(id)` and pass it through without global state:

```
{
  id, title, processName, windowTitleHints: string[],
  launch: { binary, dosboxMount, autoexec, conf, notes },
  screen: { baseWidth, baseHeight, captureCalibration, grid? },
  hud: { name: { roi: [x, y, w, h], extractor, meaning, calibrationStatus? } },
  controls: { keys, mouse, source, notes? },
  missions: [{ id, name, goalPrompt, strategyHints, preconditions,
               victorySignals, lossSignals, budgetSteps }],
  safetyGuards: string[],
  extractState(frameBuffer) -> compact JSON object
}
```

`nativeToImagePoint` maps a native coordinate into a captured window image:
`imageX = x / baseWidth * imageWidth`, `imageY = titleBarPx + y / baseHeight *
(imageHeight - titleBarPx)`. For a DOSBox-X 640x400 client window at 2x retina
the capture is 1280x856 with a 56 px titlebar, so one native pixel maps to a
4x4 image block.

## Supaplex calibration (live)

- Emulator: `/usr/local/bin/dosbox-x` (2026.08.02), `-conf` with
  `windowresolution=640x400`, `core=simple`, `cycles=fixed 2750`, `nosound=true`.
- Capture: 1280x856 window image; native framebuffer 320x200 (4x scale), titlebar
  56 px. Playfield tiles are 16x16 native pixels, viewport 20x10 tiles, HUD strip
  starts at native y=168.
- Grid origin: the camera soft-scrolls in pixel steps; observed origins 8,8 and
  8,0. `detectGridOrigin` recovers the phase by minimizing distinct tile bitmaps.
- Tile classes verified against `LEVELS.DAT` sprite codes (64-hex adaptive bit
  bitmap per class in `data/supaplex-tiles.json`): base(2), zonk(1), wall(6),
  ram-chip-fancy(26/27), infotron(4), empty(0), orange-disk(8), snik-snak(17),
  hardware-fancy(33), murphy(3). Exit uses the level's exit sprite when visible.
- HUD OCR: `infotronCounter` ROI `[271, 190, 25, 8]` reads `019` on the initial
  level-1 frame and `018` after one infotron pickup with `extractDigitsAscii`.
  The HUD font is 5x7 and digit "1" is a single vertical stroke.

## Calibration data

`data/calibration.json` records the measured Supaplex mapping, verified OCR
sample and the seed status of the other four game profiles. Screenshots used to
derive these numbers are kept outside the repository under the orchestrator
reports directory (`game-frames/`), never referenced by path from tracked code.
