# ADR 0005: Scoped admission for concurrent dev sessions

Coordinate cooperating dev runtimes with account-wide workspace reservations and kernel-lock gates, using the checkout as the contention unit ([#18](https://github.com/taekwondodev/dev/issues/18), [#27](https://github.com/taekwondodev/dev/issues/27#issuecomment-5795675435), [#31](https://github.com/taekwondodev/dev/issues/31#issuecomment-5798717688)). This is cooperative coordination, not an OS sandbox.

## Gates, identity, and lock ordering

- **`flock(2)` `.lock` files:** Chosen over SQLite lock DBs, a global mutex, or PID files ([#394](https://github.com/taekwondodev/dev/issues/394)) so process death and worker termination release locks automatically (`LOCK_UN` before `close(2)` prevents forked pre-`exec` children holding released descriptions). Lock files stay on disk because unlinking splits ownership across inodes.
- **Installation-local conversation lock cleanup:** Unlinking accumulated installation-local conversation locks is safe only under exclusive installation admission (every claim happens under shared admission). Post-acquire inode rechecking was rejected because it taxes every claim instead of the rare remover ([PR #308](https://github.com/taekwondodev/dev/pull/308)). Account-wide gates are never unlinked.
- **Lock order:** Acquire repository structure gate, then unheld canonical path slots, then short DB transactions. The upgrade worktree (`npm run pi:update` / `npm run update`) is the lone exception: it holds its path slot for minutes and takes the structure gate non-blocking (`waitMs = 0`) so inverted order cannot deadlock. Publish authority DBs by exclusive rename (never hard links, which openers refuse).
- **Canonical path identity:** Repositories and checkouts are identified by canonical path rather than `(volume_uuid, inode)` ([#433](https://github.com/taekwondodev/dev/issues/433)) so `mv` or re-cloning does not permanently lock out a repository. Accepted limit: an `xcode-select` change for cached `/usr/bin/git` identity reads takes effect on next launch ([PR #310](https://github.com/taekwondodev/dev/pull/310)).

## Admission, handoffs, and process observation

- **Combined observation edge:** Sharing one checkout observation between writer admission and its scoped operation accepts one edge case: a stale host may settle an admitted scoped use before refusing a mismatched writer grant ([PR #310](https://github.com/taekwondodev/dev/pull/310)).
- **Turn-ending refusals and handoff abort:** Refusals requesting a handoff, parked host, or review return `{ block: true, terminate: true }` (thrown errors cannot request termination) and end the run via Pi's extension abort so a sibling tool call cannot continue the batch. This accepts Pi's Escape-like abort effects over an extra model turn in parked context ([#149](https://github.com/taekwondodev/dev/issues/149), [PR #153](https://github.com/taekwondodev/dev/pull/153)). Keep handoff abort separate from background-work cancellation.
- **Read-only leaf inheritance:** A read-only leaf inherits its coordinator's workspace via the attachment's process grant so reviewers see uncommitted files without broader selection authority ([#19](https://github.com/taekwondodev/dev/issues/19)).
- **Process observation limits:** Confirm checkout identity only on release/settle facts so checkout replacement never interrupts process-family tracking ([#177](https://github.com/taekwondodev/dev/issues/177)). Accepted limit: a process detaching into a new session before observation can escape tracking; `unknown` is absorbing with no repair command ([#34](https://github.com/taekwondodev/dev/issues/34#issuecomment-5799183185)).

## Executable extensions

Trust Pi and installed extensions rather than sandboxing arbitrary plugins ([#36](https://github.com/taekwondodev/dev/issues/36#issuecomment-5815706403)). Classify tool effects by origin, never by tool name alone; trust does not exempt project writes. See [SECURITY](../../SECURITY.md).
