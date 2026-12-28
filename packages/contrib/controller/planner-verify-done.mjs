// Independent fresh-screenshot verification for model-proposed `done` claims.
//
// A planner model can mistake a publisher splash or intro logo for a completed
// goal. Before loop stops on `done`, verify on a fresh screenshot with a narrow
// verifier prompt. Fail closed on transport errors or unparseable answers.

export const DONE_VERIFIER_SYSTEM_PROMPT = [
  "You are a strict visual verifier for a macOS desktop automation controller.",
  "You receive the user's goal, a planner's claimed completion and its claimed evidence, and one fresh screenshot.",
  "Judge ONLY from what is visibly present on this screenshot right now; do not trust the claimed answer or claimed evidence.",
  "Publisher logos, studio splash screens, title cards with no interactive options, black screens and loading screens do NOT satisfy a goal to play a game or interact with an app.",
  "If the goal only asks to open or launch a named app/program (not play or operate it), then reaching that app's running window satisfies the goal only when the screenshot shows that named app's window open.",
  "If the goal asks to compute, type or produce a value, that value must be visibly on screen in the target app.",
  "A translucent HUD overlay may show the controller's own action cards, click ripples, cursor trails or keystroke keycaps; ignore those HUD elements and judge only the target application's own content.",
  'Return ONLY one JSON object with exactly two keys: {"reached": true or false, "reason": "short concrete reason citing what is on screen"}.',
].join(" ");

function parseJsonObjectLocal(text) {
  if (typeof text !== "string" || text.trim() === "") return null;
  const s = text;
  const starts = [];
  for (let i = 0; i < s.length; i += 1) {
    if (s[i] === "{") starts.push(i);
  }
  for (const start of starts) {
    let depth = 0;
    let inStr = false;
    let esc = false;
    for (let j = start; j < s.length; j += 1) {
      const ch = s[j];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === "\\") esc = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') inStr = true;
      else if (ch === "{") depth += 1;
      else if (ch === "}") {
        depth -= 1;
        if (depth === 0) {
          try {
            const v = JSON.parse(s.slice(start, j + 1));
            if (v && typeof v === "object" && !Array.isArray(v)) return v;
          } catch {
            // try next opening brace
          }
          break;
        }
      }
    }
  }
  return null;
}

export function createDoneVerifier({ complete } = {}) {
  if (typeof complete !== "function") {
    throw new TypeError("createDoneVerifier: complete function is required");
  }

  return async function verifyDone({
    goal,
    claim = null,
    evidence = null,
    imageDataUrl,
    signal = null,
  } = {}) {
    if (
      typeof goal !== "string" ||
      goal.trim() === "" ||
      typeof imageDataUrl !== "string" ||
      imageDataUrl === ""
    ) {
      return {
        reached: false,
        verified: false,
        transportError: true,
        reason: "invalid_verify_input",
      };
    }
    const userContent = [
      {
        type: "text",
        text: JSON.stringify({
          goal: goal.slice(0, 600),
          claimedAnswer: claim == null ? "" : String(claim).slice(0, 300),
          claimedEvidence:
            evidence == null ? "" : String(evidence).slice(0, 300),
          instruction:
            "Is the goal's requested end state visibly satisfied on this screenshot? Reply only JSON with reached (boolean) and reason.",
        }),
      },
      { type: "image_url", image_url: { url: imageDataUrl } },
    ];
    let res;
    try {
      res = await complete({
        userContent,
        systemPrompt: DONE_VERIFIER_SYSTEM_PROMPT,
        signal,
      });
    } catch {
      return {
        reached: false,
        verified: false,
        transportError: true,
        reason: "done_verify_transport_exception",
      };
    }
    if (!res || res.ok === false) {
      return {
        reached: false,
        verified: false,
        transportError: true,
        reason: "done_verify_transport_error",
      };
    }
    const obj =
      res.parsed && typeof res.parsed === "object" && !Array.isArray(res.parsed)
        ? res.parsed
        : parseJsonObjectLocal(res.text);
    if (!obj || typeof obj.reached !== "boolean") {
      return {
        reached: false,
        verified: false,
        transportError: true,
        reason: "done_verify_unparseable",
      };
    }
    return {
      reached: obj.reached,
      verified: true,
      transportError: false,
      reason: String(obj.reason ?? "").slice(0, 240),
      usage: res.usage ?? null,
    };
  };
}
