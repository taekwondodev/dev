import * as NodeChildProcessSpawner from '@effect/platform-node/NodeChildProcessSpawner'
import * as NodeFileSystem from '@effect/platform-node/NodeFileSystem'
import * as NodePath from '@effect/platform-node/NodePath'
import * as Clock from 'effect/Clock'
import * as Context from 'effect/Context'
import * as Deferred from 'effect/Deferred'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import * as Queue from 'effect/Queue'
import * as Result from 'effect/Result'
import * as Semaphore from 'effect/Semaphore'
import * as Schema from 'effect/Schema'
import type * as Scope from 'effect/Scope'
import { createHash, randomUUID } from 'node:crypto'
import { fork, spawn, type ChildProcess } from 'node:child_process'
import { closeSync, createWriteStream, existsSync, openSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { Writable } from 'node:stream'
import {
  WorkDispatchError,
  WorkError,
  WorkHandoffRequired,
  WorkPersistenceError,
  WorkProtocolError,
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
  type WorkSnapshot,
} from './work-domain.ts'
import {
  makeAttemptLifecycle,
  ownedProcesses,
  type AttemptLifecycle,
  type LifecycleTransition,
  type ProcessObservation,
  RUN_REVISION_LIMIT_REACHED,
} from './work-lifecycle.ts'
import { withCompileCache } from './compile-cache.ts'
import { runtimeEntryUrl } from './installation-root.ts'
import { withNativeAddon } from './native.ts'
import { quotaExhausted, readDispatch, resolveDispatch } from './work-dispatch.ts'
import { compactText, isRecordUnavailable, WorkStore } from './work-store.ts'
import {
  executeWork,
  factsOf,
  outcomeView,
  unavailableAttempt,
  type WorkActions,
} from './work-actions.ts'
import {
  ChildMessageSchema,
  CoordinatorWorkInputSchema,
  decodeWorkInput,
  isCoordinationMessage,
  parseChildMessage,
  type ControllerWorkMessage,
  type CoordinationMessage,
} from './work-protocol.ts'
import { globalPiAgentDir } from './preferences.ts'
import {
  processGate,
  processGateScript,
  observeFamily,
  processTable,
  rootIdentityReused,
  transientRetry,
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
import { makeOwnerBootstrap } from './web-browser-owner.ts'
import { errorText } from './error-text.ts'
import { QUIET_AFTER_MS, watchQuiet, type QuietChange } from './work-quiet.ts'

type ProcessEvent =
  | { readonly type: 'message'; readonly raw: unknown }
  | { readonly type: 'exit'; readonly code: number | null; readonly signal: NodeJS.Signals | null }
  | { readonly type: 'error'; readonly message: string }
  | { readonly type: 'close'; readonly code: number | null; readonly signal: NodeJS.Signals | null }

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
  gate?: Writable
  executionReleased: boolean
  readonly workspace: WorkspaceGrant
  observedProcesses?: string
  workspaceLaunch: 'identity-unrecorded' | 'identity-recorded' | 'settled'
  readonly parent?: Job
  readonly inbox?: Queue.Queue<CoordinationRequest>
  pendingRequests: number
  readonly undelivered: Map<AttemptId, AttemptView>
  readonly leaves: Set<Job>
  readonly orbWriter: boolean
  provisioning?: Fiber.Fiber<void>
  childOrb?: ChildOrb
  orbReturn?: OrbReturn
  orbEnded?: Deferred.Deferred<void>
  finishing?: Deferred.Deferred<void>
  live?: ChildLive
  quietSince?: number
  closed?: boolean
  logsFlushed?: Promise<void>
}

type CoordinationRequest = Exclude<CoordinationMessage, { readonly type: 'work-outcomes-ack' }>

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

const attachChildListeners = (job: Job, spawned: ChildProcess, isAgent: boolean): void => {
  spawned.once('exit', (code, signal) => {
    Queue.offerUnsafe(job.events, { type: 'exit', code, signal })
  })
  spawned.once('error', cause => {
    Queue.offerUnsafe(job.events, { type: 'error', message: cause.message })
  })
  spawned.once('close', (code, signal) => {
    Queue.offerUnsafe(job.events, { type: 'close', code, signal })
  })
  if (isAgent) {
    spawned.on('message', raw => {
      Queue.offerUnsafe(job.events, { type: 'message', raw })
    })
  }
}

interface WorkOwnerOptions {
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
  readonly childEntry?: URL
  readonly piRelease?: string
  readonly browserOwnerEntry?: URL
  readonly remote?: WorkRemote
}

const STANDBY_ENV_IGNORED = new Set([
  'DEV_NATIVE_ADDON',
  'NODE_COMPILE_CACHE',
  'DEV_COMPILE_CACHE_INHERITED',
  'DEV_WORK_STANDBY',
])
const MAX_STANDBY_BUFFER = 64 * 1024

const compareStrings = (left: string, right: string): number => {
  if (left < right) return -1
  return left > right ? 1 : 0
}

const envSignature = (env: NodeJS.ProcessEnv): string =>
  Object.entries(env)
    .filter(([key, value]) => value !== undefined && !STANDBY_ENV_IGNORED.has(key))
    .toSorted(([left], [right]) => compareStrings(left, right))
    .map(([key, value]) => `${key}=${value ?? ''}`)
    .join('\0')

const waitStreamClosed = (stream: ReturnType<typeof createWriteStream>): Promise<void> =>
  new Promise(done => {
    if (stream.closed || stream.destroyed) {
      done()
      return
    }
    stream.once('close', () => done())
    stream.once('error', () => done())
  })

const PI_CHILD_ENTRY = runtimeEntryUrl('pi-child')

const toFailure = (cause: unknown): WorkFailure => {
  if (
    cause instanceof WorkError ||
    cause instanceof WorkHandoffRequired ||
    cause instanceof WorkDispatchError ||
    cause instanceof WorkPersistenceError ||
    cause instanceof WorkProtocolError ||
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

const viewOf = (record: AttemptRecord): AttemptView => ({
  ...structuredClone(record),
  ...(worktreeReminder(record) === undefined ? {} : { worktree: worktreeReminder(record) }),
})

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
      for (const item of items.toReversed()) {
        try {
          process.kill(item.pid, signal)
        } catch (cause) {
          if (!(cause instanceof Error) || !('code' in cause) || cause.code !== 'ESRCH') throw cause
        }
      }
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

const gitArtifactEnv = (): NodeJS.ProcessEnv => ({
  ...process.env,
  GIT_OPTIONAL_LOCKS: '0',
  GIT_TERMINAL_PROMPT: '0',
  GIT_NO_LAZY_FETCH: '1',
})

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
    const finish = (effect: Effect.Effect<A, WorkError>) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resume(effect)
    }
    let child: ChildProcess
    try {
      const env = gitArtifactEnv()
      const gitArgs = ['--no-pager', '-c', 'core.hooksPath=/dev/null', '-C', cwd, ...args]
      const command =
        remote === undefined
          ? { file: 'git', args: gitArgs }
          : remote.wrap('git', gitArgs, cwd, env)
      child = spawn(command.file, command.args, { env, stdio: ['ignore', 'pipe', 'ignore'] })
    } catch (cause) {
      finish(Effect.fail(new WorkError({ message: errorText(cause), cause })))
      return
    }
    timer = setTimeout(() => {
      failed = new WorkError({ message: 'Git artifact read timed out' })
      child.kill()
    }, GIT_ARTIFACT_TIMEOUT_MS)
    timer.unref()
    child.stdout?.on('data', (chunk: Buffer | string) => {
      if (failed !== undefined) return
      const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
      bytes += buffer.byteLength
      if (bytes > GIT_ARTIFACT_MAX_BYTES) {
        failed = new WorkError({ message: 'Git artifact output exceeded limit' })
        child.kill()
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
      if (!settled) child.kill()
    })
  })

const readArtifactState = (
  cwd: string,
  remote: WorkRemote | undefined
): Effect.Effect<ArtifactState> =>
  Effect.suspend(() => {
    const chunks: Buffer[] = []
    return runGitStream(
      cwd,
      ['status', '--porcelain=v2', '--branch', '--untracked-files=normal'],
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
        for (const line of output.split('\n')) {
          if (line.length === 0) continue
          if (line.startsWith('# branch.oid ')) {
            const oid = line.slice('# branch.oid '.length).trim()
            if (oid.length > 0 && oid !== '(initial)') head = oid
            continue
          }
          if (line.startsWith('#')) continue
          if (line.startsWith('? ')) {
            untracked = true
            break
          }
          hasTrackedChanges = true
        }
        if (head === undefined) return Effect.succeed({ unavailable: true as const })
        if (untracked) return Effect.succeed({ head, trackedDigest: '', untracked: true })
        if (!hasTrackedChanges)
          return Effect.succeed({ head, trackedDigest: EMPTY_SHA256, untracked: false })
        const hash = createHash('sha256')
        const resolvedHead = head
        return runGitStream(
          cwd,
          ['diff', '--no-ext-diff', '--no-textconv', '--binary', 'HEAD', '--'],
          chunk => {
            hash.update(chunk)
          },
          () => ({
            head: resolvedHead,
            trackedDigest: hash.digest('hex'),
            untracked: false,
          }),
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

const sendIpc = (child: ChildProcess, message: object): Effect.Effect<void, WorkError> =>
  Effect.callback(resume => {
    if (!child.connected)
      return resume(Effect.fail(new WorkError({ message: 'Lost connection to the agent' })))
    child.send(message, cause =>
      resume(cause ? Effect.fail(new WorkError({ message: cause.message, cause })) : Effect.void)
    )
    return Effect.void
  })

const decodeChildMessage = Schema.decodeUnknownOption(ChildMessageSchema)

const refuseStaleRequest = (job: Job, raw: unknown): Effect.Effect<void> => {
  const request = decodeChildMessage(raw)
  const { child } = job
  if (child === undefined || Option.isNone(request) || request.value.type !== 'work-request')
    return Effect.void
  const refusal: ControllerWorkMessage = {
    type: 'work-reply',
    requestId: request.value.requestId,
    ok: false,
    error: 'This run is no longer current; the request did not run',
  }
  return Effect.ignore(sendIpc(child, refusal))
}

export class WorkOwner extends Context.Service<WorkOwner, WorkOwnerService>()(
  'dev/work/WorkOwner'
) {
  static readonly layer = (options: WorkOwnerOptions): Layer.Layer<WorkOwner, WorkSetupError> =>
    Layer.effect(
      WorkOwner,
      Effect.acquireRelease(makeWorkOwner(options), owner =>
        owner.close('session scope closed').pipe(Effect.orDie)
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
}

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

export const BACKGROUND_WORK_CLOSED = 'Background work has closed'

const SESSION_CACHE_TTL_MS = 60_000

const makeWorkOwner = Effect.fnUntraced(function* (options: WorkOwnerOptions) {
  const fs = yield* FileSystem.FileSystem
  const scope = yield* Effect.scope
  const store = yield* WorkStore
  const { remote } = options
  const artifactState = (cwd: string) =>
    readArtifactState(
      cwd,
      remote !== undefined && isWithin(remote.checkout, cwd) ? remote : undefined
    )
  let cacheEpoch = 0
  let sessionCache:
    | {
        readonly loadedAt: number
        readonly records: Map<AttemptId, AttemptRecord>
        readonly unavailable: readonly { readonly id: string; readonly error: string }[]
      }
    | undefined
  const rememberRecord = (record: AttemptRecord): void => {
    cacheEpoch += 1
    if (record.completedAt !== undefined) {
      sessionCache = undefined
      return
    }
    sessionCache?.records.set(record.id, record)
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
  const childEntry = options.childEntry ?? PI_CHILD_ENTRY
  const browserOwner = makeOwnerBootstrap({
    dataHome,
    ...(options.browserOwnerEntry === undefined ? {} : { entry: options.browserOwnerEntry }),
  })

  interface StandbyChild {
    readonly process: ChildProcess
    readonly envSignature: string
    readonly stdoutChunks: Buffer[]
    readonly stderrChunks: Buffer[]
    stdoutBytes: number
    stderrBytes: number
    readonly onExit: () => void
    readonly onError: () => void
    readonly onStdout: (chunk: Buffer) => void
    readonly onStderr: (chunk: Buffer) => void
  }

  let standby: StandbyChild | undefined

  const buildChildEnv = (): NodeJS.ProcessEnv => ({
    ...process.env,
    DEV_DATA_HOME: dataHome,
    PI_CODING_AGENT_DIR: globalPiAgentDir(),
    ...(options.piRelease !== undefined &&
    (process.env.DEV_PI_RELEASE === undefined || process.env.DEV_PI_RELEASE.length === 0)
      ? { DEV_PI_RELEASE: options.piRelease }
      : {}),
  })

  const detachStandbyListeners = (current: StandbyChild): void => {
    current.process.off('exit', current.onExit)
    current.process.off('error', current.onError)
    current.process.stdout?.off('data', current.onStdout)
    current.process.stderr?.off('data', current.onStderr)
  }

  const killStandby = (): Promise<void> => {
    const current = standby
    if (current === undefined) return Promise.resolve()
    standby = undefined
    detachStandbyListeners(current)
    current.process.on('error', () => {})
    const exited =
      current.process.exitCode !== null || current.process.signalCode !== null
        ? Promise.resolve()
        : new Promise<void>(finish => {
            const done = (): void => {
              clearTimeout(timer)
              finish()
            }
            const timer = setTimeout(done, 1000)
            timer.unref()
            current.process.once('exit', done)
          })
    try {
      current.process.stdout?.destroy()
      current.process.stderr?.destroy()
    } catch {}
    try {
      if (current.process.connected) current.process.disconnect()
    } catch {}
    const { pid } = current.process
    if (pid !== undefined) {
      try {
        process.kill(-pid, 'SIGKILL')
      } catch {
        try {
          process.kill(pid, 'SIGKILL')
        } catch {}
      }
    }
    return exited
  }

  const spawnStandby = (): void => {
    if (state.closed || state.exhausted || standby !== undefined) return
    try {
      const baseEnv = buildChildEnv()
      const signature = envSignature(baseEnv)
      const neutralCwd = existsSync(dataHome) ? dataHome : tmpdir()
      const proc = fork(childEntry, [], {
        cwd: neutralCwd,
        detached: true,
        env: withNativeAddon(withCompileCache({ ...baseEnv, DEV_WORK_STANDBY: '1' })),
        execArgv: [],
        serialization: 'advanced',
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      })
      const entry: StandbyChild = {
        process: proc,
        envSignature: signature,
        stdoutChunks: [],
        stderrChunks: [],
        stdoutBytes: 0,
        stderrBytes: 0,
        onExit: () => {
          if (standby === entry) standby = undefined
        },
        onError: () => {
          if (standby === entry) standby = undefined
        },
        onStdout: chunk => {
          if (entry.stdoutBytes + chunk.byteLength <= MAX_STANDBY_BUFFER) {
            entry.stdoutChunks.push(chunk)
            entry.stdoutBytes += chunk.byteLength
          }
        },
        onStderr: chunk => {
          if (entry.stderrBytes + chunk.byteLength <= MAX_STANDBY_BUFFER) {
            entry.stderrChunks.push(chunk)
            entry.stderrBytes += chunk.byteLength
          }
        },
      }
      proc.once('exit', entry.onExit)
      proc.once('error', entry.onError)
      proc.stdout?.on('error', () => {})
      proc.stderr?.on('error', () => {})
      proc.stdout?.on('data', entry.onStdout)
      proc.stderr?.on('data', entry.onStderr)
      standby = entry
    } catch {}
  }

  const claimStandby = (
    expectedSignature: string,
    stdoutPath: string,
    stderrPath: string
  ): { readonly child: ChildProcess; readonly logsFlushed: Promise<void> } | undefined => {
    const current = standby
    if (current === undefined) return undefined
    if (
      current.envSignature !== expectedSignature ||
      current.process.pid === undefined ||
      current.process.exitCode !== null ||
      current.process.signalCode !== null ||
      !current.process.connected
    ) {
      void killStandby()
      return undefined
    }
    standby = undefined
    detachStandbyListeners(current)
    let outFd: number | undefined
    let errFd: number | undefined
    let outStream: ReturnType<typeof createWriteStream> | undefined
    let errStream: ReturnType<typeof createWriteStream> | undefined
    try {
      outFd = openSync(stdoutPath, 'wx', 0o600)
      errFd = openSync(stderrPath, 'wx', 0o600)
      outStream = createWriteStream(stdoutPath, { fd: outFd, autoClose: true })
      outFd = undefined
      errStream = createWriteStream(stderrPath, { fd: errFd, autoClose: true })
      errFd = undefined
      outStream.on('error', () => {})
      errStream.on('error', () => {})
      for (const chunk of current.stdoutChunks) outStream.write(chunk)
      for (const chunk of current.stderrChunks) errStream.write(chunk)
      const logsFlushed = Promise.all([
        waitStreamClosed(outStream),
        waitStreamClosed(errStream),
      ]).then(() => undefined)
      const { stdout, stderr } = current.process
      if (stdout === null || stdout.readableEnded || stdout.destroyed) outStream.end()
      else stdout.pipe(outStream)
      if (stderr === null || stderr.readableEnded || stderr.destroyed) errStream.end()
      else stderr.pipe(errStream)
      return { child: current.process, logsFlushed }
    } catch (cause) {
      if (outFd !== undefined) closeSync(outFd)
      if (errFd !== undefined) closeSync(errFd)
      outStream?.destroy()
      errStream?.destroy()
      standby = current
      void killStandby()
      throw cause
    }
  }

  const snapshot: Effect.Effect<WorkSnapshot, WorkFailure> = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis
    let cached =
      sessionCache !== undefined && now - sessionCache.loadedAt < SESSION_CACHE_TTL_MS
        ? sessionCache
        : undefined
    if (cached === undefined) {
      const epochBefore = cacheEpoch
      const listed = yield* store.list
      const records = new Map<AttemptId, AttemptRecord>()
      for (const record of listed.records) {
        if (record.owner.sessionId === ownerSessionId) records.set(record.id, record)
      }
      cached = { loadedAt: now, records, unavailable: listed.unavailable }
      if (cacheEpoch === epochBefore) sessionCache = cached
    }
    const records: AttemptView[] = []
    for (const record of cached.records.values()) {
      const job = active.get(record.id)
      if (job) records.push(viewOf(job.lifecycle.snapshot()))
      else if (record.completedAt === undefined)
        records.push(
          viewOf({
            ...record,
            status: 'unknown',
            processObservation: 'Could not confirm process start or exit',
            recovery: 'Saved record does not authorize restart',
          })
        )
      else records.push(viewOf(record))
    }
    records.sort((left, right) => {
      if (right.startedAt !== left.startedAt) return right.startedAt - left.startedAt
      if (left.id < right.id) return -1
      return left.id > right.id ? 1 : 0
    })
    return { records, unavailable: cached.unavailable, agentsBlocked: state.exhausted }
  }).pipe(Effect.mapError(toFailure))

  const liveAttempts = Effect.sync(
    (): ReadonlyMap<AttemptId, ChildLive> =>
      new Map(
        [...active].flatMap(([id, job]) => {
          if (job.live === undefined || !job.lifecycle.isActive()) return []
          const awaitingSettlement = job.lifecycle.hasExited() || job.lifecycle.hasResult()
          return [[id, awaitingSettlement ? { turns: job.live.turns } : job.live] as const]
        })
      )
  )

  const quietAttempts = Effect.sync(
    (): ReadonlyMap<AttemptId, number> =>
      new Map(
        [...active].flatMap(([id, job]) =>
          job.quietSince === undefined || !job.lifecycle.isActive()
            ? []
            : [[id, job.quietSince] as const]
        )
      )
  )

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

  const watchJobQuiet = (job: Job): Effect.Effect<void> => {
    const { attemptId: id } = job.lifecycle.token
    const { taskId } = job.task
    return watchQuiet({
      size: logSize(id),
      active: () => job.lifecycle.isActive(),
      quietAfterMs,
      onQuiet: since => {
        job.quietSince = since
        onQuiet({ kind: 'quiet', id, taskId, since })
      },
      onResumed: () => {
        job.quietSince = undefined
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

  const inspect = Effect.fnUntraced(function* (
    id: AttemptId
  ): Effect.fn.Return<AttemptDescription, WorkFailure> {
    const record = yield* recordFor(id)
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
      id,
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
      ...viewOf(record),
      staleArtifact,
      logs,
    }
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
    yield* Effect.promise(() => killStandby())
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
    yield* Effect.promise(() => killStandby())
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
        const artifactAtStart = yield* artifactState(cwd)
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
        const inbox =
          record.coordinator === true ? yield* Queue.unbounded<CoordinationRequest>() : undefined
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
          ...(inbox === undefined ? {} : { inbox }),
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
              active.set(record.id, job)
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
        return viewOf(job.lifecycle.snapshot())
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
    const key = scopeKey(task)
    for (const job of active.values())
      if (job.lifecycle.token.attemptId !== except && job.scopeKey === key) return true
    return false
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
    const view = viewOf(job.lifecycle.snapshot())
    parent.undelivered.set(view.id, view)
    const wake: ControllerWorkMessage = { type: 'work-wake' }
    try {
      if (parent.child?.connected) parent.child.send(wake, () => undefined)
    } catch {}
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
    const owned = <A>(id: AttemptId, use: Effect.Effect<A, WorkFailure>, refusal = refused) =>
      recordFor(id).pipe(
        Effect.mapError(() => refusal),
        Effect.flatMap(record => (record.owner.parent === coordinator ? use : Effect.fail(refusal)))
      )
    return {
      snapshot: snapshot.pipe(
        Effect.map(current => ({
          ...current,
          unavailable: [],
          records: current.records.filter(record => record.owner.parent === coordinator),
        }))
      ),
      dispatch,
      startAgent: request => delegate(request, job),
      cancel: id => owned(id, cancel(id, STOPPED_BY_STARTING_AGENT)),
      inspect: id => owned(id, inspect(id), unavailableAttempt()),
      readLog: request => owned(request.id, readLog(request), unavailableAttempt()),
      interrupt: reason => cancelLeaves(job, reason ?? STOPPED_BY_STARTING_AGENT),
    }
  }

  const serveCoordinator = (
    job: Job,
    inbox: Queue.Queue<CoordinationRequest>
  ): Effect.Effect<void> =>
    Queue.take(inbox).pipe(
      Effect.flatMap(message =>
        Effect.forkIn(scope)(
          coordinatorRequest(job, message).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                job.pendingRequests -= 1
              })
            )
          )
        )
      ),
      Effect.forever,
      Effect.ignore
    )

  const coordinatorRequest = Effect.fnUntraced(function* (
    job: Job,
    message: CoordinationRequest
  ): Effect.fn.Return<void> {
    const { child } = job
    if (child === undefined) return
    const { requestId } = message
    const reply = (answer: ControllerWorkMessage): Effect.Effect<void> =>
      Effect.ignore(sendIpc(child, answer))
    if (message.type === 'work-idle') {
      const live = job.leaves.size
      const outcomes = yield* Effect.forEach(
        [...job.undelivered.values()],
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
      return yield* reply({ type: 'work-pending', requestId, live, outcomes })
    }
    const result = yield* Effect.result(
      Effect.gen(function* () {
        yield* Effect.try({ try: () => assertCoordinatingUnsafe(job), catch: toFailure })
        const input = yield* decodeWorkInput(CoordinatorWorkInputSchema)(message.input)
        return yield* executeWork(scoped(job), input)
      })
    )
    yield* reply(
      Result.isSuccess(result)
        ? { type: 'work-reply', requestId, ok: true, result: result.success ?? {} }
        : { type: 'work-reply', requestId, ok: false, error: errorText(result.failure) }
    )
  })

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
        const parentReason = parent.lifecycle.snapshot().cancelReason
        if (parentReason !== undefined) return `delegating agent stopped: ${parentReason}`
        if (parent.lifecycle.hasExited()) return 'delegating agent exited'
        if (parent.lifecycle.snapshot().error !== undefined) return 'delegating agent failed'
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
            try: transition,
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
              try: transition,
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
      return Deferred.succeed(job.settled, viewOf(job.lifecycle.snapshot()))
    }).pipe(
      Effect.andThen(job.inbox === undefined ? Effect.void : Queue.shutdown(job.inbox)),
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

  const launch = Effect.fnUntraced(
    function* (
      job: Job,
      request: StartRequest & { readonly selection?: DispatchProfile },
      cwd: string,
      generation: GenerationId
    ): Effect.fn.Return<void, WorkFailure, Scope.Scope> {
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
          const baseEnv = buildChildEnv()
          if (request.kind === 'agent') {
            const claimed = yield* Effect.try({
              try: () =>
                claimStandby(
                  envSignature(baseEnv),
                  store.logPath(record.id, 'stdout'),
                  store.logPath(record.id, 'stderr')
                ),
              catch: cause => new WorkError({ message: errorText(cause), cause }),
            })
            if (claimed !== undefined) {
              const { child: spawned, logsFlushed } = claimed
              job.child = spawned
              job.logsFlushed = logsFlushed
              attachChildListeners(job, spawned, true)
              return spawned
            }
          }
          const [stdout, stderr] = yield* Effect.all(
            [
              openLog(() => store.logPath(record.id, 'stdout')),
              openLog(() => store.logPath(record.id, 'stderr')),
            ],
            { concurrency: 1 }
          )
          return yield* Effect.try({
            try: () => {
              const spawnOptions = {
                cwd,
                detached: true,
                env: baseEnv,
              }
              const spawned =
                request.kind === 'agent'
                  ? fork(childEntry, [], {
                      ...spawnOptions,
                      env: withNativeAddon(withCompileCache(spawnOptions.env)),
                      execArgv: [],
                      serialization: 'advanced',
                      stdio: ['ignore', stdout, stderr, 'ipc'],
                    })
                  : spawn(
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
                        ...spawnOptions,
                        stdio: ['ignore', stdout, stderr, 'pipe'],
                      }
                    )
              job.child = spawned
              if (request.kind === 'process') job.gate = processGate(spawned)
              attachChildListeners(job, spawned, request.kind === 'agent')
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
      yield* commit(job, () =>
        job.lifecycle.transition.spawn(
          token,
          childPid,
          job.orbWriter ? { status: 'requested' } : undefined
        )
      )
      yield* withPreparedPermit(
        token.sessionId,
        generation,
        scopeOf(record),
        request.kind,
        record.id,
        Effect.void
      )
      const initialTable = yield* processTable.pipe(Effect.mapError(toFailure))
      const root = initialTable.find(item => item.pid === childPid)
      const known = ownedProcesses(initialTable, childPid, [])
      if (
        root === undefined ||
        root.birth === undefined ||
        !known.some(item => item.pid === root.pid && item.birth === root.birth)
      )
        return yield* new WorkError({
          message: 'Dev could not verify the new process; no work ran',
        })
      yield* commit(job, () => job.lifecycle.transition.processes(token, known))
      const processIdentity = yield* Schema.decodeEffect(WorkspaceProcessSchema)(root).pipe(
        Effect.mapError(toFailure)
      )
      yield* reportWorkspace(job, { kind: 'spawned', process: processIdentity })
      job.workspaceLaunch = 'identity-recorded'
      yield* reportWorkspace(job, { kind: 'started' })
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
      const startChild = (orb: OrbReader | undefined): Effect.Effect<void, WorkFailure> =>
        request.kind === 'agent'
          ? withPreparedPermit(
              token.sessionId,
              generation,
              scopeOf(record),
              request.kind,
              record.id,
              Effect.gen(function* () {
                job.executionReleased = true
                yield* sendIpc(child, {
                  type: 'start',
                  request: {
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
                  },
                })
              })
            )
          : Effect.void
      if (!job.orbWriter) yield* startChild(readerOf(job))
      yield* withPreparedPermit(
        token.sessionId,
        generation,
        scopeOf(record),
        request.kind,
        record.id,
        Effect.gen(function* () {
          yield* Effect.forkIn(scope)(waitForOwnedExit(job))
          if (request.kind === 'process') yield* Effect.forkIn(scope)(watchJobQuiet(job))
          if (job.inbox !== undefined) yield* Effect.forkIn(scope)(serveCoordinator(job, job.inbox))
          if (job.orbWriter)
            job.provisioning = yield* Effect.forkIn(scope)(provisionChild(job, startChild))
          if (request.kind === 'agent') spawnStandby()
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
    startChild: (orb: OrbReader) => Effect.Effect<void, WorkFailure>
  ): Effect.Effect<void> => {
    const { token } = job.lifecycle
    const reportOrb = (orb: AttemptOrb): Effect.Effect<void> =>
      commitBestEffort(job, () => job.lifecycle.transition.orb(token, orb)).pipe(
        Effect.andThen(Effect.sync(onChange)),
        Effect.ignore
      )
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
      if (provisioned.accepted) yield* startChild(orb.handle)
    }).pipe(
      Effect.catch(error =>
        commitBestEffort(job, () =>
          job.lifecycle.transition.processError(
            token,
            `The delegated agent's orb could not be created: ${errorText(error)}`
          )
        ).pipe(
          Effect.andThen(
            Effect.sync(() => {
              abortChild(job.child, undefined)
              onChange()
            })
          ),
          Effect.ignore
        )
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
      if (job.child === undefined || job.child.pid === undefined) {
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
    function* (job: Job, raw: unknown): Effect.fn.Return<void, WorkFailure> {
      const { token } = job.lifecycle
      if (
        !job.lifecycle.isActive() ||
        job.lifecycle.hasResult() ||
        token.generation !== state.generation
      )
        return yield* refuseStaleRequest(job, raw)
      const message = yield* parseChildMessage(raw, {
        cwd: job.cwd,
        sessionDir: join(dataHome, 'child-sessions'),
      }).pipe(Effect.mapError(toFailure))
      if (message.type === 'activity') {
        job.live = {
          turns: message.turns,
          ...(message.activity === undefined ? {} : { activity: message.activity }),
        }
        onLive()
        return
      }
      if (message.type === 'workspace-check') {
        const { child } = job
        if (child === undefined)
          return yield* new WorkError({ message: 'Dev cannot check checkout permissions' })
        yield* Effect.forkIn(scope)(
          Effect.gen(function* () {
            const checked = yield* Effect.result(
              Effect.gen(function* () {
                if (
                  message.useId !== job.workspace.useId ||
                  (message.operation !== 'read' && job.workspace.access !== 'write')
                )
                  return yield* new WorkError({
                    message: 'Checkout permissions do not allow that operation',
                  })
                yield* workspace.lifecycle.validate(job.workspace).pipe(Effect.mapError(toFailure))
                yield* withPreparedPermit(
                  token.sessionId,
                  token.generation,
                  job.task,
                  job.kind,
                  token.attemptId,
                  Effect.void
                )
                if (message.operation === 'foreign-write') {
                  if (message.checkout === undefined)
                    return yield* new WorkError({
                      message: 'No destination checkout specified',
                    })
                  const reserved = yield* workspace.attachment
                    .authorize({
                      kind: 'foreign-write',
                      cwd: message.checkout,
                      caller: job.workspace,
                    })
                    .pipe(Effect.mapError(toFailure))
                  if (reserved.kind !== 'ready')
                    return yield* new WorkError({
                      message: 'No permission to write in the other checkout',
                    })
                }
              })
            )
            yield* Effect.ignore(
              sendIpc(child, {
                type: 'workspace-checked',
                requestId: message.requestId,
                useId: job.workspace.useId,
                allowed: Result.isSuccess(checked),
                ...(Result.isFailure(checked) ? { reason: errorText(checked.failure) } : {}),
              })
            )
          })
        )
        return
      }
      if (message.type === 'browser-ensure') {
        const { child } = job
        if (child === undefined)
          return yield* new WorkError({ message: 'Shared Chrome is unavailable' })
        yield* Effect.forkIn(scope)(
          Effect.gen(function* () {
            const ensured = yield* Effect.result(
              Effect.gen(function* () {
                yield* workspace.lifecycle.validate(job.workspace).pipe(Effect.mapError(toFailure))
                yield* withPreparedPermit(
                  token.sessionId,
                  token.generation,
                  job.task,
                  job.kind,
                  token.attemptId,
                  Effect.void
                )
                yield* browserOwner.ensure.pipe(Effect.mapError(toFailure))
              })
            )
            yield* Effect.ignore(
              sendIpc(child, {
                type: 'browser-ready',
                requestId: message.requestId,
                ok: Result.isSuccess(ensured),
                ...(Result.isFailure(ensured) ? { reason: errorText(ensured.failure) } : {}),
              })
            )
          })
        )
        return
      }
      if (isCoordinationMessage(message)) {
        if (message.type === 'work-outcomes-ack')
          for (const id of message.attempts) job.undelivered.delete(id)
        else if (job.inbox === undefined) yield* coordinatorRequest(job, message)
        else {
          job.pendingRequests += 1
          Queue.offerUnsafe(job.inbox, message)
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
        const unresolved = job.pendingRequests + job.leaves.size + job.undelivered.size
        if (message.error === undefined && unresolved > 0)
          return yield* new WorkProtocolError({
            message: `Agent reported with ${unresolved} requests or results pending`,
          })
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
              error instanceof WorkProtocolError
                ? job.lifecycle.transition.rejectedMessage(token, message)
                : job.lifecycle.transition.persistenceError(token, message)
            )
            if (outcome !== undefined)
              yield* Effect.forkIn(scope)(Effect.ignore(cancelJob(job, 'invalid agent message')))
          })
        )
      )
  )

  const waitForOwnedExit = (job: Job): Effect.Effect<void, WorkFailure> => {
    const { token } = job.lifecycle
    return Effect.whileLoop({
      while: () => job.lifecycle.isActive(),
      body: () =>
        Effect.gen(function* () {
          if (!job.lifecycle.hasExited()) {
            const event = yield* Queue.take(job.events)
            if (event.type === 'message') yield* childMessage(job, event.raw)
            else if (event.type === 'error')
              yield* commitBestEffort(job, () =>
                job.lifecycle.transition.processError(token, event.message)
              )
            else if (event.type === 'exit')
              yield* commitBestEffort(job, () =>
                job.lifecycle.transition.exit(token, event.code, event.signal)
              )
            else if (event.type === 'close' || job.lifecycle.pid() === undefined) {
              if (event.type === 'close') job.closed = true
              yield* commitBestEffort(job, () => job.lifecycle.transition.exit(token, null, null))
            }
            if (job.lifecycle.hasExited())
              yield* Effect.forkIn(scope)(cancelLeaves(job, 'delegating agent exited'))
            return
          }
          const pending =
            job.kind === 'agent' && !job.closed && !job.lifecycle.hasResult()
              ? yield* Effect.timeoutOption(Queue.take(job.events), Duration.millis(200))
              : yield* Queue.poll(job.events)
          if (Option.isSome(pending)) {
            const event = pending.value
            if (event.type === 'message') yield* childMessage(job, event.raw)
            else if (event.type === 'close') job.closed = true
            else if (event.type === 'error')
              yield* commitBestEffort(job, () =>
                job.lifecycle.transition.processError(token, event.message)
              )
            return
          }
          if (job.kind === 'agent' && !job.closed && !job.lifecycle.hasResult()) job.closed = true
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
          const observed = yield* commitBestEffort(job, () =>
            job.lifecycle.transition.processes(token, known)
          )
          if (known.length === 0) {
            if (job.logsFlushed !== undefined) {
              const flushed = job.logsFlushed
              yield* Effect.promise(() => flushed).pipe(Effect.timeoutOption(Duration.millis(500)))
            }
            yield* finish(job)
            return
          }
          const waiting = yield* commitBestEffort(job, () =>
            job.lifecycle.transition.waiting(token)
          )
          if (observed.changed || waiting.changed) onChange()
          yield* Effect.sleep(Duration.millis(500))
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
    yield* reportWorkspace(job, { kind: 'unknown', reason: errorText(cause) }).pipe(
      Effect.catch(error =>
        Effect.sync(() => {
          process.stderr.write(`Checkout uncertainty could not be recorded: ${errorText(error)}\n`)
        })
      )
    )
    if (job.lifecycle.isTerminal()) {
      if (cause instanceof WorkPersistenceError) yield* notePersistenceFailure(job, cause)
      active.delete(token.attemptId)
      yield* Queue.shutdown(job.events).pipe(Effect.ignore)
      yield* settle(job)
      return
    }
    if (job.lifecycle.isUnknown()) {
      active.delete(token.attemptId)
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
    active.delete(token.attemptId)
    yield* Queue.shutdown(job.events).pipe(Effect.ignore)
    yield* settle(job)
  })

  const finish = (job: Job): Effect.Effect<void, WorkFailure> =>
    Effect.suspend(() => {
      if (job.finishing !== undefined) return Deferred.await(job.finishing)
      const finishing = Deferred.makeUnsafe<void>()
      job.finishing = finishing
      return finishOnce(job).pipe(Effect.ensuring(Deferred.succeed(finishing, undefined)))
    })

  const finishOnce = Effect.fnUntraced(function* (job: Job): Effect.fn.Return<void, WorkFailure> {
    const { token } = job.lifecycle
    if (!job.lifecycle.isActive()) return
    const record = job.lifecycle.snapshot()
    yield* endOrb(job)
    let cleanupError: string | undefined
    const observation = yield* Effect.result(
      reportWorkspace(
        job,
        job.workspaceLaunch === 'identity-recorded'
          ? {
              kind: 'quiescent',
              reason: 'The process group and tracked descendants stopped',
            }
          : { kind: 'launch-failed', reason: 'No process identity was recorded before failure' }
      ).pipe(Effect.retry(transientRetry))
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
      active.delete(saved.success.snapshot.id)
      const completed = viewOf(job.lifecycle.snapshot())
      if (job.parent === undefined && canDeliverUnsafe(completed)) onOutcome(completed)
    }).pipe(Effect.ensuring(settle(job)))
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

  const terminate = Effect.fnUntraced(function* (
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
    if (job.child === undefined) {
      yield* failObservation(job, new Error('Stop requested during startup; exit unknown'))
      return yield* Deferred.await(job.settled)
    }
    if (job.executionReleased && job.child.connected) {
      const ipc = yield* Effect.result(sendIpc(job.child, { type: 'cancel' }))
      if (Result.isFailure(ipc))
        yield* commitBestEffort(job, () =>
          job.lifecycle.transition.protocolError(
            token,
            `Could not send stop request: ${errorText(ipc.failure)}`
          )
        )
    }

    let known: readonly ProcessObservation[] = []
    let identityReused = false
    let observationError: string | undefined
    const initialTable = yield* Effect.result(processTable)
    if (Result.isSuccess(initialTable)) {
      const root = job.lifecycle.rootProcess()
      identityReused = rootIdentityReused(initialTable.success, root, hasProcessExitEvidence(job))
      if (identityReused) {
        known = []
        observationError = 'PID reused; cleanup not confirmed'
      } else {
        known = ownedProcesses(
          initialTable.success,
          job.lifecycle.pid(),
          job.lifecycle.knownProcesses(),
          root
        )
        yield* commitBestEffort(job, () => job.lifecycle.transition.processes(token, known))
      }
    } else {
      known = []
      observationError = `Cancellation process table unavailable: ${errorText(initialTable.failure)}`
      const group = yield* Effect.result(signalOwnedGroup(job, 'SIGTERM'))
      if (Result.isFailure(group))
        observationError = `${observationError}; process-group signal failed: ${errorText(group.failure)}`
    }

    const term = yield* Effect.result(signalOwnedProcesses(known, 'SIGTERM'))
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
      const remainingTable = yield* Effect.result(processTable)
      if (Result.isSuccess(remainingTable)) {
        const root = job.lifecycle.rootProcess()
        if (rootIdentityReused(remainingTable.success, root, hasProcessExitEvidence(job))) {
          identityReused = true
          known = []
          observationError = pidReuseDuringCleanupText(observationError ?? 'Cancellation')
        } else {
          known = ownedProcesses(
            remainingTable.success,
            job.lifecycle.pid(),
            job.lifecycle.knownProcesses(),
            root
          )
          yield* commitBestEffort(job, () => job.lifecycle.transition.processes(token, known))
        }
      } else {
        known = []
        observationError = `${observationError ?? 'Cancellation'} process table unavailable after SIGTERM: ${errorText(remainingTable.failure)}`
      }
      if (Result.isFailure(remainingTable)) {
        const group = yield* Effect.result(signalOwnedGroup(job, 'SIGKILL'))
        if (Result.isFailure(group))
          observationError = `${observationError ?? 'Cancellation'} process-group SIGKILL failed: ${errorText(group.failure)}`
      }
      if (known.length > 0 || Result.isFailure(remainingTable)) {
        const kill = yield* Effect.result(signalOwnedProcesses(known, 'SIGKILL'))
        if (Result.isFailure(kill))
          observationError = `${observationError ?? 'Cancellation'} SIGKILL failed: ${errorText(kill.failure)}`
        else if (kill.success !== undefined) {
          const message = kill.success
          observationError = `${observationError ?? 'Cancellation'}; ${message}`
          yield* commitBestEffort(job, () => job.lifecycle.transition.cleanupError(token, message))
        }
        if (job.lifecycle.isActive())
          yield* Deferred.await(job.settled).pipe(Effect.timeoutOption('2 seconds'))
      }
    }

    if (job.lifecycle.isActive()) {
      const finalTable = yield* Effect.result(processTable)
      if (Result.isSuccess(finalTable)) {
        const root = job.lifecycle.rootProcess()
        if (rootIdentityReused(finalTable.success, root, hasProcessExitEvidence(job))) {
          identityReused = true
          known = []
          observationError = pidReuseDuringCleanupText(observationError ?? 'Cancellation')
        } else {
          known = ownedProcesses(
            finalTable.success,
            job.lifecycle.pid(),
            job.lifecycle.knownProcesses(),
            root
          )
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
        observationError = `${observationError ?? 'Cancellation requested'} process table unavailable during final cleanup: ${errorText(finalTable.failure)}`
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
    live: liveAttempts,
    quiet: quietAttempts,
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
