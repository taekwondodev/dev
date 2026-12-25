---
name: dev-upgrade
description: Run local Pi fork-rebase and npm dependency upgrades, triage codebase impact and opportunities, and open a concise PR when green.
disable-model-invocation: true
---

# Dev Upgrade

Prepare a Pi fork-rebase (`vendor/pi`) and npm dependency upgrade locally, evaluate both breaking impact and simplification opportunities against `dev`, and publish a concise PR once verified green.

## 1. Prepare and verify locally

Run `npm run pi:update` from the main checkout unless the user asks to review an existing `.dev/upgrade/dossier.json` from the current run.

- If it reports nothing to upgrade, inform the user and stop.
- If rebase or install fails, inspect `.dev/upgrade/summary.md` and `.dev/upgrade/dossier.json`, report the failure, and stop.

## 2. Read the dossier

Read `.dev/upgrade/dossier.json` and every changelog or doc-diff artifact it references.

For runtime frameworks, type-checkers, linters, and formatters on a major, minor, or `0.x` minor bump without a local changelog artifact, check upstream release notes from their recorded repository or homepage URL when web access is available (note explicitly if unavailable). Skip release-note lookups for trivial patches or narrow single-purpose libraries unless breaking or failing.

## 3. Triage impact and opportunities

Evaluate every substantive upstream change from two angles against live `dev` code:

1. **Behavior and contract impact:** Checks failing or behavior, defaults, or types changing on code `dev` exercises, including edge cases tests may not cover.
2. **Workaround removal and better alternatives:** Upstream fixes, APIs, or lint rules that replace custom code, fork seams in `vendor/pi`, a recorded limit in [DEVELOPMENT.md](../../../docs/DEVELOPMENT.md), or a lint suppression in `dev`. Search by problem and concept across `src/`, `scripts/`, and root lint/format configs, not only by the new upstream symbol name.

Before proposing any adoption or refactor, check the relevant decision in [ARCHITECTURE.md](../../../docs/ARCHITECTURE.md#decision-records). If an ADR intentionally excludes that direction, classify it under `No action` and cite the ADR.

Classify every evaluated change into four buckets. Every entry in buckets 1 through 3 must cite real `file:line` paths in `dev`, current behavior, and concrete payoff against [ARCHITECTURE.md](../../../docs/ARCHITECTURE.md#use-cases):

1. **Adapt now:** Failing checks or behavioral/contract breaks affecting `dev` or fork seams.
2. **Simplify or remove workaround:** Upstream fix, API, or rule that lets `dev` or `vendor/pi` delete custom code, a fork seam, a recorded limit, or a lint suppression.
3. **High-value new capability:** New upstream feature with clear payoff for latency, reliability, security, static checks, or human time to an accepted result.
4. **No action:** Concise grouped summary of evaluated items and why they do not apply (unused platforms or integrations, marginal additions, or ADR-excluded directions).

## 4. Checkpoint, fix, and publish

Present the 4-bucket triage with actionable deltas only (newly added install scripts, `dev` audit findings, or new/worsened Pi audit findings) and wait for user confirmation before applying opportunistic changes or publishing.

- **Apply fixes or approved simplifications:** Check out the upgrade branch from `dossier.json` in a separate worktree (leave `.dev/upgrade/worktree` untouched). If Pi changed, rebase `vendor/pi` onto the target upstream tag, push the updated `dev` branch to `taekwondodev/pi`, and commit the updated `vendor/pi` submodule pointer on the upgrade branch. Run `npm run check`.
- **Publish PR (only when checks are green and approved):** Use the `pr` workflow (or `github-cli` directly) to push the upgrade branch and open a concise PR (~15 to 25 lines) against `main`, using the bump commit subject as title (updated if adaptations were added) and containing only:
  - Pi version change with changelog link and fork seam count (plus changed exports/native tools only when non-empty).
  - Compact dependency/override table when non-empty.
  - One-line verification summary (`<passed>/<total> checks passed`, Node version).
  - Actionable deltas only (omit empty audit/install-script rows).
  - 1 to 3 lines summarizing the semantic review outcome (adaptations applied, follow-up issues, or none affected).
  - Omit raw upstream doc diffs, `.d.ts` file lists, unfiltered changelogs, and unchanged boilerplate.
- Point the user to the post-merge steps in [docs/upgrade.md](../../../docs/upgrade.md).

Completion: every substantive change in the dossier is triaged with verified `file:line` and ADR grounding, user confirmation is respected before opportunistic edits or publishing, and any published PR is green and concise.
