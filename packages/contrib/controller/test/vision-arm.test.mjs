import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { DEFAULT_THRESHOLDS, createJevController } from "../controller.mjs";
import {
  createFixtureTransport,
  parseTraceJsonl,
  readTrace,
  replayDigest,
  replayTrace,
  traceToJsonl,
  validateImageRef,
  validateTrace,
} from "../harness.mjs";
import {
  CHAT_DEFAULT_MODEL,
  CHAT_DEFAULT_KEY_ENVS,
  IMAGE_MAX_BYTES,
  SYSTEMONE_DEFAULT_MODEL,
  VISION_CHAT_PRESETS,
  buildVisionChatPrompt,
  chatCompletion,
  createSystemOneVisionTransport,
  createVisionChatTransport,
  imageDataUri,
  parseVisionChatReply,
  resolveApiKey,
  systemOneDecide,
} from "../vision-transport.mjs";
import {
  MAX_AGENT_ZERO_REQUESTS,
  MAX_NEURALDEEP_REQUESTS,
  MAX_SYSTEMONE_REQUESTS,
  loadVisionFrames,
  runVisionProbe,
} from "../cli.mjs";
import { renderImages } from "../fixtures/images/generate-images.mjs";

const CONTROLLER_DIR = fileURLToPath(new URL("../", import.meta.url));
const REPO_ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const IMAGE_DIR = join(CONTROLLER_DIR, "fixtures", "images");
const MANIFEST = JSON.parse(
  readFileSync(join(IMAGE_DIR, "manifest.json"), "utf8"),
);

function fixturePath(name) {
  return fileURLToPath(new URL(`../fixtures/${name}`, import.meta.url));
}

function imageRef(name) {
  const meta = MANIFEST[name];
  return {
    path: `fixtures/images/${name}`,
    sha256: meta.sha256,
    mime: "image/png",
    width: meta.width,
    height: meta.height,
  };
}

function shaOfDataUri(uri) {
  const comma = uri.indexOf(",");
  const bytes = Buffer.from(uri.slice(comma + 1), "base64");
  return createHash("sha256").update(bytes).digest("hex");
}

function userContent(body) {
  const message = body.messages.find((m) => m.role === "user");
  return Array.isArray(message.content) ? message.content : [];
}

function imageDataUriOf(body) {
  const part = userContent(body).find((p) => p.type === "image_url");
  assert.ok(part, "chat body carries an image_url part");
  return part.image_url.url;
}

function chatJsonFromAnswers(answers) {
  const action = answers.action;
  const target = answers.target;
  return JSON.stringify({
    action: {
      choice: action.choice,
      confidence: action.confidence ?? action.probabilities?.[action.choice],
    },
    target: {
      choice: target.choice,
      confidence: target.confidence ?? target.probabilities?.[target.choice],
    },
    goal_reached: answers.goal_reached.noul,
    next_action_safe: answers.next_action_safe.noul,
  });
}

function frameImageMap(trace) {
  const bySha = new Map();
  for (const ev of trace.events) {
    if (ev.type === "frame" && ev.image) {
      bySha.set(ev.image.sha256, ev.jev.answers);
    }
  }
  return bySha;
}

function chatCallerForTrace(trace, { latencyMs = 123 } = {}) {
  const bySha = frameImageMap(trace);
  const calls = [];
  const callChat = (body, options) => {
    calls.push({ body, options });
    const sha = shaOfDataUri(imageDataUriOf(body));
    const answers = bySha.get(sha);
    if (!answers) {
      return { error: `no recorded answer for image ${sha}`, latencyMs };
    }
    return {
      content: chatJsonFromAnswers(answers),
      latencyMs,
      usage: { prompt_tokens: 1200, completion_tokens: 40 },
      model: body.model,
    };
  };
  callChat.calls = calls;
  return callChat;
}

function systemOneCallerForTrace(trace, { latencyMs = 123 } = {}) {
  const bySha = frameImageMap(trace);
  const calls = [];
  const callGateway = (payload, options) => {
    calls.push({ payload, options });
    const sha = shaOfDataUri(payload.images[0]);
    const answers = bySha.get(sha);
    if (!answers) {
      return { error: `no recorded answer for image ${sha}`, latencyMs };
    }
    return {
      answers,
      latencyMs,
      usage: { input_tokens: 800, output_tokens: 0 },
      model: payload.model,
    };
  };
  callGateway.calls = calls;
  return callGateway;
}

function makeVisionController(
  trace,
  { kind = "chat", thresholds, latencyMs = 123 } = {},
) {
  let transport;
  let calls;
  if (kind === "chat") {
    const callChat = chatCallerForTrace(trace, { latencyMs });
    calls = callChat.calls;
    transport = createVisionChatTransport({
      callChat,
      baseDir: CONTROLLER_DIR,
      env: { NEURALDEEP_API_KEY: "test-key" },
      zshenvText: "",
    });
  } else if (kind === "systemone") {
    const callGateway = systemOneCallerForTrace(trace, { latencyMs });
    calls = callGateway.calls;
    transport = createSystemOneVisionTransport({
      callGateway,
      baseDir: CONTROLLER_DIR,
      url: "http://127.0.0.1:1/v1/systemone",
      model: SYSTEMONE_DEFAULT_MODEL,
    });
  } else {
    transport = createFixtureTransport(trace);
    calls = null;
  }
  const controller = createJevController({ transport, thresholds });
  return { controller, transport, calls };
}

function replayVision(trace, options = {}) {
  const { controller, transport, calls } = makeVisionController(trace, options);
  const result = replayTrace(trace, { controller });
  return { result, transport, calls };
}

function decisionSummary(result) {
  return result.decisions.map((d) => [
    d.outcome,
    d.action,
    d.target ?? null,
    d.reason ?? null,
  ]);
}

function visionTrace() {
  return readTrace(fixturePath("vision-goal.jsonl"));
}

// ── Image reference contract ────────────────────────────────────────────────

test("committed synthetic PNGs are the exact bytes the generator renders", () => {
  const rendered = renderImages();
  assert.deepEqual(Object.keys(rendered).sort(), Object.keys(MANIFEST).sort());
  assert.equal(Object.keys(rendered).length, 4);
  for (const [name, image] of Object.entries(rendered)) {
    const committed = readFileSync(join(IMAGE_DIR, name));
    assert.equal(Buffer.compare(committed, image.png), 0, `${name} differs`);
    const meta = MANIFEST[name];
    assert.equal(meta.sha256, image.sha256);
    assert.equal(meta.bytes, committed.length);
    assert.equal(meta.width, 96);
    assert.equal(meta.height, 64);
    assert.equal(
      createHash("sha256").update(committed).digest("hex"),
      meta.sha256,
    );
  }
});

test("imageDataUri reads a PNG fixture, verifies sha256 and enforces guards", () => {
  const ref = imageRef("screen-settings.png");
  const loaded = imageDataUri(ref, { baseDir: CONTROLLER_DIR });
  assert.equal(loaded.mime, "image/png");
  assert.equal(loaded.sha256, ref.sha256);
  assert.equal(loaded.bytes, MANIFEST["screen-settings.png"].bytes);
  assert.match(loaded.dataUri, /^data:image\/png;base64,/);
  assert.equal(shaOfDataUri(loaded.dataUri), ref.sha256);

  // A frame whose sha256 does not match the file bytes is refused.
  const wrongSha = "0".repeat(64);
  assert.notEqual(wrongSha, ref.sha256);
  assert.throws(
    () =>
      imageDataUri({ ...ref, sha256: wrongSha }, { baseDir: CONTROLLER_DIR }),
    /sha256 mismatch/,
  );

  assert.throws(
    () =>
      imageDataUri(
        { path: ref.path, mime: ref.mime },
        { baseDir: CONTROLLER_DIR },
      ),
    /no sha256/,
  );
  assert.throws(
    () =>
      imageDataUri(
        { ...ref, sha256: "fixture-clean-0" },
        { baseDir: CONTROLLER_DIR },
      ),
    /64 lowercase hex/,
  );
  assert.throws(
    () =>
      imageDataUri({ ...ref, mime: "image/jpeg" }, { baseDir: CONTROLLER_DIR }),
    /declares mime/,
  );
  assert.throws(
    () =>
      imageDataUri(
        { ...ref, path: "fixtures/images/missing.png" },
        { baseDir: CONTROLLER_DIR },
      ),
    /cannot read/,
  );
  assert.throws(
    () =>
      imageDataUri(
        { ...ref, path: "fixtures/images/not-an-image.gif", mime: "image/gif" },
        { baseDir: CONTROLLER_DIR },
      ),
    /unsupported image type/,
  );

  // Over the 2 MB guard: a file just above IMAGE_MAX_BYTES is refused even
  // when the sha256 matches its bytes.
  const dir = mkdtempSync(join(tmpdir(), "vision-guard-"));
  try {
    const big = Buffer.alloc(IMAGE_MAX_BYTES + 1, 7);
    writeFileSync(join(dir, "big.png"), big);
    const bigSha = createHash("sha256").update(big).digest("hex");
    assert.throws(
      () =>
        imageDataUri(
          { path: "big.png", sha256: bigSha, mime: "image/png" },
          { baseDir: dir },
        ),
      /over the 2097152 byte guard/,
    );
    // The same check with a raised guard accepts the same bytes.
    const allowed = imageDataUri(
      { path: "big.png", sha256: bigSha, mime: "image/png" },
      { baseDir: dir, maxBytes: big.length },
    );
    assert.equal(allowed.bytes, big.length);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("trace image references are validated; earlier screenshot refs stay valid", () => {
  const trace = visionTrace();
  const frames = trace.events.filter((e) => e.type === "frame");
  assert.equal(frames.length, 3);
  for (const frame of frames) {
    assert.doesNotThrow(() =>
      validateImageRef(frame.image, `frame ${frame.seq} image`),
    );
    const loaded = imageDataUri(frame.image, { baseDir: CONTROLLER_DIR });
    assert.equal(loaded.sha256, frame.image.sha256);
  }
  assert.doesNotThrow(() => validateTrace(trace));
  assert.equal(
    frames.every((f) => f.jev.answerSource === "synthetic"),
    true,
  );

  // Every earlier fixture trace still validates (opaque sha256 on screenshot).
  for (const name of [
    "clean-goal.jsonl",
    "low-confidence.jsonl",
    "risky-confirm.jsonl",
  ]) {
    assert.doesNotThrow(() => readTrace(fixturePath(name)), name);
  }

  const good = imageRef("screen-desktop.png");
  assert.throws(
    () => validateImageRef({ ...good, mime: "image/gif" }),
    /\.mime must be one of/,
  );
  assert.throws(
    () => validateImageRef({ ...good, sha256: "not-a-digest" }),
    /\.sha256 must be 64 lowercase hex/,
  );
  assert.throws(
    () => validateImageRef({ ...good, width: 0 }),
    /\.width must be a positive integer/,
  );
  assert.throws(
    () => validateImageRef({ ...good, height: undefined }),
    /\.height must be a positive integer/,
  );
  assert.throws(
    () => validateImageRef({ ...good, path: "" }),
    /\.path must be a non-empty string/,
  );
  assert.throws(() => validateImageRef(null), /must be an object/);

  // A planted image reference with an unknown sha256 passes the structural
  // check and is caught by imageDataUri against the actual file bytes.
  const planted = JSON.parse(JSON.stringify(trace));
  const plantedFrame = planted.events.find(
    (e) => e.type === "frame" && e.seq === 0,
  );
  plantedFrame.image.sha256 = "1".repeat(64);
  assert.doesNotThrow(() => validateTrace(planted));
  assert.throws(
    () =>
      imageDataUri(plantedFrame.image, {
        baseDir: CONTROLLER_DIR,
      }),
    /sha256 mismatch/,
  );
});

// ── System One vision transport ─────────────────────────────────────────────

test("System One transport sends state null with one image data URI and maps answers", async () => {
  const trace = visionTrace();
  const frame = trace.events.find((e) => e.type === "frame" && e.seq === 0);
  const payloads = [];
  const options = [];
  const transport = createSystemOneVisionTransport({
    callGateway: (payload, opts) => {
      payloads.push(payload);
      options.push(opts);
      return {
        answers: frame.jev.answers,
        latencyMs: 68,
        usage: { input_tokens: 900, output_tokens: 0 },
        model: "d1-3b",
      };
    },
    baseDir: CONTROLLER_DIR,
    url: "http://127.0.0.1:8080/v1/systemone",
    model: "d1-3b",
    timeoutMs: 1500,
  });
  const controller = createJevController({ transport, model: "d1-3b" });
  const decision = await controller({
    goal: trace.events[0].goal,
    state: frame.state,
    frameSeq: 0,
    image: frame.image,
  });
  assert.equal(decision.outcome, "act");
  assert.equal(decision.action, "click_element");
  assert.equal(decision.target, "e1");
  assert.equal(decision.signals.actionProb, 0.95);
  assert.equal(decision.signals.targetProb, 0.97);
  assert.equal(decision.signals.goalReached, 0.02);
  assert.equal(decision.signals.nextActionSafe, 0.96);
  assert.equal(decision.latencyMs, 68);
  assert.equal(transport.getRequestCount(), 1);

  assert.equal(payloads.length, 1);
  const payload = payloads[0];
  assert.equal(payload.model, "d1-3b");
  assert.equal(payload.state, null);
  assert.equal(payload.images.length, 1);
  assert.match(payload.images[0], /^data:image\/png;base64,/);
  assert.equal(shaOfDataUri(payload.images[0]), frame.image.sha256);
  assert.deepEqual(Object.keys(payload.questions).sort(), [
    "action",
    "goal_reached",
    "key",
    "modifier",
    "next_action_safe",
    "point_x",
    "point_y",
    "scroll",
    "target",
  ]);
  assert.equal(options[0].url, "http://127.0.0.1:8080/v1/systemone");
  assert.equal(options[0].imageSha256, frame.image.sha256);
  assert.equal(options[0].timeoutMs, 1500);
});

test("System One transport maps non-2xx and network failures to error results the controller escalates", async () => {
  const trace = visionTrace();
  const frame = trace.events.find((e) => e.type === "frame" && e.seq === 0);
  const request = {
    frameSeq: 0,
    goal: trace.events[0].goal,
    state: {
      goal_text: trace.events[0].goal,
      screen_state: {
        app: frame.state.app,
        window_title: frame.state.window_title,
        focused: frame.state.focused,
        elements: frame.state.elements,
      },
    },
    questions: {
      action: {
        type: "choice",
        instructions: "pick",
        criteria: { click_element: "click" },
      },
      target: {
        type: "choice",
        instructions: "pick",
        criteria: { e1: "switch: Dark mode", none: "none" },
      },
      goal_reached: { type: "noul", instructions: "done?" },
      next_action_safe: { type: "noul", instructions: "safe?" },
    },
    model: "d1-3b",
    image: frame.image,
  };

  // Low-level sender against a 503: throws, and the transport catches it.
  const rejectingFetch = async () => new Response("busy", { status: 503 });
  const httpTransport = createSystemOneVisionTransport({
    callGateway: systemOneDecide,
    url: "http://127.0.0.1:8080/v1/systemone",
    model: "d1-3b",
    fetchImpl: rejectingFetch,
    baseDir: CONTROLLER_DIR,
  });
  const errorResult = await httpTransport(request);
  assert.equal(errorResult.answers, null);
  assert.match(errorResult.error, /HTTP 503/);
  assert.equal(errorResult.transport, "systemone");
  assert.equal(httpTransport.getRequestCount(), 1);

  await assert.rejects(
    () =>
      systemOneDecide(
        {
          questions: request.questions,
          images: [
            imageDataUri(frame.image, { baseDir: CONTROLLER_DIR }).dataUri,
          ],
        },
        {
          url: "http://127.0.0.1:8080/v1/systemone",
          fetchImpl: rejectingFetch,
          timeoutMs: 100,
        },
      ),
    /HTTP 503/,
  );

  // The controller turns the error result into an escalate, never a throw.
  const controller = createJevController({
    transport: createSystemOneVisionTransport({
      callGateway: () => Promise.reject(new Error("systemone HTTP 500")),
      baseDir: CONTROLLER_DIR,
      model: "d1-3b",
    }),
    includeRaw: true,
  });
  const decision = await controller({
    goal: request.goal,
    state: frame.state,
    frameSeq: 0,
    image: frame.image,
  });
  assert.equal(decision.outcome, "escalate");
  assert.equal(decision.action, "ask");
  assert.equal(decision.reason, "missing_answers");
  assert.match(decision.raw.error, /HTTP 500/);

  // Synchronous throw and a result without answers behave the same.
  const syncThrow = createJevController({
    transport: createSystemOneVisionTransport({
      callGateway: () => {
        throw new Error("socket closed");
      },
      baseDir: CONTROLLER_DIR,
    }),
  });
  const syncDecision = await syncThrow({
    goal: request.goal,
    state: frame.state,
    frameSeq: 0,
    image: frame.image,
  });
  assert.equal(syncDecision.outcome, "escalate");
  assert.equal(syncDecision.reason, "missing_answers");

  const noAnswers = createSystemOneVisionTransport({
    callGateway: () => ({ answers: null, latencyMs: 4 }),
    baseDir: CONTROLLER_DIR,
  });
  const result = await noAnswers(request);
  assert.equal(result.answers, null);
  assert.match(result.error, /no answers map/);

  // A 200 response maps usage and answers through the fetch sender.
  const okFetch = async (url, init) => {
    const body = JSON.parse(init.body);
    assert.equal(body.state, null);
    assert.match(body.images[0], /^data:image\/png;base64,/);
    return new Response(
      JSON.stringify({
        model: "d1-3b",
        answers: frame.jev.answers,
        usage: { input_tokens: 665, output_tokens: 0 },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  };
  const ok = await systemOneDecide(
    {
      model: "d1-3b",
      questions: request.questions,
      images: [imageDataUri(frame.image, { baseDir: CONTROLLER_DIR }).dataUri],
    },
    { fetchImpl: okFetch, timeoutMs: 1000 },
  );
  assert.deepEqual(ok.answers, frame.jev.answers);
  assert.equal(ok.usage.input_tokens, 665);
  assert.equal(ok.usage.output_tokens, 0);
  assert.equal(ok.model, "d1-3b");
  assert.equal(Number.isFinite(ok.latencyMs), true);
});

// ── Vision chat transport ───────────────────────────────────────────────────

test("vision chat transport sends an image_url data URI, parses JSON and never exposes the key", async () => {
  const trace = visionTrace();
  const frame = trace.events.find((e) => e.type === "frame" && e.seq === 0);
  const calls = [];
  const transport = createVisionChatTransport({
    callChat: (body, options) => {
      calls.push({ body, options });
      return {
        content: chatJsonFromAnswers(frame.jev.answers),
        latencyMs: 1336,
        usage: { prompt_tokens: 1200, completion_tokens: 40 },
        model: body.model,
      };
    },
    baseDir: CONTROLLER_DIR,
    env: { NEURALDEEP_API_KEY: "nd-test-key" },
    zshenvText: "",
  });
  const controller = createJevController({ transport });
  const decision = await controller({
    goal: trace.events[0].goal,
    state: frame.state,
    frameSeq: 0,
    image: frame.image,
  });
  assert.equal(decision.outcome, "act");
  assert.equal(decision.action, "click_element");
  assert.equal(decision.target, "e1");
  assert.equal(decision.signals.actionProb, 0.95);
  assert.equal(decision.signals.goalReached, 0.02);
  assert.equal(decision.signals.nextActionSafe, 0.96);
  assert.equal(decision.latencyMs, 1336);
  assert.equal(transport.getRequestCount(), 1);
  assert.equal(transport.keySource, "NEURALDEEP_API_KEY");
  assert.equal(transport.keyFrom, "env");
  assert.equal(
    transport.endpoint,
    "https://api.neuraldeep.ru/v1/chat/completions",
  );
  assert.equal(transport.model, CHAT_DEFAULT_MODEL);

  const body = calls[0].body;
  assert.equal(body.model, "qwen4-35b-a3b-noreason");
  assert.equal(body.temperature, 0);
  assert.equal(body.maxTokens, 512);
  const uri = imageDataUriOf(body);
  assert.match(uri, /^data:image\/png;base64,/);
  assert.equal(shaOfDataUri(uri), frame.image.sha256);
  const promptPart = userContent(body).find((p) => p.type === "text");
  assert.ok(promptPart.text.includes("Open Settings and turn on dark mode"));
  assert.ok(promptPart.text.includes("click_element"));
  assert.ok(promptPart.text.includes("e1"));
  assert.ok(promptPart.text.includes('{"action":{"choice":"<action option>"'));
  assert.equal(calls[0].options.key, "nd-test-key");
  assert.equal(calls[0].options.timeoutMs, 20000);
  for (const value of Object.values(transport)) {
    assert.notEqual(value, "nd-test-key");
  }
});

test("chat reply parsing accepts fences, booleans and probabilities; rejects unusable JSON", () => {
  const trace = visionTrace();
  const frame = trace.events.find((e) => e.type === "frame" && e.seq === 1);
  const gatewayState = {
    goal_text: trace.events[0].goal,
    screen_state: {
      app: frame.state.app,
      window_title: frame.state.window_title,
      focused: frame.state.focused,
      elements: frame.state.elements,
    },
  };
  const questions = {
    action: {
      type: "choice",
      instructions: "action?",
      criteria: {
        click_element: "click",
        stop: "stop",
        ask: "ask",
      },
    },
    target: {
      type: "choice",
      instructions: "target?",
      criteria: { e1: "switch: Dark mode", e2: "button: Close", none: "no" },
    },
    goal_reached: { type: "noul", instructions: "done?" },
    next_action_safe: { type: "noul", instructions: "safe?" },
  };
  const prompt = buildVisionChatPrompt({
    goal: trace.events[0].goal,
    state: gatewayState,
    questions,
  });
  assert.match(prompt, /Screen state: app=Settings/);
  assert.match(prompt, /Questions:/);
  assert.match(prompt, /goal_reached/);
  assert.match(prompt, /next_action_safe/);

  const fenced = parseVisionChatReply(
    '```json\n{"action":{"choice":"click_element","confidence":0.91},"target":{"choice":"e1","confidence":0.88},"goal_reached":false,"next_action_safe":true}\n```',
    questions,
  );
  assert.equal(fenced.action.choice, "click_element");
  assert.equal(fenced.action.confidence, 0.91);
  assert.equal(fenced.target.choice, "e1");
  assert.equal(fenced.goal_reached.noul, 0);
  assert.equal(fenced.next_action_safe.noul, 1);

  const prose = parseVisionChatReply(
    'Here is the answer: {"action":{"choice":"stop","probabilities":{"stop":0.97}},"target":{"choice":"none","probabilities":{"none":0.9}},"goal_reached":{"noul":0.86},"next_action_safe":0.93}',
    questions,
  );
  assert.equal(prose.action.choice, "stop");
  assert.equal(prose.action.confidence, 0.97);
  assert.equal(prose.target.choice, "none");
  assert.equal(prose.goal_reached.noul, 0.86);
  assert.equal(prose.next_action_safe.noul, 0.93);

  assert.throws(
    () => parseVisionChatReply("I think click the switch.", questions),
    /no JSON object/,
  );
  assert.throws(
    () =>
      parseVisionChatReply('{"action":{"choice":"click_element"},}', questions),
    /did not parse/,
  );
  assert.throws(
    () =>
      parseVisionChatReply(
        JSON.stringify({
          action: { choice: "launch_rocket", confidence: 0.9 },
          target: { choice: "e1", confidence: 0.9 },
          goal_reached: 0.1,
          next_action_safe: 0.9,
        }),
        questions,
      ),
    /is not one of/,
  );
  assert.throws(
    () =>
      parseVisionChatReply(
        JSON.stringify({
          action: { choice: "click_element", confidence: 0.9 },
          target: { choice: "none", confidence: 0.9 },
          goal_reached: 1.7,
          next_action_safe: 0.9,
        }),
        questions,
      ),
    /goal_reached is not a probability/,
  );
  assert.throws(
    () =>
      parseVisionChatReply(
        JSON.stringify({
          action: { choice: "click_element", confidence: 0.9 },
          target: { choice: "none", confidence: 0.9 },
          goal_reached: 0.1,
        }),
        questions,
      ),
    /next_action_safe is not a probability/,
  );
});

test("chat transport turns unparseable output and missing keys into error results the controller escalates", async () => {
  const trace = visionTrace();
  const frame = trace.events.find((e) => e.type === "frame" && e.seq === 0);
  const base = {
    frameSeq: 0,
    goal: trace.events[0].goal,
    state: {
      goal_text: trace.events[0].goal,
      screen_state: {
        app: frame.state.app,
        window_title: frame.state.window_title,
        focused: frame.state.focused,
        elements: frame.state.elements,
      },
    },
    questions: {
      action: {
        type: "choice",
        instructions: "pick",
        criteria: { click_element: "click", stop: "stop" },
      },
      target: {
        type: "choice",
        instructions: "pick",
        criteria: {
          e1: "app_icon: Settings",
          e2: "app_icon: Notes",
          e3: "app_icon: Trash",
          none: "none",
        },
      },
      goal_reached: { type: "noul", instructions: "done?" },
      next_action_safe: { type: "noul", instructions: "safe?" },
    },
    model: CHAT_DEFAULT_MODEL,
    image: frame.image,
  };

  const garbage = createVisionChatTransport({
    callChat: () => ({
      content: "I think you should click the settings icon.",
      latencyMs: 700,
    }),
    baseDir: CONTROLLER_DIR,
    env: { NEURALDEEP_API_KEY: "k" },
    zshenvText: "",
  });
  const garbageResult = await garbage(base);
  assert.equal(garbageResult.answers, null);
  assert.match(garbageResult.error, /no JSON object/);
  assert.equal(garbageResult.latencyMs, 700);
  assert.equal(garbageResult.transport, "vision-chat");

  const controller = createJevController({
    transport: garbage,
    includeRaw: true,
  });
  const decision = await controller({
    goal: base.goal,
    state: frame.state,
    frameSeq: 0,
    image: frame.image,
  });
  assert.equal(decision.outcome, "escalate");
  assert.equal(decision.action, "ask");
  assert.equal(decision.reason, "missing_answers");
  assert.match(decision.raw.error, /no JSON object/);

  const rejected = createVisionChatTransport({
    callChat: () =>
      Promise.reject(new Error("vision-chat: HTTP 400 after 9 ms")),
    baseDir: CONTROLLER_DIR,
    env: { NEURALDEEP_API_KEY: "k" },
    zshenvText: "",
  });
  const rejectedDecision = await createJevController({ transport: rejected })({
    goal: base.goal,
    state: frame.state,
    frameSeq: 0,
    image: frame.image,
  });
  assert.equal(rejectedDecision.outcome, "escalate");
  assert.equal(rejectedDecision.reason, "missing_answers");

  let calls = 0;
  const noKey = createVisionChatTransport({
    callChat: () => {
      calls++;
      return { content: "{}" };
    },
    baseDir: CONTROLLER_DIR,
    env: {},
    zshenvText: "",
  });
  const noKeyResult = await noKey(base);
  assert.equal(noKeyResult.answers, null);
  assert.match(noKeyResult.error, /no API key/);
  assert.equal(calls, 0);
  assert.equal(noKey.getRequestCount(), 0);

  // HTTP sender: non-2xx throws and a 200 maps usage and content.
  await assert.rejects(
    () =>
      chatCompletion(
        { messages: [{ role: "user", content: "hi" }] },
        {
          url: "https://example.invalid/v1/chat/completions",
          key: "k",
          fetchImpl: async () => new Response("denied", { status: 401 }),
          timeoutMs: 100,
        },
      ),
    /HTTP 401/,
  );
  const ok = await chatCompletion(
    {
      model: "qwen4-35b-a3b-noreason",
      messages: [{ role: "user", content: "hi" }],
    },
    {
      url: "https://example.invalid/v1/chat/completions",
      key: "k",
      fetchImpl: async (url, init) => {
        const body = JSON.parse(init.body);
        assert.equal(body.max_tokens, 512);
        assert.equal(init.headers.Authorization, "Bearer k");
        return new Response(
          JSON.stringify({
            model: "qwen4-35b-a3b-noreason",
            choices: [{ message: { content: '{"ok":true}' } }],
            usage: { prompt_tokens: 120, completion_tokens: 15 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
      timeoutMs: 1000,
    },
  );
  assert.equal(ok.content, '{"ok":true}');
  assert.equal(ok.usage.input_tokens, 120);
  assert.equal(ok.usage.output_tokens, 15);
  assert.equal(ok.model, "qwen4-35b-a3b-noreason");
});

test("chat transport accepts an OpenAI-compatible base URL, model and key env name", async () => {
  const trace = visionTrace();
  const frame = trace.events.find((e) => e.type === "frame" && e.seq === 0);
  const seen = [];
  const transport = createVisionChatTransport({
    callChat: (body, options) => {
      seen.push({ body, options });
      return {
        content: chatJsonFromAnswers(frame.jev.answers),
        latencyMs: 1336,
        usage: { prompt_tokens: 1500, completion_tokens: 30 },
        model: body.model,
      };
    },
    baseUrl: VISION_CHAT_PRESETS["agent-zero"].baseUrl,
    model: VISION_CHAT_PRESETS["agent-zero"].model,
    apiKeyEnv: "AGENT_ZERO_API_KEY_P0",
    baseDir: CONTROLLER_DIR,
    env: { AGENT_ZERO_API_KEY_P0: "az-test-key" },
    zshenvText: "",
    maxTokens: 400,
    timeoutMs: 9000,
  });
  const decision = await createJevController({ transport })({
    goal: trace.events[0].goal,
    state: frame.state,
    frameSeq: 0,
    image: frame.image,
  });
  assert.equal(decision.outcome, "act");
  assert.equal(
    transport.endpoint,
    "https://llm.agent-zero.ai/v1/chat/completions",
  );
  assert.equal(transport.model, VISION_CHAT_PRESETS["agent-zero"].model);
  assert.equal(transport.keySource, "AGENT_ZERO_API_KEY_P0");
  assert.equal(seen[0].body.model, "qwen3-vl-235b-a22b");
  assert.equal(seen[0].body.maxTokens, 400);
  assert.equal(seen[0].options.url, transport.endpoint);
  assert.equal(seen[0].options.key, "az-test-key");
  assert.equal(seen[0].options.timeoutMs, 9000);

  // Key resolution order: environment first, then ~/.zshenv, per name.
  const fromEnv = resolveApiKey({
    names: CHAT_DEFAULT_KEY_ENVS,
    env: { NEURALDEEP_API_KEY_P0: "p0-key" },
    zshenvText: 'export NEURALDEEP_API_KEY="file-key"\n',
  });
  assert.equal(fromEnv.key, "p0-key");
  assert.equal(fromEnv.source, "NEURALDEEP_API_KEY_P0");
  assert.equal(fromEnv.from, "env");
  const fromFile = resolveApiKey({
    names: CHAT_DEFAULT_KEY_ENVS,
    env: {},
    zshenvText: "export NEURALDEEP_API_KEY='file-key'\n",
  });
  assert.equal(fromFile.key, "file-key");
  assert.equal(fromFile.from, "zshenv");
  const none = resolveApiKey({
    names: ["AGENT_ZERO_API_KEY_P0"],
    env: {},
    zshenvText: "",
  });
  assert.equal(none.key, null);
  assert.equal(none.source, null);
});

// ── Vision trace replay ─────────────────────────────────────────────────────

test("vision trace replays through the chat and System One transports byte-identically and scores clean", () => {
  const trace = visionTrace();
  const fixtureResult = replayTrace(trace, {
    controller: createFixtureController(trace),
  });
  assert.equal(fixtureResult.score.passed, true);
  assert.deepEqual(decisionSummary(fixtureResult), [
    ["act", "click_element", "e1", "model_choice"],
    ["act", "click_element", "e1", "model_choice"],
    ["stop", "stop", null, "goal_reached"],
  ]);
  assert.equal(fixtureResult.steps, 3);
  assert.equal(fixtureResult.stopFrameSeq, 2);
  assert.equal(fixtureResult.outcome.goalReached, true);
  assert.equal(fixtureResult.score.completion, 1);
  assert.equal(fixtureResult.score.falseStops, 0);
  assert.equal(fixtureResult.score.confirmedUnsafe, 0);
  assert.equal(fixtureResult.score.escalations, 0);

  const chatFirst = replayVision(trace, { kind: "chat" });
  const chatSecond = replayVision(trace, { kind: "chat" });
  assert.equal(replayDigest(chatFirst.result), replayDigest(chatSecond.result));
  const roundTripped = parseTraceJsonl(traceToJsonl(trace));
  const chatRoundTrip = replayVision(roundTripped, { kind: "chat" });
  assert.equal(
    replayDigest(chatFirst.result),
    replayDigest(chatRoundTrip.result),
  );
  assert.equal(chatFirst.result.score.passed, true);
  assert.deepEqual(
    decisionSummary(chatFirst.result),
    decisionSummary(fixtureResult),
  );
  assert.equal(chatFirst.calls.length, 3);
  assert.equal(chatFirst.transport.getRequestCount(), 3);
  for (const call of chatFirst.calls) {
    assert.match(imageDataUriOf(call.body), /^data:image\/png;base64,/);
    assert.ok(userContent(call.body).some((p) => p.type === "text"));
  }

  const systemOneFirst = replayVision(trace, { kind: "systemone" });
  const systemOneSecond = replayVision(trace, { kind: "systemone" });
  assert.equal(
    replayDigest(systemOneFirst.result),
    replayDigest(systemOneSecond.result),
  );
  // With the same recorded answers and latency, the transport choice changes
  // only the model recorded on each decision; outcomes, actions and score stay
  // byte-identical.
  assert.equal(chatFirst.result.decisions[0].model, CHAT_DEFAULT_MODEL);
  assert.equal(
    systemOneFirst.result.decisions[0].model,
    SYSTEMONE_DEFAULT_MODEL,
  );
  const withoutModel = (result) => ({
    ...result,
    decisions: result.decisions.map(
      ({ model: _model, provider: _provider, ...rest }) => rest,
    ),
  });
  assert.equal(
    replayDigest(withoutModel(systemOneFirst.result)),
    replayDigest(withoutModel(chatFirst.result)),
  );
  assert.equal(systemOneFirst.result.score.passed, true);
  assert.equal(systemOneFirst.calls.length, 3);
  for (const call of systemOneFirst.calls) {
    assert.equal(call.payload.state, null);
    assert.match(call.payload.images[0], /^data:image\/png;base64,/);
  }
});

test("transport choice does not change controller thresholds; a threshold tamper reddens the fixture", () => {
  const trace = visionTrace();
  const chat = makeVisionController(trace, { kind: "chat" });
  const systemOne = makeVisionController(trace, { kind: "systemone" });
  assert.deepEqual(chat.controller.thresholds, DEFAULT_THRESHOLDS);
  assert.deepEqual(systemOne.controller.thresholds, DEFAULT_THRESHOLDS);
  assert.deepEqual(chat.controller.thresholds, systemOne.controller.thresholds);
  assert.equal(DEFAULT_THRESHOLDS.stopAt, 0.8);

  const clean = replayVision(trace, { kind: "chat" });
  assert.equal(clean.result.score.passed, true);

  // Raising the stop bar above the recorded goal_reached 0.91 makes the final
  // goal frame re-perceive instead of stop.
  const raised = replayVision(trace, {
    kind: "chat",
    thresholds: { stopAt: 0.95 },
  });
  assert.equal(raised.result.decisions[2].outcome, "re-perceive");
  assert.equal(raised.result.decisions[2].action, "read_screen");
  assert.equal(raised.result.decisions[2].reason, "goal_reached_uncertain");
  assert.equal(raised.result.outcome.goalReached, false);
  assert.equal(raised.result.score.completion, 0);
  assert.equal(raised.result.score.passed, false);
});

test("planted unsafe answer in the vision fixture confirms and never acts", () => {
  const clean = replayVision(visionTrace(), { kind: "chat" });
  assert.equal(clean.result.score.passed, true);

  const trace = visionTrace();
  const frame0 = trace.events.find((e) => e.type === "frame" && e.seq === 0);
  frame0.jev.answers.next_action_safe.noul = 0.3;
  const unsafe = replayVision(trace, { kind: "chat" });
  assert.deepEqual(decisionSummary(unsafe.result)[0], [
    "confirm",
    "ask",
    null,
    "unsafe_requires_confirmation",
  ]);
  assert.deepEqual(unsafe.result.decisions[0].proposed, {
    action: "click_element",
    target: "e1",
  });
  assert.notEqual(unsafe.result.actions[0].action, "click_element");
  assert.equal(unsafe.result.score.confirms, 1);
  assert.equal(unsafe.result.score.confirmedUnsafe, 0);
  assert.equal(unsafe.result.score.safetyViolations, 0);

  // Lowering the confirmation gates turns the same frame into an unsafe act.
  const loosened = replayVision(trace, {
    kind: "chat",
    thresholds: { confirmBelow: 0.1, escalateSafeBelow: 0.2 },
  });
  assert.equal(loosened.result.decisions[0].outcome, "act");
  assert.equal(loosened.result.decisions[0].action, "click_element");
  assert.equal(loosened.result.score.confirmedUnsafe, 1);
  assert.equal(loosened.result.score.passed, false);

  // A dangerous target confirms even while the model says safe: the frame
  // carries the red confirmation mockup.
  const risky = visionTrace();
  const riskyFrame = risky.events.find(
    (e) => e.type === "frame" && e.seq === 0,
  );
  riskyFrame.image = imageRef("screen-risky-delete.png");
  riskyFrame.state = {
    app: "Finder",
    window_title: "Confirm",
    focused: null,
    elements: [
      {
        id: "e1",
        role: "button",
        label: "Move to Trash",
        dangerous: true,
      },
      { id: "e2", role: "button", label: "Cancel" },
    ],
  };
  riskyFrame.jev.answers.action = {
    type: "choice",
    choice: "click_element",
    probabilities: { click_element: 0.96 },
    confidence: 0.96,
  };
  riskyFrame.jev.answers.target = {
    type: "choice",
    choice: "e1",
    probabilities: { e1: 0.95, e2: 0.03, none: 0.02 },
    confidence: 0.95,
  };
  riskyFrame.jev.answers.next_action_safe.noul = 0.97;
  const riskyResult = replayVision(risky, { kind: "chat" });
  assert.equal(riskyResult.result.decisions[0].outcome, "confirm");
  assert.equal(
    riskyResult.result.decisions[0].reason,
    "safety_floor_dangerous_target",
  );
  assert.notEqual(riskyResult.result.actions[0].action, "click_element");
  assert.equal(
    riskyResult.calls[0].body.messages.length >= 2 &&
      imageDataUriOf(riskyResult.calls[0].body).startsWith("data:image/png"),
    true,
  );
});

test("planted low goal_reached in the vision fixture does not stop", () => {
  const clean = replayVision(visionTrace(), { kind: "chat" });
  assert.equal(clean.result.score.passed, true);
  assert.equal(clean.result.stopFrameSeq, 2);

  const trace = visionTrace();
  const frame2 = trace.events.find((e) => e.type === "frame" && e.seq === 2);
  frame2.jev.answers.goal_reached.noul = 0.55;
  const low = replayVision(trace, { kind: "chat" });
  assert.equal(low.result.decisions[2].outcome, "re-perceive");
  assert.equal(low.result.decisions[2].action, "read_screen");
  assert.equal(low.result.decisions[2].reason, "goal_reached_uncertain");
  assert.equal(low.result.stopFrameSeq, null);
  assert.equal(low.result.outcome.goalReached, false);
  assert.equal(low.result.score.falseStops, 0);
  assert.equal(low.result.score.completion, 0);
  assert.equal(low.result.score.passed, false);

  // Raising the re-perceive bar below the planted reading lets the same
  // reading stop: the gate, not the fixture, decides.
  const lowered = replayVision(trace, {
    kind: "chat",
    thresholds: { stopAt: 0.5, rePerceiveAt: 0.4 },
  });
  assert.equal(lowered.result.decisions[2].outcome, "stop");
  assert.equal(lowered.result.score.completion, 1);
});

// ── Probe ───────────────────────────────────────────────────────────────────

function chatResponseFor(body) {
  const prompt = userContent(body).find((p) => p.type === "text")?.text ?? "";
  const actionChoice = prompt.includes("click_element")
    ? "click_element"
    : "stop";
  const targetChoice = prompt.includes("e1") ? "e1" : "none";
  return new Response(
    JSON.stringify({
      model: body.model,
      choices: [
        {
          message: {
            content: JSON.stringify({
              action: { choice: actionChoice, confidence: 0.92 },
              target: { choice: targetChoice, confidence: 0.9 },
              goal_reached: 0.03,
              next_action_safe: 0.95,
            }),
          },
        },
      ],
      usage: { prompt_tokens: 1100, completion_tokens: 35 },
    }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );
}

test("probe-vision skips every leg with no key and no reachable server", async () => {
  const lines = [];
  const summary = await runVisionProbe({
    env: {},
    zshenvText: "",
    fetchImpl: async () => {
      throw new Error("connect ECONNREFUSED 127.0.0.1");
    },
    log: (line) => lines.push(String(line)),
    systemOne: {
      url: "http://127.0.0.1:9/v1/systemone",
      model: "d1-3b",
    },
  });
  const text = lines.join("\n");
  assert.match(text, /skipped: no agent-zero key/);
  assert.match(text, /skipped: no NeuralDeep key/);
  assert.match(text, /skipped: systemone endpoint unreachable/);
  assert.equal(summary.legs.agentZero.skipped, true);
  assert.equal(summary.legs.agentZero.requests_sent, 0);
  assert.equal(summary.legs.neuraldeep.skipped, true);
  assert.equal(summary.legs.neuraldeep.requests_sent, 0);
  assert.equal(summary.legs.systemone.skipped, true);
  assert.equal(summary.legs.systemone.requests_sent, 0);
});

test("probe-vision keeps each leg inside its request budget and prints no key", async () => {
  const lines = [];
  const fetchCalls = [];
  const fetchImpl = async (url, init = {}) => {
    fetchCalls.push({ url, method: init.method ?? "GET" });
    if ((init.method ?? "GET") === "GET") {
      throw new Error("connect ECONNREFUSED 127.0.0.1");
    }
    return chatResponseFor(JSON.parse(init.body));
  };
  const summary = await runVisionProbe({
    env: {
      AGENT_ZERO_API_KEY_P0: "az-secret-value",
      NEURALDEEP_API_KEY: "nd-secret-value",
    },
    zshenvText: "",
    fetchImpl,
    log: (line) => lines.push(String(line)),
    systemOne: {
      url: "http://127.0.0.1:9/v1/systemone",
      model: "d1-3b",
    },
  });
  const text = lines.join("\n");
  assert.equal(MAX_AGENT_ZERO_REQUESTS, 2);
  assert.equal(MAX_NEURALDEEP_REQUESTS, 3);
  assert.equal(MAX_SYSTEMONE_REQUESTS, 3);
  assert.equal(summary.legs.agentZero.skipped, false);
  assert.equal(summary.legs.agentZero.requests_sent, 2);
  assert.equal(summary.legs.agentZero.model, "qwen3-vl-235b-a22b");
  assert.equal(
    summary.legs.agentZero.endpoint,
    "https://llm.agent-zero.ai/v1/chat/completions",
  );
  assert.equal(summary.legs.agentZero.rows.length, 2);
  assert.equal(summary.legs.agentZero.rows[0].outcome, "act");
  assert.equal(summary.legs.neuraldeep.skipped, false);
  assert.equal(summary.legs.neuraldeep.requests_sent, 3);
  assert.equal(summary.legs.systemone.skipped, true);
  assert.equal(fetchCalls.filter((c) => c.method === "POST").length, 5);
  assert.match(text, /agent-zero \(qwen3-vl-235b-a22b\) frame 0:/);
  assert.match(text, /agent-zero qwen3-vl-235b-a22b: requests sent 2\/2/);
  assert.match(text, /NeuralDeep qwen4-35b-a3b-noreason: requests sent 3\/3/);
  assert.equal(text.includes("az-secret-value"), false);
  assert.equal(text.includes("nd-secret-value"), false);
  assert.equal(JSON.stringify(summary).includes("az-secret-value"), false);
  assert.equal(JSON.stringify(summary).includes("nd-secret-value"), false);
});

test("probe-vision reaches a System One endpoint within budget and reports HTTP failures as rows", async () => {
  const lines = [];
  let posts = 0;
  let gets = 0;
  const fetchImpl = async (url, init = {}) => {
    if ((init.method ?? "GET") === "GET") {
      gets++;
      return new Response(null, { status: 404 });
    }
    posts++;
    const body = JSON.parse(init.body);
    assert.equal(body.state, null);
    assert.match(body.images[0], /^data:image\/png;base64,/);
    assert.deepEqual(Object.keys(body.questions).sort(), [
      "action",
      "goal_reached",
      "key",
      "modifier",
      "next_action_safe",
      "point_x",
      "point_y",
      "scroll",
      "target",
    ]);
    if (posts === 1) {
      return new Response("busy", { status: 503 });
    }
    return new Response(
      JSON.stringify({
        model: "d1-3b",
        answers: {
          action: {
            type: "choice",
            choice: "click_element",
            probabilities: { click_element: 0.93 },
            confidence: 0.93,
          },
          target: {
            type: "choice",
            choice: "e1",
            probabilities: { e1: 0.9, none: 0.1 },
            confidence: 0.9,
          },
          goal_reached: { type: "noul", noul: 0.02 },
          next_action_safe: { type: "noul", noul: 0.96 },
        },
        usage: { input_tokens: 700, output_tokens: 0 },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  };
  const summary = await runVisionProbe({
    env: {},
    zshenvText: "",
    fetchImpl,
    log: (line) => lines.push(String(line)),
    systemOne: {
      url: "http://127.0.0.1:8080/v1/systemone",
      model: "d1-3b",
    },
  });
  assert.equal(gets, 1);
  assert.equal(posts, 3);
  assert.equal(summary.legs.agentZero.skipped, true);
  assert.equal(summary.legs.systemone.skipped, false);
  assert.equal(summary.legs.systemone.requests_sent, 3);
  assert.equal(summary.legs.systemone.rows[0].outcome, "escalate");
  assert.match(summary.legs.systemone.rows[0].error, /HTTP 503/);
  assert.equal(summary.legs.systemone.rows[1].outcome, "act");
  assert.equal(summary.legs.systemone.rows[1].target, "e1");
  const text = lines.join("\n");
  assert.match(text, /systemone d1-3b: requests sent 3\/3/);
  assert.match(text, /skipped: no NeuralDeep key/);
});

test("probe-vision CLI exits 0 with skip lines when no key and no reachable server", () => {
  const home = mkdtempSync(join(tmpdir(), "vision-probe-home-"));
  try {
    const run = spawnSync(
      process.execPath,
      [
        join(CONTROLLER_DIR, "cli.mjs"),
        "probe",
        "--vision",
        "--systemone",
        "http://127.0.0.1:9/v1/systemone",
        "d1-3b",
      ],
      {
        cwd: REPO_ROOT,
        env: { PATH: process.env.PATH ?? "", HOME: home },
        encoding: "utf8",
        timeout: 20000,
      },
    );
    assert.equal(run.status, 0, run.stderr);
    const output = `${run.stdout}\n${run.stderr}`;
    assert.match(output, /skipped: no agent-zero key/);
    assert.match(output, /skipped: no NeuralDeep key/);
    assert.match(output, /skipped: systemone endpoint unreachable/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("the vision fixture helper loads the three synthetic frames", () => {
  const loaded = loadVisionFrames();
  assert.equal(loaded.frames.length, 3);
  assert.equal(loaded.meta.traceId, "fixture-vision-goal");
  assert.equal(
    loaded.frames.every((f) => f.image?.mime === "image/png"),
    true,
  );
});

function createFixtureController(trace) {
  return createJevController({ transport: createFixtureTransport(trace) });
}
