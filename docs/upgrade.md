# Upgrades

Operator procedure for upgrading Pi (`package.json` `config.pi`) and npm dependencies via `scripts/upgrade.ts`, `scripts/maintain.ts`, and the project-local `dev-upgrade` skill.

## Run an upgrade

1. Invoke the project-local `dev-upgrade` skill from the main checkout (or run `npm run pi:update` directly to prepare the local upgrade branch and `.dev/upgrade/` dossier beside open sessions without pushing or opening a PR).
2. Review the skill's impact and opportunity triage and confirm any fixes, simplifications, and PR publication.
3. Merge the green PR on GitHub, stop open `dev` sessions, and run `npm run update` (or `dev update`) to fast-forward `main`, reinstall deps, clean up `.dev/upgrade/`, and run `pi update --all`.
4. After a Pi upgrade, run a short live `dev` session and `npm run profile` to verify real session decoding.
