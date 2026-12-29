// Decision gateway client for the controller loop: provider routing, typed
// request bodies and image assets. One POST carries a text state and a map of
// typed questions; the response returns one typed answer per question key.
//
// Providers are plain config objects { id, baseUrl, model, keyEnv, keyEnvs,
// timeoutMs }; keyEnv is the first name of keyEnvs for compatibility and
// status display. Built-in presets put agent-zero first and venice second.
// decide() tries them in order and falls over on transport errors, timeouts,
// HTTP 429/5xx and non-JSON replies; other 4xx replies stop the chain because
// the payload is wrong and another provider would reject it too. Keys resolve
// from the environment then ~/.zshenv and are never printed, logged or stored
// in a result.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { extname, isAbsolute, join, resolve } from "node:path";

export const DEFAULT_MODEL = "jev-latest";
export const DEFAULT_TIMEOUT_MS = 20000;
export const INTERACTIVE_TIMEOUT_MS = 12000;
export const SHADOW_TIMEOUT_MS = 20000;
export const DECISIONS_PATH = "/decisions";
export const DEFAULT_URL = "https://llm.agent-zero.ai/v1/decisions";

// Legacy key list kept for resolveKey() and the controller's injected live
// transport; provider routing reads each provider's own keyEnvs list (or
// keyEnv when a provider carries only the single name).
export const KEY_NAMES = ["AGENT_ZERO_API_KEY_P0", "TYPESAFE_API_KEY"];

export const PROVIDER_PRESETS = {
  "agent-zero": {
    id: "agent-zero",
    baseUrl: "https://llm.agent-zero.ai/v1",
    model: DEFAULT_MODEL,
    keyEnv: "AGENT_ZERO_API_KEY_P0",
    keyEnvs: ["AGENT_ZERO_API_KEY_P0", "TYPESAFE_API_KEY"],
    timeoutMs: INTERACTIVE_TIMEOUT_MS,
  },
  venice: {
    id: "venice",
    baseUrl: "https://api.venice.ai/api/v1",
    model: DEFAULT_MODEL,
    keyEnv: "VENICE_API_KEY",
    keyEnvs: ["VENICE_API_KEY", "VENICE_API_KEY_P0", "VENICE_API_KEY_P1"],
    timeoutMs: INTERACTIVE_TIMEOUT_MS,
  },
};

export const DEFAULT_PROVIDERS = [
  PROVIDER_PRESETS["agent-zero"],
  PROVIDER_PRESETS.venice,
];

// Models Venice serves on the same decisions endpoint. jev-latest resolves to
// the current Jev; jev-1-16-0 pins 1.16; clef-api is Cloudflare's System One
// model behind the same typed question shape.
export const VENICE_DECISION_MODELS = ["jev-latest", "jev-1-16-0", "clef-api"];

// Image assets travel in the request `assets` map, never in an `images` array:
// both gateways reject every images form tried (HTTP 400 Invalid request).
// Both gateways reject decoded images whose short side is under 320 px
// (320x240 and 96x64 fail "Invalid image dimensions."; 320x320 and 640x400
// pass), so the client refuses them before spending a request.
export const ASSET_MAX_BYTES = 2 * 1024 * 1024;
export const ASSET_MIN_SHORT_SIDE = 320;
export const ASSET_FORMATS = ["png", "jpg", "jpeg"];
export const SHA256_HEX = /^[0-9a-f]{64}$/;

const PNG_SIGNATURE = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);
const JPEG_SOF_MARKERS = new Set([
  0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf,
]);

/** Request body for one decision. The state is text/JSON only; an attached
 *  image is an entry in `assets`, keyed by the name the questions refer to. */
export function buildRequest({
  state,
  questions,
  model = DEFAULT_MODEL,
  assets,
} = {}) {
  const body = { model: model || DEFAULT_MODEL, state, questions };
  if (assets !== undefined) body.assets = assets;
  return body;
}

/** Map a noul probability to a three-way action at two thresholds. */
export function classify(
  p,
  { askAt = 0.7, deferBelow = 0.3, low = "escalate" } = {},
) {
  if (typeof p !== "number" || !Number.isFinite(p)) {
    throw new Error("jev: noul probability is not a finite number");
  }
  if (p >= askAt) return "yes";
  if (p <= deferBelow) return "no";
  return low;
}

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function positiveNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function keyNamesOf(names) {
  if (Array.isArray(names))
    return names.filter((n) => typeof n === "string" && n);
  return typeof names === "string" && names ? [names] : KEY_NAMES;
}

function readZshenv(env) {
  try {
    const home = env?.HOME || homedir();
    return readFileSync(join(home, ".zshenv"), "utf8");
  } catch {
    return "";
  }
}

/** Resolve one of the named keys from the environment, then ~/.zshenv. The
 *  key is returned to the caller only; nothing here logs or prints it. */
export function resolveKey({
  env = process.env,
  zshenvText,
  names = KEY_NAMES,
} = {}) {
  const list = keyNamesOf(names);
  const file = zshenvText === undefined ? readZshenv(env) : String(zshenvText);
  for (const name of list) {
    const fromEnv = String(env?.[name] ?? "").trim();
    if (fromEnv) return { key: fromEnv, source: name, from: "env" };
  }
  for (const name of list) {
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

function providerKeyNames(provider) {
  if (Array.isArray(provider?.keyEnvs)) return keyNamesOf(provider.keyEnvs);
  if (typeof provider?.keyEnv === "string" && provider.keyEnv) {
    return [provider.keyEnv];
  }
  return KEY_NAMES;
}

export function resolveProviderKey(
  provider,
  { env = process.env, zshenvText } = {},
) {
  return resolveKey({ env, zshenvText, names: providerKeyNames(provider) });
}

function providerEndpoint(provider) {
  if (typeof provider.endpoint === "string" && provider.endpoint) {
    return provider.endpoint;
  }
  const base = String(provider.baseUrl ?? "").replace(/\/+$/, "");
  if (!base)
    throw new Error(`decision: provider ${provider.id} has no baseUrl`);
  return `${base}${DECISIONS_PATH}`;
}

// ── Image assets ────────────────────────────────────────────────────────────

/** Decode PNG or JPEG pixel dimensions from the file bytes. Only the header
 *  is read: PNG IHDR, JPEG SOF marker. Throws on a truncated or non-image
 *  buffer. */
export function imageDimensions(bytes, kind) {
  if (!Buffer.isBuffer(bytes) && !(bytes instanceof Uint8Array)) {
    throw new Error("asset: image bytes must be a buffer");
  }
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  const format = String(kind ?? "").toLowerCase();
  if (format === "png" || format === "image/png") {
    if (buf.length < 24 || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
      throw new Error("asset: file is not a PNG image");
    }
    if (buf.subarray(12, 16).toString("ascii") !== "IHDR") {
      throw new Error("asset: PNG header has no IHDR chunk");
    }
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  if (format === "jpg" || format === "jpeg" || format === "image/jpeg") {
    if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) {
      throw new Error("asset: file is not a JPEG image");
    }
    let offset = 2;
    while (offset + 4 <= buf.length) {
      if (buf[offset] !== 0xff) {
        throw new Error("asset: JPEG marker stream is malformed");
      }
      while (offset < buf.length && buf[offset] === 0xff) offset += 1;
      if (offset >= buf.length) break;
      const marker = buf[offset];
      offset += 1;
      if (marker === 0xd8 || marker === 0xd9 || marker === 0x01) continue;
      if (marker >= 0xd0 && marker <= 0xd7) continue;
      if (offset + 2 > buf.length) break;
      const length = buf.readUInt16BE(offset);
      if (length < 2 || offset + length > buf.length) {
        throw new Error("asset: JPEG segment length is invalid");
      }
      if (JPEG_SOF_MARKERS.has(marker)) {
        if (length < 7) throw new Error("asset: JPEG SOF segment too short");
        return {
          height: buf.readUInt16BE(offset + 3),
          width: buf.readUInt16BE(offset + 5),
        };
      }
      if (marker === 0xda) break; // start of scan before any SOF
      offset += length;
    }
    throw new Error("asset: JPEG has no SOF dimension marker");
  }
  throw new Error(`asset: unsupported image format ${JSON.stringify(kind)}`);
}

function assetFormatOf(ref) {
  if (!ref || typeof ref !== "object" || Array.isArray(ref)) {
    throw new Error("asset: image reference must be an object");
  }
  if (typeof ref.path !== "string" || !ref.path) {
    throw new Error("asset: image reference path must be a non-empty string");
  }
  const ext = extname(ref.path).toLowerCase();
  const byExt = { ".png": "png", ".jpg": "jpg", ".jpeg": "jpeg" }[ext];
  const mime = typeof ref.mime === "string" ? ref.mime : null;
  if (!byExt && mime !== "image/png" && mime !== "image/jpeg") {
    throw new Error(
      `asset: ${ref.path} must be a PNG or JPEG image (got ${JSON.stringify(ref.mime ?? ext)})`,
    );
  }
  if (mime && mime !== "image/png" && mime !== "image/jpeg") {
    throw new Error(
      `asset: ${ref.path} has unsupported image type ${JSON.stringify(mime)}`,
    );
  }
  if (byExt === "png" && mime && mime !== "image/png") {
    throw new Error(
      `asset: ${ref.path} declares mime ${mime} but is a PNG path`,
    );
  }
  if ((byExt === "jpg" || byExt === "jpeg") && mime && mime !== "image/jpeg") {
    throw new Error(
      `asset: ${ref.path} declares mime ${mime} but is a JPEG path`,
    );
  }
  if (byExt)
    return {
      format: byExt,
      mime: byExt === "png" ? "image/png" : "image/jpeg",
    };
  return { format: mime === "image/png" ? "png" : "jpg", mime };
}

function readLocalImage(ref, baseDir) {
  const filePath = isAbsolute(ref.path) ? ref.path : resolve(baseDir, ref.path);
  try {
    return readFileSync(filePath);
  } catch (err) {
    throw new Error(`asset: cannot read ${ref.path}: ${err?.message ?? err}`);
  }
}

/** Build a complete image reference from a local PNG/JPEG path: sha256 of the
 *  bytes, mime, and decoded dimensions. */
export function imageRefFromPath(path, { baseDir = process.cwd() } = {}) {
  const ext = extname(path).toLowerCase();
  const byExt = { ".png": "png", ".jpg": "jpg", ".jpeg": "jpeg" }[ext];
  if (!byExt) {
    throw new Error(`asset: ${path} must be a PNG or JPEG image`);
  }
  const bytes = readLocalImage({ path }, baseDir);
  if (bytes.length > ASSET_MAX_BYTES) {
    throw new Error(
      `asset: ${path} is ${bytes.length} bytes, over the ${ASSET_MAX_BYTES} byte guard`,
    );
  }
  const dims = imageDimensions(bytes, byExt);
  const mime = byExt === "png" ? "image/png" : "image/jpeg";
  return {
    path,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    mime,
    width: dims.width,
    height: dims.height,
  };
}

/**
 * Validate one frame image and build the `assets` entry the gateways accept:
 * `{ [name]: { data_base64, format } }`. Guards: PNG/JPEG only, 2 MiB ceiling,
 * sha256 required on the reference and matching the file bytes, decoded short
 * side at least 320 px. Returns `{ assets, meta }`; meta carries no pixels.
 */
export function assetFromImage(
  image,
  {
    name = "screen",
    baseDir = process.cwd(),
    maxBytes = ASSET_MAX_BYTES,
    minShortSide = ASSET_MIN_SHORT_SIDE,
  } = {},
) {
  if (typeof name !== "string" || !/^[A-Za-z0-9_.-]+$/.test(name)) {
    throw new Error(
      `asset: name ${JSON.stringify(name)} must be a simple identifier`,
    );
  }
  let ref = image;
  if (typeof ref === "string") {
    ref = imageRefFromPath(ref, { baseDir });
    ref.path = image;
  }
  const { format, mime } = assetFormatOf(ref);
  if (ref.sha256 == null || ref.sha256 === "") {
    throw new Error(`asset: ${ref.path} has no sha256 to verify against`);
  }
  if (typeof ref.sha256 !== "string" || !SHA256_HEX.test(ref.sha256)) {
    throw new Error(`asset: ${ref.path} sha256 must be 64 lowercase hex`);
  }
  const bytes = readLocalImage(ref, baseDir);
  if (bytes.length > maxBytes) {
    throw new Error(
      `asset: ${ref.path} is ${bytes.length} bytes, over the ${maxBytes} byte guard`,
    );
  }
  const dims = imageDimensions(bytes, format);
  const shortSide = Math.min(dims.width, dims.height);
  if (shortSide < minShortSide) {
    throw new Error(
      `asset: ${ref.path} is ${dims.width}x${dims.height}; the short side must be at least ${minShortSide} px (gateways reject smaller images)`,
    );
  }
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  if (sha256 !== ref.sha256) {
    throw new Error(
      `asset: sha256 mismatch for ${ref.path}: reference says ${ref.sha256}, file is ${sha256}`,
    );
  }
  const asset = { data_base64: bytes.toString("base64"), format };
  return {
    assets: { [name]: asset },
    meta: {
      name,
      format,
      mime,
      width: dims.width,
      height: dims.height,
      bytes: bytes.length,
      sha256,
    },
  };
}

// ── Provider request and routing ────────────────────────────────────────────

async function requestOnce({ url, key, body, timeoutMs, fetchImpl }) {
  const started = performance.now();
  let response;
  try {
    response = await fetchImpl(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(
        Math.max(1, Number(timeoutMs) || DEFAULT_TIMEOUT_MS),
      ),
    });
  } catch (err) {
    const latencyMs = Math.round(performance.now() - started);
    const isTimeout =
      err?.name === "TimeoutError" || err?.name === "AbortError";
    const wrapped = new Error(
      isTimeout
        ? `decision: request timed out after ${latencyMs} ms`
        : `decision: transport error after ${latencyMs} ms: ${err?.message ?? err}`,
    );
    wrapped.code = isTimeout ? "timeout" : "transport";
    wrapped.latencyMs = latencyMs;
    wrapped.retryable = err?.retryable !== false;
    throw wrapped;
  }
  const latencyMs = Math.round(performance.now() - started);
  if (!response.ok) {
    let detail = "";
    try {
      const rawText = await response.text();
      detail = String(rawText ?? "")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 240);
    } catch {
      detail = "";
    }
    const err = new Error(
      `decision: HTTP ${response.status} after ${latencyMs} ms${detail ? `: ${detail}` : ""}`,
    );
    if (detail) err.detail = detail;
    err.status = response.status;
    err.latencyMs = latencyMs;
    err.retryable = response.status === 429 || response.status >= 500;
    throw err;
  }
  let payload;
  try {
    payload = await response.json();
  } catch {
    const err = new Error(
      `decision: response was not JSON after ${latencyMs} ms`,
    );
    err.status = response.status;
    err.latencyMs = latencyMs;
    err.retryable = true;
    throw err;
  }
  if (!payload || typeof payload.answers !== "object" || !payload.answers) {
    const err = new Error("decision: response has no answers map");
    err.status = response.status;
    err.latencyMs = latencyMs;
    err.retryable = true;
    throw err;
  }
  return {
    answers: payload.answers,
    latencyMs,
    usage: payload.usage ?? null,
    model: payload.model ?? body.model,
  };
}

function providerListFor(request, options) {
  if (options.url || (options.key && !options.providers && !options.provider)) {
    return [
      {
        id: "direct",
        endpoint: options.url ?? DEFAULT_URL,
        model: request.model ?? DEFAULT_MODEL,
        key: options.key ?? null,
        timeoutMs: options.timeoutMs,
      },
    ];
  }
  const list =
    Array.isArray(options.providers) && options.providers.length
      ? options.providers
      : Array.isArray(request.providers) && request.providers.length
        ? request.providers
        : DEFAULT_PROVIDERS;
  const pin = request.provider ?? options.provider;
  if (pin) {
    const pinned =
      typeof pin === "string"
        ? (list.find((p) => p.id === pin) ?? PROVIDER_PRESETS[pin])
        : pin;
    if (!pinned) throw new Error(`decision: unknown provider "${pin}"`);
    return [pinned];
  }
  return list;
}

/**
 * One decision over the provider chain. Returns { answers, latencyMs, usage,
 * model, provider, attempts }. `provider` (request or options) pins a single
 * provider and bypasses failover. Fallback happens on transport error,
 * timeout, HTTP 429/5xx and non-JSON replies; any other HTTP 4xx throws
 * immediately with the attempts already recorded.
 *
 * `options.fetchImpl` keeps tests and replay off the network. `options.image`
 * (or request.image) is turned into an `assets` entry named by assetName.
 * Per-provider timeout precedence: explicit `options.timeoutMs`, then the
 * provider's own `timeoutMs`, then `options.defaultTimeoutMs`, then
 * DEFAULT_TIMEOUT_MS.
 */
export async function decide(request = {}, options = {}) {
  const { state, questions } = request;
  if (!state || typeof state !== "object")
    throw new Error("decision: no state");
  if (!questions || typeof questions !== "object") {
    throw new Error("decision: no questions");
  }
  const fetchImpl = options.fetchImpl ?? fetch;
  if (typeof fetchImpl !== "function") throw new Error("decision: no fetch");

  let assets = request.assets;
  if (assets === undefined) {
    const image = request.image ?? options.image;
    if (image !== undefined && image !== null) {
      const assetName =
        request.assetName ??
        options.assetName ??
        request.state?.image_asset ??
        "screen";
      const built = assetFromImage(image, {
        name: assetName,
        baseDir: options.baseDir ?? process.cwd(),
        maxBytes: options.maxBytes ?? ASSET_MAX_BYTES,
        minShortSide: options.minShortSide ?? ASSET_MIN_SHORT_SIDE,
      });
      assets = built.assets;
    }
  }

  const env = options.env ?? process.env;
  const providers = providerListFor(request, options);
  const attempts = [];

  for (const provider of providers) {
    const model = request.model || provider.model || DEFAULT_MODEL;
    const providerId = provider.id ?? null;
    let key = provider.key ?? null;
    if (!key) {
      const resolved = resolveProviderKey(provider, {
        env,
        zshenvText: options.zshenvText,
      });
      key = resolved.key;
    }
    if (!key) {
      const names = providerKeyNames(provider).join(" or ");
      attempts.push({
        provider: providerId,
        model,
        skipped: true,
        error: `no key in ${names}`,
      });
      continue;
    }
    const timeoutMs =
      positiveNumber(options.timeoutMs) ||
      positiveNumber(provider.timeoutMs) ||
      positiveNumber(options.defaultTimeoutMs) ||
      DEFAULT_TIMEOUT_MS;
    const body = buildRequest({ state, questions, model, assets });
    try {
      const res = await requestOnce({
        url: providerEndpoint(provider),
        key,
        body,
        timeoutMs,
        fetchImpl,
      });
      attempts.push({
        provider: providerId,
        model: res.model,
        status: 200,
        latencyMs: res.latencyMs,
      });
      return {
        answers: res.answers,
        latencyMs: res.latencyMs,
        usage: res.usage,
        model: res.model,
        provider: providerId,
        attempts,
      };
    } catch (err) {
      const retryable = err?.retryable !== false;
      const attempt = {
        provider: providerId,
        model,
        error: String(err?.message ?? err),
        latencyMs: Number.isFinite(err?.latencyMs) ? err.latencyMs : null,
        retryable,
      };
      if (Number.isInteger(err?.status)) attempt.status = err.status;
      attempts.push(attempt);
      if (!retryable) {
        const terminal = new Error(String(err?.message ?? err));
        terminal.status = err?.status;
        terminal.retryable = false;
        terminal.provider = providerId;
        terminal.attempts = attempts;
        throw terminal;
      }
    }
  }

  const details = attempts
    .map((a) => `${a.provider ?? "provider"}: ${a.error ?? "failed"}`)
    .join("; ");
  const err = new Error(
    attempts.length
      ? `decision: no provider answered: ${details}`
      : "decision: no providers configured",
  );
  err.attempts = attempts;
  err.retryable = false;
  throw err;
}

/** One direct call to a single endpoint without routing. Kept for callers that
 *  already hold a provider endpoint and key; `decide` is the routed entry. */
export async function decideDirect(
  { state, questions, model = DEFAULT_MODEL, assets },
  {
    url = DEFAULT_URL,
    key,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    fetchImpl = fetch,
  } = {},
) {
  if (!state || typeof state !== "object") throw new Error("jev: no state");
  if (!questions || typeof questions !== "object") {
    throw new Error("jev: no questions");
  }
  if (!key) throw new Error("jev: no key");
  if (typeof fetchImpl !== "function") throw new Error("jev: no fetch");
  const body = buildRequest({ state, questions, model, assets });
  return requestOnce({ url, key, body, timeoutMs, fetchImpl });
}
