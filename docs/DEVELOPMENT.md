# Develop dev

Scripts and check suites live in [package.json](../package.json) and [run-checks.ts](../tests/run-checks.ts).

## Environment gotchas

- Native addon requires Xcode Command Line Tools (`xcode-select --install`) and Node headers (`include/node/node_api.h`); shell lint requires `shellcheck`.
- On macOS, prefer the official statically linked nodejs.org binary over Homebrew's dynamically linked formula for faster launch times.
- Default VM sandboxing resolves `teca` from `TECA_BIN` (must be an absolute path), `.dev/bin/teca` (managed by `install.sh` and `dev update` via `gh`), or `PATH`; to test a local `teca` build without replacing the managed binary, run `TECA_BIN="$(~/Developer/teca/scripts/build.sh)" dev`. Verify VM readiness with `npm run setup` or `dev --diagnostics`, or opt out with `--yolo` / `DEV_YOLO=1`.
- Bootstrap or repair the Pi fork submodule (`vendor/dev-foundation`, [taekwondodev/dev-foundation](https://github.com/taekwondodev/dev-foundation)) with `git submodule update --init --recursive && npm --prefix vendor/dev-foundation ci --ignore-scripts && npm --prefix vendor/dev-foundation run hydrate:model-data && npm run build-pi`.
- `npm run build-pi` filters model catalogs to `DEFAULT_PI_PROVIDERS` in `scripts/build-pi.ts` (override with `DEV_PI_PROVIDERS=<list>` or `DEV_PI_PROVIDERS=all`); `npm run types:pi` updates `.dev/pi-release` for TypeScript and lint checks (respecting `DEV_PI_RELEASE`).
- Known Pi limit: forking before the first user message can fail after a workspace handoff ([#98](https://github.com/taekwondodev/dev/issues/98)).

## Verification caveats

- On macOS, `tests/run-checks.ts` points `TMPDIR` at a RAM disk for speed; checks prove behavior, not power-loss durability.
- `npm run lint` already runs `tsc --noEmit` (`typecheck`), and `npm run check` already includes both `lint` and `format:check`; do not chain them sequentially.
- Set `DEV_NO_LINT_CACHE=1` to bypass the native Clang lint cache.
- `tests/teca-sandbox-check.ts` runs inside `npm run smoke` and `npm run check` against an in-process mock RPC server and requires no live VM. `web:check` skips browser claims when Chrome is absent.
- Run a single PTY probe with `python3 tests/workspace/run-workspace-pty-probes.py <name>` (`--list` shows names).
- Keep scripted models, injected resolvers, and fault controls in test composition roots, never in `src/`.
- Explicit `void` only opts out of floating-promise lint for intentional detachment, not rejection handling.
- After a Pi upgrade, verify session replacement (`workspace:check`), delegation and compaction (`work:check`), and profiler decoding (`profile:check` plus a live session).
