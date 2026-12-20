import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import type * as FileSystem from 'effect/FileSystem'
import type * as Queue from 'effect/Queue'
import * as Result from 'effect/Result'
import type * as Scope from 'effect/Scope'
import * as Semaphore from 'effect/Semaphore'
import type { ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import type { Writable } from 'node:stream'
import { errorText } from '../../core/error-text.ts'
import { defaultAuthorityRoot } from '../../workspace/authority-root.ts'
import {
  WorkspaceError,
  type WorkspaceAttachment,
  type WorkspaceExecutionFact,
  type WorkspaceGrant,
  type WorkspaceHandoff,
  type WorkspaceLifecycle,
} from '../../workspace/domain.ts'
import type { SwitchRequest } from '../../workspace/model-text.ts'
import { unavailableAttempt } from '../actions.ts'
import type { ChildWorkspaceOperation } from '../child-workspace.ts'
import {
  asGenerationId,
  BACKGROUND_WORK_CLOSED,
  WorkDispatchError,
  WorkError,
  WorkHandoffRequired,
  WorkPersistenceError,
  WorkSetupError,
  type AttemptId,
  type AttemptRecord,
  type AttemptView,
  type ChildLive,
  type GenerationId,
  type SessionId,
  type TaskId,
  type WorkAccess,
  type WorkFailure,
  type WorkKind,
  type WorkViewState,
} from '../domain.ts'
import {
  applyNote,
  isAttemptActive,
  type AttemptState,
  type ProcessObservation,
  type TransitionOutcome,
} from '../lifecycle.ts'
import type { AgentHost, ChildProcessTracker } from '../pi-child.ts'
import type { ChildMessage } from '../protocol.ts'
import { QUIET_AFTER_MS, type QuietChange, type QuietSnapshot } from '../quiet.ts'
import { isRecordUnavailable, type WorkStoreService } from '../store.ts'

export const AGENT_STALL_AFTER_MS = 120_000

export interface AgentStallNotice {
  readonly id: AttemptId
  readonly taskId: TaskId
  readonly since: number
}

export type ProcessEvent =
  | { readonly type: 'message'; readonly message: ChildMessage }
  | { readonly type: 'agent-done' }
  | { readonly type: 'exit'; readonly code: number | null; readonly signal: NodeJS.Signals | null }
  | { readonly type: 'error'; readonly message: string }
  | { readonly type: 'close'; readonly code: number | null; readonly signal: NodeJS.Signals | null }

export interface InProcessAgent {
  readonly abort: Effect.Effect<void>
  readonly tracker: ChildProcessTracker
  readonly closeLogs: Effect.Effect<void>
}

export interface Job {
  readonly attempt: AttemptState
  readonly kind: WorkKind
  readonly cwd: string
  readonly task: TaskId
  readonly access: WorkAccess | undefined
  readonly continueSessionFile?: string
  readonly prepared: Deferred.Deferred<void>
  readonly settled: Deferred.Deferred<AttemptView>
  readonly events: Queue.Queue<ProcessEvent>
  readonly saveLock: Semaphore.Semaphore
  lastProgressPersistedAt: number
  lastActivityAt: number
  child?: ChildProcess
  agent?: InProcessAgent
  gate?: Writable
  executionReleased: boolean
  readonly workspace: WorkspaceGrant | undefined
  observedProcesses?: string
  workspaceLaunch: 'identity-unrecorded' | 'identity-recorded' | 'settled'
  live?: ChildLive
  quietSince?: number
  stalledSince?: number
  quietSnapshot?: () => Effect.Effect<QuietSnapshot | undefined>
  finishing?: Deferred.Deferred<void, WorkFailure>
}

export type WorkWorkspace =
  | {
      readonly lifecycle: WorkspaceLifecycle
      readonly attachment: WorkspaceAttachment
      readonly requestHandoff: (handoff: WorkspaceHandoff) => SwitchRequest
    }
  | {
      readonly kind: 'unbound'
      readonly authorityRoot?: string
    }

export const isBoundWorkspace = (
  workspace: WorkWorkspace
): workspace is Exclude<WorkWorkspace, { readonly kind: 'unbound' }> => !('kind' in workspace)

export interface WorkOwnerOptions {
  readonly dataHome: string
  readonly cwd: string
  readonly sessionId: string
  readonly profile: string
  readonly workspace: WorkWorkspace
  readonly onChange?: () => void
  readonly onLive?: () => void
  readonly onOutcome?: (attempt: AttemptView) => void
  readonly onQuiet?: (change: QuietChange) => void
  readonly onStall?: (notice: AgentStallNotice) => void
  readonly onExhaust?: () => void
  readonly quietAfterMs?: number
  readonly agentStallAfterMs?: number
  readonly host?: AgentHost
}

class LaunchCancelledError extends Error {
  readonly reason: string

  constructor(message: string, reason: string) {
    super(message)
    this.reason = reason
  }
}

export const launchCancelledReason = (cause: unknown): string | undefined => {
  if (cause instanceof LaunchCancelledError) return cause.reason
  if (cause instanceof WorkError && cause.cause instanceof LaunchCancelledError)
    return cause.cause.reason
  return undefined
}

const TASK_ID_ALREADY_ACTIVE = 'A run with this taskId is already active'

export const pidReuseDuringCleanupText = (detail: string): string =>
  `${detail}: PID reused; cleanup not confirmed`

const SESSION_CACHE_TTL_MS = 60_000

export const toFailure = (cause: unknown): WorkFailure => {
  if (
    cause instanceof WorkError ||
    cause instanceof WorkHandoffRequired ||
    cause instanceof WorkDispatchError ||
    cause instanceof WorkPersistenceError ||
    cause instanceof WorkSetupError
  )
    return cause
  return new WorkError({ message: errorText(cause), cause })
}

const worktreeReminder = (record: AttemptRecord) => {
  if (!record.worktreePath) return undefined
  const blocked =
    record.completedAt === undefined ||
    record.observationError !== undefined ||
    record.cleanupError !== undefined
  return {
    path: record.worktreePath,
    cleanup: blocked ? ('blocked' as const) : ('review-required' as const),
    guidance: blocked
      ? 'Checkout may still be in use. Keep it and inspect the saved task.'
      : 'This checkout stays with the task after the run. Inspect or resume it; never force removal.',
  }
}

export const toView = (record: AttemptRecord): AttemptView => {
  const worktree = worktreeReminder(record)
  return worktree === undefined ? record : { ...record, worktree }
}

const viewOf = (record: AttemptRecord): AttemptView => toView(structuredClone(record))

const cachedViewOf = (record: AttemptRecord): AttemptView =>
  record.completedAt === undefined
    ? viewOf({
        ...record,
        status: 'unknown',
        processObservation: 'Could not confirm process start or exit',
        recovery: 'Saved record does not authorize restart',
      })
    : viewOf(record)

export const hasProcessExitEvidence = (job: Job): boolean =>
  job.attempt.exited ||
  (job.child !== undefined && (job.child.exitCode !== null || job.child.signalCode !== null))

export const agentProcessSignature = (processes: readonly ProcessObservation[]): string =>
  processes.map(item => `${item.pid}:${item.parent}:${item.group}:${item.birth ?? ''}`).join('\n')

export const finalWorkspaceFact = (job: Job): WorkspaceExecutionFact => {
  if (job.workspaceLaunch !== 'identity-recorded')
    return { kind: 'launch-failed', reason: 'No process identity was recorded before failure' }
  if (job.kind === 'agent')
    return {
      kind: 'quiescent',
      observedEmpty: true,
      reason: 'The agent run and tracked subprocesses stopped',
    }
  return {
    kind: 'quiescent',
    reason: 'The process group and tracked descendants stopped',
  }
}

const visibleLiveActivity = (job: Job): ChildLive | undefined => {
  if (job.live === undefined || !isAttemptActive(job.attempt)) return undefined
  const awaitingSettlement = job.attempt.exited || job.attempt.resultReceived
  return awaitingSettlement ? { turns: job.live.turns } : job.live
}

export interface SessionRecordCacheEntry {
  readonly loadedAt: number
  readonly prunedEpoch: number
  readonly views: Map<AttemptId, AttemptView>
  readonly unavailable: readonly { readonly id: string; readonly error: string }[]
}

export interface ControllerStateFlags {
  generation: GenerationId
  closed: boolean
  exhausted: boolean
  exhaustions: number
  stopReason: string | undefined
}

export interface ControllerContext {
  readonly fs: FileSystem.FileSystem
  readonly scope: Scope.Scope
  readonly store: WorkStoreService
  readonly ownerSessionId: SessionId
  readonly ownerCwd: string
  readonly dataHome: string
  readonly profile: string
  readonly boundWorkspace: Exclude<WorkWorkspace, { readonly kind: 'unbound' }> | undefined
  readonly authorityRoot: string
  readonly host: AgentHost | undefined
  readonly quietAfterMs: number
  readonly agentStallAfterMs: number
  readonly onChange: () => void
  readonly onLive: () => void
  readonly onOutcome: (attempt: AttemptView) => void
  readonly onQuiet: (change: QuietChange) => void
  readonly onStall: (notice: AgentStallNotice) => void
  readonly onExhaust: () => void
  readonly admissionLock: Semaphore.Semaphore
  readonly state: ControllerStateFlags
  readonly active: Map<AttemptId, Job>
  readonly latest: Map<TaskId, AttemptId>
  readonly reservations: Set<TaskId>
  readonly reservedSessionFiles: Set<string>
  readonly quotaReporters: Set<AttemptId>
  readonly bumpLive: () => void
  readonly bumpQuiet: () => void
  readonly bumpStalled: () => void
  readonly noteAgentActivity: (job: Job, now: number) => void
  readonly addActive: (id: AttemptId, job: Job) => void
  readonly removeActive: (id: AttemptId) => void
  readonly readLive: () => ReadonlyMap<AttemptId, ChildLive>
  readonly readQuiet: () => ReadonlyMap<AttemptId, number>
  readonly readStalled: () => ReadonlyMap<AttemptId, number>
  readonly viewState: () => WorkViewState
  readonly rememberRecord: (record: AttemptRecord) => void
  readonly saveRecord: (record: AttemptRecord) => Effect.Effect<void, WorkPersistenceError>
  readonly loadSessionRecordsSync: () => SessionRecordCacheEntry
  readonly loadSessionRecords: Effect.Effect<SessionRecordCacheEntry, WorkPersistenceError>
  readonly projectRecords: (source: Iterable<AttemptView>) => AttemptView[]
  readonly recordFor: (id: AttemptId) => Effect.Effect<AttemptRecord, WorkFailure>
  readonly reserve: (
    taskId: string,
    kind: WorkKind,
    parseTaskId: (taskId: string) => TaskId,
    continueSessionFile?: string
  ) => Effect.Effect<
    { readonly generation: GenerationId; readonly sessionId: SessionId; readonly task: TaskId },
    WorkFailure
  >
  readonly assertPreparedUnsafe: (
    sessionId: SessionId,
    generation: GenerationId,
    task: TaskId,
    kind: WorkKind,
    except?: AttemptId
  ) => void
  readonly assertPrepared: (
    sessionId: SessionId,
    generation: GenerationId,
    task: TaskId,
    kind: WorkKind,
    except?: AttemptId
  ) => Effect.Effect<void, WorkFailure>
  readonly withPreparedPermit: <A, R = never>(
    sessionId: SessionId,
    generation: GenerationId,
    task: TaskId,
    kind: WorkKind,
    except: AttemptId,
    effect: Effect.Effect<A, WorkFailure, R>
  ) => Effect.Effect<A, WorkFailure, R>
  readonly canDeliverUnsafe: (attempt: AttemptView) => boolean
  readonly commit: (
    job: Job,
    transition: () => TransitionOutcome
  ) => Effect.Effect<TransitionOutcome, WorkFailure>
  readonly commitCurrent: (
    job: Job,
    transition: () => TransitionOutcome,
    persist?: boolean
  ) => Effect.Effect<TransitionOutcome | undefined, WorkFailure>
  readonly notePersistenceFailure: (job: Job, cause: unknown) => Effect.Effect<void, never>
  readonly commitBestEffort: (
    job: Job,
    transition: () => TransitionOutcome
  ) => Effect.Effect<TransitionOutcome, WorkFailure>
  readonly commitCurrentBestEffort: (
    job: Job,
    transition: () => TransitionOutcome,
    persist?: boolean
  ) => Effect.Effect<TransitionOutcome | undefined, WorkFailure>
  readonly settle: (job: Job) => Effect.Effect<void, never>
  readonly reportWorkspace: (
    job: Job,
    fact: WorkspaceExecutionFact
  ) => Effect.Effect<void, WorkFailure>
  readonly settleUnrecordedLaunch: (job: Job, reason: string) => Effect.Effect<void, WorkFailure>
  readonly checkJobWorkspace: (
    job: Job
  ) => (operation: ChildWorkspaceOperation) => Effect.Effect<void, WorkspaceError>
}

export const makeControllerState = (deps: {
  readonly fs: FileSystem.FileSystem
  readonly scope: Scope.Scope
  readonly store: WorkStoreService
  readonly ownerSessionId: SessionId
  readonly options: WorkOwnerOptions
}): ControllerContext => {
  const { fs, scope, store, ownerSessionId, options } = deps
  const ownerCwd = resolve(options.cwd)
  const dataHome = resolve(options.dataHome)
  const { profile, workspace } = options
  const boundWorkspace = isBoundWorkspace(workspace) ? workspace : undefined
  const authorityRoot = resolve(
    isBoundWorkspace(workspace)
      ? workspace.lifecycle.root
      : (workspace.authorityRoot ?? defaultAuthorityRoot())
  )
  const onChange = options.onChange ?? (() => undefined)
  const onLive = options.onLive ?? (() => undefined)
  const onOutcome = options.onOutcome ?? (() => undefined)
  const onQuiet = options.onQuiet ?? (() => undefined)
  const onStall = options.onStall ?? (() => undefined)
  const onExhaust = options.onExhaust ?? (() => undefined)
  const quietAfterMs = options.quietAfterMs ?? QUIET_AFTER_MS
  const agentStallAfterMs = options.agentStallAfterMs ?? AGENT_STALL_AFTER_MS

  let cacheEpoch = 0
  let sessionCache: SessionRecordCacheEntry | undefined
  const active = new Map<AttemptId, Job>()
  const activeByTask = new Map<TaskId, Set<AttemptId>>()
  let liveVersion = 0
  let liveCacheVersion = -1
  let liveCache: ReadonlyMap<AttemptId, ChildLive> = new Map()
  let quietVersion = 0
  let quietCacheVersion = -1
  let quietCache: ReadonlyMap<AttemptId, number> = new Map()
  let stalledVersion = 0
  let stalledCacheVersion = -1
  let stalledCache: ReadonlyMap<AttemptId, number> = new Map()
  const latest = new Map<TaskId, AttemptId>()
  const reservations = new Set<TaskId>()
  const reservedSessionFiles = new Set<string>()
  const quotaReporters = new Set<AttemptId>()
  const state: ControllerStateFlags = {
    generation: asGenerationId(randomUUID()),
    closed: false,
    exhausted: false,
    exhaustions: 0,
    stopReason: undefined,
  }
  const admissionLock = Semaphore.makeUnsafe(1)

  const bumpLive = (): void => {
    liveVersion += 1
  }
  const bumpQuiet = (): void => {
    quietVersion += 1
  }
  const bumpStalled = (): void => {
    stalledVersion += 1
  }

  const noteAgentActivity = (job: Job, now: number): void => {
    job.lastActivityAt = now
    if (job.stalledSince !== undefined) {
      job.stalledSince = undefined
      bumpStalled()
      onLive()
    }
  }

  const syncJobViewState = (job: Job, wasActive: boolean, wasAwaiting: boolean): void => {
    const isActive = isAttemptActive(job.attempt)
    const isAwaiting = job.attempt.exited || job.attempt.resultReceived
    if (job.live !== undefined && (wasActive !== isActive || wasAwaiting !== isAwaiting)) bumpLive()
    if (job.quietSince !== undefined && wasActive !== isActive) bumpQuiet()
    if (job.stalledSince !== undefined && wasActive !== isActive) bumpStalled()
  }

  const addActive = (id: AttemptId, job: Job): void => {
    active.set(id, job)
    let bucket = activeByTask.get(job.task)
    if (bucket === undefined) {
      bucket = new Set()
      activeByTask.set(job.task, bucket)
    }
    bucket.add(id)
  }

  const removeActive = (id: AttemptId): void => {
    const job = active.get(id)
    if (job === undefined) return
    active.delete(id)
    if (job.live !== undefined) bumpLive()
    if (job.quietSince !== undefined) bumpQuiet()
    if (job.stalledSince !== undefined) bumpStalled()
    const bucket = activeByTask.get(job.task)
    if (bucket !== undefined) {
      bucket.delete(id)
      if (bucket.size === 0) activeByTask.delete(job.task)
    }
  }

  const rememberRecord = (record: AttemptRecord): void => {
    cacheEpoch += 1
    if (sessionCache === undefined) return
    if (store.prunedEpoch() !== sessionCache.prunedEpoch) {
      sessionCache = undefined
      return
    }
    sessionCache.views.set(record.id, cachedViewOf(record))
  }

  const saveRecord = (record: AttemptRecord): Effect.Effect<void, WorkPersistenceError> =>
    store.save(record).pipe(
      Effect.tap(() =>
        Effect.sync(() => {
          rememberRecord(record)
        })
      )
    )

  const loadSessionRecordsSync = (): SessionRecordCacheEntry => {
    const now = Date.now()
    const currentPrunedEpoch = store.prunedEpoch()
    if (
      sessionCache !== undefined &&
      sessionCache.prunedEpoch === currentPrunedEpoch &&
      now - sessionCache.loadedAt < SESSION_CACHE_TTL_MS
    ) {
      return sessionCache
    }
    const epochBefore = cacheEpoch
    const listed = store.listSync()
    const views = new Map<AttemptId, AttemptView>()
    for (const record of listed.records) {
      if (record.owner.sessionId === ownerSessionId) views.set(record.id, cachedViewOf(record))
    }
    const cached: SessionRecordCacheEntry = {
      loadedAt: now,
      prunedEpoch: store.prunedEpoch(),
      views,
      unavailable: listed.unavailable,
    }
    if (cacheEpoch === epochBefore) sessionCache = cached
    return cached
  }

  const loadSessionRecords: Effect.Effect<SessionRecordCacheEntry, WorkPersistenceError> =
    Effect.try({
      try: loadSessionRecordsSync,
      catch: cause =>
        cause instanceof WorkPersistenceError
          ? cause
          : new WorkPersistenceError({
              code: 'persistence-error',
              message: errorText(cause),
              cause,
            }),
    })

  const projectRecords = (source: Iterable<AttemptView>): AttemptView[] => {
    const records: AttemptView[] = []
    for (const view of source) {
      const job = active.get(view.id)
      records.push(job ? toView({ ...job.attempt.record }) : view)
    }
    records.sort((left, right) => {
      if (right.startedAt !== left.startedAt) return right.startedAt - left.startedAt
      if (left.id < right.id) return -1
      return left.id > right.id ? 1 : 0
    })
    return records
  }

  const readLive = (): ReadonlyMap<AttemptId, ChildLive> => {
    if (liveCacheVersion === liveVersion) return liveCache
    const next = new Map<AttemptId, ChildLive>()
    for (const [id, job] of active) {
      const visible = visibleLiveActivity(job)
      if (visible !== undefined) next.set(id, visible)
    }
    liveCache = next
    liveCacheVersion = liveVersion
    return liveCache
  }

  const readQuiet = (): ReadonlyMap<AttemptId, number> => {
    if (quietCacheVersion === quietVersion) return quietCache
    const next = new Map<AttemptId, number>()
    for (const [id, job] of active) {
      if (job.quietSince === undefined || !isAttemptActive(job.attempt)) continue
      next.set(id, job.quietSince)
    }
    quietCache = next
    quietCacheVersion = quietVersion
    return quietCache
  }

  const readStalled = (): ReadonlyMap<AttemptId, number> => {
    if (stalledCacheVersion === stalledVersion) return stalledCache
    const next = new Map<AttemptId, number>()
    for (const [id, job] of active) {
      if (job.stalledSince === undefined || !isAttemptActive(job.attempt)) continue
      next.set(id, job.stalledSince)
    }
    stalledCache = next
    stalledCacheVersion = stalledVersion
    return stalledCache
  }

  const viewState = (): WorkViewState => ({
    live: readLive(),
    quiet: readQuiet(),
    stalled: readStalled(),
    liveVersion,
    quietVersion,
    stalledVersion,
  })

  const hasActiveTaskUnsafe = (task: TaskId, except?: AttemptId): boolean => {
    const bucket = activeByTask.get(task)
    if (bucket === undefined || bucket.size === 0) return false
    if (except === undefined) return true
    return bucket.size > 1 || !bucket.has(except)
  }

  const launchStopReasonUnsafe = (generation: GenerationId, kind: WorkKind): string | undefined => {
    if (state.closed) return state.stopReason ?? 'session ended'
    if (generation !== state.generation) return state.stopReason ?? 'interrupted'
    if (kind === 'agent' && state.exhausted) return 'subscription exhausted'
    return undefined
  }

  const assertPreparedUnsafe = (
    sessionId: SessionId,
    generation: GenerationId,
    task: TaskId,
    kind: WorkKind,
    except?: AttemptId
  ): void => {
    if (
      sessionId !== ownerSessionId ||
      generation !== state.generation ||
      state.closed ||
      (kind === 'agent' && state.exhausted)
    ) {
      const stopReason =
        sessionId === ownerSessionId ? launchStopReasonUnsafe(generation, kind) : undefined
      if (stopReason !== undefined)
        throw new LaunchCancelledError('Launch no longer allowed; no work started', stopReason)
      throw new Error('Launch no longer allowed; no work started')
    }
    if (hasActiveTaskUnsafe(task, except)) throw new Error(TASK_ID_ALREADY_ACTIVE)
  }

  const hasActiveSessionFileUnsafe = (sessionFile: string): boolean => {
    if (reservedSessionFiles.has(sessionFile)) return true
    for (const job of active.values()) {
      if (
        isAttemptActive(job.attempt) &&
        (job.continueSessionFile === sessionFile || job.attempt.record.sessionFile === sessionFile)
      )
        return true
    }
    return false
  }

  const reserve = (
    taskId: string,
    kind: WorkKind,
    parseTaskId: (taskId: string) => TaskId,
    continueSessionFile?: string
  ): Effect.Effect<
    { readonly generation: GenerationId; readonly sessionId: SessionId; readonly task: TaskId },
    WorkFailure
  > =>
    admissionLock.withPermit(
      Effect.try({
        try: () => {
          if (process.platform === 'win32')
            throw new Error(
              'Background work currently requires POSIX process observation and signals'
            )
          if (state.closed) throw new Error(BACKGROUND_WORK_CLOSED)
          if (kind === 'agent' && state.exhausted)
            throw new Error('Subscription exhausted; no new agents may start in this session')
          const task = parseTaskId(taskId)
          if (reservations.has(task) || hasActiveTaskUnsafe(task))
            throw new Error(TASK_ID_ALREADY_ACTIVE)
          if (continueSessionFile !== undefined && hasActiveSessionFileUnsafe(continueSessionFile))
            throw new Error(
              'Cannot continue that run: another active agent is already using its conversation history'
            )
          reservations.add(task)
          if (continueSessionFile !== undefined) reservedSessionFiles.add(continueSessionFile)
          return { generation: state.generation, sessionId: ownerSessionId, task }
        },
        catch: cause => new WorkError({ message: errorText(cause), cause }),
      })
    )

  const assertPrepared = (
    sessionId: SessionId,
    generation: GenerationId,
    task: TaskId,
    kind: WorkKind,
    except?: AttemptId
  ): Effect.Effect<void, WorkFailure> =>
    admissionLock.withPermit(
      Effect.try({
        try: () => assertPreparedUnsafe(sessionId, generation, task, kind, except),
        catch: cause => new WorkError({ message: errorText(cause), cause }),
      })
    )

  const withPreparedPermit = <A, R = never>(
    sessionId: SessionId,
    generation: GenerationId,
    task: TaskId,
    kind: WorkKind,
    except: AttemptId,
    effect: Effect.Effect<A, WorkFailure, R>
  ): Effect.Effect<A, WorkFailure, R> =>
    admissionLock.withPermit(
      Effect.gen(function* () {
        yield* Effect.try({
          try: () => assertPreparedUnsafe(sessionId, generation, task, kind, except),
          catch: cause => new WorkError({ message: errorText(cause), cause }),
        })
        return yield* effect
      })
    )

  const persistChanged = Effect.fnUntraced(function* (
    outcome: TransitionOutcome
  ): Effect.fn.Return<TransitionOutcome, WorkFailure> {
    if (outcome.changed) {
      yield* saveRecord(outcome.snapshot)
      if (outcome.resultText !== undefined)
        yield* store.saveResult(outcome.snapshot.id, outcome.resultText)
    }
    return outcome
  })

  const commit = Effect.fnUntraced(function* (
    job: Job,
    transition: () => TransitionOutcome
  ): Effect.fn.Return<TransitionOutcome, WorkFailure> {
    return yield* job.saveLock.withPermit(
      Effect.gen(function* () {
        const outcome = yield* admissionLock.withPermit(
          Effect.try({
            try: () => {
              const wasActive = isAttemptActive(job.attempt)
              const wasAwaiting = job.attempt.exited || job.attempt.resultReceived
              const next = transition()
              syncJobViewState(job, wasActive, wasAwaiting)
              return next
            },
            catch: cause => new WorkError({ message: errorText(cause), cause }),
          })
        )
        return yield* persistChanged(outcome)
      })
    )
  })

  const commitCurrent = Effect.fnUntraced(function* (
    job: Job,
    transition: () => TransitionOutcome,
    persist = true
  ): Effect.fn.Return<TransitionOutcome | undefined, WorkFailure> {
    return yield* job.saveLock.withPermit(
      Effect.gen(function* () {
        const outcome = yield* admissionLock.withPermit(
          Effect.suspend(() => {
            if (
              state.closed ||
              state.generation !== job.attempt.record.owner.generation ||
              !isAttemptActive(job.attempt) ||
              job.attempt.resultReceived
            )
              return Effect.undefined
            return Effect.try({
              try: () => {
                const wasActive = isAttemptActive(job.attempt)
                const wasAwaiting = job.attempt.exited || job.attempt.resultReceived
                const next = transition()
                syncJobViewState(job, wasActive, wasAwaiting)
                return next
              },
              catch: cause => new WorkError({ message: errorText(cause), cause }),
            })
          })
        )
        if (outcome === undefined) return undefined
        if (!persist) {
          if (outcome.changed) rememberRecord(outcome.snapshot)
          return outcome
        }
        return yield* persistChanged(outcome)
      })
    )
  })

  const notePersistenceFailure = (job: Job, cause: unknown): Effect.Effect<void, never> =>
    admissionLock.withPermit(
      Effect.sync(() => {
        applyNote(job.attempt, 'persistenceError', errorText(cause))
      })
    )

  const commitBestEffort = Effect.fnUntraced(function* (
    job: Job,
    transition: () => TransitionOutcome
  ): Effect.fn.Return<TransitionOutcome, WorkFailure> {
    const result = yield* Effect.result(commit(job, transition))
    if (Result.isSuccess(result)) return result.success
    if (!(result.failure instanceof WorkPersistenceError)) return yield* result.failure
    yield* notePersistenceFailure(job, result.failure)
    return {
      accepted: true,
      changed: true,
      snapshot: { ...job.attempt.record },
    }
  })

  const commitCurrentBestEffort = Effect.fnUntraced(function* (
    job: Job,
    transition: () => TransitionOutcome,
    persist = true
  ): Effect.fn.Return<TransitionOutcome | undefined, WorkFailure> {
    const result = yield* Effect.result(commitCurrent(job, transition, persist))
    if (Result.isSuccess(result)) return result.success
    if (!(result.failure instanceof WorkPersistenceError)) return yield* result.failure
    yield* notePersistenceFailure(job, result.failure)
    return {
      accepted: true,
      changed: true,
      snapshot: { ...job.attempt.record },
    }
  })

  const settle = (job: Job): Effect.Effect<void, never> =>
    Effect.suspend(() => Deferred.succeed(job.settled, toView({ ...job.attempt.record }))).pipe(
      Effect.ignore,
      Effect.andThen(Effect.sync(onChange))
    )

  const canDeliverUnsafe = (attempt: AttemptView): boolean =>
    !state.closed &&
    attempt.owner.sessionId === ownerSessionId &&
    attempt.completedAt !== undefined &&
    attempt.owner.generation === state.generation &&
    latest.get(attempt.owner.taskId) === attempt.id

  const reportWorkspace = (
    job: Job,
    fact: WorkspaceExecutionFact
  ): Effect.Effect<void, WorkFailure> => {
    if (
      job.workspaceLaunch === 'settled' ||
      job.workspace === undefined ||
      boundWorkspace === undefined
    )
      return Effect.void
    return boundWorkspace.attachment.reportExecution(job.workspace, fact).pipe(
      Effect.mapError(toFailure),
      Effect.flatMap(({ warning }) =>
        warning === undefined
          ? Effect.void
          : commitBestEffort(job, () => applyNote(job.attempt, 'gateReleaseWarning', warning)).pipe(
              Effect.asVoid
            )
      )
    )
  }

  const settleUnrecordedLaunch = (job: Job, reason: string): Effect.Effect<void, WorkFailure> => {
    if (job.workspaceLaunch !== 'identity-unrecorded') return Effect.void
    return reportWorkspace(job, { kind: 'launch-failed', reason }).pipe(
      Effect.map(() => {
        job.workspaceLaunch = 'settled'
      }),
      Effect.catchIf(
        failure =>
          failure.cause instanceof WorkspaceError && failure.cause.outcome === 'review-required',
        () =>
          Effect.sync(() => {
            job.workspaceLaunch = 'identity-recorded'
          })
      )
    )
  }

  const checkJobWorkspace =
    (job: Job) =>
    (operation: ChildWorkspaceOperation): Effect.Effect<void, WorkspaceError> => {
      const { owner } = job.attempt.record
      return Effect.gen(function* () {
        const jobWorkspace = job.workspace
        if (operation !== 'read' && (jobWorkspace === undefined || jobWorkspace.access !== 'write'))
          return yield* new WorkspaceError({
            outcome: 'blocked',
            message: 'Checkout permissions do not allow that operation',
          })
        if (jobWorkspace !== undefined && boundWorkspace !== undefined)
          yield* boundWorkspace.lifecycle.validate(jobWorkspace)
        yield* Effect.try({
          try: () =>
            assertPreparedUnsafe(
              owner.sessionId,
              owner.generation,
              job.task,
              job.kind,
              owner.attemptId
            ),
          catch: cause => new WorkspaceError({ outcome: 'blocked', message: errorText(cause) }),
        })
        if (typeof operation !== 'string') {
          if (jobWorkspace === undefined || boundWorkspace === undefined)
            return yield* new WorkspaceError({
              outcome: 'blocked',
              message: 'No permission to write in the other checkout',
            })
          const reserved = yield* boundWorkspace.attachment.authorize({
            kind: 'foreign-write',
            cwd: operation.checkout,
            caller: jobWorkspace,
          })
          if (reserved.kind !== 'ready')
            return yield* new WorkspaceError({
              outcome: 'blocked',
              message: 'No permission to write in the other checkout',
            })
        }
      })
    }

  const recordFor = (id: AttemptId): Effect.Effect<AttemptRecord, WorkFailure> => {
    const job = active.get(id)
    if (job) return Effect.succeed({ ...job.attempt.record })
    return store.read(id).pipe(
      Effect.catchIf(isRecordUnavailable, () => Effect.fail(unavailableAttempt())),
      Effect.filterOrFail(record => record.owner.sessionId === ownerSessionId, unavailableAttempt),
      Effect.mapError(toFailure)
    )
  }

  return {
    fs,
    scope,
    store,
    ownerSessionId,
    ownerCwd,
    dataHome,
    profile,
    boundWorkspace,
    authorityRoot,
    host: options.host,
    quietAfterMs,
    agentStallAfterMs,
    onChange,
    onLive,
    onOutcome,
    onQuiet,
    onStall,
    onExhaust,
    admissionLock,
    state,
    active,
    latest,
    reservations,
    reservedSessionFiles,
    quotaReporters,
    bumpLive,
    bumpQuiet,
    bumpStalled,
    noteAgentActivity,
    addActive,
    removeActive,
    readLive,
    readQuiet,
    readStalled,
    viewState,
    rememberRecord,
    saveRecord,
    loadSessionRecordsSync,
    loadSessionRecords,
    projectRecords,
    recordFor,
    reserve,
    assertPreparedUnsafe,
    assertPrepared,
    withPreparedPermit,
    canDeliverUnsafe,
    commit,
    commitCurrent,
    notePersistenceFailure,
    commitBestEffort,
    commitCurrentBestEffort,
    settle,
    reportWorkspace,
    settleUnrecordedLaunch,
    checkJobWorkspace,
  }
}
