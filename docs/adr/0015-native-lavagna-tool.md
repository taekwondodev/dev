# ADR 0015: Native `lavagna` interactive review tool

Dev embeds `lavagna` natively as a fourth lead-only top-level tool (`src/lavagna/`, `src/native/lavagna-pane/`) covering all four review modes (`review`, `spec`, `view`, `bench`), rendered inside a Rex split pane by a native macOS `WKWebView` Kitty `t=s` shared-memory host (`dev-lavagna-pane`) with zero Chromium dependency, zero external `lavagna` binary, and zero resident daemon ([#495](https://github.com/taekwondodev/dev/issues/495)).

## Constraints and rejected alternatives

- **Fourth lead-only host tool over external CLI in `bash`:** Under `teca` Split-Brain sandboxing ([ADR 0014](0014-teca-split-brain-sandbox.md)), `bash` runs inside the air-gapped guest VM while task `artifacts` and Rex split panes live on the host. Invoking an external `lavagna` binary from `bash` required host-bridge friction and could not inspect host-only task artifacts cleanly. Registering `lavagna` natively on the lead session gives direct host access to repository diffs and task artifacts, coordinates `OSC 7501` `blocked` status through `LeadProgramStatus` (`noOsc7501: true` on the split pane), stores visual pin crops inside the task artifact directory, and keeps `src/lavagna/index.ts` strictly lazy so cold startup stays unaffected (`tests/launcher-cache-check.ts`). Delegated child agents do not receive `lavagna`.
- **Native `WKWebView` -> Kitty `t=s` shm (`B2`) over `terminal-browser` or custom native renderers:** A 6-candidate Arena evaluation (`A1/A2/B1/B2/C1/C2`) plus live Stage 2 face-off against `terminal-browser` selected `B2` (`src/native/lavagna-pane/main.m`):
  - Cold first frame: `287.2 ms` p50 vs `1311 ms` (`terminal-browser`, `4.6x` faster).
  - Scroll throughput: `126.6 fps` synthetic (`57 fps` sustained on 80-file Retina diffs) vs `55 fps`.
  - Footprint: `0.1 MB` Mach-O binary (`436 MB` peak total RSS) vs `299 MB` Chromium (`676 MB` peak RSS).
  - Full HTML/JS sandboxed `<iframe>`, inline SVG diagrams, and interactive `bench` charts work with native AppKit `NSEvent` pointer/keyboard delivery and zero resident daemon (`0` leaked PIDs or shm segments on exit).
- **Startup `OSC 10/11/4` Rex theme over live `CSI ? 2031` or manual light/dark toggle:** `dev-lavagna-pane` queries the terminal foreground, background, and ANSI 1..6 colors once at startup (`25 ms` budget, `4 ms` idle exit) and injects `--rex-*` variables at `document_start`. `src/lavagna/theme.ts` and `workbench.js` derive semantic tokens with binary-searched WCAG AA (`>= 4.5:1`) contrast across dark and light Rex palettes (`tests/lavagna-theme-check.ts`) without a manual theme toggle or live mode-switch complexity.

## Responsiveness and rendering invariants

- **Non-occluded WebView window:** Placing `OffscreenKeyWindow` off-screen (`-20000, -20000`) caused macOS WebKit to mark `document.hidden = true` and freeze `requestAnimationFrame`. Positioning the borderless window onscreen at `(0, 0)` with `alphaValue = 0.001`, `ignoresMouseEvents = YES`, `NSFloatingWindowLevel`, and `NSActivityUserInitiated | NSActivityLatencyCritical` keeps `rAF` ticking at `60 Hz` while remaining invisible and never stealing macOS focus or pointer events (`tests/lavagna-pane-check.ts`).
- **Kitty ACK backpressure and hover/scroll pacing:** Frame transmits (`a=t,f=24,t=s`) omit `q=2` so Rex acknowledges Metal texture ingestion (`;OK`), preventing multi-frame queue lag on `3000x1900` Retina panes (`60 ms` safety timeout for non-Kitty PTYs). Snapshots convert pixels synchronously with Accelerate `vImage` into direct RGB (`f=24`), render at adaptive `1x` during active Retina wheel scrolling and snap back to crisp `2x` on settle, and overlap pending scroll dispatch while snapshots are in flight. Wheel deltas coalesce across in-flight frames, skip snapshots during overscroll boundaries (`0` wasted frames), and disable CSS transitions plus WebKit's `content-visibility: auto` under `:root.rex-pane`.
- **Lazy client rendering and disk-backed visuals:** `loadLavagnaBundle` emits raw `DiffLine.raw` strings without server-side HTML bloat; `workbench.js` performs escaped, lazy syntax highlighting on mounted virtualized diff, doc, and bench chunks with synchronous threshold-gated virtualization inside Rex scroll handlers. Raster images are validated via `lstat` and `O_NOFOLLOW` magic-byte checks, raster images and SVGs are stored disk-backed (`VisualAsset.data === undefined`) and served via `GET /visual/:id` with bounded `O_NOFOLLOW` reads and `VISUAL_CSP`, and HTML prototype bundles remain buffered for `/f/`. Git spawns route through `gitExecutable()` in `src/core/git-env.ts` (enforced by `dev/no-raw-git-spawn`) to bypass the macOS `/usr/bin/git` `xcrun` shim, cutting `diff-200` `loadMs` further from `125.9 ms` to `87.2 ms`.
- **macOS editing parity:** `window.__dlvpEdit` handles both Kitty keyboard protocol (`CSI ... u`) and legacy sequences (`Ctrl+U`, `Ctrl+W`, `ESC DEL`, `Cmd/Option+Backspace/Delete/Arrows`) across footer notes and inline composers (`tests/lavagna-pane-check.ts`).

### Verified performance baselines

5-run medians on a zero-jitter PTY driver (`2880x1920` 2x Retina, 80 Hz wheel burst, 0 failures) comparing pre-optimization (`S4` baseline) to final (`SIMD RGB24` adaptive scroll, lazy client highlight, virtualized diff/doc/bench chunks, disk-backed visuals, and `gitExecutable()`):

**Normal host:**

| Workload                                | `loadMs`                  | `dataMb`                | `contentMs`     | Scroll FPS (min-max)          | `gapP50`          | `gapP95`                 | SHM MB/s                  | Peak Pane+WK RSS        |
| --------------------------------------- | ------------------------- | ----------------------- | --------------- | ----------------------------- | ----------------- | ------------------------ | ------------------------- | ----------------------- |
| `diff-200` (200 files / 32k lines)      | `260.3 -> 87.2 ms` (-67%) | `14.1 -> 4.8 MB` (-66%) | `428 -> 361 ms` | `43 -> 78 fps` (78-78)        | `21.8 -> 12.5 ms` | `33.7 -> 14.6 ms` (-57%) | `907 -> 310 MB/s` (-66%)  | `1044 -> 282 MB` (-73%) |
| `diff-single-15k` (12k-line file)       | `137.5 -> 80.8 ms`        | `6.0 -> 2.1 MB`         | `382 -> 344 ms` | `59 -> 80 fps` (78-80)        | `17.2 -> 12.4 ms` | `18.6 -> 13.5 ms`        | `1245 -> 318 MB/s` (-74%) | `936 -> 233 MB` (-75%)  |
| `spec-heavy` (160 sections, 16 Mermaid) | `4.7 -> 6.1 ms`           | `0.4 -> 0.4 MB`         | `741 -> 662 ms` | `35 -> 81 fps` (80-81, +131%) | `29.0 -> 12.5 ms` | `35.0 -> 13.7 ms` (-61%) | `738 -> 318 MB/s`         | `954 -> 200 MB` (-79%)  |
| `bench-5k` (5k cases, 6 metrics)        | `4.8 -> 5.5 ms`           | `0.8 -> 0.8 MB`         | `705 -> 670 ms` | `63 -> 80 fps` (80-81)        | `15.8 -> 12.5 ms` | `17.1 -> 16.7 ms`        | `1329 -> 318 MB/s` (-76%) | `903 -> 234 MB` (-74%)  |
| `view-20-4k` (20 PNG + 4 HTML)          | `4.0 -> 1.6 ms` (-60%)    | `0.0 MB`                | `372 -> 339 ms` | `10 -> 17 fps` (17-17)        | `24.7 -> 12.2 ms` | `27.7 -> 13.6 ms` (-51%) | `211 -> 67 MB/s` (-68%)   | `531 -> 276 MB` (-48%)  |

**Low-resource host (`nice +15`, 8/10 CPU cores saturated at 100%, 6 ms Metal ACK):**

| Workload          | `loadMs`            | `contentMs`            | Scroll FPS (min-max)          | `gapP50`          | `gapP95`                 | SHM MB/s          | Peak Pane+WK RSS        |
| ----------------- | ------------------- | ---------------------- | ----------------------------- | ----------------- | ------------------------ | ----------------- | ----------------------- |
| `diff-200`        | `267.4 -> 125.3 ms` | `557 -> 544 ms`        | `32 -> 54 fps` (52-57, +69%)  | `29.2 -> 16.7 ms` | `41.2 -> 24.8 ms` (-40%) | `675 -> 214 MB/s` | `1017 -> 282 MB` (-72%) |
| `diff-single-15k` | `132.2 -> 76.8 ms`  | `880 -> 507 ms` (-42%) | `38 -> 59 fps` (58-61, +55%)  | `24.4 -> 16.1 ms` | `34.1 -> 23.3 ms`        | `802 -> 234 MB/s` | `934 -> 236 MB` (-75%)  |
| `spec-heavy`      | `5.1 -> 6.2 ms`     | `1058 -> 823 ms`       | `27 -> 71 fps` (71-74, +163%) | `36.2 -> 12.8 ms` | `46.5 -> 20.5 ms` (-56%) | `570 -> 286 MB/s` | `906 -> 200 MB` (-78%)  |
| `bench-5k`        | `4.9 -> 4.8 ms`     | `846 -> 836 ms`        | `46 -> 69 fps` (67-75, +50%)  | `20.6 -> 13.5 ms` | `28.5 -> 23.5 ms`        | `970 -> 290 MB/s` | `889 -> 237 MB` (-73%)  |
| `view-20-4k`      | `4.4 -> 1.7 ms`     | `512 -> 587 ms`        | `7 -> 13 fps` (11-14)         | `38.3 -> 16.2 ms` | `47.0 -> 18.9 ms` (-60%) | `148 -> 52 MB/s`  | `473 -> 280 MB` (-41%)  |

## Agent visibility, ablation, and token budget

- **`Gemini Helium (Low)` ablation (`V1b`, `14/14`):** A two-round ablation across 8 standard scenarios (`P1..P5`, `N1..N3`) and 6 stress scenarios (`H1..H6`) compared terse (`V1`), compact+param-docs (`V1b`, `0 B` system-prompt delta), system-prompt (`V3`), and proactive (`V4`) wording. `V4` falsely opened `lavagna` after a completed routine bugfix (`H1`); `V1` omitted `forceDiff: true` on mixed reviews (`H2`) and sent Markdown tables to `mode: "bench"` (`H3`). `V1b` scored `14/14` with `0 B` added to the system prompt (`src/lavagna/extension.ts`). `src/lavagna/load.ts` also enables the diff automatically when `mode === 'review'` and `base` is provided.
- **Strict `o200k_base` context budgets:** Tool responses return compact `JSON.stringify(result)` gated by `scripts/measure-lavagna-context.py` (`diff_approve <= 90`, `diff_with_comments <= 140`, `spec_with_quote_and_choice <= 130`, `bench_approve <= 95`).
- **Authoring ablation (`B1-min`):** Comparing `B0`, `B1`, and `B2` on `Gemini Helium (Low)` parsed through real `src/lavagna/{markdown,bench,findings}.ts`, `B0` failed `3/5` (`0` decision cards, `loadBench` crash on `"variants"`, flattened multi-fork `view`) while passing `findingsPath` and `drift`/`crop` with `+0` tokens; selected minimal `B1-min` adding only those 3 failing parameter hints in `targets` and `content`.
