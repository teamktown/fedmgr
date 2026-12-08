# ISC speed run — fresh-clone reproduction, 2026-12-07

This folder preserves the second, independent run of the ISC speed run, exactly as that run produced it. The primary
evidence is in [`../isc-speedrun/`](../isc-speedrun/), and its reviewer guide is
[`../isc-speedrun/README.md`](../isc-speedrun/README.md). This run shows the result reproduces from a clean clone with
entirely new keys.

## How it was produced

- **Clean clone:** made from a fresh clone of commit `6cae21b`, on host ha5 with Node 24.23.0 and rootless Docker.
- **Separate lab:** it ran on its own compose project (`COMPOSE_PROJECT_NAME=isccheck`), with fresh volumes. `up.sh`
  generated new lab TA and TMI keys, and the run generated a new GC anchor, intermediates, leaves and role keys.
- **Uncommitted change:** the run header says "+ uncommitted changes". That change is exactly the `deploy/lab/up.sh`
  rootless key-generation fix, committed afterwards as `fd6af92`. This run is what found the bug. No scenario code
  differed from `6cae21b`.
- **Results:** `run.mjs` passed 7/7 steps in 78.85 s; 73.95 s of that was step 0's first-run lab reconfiguration.
  `verify.mjs` passed 42/42 offline.

## Contents

| Path | What it is |
|---|---|
| [`isc-speedrun.md`](isc-speedrun.md) | The run's own report: results table, findings, step log, honesty notes |
| `isc-speedrun/` | The run's signed artifacts and verification bundle, unmodified. `MANIFEST.sha256` still matches. |
| `isc-speedrun/verification.txt` | Output of `node scripts/isc-speedrun/verify.mjs docs/history/evidence/isc-speedrun-repro-2026-12-07/isc-speedrun`, generated when this folder was preserved |

Two files that don't come from this run were left out: the reviewer-guide copy and a stale `verification.txt`, both
from the clone's checkout.

## Pinned keys for this run

| Key | JWK thumbprint (SHA-256) |
|---|---|
| GC anchor (lab simulation) `https://localhost:9445/gc` | `cUv_-HKCB2rg9ICdRs6lgnSoow0GsZxs8gNUwerpd1c` |
| Lab trust anchor `https://localhost:9443` | `JTYw9CRMptZlpIGDNzXRj699o3HVUFuBORM5YGGYtxw` |

Ledger head: `03fa94203a348ae682403a26e23310c46a353b64a34b0954125cc61ffd24f844`; run time `2026-12-08T04:27:42Z` (UTC).

## Matches the primary run

Every key and digest differs, because everything was regenerated. All of these are the same as the primary run:

- 412 records, 43 organizations, all 412 chains valid;
- 142 `unable_to_determine` findings;
- AIA 34/167, mitigation 60/77 → Level I;
- 8 findings: met 3, partially_met 3, not_applicable 1, unable_to_determine 1;
- 2 mismatches;
- tampering caught at entry 5;
- 4 v1 marks → admit; v2 → refuse with 0 tools; 3 v2 marks → admit;
- 23 ledger entries.

To verify: `node scripts/isc-speedrun/verify.mjs docs/history/evidence/isc-speedrun-repro-2026-12-07/isc-speedrun`
