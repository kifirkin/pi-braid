/**
 * Shared fixtures and production-composition mirror for the prompt-builder
 * structural de-dup suite: the dist imports, the fixed tool set and synthetic
 * skill catalog, the private-handler mirrors, assemblePrompt and countLines.
 * It registers no case and asserts nothing; the entry fixture and its case
 * parts import what they use.
 */
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
export const ROOT = join(__dirname, "..", "..", "..", "..");

export const {
  REPAIR_DISCIPLINE,
  EPISTEMIC_STANCE,
  SELF_AUDIT,
  PHILOSOPHY,
  DISCOVERY,
} = await import(join(ROOT, "dist", "extensions", "core", "prompt-builder", "identity.js"));

// Skills-loading text is owned by the skills-tool module and rendered by
// prompt-builder as its own guarded section (relocation pin: the text and
// its guard travel with the tool that owns the strategy). The mechanical
// trigger's worked examples are derived from the inputs, so the test feeds
// a fixed synthetic catalog to keep the assembly environment-free.
export const {
  skillsCatalogRule,
  SKILLS_POINTER_RULE,
  mechanicalTriggerExamples,
  skillsLoadingText,
} = await import(join(ROOT, "dist", "extensions", "core", "skills-tool", "loading-guidance.js"));

// Surface discipline is its own prompt-builder section file; the handler
// renders it between the identity and identity-core blocks (render order:
// COMMUNICATION → SURFACE_DISCIPLINE → EPISTEMIC_STANCE).
export const { SURFACE_DISCIPLINE, surfaceDisciplineSection } = await import(
  join(ROOT, "dist", "extensions", "core", "prompt-builder", "surface-discipline-section.js")
);

export const { TOOL_GUIDELINES, resolveOwnedToolLine, resolveToolLine } = await import(
  join(ROOT, "dist", "extensions", "core", "prompt-builder", "tool-guidelines.js")
);

export const { EXTERNAL_TOOL_GUIDELINES } = await import(
  join(ROOT, "dist", "extensions", "core", "prompt-builder", "external-tool-guidelines.js")
);

export const { TOOL_PIPELINES, toolPipelineLines } = await import(
  join(ROOT, "dist", "extensions", "core", "prompt-builder", "tool-pipelines.js")
);

export const { composeSections, simpleSection, linesSection } = await import(
  join(ROOT, "dist", "extensions", "core", "prompt-builder", "section.js")
);

// The identity seat is the HANDLER'S OWN section list: identitySection() is a
// pure export from the built prompt-builder/index.js (the same module the
// timer recovery tests already import). Feeding it to the assembly below means
// every seat/verbatim assertion in this file exercises the production
// composition — a seat move in the handler fails here, not just in a mirror.
export const { identitySection } = await import(
  join(ROOT, "dist", "extensions", "core", "prompt-builder", "index.js")
);

// Context-cadence line: the prompt carries the
// generic pipeline stance; threshold literals are gone — the extension
// ladder (context-thresholds.ts) is the single source of truth. The mirror
// below pins the exact production string; any drift fails the exactly-once
// and stance-presence assertions.
export const CONTEXT_CADENCE_LINE =
  "Context is finite: tag positions before archival, archive old ranges deliberately, inspect health often; obey context-lifecycle advisories.";

export const { projectDocsSection } = await import(
  join(ROOT, "dist", "extensions", "core", "prompt-builder", "project-docs-section.js")
);

// Memory pointer block: environment-dependent (live paths) and excluded from
// the assembly above by design — pinned directly against the dist renderer.
export const { reconstructMemorySection } = await import(
  join(ROOT, "dist", "extensions", "core", "prompt-builder", "memory-section.js")
);

// ── Fixed representative tool set (deterministic, environment-free) ──────────
// every TOOL_GUIDELINES key ∪ every tool-pipeline guard tool ∪ the
// context-navigation guideline guard tools (the
// contextNavigationGuidelines lines — branching-tree, context-cadence, health —
// are part of the de-dup contract and only render when their guard tools are
// active, as in a real session). Closed under guards by construction, so every
// pipeline + discovery guard renders.
export const DOC_TOOLS = Object.keys(TOOL_GUIDELINES);
export const PIPELINE_GUARD_TOOLS = [
  ...new Set(Object.values(TOOL_PIPELINES).flatMap((p) => p.guard)),
];

// pi-core 1.1.0 self-registers `promptGuidelines` for exactly these five
// builtins (dist/core/tools/{read,bash,edit,write,powershell}.js
// `*ToolSystemPromptContribution.guidelines`) and getAllTools() exposes them,
// so in a live session resolveOwnedToolLine sees priority 1 for these names.
// Braid curates the rendered rows for them; the synthetic lines below
// reproduce the owning package's thinner text so the override is exercised.
export const PI_BUILTIN_PROMPT_GUIDELINES = {
  read: ["Use read to examine files instead of cat or sed."],
  bash: [
    "You can inspect PI_* environment variables for current model and session details.",
  ],
  edit: ["Use edit for precise changes (edits[].oldText must match exactly)"],
  write: ["Use write only for new files or complete rewrites."],
  powershell: [
    "You can inspect PI_* environment variables for current model and session details.",
  ],
};
export const PINNED_BUILTIN_NAMES = ["read", "bash", "edit", "write", "powershell"];
export const CONTEXT_NAV_GUARD_TOOLS = [
  "context_navigate",
  "context_compress",
  "context_inspect",
  "context_proposals",
];
// The herdr family renders no tool row (external guideline map, no
// TOOL_GUIDELINES key) but is active in every real session, so the tool set
// here mirrors what the prompt sees. It contributes no mechanical-trigger
// example: the derivation pairs a tool's family token with a dash-delimited
// token of a skill NAME, and the pane skill is named for the model rather
// than the product, so no catalog name carries `herdr`.
export const HERDR_FAMILY_TOOLS = ["herdr_agent", "herdr_layout", "herdr_pane"];
// Fixed synthetic catalog for the floor's rows and the derived trigger
// examples (the real catalog is runtime state). It mirrors today's relevant
// shape with stable names: the pane skill exists; no memory or session skill
// does. `skill-usage` is the row whose name token pairs with a live tool
// family (`skill_stats` -> skill), which the exactly-once test below needs so
// the rendered parenthetical is not vacuous. The rows live under one synthetic
// pack, so the section states that root.
export const SKILL_NAMES = ["pane-topology", "skill-usage", "placement-discipline"];
export const SYNTHETIC_PACK = "/catalog";
export const SKILL_ROWS = SKILL_NAMES.map((name) => ({
  name,
  description: `Synthetic row for ${name}.`,
  filePath: `${SYNTHETIC_PACK}/${name}/SKILL.md`,
}));
export const ALL_TOOLS = [
  ...new Set([
    ...DOC_TOOLS,
    ...PIPELINE_GUARD_TOOLS,
    ...CONTEXT_NAV_GUARD_TOOLS,
    ...HERDR_FAMILY_TOOLS,
  ]),
];

/** Fixed, deterministic fake project-docs set (no fs access). */
export const FAKE_PROJECT_DOCS = [{ path: "/virtual/proj/AGENTS.md", content: "" }];

/**
 * Faithful mirrors of the PRIVATE helpers in dist prompt-builder/index.js
 * (fileToolGuidelines / communicationGuidelines / contextNavigationGuidelines /
 * toolsSection), extracted from the dist build so the section list assembled
 * here matches the live handler line-for-line. They feed the REAL
 * linesSection({ dedup: true }) and the REAL composeSections, so the de-dup
 * contract itself is exercised by production code — not re-derived by hand.
 */
function fileToolGuidelines(toolNames) {
  const lines = [];
  const hasBash = toolNames.includes("bash");
  const hasGrep = toolNames.includes("grep");
  const hasFind = toolNames.includes("find");
  const hasLs = toolNames.includes("ls");
  if (hasBash && !hasGrep && !hasFind && !hasLs) {
    lines.push("Use bash for file operations like ls, rg, find");
  } else if (hasBash && (hasGrep || hasFind || hasLs)) {
    lines.push(
      "Prefer grep/find/ls tools over bash for file exploration (faster, respects .gitignore)",
    );
  }
  return lines;
}

function communicationGuidelines(toolNames) {
  const lines = [
    "Write text that reads naturally, as if written by a human, not generated by a machine",
  ];
  const hasRead = toolNames.includes("read");
  const hasBash = toolNames.includes("bash");
  if (hasRead || hasBash) {
    lines.push("Show file paths clearly when working with files");
  }
  return lines;
}

function contextNavigationGuidelines(toolNames) {
  const lines = [];
  const hasContextNavigate = toolNames.includes("context_navigate");
  const hasContextCompress = toolNames.includes("context_compress");
  if (!hasContextNavigate && !hasContextCompress) {
    return lines;
  }
  lines.push("");
  if (hasContextNavigate) {
    lines.push(
      "The session is a branching tree \u2014 tag positions, log to see history, checkout to jump to a leaf with its context summarized. Use backupTag to save your spot before jumping.",
    );
  }
  if (hasContextCompress) {
    // Mirrors index.ts: context-cadence stance line (no threshold
    // literals in the prompt; the extension ladder owns the numbers).
    lines.push(CONTEXT_CADENCE_LINE);
  }
  // Mirrors index.ts: tool mechanics stay in tool descriptions (dedup with
  // the tools channel); no Health line here either.
  return lines;
}

function guidelinesSection(toolNames) {
  return linesSection(
    "guidelines",
    [
      ...fileToolGuidelines(toolNames),
      ...communicationGuidelines(toolNames),
      ...contextNavigationGuidelines(toolNames),
    ],
    { dedup: true },
  );
}

/** Mirrors index.ts toolsSection for owned tools (single render):
 * the live section renders owned lines only — no description fallback. */
function toolsSection(toolOneLiners) {
  return simpleSection(
    "tools",
    `Available tools:\n${toolOneLiners.join("\n") || "(none)"}\n\nOther custom tools may exist depending on the project.`,
  );
}

/**
 * Assemble a REAL system prompt via the production composition entry
 * (composeSections + "\n\n" + a fresh dedup set — exactly what index.ts's
 * before_agent_start handler passes). The identity seat comes from the
 * handler's own exported section list (identitySection()); the remaining
 * section list mirrors the handler's. The inputs are the fixed tool set, an
 * optional fake project-docs set, and an optional synthetic
 * tool -> promptGuidelines map (the priority-path input) — fully deterministic.
 */
export async function assemblePrompt({ toolNames, projectDocs = [], toolGuidelines = {} }) {
  const hasRead = toolNames.includes("read");
  const hasListSkills = toolNames.includes("list_skills");

  const discoveryLines = DISCOVERY.filter(
    (line) => line.guard.length === 0 || line.guard.some((t) => toolNames.includes(t)),
  ).map((line) => line.text);

  const pipelineLines = toolPipelineLines(toolNames);

  // Only documented tools render deterministic one-liners (see file docstring).
  // Rows resolve through the REAL production resolver so the priority path
  // (owner promptGuidelines vs curated record) is exercised rather than
  // bypassed; with no synthetic guidelines supplied this is byte-identical
  // to the former direct TOOL_GUIDELINES render.
  const toolOneLiners = toolNames
    .filter((t) => Object.prototype.hasOwnProperty.call(TOOL_GUIDELINES, t))
    .map((t) => {
      const line = resolveOwnedToolLine(t, toolGuidelines[t]);
      return line ? `- ${t}: ${line}` : null;
    })
    .filter((l) => l !== null);

  const sections = [
    // 1. identity — the main block IS the production section list (the
    // handler's exported identitySection()); the three seats (main,
    // surface-discipline, core) keep the rendered order of the former single
    // block: COMMUNICATION → SURFACE_DISCIPLINE → EPISTEMIC_STANCE.
    identitySection(),
    surfaceDisciplineSection(),
    simpleSection(
      "identity-core",
      [EPISTEMIC_STANCE, SELF_AUDIT, PHILOSOPHY].join("\n\n"),
    ),

    // 2. skills-loading — guarded by read + list_skills (as in index.ts);
    //    the floor renders every row of the fixed catalog.
    ...(hasRead && hasListSkills
      ? [simpleSection("skills-loading", skillsLoadingText(toolNames, SKILL_ROWS))]
      : []),

    // 3. guidelines (dedup: true in production builder).
    guidelinesSection(toolNames),

    // 4. discovery — guarded by tool availability.
    ...(discoveryLines.length > 0 ? [simpleSection("discovery", discoveryLines.join("\n\n"))] : []),

    // 5. tool-usage pipelines — guarded.
    ...(pipelineLines.length > 0 ? [simpleSection("pipelines", pipelineLines.join("\n\n"))] : []),

    // 6. resources — REMOVED (: dead, duplicated by the skills-loading
    // contract and the list_skills tool description).

    // 7. tools — one line per documented tool (round-20 single-render).
    toolsSection(toolOneLiners),

    // 8. context — project-docs pointer only (memory + L1 bullets are
    // environment-dependent and excluded by design, see file docstring).
    simpleSection(
      "context",
      [...(hasRead ? [await projectDocsSection(projectDocs)] : [])]
        .filter((s) => s && s.trim() !== "")
        .join("\n\n"),
    ),

    // 9. instance — static placeholder (the live line carries process-stable
    //    identity: build, install root, model, PID, session, resource counts).
    simpleSection(
      "instance",
      "Agent: Braid vTEST (over pi-core vTEST) | Root: /virtual/braid | Model: test/model | PID: 1 | Session: structural-test | Resources: 0 skills, 0 memories",
    ),
  ];

  return composeSections(sections, "\n\n", new Set());
}

/** Count how many whole output lines equal `needle`exactly. */
export function countLines(output, needle) {
  return output.split("\n").filter((l) => l === needle).length;
}

export const DISCOVERY_UNCONDITIONAL = DISCOVERY.find((l) => l.guard.length === 0).text;
//: the guarded orientation line was dropped — the system_info tool
// description covers it. DISCOVERY is now the single unconditional stance line.
export const DISCOVERY_ORIENTATION_NEEDLE = "Orientation: run system_info to see the runtime";
