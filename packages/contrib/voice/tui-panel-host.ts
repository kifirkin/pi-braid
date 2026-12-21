// Widget host for the live voice panel: owns the throttle, the pi theme palette
// and the setWidget call. The renderer in tui-panel.ts stays pure.

import type { Theme } from "@earendil-works/pi-coding-agent";
import { createPanel, type PanelPalette } from "./tui-panel.js";

export const VOICE_PANEL_WIDGET_KEY = "voice";
/** Ten widget writes a second at most: one every 100 ms. */
export const VOICE_PANEL_PAINT_INTERVAL_MS = 100;

const DEFAULT_ASK_AT = 0.7;
const DEFAULT_DEFER_BELOW = 0.3;
const FALLBACK_WIDTH = 98;
/** pi renders a string widget line in a Text padded one column on each side. */
const WIDGET_PADDING_COLUMNS = 2;

export interface PanelWidgetUi {
  setWidget?: (key: string, content: string[] | undefined) => void;
  readonly theme?: Theme;
}

export interface PanelWidgetOptions {
  askAt?: number;
  deferBelow?: number;
  width?: () => number;
  now?: () => number;
  setTimer?: (callback: () => void, delayMs: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

export interface PanelWidget {
  attach(ui: PanelWidgetUi): void;
  begin(): void;
  end(): void;
  toggle(): boolean;
  handleMessage(message: unknown): void;
}

function envRatio(name: string, fallback: number): number {
  const text = process.env[name];
  if (text === undefined || text.trim() === "") return fallback;
  const value = Number(text);
  return Number.isFinite(value) && value >= 0 && value <= 1 ? value : fallback;
}

function defaultWidth(): number {
  const columns = process.stdout.columns;
  return typeof columns === "number" && columns > WIDGET_PADDING_COLUMNS
    ? Math.max(20, columns - WIDGET_PADDING_COLUMNS)
    : FALLBACK_WIDTH;
}

function defaultSetTimer(callback: () => void, delayMs: number): unknown {
  const handle = setTimeout(callback, delayMs);
  (handle as { unref?: () => void }).unref?.();
  return handle;
}

function defaultClearTimer(handle: unknown): void {
  clearTimeout(handle as ReturnType<typeof setTimeout>);
}

interface VoiceEventCandidate {
  type?: unknown;
  event?: unknown;
  payload?: unknown;
}

function isVoiceEventMessage(
  message: unknown,
): message is { type: "voice-event"; event: string; payload?: unknown } {
  if (message === null || typeof message !== "object" || Array.isArray(message))
    return false;
  const candidate = message as VoiceEventCandidate;
  if (candidate.type !== "voice-event" || typeof candidate.event !== "string")
    return false;
  return (
    candidate.payload === undefined ||
    (candidate.payload !== null &&
      typeof candidate.payload === "object" &&
      !Array.isArray(candidate.payload))
  );
}

export function createPanelWidget(
  options: PanelWidgetOptions = {},
): PanelWidget {
  const now = options.now ?? Date.now;
  const setTimer = options.setTimer ?? defaultSetTimer;
  const clearTimer = options.clearTimer ?? defaultClearTimer;
  const widthOf = options.width ?? defaultWidth;

  let ui: PanelWidgetUi | null = null;
  const palette: PanelPalette = {
    accent: (text) => (ui?.theme ? ui.theme.fg("accent", text) : text),
    success: (text) => (ui?.theme ? ui.theme.fg("success", text) : text),
    warning: (text) => (ui?.theme ? ui.theme.fg("warning", text) : text),
    error: (text) => (ui?.theme ? ui.theme.fg("error", text) : text),
    muted: (text) => (ui?.theme ? ui.theme.fg("muted", text) : text),
    dim: (text) => (ui?.theme ? ui.theme.fg("dim", text) : text),
  };
  const panel = createPanel({
    askAt:
      options.askAt ?? envRatio("FISH_VOICE_SYSTEMONE_ASK_AT", DEFAULT_ASK_AT),
    deferBelow:
      options.deferBelow ??
      envRatio("FISH_VOICE_SYSTEMONE_DEFER_BELOW", DEFAULT_DEFER_BELOW),
    palette,
  });

  let enabled = true;
  let active = false;
  let timer: unknown = null;
  let lastPaintAt = Number.NEGATIVE_INFINITY;
  let lastKey: string | null = null;
  let shown = false;

  function cancelTimer(): void {
    if (timer !== null) {
      clearTimer(timer);
      timer = null;
    }
  }

  function removeWidget(): void {
    if (!shown) return;
    shown = false;
    lastKey = null;
    ui?.setWidget?.(VOICE_PANEL_WIDGET_KEY, undefined);
  }

  function paint(): void {
    if (!enabled || !active) return;
    const setWidget = ui?.setWidget;
    if (!setWidget) return;
    const lines = panel.lines(widthOf());
    if (lines.length === 0) return;
    const key = lines.join("\n");
    if (shown && key === lastKey) return;
    setWidget(VOICE_PANEL_WIDGET_KEY, lines);
    shown = true;
    lastKey = key;
  }

  function requestPaint(): void {
    if (!enabled || !active) return;
    const t = now();
    const elapsed = t - lastPaintAt;
    if (elapsed >= VOICE_PANEL_PAINT_INTERVAL_MS) {
      cancelTimer();
      lastPaintAt = t;
      paint();
      return;
    }
    if (timer !== null) return;
    timer = setTimer(() => {
      timer = null;
      if (!enabled || !active) return;
      lastPaintAt = now();
      paint();
    }, VOICE_PANEL_PAINT_INTERVAL_MS - elapsed);
  }

  function handleMessage(message: unknown): void {
    if (!isVoiceEventMessage(message)) return;
    if (!active) return;
    const payload =
      message.payload !== null && typeof message.payload === "object"
        ? (message.payload as Record<string, unknown>)
        : {};
    try {
      panel.update({ event: message.event, payload });
      requestPaint();
    } catch {
      // Panel updates and widget writes are best effort; the voice path must
      // never see them as an exception.
    }
  }

  return {
    attach(nextUi) {
      ui = nextUi;
    },
    begin() {
      cancelTimer();
      panel.clear();
      lastKey = null;
      lastPaintAt = Number.NEGATIVE_INFINITY;
      removeWidget();
      active = true;
    },
    end() {
      active = false;
      cancelTimer();
      panel.clear();
      lastKey = null;
      removeWidget();
    },
    toggle() {
      enabled = !enabled;
      if (!enabled) {
        cancelTimer();
        lastKey = null;
        removeWidget();
      } else if (active) {
        lastKey = null;
        lastPaintAt = Number.NEGATIVE_INFINITY;
        paint();
      }
      return enabled;
    },
    handleMessage,
  };
}
