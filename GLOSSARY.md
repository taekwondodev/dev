# Dev Glossary

Canonical internal domain terms for code, specs, ADRs, and issues. Outward model-visible and user-facing strings use [model-text-terms.ts](scripts/model-text-terms.ts). Self-evident code types (`Pi`, `Attempt`, `Child`, `Reader`, `Browser owner`, `Render`, `Gate`, `Target`) live in `src/`.

## Non-obvious distinctions

- **Profile:** Guidance and skill selection only; never isolates state or sessions.
- **Task key (`taskId`) vs. workflow task (`workflowTaskId`):** `taskId` is controller-local within one lead session (and can span retries); `workflowTaskId` is the durable unit of work spanning conversations, attempts, and workspaces.
- **Coordinator vs. leaf:** A coordinator is a delegated child authorized to delegate leaves; a leaf has no further delegation authority. Both run in-process under the lead's controller.
- **Parked vs. paused workspace:** A **parked** conversation has a pending/unconfirmed switch, session replacement, or mismatched grant and admits nothing new. A **paused workspace** is a healthy reserved checkout with no active or unresolved uses, offered for explicit resume.
- **Workspace handoff vs. workflow handoff note:** A **workspace handoff** is dev's authority-recorded switch of a conversation's binding and Pi `cwd` to another checkout. A workflow handoff note (`HANDOFF.md`) is an ordinary file for a fresh session that never changes bindings or locks.
- **Residue vs. ignored files:** **Residue** is tracked changes and untracked non-ignored files left in a workspace; Git-ignored files are not completion residue.
- **Sweep vs. task release:** A **sweep** is budgeted, evidence-gated automatic release of finished workspaces; **task release** is interactively confirmed clearing of every workspace a task reserves regardless of verdict.

## Orb

- **Orb:** An ephemeral machine orbit creates in an OpenStack project, on which the tools of a `dev --orb` session or of its writing child run over SSH ([Orb](docs/orb.md)).
- **Orb record:** Dev's registry entry for one orb in the data home: its state, key, pinned host keys, and owner lock.
- **Spare orb:** An orb dev creates ahead of the launch that uses it, one per data home, recorded without a checkout until a launch or a writing child takes it.
- **Return:** The admitted write that brings an orb's commits and working-tree changes back into the Mac checkout or worktree, or onto a `dev/orb-return/` branch when it diverges.
- **Recovery:** The startup step of `dev --orb` that brings the work of orbs left by ended sessions to `dev/orb-recovery/` branches and deletes those orbs.
