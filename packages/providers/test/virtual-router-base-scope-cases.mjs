/**
 * virtual-router-base-scope-cases.mjs
 *
 * Logical base id and session scope cases for virtual-router.test.mjs: the
 * virtual id never being the base (section 6) and the enabled-list scope
 * readout (section 8).
 */
import {
  FRESHNESS_MS,
  NOW,
  check,
  entry,
  snapshot,
} from "./virtual-router-harness.mjs";

export function runLogicalBaseCases(vr) {
  // ── 6. Logical base id: the virtual id is never the base ──────────────
  console.log("# 6. logical base model id");
  {
    const table = snapshot([
      entry("route-a", {
        modelIds: [],
        models: { "shared/flash": "route-a/flash" },
      }),
      entry("route-b", {
        modelIds: [],
        models: { "shared/flash": "route-b/flash" },
      }),
      entry("route-c", {
        modelIds: ["lone/model"],
        models: { "shared/flash": "route-c/flash" },
      }),
    ]);

    check(
      "the virtual id resolves to the id the table serves",
      vr.resolveLogicalBaseModelId("auto", table) === "shared/flash",
      String(vr.resolveLogicalBaseModelId("auto", table)),
    );
    check(
      "a normal logical id passes through unchanged",
      vr.resolveLogicalBaseModelId("shared/flash", table) === "shared/flash",
    );
    check(
      "a configured id the table does not carry passes through unchanged",
      vr.resolveLogicalBaseModelId("owner/own-model", table) ===
        "owner/own-model",
    );
    check(
      "no configured id derives the base from the table",
      vr.resolveLogicalBaseModelId(null, table) === "shared/flash",
    );
    check(
      "an empty table yields no base",
      vr.resolveLogicalBaseModelId("auto", snapshot([])) === null,
    );

    const wide = snapshot([
      entry("route-a", { modelIds: [], models: { "narrow/one": "a/one" } }),
      entry("route-b", { modelIds: [], models: { "wide/two": "b/two" } }),
      entry("route-c", { modelIds: [], models: { "wide/two": "c/two" } }),
    ]);
    check(
      "the id the most routes serve wins",
      vr.resolveLogicalBaseModelId("auto", wide) === "wide/two",
      String(vr.resolveLogicalBaseModelId("auto", wide)),
    );
    const tie = snapshot([
      entry("route-a", { modelIds: [], models: { "first/one": "a/one" } }),
      entry("route-b", { modelIds: [], models: { "second/two": "b/two" } }),
    ]);
    check(
      "a tie goes to the first appearance in table order",
      vr.resolveLogicalBaseModelId("auto", tie) === "first/one",
      String(vr.resolveLogicalBaseModelId("auto", tie)),
    );
    const declaredTwice = snapshot([
      entry("route-a", {
        modelIds: ["twice/id"],
        models: { "twice/id": "a/id" },
      }),
      entry("route-b", {
        modelIds: [],
        models: { "shared/other": "b/other" },
      }),
      entry("route-c", {
        modelIds: [],
        models: { "shared/other": "c/other" },
      }),
    ]);
    check(
      "an id declared twice by one route counts once",
      vr.resolveLogicalBaseModelId("auto", declaredTwice) === "shared/other",
      String(vr.resolveLogicalBaseModelId("auto", declaredTwice)),
    );

    const derived = vr.resolveLogicalBaseModelId("auto", table);
    const picked = vr.selectRouteByHealth(table, {
      logicalModelId: derived,
      now: NOW,
      freshnessMs: FRESHNESS_MS,
    });
    check(
      "the derived base selects the first healthy route that serves it",
      picked &&
        picked.provider === "route-a" &&
        picked.modelId === "route-a/flash",
      JSON.stringify(picked),
    );
    const firstSpent = snapshot([
      entry("route-a", {
        ring: { usable: 0, total: 2 },
        modelIds: [],
        models: { "shared/flash": "route-a/flash" },
      }),
      entry("route-b", {
        modelIds: [],
        models: { "shared/flash": "route-b/flash" },
      }),
    ]);
    const movedOn = vr.selectRouteByHealth(firstSpent, {
      logicalModelId: vr.resolveLogicalBaseModelId("auto", firstSpent),
      now: NOW,
      freshnessMs: FRESHNESS_MS,
    });
    check(
      "a spent first route moves the derived base to the next route",
      movedOn &&
        movedOn.provider === "route-b" &&
        movedOn.modelId === "route-b/flash",
      JSON.stringify(movedOn),
    );
  }
}

export function runScopeCases(vr) {
  // 8. The session scope: the readout that says a running model is outside
  //    the owner's enabled list, which pi itself never refuses.
  {
    const inside = [
      [
        "opencode-go",
        "subq-savant-1.4-free",
        ["opencode-go/subq-savant-1.4-free"],
      ],
      ["opencode-go", "subq-savant-1.4-free", ["subq-savant-1.4-free"]],
      ["opencode-go", "subq-savant-1.4-free", ["opencode-go/*"]],
      ["agent-zero", "minimax-m4", []],
      ["agent-zero", "minimax-m4", undefined],
    ];
    for (const [provider, id, patterns] of inside) {
      check(
        `in scope: ${provider}/${id} against ${JSON.stringify(patterns)}`,
        vr.scopeProblem(provider, id, patterns) === null,
        String(vr.scopeProblem(provider, id, patterns)),
      );
    }
    const outside = vr.scopeProblem("commandcode", "claude-sonnet-5-5", [
      "opencode-go/subq-savant-1.4-free",
      "commandcode/subquadratic/subq-savant-1.4",
    ]);
    check(
      "outside the list: the message names the model and the list",
      typeof outside === "string" &&
        outside.includes("commandcode/claude-sonnet-5-5") &&
        outside.includes("opencode-go/subq-savant-1.4-free"),
      String(outside),
    );
    check(
      "a `?` glob is a single character, not any run",
      vr.scopeProblem("agent-zero", "minimax-m4", ["agent-zero/glm-?"]) !==
        null &&
        vr.scopeProblem("agent-zero", "glm-5", ["agent-zero/glm-?"]) === null,
      JSON.stringify(
        vr.scopeProblem("agent-zero", "minimax-m4", ["agent-zero/glm-?"]),
      ),
    );
  }
}
