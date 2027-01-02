import assert from 'node:assert/strict'
import * as Effect from 'effect/Effect'
import * as TestClock from 'effect/testing/TestClock'
import {
  formatExitLine,
  formatQuitReceipt,
  formatQuitReleaseFailure,
  formatQuitReleaseFailures,
  formatQuitReleasePlan,
  formatQuitReleasePrompt,
  formatQuitReleaseSummary,
  formatQuitSweepFailure,
  formatQuitTaskReleasePlan,
  progressDone,
  quitReleaseExclusion,
  releaseIndicator,
  sweepIndicator,
  taskReleaseExclusion,
  tasksToConfirm,
  tasksToRelease,
  terminalStyle,
} from '../../src/launcher/quit-display.ts'
import { sweepAtQuit } from '../../src/launcher/quit-runtime.ts'
import { sweepExitCode } from '../../src/workspace/command.ts'
import {
  WorkspaceId,
  type CompletionVerdict,
  type RetainedReason,
  type SweepOutcome,
  type SweepReceipt,
  type SweepRow,
  type WorkspaceLifecycle,
} from '../../src/workspace/domain.ts'
import { makeClaims } from './workspace-check-support.ts'

const { claim, passed } = makeClaims()
const id = (suffix: string): WorkspaceId =>
  WorkspaceId.make(`00000000-0000-4000-8000-${suffix.padStart(12, '0')}`)
type WorkspaceRow = Extract<SweepRow, { readonly kind: 'workspace' }>
let next = 0
const row = (
  verdict: CompletionVerdict,
  outcome: SweepOutcome,
  taskId = id(String((next += 1)))
): WorkspaceRow => ({
  kind: 'workspace',
  taskId,
  workspaceId: id(`9${next}`),
  path: `/worktrees/w${next}`,
  origin: 'managed',
  verdict,
  outcome,
  reason: 'Verbose Git evidence that belongs in workspace check',
})
const finished: CompletionVerdict = {
  kind: 'finished',
  role: 'agent',
  rule: 'nothing-left',
  reason: 'nothing left',
}
const retained = (reason: RetainedReason): CompletionVerdict => ({
  kind: 'retained',
  role: 'agent',
  retained: reason,
  reason: `retained: ${reason}`,
})
const removed = row(finished, 'removed')
const undelivered = row(retained('not-integrated'), 'retained')
const abandoned = row(retained('use-abandoned'), 'retained')
const receipt: SweepReceipt = { moment: 'quit', rows: [undelivered, removed, abandoned] }
const plain = terminalStyle({ isTTY: false }, {})
const tty = terminalStyle({ isTTY: true }, {})
const ttyNoColor = terminalStyle({ isTTY: true }, { NO_COLOR: '1' })

await claim(
  'mixed quit output gives each task one deduplicated release command with a concise retention reason, and marks abandoned use as not offered',
  () => {
    const secondUndelivered = row(retained('checkout-modified'), 'retained', undelivered.taskId)
    const duplicateReceipt: SweepReceipt = {
      moment: 'quit',
      rows: [undelivered, secondUndelivered, removed, abandoned],
    }
    assert.deepEqual(tasksToRelease(duplicateReceipt), [undelivered.taskId])
    assert.equal(
      formatQuitReceipt(duplicateReceipt, 12900, plain),
      [
        '✓ 1 worktree removed · 12.9s',
        `dev workspace release ${undelivered.taskId}  (unmerged changes)`,
        `Not offered: dev workspace release ${abandoned.taskId}  (abandoned process)`,
      ].join('\n')
    )
    assert.equal(
      formatQuitReceipt(receipt, 12900, plain, new Set([undelivered.taskId])),
      [
        '✓ 1 worktree removed · 12.9s',
        `Not offered: dev workspace release ${undelivered.taskId}  (unmerged changes)`,
        `Not offered: dev workspace release ${abandoned.taskId}  (abandoned process)`,
      ].join('\n')
    )
  }
)

await claim(
  'a worktree retained by an inventory blocker is offered for release with its true cause and exits 0, while a finished worktree a removal guard kept stays Not offered and exits 1',
  () => {
    const blocked = row(retained('evidence-blocked'), 'retained')
    const blockedReceipt: SweepReceipt = { moment: 'quit', rows: [blocked, removed] }
    assert.deepEqual(tasksToRelease(blockedReceipt), [blocked.taskId])
    assert.equal(
      formatQuitReceipt(blockedReceipt, 100, plain),
      [
        '✓ 1 worktree removed · 0.1s',
        `dev workspace release ${blocked.taskId}  (submodule files, nested repository or conflict)`,
      ].join('\n')
    )
    assert.equal(sweepExitCode(blockedReceipt), 0)
    const guarded = row(finished, 'retained')
    const guardedReceipt: SweepReceipt = { moment: 'quit', rows: [guarded] }
    assert.deepEqual(tasksToRelease(guardedReceipt), [])
    assert.equal(
      formatQuitReceipt(guardedReceipt, 100, plain),
      [
        'No checkouts removed · 0.1s',
        `Not offered: dev workspace release ${guarded.taskId}  (still in use or locked)`,
      ].join('\n')
    )
    assert.equal(sweepExitCode(guardedReceipt), 1)
  }
)

await claim(
  'quick release deduplicates tasks and excludes the entire task when any sibling is still in use or cannot be swept safely',
  () => {
    const missing = row(retained('directory-missing'), 'retained')
    const review = row(retained('release-review'), 'review-required', missing.taskId)
    const uncommitted = row(retained('no-commits'), 'retained')
    const unknownIntegration = row(retained('integration-unknown'), 'retained')
    assert.deepEqual(
      tasksToRelease({ moment: 'quit', rows: [missing, review, uncommitted, unknownIntegration] }),
      [missing.taskId, uncommitted.taskId, unknownIntegration.taskId]
    )
    for (const reason of ['use-live', 'use-unknown', 'use-abandoned'] as const) {
      const sibling = row(retained(reason), 'retained', undelivered.taskId)
      assert.deepEqual(tasksToRelease({ moment: 'quit', rows: [undelivered, sibling] }), [])
    }
    const gated = row(finished, 'retained', undelivered.taskId)
    assert.deepEqual(tasksToRelease({ moment: 'quit', rows: [undelivered, gated] }), [])
  }
)

await claim(
  'a task used by a live session is neither shown nor asked about; a task with only unsettled uses is asked alone, while guarded or unassessed tasks keep only their command',
  () => {
    const live = row(retained('use-live'), 'retained')
    const liveSibling = row(retained('not-integrated'), 'retained', live.taskId)
    const gated = row(finished, 'retained')
    const withLive: SweepReceipt = {
      moment: 'quit',
      rows: [...receipt.rows, live, liveSibling, gated],
    }
    assert.deepEqual(tasksToRelease(withLive), [undelivered.taskId])
    assert.deepEqual(tasksToConfirm(withLive), [abandoned.taskId])
    const unsettledUnassessed: SweepReceipt = {
      moment: 'quit',
      rows: [abandoned, { kind: 'task-failure', taskId: abandoned.taskId, reason: 'threw' }],
    }
    assert.deepEqual(tasksToConfirm(unsettledUnassessed), [])
    const text = formatQuitReceipt(withLive, 12900, plain)
    assert.ok(!text.includes(live.taskId), text)
    assert.ok(text.includes(`dev workspace release ${gated.taskId}`), text)
    assert.equal(
      formatQuitReceipt({ moment: 'quit', rows: [live] }, 100, plain),
      'No checkouts removed · 0.1s'
    )
  }
)

await claim(
  'unassessed tasks point to dev workspace list and are not silently offered for release',
  () => {
    const text = formatQuitReceipt(
      {
        moment: 'quit',
        rows: [
          { kind: 'task-failure', taskId: id('70'), reason: 'assessment threw' },
          { kind: 'task-deferred', taskId: id('71'), reason: 'budget' },
        ],
      },
      40000,
      plain
    )
    assert.ok(
      text.includes(`dev workspace list (${id('70')})  The checkout assessment failed.`),
      text
    )
    assert.ok(
      text.includes(
        `dev workspace list (${id('71')})  Automatic cleanup ran out of time before assessing this task.`
      ),
      text
    )
    assert.ok(!text.includes('Not offered'), 'only release commands are marked as not offered')
  }
)

await claim('TTY styling and progress do not depend on the terminal name', () => {
  for (const env of [
    {},
    { TERM_PROGRAM: 'ghostty' },
    { TERM_PROGRAM: 'rex' },
    { TERM_PROGRAM: 'other' },
  ]) {
    const style = terminalStyle({ isTTY: true }, env)
    assert.deepEqual(style, { live: true, color: true })
    assert.equal(formatQuitReceipt(receipt, 12900, style), formatQuitReceipt(receipt, 12900, tty))
    assert.equal(formatExitLine(style, 0, 'done'), '')
    assert.equal(formatExitLine(style, 1, 'failed'), '\x1b[31mExit 1: failed.\x1b[0m')
    assert.equal(formatExitLine(style, 130, 'interrupted'), '\x1b[31mExit 130: interrupted.\x1b[0m')
    assert.equal(progressDone(style, false), '\x1b]9;4;1;100\x07')
    assert.deepEqual(terminalStyle({ isTTY: true }, { ...env, NO_COLOR: '1' }), {
      live: true,
      color: false,
    })
    for (const stream of [{}, { isTTY: false }]) {
      const redirected = terminalStyle(stream, env)
      assert.deepEqual(redirected, { live: false, color: false })
      assert.equal(
        formatQuitReceipt(receipt, 12900, redirected),
        formatQuitReceipt(receipt, 12900, plain)
      )
      assert.equal(progressDone(redirected, true), '')
    }
  }
  assert.equal(formatQuitReceipt({ moment: 'quit', rows: [] }, 120, plain), '')
  assert.equal(formatQuitReceipt({ moment: 'quit', rows: [] }, 120, tty), '')
  assert.equal(formatExitLine(plain, 0, 'done'), '')
  assert.equal(formatExitLine(plain, 1, 'failed'), 'Exit 1: failed.')
  assert.equal(formatExitLine(plain, 130, 'interrupted'), 'Exit 130: interrupted.')
})

await claim(
  'TTY output colors success green, commands yellow and Not offered dim without status prose or path links; NO_COLOR preserves the same plain content',
  () => {
    const text = formatQuitReceipt(receipt, 12900, tty)
    assert.ok(text.includes('\x1b[32m✓ 1 worktree removed\x1b[0m'), text)
    assert.ok(text.includes(`\x1b[33mdev workspace release ${undelivered.taskId}\x1b[0m`), text)
    assert.ok(
      text.includes(
        `\x1b[2mNot offered:\x1b[0m \x1b[33mdev workspace release ${abandoned.taskId}\x1b[0m`
      ),
      text
    )
    assert.ok(!text.includes('Delivery to the destination branch'), text)
    assert.equal(
      formatQuitReceipt(receipt, 12900, ttyNoColor),
      formatQuitReceipt(receipt, 12900, plain)
    )
    assert.equal(progressDone(tty, true), '\x1b]9;4;2;100\x07')
    assert.equal(progressDone(tty, false), '\x1b]9;4;1;100\x07')
    assert.equal(progressDone(plain, true), '')
  }
)

await claim(
  'preflight excludes unassessed or active siblings; the confirmation counts the whole task concisely on one line without paths or consequence prose',
  () => {
    const view = {
      repositoryId: id('1000'),
      taskId: undelivered.taskId,
      workspaceId: undelivered.workspaceId,
      path: '/worktrees/one',
      origin: 'managed' as const,
      reservationId: id('1002'),
      outcome: 'paused' as const,
      reason: 'kept',
      nextAction: { kind: 'instruction' as const, text: 'resume' },
      uses: [],
      pending: [],
    }
    assert.equal(quitReleaseExclusion(receipt, [view]), undefined)
    assert.equal(
      quitReleaseExclusion(receipt, [view, { ...view, workspaceId: id('2001') }]),
      'The task has checkouts that this cleanup did not assess.'
    )
    assert.equal(
      quitReleaseExclusion(receipt, [
        { ...view, uses: [{ id: id('2002'), access: 'read', stage: 'unknown' }] },
      ]),
      'The task has an active or unresolved checkout use.'
    )
    assert.equal(quitReleaseExclusion(receipt, []), 'The task no longer keeps any checkout.')
    const unsettled = {
      ...view,
      taskId: abandoned.taskId,
      workspaceId: abandoned.workspaceId,
      uses: [{ id: id('2003'), access: 'write' as const, stage: 'active' }],
    }
    assert.equal(taskReleaseExclusion(receipt, [unsettled]), undefined)
    assert.equal(
      taskReleaseExclusion(receipt, [unsettled, { ...unsettled, workspaceId: id('2004') }]),
      'The task has checkouts that this cleanup did not assess.'
    )
    assert.equal(
      formatQuitTaskReleasePlan(
        { taskId: abandoned.taskId, views: [unsettled], artifacts: '/authority/artifacts/task' },
        plain
      ),
      `Release task ${abandoned.taskId} (1 managed worktree, 1 task artifact directory)?`
    )
    const plans = [
      {
        taskId: undelivered.taskId,
        artifacts: '/authority/artifacts/task',
        views: [
          view,
          {
            ...view,
            repositoryId: id('2000'),
            workspaceId: id('2001'),
            path: '/other-repository/worktree',
          },
          { ...view, workspaceId: id('1003'), path: '/repo', origin: 'pre-existing' as const },
        ],
      },
    ]
    const text = formatQuitReleasePlan(plans, plain)
    assert.equal(
      text,
      'Release 1 task (2 managed worktrees, 1 pre-existing checkout, 1 task artifact directory)?'
    )
    assert.equal(
      `${formatQuitReleasePlan([{ taskId: undelivered.taskId, views: [view] }], plain)} ${formatQuitReleasePrompt(plain)}`,
      'Release 1 task (1 managed worktree)? [y = release, Enter = keep] '
    )
    assert.ok(!text.includes('/worktrees/one') && !text.includes('/repo'), text)
    assert.ok(!text.includes('\n'), text)
    const colored = formatQuitReleasePlan(plans, tty)
    assert.equal(
      colored,
      '\x1b[1mRelease 1 task (2 managed worktrees, 1 pre-existing checkout, 1 task artifact directory)?\x1b[0m'
    )
  }
)

await claim(
  'release results count success without paths and leave full task commands for failures',
  () => {
    const result = {
      kind: 'workspace' as const,
      repositoryId: id('1000'),
      workspaceId: id('1001'),
      path: '/worktrees/one',
      origin: 'managed' as const,
      outcome: 'removed' as const,
      reason: 'removed',
    }
    assert.equal(formatQuitReleaseSummary([result], plain), '✓ 1 worktree removed')
    assert.deepEqual(formatQuitReleaseFailures(undelivered.taskId, [result], plain), [])
    const artifacts = {
      kind: 'task-artifacts' as const,
      taskId: undelivered.taskId,
      path: '/authority/artifacts/task',
      outcome: 'removed' as const,
      reason: 'The task reserves no workspace, so its artifact directory was removed.',
    }
    assert.equal(
      formatQuitReleaseSummary([result, artifacts], plain),
      '✓ 1 worktree removed · ✓ 1 task artifact directory removed'
    )
    assert.equal(
      formatQuitReleaseSummary([result, { ...result, workspaceId: id('1002') }, artifacts], plain),
      '✓ 2 worktrees removed · ✓ 1 task artifact directory removed',
      'results of several tasks add up to one line'
    )
    const unreviewed = formatQuitReleaseFailures(
      undelivered.taskId,
      [{ ...artifacts, outcome: 'review-required', reason: 'not a plain directory' }],
      plain
    )
    assert.equal(unreviewed.length, 1)
    assert.ok(unreviewed[0]?.includes(`dev workspace release ${undelivered.taskId}`), unreviewed[0])
    assert.equal(
      formatQuitReceipt({ moment: 'quit', rows: [artifacts] }, 100, plain),
      '✓ 1 task artifact directory removed · 0.1s',
      'a removed artifact directory is counted and needs no follow-up'
    )
    const review = formatQuitReceipt(
      {
        moment: 'quit',
        rows: [{ ...artifacts, outcome: 'review-required', reason: 'The entry is a link.' }],
      },
      100,
      plain
    )
    assert.ok(
      review.includes(`dev workspace list (${undelivered.taskId})  The entry is a link.`),
      review
    )
    const failed = formatQuitReleaseFailures(
      undelivered.taskId,
      [
        {
          ...result,
          outcome: 'failed',
          reason: 'Worktree /worktrees/one is locked. Verbose operational detail.',
        },
      ],
      plain
    )
    assert.equal(failed.length, 1)
    assert.equal(
      failed[0],
      `dev workspace release ${undelivered.taskId}  The release failed; its recorded result needs review.`
    )
    assert.ok(!failed[0]?.includes(result.path), failed[0])
    assert.equal(
      formatQuitReleaseFailure(undelivered.taskId, 'unreported', plain),
      `dev workspace release ${undelivered.taskId}  The release did not report back; its result is unknown.`
    )
    assert.equal(
      formatQuitSweepFailure(plain),
      'dev workspace list  Automatic cleanup did not report back; its result is unknown.'
    )
    const sweepFailure = formatQuitReceipt(
      { moment: 'quit', rows: [{ kind: 'sweep-failure', reason: 'Error at /private/path' }] },
      1,
      plain
    )
    assert.ok(!sweepFailure.includes('/private/path'), sweepFailure)
  }
)

const runSweepAtQuit = async (
  swept: SweepReceipt | Error,
  options: {
    readonly tty: boolean
    readonly proceed?: () => boolean
    readonly detached?: boolean
  }
) => {
  const chunks: string[] = []
  const { write } = process.stdout
  const stdoutTty = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY')
  const stdinTty = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY')
  const previousExitCode = process.exitCode
  const lifecycle = {
    sweep: () => (swept instanceof Error ? Effect.fail(swept) : Effect.succeed(swept)),
  } as unknown as WorkspaceLifecycle
  process.exitCode = undefined
  process.stdout.write = ((chunk: string | Uint8Array) => {
    chunks.push(String(chunk))
    return true
  }) as typeof process.stdout.write
  Object.defineProperty(process.stdout, 'isTTY', { configurable: true, value: options.tty })
  Object.defineProperty(process.stdin, 'isTTY', { configurable: true, value: options.tty })
  try {
    await Effect.runPromise(
      sweepAtQuit(lifecycle, {
        anchorWorkspaceId: id('1'),
        delegatedCwds: [],
        occupiedPaths: [],
        detached: options.detached ?? true,
        proceed: options.proceed ?? (() => true),
      })
    )
    return { output: chunks.join(''), exitCode: process.exitCode }
  } finally {
    process.stdout.write = write
    if (stdoutTty === undefined) delete (process.stdout as { isTTY?: boolean }).isTTY
    else Object.defineProperty(process.stdout, 'isTTY', stdoutTty)
    if (stdinTty === undefined) delete (process.stdin as { isTTY?: boolean }).isTTY
    else Object.defineProperty(process.stdin, 'isTTY', stdinTty)
    process.exitCode = previousExitCode
  }
}

await claim(
  'sweepAtQuit prints nothing for an empty exit-0 sweep, keeps Cleaning up checkouts... without a TTY, warns when detached is false, reports sweep failures with exit 1, and keeps OSC 9;4 and non-zero exit lines',
  async () => {
    const emptyTty = await runSweepAtQuit({ moment: 'quit', rows: [] }, { tty: true })
    assert.equal(emptyTty.exitCode, 0)
    assert.ok(emptyTty.output.includes('\x1b]9;4;1;100\x07'), emptyTty.output)
    assert.equal(emptyTty.output.replaceAll('\x1b]9;4;1;100\x07', ''), '')

    const emptyPlain = await runSweepAtQuit({ moment: 'quit', rows: [] }, { tty: false })
    assert.equal(emptyPlain.exitCode, 0)
    assert.equal(emptyPlain.output, 'Cleaning up checkouts...\n')

    const undetachedPlain = await runSweepAtQuit(
      { moment: 'quit', rows: [] },
      { tty: false, detached: false }
    )
    assert.equal(undetachedPlain.exitCode, 0)
    assert.equal(
      undetachedPlain.output,
      'Closing checkout access was not confirmed, so automatic cleanup rechecks every use.\nCleaning up checkouts...\n'
    )

    const sweepErrorPlain = await runSweepAtQuit(new Error('authority unavailable'), { tty: false })
    assert.equal(sweepErrorPlain.exitCode, 1)
    assert.equal(
      sweepErrorPlain.output,
      'Cleaning up checkouts...\ndev workspace list  Automatic cleanup did not report back; its result is unknown.\nExit 1.\n'
    )

    const sweepErrorTty = await runSweepAtQuit(new Error('authority unavailable'), { tty: true })
    assert.equal(sweepErrorTty.exitCode, 1)
    assert.ok(sweepErrorTty.output.includes('\x1b]9;4;2;100\x07'), sweepErrorTty.output)
    assert.ok(
      sweepErrorTty.output.includes(
        'Automatic cleanup did not report back; its result is unknown.'
      ),
      sweepErrorTty.output
    )
    assert.ok(sweepErrorTty.output.includes('Exit 1.'), sweepErrorTty.output)

    const removedPlain = await runSweepAtQuit({ moment: 'quit', rows: [removed] }, { tty: false })
    assert.equal(removedPlain.exitCode, 0)
    assert.match(
      removedPlain.output,
      /^Cleaning up checkouts\.\.\.\n✓ 1 worktree removed · \d+\.\ds\n$/
    )

    const failedPlain = await runSweepAtQuit(
      { moment: 'quit', rows: [{ kind: 'task-failure', taskId: id('80'), reason: 'threw' }] },
      { tty: false }
    )
    assert.equal(failedPlain.exitCode, 1)
    assert.ok(failedPlain.output.includes('No checkouts removed · '), failedPlain.output)
    assert.ok(failedPlain.output.includes('Exit 1: '), failedPlain.output)

    const interruptedPlain = await runSweepAtQuit(
      { moment: 'quit', rows: [] },
      { tty: false, proceed: () => false }
    )
    assert.equal(interruptedPlain.exitCode, 130)
    assert.equal(
      interruptedPlain.output,
      'Cleaning up checkouts...\nExit 130: interrupted after automatic cleanup.\n'
    )
  }
)

const captureStream = () => {
  const chunks: string[] = []
  const stream = {
    write: (chunk: string | Uint8Array) => {
      chunks.push(String(chunk))
      return true
    },
  } as unknown as NodeJS.WritableStream
  return { chunks, stream, text: () => chunks.join('') }
}

await claim(
  'sweepIndicator and releaseIndicator stay silent through 149ms, render ANSI spinner and OSC 9;4 progress at 150ms, and clear the line when stopped',
  async () => {
    const plainRelease = captureStream()
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const indicator = yield* releaseIndicator(plain, plainRelease.stream, 1)
          yield* TestClock.adjust('200 millis')
          yield* indicator.stop
        })
      ).pipe(Effect.provide(TestClock.layer()))
    )
    assert.deepEqual(plainRelease.chunks, [])

    const sweep = captureStream()
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const indicator = yield* sweepIndicator(tty, sweep.stream)
          yield* TestClock.adjust('149 millis')
          assert.deepEqual(sweep.chunks, [])
          yield* TestClock.adjust('1 millis')
          assert.ok(sweep.text().includes('⠋'), sweep.text())
          assert.ok(sweep.text().includes('Cleaning up checkouts…'), sweep.text())
          assert.ok(sweep.text().includes('\x1b]9;4;3\x07'), sweep.text())
          yield* indicator.stop
        })
      ).pipe(Effect.provide(TestClock.layer()))
    )
    assert.equal(sweep.chunks.at(-1), '\r\x1b[2K')

    const release = captureStream()
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const indicator = yield* releaseIndicator(tty, release.stream, 2)
          yield* TestClock.adjust('149 millis')
          assert.deepEqual(release.chunks, [])
          yield* TestClock.adjust('1 millis')
          assert.ok(release.text().includes('⠋'), release.text())
          assert.ok(release.text().includes('Releasing 2 tasks…'), release.text())
          assert.ok(release.text().includes('\x1b]9;4;3\x07'), release.text())
          yield* indicator.stop
        })
      ).pipe(Effect.provide(TestClock.layer()))
    )
    assert.equal(release.chunks.at(-1), '\r\x1b[2K')
  }
)

process.stdout.write(`${JSON.stringify({ result: 'passed', checks: passed }, null, 2)}\n`)
