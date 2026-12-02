# Workspace

The workspace authority coordinates dev conversations and children without treating an entire repository as one writer: reservations retain work across sessions, admission isolates competing writers, sweeps release finished work, and explicit task release lets the user discard what remains. [GLOSSARY](../GLOSSARY.md#workspace) defines the terms and [ADR 0005](adr/0005-scoped-runtime-coordination.md) records the design.

This guide covers commands, resuming paused work, session commands, and model-visible messages. [Workspace admission](workspace-admission.md) covers admission, native writes, task artifacts, and process uses. [Workspace cleanup](workspace-cleanup.md) covers completion, sweeps, release, quit, exit codes, and stored state.

## Use

Terminal commands are read-only except `release`:

```bash
dev workspace                       # list this repository's tasks and workspaces
dev workspace inspect <task-id>     # inspect one task across repositories and its next safe action
dev workspace check <task-id>       # assess completion, target, blockers and evidence
dev workspace release <task-id>     # interactively confirm clearing every workspace of the task
dev workspace release pre-existing  # interactively confirm clearing ended sessions' uses of unreserved checkouts
```

In a session, `/workspace`, `/workspace inspect`, and `/workspace check` mirror the terminal commands (treating the current session as ending at quit). `/workspace release` only prints the terminal command and deletes nothing. `/workspace resume [task-id]` switches to [paused work](#resume-paused-work).

Lead `workspace` tool actions (`describeTool('workspace')` owns the exact schema):

| Action               | Effect                                                                                                                              |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `isolate`            | Allocate a managed worktree (detached or on a branch) and switch at turn end without copying uncommitted files                      |
| `artifacts`          | Create and return the [task artifact directory](workspace-admission.md#task-artifacts)                                              |
| `resume`             | End the turn and switch to a retained workspace (refused while live shells or work exist)                                           |
| `set-target`         | Set the destination branch checked for merged commits                                                                               |
| `record-publication` | Verify exact readback of an already-published issue/PR file in the workspace or task artifact directory and record cleanup evidence |

The tool uploads nothing and fetches no refs.

### Resume paused work

Paused work is a [paused workspace](../GLOSSARY.md#workspace) (`result: "paused"`). Resuming restores the workspace and task identity, not conversation history (use `dev --continue` or `dev --resume` for history):

| Entry                         | Effect                                                                                                                           |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `dev --task [task-id]`        | Open a new conversation in a paused workspace of this repository ([launcher](launcher.md#resume-paused-work))                    |
| `/workspace resume [task-id]` | Switch this conversation to a paused workspace (refused during a turn, pending switch, or live shells/work)                      |
| First write on a paused task  | Interactive lead prompt before isolating: **Continue that task here** (bind in place), **Work separately** (isolate), or dismiss |

## Behavior

### Session commands

One conversation cannot attach in two dev sessions, even across installations. See [history cleanup](launcher-state.md#automatic-history-cleanup) and [ADR 0010](adr/0010-conversation-lifecycle.md#conversation-retention-admission) for retention rules.

| Operation             | Behavior                                                                                                                                                                     |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/resume`             | Attach the target before teardown; refusal preserves the current session                                                                                                     |
| `/new`                | Keep the current task, checkout, and working directory when continuing a task; quit and relaunch `dev` for unrelated work ([sweeps](workspace-cleanup.md#sweep) run at quit) |
| `/fork`               | Start a new conversation in the current workspace without the original task; first write isolates from the current commit if one exists                                      |
| Confirmed replacement | Stop leaving shells and work; `/new`, `/fork`, and `/resume` are refused while a checkout switch is pending or unconfirmed                                                   |
| `/reload`             | Keep lead shells observed; close work attempts ([work cancellation](work.md#cancellation-and-session-changes))                                                               |
| `!`, `!!`, lead bash  | Run dev's shell in the conversation's workspace                                                                                                                              |

### Model-visible messages

`/workspace` outputs, sweep rows, and tool results reach the model as minified JSON without internal record IDs or timestamps; `details` carry full structured data for UI extensions ([ADR 0006](adr/0006-global-visual-layer.md)). No-op sweep receipts (`dev/workspace-receipt`) and review refusals (`dev/workspace-refusal`) stay outside model context unless rendered by a UI extension (or printed to stderr without a UI). A requested checkout switch is not active until dev delivers the `dev/workspace-switch` follow-up naming the landed path and head.
