import test from "node:test";
import assert from "node:assert/strict";
import {
  countNonChromeElements,
  computeFailureStreakFromRecentActions,
  createPlannerAssistRouter,
  isThinAxState,
} from "../planner-router.mjs";

function richState(n = 8) {
  return {
    app: "Calculator",
    window_title: "Calculator",
    elements: [
      { id: "w", role: "window", label: "Calculator" },
      ...Array.from({ length: n }, (_, i) => ({
        id: `e${i}`,
        role: "button",
        label: `B${i}`,
        pressable: true,
      })),
    ],
  };
}

function canvasState() {
  return {
    app: "dosbox-x",
    window_title: "DOSBox-X",
    elements: [
      { id: "w", role: "window", label: "DOSBox" },
      { id: "m", role: "menubar", label: "Menu" },
      { id: "g", role: "group", label: "Group" },
    ],
  };
}

test("countNonChromeElements excludes chrome roles and accepts screen_state wrapper", () => {
  assert.equal(countNonChromeElements(canvasState()), 0);
  assert.equal(countNonChromeElements(richState(7)), 7);
  assert.equal(countNonChromeElements({ screen_state: richState(5) }), 5);
  assert.equal(countNonChromeElements(null), 0);
  assert.equal(isThinAxState(canvasState(), 4), true);
  assert.equal(isThinAxState(richState(5), 4), false);
});

test("mode jev never routes to generative even on thin-AX canvas or failures", () => {
  const r = createPlannerAssistRouter({ mode: "jev" });
  assert.equal(r.beforeJev({ goal: "play", state: canvasState() }).mode, "jev");
  assert.equal(
    r.afterJev({
      goal: "play",
      state: canvasState(),
      jevDecision: { outcome: "re-perceive", reason: "no_resolvable_target" },
    }).mode,
    "jev",
  );
});

test("mode generative always routes to generative", () => {
  const r = createPlannerAssistRouter({ mode: "generative" });
  assert.equal(
    r.beforeJev({ goal: "calc", state: richState(10) }).mode,
    "generative",
  );
});

test("adaptive prefers JEV on rich-AX screens and never pre-skips JEV", () => {
  const r = createPlannerAssistRouter({ mode: "adaptive" });
  const pre = r.beforeJev({ goal: "compute", state: richState(10) });
  assert.deepEqual(pre, { mode: "jev", reason: null });
});

test("adaptive skips JEV pre-call on thin-AX canvas and hands back to JEV once AX becomes rich", () => {
  const r = createPlannerAssistRouter({ mode: "adaptive" });
  const pre1 = r.beforeJev({ goal: "play DUNE2", state: canvasState() });
  assert.equal(pre1.mode, "generative");
  assert.equal(pre1.reason, "thin_ax_no_jev_targets");
  r.noteDecisionSource("generative");
  // Still canvas -> stay on VLM without calling JEV.
  assert.equal(
    r.beforeJev({ goal: "play DUNE2", state: canvasState() }).mode,
    "generative",
  );
  // AX appeared (native dialog over game) -> back to JEV on very next step.
  const richPre = r.beforeJev({ goal: "play DUNE2", state: richState(6) });
  assert.equal(richPre.mode, "jev");
  assert.equal(richPre.reason, "rich_ax_return_to_jev");
});

test("JEV refusal and missing-field reasons trigger immediate VLM assist on rich-AX", () => {
  const reasons = [
    "no_resolvable_target",
    "text_missing",
    "command_missing",
    "point_missing",
    "key_missing",
    "open_app_name_missing",
    "low_action_confidence",
    "transport_error",
  ];
  for (const reason of reasons) {
    const r = createPlannerAssistRouter({ mode: "adaptive" });
    r.beforeJev({ goal: "goal", state: richState(10) });
    const out = r.afterJev({
      goal: "goal",
      state: richState(10),
      jevDecision: { outcome: "escalate", action: "ask", reason },
    });
    assert.equal(
      out.mode,
      "generative",
      `reason ${reason} should trigger assist`,
    );
  }
});

test("JEV grid point fallback (fallbackFrom click_element) triggers assist instead of blind grid click", () => {
  const r = createPlannerAssistRouter({ mode: "adaptive" });
  const out = r.afterJev({
    goal: "click menu item",
    state: richState(2),
    jevDecision: {
      outcome: "act",
      action: "click_point",
      x: 100,
      y: 200,
      fallbackFrom: "click_element",
    },
  });
  assert.equal(out.mode, "generative");
  assert.equal(out.reason, "jev_grid_point_fallback");
});

test("never assist around confirmation, hard safety floors, goal_reached, deliberate model_ask, or stale frame", () => {
  const cases = [
    {
      outcome: "confirm",
      action: "run_shell",
      reason: "unsafe_requires_confirmation",
    },
    {
      outcome: "confirm",
      action: "click_element",
      reason: "safety_floor_forbidden_label",
    },
    { outcome: "stop", action: "stop", reason: "goal_reached" },
    { outcome: "escalate", action: "ask", reason: "model_ask" },
    { outcome: "re-perceive", action: "read_screen", reason: "stale_frame" },
    { outcome: "escalate", action: "ask", reason: "safety_uncertain_confirm" },
  ];
  for (const jevDecision of cases) {
    const r = createPlannerAssistRouter({ mode: "adaptive" });
    const out = r.afterJev({ goal: "g", state: richState(8), jevDecision });
    assert.equal(
      out.mode,
      "jev",
      `must not assist for ${JSON.stringify(jevDecision)}`,
    );
  }
});

test("deliberate ask with non-standard reason still goes to owner (not overridden by VLM)", () => {
  const r = createPlannerAssistRouter({ mode: "adaptive" });
  const out = r.afterJev({
    goal: "g",
    state: richState(8),
    jevDecision: {
      outcome: "escalate",
      action: "ask",
      reason: "re_perceive_limit_confirm",
    },
  });
  assert.equal(out.mode, "jev");
});

test("two consecutive execution failures trigger assist via noteExecution, and verified null does not count as failure", () => {
  const r = createPlannerAssistRouter({
    mode: "adaptive",
    maxFailuresBeforeAssist: 2,
  });
  r.beforeJev({ goal: "g", state: richState(10) });
  r.noteExecution({ ok: true, verified: null, reason: "ocr_inconclusive" });
  assert.equal(r.getState().executionFailureStreak, 0);
  r.noteExecution({ ok: false, reason: "refused" });
  r.noteDecisionSource("jev");
  let after = r.afterJev({
    goal: "g",
    state: richState(10),
    jevDecision: {
      outcome: "act",
      action: "click_element",
      target: "e1",
      reason: "model_choice",
    },
  });
  assert.equal(
    after.mode,
    "jev",
    "one failure below threshold of 2 stays on JEV",
  );
  r.noteExecution({ ok: false, reason: "ax_press_failed" });
  after = r.afterJev({
    goal: "g",
    state: richState(10),
    jevDecision: {
      outcome: "act",
      action: "click_element",
      target: "e1",
      reason: "model_choice",
    },
  });
  assert.equal(
    after.mode,
    "generative",
    "second failure reaches assist threshold",
  );
  assert.equal(after.reason, "jev_execution_failures_streak");
  r.noteDecisionSource("generative");
  assert.equal(r.getState().consecutiveAssistDecisions, 1);
  r.noteExecution({ ok: true, verified: true });
  assert.equal(r.getState().executionFailureStreak, 0);
});

test("recentActions failure streak helper counts trailing failures and stops at done", () => {
  const acts = [
    { kind: "click_element", status: "refused", reason: "forbidden" },
    { kind: "key", status: "done" },
    { kind: "type_text", status: "failed", reason: "refused" },
    { kind: "type_text", status: "refused", reason: "refused" },
  ];
  assert.equal(computeFailureStreakFromRecentActions(acts), 2);
  assert.equal(computeFailureStreakFromRecentActions([]), 0);
});

test("goal change resets assist episode and failure state", () => {
  const r = createPlannerAssistRouter({ mode: "adaptive" });
  r.beforeJev({ goal: "g1", state: canvasState() });
  r.noteDecisionSource("generative");
  assert.equal(r.getState().assistSourceActive, true);
  const pre = r.beforeJev({ goal: "g2", state: richState(10) });
  assert.equal(pre.mode, "jev");
  assert.equal(r.getState().consecutiveAssistDecisions, 0);
  assert.equal(r.getState().executionFailureStreak, 0);
});

test("assist streak budget on rich-AX returns control to JEV after cap while thin-AX stays assisted", () => {
  const r = createPlannerAssistRouter({
    mode: "adaptive",
    maxAssistStreakOnRichAx: 3,
  });
  assert.equal(isThinAxState(richState(5)), false);
  r.beforeJev({ goal: "g", state: richState(5) });
  for (let i = 0; i < 3; i++) {
    const out = r.afterJev({
      goal: "g",
      state: richState(5),
      jevDecision: { outcome: "re-perceive", reason: "no_resolvable_target" },
    });
    assert.equal(out.mode, "generative");
    r.noteDecisionSource("generative");
  }
  const capped = r.afterJev({
    goal: "g",
    state: richState(5),
    jevDecision: { outcome: "re-perceive", reason: "no_resolvable_target" },
  });
  assert.equal(capped.mode, "jev");
  assert.equal(capped.reason, "assist_streak_budget_reached");

  const rThin = createPlannerAssistRouter({
    mode: "adaptive",
    maxAssistStreakOnRichAx: 2,
  });
  for (let i = 0; i < 5; i++) {
    assert.equal(
      rThin.afterJev({
        goal: "g",
        state: canvasState(),
        jevDecision: { outcome: "re-perceive", reason: "no_resolvable_target" },
      }).mode,
      "generative",
    );
    rThin.noteDecisionSource("generative");
  }
});

test("constructor rejects unknown mode and reset clears all state", () => {
  assert.throws(
    () => createPlannerAssistRouter({ mode: "bogus" }),
    /invalid mode/,
  );
  const r = createPlannerAssistRouter();
  r.beforeJev({ goal: "x", state: canvasState() });
  r.noteExecution({ ok: false });
  r.reset();
  assert.equal(r.getState().currentGoal, null);
  assert.equal(r.getState().executionFailureStreak, 0);
});

test("transport_error assist is never blocked by rich-AX streak budget", () => {
  const rich = {
    elements: ["a", "b", "c", "d"].map((x, i) => ({
      id: `e${i}`,
      role: "button",
      label: x,
    })),
  };
  const r = createPlannerAssistRouter({
    mode: "adaptive",
    maxAssistStreakOnRichAx: 2,
  });
  for (let i = 0; i < 2; i++) {
    const res = r.afterJev({
      goal: "g",
      state: rich,
      jevDecision: {
        outcome: "act",
        action: "click_element",
        target: "e1",
        reason: "low_action_confidence",
      },
      recentActions: [],
    });
    assert.equal(res.mode, "generative");
    r.noteDecisionSource("generative");
  }
  assert.equal(
    r.afterJev({
      goal: "g",
      state: rich,
      jevDecision: {
        outcome: "act",
        action: "click_element",
        reason: "model_choice",
      },
    }).mode,
    "jev",
    "budget still caps ordinary rich-AX assist",
  );
  assert.equal(
    r.afterJev({
      goal: "g",
      state: rich,
      jevDecision: {
        outcome: "escalate",
        action: "ask",
        reason: "transport_error",
      },
    }).mode,
    "generative",
    "transport_error must still route to sighted VLM when JEV transport failed",
  );
});
