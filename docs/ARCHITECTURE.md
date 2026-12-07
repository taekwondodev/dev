# Architecture

Dev is a local agent runtime for Pi — connecting Pi, the shared workflow library, background execution, workspace coordination, and shared host capabilities. [GLOSSARY](../GLOSSARY.md) defines canonical terms; [SECURITY](../SECURITY.md) defines the trust boundary.

## Use cases

Dev serves one person on one macOS account working on code, UI prototypes, technical docs, and occasional research (pairing, bounded delegation, long-running commands, concurrent sessions on one repo, resuming paused work). Human time to an accepted result is the primary measure; agent time and tokens are supporting measures.

## Ownership

| Owner                   | Responsibility                                                                                       |
| ----------------------- | ---------------------------------------------------------------------------------------------------- |
| Pi                      | Inference, providers, conversation persistence, native tools, TUI, and project-instruction discovery |
| Shared workflow library | Sizing, decisions, implementation, review, and delivery guidance                                     |
| Dev launcher            | Profile composition, installed Pi resolution, runtime lifecycle, and private data paths              |
| Work controller         | Attempt admission, process observation, cancellation, usage, and outcome delivery                    |
| Workspace authority     | Durable reservations, workspace uses, write admission, isolation, and release                        |
| URL reader              | Session-local retrieval, extraction, and document snapshots                                          |
| Browser owner           | Shared Chrome, authenticated profile copy, and render isolation for one data home                    |
| Orb session             | Under `dev --orb`: orb lifecycle, SSH execution of tools, and returns ([Orb](orb.md))                |

A workflow verifies the artifact; the work controller observes execution; the workspace authority decides admission and release from recorded and observed facts. These responsibilities do not substitute for one another.

Only rendering crosses from a URL reader to the shared browser owner. The owner is an independent runtime with its own installation claim, not a delegated attempt or workspace user; the lead's work controller starts it on a child's behalf so its lifetime is independent of that attempt.

## Decision records

Read the relevant record before changing the boundary it governs.

| Change under consideration                                     | Rationale source                                                                                                                                               |
| -------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Pi integration or profile composition                          | [#7](https://github.com/taekwondodev/dev/issues/7), [#11](https://github.com/taekwondodev/dev/issues/11), [#20](https://github.com/taekwondodev/dev/issues/20) |
| Child isolation, Pi build, controller ownership, or delivery   | [ADR 0002](adr/0002-session-owned-background-work.md)                                                                                                          |
| Dispatch ownership, private storage, or credentials            | [ADR 0003](adr/0003-versioned-dispatch-local-runtime.md)                                                                                                       |
| Lifecycle, persistence, or durability                          | [ADR 0004](adr/0004-authoritative-lifecycle-incremental-store.md)                                                                                              |
| Admission, identity, extension trust, or process coordination  | [ADR 0005](adr/0005-scoped-runtime-coordination.md)                                                                                                            |
| Visual layer, live work view, program status, or fonts         | [ADR 0006](adr/0006-global-visual-layer.md)                                                                                                                    |
| Shell wait guard rules, threshold, or scope                    | [ADR 0007](adr/0007-observed-usage-wait-guard.md)                                                                                                              |
| Strip animations, their periods, or their Kitty frames         | [ADR 0008](adr/0008-terminal-held-animation-loops.md)                                                                                                          |
| Effect/Promise boundary                                        | [ADR 0009](adr/0009-effect-boundary.md)                                                                                                                        |
| Conversation switches, session replacement, or history cleanup | [ADR 0010](adr/0010-conversation-lifecycle.md)                                                                                                                 |
| Native file destinations or task artifact directory            | [ADR 0011](adr/0011-native-file-destinations.md)                                                                                                               |
| Completion or worktree disposal                                | [ADR 0012](adr/0012-workspace-release.md)                                                                                                                      |
| URL reading, network policy, browser profile copy              | [#88](https://github.com/taekwondodev/dev/issues/88)                                                                                                           |
| Shared browser ownership and child reader access               | [#144](https://github.com/taekwondodev/dev/issues/144)                                                                                                         |
| Orb mode, its backend placement and return                     | [#191](https://github.com/taekwondodev/dev/issues/191), [backend placement](https://github.com/taekwondodev/dev/issues/198#issuecomment-6437339336)            |
| Background compaction and diagnostic observations              | [#62](https://github.com/taekwondodev/dev/issues/62), [profiling decision](https://github.com/taekwondodev/dev/issues/62#issuecomment-5954797030)              |
