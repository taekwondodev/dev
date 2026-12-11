import { resolve } from 'node:path'
import * as Clock from 'effect/Clock'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import type { OrbQuit } from '../orb/index.ts'
import * as workspaceCommand from '../workspace/command.ts'
import type {
  SweepReceipt,
  WorkspaceId,
  WorkspaceLifecycle,
  WorkspaceReleaseResult,
} from '../workspace/index.ts'
import { askConfirmation, writeLine, type Confirmation } from './confirmation.ts'
import * as quitAnimation from './quit-animation.ts'
import type { QuitTerminal } from './quit-animation.ts'
import * as quitDisplay from './quit-display.ts'
import type { TaskReleasePlan, TerminalStyle } from './quit-display.ts'
import * as quitScene from './quit-scene.ts'
import type { BranchState, QuitGraphics, Scene, TerminalHold } from './quit-scene.ts'

export { askConfirmation } from './confirmation.ts'
export * as quitDisplay from './quit-display.ts'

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
  settledAt: number,
  lifecycle: WorkspaceLifecycle,
  receipt: SweepReceipt,
  style: TerminalStyle,
  proceed: () => boolean,
  elapsedMs: number,
  graphics: QuitGraphics | undefined,
  settle: (branches: number) => Effect.Effect<void>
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
  const branchTasks = [...plans, ...singles].map(plan => plan.taskId)
  yield* settle(branchTasks.length)
  const receiptText = quitDisplay.formatQuitReceipt(receipt, elapsedMs, style, excluded)
  if (receiptText.length > 0) yield* writeLine(receiptText)
  const released = new Set<WorkspaceId>()
  const outcomes = new Map<WorkspaceId, BranchState>()
  let failed = false
  const release = Effect.fnUntraced(function* (taskIds: readonly WorkspaceId[]) {
    const initial: Scene = {
      dots: quitDisplay.sweptWorktrees(receipt),
      branches: branchTasks.map(taskId => outcomes.get(taskId) ?? { kind: 'waiting' }),
    }
    yield* Effect.scoped(
      Effect.gen(function* () {
        const strip = yield* quitDisplay.releaseIndicator(
          style,
          process.stdout,
          graphics,
          initial,
          taskIds.length
        )
        const reported: WorkspaceReleaseResult[] = []
        const failures: string[] = []
        const report = (
          taskId: WorkspaceId,
          results: readonly WorkspaceReleaseResult[] | 'unreported'
        ): Effect.Effect<void> => {
          const unreported = quitDisplay.formatQuitReleaseFailure(taskId, 'unreported', style)
          if (strip === undefined)
            return writeLine(
              results === 'unreported'
                ? unreported
                : quitDisplay.formatQuitReleaseResults(taskId, results, style)
            )
          return Effect.sync(() => {
            if (results === 'unreported') failures.push(unreported)
            else {
              reported.push(...results)
              failures.push(...quitDisplay.formatQuitReleaseFailures(taskId, results, style))
            }
          })
        }
        const settled = Effect.gen(function* () {
          if (strip === undefined) return
          const summary = quitDisplay.formatQuitReleaseSummary(reported, style)
          yield* strip.finish(summary)
          const text = [summary, ...failures].filter(line => line.length > 0).join('\n')
          if (text.length > 0) yield* writeLine(text)
        })
        yield* Effect.gen(function* () {
          for (const taskId of taskIds) {
            if (!proceed()) return
            const index = branchTasks.indexOf(taskId)
            if (strip !== undefined) yield* strip.begin(index)
            const results = yield* Effect.exit(
              lifecycle.release({ taskId }).pipe(Effect.uninterruptible)
            )
            if (Exit.isFailure(results)) {
              failed = true
              outcomes.set(taskId, { kind: 'failed', at: settledAt })
              if (strip !== undefined) yield* strip.end(index, false)
              yield* report(taskId, 'unreported')
              continue
            }
            const merged = workspaceCommand.releaseExitCode(results.value) === 0
            outcomes.set(
              taskId,
              merged ? { kind: 'merged', at: settledAt } : { kind: 'failed', at: settledAt }
            )
            if (strip !== undefined) yield* strip.end(index, merged)
            yield* report(taskId, results.value)
            if (merged) released.add(taskId)
            else failed = true
          }
        }).pipe(Effect.ensuring(settled))
      })
    )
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
    readonly terminal?: {
      readonly hold: TerminalHold
      readonly module: QuitTerminal | undefined
    }
  }
): Effect.fn.Return<void> {
  const style = quitDisplay.terminalStyle(process.stdout, process.env)
  const graphics =
    input.terminal === undefined
      ? undefined
      : yield* quitAnimation.loadQuitGraphics(
          style.live,
          process.stdout.columns,
          input.terminal.hold,
          input.terminal.module
        )
  if (!input.detached)
    yield* writeLine(
      'Closing checkout access was not confirmed, so automatic cleanup rechecks every use.'
    )
  const started = yield* Clock.currentTimeMillis
  yield* Effect.scoped(
    Effect.gen(function* () {
      const indicator = yield* quitDisplay.sweepIndicator(style, process.stdout, graphics)
      const swept = yield* Effect.exit(
        lifecycle.sweep({
          moment: 'quit',
          anchorWorkspaceId: input.anchorWorkspaceId,
          delegatedCwds: input.delegatedCwds,
          occupiedPaths: input.occupiedPaths.map(path => resolve(path)),
        })
      )
      const elapsed = (yield* Clock.currentTimeMillis) - started
      yield* indicator.sweepDone
      if (Exit.isFailure(swept)) {
        yield* indicator.settle({ dots: 0, branches: 0 }, '')
        yield* writeLine(
          `${quitDisplay.progressDone(style, true)}${quitDisplay.formatQuitSweepFailure(style)}\nExit 1.`
        )
        process.exitCode = 1
        return
      }
      const receipt = swept.value
      const sweptExit = sweepExit(receipt)
      const settle = (branches: number): Effect.Effect<void> =>
        indicator
          .settle(
            { dots: quitDisplay.sweptWorktrees(receipt), branches },
            quitDisplay.formatQuitSummary(receipt, elapsed, style)
          )
          .pipe(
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
        exit = yield* releaseAtQuit(
          quitScene.SETTLED_AT,
          lifecycle,
          receipt,
          style,
          input.proceed,
          elapsed,
          graphics,
          settle
        )
        if (!input.proceed() && exit.code !== 130)
          exit = { code: 130, text: INTERRUPTED_AFTER_AUTOMATIC_CLEANUP }
      } else {
        yield* settle(0)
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

export const orbQuit = (
  cancel: Pick<OrbQuit, 'proceed' | 'interrupted' | 'terminal'>,
  terminal: {
    readonly stdin: { readonly isTTY?: boolean }
    readonly stdout: { readonly isTTY?: boolean }
  },
  ask: (prompt: string) => Effect.Effect<Confirmation> = askConfirmation
): OrbQuit =>
  terminal.stdin.isTTY === true && terminal.stdout.isTTY === true
    ? {
        ...cancel,
        askRetry: Effect.raceFirst(
          ask(
            quitDisplay.formatQuitRetryPrompt(
              cancel.terminal?.style ?? { live: true, color: false }
            )
          ).pipe(Effect.map(answer => answer === 'confirmed')),
          Effect.as(cancel.interrupted, false)
        ),
      }
    : cancel
