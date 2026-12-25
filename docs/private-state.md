# Private state maintenance

Stop affected dev runtimes before moving or deleting private state. Never unlink a lock file held by a live process (it splits ownership across inodes), and never touch credentials, `~/.pi/agent/` user state, or `profiles/`.

## Discarding obsolete state after format changes

| Changed format                                   | Delete (default `.dev/` and any `--data-home` / `DEV_DATA_HOME`)                                                                  |
| ------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------- |
| Workspace authority, including managed worktrees | `~/Library/Application Support/dev/workspace-authority/`, then `git worktree prune` in each repository that had managed worktrees |
| Attempt state                                    | `<data-home>/work/attempts.sqlite` (`-wal`, `-shm`, `-journal`) plus `<data-home>/work/attempts/`                                 |
| Dev metadata in conversations                    | `<data-home>/sessions/` and `<data-home>/child-sessions/`                                                                         |
| Profile preferences                              | `<data-home>/preferences/`                                                                                                        |
| Browser profile copy                             | `<data-home>/browser/` (only after Chrome and helpers are stopped)                                                                |
| Usage reports                                    | `<data-home>/usage/`                                                                                                              |
| Upgrade staging                                  | `<installation>/.dev/upgrade/`                                                                                                    |
| Pi declaration link                              | `<installation>/.dev/pi-release` (recreated by `npm run types:pi`)                                                                |
| Installation and conversation locks              | `<installation>/.dev/coordination/`                                                                                               |

Delete or stop resuming external `--resume PATH` files written by dev in an old format; leave unrelated Pi history alone.
