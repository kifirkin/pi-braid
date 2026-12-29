import assert from "node:assert/strict";
import test from "node:test";

import { createExecutor } from "../executor.mjs";
import {
  normalizeTypedText,
  typedTextMatchLevel,
} from "../thin-text-verify.mjs";

const PREV = {
  app: "DOSBox-X",
  elements: [],
  screenshot: { sha256: "before-sha" },
};
const NEXT_VISUAL = {
  app: "DOSBox-X",
  elements: [],
  screenshot: { sha256: "after-sha" },
};

function typeRecord(overrides = {}) {
  return {
    id: "act-1",
    kind: "type_text",
    action: "type_text",
    status: "executed",
    ok: true,
    params: { text: "cd DUNE2" },
    afterKey: { chord: "enter", executed: true },
    ...overrides,
  };
}

function memoryAudit() {
  const entries = [];
  return {
    entries,
    append(entry) {
      entries.push(entry);
    },
  };
}

test("normalizeTypedText applies NFC, lowercase and whitespace collapse", () => {
  assert.equal(normalizeTypedText("  Cafe\u0301\n\t" + "ТЕСТ  "), "café тест");
  assert.equal(normalizeTypedText(null), "");
});

test("typedTextMatchLevel handles Cyrillic, long wrap and conservative mismatch", () => {
  assert.equal(
    typedTextMatchLevel("C:\\> Привет,  мир\r\nC:\\>", "Привет, мир"),
    "match",
  );
  const longExpected =
    "cd DUNE2 && mount c /games/dos --type dir && echo ready to launch game now ok";
  const wrappedMiddle =
    longExpected.slice(0, 30) + "\nextra wrap token " + longExpected.slice(-30);
  assert.ok(longExpected.length > 60);
  assert.equal(
    typedTextMatchLevel(`C:\\> ${wrappedMiddle} C:\\>`, longExpected),
    "match",
  );

  assert.equal(
    typedTextMatchLevel("C:\\> Bad command or filename", "cd DUNE2"),
    "mismatch",
  );
  assert.equal(typedTextMatchLevel("C:\\>", "cd DUNE2"), "inconclusive");
  assert.equal(typedTextMatchLevel("", "cd DUNE2"), "inconclusive");
  assert.equal(typedTextMatchLevel("@#%&*??!~", "cd DUNE2"), "inconclusive");
  assert.equal(typedTextMatchLevel("garbage!", "cd"), "inconclusive");
});

test("AX candidate hot path never calls verifyThinText", async () => {
  let calls = 0;
  const exec = createExecutor({
    verifyThinText: async () => {
      calls++;
      return { ok: true, text: "should not run" };
    },
  });
  const next = {
    ...NEXT_VISUAL,
    elements: [{ id: "e1", role: "textbox", value: "prefix cd DUNE2 suffix" }],
  };
  const result = await exec.verifyEffect(typeRecord(), PREV, next);
  assert.deepEqual(result, { verified: true, reason: "text_present" });
  assert.equal(calls, 0);
});

test("thin AX plus OCR match returns ocr_text_match preserving base shape", async () => {
  const seenContexts = [];
  const exec = createExecutor({
    verifyThinText: async (context) => {
      seenContexts.push(context);
      return { ok: true, text: "C:\\>cd DUNE2\nC:\\>" };
    },
  });
  const result = await exec.verifyEffect(
    typeRecord({ params: { text: "cd DUNE2", pid: 444 } }),
    PREV,
    NEXT_VISUAL,
  );
  assert.deepEqual(result, { verified: true, reason: "ocr_text_match" });
  assert.equal(seenContexts.length, 1);
  assert.equal(seenContexts[0].targetText, "cd DUNE2");
  assert.equal(seenContexts[0].pid, 444);
});

test("thin AX clear OCR mismatch replaces false after_key_effect positive", async () => {
  const legacy = createExecutor({});
  const legacyResult = legacy.verifyEffect(typeRecord(), PREV, NEXT_VISUAL);
  assert.deepEqual(legacyResult, {
    verified: true,
    reason: "after_key_effect",
  });

  const exec = createExecutor({
    verifyThinText: async () => ({
      ok: true,
      text: "C:\\> Bad command or filename",
    }),
  });
  const result = await exec.verifyEffect(typeRecord(), PREV, NEXT_VISUAL);
  assert.equal(result.verified, false);
  assert.equal(result.reason, "typed_text_mismatch");
  assert.equal(result.observedSnippet, undefined);

  const verboseAudit = memoryAudit();
  const verbose = createExecutor({
    audit: verboseAudit,
    auditTypedText: true,
    verifyThinText: async () => ({
      ok: true,
      text: `C:\\> ${"x".repeat(300)} Bad command or filename`,
    }),
  });
  const verboseResult = await verbose.verifyEffect(
    typeRecord(),
    PREV,
    NEXT_VISUAL,
  );
  assert.equal(verboseResult.verified, false);
  assert.ok(verboseResult.observedSnippet.length <= 200);
});

test("garbage, rejection and timeout OCR all return verified null inconclusive", async () => {
  const garbage = createExecutor({
    verifyThinText: async () => ({ ok: true, text: "@#%??" }),
  });
  assert.deepEqual(
    await garbage.verifyEffect(typeRecord(), PREV, NEXT_VISUAL),
    {
      verified: null,
      reason: "ocr_inconclusive",
    },
  );

  const rejected = createExecutor({
    verifyThinText: async () => {
      throw new Error("ocr exploded");
    },
  });
  assert.deepEqual(
    await rejected.verifyEffect(typeRecord(), PREV, NEXT_VISUAL),
    {
      verified: null,
      reason: "ocr_inconclusive",
    },
  );

  const audit = memoryAudit();
  const targetText = "secret-typed-command-9988";
  const timed = createExecutor({
    audit,
    auditTypedText: false,
    thinTextVerifyTimeoutMs: 30,
    verifyThinText: () => new Promise(() => {}),
  });
  const started = Date.now();
  const timedResult = await timed.verifyEffect(
    typeRecord({ params: { text: targetText } }),
    PREV,
    NEXT_VISUAL,
  );
  assert.ok(Date.now() - started < 1000, "timeout test finished quickly");
  assert.deepEqual(timedResult, {
    verified: null,
    reason: "ocr_inconclusive",
  });
  assert.equal(JSON.stringify(audit.entries).includes(targetText), false);
});

test("visual_change base reason also routes through thin OCR verifier", async () => {
  const exec = createExecutor({
    verifyThinText: async () => ({ ok: true, text: "c:\\>dir\r\nc:\\>" }),
  });
  const result = await exec.verifyEffect(
    typeRecord({
      params: { text: "dir" },
      expectedEffect: "visual",
      afterKey: undefined,
    }),
    PREV,
    NEXT_VISUAL,
  );
  assert.equal(result.verified, true);
  assert.equal(result.reason, "ocr_text_match");
});

test("DOSBox prompt OCR text matches typed command after Enter with default verify settings", async () => {
  const exec = createExecutor({
    verifyThinText: async ({ targetText }) => {
      assert.equal(targetText, "cd DUNE2");
      return { ok: true, text: "C:\\>cd DUNE2\nC:\\DUNE2>" };
    },
  });
  const result = await exec.verifyEffect(
    typeRecord({
      text: "cd DUNE2",
      params: { text: "cd DUNE2", afterKey: "enter" },
      afterKey: { chord: "enter", executed: true },
    }),
    PREV,
    NEXT_VISUAL,
  );
  assert.equal(result.verified, true);
  assert.equal(result.reason, "ocr_text_match");
});
