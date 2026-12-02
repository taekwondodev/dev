# Workspace admission

Part of the [workspace guide](workspace.md); [GLOSSARY](../GLOSSARY.md#workspace) defines the terms.

## Admission and isolation

Project writes, shells, and work launches are admitted before execution. The first writer keeps its checkout; a competing task allocates a managed worktree from the current commit without copying uncommitted or ignored files (unless an interactive lead chooses to [continue a paused task](workspace.md#resume-paused-work)). Readers share presence with a writer with a warning. Live processes prevent switching or isolation until stopped.

Special cases and limits:

- **Repository with no commits:** nothing can be allocated yet. Another writer takes the checkout in place once no session is writing it (ending the earlier reservation without touching files); active or unsettled writes are refused and name the [release](workspace-cleanup.md#release) command. Delegated writers are refused until the first commit.
- **Refusals and switches:** ordinary refusals return their reason so the model can adjust. A requested [workspace handoff](../GLOSSARY.md#workspace) ends the turn, cancels unstarted sibling tool calls, switches at turn settle, and delivers a `dev/workspace-switch` follow-up telling the model to re-evaluate the refused operation ([ADR 0005](adr/0005-scoped-runtime-coordination.md#scoped-workspace-operations)). A `review-required` refusal (such as an unfinished worktree allocation) ends the turn and blocks further admission until you quit and [release](workspace-cleanup.md#release).
- **Tool effects:** every tool needs an effect classification; unknown tools are refused visibly. Pending or unconfirmed switches and session replacements park the conversation until settled (or until quit if unconfirmed).

### Delegation into another checkout

Pass `cwd` inside another Git checkout to `work delegate`. Writers get a managed worktree from that checkout's current commit; read-only children read it directly. Dev creates one foreign workflow task per conversation and checkout while keeping the lead's own binding unchanged. Paths outside a Git checkout, inside authority storage, or inside a managed worktree are refused.

## Native writes

Lead and writing-child write/edit calls classify destinations before writer admission ([ADR 0011](adr/0011-native-file-destinations.md)):

- **Current workspace:** normal scoped admission.
- **Bound task's [artifact directory](#task-artifacts):** admits the conversation as writer of its checkout first, then writes externally. Other task directories and authority storage are refused.
- **Ordinary external files:** allowed without workspace reservation, cross-session locking, or cleanup.
- **Another worktree of the same repository:** refused with the matching path in the current workspace (never silently rewritten).
- **Another repository:** reserved for the conversation's [foreign workflow task](#delegation-into-another-checkout) and written in place (refused if another task holds it).
- **Protected targets:** Git administration, authority/coordination metadata, other conversations' managed worktrees, raw `..`, final symlinks, hard-linked files, and concurrent writes to the same destination are refused.

## Task artifacts

Use the task artifact directory (`workspace` `artifacts`) for files that must stay outside commit scope (PR bodies, reports, logs, handoff notes). Creating it requires writer admission; if contention triggers a handoff, dev creates the directory after the switch settles and reports its path in `dev/workspace-switch`. Pass the path explicitly to writing children.

The directory persists while the task reserves any workspace and is removed by a [sweep](workspace-cleanup.md#sweep) after the last reservation ends, or by explicit [task release](workspace-cleanup.md#release).

## Process uses and gates

A process use ends only when its process group and tracked descendants are observed gone. Use `/work stop` for attempts; stop lead shells separately. Processes that detach into a new session can escape tracking, leaving an `unknown` use that blocks writers until cleared by [release](workspace-cleanup.md#release) after the session ends.

A child's use becomes `quiescent` after exit and observed subprocess teardown (its reservation and files stay until release). Delayed gate closes warn and retry on later admissions or at close; a lost owning use fails as `review-required`.
