/**
 * Instance Composition: two renders over the same gathered data.
 *
 * renderInstance is the full block (versions, runtime paths, OS/PID,
 * session stats, extension packages, other pi instances) served on demand by
 * the system_info tool. renderCompactInstance is the one-line orientation in
 * the system prompt (braid version + install root, model, PID, session id,
 * resource counts).
 *
 * Volatility rule: the system prompt is a cached prefix, so the compact line
 * may carry only process-stable facts. A timestamp, elapsed time, turn count,
 * tool average or context size would rewrite the prefix on every request and
 * cost more than the field is worth; those facts stay in the system_info
 * tool, which is a fresh turn by construction.
 *
 * Invariants: "Core" = pi-core's npm package folder, "braid root" = the
 * loaded pi-braid package folder; packages come from the settings `packages`
 * field (project / user-global, pi-core precedence), never a sibling walk;
 * the pi-core version is pi-core's own `VERSION` export (the library braid is
 * loaded into names the core that is running), with a filesystem walk as the
 * fallback and as the source of the binary/package-folder fields; skills+memory
 * live in memory-section.ts / the list_skills tool; output never contains
 * internal module paths or "->".
 *
 * Version, package-root and peer-process discovery live in instance-discovery.ts;
 * this module owns the data shape and both renders.
 */

import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { PromptSection } from "./section.js";
import { discoverTopLevelExtensions, type TopLevelExtension } from "./top-level-extensions.js";
import { gatherL1Environment, type L1EnvironmentData } from "../agent-environment/index.js";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import * as os from "node:os";
import {
  discoverOtherPiInstances,
  discoverRunningPi,
  readBraidVersion,
  type OtherPiInstance,
  type PiVersionInfo,
} from "./instance-discovery.js";

/** One loaded skill (name/path/baseDir) as surfaced by pi's skill discovery.
 * Defined here; instance-composition is the only consumer. */
export interface SkillEntry {
  name: string;
  filePath: string;
  baseDir: string;
  /** Frontmatter description (unused by the render; kept for call-site shape). */
  description?: string;
}

export interface InstanceContext {
  /** Skills available (from prompt-builder). */
  skillCount: number;
  /** Unique base directories for loaded skills (from skill file paths).
   *  Defaults to [] when not provided. */
  skillDirs?: string[];
  /** Skill entries for line-count rendering (surfaced via system_info). */
  skills?: SkillEntry[];
  /** Memory entries (from three-memory-stores). */
  memoryCount: number;
}

/** Exported for system-info-tool — the full Instance data shape. */
export interface InstanceData {
  braidVersion: string;
  /** Folder of the running pi-braid package (where the loaded build lives).
   *  Empty when resolution failed. */
  braidRoot: string;
  /** Resolved pi-core info (version + npm package folder). */
  pi: PiVersionInfo;
  /** Session model as pi sees it (provider + model id); null when the
   *  runtime has no model selected. */
  model: { provider: string; id: string } | null;
  /** Userland pi settings directory (~/.pi/agent or
   *  PI_CODING_AGENT_DIR override). The agent uses this to find
   *  its own settings, skills, memory, and session files. */
  settingsDir: string;
  /** System info: platform, hostname, os type. */
  os: { platform: string; type: string; hostname: string };
  /** Current working directory -- where the user invoked `pi` from. */
  cwd: string;
  /** Current ISO datetime, captured at section render. */
  now: string;
  /** ISO datetime when the pi instance/session started (wall clock). */
  startedAt: string;
  /** Session id (pi-core session manager). The agent uses this
   *  to read the raw session file or invoke the session-recall
   *  tool. Format: short hex id or UUID. */
  sessionId: string;
  /** Session state from `agent-environment/gatherL1Environment()`. */
  session: L1EnvironmentData;
  /** Top-level pi extension packages, ordered by discovery priority. */
  topLevelExtensions: TopLevelExtension[];
  /** Other Pi instances running on the system (discovered via ps + lsof). */
  otherPiInstances: OtherPiInstance[];
  skillCount: number;
  /** Unique base directories for loaded skills. */
  skillDirs: string[];
  /** Skill entries for line-count rendering. */
  skills: SkillEntry[];
  memoryCount: number;
}

/**
 * Gather all Instance data without building a PromptSection.
 * Exported for system-info-tool — same data as instanceSection() but
 * no PromptSection wrapping.
 */
export async function gatherInstanceData(
  _pi: ExtensionAPI,
  ctx: ExtensionContext,
  instanceCtx: InstanceContext,
): Promise<InstanceData> {
  const pi = discoverRunningPi();
  const { version: braidVersion, root: braidRoot } = readBraidVersion();
  const session = gatherL1Environment(_pi, ctx);
  const topLevelExtensions = discoverTopLevelExtensions();
  const osInfo = {
    platform:
      os.platform() === "win32"
        ? "Windows"
        : os.platform() === "darwin"
          ? "macOS"
          : os.platform() === "linux"
            ? "Linux"
            : os.platform(),
    type: os.type(),
    hostname: os.hostname(),
  };
  const otherPiInstances = discoverOtherPiInstances();
  return {
    braidVersion,
    braidRoot,
    pi,
    model: ctx.model ? { provider: String(ctx.model.provider), id: ctx.model.id } : null,
    settingsDir: getAgentDir(),
    os: osInfo,
    cwd: process.cwd(),
    now: new Date().toISOString(),
    startedAt: session.sessionStartedAt,
    sessionId: ctx.sessionManager?.getSessionId() ?? "",
    session,
    topLevelExtensions,
    otherPiInstances,
    skillCount: instanceCtx.skillCount,
    skillDirs: instanceCtx.skillDirs ?? [],
    skills: instanceCtx.skills ?? [],
    memoryCount: instanceCtx.memoryCount,
  };
}

export async function instanceSection(
  _pi: ExtensionAPI,
  ctx: ExtensionContext,
  instanceCtx: InstanceContext,
): Promise<PromptSection> {
  const data = await gatherInstanceData(_pi, ctx, instanceCtx);
  return {
    name: "instance",
    render: async () => renderInstance(data),
  };
}

/**
 * The compact Instance line for the system prompt.
 *
 * One field per question the agent would otherwise spend a tool call on:
 *
 *   Agent    which braid and pi-core build is answering?
 *   Root     which pi-braid folder is loaded (stale local install vs global)?
 *   Model    which provider/model will the next request go to?
 *   PID      which OS process is this session, for ps/lock checks?
 *   Session  which session file holds this transcript?
 *   Resources  did the skill pack and memory stores load at all?
 *
 * A field answering only "nice to know" does not belong here, and neither
 * does anything volatile: see the volatility rule in the module docstring.
 * The block is process-stable by construction, so it renders byte-identical
 * on every turn and the provider prefix cache holds across the session.
 */
export function renderCompactInstance(d: InstanceData): string {
  const model = d.model ? `${d.model.provider}/${d.model.id}` : "(unset)";
  const skills = `${d.skillCount} skill${d.skillCount === 1 ? "" : "s"}`;
  const memories = `${d.memoryCount} memor${d.memoryCount === 1 ? "y" : "ies"}`;
  return [
    `Agent: Braid v${d.braidVersion} (over pi-core v${d.pi.version})`,
    `Root: ${d.braidRoot || "(unknown)"}`,
    `Model: ${model}`,
    `PID: ${d.session.pid}`,
    `Session: ${d.sessionId || "(unknown)"}`,
    `Resources: ${skills}, ${memories}`,
  ].join(" | ");
}

/** Exported for system-info-tool — renders InstanceData to plain text. */
export async function renderInstance(d: InstanceData): Promise<string> {
  const lines: string[] = [];
  lines.push(`Agent: Braid v${d.braidVersion} (over pi-core v${d.pi.version})`);

  // Runtime locations. Each is a distinct concept:
  //   - Root:   the pi-core npm package folder (where the agent is hosted).
  //   - Cwd:    where the user invoked `pi` from (their project).
  //   - Settings: the userland pi settings dir (settings.json, skills, memory,
  //             sessions). Override via PI_CODING_AGENT_DIR.
  lines.push(`Core: ${d.pi.root || "(unknown)"}`);
  lines.push(`Cwd: ${d.cwd}`);
  lines.push(`Settings: ${d.settingsDir}`);

  // Environment snapshot: OS + pid.
  lines.push(`OS: ${d.os.platform}`);
  lines.push(`PID: ${d.session.pid}`);
  if (d.startedAt) {
    lines.push(`Started: ${d.startedAt}`);
  } else {
    lines.push(`Started: (unknown)`);
  }

  // Session: id is the discovery hook (read the raw session file or
  // invoke the session-recall tool); elapsed/last-event/turns are
  // volatile session stats.
  const sessionParts: string[] = [];
  if (d.sessionId) sessionParts.push(d.sessionId);
  sessionParts.push(
    `${formatMs(d.session.sessionElapsedMs)} elapsed`,
    `last event ${formatMs(d.session.sinceLastEventMs)} ago`,
    `${d.session.turnCount} turn${d.session.turnCount === 1 ? "" : "s"}`,
  );
  lines.push(`Session: ${sessionParts.join(", ")}`);
  if (d.session.avgToolTimeMs > 0) {
    lines.push(`Tool avg: ${d.session.avgToolTimeMs}ms`);
  }

  // Top-level pi extension PACKAGES (read from pi-core's `packages`
  // settings field -- the real runtime configuration). Each is tagged
  // with the settings scope that owns the entry so the agent can
  // edit the right file when adding/removing a package.
  if (d.topLevelExtensions.length > 0) {
    lines.push("");
    lines.push(`Pi extensions (${d.topLevelExtensions.length} loaded):`);
    for (const ext of d.topLevelExtensions) {
      const tag = ext.source;
      const rel = relativeToCwd(ext.root, d.cwd);
      lines.push(`  ${ext.name} v${ext.version}  ${rel}  (${tag})`);
    }
  }

  // Other Pi instances in the same working directory
  // Filters to only PIDs whose cwd matches the current session's cwd.
  // This surfaces concurrent Pi sessions on the same project without
  // the noise of unrelated Pi instances elsewhere on the system.
  const sameDirInstances = d.otherPiInstances.filter((i) => i.cwd === d.cwd);
  if (sameDirInstances.length > 1) {
    lines.push("");
    const otherCount = sameDirInstances.filter((i) => !i.isCurrent).length;
    lines.push(`Pi instances (${otherCount} other${otherCount === 1 ? "" : "s"}) in cwd:`);
    for (const inst of sameDirInstances) {
      const marker = inst.isCurrent ? "  \u2190 current" : "";
      lines.push(`  PID ${inst.pid}  ${inst.elapsed}  ${inst.tty}${marker}`);
    }
  }

  return lines.join("\n");
}

/**
 * Render a path relative to cwd when possible, else absolute.
 * Keeps the Instance block readable when extensions live next to
 * the cwd project (the common case). When the extension IS the
 * cwd (e.g. pi-braid loaded from the project being worked on),
 * return the absolute path -- not "." -- so the agent can `read`
 * or `grep` the location with the same string it sees elsewhere
 * in the prompt.
 */
function relativeToCwd(p: string, cwd: string): string {
  if (p === cwd) return p + " (cwd)";
  if (p.startsWith(cwd + "/")) return p.slice(cwd.length + 1);
  return p;
}

function formatMs(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const rem = s % 60;
  if (m < 60) return `${m}m ${rem}s`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}
