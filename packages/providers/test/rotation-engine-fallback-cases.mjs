/**
 * rotation-engine-fallback-cases.mjs
 *
 * Cross-model fallback: a key-class death with no route serving the dead model
 * engages the configured `modelFallback` id, the setting-absent control stays
 * inert, and shape/capacity/WAF deaths keep the walk on the dead turn's own
 * model id.
 */
import { NOW, check, engageDeps } from "./rotation-engine-harness.mjs";

export async function runFallbackCases(ctx) {
  const { rl, keyRing } = ctx;
  // ── Cross-model fallback: a one-route model no longer halts ──────────
  {
    process.env.XKEY_KEY = "xkey-key-0";
    process.env.YKEY_KEY = "ykey-key-0";
    process.env.BOTH_KEY = "both-key-0";
    const MODEL_X = "fallback/model-x";
    const MODEL_Y = "fallback/model-y";
    const xRing = keyRing.createKeyRing({
      prefix: "XKEY_KEY",
      stateFile: "x-ring",
    });
    rl.registerRoute({
      providerId: "x-route",
      keys: "XKEY_KEY",
      modelIds: [MODEL_X],
      ring: xRing,
    });
    rl.registerRoute({
      providerId: "y-route",
      keys: "YKEY_KEY",
      modelIds: [MODEL_Y],
      ring: keyRing.createKeyRing({
        prefix: "YKEY_KEY",
        stateFile: "y-ring",
      }),
    });
    xRing.exhaustActiveKey(); // the only route serving MODEL_X is spent

    const fallbackEngine = rl.createRotationEngine({
      order: ["x-route", "y-route"],
      now: () => NOW,
      modelFallback: [MODEL_Y],
    });
    const fb = engageDeps();
    const marker = await fallbackEngine.maybeEngage(
      "x-route",
      "403 no quota left",
      MODEL_X,
      fb.deps,
    );
    check(
      "fallback: a key death with no route serving the dead model engages the configured model",
      typeof marker === "string" &&
        fb.calls.setModel.length === 1 &&
        fb.calls.setModel[0].provider === "y-route" &&
        fb.calls.setModel[0].model === MODEL_Y,
      JSON.stringify(fb.calls),
    );
    check(
      "fallback: exactly one notice names both the dead and the engaged model id",
      fb.calls.notify.length === 1 &&
        fb.calls.notify[0].includes(MODEL_X) &&
        fb.calls.notify[0].includes(MODEL_Y),
      JSON.stringify(fb.calls.notify),
    );

    // Planted control: the same state with the setting absent.
    const controlEngine = rl.createRotationEngine({
      order: ["x-route", "y-route"],
      now: () => NOW,
    });
    const control = engageDeps();
    const controlMarker = await controlEngine.maybeEngage(
      "x-route",
      "403 no quota left",
      MODEL_X,
      control.deps,
    );
    check(
      "fallback control: with the setting absent nothing engages and the inert notice stands",
      controlMarker === null &&
        control.calls.setModel.length === 0 &&
        control.calls.notify.length === 1 &&
        control.calls.notify[0].includes(
          `no configured route could serve ${MODEL_X}`,
        ),
      JSON.stringify(control.calls),
    );

    // The fallback stays inside the key class: shape, WAF and capacity each
    // keep the walk on the dead turn's own model id, even with the setting
    // set and a route serving the fallback id.
    rl.registerRoute({
      providerId: "both-route",
      keys: "BOTH_KEY",
      modelIds: [MODEL_X, MODEL_Y],
      ring: keyRing.createKeyRing({
        prefix: "BOTH_KEY",
        stateFile: "both-ring",
      }),
    });
    for (const [name, text] of [
      ["shape", "400 request rejected by the provider"],
      ["capacity", "429: prefill_cap_refused, the cell is at capacity"],
      ["waf", "403 Request blocked by WAF"],
    ]) {
      const engine = rl.createRotationEngine({
        order: ["x-route", "both-route"],
        now: () => NOW,
        modelFallback: [MODEL_Y],
      });
      const cls = engageDeps();
      await engine.maybeEngage("x-route", text, MODEL_X, cls.deps);
      check(
        `fallback class: a ${name} death engages only MODEL_X, never the fallback id`,
        cls.calls.setModel.length === 1 &&
          cls.calls.setModel.every((call) => call.model === MODEL_X) &&
          !cls.calls.notify.some((notice) => notice.includes(MODEL_Y)),
        JSON.stringify(cls.calls),
      );
    }
  }
}
