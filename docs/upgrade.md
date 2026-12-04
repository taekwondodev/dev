# Upgrades

Operator procedure for upgrading Pi (`package.json` `config.pi`) and npm dependencies via `scripts/upgrade.ts` and `scripts/maintain.ts`.

## Run an upgrade

1. Run `npm run pi:update` from the main checkout (requires authenticated `gh` with PR rights on `taekwondodev/dev`; runs beside open sessions in `.dev/upgrade/worktree`).
2. Review the opened PR and `.dev/upgrade/report.md`:
   - Breaking major versions, Pi changelog entries, and changed Pi contract docs/declarations.
   - `npm audit` findings and packages whose install scripts were skipped by `--ignore-scripts`.
   - Any failing check suites.
3. If fixes are needed, push them to the upgrade branch, then re-run `npm run pi:update` to refresh the PR report and confirm every check passes before merging.
4. Merge the PR on GitHub, stop open dev sessions, and run `npm run update` (or `dev update`) to fast-forward `main`, reinstall deps, clean up `.dev/upgrade/`, and run `pi update --all`.
5. After a Pi upgrade, run a short live `dev` session and `npm run profile` to verify real session decoding.
