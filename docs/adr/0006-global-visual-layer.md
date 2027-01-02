# ADR 0006: Integrate the visual layer inside dev (`src/ui/`), tuned to Ghostty

- **In-dev visual layer over separate global extension repos:** Pi UI presentation (header, footer HUD, live work list, transcript renderers, Hush presentation, and terminal title) lives inside `dev` under `src/ui/` rather than in four separate `~/.pi/agent/git/` extension packages ([#487](https://github.com/taekwondodev/dev/issues/487)). Keeping presentation in the same repository and type-check boundary eliminates multi-repo payload drift, surfaces Pi-upgrade incompatibilities in `npm run check` and `npm run pi:update`, and avoids per-extension `jiti` transpilation at cold startup. It continues to target Ghostty/Rex on macOS with JetBrainsMono Nerd Font Mono private-use glyphs and Kitty graphics without cross-terminal fallbacks.
- **One-way domain boundary (`ui -> domains`, lazy TUI-only chunk):** `scripts/code-policy.ts` enforces that `src/ui/` may import typed domain contracts from `core`, `work`, `workspace`, and `web`, while those domains never import `ui`. `src/ui/` is loaded via dynamic `import()` only when creating a lead session so `--help`, `dev workspace`, `cleanup-runtime`, `--diagnostics`, and delegated child sessions pay zero UI bundle cost (`tests/launcher-cache-check.ts`). Presentation consumes structured typed facts, never parsed model text.
- **Owner-only facts:** Recorded as custom session entries (`dev/profile`, `dev/mode`, `dev/workspace-refusal`, `dev/teca-hint`) rather than filtered display messages so they stay out of both model context and compaction.
- **Unified terminal status (`OSC 7501` + `OSC 0`) in `LeadProgramStatus`:** Reporting `working` while outcome delivery will resume a resting lead is an execution fact ([#319](https://github.com/taekwondodev/dev/issues/319)). `src/core/program-status.ts` owns both `OSC 7501` (`setProgramStatus`) and `OSC 0` (`setTitle`) from the same resting-state observation, eliminating settlement-to-delivery title flashes, Pi startup title clobbering, and duplicated Git root inspection.
- **Hush hot-path rendering, zero idle wakeups, and cached TUI adapters (`src/ui/hush/`):** The Hush working scene uses exact scanline-span SDF rasterization (`src/ui/hush/scene/paint-canvas.ts`, `src/ui/hush/scene/paint.ts`, `src/ui/hush/scene/backlit.ts`), defers animation timers until the widget actually renders (`0` idle wakeups), applies low-resource tick pacing, and keeps `interceptedWrite`, `src/ui/hush/final-reply-background.ts`, `src/ui/hush/built-in-tool-shells.ts`, and `src/ui/hush/collapsed-thinking.ts` cached and allocation-light (`tests/ui/hush-check.ts`).

## Verified Hush performance baselines

5-run medians at `4400x176` 2x Retina (normal host and low-resource host with 8/10 CPU cores saturated):

**Normal host:**

| Metric                                 | Baseline           | Final (min-max)               | Delta                     |
| -------------------------------------- | ------------------ | ----------------------------- | ------------------------- |
| `backdropOpenMs`                       | `10.41 ms`         | `4.33 ms` (4.23-4.58)         | -58.4% (2.4x)             |
| `resizeStormMs` (25 widths)            | `203.33 ms`        | `89.42 ms` (87.9-91.9)        | -56.0% (2.3x)             |
| `firstLoopMs` (480 poses)              | `305.32 ms`        | `185.48 ms` (179.4-219.1)     | -39.3%                    |
| `tickP95Ms` / `tickMaxMs`              | `0.85 / 2.14 ms`   | `0.47 / 1.02 ms`              | -44.7% / -52.3%           |
| `heapDeltaMB` / `rssMB`                | `24.44 / 320.4 MB` | `5.79 / 259.4 MB`             | -76.3% / -19.0%           |
| `idleWakeups` / `idleCpuMs`            | `20 / 10.43 ms`    | `0 / 0.26 ms`                 | -100% / -97.5%            |
| `interceptedWriteMs` (1000x200 KB)     | `120.73 ms`        | `27.10 ms` (~27 ms mock only) | -77.6% (~94 -> 0 ms real) |
| `finalReplyMs` (100x500 lines)         | `28.26 ms`         | `0.54 ms` (0.52-0.62)         | -98.1% (52x)              |
| `toolShellMs` (5000 `lavagna` renders) | `8.39 ms`          | `0.65 ms` (0.65-0.76)         | -92.3% (13x)              |

**Low-resource host (8/10 CPU cores saturated):**

| Metric                                                | Baseline                 | Final (min-max)           | Delta                  |
| ----------------------------------------------------- | ------------------------ | ------------------------- | ---------------------- |
| `backdropOpenMs`                                      | `11.50 ms` (max 32.4)    | `4.55 ms` (4.30-7.56)     | -60.4% (max -77%)      |
| `resizeStormMs` / `resizeMaxMs`                       | `362.8 / 47.1 ms`        | `102.9 / 9.68 ms`         | -71.6% / -79.4%        |
| `firstLoopMs`                                         | `455.20 ms` (max 698)    | `217.29 ms` (193.9-296.3) | -52.3% (2.1x)          |
| `tickP95Ms` / `tickMaxMs`                             | `1.52 / 17.22 ms`        | `0.50 / 3.74 ms`          | -67.1% / -78.3%        |
| `steadyLoopMs`                                        | `2.98 ms` (max 22.8)     | `0.48 ms` (0.43-1.06)     | -83.9% (6.2x)          |
| `heapDeltaMB` / `idleWakeups`                         | `24.44 MB / 20`          | `7.45 MB / 0`             | -69.5% / -100%         |
| `activeLagP95Ms`                                      | `3.50 ms`                | `2.84 ms` (2.01-3.93)     | -18.9%                 |
| `interceptedWriteMs` / `finalReplyMs` / `toolShellMs` | `147.4 / 39.4 / 13.4 ms` | `27.0 / 0.58 / 0.31 ms`   | -82% / -98.5% / -97.7% |
