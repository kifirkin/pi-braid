/**
 * virtual-router-level-cases.mjs
 *
 * Thinking level resolution cases for virtual-router.test.mjs: the top-name
 * ceiling, drop-down and non-reasoning fallbacks (section 4).
 */
import { check } from "./virtual-router-harness.mjs";

export function runThinkingLevelCases(vr) {
  // ── 4. Level resolution for both top names ────────────────────────────
  console.log("# 4. thinking level resolution");
  {
    // pi-ai's opencode-go spelling: top bucket is `max`; `xhigh` is null.
    const maxTop = {
      reasoning: true,
      thinkingLevelMap: {
        off: null,
        minimal: null,
        low: "low",
        medium: null,
        high: "high",
        xhigh: null,
        max: "max",
      },
    };
    // the venice catalog spelling: top bucket is `xhigh`, `max` aliases it.
    const xhighTop = {
      reasoning: true,
      thinkingLevelMap: {
        off: "none",
        minimal: null,
        low: null,
        medium: null,
        high: "high",
        xhigh: "xhigh",
        max: "xhigh",
      },
    };
    check(
      "requested xhigh lands on a max-spelled ceiling",
      vr.resolveThinkingLevel(maxTop, "xhigh") === "max",
      vr.resolveThinkingLevel(maxTop, "xhigh"),
    );
    check(
      "requested max lands on a max-spelled ceiling",
      vr.resolveThinkingLevel(maxTop, "max") === "max",
    );
    check(
      "requested max lands on an xhigh-spelled ceiling",
      vr.resolveThinkingLevel(xhighTop, "max") === "max",
    );
    check(
      "requested xhigh lands on an xhigh-spelled ceiling",
      vr.resolveThinkingLevel(xhighTop, "xhigh") === "xhigh",
    );
    check(
      "a ceiling below the request is the ceiling",
      vr.resolveThinkingLevel(
        { reasoning: true, thinkingLevelMap: { low: "low", high: "high" } },
        "max",
      ) === "high",
    );
    check(
      "an unsupported mid level drops to the highest at or below",
      vr.resolveThinkingLevel(xhighTop, "low") === "off",
      vr.resolveThinkingLevel(xhighTop, "low"),
    );
    check(
      "no level at or below falls up to the lowest supported",
      vr.resolveThinkingLevel(
        {
          reasoning: true,
          thinkingLevelMap: {
            off: null,
            minimal: null,
            low: null,
            medium: null,
            high: "high",
            xhigh: "xhigh",
          },
        },
        "minimal",
      ) === "high",
      vr.resolveThinkingLevel(
        {
          reasoning: true,
          thinkingLevelMap: {
            off: null,
            minimal: null,
            low: null,
            medium: null,
            high: "high",
            xhigh: "xhigh",
          },
        },
        "minimal",
      ),
    );
    check(
      "a supported level is returned unchanged",
      vr.resolveThinkingLevel(maxTop, "low") === "low",
    );
    check(
      "a non-reasoning model offers off alone",
      vr.resolveThinkingLevel(
        { reasoning: false, thinkingLevelMap: { high: "high" } },
        "high",
      ) === "off",
    );
    const supported = vr.supportedThinkingLevels(xhighTop);
    check(
      "supported set drops null and undeclared tops",
      !supported.includes("minimal") &&
        supported.includes("off") &&
        supported.includes("xhigh"),
      JSON.stringify(supported),
    );
  }
}
