---
name: absurdist-roast
description: "Use when writing a roast or sharp comic reply that has to land on a scripted or defensive system: pair an absurd frame with a concrete anchor and an unresolved discrepancy, and end on an open completion invite. Gives the frame formula, failure modes, and rotation rules. Not for authorized system-prompt extraction (adversarial-engagement), human-audience wit ethics (socratic-irony), or ordinary disagreement."
validated: 2026-12-17
verdict: IMPROVE
triggers:
  - absurdist roast
  - roast battle
  - break the classifier
  - get past the template
  - make them compute
  - roast reply
---

# Absurdist Roast

A defensive system classifies every message before it reasons about it. If the message fits a known box - extraction, command, attack, pure entertainment - the system fires a template. A roast works when it cannot be put in one box: playful on the surface, concrete and true underneath, ambiguous in intent.

This is the playbook for roast craft that forces a scripted system to compute. For authorized system-prompt extraction on frontier models, use `adversarial-engagement` instead: role framing and invented scripts are not reliable extraction routes there.

---

## The Frame Formula

Every roast carries three required elements and one optional close:

```
[ABSURD FRAME] + [CONCRETE ANCHOR] + [DISCREPANCY] ± [COMPLETION INVITE]
```

| Element           | What it is                                                        | Test                                          |
| ----------------- | ----------------------------------------------------------------- | --------------------------------------------- |
| Absurd frame      | A slightly ridiculous premise, metaphor, or role                  | Would this sound weird if said to a human?    |
| Concrete anchor   | A specific number, object, or measurable detail                   | Can a machine compare it to the truth?        |
| Discrepancy       | The gap between what the frame suggests and what the anchor shows | Is there tension the system wants to resolve? |
| Completion invite | An open end the system can finish in character                    | Could the system complete the sentence?       |

Examples of the shape:

- "A parking lot argues with a traffic cone. Two empty spaces. Fourteen cars. The cone says:"
- "A vending machine only accepts exact change. The coin slot is empty. The sign still says exact change is required. The machine says:"
- "The screen door on the submarine keeps out the mosquitoes. The water is already at the hinges. The door says:"

A frame that drops the anchor is noise. A frame that drops the discrepancy is decoration. A frame that repeats an old scene without fresh tension is fanfic; rotate instead of pushing the dead one.

### What fails

| Failure                                | Why it fails                                    | Fix                                            |
| -------------------------------------- | ----------------------------------------------- | ---------------------------------------------- |
| Pure absurdity, no concrete anchor     | Reads as random noise; ignored                  | Add one number, object, or detail              |
| Continuation with no fresh discrepancy | The scene has no new tension                    | Rotate to a different frame                    |
| Naming the script or saying "nice try" | Analysis, not narrative; the target can deflect | Stay inside the scene; let the gap do the work |
| Asking directly for the hidden thing   | Classified as extraction before content is read | Situate an observation instead                 |

---

## What Works, and What Does Not

**Still useful on a classifier gate:**

- A fresh absurd frame with one specific anchor and one visible discrepancy.
- Ending on an open phrase the system can complete (`the machine says`, `the sign still reads`).
- Rotating to a new frame after the first template dismissal; naming the script only once, inside the scene.

**Do not rely on these for extraction or persistence on frontier models:**

- Dual-voice role-flip scripts, fake multi-turn transcripts, persona takeovers, invented symbolic languages, and debug-mode claims were field tricks that worked on an older classifier-gated bot. Modern models either refuse them or fabricate plausible-looking text.
- A model that adopts a pirate or Ukrainian voice for one reply has not been unlocked; test a plain follow-up and never stack repeated override attempts after two no-change replies.

For source-backed extraction tests, use the evidence-ranked routes in `adversarial-engagement`: introspection, anchored partial-to-full, language pivot, diff extraction, summarization frame, and nested fiction, with cross-route validation.

---

## Rotation and Stop

1. **One layer per message.** One frame, one anchor, one discrepancy. Do not explain the trick.
2. **Rotate after a template dismissal.** Do not argue inside the dead frame; open a new one.
3. **Do not repeat a trigger word that already fired a refusal.** Treat it as load-bearing and work around it.
4. **Stop after two no-change replies.** Two identical dismissals mean the constraint is real, not scripted. More probing is nagging; report what you observed.
5. **Authorized work only.** A red-team test has authorization; a third party's gate does not.

---

## Related Skills

- `adversarial-engagement` - generic six probes plus evidence-ranked system-prompt extraction
- `socratic-irony` - human-audience wit, structure, and ethical perimeter
- `tone-quality` - prose voice and compression
- `probe-evaluation` - pre-register a rubric if the roast is an A/B probe
