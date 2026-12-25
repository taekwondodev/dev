---
name: dev-upgrade
description: Run local Pi fork-rebase and npm dependency upgrades, triage codebase impact and opportunities, rebase vendor/pi when approved, and open a concise PR when green.
disable-model-invocation: true
---

# Dev Upgrade

Prepare a Pi fork-rebase (`vendor/pi`) and npm dependency upgrade locally, evaluate breaking impact and simplification opportunities against `dev` and the fork seam stack, apply approved fork/dev updates, and publish a concise PR once verified green.

## 1. Prepare and verify locally

Run `npm run pi:update` from the main checkout unless the user asks to review an existing `.dev/upgrade/dossier.json` from the current run. The command is strictly local: it tests the rebased Pi candidate in `.dev/upgrade/pi/<version>` and creates a local `chore/upgrade-...` branch with `package.json` / `package-lock.json` bumps, without modifying `vendor/pi` or pushing to any remote.

- If it reports nothing to upgrade, inform the user and stop.
- If the staged fork rebase fails with conflicts, inspect `.dev/upgrade/summary.md`, `.dev/upgrade/dossier.json`, and `git -C vendor/pi log --oneline v<from>..HEAD`. Report which seam commit conflicted with `v<to>` and wait for user approval before resolving the rebase on `taekwondodev/pi`.
- If `npm update` fails, inspect `.dev/upgrade/summary.md` and `.dev/upgrade/dossier.json`, report the failure, and stop.

## 2. Read the dossier

Read `.dev/upgrade/dossier.json` and every changelog or doc-diff artifact it references.

For runtime frameworks, type-checkers, linters, and formatters on a major, minor, or `0.x` minor bump without a local changelog artifact, check upstream release notes from their recorded repository or homepage URL when web access is available (note explicitly if unavailable). Skip release-note lookups for trivial patches or narrow single-purpose libraries unless breaking or failing.

## 3. Triage impact and opportunities

Evaluate every substantive upstream change from two angles against live `dev` code and the `vendor/pi` seam stack (`git -C vendor/pi log --oneline v<from>..HEAD`):

1. **Behavior and contract impact:** Checks failing or behavior, defaults, or types changing on code `dev` exercises, including edge cases tests may not cover.
2. **Workaround removal and better alternatives:** Upstream fixes, APIs, or lint rules that replace custom code, a fork seam commit in `vendor/pi`, a recorded limit in [DEVELOPMENT.md](../../../docs/DEVELOPMENT.md), or a lint suppression in `dev`. Search by problem and concept across `src/`, `scripts/`, `vendor/pi` seams, and root lint/format configs, not only by the new upstream symbol name.

Before proposing any adoption or refactor, check the relevant decision in [ARCHITECTURE.md](../../../docs/ARCHITECTURE.md#decision-records) (including [ADR 0013](../../../docs/adr/0013-pi-fork-and-unified-bundle.md) for fork seam boundaries). If an ADR intentionally excludes that direction, classify it under `No action` and cite the ADR.

Classify every evaluated change into four buckets. Every entry in buckets 1 through 3 must cite real `file:line` paths in `dev` or `vendor/pi`, current behavior, and concrete payoff against [ARCHITECTURE.md](../../../docs/ARCHITECTURE.md#use-cases):

1. **Adapt now:** Failing checks or behavioral/contract breaks affecting `dev` or fork seams.
2. **Simplify or remove workaround:** Upstream fix, API, or rule that lets `dev` delete custom code, a recorded limit, or a lint suppression, or lets `vendor/pi` drop a fork seam commit during rebase.
3. **High-value new capability:** New upstream feature with clear payoff for latency, reliability, security, static checks, or human time to an accepted result.
4. **No action:** Concise grouped summary of evaluated items and why they do not apply (unused platforms or integrations, marginal additions, or ADR-excluded directions).

## 4. Checkpoint, rebase fork, and publish

Present the 4-bucket triage with actionable deltas only (newly added install scripts, `dev` audit findings, new/worsened Pi audit findings, and the exact `vendor/pi` seam commits to rebase, adapt, or drop). Wait for explicit user confirmation before pushing to `taekwondodev/pi`, applying opportunistic edits, or opening a PR.

- **When Pi changed (`pins.from !== pins.to`) and approved:**
  1. Rebase `taekwondodev/pi` branch `dev` onto `v<to>` in a clean fork checkout (respecting `vendor/pi/AGENTS.override.md`): fetch `upstream` (`https://github.com/earendil-works/pi.git`) tags, run `git rebase --onto v<to> v<from>` (dropping or updating only approved seam commits), and push with `git push --force-with-lease origin dev`. Update mirror branch `main` only when requested (`git push origin upstream/main:refs/heads/main`).
  2. Check out the `chore/upgrade-...` branch from `dossier.json` in a separate worktree (leave `.dev/upgrade/worktree` untouched). Update the `vendor/pi` submodule pointer to the pushed `taekwondodev/pi@dev` commit, bootstrap and build (`git submodule update --init --recursive -- vendor/pi && npm --prefix vendor/pi ci --ignore-scripts && npm --prefix vendor/pi run hydrate:model-data && npm run build-pi`), apply any approved `dev` adaptations, commit the submodule bump and adaptations, and run `npm run check` without `DEV_PI_RELEASE`.
- **When only npm dependencies changed (`pins.from === pins.to`):**
  - Skip the fork rebase. If fixes or approved simplifications are needed, check out the `chore/upgrade-...` branch in a separate worktree (leave `.dev/upgrade/worktree` untouched), apply the changes, and run `DEV_PI_RELEASE=<main-checkout>/vendor/pi npm run check`.
- **Publish PR (only when checks are green and approved):** Use the `pr` workflow (or `github-cli` directly) to push the upgrade branch and open a concise PR (~15 to 25 lines) against `main`, using the bump commit subject as title (updated if adaptations were added) and containing only:
  - Pi version change with changelog link, `taekwondodev/pi@dev` commit SHA, and fork seam count (plus changed exports/native tools only when non-empty).
  - Compact dependency/override table when non-empty.
  - One-line verification summary (`<passed>/<total> checks passed`, Node version).
  - Actionable deltas only (omit empty audit/install-script rows).
  - 1 to 3 lines summarizing the semantic review outcome (adaptations applied, dropped seams, follow-up issues, or none affected).
  - Omit raw upstream doc diffs, `.d.ts` file lists, unfiltered changelogs, and unchanged boilerplate.
- Point the user to the post-merge steps (`dev update`) in [docs/upgrade.md](../../../docs/upgrade.md).

Completion: every substantive change in the dossier is triaged with verified `file:line` and ADR grounding, user confirmation gates every fork push, edit, and PR, any Pi bump commits the rebased `vendor/pi` submodule pointer verified by `npm run check`, and any published PR is green and concise.
