# One-time runbook: teamktown/fedmgr → letsfederate/fedmgr

A checklist for moving the repo to the `letsfederate` org, collapsing the
branch sprawl, and landing on the protected-`main` + semantic-branch model in
[branching.md](branching.md). Run it once; then delete this file (or keep it as
history).

> **Snapshot first — belt and suspenders.** Before anything destructive:
> ```bash
> git fetch --prune origin                                                  # make refs/remotes current first
> git bundle create ../fedmgr-full-history-$(date +%Y%m%d).bundle --all   # every branch + tag, restorable
> git bundle verify ../fedmgr-full-history-$(date +%Y%m%d).bundle
> tar --exclude=node_modules --exclude='**/dist' -czf ../fedmgr-tree-$(date +%Y%m%d).tar.gz .
> ```
> The `.bundle` preserves the entire history (all branches/tags) in one file you
> can `git clone` from later; the tarball is the working tree. Keep both off the
> box.
>
> **Make a fresh bundle before any delete.** As of 2026-11-12 no bundle existed
> on disk. One made earlier does not count: cut a new one on the day of the
> prune, after the fetch, so it holds every remote branch you are about to
> delete. No `git push --delete` runs until that day's bundle exists and
> verifies.

## Order of operations (decided 2026-11-12)

**Transfer to `letsfederate` first, then merge to `main`.** The original order
in this file was merge first (§1), then move (§4). That order is reversed. The
sections below keep their numbers, but run them in this order:

1. **Fresh bundle** (above).
2. **§4 Transfer** `teamktown/fedmgr` → `letsfederate` (re-auth `gh` first,
   because the old token is dead). A transfer is a rename, not a push, so no
   workflow fires and nothing releases. The unmerged working branch moves
   with the repo.
3. **Re-point the local remote** to `letsfederate/fedmgr`. The private
   workbench stays where it is.
4. **§5 release-gating items, before any merge:** `NPM_TOKEN` and
   `RELEASE_PLEASE_TOKEN` in the new org, `@letsfederate` npm scope publish
   rights, branch protection and tag protection on `main`.
5. **§1 Fast-forward merge to `main`** and push. Since 2026-12 the release
   tooling is release-please, so this push publishes nothing. It opens the
   first **release PR**. Review its versions and changelogs, let CI go green
   on it, then merge it. That merge is the first release, and it comes from
   `letsfederate`, so its provenance matches `package.json`.
6. **§2–3 Branch triage and prune** can run before or after the transfer,
   because branches move with the repo. The one fixed rule: the working branch
   is deleted only after step 5 has landed it on `main`.

**Why merging on teamktown first does not work:** when this was decided
(2026-11-12), `release.yml` ran semantic-release on any push to `main`, so a
fast-forward on teamktown would have started the first npm publish from the
old org. Every package already declares `repository` as `letsfederate/fedmgr`
and publishes with `--provenance`. npm checks that URL against the repo the
OIDC token came from, so a teamktown publish would fail that check or attest
the wrong origin. Since the 2026-12 switch to release-please, a push to `main`
only opens a release PR, so the immediate publish risk is gone. Transfer
first is still the plan: the release PR, the tags and the first provenance
should all belong to `letsfederate/fedmgr`, not be created on teamktown and
carried across.

**Host note (2026-12-06):** the 2026-11-12 plan was to run the bundle, prune,
transfer and merge from the old vagrant VM before switching hosts. That did not
happen. The repo moved to ha5 first (rsync, 2026-12-06), so all of the above
now runs from ha5. Before the merge, ha5 must reproduce a green local test
run. It does as of 2026-12-06, but only with `npm ci --ignore-scripts` plus a
targeted rebuild, because ha5 has no C toolchain for the `pkcs11js` native
build.

## 0. Split out the personal workbench (before anything moves)

The repo stays two-tier: public `fedmgr` is the product **and** the turnkey
tour (clone → `deploy/lab/up.sh` → quickstart → VALID chain); personal
instrumentation lives in the **private sibling** `teamktown/fedmgr-workbench`.
Do this split *before* the org move so nothing personal rides along.

- [ ] **Move to the workbench** (private): Claude/session results & reports,
      plans and these migration working notes once executed, the
      "where did we leave off" status dashboard, and the assessment-protocol
      machinery (the `#scorecard-data` JSON pages that drive routine deep
      assessments).
- [ ] **Curate `docs/analysis/` — the one seam.** Finished, dated assessment
      HTML (house-style pages like the go-oidfed interop/PQC report) is
      *public product history* — it stays. Raw session output, scorecards, and
      protocol pages move private. Rule of thumb: if it reports on the
      *software*, it stays; if it reports on the *sessions*, it moves.
- [ ] **Sweep for stragglers** before flipping visibility:
      `git grep -il "scorecard-data\|session\|workbench" docs/ site/` and
      review anything personal-instrumentation-shaped.
- [ ] **`tools/docs-serve.mjs` stays public** — it's part of the tour
      (`npm run docs`), read-only, loopback-bound, its one dependency
      (`marked`, exact-pinned) provenance-verified and covered by the SSC gate.

## 1. Land the work on `main` (only after §4 and the §5 release-gating items)

All current work lives on `codex/refactor-docker-compose-for-trust-anchor-implementation`
— it must be **0 commits behind `main`** (a clean fast-forward). This is the
"great work"; it becomes `main`. The ahead count grows with every commit, so
count it on the day rather than trusting a number written here (it was 99 on
2026-11-12):

```bash
git rev-list --count origin/main..HEAD   # ahead: the commits that will land
git rev-list --count HEAD..origin/main   # behind: must be 0

# origin must already point at letsfederate/fedmgr (§4)
git checkout main
git merge --ff-only codex/refactor-docker-compose-for-trust-anchor-implementation
git push origin main     # release.yml opens the first release PR; merging THAT PR is the first npm publish.
```

Do **not** squash these commits — they are the provenance trail (each records
what was verified and how), which is load-bearing for a trust project.

## 2. Branch triage (assessed 2026-07-13, re-verified 2026-11-12)

Re-checked against the remote on 2026-11-12: 20 remote refs, and every verdict
below still holds. All 105 paths unique to `feat/uplift-tdd` are the old
monolith tree (`src/`, `scripts/`, `server.js`). That content was moved and
consolidated, not lost. Its commit messages still record the increment E/F
work, the HSM test fixes and the security remediation, so it gets a tag rather
than a plain delete. Pruning rewrites nothing: every merged commit stays
reachable from `main` with its SHA intact. **Before running §3, run
`git fetch --prune` and re-check this table**, because new branches may have
appeared since.

Ages relative to `main` (2025-10-21). "ahead/behind" = commits vs `main`.

| Branch | ahead | behind | Verdict | Why |
|---|---:|---:|---|---|
| `codex/refactor-docker-compose-for-trust-anchor-implementation` | 99 (on 2026-11-12; recount per §1) | 0 | **→ becomes `main`** | all current work; the merge above |
| `feat/uplift-tdd` | 17 | 0 | **archive as tag, delete** | original lineage of the increment/TDD work — its every "unique" file (fedmgr-cli, examples/lab, monolith Dockerfiles, validate-url.ts, the OIDF skill doc) was **renamed/moved/consolidated** by our restructure; content is superseded, not lost. Verified by tree-diff. |
| `feat-v0.8.1-improved-secrets` | 1 | 2 | **delete** | the 1 unique commit adds an **empty** `.vscode/mcp.json.example` — no content |
| `coderabbitai/docstrings/WAdH…` | 1 | 79 | **delete** | docstrings on `src/server/mcp-server.js` — the deleted monolith; file no longer exists |
| `feat-v0.8.0-uplift-oidcfed43-tdd-refactor` | 0 | 12 | delete | fully in `main` |
| `codex/*` (7 branches) | 0 | 6–49 | delete | fully in `main` (add-dotenv, mcp-instance, module-structure, remove-copy, service-mounts, setup-docs, loadregistry) |
| `cpdev-roobuilding`, `cpdev-roo-dockerbuild` | 0 | 83, 72 | delete | fully in `main` (early dev branches) |
| `feat-refactor-dockercompose-mcp` | 0 | 41 | delete | fully in `main` |
| `feat-update-to-oidc-server-mock-for-OP` | 0 | 60 | delete | fully in `main` |
| `v0.0.1-legacy-websocket-no-packaging` | 0 | 83 | **tag, then delete** | intentional version marker — preserve as an annotated tag |
| `v0.0.5-legacy-npm-compose-demo` | 0 | 45 | **tag, then delete** | intentional version marker — preserve as an annotated tag |

Net: keep `main`; **archive 4 as tags** (`feat/uplift-tdd`, the two `v0.0.*`
legacy markers, and — optionally — `feat-v0.8.0`); **delete the other ~14**.

## 3. Preserve-then-prune

Archive the branches worth remembering as annotated tags (immutable, cheap,
out of the branch list), then delete every merged/superseded branch.
**Prerequisite: a fresh, verified bundle from the same day (see the top of
this file).**

```bash
# Must list today's bundle and say "okay". If it doesn't, stop here.
git bundle verify ../fedmgr-full-history-$(date +%Y%m%d).bundle

# Archive lineage + version markers as annotated tags
git tag -a archive/uplift-tdd     origin/feat/uplift-tdd                     -m "Archived: original increment/TDD lineage (superseded by the 2026-07 restructure)"
git tag -a v0.0.1-legacy          origin/v0.0.1-legacy-websocket-no-packaging -m "Legacy: websocket, no packaging"
git tag -a v0.0.5-legacy          origin/v0.0.5-legacy-npm-compose-demo       -m "Legacy: npm compose demo"
git push origin --tags

# Delete the superseded remote branches (review this list before running)
for b in \
  feat/uplift-tdd feat-v0.8.1-improved-secrets \
  coderabbitai/docstrings/WAdHAkdJRhf0rybTQJUDDoS0a8wk \
  feat-v0.8.0-uplift-oidcfed43-tdd-refactor \
  codex/add-dotenv-config-to-fedmgr.js \
  codex/implement-mcp-instance-creation-in-setup-script \
  codex/refactor-fedmgr-module-structure \
  codex/remove-copy-instructions-from-dockerfiles \
  codex/update-docker-compose-for-service-mounts \
  codex/update-documentation-for-setup-script-requirements \
  codex/update-loadregistry-to-write-missing-file \
  cpdev-roobuilding cpdev-roo-dockerbuild \
  feat-refactor-dockercompose-mcp feat-update-to-oidc-server-mock-for-OP \
  v0.0.1-legacy-websocket-no-packaging v0.0.5-legacy-npm-compose-demo ; do
  git push origin --delete "$b"
done

# The working branch goes LAST and separately: only once §1 has landed it on main.
git merge-base --is-ancestor origin/codex/refactor-docker-compose-for-trust-anchor-implementation origin/main \
  && git push origin --delete codex/refactor-docker-compose-for-trust-anchor-implementation
```

Result: `main` + a handful of `archive/*` and `v*-legacy` tags. Clean.

## 4. The org move (runs before §1)

Two ways; pick by whether commit history matters (for a trust project, it does).

**Option A — GitHub transfer (decided 2026-11-12; keeps everything).**
Repo → Settings → *Transfer ownership* → `letsfederate`. GitHub moves history,
every branch and tag, issues, PRs, and sets up a redirect from the old URL. No
SHA changes, because the hosting URL is not part of a commit's identity. Then
locally: `git remote set-url origin https://github.com/letsfederate/fedmgr`.
Check afterward: Actions secrets, deploy keys, webhooks and collaborator
access do not reliably carry over (see §5). GHCR packages already pushed to
`ghcr.io/teamktown` stay there.

**Not a fork.** A fork leaves a permanent "forked from teamktown/fedmgr"
parent link, which needs GitHub support to detach. It also disables Actions by
default, leaves secrets, issues and PRs behind, and gives no redirect.

Note: none of the branch's commits are signed (checked 2026-11-12, at 99
commits; later ones are unsigned too), so authorship
rests on git metadata only. If you want signed commits, turn on SSH/GPG
signing before the first release from `letsfederate`. Do not re-sign the
existing commits, because that rewrites them.

**Option B — Fresh repo from the snapshot (clean slate, loses history).**
Create empty `letsfederate/fedmgr`, then from the tarball tree:
`git init && git add -A && git commit -m "chore: import fedmgr" && git push`.
Only choose this if you deliberately want to drop the branch's commit provenance —
the `.bundle` from the snapshot step still preserves it out-of-band.

Either way, the URL rewrite in manifests/docs is already done (commit
`teamktown → letsfederate`); the historical SSC reports intentionally keep the
old image labels as point-in-time records.

## 5. Post-move checklist

- [ ] **Branch protection on `main`** — apply every setting in
      [branching.md](branching.md) § Main branch protection.
- [ ] **Enable "automatically delete head branches"** (Settings → General).
- [ ] **Re-point CI secrets** in the new org: `NPM_TOKEN` (release),
      `GITHUB_TOKEN` scopes, `TMI_ISSUER`/`TMI_JWKS_URL`/`TMI_PRIV_JWE`
      (containers trustmark step), any GHCR access.
- [ ] **`RELEASE_PLEASE_TOKEN`** — a GitHub App or fine-grained token with
      contents + pull-requests write. Without it, release-please opens the
      release PR with `GITHUB_TOKEN`, GitHub runs no workflows on that PR, and
      required checks never report, so the release PR can't merge.
- [ ] **npm provenance** — packages publish with `--provenance`; the OIDC
      subject changes with the repo URL. Confirm the first release from the new
      org publishes and the provenance attests `letsfederate/fedmgr`.
- [ ] **GHCR image paths** — `containers.yml` uses
      `ghcr.io/${{ github.repository }}`, so images auto-move to
      `ghcr.io/letsfederate/fedmgr/*`; update any doc/compose that hardcodes the
      old path (none live remain; check `deploy/` and `packages/fedmgr/deploy/`).
- [ ] **Tag protection rule** (`@letsfederate/*`, the release-please tag
      format `@letsfederate/<pkg>@<version>`) so releases can't be hand-tampered.
- [ ] **First green PR** through the new flow to confirm required checks,
      squash-merge, and that the release PR appears, goes green and publishes
      on merge.
