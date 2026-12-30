import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isRetryableAssistantError } from "@earendil-works/pi-ai/utils/retry";

const here = dirname(fileURLToPath(import.meta.url));
const pkgRoot = resolve(here, "..");
const tscBin = join(pkgRoot, "node_modules", "typescript", "bin", "tsc");

const scratch = mkdtempSync(join(tmpdir(), "pi-braid-chains-test-"));
const buildDir = join(scratch, "build");
mkdirSync(buildDir, { recursive: true });

const tsc = spawnSync(
  "node",
  [
    tscBin,
    "--ignoreConfig",
    join(pkgRoot, "virtual-router-chains.ts"),
    "--outDir",
    buildDir,
    "--module",
    "commonjs",
    "--target",
    "ES2022",
    "--lib",
    "ES2022",
    "--strict",
    "--esModuleInterop",
    "--skipLibCheck",
    "--forceConsistentCasingInFileNames",
    "--types",
    "node",
  ],
  { cwd: pkgRoot, encoding: "utf-8" },
);
if (tsc.status !== 0) {
  console.error("tsc emit failed:\n" + (tsc.stdout || "") + (tsc.stderr || ""));
  process.exit(1);
}
const require = createRequire(import.meta.url);
const mod = require(join(buildDir, "virtual-router-chains.js"));

const NOW = 1_700_000_000_000;

function model(provider, id, extra = {}) {
  return { provider, id, api: "test", baseUrl: "", input: ["text"], ...extra };
}

const SEAT_RAW = {
  name: "seat",
  legs: [
    { provider: "kimi-coding", model: "k3.2-flash" },
    { provider: "agent-zero", model: "kimi-k3-2-flash" },
    { provider: "commandcode", model: "deepseek/deepseek-v4.1-flash" },
  ],
};

function seatChain(extra = {}) {
  const resolved = mod.resolveModelChains([{ ...SEAT_RAW, ...extra }]);
  assert.equal(resolved.chains.length, 1);
  return resolved.chains[0];
}

function chainWith(legs, extra = {}) {
  const resolved = mod.resolveModelChains([{ name: "seat", legs, ...extra }]);
  assert.equal(resolved.chains.length, 1);
  return resolved.chains[0];
}

const MODEL_MAP = new Map([
  [
    "kimi-coding/k3.2-flash",
    model("kimi-coding", "k3.2-flash", {
      reasoning: true,
      thinkingLevelMap: { high: "high", max: null },
    }),
  ],
  [
    "agent-zero/kimi-k3-2-flash",
    model("agent-zero", "kimi-k3-2-flash", {
      reasoning: true,
      thinkingLevelMap: { low: "low", medium: null, high: null, max: null },
    }),
  ],
  [
    "commandcode/deepseek/deepseek-v4.1-flash",
    model("commandcode", "deepseek/deepseek-v4.1-flash", { reasoning: true }),
  ],
  ["fixture/m1", model("fixture", "m1")],
  ["fixture/m2", model("fixture", "m2")],
  ["fixture/m3", model("fixture", "m3")],
  ["fixture/m4", model("fixture", "m4")],
]);

function findModel(provider, id) {
  return MODEL_MAP.get(`${provider}/${id}`);
}

function baseDeps(extra = {}) {
  return {
    now: NOW,
    findModel,
    healthFor: () => ({
      ringUsable: null,
      deathClass: null,
      deathAt: 0,
      deathModelId: null,
    }),
    ...extra,
  };
}

function request(reason, extra = {}) {
  return {
    model: model("braid", "seat", { api: "pi-virtual" }),
    thinkingLevel: "high",
    reason,
    ...extra,
  };
}

beforeEach(() => {
  mod.resetChainStateForTest();
});

after(() => {
  rmSync(scratch, { recursive: true, force: true });
});

test("config resolver: valid chain, defaults and dedupe", () => {
  const resolved = mod.resolveModelChains([
    SEAT_RAW,
    {
      name: "dedupe",
      legs: [
        { provider: "fixture", model: "m1" },
        { provider: "fixture", model: "m1" },
        { provider: "fixture", model: "m2" },
      ],
      displayName: "Dedupe chain",
      primaryHealthMs: 1000,
    },
  ]);
  assert.equal(resolved.diagnostics.length, 0);
  assert.equal(resolved.chains.length, 2);
  const seat = resolved.chains[0];
  assert.equal(seat.name, "seat");
  assert.equal(seat.legs.length, 3);
  assert.equal(seat.primaryHealthMs, mod.DEFAULT_CHAIN_PRIMARY_HEALTH_MS);
  assert.equal(seat.legCooldownMs, mod.DEFAULT_CHAIN_LEG_COOLDOWN_MS);
  assert.equal(
    seat.rateLimitCooldownMs,
    mod.DEFAULT_CHAIN_RATE_LIMIT_COOLDOWN_MS,
  );
  assert.equal(seat.quotaCooldownMs, mod.DEFAULT_CHAIN_QUOTA_COOLDOWN_MS);
  const dedupe = resolved.chains[1];
  assert.deepEqual(
    dedupe.legs.map((l) => `${l.provider}/${l.model}`),
    ["fixture/m1", "fixture/m2"],
  );
  assert.equal(dedupe.displayName, "Dedupe chain");
  assert.equal(dedupe.primaryHealthMs, 1000);
});

test("config resolver: invalid entries named in diagnostics", () => {
  const notArray = mod.resolveModelChains({});
  assert.equal(notArray.chains.length, 0);
  assert.ok(
    notArray.diagnostics.some((d) => d.includes("chains: must be an array")),
  );

  const resolved = mod.resolveModelChains([
    SEAT_RAW,
    { name: "bad name", legs: [{ provider: "a", model: "m" }] },
    { name: "auto", legs: [{ provider: "a", model: "m" }] },
    { name: "seat", legs: [{ provider: "a", model: "m" }] },
    { name: "nolegs", legs: [] },
    { name: "missingleg", legs: [{ provider: "", model: "" }] },
    {
      name: "badurl",
      legs: [{ provider: "a", model: "m", baseUrl: "ftp://x" }],
    },
    {
      name: "badnum",
      legs: [{ provider: "a", model: "m" }],
      primaryHealthMs: -1,
      quotaCooldownMs: "long",
    },
  ]);
  assert.deepEqual(
    resolved.chains.map((c) => c.name),
    ["seat", "badnum"],
  );
  const text = resolved.diagnostics.join("\n");
  assert.match(text, /chains\[1\]\.name/);
  assert.match(text, /chains\[2\]\.name.*auto.*reserved/);
  assert.match(text, /chains\[3\]\.name.*duplicate chain name/);
  assert.match(text, /chains\[4\]: must carry at least one valid leg/);
  assert.match(text, /chains\[5\]\.legs\[0\]\.provider/);
  assert.match(text, /chains\[5\]\.legs\[0\]\.model/);
  assert.match(text, /chains\[6\]\.legs\[0\]\.baseUrl/);
  assert.match(text, /chains\[7\]\.primaryHealthMs/);
  assert.match(text, /chains\[7\]\.quotaCooldownMs/);
  const badnum = resolved.chains.find((c) => c.name === "badnum");
  assert.equal(badnum.primaryHealthMs, mod.DEFAULT_CHAIN_PRIMARY_HEALTH_MS);
  assert.equal(badnum.quotaCooldownMs, mod.DEFAULT_CHAIN_QUOTA_COOLDOWN_MS);
});

test("route selection: user picks primary, cooling skips down the chain", () => {
  const chain = seatChain();
  const primary = chain.legs[0];
  const second = chain.legs[1];
  const third = chain.legs[2];

  const first = mod.routeChain(chain, request("user"), baseDeps());
  assert.equal(first.model.provider, "kimi-coding");
  assert.equal(first.model.id, "k3.2-flash");
  assert.equal(first.state.lastProvider, "kimi-coding");
  assert.equal(first.state.lastModel, "k3.2-flash");
  assert.equal(first.state.why, "user-primary");
  assert.equal(first.state.ts, NOW);

  mod.setChainCooldownUntil("seat", primary, NOW + 1000);
  const skip1 = mod.routeChain(chain, request("user"), baseDeps());
  assert.equal(skip1.model.provider, "agent-zero");
  assert.equal(skip1.model.id, "kimi-k3-2-flash");
  assert.equal(skip1.state.why, "user-fallback");

  mod.setChainCooldownUntil("seat", second, NOW + 1000);
  const skip2 = mod.routeChain(chain, request("user"), baseDeps());
  assert.equal(skip2.model.provider, "commandcode");
  assert.equal(skip2.model.id, "deepseek/deepseek-v4.1-flash");
  assert.equal(skip2.state.why, "user-fallback");

  // direct uses the same top-of-chain preference.
  mod.clearChainCooldown("seat", primary);
  const direct = mod.routeChain(chain, request("direct"), baseDeps());
  assert.equal(direct.model.provider, "kimi-coding");
  assert.equal(direct.state.why, "direct-primary");
  assert.ok(third);
});

test("route selection: continuation stays on previous model while healthy", () => {
  const chain = seatChain();
  const previous = model("agent-zero", "kimi-k3-2-flash", { reasoning: true });
  const routed = mod.routeChain(
    chain,
    request("continuation", {
      previous: { model: previous, thinkingLevel: "high" },
    }),
    baseDeps(),
  );
  assert.equal(routed.model.provider, "agent-zero");
  assert.equal(routed.model.id, "kimi-k3-2-flash");
  assert.equal(routed.state.why, "continuation");

  // A cooling previous leg falls back to the top of the chain.
  mod.setChainCooldownUntil("seat", chain.legs[1], NOW + 1000);
  const cooled = mod.routeChain(
    chain,
    request("continuation", {
      previous: { model: previous, thinkingLevel: "high" },
    }),
    baseDeps(),
  );
  assert.equal(cooled.model.provider, "kimi-coding");
});

test("route selection: retry records cooldown on failed leg and moves off it", () => {
  const chain = seatChain();
  const failed = model("kimi-coding", "k3.2-flash", { reasoning: true });
  const routed = mod.routeChain(
    chain,
    request("retry", {
      failed: {
        model: failed,
        thinkingLevel: "high",
        message: { errorMessage: "429 Too Many Requests: rate limit exceeded" },
      },
    }),
    baseDeps(),
  );
  assert.equal(routed.model.provider, "agent-zero");
  assert.equal(routed.state.why, "failover-retry");
  assert.equal(
    mod.getChainCooldownUntil("seat", chain.legs[0]),
    NOW + mod.DEFAULT_CHAIN_RATE_LIMIT_COOLDOWN_MS,
  );
});

test("failure-class-aware cooldowns: quota/auth, rate limit, transient", () => {
  const chain = seatChain();
  assert.equal(
    mod.cooldownForFailure("401 Unauthorized invalid api key", chain),
    chain.quotaCooldownMs,
  );
  assert.equal(
    mod.cooldownForFailure("403 Forbidden", chain),
    chain.quotaCooldownMs,
  );
  assert.equal(
    mod.cooldownForFailure("insufficient_quota", chain),
    chain.quotaCooldownMs,
  );
  assert.equal(
    mod.cooldownForFailure("429 rate limit exceeded", chain),
    chain.rateLimitCooldownMs,
  );
  assert.equal(
    mod.cooldownForFailure("connect ECONNREFUSED 127.0.0.1", chain),
    chain.legCooldownMs,
  );
  assert.equal(
    mod.cooldownForFailure("503 Service Unavailable", chain),
    chain.legCooldownMs,
  );
});

test("cooldown expiry on user recovers back to the primary", () => {
  const chain = seatChain();
  const primary = chain.legs[0];
  let now = NOW;
  const deps = () => baseDeps({ now: () => now });

  mod.setChainCooldownUntil("seat", primary, NOW + 500);
  const fallback = mod.routeChain(chain, request("user"), deps());
  assert.equal(fallback.model.provider, "agent-zero");

  now = NOW + 500; // exactly at expiry: not cooling anymore
  const recovered = mod.routeChain(chain, request("user"), deps());
  assert.equal(recovered.model.provider, "kimi-coding");
  assert.equal(recovered.model.id, "k3.2-flash");
  assert.equal(recovered.state.why, "user-primary");
});

test("non-route leg with ring null is treated as externally credentialed", () => {
  const chain = seatChain();
  const routed = mod.routeChain(
    chain,
    request("user"),
    baseDeps({
      healthFor: () => ({
        ringUsable: null,
        deathClass: null,
        deathAt: 0,
        deathModelId: null,
      }),
    }),
  );
  assert.equal(routed.model.provider, "kimi-coding");

  // A route whose ring is reported spent is skipped.
  const spent = mod.routeChain(
    chain,
    request("user"),
    baseDeps({
      healthFor: (leg) => ({
        ringUsable: leg.provider === "kimi-coding" ? false : null,
        deathClass: null,
        deathAt: 0,
        deathModelId: null,
      }),
    }),
  );
  assert.equal(spent.model.provider, "agent-zero");
});

test("unresolvable model ids are skipped to the next leg", () => {
  const chain = seatChain();
  const partialFind = (provider, id) =>
    provider === "kimi-coding" ? undefined : findModel(provider, id);
  const routed = mod.routeChain(
    chain,
    request("user"),
    baseDeps({ findModel: partialFind }),
  );
  assert.equal(routed.model.provider, "agent-zero");
  assert.equal(routed.model.id, "kimi-k3-2-flash");
});

test("resolveThinkingLevel maps max/high onto target thinkingLevelMap", () => {
  const chain = seatChain();
  // kimi target supports high, not max; a max request resolves to high.
  const maxRequest = mod.routeChain(
    chain,
    request("user", { thinkingLevel: "max" }),
    baseDeps(),
  );
  assert.equal(maxRequest.model.provider, "kimi-coding");
  assert.equal(maxRequest.thinkingLevel, "high");

  const highRequest = mod.routeChain(
    chain,
    request("user", { thinkingLevel: "high" }),
    baseDeps(),
  );
  assert.equal(highRequest.thinkingLevel, "high");

  // agent-zero target's map has only low/off supported here; a high request
  // resolves down to low from the map.
  mod.setChainCooldownUntil("seat", chain.legs[0], NOW + 1000);
  const mapped = mod.routeChain(
    chain,
    request("user", { thinkingLevel: "high" }),
    baseDeps(),
  );
  assert.equal(mapped.model.provider, "agent-zero");
  assert.equal(mapped.thinkingLevel, "low");
});

test("message_end: adds retry phrase for quota/auth error while another leg healthy", () => {
  const chain = seatChain();
  const event = {
    message: {
      role: "assistant",
      provider: "kimi-coding",
      model: "k3.2-flash",
      stopReason: "error",
      errorMessage: "403 Forbidden: insufficient_quota",
    },
  };
  const result = mod.handleChainMessageEnd(
    event,
    undefined,
    [chain],
    baseDeps(),
  );
  assert.ok(result, "expected a rewrite when another healthy leg exists");
  assert.ok(
    result.message.errorMessage.startsWith("403 Forbidden: insufficient_quota"),
  );
  assert.ok(result.message.errorMessage.endsWith(mod.CHAIN_RETRY_MARKER));
  assert.equal(
    result.message.errorMessage,
    event.message.errorMessage + mod.CHAIN_RETRY_MARKER,
  );
  assert.equal(mod.getChainRetryFlips("seat"), 1);
  assert.ok(mod.getChainCooldownUntil("seat", chain.legs[0]) > NOW);

  // The 401 auth error's composite is actually retryable by pi-ai.
  const authEvent = {
    message: {
      role: "assistant",
      provider: "agent-zero",
      model: "kimi-k3-2-flash",
      stopReason: "error",
      errorMessage: "401 Unauthorized invalid api key",
    },
  };
  mod.resetChainStateForTest();
  const authResult = mod.handleChainMessageEnd(
    authEvent,
    undefined,
    [chain],
    baseDeps(),
  );
  assert.ok(authResult);
  assert.equal(
    isRetryableAssistantError({
      stopReason: "error",
      errorMessage: authResult.message.errorMessage,
    }),
    true,
  );
});

test("message_end: never flips when no healthy alternative exists", () => {
  const chain = chainWith([{ provider: "kimi-coding", model: "k3.2-flash" }]);
  const event = {
    message: {
      role: "assistant",
      provider: "kimi-coding",
      model: "k3.2-flash",
      stopReason: "error",
      errorMessage: "503 Service Unavailable",
    },
  };
  assert.equal(
    mod.handleChainMessageEnd(event, undefined, [chain], baseDeps()),
    undefined,
  );
  assert.equal(mod.getChainRetryFlips("seat"), 0);

  // A route whose only alternative has a spent ring is also not healthy.
  const two = chainWith([
    { provider: "fixture", model: "m1" },
    { provider: "fixture", model: "m2" },
  ]);
  const twoEvent = {
    message: {
      role: "assistant",
      provider: "fixture",
      model: "m1",
      stopReason: "error",
      errorMessage: "503 Service Unavailable",
    },
  };
  const spentDeps = baseDeps({
    healthFor: (leg) => ({
      ringUsable: leg.model === "m2" ? false : null,
      deathClass: null,
      deathAt: 0,
      deathModelId: null,
    }),
  });
  assert.equal(
    mod.handleChainMessageEnd(twoEvent, undefined, [two], spentDeps),
    undefined,
  );
});

test("message_end: no infinite rewrite loop and caps flips per episode", () => {
  const chain = chainWith([
    { provider: "fixture", model: "m1" },
    { provider: "fixture", model: "m2" },
    { provider: "fixture", model: "m3" },
    { provider: "fixture", model: "m4" },
  ]);
  const errorEvent = (m) => ({
    message: {
      role: "assistant",
      provider: "fixture",
      model: m,
      stopReason: "error",
      errorMessage: "429 rate limit exceeded",
    },
  });

  const first = mod.handleChainMessageEnd(
    errorEvent("m1"),
    undefined,
    [chain],
    baseDeps(),
  );
  assert.ok(first);
  // Re-delivering the same failed message finds the leg already cooling.
  assert.equal(
    mod.handleChainMessageEnd(errorEvent("m1"), undefined, [chain], baseDeps()),
    undefined,
  );
  assert.equal(mod.getChainRetryFlips("seat"), 1);

  const second = mod.handleChainMessageEnd(
    errorEvent("m2"),
    undefined,
    [chain],
    baseDeps(),
  );
  assert.ok(second);
  const third = mod.handleChainMessageEnd(
    errorEvent("m3"),
    undefined,
    [chain],
    baseDeps(),
  );
  assert.ok(third);
  assert.equal(mod.getChainRetryFlips("seat"), mod.MAX_CHAIN_RETRY_FLIPS);

  // Even with the failed leg's cooldown cleared and another leg healthy, the
  // exhausted flip budget suppresses any further marker.
  mod.clearChainCooldown("seat", chain.legs[0]);
  const fourth = mod.handleChainMessageEnd(
    errorEvent("m1"),
    undefined,
    [chain],
    baseDeps(),
  );
  assert.equal(fourth, undefined);
  assert.equal(mod.getChainRetryFlips("seat"), mod.MAX_CHAIN_RETRY_FLIPS);
});

test("message_end: never flips on success or abort, resets on success", () => {
  const chain = seatChain();
  const aborted = {
    message: {
      role: "assistant",
      provider: "kimi-coding",
      model: "k3.2-flash",
      stopReason: "aborted",
      errorMessage: "aborted by user",
    },
  };
  assert.equal(
    mod.handleChainMessageEnd(aborted, undefined, [chain], baseDeps()),
    undefined,
  );
  assert.equal(mod.getChainRetryFlips("seat"), 0);

  // A flip sets cooldown + count; a success on that leg clears both.
  const errorEvent = {
    message: {
      role: "assistant",
      provider: "kimi-coding",
      model: "k3.2-flash",
      stopReason: "error",
      errorMessage: "503 Service Unavailable",
    },
  };
  assert.ok(
    mod.handleChainMessageEnd(errorEvent, undefined, [chain], baseDeps()),
  );
  assert.equal(mod.getChainRetryFlips("seat"), 1);
  const success = {
    message: {
      role: "assistant",
      provider: "kimi-coding",
      model: "k3.2-flash",
      stopReason: "stop",
      errorMessage: "",
    },
  };
  assert.equal(
    mod.handleChainMessageEnd(success, undefined, [chain], baseDeps()),
    undefined,
  );
  assert.equal(mod.getChainRetryFlips("seat"), 0);
  assert.equal(mod.getChainCooldownUntil("seat", chain.legs[0]), 0);

  // A success on a fallback leg also resets the episode counter.
  assert.ok(
    mod.handleChainMessageEnd(errorEvent, undefined, [chain], baseDeps()),
  );
  assert.equal(mod.getChainRetryFlips("seat"), 1);
  const fallbackSuccess = {
    message: {
      role: "assistant",
      provider: "agent-zero",
      model: "kimi-k3-2-flash",
      stopReason: "stop",
      errorMessage: "",
    },
  };
  assert.equal(
    mod.handleChainMessageEnd(fallbackSuccess, undefined, [chain], baseDeps()),
    undefined,
  );
  assert.equal(mod.getChainRetryFlips("seat"), 0);
});

test("message_end: ring-lifecycle replacement is left alone (no double marker)", () => {
  const chain = seatChain();
  const original = {
    message: {
      role: "assistant",
      provider: "kimi-coding",
      model: "k3.2-flash",
      stopReason: "error",
      errorMessage: "503 Service Unavailable",
    },
  };
  const ringReplacement = {
    message: {
      ...original.message,
      errorMessage:
        original.message.errorMessage +
        " — [pi-braid-providers] Provider returned error; key rotated.",
    },
  };
  assert.equal(
    mod.handleChainMessageEnd(original, ringReplacement, [chain], baseDeps()),
    undefined,
  );
  assert.equal(mod.getChainRetryFlips("seat"), 0);
  assert.equal(mod.getChainCooldownUntil("seat", chain.legs[0]), 0);
});

test("message_end: ignores non-assistant and unrelated model messages", () => {
  const chain = seatChain();
  assert.equal(
    mod.handleChainMessageEnd(
      {
        message: {
          role: "user",
          provider: "kimi-coding",
          model: "k3.2-flash",
          stopReason: "error",
          errorMessage: "x",
        },
      },
      undefined,
      [chain],
      baseDeps(),
    ),
    undefined,
  );
  assert.equal(
    mod.handleChainMessageEnd(
      {
        message: {
          role: "assistant",
          provider: "other",
          model: "other-model",
          stopReason: "error",
          errorMessage: "503",
        },
      },
      undefined,
      [chain],
      baseDeps(),
    ),
    undefined,
  );
});
