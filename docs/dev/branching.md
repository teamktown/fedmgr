# Branching model & main protection

The rules for how work flows into `main` on **letsfederate/fedmgr**. The short
version: **semantic feature branches, PR into a protected `main`, and releases
happen when you merge the release PR.**

## How releases happen: the release PR

`.github/workflows/release.yml` runs on **push to `main`** and runs
[release-please](https://github.com/googleapis/release-please). It does not
publish on an ordinary merge. Instead it opens, or updates, one **release PR**
that bumps the versions and writes the changelogs for everything merged since
the last release. **Merging the release PR is the release:** release-please
tags each released package (`@letsfederate/<pkg>@<version>`), creates the
GitHub releases, and the workflow publishes those packages to npm with
provenance. Two consequences:

- Never push directly to `main`. Every change lands via a reviewed PR.
- **Conventional Commits are load-bearing**, not cosmetic — release-please
  reads commit types to decide the version bump. `fix:` → patch, `feat:` →
  minor, `feat!:`/`BREAKING CHANGE:` → major, and `chore:`/`docs:`/`test:`/
  `refactor:`/`ci:` → no release. Get the type wrong and you cut the wrong
  version (or none).

## Branch naming — semantic prefixes

One branch = one intent. Prefix by the Conventional Commit type it will
produce, so the branch name predicts the release:

| Prefix | For | Example |
|---|---|---|
| `feat/` | a new capability | `feat/openbao-keyprovider` |
| `fix/` | a bug fix | `fix/enrollment-origin-check` |
| `refactor/` | behavior-preserving restructure | `refactor/extract-oidf-signing` |
| `docs/` | docs only | `docs/deploy-k8s-guide` |
| `chore/` / `ci/` | tooling, deps, workflows | `chore/bump-node-24-2` |
| `test/` | tests only | `test/waypoint-http-oauth` |

Keep the scope in the slug (`feat/waypoint-<thing>`), lower-kebab-case, no
personal names or ticket-only slugs. A stranger should read the branch and know
what ships.

## The flow

```
main (protected)
  └─ feat/<thing>        # branch from latest main
       ├─ commits use Conventional Commits (feat:/fix:/…)
       ├─ push → open PR into main
       ├─ CI green (build, test, structure guards, SSC gate)
       ├─ review approved
       └─ squash-merge → main → release PR opened/updated
                                  └─ merge the release PR → tags + npm publish
```

- **Branch from the latest `main`.** Rebase onto `main` before opening the PR
  (or use the PR's "update branch"); a linear history keeps release-please's
  commit analysis unambiguous.
- **Squash-merge is the default.** One PR = one semantic commit on `main`. The
  squash commit's **title must be a Conventional Commit** — that title is what
  release-please reads.
- **Delete the branch on merge** (enable "automatically delete head branches"
  in repo settings). The work is in `main`; the branch is noise.

## Main branch protection (required settings)

Configure on `letsfederate/fedmgr` → Settings → Branches → `main`:

- **Require a pull request before merging** — 1+ approval; dismiss stale
  approvals on new commits.
- **Require status checks to pass** — mark `ci` (build + `npm test` + the
  repo-structure guards) and the container/SSC checks as required. The
  structure guards (`npm run test:structure`) encode the invariants — packages
  can't depend on services, no key material tracked, TLS lab intact — so a PR
  that breaks the architecture fails the gate, not review.
- **Require branches to be up to date before merging** — forces a rebase so the
  release fires against tested state.
- **Require linear history** — pairs with squash-merge; keeps changelogs clean.
- **Require signed commits** *(recommended for a trust project)* — we sign
  everything else; sign the history too.
- **Do not allow bypassing** — include administrators. Even the release
  automation changes `main` only through a PR (the release PR), never a
  direct push.
- **Restrict who can push** — nobody directly; PR-merge only.
- **Release PR checks need `RELEASE_PLEASE_TOKEN`.** GitHub runs no workflows
  on a PR opened with the default `GITHUB_TOKEN`, so the required checks would
  never report on the release PR. The workflow uses the `RELEASE_PLEASE_TOKEN`
  secret (a GitHub App or fine-grained token) when it is set.

Tags are created by release-please; a tag-protection rule
(`@letsfederate/*`) prevents manual tag tampering.

## Releases

You don't cut releases by hand, but you do decide when they happen. Merging a
`feat:`/`fix:` PR updates the open release PR; nothing publishes until you
merge that release PR. release-please then tags, writes the changelogs and the
workflow publishes to npm (libraries first, then the CLI; services ship as
container images via `containers.yml`, never npm). **Land docs/chore/test PRs
freely** (they don't produce a release), and **merge the release PR when you
want a release**. Batching capability PRs into one release is simply leaving
the release PR open while they land.

## Author identity

Commits are authored by **Chris Phillips** only — no `Co-Authored-By` or tool
trailers (this is enforced by convention and reviewed). See
[gotchas.md](gotchas.md).

## See also

- [gotchas.md](gotchas.md) — the hard guards (Docker ≠ host build, etc.)
- [running.md](running.md) — build / test / run
- [../operations-faq.md](../operations-faq.md) — symptom → cause → fix
- Root [`CONTRIBUTING.md`](../../CONTRIBUTING.md) — the contributor entry point
