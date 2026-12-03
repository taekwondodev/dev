# Workspace cleanup

Part of the [workspace guide](workspace.md); [GLOSSARY](../GLOSSARY.md#workspace) defines the terms.

## Completion evidence

`check` and sweep derive completion from recorded and observed facts, never from claims that work is done. Target resolution order: recorded override -> `origin` GitHub default branch -> remote `HEAD`.

| Finished rule      | Meaning                                                                           |
| ------------------ | --------------------------------------------------------------------------------- |
| `clean-checkout`   | A pre-existing checkout has no completion residue                                 |
| `nothing-left`     | A managed workspace has no remaining work under completion rules                  |
| `branch-merged`    | A bound merged PR's source includes the workspace `HEAD`                          |
| `branch-in-target` | The workspace `HEAD` is included in its target                                    |
| `agent-delivered`  | Task PR evidence establishes a child's delivery even if its commits were squashed |

`branch-merged` and `branch-in-target` require no tracked changes or untracked non-ignored files (except files whose exact bytes were recorded with `record-publication`). Nested Git repos block automatic removal of a managed workspace even when ignored. Retained reasons include `no-commits`, `not-integrated`, `integration-unknown`, `directory-missing`, live/unknown uses, open bindings, and `release-review`. [ADR 0012](adr/0012-workspace-release.md#completion-and-evidence) owns predicate constraints.

## Sweep

Automatic sweeps run only at `/quit` and before managed worktree allocation (`src/workspace-release.ts` owns the time budget). Finished pre-existing checkouts lose only their reservation and settled use records; finished managed worktrees are removed after gated reassessment. Incomplete removal becomes `release-review` and is never retried automatically. Unstarted tasks become `task-deferred`.

Quit sweeps also cover repositories touched by native writes or delegations during the session and remove [task artifacts](workspace-admission.md#task-artifacts) once a task's last reservation ends. Unfinished worktree allocations are left for [release](#release).

## Release

**`dev workspace release <task-id>` permanently discards all managed worktrees and the [artifact directory](workspace-admission.md#task-artifacts) of that task, including uncommitted changes and undelivered commits.** Pre-existing checkout files and commits stay; only their reservations and use records are cleared.

- Interactive terminal required (`y` confirmation, no `--yes`). It is an [explicit override](adr/0012-workspace-release.md): it skips completion, evidence, and live-use checks, so stop active work first.
- **`dev workspace release pre-existing`** clears ended-session uses in unreserved pre-existing checkouts for `--cwd` and forgets deleted checkouts once nothing references them. It does not stop running processes.
- Release respects explicit Git worktree locks and bounded leftover deletion ([ADR 0012](adr/0012-workspace-release.md#fenced-effects)). Re-run release to finish a `release-review` state.

## Quit and interruption

`/quit` stops owned work and shells, closes attachment and installation claims, runs the sweep, and prints the receipt.

- Interactive quit offers single-line `y` confirmations to release eligible remaining tasks (excluding tasks guarded against cleanup, unassessed, active in another session, or spanning outside this sweep). Convenience filtering is not a concurrency guarantee; the [release warning](#release) still applies.
- Longer sweeps show an animated Kitty strip (or text spinner when unsupported or `PI_IMAGE_PROTOCOL=none`; `NO_COLOR` disables colors). Animation rules live in [ADR 0008](adr/0008-terminal-held-animation-loops.md).
- Ctrl-C before a sweep or at a confirmation stops further release; an already-started removal finishes to a recorded outcome (or `release-review` if interrupted during Git).

## Exit codes

| Code | Meaning                                                                                     |
| ---- | ------------------------------------------------------------------------------------------- |
| 0    | Observation returned, confirmed release succeeded, or quit reached terminal outcomes        |
| 1    | Observation unavailable, failed/unreported release, nothing to release, or unfinished sweep |
| 2    | Invalid arguments or missing interactive terminal                                           |
| 130  | Cancelled confirmation or interrupted quit/sweep/release                                    |

Declining quit's release offer preserves the sweep's exit code. A `0` from `check` does not authorize deletion.

## State

The account-wide authority lives in the [state map](launcher-state.md#state) and is shared by all dev installations regardless of `HOME` or `--data-home`. Damaged or missing parts of an existing authority are refused, not reset; stop every dev session before copying or restoring databases, keep lock files on disk during normal operation, and follow [discard obsolete state](private-state.md#discard-obsolete-state) for format changes.

After an OS crash or power loss, inspect `dev workspace check <task-id>` and `git worktree list` before trusting release decisions ([ADR 0004](adr/0004-authoritative-lifecycle-incremental-store.md#durability-by-lifetime)). Paths with newlines are refused, and moving a repository registers it at the new path while any remaining tasks at the old path show `directory-missing` for release.
