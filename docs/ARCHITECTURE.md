# Architecture

Dev is a local agent runtime for Pi connecting Pi, the shared workflow library, background execution, workspace coordination, and shared host capabilities. [GLOSSARY](../GLOSSARY.md) defines canonical terms; [SECURITY](../SECURITY.md) defines the trust boundary.

## Use cases

Dev serves one person on one macOS account working on code, UI prototypes, technical docs, and occasional research (pairing, bounded delegation, long-running commands, concurrent sessions on one repo, resuming paused work). Human time to an accepted result is the primary measure; agent time and tokens are supporting measures.

## Principles, critical-path metrics, and non-goals

### Design principles

- **Hot-path complexity only; delete cold-path state:** Spend internal complexity only on the 4 critical-path pillars below or verified real-session evidence (`docs/performance/usage-baseline.json`). Inside every subsystem, keep the hot path tight and delete unused state machines, workers, or UX branches rather than retaining speculative code.
- **Bounded Pi boundary:** `vendor/pi` carries minimal rebase-safe seams only ([ADR 0013](adr/0013-pi-fork-and-unified-bundle.md)); surgical overrides of Pi built-in tools (`read`, `edit`, `write`, `bash`) exist solely for workspace admission or measured invocation-error, data-safety, and round-trip reduction; `src/ui/` is read-only presentation over runtime state with bounded per-frame render cost and zero business logic or hidden I/O.
- **Kernel-observed facts, separate authorities, and zero resident daemons:** Workflow verifies artifacts, work controller observes execution, and workspace authority decides admission and release from recorded plus kernel-observed facts (`flock(2)`, exit status, `O_NOFOLLOW`). No database commit certifies external cleanup, no stored fact auto-replays side effects, and nothing stays resident after the last `dev` session exits.
- **Fail loud and mutate in place:** Invalid personal config errors explicitly; cross-worktree writes refuse rather than silently rewriting paths; dev-owned formats change in place and discard obsolete state ([private-state.md](private-state.md)) without carrying schema-migration layers.
- **Fast edit-verify loop and mechanical enforcement:** Keep `npm run lint` and `npm run check` fast (parallel, RAM-disk, zero fixed sleeps) as part of human time to an accepted result. Encode checkable invariants in types, `.oxlintrc.json` / `scripts/code-policy.ts`, `tests/doc-integrity-check.ts`, `tests/launcher-cache-check.ts`, and `docs/agents/review-rules.json` (`checks` and `critical_paths`), then delete superseded prose.

### Critical-path metrics

Authoritative session baselines live in `docs/performance/usage-baseline.json` (regenerated via `npm run profile -- --export docs/performance`) rather than copied into prose.

| Pillar                               | Signals and measurement owners                                                                                                                                                                                                                                               |
| ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Cold startup                         | Lazy module graph in `tests/launcher-cache-check.ts`, unified `vendor/pi` bundle in `scripts/build-pi.ts`, and wall-clock latency plus bundle bytes via `npm run bench` (`scripts/bench.ts`)                                                                                 |
| Prompt-cache & compaction continuity | `usage.byRole.lead.cacheReadShare`, `usage.requests.later.cacheReadShare`, `usage.bySource.standalone` (background compaction usage), and `context.afterCompaction.withoutCacheRead` in `docs/performance/usage-baseline.json` (re-baseline after recent compaction changes) |
| Tool-turn overhead & friction        | `lead.timeSplit.toolMs` vs `modelMs`, `operations.errorOutcomes.invocation`, `operations.reads.repeated`, `scripts.meanOpsPerRecordedScript`, `scripts.byScope.lead.cut` / `child.cut`, and `operations.devTools` errors in `usage-baseline.json`                            |
| Concurrent Git & worktree speed      | Correctness and lock safety in `npm run workspace:check` plus `src/native/` (`flock(2)`), and local hot-path admission, isolate, and release latency via `npm run bench` (`scripts/bench.ts`)                                                                                |

### Binding non-goals

- **No cross-platform or multi-machine sync:** Single macOS user only; `flock(2)`, `getattrlistbulk(2)`, and `libproc` are load-bearing.
- **No same-account adversarial hardening beyond `teca` Split-Brain sandboxing:** Agent `bash` commands, delegated `write` child `bash`, and `work` `kind: 'process'` background commands run inside `teca` by default (with `--no-sandbox` / `DEV_NO_SANDBOX=1` escape hatch). Human `!` (`user_bash`), `read`/`edit`/`write`, and read-only `git_inspect` stay native on the host ([SECURITY](../SECURITY.md)).
- **No divergent Pi fork:** Never alter Pi's inference loop, session persistence format, TUI core, or skill expansion ([ADR 0013](adr/0013-pi-fork-and-unified-bundle.md)).
- **No 4th top-level dev tool:** Surface stays fixed at `workspace`, `work`, and `read_url`; built-in overrides (`read`, `edit`, `write`, `bash`) preserve Pi's tool names and contracts.
- **No resident daemons, standby pools, schema-migration layers, or unattended destructive release:** No `--yes`, no agent-callable `release`, no double-force worktree wipes, and no GitHub publication scraping ([ADR 0012](adr/0012-workspace-release.md)).

## Ownership

| Owner                                       | Responsibility                                                                                                                  |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| Pi (`vendor/pi`)                            | Inference, providers, conversation persistence, native tool contracts, TUI core, and project-instruction discovery              |
| Shared workflow library                     | Sizing, decisions, implementation, review, and delivery guidance                                                                |
| Dev launcher (`src/launcher/`, `src/core/`) | Profile composition, vendored Pi bundle resolution, runtime lifecycle, surgical built-in tool overrides, and private data paths |
| Work controller (`src/work/`)               | Attempt admission, process observation, cancellation, usage, and outcome delivery                                               |
| Workspace authority (`src/workspace/`)      | Durable reservations, workspace uses, write admission, isolation, and release                                                   |
| URL reader (`src/web/`)                     | Session-local retrieval, extraction, document snapshots, and in-process Chrome rendering                                        |
| Background compaction (`src/compaction/`)   | Asynchronous bounded summary preparation, observation, and JSONL archive pointers                                               |
| Native addon (`src/native/`)                | macOS `flock(2)` gates, recursive removal, process/session helpers, SQLite FS helpers, and native write destinations            |
| Visual UI (`src/ui/`)                       | Read-only TUI header, footer HUD, live work widget, transcript renderers, Hush layout, and title metadata                       |

A workflow verifies the artifact; the work controller observes execution; the workspace authority decides admission and release from recorded and observed facts. These responsibilities do not substitute for one another.

Each dev session shares one in-process clean ephemeral headless Chrome renderer across the lead and its children (`<data-home>/browser/clean-*`, with a per-page incognito browser context). It never opens your signed-in Chrome profile.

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
| URL reading, network policy, and in-process Chrome rendering   | [#88](https://github.com/taekwondodev/dev/issues/88), [#463](https://github.com/taekwondodev/dev/issues/463)                                                                                                                                                               |
| Background compaction and diagnostic observations              | [#62](https://github.com/taekwondodev/dev/issues/62), [profiling decision](https://github.com/taekwondodev/dev/issues/62#issuecomment-5954797030)                                                                                                                          |
| Module decomposition and source-comment policy                 | [#469](https://github.com/taekwondodev/dev/issues/469)                                                                                                                                                                                                                     |
