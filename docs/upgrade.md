# Upgrades

Operator procedure for upgrading Pi (`package.json` `config.pi`) and npm dependencies via `scripts/upgrade.ts`, `scripts/maintain.ts`, and the project-local `upgrade` skill.

## Run an upgrade

1. Run the project-local `upgrade` skill (or run `npm run pi:update` directly from the main checkout).
   - `npm run pi:update` runs locally beside open `dev` or `agy` sessions in `.dev/upgrade/worktree` (detached `HEAD`), caches the candidate Pi release in `.dev/upgrade/pi/<version>/`, runs `tests/run-checks.ts --all`, commits the bump on a local branch `chore/upgrade-YYYY-MM-DD`, and writes the dossier in `.dev/upgrade/` (`summary.md`, `dossier.json`, `pi-changelog.md`, `pi-docs.diff`, `npm-changelogs/`, `checks.json`). It does not push or open a PR.
2. Review the upgrade impact and opportunities via the `upgrade` skill against `dev`'s codebase (adaptations needed, removable workarounds, high-value new capabilities, and actionable deltas).
3. If fixes or simplifications are needed, check out the local `chore/upgrade-*` branch in a normal worktree, apply and verify them, then open a concise PR once green.
4. Merge the PR on GitHub, stop open `dev` sessions, and run `npm run update` (or `dev update`) to fast-forward `main`, reinstall deps, clean up `.dev/upgrade/`, and run `pi update --all`.
5. After a Pi upgrade, run a short live `dev` session and `npm run profile` to verify real session decoding.
