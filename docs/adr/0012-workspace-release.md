# ADR 0012: Workspace release

Builds on [ADR 0005](0005-scoped-runtime-coordination.md) and [ADR 0004](0004-authoritative-lifecycle-incremental-store.md).

## Disposal philosophy and authorities

- **Disposable worktrees ([#42](https://github.com/taekwondodev/dev/issues/42)):** Managed worktrees are disposable after delivery; pre-existing checkouts lose only reservations. Exhaustive per-file certification is rejected: the workflow owns integration and publication, and runtime evidence is not a parallel workflow authority.
- **Sweep vs. interactive task release:** Automatic sweep requires completion evidence and no blocking use, reassessed under gates. Interactive task release lets human confirmation override completion/uses (therefore taking no path/installation gate and never exposing an unattended `--yes` flag or agent tool action). Single `--force` is bounded disposal, never double-force or `worktree prune`.

## Completion semantics

- One pure predicate (`src/workspace/completion.ts`, [#44](https://github.com/taekwondodev/dev/issues/44)): missing directories never count as finished; branch worktrees need own commits and zero residue (own commits cannot distinguish branch work from fast-forwarded target commits); detached child commits may be discarded after patch integration ([#123](https://github.com/taekwondodev/dev/issues/123)); ignored files are not residue ([#47](https://github.com/taekwondodev/dev/issues/47)) but stay in structural checks; assessment Git reads disable hooks/prompts/lazy-fetch/optional-locks/replacements/grafts so observation never triggers project effects or trusts rewritten history.
- **Gated reassessment over versioned receipts:** `check` holds no gate; sweep reassesses under structure + presence + writer gates. Gating every attachment was rejected for the rare interrupted-allocation race because it loses no admitted work.
- **Installation-source presence:** Sweep claims the installation's existing local gate exclusively; a gate inside the worktree alone is insufficient because deletion could recreate it on another inode.

- **Orb presence settlement ([#215](https://github.com/taekwondodev/dev/issues/215)):** Orb recovery replaces interactive confirmation with evidence (owner lock proves the session dead, authority rechecks free incarnation gate, remote tools leave no local checkout writers; interrupted returns stay excluded and managed worktrees stay reserved). A failed orb start can withdraw its own unused presence before admitting any orb tool or return ([Orb recovery](../orb.md#recovery)).

## Quit and session-end ordering

- **Single worker sweep & quit-only session-end sweep ([#44](https://github.com/taekwondodev/dev/issues/44), [#402](https://github.com/taekwondodev/dev/issues/402) over [#163](https://github.com/taekwondodev/dev/issues/163)):** Host-side check/release loops were rejected for splitting policy. Because `/new` continues the current task, sweeping on session replacement would compete with ongoing work; unborn no-commit checkouts instead hand over on first write (fabricating a first commit was rejected because the worktree would miss uncommitted files).
- **Unified session-end owner (`src/launcher/session-end.ts`):** Parks Pi's `dispose` before `workspaceHost.bindRuntime` wraps it and classifies one microtask later because Pi's signal handlers call `dispose` before dev's signal handler runs. Split quit/signal state and sweeping inside `session_shutdown` ([#313](https://github.com/taekwondodev/dev/issues/313)) were rejected (disposal failure after shutdown handlers would leave workspaces already swept).
- **Accepted limit:** Coordination does not contain concurrent filesystem writes by non-participating external processes during release.
