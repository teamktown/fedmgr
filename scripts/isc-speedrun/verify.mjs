#!/usr/bin/env node
/**
 * Offline verifier for the ISC speed-run evidence.
 *
 *   node scripts/isc-speedrun/verify.mjs [evidence-dir]   (default docs/history/evidence/isc-speedrun)
 *
 * No lab, no Docker, no network: every federation document the run fetched is
 * in bundle/federation.json, and the shared verifier (@letsfederate/oidf-verify)
 * is pointed at that map instead of the network. Checks run "as of" the run
 * time recorded in bundle/run.json, because statements and marks are short-lived
 * (24 h – 7 d) and archived evidence must still verify after they expire.
 *
 * Trust comes from TWO pinned keys in bundle/trust-anchors.json. Compare their
 * thumbprints (printed first) with the ones published in isc-speedrun.md /
 * the submission before trusting anything else this prints.
 *
 * Exit 0 only if every check passes.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { calculateJwkThumbprint, decodeJwt } from "jose";
import { verifyTrustChain, verifyTrustMark } from "@letsfederate/oidf-verify";
import { evaluateDownstream } from "@letsfederate/waypoint";
import { sha256, verifyWith, verifyLedger, computeLevel } from "./lib.mjs";

// Offline means offline: any attempt to reach the network is an error.
globalThis.fetch = async (u) => {
  throw new Error(`network access attempted in offline verify: ${String(u)}`);
};

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DIR = path.resolve(process.argv[2] ?? path.join(HERE, "../../docs/history/evidence/isc-speedrun"));
const B = path.join(DIR, "bundle");
const read = (p) => fs.readFileSync(path.join(DIR, p), "utf8");
const json = (p) => JSON.parse(read(p));

const checks = [];
let group = "";
function check(label, ok, detail = "") {
  checks.push({ group, label, ok: !!ok, detail });
  process.stdout.write(`  ${ok ? "✓" : "✗"} ${label}${detail ? ` — ${detail}` : ""}\n`);
  return !!ok;
}
function section(name) {
  group = name;
  process.stdout.write(`\n${name}\n`);
}
async function guard(fn) {
  try {
    await fn();
  } catch (err) {
    check(`unexpected error in "${group}"`, false, err.message);
  }
}

// ── 0. Bundle integrity ─────────────────────────────────────────────────────
section("0. Bundle integrity (MANIFEST.sha256)");
const manifest = read("MANIFEST.sha256").trim().split("\n").map((l) => l.split(/ {2}/));
const bad = manifest.filter(([h, f]) => !fs.existsSync(path.join(DIR, f)) || sha256(fs.readFileSync(path.join(DIR, f))) !== h);
check(`all ${manifest.length} listed files present and unmodified`, bad.length === 0, bad.map(([, f]) => f).join(", "));

const run = json("bundle/run.json");
const anchors = json("bundle/trust-anchors.json");
const federation = json("bundle/federation.json");
const marks = json("bundle/marks.json");
const AS_OF = new Date(run.as_of);
const GC = run.gc_anchor.entity_id;
const TA = run.lab_ta.entity_id;
const pinGC = { entityId: GC, jwks: anchors[GC] };
const pinTA = { entityId: TA, jwks: anchors[TA] };

// Offline fetch: exact request URLs recorded during the run; anything else is a 404.
let offlineHits = 0;
const fetchFn = async (url) => {
  const u = String(url);
  if (Object.hasOwn(federation, u)) {
    offlineHits++;
    return new Response(federation[u], { status: 200 });
  }
  return new Response("not in bundle", { status: 404 });
};
const chainOpts = { trustAnchors: [pinGC], fetchFn, currentDate: AS_OF };

section("1. Pinned trust anchors — compare these with the published thumbprints");
await guard(async () => {
  const gcT = await calculateJwkThumbprint(anchors[GC].keys[0]);
  const taT = await calculateJwkThumbprint(anchors[TA].keys[0]);
  check(`GC anchor ${GC}`, gcT === run.gc_anchor.jwk_thumbprint, gcT);
  check(`lab TA ${TA}`, taT === run.lab_ta.jwk_thumbprint, taT);
  process.stdout.write(`  (verifying as of ${run.as_of}; run commit ${run.commit.slice(0, 12)})\n`);
});

// ── 2. Register federation ──────────────────────────────────────────────────
section("2. GC AI Register federation (step 1)");
const recordIds = [];
await guard(async () => {
  for (const url of Object.keys(federation)) {
    const m = /^(.*\/gc\/org\/[^/]+\/ai\/[^/]+)\/\.well-known\/openid-federation$/.exec(url);
    if (m) recordIds.push(m[1]);
  }
  const orgIds = new Set(recordIds.map((id) => id.replace(/\/ai\/[^/]+$/, "")));
  check(`${run.expect.records} record entities, ${run.expect.orgs} org intermediates`, recordIds.length === run.expect.records && orgIds.size === run.expect.orgs, `${recordIds.length} / ${orgIds.size}`);
  let valid = 0;
  let utd = 0;
  for (const id of recordIds) {
    const r = await verifyTrustChain(id, chainOpts);
    if (r.state === "VALID" && r.chainDepth === 2) valid++;
    const org = id.replace(/\/ai\/[^/]+$/, "");
    const stmt = federation[`${org}/federation_fetch?sub=${encodeURIComponent(id)}`];
    const p = await verifyWith(r.verifiedKeys?.[org] ?? { keys: [] }, stmt, "entity-statement+jwt").catch(() => null);
    const a = p?.metadata?.ai_system;
    if (a?.status === "unable_to_determine") utd++;
    if (a?.involves_personal_information === "unable_to_determine") utd++;
  }
  check("every record chain VALID (record → org intermediate → pinned GC anchor)", valid === recordIds.length, `${valid}/${recordIds.length}`);
  check("unable_to_determine count recomputed from the SIGNED subordinate records", utd === run.expect.unable_to_determine, `${utd}`);
  for (const [role, id] of Object.entries(run.roles)) {
    check(`${role} role entity chains to the GC anchor`, (await verifyTrustChain(id, chainOpts)).state === "VALID");
  }
});

// ── 3. Requirement sets ─────────────────────────────────────────────────────
section("3. Requirement sets dadm-req v1 / v2 (steps 2, 6)");
const rs = {};
await guard(async () => {
  for (const v of [1, 2]) {
    const jws = read(`dadm-req-v${v}.jwt`);
    rs[v] = { jws, digest: `sha256:${sha256(jws)}`, ...(await verifyWith(anchors[GC], jws, "requirement-set+jwt")).requirement_set };
    check(`v${v} signed by the pinned GC anchor`, rs[v].version === v);
  }
  for (const v of [1, 2]) {
    const { jws, digest, ...signed } = rs[v];
    check(`readable dadm-req-v${v}.json equals the signed payload`, JSON.stringify(json(`dadm-req-v${v}.json`)) === JSON.stringify(signed));
  }
  check("v2 supersedes exactly the published v1 (digest link)", rs[2].supersedes?.digest === rs[1].digest);
  check("v2 is labelled a simulated amendment", rs[2].simulated_amendment === true && /SIMULATED/.test(rs[2].label));
  const changed = rs[1].controls.filter((c, i) => c.requirement !== rs[2].controls[i].requirement).map((c) => c.id);
  check("exactly one control text changed in v2", changed.length === 1, changed.join(", "));
});

// ── 4. Ledger ───────────────────────────────────────────────────────────────
section("4. Signed hash-chained ledger (steps 2–6)");
const keyCache = new Map();
const keyFor = async (actor) => {
  if (actor === GC) return anchors[GC];
  if (!keyCache.has(actor)) {
    const r = await verifyTrustChain(actor, chainOpts);
    if (r.state !== "VALID") throw new Error(`actor ${actor} does not chain: ${r.message}`);
    keyCache.set(actor, r.verifiedKeys[actor]);
  }
  return keyCache.get(actor);
};
const lines = read("ledger.jsonl").trim().split("\n").map((l) => JSON.parse(l));
const entries = lines.map((l) => decodeJwt(l.jws));
await guard(async () => {
  const v = await verifyLedger(lines, keyFor);
  check("ledger verifies (hash links, ES512 signatures, actor keys resolved through the GC federation)", v.ok, v.ok ? `${v.verified} entries` : `seq ${v.failedAt}: ${v.reason}`);
  check("ledger head matches the head recorded at run time", v.head === run.ledger_head, v.head);
  const t = await verifyLedger(read("ledger-tampered.jsonl").trim().split("\n").map((l) => JSON.parse(l)), keyFor);
  check("tampered copy is rejected at the tampered entry", !t.ok && t.failedAt === run.expect.tamper_detected_at, `seq ${t.failedAt}: ${t.reason}`);
});

// ── 5. Assessments ──────────────────────────────────────────────────────────
section("5. Assessment, reviewer override, reassessment (steps 3, 4, 6)");
await guard(async () => {
  const assessorKeys = await keyFor(run.roles.assessor);
  const a1jws = read("assessment-v1.jwt");
  const a2jws = read("reassessment-v2.jwt");
  const a1 = (await verifyWith(assessorKeys, a1jws, "assessment+jwt")).assessment;
  const a2 = (await verifyWith(assessorKeys, a2jws, "assessment+jwt")).assessment;
  check("assessment and reassessment signed by the assessor role", !!a1 && !!a2);
  check("readable assessment-v1.json / reassessment-v2.json equal the signed payloads", JSON.stringify(json("assessment-v1.json")) === JSON.stringify(a1) && JSON.stringify(json("reassessment-v2.json")) === JSON.stringify(a2));
  const created = entries.find((e) => e.type === "assessment.created");
  const reCreated = entries.find((e) => e.type === "reassessment.created");
  check("assessment digest equals the ledger record", created?.body.digest === `sha256:${sha256(a1jws)}`);
  check("reassessment digest equals the ledger record", reCreated?.body.digest === `sha256:${sha256(a2jws)}`);
  check("reassessment links to the original (id + digest); original kept", a2.reassessment_of.id === a1.id && a2.reassessment_of.digest === created.body.digest);
  check("assessment is bound to the AIVA register entity", a1.subject.entity_id === run.aiva.entity_id && a1.subject.ai_register_id === run.aiva.ai_register_id);
  const lvl = computeLevel(rs[1], a1.aia.scores);
  check("impact level recomputed from the signed scores + v1 bands equals the published level", lvl.band.n === a1.aia.scores.published_level, `${a1.aia.scores.raw}/${a1.aia.scores.max}, mitigation ${a1.aia.scores.mitigation}/${a1.aia.scores.mitigation_max} → ${lvl.band.level}`);
  const recorded = entries.filter((e) => e.type === "finding.recorded");
  check("every v1 finding is in the ledger with the same outcome", a1.findings.every((f) => recorded.some((e) => e.body.control === f.control && e.body.outcome === f.outcome)) && recorded.length === a1.findings.length, `${recorded.length} findings`);
  const ov = entries.filter((e) => e.type === "finding.overridden");
  check("reviewer override signed by the reviewer role, with annotation", ov.length === 1 && ov[0].actor === run.roles.reviewer && ov[0].body.annotation?.simulated === true, ov.map((o) => `${o.body.control}: ${o.body.from} → ${o.body.to}`).join(", "));
  const effective = Object.fromEntries(a1.findings.map((f) => [f.control, f.outcome]));
  for (const o of ov) effective[o.body.control] = o.body.to;
  const diff = a2.findings.filter((f) => f.outcome !== effective[f.control]).map((f) => `${f.control}: ${effective[f.control]} → ${f.outcome}`);
  check("recomputed v1→v2 diff equals the diff recorded in the ledger", JSON.stringify(diff) === JSON.stringify(reCreated.body.diff.filter((d) => d.changed).map((d) => `${d.control}: ${d.v1_effective} → ${d.v2}`)), diff.join("; "));
  check("mismatches carried: register status vs AIA phase", a1.mismatches.some((m) => m.kind === "register_status_vs_aia_phase"));
});

// ── 6. Trust marks ──────────────────────────────────────────────────────────
section("6. Trust marks (steps 5, 6)");
const verifiedMarks = [];
await guard(async () => {
  const issued = entries.map((e, seq) => ({ ...e, seq })).filter((e) => e.type === "mark.issued");
  for (const m of marks) {
    const v = await verifyTrustMark(m.jws, { trustAnchors: [pinTA, pinGC], fetchFn, currentDate: AS_OF });
    const led = issued.find((e) => e.body.mark_digest === `sha256:${sha256(m.jws)}`);
    const ok = v.state === "VALID" && v.subject === run.aiva.entity_id && v.trustMarkType === m.type && m.type.includes(`/dadm-req/v${m.version}/`) && !!led;
    if (ok) verifiedMarks.push({ ...m, seq: led.seq });
    check(`v${m.version} ${m.control}`, ok, ok ? `issuer ${v.issuer} → ${v.trustAnchor}, ledger seq ${led.seq}` : v.message);
  }
  const v1 = verifiedMarks.filter((m) => m.version === 1);
  const v2 = verifiedMarks.filter((m) => m.version === 2);
  check("mark counts match the run", v1.length === run.expect.v1_marks && v2.length === run.expect.v2_marks, `v1 ${v1.length}, v2 ${v2.length}`);
  const approval = entries.findIndex((e) => e.type === "reassessment.approved" && e.actor === run.roles.reviewer);
  check("reviewer approval precedes every v2 mark in the ledger", approval >= 0 && v2.every((m) => m.seq > approval), `approval at seq ${approval}`);
  check("no v2 mark for the amended control (training)", !v2.some((m) => m.control === "training"));
});

// ── 7. Admission replay (waypoint policy) ───────────────────────────────────
section("7. Waypoint admission replay (policy layer; chain validity from section 2)");
await guard(async () => {
  const admitFor = (version, held) => {
    const prefix = `${GC}/dadm-req/v${version}/`;
    const d = { name: "aiva", command: "-", entityId: run.aiva.entity_id, trustAnchor: GC, trustMarks: held.filter((m) => m.type.startsWith(prefix)).map((m) => m.type) };
    return evaluateDownstream(d, { acceptedAnchors: [GC], requiredTrustMark: `${prefix}controls/human_involvement` });
  };
  const v1 = verifiedMarks.filter((m) => m.version === 1);
  check("v1 published, v1 marks held → ADMIT", admitFor(1, v1).admit);
  check("v2 published, only v1 marks held → REFUSE", !admitFor(2, v1).admit, admitFor(2, v1).reasons.join("; "));
  check("v2 published, v2 marks issued after approval → ADMIT", admitFor(2, verifiedMarks).admit);
});

// ── Summary ─────────────────────────────────────────────────────────────────
const groups = [...new Set(checks.map((c) => c.group))];
const rows = groups.map((g) => {
  const cs = checks.filter((c) => c.group === g);
  return `| ${g} | ${cs.every((c) => c.ok) ? "PASS" : "**FAIL**"} | ${cs.filter((c) => c.ok).length}/${cs.length} |`;
});
const allOk = checks.every((c) => c.ok);
process.stdout.write(
  `\n| Check | Result | Passed |\n|---|---|---|\n${rows.join("\n")}\n| **Total** | **${allOk ? "PASS" : "FAIL"}** | ${checks.filter((c) => c.ok).length}/${checks.length} |\n` +
    `\nOffline: ${offlineHits} federation documents served from the bundle, 0 network requests.\n`,
);
process.exit(allOk ? 0 : 1);
