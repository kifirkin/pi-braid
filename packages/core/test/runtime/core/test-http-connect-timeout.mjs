/**
 * Unit pins for the 25s TCP connect timeout polyfill (`http-connect-timeout.ts`).
 * Hermetic: injects a fake undici module so no global dispatcher or network is touched.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, "..", "..", "..");

const {
  resolveHttpConnectTimeoutMs,
  buildConnectDispatcherOptions,
  applyHttpConnectTimeoutWithUndici,
  DEFAULT_HTTP_CONNECT_TIMEOUT_MS,
} = await import(join(ROOT, "dist", "extensions", "core", "polyfill", "http-connect-timeout.js"));

function makeFakeUndici(initial) {
  const state = { current: initial, setCalls: 0, installCalls: 0, lastOpts: null };
  class FakeEnvHttpProxyAgent {
    constructor(opts) {
      this.opts = opts;
      state.lastOpts = opts;
    }
  }
  return {
    state,
    mod: {
      EnvHttpProxyAgent: FakeEnvHttpProxyAgent,
      getGlobalDispatcher: () => state.current,
      setGlobalDispatcher: (d) => {
        state.setCalls++;
        state.current = d;
      },
      install: () => {
        state.installCalls++;
      },
    },
  };
}

test("resolveHttpConnectTimeoutMs defaults to 25s, honors env/settings, clamps and disables", () => {
  assert.equal(DEFAULT_HTTP_CONNECT_TIMEOUT_MS, 25000);
  assert.equal(resolveHttpConnectTimeoutMs({}, {}), 25000);
  assert.equal(resolveHttpConnectTimeoutMs({}, { httpConnectTimeoutMs: 30000 }), 30000);
  assert.equal(resolveHttpConnectTimeoutMs({ BRAID_HTTP_CONNECT_TIMEOUT_MS: "22000" }, { httpConnectTimeoutMs: 30000 }), 22000);
  assert.equal(resolveHttpConnectTimeoutMs({ BRAID_HTTP_CONNECT_TIMEOUT_MS: "0" }, {}), 0);
  assert.equal(resolveHttpConnectTimeoutMs({ BRAID_HTTP_CONNECT_TIMEOUT_MS: "disabled" }, {}), 0);
  assert.equal(resolveHttpConnectTimeoutMs({ BRAID_HTTP_CONNECT_TIMEOUT_MS: "100" }, {}), 5000);
  assert.equal(resolveHttpConnectTimeoutMs({ BRAID_HTTP_CONNECT_TIMEOUT_MS: "999999" }, {}), 120000);
  assert.equal(resolveHttpConnectTimeoutMs({ BRAID_HTTP_CONNECT_TIMEOUT_MS: "bogus" }, {}), 25000);
});

test("buildConnectDispatcherOptions mirrors pi-core transport flags with explicit connect timeout", () => {
  const opts = buildConnectDispatcherOptions(180000, 25000);
  assert.equal(opts.allowH2, false);
  assert.equal(opts.proxyTunnel, true);
  assert.equal(opts.bodyTimeout, 180000);
  assert.equal(opts.headersTimeout, 180000);
  assert.deepEqual(opts.connect, { autoSelectFamilyAttemptTimeout: 2000, timeout: 25000 });
});

test("applyHttpConnectTimeoutWithUndici installs once, leaves fetch alone, re-applies if pi-core resets", () => {
  const { mod, state } = makeFakeUndici({ tag: "pi-core-dispatcher" });
  const r1 = applyHttpConnectTimeoutWithUndici(mod, {
    settings: { httpIdleTimeoutMs: 180000 },
    env: {},
  });
  assert.deepEqual(r1, { applied: true, connectTimeoutMs: 25000, reason: "applied" });
  assert.equal(state.setCalls, 1);
  assert.equal(state.installCalls, 0, "undici.install must never be called");
  assert.equal(state.lastOpts.connect.timeout, 25000);
  assert.equal(state.lastOpts.bodyTimeout, 180000);

  const r2 = applyHttpConnectTimeoutWithUndici(mod, { settings: {}, env: {} });
  assert.equal(r2.applied, false);
  assert.equal(r2.reason, "already_applied");
  assert.equal(state.setCalls, 1);

  // pi-core re-installs its own dispatcher: next hook re-applies ours.
  state.current = { tag: "pi-core-reset" };
  const r3 = applyHttpConnectTimeoutWithUndici(mod, { settings: {}, env: {} });
  assert.equal(r3.applied, true);
  assert.equal(state.setCalls, 2);

  // Disabled setting never replaces dispatcher.
  state.current = { tag: "external" };
  const r4 = applyHttpConnectTimeoutWithUndici(mod, { connectTimeoutMs: 0, settings: {}, env: {} });
  assert.equal(r4.applied, false);
  assert.equal(r4.reason, "disabled");
  assert.equal(state.setCalls, 2);
});
