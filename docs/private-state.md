# Private state maintenance

## Relocating private state

Stop dev runtimes and inventory dev-owned metadata before moving private state. Preserve permissions, update operational pointers into the moved data home, and leave historical conversation text unchanged. Credentials, `profiles/`, and the Pi installation remain outside the operation. Never force-add `.dev/`.

## Discarding obsolete state

When changing a dev-owned format, delete old-shape data in the same change and note renamed or reshaped files in the commit/PR description. Stop affected runtimes and maintenance operations first; never unlink a lock file held by a live process (it splits ownership across inodes). Leave coordination lock files on disk during normal operation.

| Changed format                                   | Delete                                                                                                                            |
| ------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------- |
| Workspace authority, including managed worktrees | `~/Library/Application Support/dev/workspace-authority/`, then `git worktree prune` in each repository that had managed worktrees |
| Attempt state                                    | `<data-home>/work/attempts.sqlite` (and `-wal`, `-shm`, `-journal`) plus `<data-home>/work/attempts/`                             |
| Dev metadata in conversations                    | `<data-home>/sessions/` and `<data-home>/child-sessions/`                                                                         |
| Profile preferences                              | `<data-home>/preferences/`                                                                                                        |
| Browser profile copy                             | `<data-home>/browser/` (only after Chrome and helpers are stopped)                                                                |
| Usage reports                                    | `<data-home>/usage/`                                                                                                              |
| Upgrade staging                                  | `<installation>/.dev/upgrade/`                                                                                                    |
| Installation and conversation locks              | `<installation>/.dev/coordination/`, independent of data-home overrides                                                           |

Cover the default `.dev/` data home and every explicit `--data-home` / `DEV_DATA_HOME` override in use. Delete or stop resuming external `--resume PATH` files written by dev in an old format; leave unrelated Pi history alone.
