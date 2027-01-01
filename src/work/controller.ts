import * as NodeFileSystem from '@effect/platform-node/NodeFileSystem'
import * as Clock from 'effect/Clock'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
import * as Queue from 'effect/Queue'
import * as Result from 'effect/Result'
import * as Scope from 'effect/Scope'
import * as Semaphore from 'effect/Semaphore'
import { randomUUID } from 'node:crypto'
import { dirname, join, resolve } from 'node:path'
import { errorText, redactSecrets } from '../core/error-text.ts'
import { resolveIdentityGit } from '../core/git-env.ts'
import {
  scopedGrantOf,
  WorkspaceError,
  type WorkspaceExecution,
  type WorkspaceGrant,
  type WorkspaceOperation,
} from '../workspace/domain.ts'
import { SWITCH_REQUESTED, switchNotRequested } from '../workspace/model-text.ts'
import { assertNonAdministrativePath, isWithin } from '../workspace/paths.ts'
import { readDispatch, resolveDispatch } from './dispatch.ts'
import {
  asAttemptId,
  asGenerationId,
  asSessionId,
  asTaskId,
  isAttemptId,
  WorkError,
  WorkHandoffRequired,
  WorkOwner,
  WorkSetupError,
  type AgentStartRequest,
  type AttemptDescription,
  type AttemptId,
  type AttemptRecord,
  type AttemptView,
  type DispatchConfig,
  type LogPage,
  type LogRequest,
  type ProcessStartRequest,
  type StartRequest,
  type WorkDeliveryStatus,
  type WorkFailure,
  type WorkOwnerService,
  type WorkSnapshot,
} from './domain.ts'
import { makeJobLauncher, type LaunchRequest } from './controller/launch.ts'
import { makeJobSettlement } from './controller/settlement.ts'
import {
  launchCancelledReason,
  makeControllerState,
  toFailure,
  toJobView,
  toView,
  type Job,
  type ProcessEvent,
  type WorkOwnerOptions,
} from './controller/state.ts'
import {
  applyNote,
  createAttemptState,
  isAttemptActive,
  isAttemptTerminal,
  RUN_REVISION_LIMIT_REACHED,
} from './lifecycle.ts'
import type { QuietSnapshot } from './quiet.ts'
import { compactText, openWorkStore, type WorkStoreService } from './store.ts'

export { BACKGROUND_WORK_CLOSED, WorkOwner } from './domain.ts'
export { isBoundWorkspace, type WorkOwnerOptions, type WorkWorkspace } from './controller/state.ts'

export const AGENT_INLINE_RESULT_LIMIT = 16_384
export const AGENT_PREVIEW_RESULT_LIMIT = 8_192

const requiredString = (value: string, name: string): string => {
  if (!value.trim()) throw new Error(`${name} is required`)
  return value
}

const admissionOf = (
  request: StartRequest,
  cwd: string | undefined,
  execution: WorkspaceExecution
): WorkspaceOperation => {
  if (request.kind === 'process')
    return { kind: 'write', cwd, scoped: { kind: 'opaque', execution } }
  return { kind: request.access === 'read-only' ? 'read' : 'delegated-write', cwd, execution }
}

const buildWorkOwner = (
  options: WorkOwnerOptions,
  deps: {
    readonly fs: FileSystem.FileSystem
    readonly scope: Scope.Scope
    readonly store: WorkStoreService
  }
): WorkOwnerService => {
  const { fs, scope, store } = deps
  const ownerSessionId = asSessionId(requiredString(options.sessionId, 'Session identity'))
  const ctx = makeControllerState({ fs, scope, store, ownerSessionId, options })

  let cachedAuthority: string | undefined
  let cachedDataHome: string | undefined

  const resolveProtectedRoot = (
    target: string,
    getCached: () => string | undefined,
    setCached: (resolved: string) => void
  ): Effect.Effect<string> =>
    Effect.suspend(() => {
      const cached = getCached()
      if (cached !== undefined) return Effect.succeed(cached)
      return fs.realPath(target).pipe(
        Effect.tap(resolved =>
          Effect.sync(() => {
            setCached(resolved)
          })
        ),
        Effect.orElseSucceed(() => target)
      )
    })

  const assertUnboundCwd = Effect.fnUntraced(function* (
    candidate: string
  ): Effect.fn.Return<string, WorkFailure> {
    const resolved = yield* fs
      .realPath(candidate)
      .pipe(Effect.mapError(cause => new WorkError({ message: errorText(cause), cause })))
    const info = yield* fs
      .stat(resolved)
      .pipe(Effect.mapError(cause => new WorkError({ message: errorText(cause), cause })))
    if (info.type !== 'Directory')
      return yield* new WorkError({ message: `Working directory is not a directory: ${resolved}` })
    yield* Effect.try({
      try: () => assertNonAdministrativePath(resolved),
      catch: cause => new WorkError({ message: errorText(cause), cause }),
    })
    const [canonicalAuthority, canonicalDataHome] = yield* Effect.all(
      [
        resolveProtectedRoot(
          ctx.authorityRoot,
          () => cachedAuthority,
          value => {
            cachedAuthority = value
          }
        ),
        resolveProtectedRoot(
          ctx.dataHome,
          () => cachedDataHome,
          value => {
            cachedDataHome = value
          }
        ),
      ],
      { concurrency: 'unbounded' }
    )
    if (isWithin(canonicalAuthority, resolved) || isWithin(canonicalDataHome, resolved))
      return yield* new WorkError({
        message: `Cannot run background work in dev private storage: ${resolved}. Choose a directory outside it.`,
      })
    return resolved
  })

  const hasGitAncestor = Effect.fnUntraced(function* (candidate: string) {
    const info = yield* Effect.result(fs.stat(candidate))
    let current =
      Result.isSuccess(info) && info.success.type !== 'Directory' ? dirname(candidate) : candidate
    for (;;) {
      const entry = yield* Effect.result(fs.lstat(join(current, '.git')))
      if (Result.isSuccess(entry)) return true
      if (entry.failure.reason._tag !== 'NotFound') return true
      const parent = dirname(current)
      if (parent === current) return false
      current = parent
    }
  })

  const resolveCwd = (cwd: string | undefined): Effect.Effect<string, WorkFailure> =>
    fs
      .realPath(resolve(ctx.ownerCwd, cwd ?? ctx.ownerCwd))
      .pipe(Effect.mapError(cause => new WorkError({ message: errorText(cause), cause })))

  const settlement = makeJobSettlement(ctx, {
    onQuotaExhausted: reporter => Effect.ignore(exhaust(reporter)),
  })
  const launcher = makeJobLauncher(ctx, settlement)

  const cancel = Effect.fnUntraced(
    function* (id: AttemptId, reason?: string): Effect.fn.Return<AttemptView, WorkFailure> {
      const job = ctx.active.get(id)
      if (!job)
        return yield* new WorkError({
          message: 'This conversation cannot stop that run. Use inspect instead.',
        })
      yield* Deferred.await(job.prepared)
      if (isAttemptTerminal(job.attempt)) return yield* Deferred.await(job.settled)
      return yield* settlement.cancelJob(job, reason ?? 'cancelled')
    },
    Effect.uninterruptible,
    Effect.mapError(toFailure)
  )

  const cancelMany = Effect.fnUntraced(function* (
    ids: readonly AttemptId[],
    reason: string
  ): Effect.fn.Return<void, WorkFailure> {
    const outcomes = yield* Effect.forEach(ids, id => Effect.result(cancel(id, reason)), {
      concurrency: 'unbounded',
    })
    const failure = outcomes.find(Result.isFailure)
    if (failure !== undefined) return yield* failure.failure
  })

  const exhaust: WorkOwnerService['exhaust'] = Effect.fnUntraced(function* (
    except?: AttemptId
  ): Effect.fn.Return<void, WorkFailure> {
    const targets = yield* ctx.admissionLock.withPermit(
      Effect.sync(() => {
        ctx.state.exhausted = true
        ctx.state.exhaustions += 1
        if (except !== undefined) ctx.quotaReporters.add(except)
        return [...ctx.active.values()]
          .filter(
            job =>
              job.kind === 'agent' &&
              job.attempt.record.id !== except &&
              !ctx.quotaReporters.has(job.attempt.record.id)
          )
          .map(job => job.attempt.record.id)
      })
    )
    ctx.onExhaust()
    yield* cancelMany(targets, 'subscription exhausted')
  }, Effect.mapError(toFailure))

  const snapshotSync = (): WorkSnapshot => {
    const cached = ctx.loadSessionRecordsSync()
    return {
      records: ctx.projectRecords(cached.views.values()),
      unavailable: cached.unavailable,
      agentsBlocked: ctx.state.exhausted,
    }
  }

  const probeActiveDaemonPreviews = Effect.fnUntraced(function* (
    onlyId?: AttemptId
  ): Effect.fn.Return<void> {
    const targets: Job[] = []
    if (onlyId === undefined) {
      for (const job of ctx.active.values()) {
        if (job.daemon === true && job.probePreviewPorts !== undefined) targets.push(job)
      }
    } else {
      const job = ctx.active.get(onlyId)
      if (job !== undefined && job.daemon === true && job.probePreviewPorts !== undefined) {
        targets.push(job)
      }
    }
    if (targets.length === 0) return
    yield* Effect.forEach(
      targets,
      job =>
        Effect.tryPromise({
          try: () => job.probePreviewPorts?.() ?? Promise.resolve(),
          catch: () => undefined,
        }).pipe(Effect.orElseSucceed(() => undefined)),
      { concurrency: 'unbounded', discard: true }
    )
  })

  const snapshot: Effect.Effect<WorkSnapshot, WorkFailure> = probeActiveDaemonPreviews().pipe(
    Effect.andThen(ctx.loadSessionRecords),
    Effect.map(cached => ({
      records: ctx.projectRecords(cached.views.values()),
      unavailable: cached.unavailable,
      agentsBlocked: ctx.state.exhausted,
    })),
    Effect.mapError(toFailure)
  )

  const hasActive: Effect.Effect<boolean> = Effect.sync(() => {
    for (const job of ctx.active.values()) {
      if (isAttemptActive(job.attempt)) return true
    }
    return false
  })

  const liveAttempts = Effect.sync(ctx.readLive)
  const quietAttempts = Effect.sync(ctx.readQuiet)

  const quietDetails = (id: AttemptId): Effect.Effect<QuietSnapshot | undefined> =>
    Effect.suspend(() => {
      const job = ctx.active.get(id)
      if (job === undefined || !isAttemptActive(job.attempt) || job.quietSnapshot === undefined)
        return Effect.undefined
      return job.quietSnapshot()
    })

  const dispatch: Effect.Effect<DispatchConfig, WorkFailure> = readDispatch.pipe(
    Effect.provideService(FileSystem.FileSystem, fs),
    Effect.mapError(toFailure)
  )

  const start = Effect.fnUntraced(
    function* (request: LaunchRequest): Effect.fn.Return<AttemptView, WorkFailure> {
      const { continueSessionFile } = request
      const reservation = yield* ctx.reserve(
        request.taskId,
        request.kind,
        raw => asTaskId(requiredString(raw, 'taskId')),
        continueSessionFile
      )
      let grant: WorkspaceGrant | undefined
      let createdRecord: AttemptRecord | undefined
      let installed = false
      const { boundWorkspace } = ctx
      const result = yield* Effect.gen(function* () {
        const requestedCwd = yield* resolveCwd(request.cwd)
        const id = asAttemptId(randomUUID())
        const execution = {
          sessionId: reservation.sessionId,
          taskKey: reservation.task,
          attemptId: id,
          generation: reservation.generation,
          logs: store.plannedLogPath(id, 'stdout'),
        }
        let cwd: string
        let selected: WorkspaceGrant | undefined
        if (boundWorkspace === undefined) {
          if (request.kind === 'agent' && request.access === 'write')
            return yield* new WorkError({
              message:
                'Delegated write agents require a Git repository. Open dev inside that repository instead.',
            })
          const candidate = requestedCwd ?? ctx.ownerCwd
          cwd = yield* assertUnboundCwd(candidate)
          if (
            request.kind === 'process' &&
            ctx.sandbox !== undefined &&
            !isWithin(ctx.sandbox.primaryWorkspace, cwd)
          ) {
            return yield* new WorkError({
              message: `Sandboxed background commands in a non-Git session must run inside ${ctx.sandbox.primaryWorkspace}. Omit cwd or choose a directory inside it.`,
            })
          }
        } else if (
          request.kind === 'agent' &&
          request.access === 'read-only' &&
          request.cwd !== undefined &&
          !isWithin(boundWorkspace.attachment.binding.cwd, requestedCwd) &&
          !(yield* hasGitAncestor(requestedCwd))
        ) {
          cwd = yield* assertUnboundCwd(requestedCwd)
        } else {
          const admission = yield* Effect.gen(function* () {
            const allocated = yield* boundWorkspace.attachment.authorize(
              admissionOf(request, requestedCwd, execution)
            )
            if (allocated.kind !== 'ready' || request.kind !== 'process') return allocated
            const scoped = scopedGrantOf(allocated.scoped)
            if (scoped === undefined)
              return yield* new WorkspaceError({
                outcome: 'unavailable',
                message: 'Checkout permissions changed; no process started',
              })
            if (scoped instanceof WorkspaceError) return yield* scoped
            return { kind: 'ready' as const, grant: scoped }
          }).pipe(Effect.mapError(toFailure))
          if (admission.kind === 'handoff') {
            const switchRequest = boundWorkspace.requestHandoff(admission.handoff)
            return yield* new WorkHandoffRequired({
              message: `Dev must switch checkouts first: ${admission.handoff.reason}. No work started. ${
                switchRequest === 'requested'
                  ? `${SWITCH_REQUESTED} Then check the request still applies there before retrying.`
                  : switchNotRequested(switchRequest)
              }`,
            })
          }
          const { grant: admittedGrant } = admission
          selected = admittedGrant
          grant = selected
          ;({ cwd } = selected)
        }
        yield* ctx.assertPrepared(
          reservation.sessionId,
          reservation.generation,
          reservation.task,
          request.kind
        )
        const record = yield* store.create(id, {
          kind: request.kind,
          cwd,
          controllerPid: process.pid,
          ...(selected === undefined
            ? {}
            : {
                workflowTaskId: selected.taskId,
                workspaceId: selected.workspaceId,
                workspaceUseId: selected.useId,
                workspaceAcquisitionId: selected.acquisitionId,
                ...(selected.origin === 'managed' ? { worktreePath: selected.checkout } : {}),
              }),
          owner: {
            sessionId: reservation.sessionId,
            taskId: reservation.task,
            generation: reservation.generation,
          },
          ...(request.kind === 'agent'
            ? {
                access: request.access,
                selection: request.selection,
              }
            : {
                command: redactSecrets(request.command),
              }),
        })
        createdRecord = record
        ctx.rememberRecord(record)
        yield* ctx.assertPrepared(
          reservation.sessionId,
          reservation.generation,
          reservation.task,
          request.kind
        )
        const settled = yield* Deferred.make<AttemptView>()
        const prepared = yield* Deferred.make<void>()
        const events = yield* Queue.unbounded<ProcessEvent>()
        const job: Job = {
          attempt: createAttemptState(record),
          kind: request.kind,
          cwd,
          task: reservation.task,
          access: record.access,
          ...(continueSessionFile === undefined ? {} : { continueSessionFile }),
          prepared,
          settled,
          events,
          saveLock: Semaphore.makeUnsafe(1),
          lastProgressPersistedAt: 0,
          executionReleased: false,
          workspace: grant,
          workspaceLaunch: 'identity-unrecorded',
        }
        yield* ctx.admissionLock.withPermit(
          Effect.try({
            try: () => {
              ctx.assertPreparedUnsafe(
                reservation.sessionId,
                reservation.generation,
                reservation.task,
                request.kind
              )
              ctx.addActive(record.id, job)
              installed = true
              ctx.latest.set(reservation.task, record.id)
            },
            catch: cause => new WorkError({ message: errorText(cause), cause }),
          })
        )
        yield* launcher
          .launch(job, request, cwd, reservation.generation)
          .pipe(Effect.ensuring(Deferred.succeed(prepared, undefined)))
        return toView({ ...job.attempt.record })
      }).pipe(
        Effect.tapError(error => {
          const selected = grant
          const created = createdRecord
          const stopReason = launchCancelledReason(error)
          const settleRecord =
            !installed && created !== undefined
              ? Clock.currentTimeMillis.pipe(
                  Effect.flatMap(completedAt =>
                    ctx.saveRecord({
                      ...created,
                      ...(stopReason === undefined
                        ? {
                            status: 'failed' as const,
                            error: 'Permission ended before a process started',
                          }
                        : {
                            status: 'cancelled' as const,
                            cancelRequestedAt: completedAt,
                            cancelReason: stopReason,
                          }),
                      completedAt,
                      revision: created.revision + 1,
                    })
                  ),
                  Effect.ignore
                )
              : Effect.void
          const reportFailed =
            !installed && selected !== undefined && boundWorkspace !== undefined
              ? boundWorkspace.attachment
                  .reportExecution(selected, {
                    kind: 'launch-failed',
                    reason: 'Permission ended before a process started',
                  })
                  .pipe(Effect.mapError(toFailure))
              : Effect.void
          return settleRecord.pipe(Effect.andThen(reportFailed))
        }),
        Effect.ensuring(
          Effect.sync(() => {
            ctx.reservations.delete(reservation.task)
            if (continueSessionFile !== undefined)
              ctx.reservedSessionFiles.delete(continueSessionFile)
          })
        )
      )
      return result
    },
    Effect.uninterruptible,
    Effect.mapError(toFailure)
  )

  const startProcess = (request: ProcessStartRequest): Effect.Effect<AttemptView, WorkFailure> => {
    if (!request.command.trim())
      return Effect.fail(new WorkError({ message: 'command is required' }))
    return start({ kind: 'process', ...request }).pipe(Effect.mapError(toFailure))
  }

  const resolveContinueSessionFile = Effect.fnUntraced(function* (
    continueId: string
  ): Effect.fn.Return<string, WorkFailure> {
    if (!isAttemptId(continueId))
      return yield* new WorkError({
        message: 'continueId must resolve to a saved agent run in this conversation',
      })
    const prior = yield* ctx.recordFor(continueId)
    if (prior.kind !== 'agent')
      return yield* new WorkError({ message: 'Only delegated agent runs can be continued' })
    if (prior.status !== 'completed')
      return yield* new WorkError({
        message: `Only completed delegated agent runs can be continued (run is ${prior.status})`,
      })
    if (prior.sessionFile === undefined)
      return yield* new WorkError({
        message: 'Cannot continue that run: it has no saved conversation history',
      })
    const exists = yield* fs.exists(prior.sessionFile).pipe(Effect.orElseSucceed(() => false))
    if (!exists)
      return yield* new WorkError({
        message: 'Cannot continue that run: its saved conversation history is no longer available',
      })
    return prior.sessionFile
  })

  const startAgent = Effect.fnUntraced(function* (
    request: AgentStartRequest
  ): Effect.fn.Return<AttemptView, WorkFailure> {
    if (request.skill !== undefined && !request.skill.trim())
      return yield* new WorkError({ message: 'skill needs a skill name' })
    if (request.skill === undefined && !request.prompt.trim())
      return yield* new WorkError({ message: 'prompt is required' })
    const continueSessionFile =
      request.continueId === undefined
        ? undefined
        : yield* resolveContinueSessionFile(request.continueId)
    const selection = yield* resolveDispatch(request).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.mapError(toFailure)
    )
    return yield* start({
      kind: 'agent',
      ...request,
      selection,
      ...(continueSessionFile === undefined ? {} : { continueSessionFile }),
    })
  }, Effect.mapError(toFailure))

  const inspectRecord = Effect.fnUntraced(function* (
    record: AttemptRecord
  ): Effect.fn.Return<AttemptDescription, WorkFailure> {
    const requests: readonly {
      readonly stream: LogRequest['stream']
      readonly offset?: number
      readonly limit: number
    }[] =
      record.kind === 'agent'
        ? [
            { stream: 'result', offset: 0, limit: AGENT_INLINE_RESULT_LIMIT },
            { stream: 'stderr', limit: 6000 },
          ]
        : [
            { stream: 'stdout', limit: 6000 },
            { stream: 'stderr', limit: 6000 },
          ]
    const rawLogs = yield* store.readLogs(record.id, requests)
    const logs: (LogPage & { readonly stream: LogRequest['stream'] })[] = []
    for (let index = 0; index < requests.length; index += 1) {
      const request = requests[index]
      const log = rawLogs[index]
      if (request === undefined || log === undefined) continue
      if (request.stream === 'result') {
        if (log.available && log.truncated === true) {
          const preview = yield* store.readLog(record.id, 'result', 0, AGENT_PREVIEW_RESULT_LIMIT)
          logs.push({ ...preview, stream: 'result' })
        } else {
          logs.push({ ...log, stream: 'result' })
        }
      } else {
        logs.push({
          ...log,
          stream: request.stream,
          text: log.text === undefined ? undefined : compactText(log.text),
        })
      }
    }
    const activeJob = ctx.active.get(record.id)
    const view = activeJob === undefined ? toView(record) : toJobView(activeJob)
    return {
      ...view,
      logs,
    }
  }, Effect.mapError(toFailure))

  const inspect = Effect.fnUntraced(function* (
    id: AttemptId
  ): Effect.fn.Return<AttemptDescription, WorkFailure> {
    yield* probeActiveDaemonPreviews(id)
    const record = yield* ctx.recordFor(id)
    return yield* inspectRecord(record)
  }, Effect.mapError(toFailure))

  const readLog = (request: LogRequest): Effect.Effect<LogPage, WorkFailure> =>
    ctx.recordFor(request.id).pipe(
      Effect.flatMap(() =>
        store.readLog(request.id, request.stream, request.offset, request.limit)
      ),
      Effect.mapError(toFailure)
    )

  const deliveryStatusSync = (attempts: readonly AttemptView[]): WorkDeliveryStatus => ({
    eligible: attempts.filter(attempt => ctx.canDeliverUnsafe(attempt)).map(attempt => attempt.id),
    agentsBlocked: ctx.state.exhausted,
    outstanding: [...ctx.active.values()].some(job => !Deferred.isDoneUnsafe(job.settled)),
  })

  const deliveryStatus = (
    attempts: readonly AttemptView[]
  ): Effect.Effect<WorkDeliveryStatus, WorkFailure> =>
    Effect.sync(() => deliveryStatusSync(attempts))

  const recordDeliveryFailure = Effect.fnUntraced(function* (
    id: AttemptId,
    message: string
  ): Effect.fn.Return<void, WorkFailure> {
    const job = ctx.active.get(id)
    if (job !== undefined) {
      yield* ctx.commit(job, () => applyNote(job.attempt, 'deliveryError', message))
      ctx.onChange()
      return
    }
    const record = yield* ctx.recordFor(id)
    if (record.revision >= Number.MAX_SAFE_INTEGER)
      return yield* new WorkError({ message: RUN_REVISION_LIMIT_REACHED })
    yield* ctx.saveRecord({
      ...record,
      deliveryError: message,
      revision: record.revision + 1,
    })
    ctx.onChange()
  }, Effect.mapError(toFailure))

  const interrupt = Effect.fnUntraced(function* (
    reason?: string
  ): Effect.fn.Return<void, WorkFailure> {
    const stopReason = reason ?? 'interrupted'
    const previous = yield* ctx.admissionLock.withPermit(
      Effect.sync(() => {
        ctx.state.generation = asGenerationId(randomUUID())
        ctx.state.stopReason = stopReason
        return [...ctx.active.keys()]
      })
    )
    yield* cancelMany(previous, stopReason)
  }, Effect.mapError(toFailure))

  const exhaustionsSync = (): number => ctx.state.exhaustions
  const exhaustions = Effect.sync(exhaustionsSync)

  const recover = (since: number): Effect.Effect<boolean> =>
    ctx.admissionLock.withPermit(
      Effect.sync(() => {
        if (ctx.state.exhaustions === since) ctx.state.exhausted = false
        return !ctx.state.exhausted
      })
    )

  const close = Effect.fnUntraced(function* (reason?: string): Effect.fn.Return<void, WorkFailure> {
    const stopReason = reason ?? 'session ended'
    yield* ctx.admissionLock.withPermit(
      Effect.sync(() => {
        ctx.state.closed = true
        ctx.state.generation = asGenerationId(randomUUID())
        ctx.state.stopReason = stopReason
      })
    )
    yield* cancelMany([...ctx.active.keys()], stopReason)
  }, Effect.mapError(toFailure))

  return WorkOwner.of({
    snapshot,
    snapshotSync,
    hasActive,
    live: liveAttempts,
    quiet: quietAttempts,
    viewState: ctx.viewState,
    quietDetails,
    dispatch,
    startProcess,
    startAgent,
    cancel,
    inspect,
    readLog,
    deliveryStatus,
    deliveryStatusSync,
    recordDeliveryFailure,
    interrupt,
    exhaust,
    exhaustions,
    exhaustionsSync,
    recover,
    close,
  })
}

export interface OwnedWorkController {
  readonly owner: WorkOwnerService
  readonly scope: Scope.Closeable
  readonly dispose: (reason?: string) => Effect.Effect<void>
}

export const createWorkOwner = (
  options: WorkOwnerOptions
): Effect.Effect<OwnedWorkController, WorkSetupError> =>
  Effect.gen(function* () {
    resolveIdentityGit()
    const sessionId = yield* Effect.try({
      try: () => asSessionId(requiredString(options.sessionId, 'Session identity')),
      catch: cause => new WorkSetupError({ message: errorText(cause), cause }),
    })
    const store = yield* Effect.try({
      try: () => openWorkStore(options.dataHome, sessionId),
      catch: cause => new WorkSetupError({ message: errorText(cause), cause }),
    })
    const scope = yield* Scope.make()
    const fs = yield* FileSystem.FileSystem.pipe(Effect.provide(NodeFileSystem.layer))
    const owner = buildWorkOwner(options, { fs, scope, store })
    const dispose = (reason = 'session scope closed'): Effect.Effect<void> =>
      owner
        .close(reason)
        .pipe(
          Effect.ignore,
          Effect.ensuring(Scope.close(scope, Exit.void)),
          Effect.ensuring(Effect.sync(() => store.close()))
        )
    return { owner, scope, dispose }
  })

export const workOwnerLayer = (options: WorkOwnerOptions): Layer.Layer<WorkOwner, WorkSetupError> =>
  Layer.effect(
    WorkOwner,
    Effect.acquireRelease(createWorkOwner(options), controller => controller.dispose()).pipe(
      Effect.map(controller => controller.owner)
    )
  )
