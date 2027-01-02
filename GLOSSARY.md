# Dev Glossary

Canonical internal domain terms for code, specs, ADRs, and issues. Outward model-visible and user-facing strings use [model-text-terms.ts](scripts/model-text-terms.ts). Self-evident code types (`Pi`, `Attempt`, `Child`, `Reader`, `Render`, `Gate`, `Target`) live in `src/`.

## Non-obvious distinctions

- **Profile:** Guidance and skill selection only; never isolates state or sessions.
- **Task key (`taskId`) vs. workflow task (`workflowTaskId`):** `taskId` is controller-local within one lead session (and can span retries); `workflowTaskId` is the durable unit of work spanning conversations, attempts, and workspaces.
- **Parked vs. paused workspace:** A **parked** conversation has a pending/unconfirmed switch, session replacement, or mismatched grant and admits nothing new. A **paused workspace** is a healthy reserved checkout with no active or unresolved uses, offered for explicit resume.
- **Workspace handoff vs. workflow handoff note:** A **workspace handoff** is dev's authority-recorded switch of a conversation's binding and Pi `cwd` to another checkout. A workflow handoff note (`HANDOFF.md`) is an ordinary file for a fresh session that never changes bindings or locks.
- **Residue vs. ignored files:** **Residue** is tracked changes and untracked non-ignored files left in a workspace; Git-ignored files are not completion residue.
- **Sweep vs. task release:** A **sweep** is budgeted, evidence-gated automatic release of finished workspaces; **task release** is interactively confirmed clearing of every workspace a task reserves regardless of verdict.
- **Split-Brain sandbox (`teca`):** Default execution boundary where agent `bash`, delegated `write` child `bash`, and `work` `action: 'process'` commands execute inside an air-gapped `teca` macOS VM (read-only `.git`, offline by default, 1:1 paths over UDS `teca-rpc/1+bin`), while human `!` (`user_bash`), `read`/`edit`/`write`, and read-only `git_inspect` execute natively on the host (`--yolo` / `DEV_YOLO=1` disables).
- **YOLO (`--yolo` / `DEV_YOLO=1`):** Opt-out mode that disables the `teca` VM sandbox and runs agent `bash`, delegated `write` child `bash`, and `work` `action: 'process'` commands directly on the host (header shows warning `yolo` and `! bash`).
