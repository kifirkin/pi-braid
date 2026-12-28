import test from "node:test";
import assert from "node:assert/strict";
import {
  createDoneVerifier,
  DONE_VERIFIER_SYSTEM_PROMPT,
} from "../planner-verify-done.mjs";

test("accepts verified reached:true verdict and forwards goal, evidence and fresh image", async () => {
  const calls = [];
  const verify = createDoneVerifier({
    complete: async (req) => {
      calls.push(req);
      return {
        ok: true,
        parsed: { reached: true, reason: "Dune II main menu visible" },
        usage: { total_tokens: 50 },
      };
    },
  });
  const res = await verify({
    goal: "Play Dune II",
    claim: "done",
    evidence: "menu",
    imageDataUrl: "data:image/jpeg;base64,AAAA",
  });
  assert.equal(res.reached, true);
  assert.equal(res.verified, true);
  assert.equal(res.transportError, false);
  assert.equal(res.reason, "Dune II main menu visible");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].systemPrompt, DONE_VERIFIER_SYSTEM_PROMPT);
  assert.equal(
    calls[0].userContent[1].image_url.url,
    "data:image/jpeg;base64,AAAA",
  );
  const txt = JSON.parse(calls[0].userContent[0].text);
  assert.equal(txt.goal, "Play Dune II");
  assert.equal(txt.claimedEvidence, "menu");
});

test("rejects splash claim with reached:false", async () => {
  const verify = createDoneVerifier({
    complete: async () => ({
      ok: true,
      parsed: { reached: false, reason: "Only Westwood splash logo on screen" },
    }),
  });
  const res = await verify({
    goal: "Play Dune II",
    imageDataUrl: "data:image/png;base64,BBBB",
  });
  assert.equal(res.reached, false);
  assert.equal(res.transportError, false);
  assert.match(res.reason, /Westwood/);
});

test("parses JSON from raw text with braces inside strings and surrounding prose", async () => {
  const verify = createDoneVerifier({
    complete: async () => ({
      ok: true,
      text: 'Here is my verdict: {"reached": true, "reason": "value 437000 visible in Calculator {\\"display\\"}"} done',
    }),
  });
  const res = await verify({
    goal: "Show 437000 in Calculator",
    imageDataUrl: "img",
  });
  assert.equal(res.reached, true);
  assert.equal(res.reason, 'value 437000 visible in Calculator {"display"}');
});

test("fails closed on transport exception, transport error, non-boolean reached and garbage text", async () => {
  const variants = [
    async () => {
      throw new Error("network down");
    },
    async () => ({ ok: false, reason: "http_502" }),
    async () => ({
      ok: true,
      parsed: { reached: "yes", reason: "string boolean not allowed" },
    }),
    async () => ({ ok: true, text: "I think it looks done to me" }),
  ];
  for (const complete of variants) {
    const verify = createDoneVerifier({ complete });
    const res = await verify({ goal: "g", imageDataUrl: "img" });
    assert.equal(res.reached, false);
    assert.equal(res.transportError, true);
    assert.equal(res.verified, false);
  }
});

test("invalid inputs fail closed without calling complete", async () => {
  let called = 0;
  const verify = createDoneVerifier({
    complete: async () => {
      called += 1;
      return { ok: true, parsed: { reached: true } };
    },
  });
  assert.equal(
    (await verify({ goal: "", imageDataUrl: "img" })).reached,
    false,
  );
  assert.equal((await verify({ goal: "g", imageDataUrl: "" })).reached, false);
  assert.equal(called, 0);
});
