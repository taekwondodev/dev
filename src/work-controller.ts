import * as NodeChildProcessSpawner from '@effect/platform-node/NodeChildProcessSpawner'
import * as NodeFileSystem from '@effect/platform-node/NodeFileSystem'
import * as NodePath from '@effect/platform-node/NodePath'
import * as Cause from 'effect/Cause'
import * as Clock from 'effect/Clock'
import * as Deferred from 'effect/Deferred'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Fiber from 'effect/Fiber'
import * as ChildProcessSpawner from 'effect/process/ChildProcessSpawner'
import * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import * as Queue from 'effect/Queue'
import * as Result from 'effect/Result'
import * as Semaphore from 'effect/Semaphore'
import * as Schema from 'effect/Schema'
import * as Scope from 'effect/Scope'
import { createHash, randomUUID } from 'node:crypto'
import { spawn, type ChildProcess } from 'node:child_process'
import { closeSync, createWriteStream, lstatSync, openSync, type WriteStream } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import type { Writable } from 'node:stream'
import {
  BACKGROUND_WORK_CLOSED,
  WorkDispatchError,
  WorkError,
  WorkHandoffRequired,
  WorkOwner,
  WorkPersistenceError,
  WorkSetupError,
  asAttemptId,
  asGenerationId,
  asSessionId,
  asTaskId,
  type AgentStartRequest,
  type ArtifactState,
  type AttemptDescription,
  type AttemptId,
  type AttemptRecord,
  type AttemptOrb,
  type AttemptView,
  type ChildOrb,
  type ChildLive,
  type DispatchConfig,
  type DispatchProfile,
  type GenerationId,
  type LogPage,
  type OrbReader,
  type OrbReturn,
  type PinnedStart,
  type LogRequest,
  type ProcessStartRequest,
  type SessionId,
  type StartRequest,
  type TaskId,
  type WorkAccess,
  type WorkFailure,
  type WorkDeliveryStatus,
  type WorkKind,
  type WorkOwnerService,
  type WorkRemote,
  type WorkResult,
  type WorkSnapshot,
  type WorkViewState,
} from './work-domain.ts'
import { sameLive } from './work-child-activity.ts'
import {
  makeAttemptLifecycle,
  type AttemptLifecycle,
  type LifecycleTransition,
  type ProcessObservation,
  RUN_REVISION_LIMIT_REACHED,
} from './work-lifecycle.ts'
import { quotaExhausted, readDispatch, resolveDispatch } from './work-dispatch.ts'
import { compactText, isRecordUnavailable, WorkStore } from './work-store.ts'
import {
  executeWork,
  factsOf,
  outcomeView,
  unavailableAttempt,
  type WorkActions,
} from './work-actions.ts'
import { CoordinatorWorkInputSchema, decodeWorkInput, type ChildMessage } from './work-protocol.ts'
import {
  makeChildProcessTracker,
  runPiChild,
  type AgentHost,
  type ChildLogSink,
  type ChildProcessTracker,
} from './pi-child.ts'
import type { ChildWorkspaceOperation } from './work-child-workspace.ts'
import type { CoordinatorLink } from './work-child-coordination.ts'
import {
  inspectFamily,
  processGate,
  processGateScript,
  processInfo,
  observeFamily,
  readOwnedFamily,
  transientRetry,
  type ObservedProcess,
  type ProcessFamilyInspection,
} from './process-family.ts'
import {
  scopedGrantOf,
  WorkspaceError,
  WorkspaceProcessSchema,
  type WorkspaceAttachment,
  type WorkspaceExecution,
  type WorkspaceExecutionFact,
  type WorkspaceGrant,
  type WorkspaceHandoff,
  type WorkspaceLifecycle,
  type WorkspaceOperation,
} from './workspace-domain.ts'
import { SWITCH_REQUESTED, switchNotRequested, type SwitchRequest } from './workspace-model-text.ts'
import { isWithin } from './workspace-paths.ts'
import type { BrowserOwnerError, makeOwnerBootstrap } from './web-browser-owner.ts'
import { errorText } from './error-text.ts'
import { gitArguments, gitEnvironment } from './workspace-git-env.ts'
import { gitExecutable, resolveIdentityGit } from './workspace-git.ts'
import { RUN_CANCELLED } from './work-model-text.ts'
import {
  extractRedirectTargets,
  makeActivityTracker,
  makeOutputFileTracker,
  QUIET_AFTER_MS,
  readOutputFileTails,
  statRegularFile,
  watchQuiet,
  type QuietChange,
  type QuietSnapshot,
  type StaticCandidate,
} from './work-quiet.ts'

type ProcessEvent =
  | { readonly type: 'message'; readonly message: ChildMessage }
  | { readonly type: 'agent-done' }
  | { readonly type: 'exit'; readonly code: number | null; readonly signal: NodeJS.Signals | null }
  | { readonly type: 'error'; readonly message: string }
  | { readonly type: 'close'; readonly code: number | null; readonly signal: NodeJS.Signals | null }

interface InProcessAgent {
  readonly abort: Effect.Effect<void>
  readonly tracker: ChildProcessTracker
  readonly wake?: Queue.Queue<void, WorkError>
  readonly closeLogs: Effect.Effect<void>
  runFiber?: Fiber.Fiber<void>
}

interface Job {
  readonly lifecycle: AttemptLifecycle
  readonly kind: WorkKind
  readonly cwd: string
  readonly task: TaskScope
  readonly scopeKey: string
  readonly access: WorkAccess | undefined
  readonly coordinator: boolean
  readonly prepared: Deferred.Deferred<void>
  readonly settled: Deferred.Deferred<AttemptView>
  readonly events: Queue.Queue<ProcessEvent>
  readonly saveLock: Semaphore.Semaphore
  lastProgressPersistedAt: number
  child?: ChildProcess
  agent?: InProcessAgent
  gate?: Writable
  executionReleased: boolean
  readonly workspace: WorkspaceGrant
  observedProcesses?: string
  workspaceLaunch: 'identity-unrecorded' | 'identity-recorded' | 'settled'
  readonly parent?: Job
  pendingRequests: number
  readonly undelivered: Map<AttemptId, AttemptView>
  readonly leaves: Set<Job>
  readonly orbWriter: boolean
  provisioning?: Fiber.Fiber<void>
  childOrb?: ChildOrb
  orbReturn?: OrbReturn
  orbEnded?: Deferred.Deferred<void>
  live?: ChildLive
  quietSince?: number
  quietSnapshot?: () => Effect.Effect<QuietSnapshot | undefined>
  finishing?: Deferred.Deferred<void, WorkFailure>
}

interface TaskScope {
  readonly parent: AttemptId | undefined
  readonly taskId: TaskId
}

const admissionOf = (
  request: StartRequest,
  parent: Job | undefined,
  cwd: string | undefined,
  execution: WorkspaceExecution,
  pinned: PinnedStart | undefined
): WorkspaceOperation => {
  if (request.kind === 'process')
    return { kind: 'write', cwd, scoped: { kind: 'opaque', execution } }
  if (request.access === 'read-only')
    return parent === undefined
      ? { kind: 'read', cwd, execution }
      : { kind: 'leaf-read', coordinator: parent.workspace, execution }
  return {
    kind: 'delegated-write',
    execution,
    ...(parent === undefined ? { cwd } : { coordinator: parent.workspace }),
    ...(pinned === undefined ? {} : { startCommit: { ref: pinned.ref, commit: pinned.commit } }),
  }
}

const workspaceTaskKey = (parent: Job | undefined, taskId: TaskId): string =>
  parent === undefined ? taskId : `${parent.task.taskId}/${taskId}`
const scopeKey = (scope: TaskScope): string => `${scope.parent ?? 'lead'}\n${scope.taskId}`
const scopeOf = (record: AttemptRecord): TaskScope => ({
  parent: record.owner.parent,
  taskId: record.owner.taskId,
})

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

export interface WorkOwnerOptions {
  readonly dataHome: string
  readonly cwd: string
  readonly sessionId: string
  readonly profile: string
  readonly workspace: {
    readonly lifecycle: WorkspaceLifecycle
    readonly attachment: WorkspaceAttachment
    readonly requestHandoff: (handoff: WorkspaceHandoff) => SwitchRequest
  }
  readonly onChange?: () => void
  readonly onLive?: () => void
  readonly onOutcome?: (attempt: AttemptView) => void
  readonly onQuiet?: (change: QuietChange) => void
  readonly onExhaust?: () => void
  readonly quietAfterMs?: number
  readonly host?: AgentHost
  readonly browserOwnerEntry?: URL
  readonly remote?: WorkRemote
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

const toFailure = (cause: unknown): WorkFailure => {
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

const requiredString = (value: string, name: string): string => {
  if (!value.trim()) throw new Error(`${name} is required`)
  return value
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

const toView = (record: AttemptRecord): AttemptView => {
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

const changedArtifact = (
  before: ArtifactState | undefined,
  after: ArtifactState | undefined
): boolean | 'unknown' => {
  if (
    !before ||
    !after ||
    before.unavailable ||
    after.unavailable ||
    before.untracked ||
    after.untracked
  ) {
    return 'unknown'
  }
  return before.head !== after.head || before.trackedDigest !== after.trackedDigest
}

const signalProcesses = (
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
  signalProcesses(processes, signal).pipe(
    Effect.catch(error => Effect.succeed(`Process signal failed: ${errorText(error)}`))
  )

const signalOwnedGroup = (job: Job, signal: NodeJS.Signals): Effect.Effect<void, WorkError> =>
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

const GIT_ARTIFACT_MAX_BYTES = 8 * 1024 * 1024
const GIT_ARTIFACT_TIMEOUT_MS = 15000
const EMPTY_SHA256 = createHash('sha256').update('').digest('hex')
const PROGRESS_PERSIST_INTERVAL_MS = 10_000
const MAX_CACHED_DIRTY_PATHS = 128
const MAX_ARTIFACT_CACHE_ENTRIES = 16

const decodeCoordinatorWorkInput = decodeWorkInput(CoordinatorWorkInputSchema)
const decodeWorkspaceProcess = Schema.decodeEffect(WorkspaceProcessSchema)
const decodeUnknownWorkspaceProcess = Schema.decodeUnknownEffect(WorkspaceProcessSchema)

interface CachedArtifactDigest {
  readonly head: string
  readonly statusOutput: string
  readonly dirtyFingerprint: string
  readonly trackedDigest: string
}

const artifactDigestCache = new Map<string, CachedArtifactDigest>()

interface DirtyStatusEntry {
  readonly path: string
  readonly deletedInWorktree: boolean
}

const findGitTopLevel = (cwd: string): string | undefined => {
  let current = resolve(cwd)
  for (;;) {
    try {
      lstatSync(join(current, '.git'))
      return current
    } catch (cause) {
      if (!(cause instanceof Error) || !('code' in cause) || cause.code !== 'ENOENT')
        return undefined
    }
    const parent = dirname(current)
    if (parent === current) return undefined
    current = parent
  }
}

const dirtyPathFingerprint = (
  topLevel: string,
  entries: readonly DirtyStatusEntry[]
): string | undefined => {
  const parts: string[] = []
  for (const item of entries) {
    try {
      const st = lstatSync(join(topLevel, item.path), { bigint: true })
      parts.push(`${item.path}\0${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}:${st.mode}`)
    } catch (cause) {
      if (
        item.deletedInWorktree &&
        cause instanceof Error &&
        'code' in cause &&
        cause.code === 'ENOENT'
      ) {
        parts.push(`${item.path}\0ENOENT`)
        continue
      }
      return undefined
    }
  }
  return parts.join('\0\0')
}

const recordArtifactDigestCache = (topLevel: string, entry: CachedArtifactDigest): void => {
  if (
    artifactDigestCache.size >= MAX_ARTIFACT_CACHE_ENTRIES &&
    !artifactDigestCache.has(topLevel)
  ) {
    const oldest = artifactDigestCache.keys().next().value
    if (oldest !== undefined) artifactDigestCache.delete(oldest)
  }
  artifactDigestCache.set(topLevel, entry)
}

const runGitStream = <A>(
  cwd: string,
  args: readonly string[],
  onData: (chunk: Buffer) => void,
  onDone: () => A,
  remote: WorkRemote | undefined
): Effect.Effect<A, WorkError> =>
  Effect.callback<A, WorkError>(resume => {
    let settled = false
    let bytes = 0
    let failed: WorkError | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    let killTimer: ReturnType<typeof setTimeout> | undefined
    const finish = (effect: Effect.Effect<A, WorkError>) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      clearTimeout(killTimer)
      resume(effect)
    }
    let child: ChildProcess
    try {
      const env = gitEnvironment()
      const gitArgs = gitArguments(['-C', cwd, ...args])
      const command =
        remote === undefined
          ? { file: gitExecutable(), args: gitArgs }
          : remote.wrap('git', gitArgs, cwd, env)
      child = spawn(command.file, command.args, { env, stdio: ['ignore', 'pipe', 'ignore'] })
    } catch (cause) {
      finish(Effect.fail(new WorkError({ message: errorText(cause), cause })))
      return
    }
    const terminateStream = (reason: WorkError) => {
      if (failed !== undefined) return
      failed = reason
      clearTimeout(timer)
      child.kill()
      killTimer = setTimeout(() => {
        child.kill('SIGKILL')
        child.stdout?.destroy()
        finish(Effect.fail(reason))
      }, 2000)
      killTimer.unref()
    }
    timer = setTimeout(() => {
      terminateStream(new WorkError({ message: 'Git artifact read timed out' }))
    }, GIT_ARTIFACT_TIMEOUT_MS)
    timer.unref()
    child.stdout?.on('data', (chunk: Buffer | string) => {
      if (failed !== undefined) return
      const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
      bytes += buffer.byteLength
      if (bytes > GIT_ARTIFACT_MAX_BYTES) {
        terminateStream(new WorkError({ message: 'Git artifact output exceeded limit' }))
        return
      }
      onData(buffer)
    })
    child.once('error', cause => {
      failed = new WorkError({ message: errorText(cause), cause })
      finish(Effect.fail(failed))
    })
    child.once('close', code => {
      if (failed !== undefined) {
        finish(Effect.fail(failed))
        return
      }
      if (code !== 0) {
        finish(Effect.fail(new WorkError({ message: `Git exited ${code ?? 'signal'}` })))
        return
      }
      try {
        finish(Effect.succeed(onDone()))
      } catch (cause) {
        finish(Effect.fail(new WorkError({ message: errorText(cause), cause })))
      }
    })
    return Effect.sync(() => {
      clearTimeout(timer)
      clearTimeout(killTimer)
      if (!settled) {
        child.kill()
        child.stdout?.destroy()
      }
    })
  })

const readArtifactStateUncached = (
  cwd: string,
  remote: WorkRemote | undefined
): Effect.Effect<ArtifactState> =>
  Effect.suspend(() => {
    const chunks: Buffer[] = []
    return runGitStream(
      cwd,
      ['status', '--porcelain=v2', '--branch', '--untracked-files=normal', '-z'],
      chunk => {
        chunks.push(chunk)
      },
      () => Buffer.concat(chunks).toString('utf8'),
      remote
    ).pipe(
      Effect.flatMap((output): Effect.Effect<ArtifactState, WorkError> => {
        let head: string | undefined
        let untracked = false
        let hasTrackedChanges = false
        let cacheable = true
        const dirtyEntries: DirtyStatusEntry[] = []
        const entries = output.split('\0')
        for (let index = 0; index < entries.length; index += 1) {
          const entry = entries[index]
          if (entry === undefined || entry.length === 0) continue
          if (entry.startsWith('# branch.oid ')) {
            const oid = entry.slice('# branch.oid '.length).trim()
            if (oid.length > 0 && oid !== '(initial)') head = oid
            continue
          }
          if (entry.startsWith('#')) continue
          if (entry.startsWith('? ')) {
            untracked = true
            break
          }
          hasTrackedChanges = true
          if (entry.startsWith('2 ')) {
            cacheable = false
            index += 1
            continue
          }
          if (entry.startsWith('1 ')) {
            if (cacheable) {
              if (dirtyEntries.length >= MAX_CACHED_DIRTY_PATHS) {
                cacheable = false
              } else {
                const sub = entry.slice(5, 9)
                if (sub.startsWith('S')) {
                  cacheable = false
                } else {
                  let spaces = 0
                  let pathStart = -1
                  for (let pos = 0; pos < entry.length; pos += 1) {
                    if (entry.charCodeAt(pos) === 32) {
                      spaces += 1
                      if (spaces === 8) {
                        pathStart = pos + 1
                        break
                      }
                    }
                  }
                  if (pathStart > 0 && pathStart < entry.length)
                    dirtyEntries.push({
                      path: entry.slice(pathStart),
                      deletedInWorktree: entry.charCodeAt(3) === 68,
                    })
                  else cacheable = false
                }
              }
            }
            continue
          }
          cacheable = false
        }
        if (head === undefined) return Effect.succeed({ unavailable: true as const })
        if (untracked) return Effect.succeed({ head, trackedDigest: '', untracked: true })
        if (!hasTrackedChanges)
          return Effect.succeed({ head, trackedDigest: EMPTY_SHA256, untracked: false })
        const resolvedHead = head
        const topLevel = cacheable && remote === undefined ? findGitTopLevel(cwd) : undefined
        const dirtyFingerprint =
          topLevel === undefined ? undefined : dirtyPathFingerprint(topLevel, dirtyEntries)
        if (topLevel !== undefined && dirtyFingerprint !== undefined) {
          const cached = artifactDigestCache.get(topLevel)
          if (
            cached !== undefined &&
            cached.head === resolvedHead &&
            cached.statusOutput === output &&
            cached.dirtyFingerprint === dirtyFingerprint
          ) {
            return Effect.succeed({
              head: resolvedHead,
              trackedDigest: cached.trackedDigest,
              untracked: false,
            })
          }
        }
        const hash = createHash('sha256')
        return runGitStream(
          cwd,
          ['diff', '--no-ext-diff', '--no-textconv', '--binary', 'HEAD', '--'],
          chunk => {
            hash.update(chunk)
          },
          () => {
            const trackedDigest = hash.digest('hex')
            if (
              topLevel !== undefined &&
              dirtyFingerprint !== undefined &&
              dirtyPathFingerprint(topLevel, dirtyEntries) === dirtyFingerprint
            ) {
              recordArtifactDigestCache(topLevel, {
                head: resolvedHead,
                statusOutput: output,
                dirtyFingerprint,
                trackedDigest,
              })
            }
            return {
              head: resolvedHead,
              trackedDigest,
              untracked: false,
            }
          },
          remote
        )
      })
    )
  }).pipe(Effect.orElseSucceed(() => ({ unavailable: true as const })))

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

const hasProcessExitEvidence = (job: Job): boolean =>
  job.lifecycle.hasExited() ||
  (job.child !== undefined && (job.child.exitCode !== null || job.child.signalCode !== null))

const agentProcessSignature = (processes: readonly ProcessObservation[]): string =>
  processes.map(item => `${item.pid}:${item.parent}:${item.group}:${item.birth ?? ''}`).join('\n')

const finalWorkspaceFact = (job: Job): WorkspaceExecutionFact => {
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

export { BACKGROUND_WORK_CLOSED, WorkOwner } from './work-domain.ts'

export const workOwnerLayer = (options: WorkOwnerOptions): Layer.Layer<WorkOwner, WorkSetupError> =>
  Layer.effect(
    WorkOwner,
    Effect.acquireRelease(
      Effect.sync(resolveIdentityGit).pipe(Effect.andThen(makeWorkOwner(options))),
      owner => owner.close('session scope closed').pipe(Effect.orDie)
    )
  ).pipe(
    Layer.provide(
      Layer.unwrap(
        Effect.sync(() =>
          WorkStore.layer(
            options.dataHome,
            asSessionId(requiredString(options.sessionId, 'Session identity'))
          )
        )
      ).pipe(
        Layer.catch(cause =>
          Layer.effect(
            WorkStore,
            Effect.fail(new WorkSetupError({ message: errorText(cause), cause }))
          )
        )
      )
    ),
    Layer.provide(
      NodeChildProcessSpawner.layer.pipe(
        Layer.provideMerge(Layer.mergeAll(NodeFileSystem.layer, NodePath.layer))
      )
    )
  )

class LaunchCancelledError extends Error {
  readonly reason: string

  constructor(message: string, reason: string) {
    super(message)
    this.reason = reason
  }
}

const launchCancelledReason = (cause: unknown): string | undefined => {
  if (cause instanceof LaunchCancelledError) return cause.reason
  if (cause instanceof WorkError && cause.cause instanceof LaunchCancelledError)
    return cause.cause.reason
  return undefined
}

const TASK_ID_ALREADY_ACTIVE = 'A run with this taskId is already active'

const STOPPED_BY_STARTING_AGENT = 'stopped by the agent that started it'

const pidReuseDuringCleanupText = (detail: string): string =>
  `${detail}: PID reused; cleanup not confirmed`

const SESSION_CACHE_TTL_MS = 60_000

const makeWorkOwner = Effect.fnUntraced(function* (options: WorkOwnerOptions) {
  const fs = yield* FileSystem.FileSystem
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const scope = yield* Effect.scope
  const store = yield* WorkStore
  const { remote } = options
  const artifactState = (cwd: string) =>
    readArtifactStateUncached(
      cwd,
      remote !== undefined && isWithin(remote.checkout, cwd) ? remote : undefined
    )
  let cacheEpoch = 0
  let sessionCache:
    | {
        readonly loadedAt: number
        readonly prunedEpoch: number
        readonly views: Map<AttemptId, AttemptView>
        readonly unavailable: readonly { readonly id: string; readonly error: string }[]
      }
    | undefined
  const inFlightStartArtifacts = new Map<string, Deferred.Deferred<ArtifactState>>()
  const readArtifactStateForStart = (cwd: string): Effect.Effect<ArtifactState> =>
    Effect.suspend(() => {
      const existing = inFlightStartArtifacts.get(cwd)
      if (existing !== undefined) return Deferred.await(existing)
      const deferred = Deferred.makeUnsafe<ArtifactState>()
      inFlightStartArtifacts.set(cwd, deferred)
      return Effect.forkDetach(
        artifactState(cwd).pipe(
          Effect.onExit(exit =>
            Effect.sync(() => {
              if (inFlightStartArtifacts.get(cwd) === deferred) inFlightStartArtifacts.delete(cwd)
              Deferred.doneUnsafe(
                deferred,
                Exit.isSuccess(exit) ? exit : Exit.succeed<ArtifactState>({ unavailable: true })
              )
            })
          )
        )
      ).pipe(Effect.andThen(Deferred.await(deferred)))
    })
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
  const active = new Map<AttemptId, Job>()
  const activeByScope = new Map<string, Set<AttemptId>>()
  let liveVersion = 0
  let liveCacheVersion = -1
  let liveCache: ReadonlyMap<AttemptId, ChildLive> = new Map()
  let quietVersion = 0
  let quietCacheVersion = -1
  let quietCache: ReadonlyMap<AttemptId, number> = new Map()
  const bumpLive = (): void => {
    liveVersion += 1
  }
  const bumpQuiet = (): void => {
    quietVersion += 1
  }
  const syncJobViewState = (job: Job, wasActive: boolean, wasAwaiting: boolean): void => {
    const isActive = job.lifecycle.isActive()
    const isAwaiting = job.lifecycle.hasExited() || job.lifecycle.hasResult()
    if (job.live !== undefined && (wasActive !== isActive || wasAwaiting !== isAwaiting)) bumpLive()
    if (job.quietSince !== undefined && wasActive !== isActive) bumpQuiet()
  }
  const addActive = (id: AttemptId, job: Job): void => {
    active.set(id, job)
    let bucket = activeByScope.get(job.scopeKey)
    if (bucket === undefined) {
      bucket = new Set()
      activeByScope.set(job.scopeKey, bucket)
    }
    bucket.add(id)
  }
  const removeActive = (id: AttemptId): void => {
    const job = active.get(id)
    if (job === undefined) return
    active.delete(id)
    if (job.live !== undefined) bumpLive()
    if (job.quietSince !== undefined) bumpQuiet()
    const bucket = activeByScope.get(job.scopeKey)
    if (bucket !== undefined) {
      bucket.delete(id)
      if (bucket.size === 0) activeByScope.delete(job.scopeKey)
    }
  }
  const latest = new Map<string, AttemptId>()
  const reservations = new Set<string>()
  const quotaReporters = new Set<AttemptId>()
  const state = {
    generation: asGenerationId(randomUUID()),
    closed: false,
    exhausted: false,
    exhaustions: 0,
    stopReason: undefined as string | undefined,
  }
  const admissionLock = Semaphore.makeUnsafe(1)
  const ownerSessionId = asSessionId(requiredString(options.sessionId, 'Session identity'))
  const ownerCwd = resolve(options.cwd)
  const dataHome = resolve(options.dataHome)
  const { profile, workspace } = options
  const onChange = options.onChange ?? (() => undefined)
  const onLive = options.onLive ?? (() => undefined)
  const onOutcome = options.onOutcome ?? (() => undefined)
  const onQuiet = options.onQuiet ?? (() => undefined)
  const onExhaust = options.onExhaust ?? (() => undefined)
  const quietAfterMs = options.quietAfterMs ?? QUIET_AFTER_MS
  let browserOwner: ReturnType<typeof makeOwnerBootstrap> | undefined

  const loadSessionRecords = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis
    const currentPrunedEpoch = store.prunedEpoch()
    let cached =
      sessionCache !== undefined &&
      sessionCache.prunedEpoch === currentPrunedEpoch &&
      now - sessionCache.loadedAt < SESSION_CACHE_TTL_MS
        ? sessionCache
        : undefined
    if (cached === undefined) {
      const epochBefore = cacheEpoch
      const listed = yield* store.list
      const views = new Map<AttemptId, AttemptView>()
      for (const record of listed.records) {
        if (record.owner.sessionId === ownerSessionId) views.set(record.id, cachedViewOf(record))
      }
      cached = {
        loadedAt: now,
        prunedEpoch: store.prunedEpoch(),
        views,
        unavailable: listed.unavailable,
      }
      if (cacheEpoch === epochBefore) sessionCache = cached
    }
    return cached
  })

  const projectRecords = (
    source: Iterable<AttemptView>,
    parentFilter?: AttemptId
  ): AttemptView[] => {
    const records: AttemptView[] = []
    for (const view of source) {
      if (parentFilter !== undefined && view.owner.parent !== parentFilter) continue
      const job = active.get(view.id)
      records.push(job ? toView(job.lifecycle.snapshot()) : view)
    }
    records.sort((left, right) => {
      if (right.startedAt !== left.startedAt) return right.startedAt - left.startedAt
      if (left.id < right.id) return -1
      return left.id > right.id ? 1 : 0
    })
    return records
  }

  const snapshot: Effect.Effect<WorkSnapshot, WorkFailure> = loadSessionRecords.pipe(
    Effect.map(cached => ({
      records: projectRecords(cached.views.values()),
      unavailable: cached.unavailable,
      agentsBlocked: state.exhausted,
    })),
    Effect.mapError(toFailure)
  )

  const snapshotForParent = (parent: AttemptId): Effect.Effect<WorkSnapshot, WorkFailure> =>
    loadSessionRecords.pipe(
      Effect.map(cached => ({
        records: projectRecords(cached.views.values(), parent),
        unavailable: [],
        agentsBlocked: state.exhausted,
      })),
      Effect.mapError(toFailure)
    )

  const hasActive: Effect.Effect<boolean> = Effect.sync(() => {
    for (const job of active.values()) {
      if (job.lifecycle.isActive()) return true
    }
    return false
  })

  const readLive = (): ReadonlyMap<AttemptId, ChildLive> => {
    if (liveCacheVersion === liveVersion) return liveCache
    const next = new Map<AttemptId, ChildLive>()
    for (const [id, job] of active) {
      if (job.live === undefined || !job.lifecycle.isActive()) continue
      const awaitingSettlement = job.lifecycle.hasExited() || job.lifecycle.hasResult()
      next.set(id, awaitingSettlement ? { turns: job.live.turns } : job.live)
    }
    liveCache = next
    liveCacheVersion = liveVersion
    return liveCache
  }

  const readQuiet = (): ReadonlyMap<AttemptId, number> => {
    if (quietCacheVersion === quietVersion) return quietCache
    const next = new Map<AttemptId, number>()
    for (const [id, job] of active) {
      if (job.quietSince === undefined || !job.lifecycle.isActive()) continue
      next.set(id, job.quietSince)
    }
    quietCache = next
    quietCacheVersion = quietVersion
    return quietCache
  }

  const viewState = (): WorkViewState => ({
    live: readLive(),
    quiet: readQuiet(),
    liveVersion,
    quietVersion,
  })

  const liveAttempts = Effect.sync(readLive)

  const quietAttempts = Effect.sync(readQuiet)

  const quietDetails = (id: AttemptId): Effect.Effect<QuietSnapshot | undefined> =>
    Effect.suspend(() => {
      const job = active.get(id)
      if (job === undefined || !job.lifecycle.isActive() || job.quietSnapshot === undefined)
        return Effect.undefined
      return job.quietSnapshot()
    })

  const prepareQuietObservation = Effect.fnUntraced(function* (
    id: AttemptId,
    command: string,
    cwd: string
  ) {
    const [stdoutStamp, stderrStamp] = yield* Effect.all(
      [statRegularFile(store.logPath(id, 'stdout')), statRegularFile(store.logPath(id, 'stderr'))],
      { concurrency: 'unbounded' }
    )
    const excludedKeys = new Set<string>()
    if (stdoutStamp !== undefined) excludedKeys.add(`${stdoutStamp.dev}:${stdoutStamp.ino}`)
    if (stderrStamp !== undefined) excludedKeys.add(`${stderrStamp.dev}:${stderrStamp.ino}`)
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
        fs.stat(store.logPath(id, stream)).pipe(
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
    const { attemptId: id } = job.lifecycle.token
    const { taskId } = job.task
    const activityTracker = makeActivityTracker()
    const fileTracker = makeOutputFileTracker(prep)
    let known: readonly ProcessObservation[] = job.lifecycle.knownProcesses()
    let lastStdSize = 0
    const sampleFamily = (): Effect.Effect<ProcessFamilyInspection | undefined> =>
      inspectFamily(
        {
          pid: job.lifecycle.pid(),
          root: job.lifecycle.rootProcess(),
          known: known.length > 0 ? known : job.lifecycle.knownProcesses(),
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
    job.quietSnapshot = () =>
      Effect.gen(function* () {
        if (!job.lifecycle.isActive()) return undefined
        const activity = activityTracker.snapshot()
        const outputFiles = yield* readOutputFileTails(fileTracker.recentFiles())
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
          const [stattedCandidates, stattedTracked] = yield* Effect.all(
            [
              filteredCandidates.length === 0
                ? Effect.succeed([])
                : Effect.forEach(
                    filteredCandidates,
                    path => statRegularFile(path).pipe(Effect.map(stamp => ({ path, stamp }))),
                    { concurrency: 4 }
                  ),
              filteredTracked.length === 0
                ? Effect.succeed([])
                : Effect.forEach(
                    filteredTracked,
                    path => statRegularFile(path).pipe(Effect.map(stamp => ({ path, stamp }))),
                    { concurrency: 4 }
                  ),
            ],
            { concurrency: 'unbounded' }
          )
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
      active: () => job.lifecycle.isActive(),
      quietAfterMs,
      activity: activityTracker,
      onQuiet: since => {
        if (job.quietSince !== since) {
          job.quietSince = since
          bumpQuiet()
        }
        onQuiet({ kind: 'quiet', id, taskId, since })
      },
      onResumed: () => {
        if (job.quietSince !== undefined) {
          job.quietSince = undefined
          bumpQuiet()
        }
        onQuiet({ kind: 'resumed', id })
      },
    })
  }

  const dispatch: Effect.Effect<DispatchConfig, WorkFailure> = readDispatch.pipe(
    Effect.provideService(FileSystem.FileSystem, fs),
    Effect.mapError(toFailure)
  )

  const startProcess = (request: ProcessStartRequest): Effect.Effect<AttemptView, WorkFailure> => {
    if (!request.command.trim())
      return Effect.fail(new WorkError({ message: 'command is required' }))
    if (
      remote !== undefined &&
      request.cwd !== undefined &&
      !isWithin(ownerCwd, resolve(ownerCwd, request.cwd))
    )
      return Effect.fail(
        new WorkError({
          message: `In orb mode work processes run on the orb inside ${ownerCwd}; the command was not started.`,
        })
      )
    return start({ kind: 'process', ...request }, undefined).pipe(Effect.mapError(toFailure))
  }

  const startAgent = (request: AgentStartRequest): Effect.Effect<AttemptView, WorkFailure> =>
    delegate(request, undefined)

  const delegate = Effect.fnUntraced(function* (
    request: AgentStartRequest,
    parent: Job | undefined
  ): Effect.fn.Return<AttemptView, WorkFailure> {
    if (request.skill !== undefined && !request.skill.trim())
      return yield* new WorkError({ message: 'skill needs a skill name' })
    if (request.skill === undefined && !request.prompt.trim())
      return yield* new WorkError({ message: 'prompt is required' })
    if (parent !== undefined) {
      if (request.coordinate === true || request.cwd !== undefined)
        return yield* new WorkError({
          message: 'You cannot set cwd or coordinate for these agents',
        })
      if (parent.access !== 'write' && request.access === 'write')
        return yield* new WorkError({
          message: 'Read-only agents can delegate only read-only work',
        })
    }
    if (
      remote !== undefined &&
      request.cwd !== undefined &&
      !isWithin(remote.checkout, yield* resolveCwd(request.cwd))
    )
      return yield* new WorkError({
        message: `In orb mode delegated agents work in the orb's checkout ${remote.checkout}; another checkout does not exist there.`,
      })
    const selection = yield* resolveDispatch(request).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.mapError(toFailure)
    )
    return yield* start({ kind: 'agent', ...request, selection }, parent)
  }, Effect.mapError(toFailure))

  const cancel = Effect.fnUntraced(
    function* (id: AttemptId, reason?: string): Effect.fn.Return<AttemptView, WorkFailure> {
      const job = active.get(id)
      if (!job)
        return yield* new WorkError({
          message: 'This conversation cannot stop that run. Use inspect instead.',
        })
      yield* Deferred.await(job.prepared)
      if (job.lifecycle.isTerminal()) return yield* Deferred.await(job.settled)
      return yield* cancelJob(job, reason ?? 'cancelled')
    },
    Effect.uninterruptible,
    Effect.mapError(toFailure)
  )

  const inspectRecord = Effect.fnUntraced(function* (
    record: AttemptRecord
  ): Effect.fn.Return<AttemptDescription, WorkFailure> {
    const needsArtifact =
      record.completedAt !== undefined &&
      record.artifactAtCompletion !== undefined &&
      !record.artifactAtCompletion.unavailable &&
      !record.artifactAtCompletion.untracked
    const current = needsArtifact ? yield* artifactState(record.cwd) : undefined
    const staleArtifact = changedArtifact(record.artifactAtCompletion, current)
    const streams: readonly LogRequest['stream'][] =
      record.kind === 'agent' ? ['result', 'stderr'] : ['stdout', 'stderr']
    const rawLogs = yield* store.readLogs(
      record.id,
      streams.map(stream => ({ stream, limit: 6000 }))
    )
    const logs = streams.flatMap((stream, index) => {
      const log = rawLogs[index]
      return log === undefined
        ? []
        : [
            {
              ...log,
              stream,
              text: log.text === undefined ? undefined : compactText(log.text),
            },
          ]
    })
    return {
      ...toView(record),
      staleArtifact,
      logs,
    }
  }, Effect.mapError(toFailure))

  const inspect = Effect.fnUntraced(function* (
    id: AttemptId
  ): Effect.fn.Return<AttemptDescription, WorkFailure> {
    const record = yield* recordFor(id)
    return yield* inspectRecord(record)
  }, Effect.mapError(toFailure))

  const readLog = (request: LogRequest): Effect.Effect<LogPage, WorkFailure> =>
    recordFor(request.id).pipe(
      Effect.flatMap(() =>
        store.readLog(request.id, request.stream, request.offset, request.limit)
      ),
      Effect.mapError(toFailure)
    )

  const deliveryStatus = (
    attempts: readonly AttemptView[]
  ): Effect.Effect<WorkDeliveryStatus, WorkFailure> =>
    Effect.sync(() => ({
      eligible: attempts.filter(attempt => canDeliverUnsafe(attempt)).map(attempt => attempt.id),
      agentsBlocked: state.exhausted,
      outstanding: [...active.values()].some(
        job => job.parent === undefined && !Deferred.isDoneUnsafe(job.settled)
      ),
    }))

  const recordDeliveryFailure = Effect.fnUntraced(function* (
    id: AttemptId,
    message: string
  ): Effect.fn.Return<void, WorkFailure> {
    const job = active.get(id)
    if (job !== undefined) {
      yield* commit(job, () => job.lifecycle.transition.deliveryError(job.lifecycle.token, message))
      onChange()
      return
    }
    const record = yield* recordFor(id)
    if (record.revision >= Number.MAX_SAFE_INTEGER)
      return yield* new WorkError({ message: RUN_REVISION_LIMIT_REACHED })
    yield* saveRecord({
      ...record,
      deliveryError: message,
      revision: record.revision + 1,
    })
    onChange()
  }, Effect.mapError(toFailure))

  const interrupt = Effect.fnUntraced(function* (
    reason?: string
  ): Effect.fn.Return<void, WorkFailure> {
    const stopReason = reason ?? 'interrupted'
    const previous = yield* admissionLock.withPermit(
      Effect.sync(() => {
        state.generation = asGenerationId(randomUUID())
        state.stopReason = stopReason
        return [...active.keys()]
      })
    )
    yield* cancelMany(previous, stopReason)
  }, Effect.mapError(toFailure))

  const exhaust: WorkOwnerService['exhaust'] = Effect.fnUntraced(function* (
    except?: AttemptId
  ): Effect.fn.Return<void, WorkFailure> {
    const targets = yield* admissionLock.withPermit(
      Effect.sync(() => {
        state.exhausted = true
        state.exhaustions += 1
        if (except !== undefined) quotaReporters.add(except)
        return [...active.values()]
          .filter(
            job =>
              job.kind === 'agent' &&
              job.lifecycle.token.attemptId !== except &&
              !quotaReporters.has(job.lifecycle.token.attemptId)
          )
          .map(job => job.lifecycle.token.attemptId)
      })
    )
    onExhaust()
    yield* cancelMany(targets, 'subscription exhausted')
  }, Effect.mapError(toFailure))

  const exhaustions = Effect.sync(() => state.exhaustions)

  const recover = (since: number): Effect.Effect<boolean> =>
    admissionLock.withPermit(
      Effect.sync(() => {
        if (state.exhaustions === since) state.exhausted = false
        return !state.exhausted
      })
    )

  const close = Effect.fnUntraced(function* (reason?: string): Effect.fn.Return<void, WorkFailure> {
    const stopReason = reason ?? 'session ended'
    yield* admissionLock.withPermit(
      Effect.sync(() => {
        state.closed = true
        state.generation = asGenerationId(randomUUID())
        state.stopReason = stopReason
      })
    )
    yield* cancelMany([...active.keys()], stopReason)
  }, Effect.mapError(toFailure))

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

  const start = Effect.fnUntraced(
    function* (
      request: StartRequest & { readonly selection?: DispatchProfile },
      parent: Job | undefined
    ): Effect.fn.Return<AttemptView, WorkFailure> {
      const reservation = yield* reserve(request.taskId, request.kind, parent)
      let grant: WorkspaceGrant | undefined
      let createdRecord: AttemptRecord | undefined
      let installed = false
      const result = yield* Effect.gen(function* () {
        const requestedCwd = parent === undefined ? yield* resolveCwd(request.cwd) : undefined
        const id = asAttemptId(randomUUID())
        const execution = {
          sessionId: reservation.sessionId,
          taskKey: workspaceTaskKey(parent, reservation.task.taskId),
          attemptId: id,
          generation: reservation.generation,
          logs: store.plannedLogPath(id, 'stdout'),
        }
        const pinned =
          remote !== undefined && request.kind === 'agent' && request.access === 'write'
            ? yield* remote.children.fork(id).pipe(
                Effect.mapError(
                  error =>
                    new WorkError({
                      message: `The writing agent did not start: it starts from the committed HEAD of this conversation's orb, and ${error.message}`,
                      cause: error,
                    })
                )
              )
            : undefined
        const admission = yield* Effect.gen(function* () {
          const allocated = yield* workspace.attachment.authorize(
            admissionOf(request, parent, requestedCwd, execution, pinned)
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
        }).pipe(Effect.mapError(toFailure), Effect.ensuring(pinned?.unpin ?? Effect.void))
        if (admission.kind === 'handoff') {
          const switchRequest = workspace.requestHandoff(admission.handoff)
          return yield* new WorkHandoffRequired({
            message: `Dev must switch checkouts first: ${admission.handoff.reason}. No work started. ${
              switchRequest === 'requested'
                ? `${SWITCH_REQUESTED} Then check the request still applies there before retrying.`
                : switchNotRequested(switchRequest)
            }`,
          })
        }
        const { grant: selected } = admission
        grant = selected
        const { cwd } = selected
        const artifactAtStart = yield* readArtifactStateForStart(cwd)
        yield* assertPrepared(
          reservation.sessionId,
          reservation.generation,
          reservation.task,
          request.kind
        )
        const record = yield* store.create(id, {
          kind: request.kind,
          cwd,
          controllerPid: process.pid,
          workflowTaskId: grant.taskId,
          workspaceId: grant.workspaceId,
          workspaceUseId: grant.useId,
          workspaceAcquisitionId: grant.acquisitionId,
          ...(grant.origin === 'managed' ? { worktreePath: grant.checkout } : {}),
          owner: {
            sessionId: reservation.sessionId,
            taskId: reservation.task.taskId,
            generation: reservation.generation,
            ...(parent === undefined ? {} : { parent: parent.lifecycle.token.attemptId }),
          },
          ...(request.kind === 'agent'
            ? {
                access: request.access,
                selection: request.selection,
                ...(request.coordinate === true ? { coordinator: true } : {}),
              }
            : {}),
          artifactAtStart,
        })
        createdRecord = record
        rememberRecord(record)
        yield* assertPrepared(
          reservation.sessionId,
          reservation.generation,
          reservation.task,
          request.kind
        )
        const settled = yield* Deferred.make<AttemptView>()
        const prepared = yield* Deferred.make<void>()
        const events = yield* Queue.unbounded<ProcessEvent>()
        const job: Job = {
          lifecycle: makeAttemptLifecycle(record),
          kind: request.kind,
          cwd,
          task: reservation.task,
          scopeKey: scopeKey(reservation.task),
          access: record.access,
          coordinator: record.coordinator === true,
          prepared,
          settled,
          events,
          saveLock: Semaphore.makeUnsafe(1),
          lastProgressPersistedAt: 0,
          executionReleased: false,
          workspace: grant,
          workspaceLaunch: 'identity-unrecorded',
          ...(parent === undefined ? {} : { parent }),
          pendingRequests: 0,
          undelivered: new Map(),
          leaves: new Set(),
          orbWriter: pinned !== undefined,
        }
        yield* admissionLock.withPermit(
          Effect.try({
            try: () => {
              assertPreparedUnsafe(
                reservation.sessionId,
                reservation.generation,
                reservation.task,
                request.kind
              )
              addActive(record.id, job)
              parent?.leaves.add(job)
              installed = true
              latest.set(scopeKey(reservation.task), record.id)
            },
            catch: cause => new WorkError({ message: errorText(cause), cause }),
          })
        )
        yield* launch(job, request, cwd, reservation.generation).pipe(
          Effect.ensuring(Deferred.succeed(prepared, undefined))
        )
        return toView(job.lifecycle.snapshot())
      }).pipe(
        Effect.tapError(error => {
          const selected = grant
          const created = createdRecord
          const stopReason = launchCancelledReason(error)
          const settleRecord =
            !installed && created !== undefined
              ? Clock.currentTimeMillis.pipe(
                  Effect.flatMap(completedAt =>
                    saveRecord({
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
            !installed && selected !== undefined
              ? workspace.attachment
                  .reportExecution(selected, {
                    kind: 'launch-failed',
                    reason: 'Permission ended before a process started',
                  })
                  .pipe(Effect.mapError(toFailure))
              : Effect.void
          return settleRecord.pipe(Effect.andThen(reportFailed))
        }),
        Effect.ensuring(Effect.sync(() => reservations.delete(scopeKey(reservation.task))))
      )
      return result
    },
    Effect.uninterruptible,
    Effect.mapError(toFailure)
  )

  const reserve = (
    taskId: string,
    kind: WorkKind,
    parent: Job | undefined
  ): Effect.Effect<
    { readonly generation: GenerationId; readonly sessionId: SessionId; readonly task: TaskScope },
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
          const task: TaskScope = {
            parent: parent?.lifecycle.token.attemptId,
            taskId: asTaskId(requiredString(taskId, 'taskId')),
          }
          if (parent !== undefined) assertCoordinatingUnsafe(parent)
          if (reservations.has(scopeKey(task)) || hasActiveTaskUnsafe(task))
            throw new Error(TASK_ID_ALREADY_ACTIVE)
          reservations.add(scopeKey(task))
          return { generation: state.generation, sessionId: ownerSessionId, task }
        },
        catch: cause => new WorkError({ message: errorText(cause), cause }),
      })
    )

  const assertPrepared = (
    sessionId: SessionId,
    generation: GenerationId,
    task: TaskScope,
    kind: WorkKind,
    except?: AttemptId
  ): Effect.Effect<void, WorkFailure> =>
    admissionLock.withPermit(
      Effect.try({
        try: () => assertPreparedUnsafe(sessionId, generation, task, kind, except),
        catch: cause => new WorkError({ message: errorText(cause), cause }),
      })
    )

  const hasActiveTaskUnsafe = (task: TaskScope, except?: AttemptId): boolean => {
    const bucket = activeByScope.get(scopeKey(task))
    if (bucket === undefined || bucket.size === 0) return false
    if (except === undefined) return true
    return bucket.size > 1 || !bucket.has(except)
  }

  const isCoordinatingUnsafe = (job: Job): boolean => {
    const { token } = job.lifecycle
    return (
      job.coordinator &&
      !state.closed &&
      active.get(token.attemptId) === job &&
      job.lifecycle.isActive() &&
      !job.lifecycle.hasExited() &&
      !job.lifecycle.hasResult() &&
      !job.lifecycle.cancelRequested() &&
      token.generation === state.generation
    )
  }

  const assertCoordinatingUnsafe = (job: Job): void => {
    if (!isCoordinatingUnsafe(job))
      throw new Error('This run cannot delegate or is no longer active')
  }

  const routeLeaf = (job: Job): void => {
    const { parent } = job
    if (parent === undefined || !parent.leaves.delete(job)) return
    if (!isCoordinatingUnsafe(parent)) return
    const view = toView(job.lifecycle.snapshot())
    parent.undelivered.set(view.id, view)
    const wake = parent.agent?.wake
    if (wake !== undefined) Queue.offerUnsafe(wake, undefined)
  }

  const cancelLeaves = (job: Job, reason: string): Effect.Effect<void, never> =>
    Effect.suspend(() =>
      cancelMany(
        [...job.leaves]
          .map(leaf => leaf.lifecycle.token.attemptId)
          .filter(id => !quotaReporters.has(id)),
        reason
      )
    ).pipe(Effect.ignore)

  const scoped = (job: Job): WorkActions => {
    const coordinator = job.lifecycle.token.attemptId
    const refused = new WorkError({ message: 'You did not start that run' })
    const owned = <A>(
      id: AttemptId,
      use: (record: AttemptRecord) => Effect.Effect<A, WorkFailure>,
      refusal = refused
    ) =>
      recordFor(id).pipe(
        Effect.mapError(() => refusal),
        Effect.flatMap(record =>
          record.owner.parent === coordinator ? use(record) : Effect.fail(refusal)
        )
      )
    return {
      snapshot: snapshotForParent(coordinator),
      dispatch,
      startAgent: request => delegate(request, job),
      cancel: id => owned(id, () => cancel(id, STOPPED_BY_STARTING_AGENT)),
      inspect: id => owned(id, record => inspectRecord(record), unavailableAttempt()),
      readLog: request =>
        owned(
          request.id,
          () =>
            store
              .readLog(request.id, request.stream, request.offset, request.limit)
              .pipe(Effect.mapError(toFailure)),
          unavailableAttempt()
        ),
      interrupt: reason => cancelLeaves(job, reason ?? STOPPED_BY_STARTING_AGENT),
    }
  }

  const makeCoordinatorLink = (
    job: Job,
    wake: Queue.Queue<void, WorkError>,
    signal: AbortSignal
  ): CoordinatorLink => {
    const onAbort = () => {
      Queue.failCauseUnsafe(wake, Cause.fail(new WorkError({ message: RUN_CANCELLED })))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    if (signal.aborted) onAbort()
    const pendingFor = (delivered?: ReadonlySet<AttemptId>) =>
      Effect.gen(function* () {
        const live = job.leaves.size + job.pendingRequests
        const alreadyDelivered: AttemptId[] = []
        const toInspect: AttemptView[] = []
        for (const view of job.undelivered.values()) {
          if (delivered !== undefined && delivered.has(view.id)) alreadyDelivered.push(view.id)
          else toInspect.push(view)
        }
        const outcomes = yield* Effect.forEach(
          toInspect,
          view =>
            inspect(view.id).pipe(
              Effect.map(description => ({
                outcome: outcomeView(description),
                facts: factsOf(description),
              })),
              Effect.orElseSucceed(() => ({ outcome: outcomeView(view), facts: factsOf(view) }))
            ),
          { concurrency: 'unbounded' }
        )
        return {
          live,
          outcomes,
          ...(alreadyDelivered.length === 0 ? {} : { alreadyDelivered }),
        }
      })
    return {
      request: input =>
        Effect.gen(function* () {
          const reply = yield* Deferred.make<WorkResult, WorkError>()
          yield* Effect.uninterruptible(
            Effect.gen(function* () {
              if (state.closed) return yield* new WorkError({ message: BACKGROUND_WORK_CLOSED })
              job.pendingRequests += 1
              yield* Effect.forkIn(scope)(
                Effect.exit(
                  Effect.gen(function* () {
                    yield* Effect.try({
                      try: () => assertCoordinatingUnsafe(job),
                      catch: toFailure,
                    })
                    const decoded = yield* decodeCoordinatorWorkInput(input)
                    return yield* executeWork(scoped(job), decoded)
                  }).pipe(
                    Effect.mapError(cause =>
                      cause instanceof WorkError
                        ? cause
                        : new WorkError({ message: errorText(cause) })
                    )
                  )
                ).pipe(
                  Effect.ensuring(
                    Effect.sync(() => {
                      job.pendingRequests -= 1
                      if (
                        job.pendingRequests === 0 &&
                        job.leaves.size === 0 &&
                        isCoordinatingUnsafe(job)
                      )
                        Queue.offerUnsafe(wake, undefined)
                    })
                  ),
                  Effect.flatMap(exit => Deferred.done(reply, exit))
                )
              )
            })
          )
          return yield* Deferred.await(reply)
        }),
      pending: pendingFor(),
      pendingFor,
      pendingStatus: Effect.sync(() => ({
        live: job.leaves.size + job.pendingRequests,
        undelivered: job.undelivered.size,
      })),
      acknowledge: attempts =>
        Effect.sync(() => {
          for (const id of attempts) job.undelivered.delete(id)
        }),
      wake: Queue.take(wake),
    }
  }

  const checkJobWorkspace =
    (job: Job) =>
    (operation: ChildWorkspaceOperation): Effect.Effect<void, WorkspaceError> => {
      const { token } = job.lifecycle
      return Effect.gen(function* () {
        if (operation !== 'read' && job.workspace.access !== 'write')
          return yield* new WorkspaceError({
            outcome: 'blocked',
            message: 'Checkout permissions do not allow that operation',
          })
        yield* workspace.lifecycle.validate(job.workspace)
        yield* Effect.try({
          try: () =>
            assertPreparedUnsafe(
              token.sessionId,
              token.generation,
              job.task,
              job.kind,
              token.attemptId
            ),
          catch: cause => new WorkspaceError({ outcome: 'blocked', message: errorText(cause) }),
        })
        if (typeof operation !== 'string') {
          const reserved = yield* workspace.attachment.authorize({
            kind: 'foreign-write',
            cwd: operation.checkout,
            caller: job.workspace,
          })
          if (reserved.kind !== 'ready')
            return yield* new WorkspaceError({
              outcome: 'blocked',
              message: 'No permission to write in the other checkout',
            })
        }
      })
    }

  const ensureJobBrowser = (job: Job): Effect.Effect<void, BrowserOwnerError> => {
    const { token } = job.lifecycle
    return Effect.gen(function* () {
      const webBrowserOwner = yield* Effect.promise(() => import('./web-browser-client.ts'))
      const toBrowserError = (cause: unknown): BrowserOwnerError =>
        cause instanceof webBrowserOwner.BrowserOwnerError
          ? cause
          : new webBrowserOwner.BrowserOwnerError({
              reason: 'bootstrap',
              message: errorText(cause),
            })
      yield* workspace.lifecycle.validate(job.workspace).pipe(Effect.mapError(toBrowserError))
      yield* withPreparedPermit(
        token.sessionId,
        token.generation,
        job.task,
        job.kind,
        token.attemptId,
        Effect.void
      ).pipe(Effect.mapError(toBrowserError))
      browserOwner ??= webBrowserOwner.makeOwnerBootstrap({
        dataHome,
        ...(options.browserOwnerEntry === undefined ? {} : { entry: options.browserOwnerEntry }),
      })
      yield* browserOwner.ensure
    })
  }

  const launchStopReasonUnsafe = (
    generation: GenerationId,
    task: TaskScope,
    kind: WorkKind
  ): string | undefined => {
    if (state.closed) return state.stopReason ?? 'session ended'
    if (generation !== state.generation) return state.stopReason ?? 'interrupted'
    if (kind === 'agent' && state.exhausted) return 'subscription exhausted'
    if (task.parent !== undefined) {
      const parent = active.get(task.parent)
      if (parent === undefined) return 'delegating agent stopped'
      if (!isCoordinatingUnsafe(parent)) {
        const parentReason = parent.lifecycle.cancelReason()
        if (parentReason !== undefined) return `delegating agent stopped: ${parentReason}`
        if (parent.lifecycle.hasExited()) return 'delegating agent exited'
        if (parent.lifecycle.error() !== undefined) return 'delegating agent failed'
        return 'delegating agent stopped'
      }
    }
    return undefined
  }

  const assertPreparedUnsafe = (
    sessionId: SessionId,
    generation: GenerationId,
    task: TaskScope,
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
        sessionId === ownerSessionId ? launchStopReasonUnsafe(generation, task, kind) : undefined
      if (stopReason !== undefined)
        throw new LaunchCancelledError('Launch no longer allowed; no work started', stopReason)
      throw new Error('Launch no longer allowed; no work started')
    }
    if (hasActiveTaskUnsafe(task, except)) throw new Error(TASK_ID_ALREADY_ACTIVE)
    if (task.parent !== undefined) {
      const parent = active.get(task.parent)
      if (parent === undefined)
        throw new LaunchCancelledError(
          'The agent that requested this run has stopped',
          'delegating agent stopped'
        )
      if (!isCoordinatingUnsafe(parent))
        throw new LaunchCancelledError(
          'This run cannot delegate or is no longer active',
          launchStopReasonUnsafe(generation, task, kind) ?? 'delegating agent stopped'
        )
    }
  }

  const withPreparedPermit = <A, R = never>(
    sessionId: SessionId,
    generation: GenerationId,
    task: TaskScope,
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
    outcome: LifecycleTransition
  ): Effect.fn.Return<LifecycleTransition, WorkFailure> {
    if (outcome.changed) {
      yield* saveRecord(outcome.snapshot)
      if (outcome.resultText !== undefined)
        yield* store.saveResult(outcome.snapshot.id, outcome.resultText)
    }
    return outcome
  })

  const commit = Effect.fnUntraced(function* (
    job: Job,
    transition: () => LifecycleTransition
  ): Effect.fn.Return<LifecycleTransition, WorkFailure> {
    return yield* job.saveLock.withPermit(
      Effect.gen(function* () {
        const outcome = yield* admissionLock.withPermit(
          Effect.try({
            try: () => {
              const wasActive = job.lifecycle.isActive()
              const wasAwaiting = job.lifecycle.hasExited() || job.lifecycle.hasResult()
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
    token: AttemptLifecycle['token'],
    transition: () => LifecycleTransition,
    persist = true
  ): Effect.fn.Return<LifecycleTransition | undefined, WorkFailure> {
    return yield* job.saveLock.withPermit(
      Effect.gen(function* () {
        const outcome = yield* admissionLock.withPermit(
          Effect.suspend(() => {
            if (
              state.closed ||
              state.generation !== token.generation ||
              !job.lifecycle.isActive() ||
              job.lifecycle.hasResult()
            )
              return Effect.undefined
            return Effect.try({
              try: () => {
                const wasActive = job.lifecycle.isActive()
                const wasAwaiting = job.lifecycle.hasExited() || job.lifecycle.hasResult()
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
        job.lifecycle.transition.persistenceError(job.lifecycle.token, errorText(cause))
      })
    )

  const commitBestEffort = Effect.fnUntraced(function* (
    job: Job,
    transition: () => LifecycleTransition
  ): Effect.fn.Return<LifecycleTransition, WorkFailure> {
    const result = yield* Effect.result(commit(job, transition))
    if (Result.isSuccess(result)) return result.success
    if (!(result.failure instanceof WorkPersistenceError)) return yield* result.failure
    yield* notePersistenceFailure(job, result.failure)
    return {
      accepted: true,
      changed: true,
      snapshot: job.lifecycle.snapshot(),
      state: job.lifecycle.state(),
    }
  })

  const settle = (job: Job): Effect.Effect<void, never> =>
    Effect.suspend(() => {
      routeLeaf(job)
      return Deferred.succeed(job.settled, toView(job.lifecycle.snapshot()))
    }).pipe(
      Effect.andThen(job.agent?.wake === undefined ? Effect.void : Queue.shutdown(job.agent.wake)),
      Effect.ignore,
      Effect.andThen(Effect.sync(onChange))
    )

  const commitCurrentBestEffort = Effect.fnUntraced(function* (
    job: Job,
    token: AttemptLifecycle['token'],
    transition: () => LifecycleTransition,
    persist = true
  ): Effect.fn.Return<LifecycleTransition | undefined, WorkFailure> {
    const result = yield* Effect.result(commitCurrent(job, token, transition, persist))
    if (Result.isSuccess(result)) return result.success
    if (!(result.failure instanceof WorkPersistenceError)) return yield* result.failure
    yield* notePersistenceFailure(job, result.failure)
    return {
      accepted: true,
      changed: true,
      snapshot: job.lifecycle.snapshot(),
      state: job.lifecycle.state(),
    }
  })

  const resolveCwd = (cwd: string | undefined): Effect.Effect<string, WorkFailure> =>
    fs
      .realPath(resolve(ownerCwd, cwd ?? ownerCwd))
      .pipe(Effect.mapError(cause => new WorkError({ message: errorText(cause), cause })))

  const launchAgent = Effect.fnUntraced(function* (
    job: Job,
    request: Extract<StartRequest, { readonly kind: 'agent' }> & {
      readonly selection?: DispatchProfile
    },
    cwd: string,
    generation: GenerationId
  ): Effect.fn.Return<void, WorkFailure> {
    const { token } = job.lifecycle
    const record = job.lifecycle.snapshot()
    yield* reportWorkspace(job, {
      kind: 'launch-intent',
      execution: {
        sessionId: record.owner.sessionId,
        taskKey: workspaceTaskKey(job.parent, record.owner.taskId),
        attemptId: record.id,
        generation: record.owner.generation,
        logs: store.logPath(record.id, 'stdout'),
      },
    })
    const openedLogs = yield* Effect.try({
      try: () =>
        openAgentLogStreams(store.logPath(record.id, 'stdout'), store.logPath(record.id, 'stderr')),
      catch: cause => new WorkError({ message: errorText(cause), cause }),
    })
    const abortScope = yield* Scope.make()
    const signal = yield* Effect.abortSignal.pipe(Scope.provide(abortScope))
    const abort = Scope.close(abortScope, Exit.void)
    const tracker = makeChildProcessTracker()
    const wake = record.coordinator === true ? yield* Queue.sliding<void, WorkError>(1) : undefined
    job.agent = { abort, tracker, wake, closeLogs: openedLogs.close }
    yield* commit(job, () =>
      job.lifecycle.transition.start(token, job.orbWriter ? { status: 'requested' } : undefined)
    )
    yield* withPreparedPermit(
      token.sessionId,
      generation,
      scopeOf(record),
      request.kind,
      record.id,
      Effect.void
    )
    yield* reportWorkspace(job, { kind: 'started', inProcess: true })
    job.workspaceLaunch = 'identity-recorded'
    const startChild = (
      orb: OrbReader | undefined,
      onStarted?: () => void
    ): Effect.Effect<void, WorkFailure> =>
      withPreparedPermit(
        token.sessionId,
        generation,
        scopeOf(record),
        request.kind,
        record.id,
        Effect.gen(function* () {
          job.executionReleased = true
          const coordinator =
            wake === undefined ? undefined : makeCoordinatorLink(job, wake, signal)
          const agentRequest = {
            dataHome,
            cwd,
            profile,
            sessionDir: join(dataHome, 'child-sessions'),
            access: request.access,
            prompt: request.prompt,
            ...(request.skill === undefined ? {} : { skill: request.skill }),
            ...(record.coordinator === true ? { coordinate: true } : {}),
            owner: record.owner,
            workspace: job.workspace,
            authorityRoot: workspace.lifecycle.root,
            ...(orb === undefined ? {} : { orb }),
            model: request.selection?.model,
            effort: request.selection?.effort,
          }
          const emit = (message: ChildMessage): void => {
            Queue.offerUnsafe(job.events, { type: 'message', message })
          }
          const runFiber = yield* Effect.forkIn(scope)(
            runPiChild(agentRequest, emit, {
              host: options.host,
              signal,
              checkWorkspace: checkJobWorkspace(job),
              ensureBrowserOwner: ensureJobBrowser(job),
              coordinator,
              logs: openedLogs.sink,
              processes: tracker,
            }).pipe(
              Effect.provideService(FileSystem.FileSystem, fs),
              Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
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
          if (job.agent !== undefined) job.agent.runFiber = runFiber
          onStarted?.()
        })
      )
    if (!job.orbWriter) yield* startChild(readerOf(job))
    yield* withPreparedPermit(
      token.sessionId,
      generation,
      scopeOf(record),
      request.kind,
      record.id,
      Effect.gen(function* () {
        yield* Effect.forkIn(scope)(waitForOwnedExit(job))
        if (job.orbWriter)
          job.provisioning = yield* Effect.forkIn(scope)(provisionChild(job, startChild))
      })
    )
    onChange()
  })

  const launch = Effect.fnUntraced(
    function* (
      job: Job,
      request: StartRequest & { readonly selection?: DispatchProfile },
      cwd: string,
      generation: GenerationId
    ): Effect.fn.Return<void, WorkFailure, Scope.Scope> {
      if (request.kind === 'agent') return yield* launchAgent(job, request, cwd, generation)
      const { token } = job.lifecycle
      const record = job.lifecycle.snapshot()
      yield* reportWorkspace(job, {
        kind: 'launch-intent',
        execution: {
          sessionId: record.owner.sessionId,
          taskKey: workspaceTaskKey(job.parent, record.owner.taskId),
          attemptId: record.id,
          generation: record.owner.generation,
          logs: store.logPath(record.id, 'stdout'),
        },
      })
      const child = yield* withPreparedPermit(
        token.sessionId,
        generation,
        scopeOf(record),
        request.kind,
        record.id,
        Effect.gen(function* () {
          const [stdout, stderr] = yield* Effect.all(
            [
              openLog(() => store.logPath(record.id, 'stdout')),
              openLog(() => store.logPath(record.id, 'stderr')),
            ],
            { concurrency: 1 }
          )
          return yield* Effect.try({
            try: () => {
              const spawned = spawn(
                '/bin/bash',
                [
                  '-c',
                  processGateScript,
                  'dev-work-process',
                  remote === undefined
                    ? request.command
                    : remote.shellCommand(request.command, cwd),
                ],
                {
                  cwd,
                  detached: true,
                  env: {
                    ...process.env,
                    DEV_DATA_HOME: dataHome,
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
      yield* commit(job, () => job.lifecycle.transition.spawn(token, childPid))
      yield* withPreparedPermit(
        token.sessionId,
        generation,
        scopeOf(record),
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
      yield* commit(job, () => job.lifecycle.transition.processes(token, known))
      const processIdentity = yield* decodeWorkspaceProcess(root).pipe(Effect.mapError(toFailure))
      yield* reportWorkspace(job, { kind: 'spawned', process: processIdentity })
      job.workspaceLaunch = 'identity-recorded'
      yield* reportWorkspace(job, { kind: 'started' })
      const quietPrep = yield* prepareQuietObservation(record.id, request.command, cwd)
      if (job.gate !== undefined) {
        yield* withPreparedPermit(
          token.sessionId,
          generation,
          scopeOf(record),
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
      yield* withPreparedPermit(
        token.sessionId,
        generation,
        scopeOf(record),
        request.kind,
        record.id,
        Effect.gen(function* () {
          yield* Effect.forkIn(scope)(waitForOwnedExit(job))
          yield* Effect.forkIn(scope)(watchJobQuiet(job, quietPrep))
        })
      )
      onChange()
    },
    (effect, job) => effect.pipe(Effect.catch(error => failLaunch(job, error))),
    Effect.scoped
  )

  const readerOf = (job: Job): OrbReader | undefined => {
    if (remote === undefined) return undefined
    const coordinator = job.parent?.childOrb
    if (coordinator === undefined) return remote.reader
    const { record: _record, ...reader } = coordinator.handle
    return reader
  }

  const provisionChild = (
    job: Job,
    startChild: (orb: OrbReader, onStarted: () => void) => Effect.Effect<void, WorkFailure>
  ): Effect.Effect<void> => {
    const { token } = job.lifecycle
    const reportOrb = (orb: AttemptOrb): Effect.Effect<void> =>
      commitBestEffort(job, () => job.lifecycle.transition.orb(token, orb)).pipe(
        Effect.andThen(Effect.sync(onChange)),
        Effect.ignore
      )
    let childStarted = false
    return Effect.gen(function* () {
      if (remote === undefined) return
      const orb = yield* remote.children.provision({
        attempt: token.attemptId,
        worktree: job.cwd,
        report: reportOrb,
        adopt: provisioned => {
          job.childOrb = provisioned
        },
      })
      const provisioned = yield* commitBestEffort(job, () =>
        job.lifecycle.transition.provisioned(token, {
          ...job.lifecycle.snapshot().orb,
          status: 'ACTIVE',
        })
      )
      onChange()
      if (provisioned.accepted) {
        yield* startChild(orb.handle, () => {
          childStarted = true
        })
      }
    }).pipe(
      Effect.catch(error =>
        commitBestEffort(job, () =>
          job.lifecycle.transition.processError(
            token,
            `The delegated agent's orb could not be created: ${errorText(error)}`
          )
        ).pipe(Effect.andThen(Effect.sync(onChange)), Effect.ignore)
      ),
      Effect.ensuring(
        Effect.sync(() => {
          if (!childStarted) Queue.offerUnsafe(job.events, { type: 'agent-done' })
        })
      )
    )
  }

  const endOrb = (job: Job): Effect.Effect<void> =>
    Effect.suspend(() => {
      if (!job.orbWriter) return Effect.void
      if (job.orbEnded !== undefined) return Deferred.await(job.orbEnded)
      const ended = Deferred.makeUnsafe<void>()
      job.orbEnded = ended
      const { token } = job.lifecycle
      return Effect.gen(function* () {
        yield* cancelLeaves(job, 'delegating agent ended')
        yield* Effect.forEach([...job.leaves], leaf => Deferred.await(leaf.settled), {
          discard: true,
          concurrency: 1,
        })
        if (job.provisioning !== undefined) yield* Fiber.interrupt(job.provisioning)
        if (job.agent?.runFiber !== undefined) yield* Fiber.interrupt(job.agent.runFiber)
        const orb = job.childOrb
        if (orb === undefined) return
        const result = yield* orb.end({ returned: job.orbReturn, into: job.parent?.childOrb })
        yield* commitBestEffort(job, () =>
          job.lifecycle.transition.orb(token, {
            ...job.lifecycle.snapshot().orb,
            status: result.status,
            report: result.report,
          })
        ).pipe(Effect.ignore)
        onChange()
      }).pipe(Effect.ensuring(Deferred.succeed(ended, undefined)))
    })

  const failLaunch = Effect.fnUntraced(function* (
    job: Job,
    cause: unknown
  ): Effect.fn.Return<never, WorkFailure> {
    const { token } = job.lifecycle
    if (!job.executionReleased) {
      const { gate } = job
      job.gate = undefined
      yield* Effect.sync(() => abortChild(job.child, gate))
      if (job.agent !== undefined) {
        job.agent.tracker.stopNew()
        yield* job.agent.abort
        yield* job.agent.closeLogs.pipe(Effect.timeoutOption(Duration.millis(500)))
      }
      yield* Effect.ignore(
        settleUnrecordedLaunch(
          job,
          `The launch failed before user code was released: ${errorText(cause)}`
        )
      )
    }

    const stopReason = launchCancelledReason(cause)
    if (stopReason === undefined)
      yield* commitBestEffort(job, () =>
        job.lifecycle.transition.processError(token, errorText(cause))
      )
    if (job.lifecycle.isActive()) {
      if (job.kind === 'agent') {
        if (job.executionReleased) {
          yield* cancelJob(job, stopReason ?? 'launch failed').pipe(
            Effect.catch(error => failObservation(job, error))
          )
        } else {
          if (stopReason !== undefined) {
            const requestedAt = yield* Clock.currentTimeMillis
            yield* commitBestEffort(job, () =>
              job.lifecycle.transition.cancel(token, requestedAt, stopReason)
            )
          }
          yield* commitBestEffort(job, () => job.lifecycle.transition.finishRun(token))
          yield* finish(job).pipe(Effect.catch(error => failObservation(job, error)))
        }
      } else if (job.child === undefined || job.child.pid === undefined) {
        if (stopReason !== undefined) {
          const requestedAt = yield* Clock.currentTimeMillis
          yield* commitBestEffort(job, () =>
            job.lifecycle.transition.cancel(token, requestedAt, stopReason)
          )
        }
        yield* commitBestEffort(job, () => job.lifecycle.transition.exit(token, null, null))
        yield* finish(job).pipe(Effect.catch(error => failObservation(job, error)))
      } else {
        yield* Effect.scoped(
          Effect.gen(function* () {
            const observationScope = yield* Effect.scope
            yield* cancelJob(
              job,
              stopReason ?? 'launch failed',
              Effect.forkIn(observationScope)(waitForOwnedExit(job)).pipe(Effect.asVoid)
            )
          })
        ).pipe(Effect.catch(error => failObservation(job, error)))
      }
    }
    return yield* new WorkError({ message: errorText(cause), cause })
  })

  const childMessage = Effect.fnUntraced(
    function* (job: Job, message: ChildMessage): Effect.fn.Return<void, WorkFailure> {
      const { token } = job.lifecycle
      if (
        !job.lifecycle.isActive() ||
        job.lifecycle.hasResult() ||
        token.generation !== state.generation
      )
        return
      if (message.type === 'activity') {
        const nextLive: ChildLive = {
          turns: message.turns,
          ...(message.activity === undefined ? {} : { activity: message.activity }),
        }
        if (!sameLive(job.live, nextLive)) {
          job.live = nextLive
          bumpLive()
          onLive()
        }
        return
      }
      if (message.type === 'ready' || message.type === 'progress') {
        const now = yield* Clock.currentTimeMillis
        const shouldPersist =
          message.type === 'ready' ||
          now - job.lastProgressPersistedAt >= PROGRESS_PERSIST_INTERVAL_MS
        const outcome = yield* commitCurrentBestEffort(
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
          onChange()
        }
      } else {
        const outcome = yield* commitCurrentBestEffort(job, token, () =>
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
        if (message.orbReturn !== undefined) job.orbReturn = message.orbReturn
        if (message.error !== undefined)
          yield* Effect.forkIn(scope)(cancelLeaves(job, 'delegating agent failed'))
        if (outcome.accepted && (outcome.quotaExhausted || quotaExhausted(message.error))) {
          quotaReporters.add(token.attemptId)
          yield* Effect.forkIn(scope)(Effect.ignore(exhaust(token.attemptId)))
        }
        onChange()
      }
    },
    (effect, job) =>
      effect.pipe(
        Effect.catch(error =>
          Effect.gen(function* () {
            const { token } = job.lifecycle
            const message = errorText(error)
            const outcome = yield* commitCurrentBestEffort(job, token, () =>
              job.lifecycle.transition.persistenceError(token, message)
            )
            if (outcome !== undefined)
              yield* Effect.forkIn(scope)(
                Effect.ignore(cancelJob(job, 'agent message persistence failed'))
              )
          })
        )
      )
  )

  const EXIT_POLL_STEPS_MS = [15, 25, 50, 100, 200, 500] as const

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
              yield* commitBestEffort(job, () =>
                job.lifecycle.transition.processError(token, event.message)
              )
            else if (event.type === 'agent-done')
              yield* commitBestEffort(job, () => job.lifecycle.transition.finishRun(token))
            if (job.lifecycle.hasExited())
              yield* Effect.forkIn(scope)(cancelLeaves(job, 'delegating agent exited'))
            return
          }
          const pending = yield* Queue.poll(job.events)
          if (Option.isSome(pending)) {
            const event = pending.value
            if (event.type === 'message') yield* childMessage(job, event.message)
            else if (event.type === 'error')
              yield* commitBestEffort(job, () =>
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
            : (yield* commitBestEffort(job, () => job.lifecycle.transition.processes(token, known)))
                .changed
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
            yield* reportWorkspace(job, { kind: 'observed', processes: encoded })
            job.observedProcesses = signature
          }
          const waitingChanged = job.lifecycle.isWaiting()
            ? false
            : (yield* commitBestEffort(job, () => job.lifecycle.transition.waiting(token))).changed
          if (observedChanged || waitingChanged) onChange()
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
              yield* commitBestEffort(job, () =>
                job.lifecycle.transition.processError(token, event.message)
              )
            else if (event.type === 'exit')
              yield* commitBestEffort(job, () =>
                job.lifecycle.transition.exit(token, event.code, event.signal)
              )
            else if (event.type === 'close' || job.lifecycle.pid() === undefined) {
              yield* commitBestEffort(job, () => job.lifecycle.transition.exit(token, null, null))
            }
            return
          }
          const pending = yield* Queue.poll(job.events)
          if (Option.isSome(pending)) {
            const event = pending.value
            if (event.type === 'error')
              yield* commitBestEffort(job, () =>
                job.lifecycle.transition.processError(token, event.message)
              )
            return
          }
          yield* settleUnrecordedLaunch(
            job,
            'The launch failed before user code was released'
          ).pipe(Effect.retry(transientRetry))
          const family = yield* observeFamily(
            {
              pid: job.lifecycle.pid(),
              root: job.lifecycle.rootProcess(),
              known: job.lifecycle.knownProcesses(),
              reported: job.observedProcesses,
            },
            {
              rootExited: hasProcessExitEvidence(job),
              report: processes => reportWorkspace(job, { kind: 'observed', processes }),
            }
          )
          job.observedProcesses = family.reported
          const { known } = family
          const observedChanged = job.lifecycle.sameProcesses(known)
            ? false
            : (yield* commitBestEffort(job, () => job.lifecycle.transition.processes(token, known)))
                .changed
          if (known.length === 0) {
            yield* finish(job)
            return
          }
          const waitingChanged = job.lifecycle.isWaiting()
            ? false
            : (yield* commitBestEffort(job, () => job.lifecycle.transition.waiting(token))).changed
          if (observedChanged || waitingChanged) onChange()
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

  const failObservation = Effect.fnUntraced(function* (
    job: Job,
    cause: unknown
  ): Effect.fn.Return<void, never> {
    const { token } = job.lifecycle
    yield* endOrb(job)
    if (job.agent !== undefined)
      yield* job.agent.closeLogs.pipe(Effect.timeoutOption(Duration.millis(500)))
    yield* reportWorkspace(job, { kind: 'unknown', reason: errorText(cause) }).pipe(
      Effect.catch(error =>
        Effect.sync(() => {
          process.stderr.write(`Checkout uncertainty could not be recorded: ${errorText(error)}\n`)
        })
      )
    )
    if (job.lifecycle.isTerminal()) {
      if (cause instanceof WorkPersistenceError) yield* notePersistenceFailure(job, cause)
      removeActive(token.attemptId)
      yield* Queue.shutdown(job.events).pipe(Effect.ignore)
      yield* settle(job)
      return
    }
    if (job.lifecycle.isUnknown()) {
      removeActive(token.attemptId)
      yield* Queue.shutdown(job.events).pipe(Effect.ignore)
      yield* settle(job)
      return
    }
    const outcome = yield* Effect.result(
      commit(job, () =>
        job.lifecycle.transition.unknown(token, `Process exit not confirmed: ${errorText(cause)}`)
      )
    )
    if (Result.isFailure(outcome)) yield* notePersistenceFailure(job, outcome.failure)
    removeActive(token.attemptId)
    yield* Queue.shutdown(job.events).pipe(Effect.ignore)
    yield* settle(job)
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
        yield* endOrb(job)
        let cleanupError: string | undefined
        const observation = yield* Effect.result(
          reportWorkspace(job, finalWorkspaceFact(job)).pipe(Effect.retry(transientRetry))
        )
        if (Result.isFailure(observation)) cleanupError = errorText(observation.failure)

        const completedAt = yield* Clock.currentTimeMillis
        const artifactAtCompletion = yield* artifactState(record.cwd)
        const changedDuringRun = changedArtifact(record.artifactAtStart, artifactAtCompletion)
        const saved = yield* Effect.result(
          commit(job, () =>
            job.lifecycle.transition.complete(token, {
              artifactAtCompletion,
              changedDuringRun,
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
          yield* settle(job)
          return
        }
        yield* Queue.shutdown(job.events).pipe(Effect.ignore)
        yield* Effect.sync(() => {
          routeLeaf(job)
          removeActive(saved.success.snapshot.id)
          const completed = toView(job.lifecycle.snapshot())
          if (job.parent === undefined && canDeliverUnsafe(completed)) onOutcome(completed)
        }).pipe(Effect.ensuring(settle(job)))
      })
    )
    Deferred.doneUnsafe(done, exit)
    return yield* exit
  })

  const canDeliverUnsafe = (attempt: AttemptView): boolean =>
    !state.closed &&
    attempt.owner.sessionId === ownerSessionId &&
    attempt.completedAt !== undefined &&
    attempt.owner.generation === state.generation &&
    latest.get(scopeKey(scopeOf(attempt))) === attempt.id

  const cancelJob = (
    job: Job,
    reason: string,
    afterCancelRecorded?: Effect.Effect<void>
  ): Effect.Effect<AttemptView, WorkFailure> =>
    Effect.all(
      [
        terminate(job, reason, afterCancelRecorded),
        cancelLeaves(job, `delegating agent stopped: ${reason}`),
      ],
      {
        concurrency: 'unbounded',
      }
    ).pipe(Effect.map(([view]) => view))

  const terminateAgent = Effect.fnUntraced(function* (
    job: Job,
    reason: string,
    afterCancelRecorded?: Effect.Effect<void>
  ): Effect.fn.Return<AttemptView, WorkFailure> {
    const { token } = job.lifecycle
    const requestedAt = yield* Clock.currentTimeMillis
    const requested = yield* commitBestEffort(job, () =>
      job.lifecycle.transition.cancel(token, requestedAt, reason)
    )
    if (!requested.accepted || !job.lifecycle.isActive()) return yield* Deferred.await(job.settled)
    if (afterCancelRecorded !== undefined) yield* afterCancelRecorded
    const { agent } = job
    if (agent === undefined) {
      yield* failObservation(job, new Error('Stop requested during startup; exit unknown'))
      return yield* Deferred.await(job.settled)
    }
    agent.tracker.stopNew()
    if (job.provisioning !== undefined) yield* Fiber.interrupt(job.provisioning)
    yield* agent.abort
    let observationError: string | undefined
    const termFailure = yield* agent.tracker.signalAll('SIGTERM')
    if (termFailure !== undefined) {
      observationError = `Cancellation; ${termFailure}`
      yield* commitBestEffort(job, () => job.lifecycle.transition.cleanupError(token, termFailure))
    }
    if (job.lifecycle.isActive())
      yield* Deferred.await(job.settled).pipe(Effect.timeoutOption('2 seconds'))
    if (job.lifecycle.isActive()) {
      const killFailure = yield* agent.tracker.signalAll('SIGKILL')
      if (killFailure !== undefined) {
        observationError = `${observationError ?? 'Cancellation'}; ${killFailure}`
        yield* commitBestEffort(job, () =>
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
    afterCancelRecorded?: Effect.Effect<void>
  ): Effect.fn.Return<AttemptView, WorkFailure> {
    if (job.kind === 'agent') return yield* terminateAgent(job, reason, afterCancelRecorded)
    const { token } = job.lifecycle
    const requestedAt = yield* Clock.currentTimeMillis
    const requested = yield* commitBestEffort(job, () =>
      job.lifecycle.transition.cancel(token, requestedAt, reason)
    )
    if (!requested.accepted || !job.lifecycle.isActive()) return yield* Deferred.await(job.settled)
    if (afterCancelRecorded !== undefined) yield* afterCancelRecorded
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
      const group = yield* Effect.result(signalOwnedGroup(job, 'SIGTERM'))
      if (Result.isFailure(group))
        observationError = `${observationError}; process-group signal failed: ${errorText(group.failure)}`
    }

    const term = yield* Effect.result(signalOwnedProcesses(known, 'SIGTERM'))
    if (initialChanged)
      yield* commitBestEffort(job, () => job.lifecycle.transition.processes(token, known))
    if (Result.isFailure(term))
      observationError = `${observationError ?? 'Cancellation'} signal failed: ${errorText(term.failure)}`
    else if (term.success !== undefined) {
      const message = term.success
      observationError = `${observationError ?? 'Cancellation'}; ${message}`
      yield* commitBestEffort(job, () => job.lifecycle.transition.cleanupError(token, message))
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
        const group = yield* Effect.result(signalOwnedGroup(job, 'SIGKILL'))
        if (Result.isFailure(group))
          observationError = `${observationError ?? 'Cancellation'} process-group SIGKILL failed: ${errorText(group.failure)}`
      }
      if (known.length > 0 || Result.isFailure(remainingFamily)) {
        const kill = yield* Effect.result(signalOwnedProcesses(known, 'SIGKILL'))
        if (remainingChanged)
          yield* commitBestEffort(job, () => job.lifecycle.transition.processes(token, known))
        if (Result.isFailure(kill))
          observationError = `${observationError ?? 'Cancellation'} SIGKILL failed: ${errorText(kill.failure)}`
        else if (kill.success !== undefined) {
          const message = kill.success
          observationError = `${observationError ?? 'Cancellation'}; ${message}`
          yield* commitBestEffort(job, () => job.lifecycle.transition.cleanupError(token, message))
        }
        if (job.lifecycle.isActive())
          yield* Deferred.await(job.settled).pipe(Effect.timeoutOption('2 seconds'))
      } else if (remainingChanged) {
        yield* commitBestEffort(job, () => job.lifecycle.transition.processes(token, known))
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
            yield* commitBestEffort(job, () => job.lifecycle.transition.processes(token, known))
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

  const reportWorkspace = (
    job: Job,
    fact: WorkspaceExecutionFact
  ): Effect.Effect<void, WorkFailure> => {
    if (job.workspaceLaunch === 'settled') return Effect.void
    return workspace.attachment.reportExecution(job.workspace, fact).pipe(
      Effect.mapError(toFailure),
      Effect.flatMap(({ warning }) =>
        warning === undefined
          ? Effect.void
          : commitBestEffort(job, () =>
              job.lifecycle.transition.gateReleaseWarning(job.lifecycle.token, warning)
            ).pipe(Effect.asVoid)
      )
    )
  }

  const recordFor = (id: AttemptId): Effect.Effect<AttemptRecord, WorkFailure> => {
    const job = active.get(id)
    if (job) return Effect.succeed(job.lifecycle.snapshot())
    return store.read(id).pipe(
      Effect.catchIf(isRecordUnavailable, () => Effect.fail(unavailableAttempt())),
      Effect.filterOrFail(record => record.owner.sessionId === ownerSessionId, unavailableAttempt),
      Effect.mapError(toFailure)
    )
  }

  return WorkOwner.of({
    snapshot,
    hasActive,
    live: liveAttempts,
    quiet: quietAttempts,
    viewState,
    quietDetails,
    dispatch,
    startProcess,
    startAgent,
    cancel,
    inspect,
    readLog,
    deliveryStatus,
    recordDeliveryFailure,
    interrupt,
    exhaust,
    exhaustions,
    recover,
    close,
  })
})
