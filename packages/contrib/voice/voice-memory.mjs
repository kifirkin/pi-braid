// Voice memory base store: append-only JSONL under $VOICE_DIR/memory, with a
// derived people.json snapshot, capability permissions, notes, and per-call
// episodes. Every fact is a line {at, kind, ...}; snapshots derive by replay.
import fs from "node:fs";
import path from "node:path";

export const CAPABILITIES = [
  "read_status",
  "act",
  "voice_control",
  "enroll",
  "grant",
];
export const OWNER_ID = "owner";

export function createVoiceMemory(dir) {
  const memDir = path.join(dir, "memory");
  fs.mkdirSync(memDir, { recursive: true });
  const files = {
    enrollments: path.join(memDir, "enrollments.jsonl"),
    permissions: path.join(memDir, "permissions.jsonl"),
    notes: path.join(memDir, "notes.jsonl"),
    episodes: path.join(memDir, "episodes.jsonl"),
    people: path.join(memDir, "people.json"),
  };
  const now = () => new Date().toISOString();
  const append = (file, row) =>
    fs.appendFileSync(file, JSON.stringify(row) + "\n");
  const replay = (file) => {
    if (!fs.existsSync(file)) return [];
    const out = [];
    for (const line of fs.readFileSync(file, "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        out.push(JSON.parse(line));
      } catch {
        /* skip torn line */
      }
    }
    return out;
  };

  function people() {
    const p = {};
    for (const ev of replay(files.enrollments)) {
      if (ev.kind === "enroll") {
        p[ev.personId] = {
          id: ev.personId,
          name: ev.name,
          aliases: [],
          centroid: ev.centroid,
          dim: ev.dim,
          enrolledAt: ev.at,
          enrolledBy: ev.by ?? null,
        };
      } else if (ev.kind === "update_centroid" && p[ev.personId]) {
        p[ev.personId].centroid = ev.centroid;
        p[ev.personId].dim = ev.dim;
      } else if (ev.kind === "alias" && p[ev.personId]) {
        if (!p[ev.personId].aliases.includes(ev.alias))
          p[ev.personId].aliases.push(ev.alias);
      } else if (ev.kind === "forget" && p[ev.personId]) {
        delete p[ev.personId];
      }
    }
    return p;
  }
  const writeSnapshot = () =>
    fs.writeFileSync(files.people, JSON.stringify(people(), null, 1));

  function enrollPerson(personId, name, centroid, { by = "system" } = {}) {
    const arr = Array.from(centroid);
    append(files.enrollments, {
      at: now(),
      kind: "enroll",
      personId,
      name,
      centroid: arr,
      dim: arr.length,
      by,
    });
    writeSnapshot();
  }
  function addAlias(personId, alias) {
    append(files.enrollments, { at: now(), kind: "alias", personId, alias });
    writeSnapshot();
  }
  function forgetPerson(personId) {
    append(files.enrollments, { at: now(), kind: "forget", personId });
    writeSnapshot();
  }

  function grant(
    personId,
    capability,
    { by = "owner", expiresAt = null, reason = null } = {},
  ) {
    if (!CAPABILITIES.includes(capability))
      throw new Error(`unknown capability ${capability}`);
    append(files.permissions, {
      at: now(),
      kind: "grant",
      personId,
      capability,
      by,
      expiresAt,
      reason,
    });
  }
  function revoke(personId, capability, { by = "owner", reason = null } = {}) {
    append(files.permissions, {
      at: now(),
      kind: "revoke",
      personId,
      capability,
      by,
      reason,
    });
  }
  function can(personId, capability, at = new Date().toISOString()) {
    if (personId === OWNER_ID) return true;
    let state = { granted: false, expiresAt: null };
    for (const ev of replay(files.permissions)) {
      if (ev.personId !== personId || ev.capability !== capability) continue;
      if (ev.kind === "grant")
        state = { granted: true, expiresAt: ev.expiresAt ?? null };
      else if (ev.kind === "revoke")
        state = { granted: false, expiresAt: null };
    }
    if (!state.granted) return false;
    if (state.expiresAt && state.expiresAt <= at) return false;
    return true;
  }
  function permissionsFor(personId) {
    if (personId === OWNER_ID) return [...CAPABILITIES];
    return CAPABILITIES.filter((c) => can(personId, c));
  }

  function addNote(text, { by = null, speaker = null, tags = [] } = {}) {
    append(files.notes, { at: now(), kind: "note", text, by, speaker, tags });
  }
  function listNotes() {
    return replay(files.notes).filter((e) => e.kind === "note");
  }

  function appendEpisode({
    speakersSeen = [],
    asks = [],
    outcomes = [],
    summary = null,
  } = {}) {
    append(files.episodes, {
      at: now(),
      kind: "episode",
      speakersSeen,
      asks,
      outcomes,
      summary,
    });
  }
  function listEpisodes() {
    return replay(files.episodes).filter((e) => e.kind === "episode");
  }

  function recall() {
    const p = people();
    const out = {};
    for (const id of Object.keys(p))
      out[id] = { name: p[id].name, permissions: permissionsFor(id) };
    return out;
  }

  return {
    dir: memDir,
    files,
    people: () => people(),
    enrollPerson,
    addAlias,
    forgetPerson,
    grant,
    revoke,
    can,
    permissionsFor,
    addNote,
    listNotes,
    appendEpisode,
    listEpisodes,
    recall,
  };
}
