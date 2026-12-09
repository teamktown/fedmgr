# Testing

How fedmgr is tested, how to run each layer, and what "green" means. Last refreshed 2026-12-08, on Node 24.

## 1. The layers

| Layer | What it proves | Command | Needs |
|---|---|---|---|
| **Structure guards** | Repo shape: workspaces, no package depends on a service, Dockerfiles in SSC reach, durable lab state, no tracked private keys | `npm run test:structure` | Node |
| **Package tests** | Each workspace's unit and in-process integration tests (`node:test`) | `npm test` | Node |
| **HSM tests** | `Pkcs11Provider` against a real PKCS#11 token | `npm run test:hsm -w @letsfederate/kms` | SoftHSM2 + `pkcs11js` (§4) |
| **Lab durability** | TA state survives `down` → `up` with real containers | `deploy/lab/verify-durability.sh` | Docker |
| **Scenario run** | End-to-end federation over HTTPS in the lab, with signed evidence | `scripts/isc-speedrun/run.mjs` | Docker + lab |
| **Offline evidence check** | Archived evidence still verifies, with no network | `scripts/isc-speedrun/verify.mjs <dir>` | Node |
| **Supply-chain scan** | SSC gate: secrets, deps, IaC, Dockerfiles, SBOM | `npm run scan` | scanners (`SSC/scripts/install-sectools.sh`) |

`npm test` is the gate: CI runs it on Node 22, 24 and 26 (`.github/workflows/ci.yml`). The other layers are run by
hand when the area they cover changes.

## 2. Running the package tests

```bash
npm ci
npm test                                        # structure guards, then every workspace
npm test -w @letsfederate/oidf-verify           # one workspace
node --test packages/fedmgr/test/ca.test.mjs    # one file
node --test --test-name-pattern="currentDate" packages/oidf-verify/test/*.test.mjs   # filter by name
```

Each workspace's `test` script is `node --test test/*.test.mjs`. Packages with a `pretest` build themselves first, so
a stale `dist/` is not a source of false results.

**JUnit output**, when a tool wants it:

```bash
mkdir -p test-results
node --test --test-reporter=spec --test-reporter-destination=stdout \
     --test-reporter=junit --test-reporter-destination=test-results/oidf-verify.junit.xml \
     packages/oidf-verify/test/*.test.mjs
```

The generated files in `test-results/` are gitignored.

## 3. Current status (2026-12-08, Node 24, ha5)

| Workspace | Tests | Pass | Skip | Skip reason |
|---|---:|---:|---:|---|
| structure guards (`test/`) | 9 | 9 | 0 | |
| `@letsfederate/fedmgr` | 51 | 50 | 1 | `cosign` not installed |
| `@letsfederate/fedmgr-mcp` | 37 | 37 | 0 | |
| `@letsfederate/fedvec` | 5 | 5 | 0 | |
| `@letsfederate/kms` | 35 | 27 | 8 | `SOFTHSM2_MODULE` not set (HSM tests) |
| `@letsfederate/obs` | 8 | 8 | 0 | |
| `@letsfederate/oidf-verify` | 28 | 28 | 0 | |
| `@letsfederate/ssc-attest` | 10 | 10 | 0 | |
| `@letsfederate/ta-server` | 74 | 74 | 0 | |
| `@letsfederate/tmi-server` | 18 | 18 | 0 | |
| `@letsfederate/waypoint` | 30 | 30 | 0 | |
| `@letsfederate/site` | 26 | 26 | 0 | |
| **Total** | **331** | **322** | **9** | **0 failures** |

A skip is a guard, not a pass. Each one names the missing tool in its message. Any failure is a regression.

## 4. HSM tests (SoftHSM2)

`pkcs11js` is a native addon and is not a declared dependency of `@letsfederate/kms`. Without it, and without
`SOFTHSM2_MODULE`, the 8 HSM tests skip and everything else runs.

One-time setup (Debian/Ubuntu):

```bash
sudo apt-get install -y softhsm2 opensc
npm install --no-save pkcs11js -w @letsfederate/kms      # needs a C toolchain

mkdir -p ~/.softhsm2/tokens
printf 'directories.tokendir = %s\nobjectstore.backend = file\n' ~/.softhsm2/tokens > ~/.softhsm2/softhsm2.conf
export SOFTHSM2_CONF=~/.softhsm2/softhsm2.conf
export SOFTHSM2_MODULE=$(find /usr -name libsofthsm2.so 2>/dev/null | head -1)

softhsm2-util --init-token --free --label test-token --pin testpin --so-pin soadmin
pkcs11-tool --module "$SOFTHSM2_MODULE" --login --pin testpin \
  --keypairgen --key-type EC:prime256v1 --label kms-test-key --id 01
```

Run:

```bash
npm run test:hsm -w @letsfederate/kms      # PKCS11_PIN defaults to testpin, PKCS11_KEY_LABEL to kms-test-key
```

There is also a containerized path for hosts where Docker works normally: `deploy/lab/docker-compose.softhsm-test.yml`.
It fails inside devcontainers, because nested overlayfs mounts are not supported. Use the native setup there.

## 5. Lab and end-to-end tests

Bring the lab up first. Under rootless Docker, set `DOCKER_HOST` (see [dev/running.md](dev/running.md)).

```bash
deploy/lab/up.sh
deploy/lab/verify-durability.sh          # exit 0 = the TA db survived down → up
```

**The ISC speed run** is the full end-to-end scenario. It covers register import, a signed requirement set, AIA
assessment, a hash-chained ledger with tamper detection, trust marks, waypoint admit and refuse, and an amendment
cycle. It writes signed evidence and checks it offline:

```bash
node scripts/isc-speedrun/run.mjs --csv <register.csv> --aia <aia.docx> --out /tmp/isc-run
node scripts/isc-speedrun/verify.mjs /tmp/isc-run                       # expect 42/42, exit 0
node scripts/isc-speedrun/verify.mjs docs/history/evidence/isc-speedrun # the committed evidence
```

`verify.mjs` disables network access and replays every signature as of the run's own timestamp, using
`currentDate` in `@letsfederate/oidf-verify`, so archived evidence keeps verifying after its statements expire. The
inputs, hashes and negative tests are in [history/evidence/isc-speedrun/README.md](history/evidence/isc-speedrun/README.md).

## 6. Conventions for writing tests

- **Runner:** `node:test` and `node:assert/strict` only. No Jest and no Babel.
- **Per-file temp directories.** `node --test` runs files in parallel. A file that writes to disk uses its own
  subdirectory (`test/.tmp/<file-name>/`), never a shared one. `.tmp/` is gitignored.
- **Keys and fixtures at module level.** Generate keys and sign fixtures with top-level `await`, not inside
  `test()` callbacks, so tests in one file cannot race on shared fixtures.
- **No network.** Chain and mark tests inject a `fetchFn` backed by an in-memory `Map<url, jwt>`. Tests that need
  a real server bind to `127.0.0.1` on port 0.
- **Time.** To test expiry, use `currentDate` (verifier) or sign with explicit `iat` and `exp`. Do not sleep. jose
  does not reject a future `iat`, so do not assert on that.
- **Guard optional tools with a skip that names them**, e.g. `{ skip: !process.env.SOFTHSM2_MODULE && "SOFTHSM2_MODULE not set" }`.
  A missing tool never fails the suite.
- **Trust chains go up through `authority_hints`, not `iss`.** Entity configurations are self-signed
  (`iss === sub`), so following `iss` loops.
- **Isolate CLI state.** CLI tests pass explicit temp paths to the code under test and never write under the real
  `$HOME`.

## 7. PKCS#11 gotchas (kms)

| Gotcha | Detail |
|---|---|
| Object classes | `CKO_PUBLIC_KEY = 2`, `CKO_PRIVATE_KEY = 3`. Swapping them finds nothing. |
| Template values | Pass plain numbers and strings to `pkcs11js`, not Buffers. A Buffer is silently ignored for numeric attributes. |
| `CKM_ECDSA` | Input is the **hash**, not the message. Output is raw `R‖S` (64 bytes for P-256), not DER, so it is ready for JWS. |
| No `CKM_ECDSA_SHA256` in SoftHSM2 | It throws `CKR_MECHANISM_INVALID`. Pre-hash in code and use `CKM_ECDSA`. |
| Repeated init/login | `CKR_CRYPTOKI_ALREADY_INITIALIZED` (401) and `CKR_USER_ALREADY_LOGGED_IN` (256) are per process. Catch them and continue. |
| `C_Sign` arity | `pkcs11js` needs 3 arguments: `C_Sign(session, data, Buffer.allocUnsafe(128))`. |
| Debug "no private key found" | `pkcs11-tool --module "$SOFTHSM2_MODULE" --login --pin "$PKCS11_PIN" --list-objects`, then check the label. |

## 8. CI

`.github/workflows/ci.yml` runs on pushes to `main`, `feat/**` and `fix/**`, and on PRs to `main`:

- **Package tests:** `npm ci`, build, then `npm test` on Node 22, 24 and 26.
- **TypeScript type-check:** build on Node 22.
- **SBOM:** generated on `main` only, after the package tests pass.

Container builds, the SSC scan and releases have their own workflows (`containers.yml`, `daily-scan.yml`,
`release.yml`).
