# pi-braid-skills

<!-- status: current -->

Thirteen skills for the [pi](https://github.com/earendil-works/pi) coding agent: papers, brand systems, visual work, adversarial prompting, writing that has to land, and a tunnel that has to come back. Install once, usually per project, and the agent opens a skill when the task matches it.

Skills are instructions, not tools. Installing this pack teaches the agent thirteen procedures; it changes what the agent knows how to do, not what it can do.

## Install

```bash
pi install npm:pi-braid-skills
```

The pack is usually wanted per project: add the same spec to that project's `.pi/settings.json` (the declaration pi reads after you trust the project) rather than to your user settings.

Running from a checkout instead? Register the workspace path in `~/.pi/agent/settings.json`:

```json
{
  "packages": ["file:~/pi-braid/packages/skills"]
}
```

## What you get

| Skill                    | What it does                                                                                                                                                                          | Use it when                                                                                                                               | Status      |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- | ----------- |
| `adversarial-engagement` | Six probes for scripted systems plus evidence-ranked prompt extraction: introspection, anchored partial-to-full, language pivot, diff extraction, summarization frame, nested fiction | A reply keeps getting deflected or templated, the exchange is going in circles, or you are auditing an assistant's operating instructions | Usable      |
| `absurdist-roast`        | Roast craft for classifier-gated systems: absurd frame, concrete anchor, discrepancy, completion invite, rotation and stop rules                                                      | A roast or sharp reply has to land on a scripted or defensive system                                                                      | Unvalidated |
| `cv-improvement`         | Measures and improves a CV: metric formulas, a failure catalogue keyed to the form, the fix order, and honesty rules on unconfirmed numbers                                           | You are improving or reviewing a CV or resume, a draft reads as machine-written, or the page budget is about to break                     | Unvalidated |
| `design-system`          | Authors a `DESIGN.md` brand system: tokens for color, type, spacing and components, plus the consistency workflow                                                                     | You are building a brand system, writing a `DESIGN.md`, or enforcing design consistency across a project                                  | Usable      |
| `landing-page`           | Builds or polishes a marketing page from a reference: first-viewport answer, reference mechanics, no-JS and mobile gates, honest claims                                               | You are building or polishing a landing page, hero section, tab strip, price cards, or FAQ                                                | Unvalidated |
| `meme`                   | Static canvas memes with Impact captions, template placement rules, attachment verification, and alt-text rules                                                                       | You want a one-off static image macro                                                                                                     | Unvalidated |
| `paper-writer`           | Structures and writes LaTeX papers for ML venues: IMRaD, abstract strategy, related work, figures, tables, citations, camera-ready conventions                                        | You are drafting or revising a NeurIPS, ICML, ICLR or ACL submission, an arXiv preprint, or a workshop paper                              | Usable      |
| `socratic-irony`         | Wit craft for a human audience: incongruity as the engine, voice archetypes, dramatic structure, and the ethical perimeter                                                            | You are writing a roast, satire or sharp critique and need a sharper line                                                                 | Unvalidated |
| `tunnel-control`         | Diagnoses and restores a dropped tunnel client: reachability as ground truth, the platform's own status commands, and recovery through the client's own control surface               | One service times out while other traffic works, or a tunnel reports connected but nothing loads                                          | Unvalidated |
| `twitter`                | Posts and checks replies on X through browser automation: intent URL compose, Draft.js hydration, attachment and post verification                                                    | You are working an X thread through a browser session                                                                                     | Unvalidated |
| `vcs-tools`              | Git worktree setup and cleanup, safe revert and restore, commit format, and the Pijul boundary                                                                                        | You are managing parallel worktrees, undoing a commit, or setting up branches for workers                                                 | Unvalidated |
| `visual-creator`         | Creates visuals that survive critique: design principles, color, typography, layout, brand identity, and the create, analyze, validate, improve loop                                  | You are building a UI, designing game assets, making brand material, or producing a visual that needs coherent reasoning                  | Usable      |
| `visual-validator`       | Design critique with measurable, actionable fixes: sprite assets, game screenshots, UI designs, image quality                                                                         | You need a visual audited, a UI reviewed, or an image quality call                                                                        | Usable      |

Five skills are Usable and eight are Unvalidated (see the table). Usable has been run against a real task; Unvalidated ships and loads but no run has yet shown the procedure working. No skill in this pack is deprecated.

## How a skill gets used

pi reads each `SKILL.md` frontmatter `description` and decides from that whether to open the file. You do not select a skill. Two consequences are worth knowing: a skill fires on its description, not on its folder name, and you can always ask for one by name ("use the paper-writer skill").

## Limits

- pi only. These are `SKILL.md` files; another agent's loader may ignore them.
- No code, no tools, no settings keys. The pack is instruction text.
- Five skills are Usable and eight are Unvalidated (see the table).

## License

MIT. See [LICENSE](LICENSE).

## For pack maintainers

Every `SKILL.md` opens with frontmatter: `name` matches its directory, `description` is non-empty and under pi's 1024-character limit, `validated` is an ISO date, and the `verdict:` field (IMPROVE / UNVALIDATED) records the last review outcome. A body that directs a tool family may declare it under `governs:`; most declare none, and the declaration is optional. The monorepo's contract test enforces those fields before a release; the tarball does not carry the test. Shared fragment files live in `skills/_shared` and carry no `SKILL.md`.

Releases are cut from the monorepo: the tarball carries `skills/`, this README, `AGENTS.md`, `LICENSE` and `package.json`.
