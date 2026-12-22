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

export interface SpeakerQuality {
  durSec?: number;
  rmsDb?: number | null;
  gateOk?: boolean;
  reason?: string | null;
}

export interface SpeakerInfo {
  personId: string;
  name?: string | null;
  confidence?: number | null;
  margin?: number | null;
  quality?: SpeakerQuality | null;
}

export interface SpeakerCandidate {
  candidateId: string;
  size: number;
  firstSeen: string;
  lastSeen: string;
  meanScore: number | null;
  suggestedLabel: string;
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
  | {
      type: "ask";
      id: string;
      request: string;
      context?: string;
      speaker?: SpeakerInfo;
    }
  | { type: "speaker_candidates"; candidates: SpeakerCandidate[] }
  | {
      type: "enroll_result";
      ok: boolean;
      personId: string | null;
      name: string | null;
      error?: string;
    }
  | {
      type: "forget_result";
      ok: boolean;
      candidateId: string | null;
      error?: string;
    }
  | {
      type: "capability_result";
      ok: boolean;
      action: "grant" | "revoke";
      personId: string | null;
      capability: string | null;
      reason?: string;
      error?: string;
    }
  | { type: "stop_requested" }
  | { type: "fatal"; message: string }
  | { type: "closed"; code?: number | string; reason?: string };

export type ChildCommand =
  | { type: "answer"; id: string; text: string }
  | { type: "notice"; id: string }
  | { type: "stop" }
  | {
      type: "enroll_speaker";
      candidateId: string;
      personId: string;
      name: string;
      readStatus?: boolean;
    }
  | { type: "forget_candidate"; candidateId: string }
  | { type: "grant_capability"; personId: string; capability: string }
  | { type: "revoke_capability"; personId: string; capability: string };
