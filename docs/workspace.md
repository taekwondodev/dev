# Workspace

The workspace authority coordinates dev conversations and children without treating a whole repository as one writer. Reservations retain work across sessions; admission isolates writers; sweeps release finished work; explicit task release lets the user discard what remains. [CONTEXT](../CONTEXT.md#workspace) defines these terms and [ADR 0005](adr/0005-scoped-runtime-coordination.md) explains the design.

This page covers commands, resuming paused work, session commands and what the model reads. [Workspace admission](workspace-admission.md) covers admission, isolation, native writes, task artifacts and process uses. [Workspace cleanup](workspace-cleanup.md) covers completion, sweep, release, quit, exit codes and stored state.

## Use

Terminal commands are read-only except `release`:

```bash
dev workspace                    # list this repository's tasks and workspaces
dev workspace inspect <task-id>  # inspect the exact task across repositories and its next safe action
dev workspace check <task-id>    # assess completion, target, blockers and evidence
dev workspace release <task-id>  # interactively confirm clearing every workspace of the task
dev workspace release pre-existing  # interactively confirm clearing ended sessions' uses of unreserved checkouts and forgetting deleted ones
```

In a session, `/workspace` also shows the checkout this conversation uses and its working directory. `/workspace inspect` mirrors the terminal command. `/workspace check` treats this conversation's own uses as ending at quit. `/workspace release` only names the terminal command; it releases nothing. `/workspace resume [task-id]` moves the conversation onto [paused work](#resume-paused-work). Typing `/workspace ` offers each subcommand with a one-line explanation.

Every listed workspace shows its head: the branch its checkout is on, or the commit and its subject when detached. A workspace whose directory is gone has none.

When the next step is a release, the terminal's `next` shows only its command, such as `dev workspace release pre-existing`; the release's own confirmation states what it clears and when it is safe. The model reads in `next` when the user may run it and what it deletes.

The lead's `workspace` tool supports these operations:

| Action               | Effect                                                                                                                                                                                                                                                                         |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `isolate`            | Allocate a managed worktree (detached at `HEAD`, on an existing local `branch`, on a `newBranch` from optional `from`, or detached at `from`) and switch this conversation there at turn end without copying uncommitted files; returns `already-isolated` when already in one |
| `artifacts`          | Create and return the [task artifact directory](workspace-admission.md#task-artifacts); when contention triggers a switch, dev creates the folder once the switch confirms and reports its path in `dev/workspace-switch`                                                      |
| `resume`             | End the turn and request a switch to a retained workspace without moving files; refused while the conversation has live shells or work. A refusal reports each checkout's result, reason and next step                                                                         |
| `set-target`         | Set the destination branch dev checks for merged commits                                                                                                                                                                                                                       |
| `record-publication` | Verify exact readback of an already published issue/PR artifact, in the workspace or in the task artifact directory, and record the evidence                                                                                                                                   |

The tool uploads nothing, fetches no refs and cannot infer an unrecorded artifact selection.

### Resume paused work

Paused work is a [paused workspace](../CONTEXT.md#workspace), shown with the result `paused`; an unused workspace no task reserves is `idle` and cannot be resumed. Three ways lead back to it, each by explicit selection; the two that list it show the most recently used first. Only the workspace and its task are resumed, never the history of the conversation that worked there; `dev --continue` and `dev --resume` reopen history.

| Entry                         | Effect                                                                                                                                                                                                                |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `dev --task [task-id]`        | Open a new conversation in a paused workspace of the repository: the choice from the [launch list](launcher.md#resume-paused-work), or the exact task                                                                 |
| `/workspace resume [task-id]` | Switch this conversation there. Without an ID it lists the repository's paused workspaces; an exact ID selects directly, and lists that task's workspaces when it retains several                                     |
| The first write               | Before a write would [isolate](workspace-admission.md#admission-and-isolation) the lead from its own checkout because a paused task holds it, dev asks once whether to continue that task there or to work separately |

`/workspace resume` is refused while a turn is running, a checkout switch is pending, or the conversation has live shells or work, and the list needs an interactive session. The switch starts no turn: the model reads the `dev/workspace-switch` message on its next one.

The question names the paused task's head, its count of changed files and its last use. It waits for an answer without a timeout, so an unattended turn stays on it, and another write of the conversation admitted meanwhile waits for that answer instead of asking again. It appears only for a lead with an interactive UI, on a native write, a `bash` call or a `!` command, when the holder is resumable; children, delegated writers, the `workspace` and `work` tools and native writes into another repository are never asked.

- **Continue that task here** binds the conversation to the task and admits it as that task's writer under a new acquisition, in place: same checkout, same session, uncommitted files included, and the call that asked proceeds. No message is sent to the model; the dialog is the user's only signal, and the model reads the checkout from Git as with `dev --task` and `/new`.
- **Work separately** isolates exactly as an unasked write does.
- Dismissing the question refuses the call, ends the turn and changes nothing; the next write asks again. A `!` command is not run.

If the reservation changed while the question was open, nothing is attached and the write is admitted afresh: another question for a task paused again, the checkout itself once released, or isolation from a task in use. A change during the admission itself refuses the call with a request to retry.

## Behavior

### Session commands

The same conversation cannot attach in two dev sessions, even across installations. See [automatic history cleanup](launcher-state.md#automatic-history-cleanup) for conversation retention and [ADR 0010](adr/0010-conversation-lifecycle.md#conversation-retention-admission) before changing deletion admission.

| Operation             | Behavior                                                                                                                                                                                                                                                                                                                                                                                                                        |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/resume`             | Attach the target before teardown; refusal preserves the current session                                                                                                                                                                                                                                                                                                                                                        |
| `/new`                | Keep the current task, checkout and working directory (falling back to the checkout root if that subdirectory is gone) when the leaving conversation has a task, after verifying before teardown that the task can be continued; refusal preserves the current session. A conversation without a task starts without one. Quit and launch `dev` again to start unrelated work; [sweeps](workspace-cleanup.md#sweep) run at quit |
| `/fork`               | Attach after teardown; authority refusal ends the session. Start a new conversation in the current workspace without the original task; first write isolates from the current commit, [if it has one](workspace-admission.md#admission-and-isolation). Commit changes first to carry them                                                                                                                                       |
| Confirmed replacement | Stop the leaving session's shells and work; `/new`, `/fork` and `/resume` are refused while a checkout switch is pending or unconfirmed                                                                                                                                                                                                                                                                                         |
| `/reload`             | Keep lead shells observed; see [work cancellation](work.md#cancellation-and-session-changes) for attempts                                                                                                                                                                                                                                                                                                                       |
| `!`, `!!`, lead bash  | Run dev's shell in the conversation's workspace                                                                                                                                                                                                                                                                                                                                                                                 |

### Model-visible messages

`/workspace` reports, sweep rows and tool results reach the model as minified JSON without repository, reservation or record identities, digests or timestamps. Use and operation IDs appear only in a reason, for the operations that block a checkout or may not have finished. `details` carry the full facts for [presentation](adr/0006-global-visual-layer.md).

| Source                                | Model-visible form                                                                                                                                                                                                       | `details`                                                                    |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------- |
| `/workspace` list and `inspect`       | `{repository, current, artifacts, checkouts}` or `{taskId, artifacts, checkouts}`; each checkout with task, path, head, origin, `result`, reason, `next`, and any uses (with a `run` ID if known) and pending operations | the `list` or `inspect` report with its views                                |
| `/workspace check`                    | one guidance sentence, then `{taskId, checkouts}` with each verdict as one string such as `finished (nothing-left)`, its reasons, target (the destination branch), evidence, inventory, `remaining` and `next`           | the `check` report with its assessments                                      |
| Other `/workspace` answers and errors | the text itself                                                                                                                                                                                                          | none                                                                         |
| Allocation sweep                      | the moment, then only rows that changed something: removed or released workspaces, task artifacts and review-required failures; a reason only where review is required                                                   | `{kind: 'sweep', receipt}`                                                   |
| Checkout switch                       | the `dev/workspace-switch` follow-up described under [admission and isolation](workspace-admission.md#admission-and-isolation), with the landed checkout path, head and any auto-created artifacts folder                | `{kind: 'switch', resumed, workspaceId, cwd, reason, head?, artifactsPath?}` |

A receipt whose rows are all retained, skipped or deferred is a `dev/workspace-receipt` session entry with the same `details`, outside model context; only an extension's entry renderer draws it. An admission refused for review is likewise a `dev/workspace-refusal` entry `{kind: 'refusal', reason, endedTurn, next}`: the model already holds the reason in the refused call's result, which is all the transcript shows without an entry renderer. Without a UI, receipts, refusals and answers print as text on stderr.

The `workspace` tool returns its full result in `details`. The model reads `isolate` as `already-isolated` or `requested` (with path and head); `artifacts` as `{artifacts, path}` (or `artifacts: switch-requested`, in which case dev creates the folder once the switch confirms and includes its path in `dev/workspace-switch`); `record-publication` as the verified file, its root, size, readback method and URL; and `resume` as `already-here` or `requested`. A requested switch is not confirmed until dev reports where the conversation works. When dev declines to request a switch, the refusal names why: the conversation is closing, its permission no longer matches it, dev cannot confirm an earlier switch or session change, its session or checkout changed meanwhile, or another switch or session change is in progress.
