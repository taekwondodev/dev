# ADR 0012: Workspace release

Builds on [ADR 0005](0005-scoped-runtime-coordination.md) and [ADR 0004](0004-authoritative-lifecycle-incremental-store.md).

## Disposal philosophy and authorities

- **Disposable worktrees ([#42](https://github.com/taekwondodev/dev/issues/42)):** Managed worktrees are disposable after delivery; pre-existing checkouts lose only reservations. Exhaustive per-file certification and GitHub publication scraping are rejected: the workflow owns integration and publication, task `artifacts` holds non-Git files outside the checkout, and runtime evidence is not a parallel workflow authority.
- **Sweep vs. interactive task release:** Automatic sweep requires completion evidence and no blocking use, reassessed under gates. Interactive task release lets human confirmation override completion/uses (therefore taking no path/installation gate and never exposing an unattended `--yes` flag or agent tool action). Single `--force` is bounded disposal, never double-force or `worktree prune`.

## Completion semantics

- One pure local-Git predicate (`src/workspace/completion.ts`, [#44](https://github.com/taekwondodev/dev/issues/44)): missing directories never count as finished; branch worktrees need own commits, zero residue, and local ancestry in the local destination ref (derived locally from `refs/remotes/origin/HEAD`, `origin/main`, `origin/master`, or local `main`/`master`, with zero network or GitHub API calls); ignored files are disposable without scanning (`git status --porcelain=v2 -z --untracked-files=all --ignored=no --ignore-submodules=none`, [#47](https://github.com/taekwondodev/dev/issues/47), [#465](https://github.com/taekwondodev/dev/issues/465)), while conflicts, tracked submodules, and untracked nested repositories fail closed; assessment Git reads disable hooks/prompts/lazy-fetch/optional-locks/replacements/grafts so observation never triggers project effects or trusts rewritten history.
- **Gated reassessment over versioned receipts:** `check` holds no gate; sweep reassesses under structure + presence + writer gates. Gating every attachment was rejected for the rare interrupted-allocation race because it loses no admitted work.
- **Installation-source presence:** Sweep claims the installation's existing local gate exclusively; a gate inside the worktree alone is insufficient because deletion could recreate it on another inode.

## Quit and session-end ordering

- **Quit-only in-process sweep ([#44](https://github.com/taekwondodev/dev/issues/44), [#402](https://github.com/taekwondodev/dev/issues/402), [#465](https://github.com/taekwondodev/dev/issues/465) over [#163](https://github.com/taekwondodev/dev/issues/163)):** Host-side check/release loops were rejected for splitting policy, and allocation-time sweeps were removed to keep worktree creation off the cleanup path. Retained tasks printed at `/quit` include a concise retention reason beside each release command. Because `/new` continues the current task, sweeping on session replacement would compete with ongoing work; unborn no-commit checkouts instead hand over on first write (fabricating a first commit was rejected because the worktree would miss uncommitted files).
- **Unified session-end owner (`src/launcher/session-end.ts`):** Parks Pi's `dispose` before `workspaceHost.bindRuntime` wraps it and classifies one microtask later because Pi's signal handlers call `dispose` before dev's signal handler runs. Split quit/signal state and sweeping inside `session_shutdown` ([#313](https://github.com/taekwondodev/dev/issues/313)) were rejected (disposal failure after shutdown handlers would leave workspaces already swept).
- **Accepted limit:** Coordination does not contain concurrent filesystem writes by non-participating external processes during release.
