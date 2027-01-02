---
name: dev-upgrade
description: Upgrade vendor/dev-foundation and npm dependencies locally, triage impact and opportunities, and publish a concise PR when approved.
disable-model-invocation: true
---

# Dev Upgrade

Prepare a Pi fork-rebase (`vendor/dev-foundation`) and npm dependency upgrade locally, triage impact and simplification opportunities against `dev` and the fork commit stack, apply approved updates, and publish a concise PR once green.

## 1. Prepare and verify locally

Run `npm run pi:update` from the main checkout unless reviewing an existing `.dev/upgrade/dossier.json` from the current run. The command stays strictly local and leaves `vendor/dev-foundation` untouched.

- If nothing needs upgrading, inform the user and stop.
- If the staged fork rebase conflicts, inspect `.dev/upgrade/summary.md`, `.dev/upgrade/dossier.json`, and `git -C vendor/dev-foundation log --oneline v<from>..HEAD`. Report which fork commit conflicted with `v<to>` and wait for user approval before resolving on `taekwondodev/dev-foundation`.
- If `npm update` fails, inspect `.dev/upgrade/summary.md` and `.dev/upgrade/dossier.json`, report the failure, and stop.

## 2. Read the dossier

Read `.dev/upgrade/dossier.json` and every changelog or doc-diff artifact it references.

For runtime frameworks, type-checkers, linters, and formatters on a major, minor, or `0.x` minor bump without a local changelog artifact, check upstream release notes from their recorded repository or homepage URL when web access is available (note explicitly if unavailable). Skip release-note lookups for trivial patches or narrow single-purpose libraries unless breaking or failing.

## 3. Triage impact and opportunities

Evaluate every substantive upstream change from two angles against live `dev` code and the `vendor/dev-foundation` fork stack (`git -C vendor/dev-foundation log --oneline v<from>..HEAD`):

1. **Behavior and contract impact:** Checks failing or behavior, defaults, or types changing on code `dev` exercises, including edge cases tests may not cover.
2. **Workaround removal and better alternatives:** Upstream fixes, APIs, or lint rules that replace custom code, a `vendor/dev-foundation` fork commit, a recorded limit in [DEVELOPMENT.md](../../../docs/DEVELOPMENT.md), or a lint suppression in `dev`. Search by problem and concept across `src/`, `scripts/`, `vendor/dev-foundation`, and root lint/format configs, not only by the new upstream symbol name.

Before proposing any adoption or refactor, check [ARCHITECTURE.md](../../../docs/ARCHITECTURE.md#decision-records). If an ADR excludes that direction, classify it under `No action` and cite the ADR.

Classify every evaluated change into four buckets. Every entry in buckets 1 through 3 must cite real `file:line` paths in `dev` or `vendor/dev-foundation`, current behavior, and concrete payoff against [ARCHITECTURE.md](../../../docs/ARCHITECTURE.md#use-cases):

1. **Adapt now:** Failing checks or behavioral/contract breaks affecting `dev` or fork commits.
2. **Simplify or remove workaround:** Upstream fix, API, or rule that lets `dev` delete custom code, a recorded limit, or a lint suppression, or lets `vendor/dev-foundation` drop a fork commit during rebase.
3. **High-value new capability:** New upstream feature with clear payoff for latency, reliability, security, static checks, or human time to an accepted result.
4. **No action:** Concise grouped summary of evaluated items and why they do not apply (unused platforms or integrations, marginal additions, or ADR-excluded directions).

## 4. Checkpoint, apply, and publish

Present the 4-bucket triage with actionable deltas only (newly added install scripts, `dev` audit findings, new/worsened Pi audit findings, and the `vendor/dev-foundation` fork commits to rebase, adapt, or drop). Wait for explicit user confirmation before pushing to `taekwondodev/dev-foundation`, applying edits, or opening a PR.

When applying changes to the `chore/upgrade-...` branch from `dossier.json`, check it out in a separate worktree and leave `.dev/upgrade/worktree` untouched:

- **Pi changed (`pins.from !== pins.to`):**
  1. Rebase `taekwondodev/dev-foundation` `dev` onto `v<to>` per `vendor/dev-foundation/AGENTS.override.md` (applying only approved fork edits or drops) and push with `git push --force-with-lease origin dev`. Update mirror `main` only if requested.
  2. Point `vendor/dev-foundation` on the upgrade branch to the pushed `taekwondodev/dev-foundation@dev` commit, bootstrap and build `vendor/dev-foundation` per [DEVELOPMENT.md](../../../docs/DEVELOPMENT.md), apply approved `dev` adaptations, commit, and run `npm run check` without `DEV_PI_RELEASE`.
- **npm dependencies only (`pins.from === pins.to`):**
  - Skip the fork rebase; if edits were approved, apply them on the upgrade branch and run `DEV_PI_RELEASE=<main-checkout>/vendor/dev-foundation npm run check`.
- **Publish PR (only when checks are green and approved):** Use the `pr` workflow (or `github-cli` directly) to push the upgrade branch and open a concise PR (~15 to 25 lines) against `main`, using the bump commit subject as title (updated if adaptations were added) and containing only:
  - Pi version change with changelog link, `taekwondodev/dev-foundation@dev` SHA, and fork commit count (plus changed exports/native tools only when non-empty).
  - Compact dependency/override table when non-empty.
  - One-line verification summary (`<passed>/<total> checks passed`, Node version).
  - Actionable deltas only (omit empty audit/install-script rows).
  - 1 to 3 lines summarizing the semantic review outcome (adaptations applied, dropped seams, follow-up issues, or none affected).
  - Omit raw upstream doc diffs, `.d.ts` file lists, unfiltered changelogs, and unchanged boilerplate.
- Point the user to post-merge `dev update` in [docs/upgrade.md](../../../docs/upgrade.md).

Completion: every substantive change in the dossier is triaged with verified `file:line` and ADR grounding, user confirmation gates every fork push, edit, and PR, any Pi bump commits the rebased `vendor/dev-foundation` pointer verified by `npm run check`, and any published PR is green and concise.
