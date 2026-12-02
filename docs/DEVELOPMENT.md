# Develop dev

Contributor guide for changing dev itself. Daily operation starts in [README](../README.md) and [Launcher](launcher.md). Dev source and npm dependencies belong in the installation checkout, not in projects where dev runs. [Private state maintenance](private-state.md) covers relocating and discarding dev's data.

## Setup

```bash
brew install shellcheck
cd ~/Developer/dev
npm ci
npm run lint
npm start
```

`npm start` and `npm run dev` work on this checkout; use `--cwd` to work elsewhere. [Maintenance](launcher.md#maintenance) links the `dev` command to the checkout.

TypeScript sources are strict and erasable and can run directly through Node type stripping (`DEV_NO_DIST=1`). By default the launcher auto-bundles entrypoints with `esbuild` into `.dev/dist/<hash>/`. `package.json` owns the Node minimum and pinned Effect version. On macOS, prefer the official statically linked nodejs.org binary over Homebrew's dynamically linked formula for faster launch times. Follow the [Effect reading rule](../AGENTS.md#learning-more-about-effect) before writing Effect code.

### Native addon

Dev's macOS native addon requires Xcode Command Line Tools (`xcode-select --install`) and a Node installation with `include/node/node_api.h` beside `bin/`. Cached binaries live in `.dev/native/` regardless of data-home overrides and build on first use. After fixing a compilation failure, restart dev: the running process caches its first build failure.

### Pi installation and declarations

Install Pi with the [pi.dev installer](https://pi.dev); an npm Pi installation is refused. Dev and its children load Pi directly from the managed `install/` release named in `current-version` (override with `DEV_PI_RELEASE`).

The ignored `node_modules/@earendil-works` link provides TypeScript declarations from that same release. Checks create it automatically; run `npm run types:pi` to refresh editor declarations without running checks. Restore missing declarations through the link rather than adding ambient types or a private Pi copy.

Before `npm install` or `npm uninstall`, remove `node_modules/@earendil-works` if present so npm cannot prune the linked Pi packages. (`npm run pi:update` clears its worktree's `node_modules` first.)

### Pi integration limits

Forking before the first user message can fail after a workspace handoff ([issue #98](https://github.com/taekwondodev/dev/issues/98)).

## Verification

Run targeted suites for the affected boundary (`node tests/run-checks.ts <suite>...`), `npm run check` for all local suites, or `node tests/run-checks.ts --all` to include `workspace:github`. Suite composition lives in [`tests/run-checks.ts`](../tests/run-checks.ts).

Key limits and conventions:

- On macOS, the runner points `TMPDIR` at a temporary RAM disk for speed, so checks prove behavior rather than on-disk crash durability.
- Tests use disposable storage and `tests/profile-fixture.ts` via `DEV_PROFILES`. Keep scripted models, injected resolvers, and fault controls in test composition roots, never in production code.
- `npm run lint` caches the native Clang result while C inputs and toolchain are unchanged; set `DEV_NO_LINT_CACHE=1` to force a rerun.
- `workspace:github` is the only suite that hits an external service (real read-only GitHub PR readback); run it when changing the GitHub reader or adapter.
- `web:check` launches Chrome on a disposable profile and skips browser claims if Chrome is absent (a skipped run is not browser proof).
- Run a single TUI probe with `python3 tests/workspace/run-workspace-pty-probes.py <name>` (`--list` shows names).

| Check                      | Scope                                                                             |
| -------------------------- | --------------------------------------------------------------------------------- |
| `npm run lint`             | ShellCheck, Clang `-Weverything -Werror` + analyzer, `tsc`, strict Effect, Oxlint |
| `npm run format:check`     | Formatting check (`npm run format` and `npm run lint:fix` mutate)                 |
| `npm run smoke`            | Launcher diagnostics, installer/upgrade cleanup, model-text internal terms        |
| `npm run cleanup:check`    | History quotas, fenced deletion, lock cleanup                                     |
| `npm run profile:check`    | Usage reports, timelines, private/export boundaries                               |
| `npm run workspace:check`  | Completion, authority, release, sweeps, headless Pi host flows                    |
| `npm run workspace:tui`    | Real Pi TUI probes under a pseudo-terminal                                        |
| `npm run workspace:github` | Live read-only GitHub PR evidence reader                                          |
| `npm run work:check`       | Compaction, native addon, dispatch, attempts, in-process scripted children        |
| `npm run web:check`        | URL policy, pinned fetch, extraction, Chrome owner and concurrent reads           |
| `npm run dev:probe`        | SDK runtime creation without a TUI                                                |

### Lint and policy rules

- [`scripts/code-policy.ts`](../scripts/code-policy.ts) rejects source comments in `src/` (except shebangs and comment-like literals) and enforces `dev/no-internal-terms` using the vocabulary in [`scripts/model-text-terms.ts`](../scripts/model-text-terms.ts). Because the lint rule tracks `const` only within a file, imported or computed strings follow the outward vocabulary by review; [`tests/model-text-check.ts`](../tests/model-text-check.ts) checks structured keys and interpolated enums (add new interpolated enums there).
- Type-aware rules live in `.oxlintrc-type-aware.json`; non-type-aware rules live in `.oxlintrc.json`. Explicit `void` only opts out of lint for intentional Promise detachment, not rejection handling.
- Preserve [ADR 0009](adr/0009-effect-boundary.md) when resolving lint diagnostics; do not rewrite working runtime boundaries for style alone.

## Upgrades

For the operator procedure, see [Upgrade](upgrade.md).

`scripts/upgrade.ts` owns upgrade execution and PR publication; `scripts/pi-upgrade.ts` owns Pi candidate resolution and contract comparison against `config.pi`. Key invariants when modifying upgrades:

- Switch `.dev/upgrade/worktree` in place rather than removing and recreating it so recorded workspace identity stays intact.
- Keep `scripts/maintain.ts finish-update` and its `--reinstalled` flag compatible: older pre-merge revisions invoke them in a fresh Node process after merging `main`.
- Coordination claims between `pi:update` and `npm run update` follow [ADR 0005](adr/0005-scoped-runtime-coordination.md#gates-and-identity).
- When a Pi API changes, verify session replacement (`tests/workspace/workspace-host-session-check.ts`), delegation (`tests/work/`), compaction (`tests/compaction-check.ts`), and profiler decoding (`profile:check` plus a live session).

### Pi contract pages

`scripts/pi-upgrade.ts` reads the following links directly from this file and compares their shipped copies. Keep this list here. Online `main` pages are discovery references; the installed package is authoritative for the release in use.

- [README](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/README.md)
- [Packages](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/packages.md)
- [Skills](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/skills.md)
- [Settings](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/settings.md)
- [Extensions](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/extensions.md)
- [SDK](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/sdk.md)
- [RPC](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/rpc.md)
- [Session format](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/session-format.md)
- [Compaction](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/compaction.md)
- [Codemode](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/codemode.md)
- [Security](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/security.md)
