# Upgrades

Operator procedure for upgrading the `vendor/pi` fork submodule (`package.json` `config.pi`) and npm dependencies via `scripts/upgrade.ts`, `scripts/maintain.ts`, and the project-local `dev-upgrade` skill.

## Run an upgrade

1. Invoke the project-local `dev-upgrade` skill from the main checkout (or run `npm run pi:update` directly). The command is local-only: it stages a rebased candidate of `vendor/pi` in `.dev/upgrade/pi/<version>`, builds its `dev-bundle`, runs all checks in `.dev/upgrade/worktree`, and writes `.dev/upgrade/` beside open sessions without modifying `vendor/pi`, pushing, or opening a PR.
2. Review the skill's 4-bucket impact and opportunity triage, then confirm any seam edits or drops, the fork rebase and `git push --force-with-lease origin dev` on `taekwondodev/pi`, and the `vendor/pi` submodule bump on the `dev` PR branch.
3. Merge the green PR on GitHub, stop open `dev` sessions, and run `dev update` (or `dev upgrade`) to fast-forward `main`, sync `vendor/pi`, reinstall deps, hydrate model data, rebuild native/dist/Pi bundles, clean up `.dev/upgrade/`, and update installed Pi packages (`skills`, `pi-claude-bridge`) via `scripts/pi-packages.ts`.
4. After a Pi upgrade, run a short live `dev` session and `npm run profile` to verify real session decoding.
