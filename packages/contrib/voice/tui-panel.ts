// Pure renderer for the live voice panel: voice-event messages in, themed
// lines out. No timers, no I/O and no UI context live here; the widget host in
// tui-panel-host.ts owns the throttle, the theme and the setWidget call.

import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import {
  PANEL_ELLIPSIS as ELLIPSIS,
  clamp01,
  collapse,
  compactRatio,
  labelPrefix,
  renderJevScale,
  renderMeter,
  type JevThresholds,
} from "./tui-panel-metrics.js";

export { renderJevScale, renderMeter } from "./tui-panel-metrics.js";
export type { JevThresholds } from "./tui-panel-metrics.js";

export interface PanelPalette {
  accent(text: string): string;
  success(text: string): string;
  warning(text: string): string;
  error(text: string): string;
  muted(text: string): string;
  dim(text: string): string;
}

const PLAIN_PALETTE: PanelPalette = {
  accent: (text) => text,
  success: (text) => text,
  warning: (text) => text,
  error: (text) => text,
  muted: (text) => text,
  dim: (text) => text,
};

export interface VoiceEventMessage {
  event: string;
  payload?: Record<string, unknown>;
}

export interface PanelOptions {
  /** p at or above which Jev asks; defaults to 0.7. */
  askAt?: number;
  /** p at or below which Jev skips; defaults to 0.3. */
  deferBelow?: number;
  palette?: PanelPalette;
}

export interface VoicePanel {
  update(message: VoiceEventMessage): void;
  lines(width: number): string[];
  clear(): void;
}

const DEFAULT_ASK_AT = 0.7;
const DEFAULT_DEFER_BELOW = 0.3;
const FULL_PANEL_MIN_WIDTH = 60;
const SPEECH_DURATION_MIN_WIDTH = 80;
const VERSION_MIN_WIDTH = 100;
const WIDE_JEV_CELLS = 21;
const MEDIUM_JEV_CELLS = 17;
const NARROW_JEV_CELLS = 13;

type Dict = Record<string, unknown>;
type PaletteColor = keyof PanelPalette;

interface SpeakerState {
  personId: string | null;
  name: string | null;
  confidence: number | null;
  margin: number | null;
  gateOk: boolean;
  reason: string | null;
}

interface TurnState {
  phase: string;
  speechMs: number;
  reason: string | null;
}

interface JevState {
  action: string;
  p: number | null;
  kind: string | null;
  latencyMs: number | null;
}

interface AskState {
  id: string;
  text: string;
  speaker: string | null;
  source: string | null;
}

interface AnswerState {
  id: string;
  text: string;
  latencyMs: number | null;
}

interface PanelState {
  received: boolean;
  mode: string | null;
  connection: string | null;
  replyHold: boolean;
  systemOne: string | null;
  version: string | null;
  level: number;
  speech: boolean;
  silenceMs: number;
  speaker: SpeakerState | null;
  turn: TurnState | null;
  jev: JevState | null;
  lastAsk: AskState | null;
  lastAnswer: AnswerState | null;
}

function emptyState(): PanelState {
  return {
    received: false,
    mode: null,
    connection: null,
    replyHold: false,
    systemOne: null,
    version: null,
    level: 0,
    speech: false,
    silenceMs: 0,
    speaker: null,
    turn: null,
    jev: null,
    lastAsk: null,
    lastAnswer: null,
  };
}

function ratioOption(value: unknown, fallback: number): number {
  return typeof value === "number" &&
    Number.isFinite(value) &&
    value >= 0 &&
    value <= 1
    ? value
    : fallback;
}

function recordOf(value: unknown): Dict {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Dict)
    : {};
}

function readString(source: Dict, key: string): string | null {
  const value = source[key];
  return typeof value === "string" ? value : null;
}

function readNumber(source: Dict, key: string): number | null {
  const value = source[key];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function readBoolean(source: Dict, key: string): boolean | null {
  const value = source[key];
  return typeof value === "boolean" ? value : null;
}

function applyEvent(state: PanelState, event: string, payload: Dict): void {
  switch (event) {
    case "state": {
      state.received = true;
      const mode = readString(payload, "mode");
      if (mode !== null) state.mode = mode;
      const connection = readString(payload, "connection");
      if (connection !== null) state.connection = connection;
      const replyHold = readBoolean(payload, "replyHold");
      if (replyHold !== null) state.replyHold = replyHold;
      const systemOne = readString(payload, "systemOne");
      if (systemOne !== null) state.systemOne = systemOne;
      const version = readString(payload, "version");
      if (version !== null) state.version = version;
      return;
    }
    case "audio": {
      state.received = true;
      const level = readNumber(payload, "level");
      if (level !== null) state.level = clamp01(level);
      const speech = readBoolean(payload, "speech");
      if (speech !== null) state.speech = speech;
      const silenceMs = readNumber(payload, "silenceMs");
      if (silenceMs !== null) state.silenceMs = silenceMs;
      return;
    }
    case "speaker": {
      state.received = true;
      state.speaker = {
        personId: readString(payload, "personId"),
        name: readString(payload, "name"),
        confidence: readNumber(payload, "confidence"),
        margin: readNumber(payload, "margin"),
        gateOk: readBoolean(payload, "gateOk") === true,
        reason: readString(payload, "reason"),
      };
      return;
    }
    case "turn": {
      state.received = true;
      const phase = readString(payload, "phase");
      if (phase === null) return;
      state.turn = {
        phase,
        speechMs: readNumber(payload, "speechMs") ?? 0,
        reason: readString(payload, "reason"),
      };
      // A new caller turn has no identified speaker until its own event lands.
      if (phase === "open") state.speaker = null;
      return;
    }
    case "jev": {
      state.received = true;
      const action = readString(payload, "action");
      if (action === null) return;
      state.jev = {
        action,
        p: readNumber(payload, "p"),
        kind: readString(payload, "kind"),
        latencyMs: readNumber(payload, "latencyMs"),
      };
      return;
    }
    case "ask": {
      const text = readString(payload, "text");
      if (text === null) return;
      state.received = true;
      state.lastAsk = {
        id: readString(payload, "id") ?? "",
        text,
        speaker: readString(payload, "speaker"),
        source: readString(payload, "source"),
      };
      state.lastAnswer = null;
      return;
    }
    case "answer": {
      const text = readString(payload, "text");
      if (text === null) return;
      state.received = true;
      state.lastAnswer = {
        id: readString(payload, "id") ?? "",
        text,
        latencyMs: readNumber(payload, "latencyMs"),
      };
      return;
    }
    default:
      // followup, playback, log and unknown events have no panel field.
      return;
  }
}

function phaseColor(phase: string | null): PaletteColor | null {
  switch (phase) {
    case "open":
      return "accent";
    case "commit":
    case "committed":
      return "success";
    case "cleared":
    case "skipped":
      return "warning";
    default:
      return null;
  }
}

function jevCells(width: number): number {
  if (width >= SPEECH_DURATION_MIN_WIDTH) return WIDE_JEV_CELLS;
  if (width >= FULL_PANEL_MIN_WIDTH) return MEDIUM_JEV_CELLS;
  return NARROW_JEV_CELLS;
}

function renderFocal(
  state: PanelState,
  palette: PanelPalette,
  width: number,
): string {
  if (state.connection === "closed") return palette.error("○ closed");

  const phase = state.turn?.phase ?? null;
  const speaker = state.speaker;
  if (speaker) {
    const name = speaker.name || speaker.personId || "unknown";
    const gateOk = speaker.gateOk;
    const gate =
      gateOk || !speaker.reason
        ? gateOk
          ? "gate ok"
          : "gate blocked"
        : `gate blocked: ${speaker.reason}`;
    const color: PaletteColor = gateOk
      ? (phaseColor(phase) ?? "accent")
      : "warning";
    const glyph = gateOk ? "●" : "○";
    const head = `${glyph} `;
    const confText =
      speaker.confidence !== null
        ? `conf ${speaker.confidence.toFixed(2)}`
        : null;
    const gateTail = ` · ${gate}`;
    let confTail = confText ? ` · ${confText}` : "";
    let nameBudget =
      width -
      visibleWidth(head) -
      visibleWidth(gateTail) -
      visibleWidth(confTail);
    if (nameBudget < 3 && confTail) {
      confTail = "";
      nameBudget = width - visibleWidth(head) - visibleWidth(gateTail);
    }
    if (nameBudget < 1) {
      return truncateToWidth(
        `${head}${name}${confTail}${gateTail}`,
        width,
        ELLIPSIS,
      );
    }
    const shownName = truncateToWidth(name, nameBudget, ELLIPSIS);
    return `${palette[color](glyph)} ${shownName}${confTail} · ${palette[color](
      gate,
    )}`;
  }

  if (state.connection === "connecting") {
    return palette.warning("○ connecting");
  }
  if (phase === "open") return palette.accent("● listening");
  if (phase === "commit" || phase === "committed") {
    return palette[phaseColor(phase) ?? "success"](`● ${phase}`);
  }
  if (phase === "cleared" || phase === "skipped") {
    return palette.warning(`○ ${phase}`);
  }
  return palette.muted("○ idle");
}

function renderMic(
  state: PanelState,
  palette: PanelPalette,
  width: number,
): string {
  let line = `${labelPrefix("mic")}${renderMeter(state.level)}`;
  const turn = state.turn;
  if (!turn) return truncateToWidth(line, width, ELLIPSIS);
  if (width >= SPEECH_DURATION_MIN_WIDTH) {
    line += ` speech ${(turn.speechMs / 1000).toFixed(2)}s`;
  }
  const withReason =
    turn.phase === "cleared" || turn.phase === "skipped"
      ? `${turn.phase}${turn.reason ? `: ${turn.reason}` : ""}`
      : turn.phase;
  const color = phaseColor(turn.phase);
  line += ` ${color ? palette[color](withReason) : withReason}`;
  return truncateToWidth(line, width, ELLIPSIS);
}

function renderJev(
  state: PanelState,
  palette: PanelPalette,
  thresholds: JevThresholds,
  width: number,
): string | null {
  const jev = state.jev;
  if (!jev) return null;
  const prefix = labelPrefix("jev");
  const track = renderJevScale(jev.p, thresholds, jevCells(width));
  const pText = jev.p === null ? "p —" : `p ${compactRatio(jev.p)}`;
  const head = `${prefix}${track} ${pText}`;
  const actionColor: PaletteColor =
    jev.action === "ask"
      ? "accent"
      : jev.action === "defer"
        ? "warning"
        : jev.action === "error"
          ? "error"
          : "muted";
  const latencyText =
    jev.latencyMs !== null
      ? ` ${Math.max(0, Math.round(jev.latencyMs))}ms`
      : "";
  const actionLatency = ` ${palette[actionColor](jev.action)}${latencyText}`;
  const thresholdsPart =
    width >= FULL_PANEL_MIN_WIDTH
      ? ` ask ${compactRatio(thresholds.askAt)} defer ${compactRatio(
          thresholds.deferBelow,
        )}`
      : "";
  const full = `${head}${thresholdsPart}${actionLatency}`;
  const line =
    thresholdsPart && visibleWidth(full) > width
      ? `${head}${actionLatency}`
      : full;
  return truncateToWidth(line, width, ELLIPSIS);
}

function renderExchange(label: string, text: string, width: number): string {
  const body = collapse(text) || "…";
  return truncateToWidth(`${labelPrefix(label)}${body}`, width, ELLIPSIS);
}

function renderSys(
  state: PanelState,
  palette: PanelPalette,
  width: number,
): string {
  const parts: string[] = [];
  parts.push(state.mode ?? "—");
  const connection = state.connection;
  if (connection === null) {
    parts.push("—");
  } else if (connection === "open") {
    parts.push(palette.success(connection));
  } else if (connection === "closed") {
    parts.push(palette.error(connection));
  } else if (connection === "connecting") {
    parts.push(palette.warning(connection));
  } else {
    parts.push(connection);
  }
  parts.push(state.replyHold ? palette.warning("hold on") : "hold off");
  parts.push(`S1 ${state.systemOne ?? "—"}`);
  if (width >= VERSION_MIN_WIDTH && state.version) {
    parts.push(`v${state.version}`);
  }
  return truncateToWidth(
    `${labelPrefix("sys")}${parts.join(" · ")}`,
    width,
    ELLIPSIS,
  );
}

export function createPanel(options: PanelOptions = {}): VoicePanel {
  const palette = options.palette ?? PLAIN_PALETTE;
  const thresholds: JevThresholds = {
    askAt: ratioOption(options.askAt, DEFAULT_ASK_AT),
    deferBelow: ratioOption(options.deferBelow, DEFAULT_DEFER_BELOW),
  };
  let state = emptyState();

  function renderLines(width: number): string[] {
    const w = Math.max(1, Math.floor(width));
    if (!state.received) return [];
    if (state.connection === "closed") {
      return [truncateToWidth(palette.error("○ closed"), w, ELLIPSIS)];
    }
    const out: string[] = [renderFocal(state, palette, w)];
    out.push(renderMic(state, palette, w));
    const jevLine = renderJev(state, palette, thresholds, w);
    if (jevLine !== null) out.push(jevLine);
    if (w >= FULL_PANEL_MIN_WIDTH) {
      if (state.lastAsk) {
        out.push(renderExchange("caller", state.lastAsk.text, w));
        out.push(
          renderExchange(
            "braid",
            state.lastAnswer ? state.lastAnswer.text : "…",
            w,
          ),
        );
      } else if (state.lastAnswer) {
        out.push(renderExchange("braid", state.lastAnswer.text, w));
      }
      out.push(renderSys(state, palette, w));
    }
    return out.map((line) =>
      visibleWidth(line) > w ? truncateToWidth(line, w, ELLIPSIS) : line,
    );
  }

  return {
    update(message) {
      if (!message || typeof message.event !== "string") return;
      applyEvent(state, message.event, recordOf(message.payload));
    },
    lines(width) {
      return renderLines(width);
    },
    clear() {
      state = emptyState();
    },
  };
}
