# Verifying the ISC speed run — reviewer guide

This folder is the evidence for the speed run summarised in [`../isc-speedrun.md`](../isc-speedrun.md). The run
imported the GC AI Register MVP extract and the CVA chatbot AIA, then ran assessment, trust marks and
MCP admission. Everything here is signed and hash-linked, so you don't need to trust our log: you can
re-check it yourself.

There are two routes.

## Route 1 — offline check (about 5 minutes, no Docker)

Needs git and Node 24 or later.

```sh
git clone <repo-url> fedmgr && cd fedmgr
npm ci && npm run build
node scripts/isc-speedrun/verify.mjs
```

The checker turns off network access and replays every check from `bundle/` using the shared OpenID Federation verifier
(`packages/oidf-verify`). Each check runs as of the run time, because the statements and marks are deliberately
short-lived (24 hours to 7 days). It exits 0 only if all checks pass.

**First, check the two pinned keys.** Everything else is only as trustworthy as these. Compare the thumbprints the
checker prints in section 1 with the ones in [`../isc-speedrun.md`](../isc-speedrun.md) and in the submission. If
they differ, stop.

| Section | What it proves |
|---|---|
| 0 Bundle integrity | Every file listed in `MANIFEST.sha256` is present and unmodified. You can also run `sha256sum -c MANIFEST.sha256` here. |
| 1 Pinned anchors | Prints the key thumbprints for the GC anchor and the lab trust anchor. |
| 2 Register federation | All 412 register records chain record → organization intermediate (43) → GC anchor. The 142 `unable_to_determine` findings are recomputed from the signed records. |
| 3 Requirement sets | dadm-req v1 and v2 are signed by the anchor. v2 links to v1 by digest, is labelled a simulated amendment, and changes exactly one control. |
| 4 Ledger | 23 entries. The hash links are intact and each entry is signed by its actor, whose key is found through the federation. The tampered copy fails at the altered entry. |
| 5 Assessments | The assessment and reassessment are signed and match the ledger digests. The impact level is recomputed (34/167, mitigation 60/77 → Level I). The reviewer override is signed by the reviewer. The v1 → v2 diff is recomputed. |
| 6 Trust marks | Each of the 7 marks chains TMI → lab trust anchor, is authorized for its type, is bound to the AIVA entity, and matches a ledger entry. Approval comes before every v2 mark. |
| 7 Admission replay | Waypoint's own policy function: v1 marks admit under v1, are refused once v2 is published, and v2 marks admit. |

**Negative tests we ran.** Each of these fails the checker with exit code 1. To try one yourself, copy this folder,
change it, then run `verify.mjs <copy>`.
- **Forged mark:** a v2 training mark made by editing a valid mark's payload fails its signature check.
- **Swapped anchor key:** the thumbprint changes and every chain fails.
- **One-word edit:** changing a single word in a readable JSON copy fails the manifest check. If you also fix the
  manifest, it fails the check that the copy matches its signed payload.

## Route 2 — full rerun in the trust lab (about 15 minutes, Docker)

Needs Docker (rootless works), the two public input files (below), and Node 24 or later.

```sh
npm ci && npm run build
deploy/lab/up.sh
node scripts/isc-speedrun/run.mjs --csv <register.csv> --aia <aia.docx>
node scripts/isc-speedrun/verify.mjs
```

A rerun creates fresh keys, so its thumbprints and digests are new. The counts, findings, refusal and
re-admission should match.

**Reproduced on 2026-12-07.** A fresh clone of the commit that added this guide went through both routes on a
second compose project (`COMPOSE_PROJECT_NAME=isccheck`) with new volumes and new lab keys:

- `npm ci` and the build were clean.
- `up.sh` brought the lab up in 29 s with cached images.
- `run.mjs` passed 7/7, taking 79 s; 74 s of that was the first run's lab reconfiguration.
- `verify.mjs` passed 42/42 on the new bundle.

Rootless Docker works. That clone run found and fixed a key-generation permission bug in `up.sh`.
Its full output is preserved, with its own pinned keys, in
[`../isc-speedrun-repro-2026-12-07/`](../isc-speedrun-repro-2026-12-07/). On its first run the script applies `deploy/lab/docker-compose.isc-speedrun.yml`, which
lets the lab trust anchor authorize the lab TMI for the dadm-req mark types.

## Inputs (not copied into this repo)

| Input | SHA-256 |
|---|---|
| `gc-ai-register-mvp-registre-de-lia-du-gc-pmv-04-26.csv` — GC AI Register MVP extract (public download) | `de0a5d2961fac0fb81c0c552104c21bea2c87a0b9c18ad58e2380199b4bfb313` |
| `2026-02-11-assessment-algorithmic-impact-assessment-aia-production-phase-cva-chatbot-only.docx` — published AIA (public download) | `8dc518a15c743d3e6aaba6d614d0d0a6f4fc9c1b91873f353da14200c171c985` |

Get both files from their public sources and check the hashes before rerunning. A different version of the register
changes the counts.

## Files

| File | What it is |
|---|---|
| `bundle/run.json` | Run time, commit, pinned key thumbprints, ledger head, expected counts |
| `bundle/trust-anchors.json` | Public keys of the two pinned anchors (the only trust inputs) |
| `bundle/federation.json` | Every signed federation document fetched during the run, keyed by URL |
| `bundle/marks.json` | The 7 trust marks, as issued by the lab TMI |
| `dadm-req-v{1,2}.jwt` / `.json` | Signed requirement sets, with readable copies |
| `assessment-v1.jwt` / `.json`, `reassessment-v2.jwt` / `.json` | Signed assessments, with readable copies |
| `ledger.jsonl`, `ledger-tampered.jsonl` | The ledger, and the tampered copy used to show detection |
| `register-findings.json`, `diff-v1-v2.json`, `results.json` | Derived outputs (readable) |
| `MANIFEST.sha256` | Hashes of all of the above |
| `diagram/isc-speedrun-test-diagram.{pdf,png,html}` | One-page (US Letter) overview of the test: inputs, lab steps, verification. Not in the manifest; the HTML is the source, rendered with headless Chrome `--print-to-pdf` |

## What is simulated

- **Lab keys, not real ones:** the GC anchor and the department intermediates are lab keys. They are not operated by
  the Government of Canada or the departments.
- **Lab reviewer:** the reviewer override and the reassessment approval come from a lab key, not a person.
- **Simulated amendment:** dadm-req v2 is labelled as a simulated amendment inside the signed set. It is not a TBS
  publication.
- **Demo tool:** the demo MCP tool returns a fixed string.
- **Requirement text and scoring:** the control text is condensed from the AIA tool's Level 1 requirements, and the
  scoring rule is the published AIA method. Both still need confirmation by a policy owner.

The run log's honesty notes ([`../isc-speedrun.md`](../isc-speedrun.md)) list the remaining gaps: waypoint does not
verify trust marks or requirement versions natively, and superseded marks are refused by policy rather than revoked.
