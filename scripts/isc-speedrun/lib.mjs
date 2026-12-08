// Shared by run.mjs (produces the evidence) and verify.mjs (checks it offline),
// so the ledger and signature rules a reviewer runs are the ones the run used.
import { createHash } from "node:crypto";
import { compactVerify, decodeJwt, decodeProtectedHeader, importJWK } from "jose";

export const ALG = "ES512";
export const GENESIS = "0".repeat(64);
export const sha256 = (s) => createHash("sha256").update(s).digest("hex");

/** Verify a compact JWS against a JWKS (kid match, else first key); optional typ check. */
export async function verifyWith(jwks, jws, typ) {
  const { kid } = decodeProtectedHeader(jws);
  const jwk = jwks.keys.find((k) => k.kid === kid) ?? jwks.keys[0];
  const { payload, protectedHeader } = await compactVerify(jws, await importJWK(jwk, ALG));
  if (typ && protectedHeader.typ !== typ) throw new Error(`typ ${protectedHeader.typ} != ${typ}`);
  return JSON.parse(new TextDecoder().decode(payload));
}

/**
 * Ledger line: {"seq","prev","hash","jws"}; the jws payload {seq,prev,ts,actor,type,body}
 * is signed by the actor's federation key; hash = sha256(jws); prev links lines.
 * keyFor(actor) must resolve the actor's key through the federation — never from the line.
 */
export async function verifyLedger(lines, keyFor) {
  let prev = GENESIS;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    const fail = (why) => ({ ok: false, verified: i, failedAt: i, reason: why });
    if (l.seq !== i) return fail(`seq ${l.seq} at position ${i}`);
    if (l.prev !== prev) return fail(`prev-hash link broken (expected ${prev.slice(0, 12)}…, line says ${String(l.prev).slice(0, 12)}…)`);
    if (sha256(l.jws) !== l.hash) return fail("line hash does not match its JWS");
    const actor = decodeJwt(l.jws).actor;
    let p;
    try {
      p = await verifyWith(await keyFor(actor), l.jws, "ledger-entry+jwt");
    } catch (err) {
      return fail(`signature invalid for actor ${actor}: ${err.code ?? err.message}`);
    }
    if (p.seq !== i || p.prev !== prev) return fail("signed seq/prev disagree with the line");
    prev = l.hash;
  }
  return { ok: true, verified: lines.length, head: prev };
}

/** Impact level from a requirement set's bands + mitigation rule (the AIA scoring method). */
export function computeLevel(rs, sc) {
  const mitPct = (100 * sc.mitigation) / sc.mitigation_max;
  const current = mitPct >= rs.mitigation_rule.threshold_pct ? sc.raw * (1 - rs.mitigation_rule.deduction_pct / 100) : sc.raw;
  const pct = (100 * current) / sc.max;
  const band = rs.impact_bands.find((b) => Math.round(pct) <= b.max_pct);
  return { mitPct, current, pct, band };
}
