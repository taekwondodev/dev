from __future__ import annotations

import fcntl
import json
import os
import pty
import re
import select
import signal
import struct
import sys
import tempfile
import termios
import time
from dataclasses import dataclass
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
ESCAPES = re.compile(
    r'\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b_[^\x1b]*\x1b\\|\x1b[78]'
)

_active_pid: int | None = None


@dataclass(frozen=True)
class Action:
    name: str
    trigger: str
    keys: str = ''
    delay: float = 0.0
    occurrence: int = 1
    plain: bool = False
    send_signal: int | None = None
    signal_pid: str | None = None


@dataclass(frozen=True)
class Probe:
    script: str
    passed_marker: str
    actions: tuple[Action, ...]
    timeout: float = 240.0
    fixture_marker: str | None = None
    inputs_marker: str | None = None
    expect: tuple[str, ...] = ()
    expect_raw: tuple[str, ...] = ()
    expect_raw_order: tuple[str, ...] = ()
    reject_raw_after: tuple[str, tuple[str, ...]] = ('', ())
    env: tuple[tuple[str, str], ...] = ()


STUB_ACTIONS = (
    Action('pending', 'DEV36_INITIAL_AGENT_START',
           'queued while the stale native/custom batch was pending\r'),
    Action('bash-one', 'DEV36_READY_FOR_BASH', '\x15!echo dev36-one | tee user-bash-one.txt\r'),
    Action('bash-two', 'DEV36_BASH_RESULT_1', '!!echo dev36-two | tee user-bash-two.txt\r'),
    Action('start-work', 'DEV36_READY_FOR_WORK', 'start background work\r'),
    Action('agent-abort', 'DEV36_READY_FOR_AGENT_ABORT', 'non-user agent abort probe\r'),
    Action('genuine-cancel', 'DEV36_AGENT_ABORTED_WITHOUT_ESCAPE_CANCELLED_WORK',
           'genuine terminal Escape cancellation\r'),
    Action('provider-escape', 'DEV36_CANCEL_PROVIDER_STARTED', '\x1b'),
    Action('retained-work', 'DEV36_READY_FOR_RETAINED_WORK', 'start retained work\r'),
    Action('resume-ambiguous', 'DEV36_READY_FOR_AMBIGUOUS_RESUME', 'resume the retained task\r'),
    Action('resume-live', 'DEV36_READY_FOR_LIVE_RESUME', 'resume its first workspace\r'),
    Action('resume-explicit', 'DEV36_READY_FOR_EXPLICIT_RESUME', 'resume it now\r'),
    Action('resume-refused', 'DEV36_READY_FOR_REFUSED_SWITCH', 'resume the other workspace\r'),
    Action('resume-failure', 'DEV36_READY_FOR_FAILED_HANDOFF', 'resume the failing task\r'),
)


TUI_STOPPED = '\x1b[?2004l'

QUIT_ACTIONS = (
    Action('quit', ' interrupt · ', '\x15/quit\r', delay=0.08),
)


PROBES = {

    'compaction': Probe(
        script='tests/workspace/compaction-pty-probe.ts',
        passed_marker='DEV_COMPACTION_PTY_PASSED ',
        timeout=120.0,
        actions=(
            Action('idle-escape', 'DEV_COMPACTION_IDLE_ESCAPE', '\x1b'),
            Action('ready-escape', 'DEV_COMPACTION_READY_ESCAPE', '\x1b[27u'),
        ),
    ),

    'stub': Probe(
        script='tests/workspace/workspace-host-pty-probe.ts',
        passed_marker='DEV36_TUI_HOST_PROBE_PASSED ',
        fixture_marker='DEV36_FIXTURE ',
        inputs_marker='DEV36_INPUTS ',
        actions=STUB_ACTIONS,
    ),

    'real': Probe(
        script='tests/workspace/workspace-host-real-authority-probe.ts',
        passed_marker='DEV_REAL_AUTHORITY_PROBE_PASSED ',
        actions=(
            Action('user-bash', 'DEV_REAL_AUTHORITY_READY_FOR_USER_BASH',
                   '\x15!printf user-bash > user.txt\r'),
            Action('reload', 'DEV_REAL_AUTHORITY_READY_FOR_RELOAD', '\x15/reload\r'),
            Action('quit', 'DEV_REAL_AUTHORITY_READY_FOR_QUIT', '\x15/quit\r', delay=0.08),
        ),
        expect=('✓ 1 worktree removed',),
    ),

    'paused-tool-call': Probe(
        script='tests/workspace/workspace-host-real-authority-probe.ts',
        passed_marker='DEV_PAUSED_TOOL_PROBE_PASSED ',
        timeout=180.0,
        actions=(
            Action('dismiss-first', 'Continue that task here', '\x1b', delay=0.06, occurrence=1),
            Action('retry-prompt', 'DEV_PAUSED_TOOL_READY_FOR_RETRY', 'try writing again\r'),
            Action('select-separate', 'Work separately', '\x1b[B', delay=0.06, occurrence=2),
            Action('confirm-separate', '→ Work separately', '\r', plain=True),
        ),
        expect=('This checkout holds a paused task on feat/paused', 'Work separately'),
        env=(('DEV_REAL_AUTHORITY_MODE', 'paused-tool-call'),),
    ),

    'teca-sandbox': Probe(
        script='tests/workspace/workspace-host-real-authority-probe.ts',
        passed_marker='DEV_TECA_SANDBOX_PROBE_PASSED ',
        timeout=180.0,
        actions=(
            Action('approve-host', 'Run on host', '\r', delay=0.06, occurrence=1),
            Action('deny-host', 'Run on host', '\x1b', delay=0.06, occurrence=2),
            Action('user-bash', 'DEV_TECA_READY_FOR_USER_BASH',
                   '\x15!printf host-bang > host-bang.txt\r'),
        ),
        expect=('run on macOS host?', 'Run on host'),
        env=(('DEV_REAL_AUTHORITY_MODE', 'teca-sandbox'),),
    ),

    'cleanup': Probe(
        script='tests/workspace/workspace-launcher-tui-probe.ts',
        passed_marker='DEV_LAUNCHER_TUI_PROBE_PASSED ',
        inputs_marker='DEV_LAUNCHER_TUI_INPUTS ',
        timeout=240.0,
        actions=QUIT_ACTIONS,
        expect=('✓ 1 checkout released', '✓ 1 worktree removed'),
        env=(('LAUNCHER_TUI_CLEANUP', '1'),),
    ),

    'quit': Probe(
        script='tests/workspace/workspace-launcher-tui-probe.ts',
        passed_marker='DEV_LAUNCHER_TUI_PROBE_PASSED ',
        inputs_marker='DEV_LAUNCHER_TUI_INPUTS ',
        timeout=240.0,
        actions=QUIT_ACTIONS,
        expect=('Cleaning up checkouts…', '✓ 1 checkout released', '✓ 1 worktree removed'),
        expect_raw=('\x1b]9;4;3\x07', '\x1b]9;4;1;100\x07', '\x1b[32m'),
        reject_raw_after=(TUI_STOPPED, ('Exit 0',)),
        env=(('TERM_PROGRAM', 'rex'), ('LAUNCHER_TUI_FAULT', 'slow-sweep')),
    ),

    'quit-release': Probe(
        script='tests/workspace/workspace-launcher-tui-probe.ts',
        passed_marker='DEV_LAUNCHER_TUI_PROBE_PASSED ',
        inputs_marker='DEV_LAUNCHER_TUI_INPUTS ',
        timeout=240.0,
        actions=(*QUIT_ACTIONS, Action('confirm', '[y = release, Enter = keep]', 'y\r', delay=0.06)),
        expect=('dev workspace release {TASK}',
                'Release 1 task (1 managed worktree)? [y = release, Enter = keep]',
                '✓ 1 worktree removed'),
        env=(('LAUNCHER_TUI_MISSING_WORKTREE', 'release'),),
    ),

    'quit-empty': Probe(
        script='tests/workspace/workspace-launcher-empty-quit-probe.ts',
        passed_marker='DEV_EMPTY_QUIT_PROBE_PASSED ',
        actions=QUIT_ACTIONS,
        expect_raw=('\x1b]9;4;1;100\x07',),
        reject_raw_after=(TUI_STOPPED, ('\x1b_G', '\x1b[?25l', 'Cleaning up checkouts',
                                        'No checkouts kept for a task', 'Exit 0')),
        env=(('TERM_PROGRAM', 'rex'), ('PI_IMAGE_PROTOCOL', 'kitty'),
             ('LAUNCHER_TUI_FAULT', 'fast-empty-sweep')),
    ),

    'quit-empty-slow': Probe(
        script='tests/workspace/workspace-launcher-empty-quit-probe.ts',
        passed_marker='DEV_EMPTY_QUIT_PROBE_PASSED ',
        actions=QUIT_ACTIONS,
        expect_raw_order=(TUI_STOPPED, '\x1b]9;4;3\x07', 'Cleaning up checkouts…',
                          '\r\x1b[2K', '\x1b]9;4;1;100\x07'),
        reject_raw_after=(TUI_STOPPED, ('\x1b_G', 'No checkouts kept for a task', 'Exit 0')),
        env=(('TERM_PROGRAM', 'rex'), ('PI_IMAGE_PROTOCOL', 'kitty'),
             ('LAUNCHER_TUI_FAULT', 'slow-sweep')),
    ),

    'repo-picker': Probe(
        script='tests/workspace/workspace-launcher-picker-probe.ts',
        passed_marker='DEV_PICKER_PROBE_PASSED ',
        inputs_marker='DEV_PICKER_INPUTS ',
        actions=(
            Action('filter', 'Open dev in:', 'al', delay=0.05),
            Action('open', 'filter al', '\r', plain=True),
            Action('pwd', ' interrupt · ',
                   '\x15!pwd > "{CWD_FILE}" && printf "picker-cwd-%s" ok\r', delay=0.08),
            Action('quit', 'picker-cwd-ok', '\x15/quit\r', delay=0.08, plain=True),
        ),
        expect=('picker-cwd-ok',),
        expect_raw_order=('Open dev in:', 'beta', 'alpha', 'Open here without Git', '\x1b[J',
                          ' interrupt · ', '<inline:dev:workspace-host>'),
        reject_raw_after=('Open dev in:', ('\x1b[3J', '<inline:dev:non-git-host>',
                                           'No checkouts kept for a task', 'Exit 0')),
    ),

    'repo-picker-cancel': Probe(
        script='tests/workspace/workspace-launcher-picker-probe.ts',
        passed_marker='DEV_PICKER_PROBE_PASSED ',
        inputs_marker='DEV_PICKER_INPUTS ',
        actions=(
            Action('paste', 'Open dev in:', '\x1b[200~ab\x1b]0;owned\x07\x1b[201~', delay=0.08),
            Action('cancel', 'ab]0;owned', '\x1b', delay=0.08),
        ),
        expect=('No matching repositories',),
        reject_raw_after=('Open dev in:', ('\x1b[3J', ' interrupt · ', '\x1b]0;owned')),
        env=(('LAUNCHER_PICKER', 'cancel'),),
    ),

    'repo-init': Probe(
        script='tests/workspace/workspace-launcher-picker-probe.ts',
        passed_marker='DEV_PICKER_PROBE_PASSED ',
        inputs_marker='DEV_PICKER_INPUTS ',
        actions=(
            Action('ignored', 'Initialize a repository here', 'x', delay=0.05),
            Action('select-init', 'Initialize a repository here', '\x1b[B', delay=0.05),
            Action('initialize', '→ Initialize a repository here', '\r', plain=True),
            Action('pwd', ' interrupt · ',
                   '\x15!pwd > "{CWD_FILE}" && printf "picker-cwd-%s" ok\r', delay=0.08),
            Action('quit', 'picker-cwd-ok', '\x15/quit\r', delay=0.08, plain=True),
        ),
        expect=('picker-cwd-ok',),
        expect_raw_order=('is not a Git repository.', 'Open here without Git',
                          'Initialize a repository here', 'git init',
                          'enter', 'open', '\x1b[J', ' interrupt · '),
        reject_raw_after=('Initialize a repository here',
                          ('\x1b[3J', 'filter x', 'No checkouts kept for a task', 'Exit 0')),
        env=(('LAUNCHER_PICKER', 'init'),),
    ),

    'non-git-empty': Probe(
        script='tests/workspace/workspace-launcher-picker-probe.ts',
        passed_marker='DEV_PICKER_PROBE_PASSED ',
        inputs_marker='DEV_PICKER_INPUTS ',
        actions=(
            Action('open-non-git', 'Open here without Git', '\r', delay=0.08),
            Action('user-bash', ' interrupt · ',
                   "\x15!printf 'nongit-bash-%s' ok > nongit.txt; cat nongit.txt\r", delay=0.08),
            Action('resume-open', 'nongit-bash-ok', '\x15/resume\r', delay=0.08),
            Action('resume-all', 'No sessions in current folder', '\t', delay=0.06),
            Action('resume-pick-git', '› earlier', '\r', delay=0.06, plain=True),
            Action('quit', 'Quit and reopen dev inside that repository', '\x15/quit\r', delay=0.08),
        ),
        expect=('Quit and reopen dev inside that repository to resume a Git-repository conversation.',),
        expect_raw_order=('is not a Git repository.', 'Open here without Git',
                          'Initialize a repository here', '\x1b[J', ' interrupt · ',
                          '<inline:dev:non-git-host>'),
        reject_raw_after=('Open here without Git',
                          ('\x1b[3J', '<inline:dev:workspace-host>', 'Cleaning up checkouts',
                           'No checkouts kept for a task', 'Exit 0')),
        env=(('LAUNCHER_PICKER', 'non-git-empty'),),
    ),

    'repo-init-cancel': Probe(
        script='tests/workspace/workspace-launcher-picker-probe.ts',
        passed_marker='DEV_PICKER_PROBE_PASSED ',
        inputs_marker='DEV_PICKER_INPUTS ',
        actions=(
            Action('cancel', 'Initialize a repository here', '\x1b', delay=0.08),
        ),
        reject_raw_after=('Initialize a repository here', ('\x1b[3J', ' interrupt · ')),
        env=(('LAUNCHER_PICKER', 'init-cancel'),),
    ),

    'repo-init-home': Probe(
        script='tests/workspace/workspace-launcher-picker-probe.ts',
        passed_marker='DEV_PICKER_PROBE_PASSED ',
        inputs_marker='DEV_PICKER_INPUTS ',
        actions=(
            Action('open-non-git', 'Open here without Git', '\r', delay=0.08),
            Action('pwd', ' interrupt · ',
                   '\x15!pwd > "{CWD_FILE}" && printf "picker-cwd-%s" ok\r', delay=0.08),
            Action('quit', 'picker-cwd-ok', '\x15/quit\r', delay=0.08, plain=True),
        ),
        expect=('picker-cwd-ok',),
        expect_raw_order=('~', 'is not a Git repository.', 'Open here without Git',
                          'no Git repository', '\x1b[J', ' interrupt · ',
                          '<inline:dev:non-git-host>'),
        reject_raw_after=('DEV_PICKER_INPUTS ', ('Initialize a repository here',
                                                 '<inline:dev:workspace-host>',
                                                 'Cleaning up checkouts', 'Exit 0')),
        env=(('LAUNCHER_PICKER', 'init-home'),),
    ),

    'home-recent-repo': Probe(
        script='tests/workspace/workspace-launcher-picker-probe.ts',
        passed_marker='DEV_PICKER_PROBE_PASSED ',
        inputs_marker='DEV_PICKER_INPUTS ',
        actions=(
            Action('filter', 'Open dev in:', 'be', delay=0.05),
            Action('open', 'filter be', '\r', plain=True),
            Action('pwd', ' interrupt · ',
                   '\x15!pwd > "{CWD_FILE}" && printf "picker-cwd-%s" ok\r', delay=0.08),
            Action('quit', 'picker-cwd-ok', '\x15/quit\r', delay=0.08, plain=True),
        ),
        expect=('picker-cwd-ok',),
        expect_raw_order=('~', 'Open dev in:', 'Open here without Git', 'beta', '~/Developer/beta',
                          '\x1b[J', ' interrupt · ', '<inline:dev:workspace-host>'),
        reject_raw_after=('DEV_PICKER_INPUTS ', ('Initialize a repository here', '\x1b[3J',
                                                 '<inline:dev:non-git-host>',
                                                 'No checkouts kept for a task', 'Exit 0')),
        env=(('LAUNCHER_PICKER', 'home-recent'),),
    ),

    'ask-continue': Probe(
        script='tests/workspace/workspace-launcher-picker-probe.ts',
        passed_marker='DEV_PICKER_PROBE_PASSED ',
        inputs_marker='DEV_PICKER_INPUTS ',
        actions=(
            Action('write', ' interrupt · ',
                   "\x15!printf 'dev-task-%s' written > bound.txt; cat bound.txt\r", delay=0.08),
            Action('continue', 'Continue that task here', '\r', delay=0.06),
            Action('quit', 'dev-task-written', '\x15/quit\r', delay=0.08),
            Action('decline', '[y = release, Enter = keep]', '\r', delay=0.06),
        ),
        expect=('This checkout holds a paused task on feat/paused', 'Work separately'),
        reject_raw_after=('Continue that task here', ('The user chose to continue it here',)),
        env=(('LAUNCHER_PICKER', 'ask'),),
    ),

    'ask-separate': Probe(
        script='tests/workspace/workspace-launcher-picker-probe.ts',
        passed_marker='DEV_PICKER_PROBE_PASSED ',
        inputs_marker='DEV_PICKER_INPUTS ',
        actions=(
            Action('write', ' interrupt · ',
                   "\x15!printf 'dev-task-%s' separate > separate.txt; cat separate.txt\r",
                   delay=0.08),
            Action('select-separate', 'Work separately', '\x1b[B', delay=0.06),
            Action('confirm-separate', '→ Work separately', '\r', plain=True),
            Action('write-isolated', 'checkout switched',
                   "\x15!printf 'isolated-%s' ok > isolated.txt; cat isolated.txt\r", delay=0.12),
            Action('quit', 'isolated-ok', '\x15/quit\r', delay=0.08),
            Action('decline', '[y = release, Enter = keep]', '\r', delay=0.06),
        ),
        expect=('This checkout holds a paused task on feat/paused', 'Work separately'),
        env=(('LAUNCHER_PICKER', 'ask-separate'),),
    ),

    'ask-dismiss': Probe(
        script='tests/workspace/workspace-launcher-picker-probe.ts',
        passed_marker='DEV_PICKER_PROBE_PASSED ',
        inputs_marker='DEV_PICKER_INPUTS ',
        actions=(
            Action('write-first', ' interrupt · ',
                   "\x15!printf 'dev-task-%s' dismissed > dismissed.txt\r", delay=0.08),
            Action('dismiss', 'Continue that task here', '\x1b', delay=0.06, occurrence=1),
            Action('write-second', 'Continue that task here',
                   "\x15!printf 'dev-task-%s' retried > retry.txt; cat retry.txt\r",
                   delay=0.35, occurrence=1),
            Action('continue-second', 'Continue that task here', '\r', delay=0.06, occurrence=2),
            Action('quit', 'dev-task-retried', '\x15/quit\r', delay=0.08),
            Action('decline', '[y = release, Enter = keep]', '\r', delay=0.06),
        ),
        expect=('This checkout holds a paused task on feat/paused', 'Work separately'),
        env=(('LAUNCHER_PICKER', 'ask-dismiss'),),
    ),

    'quit-release-declined': Probe(
        script='tests/workspace/workspace-launcher-tui-probe.ts',
        passed_marker='DEV_LAUNCHER_TUI_PROBE_PASSED ',
        inputs_marker='DEV_LAUNCHER_TUI_INPUTS ',
        timeout=240.0,
        actions=(*QUIT_ACTIONS, Action('decline', '[y = release, Enter = keep]', '\r', delay=0.06)),
        expect=('dev workspace release {TASK}',),
        env=(('LAUNCHER_TUI_MISSING_WORKTREE', 'decline'),),
    ),

    'quit-release-interrupt': Probe(
        script='tests/workspace/workspace-launcher-tui-probe.ts',
        passed_marker='DEV_LAUNCHER_TUI_PROBE_PASSED ',
        inputs_marker='DEV_LAUNCHER_TUI_INPUTS ',
        timeout=240.0,
        actions=(*QUIT_ACTIONS, Action('interrupt', '[y = release, Enter = keep]', '\x03', delay=0.06)),
        expect=('(cancelled)', 'Exit 130: release cancelled; nothing was released.'),
        env=(('LAUNCHER_TUI_MISSING_WORKTREE', 'interrupt'),),
    ),

    'quit-undelivered': Probe(
        script='tests/workspace/workspace-launcher-tui-probe.ts',
        passed_marker='DEV_LAUNCHER_TUI_PROBE_PASSED ',
        inputs_marker='DEV_LAUNCHER_TUI_INPUTS ',
        actions=(*QUIT_ACTIONS, Action('confirm', '[y = release, Enter = keep]', 'y\r', delay=0.06)),
        expect=('dev workspace release {TASK}',
                'Release 1 task (1 managed worktree)? [y = release, Enter = keep]',
                '✓ 1 worktree removed'),
        expect_raw=('\x1b[33mdev workspace release ', '\x1b[1mRelease 1 task (1 managed worktree)?\x1b[0m \x1b[33m[y = release, Enter = keep] \x1b[0m'),
        reject_raw_after=(TUI_STOPPED, ('Delivery to the destination branch', 'This deletes')),
        env=(('LAUNCHER_TUI_UNDELIVERED_WORKTREE', '1'), ('TERM_PROGRAM', 'other')),
    ),

    'quit-abandoned': Probe(
        script='tests/workspace/workspace-launcher-tui-probe.ts',
        passed_marker='DEV_LAUNCHER_TUI_PROBE_PASSED ',
        inputs_marker='DEV_LAUNCHER_TUI_INPUTS ',
        timeout=240.0,
        actions=(*QUIT_ACTIONS, Action('confirm', '[y = release, Enter = keep]', 'y\r', delay=0.06)),
        expect=('Not offered: dev workspace release {CRASHED_TASK}',
                'Release task {CRASHED_TASK} (1 managed worktree)? [y = release, Enter = keep]'),
        reject_raw_after=(TUI_STOPPED, ('A previous session ended', 'This deletes')),
        env=(('LAUNCHER_TUI_ABANDONED_USE', '1'),),
    ),

    'quit-self-remove': Probe(
        script='tests/workspace/workspace-launcher-tui-probe.ts',
        passed_marker='DEV_LAUNCHER_TUI_PROBE_PASSED ',
        inputs_marker='DEV_LAUNCHER_TUI_INPUTS ',
        timeout=240.0,
        actions=QUIT_ACTIONS,
        expect=('✓ 1 worktree removed',),
        reject_raw_after=(TUI_STOPPED, ('Exit 0',)),
        env=(('LAUNCHER_TUI_SELF_REMOVE', '1'),),
    ),

    'quit-contained-history': Probe(
        script='tests/workspace/workspace-launcher-tui-probe.ts',
        passed_marker='DEV_LAUNCHER_TUI_PROBE_PASSED ',
        inputs_marker='DEV_LAUNCHER_TUI_INPUTS ',
        timeout=240.0,
        actions=QUIT_ACTIONS,
        expect=('Not offered: dev workspace release ', 'Exit 1:'),
        reject_raw_after=(TUI_STOPPED, ('A cleanup guard blocked removal',)),
        env=(('LAUNCHER_TUI_CONTAINED_HISTORY', '1'),),
    ),

    'quit-interrupt': Probe(
        script='tests/workspace/workspace-launcher-tui-probe.ts',
        passed_marker='DEV_LAUNCHER_TUI_PROBE_PASSED ',
        inputs_marker='DEV_LAUNCHER_TUI_INPUTS ',
        timeout=240.0,
        actions=QUIT_ACTIONS,
        expect=('Quitting was interrupted before automatic cleanup started; nothing was released.',
                'Exit 130'),
        env=(('LAUNCHER_TUI_FAULT', 'sigint-after-quit'),),
    ),

    'quit-interrupt-during-sweep': Probe(
        script='tests/workspace/workspace-launcher-tui-probe.ts',
        passed_marker='DEV_LAUNCHER_TUI_PROBE_PASSED ',
        inputs_marker='DEV_LAUNCHER_TUI_INPUTS ',
        timeout=240.0,
        actions=QUIT_ACTIONS,
        expect=('Interrupt received: automatic cleanup, or a confirmed release, runs on',
                '✓ 1 worktree removed',
                'Exit 130: interrupted after automatic cleanup'),
        env=(('LAUNCHER_TUI_FAULT', 'sigint-during-sweep'),),
    ),

    'interactive-failure': Probe(
        script='tests/workspace/workspace-launcher-tui-probe.ts',
        passed_marker='DEV_LAUNCHER_TUI_PROBE_PASSED ',
        inputs_marker='DEV_LAUNCHER_TUI_INPUTS ',
        timeout=240.0,
        actions=(),
        expect=('Pi interactive mode failed', 'injected interactive mode failure'),
        env=(('LAUNCHER_TUI_FAULT', 'interactive-failure'),),
    ),

    'signal-idle-sigint': Probe(
        script='tests/workspace/workspace-launcher-tui-probe.ts',
        passed_marker='DEV_LAUNCHER_TUI_PROBE_PASSED ',
        inputs_marker='DEV_LAUNCHER_TUI_INPUTS ',
        timeout=240.0,
        actions=(
            Action('signal', ' interrupt · ', delay=0.05,
                   send_signal=signal.SIGINT, signal_pid='{DRIVER_PID}'),
        ),
        reject_raw_after=('', ('Cleaning up checkouts', 'worktree removed')),
        env=(('LAUNCHER_TUI_FAULT', 'signal-idle:SIGINT'),),
    ),

    'signal-idle-sigterm': Probe(
        script='tests/workspace/workspace-launcher-tui-probe.ts',
        passed_marker='DEV_LAUNCHER_TUI_PROBE_PASSED ',
        inputs_marker='DEV_LAUNCHER_TUI_INPUTS ',
        timeout=240.0,
        actions=(
            Action('signal', ' interrupt · ', delay=0.05,
                   send_signal=signal.SIGTERM, signal_pid='{DRIVER_PID}'),
        ),
        reject_raw_after=('', ('Cleaning up checkouts', 'worktree removed')),
        env=(('LAUNCHER_TUI_FAULT', 'signal-idle:SIGTERM'),),
    ),

    'signal-idle-sighup': Probe(
        script='tests/workspace/workspace-launcher-tui-probe.ts',
        passed_marker='DEV_LAUNCHER_TUI_PROBE_PASSED ',
        inputs_marker='DEV_LAUNCHER_TUI_INPUTS ',
        timeout=240.0,
        actions=(
            Action('signal', ' interrupt · ', delay=0.05,
                   send_signal=signal.SIGHUP, signal_pid='{DRIVER_PID}'),
        ),
        reject_raw_after=('', ('Cleaning up checkouts', 'worktree removed')),
        env=(('LAUNCHER_TUI_FAULT', 'signal-idle:SIGHUP'),),
    ),

    'quit-shutdown-failure': Probe(
        script='tests/workspace/workspace-launcher-tui-probe.ts',
        passed_marker='DEV_LAUNCHER_TUI_PROBE_PASSED ',
        inputs_marker='DEV_LAUNCHER_TUI_INPUTS ',
        timeout=240.0,
        actions=QUIT_ACTIONS,
        expect=(
            'Closing the session failed',
            'injected session disposal failure',
            'nothing was cleaned up or released',
            'Exit 1.',
        ),
        env=(('LAUNCHER_TUI_FAULT', 'shutdown-after-quit'),),
    ),

    'release': Probe(
        script='tests/workspace/workspace-release-pty-probe.ts',
        passed_marker='DEV_RELEASE_PTY_PROBE_PASSED ',
        inputs_marker='DEV_RELEASE_INPUTS ',
        timeout=180.0,
        actions=(
            Action('cancel', 'Type y to release, anything else to cancel: ', 'n\r', delay=0.06,
                   occurrence=1),
            Action('ctrl-c', 'Type y to release, anything else to cancel: ', '\x03', delay=0.06,
                   occurrence=2),
            Action('ctrl-z', 'Type y to release, anything else to cancel: ', '\x1a', delay=0.06,
                   occurrence=3),
            Action('ctrl-d', 'Type y to release, anything else to cancel: ', '\x04', delay=0.06,
                   occurrence=4),
            Action('unfinished-confirm', 'Type y to release, anything else to cancel: ', 'y\r',
                   delay=0.06, occurrence=5),
            Action('confirm', 'Type y to release, anything else to cancel: ', 'y\r', delay=0.06,
                   occurrence=6),
        ),
        expect=(
            '(cancelled)',
            'Release cancelled; nothing was changed.',
            'the worktree and everything in it are deleted',
            'task artifacts at {ARTIFACTS}: the directory and everything in it are deleted',
            'task artifacts at {ARTIFACTS}, task {TASK}: removed',
            ': removed', ': released',
        ),
    ),
}


def _signal_group(pid: int, sig: int) -> None:
    try:
        os.killpg(pid, sig)
    except ProcessLookupError:
        try:
            os.kill(pid, sig)
        except ProcessLookupError:
            pass


def stop(pid: int, grace: float = 10.0) -> int:
    try:
        done, status = os.waitpid(pid, os.WNOHANG)
        if done:
            return status
    except ChildProcessError:
        return 0
    _signal_group(pid, signal.SIGTERM)
    deadline = time.monotonic() + grace
    while time.monotonic() < deadline:
        try:
            done, status = os.waitpid(pid, os.WNOHANG)
        except ChildProcessError:
            return 0
        if done:
            return status
        time.sleep(0.02)
    _signal_group(pid, signal.SIGKILL)
    try:
        return os.waitpid(pid, 0)[1]
    except ChildProcessError:
        return 0


def write_all(master: int, data: bytes) -> None:
    view = memoryview(data)
    written = 0
    while written < len(view):
        try:
            count = os.write(master, view[written:])
            if count == 0:
                break
            written += count
        except BlockingIOError:
            select.select([], [master], [], 0.1)


def drain_master(master: int, log, transcript: bytearray, max_wait: float = 1.0) -> None:
    deadline = time.monotonic() + max_wait
    while time.monotonic() < deadline:
        remaining = max(0.0, min(0.05, deadline - time.monotonic()))
        ready, _, _ = select.select([master], [], [], remaining)
        if not ready:
            break
        try:
            block = os.read(master, 65536)
        except OSError:
            break
        if not block:
            break
        log.write(block)
        log.flush()
        transcript.extend(block)


def _handle_runner_signal(signum: int, _frame) -> None:
    global _active_pid
    pid = _active_pid
    _active_pid = None
    if pid is not None:
        stop(pid, grace=2.0)
    raise SystemExit(128 + signum)


def run(name: str, probe: Probe) -> bool:
    global _active_pid
    log_fd, log_path = tempfile.mkstemp(prefix=f'dev-workspace-pty-{name}-', suffix='.log')
    env = os.environ.copy()
    env.pop('TECA_BIN', None)
    env.pop('TECA_HOME', None)
    env.update({
        'TERM': 'xterm-256color',
        'COLUMNS': '110',
        'LINES': '36',
        'PI_OFFLINE': '1',
        'PI_TELEMETRY_DISABLED': '1',
        'TERM_PROGRAM': 'probe',
        'PI_IMAGE_PROTOCOL': 'none',
        'DEV_YOLO': '1',
    })
    env.update(dict(probe.env))
    pid, master = pty.fork()
    if pid == 0:
        os.close(log_fd)
        os.chdir(ROOT)
        os.execvpe('node', ['node', str(ROOT / probe.script)], env)

    _active_pid = pid
    transcript = bytearray()
    exit_status = None
    sent: list[str] = []
    ready_at: dict[str, float] = {}
    inputs: dict[str, str] = {}
    input_error = None
    try:
        try:
            fcntl.ioctl(master, termios.TIOCSWINSZ, struct.pack('HHHH', 36, 110, 0, 0))
        except OSError:
            pass
        os.set_blocking(master, False)
        start = time.monotonic()
        text = ''
        plain = ''
        dirty = False
        with os.fdopen(log_fd, 'wb') as log:
            while time.monotonic() - start < probe.timeout:
                ready, _, _ = select.select([master], [], [], 0.02)
                if ready:
                    try:
                        block = os.read(master, 65536)
                    except OSError:
                        block = b''
                    if block:
                        log.write(block)
                        log.flush()
                        transcript.extend(block)
                        dirty = True
                if dirty:
                    text = transcript.decode('utf-8', errors='replace')
                    plain = ESCAPES.sub('', text)
                    dirty = False
                if probe.inputs_marker and not inputs:
                    printed = re.search(
                        re.escape(probe.inputs_marker) + r'(\{[^\r\n]+\})(?=\r|\n)', text
                    )
                    inputs = json.loads(printed.group(1)) if printed else {}
                now = time.monotonic()
                for action in probe.actions:
                    if action.name in sent:
                        continue
                    try:
                        trigger = action.trigger.format_map(inputs)
                        keys = action.keys.format_map(inputs)
                        target_pid = (
                            int(action.signal_pid.format_map(inputs))
                            if action.signal_pid is not None
                            else pid
                        )
                    except KeyError as missing:
                        if inputs:
                            input_error = (
                                f'{action.name} needs {missing}, which the probe did not print'
                            )
                            break
                        continue
                    haystack = plain if action.plain else text
                    if haystack.count(trigger) >= action.occurrence:
                        if action.name not in ready_at:
                            ready_at[action.name] = now + action.delay
                        if now >= ready_at[action.name]:
                            if action.send_signal is not None:
                                try:
                                    os.kill(target_pid, action.send_signal)
                                except ProcessLookupError:
                                    pass
                            elif keys:
                                write_all(master, keys.encode())
                            sent.append(action.name)
                            break
                if input_error:
                    break
                done, status = os.waitpid(pid, os.WNOHANG)
                if done:
                    exit_status = status
                    _active_pid = None
                    drain_master(master, log, transcript)
                    break
            timed_out = exit_status is None and input_error is None
            if exit_status is None:
                exit_status = stop(pid)
                _active_pid = None
                drain_master(master, log, transcript)
    finally:
        if _active_pid == pid:
            stop(pid, grace=2.0)
            _active_pid = None
        try:
            os.close(master)
        except OSError:
            pass

    text = transcript.decode('utf-8', errors='replace')
    match = re.search(re.escape(probe.passed_marker) + r'(\{[^\r\n]+\})(?=\r|\n)', text)
    report = json.loads(match.group(1)) if match else None
    fixture = (
        re.search(re.escape(probe.fixture_marker) + r'([^\r\n]+)', text)
        if probe.fixture_marker else None
    )
    missing = sorted(action.name for action in probe.actions
                     if action.name not in sent)
    missing_output = []
    plain = ESCAPES.sub('', text)
    expect_plain = (
        re.sub(re.escape(probe.inputs_marker) + r'\{[^\r\n]+\}', '', plain)
        if probe.inputs_marker
        else plain
    )
    for needles, haystack in ((probe.expect, expect_plain), (probe.expect_raw, text)):
        for needle in needles:
            try:
                expected = needle.format_map(inputs)
            except KeyError:
                missing_output.append(needle)
                continue
            if expected not in haystack:
                missing_output.append(expected)
    marker, rejected = probe.reject_raw_after
    if rejected:
        start_idx = 0 if marker == '' else text.rfind(marker)
        if start_idx < 0:
            missing_output.append(f'marker: {marker!r}')
        else:
            missing_output.extend(f'absent after marker: {needle!r}'
                                  for needle in rejected if needle in text[start_idx:])
    cursor = 0
    for needle in probe.expect_raw_order:
        try:
            expected = needle.format_map(inputs)
        except KeyError:
            missing_output.append(needle)
            continue
        found = text.find(expected, cursor)
        if found < 0:
            missing_output.append(f'in order: {expected}')
        else:
            cursor = found + len(expected)
    passed = (os.WIFEXITED(exit_status) and os.WEXITSTATUS(exit_status) == 0
              and report is not None and not missing and not missing_output
              and input_error is None)
    keep_logs = os.environ.get('DEV_PTY_KEEP_LOGS') == '1'
    if passed and not keep_logs:
        try:
            os.unlink(log_path)
            log_path = ''
        except OSError:
            pass
    print(json.dumps({
        'probe': name,
        'script': probe.script,
        'exit_status_raw': exit_status,
        'timed_out': timed_out,
        'passed_marker': report is not None,
        'sent_actions': sent,
        'missing_actions': missing,
        'missing_output': missing_output,
        'input_error': input_error,
        'report': report,
        'pty_log': log_path or None,
        'fixture': fixture.group(1) if fixture else None,
        'output_tail': '' if passed else text[-12000:],
    }, ensure_ascii=False, indent=2))
    return passed


if __name__ == '__main__':
    if sys.argv[1:] == ['--list']:
        print('\n'.join(PROBES))
        raise SystemExit(0)
    signal.signal(signal.SIGINT, _handle_runner_signal)
    signal.signal(signal.SIGTERM, _handle_runner_signal)
    selected = sys.argv[1:] or list(PROBES)
    unknown = [name for name in selected if name not in PROBES]
    if unknown:
        raise SystemExit(f'Unknown probe(s) {unknown}; choose from {sorted(PROBES)}')
    results = [run(name, PROBES[name]) for name in selected]
    if not all(results):
        raise SystemExit(1)
