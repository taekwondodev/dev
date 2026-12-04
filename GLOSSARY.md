# Dev Glossary

Canonical domain terms for internal code, specs, ADRs, and issues. Outward model-visible and user-facing strings use the vocabulary in [model-text-terms.ts](scripts/model-text-terms.ts).

## Environment

- **Pi**: Coding agent and SDK dev integrates.
- **Shared workflow library**: Common guidance in `taekwondodev/skills` (installed as a Pi package or via `~/.agents/skills`).
- **Profile**: Selectable guidance and skill set (does not isolate state or sessions).

## Background work

- **Lead**: Pi conversation the user pairs with.
- **Controller**: Part of dev owning one lead's attempts.
- **Attempt**: One command or child execution owned by a lead's controller (including a leaf started via a coordinator).
- **Child**: Delegated Pi conversation running in-process inside the lead.
- **Coordinator**: Child authorized to delegate leaves for one assignment.
- **Leaf**: Coordinator's child with no further delegation authority.
- **Dispatch rule**: Configured harness, model, and effort for a skill or default.
- **Outcome / Outcome delivery**: Settled attempt status + observed output, acknowledged on the starting conversation's active branch.
- **Quiet notice**: Report that a running command stopped producing output (distinct from its outcome).
- **Attempt summary / Inspection**: Compact operational view vs. detailed view of retained facts and output.
- **Live view / Batch**: Extension-facing snapshot (`dev/work-view`) of a session's grouped children, running commands, and blocks.
- **Task key (`taskId`)**: Controller-local key, distinct from durable **workflow task** identity (`workflowTaskId`).

## Workspace

- **Workflow task**: Durable unit of work spanning conversations and attempts across one or more workspaces.
- **Workspace / Managed worktree**: Git checkout used by a task; a managed worktree is allocated by dev from a source commit and disposable after delivery.
- **Workspace authority**: Account-wide owner of reservations, uses, admission, and release.
- **Workspace reservation**: Durable hold retaining a workspace for a task independently of active executions.
- **Task artifact directory**: Authority-owned directory for task files outside any checkout.
- **Admission / Grant / Write acquisition**: Pre-execution decision, resulting read/write access, and exclusive write identity.
- **Gate**: `flock` lock held on a checkout, repository structure, or conversation during reads/changes.
- **Binding / Attachment**: Conversation's current workspace+task, and a running session's exclusive hold on it.
- **Workspace handoff**: Recorded switch of a conversation's binding to another workspace (distinct from a shared-workflow handoff note).
- **Parked**: Conversation with a pending/unconfirmed switch, session replacement, or mismatched grant; admits nothing new.
- **Paused workspace**: Reserved workspace with no active or unresolved uses, offered for explicit resume (distinct from parked).
- **Workspace use**: Recorded presence of a conversation, operation, or process.
- **Target**: Integration branch a task's commits must reach to count as delivered.
- **Residue**: Tracked changes and untracked non-ignored files remaining in a workspace.
- **Completion verdict**: Assessed workspace role plus finished rule or retained reason.
- **Sweep / Task release**: Budgeted automatic release of finished workspaces vs. interactively confirmed clearing of all workspaces of a task.
- **Cleanup evidence**: Recorded target and publication readback facts combined with structural and use checks.

## Document reading

- **Reader**: Session-local URL retrieval, extraction, and document snapshot store.
- **Browser owner**: Single runtime per data home owning the Chrome profile copy, browser policy, and renders.
- **Render**: One reader's page tree in the shared browser (unit of attribution, cancellation, and teardown).
- **Profile copy**: Dev-owned snapshot of the active Chrome profile for authenticated rendering.
