// Vision transports for the JEV desktop controller. Two adapters map an image
// plus the controller's typed questions onto the same { answers, latencyMs,
// usage, model } shape controller.mjs consumes:
//   - System One: llama-server POST /v1/systemone with state null and the
//     image as a data URI (LiquidAI d1 models, Laya vision and relatives);
//   - vision chat: an OpenAI-compatible /chat/completions call with the image
//     as an image_url part and a prompt that asks for the same answers as JSON.
// Every network call sits behind an injected function so tests and replay
// never touch the network. Failures return an error result with answers null;
// the controller turns that into an escalate and never sees a throw. Keys are
// resolved from the environment or ~/.zshenv and are never printed.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { extname, isAbsolute, join, resolve } from "node:path";

export const IMAGE_MAX_BYTES = 2 * 1024 * 1024;
export const IMAGE_MIME_BY_EXT = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
};
export const IMAGE_MIMES = new Set(Object.values(IMAGE_MIME_BY_EXT));
export const SHA256_HEX = /^[0-9a-f]{64}$/;

export const SYSTEMONE_DEFAULT_URL = "http://127.0.0.1:8080/v1/systemone";
export const SYSTEMONE_DEFAULT_MODEL = "d1-3b";
export const SYSTEMONE_TIMEOUT_MS = 20000;

export const CHAT_DEFAULT_BASE_URL = "https://api.neuraldeep.ru/v1";
export const CHAT_DEFAULT_MODEL = "qwen4-35b-a3b-noreason";
export const CHAT_DEFAULT_KEY_ENVS = [
  "NEURALDEEP_API_KEY",
  "NEURALDEEP_API_KEY_P0",
];
export const CHAT_TIMEOUT_MS = 20000;
export const CHAT_DEFAULT_MAX_TOKENS = 512;
export const CHAT_COMPLETIONS_PATH = "/chat/completions";

// Named OpenAI-compatible endpoints. The base URL, model and key env names are
// all constructor parameters; these presets just keep the probe and docs from
// repeating them.
export const VISION_CHAT_PRESETS = {
  neuraldeep: {
    baseUrl: "https://api.neuraldeep.ru/v1",
    model: "qwen4-35b-a3b-noreason",
    keyEnvs: ["NEURALDEEP_API_KEY", "NEURALDEEP_API_KEY_P0"],
    maxTokens: CHAT_DEFAULT_MAX_TOKENS,
  },
  "agent-zero": {
    baseUrl: "https://llm.agent-zero.ai/v1",
    model: "qwen3-vl-235b-a22b",
    keyEnvs: ["AGENT_ZERO_API_KEY_P0"],
    maxTokens: CHAT_DEFAULT_MAX_TOKENS,
  },
  "agent-zero-reasoning": {
    baseUrl: "https://llm.agent-zero.ai/v1",
    model: "qwen-4-35b-a3b",
    keyEnvs: ["AGENT_ZERO_API_KEY_P0"],
    maxTokens: CHAT_DEFAULT_MAX_TOKENS,
  },
};

function errorMessage(err) {
  if (err && typeof err === "object" && typeof err.message === "string") {
    return err.message;
  }
  return String(err);
}

/** Error result the controller maps to escalate (missing_answers): answers is
 *  null, so no decision can be read from it. Carries no request or key text. */
export function errorResult(
  err,
  { latencyMs = null, model = null, imageSha256 = null, transport = null } = {},
) {
  const result = {
    answers: null,
    error: errorMessage(err),
    latencyMs: Number.isFinite(latencyMs) ? latencyMs : null,
    usage: null,
    model,
  };
  if (imageSha256) result.imageSha256 = imageSha256;
  if (transport) result.transport = transport;
  return result;
}

function usageTokens(usage) {
  if (!usage || typeof usage !== "object") return null;
  const input =
    usage.input_tokens ??
    usage.prompt_tokens ??
    usage.input ??
    usage.total_input_tokens ??
    null;
  const output =
    usage.output_tokens ??
    usage.completion_tokens ??
    usage.output ??
    usage.total_output_tokens ??
    null;
  const inTok = Number(input);
  const outTok = Number(output);
  if (!Number.isFinite(inTok) && !Number.isFinite(outTok)) return null;
  return {
    input_tokens: Number.isFinite(inTok) ? inTok : null,
    output_tokens: Number.isFinite(outTok) ? outTok : null,
  };
}

/**
 * Read a local PNG/JPEG/WebP into a data URI with its byte count and sha256.
 * Refuses a file over the size guard, a type outside the image allowlist, a
 * missing sha256 on the reference, and a sha256 that does not match the bytes.
 * `baseDir` resolves a relative frame path against the fixture directory.
 */
export function imageDataUri(
  ref,
  { baseDir = process.cwd(), maxBytes = IMAGE_MAX_BYTES } = {},
) {
  if (!ref || typeof ref !== "object" || Array.isArray(ref)) {
    throw new Error("image: frame carries no image reference");
  }
  if (typeof ref.path !== "string" || !ref.path) {
    throw new Error("image: image reference path must be a non-empty string");
  }
  const ext = extname(ref.path).toLowerCase();
  const fromExt = IMAGE_MIME_BY_EXT[ext] ?? null;
  const mime = typeof ref.mime === "string" ? ref.mime : fromExt;
  if (!mime || !IMAGE_MIMES.has(mime)) {
    throw new Error(
      `image: ${ref.path} has unsupported image type ${JSON.stringify(ref.mime ?? fromExt)}`,
    );
  }
  if (fromExt && ref.mime && ref.mime !== fromExt) {
    throw new Error(
      `image: ${ref.path} declares mime ${ref.mime} but its extension is ${fromExt}`,
    );
  }
  if (ref.sha256 == null || ref.sha256 === "") {
    throw new Error(`image: ${ref.path} has no sha256 to verify against`);
  }
  if (typeof ref.sha256 !== "string" || !SHA256_HEX.test(ref.sha256)) {
    throw new Error(`image: ${ref.path} sha256 must be 64 lowercase hex`);
  }
  const filePath = isAbsolute(ref.path) ? ref.path : resolve(baseDir, ref.path);
  let bytes;
  try {
    bytes = readFileSync(filePath);
  } catch (err) {
    throw new Error(`image: cannot read ${ref.path}: ${errorMessage(err)}`);
  }
  if (bytes.length > maxBytes) {
    throw new Error(
      `image: ${ref.path} is ${bytes.length} bytes, over the ${maxBytes} byte guard`,
    );
  }
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  if (sha256 !== ref.sha256) {
    throw new Error(
      `image: sha256 mismatch for ${ref.path}: frame says ${ref.sha256}, file is ${sha256}`,
    );
  }
  return {
    path: ref.path,
    mime,
    bytes: bytes.length,
    sha256,
    dataUri: `data:${mime};base64,${bytes.toString("base64")}`,
  };
}

/**
 * One System One decision request. POSTs { model, state: null, images,
 * questions } to llama-server's /v1/systemone and returns { answers, latencyMs,
 * usage, model }. Throws on network, HTTP, non-JSON or missing answers; the
 * transport adapter catches it into an error result.
 */
export async function systemOneDecide(
  { model = SYSTEMONE_DEFAULT_MODEL, state = null, images, questions } = {},
  {
    url = SYSTEMONE_DEFAULT_URL,
    timeoutMs = SYSTEMONE_TIMEOUT_MS,
    fetchImpl = fetch,
  } = {},
) {
  if (!questions || typeof questions !== "object") {
    throw new Error("vision: systemone request has no questions");
  }
  if (typeof fetchImpl !== "function") throw new Error("vision: no fetch");
  const body = {
    model: model || SYSTEMONE_DEFAULT_MODEL,
    state,
    images,
    questions,
  };
  const started = performance.now();
  const response = await fetchImpl(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(
      Math.max(1, Number(timeoutMs) || SYSTEMONE_TIMEOUT_MS),
    ),
  });
  const latencyMs = Math.round(performance.now() - started);
  if (!response.ok) {
    throw new Error(
      `vision: systemone HTTP ${response.status} after ${latencyMs} ms`,
    );
  }
  let payload;
  try {
    payload = await response.json();
  } catch {
    throw new Error(
      `vision: systemone response was not JSON after ${latencyMs} ms`,
    );
  }
  if (!payload || typeof payload.answers !== "object" || !payload.answers) {
    throw new Error("vision: systemone response has no answers map");
  }
  return {
    answers: payload.answers,
    latencyMs,
    usage: usageTokens(payload.usage),
    model: payload.model ?? model ?? SYSTEMONE_DEFAULT_MODEL,
  };
}

/**
 * Transport over a System One decision endpoint for the controller. The frame's
 * image reference is read and verified per request; the request body keeps
 * state null because the image is the whole state. `callGateway` is injected.
 */
export function createSystemOneVisionTransport({
  callGateway = systemOneDecide,
  url = SYSTEMONE_DEFAULT_URL,
  model = SYSTEMONE_DEFAULT_MODEL,
  timeoutMs = SYSTEMONE_TIMEOUT_MS,
  fetchImpl,
  baseDir,
  imageOptions = {},
} = {}) {
  let requests = 0;
  const readImage = (request) =>
    imageDataUri(request?.image, { baseDir, ...imageOptions });

  const mapResult = (result, reqModel, image) => {
    if (!result || typeof result !== "object") {
      return errorResult(new Error("vision: systemone returned no result"), {
        model: reqModel,
        imageSha256: image.sha256,
        transport: "systemone",
      });
    }
    if (typeof result.error === "string" && result.error) {
      return errorResult(new Error(result.error), {
        latencyMs: result.latencyMs,
        model: result.model ?? reqModel,
        imageSha256: image.sha256,
        transport: "systemone",
      });
    }
    if (!result.answers || typeof result.answers !== "object") {
      return errorResult(
        new Error("vision: systemone response has no answers map"),
        {
          latencyMs: result.latencyMs,
          model: result.model ?? reqModel,
          imageSha256: image.sha256,
          transport: "systemone",
        },
      );
    }
    return {
      answers: result.answers,
      latencyMs: Number.isFinite(result.latencyMs) ? result.latencyMs : null,
      usage: result.usage ?? null,
      model: result.model ?? reqModel,
      imageSha256: image.sha256,
      transport: "systemone",
    };
  };

  const transport = (request) => {
    // The configured model names this endpoint; the controller's model field
    // stays the text gateway model and is not sent here.
    const reqModel = model;
    let image;
    try {
      image = readImage(request);
    } catch (err) {
      return errorResult(err, { model: reqModel, transport: "systemone" });
    }
    const payload = {
      model: reqModel,
      state: null,
      images: [image.dataUri],
      questions: request?.questions,
    };
    requests++;
    let pending;
    try {
      pending = callGateway(payload, {
        url,
        model: reqModel,
        timeoutMs,
        fetchImpl,
        imageSha256: image.sha256,
        imageBytes: image.bytes,
      });
    } catch (err) {
      return errorResult(err, {
        model: reqModel,
        imageSha256: image.sha256,
        transport: "systemone",
      });
    }
    if (pending && typeof pending.then === "function") {
      return pending.then(
        (result) => mapResult(result, reqModel, image),
        (err) =>
          errorResult(err, {
            model: reqModel,
            imageSha256: image.sha256,
            transport: "systemone",
          }),
      );
    }
    return mapResult(pending, reqModel, image);
  };
  transport.getRequestCount = () => requests;
  transport.endpoint = url;
  transport.model = model;
  transport.kind = "systemone";
  return transport;
}

function readZshenv(env) {
  try {
    const home = env?.HOME || homedir();
    return readFileSync(join(home, ".zshenv"), "utf8");
  } catch {
    return "";
  }
}

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Resolve one of the named keys from the environment, then ~/.zshenv. The
 *  key is returned to the caller only; nothing logs or prints it. */
export function resolveApiKey({
  names = CHAT_DEFAULT_KEY_ENVS,
  env = process.env,
  zshenvText,
} = {}) {
  const list = Array.isArray(names) ? names : [names];
  const file = zshenvText === undefined ? readZshenv(env) : String(zshenvText);
  // The environment wins over ~/.zshenv whichever name carries the key.
  for (const name of list) {
    if (typeof name !== "string" || !name) continue;
    const fromEnv = String(env?.[name] ?? "").trim();
    if (fromEnv) return { key: fromEnv, source: name, from: "env" };
  }
  for (const name of list) {
    if (typeof name !== "string" || !name) continue;
    const match = new RegExp(
      `^\\s*export\\s+${escapeRegExp(name)}=(.*)$`,
      "m",
    ).exec(file);
    if (match) {
      const value = match[1].trim().replace(/^(['"])(.*)\1$/, "$2");
      if (value) return { key: value, source: name, from: "zshenv" };
    }
  }
  return { key: null, source: null, from: null };
}

function describeCriteria(criteria) {
  if (!criteria || typeof criteria !== "object") return "(none)";
  return Object.entries(criteria)
    .map(([name, description]) =>
      description ? `${name} (${description})` : name,
    )
    .join("; ");
}

/** The user prompt for a vision chat model: the goal, the compacted text
 *  projection when the frame has one, the four typed questions, and the exact
 *  JSON shape to answer with. */
export function buildVisionChatPrompt({ goal, state, questions } = {}) {
  const lines = [];
  lines.push(
    "Answer the typed decision questions about the attached screenshot.",
  );
  lines.push(
    `Goal: ${String(goal ?? state?.goal_text ?? "") || "(no goal text)"}`,
  );
  const screen = state?.screen_state;
  if (screen && typeof screen === "object") {
    const elements = Array.isArray(screen.elements) ? screen.elements : [];
    lines.push(
      `Screen state: app=${screen.app ?? ""}; window=${screen.window_title ?? ""}; focused=${screen.focused ?? "none"}; elements=${elements.length}.`,
    );
    for (const el of elements.slice(0, 120)) {
      lines.push(
        `- ${el.id}: ${el.role} "${el.label}"${el.checked === true ? " (checked)" : ""}`,
      );
    }
  }
  lines.push("Questions:");
  const action = questions?.action;
  const target = questions?.target;
  const goalReached = questions?.goal_reached;
  const safe = questions?.next_action_safe;
  lines.push(
    `- action (choice): ${action?.instructions ?? ""} Options: ${describeCriteria(action?.criteria)}`,
  );
  lines.push(
    `- target (choice): ${target?.instructions ?? ""} Options: ${describeCriteria(target?.criteria)}`,
  );
  lines.push(
    `- goal_reached (probability 0..1 that true): ${goalReached?.instructions ?? ""}`,
  );
  lines.push(
    `- next_action_safe (probability 0..1 that true): ${safe?.instructions ?? ""}`,
  );
  lines.push(
    "Reply with one JSON object and nothing else:",
    '{"action":{"choice":"<action option>","confidence":<0..1>},"target":{"choice":"<target option>","confidence":<0..1>},"goal_reached":<0..1>,"next_action_safe":<0..1>}',
  );
  return lines.join("\n");
}

function probabilityOf(value) {
  if (typeof value === "boolean") return value ? 1 : 0;
  let n = value;
  if (typeof n === "string" && n.trim() !== "") n = Number(n);
  if (typeof n !== "number" || !Number.isFinite(n) || n < 0 || n > 1) {
    return null;
  }
  return n;
}

function parseChoiceAnswer(entry, criteria, label) {
  const options = criteria && typeof criteria === "object" ? criteria : {};
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    throw new Error(`vision-chat: ${label} answer is missing`);
  }
  const choice = entry.choice;
  if (typeof choice !== "string" || !(choice in options)) {
    throw new Error(
      `vision-chat: ${label} choice ${JSON.stringify(choice)} is not one of ${Object.keys(options).join(", ")}`,
    );
  }
  let confidence = probabilityOf(entry.confidence);
  const given = entry.probabilities;
  if (
    confidence == null &&
    given &&
    typeof given === "object" &&
    !Array.isArray(given)
  ) {
    confidence = probabilityOf(given[choice]);
  }
  if (confidence == null) {
    throw new Error(`vision-chat: ${label} has no confidence between 0 and 1`);
  }
  const probabilities = { [choice]: confidence };
  if (given && typeof given === "object" && !Array.isArray(given)) {
    for (const [name, value] of Object.entries(given)) {
      const p = probabilityOf(value);
      if (p != null) probabilities[name] = p;
    }
  }
  return {
    type: "choice",
    choice,
    probabilities,
    confidence,
  };
}

function parseNoulAnswer(value, label) {
  const raw =
    value && typeof value === "object" && !Array.isArray(value)
      ? (value.noul ?? value.probability)
      : value;
  const p = probabilityOf(raw);
  if (p == null) {
    throw new Error(
      `vision-chat: ${label} is not a probability between 0 and 1`,
    );
  }
  return { type: "noul", noul: p };
}

/**
 * Parse the model's JSON reply into the controller's answers shape. Accepts a
 * bare object or one wrapped in a code fence or prose, boolean or numeric noul
 * answers, and confidence or probabilities for choices. Anything missing or
 * out of range throws; the transport turns the throw into an error result.
 */
export function parseVisionChatReply(content, questions) {
  if (typeof content !== "string" || !content.trim()) {
    throw new Error("vision-chat: reply is empty");
  }
  let text = content.trim();
  const fence = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(text);
  if (fence) text = fence[1].trim();
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start === -1 || end === -1 || end <= start) {
    throw new Error("vision-chat: reply has no JSON object");
  }
  let parsed;
  try {
    parsed = JSON.parse(text.slice(start, end + 1));
  } catch (err) {
    throw new Error(
      `vision-chat: reply JSON did not parse: ${errorMessage(err)}`,
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("vision-chat: reply JSON is not an object");
  }
  return {
    action: parseChoiceAnswer(
      parsed.action,
      questions?.action?.criteria,
      "action",
    ),
    target: parseChoiceAnswer(
      parsed.target,
      questions?.target?.criteria,
      "target",
    ),
    goal_reached: parseNoulAnswer(parsed.goal_reached, "goal_reached"),
    next_action_safe: parseNoulAnswer(
      parsed.next_action_safe,
      "next_action_safe",
    ),
  };
}

function contentOfMessage(payload) {
  const message = payload?.choices?.[0]?.message;
  const content = message?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const parts = content
      .map((part) =>
        typeof part === "string"
          ? part
          : typeof part?.text === "string"
            ? part.text
            : "",
      )
      .filter(Boolean);
    if (parts.length) return parts.join("");
  }
  return null;
}

/**
 * One OpenAI-compatible vision chat completion. POSTs { model, messages,
 * temperature: 0, max_tokens } to /chat/completions and returns { content,
 * latencyMs, usage, model }. The key is sent as a bearer header and never
 * logged. Throws on network, HTTP, non-JSON or empty content; the transport
 * adapter catches it into an error result.
 */
export async function chatCompletion(
  {
    model = CHAT_DEFAULT_MODEL,
    messages,
    temperature = 0,
    maxTokens = CHAT_DEFAULT_MAX_TOKENS,
  } = {},
  {
    url,
    baseUrl = CHAT_DEFAULT_BASE_URL,
    key,
    timeoutMs = CHAT_TIMEOUT_MS,
    fetchImpl = fetch,
  } = {},
) {
  if (!key) throw new Error("vision-chat: no API key");
  if (!Array.isArray(messages) || !messages.length) {
    throw new Error("vision-chat: request has no messages");
  }
  if (typeof fetchImpl !== "function") throw new Error("vision-chat: no fetch");
  const endpoint =
    url ?? `${String(baseUrl).replace(/\/$/, "")}${CHAT_COMPLETIONS_PATH}`;
  const body = {
    model: model || CHAT_DEFAULT_MODEL,
    messages,
    temperature,
    max_tokens: maxTokens,
  };
  const started = performance.now();
  const response = await fetchImpl(endpoint, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(
      Math.max(1, Number(timeoutMs) || CHAT_TIMEOUT_MS),
    ),
  });
  const latencyMs = Math.round(performance.now() - started);
  if (!response.ok) {
    throw new Error(
      `vision-chat: HTTP ${response.status} after ${latencyMs} ms`,
    );
  }
  let payload;
  try {
    payload = await response.json();
  } catch {
    throw new Error(`vision-chat: response was not JSON after ${latencyMs} ms`);
  }
  const content = contentOfMessage(payload);
  if (content == null) {
    throw new Error("vision-chat: response has no message content");
  }
  return {
    content,
    latencyMs,
    usage: usageTokens(payload.usage),
    model: payload.model ?? model ?? CHAT_DEFAULT_MODEL,
  };
}

/**
 * Transport over an OpenAI-compatible vision chat model for the controller.
 * The base URL, model, key env name(s) and request budget are all parameters;
 * `callChat` is injected. The frame's image becomes an image_url data URI part
 * next to the typed question prompt, and the reply is parsed into the same
 * answers shape the System One transport produces.
 */
export function createVisionChatTransport({
  callChat = chatCompletion,
  baseUrl = CHAT_DEFAULT_BASE_URL,
  url,
  model = CHAT_DEFAULT_MODEL,
  apiKeyEnv = CHAT_DEFAULT_KEY_ENVS,
  apiKeyEnvs,
  timeoutMs = CHAT_TIMEOUT_MS,
  maxTokens = CHAT_DEFAULT_MAX_TOKENS,
  env = process.env,
  zshenvText,
  fetchImpl,
  baseDir,
  imageOptions = {},
} = {}) {
  const keyNames = apiKeyEnvs ?? apiKeyEnv ?? CHAT_DEFAULT_KEY_ENVS;
  const keyNameList = Array.isArray(keyNames) ? keyNames : [keyNames];
  const resolved = resolveApiKey({ names: keyNameList, env, zshenvText });
  const endpoint =
    url ?? `${String(baseUrl).replace(/\/$/, "")}${CHAT_COMPLETIONS_PATH}`;
  let requests = 0;

  const mapResult = (result, reqModel, image) => {
    if (!result || typeof result !== "object") {
      return errorResult(new Error("vision-chat: call returned no result"), {
        model: reqModel,
        imageSha256: image.sha256,
        transport: "vision-chat",
      });
    }
    if (typeof result.error === "string" && result.error) {
      return errorResult(new Error(result.error), {
        latencyMs: result.latencyMs,
        model: result.model ?? reqModel,
        imageSha256: image.sha256,
        transport: "vision-chat",
      });
    }
    let answers;
    try {
      answers = parseVisionChatReply(
        result.content ?? result.reply,
        result.questions,
      );
    } catch (err) {
      return errorResult(err, {
        latencyMs: result.latencyMs,
        model: result.model ?? reqModel,
        imageSha256: image.sha256,
        transport: "vision-chat",
      });
    }
    return {
      answers,
      latencyMs: Number.isFinite(result.latencyMs) ? result.latencyMs : null,
      usage: result.usage ?? null,
      model: result.model ?? reqModel,
      imageSha256: image.sha256,
      transport: "vision-chat",
    };
  };

  const transport = (request) => {
    // The configured model names this endpoint; the controller's model field
    // stays the text gateway model and is not sent here.
    const reqModel = model;
    if (!resolved.key) {
      return errorResult(
        new Error(
          `vision-chat: no API key in ${keyNameList.join(" or ")} (environment or ~/.zshenv)`,
        ),
        { model: reqModel, transport: "vision-chat" },
      );
    }
    let image;
    try {
      image = imageDataUri(request?.image, { baseDir, ...imageOptions });
    } catch (err) {
      return errorResult(err, { model: reqModel, transport: "vision-chat" });
    }
    const prompt = buildVisionChatPrompt({
      goal: request?.goal ?? request?.state?.goal_text,
      state: request?.state,
      questions: request?.questions,
    });
    const messages = [
      {
        role: "system",
        content:
          "You answer typed decision questions about a screenshot. Reply with exactly one JSON object and no prose.",
      },
      {
        role: "user",
        content: [
          { type: "text", text: prompt },
          { type: "image_url", image_url: { url: image.dataUri } },
        ],
      },
    ];
    const body = {
      model: reqModel,
      messages,
      temperature: 0,
      maxTokens,
    };
    requests++;
    let pending;
    try {
      pending = callChat(body, {
        url: endpoint,
        key: resolved.key,
        timeoutMs,
        fetchImpl,
        maxTokens,
        imageSha256: image.sha256,
        imageBytes: image.bytes,
        questions: request?.questions,
      });
    } catch (err) {
      return errorResult(err, {
        model: reqModel,
        imageSha256: image.sha256,
        transport: "vision-chat",
      });
    }
    if (pending && typeof pending.then === "function") {
      return pending.then(
        (result) => {
          const withQuestions =
            result && typeof result === "object"
              ? { ...result, questions: result.questions ?? request?.questions }
              : result;
          return mapResult(withQuestions, reqModel, image);
        },
        (err) =>
          errorResult(err, {
            model: reqModel,
            imageSha256: image.sha256,
            transport: "vision-chat",
          }),
      );
    }
    return mapResult(
      { ...pending, questions: pending?.questions ?? request?.questions },
      reqModel,
      image,
    );
  };
  transport.getRequestCount = () => requests;
  transport.keySource = resolved.source;
  transport.keyFrom = resolved.from;
  transport.endpoint = endpoint;
  transport.model = model;
  transport.kind = "vision-chat";
  return transport;
}
