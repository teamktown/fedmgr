#!/usr/bin/env node
/**
 * ISC speed run: GC AI Register + DADM requirement set + AIA assessment,
 * end to end in the trust lab (deploy/lab).
 *
 *   node scripts/isc-speedrun/run.mjs [--csv <register.csv>] [--aia <aia.docx>] [--out <dir>]
 *
 * Needs the lab up (deploy/lab/up.sh) and Node >= 24. The script re-executes
 * itself with NODE_EXTRA_CA_CERTS=deploy/lab/ca/root.crt so every HTTPS call
 * trusts the lab's Caddy CA. If the TA does not yet authorize the TMI for the
 * dadm-req mark types it applies deploy/lab/docker-compose.isc-speedrun.yml.
 *
 * What is real and what is simulated is stated in the evidence file this
 * writes (docs/history/evidence/isc-speedrun.md, "Honesty notes").
 */
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "../..");
const LAB_CA = path.join(REPO, "deploy/lab/ca/root.crt");

// ── Re-exec with the lab CA trusted (Node reads it only at startup) ─────────
if (!process.env.NODE_EXTRA_CA_CERTS) {
  const r = spawnSync(process.execPath, [fileURLToPath(import.meta.url), ...process.argv.slice(2)], {
    stdio: "inherit",
    env: { ...process.env, NODE_EXTRA_CA_CERTS: LAB_CA },
  });
  process.exit(r.status ?? 1);
}

const { SignJWT, decodeJwt, exportJWK, generateKeyPair, calculateJwkThumbprint } = await import("jose");
const { verifyTrustChain, verifyTrustMark } = await import("@letsfederate/oidf-verify");
const { Waypoint, sdkConnector, makeKmsTrustValidator } = await import("@letsfederate/waypoint");
const { ALG, sha256, verifyWith, verifyLedger, computeLevel } = await import("./lib.mjs");

// ── Evidence capture: every federation document fetched during the run is
// recorded under its exact request URL, so verify.mjs can replay the same
// checks offline (bundle/federation.json) with no lab and no network.
const RECORDED = new Map();
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const res = await realFetch(input, init);
  const url = typeof input === "string" ? input : input.url;
  const method = (init?.method ?? "GET").toUpperCase();
  if (method === "GET" && res.ok && /\/\.well-known\/openid-federation$|\/federation_fetch\?sub=|\.jwt$/.test(url)) {
    RECORDED.set(url, await res.clone().text());
  }
  return res;
};

// ── Arguments ───────────────────────────────────────────────────────────────
const arg = (name, dflt) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : dflt;
};
const CSV_PATH = arg("csv", path.join(os.homedir(), "gc-ai-register-mvp-registre-de-lia-du-gc-pmv-04-26.csv"));
const AIA_PATH = arg(
  "aia",
  path.join(os.homedir(), "2026-02-11-assessment-algorithmic-impact-assessment-aia-production-phase-cva-chatbot-only.docx"),
);
const OUT = path.resolve(arg("out", path.join(REPO, "docs/history/evidence/isc-speedrun")));
const EVIDENCE_MD = path.join(path.dirname(OUT), "isc-speedrun.md");

// ── Lab topology ────────────────────────────────────────────────────────────
const SITE = path.join(REPO, "deploy/lab/entity-host/site");
const HOST = "https://localhost:9445"; // entity-host via Caddy (TLS)
const GC = `${HOST}/gc`; // GC anchor entity id
const LAB_TA = "https://localhost:9443";
const LAB_TMI = "https://localhost:9444";
const LAB_TA_PUB = JSON.parse(fs.readFileSync(path.join(REPO, "services/ta-server/keys/ta.pub.jwk"), "utf8"));
const COMPOSE = ["-f", "deploy/lab/docker-compose.yml"];
const OVERLAY = ["-f", "deploy/lab/docker-compose.isc-speedrun.yml"];
const EXPECT = { rows: 412, orgs: 43, linkedId: "2526-PSPC-SPAC-007", projectId: "AIVA" };
const CONTROLS = [
  "notice",
  "explanation.published",
  "explanation.decision_specific",
  "peer_review",
  "gba_plus",
  "training",
  "human_involvement",
  "approval",
];
const OUTCOMES = ["met", "partially_met", "not_met", "not_applicable", "unable_to_determine"];
const markType = (v, control) => `${GC}/dadm-req/v${v}/controls/${control}`;
const TTL = 7 * 86400;

// ── Small helpers ───────────────────────────────────────────────────────────
const nowS = () => Math.floor(Date.now() / 1000);
const fileSha = (p) => createHash("sha256").update(fs.readFileSync(p)).digest("hex");
const clip = (s, n = 180) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const ms = (t0) => performance.now() - t0;

async function pool(items, n, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(
    Array.from({ length: n }, async () => {
      while (i < items.length) {
        const k = i++;
        out[k] = await fn(items[k], k);
      }
    }),
  );
  return out;
}

async function newKey() {
  const { publicKey, privateKey } = await generateKeyPair(ALG, { extractable: true });
  const pub = await exportJWK(publicKey);
  pub.alg = ALG;
  pub.use = "sig";
  pub.kid = await calculateJwkThumbprint(pub);
  return { priv: privateKey, pub };
}

const sign = (key, payload, typ) =>
  new SignJWT(payload).setProtectedHeader({ alg: ALG, kid: key.pub.kid, typ }).sign(key.priv);

const sitePath = (url) => path.join(SITE, new URL(url).pathname);
function publish(url, body) {
  const p = sitePath(url);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, body);
}
const publishEC = (entityId, jws) => publish(`${entityId}/.well-known/openid-federation`, jws);
const publishSub = (authority, sub, jws) => publish(`${authority}/fetch/${encodeURIComponent(sub)}.jwt`, jws);

async function getText(url, init) {
  const r = await fetch(url, init);
  const t = await r.text();
  if (!r.ok) throw new Error(`${init?.method ?? "GET"} ${url} → HTTP ${r.status}: ${clip(t)}`);
  return t;
}

function docker(args) {
  return execFileSync("docker", ["compose", ...args], { cwd: REPO, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

// ── Run log ─────────────────────────────────────────────────────────────────
fs.mkdirSync(OUT, { recursive: true });
const RUN_T0 = performance.now();
const results = [];
const logLines = [];
let current = null;
function note(msg) {
  const line = `[+${(ms(RUN_T0) / 1000).toFixed(2)}s] ${msg}`;
  (current?.lines ?? logLines).push(line);
  process.stdout.write(`    ${line}\n`);
}
async function step(id, title, fn) {
  if (results.some((r) => !r.pass)) {
    results.push({ step: id, title, pass: false, skipped: true, counts: {}, ms: 0, lines: ["not run: an earlier step failed"], checks: [] });
    process.stdout.write(`\n== Step ${id}: ${title}\n   → SKIPPED (earlier step failed)\n`);
    return {};
  }
  current = { id, title, lines: [] };
  process.stdout.write(`\n== Step ${id}: ${title}\n`);
  const t0 = performance.now();
  let r;
  try {
    r = await fn();
  } catch (err) {
    note(`ERROR ${err?.stack ?? err}`);
    r = { pass: false, counts: {} };
  }
  const elapsed = ms(t0);
  const row = { step: id, title, pass: !!r.pass, counts: r.counts ?? {}, ms: elapsed, lines: current.lines, checks: r.checks ?? [] };
  results.push(row);
  process.stdout.write(`   → ${row.pass ? "PASS" : "FAIL"} in ${(elapsed / 1000).toFixed(2)}s  ${JSON.stringify(row.counts)}\n`);
  current = null;
  return r;
}
function check(checks, label, ok, detail = "") {
  checks.push({ label, ok: !!ok, detail });
  note(`${ok ? "✓" : "✗"} ${label}${detail ? ` — ${detail}` : ""}`);
  return !!ok;
}

// ── Signed, hash-chained JSONL ledger (format + verifier in lib.mjs) ────────
const ledger = [];
async function append(actorKey, actor, type, body) {
  const seq = ledger.length;
  const prev = seq === 0 ? "0".repeat(64) : ledger[seq - 1].hash;
  const jws = await sign(actorKey, { seq, prev, ts: new Date().toISOString(), actor, type, body }, "ledger-entry+jwt");
  const line = { seq, prev, hash: sha256(jws), jws };
  ledger.push(line);
  return line;
}

// ── CSV (RFC 4180, multi-line quoted fields) ────────────────────────────────
function parseCsv(text) {
  const rows = [];
  let row = [];
  let f = "";
  let q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          f += '"';
          i++;
        } else q = false;
      } else f += c;
    } else if (c === '"') q = true;
    else if (c === ",") {
      row.push(f);
      f = "";
    } else if (c === "\n") {
      row.push(f);
      rows.push(row);
      row = [];
      f = "";
    } else if (c !== "\r") f += c;
  }
  if (f !== "" || row.length) {
    row.push(f);
    rows.push(row);
  }
  return rows;
}

// ── DOCX → paragraphs (no dependency: unzip + strip WordprocessingML) ───────
function docxLines(p) {
  const xml = execFileSync("unzip", ["-p", p, "word/document.xml"], { maxBuffer: 64 << 20 }).toString("utf8");
  const ent = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
  return xml
    .split(/<\/w:p>/)
    .map((s) =>
      s
        .replace(/<w:tab\/>/g, " ")
        .replace(/<[^>]+>/g, "")
        .replace(/&(#x?[0-9a-f]+|\w+);/gi, (m, e) =>
          e[0] === "#" ? String.fromCodePoint(e[1] === "x" ? parseInt(e.slice(2), 16) : +e.slice(1)) : (ent[e] ?? m),
        )
        .trim(),
    )
    .filter(Boolean);
}
function parseSection(lines, startRe, endRe, name) {
  const s = lines.findIndex((l) => startRe.test(l));
  let e = endRe ? lines.findIndex((l, i) => i > s && endRe.test(l)) : -1;
  if (e < 0) e = lines.length;
  const qs = new Map();
  let cur = null;
  for (let i = s + 1; i < e; i++) {
    const m = /^(\d+)\.\s*(.+)$/.exec(lines[i]);
    if (m && (!cur || +m[1] > cur.n)) {
      cur = { n: +m[1], q: m[2], answer: [], line: i + 1, pointer: `aia.docx#${name}.Q${m[1]}` };
      qs.set(cur.n, cur);
    } else if (cur) cur.answer.push(lines[i]);
  }
  return qs;
}
const answer = (q) => (q?.answer[0] ?? "").replace(/\s*\[\s*Points:[^\]]*\]/i, "").trim();
const answerText = (q) => (q?.answer ?? []).join(" ").replace(/\s*\[\s*Points:[^\]]*\]/gi, "");

// ═════════════════════════════════════════════════════════════════════════════
const S = {}; // shared scenario state
const pinnedGC = () => ({ entityId: GC, jwks: { keys: [S.gc.pub] } });
const pinnedLabTA = { entityId: LAB_TA, jwks: { keys: [LAB_TA_PUB] } };

// Step 0 — lab preflight + overlay
await step(0, "Lab preflight: services healthy, TA authorizes TMI for dadm-req marks", async () => {
  const checks = [];
  for (const u of [`${LAB_TA}/health`, `${LAB_TMI}/health`]) {
    const t = await getText(u);
    check(checks, `healthy ${u}`, JSON.parse(t).status === "ok");
  }
  const want = CONTROLS.flatMap((c) => [markType(1, c), markType(2, c)]);
  const taIssuers = async () => {
    const p = await verifyWith({ keys: [LAB_TA_PUB] }, await getText(`${LAB_TA}/.well-known/openid-federation`), "entity-statement+jwt");
    return p.trust_mark_issuers ?? {};
  };
  let tmi = await taIssuers();
  let applied = false;
  if (!want.every((t) => tmi[t]?.includes(LAB_TMI))) {
    note("TA does not yet authorize the dadm-req types — applying docker-compose.isc-speedrun.yml");
    docker([...COMPOSE, ...OVERLAY, "up", "-d", "ta-server"]);
    applied = true;
  }
  // entity-host/caddy share ta-server's netns: after ta-server is recreated they
  // must be recreated too (a restart would try to join the old, gone netns).
  // Either way this (re)loads entity-host/nginx.conf.
  docker([...COMPOSE, ...OVERLAY, "up", "-d", "--no-deps", "--force-recreate", "entity-host", "caddy"]);
  for (let i = 0; i < 60; i++) {
    try {
      tmi = await taIssuers();
      await getText(`${HOST}/mcp/fedmgr-mcp/jwks.json`);
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
  check(checks, "lab TA EC (verified with pinned TA key) lists TMI for all 16 dadm-req types", want.every((t) => tmi[t]?.includes(LAB_TMI)), applied ? "overlay applied this run" : "already applied");
  // probe the static federation_fetch route
  const probeAuth = `${HOST}/gc-probe`;
  const probeSub = `${HOST}/gc-probe/leaf`;
  publishSub(probeAuth, probeSub, "probe");
  const got = await getText(`${probeAuth}/federation_fetch?sub=${encodeURIComponent(probeSub)}`);
  fs.rmSync(sitePath(probeAuth), { recursive: true, force: true });
  check(checks, "entity-host serves static federation_fetch?sub=", got === "probe");
  const bad = await fetch(`${probeAuth}/federation_fetch?sub=..%2F..%2Fx`);
  check(checks, "federation_fetch refuses path traversal", bad.status === 400 || bad.status === 404, `HTTP ${bad.status}`);
  return { pass: checks.every((c) => c.ok), counts: { services: 3, authorized_types: want.length }, checks };
});

// Step 1 — register import + federation
await step(1, "Import GC AI Register: anchor, per-org intermediates, signed subordinate records", async () => {
  const checks = [];
  const text = fs.readFileSync(CSV_PATH, "utf8").replace(/^﻿/, "");
  const rows = parseCsv(text);
  const header = rows[0];
  const recs = rows.slice(1).filter((r) => r.length > 1);
  const malformed = recs.filter((r) => r.length !== header.length).length;
  const records = recs.map((r, i) => ({ ...Object.fromEntries(header.map((h, k) => [h, r[k] ?? ""])), _row: i + 2 }));
  note(`parsed ${CSV_PATH}: ${text.split("\n").length - 1} physical lines → ${records.length} records, ${header.length} columns, ${malformed} malformed`);
  check(checks, `${EXPECT.rows} rows`, records.length === EXPECT.rows, `${records.length}`);
  check(checks, "no malformed rows", malformed === 0);
  const ids = new Set(records.map((r) => r.ai_register_id));
  check(checks, "ai_register_id unique", ids.size === records.length, `${ids.size}`);

  // normalisation + unable_to_determine findings for blank fields
  let caseFixed = 0;
  const findings = [];
  for (const r of records) {
    const raw = r.ai_system_status_en.trim();
    const norm = raw ? raw[0].toUpperCase() + raw.slice(1).toLowerCase() : "";
    if (raw && norm !== raw) caseFixed++;
    r.status = norm || null;
    const pi = r.involves_personal_information.trim().toUpperCase();
    r.pi = pi === "Y" || pi === "N" ? pi : null;
    for (const [field, v] of [["ai_system_status_en", r.status], ["involves_personal_information", r.pi]]) {
      if (v === null)
        findings.push({
          ai_register_id: r.ai_register_id,
          field,
          outcome: "unable_to_determine",
          evidence: `csv:row ${r._row}, column ${field}`,
          explanation: `${field} is blank in the register extract; status cannot be determined from the published record.`,
          confidence: 1.0,
        });
  }
  }
  const statusCounts = {};
  for (const r of records) statusCounts[r.status ?? "(blank)"] = (statusCounts[r.status ?? "(blank)"] ?? 0) + 1;
  const piCounts = {};
  for (const r of records) piCounts[r.pi ?? "(blank)"] = (piCounts[r.pi ?? "(blank)"] ?? 0) + 1;
  note(`status: ${JSON.stringify(statusCounts)} (case-normalised ${caseFixed}); PI flag: ${JSON.stringify(piCounts)}`);
  const blankStatus = findings.filter((f) => f.field === "ai_system_status_en").length;
  const blankPi = findings.length - blankStatus;
  note(`unable_to_determine findings: ${blankStatus} blank status + ${blankPi} blank PI = ${findings.length}`);

  // orgs keyed by the id's organisation code (1:1 with government_organization — checked)
  const orgs = new Map();
  for (const r of records) {
    const code = r.ai_register_id.split("-").slice(1, -1).join("-");
    const o = orgs.get(code) ?? { code, slug: code.toLowerCase(), names: new Set(), records: [] };
    o.names.add(r.government_organization);
    o.records.push(r);
    orgs.set(code, o);
  }
  const orgNames = new Set(records.map((r) => r.government_organization));
  check(checks, `${EXPECT.orgs} organisations`, orgs.size === EXPECT.orgs && orgNames.size === EXPECT.orgs, `${orgs.size} codes / ${orgNames.size} names`);
  check(checks, "org code ↔ org name is 1:1", [...orgs.values()].every((o) => o.names.size === 1));

  // keys
  let t0 = performance.now();
  S.gc = await newKey();
  for (const o of orgs.values()) o.key = await newKey();
  await pool(records, 16, async (r) => {
    r.key = await newKey();
  });
  S.assessor = await newKey();
  S.reviewer = await newKey();
  note(`generated ${1 + orgs.size + records.length + 2} ES512 (P-521) keys in ${(ms(t0) / 1000).toFixed(2)}s (1 anchor, ${orgs.size} intermediates, ${records.length} leaves, 2 roles)`);

  // sign + publish
  t0 = performance.now();
  fs.rmSync(sitePath(GC), { recursive: true, force: true });
  const iat = nowS();
  const exp = iat + TTL;
  const ec = (id, key, extra) => sign(key, { iss: id, sub: id, iat, exp, jwks: { keys: [key.pub] }, ...extra }, "entity-statement+jwt");
  const sub = (authority, akey, id, key, extra) =>
    sign(akey, { iss: authority, sub: id, iat, exp, jwks: { keys: [key.pub] }, ...extra }, "entity-statement+jwt");
  let statements = 0;
  let configs = 0;
  publishEC(
    GC,
    await ec(GC, S.gc, {
      metadata: {
        federation_entity: {
          organization_name: "GC AI Register — lab simulation anchor (not operated by the Government of Canada)",
          federation_fetch_endpoint: `${GC}/federation_fetch`,
        },
      },
    }),
  );
  configs++;
  for (const [role, key] of [["assessor", S.assessor], ["reviewer", S.reviewer]]) {
    const id = `${GC}/roles/${role}`;
    publishEC(id, await ec(id, key, { authority_hints: [GC], metadata: { federation_entity: { organization_name: `speed-run ${role} (simulated role)` } } }));
    publishSub(GC, id, await sub(GC, S.gc, id, key, {}));
    configs++;
    statements++;
  }
  for (const o of orgs.values()) {
    o.id = `${GC}/org/${o.slug}`;
    const name = [...o.names][0];
    publishEC(o.id, await ec(o.id, o.key, { authority_hints: [GC], metadata: { federation_entity: { organization_name: name, federation_fetch_endpoint: `${o.id}/federation_fetch` } } }));
    publishSub(GC, o.id, await sub(GC, S.gc, o.id, o.key, {}));
    configs++;
    statements++;
  }
  await pool(records, 16, async (r) => {
    const o = orgs.get(r.ai_register_id.split("-").slice(1, -1).join("-"));
    r.id = `${o.id}/ai/${r.ai_register_id}`;
    r.orgId = o.id;
    publishEC(r.id, await ec(r.id, r.key, { authority_hints: [o.id], metadata: { ai_system: { ai_register_id: r.ai_register_id } } }));
    publishSub(
      o.id,
      r.id,
      await sub(o.id, o.key, r.id, r.key, {
        metadata: {
          ai_system: {
            ai_register_id: r.ai_register_id,
            name_en: r.name_ai_system_en.trim(),
            name_fr: r.name_ai_system_fr.trim(),
            government_organization: r.government_organization,
            status: r.status ?? "unable_to_determine",
            capabilities_en: r.ai_system_capabilities_en.trim() || null,
            capabilities_fr: r.ai_system_capabilities_fr.trim() || null,
            involves_personal_information: r.pi ?? "unable_to_determine",
          },
        },
      }),
    );
  });
  configs += records.length;
  statements += records.length;
  note(`signed + published ${configs} entity configurations and ${statements} subordinate statements in ${(ms(t0) / 1000).toFixed(2)}s under ${GC}`);

  // verify every record's chain over TLS with the shared verifier, anchor pinned
  t0 = performance.now();
  const verdicts = await pool(records, 24, (r) => verifyTrustChain(r.id, { trustAnchors: [pinnedGC()] }));
  const valid = verdicts.filter((v) => v.state === "VALID" && v.chainDepth === 2).length;
  note(`verifyTrustChain over https for ${records.length} records: ${valid} VALID (depth 2) in ${(ms(t0) / 1000).toFixed(2)}s`);
  const bad = verdicts.find((v) => v.state !== "VALID");
  if (bad) note(`first failure: ${bad.subject}: ${bad.message}`);
  check(checks, "all record chains VALID to the pinned GC anchor", valid === records.length, `${valid}/${records.length}`);

  // spot check: the subordinate record is the signed carrier of the register fields
  const aiva = records.find((r) => r.ai_register_id === EXPECT.linkedId);
  const stmt = await getText(`${aiva.orgId}/federation_fetch?sub=${encodeURIComponent(aiva.id)}`);
  const sp = await verifyWith({ keys: [orgs.get("PSPC-SPAC").key.pub] }, stmt, "entity-statement+jwt");
  check(checks, `${EXPECT.linkedId} record fetched + verified via federation_fetch`, sp.metadata.ai_system.ai_register_id === EXPECT.linkedId, `status=${sp.metadata.ai_system.status}, PI=${sp.metadata.ai_system.involves_personal_information}`);

  S.records = records;
  S.orgs = orgs;
  S.aiva = aiva;
  S.registerFindings = findings;
  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(path.join(OUT, "register-findings.json"), JSON.stringify(findings, null, 2));
  return {
    pass: checks.every((c) => c.ok),
    counts: {
      rows: records.length,
      orgs: orgs.size,
      intermediates: orgs.size,
      subordinate_records: records.length,
      chains_valid: valid,
      unable_to_determine: findings.length,
    },
    checks,
  };
});

// key resolver for ledger actors: resolve through the GC federation, cache
const actorKeys = new Map();
async function keyFor(actor) {
  if (!actorKeys.has(actor)) {
    actorKeys.set(
      actor,
      (async () => {
        if (actor === GC) return { keys: [S.gc.pub] };
        const v = await verifyTrustChain(actor, { trustAnchors: [pinnedGC()] });
        if (v.state !== "VALID") throw new Error(`actor ${actor} does not chain to GC: ${v.message}`);
        return v.verifiedKeys[actor];
      })(),
    );
  }
  return actorKeys.get(actor);
}
const ASSESSOR = `${GC}/roles/assessor`;
const REVIEWER = `${GC}/roles/reviewer`;

// Requirement sets ------------------------------------------------------------
const IMPACT_BANDS = [
  { level: "I", n: 1, min_pct: 0, max_pct: 25 },
  { level: "II", n: 2, min_pct: 26, max_pct: 50 },
  { level: "III", n: 3, min_pct: 51, max_pct: 75 },
  { level: "IV", n: 4, min_pct: 76, max_pct: 100 },
];
const MITIGATION_RULE = { threshold_pct: 80, deduction_pct: 15, applies_to: "raw impact score" };
const SECTION2 = "AIA results, Section 2 'Requirements Specific to Impact Level 1' (derived from DADM Appendix C)";
const CONTROL_TEXT_V1 = {
  notice: "Plain language notice posted through all service delivery channels in use (Internet, in person, mail or telephone).",
  "explanation.published": "The level I explanation is published.",
  "explanation.decision_specific":
    "A more detailed, meaningful, plain-language explanation is provided to the client with any decision that results in the denial of a benefit or service or involves a regulatory action, with a link to the published level I explanation.",
  peer_review:
    "Consult at least one qualified expert (government institution, post-secondary faculty, relevant NGO researchers, specialised contracted vendor, or a TBS-specified advisory board) and publish the complete review or a plain-language summary on a GC website.",
  gba_plus:
    "GBA Plus consulted with the department's diversity and inclusion experts, assessing impacts on different population groups and detailing planned or existing measures to address identified risks.",
  training: "Role-based training on how to appropriately use and explain the functionalities of the automated decision system, at a high level.",
  human_involvement:
    "The system may make decisions and assessments without direct human involvement; humans are involved in system quality assurance and can intervene in decisions where appropriate.",
  approval: "Approval for the system to operate: assistant deputy minister responsible for the program.",
};
function requirementSet(version, controlText, extra = {}) {
  return {
    id: "dadm-req",
    version,
    applies_to_impact_level: "I",
    impact_bands: IMPACT_BANDS,
    mitigation_rule: MITIGATION_RULE,
    controls: CONTROLS.map((c) => ({ id: c, mark_type: markType(version, c), requirement: controlText[c], source: SECTION2 })),
    ...extra,
  };
}
async function publishRequirementSet(rs) {
  const iat = nowS();
  const jws = await sign(S.gc, { iss: GC, sub: `${GC}/dadm-req`, iat, requirement_set: rs }, "requirement-set+jwt");
  const url = `${GC}/dadm-req/v${rs.version}.jwt`;
  publish(url, jws);
  publish(`${GC}/dadm-req/current.jwt`, jws);
  fs.writeFileSync(path.join(OUT, `dadm-req-v${rs.version}.jwt`), jws);
  fs.writeFileSync(path.join(OUT, `dadm-req-v${rs.version}.json`), JSON.stringify(rs, null, 2));
  // read it back over TLS and verify with the pinned anchor key
  const back = await getText(url);
  const p = await verifyWith({ keys: [S.gc.pub] }, back, "requirement-set+jwt");
  const digest = `sha256:${sha256(back)}`;
  await append(S.gc, GC, "requirement_set.published", { id: rs.id, version: rs.version, url, digest, simulated_amendment: !!rs.simulated_amendment });
  return { url, digest, verified: p.requirement_set.version === rs.version };
}
async function currentRequirementSet() {
  const p = await verifyWith({ keys: [S.gc.pub] }, await getText(`${GC}/dadm-req/current.jwt`), "requirement-set+jwt");
  return p.requirement_set;
}

// Step 2
await step(2, "Publish signed requirement set dadm-req v1 (Level I controls + impact bands)", async () => {
  const checks = [];
  const rs = requirementSet(1, CONTROL_TEXT_V1);
  const r = await publishRequirementSet(rs);
  S.req = { 1: { ...r, rs } };
  note(`dadm-req v1: ${rs.controls.length} controls (${CONTROLS.join(", ")}), ${IMPACT_BANDS.length} impact bands, mitigation rule ≥${MITIGATION_RULE.threshold_pct}% → −${MITIGATION_RULE.deduction_pct}%`);
  note(`published ${r.url} (${r.digest.slice(0, 23)}…), signed by GC anchor, ledger seq ${ledger.length - 1}`);
  check(checks, "requirement set fetched over TLS and verified with pinned GC key", r.verified);
  check(checks, "current pointer → v1", (await currentRequirementSet()).version === 1);
  return { pass: checks.every((c) => c.ok), counts: { controls: rs.controls.length, impact_bands: IMPACT_BANDS.length }, checks };
});

// Step 3 — AIA
await step(3, "Parse CVA AIA, compute impact level, link to register, emit per-control findings", async () => {
  const checks = [];
  const lines = docxLines(AIA_PATH);
  note(`extracted ${lines.length} paragraphs from ${path.basename(AIA_PATH)}`);
  const L = (re) => {
    const i = lines.findIndex((l) => re.test(l));
    return i < 0 ? null : { m: re.exec(lines[i]), line: i + 1 };
  };
  const raw = L(/^Raw Impact Score:\s*(\d+)/i);
  const mit = L(/^Mitigation Score:\s*(\d+)\s+out of\s+(\d+)/i);
  const cur = L(/^Current Score:\s*(\d+)\s+out of\s+(\d+).*level\s+([IV]+)/i);
  const lvl = L(/Impact Level:\s*(\d)/i);
  const sc = {
    raw: +raw.m[1],
    mitigation: +mit.m[1],
    mitigation_max: +mit.m[2],
    reported_current: +cur.m[1],
    max: +cur.m[2],
    reported_level_roman: cur.m[3],
    published_level: +lvl.m[1],
  };
  note(`extracted: raw=${sc.raw} (L${raw.line}), mitigation=${sc.mitigation}/${sc.mitigation_max} (L${mit.line}), max impact=${sc.max} (L${cur.line}), published level=${sc.published_level} (L${lvl.line})`);
  // native computation from the published requirement set's bands + rule
  const rs = S.req[1].rs;
  const { mitPct, current, pct, band } = computeLevel(rs, sc);
  note(`computed: mitigation ${mitPct.toFixed(1)}% ${mitPct >= 80 ? "≥" : "<"} 80% → current = ${current}; ${current}/${sc.max} = ${pct.toFixed(1)}% → band ${band.level}`);
  check(checks, "computed current score equals AIA-reported current score", current === sc.reported_current, `${current} vs ${sc.reported_current}`);
  check(checks, "computed impact level equals published level", band.n === sc.published_level && band.level === sc.reported_level_roman, `${band.level} vs Impact Level ${sc.published_level} / (level ${sc.reported_level_roman})`);

  const P = parseSection(lines, /^SECTION 3\.1/i, /^SECTION 3\.2/i, "project");
  const I = parseSection(lines, /^SECTION 3\.2/i, /^SECTION 3\.3/i, "impact");
  const M = parseSection(lines, /^SECTION 3\.3/i, null, "mitigation");
  note(`parsed questions: project ${P.size}, impact ${I.size}, mitigation ${M.size}`);

  // link to the register via project ID
  const projId = /\(([A-Z]{2,})\)/.exec(answer(P.get(9)))?.[1];
  const hits = S.records.filter((r) => r.name_ai_system_en.includes(`(${projId})`));
  check(checks, `project ID "${projId}" (project.Q9) links to exactly one register row`, projId === EXPECT.projectId && hits.length === 1 && hits[0].ai_register_id === EXPECT.linkedId, hits.map((h) => h.ai_register_id).join(","));
  const reg = hits[0];

  // mismatches
  const phase = answer(P.get(12));
  const fileSaysProduction = /production-phase/i.test(path.basename(AIA_PATH));
  const phaseAsStatus = /implementation|production/i.test(phase) || fileSaysProduction ? "In production" : "In development";
  const mismatches = [];
  if (phaseAsStatus !== reg.status)
    mismatches.push({
      kind: "register_status_vs_aia_phase",
      register: { field: "ai_system_status_en", value: reg.status, evidence: `csv:row ${reg._row}` },
      aia: { field: "project.Q12 Project Phase", value: phase, evidence: P.get(12).pointer, document_title: fileSaysProduction ? "file name states 'production phase'" : null },
      explanation: `Register says "${reg.status}" but the AIA records phase "${phase}"${fileSaysProduction ? " and is titled a production-phase assessment" : ""}.`,
    });
  const aiaPi = answer(I.get(86));
  if (reg.pi && aiaPi && reg.pi !== (aiaPi.startsWith("Y") ? "Y" : "N"))
    mismatches.push({
      kind: "register_pi_vs_aia_personal_information",
      register: { field: "involves_personal_information", value: reg.pi, evidence: `csv:row ${reg._row}` },
      aia: { field: "impact.Q86 personal information as input", value: aiaPi, evidence: I.get(86).pointer },
      explanation: `Register flags personal information = ${reg.pi}; AIA impact.Q86 answers "${aiaPi}".`,
    });
  for (const m of mismatches) note(`MISMATCH ${m.kind}: ${m.explanation}`);
  check(checks, "register status vs AIA phase mismatch flagged", mismatches.some((m) => m.kind === "register_status_vs_aia_phase"));

  // per-control findings — rules over the parsed evidence
  const ev = (q, why) => ({ pointer: q.pointer, line: q.line, question: clip(q.q, 120), excerpt: clip(answerText(q), 220), why });
  const F = [];
  const add = (control, outcome, evidence, explanation, confidence) => F.push({ control, outcome, evidence, explanation, confidence });
  {
    const n = reg.notification_ai.trim().toUpperCase();
    const regEv = { pointer: `csv:row ${reg._row}#notification_ai`, excerpt: n || "(blank)", why: "register self-declares notification" };
    if (n === "Y") add("notice", "partially_met", [regEv], "Register declares that people are notified of AI use, but the AIA holds no evidence of a plain-language notice posted on every service channel in use.", 0.6);
    else if (n === "N") add("notice", "not_met", [regEv], "Register declares no notification of AI use.", 0.7);
    else add("notice", "unable_to_determine", [regEv], "notification_ai is blank in the register and the AIA holds no notice evidence.", 0.9);
  }
  {
    const q = M.get(36);
    const pub = /explanation[^.]*published|published[^.]*explanation/i.test(answerText(q));
    add("explanation.published", pub ? "met" : "unable_to_determine", [ev(q, "states the explanation is published"), ev(M.get(30), "system can produce reasons")], pub ? "AIA states a meaningful explanation of how the system works is published and available to clients." : "No statement that the explanation is published.", pub ? 0.75 : 0.5);
  }
  {
    const partial = /partial automation/i.test(answer(I.get(53)));
    const noJudgement = /^no/i.test(answer(I.get(55)));
    const notAutomated = /not be automated|does not make decisions/i.test(answerText(I.get(50)) + answerText(I.get(54)));
    if (partial && noJudgement && notAutomated)
      add("explanation.decision_specific", "not_applicable", [ev(I.get(50), "decisions not automated"), ev(I.get(53), "partial automation"), ev(I.get(55), "no judgement or discretion")], "The system issues no client decisions (no denial of a benefit or service, no regulatory action); advisors make every decision, so a per-decision client explanation is not triggered.", 0.7);
    else add("explanation.decision_specific", "unable_to_determine", [ev(I.get(53), "automation type")], "Cannot establish whether client-facing decisions are made.", 0.5);
  }
  {
    const hit = [...P.values(), ...I.values(), ...M.values()].find((q) => /peer review/i.test(q.q + answerText(q)));
    add("peer_review", hit ? "partially_met" : "unable_to_determine", hit ? [ev(hit, "mentions peer review")] : [{ pointer: "aia.docx#section-3 (all questions)", excerpt: "no question or answer mentions peer review", why: "absence of evidence" }], hit ? "Peer review is mentioned; publication not evidenced." : "The AIA questionnaire does not record whether a qualified expert peer review was done or published; absence of evidence is not evidence of absence.", 0.8);
  }
  {
    const done = /^yes/i.test(answer(M.get(17)));
    const isPublic = /^yes/i.test(answer(M.get(18)));
    add("gba_plus", !done ? "not_met" : isPublic ? "met" : "partially_met", [ev(M.get(17), "GBA Plus undertaken"), ev(M.get(18), "findings public?"), ev(M.get(19), "summary and measures")], done ? "GBA Plus was undertaken (completed January 2024) with planned measures, but consultation with diversity and inclusion experts is not evidenced and findings are not public." : "No GBA Plus undertaken.", 0.65);
  }
  {
    const q = M.get(44);
    const yes = /^yes/i.test(answer(q));
    add("training", yes ? "met" : "not_met", [ev(q, "training on appropriate use and automation-bias risk")], yes ? "Training on appropriate use and awareness of automation-bias risk has been undertaken." : "No training undertaken.", 0.7);
  }
  {
    const partial = /partial automation/i.test(answer(I.get(53)));
    add("human_involvement", partial ? "met" : "unable_to_determine", [ev(I.get(53), "partial automation"), ev(I.get(54), "role of the system"), ev(I.get(56), "human oversight")], partial ? "Partial automation: Compensation Advisors make all decisions; the system only retrieves and summarises approved policy, which meets Level I human-involvement expectations." : "Automation type unclear.", 0.85);
  }
  {
    const q = P.get(4);
    const named = !!answer(q);
    add("approval", named ? "partially_met" : "unable_to_determine", [{ pointer: q.pointer, line: q.line, question: q.q, excerpt: named ? "(ADM named — name withheld from evidence file)" : "(blank)", why: "ADM responsible identified" }], named ? "The ADM responsible for the program (the Level I approver) is identified, but no record of approval to operate is in the AIA." : "No ADM identified.", 0.6);
  }
  check(checks, `one finding per control (${CONTROLS.length})`, F.length === CONTROLS.length && CONTROLS.every((c) => F.some((f) => f.control === c)));
  check(checks, "every finding has outcome ∈ 5-value scale, evidence pointer, explanation, confidence", F.every((f) => OUTCOMES.includes(f.outcome) && f.evidence.length && f.evidence.every((e) => e.pointer) && f.explanation && f.confidence > 0 && f.confidence <= 1));
  const tally = Object.fromEntries(OUTCOMES.map((o) => [o, F.filter((f) => f.outcome === o).length]));
  note(`findings: ${JSON.stringify(tally)}`);
  for (const f of F) note(`  ${f.control.padEnd(30)} ${f.outcome.padEnd(20)} conf ${f.confidence}  ${f.evidence.map((e) => e.pointer).join(", ")}`);

  const assessment = {
    id: `asmt-${randomUUID()}`,
    kind: "assessment",
    subject: { entity_id: reg.id, ai_register_id: reg.ai_register_id, aia_project: answer(P.get(8)), aia_project_id: projId },
    requirement_set: { id: "dadm-req", version: 1, digest: S.req[1].digest },
    aia: { file: path.basename(AIA_PATH), sha256: fileSha(AIA_PATH), scores: sc, computed: { mitigation_pct: +mitPct.toFixed(2), current_score: current, pct: +pct.toFixed(2), level: band.level } },
    findings: F,
    mismatches,
    created_at: new Date().toISOString(),
  };
  const jws = await sign(S.assessor, { iss: ASSESSOR, sub: reg.id, assessment }, "assessment+jwt");
  const url = `${GC}/assessments/${assessment.id}.jwt`;
  publish(url, jws);
  const digest = `sha256:${sha256(jws)}`;
  fs.writeFileSync(path.join(OUT, "assessment-v1.json"), JSON.stringify(assessment, null, 2));
  fs.writeFileSync(path.join(OUT, "assessment-v1.jwt"), jws);
  await append(S.assessor, ASSESSOR, "assessment.created", { assessment_id: assessment.id, subject: reg.id, requirement_set: "dadm-req@1", url, digest });
  for (const f of F) await append(S.assessor, ASSESSOR, "finding.recorded", { assessment_id: assessment.id, control: f.control, outcome: f.outcome, confidence: f.confidence, evidence: f.evidence.map((e) => e.pointer) });
  for (const m of mismatches) await append(S.assessor, ASSESSOR, "mismatch.flagged", { assessment_id: assessment.id, kind: m.kind, register: m.register.value, aia: m.aia.value });
  note(`assessment ${assessment.id} signed by assessor role, published, ${1 + F.length + mismatches.length} ledger entries (ledger length ${ledger.length})`);
  S.assessment = { ...assessment, url, digest };
  S.effective = Object.fromEntries(F.map((f) => [f.control, f.outcome]));
  return {
    pass: checks.every((c) => c.ok),
    counts: { raw: sc.raw, max: sc.max, mitigation: `${sc.mitigation}/${sc.mitigation_max}`, level: band.level, findings: F.length, ...tally, mismatches: mismatches.length },
    checks,
  };
});

// Step 4 — reviewer override + ledger integrity
await step(4, "Reviewer override with annotation; verify signed hash-chained ledger; tamper detection", async () => {
  const checks = [];
  const control = "notice";
  const from = S.effective[control];
  const annotation = {
    text: "SIMULATED REVIEWER ACTION (speed run): reviewer attests the plain-language AI notice is posted on the channels in use; evidence to be attached by the program.",
    simulated: true,
  };
  const e = await append(S.reviewer, REVIEWER, "finding.overridden", { assessment_id: S.assessment.id, control, from, to: "met", annotation });
  S.effective[control] = "met";
  S.overrides = [{ control, from, to: "met", annotation, ledger_seq: e.seq }];
  note(`reviewer (${REVIEWER}) overrode ${control}: ${from} → met (ledger seq ${e.seq}); original finding kept unchanged at its own seq`);
  fs.writeFileSync(path.join(OUT, "ledger.jsonl"), ledger.map((l) => JSON.stringify(l)).join("\n") + "\n");

  let t0 = performance.now();
  const v = await verifyLedger(ledger, keyFor);
  check(checks, "ledger verifies: hashes, prev links, ES512 signatures (actor keys resolved via GC chain)", v.ok, `${v.verified} entries, head ${v.head?.slice(0, 16)}… in ${ms(t0).toFixed(0)}ms`);

  // tamper: change a recorded finding's outcome, re-encode the payload, recompute the line hash
  const target = ledger.findIndex((l) => decodeJwt(l.jws).type === "finding.recorded" && decodeJwt(l.jws).body.control === "peer_review");
  const tampered = ledger.map((l) => ({ ...l }));
  const [h, , s] = tampered[target].jws.split(".");
  const p = decodeJwt(tampered[target].jws);
  p.body.outcome = "met";
  tampered[target].jws = `${h}.${Buffer.from(JSON.stringify(p)).toString("base64url")}.${s}`;
  tampered[target].hash = sha256(tampered[target].jws); // attacker also fixes the line hash
  fs.writeFileSync(path.join(OUT, "ledger-tampered.jsonl"), tampered.map((l) => JSON.stringify(l)).join("\n") + "\n");
  t0 = performance.now();
  const tv = await verifyLedger(tampered, keyFor);
  check(checks, `tamper (seq ${target}: peer_review unable_to_determine → met, line hash recomputed) detected`, !tv.ok && tv.failedAt === target, `failed at seq ${tv.failedAt}: ${tv.reason}`);
  // and the naive variant: leave the line hash alone
  const naive = ledger.map((l) => ({ ...l }));
  naive[target].jws = tampered[target].jws;
  const nv = await verifyLedger(naive, keyFor);
  check(checks, "naive tamper (line hash untouched) detected", !nv.ok && nv.failedAt === target, `failed at seq ${nv.failedAt}: ${nv.reason}`);
  void t0;
  return { pass: checks.every((c) => c.ok), counts: { overrides: 1, ledger_entries: ledger.length, verified: v.verified, tamper_detected_at: tv.failedAt }, checks };
});

// Marks + waypoint ------------------------------------------------------------
async function issueMarks(version, assessmentRef) {
  const met = CONTROLS.filter((c) => S.effective[c] === "met");
  const marks = [];
  for (const c of met) {
    const body = {
      sub: S.aiva.id,
      trustmark_id: markType(version, c),
      evidence: `${assessmentRef.url}#control=${encodeURIComponent(c)}&requirement_set=dadm-req%40${version}&digest=${encodeURIComponent(S.req[version].digest)}`,
      ttl_s: 86400,
    };
    const r = JSON.parse(await getText(`${LAB_TMI}/trustmarks/issue`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }));
    const v = await verifyTrustMark(r.trustmark_jws, { trustAnchors: [pinnedLabTA, pinnedGC()] });
    marks.push({ version, control: c, type: body.trustmark_id, jws: r.trustmark_jws, state: v.state, message: v.message, sub: r.payload.sub });
    await append(S.assessor, ASSESSOR, "mark.issued", {
      control: c,
      type: body.trustmark_id,
      sub: S.aiva.id,
      ai_register_id: S.aiva.ai_register_id,
      requirement_set: `dadm-req@${version}`,
      assessment_id: assessmentRef.id,
      issuer: LAB_TMI,
      mark_digest: `sha256:${sha256(r.trustmark_jws)}`,
      verified: v.state,
    });
  }
  return marks;
}

/**
 * Admission glue (the part waypoint does not do natively): waypoint's policy
 * gates on the trust marks a downstream is CONFIGURED to hold. Here that list is
 * built only from marks that verified cryptographically AND reference the
 * currently published requirement-set version.
 */
async function runWaypoint(marks, label) {
  const cur = await currentRequirementSet();
  const prefix = `${GC}/dadm-req/v${cur.version}/`;
  const held = [];
  for (const m of marks) {
    const v = await verifyTrustMark(m.jws, { trustAnchors: [pinnedLabTA, pinnedGC()] });
    if (v.state === "VALID" && v.subject === S.aiva.id && v.trustMarkType.startsWith(prefix)) held.push(v.trustMarkType);
  }
  process.env.WAYPOINT_ANCHOR_JWKS = JSON.stringify({ [GC]: { keys: [S.gc.pub] } });
  const config = {
    policy: { acceptedAnchors: [GC], requiredTrustMark: markType(cur.version, "human_involvement"), requireValidChain: true },
    downstreams: [
      {
        name: "aiva",
        command: process.execPath,
        args: [path.join(HERE, "aiva-demo-mcp.mjs")],
        entityId: S.aiva.id,
        trustAnchor: GC,
        trustAnchorUrl: GC,
        trustMarks: held,
      },
    ],
  };
  const wp = new Waypoint(config, sdkConnector, { trustValidator: makeKmsTrustValidator() });
  await wp.start();
  const [adm] = wp.admissions();
  const tools = wp.listTools().map((t) => t.name);
  let call = null;
  if (tools.length) call = await wp.callTool(tools[0], { query: "overtime rate" }).catch((e) => `call error: ${e.message}`);
  await wp.close();
  note(`waypoint [${label}] requirement set v${cur.version}; held verified current marks: ${held.length}; required ${config.policy.requiredTrustMark.slice(GC.length)} → ${adm.admit ? "ADMIT" : "REFUSE"}, chain ${adm.chainState ?? "n/a"}, tools ${tools.length}${tools.length ? ` (${tools.join(", ")})` : ""}`);
  if (!adm.admit) note(`  reasons: ${adm.reasons.join("; ")}`);
  if (call) note(`  routed call ${tools[0]} → ${clip(typeof call === "string" ? call : JSON.stringify(call.content?.[0]?.text ?? call), 120)}`);
  return { admit: adm.admit, tools: tools.length, held, reasons: adm.reasons, call };
}

// Step 5
await step(5, "TMI issues one trust mark per met control (dadm-req v1); waypoint admits bound demo MCP tool", async () => {
  const checks = [];
  const marks = await issueMarks(1, S.assessment);
  S.marksV1 = marks;
  for (const m of marks) note(`mark ${m.control}: ${m.state} — ${m.message}`);
  const expected = CONTROLS.filter((c) => S.effective[c] === "met");
  check(checks, `one mark per met control (${expected.join(", ")})`, marks.length === expected.length && marks.length > 0, `${marks.length}`);
  check(checks, "every mark VALID: TMI chains to lab TA, TA authorizes TMI for the type, sub = AIVA entity", marks.every((m) => m.state === "VALID" && m.sub === S.aiva.id));
  check(checks, "every mark type references dadm-req v1", marks.every((m) => m.type.includes("/dadm-req/v1/")));
  const w = await runWaypoint(marks, "after v1 marks");
  check(checks, "waypoint admits the demo tool (chain VALID to pinned GC anchor + required current mark)", w.admit && w.tools > 0, `${w.tools} tool(s)`);
  return { pass: checks.every((c) => c.ok), counts: { marks: marks.length, marks_valid: marks.filter((m) => m.state === "VALID").length, waypoint: w.admit ? "admit" : "refuse", tools: w.tools }, checks };
});

// Step 6
await step(6, "Publish dadm-req v2 (SIMULATED amendment); impact query; linked reassessment + diff; refuse → approve → re-admit", async () => {
  const checks = [];
  const changed = "training";
  const textV2 = {
    ...CONTROL_TEXT_V1,
    [changed]: `${CONTROL_TEXT_V1[changed]} In addition (SIMULATED AMENDMENT): a documented refresher on automation-bias risk at least annually, with completion records retained.`,
  };
  const rs2 = requirementSet(2, textV2, {
    simulated_amendment: true,
    label: "SIMULATED AMENDMENT for the ISC speed run — not a TBS publication",
    supersedes: { version: 1, digest: S.req[1].digest },
  });
  const r2 = await publishRequirementSet(rs2);
  S.req[2] = { ...r2, rs: rs2 };
  const changedControls = CONTROLS.filter((c) => textV2[c] !== CONTROL_TEXT_V1[c]);
  note(`published ${r2.url} (labelled simulated amendment); controls whose text changed: ${changedControls.join(", ")}`);
  check(checks, "exactly one control changed in v2", changedControls.length === 1 && changedControls[0] === changed);

  // impact query over the VERIFIED ledger: marks referencing v1
  const lv = await verifyLedger(ledger, keyFor);
  check(checks, "ledger verifies before the impact query", lv.ok, `${lv.verified} entries`);
  const v1Marks = ledger.map((l) => decodeJwt(l.jws)).filter((p) => p.type === "mark.issued" && p.body.requirement_set === "dadm-req@1");
  const systems = [...new Set(v1Marks.map((p) => p.body.ai_register_id))];
  const impacted = v1Marks.filter((p) => changedControls.includes(p.body.control));
  note(`marks referencing dadm-req v1: ${v1Marks.length} on ${systems.length} system(s) [${systems.join(", ")}]; controls: ${v1Marks.map((p) => p.body.control).join(", ")}`);
  note(`directly impacted by the amended control: ${impacted.map((p) => `${p.body.ai_register_id}/${p.body.control}`).join(", ") || "none"}; all v1 marks are superseded by v2`);
  check(checks, "impact query lists affected systems/controls", v1Marks.length === S.marksV1.length && systems.length === 1);

  // waypoint refuses: the only marks held reference v1
  const wRefuse = await runWaypoint(S.marksV1, "after v2 published, before reassessment");
  check(checks, "waypoint refuses (0 tools) while marks reference superseded v1", !wRefuse.admit && wRefuse.tools === 0);

  // linked reassessment; original kept
  const orig = fs.readFileSync(sitePath(S.assessment.url));
  check(checks, "original assessment unchanged (digest matches ledger)", `sha256:${sha256(orig)}` === S.assessment.digest);
  const F2 = S.assessment.findings.map((f) => {
    if (f.control === changed) {
      return {
        control: f.control,
        outcome: "partially_met",
        evidence: f.evidence,
        explanation: "v2 adds an annual automation-bias refresher with completion records. The AIA evidences training was undertaken (mitigation.Q44) but records no refresher cadence or completion records.",
        confidence: 0.7,
        reassessed: true,
      };
    }
    const ov = S.overrides.find((o) => o.control === f.control);
    return { ...f, outcome: S.effective[f.control], carried_forward_from: S.assessment.id, ...(ov ? { reviewer_override_seq: ov.ledger_seq } : {}) };
  });
  const re = {
    id: `asmt-${randomUUID()}`,
    kind: "reassessment",
    reassessment_of: { id: S.assessment.id, digest: S.assessment.digest },
    subject: S.assessment.subject,
    requirement_set: { id: "dadm-req", version: 2, digest: r2.digest, simulated_amendment: true },
    findings: F2,
    mismatches: S.assessment.mismatches,
    created_at: new Date().toISOString(),
  };
  const reJws = await sign(S.assessor, { iss: ASSESSOR, sub: S.aiva.id, assessment: re }, "assessment+jwt");
  const reUrl = `${GC}/assessments/${re.id}.jwt`;
  publish(reUrl, reJws);
  const reDigest = `sha256:${sha256(reJws)}`;
  const diff = CONTROLS.map((c) => {
    const before = S.effective[c];
    const after = F2.find((f) => f.control === c).outcome;
    return { control: c, requirement_text_changed: changedControls.includes(c), v1_effective: before, v2: after, changed: before !== after };
  }).filter((d) => d.changed || d.requirement_text_changed);
  fs.writeFileSync(path.join(OUT, "reassessment-v2.json"), JSON.stringify(re, null, 2));
  fs.writeFileSync(path.join(OUT, "reassessment-v2.jwt"), reJws);
  fs.writeFileSync(path.join(OUT, "diff-v1-v2.json"), JSON.stringify(diff, null, 2));
  await append(S.assessor, ASSESSOR, "reassessment.created", { assessment_id: re.id, reassessment_of: S.assessment.id, requirement_set: "dadm-req@2", url: reUrl, digest: reDigest, diff });
  for (const d of diff) note(`DIFF ${d.control}: ${d.v1_effective} → ${d.v2}${d.requirement_text_changed ? " (requirement text amended)" : ""}`);
  check(checks, "reassessment linked to original, diff emitted", re.reassessment_of.id === S.assessment.id && diff.length >= 1);

  // reviewer approval gates issuance
  const approvedBefore = ledger.some((l) => decodeJwt(l.jws).type === "reassessment.approved");
  await append(S.reviewer, REVIEWER, "reassessment.approved", { assessment_id: re.id, digest: reDigest, note: "SIMULATED REVIEWER ACTION (speed run)" });
  const approval = ledger.map((l) => decodeJwt(l.jws)).find((p) => p.type === "reassessment.approved" && p.body.assessment_id === re.id && p.actor === REVIEWER);
  check(checks, "reviewer approval recorded and signed before any v2 mark", !approvedBefore && !!approval);

  for (const f of F2) S.effective[f.control] = f.outcome;
  const marks2 = await issueMarks(2, { id: re.id, url: reUrl });
  S.marksV2 = marks2;
  note(`v2 marks issued: ${marks2.map((m) => `${m.control}=${m.state}`).join(", ")}`);
  check(checks, "new v2 marks VALID, none for the now partially_met control", marks2.length > 0 && marks2.every((m) => m.state === "VALID") && !marks2.some((m) => m.control === changed));

  const wAdmit = await runWaypoint([...S.marksV1, ...S.marksV2], "after approval + v2 marks");
  check(checks, "waypoint admits again", wAdmit.admit && wAdmit.tools > 0, `${wAdmit.tools} tool(s)`);

  const fin = await verifyLedger(ledger, keyFor);
  fs.writeFileSync(path.join(OUT, "ledger.jsonl"), ledger.map((l) => JSON.stringify(l)).join("\n") + "\n");
  check(checks, "final ledger verifies end to end", fin.ok, `${fin.verified} entries, head ${fin.head?.slice(0, 16)}…`);
  S.finalLedger = fin;
  return {
    pass: checks.every((c) => c.ok),
    counts: {
      v1_marks_affected: v1Marks.length,
      systems: systems.length,
      controls_changed: changedControls.length,
      diff: diff.length,
      refuse_tools: wRefuse.tools,
      v2_marks: marks2.length,
      admit_tools: wAdmit.tools,
      ledger_entries: ledger.length,
    },
    checks,
  };
});

// ── Results ─────────────────────────────────────────────────────────────────
const total = ms(RUN_T0);
const fmtCounts = (c) => Object.entries(c).map(([k, v]) => `${k}=${v}`).join(", ");
const table = [
  "| Step | What | Result | Counts | Elapsed |",
  "|---|---|---|---|---|",
  ...results.map((r) => `| ${r.step} | ${r.title} | ${r.skipped ? "skipped" : r.pass ? "PASS" : "**FAIL**"} | ${fmtCounts(r.counts)} | ${(r.ms / 1000).toFixed(2)} s |`),
  `| | **Total** | **${results.every((r) => r.pass) ? "PASS" : "FAIL"}** | ${results.filter((r) => r.pass).length}/${results.length} steps | ${(total / 1000).toFixed(2)} s |`,
].join("\n");
process.stdout.write(`\n${table}\n`);
fs.writeFileSync(path.join(OUT, "results.json"), JSON.stringify({ results: results.map(({ lines, ...r }) => r), total_ms: total }, null, 2));

// ── Verification bundle (public material only; verify.mjs replays it offline) ─
const BUNDLE = path.join(OUT, "bundle");
let bundleInfo = null;
if (S.gc && S.marksV2) {
  fs.rmSync(BUNDLE, { recursive: true, force: true });
  fs.mkdirSync(BUNDLE, { recursive: true });
  const federation = Object.fromEntries([...RECORDED.entries()].sort(([a], [b]) => a.localeCompare(b)));
  const run = {
    as_of: new Date().toISOString(),
    commit: execFileSync("git", ["rev-parse", "HEAD"], { cwd: REPO, encoding: "utf8" }).trim(),
    gc_anchor: { entity_id: GC, jwk_thumbprint: S.gc.pub.kid },
    lab_ta: { entity_id: LAB_TA, jwk_thumbprint: await calculateJwkThumbprint(LAB_TA_PUB) },
    lab_tmi: LAB_TMI,
    aiva: { ai_register_id: S.aiva.ai_register_id, entity_id: S.aiva.id },
    roles: { assessor: ASSESSOR, reviewer: REVIEWER },
    ledger_head: S.finalLedger?.head,
    expect: {
      records: S.records.length,
      orgs: S.orgs.size,
      unable_to_determine: S.registerFindings.length,
      v1_marks: S.marksV1.length,
      v2_marks: S.marksV2.length,
      tamper_detected_at: results.find((r) => r.step === 4)?.counts.tamper_detected_at,
    },
  };
  fs.writeFileSync(path.join(BUNDLE, "run.json"), JSON.stringify(run, null, 2));
  fs.writeFileSync(path.join(BUNDLE, "trust-anchors.json"), JSON.stringify({ [GC]: { keys: [S.gc.pub] }, [LAB_TA]: { keys: [LAB_TA_PUB] } }, null, 2));
  fs.writeFileSync(path.join(BUNDLE, "federation.json"), JSON.stringify(federation));
  fs.writeFileSync(
    path.join(BUNDLE, "marks.json"),
    JSON.stringify([...S.marksV1, ...S.marksV2].map(({ version, control, type, jws }) => ({ version, control, type, jws })), null, 2),
  );
  // sha256sum-compatible manifest over every artifact (README/manifest excluded)
  const files = [];
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (!["MANIFEST.sha256", "README.md", "verification.txt"].includes(e.name)) files.push(path.relative(OUT, p));
    }
  };
  walk(OUT);
  files.sort();
  fs.writeFileSync(path.join(OUT, "MANIFEST.sha256"), files.map((f) => `${fileSha(path.join(OUT, f))}  ${f}`).join("\n") + "\n");
  bundleInfo = { documents: Object.keys(federation).length, bytes: fs.statSync(path.join(BUNDLE, "federation.json")).size, files: files.length, run };
  process.stdout.write(`bundle: ${bundleInfo.documents} federation documents (${(bundleInfo.bytes / 1024).toFixed(0)} KiB), manifest over ${files.length} files\n`);
}

const git = (a) => {
  try {
    return execFileSync("git", a, { cwd: REPO, encoding: "utf8" }).trim();
  } catch {
    return "?";
  }
};
const A = S.assessment;
const findingsTable = A
  ? [
      "| Control | v1 finding | Effective after review | v2 reassessment | Confidence | Evidence |",
      "|---|---|---|---|---|---|",
      ...A.findings.map((f) => {
        const ov = S.overrides?.find((o) => o.control === f.control);
        const v2 = S.marksV2 ? (JSON.parse(fs.readFileSync(path.join(OUT, "reassessment-v2.json"), "utf8")).findings.find((x) => x.control === f.control)?.outcome ?? "") : "";
        return `| ${f.control} | ${f.outcome} | ${ov ? `**${ov.to}** (reviewer override, simulated)` : f.outcome} | ${v2} | ${f.confidence} | ${f.evidence.map((e) => `\`${e.pointer}\``).join(", ")} |`;
      }),
    ].join("\n")
  : "(assessment not produced)";
const md = `# ISC speed run — GC AI Register × DADM requirement set × AIA, in the trust lab

Generated by \`scripts/isc-speedrun/run.mjs\` on ${new Date().toISOString()} (host ${os.hostname()}, Node ${process.versions.node},
commit \`${git(["rev-parse", "--short", "HEAD"])}\`${git(["status", "--porcelain", "--", ".", ":!docs/history/evidence"]) ? " + uncommitted changes" : ", clean tree"}). Re-run: \`node scripts/isc-speedrun/run.mjs\` with the lab up.

## Verify it yourself

No lab needed: \`npm ci && npm run build\`, then \`node scripts/isc-speedrun/verify.mjs\`. It replays every check offline
from [\`isc-speedrun/bundle/\`](isc-speedrun/bundle/), as of the run time. Reviewer guide: [\`isc-speedrun/README.md\`](isc-speedrun/README.md).
${bundleInfo ? `
| Pinned key | Entity | JWK thumbprint (SHA-256) |
|---|---|---|
| GC anchor (lab simulation) | \`${bundleInfo.run.gc_anchor.entity_id}\` | \`${bundleInfo.run.gc_anchor.jwk_thumbprint}\` |
| Lab trust anchor | \`${bundleInfo.run.lab_ta.entity_id}\` | \`${bundleInfo.run.lab_ta.jwk_thumbprint}\` |

Bundle: ${bundleInfo.documents} signed federation documents, ${bundleInfo.files} files under \`MANIFEST.sha256\`; ledger head \`${bundleInfo.run.ledger_head}\`.
` : "\n(bundle not written: the run did not complete)\n"}

## Inputs

| Input | File | SHA-256 |
|---|---|---|
| GC AI Register MVP extract | \`${path.basename(CSV_PATH)}\` | \`${fileSha(CSV_PATH)}\` |
| CVA chatbot AIA | \`${path.basename(AIA_PATH)}\` | \`${fileSha(AIA_PATH)}\` |

The inputs are not copied into the repo. Signed artifacts are in [\`isc-speedrun/\`](isc-speedrun/).

## Results

${table}

## AIVA / CVA findings (register ${EXPECT.linkedId})

${findingsTable}

Mismatches flagged: ${(A?.mismatches ?? []).map((m) => `**${m.kind}** — ${m.explanation}`).join("; ") || "none"}.

## Step log

${results.map((r) => `### Step ${r.step} — ${r.title} (${r.pass ? "PASS" : "FAIL"}, ${(r.ms / 1000).toFixed(2)} s)\n\n\`\`\`\n${r.lines.join("\n")}\n\`\`\``).join("\n\n")}

## What ran where

- **Trust lab (Docker, rootless):** Caddy TLS edge on :9443/:9444/:9445; entity-host nginx serves the whole GC federation
  (anchor, ${S.orgs?.size ?? "?"} org intermediates, ${S.records?.length ?? "?"} record leaves, 2 role entities), the requirement sets and
  assessments, and answers OIDF \`federation_fetch?sub=\` from pre-signed statements. The lab TA authorizes the lab TMI for
  the 16 \`dadm-req\` mark types (\`deploy/lab/docker-compose.isc-speedrun.yml\`). The lab TMI (its KMS key, ES512) signs every trust mark.
- **Shared verifier:** every chain and mark check is \`@letsfederate/oidf-verify\` (§10 key binding per hop, pinned anchors, typ/exp,
  trust_mark_issuers authorization) over real HTTPS.
- **Waypoint:** the real \`@letsfederate/waypoint\` multiplexer with \`requireValidChain\`, spawning a stdio MCP downstream.
- **In the scenario script:** key generation and signing for the GC anchor, intermediates, leaves, assessor and reviewer
  (jose, ES512), CSV/DOCX parsing, the finding rules, and the ledger.

## Honesty notes

- **Simulated:** the reviewer override and the reassessment approval (the reviewer is a lab key, not a person); the dadm-req v2
  amendment (labelled in the signed set as \`simulated_amendment\`); the GC anchor and org intermediates (lab keys, not
  operated by the Government of Canada or the departments); the demo MCP tool (returns a fixed string).
- **Requirement text** is taken from the AIA tool's own "Requirements Specific to Impact Level 1" section, lightly condensed;
  the impact bands and the ≥80% mitigation → −15% rule are the published AIA scoring method as encoded here. A policy owner
  should confirm both before this is used as anything but a demonstration.
- **Finding rules are heuristics** over the AIA answers and the register row: each carries its evidence pointer and a
  confidence, and absence of evidence yields \`unable_to_determine\`, not \`not_met\`.
- **Scores:** the AIA's per-answer point annotations do not sum to the reported raw score (multi-select answers are not fully
  itemised in the export), so the run uses the reported totals and recomputes the level from them.
- **Waypoint gap:** waypoint natively checks the accepted anchor, the cryptographic chain, and that a required mark type is
  among the downstream's *configured* marks. It does not verify mark JWSs or requirement-set versions itself. The script does
  that (verifyTrustMark + "type references the current published version") and passes only surviving mark types to waypoint.
  Folding that into waypoint's policy is the obvious productisation step.
- **Superseded v1 marks** stay cryptographically valid until \`exp\` (24 h); they are refused by policy, not revoked. TA-side
  trust-mark-status revocation exists and could be added to the amendment flow.
- **Personal names** in the AIA (respondent, ADM) are deliberately not copied into the evidence.
`;
fs.writeFileSync(EVIDENCE_MD, md);
process.stdout.write(`\nevidence: ${path.relative(REPO, EVIDENCE_MD)}\nartifacts: ${path.relative(REPO, OUT)}/\n`);
process.exit(results.every((r) => r.pass) ? 0 : 1);
