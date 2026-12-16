/**
 * check-result-block.mjs: the schema-shape, claim-entry, output-file and
 * placement checks the result gate runs over a worker block.
 */
import { readFileSync, statSync } from "node:fs";

export function evaluateBlockShape({ schema, REQUIRED, SPECS, STATUSES, check }) {
for (const key of REQUIRED) check(`field:${key}`, key in schema, key in schema ? "" : "missing");
check("spec-enum", SPECS.includes(schema.spec), String(schema.spec));
check("status-enum", STATUSES.includes(schema.status), String(schema.status));
check("worker-id", typeof schema.worker === "string" && schema.worker.length > 0, String(schema.worker));
check("artifacts-array", Array.isArray(schema.artifacts), Array.isArray(schema.artifacts) ? `${schema.artifacts.length} entries` : "not an array");
check("gate-evidence", Array.isArray(schema.gate_evidence) && schema.gate_evidence.length > 0, Array.isArray(schema.gate_evidence) ? `${schema.gate_evidence.length} entries` : "not an array");
// Shape, not just presence. A string row ("check ran, all green") reads fine to
// a human and cannot be re-run by the sampler, so the evidence behind a close
// is unreadable at exactly the moment someone needs it. The gap was documented
// as a warning until the share was measured: every gate row in every project
// registry is already {cmd, exit} (2 899 of 2 899), so this costs no valid
// block its status.
const sampleableGate = (g) =>
  g &&
  typeof g === "object" &&
  !Array.isArray(g) &&
  typeof g.cmd === "string" &&
  g.cmd.trim() !== "" &&
  (typeof g.exit_code === "number" || typeof g.exit === "number");
const gateRows = Array.isArray(schema.gate_evidence) ? schema.gate_evidence : [];
const shapedGateRows = gateRows.filter(sampleableGate).length;
check(
  "gate-evidence-shape",
  gateRows.length === 0 || shapedGateRows === gateRows.length,
  gateRows.length === 0 ? "" : `${shapedGateRows}/${gateRows.length} row(s) carry {cmd, exit}`,
);
check("claims-array", Array.isArray(schema.claims), Array.isArray(schema.claims) ? `${schema.claims.length} entries` : "not an array");
// Claim shape: an entry must be an object carrying non-empty claim text and a
// named verifier. The claims-mode probe family measured letter-only shapes
// passing both instruments (a bare string; an object with no verified_by; a
// predicts citing a no-op; a claim contradicting its own gate_evidence); the
// verifier requirement closes every one that is shape-decidable. What stays
// semantic (a verifier naming a command that asserts nothing) is the seat's
// re-derivation job — gate-sampler --claims cites, it does not re-derive.
const claimEntries = Array.isArray(schema.claims) ? schema.claims : [];
const claimObjects = claimEntries.filter((c) => c && typeof c === "object" && !Array.isArray(c));
check("claims-shape", claimObjects.length === claimEntries.length, claimObjects.length === claimEntries.length ? "" : `${claimEntries.length - claimObjects.length} non-object entr(ies)`);
const noClaimText = claimObjects.filter((c) => typeof c.claim !== "string" || c.claim.trim() === "").length;
check("claims-text", noClaimText === 0, noClaimText === 0 ? "" : `${noClaimText} entr(ies) without claim text`);
const noVerifiedBy = claimObjects.filter((c) => typeof c.verified_by !== "string" || c.verified_by.trim() === "").length;
check("claims-verified-by", noVerifiedBy === 0, noVerifiedBy === 0 ? "" : `${noVerifiedBy} entr(ies) without verified_by`);
// A verifier that names nothing is the same hole as no verifier at all. The
// decidable part is a bare weasel word ("test", "checked", "read the file") or
// a string too short to name anything: measured over the 607 claims in the
// ledger, this refuses 1 (0.2%) and the instance it catches is exactly the
// claim that named no instrument. A verifier that is prose but names no
// artifact or command stays a WARN, because forcing a cosmetic path would be
// the theatre this rule exists to prevent — the residue is the seat's
// re-derivation job, as the note above says.
const WEASEL_VERIFIERS = new Set(["checked", "verified", "tested", "confirm", "confirmed", "read", "reviewed", "looked", "manual", "n/a", "na", "tbd", "ok", "done", "yes", "true", "asserted", "obvious", "trivial", "by hand", "eyeballed", "see report", "in the report", "as above", "per the report"]);
function verifierNamesNothing(v) {
  const s = String(v).trim().toLowerCase().replace(/[.;:,!]+$/, "");
  if (s.length < 12) return true;
  if (WEASEL_VERIFIERS.has(s)) return true;
  const words = s.split(/\s+/);
  return words.length <= 3 && words.some((w) => WEASEL_VERIFIERS.has(w));
}
function verifierNamesAnArtifact(v) {
  return /[/\\`]|\.\w{2,4}\b|\b(node|npm|git|curl|grep|rg|test|run|cat|jq|python|shasum|openssl|ssh|docker|vitest|eslint|tsc|exit)\b/.test(String(v).toLowerCase());
}

const weaselVerifier = claimObjects.filter((c) => typeof c.verified_by === "string" && verifierNamesNothing(c.verified_by));
check("claims-verified-by-names", weaselVerifier.length === 0, weaselVerifier.length === 0 ? "" : `${weaselVerifier.length} entr(ies) whose verified_by names no instrument (${weaselVerifier.map((c) => JSON.stringify(String(c.verified_by).slice(0, 40))).join(", ")})`);
const unsourcedVerifier = claimObjects.filter((c) => typeof c.verified_by === "string" && !verifierNamesNothing(c.verified_by) && !verifierNamesAnArtifact(c.verified_by));
// A blocked close names why it stopped. The contract's field is
// `blocked_reason`, and the refusal has to say so: the writer that hits this is
// at the end of its context, and a message naming no field sends it to the same
// guess again. A legacy `reason` is not read — the registry's own `reason`
// strings are a different surface, and accepting both would give one contract
// two names.
if (schema.status === "blocked") {
  const hasBlockedReason = typeof schema.blocked_reason === "string" && schema.blocked_reason.length > 0;
  const hasLegacyReason = typeof schema.reason === "string" && schema.reason.length > 0;
  check(
    "blocked-reason",
    hasBlockedReason,
    hasBlockedReason
      ? ""
      : hasLegacyReason
        ? "blocked requires blocked_reason; a reason field is not read"
        : "blocked requires blocked_reason",
  );
}

let outputOk = false, outputDetail;
if (typeof schema.output_file === "string" && schema.output_file.startsWith("/")) {
  try {
    const st = statSync(schema.output_file);
    outputOk = st.isFile();
    outputDetail = `${st.size} bytes`;
  } catch { outputDetail = "does not exist"; }
} else outputDetail = "not an absolute path";
check("output-file-exists", outputOk, outputDetail);
if (schema.status === "completed" && !outputOk) {
  check("completed-requires-output", false, "status=completed but output_file missing (false-done)");
}

// Placement section requirement (identity placement mechanism): impl/audit/verify
// outputs must carry a `## Placement` section — layer changed, domain literals
// added to generic layers, what remains unverified. Its absence is the same
// class as a false-done: the close did not state where its change lives.
if (["impl", "audit", "verify"].includes(schema.spec)) {
  let hasPlacement = false, placementDetail = "output file unreadable";
  if (outputOk) {
    try {
      const content = readFileSync(schema.output_file, "utf8");
      // A numbered heading (`## 7. Placement`) is the same declaration as a
      // bare one; requiring the word to open the heading failed a report that
      // had it, which is the dangerous direction for an enforcement check.
      hasPlacement = /^#{1,6}\s*(?:\d+(?:\.\d+)*[.)]?\s+)?placement\b/im.test(content);
      placementDetail = hasPlacement ? "present" : "missing ## Placement section";
    } catch (e) { placementDetail = `read error: ${e.message}`; }
  }
  check("placement-section", hasPlacement, placementDetail);
}

return { sampleableGate, claimEntries, unsourcedVerifier };
}
