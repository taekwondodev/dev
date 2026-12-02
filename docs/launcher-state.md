# Launcher state and history

Part of the [launcher guide](launcher.md).

## Automatic history cleanup

Interactive startup (debounced to once per 24 hours per data home) and graceful exit spawn a detached, one-shot cleanup pass (`src/conversation-retention.ts` owns quotas and ordering). Help, diagnostics, runtime probes, and save-only commands skip it.

Each pass trims inactive lead and child conversations to their count quotas (protecting live conversations, retained tasks, pending switches, and unresolved work), applies [attempt retention](work.md#state), removes abandoned preference temps, and deletes stale installation conversation lock files once no runtime of that installation is active. Unrecognized files and links stay untouched; errors never fail startup or exit. See [ADR 0010](adr/0010-conversation-lifecycle.md#conversation-retention-admission) for deletion admission.

## State

| Location                                                  | Content                                                                                                               |
| --------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| Installation checkout                                     | Code, version-controlled defaults in `config/`, and Git-ignored personal `profiles/`                                  |
| Working project                                           | Project files and native project instructions                                                                         |
| `<installation>/.dev/`                                    | Default private data home: sessions, child sessions, work store/logs, usage reports, preferences, update cache        |
| `<data-home>/browser/`                                    | Browser state and authenticated profile copy ([Read URL](web-read.md#state))                                          |
| `<installation>/.dev/coordination/`                       | Installation admission and conversation claims (independent of `--data-home`)                                         |
| `<installation>/.dev/dist/` and `.dev/native/`            | [Bundled entrypoints](DEVELOPMENT.md#setup) and [native addon](DEVELOPMENT.md#native-addon) binaries                  |
| `<installation>/.dev/upgrade/`                            | Upgrade `worktree/`, Pi candidate `pi/`, and `report.md`                                                              |
| Pi's [credential store](../SECURITY.md#what-to-watch-for) | Shared Pi auth for lead and children (`/login` updates it)                                                            |
| `~/Library/Application Support/dev/workspace-authority/`  | Account-wide workspace records, gates, managed worktrees, and [task artifacts](workspace-admission.md#task-artifacts) |

`--data-home` and `DEV_DATA_HOME` relocate private runtime data only. Never force-add `.dev/` ([SECURITY](../SECURITY.md#what-to-watch-for)). An invalid stored profile preference stops launch with exit 1 naming the file; delete it under `<data-home>/preferences/` and save again ([discard obsolete state](private-state.md#discard-obsolete-state)).
