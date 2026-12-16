import { resolve } from 'node:path'
import * as Clock from 'effect/Clock'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import type {
  SweepReceipt,
  WorkspaceId,
  WorkspaceLifecycle,
  WorkspaceReleaseResult,
} from '../workspace/index.ts'
import * as workspaceCommand from '../workspace/command.ts'
import { askConfirmation, writeLine } from './confirmation.ts'
import * as quitDisplay from './quit-display.ts'
import type { TaskReleasePlan, TerminalStyle } from './quit-display.ts'

export type ReleaseExitCode = ReturnType<typeof workspaceCommand.releaseExitCode> | 130

export const exitText = (code: ReleaseExitCode): string => {
  switch (code) {
    case 0:
      return 'done'
    case 1:
      return 'at least one checkout release that started did not reach a final result'
    case 130:
      return 'interrupted; no checkout was attempted after the signal'
  }
}

interface QuitExit {
  readonly code: ReleaseExitCode
  readonly text: string
}

const sweepExit = (receipt: SweepReceipt): QuitExit => {
  const code = workspaceCommand.sweepExitCode(receipt)
  return { code, text: exitText(code) }
}

const releaseAtQuit = Effect.fnUntraced(function* (
  lifecycle: WorkspaceLifecycle,
  receipt: SweepReceipt,
  style: TerminalStyle,
  proceed: () => boolean,
  elapsedMs: number,
  finishSweep: Effect.Effect<void>
): Effect.fn.Return<QuitExit> {
  const swept = sweepExit(receipt)
  const excluded = new Set<WorkspaceId>()
  const preflight = Effect.fnUntraced(function* (
    taskIds: readonly WorkspaceId[],
    exclusion: typeof quitDisplay.quitReleaseExclusion
  ): Effect.fn.Return<readonly TaskReleasePlan[]> {
    const inspected = yield* Effect.forEach(
      taskIds,
      taskId =>
        Effect.exit(lifecycle.inspect({ taskId })).pipe(Effect.map(listed => ({ taskId, listed }))),
      { concurrency: 'unbounded' }
    )
    const plans: TaskReleasePlan[] = []
    for (const { taskId, listed } of inspected) {
      if (Exit.isFailure(listed)) {
        excluded.add(taskId)
        continue
      }
      const views = workspaceCommand.reservedViews(listed.value)
      if (exclusion(receipt, views) !== undefined) {
        excluded.add(taskId)
        continue
      }
      const artifacts = workspaceCommand.existingTaskArtifacts(lifecycle.root, taskId)
      plans.push({ taskId, views, ...(artifacts === undefined ? {} : { artifacts }) })
    }
    return plans
  })
  const { plans, singles } = yield* Effect.all(
    {
      plans: preflight(quitDisplay.tasksToRelease(receipt), quitDisplay.quitReleaseExclusion),
      singles: preflight(quitDisplay.tasksToConfirm(receipt), quitDisplay.taskReleaseExclusion),
    },
    { concurrency: 'unbounded' }
  )
  yield* finishSweep
  const receiptText = quitDisplay.formatQuitReceipt(receipt, elapsedMs, style, excluded)
  if (receiptText.length > 0) yield* writeLine(receiptText)
  const released = new Set<WorkspaceId>()
  let failed = false
  const release = Effect.fnUntraced(function* (taskIds: readonly WorkspaceId[]) {
    const reported: WorkspaceReleaseResult[] = []
    const failures: string[] = []
    yield* Effect.scoped(
      Effect.gen(function* () {
        const indicator = yield* quitDisplay.releaseIndicator(style, process.stdout, taskIds.length)
        yield* Effect.gen(function* () {
          for (const taskId of taskIds) {
            if (!proceed()) return
            const results = yield* Effect.exit(
              lifecycle.release({ taskId }).pipe(Effect.uninterruptible)
            )
            if (Exit.isFailure(results)) {
              failed = true
              failures.push(quitDisplay.formatQuitReleaseFailure(taskId, 'unreported', style))
              continue
            }
            const ok = workspaceCommand.releaseExitCode(results.value) === 0
            reported.push(...results.value)
            failures.push(...quitDisplay.formatQuitReleaseFailures(taskId, results.value, style))
            if (ok) released.add(taskId)
            else failed = true
          }
        }).pipe(Effect.ensuring(indicator.stop))
      })
    )
    const summary = quitDisplay.formatQuitReleaseSummary(reported, style)
    const text = [summary, ...failures].filter(line => line.length > 0).join('\n')
    if (text.length > 0) yield* writeLine(text)
  })
  const cancelled = (): QuitExit => ({
    code: 130,
    text:
      released.size === 0 && !failed
        ? 'release cancelled; nothing was released'
        : 'release cancelled; each confirmed release reached its recorded result and no other was started',
  })
  const confirmations: (readonly [string, readonly WorkspaceId[]])[] = [
    ...(plans.length === 0
      ? []
      : [
          [
            quitDisplay.formatQuitReleasePlan(plans, style),
            plans.map(plan => plan.taskId),
          ] as const,
        ]),
    ...singles.map(
      plan => [quitDisplay.formatQuitTaskReleasePlan(plan, style), [plan.taskId]] as const
    ),
  ]
  if (confirmations.length === 0 || !proceed()) return swept
  for (const [question, taskIds] of confirmations) {
    if (!proceed()) break
    const confirmation = yield* askConfirmation(
      `${question} ${quitDisplay.formatQuitReleasePrompt(style)}`
    )
    if (confirmation === 'interrupted') return cancelled()
    if (confirmation === 'confirmed') yield* release(taskIds)
  }
  if (!proceed())
    return {
      code: 130,
      text: 'interrupted; each started release reached its recorded result and no other was started',
    }
  if (failed) return { code: 1, text: 'at least one release at quit failed or did not report back' }
  return sweepExit({
    ...receipt,
    rows: receipt.rows.filter(row => row.kind !== 'workspace' || !released.has(row.taskId)),
  })
})

const INTERRUPTED_AFTER_AUTOMATIC_CLEANUP = 'interrupted after automatic cleanup'

export const sweepAtQuit = Effect.fnUntraced(function* (
  lifecycle: WorkspaceLifecycle,
  input: {
    readonly anchorWorkspaceId: WorkspaceId
    readonly delegatedCwds: readonly string[]
    readonly occupiedPaths: readonly string[]
    readonly detached: boolean
    readonly proceed: () => boolean
  }
): Effect.fn.Return<void> {
  const style = quitDisplay.terminalStyle(process.stdout, process.env)
  if (!input.detached)
    yield* writeLine(
      'Closing checkout access was not confirmed, so automatic cleanup rechecks every use.'
    )
  const started = yield* Clock.currentTimeMillis
  yield* Effect.scoped(
    Effect.gen(function* () {
      const indicator = yield* quitDisplay.sweepIndicator(style, process.stdout)
      const swept = yield* Effect.exit(
        lifecycle.sweep({
          moment: 'quit',
          anchorWorkspaceId: input.anchorWorkspaceId,
          delegatedCwds: input.delegatedCwds,
          occupiedPaths: input.occupiedPaths.map(path => resolve(path)),
        })
      )
      const elapsed = (yield* Clock.currentTimeMillis) - started
      if (Exit.isFailure(swept)) {
        yield* indicator.stop
        yield* writeLine(
          `${quitDisplay.progressDone(style, true)}${quitDisplay.formatQuitSweepFailure(style)}\nExit 1.`
        )
        process.exitCode = 1
        return
      }
      const receipt = swept.value
      const sweptExit = sweepExit(receipt)
      const finishSweep = indicator.stop.pipe(
        Effect.andThen(
          Effect.sync(() => {
            process.stdout.write(
              quitDisplay.progressDone(
                style,
                sweptExit.code !== 0 || quitDisplay.tasksToRelease(receipt).length > 0
              )
            )
          })
        )
      )
      let exit: QuitExit
      if (input.proceed() && process.stdin.isTTY === true && process.stdout.isTTY === true) {
        exit = yield* releaseAtQuit(lifecycle, receipt, style, input.proceed, elapsed, finishSweep)
        if (!input.proceed() && exit.code !== 130)
          exit = { code: 130, text: INTERRUPTED_AFTER_AUTOMATIC_CLEANUP }
      } else {
        yield* finishSweep
        const receiptText = quitDisplay.formatQuitReceipt(receipt, elapsed, style)
        if (receiptText.length > 0) yield* writeLine(receiptText)
        exit = input.proceed()
          ? sweptExit
          : { code: 130, text: INTERRUPTED_AFTER_AUTOMATIC_CLEANUP }
      }
      const progress = quitDisplay.progressDone(style, exit.code !== 0)
      const exitLine = quitDisplay.formatExitLine(style, exit.code, exit.text)
      if (exitLine.length > 0) yield* writeLine(`${progress}${exitLine}`)
      else if (progress.length > 0)
        yield* Effect.sync(() => {
          process.stdout.write(progress)
        })
      process.exitCode = exit.code
    })
  )
}, Effect.uninterruptible)
