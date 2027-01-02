import * as Cause from 'effect/Cause'
import * as Clock from 'effect/Clock'
import * as Deferred from 'effect/Deferred'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as FileSystem from 'effect/FileSystem'
import * as Queue from 'effect/Queue'
import * as Result from 'effect/Result'
import * as Schema from 'effect/Schema'
import * as Scope from 'effect/Scope'
import { spawn, type ChildProcess } from 'node:child_process'
import { closeSync, createWriteStream, openSync, type WriteStream } from 'node:fs'
import { join } from 'node:path'
import type { Writable } from 'node:stream'
import { errorText } from '../../core/error-text.ts'
import { TecaError } from '../../core/teca-client/helpers.ts'
import {
  inspectFamily,
  processGate,
  processGateScript,
  processInfo,
  type ObservedProcess,
  type ProcessFamilyInspection,
} from '../../core/process-family.ts'
import { WorkspaceError, WorkspaceProcessSchema } from '../../workspace/domain.ts'
import { prepareTecaExec, tecaFailureHint } from '../../workspace/index.ts'
import {
  WorkError,
  type AttemptId,
  type DispatchProfile,
  type GenerationId,
  type StartRequest,
  type WorkFailure,
} from '../domain.ts'
import {
  applyCancel,
  applyExit,
  applyFinishRun,
  applyProcessError,
  applySpawn,
  applyStart,
  isAttemptActive,
  updateProcesses,
  type ProcessObservation,
} from '../lifecycle.ts'
import { makeChildProcessTracker, runPiChild, type ChildLogSink } from '../pi-child.ts'
import type { ChildMessage } from '../protocol.ts'
import {
  compactQuietStatus,
  extractRedirectTargets,
  makeActivityTracker,
  makeOutputFileTracker,
  quietMinuteBucket,
  readOutputFileTails,
  statRegularFile,
  watchQuiet,
  type QuietSnapshot,
  type StaticCandidate,
} from '../quiet.ts'
import type { JobSettlement } from './settlement.ts'
import {
  hasProcessExitEvidence,
  launchCancelledReason,
  toFailure,
  type ControllerContext,
  type Job,
} from './state.ts'

const decodeWorkspaceProcess = Schema.decodeEffect(WorkspaceProcessSchema)

const ANSI_ESCAPE_RE = new RegExp(`${String.fromCharCode(0x1b)}\\[[0-9;]*[A-Za-z]`, 'g')
const LISTEN_BANNER_RE =
  /\b(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\]):(\d{2,5})\b|(?:listening|ready|started|serving)\s+(?:on|at)\s+(?:port\s+)?:?(\d{2,5})\b/i
const PREVIEW_FALLBACK_DELAYS_MS = [400, 1200, 3000] as const
const BLOCKED_GUEST_PORT = 3128

export const detectListenBannerPort = (text: string): number | undefined => {
  const cleaned = text.replace(ANSI_ESCAPE_RE, '')
  const match = LISTEN_BANNER_RE.exec(cleaned)
  if (match === null) return undefined
  const raw = match[1] ?? match[2]
  if (raw === undefined) return undefined
  const port = Number.parseInt(raw, 10)
  if (!Number.isInteger(port) || port < 1 || port > 65535 || port === BLOCKED_GUEST_PORT)
    return undefined
  return port
}

const isSandboxDisconnected = (cause: unknown): boolean =>
  (cause instanceof TecaError && cause.disconnected) ||
  (cause instanceof WorkError && cause.cause instanceof TecaError && cause.cause.disconnected)

const attachChildListeners = (job: Job, spawned: ChildProcess): void => {
  spawned.once('exit', (code, signal) => {
    Queue.offerUnsafe(job.events, { type: 'exit', code, signal })
  })
  spawned.once('error', cause => {
    Queue.offerUnsafe(job.events, { type: 'error', message: cause.message })
  })
  spawned.once('close', (code, signal) => {
    Queue.offerUnsafe(job.events, { type: 'close', code, signal })
  })
}

const closeWriteStream = (stream: WriteStream): Effect.Effect<void> =>
  Effect.callback<void>(resume => {
    if (stream.closed || stream.destroyed) {
      resume(Effect.void)
      return
    }
    const done = () => {
      stream.off('close', done)
      stream.off('error', done)
      resume(Effect.void)
    }
    stream.once('close', done)
    stream.once('error', done)
    if (!stream.writableEnded && !stream.destroyed) stream.end()
    return Effect.sync(() => {
      stream.off('close', done)
      stream.off('error', done)
    })
  })

const openAgentLogStreams = (
  stdoutPath: string,
  stderrPath: string
): { readonly sink: ChildLogSink; readonly close: Effect.Effect<void> } => {
  let outFd: number | undefined
  let errFd: number | undefined
  let outStream: WriteStream | undefined
  let errStream: WriteStream | undefined
  try {
    outFd = openSync(stdoutPath, 'wx', 0o600)
    errFd = openSync(stderrPath, 'wx', 0o600)
    outStream = createWriteStream(stdoutPath, { fd: outFd, autoClose: true })
    outFd = undefined
    errStream = createWriteStream(stderrPath, { fd: errFd, autoClose: true })
    errFd = undefined
    outStream.on('error', () => {})
    errStream.on('error', () => {})
  } catch (cause) {
    if (outFd !== undefined) closeSync(outFd)
    if (errFd !== undefined) closeSync(errFd)
    outStream?.destroy()
    errStream?.destroy()
    throw cause
  }
  const stdout = outStream
  const stderr = errStream
  let closing: Deferred.Deferred<void> | undefined
  return {
    sink: {
      writeStdout: chunk => {
        if (!stdout.writableEnded && !stdout.destroyed) stdout.write(chunk)
      },
      writeStderr: chunk => {
        if (!stderr.writableEnded && !stderr.destroyed) stderr.write(chunk)
      },
    },
    close: Effect.suspend(() => {
      if (closing !== undefined) return Deferred.await(closing)
      const done = Deferred.makeUnsafe<void>()
      closing = done
      return Effect.all([closeWriteStream(stdout), closeWriteStream(stderr)], {
        concurrency: 'unbounded',
        discard: true,
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            Deferred.doneUnsafe(done, Exit.void)
          })
        )
      )
    }),
  }
}

const openLog = (path: () => string): Effect.Effect<number, WorkError, Scope.Scope> =>
  Effect.acquireRelease(
    Effect.try({
      try: () => openSync(path(), 'wx', 0o600),
      catch: cause => new WorkError({ message: errorText(cause), cause }),
    }),
    descriptor => Effect.sync(() => closeSync(descriptor))
  )

const abortChild = (child: ChildProcess | undefined, gate: Writable | undefined): void => {
  try {
    gate?.destroy()
  } catch {}
  if (child === undefined) return
  if (child.pid === undefined) return
  try {
    child.kill('SIGKILL')
  } catch {}
}

export type LaunchRequest = StartRequest & {
  readonly selection?: DispatchProfile
  readonly continueSessionFile?: string
}

export interface JobLauncher {
  readonly launch: (
    job: Job,
    request: LaunchRequest,
    cwd: string,
    generation: GenerationId
  ) => Effect.Effect<void, WorkFailure>
}

export const makeJobLauncher = (ctx: ControllerContext, settlement: JobSettlement): JobLauncher => {
  const prepareQuietObservation = Effect.fnUntraced(function* (
    id: AttemptId,
    command: string,
    cwd: string,
    sandboxed = false
  ) {
    const [stdoutStamp, stderrStamp] = yield* Effect.all(
      [
        statRegularFile(ctx.store.logPath(id, 'stdout')),
        statRegularFile(ctx.store.logPath(id, 'stderr')),
      ],
      { concurrency: 'unbounded' }
    )
    const excludedKeys = new Set<string>()
    if (stdoutStamp !== undefined) excludedKeys.add(`${stdoutStamp.dev}:${stdoutStamp.ino}`)
    if (stderrStamp !== undefined) excludedKeys.add(`${stderrStamp.dev}:${stderrStamp.ino}`)
    if (sandboxed) return { excludedKeys, candidates: [] as readonly StaticCandidate[] }
    const targets = extractRedirectTargets(command, cwd)
    const candidates: readonly StaticCandidate[] = yield* Effect.forEach(
      targets,
      path => statRegularFile(path).pipe(Effect.map(initial => ({ path, initial }))),
      { concurrency: 4 }
    )
    return { excludedKeys, candidates }
  })

  const logSize = (id: AttemptId): Effect.Effect<number> =>
    Effect.forEach(
      ['stdout', 'stderr'] as const,
      stream =>
        ctx.fs.stat(ctx.store.logPath(id, stream)).pipe(
          Effect.map(info => Number(info.size)),
          Effect.orElseSucceed(() => 0)
        ),
      { concurrency: 'unbounded' }
    ).pipe(Effect.map(([stdout = 0, stderr = 0]) => stdout + stderr))

  const watchJobQuiet = (
    job: Job,
    prep: {
      readonly excludedKeys: ReadonlySet<string>
      readonly candidates: readonly StaticCandidate[]
    }
  ): Effect.Effect<void> => {
    const { id } = job.attempt.record
    const taskId = job.task
    const activityTracker = makeActivityTracker()
    const fileTracker = makeOutputFileTracker(prep)
    let known: readonly ProcessObservation[] = job.attempt.known
    let lastStdSize = 0
    const sampleFamily = (): Effect.Effect<ProcessFamilyInspection | undefined> => {
      if (job.sandboxAbort === undefined) {
        return inspectFamily(
          {
            pid: job.attempt.record.pid,
            root: job.attempt.root,
            known: known.length > 0 ? known : job.attempt.known,
          },
          { rootExited: hasProcessExitEvidence(job) }
        ).pipe(
          Effect.tap(inspection =>
            Effect.sync(() => {
              if (inspection.processes.length > 0)
                known = inspection.processes.map(({ pid, parent, group, birth }) => ({
                  pid,
                  parent,
                  group,
                  birth,
                }))
            })
          ),
          Effect.orElseSucceed(() => undefined)
        )
      }
      const { sandboxRequestId } = job
      const { sandbox } = ctx
      if (sandboxRequestId === undefined || sandbox === undefined) return Effect.undefined
      return Effect.tryPromise({
        try: () => sandbox.inspectExec(sandboxRequestId),
        catch: () => undefined,
      }).pipe(Effect.orElseSucceed(() => undefined))
    }
    job.quietSnapshot = () =>
      Effect.gen(function* () {
        if (!isAttemptActive(job.attempt)) return undefined
        const activity = activityTracker.snapshot()
        const outputFiles =
          job.sandboxAbort === undefined
            ? yield* readOutputFileTails(fileTracker.recentFiles())
            : []
        if (activity === undefined && outputFiles.length === 0) return undefined
        return {
          ...(activity === undefined ? {} : { activity }),
          ...(outputFiles.length === 0 ? {} : { outputFiles }),
        } satisfies QuietSnapshot
      })
    return watchQuiet({
      poll: (baseline, now) =>
        Effect.gen(function* () {
          const stdSize = yield* logSize(id)
          const stdChanged = !baseline && stdSize !== lastStdSize
          lastStdSize = stdSize
          if (stdChanged) {
            return { outputChanged: true }
          }
          const family = yield* sampleFamily()
          const liveFiles = family?.outputFiles ?? []
          const livePaths =
            liveFiles.length > 0 ? new Set(liveFiles.map(file => file.path)) : undefined
          const { candidates: candidatePaths, tracked: trackedPaths } = fileTracker.pathsToStat()
          const filteredCandidates =
            livePaths === undefined
              ? candidatePaths
              : candidatePaths.filter(path => !livePaths.has(path))
          const filteredTracked =
            livePaths === undefined
              ? trackedPaths
              : trackedPaths.filter(path => !livePaths.has(path))
          const [stattedCandidates, stattedTracked] =
            job.sandboxAbort === undefined
              ? yield* Effect.all(
                  [
                    filteredCandidates.length === 0
                      ? Effect.succeed([])
                      : Effect.forEach(
                          filteredCandidates,
                          path =>
                            statRegularFile(path).pipe(Effect.map(stamp => ({ path, stamp }))),
                          { concurrency: 4 }
                        ),
                    filteredTracked.length === 0
                      ? Effect.succeed([])
                      : Effect.forEach(
                          filteredTracked,
                          path =>
                            statRegularFile(path).pipe(Effect.map(stamp => ({ path, stamp }))),
                          { concurrency: 4 }
                        ),
                  ],
                  { concurrency: 'unbounded' }
                )
              : [[], []]
          const filesChanged = fileTracker.update({
            liveFiles,
            stattedCandidates,
            stattedTracked,
            now,
            baseline,
          })
          return {
            outputChanged: filesChanged,
            ...(family === undefined ? {} : { family }),
          }
        }),
      active: () => isAttemptActive(job.attempt),
      quietAfterMs: ctx.quietAfterMs,
      activity: activityTracker,
      onQuiet: since => {
        const status = compactQuietStatus(activityTracker.snapshot())
        const minute = quietMinuteBucket(since, Date.now())
        if (job.quietSince !== since || job.quietStatus !== status || job.quietMinute !== minute) {
          job.quietSince = since
          job.quietStatus = status
          job.quietMinute = minute
          ctx.bumpQuiet()
        }
        ctx.onQuiet({ kind: 'quiet', id, taskId, since })
      },
      onActivity: () => {
        if (job.quietSince === undefined) return
        const status = compactQuietStatus(activityTracker.snapshot())
        const minute = quietMinuteBucket(job.quietSince, Date.now())
        if (job.quietStatus !== status || job.quietMinute !== minute) {
          job.quietStatus = status
          job.quietMinute = minute
          ctx.bumpQuiet()
          ctx.onLive()
        }
      },
      onResumed: () => {
        if (job.quietSince !== undefined) {
          job.quietSince = undefined
          job.quietStatus = undefined
          job.quietMinute = undefined
          ctx.bumpQuiet()
        }
        ctx.onQuiet({ kind: 'resumed', id })
      },
    })
  }

  const failLaunch = Effect.fnUntraced(function* (
    job: Job,
    cause: unknown
  ): Effect.fn.Return<never, WorkFailure> {
    let unrecordedLaunchReviewRequired = false
    if (!job.executionReleased) {
      const { gate } = job
      job.gate = undefined
      yield* Effect.sync(() => abortChild(job.child, gate))
      if (job.agent !== undefined) {
        job.agent.tracker.stopNew()
        yield* job.agent.abort
        yield* job.agent.closeLogs.pipe(Effect.timeoutOption(Duration.millis(500)))
      }
      if (job.sandboxAbort !== undefined) {
        job.sandboxAbort.abort()
      }
      if (job.sandboxCloseLogs !== undefined) {
        yield* job.sandboxCloseLogs.pipe(Effect.timeoutOption(Duration.millis(500)))
      }
      const settleOutcome = yield* Effect.result(
        ctx.settleUnrecordedLaunch(
          job,
          `The launch failed before user code was released: ${errorText(cause)}`
        )
      )
      if (
        Result.isFailure(settleOutcome) &&
        job.workspaceLaunch === 'identity-unrecorded' &&
        settleOutcome.failure.cause instanceof WorkspaceError &&
        settleOutcome.failure.cause.outcome === 'review-required'
      ) {
        unrecordedLaunchReviewRequired = true
      }
    }

    const stopReason = launchCancelledReason(cause)
    if (stopReason === undefined)
      yield* ctx.commitBestEffort(job, () => applyProcessError(job.attempt, errorText(cause)))
    if (isAttemptActive(job.attempt)) {
      if (unrecordedLaunchReviewRequired) {
        yield* settlement.failObservation(job, cause)
      } else if (job.kind === 'agent') {
        if (job.executionReleased) {
          yield* settlement
            .cancelJob(job, stopReason ?? 'launch failed')
            .pipe(Effect.catch(error => settlement.failObservation(job, error)))
        } else {
          if (stopReason !== undefined) {
            const requestedAt = yield* Clock.currentTimeMillis
            yield* ctx.commitBestEffort(job, () =>
              applyCancel(job.attempt, requestedAt, stopReason)
            )
          }
          yield* ctx.commitBestEffort(job, () => applyFinishRun(job.attempt))
          yield* settlement
            .finish(job)
            .pipe(Effect.catch(error => settlement.failObservation(job, error)))
        }
      } else if (job.sandboxAbort !== undefined) {
        if (stopReason !== undefined) {
          const requestedAt = yield* Clock.currentTimeMillis
          yield* ctx.commitBestEffort(job, () => applyCancel(job.attempt, requestedAt, stopReason))
        }
        yield* ctx.commitBestEffort(job, () => applyExit(job.attempt, null, null))
        yield* settlement
          .finish(job)
          .pipe(Effect.catch(error => settlement.failObservation(job, error)))
      } else if (job.child === undefined || job.child.pid === undefined) {
        if (stopReason !== undefined) {
          const requestedAt = yield* Clock.currentTimeMillis
          yield* ctx.commitBestEffort(job, () => applyCancel(job.attempt, requestedAt, stopReason))
        }
        yield* ctx.commitBestEffort(job, () => applyExit(job.attempt, null, null))
        yield* settlement
          .finish(job)
          .pipe(Effect.catch(error => settlement.failObservation(job, error)))
      } else {
        yield* Effect.scoped(
          Effect.gen(function* () {
            const observationScope = yield* Effect.scope
            yield* settlement.cancelJob(
              job,
              stopReason ?? 'launch failed',
              Effect.forkIn(observationScope)(settlement.waitForOwnedExit(job)).pipe(Effect.asVoid)
            )
          })
        ).pipe(Effect.catch(error => settlement.failObservation(job, error)))
      }
    }
    return yield* new WorkError({ message: errorText(cause), cause })
  })

  const launchAgent = Effect.fnUntraced(function* (
    job: Job,
    request: Extract<StartRequest, { readonly kind: 'agent' }> & {
      readonly selection?: DispatchProfile
      readonly continueSessionFile?: string
    },
    cwd: string,
    generation: GenerationId
  ): Effect.fn.Return<void, WorkFailure> {
    const { record } = job.attempt
    const { owner } = record
    yield* ctx.reportWorkspace(job, {
      kind: 'launch-intent',
      execution: {
        sessionId: owner.sessionId,
        taskKey: owner.taskId,
        attemptId: record.id,
        generation: owner.generation,
        logs: ctx.store.logPath(record.id, 'stdout'),
      },
    })
    const openedLogs = yield* Effect.try({
      try: () =>
        openAgentLogStreams(
          ctx.store.logPath(record.id, 'stdout'),
          ctx.store.logPath(record.id, 'stderr')
        ),
      catch: cause => new WorkError({ message: errorText(cause), cause }),
    })
    const abortScope = yield* Scope.make()
    const signal = yield* Effect.abortSignal.pipe(Scope.provide(abortScope))
    const abort = Scope.close(abortScope, Exit.void)
    const tracker = makeChildProcessTracker()
    job.agent = { abort, tracker, closeLogs: openedLogs.close }
    yield* ctx.commit(job, () => applyStart(job.attempt))
    yield* ctx.withPreparedPermit(
      owner.sessionId,
      generation,
      owner.taskId,
      request.kind,
      record.id,
      Effect.void
    )
    yield* ctx.reportWorkspace(job, { kind: 'started', tracking: 'in-process' })
    job.workspaceLaunch = 'identity-recorded'
    yield* ctx.withPreparedPermit(
      owner.sessionId,
      generation,
      owner.taskId,
      request.kind,
      record.id,
      Effect.gen(function* () {
        job.executionReleased = true
        const agentRequest = {
          dataHome: ctx.dataHome,
          cwd,
          profile: ctx.profile,
          sessionDir: join(ctx.dataHome, 'child-sessions'),
          access: request.access,
          prompt: request.prompt,
          ...(request.skill === undefined ? {} : { skill: request.skill }),
          ...(request.continueSessionFile === undefined
            ? {}
            : { continueSessionFile: request.continueSessionFile }),
          owner,
          ...(job.workspace === undefined ? {} : { workspace: job.workspace }),
          authorityRoot: ctx.authorityRoot,
          ...(request.selection?.model === undefined ? {} : { model: request.selection.model }),
          ...(request.selection?.effort === undefined ? {} : { effort: request.selection.effort }),
        }
        const emit = (message: ChildMessage): void => {
          Queue.offerUnsafe(job.events, { type: 'message', message })
        }
        yield* Effect.forkIn(ctx.scope)(
          runPiChild(agentRequest, emit, {
            host: ctx.sandbox === undefined ? ctx.host : { ...ctx.host, sandbox: ctx.sandbox },
            signal,
            checkWorkspace: ctx.checkJobWorkspace(job),
            logs: openedLogs.sink,
            processes: tracker,
          }).pipe(
            Effect.provideService(FileSystem.FileSystem, ctx.fs),
            Effect.catchCause(cause =>
              Effect.sync(() => {
                Queue.offerUnsafe(job.events, {
                  type: 'error',
                  message: errorText(Cause.squash(cause)),
                })
              })
            ),
            Effect.ensuring(
              Effect.sync(() => {
                Queue.offerUnsafe(job.events, { type: 'agent-done' })
              })
            )
          )
        )
        yield* Effect.forkIn(ctx.scope)(settlement.waitForOwnedExit(job))
      })
    )
    ctx.onChange()
  })

  const launch: JobLauncher['launch'] = Effect.fnUntraced(
    function* (
      job: Job,
      request: LaunchRequest,
      cwd: string,
      generation: GenerationId
    ): Effect.fn.Return<void, WorkFailure, Scope.Scope> {
      if (request.kind === 'agent') return yield* launchAgent(job, request, cwd, generation)
      if (ctx.processRefusal !== undefined)
        return yield* new WorkError({ message: ctx.processRefusal })
      const { record } = job.attempt
      const { owner } = record
      yield* ctx.reportWorkspace(job, {
        kind: 'launch-intent',
        execution: {
          sessionId: owner.sessionId,
          taskKey: owner.taskId,
          attemptId: record.id,
          generation: owner.generation,
          logs: ctx.store.logPath(record.id, 'stdout'),
        },
      })
      const { sandbox } = ctx
      if (sandbox !== undefined) {
        const controller = new AbortController()
        job.sandboxAbort = controller
        yield* Effect.tryPromise({
          try: () => prepareTecaExec(sandbox, job.workspace?.checkout ?? cwd, controller.signal),
          catch: cause => new WorkError({ message: errorText(cause), cause }),
        }).pipe(Effect.onInterrupt(() => Effect.sync(() => controller.abort())))
        const openedLogs = yield* Effect.try({
          try: () =>
            openAgentLogStreams(
              ctx.store.logPath(record.id, 'stdout'),
              ctx.store.logPath(record.id, 'stderr')
            ),
          catch: cause => new WorkError({ message: errorText(cause), cause }),
        })
        job.sandboxCloseLogs = openedLogs.close
        yield* ctx.commit(job, () => applyStart(job.attempt))
        yield* ctx.withPreparedPermit(
          owner.sessionId,
          generation,
          owner.taskId,
          request.kind,
          record.id,
          Effect.void
        )
        yield* ctx.reportWorkspace(job, { kind: 'started', tracking: 'rpc' })
        job.workspaceLaunch = 'identity-recorded'
        const quietPrep =
          request.daemon === true
            ? undefined
            : yield* prepareQuietObservation(record.id, request.command, cwd, true)
        yield* ctx.withPreparedPermit(
          owner.sessionId,
          generation,
          owner.taskId,
          request.kind,
          record.id,
          Effect.gen(function* () {
            job.executionReleased = true
            job.daemon = request.daemon === true
            let outputTail = ''
            const appendTail = (chunk: Buffer): void => {
              const next = outputTail + chunk.toString('utf8')
              outputTail = next.length <= 8 * 1024 ? next : next.slice(next.length - 8 * 1024)
            }
            const previewUrls: string[] = []
            const exposedGuestPorts = new Set<number>()
            const hintedPorts = new Set<number>()
            let probeInFlight: Promise<void> | undefined
            let probeQueued = false
            let previewDisposed = false
            const fallbackTimers: ReturnType<typeof setTimeout>[] = []
            const clearFallbackTimers = (): void => {
              for (const timer of fallbackTimers) clearTimeout(timer)
              fallbackTimers.length = 0
            }
            const runPortDiscovery = async (): Promise<void> => {
              const reqId = job.sandboxRequestId
              if (previewDisposed || reqId === undefined || !isAttemptActive(job.attempt)) return
              const caps = sandbox.capabilities()
              if (!caps.includes('discover-ports/1') || !caps.includes('expose-port/1')) return
              const discovered = await sandbox.discoverPorts({ execRequestIds: [reqId] })
              if (previewDisposed || discovered === undefined || discovered.length === 0) return
              let changed = false
              for (const entry of discovered) {
                const guestPort = entry.port
                if (
                  guestPort === BLOCKED_GUEST_PORT ||
                  exposedGuestPorts.has(guestPort) ||
                  previewDisposed
                )
                  continue
                const exposed = await sandbox.exposePort({
                  guestPort,
                  hostPort: guestPort,
                  fallbackEphemeral: true,
                  execRequestId: reqId,
                  bindToClient: true,
                })
                if (exposed === undefined) continue
                exposedGuestPorts.add(guestPort)
                if (!previewUrls.includes(exposed.url)) {
                  previewUrls.push(exposed.url)
                  changed = true
                }
              }
              if (changed) {
                job.previewUrls = [...previewUrls]
                clearFallbackTimers()
                ctx.onChange()
              }
            }
            const isPreviewDisposed = (): boolean => previewDisposed
            const probePreviewPorts = async (): Promise<void> => {
              if (isPreviewDisposed() || job.daemon !== true) return
              if (probeInFlight !== undefined) {
                probeQueued = true
                return probeInFlight
              }
              const loop = (async () => {
                do {
                  probeQueued = false
                  await runPortDiscovery()
                } while (probeQueued && !isPreviewDisposed())
              })().finally(() => {
                probeInFlight = undefined
              })
              probeInFlight = loop
              return loop
            }
            const maybeHintPreviewPort = (chunk: Buffer): void => {
              if (job.daemon !== true || previewDisposed) return
              const port = detectListenBannerPort(chunk.toString('utf8'))
              if (port === undefined || hintedPorts.has(port) || exposedGuestPorts.has(port)) return
              hintedPorts.add(port)
              void probePreviewPorts()
            }
            if (job.daemon === true) {
              job.probePreviewPorts = probePreviewPorts
              const onAbort = (): void => {
                previewDisposed = true
                clearFallbackTimers()
              }
              controller.signal.addEventListener('abort', onAbort, { once: true })
              for (const delayMs of PREVIEW_FALLBACK_DELAYS_MS) {
                const timer = setTimeout(() => {
                  if (previewDisposed || previewUrls.length > 0) return
                  void probePreviewPorts()
                }, delayMs)
                timer.unref?.()
                fallbackTimers.push(timer)
              }
            }
            yield* Effect.forkIn(ctx.scope)(
              Effect.tryPromise({
                try: () =>
                  sandbox.exec(
                    {
                      argv: ['/bin/bash', '-c', request.command],
                      cwd,
                      ...(job.workspace === undefined ? {} : { workspace: job.workspace.checkout }),
                    },
                    {
                      onStdout: chunk => {
                        appendTail(chunk)
                        maybeHintPreviewPort(chunk)
                        openedLogs.sink.writeStdout(chunk)
                      },
                      onStderr: chunk => {
                        appendTail(chunk)
                        maybeHintPreviewPort(chunk)
                        openedLogs.sink.writeStderr(chunk)
                      },
                      onRequestId: id => {
                        job.sandboxRequestId = id
                        if (hintedPorts.size > 0 && job.daemon === true) void probePreviewPorts()
                      },
                      signal: controller.signal,
                    }
                  ),
                catch: cause => new WorkError({ message: errorText(cause), cause }),
              }).pipe(
                Effect.tap(result =>
                  Effect.sync(() => {
                    previewDisposed = true
                    clearFallbackTimers()
                    if (result.exitCode !== 0 && !result.cancelled && !result.timedOut) {
                      const hint = tecaFailureHint(outputTail, request.command)
                      if (hint !== undefined) openedLogs.sink.writeStderr(`\n${hint}\n`)
                    }
                    Queue.offerUnsafe(job.events, {
                      type: 'exit',
                      code: result.exitCode,
                      signal: null,
                    })
                  })
                ),
                Effect.catchCause(cause =>
                  Effect.sync(() => {
                    previewDisposed = true
                    clearFallbackTimers()
                    const squashed = Cause.squash(cause)
                    if (isSandboxDisconnected(squashed)) {
                      Queue.offerUnsafe(job.events, {
                        type: 'sandbox-disconnected',
                        message: errorText(squashed),
                      })
                      return
                    }
                    Queue.offerUnsafe(job.events, {
                      type: 'error',
                      message: errorText(squashed),
                    })
                    Queue.offerUnsafe(job.events, {
                      type: 'exit',
                      code: null,
                      signal: null,
                    })
                  })
                )
              )
            )
            yield* Effect.forkIn(ctx.scope)(settlement.waitForOwnedExit(job))
            if (quietPrep !== undefined) {
              yield* Effect.forkIn(ctx.scope)(watchJobQuiet(job, quietPrep))
            }
          })
        )
        ctx.onChange()
        return
      }
      const child = yield* ctx.withPreparedPermit(
        owner.sessionId,
        generation,
        owner.taskId,
        request.kind,
        record.id,
        Effect.gen(function* () {
          const [stdout, stderr] = yield* Effect.all(
            [
              openLog(() => ctx.store.logPath(record.id, 'stdout')),
              openLog(() => ctx.store.logPath(record.id, 'stderr')),
            ],
            { concurrency: 1 }
          )
          return yield* Effect.try({
            try: () => {
              const spawned = spawn(
                '/bin/bash',
                ['-c', processGateScript, 'dev-work-process', request.command],
                {
                  cwd,
                  detached: true,
                  env: {
                    ...process.env,
                    DEV_DATA_HOME: ctx.dataHome,
                  },
                  stdio: ['ignore', stdout, stderr, 'pipe'],
                }
              )
              job.child = spawned
              job.gate = processGate(spawned)
              attachChildListeners(job, spawned)
              return spawned
            },
            catch: cause => new WorkError({ message: errorText(cause), cause }),
          })
        })
      )
      const { pid: childPid } = child
      if (childPid === undefined) {
        const event = yield* Queue.take(job.events)
        let message: string
        if (event.type === 'error') {
          const { message: reported } = event
          message = reported
        } else if (event.type === 'close')
          message = `Process closed before dev got its PID: ${event.code ?? 'unknown'}`
        else message = 'Process exited before dev got its PID'
        return yield* new WorkError({ message })
      }
      yield* ctx.commit(job, () => applySpawn(job.attempt, childPid))
      yield* ctx.withPreparedPermit(
        owner.sessionId,
        generation,
        owner.taskId,
        request.kind,
        record.id,
        Effect.void
      )
      const root = yield* processInfo(childPid).pipe(Effect.mapError(toFailure))
      if (root === undefined)
        return yield* new WorkError({
          message: 'Dev could not verify the new process; no work ran',
        })
      const known: readonly ObservedProcess[] = [root]
      updateProcesses(job.attempt, known)
      const processIdentity = yield* decodeWorkspaceProcess(root).pipe(Effect.mapError(toFailure))
      yield* ctx.reportWorkspace(job, { kind: 'spawned', process: processIdentity })
      job.workspaceLaunch = 'identity-recorded'
      yield* ctx.reportWorkspace(job, { kind: 'started', tracking: 'process' })
      const quietPrep =
        request.daemon === true
          ? undefined
          : yield* prepareQuietObservation(record.id, request.command, cwd)
      if (job.gate !== undefined) {
        yield* ctx.withPreparedPermit(
          owner.sessionId,
          generation,
          owner.taskId,
          request.kind,
          record.id,
          Effect.gen(function* () {
            const { gate } = job
            if (gate === undefined) return
            job.executionReleased = true
            yield* Effect.try({
              try: () => gate.end('\n'),
              catch: cause => new WorkError({ message: errorText(cause), cause }),
            })
            job.gate = undefined
          })
        )
      }
      yield* ctx.withPreparedPermit(
        owner.sessionId,
        generation,
        owner.taskId,
        request.kind,
        record.id,
        Effect.gen(function* () {
          yield* Effect.forkIn(ctx.scope)(settlement.waitForOwnedExit(job))
          if (quietPrep !== undefined) {
            yield* Effect.forkIn(ctx.scope)(watchJobQuiet(job, quietPrep))
          }
        })
      )
      ctx.onChange()
    },
    (effect, job) => effect.pipe(Effect.catch(error => failLaunch(job, error))),
    Effect.scoped
  )

  return { launch }
}
