export type NotifyLevel = "info" | "warning" | "error";

export interface VoiceContext {
  ui: {
    notify(message: string, level?: NotifyLevel): void;
  };
}

export interface VoicePaths {
  dir: string;
  client: string;
  autostartFlag: string;
  bridgeLog: string;
}

export interface PendingAsk {
  id: string;
  request: string;
  armed: boolean;
  timer: ReturnType<typeof setTimeout> | null;
  progressTimer: ReturnType<typeof setTimeout> | null;
  progressCount: number;
}

export type ChildMessage =
  | { type: "ask"; id: string; request: string; context?: string }
  | { type: "stop_requested" }
  | { type: "fatal"; message: string }
  | { type: "closed"; code?: number | string; reason?: string };

export type ChildCommand =
  | { type: "answer"; id: string; text: string }
  | { type: "notice"; id: string }
  | { type: "stop" };
