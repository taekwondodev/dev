import { resolve } from 'node:path'
import type * as Readline from 'node:readline'
import * as Cause from 'effect/Cause'
import * as Clock from 'effect/Clock'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import type * as Scope from 'effect/Scope'
import { errorText } from '../core/error-text.ts'
import type { OrbQuit } from '../orb/index.ts'
import * as workspaceCommand from '../workspace/command.ts'
import type {
  SweepReceipt,
  WorkspaceError,
  WorkspaceId,
  WorkspaceLifecycle,
  WorkspaceReleaseResult,
} from '../workspace/index.ts'
import * as quitAnimation from './quit-animation.ts'
import type { QuitTerminal } from './quit-animation.ts'
import * as quitDisplay from './quit-display.ts'
import type { TaskReleasePlan, TerminalStyle } from './quit-display.ts'
import * as quitScene from './quit-scene.ts'
import type { BranchState, QuitGraphics, Scene, TerminalHold } from './quit-scene.ts'

export * as quitAnimation from './quit-animation.ts'
export * as quitDisplay from './quit-display.ts'
export * as quitScene from './quit-scene.ts'
export * as workspaceCommand from '../workspace/command.ts'

export type Confirmation = 'confirmed' | 'declined' | 'interrupted'
type ReleaseExitCode = ReturnType<typeof workspaceCommand.releaseExitCode> | 130

interface QuitExit {
  readonly code: ReleaseExitCode
  readonly text: string
}

const write = (text: string, stream: NodeJS.WriteStream = process.stdout): Effect.Effect<void> =>
  Effect.sync(() => {
    stream.write(`${text}\n`)
  })

const exitText = (code: ReleaseExitCode): string => {
  switch (code) {
    case 0:
      return 'done'
    case 1:
      return 'at least one checkout release that started did not reach a final result'
    case 130:
      return 'interrupted; no checkout was attempted after the signal'
  }
}

const tuiClosedNotice = (detached: boolean): string =>
  `\nThe TUI is closed and its session disposed; ${detached ? 'its checkout access is closed' : 'closing its checkout access was not confirmed, so automatic cleanup rechecks every use'}.`

export const quitFailureNotice = (detached: boolean, cause: Cause.Cause<unknown>): string =>
  Cause.hasInterruptsOnly(cause)
    ? `${tuiClosedNotice(detached)}\nQuitting was interrupted before automatic cleanup started; nothing was released.\nExit 130: ${exitText(130)}.`
    : `\nClosing the session failed (${errorText(Cause.squash(cause))}), so its checkout uses may still be recorded; nothing was cleaned up or released.\nExit 1.`

const sweepExit = (receipt: SweepReceipt): QuitExit => {
  const code = workspaceCommand.sweepExitCode(receipt)
  return { code, text: exitText(code) }
}

export const askConfirmation = (prompt: string): Effect.Effect<Confirmation> =>
  Effect.callback<Confirmation>(resume => {
    const readline = process.getBuiltinModule('node:readline') as typeof Readline
    const reader = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
      terminal: true,
    })
    let answered = false
    const answer = (confirmation: Confirmation): void => {
      if (answered) return
      answered = true
      reader.close()
      resume(Effect.succeed(confirmation))
    }
    const cancel = (confirmation: Confirmation) => (): void => {
      if (answered) return
      process.stdout.write('(cancelled)\n')
      answer(confirmation)
    }
    reader.on('SIGINT', cancel('interrupted'))
    reader.on('SIGTSTP', cancel('declined'))
    reader.on('close', cancel('declined'))
    reader.question(prompt, line => answer(line.trim() === 'y' ? 'confirmed' : 'declined'))
    return Effect.sync(() => reader.close())
  })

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
  const excluded = new Map<WorkspaceId, string>()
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
        excluded.set(taskId, 'The task could not be inspected before confirmation.')
        continue
      }
      const views = workspaceCommand.reservedViews(listed.value)
      const reason = exclusion(receipt, views)
      if (reason !== undefined) {
        excluded.set(taskId, reason)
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
  yield* write(quitDisplay.formatQuitReceipt(receipt, elapsedMs, style, excluded))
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
            return write(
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
          if (text.length > 0) yield* write(text)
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
      plan => [quitDisplay.formatQuitTaskReleasePlan(receipt, plan, style), [plan.taskId]] as const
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
  yield* write(
    input.detached
      ? ''
      : '\nClosing checkout access was not confirmed, so automatic cleanup rechecks every use.'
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
        yield* write(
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
        yield* write(quitDisplay.formatQuitReceipt(receipt, elapsed, style))
        exit = input.proceed()
          ? sweptExit
          : { code: 130, text: INTERRUPTED_AFTER_AUTOMATIC_CLEANUP }
      }
      yield* write(
        `${quitDisplay.progressDone(style, exit.code !== 0)}${quitDisplay.formatExitLine(style, exit.code, exit.text)}`
      )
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

const confirmRelease = Effect.fnUntraced(function* (
  plan: string,
  subject: string,
  inspectCommand: string,
  release: Effect.Effect<readonly WorkspaceReleaseResult[], WorkspaceError>
): Effect.fn.Return<ReleaseExitCode> {
  yield* write(plan)
  const confirmation = yield* askConfirmation('Type y to release, anything else to cancel: ')
  if (confirmation !== 'confirmed') {
    yield* write('Release cancelled; nothing was changed.')
    return 130
  }
  const released = yield* Effect.exit(release.pipe(Effect.uninterruptible))
  if (Exit.isFailure(released)) {
    yield* write(
      `The release did not report back (${errorText(Cause.squash(released.cause))}); run ${inspectCommand} and release again if anything remains.`,
      process.stderr
    )
    return 1
  }
  yield* write(workspaceCommand.formatReleaseResults(subject, released.value))
  return workspaceCommand.releaseExitCode(released.value)
})

const releaseInspectionFailedText = (detail: string): string =>
  `Checkout inspection failed; nothing was released: ${detail}`

export const terminalRelease = Effect.fnUntraced(function* (
  workspaceLifecycle: Effect.Effect<WorkspaceLifecycle, never, Scope.Scope>,
  taskId: WorkspaceId
): Effect.fn.Return<ReleaseExitCode, never, Scope.Scope> {
  const lifecycle = yield* workspaceLifecycle
  const listed = yield* Effect.exit(lifecycle.inspect({ taskId }))
  if (Exit.isFailure(listed)) {
    yield* write(releaseInspectionFailedText(errorText(Cause.squash(listed.cause))), process.stderr)
    return 1
  }
  const views = workspaceCommand.reservedViews(listed.value)
  if (views.length === 0) {
    yield* write(`Task ${taskId} keeps no checkout; nothing to release.`, process.stderr)
    return 1
  }
  return yield* confirmRelease(
    workspaceCommand.releasePlan(
      taskId,
      views,
      workspaceCommand.existingTaskArtifacts(lifecycle.root, taskId)
    ),
    `task ${taskId}`,
    `dev workspace inspect ${taskId}`,
    lifecycle.release({ taskId })
  )
})

export const terminalPreExistingRelease = Effect.fnUntraced(function* (
  workspaceLifecycle: Effect.Effect<WorkspaceLifecycle, never, Scope.Scope>,
  repositoryRoot: string | undefined
): Effect.fn.Return<ReleaseExitCode, never, Scope.Scope> {
  if (repositoryRoot === undefined) {
    yield* write(
      'Releasing pre-existing checkouts requires a Git repository; run dev from a Git checkout or pass --cwd PATH.',
      process.stderr
    )
    return 1
  }
  const lifecycle = yield* workspaceLifecycle
  const listed = yield* Effect.exit(lifecycle.inspect({ cwd: repositoryRoot }))
  if (Exit.isFailure(listed)) {
    yield* write(releaseInspectionFailedText(errorText(Cause.squash(listed.cause))), process.stderr)
    return 1
  }
  const views = workspaceCommand.unreservedCheckoutViews(listed.value)
  const [first] = views
  if (first === undefined) {
    yield* write(
      `No pre-existing checkout of ${repositoryRoot} that no task keeps records a use or is missing; nothing to release.`,
      process.stderr
    )
    return 1
  }
  return yield* confirmRelease(
    workspaceCommand.preExistingReleasePlan(views),
    `the pre-existing checkouts of ${repositoryRoot}`,
    `dev --cwd ${repositoryRoot} workspace list`,
    lifecycle.releasePreExisting({
      repositoryId: first.repositoryId,
      workspaceIds: views.map(view => view.workspaceId),
    })
  )
})
