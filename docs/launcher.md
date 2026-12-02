# Launcher

## Purpose

`dev` opens Pi in a working project with dev's extensions, shared skills, and one profile. One installation checkout serves every repository; private state stays out of projects and Git.

[Launcher profiles](launcher-profiles.md) covers the profile manifest and skill precedence. [Launcher state and history](launcher-state.md) covers storage paths and automatic history cleanup.

## Use

From any project:

```bash
dev                                         # open here with saved or default profile
dev --cwd PATH                              # use PATH as the working project
dev --profile NAME                          # select a profile for this session
dev --save-profile NAME                     # save this repository's profile preference
dev --continue                              # resume newest session for this launch directory
dev --task [TASK-ID]                        # open a new conversation in paused work of this repo
dev --resume PATH.jsonl                     # resume a specific Pi session
dev --data-home PATH                        # select private storage (also DEV_DATA_HOME)
dev --diagnostics                           # print resolved paths, Pi installation and resources
dev --probe-runtime                         # create a runtime without the TUI or a model call
dev --help
dev workspace ...                           # workspace observation and release commands
dev browser [status|revoke|enable]          # authenticated Chrome profile copy for read_url
dev update [--remote NAME] [--branch NAME]  # fast-forward dev, then run pi update --all
```

### Maintenance

Run from the installation checkout (`dev update` works from any directory and accepts only `--remote` and `--branch`):

```bash
npm ci && npm run setup && npm link --ignore-scripts    # install deps, init state, link dev
npm run setup -- --data-home PATH                       # init an explicit data home
npm run update -- --remote origin --branch main         # fast-forward dev, then pi update --all
npm run upgrade                                         # alias for update
npm run rollback -- --ref REVISION                      # detach at a revision
npm run profile [-- --data-home PATH]                   # private usage report
npm run pi:update                                       # verify latest Pi and deps; open one PR
npm unlink --global dev-pi-environment --ignore-scripts # unlink dev; keep checkout and data
```

- Close every dev TUI before `setup`, `update`, `rollback`, or `upgrade` (exclusive installation admission). `pi:update` runs beside open sessions ([Upgrade](upgrade.md#before-starting)).
- `update` and `rollback` require a clean checkout, prepare the native addon and bundled entrypoints ([Development](DEVELOPMENT.md#native-addon)), and refuse revisions that would track `.dev/`. `update` reinstalls deps when `package-lock.json` changes, then runs `pi update --all`.
- Relink with `npm link` after moving the checkout. Source edits take effect on the next launch.

## Behavior

### Startup cache

Dev enables Node's compile cache at `~/Library/Caches/dev/node-compile-cache` (override with `NODE_COMPILE_CACHE`, disable with `NODE_DISABLE_COMPILE_CACHE=1`). Spawned commands do not inherit dev's default cache setting. Help, diagnostics, save-only, update, and browser commands do not start the workspace worker.

### Update check

When the checkout is on `main`, interactive launches check `origin/main` in the background at most once every 24 hours (`PI_OFFLINE=1` disables it), cache the result in `update-check.json` ([data home](launcher-state.md#state)), and show a TUI notice naming `dev update` when new commits exist.

### Outside a Git repository

Launching a new conversation outside a Git repo offers direct visible subdirectories containing `.git` (most recently used first, then by name). If none exist, it offers to run `git init` there (following [no-commit admission rules](workspace-admission.md#admission-and-isolation)). Home directory, filesystem root, and non-TTY launches exit 1.

### Resume paused work

`dev --task` lists this repository's [paused work](workspace.md#resume-paused-work) (head, last use, path) and opens a new conversation bound to the selected task's workspace with its uncommitted files. `dev --task TASK-ID` selects directly unless that task retains multiple workspaces. Outside a repo, the repository picker runs first.

### Tool output toggle

Ctrl+O expands and collapses tool output while suppressing Pi's `Tool output: expanded` / `collapsed` status lines.

### Program status

The launcher constructs Pi's interactive terminal from Pi's terminal module so dev can report `working` while background work will resume the lead ([work status](work-status.md#program-status), [ADR 0002](adr/0002-session-owned-background-work.md#pi-build)).

### Resume and quit

`--continue` picks the newest session matching the launch directory's `cwd` (sessions started via `--task` record the workspace's path) and does not fall back to older sessions if refused. Both `--continue` and `--resume` refuse sessions open in another dev instance or with mismatched workspace/Git identity, leaving refused session files untouched. See [session commands](workspace.md#session-commands) and [quit and interruption](workspace-cleanup.md#quit-and-interruption).
