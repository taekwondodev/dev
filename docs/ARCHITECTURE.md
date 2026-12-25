# Architecture

Dev is a local agent runtime for Pi connecting Pi, the shared workflow library, background execution, workspace coordination, and shared host capabilities. [GLOSSARY](../GLOSSARY.md) defines canonical terms; [SECURITY](../SECURITY.md) defines the trust boundary.

## Use cases

Dev serves one person on one macOS account working on code, UI prototypes, technical docs, and occasional research (pairing, bounded delegation, long-running commands, concurrent sessions on one repo, resuming paused work). Human time to an accepted result is the primary measure; agent time and tokens are supporting measures.

## Objectives, critical path, and non-goals

- **Critical-path performance:** Actively maximize speed on cold startup (bundled `.dev/dist/`, unified `vendor/pi` `dev-bundle` per [ADR 0013](adr/0013-pi-fork-and-unified-bundle.md), compile cache, lazy builtins verified in `tests/launcher-cache-check.ts`), concurrent Git checkout and worktree operations (direct Git plumbing, `flock(2)` gates, APFS CoW), and lead turn continuity and prompt-cache hit rate (in-process children, background compaction, quiet watcher).
- **Asymmetric complexity budget (evidence-first):** High internal complexity is justified only on the critical path or when backed by observed real-session usage or failures (`docs/performance/usage-baseline.json`). Reject speculative recovery commands, detached daemons, unmeasured fallbacks, and low-ROI abstractions.
- **Non-goals:** Cross-platform or multi-machine sync; OS sandboxing or same-account adversarial hardening ([SECURITY](../SECURITY.md)); divergent Pi forks that modify Pi's inference, TUI core, session persistence, or skill expansion ([ADR 0013](adr/0013-pi-fork-and-unified-bundle.md)); or expanding beyond the 3 agent tools (`workspace`, `work`, `read_url`).
- **Mechanical anti-drift enforcement:** `scripts/code-policy.ts` enforces domain boundaries, `dev/effect-boundary`, `dev/pi-subpath-allowlist`, `dev/max-module-lines` (1,000-line ceiling on `src/` TS modules via thin facade + acyclic subdirectories), `dev/no-source-comments`, `dev/no-internal-terms`, `dev/no-schema-migrations`, and `dev/no-unsafe-workspace-ops`; `tests/doc-integrity-check.ts` and `tests/launcher-cache-check.ts` enforce tool surface, doc parity, and startup laziness.

## Ownership

| Owner                   | Responsibility                                                                                       |
| ----------------------- | ---------------------------------------------------------------------------------------------------- |
| Pi (`vendor/pi`)        | Inference, providers, conversation persistence, native tools, TUI, and project-instruction discovery |
| Shared workflow library | Sizing, decisions, implementation, review, and delivery guidance                                     |
| Dev launcher            | Profile composition, vendored Pi bundle resolution, runtime lifecycle, and private data paths        |
| Work controller         | Attempt admission, process observation, cancellation, usage, and outcome delivery                    |
| Workspace authority     | Durable reservations, workspace uses, write admission, isolation, and release                        |
| URL reader              | Session-local retrieval, extraction, document snapshots, and in-process Chrome rendering             |
| Visual UI (`src/ui/`)   | TUI-only header, footer HUD, live work widget, transcript renderers, Hush layout, and title metadata |

A workflow verifies the artifact; the work controller observes execution; the workspace authority decides admission and release from recorded and observed facts. These responsibilities do not substitute for one another.

Each dev session shares one in-process clean ephemeral headless Chrome renderer across the lead and its children (`<data-home>/browser/clean-*`, with a per-page incognito browser context), and launches a separate signed-in Chrome renderer (`<data-home>/browser/user-data`, falling back to an ephemeral CoW copy when another dev process holds `profile.lock`) only on approved `render: "authenticated"` reads in the lead.

## Decision records

Read the relevant record before changing the boundary it governs.

| Change under consideration                                     | Rationale source                                                                                                                                                                                                                                                           |
| -------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Pi integration, fork seams, or unified bundle                  | [ADR 0013](adr/0013-pi-fork-and-unified-bundle.md), [#7](https://github.com/taekwondodev/dev/issues/7), [#11](https://github.com/taekwondodev/dev/issues/11), [#20](https://github.com/taekwondodev/dev/issues/20), [#466](https://github.com/taekwondodev/dev/issues/466) |
| Child isolation, Pi build, controller ownership, or delivery   | [ADR 0002](adr/0002-session-owned-background-work.md)                                                                                                                                                                                                                      |
| Dispatch ownership, private storage, or credentials            | [ADR 0003](adr/0003-versioned-dispatch-local-runtime.md)                                                                                                                                                                                                                   |
| Lifecycle, persistence, or durability                          | [ADR 0004](adr/0004-authoritative-lifecycle-incremental-store.md)                                                                                                                                                                                                          |
| Admission, identity, extension trust, or process coordination  | [ADR 0005](adr/0005-scoped-runtime-coordination.md), [#467](https://github.com/taekwondodev/dev/issues/467)                                                                                                                                                                |
| Visual layer, live work view, quit display, or program status  | [ADR 0006](adr/0006-global-visual-layer.md), [#462](https://github.com/taekwondodev/dev/issues/462), [#487](https://github.com/taekwondodev/dev/issues/487)                                                                                                                |
| Shell wait guard rules, threshold, or scope                    | [ADR 0007](adr/0007-observed-usage-wait-guard.md)                                                                                                                                                                                                                          |
| Effect/Promise boundary                                        | [ADR 0009](adr/0009-effect-boundary.md)                                                                                                                                                                                                                                    |
| Conversation switches, session replacement, or history cleanup | [ADR 0010](adr/0010-conversation-lifecycle.md)                                                                                                                                                                                                                             |
| Native file destinations or task artifact directory            | [ADR 0011](adr/0011-native-file-destinations.md)                                                                                                                                                                                                                           |
| Completion or worktree disposal                                | [ADR 0012](adr/0012-workspace-release.md)                                                                                                                                                                                                                                  |
| URL reading, network policy, and in-process Chrome CoW copy    | [#88](https://github.com/taekwondodev/dev/issues/88), [#463](https://github.com/taekwondodev/dev/issues/463)                                                                                                                                                               |
| Background compaction and diagnostic observations              | [#62](https://github.com/taekwondodev/dev/issues/62), [profiling decision](https://github.com/taekwondodev/dev/issues/62#issuecomment-5954797030)                                                                                                                          |
| Module decomposition and source-comment policy                 | [#469](https://github.com/taekwondodev/dev/issues/469)                                                                                                                                                                                                                     |
