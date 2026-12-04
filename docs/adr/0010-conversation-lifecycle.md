# ADR 0010: Conversation transitions and retention

Builds on [ADR 0005](0005-scoped-runtime-coordination.md).

## Retention admission

- **Under workspace authority:** Conversation deletion stays under workspace coordination ([#167](https://github.com/taekwondodev/dev/issues/167)), separate from workspace release. Inventory runs outside deletion admission so history scans never block navigation; quota counts skip opening the authority worker when within quota ([#394](https://github.com/taekwondodev/dev/issues/394)).
- **One-shot cleanup process:** Runs detached with its own installation/source claims. A thread cannot outlive the launcher; a daemon adds an unnecessary long-lived owner. Preference publication and temp-file deletion share exclusion because age or filename cannot prove abandonment.

## Transitions and session commands

- **Joining a paused task ([#323](https://github.com/taekwondodev/dev/issues/323), [#402](https://github.com/taekwondodev/dev/issues/402)):** Keeps [#28](https://github.com/taekwondodev/dev/issues/28#issuecomment-5795841426)'s rule that a paused reservation occupies its checkout by asking interactively instead of auto-isolating. The dialog has no timeout (choosing for the user or ending a turn would violate explicit selection). Asking at launch or matching by cwd were rejected. Continuing via dialog, `dev --task`, or `/new` injects no model message (reversing [#326](https://github.com/taekwondodev/dev/issues/326)) so the agent reads Git state directly.
- **Switching an empty conversation:** Writes Pi's initial header/entries only after Pi's switch and shutdown handlers run, right before reopening. Writing earlier was rejected (loses extension entries and leaves an orphan file on cancel); refusing empty switches was rejected because `/workspace resume` is most useful right after launch.
- **`/new`, `/fork`, and `/import`:** `/new` continues the current task/checkout after pre-teardown verification ([#402](https://github.com/taekwondodev/dev/issues/402)); a race or surviving process after teardown ends the session (accepted limit). `/fork` starts a new task. `/import` is left to Pi behind the conversation lock only.
- **Non-atomic cross-repo transitions:** Preserve uncertain source/destination facts for recovery rather than rolling back a transition that may have reached the host.
