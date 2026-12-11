# Develop dev

Dev source and npm dependencies belong in the installation checkout, not in projects where dev runs. Scripts and check suites are defined in [package.json](../package.json) and [run-checks.ts](../tests/run-checks.ts).

## Setup and environment gotchas

```bash
brew install shellcheck
cd ~/Developer/dev
npm ci
npm run build
npm run lint
npm start
```

- On macOS, prefer the official statically linked nodejs.org binary over Homebrew's dynamically linked formula for faster launch times.
- Native addon requires Xcode Command Line Tools (`xcode-select --install`) and Node headers (`include/node/node_api.h`). Run `npm run build-addon` after editing `src/native/*`, `npm run build-dist` after editing `src/**/*.ts`, or `npm run build` for both (`npm run setup`, `npm run update`, and `npm run check` run both automatically).
- Before `npm install` or `npm uninstall`, remove `node_modules/@earendil-works` if present so npm cannot prune the linked Pi packages.
- Known Pi limit: forking before the first user message can fail after a workspace handoff ([#98](https://github.com/taekwondodev/dev/issues/98)).

## Verification caveats

- On macOS, `tests/run-checks.ts` points `TMPDIR` at a temporary RAM disk for speed; checks prove behavior, not on-disk crash durability.
- Set `DEV_NO_LINT_CACHE=1` to bypass the native Clang lint cache.
- `workspace:github` is the only suite hitting an external service (real read-only GitHub PR readback); run it when changing the GitHub reader or adapter (`node tests/run-checks.ts --all`).
- `web:check` skips browser claims if Chrome is absent; a skipped run is not browser proof.
- `orb:check` uses stand-ins, not a live cloud; verify the hidden `dev orb setup` password prompt at a real terminal, and live orbit/SSH behavior on DevStack with owner permission.
- Run a single PTY probe with `python3 tests/workspace/run-workspace-pty-probes.py <name>` (`--list` shows names).
- Keep scripted models, injected resolvers, and fault controls in test composition roots, never in production code.
- Explicit `void` only opts out of floating-promise lint for intentional detachment, not rejection handling. Preserve [ADR 0009](adr/0009-effect-boundary.md) when resolving lint diagnostics.

## Upgrade invariants

- Switch `.dev/upgrade/worktree` in place rather than removing and recreating it so recorded workspace identity stays intact.
- Keep `scripts/maintain.ts finish-update` and its `--reinstalled` flag compatible: older pre-merge revisions invoke them in a fresh Node process after merging `main`.
- When a Pi API changes, verify session replacement (`workspace:check`), delegation (`work:check`), compaction (`work:check`), and profiler decoding (`profile:check` plus a live session).
