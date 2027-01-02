# Upgrades

Operator procedure for upgrading the Pi fork submodule `vendor/dev-foundation` ([taekwondodev/dev-foundation](https://github.com/taekwondodev/dev-foundation), pinned via `package.json` `config.pi`) and npm dependencies with the project-local [dev-upgrade](../.agents/skills/dev-upgrade/SKILL.md) skill, `scripts/upgrade.ts`, and `scripts/maintain.ts`.

## Run an upgrade

1. Invoke the `dev-upgrade` skill from the main checkout (or run `npm run pi:update` directly for a local-only candidate check beside open sessions without modifying `vendor/dev-foundation`, pushing, or opening a PR).
2. Review the skill's triage and approve any fork rebase, commit changes, simplifications, and PR publication.
3. Merge the green PR on GitHub, stop open `dev` sessions, and run `dev update` (or `dev upgrade`) to pull `main`, sync `vendor/dev-foundation`, rebuild bundles, clean up `.dev/upgrade/`, update Pi packages, and update managed `teca` from the latest GitHub Release.
4. After a Pi fork upgrade, run a short live `dev` session and `npm run profile` to verify real session decoding.
