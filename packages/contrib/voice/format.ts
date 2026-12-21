import type { SpeakerInfo } from "./types.js";

export function voiceMessageHeader(speaker?: SpeakerInfo): string {
  if (!speaker) {
    return "Voice message from the owner (spoken through Fish Realtime):";
  }
  const personId = speaker.personId;
  if (personId && personId !== "unknown") {
    const who = speaker.name || personId;
    const role = personId === "owner" ? "owner" : personId;
    const confidence =
      typeof speaker.confidence === "number"
        ? `, confidence ${speaker.confidence.toFixed(2)}`
        : "";
    const margin =
      typeof speaker.margin === "number"
        ? `, margin ${speaker.margin.toFixed(2)}`
        : "";
    return `Voice message from ${who} (${role} — voice signature matched${confidence}${margin}; spoken through Fish Realtime):`;
  }
  const reason = speaker.quality?.reason
    ? `, reason ${speaker.quality.reason}`
    : "";
  return `Voice message from an unidentified speaker (voice signature: unknown${reason}; spoken through Fish Realtime):`;
}

export function isVoiceRequest(content: string): boolean {
  return (
    /(?:^|\n)Voice message from /.test(content) &&
    content.includes("(spoken through Fish Realtime")
  );
}

export function formatVoiceRequest(
  request: string,
  context: string | undefined,
  speaker?: SpeakerInfo,
): string {
  const lines = [voiceMessageHeader(speaker), "", request, ""];
  const history = String(context ?? "").trim();
  if (history)
    lines.push("Recent voice conversation (for context):", history, "");
  lines.push(
    "Reply for speech: concise plain text, no markdown, no code blocks, no URLs unless asked.",
  );
  lines.push(
    "Answer in your very next message: start it with the short spoken reply (1-3 sentences), even if you will keep working with tools afterwards. Never reply with tool calls only.",
  );
  return lines.join("\n");
}
