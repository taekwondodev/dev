---
name: upgrade
description: Run local Pi and npm dependency upgrades, triage codebase impact and opportunities, and open a concise PR when green.
disable-model-invocation: true
---

# Upgrade

Prepare a Pi and npm dependency upgrade locally, evaluate both breaking impact and simplification opportunities against `dev`, and publish a concise PR only once verified green.

## 1. Prepare and verify locally

Run `npm run pi:update` from the main checkout (skip only when the user asks to review an existing `.dev/upgrade/dossier.json` from the current run).

- If it prints `Nothing to upgrade`, report that `main` is already up to date and stop.
- If install fails, inspect `.dev/upgrade/summary.md` and `.dev/upgrade/dossier.json`, report the failure, and stop before creating a branch or PR.
- On success (`green` or `red`), `npm run pi:update` creates a local `chore/upgrade-YYYY-MM-DD` branch with `.dev/upgrade/worktree` left detached and writes the dossier in `.dev/upgrade/`.

## 2. Read the dossier

Read these local artifacts when present:

- `.dev/upgrade/dossier.json` and `.dev/upgrade/summary.md` (status, branch, versions, surfaces, check failures, and audit/install-script deltas)
- `.dev/upgrade/pi-changelog.md` (full unfiltered Pi changelog for the upgraded range)
- `.dev/upgrade/pi-docs.diff` (diffs of changed Pi contract pages)
- `.dev/upgrade/npm-changelogs/*` (extracted changelog excerpts for changed npm packages)

For high-leverage npm packages (`effect`, `@effect/*`, `typescript`, `oxlint`, `oxlint-tsgolint`, `oxfmt`) whose `changelogPath` is `null` on a major, minor, or `0.x` minor bump, check upstream release notes via their `repository` or `homepage` URL when web access is available; note explicitly if unavailable. Skip deep release-note lookups for trivial patches or narrow-surface packages (`@types/node`, `esbuild`, `linkedom`, `@mozilla/readability`) unless breaking or failing.

## 3. Triage impact and opportunities against `dev`

Evaluate every substantive upstream change from two angles:

1. **Behavior and contract impact:** Does it break checks or change behavior, defaults, or types that `dev` exercises, including edge cases tests may not cover?
2. **Workaround removal and better alternatives:** Does an upstream fix, new API, or new lint rule replace custom code, a recorded limitation, or a lint suppression that `dev` maintains today? Search by **problem and concept**, not only by the new upstream symbol name:
   - Inspect Pi integration boundaries (`src/core/pi-runtime.ts`, `src/launcher/`, `src/work/`, `src/web/`) and recorded limitations in [DEVELOPMENT.md](../../../docs/DEVELOPMENT.md).
   - Inspect linter/formatter configs (`.oxlintrc.json`, `.oxlintrc-type-aware.json`, `.oxfmtrc.json`) and in-repo `oxlint-disable` directives when `oxlint`, `oxlint-tsgolint`, or `oxfmt` changes.
   - Check [ARCHITECTURE.md](../../../docs/ARCHITECTURE.md#decision-records) before proposing any adoption or refactor: if an ADR intentionally rejects that direction, classify it under `No action` and cite the ADR.

Classify every evaluated change into exactly four buckets. Every entry in buckets 1 through 3 must cite real `file:line` paths in `dev`, current behavior, and the concrete change; do not propose speculative refactors without measurable benefit against `dev`'s goals in [ARCHITECTURE.md](../../../docs/ARCHITECTURE.md#use-cases).

1. **Adapt now:** Failing checks or behavioral/contract breaks affecting `dev`.
2. **Simplify or remove workaround:** Upstream fix, API, or rule that lets `dev` delete custom code, a recorded limit, or a lint suppression.
3. **High-value new capability:** New upstream feature with clear, concrete payoff for human time to accepted result, latency, reliability, security, or static checks.
4. **No action:** Concise grouped summary of evaluated items and why they do not apply (for example unused features like MCP, Windows, or llama, marginal additions, or ADR-excluded directions).

## 4. Checkpoint, fix, and publish

Present the 4-bucket triage together with actionable deltas (only newly added install scripts, `dev` audit findings, or new/worsened Pi audit findings; omit unchanged background noise) and pause for user confirmation before applying opportunistic changes or publishing.

- **If fixes or approved simplifications are needed:** Check out the local `chore/upgrade-*` branch in a separate normal worktree (never edit inside `.dev/upgrade/worktree`). Apply the changes, re-run verification with `DEV_PI_RELEASE=<pi.candidateReleasePath>` from `dossier.json` whenever Pi changed, and confirm `npm run lint`, `npm run format:check`, and `npm run check` pass.
- **Publish PR (only when checks are green and user approved):** Use the `pr` and `github-cli` skills to push `chore/upgrade-*` and open a concise PR (~15 to 25 lines) against `main`:
  - **Title:** `chore: upgrade Pi <to> and <N> dependencies` (omit unchanged parts).
  - **Body:**
    - Pi `from -> to` with link to `pi.changelogUrl` (when changed), plus `Pi surfaces` only if exports or native tools changed.
    - Compact dependency table (`Package | Section | From | To | Breaking`) when dependencies or overrides changed.
    - One-line verification result (`<passed>/<total> checks passed, Node <version>`).
    - Actionable deltas only (new install scripts, `dev` audit findings, new/worsened Pi audit findings; omit empty rows).
    - Short semantic review outcome (1 to 3 lines: adaptations applied, follow-up issues, or no workarounds/opportunities affected).
    - Never paste raw Pi doc diffs, `.d.ts` file lists, unfiltered changelogs, or unchanged install-script/audit boilerplate into the PR body.
- After publishing, remind the user to run `npm run update` after merging (and a short live `dev` session plus `npm run profile` after a Pi upgrade).

Completion: `npm run pi:update` has been evaluated against live `dev` code and ADRs, every proposed action cites verified `file:line` evidence, and any published PR is green and concise.
