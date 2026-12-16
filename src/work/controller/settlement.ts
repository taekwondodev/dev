import * as Clock from 'effect/Clock'
import * as Deferred from 'effect/Deferred'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import * as Queue from 'effect/Queue'
import * as Result from 'effect/Result'
import * as Schema from 'effect/Schema'
import { errorText } from '../../core/error-text.ts'
import { observeFamily, readOwnedFamily, transientRetry } from '../../core/process-family.ts'
import { WorkspaceProcessSchema } from '../../workspace/domain.ts'
import { changedArtifact, readArtifactStateUncached } from './artifacts.ts'
import { sameLive } from '../child-activity.ts'
import { quotaExhausted } from '../dispatch.ts'
import {
  WorkError,
  WorkPersistenceError,
  type AttemptId,
  type AttemptView,
  type ChildLive,
  type WorkFailure,
} from '../domain.ts'
import {
  agentProcessSignature,
  finalWorkspaceFact,
  hasProcessExitEvidence,
  pidReuseDuringCleanupText,
  toFailure,
  toView,
  type ControllerContext,
  type Job,
} from './state.ts'
import type { ProcessObservation } from '../lifecycle.ts'
import type { ChildMessage } from '../protocol.ts'

const PROGRESS_PERSIST_INTERVAL_MS = 10_000
const EXIT_POLL_STEPS_MS = [15, 25, 50, 100, 200, 500] as const
const decodeUnknownWorkspaceProcess = Schema.decodeUnknownEffect(WorkspaceProcessSchema)

const signalDescendantsFirst = (
  items: readonly ProcessObservation[],
  signal: NodeJS.Signals
): Effect.Effect<void, WorkError> =>
  Effect.try({
    try: () => {
      const failures: unknown[] = []
      for (const item of items.toReversed()) {
        try {
          process.kill(item.pid, signal)
        } catch (cause) {
          if (!(cause instanceof Error) || !('code' in cause) || cause.code !== 'ESRCH')
            failures.push(cause)
        }
      }
      if (failures.length === 1) throw failures[0]
      if (failures.length > 1)
        throw new AggregateError(failures, `Could not signal ${failures.length} processes`)
    },
    catch: cause => new WorkError({ message: errorText(cause), cause }),
  })

const signalOwnedProcesses = (
  processes: readonly ProcessObservation[],
  signal: NodeJS.Signals
): Effect.Effect<string | void, WorkError> =>
  signalDescendantsFirst(processes, signal).pipe(
    Effect.catch(error => Effect.succeed(`Process signal failed: ${errorText(error)}`))
  )

const signalLiveRootProcessGroupFallback = (
  job: Job,
  signal: NodeJS.Signals
): Effect.Effect<void, WorkError> =>
  Effect.try({
    try: () => {
      const root = job.lifecycle.rootProcess()
      if (
        root === undefined ||
        root.birth === undefined ||
        root.group < 1 ||
        hasProcessExitEvidence(job)
      )
        return
      try {
        process.kill(-root.group, signal)
      } catch (cause) {
        if (!(cause instanceof Error) || !('code' in cause) || cause.code !== 'ESRCH') throw cause
      }
    },
    catch: cause => new WorkError({ message: errorText(cause), cause }),
  })

export interface JobSettlement {
  readonly waitForOwnedExit: (job: Job) => Effect.Effect<void, WorkFailure>
  readonly failObservation: (job: Job, cause: unknown) => Effect.Effect<void, never>
  readonly finish: (job: Job) => Effect.Effect<void, WorkFailure>
  readonly cancelJob: (
    job: Job,
    reason: string,
    startExitObserverAfterCancelRecorded?: Effect.Effect<void>
  ) => Effect.Effect<AttemptView, WorkFailure>
}

export const makeJobSettlement = (
  ctx: ControllerContext,
  callbacks: { readonly onQuotaExhausted: (reporter: AttemptId) => Effect.Effect<void> }
): JobSettlement => {
  const failObservation = Effect.fnUntraced(function* (
    job: Job,
    cause: unknown
  ): Effect.fn.Return<void, never> {
    const { token } = job.lifecycle
    if (job.agent !== undefined)
      yield* job.agent.closeLogs.pipe(Effect.timeoutOption(Duration.millis(500)))
    yield* ctx.reportWorkspace(job, { kind: 'unknown', reason: errorText(cause) }).pipe(
      Effect.catch(error =>
        Effect.sync(() => {
          process.stderr.write(`Checkout uncertainty could not be recorded: ${errorText(error)}\n`)
        })
      )
    )
    if (job.lifecycle.isTerminal()) {
      if (cause instanceof WorkPersistenceError) yield* ctx.notePersistenceFailure(job, cause)
      ctx.removeActive(token.attemptId)
      yield* Queue.shutdown(job.events).pipe(Effect.ignore)
      yield* ctx.settle(job)
      return
    }
    if (job.lifecycle.isUnknown()) {
      ctx.removeActive(token.attemptId)
      yield* Queue.shutdown(job.events).pipe(Effect.ignore)
      yield* ctx.settle(job)
      return
    }
    const outcome = yield* Effect.result(
      ctx.commit(job, () =>
        job.lifecycle.transition.unknown(token, `Process exit not confirmed: ${errorText(cause)}`)
      )
    )
    if (Result.isFailure(outcome)) yield* ctx.notePersistenceFailure(job, outcome.failure)
    ctx.removeActive(token.attemptId)
    yield* Queue.shutdown(job.events).pipe(Effect.ignore)
    yield* ctx.settle(job)
  })

  const finish = Effect.fnUntraced(function* (job: Job): Effect.fn.Return<void, WorkFailure> {
    if (job.finishing !== undefined) return yield* Deferred.await(job.finishing)
    const { token } = job.lifecycle
    if (!job.lifecycle.isActive()) return
    const done = Deferred.makeUnsafe<void, WorkFailure>()
    job.finishing = done
    const exit = yield* Effect.exit(
      Effect.gen(function* () {
        if (job.agent !== undefined)
          yield* job.agent.closeLogs.pipe(Effect.timeoutOption(Duration.millis(500)))
        const record = job.lifecycle.snapshot()
        let cleanupError: string | undefined
        const observation = yield* Effect.result(
          ctx.reportWorkspace(job, finalWorkspaceFact(job)).pipe(Effect.retry(transientRetry))
        )
        if (Result.isFailure(observation)) cleanupError = errorText(observation.failure)

        const completedAt = yield* Clock.currentTimeMillis
        const artifactAtCompletion =
          job.workspace === undefined ? undefined : yield* readArtifactStateUncached(record.cwd)
        const changedDuringRun =
          job.workspace === undefined
            ? undefined
            : changedArtifact(record.artifactAtStart, artifactAtCompletion)
        const saved = yield* Effect.result(
          ctx.commit(job, () =>
            job.lifecycle.transition.complete(token, {
              ...(artifactAtCompletion === undefined ? {} : { artifactAtCompletion }),
              ...(changedDuringRun === undefined ? {} : { changedDuringRun }),
              completedAt,
              ...(cleanupError === undefined ? {} : { cleanupError }),
            })
          )
        )
        if (Result.isFailure(saved)) {
          yield* failObservation(job, saved.failure)
          return
        }
        if (!saved.success.accepted || !saved.success.changed) {
          yield* ctx.settle(job)
          return
        }
        yield* Queue.shutdown(job.events).pipe(Effect.ignore)
        yield* Effect.sync(() => {
          ctx.removeActive(saved.success.snapshot.id)
          const completed = toView(job.lifecycle.snapshot())
          if (ctx.canDeliverUnsafe(completed)) ctx.onOutcome(completed)
        }).pipe(Effect.ensuring(ctx.settle(job)))
      })
    )
    Deferred.doneUnsafe(done, exit)
    return yield* exit
  })

  const terminateAgent = Effect.fnUntraced(function* (
    job: Job,
    reason: string,
    startExitObserverAfterCancelRecorded?: Effect.Effect<void>
  ): Effect.fn.Return<AttemptView, WorkFailure> {
    const { token } = job.lifecycle
    const requestedAt = yield* Clock.currentTimeMillis
    const requested = yield* ctx.commitBestEffort(job, () =>
      job.lifecycle.transition.cancel(token, requestedAt, reason)
    )
    if (!requested.accepted || !job.lifecycle.isActive()) return yield* Deferred.await(job.settled)
    if (startExitObserverAfterCancelRecorded !== undefined)
      yield* startExitObserverAfterCancelRecorded
    const { agent } = job
    if (agent === undefined) {
      yield* failObservation(job, new Error('Stop requested during startup; exit unknown'))
      return yield* Deferred.await(job.settled)
    }
    agent.tracker.stopNew()
    yield* agent.abort
    let observationError: string | undefined
    const termFailure = yield* agent.tracker.signalAll('SIGTERM')
    if (termFailure !== undefined) {
      observationError = `Cancellation; ${termFailure}`
      yield* ctx.commitBestEffort(job, () =>
        job.lifecycle.transition.cleanupError(token, termFailure)
      )
    }
    if (job.lifecycle.isActive())
      yield* Deferred.await(job.settled).pipe(Effect.timeoutOption('2 seconds'))
    if (job.lifecycle.isActive()) {
      const killFailure = yield* agent.tracker.signalAll('SIGKILL')
      if (killFailure !== undefined) {
        observationError = `${observationError ?? 'Cancellation'}; ${killFailure}`
        yield* ctx.commitBestEffort(job, () =>
          job.lifecycle.transition.cleanupError(token, killFailure)
        )
      }
      if (job.lifecycle.isActive())
        yield* Deferred.await(job.settled).pipe(Effect.timeoutOption('2 seconds'))
    }
    if (job.lifecycle.isActive()) {
      if (job.finishing !== undefined) return yield* Deferred.await(job.settled)
      const finalSnapshot = yield* Effect.result(agent.tracker.snapshot)
      if (Result.isFailure(finalSnapshot)) {
        observationError = `${observationError ?? 'Cancellation requested'} process table unavailable during final cleanup: ${errorText(finalSnapshot.failure)}`
      } else if (finalSnapshot.success.identityReused) {
        observationError = pidReuseDuringCleanupText(observationError ?? 'Cancellation')
      } else if (finalSnapshot.success.processes.length > 0) {
        observationError = `${observationError ?? 'Cancellation requested'} but processes from this run remain`
      } else if (job.lifecycle.hasExited()) {
        const finished = yield* Effect.result(finish(job))
        if (Result.isFailure(finished)) yield* failObservation(job, finished.failure)
      } else {
        observationError = `${observationError ?? 'Cancellation requested'} but the agent run did not stop`
      }
    }
    if (job.lifecycle.isActive() && job.finishing === undefined)
      yield* failObservation(
        job,
        new Error(observationError ?? 'Cancellation requested but termination is not confirmed')
      )
    return yield* Deferred.await(job.settled)
  })

  const terminate = Effect.fnUntraced(function* (
    job: Job,
    reason: string,
    startExitObserverAfterCancelRecorded?: Effect.Effect<void>
  ): Effect.fn.Return<AttemptView, WorkFailure> {
    if (job.kind === 'agent')
      return yield* terminateAgent(job, reason, startExitObserverAfterCancelRecorded)
    const { token } = job.lifecycle
    const requestedAt = yield* Clock.currentTimeMillis
    const requested = yield* ctx.commitBestEffort(job, () =>
      job.lifecycle.transition.cancel(token, requestedAt, reason)
    )
    if (!requested.accepted || !job.lifecycle.isActive()) return yield* Deferred.await(job.settled)
    if (startExitObserverAfterCancelRecorded !== undefined)
      yield* startExitObserverAfterCancelRecorded
    if (job.child === undefined) {
      yield* failObservation(job, new Error('Stop requested during startup; exit unknown'))
      return yield* Deferred.await(job.settled)
    }

    const snapshotFamily = () =>
      readOwnedFamily(
        {
          pid: job.lifecycle.pid(),
          root: job.lifecycle.rootProcess(),
          known: job.lifecycle.knownProcesses(),
        },
        { rootExited: hasProcessExitEvidence(job) }
      )
    let known: readonly ProcessObservation[] = []
    let identityReused = false
    let observationError: string | undefined
    const initialFamily = yield* Effect.result(snapshotFamily())
    let initialChanged = false
    if (Result.isSuccess(initialFamily)) {
      if (initialFamily.success.reused) {
        identityReused = true
        known = []
        observationError = 'PID reused; cleanup not confirmed'
      } else {
        known = initialFamily.success.processes
        initialChanged = !job.lifecycle.sameProcesses(known)
      }
    } else {
      known = []
      observationError = `Cancellation process table unavailable: ${errorText(initialFamily.failure)}`
      const group = yield* Effect.result(signalLiveRootProcessGroupFallback(job, 'SIGTERM'))
      if (Result.isFailure(group))
        observationError = `${observationError}; process-group signal failed: ${errorText(group.failure)}`
    }

    const term = yield* Effect.result(signalOwnedProcesses(known, 'SIGTERM'))
    if (initialChanged)
      yield* ctx.commitBestEffort(job, () => job.lifecycle.transition.processes(token, known))
    if (Result.isFailure(term))
      observationError = `${observationError ?? 'Cancellation'} signal failed: ${errorText(term.failure)}`
    else if (term.success !== undefined) {
      const message = term.success
      observationError = `${observationError ?? 'Cancellation'}; ${message}`
      yield* ctx.commitBestEffort(job, () => job.lifecycle.transition.cleanupError(token, message))
    }

    if (job.lifecycle.isActive())
      yield* Deferred.await(job.settled).pipe(Effect.timeoutOption('2 seconds'))

    if (job.lifecycle.isActive()) {
      const remainingFamily = yield* Effect.result(snapshotFamily())
      let remainingChanged = false
      if (Result.isSuccess(remainingFamily)) {
        if (remainingFamily.success.reused) {
          identityReused = true
          known = []
          observationError = pidReuseDuringCleanupText(observationError ?? 'Cancellation')
        } else {
          known = remainingFamily.success.processes
          remainingChanged = !job.lifecycle.sameProcesses(known)
        }
      } else {
        known = []
        observationError = `${observationError ?? 'Cancellation'} process table unavailable after SIGTERM: ${errorText(remainingFamily.failure)}`
      }
      if (Result.isFailure(remainingFamily)) {
        const group = yield* Effect.result(signalLiveRootProcessGroupFallback(job, 'SIGKILL'))
        if (Result.isFailure(group))
          observationError = `${observationError ?? 'Cancellation'} process-group SIGKILL failed: ${errorText(group.failure)}`
      }
      if (known.length > 0 || Result.isFailure(remainingFamily)) {
        const kill = yield* Effect.result(signalOwnedProcesses(known, 'SIGKILL'))
        if (remainingChanged)
          yield* ctx.commitBestEffort(job, () => job.lifecycle.transition.processes(token, known))
        if (Result.isFailure(kill))
          observationError = `${observationError ?? 'Cancellation'} SIGKILL failed: ${errorText(kill.failure)}`
        else if (kill.success !== undefined) {
          const message = kill.success
          observationError = `${observationError ?? 'Cancellation'}; ${message}`
          yield* ctx.commitBestEffort(job, () =>
            job.lifecycle.transition.cleanupError(token, message)
          )
        }
        if (job.lifecycle.isActive())
          yield* Deferred.await(job.settled).pipe(Effect.timeoutOption('2 seconds'))
      } else if (remainingChanged) {
        yield* ctx.commitBestEffort(job, () => job.lifecycle.transition.processes(token, known))
      }
    }

    if (job.lifecycle.isActive()) {
      const finalFamily = yield* Effect.result(snapshotFamily())
      if (Result.isSuccess(finalFamily)) {
        if (finalFamily.success.reused) {
          identityReused = true
          known = []
          observationError = pidReuseDuringCleanupText(observationError ?? 'Cancellation')
        } else {
          known = finalFamily.success.processes
          if (!job.lifecycle.sameProcesses(known))
            yield* ctx.commitBestEffort(job, () => job.lifecycle.transition.processes(token, known))
        }
        if (known.length > 0) {
          observationError = `${observationError ?? 'Cancellation requested'} but processes from this run remain`
        } else if (identityReused) {
          observationError =
            observationError ?? 'PID reused during cancellation; cleanup not confirmed'
        } else if (
          job.lifecycle.rootProcess() === undefined ||
          job.lifecycle.rootProcess()?.birth === undefined
        ) {
          observationError = `${observationError ?? 'Cancellation'} process identity unavailable; termination is not confirmed`
        } else {
          const finished = yield* Effect.result(finish(job))
          if (Result.isFailure(finished)) yield* failObservation(job, finished.failure)
        }
      } else {
        known = []
        observationError = `${observationError ?? 'Cancellation requested'} process table unavailable during final cleanup: ${errorText(finalFamily.failure)}`
      }
    }
    if (job.lifecycle.isActive())
      yield* failObservation(
        job,
        new Error(observationError ?? 'Cancellation requested but termination is not confirmed')
      )
    return yield* Deferred.await(job.settled)
  })

  const cancelJob: JobSettlement['cancelJob'] = (
    job,
    reason,
    startExitObserverAfterCancelRecorded
  ) => terminate(job, reason, startExitObserverAfterCancelRecorded)

  const childMessage = Effect.fnUntraced(
    function* (job: Job, message: ChildMessage): Effect.fn.Return<void, WorkFailure> {
      const { token } = job.lifecycle
      if (
        !job.lifecycle.isActive() ||
        job.lifecycle.hasResult() ||
        token.generation !== ctx.state.generation
      )
        return
      if (message.type === 'activity') {
        const nextLive: ChildLive = {
          turns: message.turns,
          ...(message.activity === undefined ? {} : { activity: message.activity }),
        }
        if (!sameLive(job.live, nextLive)) {
          job.live = nextLive
          ctx.bumpLive()
          ctx.onLive()
        }
        return
      }
      if (message.type === 'ready' || message.type === 'progress') {
        const now = yield* Clock.currentTimeMillis
        const shouldPersist =
          message.type === 'ready' ||
          now - job.lastProgressPersistedAt >= PROGRESS_PERSIST_INTERVAL_MS
        const outcome = yield* ctx.commitCurrentBestEffort(
          job,
          token,
          () =>
            job.lifecycle.transition.progress(token, {
              ...(message.model === undefined ? {} : { model: message.model }),
              ...(message.effort === undefined ? {} : { effort: message.effort }),
              ...(message.sessionFile === undefined ? {} : { sessionFile: message.sessionFile }),
              ...(message.resources === undefined ? {} : { resources: message.resources }),
              ...(message.context === undefined ? {} : { context: message.context }),
              ...(message.usage === undefined ? {} : { usage: message.usage }),
            }),
          shouldPersist
        )
        if (outcome !== undefined) {
          if (shouldPersist) job.lastProgressPersistedAt = now
          ctx.onChange()
        }
      } else {
        const outcome = yield* ctx.commitCurrentBestEffort(job, token, () =>
          job.lifecycle.transition.result(token, {
            ...(message.model === undefined ? {} : { model: message.model }),
            ...(message.effort === undefined ? {} : { effort: message.effort }),
            ...(message.sessionFile === undefined ? {} : { sessionFile: message.sessionFile }),
            ...(message.resources === undefined ? {} : { resources: message.resources }),
            ...(message.context === undefined ? {} : { context: message.context }),
            ...(message.usage === undefined ? {} : { usage: message.usage }),
            text: message.text,
            ...(message.error === undefined ? {} : { error: message.error }),
            ...(message.quotaExhausted === undefined
              ? {}
              : { quotaExhausted: message.quotaExhausted }),
          })
        )
        if (outcome === undefined) return
        if (outcome.accepted && (outcome.quotaExhausted || quotaExhausted(message.error))) {
          ctx.quotaReporters.add(token.attemptId)
          yield* Effect.forkIn(ctx.scope)(callbacks.onQuotaExhausted(token.attemptId))
        }
        ctx.onChange()
      }
    },
    (effect, job) =>
      effect.pipe(
        Effect.catch(error =>
          Effect.gen(function* () {
            const { token } = job.lifecycle
            const message = errorText(error)
            const outcome = yield* ctx.commitCurrentBestEffort(job, token, () =>
              job.lifecycle.transition.persistenceError(token, message)
            )
            if (outcome !== undefined)
              yield* Effect.forkIn(ctx.scope)(
                Effect.ignore(cancelJob(job, 'agent message persistence failed'))
              )
          })
        )
      )
  )

  const waitForAgentExit = (job: Job): Effect.Effect<void, WorkFailure> => {
    const { token } = job.lifecycle
    let pollStep = 0
    return Effect.whileLoop({
      while: () => job.lifecycle.isActive(),
      body: () =>
        Effect.gen(function* () {
          if (!job.lifecycle.hasExited()) {
            const event = yield* Queue.take(job.events)
            if (event.type === 'message') yield* childMessage(job, event.message)
            else if (event.type === 'error')
              yield* ctx.commitBestEffort(job, () =>
                job.lifecycle.transition.processError(token, event.message)
              )
            else if (event.type === 'agent-done')
              yield* ctx.commitBestEffort(job, () => job.lifecycle.transition.finishRun(token))
            return
          }
          const pending = yield* Queue.poll(job.events)
          if (Option.isSome(pending)) {
            const event = pending.value
            if (event.type === 'message') yield* childMessage(job, event.message)
            else if (event.type === 'error')
              yield* ctx.commitBestEffort(job, () =>
                job.lifecycle.transition.processError(token, event.message)
              )
            return
          }
          const { agent } = job
          if (agent === undefined) {
            yield* finish(job)
            return
          }
          agent.tracker.stopNew()
          yield* agent.tracker.awaitLaunches
          const snapped = yield* agent.tracker.snapshot
          if (snapped.identityReused)
            return yield* new WorkError({ message: 'PID reused; cleanup not confirmed' })
          const known = snapped.processes
          const observedChanged = job.lifecycle.sameProcesses(known)
            ? false
            : (yield* ctx.commitBestEffort(job, () =>
                job.lifecycle.transition.processes(token, known)
              )).changed
          if (known.length === 0) {
            yield* agent.closeLogs.pipe(Effect.timeoutOption(Duration.millis(500)))
            yield* finish(job)
            return
          }
          const signature = agentProcessSignature(known)
          if (signature !== job.observedProcesses) {
            const encoded = yield* Effect.forEach(
              known,
              item => decodeUnknownWorkspaceProcess(item).pipe(Effect.mapError(toFailure)),
              { concurrency: 1 }
            )
            yield* ctx.reportWorkspace(job, { kind: 'observed', processes: encoded })
            job.observedProcesses = signature
          }
          const waitingChanged = job.lifecycle.isWaiting()
            ? false
            : (yield* ctx.commitBestEffort(job, () => job.lifecycle.transition.waiting(token)))
                .changed
          if (observedChanged || waitingChanged) ctx.onChange()
          const sleepMs = job.lifecycle.cancelRequested()
            ? EXIT_POLL_STEPS_MS[0]
            : (EXIT_POLL_STEPS_MS[pollStep] ?? 500)
          if (pollStep < EXIT_POLL_STEPS_MS.length - 1) pollStep += 1
          yield* Effect.sleep(Duration.millis(sleepMs))
        }),
      step: () => undefined,
    }).pipe(
      Effect.asVoid,
      Effect.catch(error => failObservation(job, error))
    )
  }

  const waitForOwnedExit = (job: Job): Effect.Effect<void, WorkFailure> => {
    if (job.kind === 'agent') return waitForAgentExit(job)
    const { token } = job.lifecycle
    let pollStep = 0
    return Effect.whileLoop({
      while: () => job.lifecycle.isActive(),
      body: () =>
        Effect.gen(function* () {
          if (!job.lifecycle.hasExited()) {
            const event = yield* Queue.take(job.events)
            if (event.type === 'error')
              yield* ctx.commitBestEffort(job, () =>
                job.lifecycle.transition.processError(token, event.message)
              )
            else if (event.type === 'exit')
              yield* ctx.commitBestEffort(job, () =>
                job.lifecycle.transition.exit(token, event.code, event.signal)
              )
            else if (event.type === 'close' || job.lifecycle.pid() === undefined) {
              yield* ctx.commitBestEffort(job, () =>
                job.lifecycle.transition.exit(token, null, null)
              )
            }
            return
          }
          const pending = yield* Queue.poll(job.events)
          if (Option.isSome(pending)) {
            const event = pending.value
            if (event.type === 'error')
              yield* ctx.commitBestEffort(job, () =>
                job.lifecycle.transition.processError(token, event.message)
              )
            return
          }
          yield* ctx
            .settleUnrecordedLaunch(job, 'The launch failed before user code was released')
            .pipe(Effect.retry(transientRetry))
          const family = yield* observeFamily(
            {
              pid: job.lifecycle.pid(),
              root: job.lifecycle.rootProcess(),
              known: job.lifecycle.knownProcesses(),
              reported: job.observedProcesses,
            },
            {
              rootExited: hasProcessExitEvidence(job),
              report: processes => ctx.reportWorkspace(job, { kind: 'observed', processes }),
            }
          )
          job.observedProcesses = family.reported
          const { known } = family
          const observedChanged = job.lifecycle.sameProcesses(known)
            ? false
            : (yield* ctx.commitBestEffort(job, () =>
                job.lifecycle.transition.processes(token, known)
              )).changed
          if (known.length === 0) {
            yield* finish(job)
            return
          }
          const waitingChanged = job.lifecycle.isWaiting()
            ? false
            : (yield* ctx.commitBestEffort(job, () => job.lifecycle.transition.waiting(token)))
                .changed
          if (observedChanged || waitingChanged) ctx.onChange()
          const sleepMs = job.lifecycle.cancelRequested()
            ? EXIT_POLL_STEPS_MS[0]
            : (EXIT_POLL_STEPS_MS[pollStep] ?? 500)
          if (pollStep < EXIT_POLL_STEPS_MS.length - 1) pollStep += 1
          yield* Effect.sleep(Duration.millis(sleepMs))
        }),
      step: () => undefined,
    }).pipe(
      Effect.asVoid,
      Effect.catch(error => failObservation(job, error))
    )
  }

  return { waitForOwnedExit, failObservation, finish, cancelJob }
}
