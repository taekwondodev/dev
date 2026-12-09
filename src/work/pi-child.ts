import { spawn, type ChildProcess } from 'node:child_process'
import { constants as osConstants } from 'node:os'
import { isAbsolute } from 'node:path'
import type { Writable } from 'node:stream'

import * as Deferred from 'effect/Deferred'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as FileSystem from 'effect/FileSystem'
import * as Predicate from 'effect/Predicate'
import * as Result from 'effect/Result'
import * as Schema from 'effect/Schema'
import * as Scope from 'effect/Scope'
import type * as Pi from '@earendil-works/pi-coding-agent'

import {
  GenerationId,
  OrbReaderSchema,
  READ_ONLY_CHILD_TOOLS,
  SKILL_COMMAND,
  SessionId,
  TaskId,
  WorkError,
  type OrbReturn,
} from './domain.ts'
import { globalPiAgentDir, globalPiAuthPath } from '../launcher/preferences.ts'
import { authorityPaths, taskArtifactsPath } from '../workspace/authority-root.ts'
import { loadPi, type PiApi } from '../core/pi-runtime.ts'
import { acquireRuntime } from '../core/runtime-coordination.ts'
import type { ChildMessage, ChildResultMessage } from './protocol.ts'
import {
  composeResources,
  loadCatalog,
  prioritizeSkills,
  type Profile,
} from '../launcher/profiles.ts'
import { AbsolutePath, WorkspaceGrantSchema } from '../workspace/domain.ts'
import { childWorkspaceExtension, type CheckChildWorkspace } from './child-workspace.ts'
import type { AddressResolver } from '../web/network.ts'
import type { BrowserOwnerError } from '../web/browser-owner.ts'
import {
  CODEMODE_EXTENSION,
  CODEMODE_TOOL,
  ORB_EXTENSION,
  READ_URL_TOOL,
} from '../core/integrated-tools.ts'
import {
  BACKGROUND_COMPACTION_EXTENSION,
  createBackgroundCompaction,
  fenceRuntimeDisposal,
} from '../compaction/index.ts'
import { loadCodemodeOutputLimit, showingOutputLimit } from '../launcher/codemode-output-limit.ts'
import { createWebExtension, WEB_EXTENSION, type WebReader } from '../web/index.ts'
import { makeNativeWrites } from '../workspace/native-write.ts'
import { errorText, redactSecrets } from '../core/error-text.ts'
import { gitEnvironment as isolatedGitEnvironment } from '../workspace/git-env.ts'
import { gitExecutable, resolveIdentityGit } from '../workspace/git.ts'
import { initialActivity, liveLevel, makeActivitySender, reduceActivity } from './child-activity.ts'
import {
  coordinate,
  coordinatorWaitGuard,
  createCoordinatorWorkTool,
  type CoordinatorLink,
} from './child-coordination.ts'
import { RUN_CANCELLED } from './model-text.ts'
import {
  processExecGateScript,
  processGate,
  processGateScript,
  processInfo,
  processTable,
  readOwnedFamily,
  rootIdentityReused,
  type ObservedProcess,
} from '../core/process-family.ts'
import { ownedProcesses, type ProcessObservation } from './lifecycle.ts'

export class ChildError extends Schema.TaggedError<ChildError, { readonly brand: unique symbol }>()(
  'ChildError',
  {
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  }
) {}

const ACCESS_MODES = ['read-only', 'write'] as const
type AccessMode = (typeof ACCESS_MODES)[number]

const REVIEW_OPERATIONS = ['status', 'diff', 'staged-diff', 'log', 'show', 'files'] as const

const optionalText = (description: string) =>
  Schema.optionalKey(Schema.String.annotate({ description }))

const GitInspectInput = Schema.Struct({
  operation: Schema.Literals(REVIEW_OPERATIONS).annotate({
    description:
      'status; diff: unstaged, or working tree against ref; staged-diff; log; show: commit, or file as ref:path; files: tracked.',
  }),
  path: optionalText('Limit to this repository-relative path.'),
  ref: optionalText(
    'Commit, branch or range like main..HEAD. Required for show; else diff base or log start.'
  ),
  limit: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 50 })).annotate({
      description: 'Log entries, default 20.',
    })
  ),
})
const gitInspectParameters = Schema.toJsonSchemaDocument(GitInspectInput, {
  onExcessProperty: 'error',
}).schema
const decodeGitInspectInput = Schema.decodeUnknownResult(GitInspectInput)

const MAX_GIT_OUTPUT = 64 * 1024
const FILES_INSTEAD_OF_PATCH = `The patch is larger than ${MAX_GIT_OUTPUT / 1024} KB. Its changed files follow as added lines, removed lines and path. Pass path to read one file's patch.`
const CHANGED_FILE = /^(?:\d+|-)\t(?:\d+|-)\t/
const PROGRESS_INTERVAL_MS = 1000
const EXIT_DRAIN_MS = 100
const STOP_WAIT = Duration.seconds(5)
const KILL_RETRY = Duration.millis(100)
const SAFE_GIT_OPTIONS = [
  '--no-pager',
  '--no-optional-locks',
  '-c',
  'core.hooksPath=/dev/null',
  '-c',
  'core.fsmonitor=false',
  '-c',
  'advice.graftFileDeprecated=false',
  '-c',
  'diff.external=',
  '-c',
  'credential.helper=',
  '-c',
  'protocol.allow=never',
] as const

const OwnerAttemptId = Schema.NonEmptyString.pipe(Schema.brand('dev/child/AttemptId'))

export const ChildRequestEnvelope = Schema.Struct({
  dataHome: AbsolutePath,
  cwd: AbsolutePath,
  profile: Schema.NonEmptyString,
  sessionDir: AbsolutePath,
  access: Schema.Literals(ACCESS_MODES),
  workspace: WorkspaceGrantSchema,
  authorityRoot: AbsolutePath,
  prompt: Schema.String,
  skill: Schema.optional(Schema.NonEmptyString),
  coordinate: Schema.optional(Schema.Boolean),
  owner: Schema.Struct({
    sessionId: SessionId,
    taskId: TaskId,
    attemptId: OwnerAttemptId,
    generation: GenerationId,
  }),
  model: Schema.optional(Schema.NonEmptyString),
  effort: Schema.optional(Schema.NonEmptyString),
  orb: Schema.optional(OrbReaderSchema),
})

export type ChildRequest = typeof ChildRequestEnvelope.Type

export interface LoadedPiInfo {
  readonly api: PiApi
  readonly packageInfo: {
    readonly root: string
    readonly version: string
  }
}

export interface AgentHost {
  readonly pi?: LoadedPiInfo
  readonly modelRuntime?: Pi.ModelRuntime
  readonly providerExtensions?: (childRuntime: Pi.ExtensionRuntime) => readonly Pi.Extension[]
  readonly profile?: Profile
  readonly codemode?: {
    readonly showingOutputLimit: (codemode: Pi.ExtensionFactory) => Pi.ExtensionFactory
    readonly codemodeOutputLimit: Pi.ExtensionFactory
  }
  readonly resolveAddress?: AddressResolver
  readonly createModelRuntime?: (
    pi: LoadedPiInfo,
    request: ChildRequest
  ) => Effect.Effect<Pi.ModelRuntime, ChildError>
  readonly installationPath?: (request: ChildRequest) => string
}

export interface ChildLogSink {
  readonly writeStdout: (chunk: Buffer | string) => void
  readonly writeStderr: (chunk: Buffer | string) => void
}

export interface ChildProcessSnapshot {
  readonly processes: readonly ProcessObservation[]
  readonly identityReused: boolean
}

export interface ChildProcessTracker {
  readonly operations: Pi.BashOperations
  readonly runGit: (
    cwd: string,
    args: readonly string[],
    signal: AbortSignal | undefined,
    logs?: ChildLogSink,
    git?: GitRunner
  ) => Effect.Effect<GitResult>
  readonly snapshot: Effect.Effect<ChildProcessSnapshot, WorkError>
  readonly signalAll: (signal: 'SIGTERM' | 'SIGKILL') => Effect.Effect<string | undefined>
  readonly stopNew: () => void
  readonly awaitLaunches: Effect.Effect<void>
}

export interface ChildRunOptions {
  readonly host?: AgentHost
  readonly signal?: AbortSignal
  readonly checkWorkspace: CheckChildWorkspace
  readonly ensureBrowserOwner: Effect.Effect<void, BrowserOwnerError>
  readonly coordinator?: CoordinatorLink
  readonly logs?: ChildLogSink
  readonly processes?: ChildProcessTracker
}

interface Resources {
  readonly skillPaths: readonly string[]
  readonly provenance: readonly {
    readonly source: string
    readonly path: string
    readonly precedence: number
  }[]
  readonly guidance: string
  readonly soulPath: string
}

type SessionMessage = Pi.AgentSession['messages'][number]
type AssistantMessage = Extract<SessionMessage, { role: 'assistant' }>
type ContextUsage = ReturnType<Pi.AgentSession['getContextUsage']>

interface Telemetry {
  readonly usage?: {
    readonly input: number
    readonly output: number
    readonly cacheRead: number
    readonly cacheWrite: number
    readonly total: number
    readonly cost: number
    readonly userMessages: number
    readonly assistantMessages: number
    readonly toolCalls: number
    readonly toolResults: number
  }
  readonly context?: ContextUsage
}

interface ResourceContext {
  readonly packageVersion: string
  readonly cwd: string
  readonly access: AccessMode
  readonly profile: string
  readonly resources: Resources['provenance']
  readonly invokedSkill?: { readonly name: string; readonly path: string }
  readonly tools: readonly string[]
}

type ChildEmitter = (message: ChildMessage) => void

interface InitialPrompt {
  readonly text: string
  readonly skill?: Pi.Skill
}

interface ChildState {
  request?: ChildRequest
  session?: Pi.AgentSession
  runtime?: Pi.AgentSessionRuntime
  managed: boolean
  telemetry?: Telemetry
  model?: string
  effort?: Pi.AgentSession['thinkingLevel']
  sessionFile?: string
  shutdownError?: ChildError
  abortPromise?: Promise<void>
  orbReturn?: OrbReturn
}

interface GitCapture {
  readonly chunks: Buffer[]
  bytes: number
  truncated: boolean
}

export interface GitCommand {
  readonly file: string
  readonly args: readonly string[]
  readonly env: NodeJS.ProcessEnv
}

export type GitRunner = (
  args: readonly string[],
  env: Readonly<Record<string, string>>
) => GitCommand

interface GitRequest {
  readonly args: readonly string[]
  readonly changedFiles?: readonly string[]
}

interface GitResult {
  readonly error?: unknown
  readonly stdout: string
  readonly stderr: string
  readonly truncated: boolean
}

interface SessionOutcome {
  readonly text: string
  readonly error?: string
}

interface ShellExit {
  readonly code: number | null
  readonly signal: NodeJS.Signals | null
}

interface TrackedSubprocess {
  readonly child: ChildProcess
  readonly root: ObservedProcess
  known: readonly ProcessObservation[]
}

function errorMessage(error: unknown): string {
  return redactSecrets(errorText(error))
}

function toChildError(error: unknown): ChildError {
  return error instanceof ChildError
    ? error
    : new ChildError({ message: errorMessage(error), cause: error })
}

function fail(message: string): never {
  throw new ChildError({ message })
}

const killGroup = (pid: number, signal: NodeJS.Signals): void => {
  try {
    process.kill(-pid, signal)
  } catch {}
}

const exitOf = (child: ChildProcess): Deferred.Deferred<ShellExit, ChildError> => {
  const exited = Deferred.makeUnsafe<ShellExit, ChildError>()
  child.once('error', cause => Deferred.doneUnsafe(exited, Exit.fail(toChildError(cause))))
  child.once('exit', (code, signal) => {
    let settled = false
    const settle = () => {
      if (settled) return
      settled = true
      clearTimeout(bound)
      child.stdout?.destroy()
      child.stderr?.destroy()
      Deferred.doneUnsafe(exited, Exit.succeed({ code, signal }))
    }
    const bound = setTimeout(settle, EXIT_DRAIN_MS)
    child.once('close', settle)
  })
  return exited
}

type TerminationState = 'empty' | 'reused' | 'remaining'

const terminateTrackedFamily = Effect.fnUntraced(
  function* (entry: TrackedSubprocess): Effect.fn.Return<TerminationState> {
    for (;;) {
      const rootExited = entry.child.exitCode !== null || entry.child.signalCode !== null
      const family = yield* Effect.option(
        readOwnedFamily(
          { pid: entry.root.pid, root: entry.root, known: entry.known },
          { rootExited }
        )
      )
      if (family._tag === 'None') {
        if (rootExited) return 'remaining'
        yield* Effect.sync(() => killGroup(entry.root.pid, 'SIGKILL'))
        yield* Effect.sleep(KILL_RETRY)
        continue
      }
      if (family.value.reused) return 'reused'
      const owned = family.value.processes
      entry.known = owned
      if (owned.length === 0) return 'empty'
      const grouped = owned.some(item => item.group === entry.root.pid)
      yield* Effect.sync(() => {
        if (grouped) killGroup(entry.root.pid, 'SIGKILL')
        for (const item of owned)
          try {
            process.kill(item.pid, 'SIGKILL')
          } catch {}
      })
      yield* Effect.sleep(KILL_RETRY)
    }
  },
  Effect.timeoutOrElse({
    duration: STOP_WAIT,
    orElse: () => Effect.succeed<TerminationState>('remaining'),
  })
)

export const makeChildProcessTracker = (): ChildProcessTracker => {
  resolveIdentityGit()
  const families = new Set<TrackedSubprocess>()
  const launches = new Set<Deferred.Deferred<void>>()
  let stopping = false

  const finishTerminatedFamily = (
    entry: TrackedSubprocess,
    state: TerminationState
  ): Effect.Effect<void> => {
    if (state === 'reused') return Effect.void
    if (state === 'empty') {
      if (entry.child.exitCode !== null || entry.child.signalCode !== null) families.delete(entry)
      return Effect.void
    }
    return pruneCompletedFamily(entry)
  }

  const spawnGated = Effect.fnUntraced(function* (
    start: () => ChildProcess,
    signal: AbortSignal | undefined,
    attach?: (child: ChildProcess) => void
  ) {
    if (signal?.aborted) return yield* new ChildError({ message: 'aborted' })
    if (stopping)
      return yield* new ChildError({
        message: 'The shell is stopping. The command did not run.',
      })
    const launching = Deferred.makeUnsafe<void>()
    launches.add(launching)
    return yield* Effect.gen(function* () {
      const child = yield* Effect.try({ try: start, catch: toChildError })
      const exited = exitOf(child)
      const { pid } = child
      if (pid === undefined)
        return yield* new ChildError({ message: 'The process exited before dev could identify it' })
      let gateHandle: Writable | undefined
      const captured = yield* Effect.gen(function* () {
        const gate = yield* Effect.try({
          try: () => processGate(child),
          catch: toChildError,
        })
        gateHandle = gate
        const root = yield* processInfo(pid).pipe(Effect.mapError(toChildError))
        if (root === undefined)
          return yield* new ChildError({ message: 'Dev could not identify the new process' })
        return { gate, root }
      }).pipe(
        Effect.tapError(() =>
          Effect.sync(() => {
            try {
              gateHandle?.destroy()
            } catch {}
            if (child.exitCode === null && child.signalCode === null) killGroup(pid, 'SIGKILL')
          })
        )
      )
      const entry: TrackedSubprocess = { child, root: captured.root, known: [captured.root] }
      families.add(entry)
      const gate: Writable = captured.gate
      if (stopping || signal?.aborted === true) {
        gate.destroy()
        killGroup(pid, 'SIGKILL')
        const state = yield* terminateTrackedFamily(entry)
        yield* finishTerminatedFamily(entry, state)
        return yield* new ChildError({
          message: signal?.aborted === true ? 'aborted' : 'The shell is stopping',
        })
      }
      attach?.(child)
      gate.end('\n')
      return { child, exited, entry }
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          launches.delete(launching)
          Deferred.doneUnsafe(launching, Exit.void)
        })
      )
    )
  })

  const pruneCompletedFamily = (entry: TrackedSubprocess): Effect.Effect<void> =>
    Effect.gen(function* () {
      const rootExited = entry.child.exitCode !== null || entry.child.signalCode !== null
      if (!rootExited) return
      const family = yield* Effect.option(
        readOwnedFamily(
          { pid: entry.root.pid, root: entry.root, known: entry.known },
          { rootExited: true }
        )
      )
      if (family._tag !== 'Some' || family.value.reused) return
      entry.known = family.value.processes
      if (family.value.processes.length === 0) families.delete(entry)
    })

  const executeBash = Effect.fnUntraced(function* (
    command: string,
    cwd: string,
    options: Parameters<Pi.BashOperations['exec']>[2]
  ): Effect.fn.Return<{ exitCode: number }, ChildError> {
    const { onData, signal, timeout, env } = options
    const timeoutMs = timeout === undefined ? undefined : timeout * 1000
    if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs <= 0))
      return yield* new ChildError({
        message: 'Invalid timeout: must be a finite number of seconds',
      })
    const { exited, entry } = yield* spawnGated(
      () =>
        spawn('/bin/bash', ['-c', processGateScript, 'dev-work-shell', command], {
          cwd,
          detached: true,
          env: env ?? process.env,
          stdio: ['ignore', 'pipe', 'pipe', 'pipe'],
        }),
      signal,
      child => {
        child.stdout?.on('data', onData)
        child.stderr?.on('data', onData)
      }
    )
    const interrupted = Deferred.makeUnsafe<'abort' | 'timeout'>()
    const onAbort = () => {
      Deferred.doneUnsafe(interrupted, Exit.succeed('abort'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    if (signal?.aborted) onAbort()
    const timer =
      timeoutMs === undefined
        ? undefined
        : setTimeout(() => {
            Deferred.doneUnsafe(interrupted, Exit.succeed('timeout'))
          }, timeoutMs)
    const waitExit = Deferred.await(exited).pipe(
      Effect.tap(() => pruneCompletedFamily(entry)),
      Effect.map(outcome => ({
        exitCode:
          outcome.code ??
          (outcome.signal === null ? 1 : 128 + (osConstants.signals[outcome.signal] ?? 0)),
      }))
    )
    const waitInterrupt = Deferred.await(interrupted).pipe(
      Effect.flatMap(reason =>
        terminateTrackedFamily(entry).pipe(
          Effect.flatMap(state => finishTerminatedFamily(entry, state)),
          Effect.andThen(
            Effect.fail(
              new ChildError({ message: reason === 'abort' ? 'aborted' : `timeout:${timeout}` })
            )
          )
        )
      )
    )
    return yield* Effect.race(waitExit, waitInterrupt).pipe(
      Effect.onInterrupt(() =>
        terminateTrackedFamily(entry).pipe(
          Effect.flatMap(state => finishTerminatedFamily(entry, state))
        )
      ),
      Effect.ensuring(
        Effect.sync(() => {
          if (timer !== undefined) clearTimeout(timer)
          signal?.removeEventListener('abort', onAbort)
        })
      )
    )
  })

  const executeTrackedGit = Effect.fnUntraced(function* (
    cwd: string,
    args: readonly string[],
    signal: AbortSignal | undefined,
    logs?: ChildLogSink,
    git?: GitRunner
  ): Effect.fn.Return<GitResult> {
    const stdoutCapture: GitCapture = { chunks: [], bytes: 0, truncated: false }
    const stderrCapture: GitCapture = { chunks: [], bytes: 0, truncated: false }
    const command =
      git === undefined
        ? {
            file: gitExecutable(),
            args: [...SAFE_GIT_OPTIONS, '-C', cwd, ...args],
            env: gitEnvironment(),
          }
        : git([...SAFE_GIT_OPTIONS, '-C', cwd, ...args], REMOTE_GIT_ENVIRONMENT)
    const launched = yield* Effect.result(
      spawnGated(
        () =>
          spawn(
            '/bin/bash',
            ['-c', processExecGateScript, 'dev-git-inspect', command.file, ...command.args],
            {
              detached: true,
              env: command.env,
              stdio: ['ignore', 'pipe', 'pipe', 'pipe'],
            }
          ),
        signal,
        child => {
          child.stdout?.on('data', (chunk: Buffer | string) => {
            logs?.writeStdout(chunk)
            captureGitChunk(stdoutCapture, chunk)
          })
          child.stderr?.on('data', (chunk: Buffer | string) => {
            logs?.writeStderr(chunk)
            captureGitChunk(stderrCapture, chunk)
          })
        }
      )
    )
    if (Result.isFailure(launched))
      return { error: launched.failure, stdout: '', stderr: '', truncated: false }
    const { exited, entry } = launched.success
    const interrupted = Deferred.makeUnsafe<void>()
    const onAbort = () => {
      Deferred.doneUnsafe(interrupted, Exit.void)
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    if (signal?.aborted) onAbort()
    const waitExit = Deferred.await(exited).pipe(
      Effect.tap(() => pruneCompletedFamily(entry)),
      Effect.map(outcome => ({
        error:
          outcome.code === 0
            ? undefined
            : new Error(
                outcome.signal
                  ? `Git terminated by ${outcome.signal}`
                  : `Git exited with status ${outcome.code}`
              ),
        stdout: capturedGitText(stdoutCapture),
        stderr: capturedGitText(stderrCapture),
        truncated: stdoutCapture.truncated || stderrCapture.truncated,
      })),
      Effect.catch(error =>
        Effect.succeed({
          error,
          stdout: capturedGitText(stdoutCapture),
          stderr: capturedGitText(stderrCapture),
          truncated: stdoutCapture.truncated || stderrCapture.truncated,
        })
      )
    )
    const waitAbort = Deferred.await(interrupted).pipe(
      Effect.flatMap(() => terminateTrackedFamily(entry)),
      Effect.flatMap(state => finishTerminatedFamily(entry, state)),
      Effect.map(() => ({
        error: new Error('Git terminated by abort'),
        stdout: capturedGitText(stdoutCapture),
        stderr: capturedGitText(stderrCapture),
        truncated: stdoutCapture.truncated || stderrCapture.truncated,
      }))
    )
    return yield* Effect.race(waitExit, waitAbort).pipe(
      Effect.onInterrupt(() =>
        terminateTrackedFamily(entry).pipe(
          Effect.flatMap(state => finishTerminatedFamily(entry, state))
        )
      ),
      Effect.ensuring(
        Effect.sync(() => {
          signal?.removeEventListener('abort', onAbort)
        })
      )
    )
  })

  const snapshot: Effect.Effect<ChildProcessSnapshot, WorkError> = Effect.gen(function* () {
    if (families.size === 0) return { processes: [], identityReused: false }
    if (families.size === 1) {
      const [entry] = families
      if (entry === undefined) return { processes: [], identityReused: false }
      const rootExited = entry.child.exitCode !== null || entry.child.signalCode !== null
      const family = yield* readOwnedFamily(
        { pid: entry.root.pid, root: entry.root, known: entry.known },
        { rootExited }
      )
      if (family.reused) return { processes: [], identityReused: true }
      entry.known = family.processes
      if (family.processes.length === 0 && rootExited) families.delete(entry)
      return { processes: family.processes, identityReused: false }
    }
    const table = yield* processTable
    const byPid = new Map<number, ProcessObservation>()
    let identityReused = false
    for (const entry of families) {
      const rootExited = entry.child.exitCode !== null || entry.child.signalCode !== null
      if (rootIdentityReused(table, entry.root, rootExited)) {
        identityReused = true
        continue
      }
      const known = ownedProcesses(table, entry.root.pid, entry.known, entry.root)
      entry.known = known
      if (known.length === 0 && rootExited) {
        families.delete(entry)
        continue
      }
      for (const item of known) byPid.set(item.pid, item)
    }
    return { processes: [...byPid.values()], identityReused }
  }).pipe(Effect.mapError(cause => new WorkError({ message: errorText(cause), cause })))

  const signalAll = (signal: 'SIGTERM' | 'SIGKILL'): Effect.Effect<string | undefined> =>
    Effect.gen(function* () {
      const snapped = yield* Effect.result(snapshot)
      const failures: string[] = []
      const sendTo = (target: number, label: string): void => {
        try {
          process.kill(target, signal)
        } catch (cause) {
          const code = Predicate.isObject(cause) && 'code' in cause ? cause.code : undefined
          if (code !== 'ESRCH') failures.push(`${label}: ${errorText(cause)}`)
        }
      }
      if (Result.isSuccess(snapped)) {
        const signalledPids = new Set<number>()
        for (const item of snapped.success.processes.toReversed()) {
          if (signalledPids.has(item.pid)) continue
          signalledPids.add(item.pid)
          sendTo(item.pid, `${item.pid}`)
        }
      } else {
        const signalledGroups = new Set<number>()
        for (const entry of families) {
          if (entry.child.exitCode !== null || entry.child.signalCode !== null) continue
          if (entry.root.group < 1 || signalledGroups.has(entry.root.group)) continue
          signalledGroups.add(entry.root.group)
          sendTo(-entry.root.group, `group ${entry.root.group}`)
        }
      }
      return failures.length === 0 ? undefined : failures.join('; ')
    })

  return {
    operations: {
      exec: (command, cwd, options) => Effect.runPromise(executeBash(command, cwd, options)),
    },
    runGit: executeTrackedGit,
    snapshot,
    signalAll,
    stopNew: () => {
      stopping = true
    },
    awaitLaunches: Effect.suspend(() =>
      Effect.forEach([...launches], Deferred.await, { discard: true, concurrency: 1 }).pipe(
        Effect.timeoutOrElse({ duration: STOP_WAIT, orElse: () => Effect.void })
      )
    ),
  }
}

const requestCwdNotDirectoryText = (cwd: string): string =>
  `request.cwd must be an existing directory: ${cwd}`

const validateRequest = Effect.fn('validateRequest')(function* (
  raw: unknown,
  checkWorkspace: CheckChildWorkspace,
  signal: AbortSignal | undefined
) {
  if (signal?.aborted) return yield* new ChildError({ message: RUN_CANCELLED })
  const request = yield* Schema.decodeUnknownEffect(ChildRequestEnvelope)(raw).pipe(
    Effect.mapError(
      cause =>
        new ChildError({
          message:
            Predicate.isObject(raw) && !Array.isArray(raw)
              ? 'request is invalid'
              : 'request must be an object',
          cause,
        })
    )
  )
  const fs = yield* FileSystem.FileSystem
  const cwdExists = yield* fs.exists(request.cwd).pipe(Effect.mapError(toChildError))
  if (
    request.workspace.cwd !== request.cwd ||
    request.workspace.access !== (request.access === 'write' ? 'write' : 'read')
  )
    return yield* new ChildError({ message: 'Request does not match checkout permissions' })
  if (
    request.orb !== undefined &&
    (request.access === 'write') !== (request.orb.record !== undefined)
  )
    return yield* new ChildError({
      message: "A writing agent works on its own orb; a read-only agent reads another agent's orb",
    })
  yield* checkWorkspace('read').pipe(Effect.mapError(toChildError))
  if (!cwdExists)
    return yield* new ChildError({
      message: requestCwdNotDirectoryText(request.cwd),
    })
  const cwdInfo = yield* fs.stat(request.cwd).pipe(Effect.mapError(toChildError))
  if (cwdInfo.type !== 'Directory')
    return yield* new ChildError({
      message: requestCwdNotDirectoryText(request.cwd),
    })
  yield* fs
    .makeDirectory(request.dataHome, { recursive: true, mode: 0o700 })
    .pipe(Effect.mapError(toChildError))
  yield* fs
    .makeDirectory(request.sessionDir, { recursive: true, mode: 0o700 })
    .pipe(Effect.mapError(toChildError))
  return request
})

function modelReference(model: { readonly provider: string; readonly id: string }): string {
  return `${model.provider}/${model.id}`
}

function resolveExplicitModel(modelReferenceText: string, modelRuntime: Pi.ModelRuntime) {
  const available = [...modelRuntime.getModels()]
  if (
    !modelReferenceText.includes('/') ||
    modelReferenceText.startsWith('/') ||
    modelReferenceText.endsWith('/')
  )
    fail(`Invalid model "${modelReferenceText}". Use the exact provider/model-id form.`)
  const matches = available.filter(model => modelReference(model) === modelReferenceText)
  if (matches.length === 1) return matches[0]
  if (matches.length > 1) fail(`Model "${modelReferenceText}" is ambiguous across supported models`)
  fail(`Unsupported model "${modelReferenceText}". Use an exact supported provider/model-id.`)
}

const resolveInitialPrompt = Effect.fn('resolveInitialPrompt')(function* (
  session: Pi.AgentSession,
  name: string | undefined,
  prompt: string
): Effect.fn.Return<InitialPrompt, ChildError, FileSystem.FileSystem> {
  if (name === undefined) return { text: prompt }
  const skill = session.resourceLoader.getSkills().skills.find(candidate => candidate.name === name)
  if (skill === undefined)
    return yield* new ChildError({
      message: `Skill "${name}" is unavailable; no model request was made`,
    })
  const fs = yield* FileSystem.FileSystem
  yield* fs.access(skill.filePath, { readable: true }).pipe(
    Effect.mapError(
      cause =>
        new ChildError({
          message: `Skill "${name}" is unreadable at ${skill.filePath}; no model request was made`,
          cause,
        })
    )
  )
  if (session.extensionRunner.getCommand(`skill:${name}`) !== undefined)
    return yield* new ChildError({
      message: `An extension command named "skill:${name}" would run instead of the skill; no model request was made`,
    })
  const text = prompt.trim()
  return {
    text: text === '' ? `${SKILL_COMMAND}${name}` : `${SKILL_COMMAND}${name} ${text}`,
    skill,
  }
})

const escapeRegExp = (text: string): string =>
  text.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`)

function assignedSkills(request: ChildRequest, skills: readonly Pi.Skill[]): Pi.Skill[] {
  return skills.filter(
    skill =>
      skill.name === request.skill ||
      (request.prompt.includes(skill.name) &&
        new RegExp(`(^|[^\\w-])${escapeRegExp(skill.name)}(?![\\w-])`).test(request.prompt))
  )
}

export function childBrief(request: Pick<ChildRequest, 'access' | 'coordinate' | 'orb'>): string {
  const inspection = [
    ...READ_ONLY_CHILD_TOOLS,
    ...(request.orb === undefined ? [READ_URL_TOOL] : []),
    CODEMODE_TOOL,
    ...(request.coordinate === true ? ['work'] : []),
  ].join(', ')
  const access =
    request.access === 'read-only'
      ? `Read-only. Use only ${inspection}.`
      : 'You may edit files. Change only what the assignment requires.'
  const delegation =
    request.coordinate === true
      ? 'Use work to delegate subtasks.'
      : 'Do not delegate or start other agents.'
  return [
    'You are a delegated agent with one assignment.',
    access,
    delegation,
    'If you cannot ask the user, do not assume approval.',
  ].join('\n')
}

const GIT_OUTPUT_CUT = `\n\n[git output truncated at ${MAX_GIT_OUTPUT} bytes]`

function truncateGitOutput(text: string, rawTruncated = false): string {
  const bytes = Buffer.from(text, 'utf8')
  if (!rawTruncated && bytes.length <= MAX_GIT_OUTPUT) return text
  return `${bytes.subarray(0, MAX_GIT_OUTPUT).toString('utf8')}${GIT_OUTPUT_CUT}`
}

function wholeLines(lines: readonly string[], cut: boolean): string {
  let bytes = -1
  const kept = lines.filter(line => {
    bytes += Buffer.byteLength(line) + 1
    return bytes <= MAX_GIT_OUTPUT
  })
  return `${kept.join('\n')}${cut || kept.length < lines.length ? GIT_OUTPUT_CUT : ''}`
}

const REMOTE_GIT_ENVIRONMENT = {
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_NO_LAZY_FETCH: '1',
  GIT_OPTIONAL_LOCKS: '0',
  GIT_TERMINAL_PROMPT: '0',
}

function gitEnvironment(): NodeJS.ProcessEnv {
  return {
    ...isolatedGitEnvironment(),
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
  }
}

function captureGitChunk(capture: GitCapture, chunk: Buffer | string): void {
  const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
  const remaining = MAX_GIT_OUTPUT - capture.bytes
  if (remaining <= 0) {
    capture.truncated = true
    return
  }
  const kept = bytes.subarray(0, remaining)
  capture.chunks.push(Buffer.from(kept))
  capture.bytes += kept.length
  if (kept.length < bytes.length) capture.truncated = true
}

function capturedGitText(capture: GitCapture): string {
  return Buffer.concat(capture.chunks).toString('utf8')
}

const runGit = (
  cwd: string,
  args: readonly string[],
  signal?: AbortSignal,
  logs?: ChildLogSink,
  processes?: ChildProcessTracker,
  git?: GitRunner
): Effect.Effect<GitResult> =>
  (processes ?? makeChildProcessTracker()).runGit(cwd, args, signal, logs, git)

function validateRelativePath(path: string | undefined): string | undefined {
  if (path === undefined) return undefined
  if (path.length === 0 || path.includes('\0') || isAbsolute(path))
    fail('git_inspect path must be a non-empty relative path')
  if (path.split(/[\\/]/).includes('..')) fail('git_inspect path may not contain parent traversal')
  return path
}

function validateGitRef(ref: string): string {
  if (
    ref.length === 0 ||
    ref.startsWith('-') ||
    ref.includes('\0') ||
    /[\s\\]/.test(ref) ||
    !/^[A-Za-z0-9][A-Za-z0-9._/@~^:-]*$/.test(ref)
  )
    fail('git_inspect ref is not a safe Git reference')
  return ref
}

const CHANGED_FILES = ['--numstat', '-z', '--no-renames'] as const

function gitRequest(input: unknown): GitRequest {
  const decoded = decodeGitInspectInput(input, { onExcessProperty: 'error', errors: 'all' })
  if (decoded._tag === 'Failure')
    fail(`git_inspect parameters are invalid: ${decoded.failure.message}`)
  const params = decoded.success
  const path = validateRelativePath(params.path)
  const paths = ['--', ...(path ? [path] : [])]
  const from = () => (params.ref === undefined ? [] : [validateGitRef(params.ref)])
  switch (params.operation) {
    case 'status':
      return { args: ['status', '--short', '--branch'] }
    case 'diff': {
      const diff = ['diff', '--no-ext-diff', '--no-textconv']
      const selection = [...from(), ...paths]
      return {
        args: [...diff, ...selection],
        changedFiles: [...diff, ...CHANGED_FILES, ...selection],
      }
    }
    case 'staged-diff': {
      const diff = ['diff', '--cached', '--no-ext-diff', '--no-textconv']
      return { args: [...diff, ...paths], changedFiles: [...diff, ...CHANGED_FILES, ...paths] }
    }
    case 'log':
      return {
        args: [
          'log',
          '--oneline',
          '--decorate',
          `--max-count=${params.limit ?? 20}`,
          ...from(),
          ...paths,
        ],
      }
    case 'show': {
      if (params.ref === undefined) fail('git_inspect show needs ref')
      const show = ['show', '--no-ext-diff', '--no-textconv', '--oneline']
      const selection = [validateGitRef(params.ref), ...paths]
      return {
        args: [...show, ...selection],
        ...(params.ref.includes(':')
          ? {}
          : { changedFiles: [...show, ...CHANGED_FILES, ...selection] }),
      }
    }
    case 'files':
      return { args: ['ls-files', ...paths] }
  }
}

function toolResult(text: string): Pi.AgentToolResult<undefined> {
  return {
    content: [{ type: 'text', text }],
    details: undefined,
  }
}

export function createReviewGitTool(
  cwd: string,
  logs?: ChildLogSink,
  processes?: ChildProcessTracker,
  git?: GitRunner
): Pi.ToolDefinition {
  return {
    name: 'git_inspect',
    label: 'git_inspect',
    description:
      'Read Git state. Output past 64 KB is cut, or replaced by the changed files when a patch covers several; the agent that started you can read it in full.',
    promptSnippet: 'Read Git state',
    parameters: gitInspectParameters,
    async execute(_toolCallId, params, signal) {
      const result = await Effect.runPromise(
        Effect.gen(function* () {
          const request = yield* Effect.try({ try: () => gitRequest(params), catch: toChildError })
          const gitResult = yield* runGit(cwd, request.args, signal, logs, processes, git).pipe(
            Effect.mapError(toChildError)
          )
          if (
            gitResult.error === undefined &&
            gitResult.truncated &&
            request.changedFiles !== undefined
          ) {
            const listed = yield* runGit(cwd, request.changedFiles, signal, logs, processes, git)
            if (signal?.aborted === true)
              return yield* new ChildError({ message: 'git_inspect was cancelled' })
            const records = listed.stdout.split('\0').map(record => record.trimStart())
            const whole = (listed.truncated ? records.slice(0, -1) : records).filter(
              record => record !== ''
            )
            const files = new Set(
              whole.flatMap(record =>
                CHANGED_FILE.test(record) ? [record.replace(CHANGED_FILE, '')] : []
              )
            )
            if (listed.error === undefined && files.size > 1)
              return toolResult(wholeLines([FILES_INSTEAD_OF_PATCH, ...whole], listed.truncated))
          }
          const output =
            [
              gitResult.stdout,
              gitResult.stderr,
              gitResult.error ? errorMessage(gitResult.error) : undefined,
            ]
              .filter(Boolean)
              .join('\n')
              .trim() || '(no Git output)'
          if (gitResult.error !== undefined)
            return yield* new ChildError({
              message: truncateGitOutput(output, gitResult.truncated),
            })
          return toolResult(truncateGitOutput(output, gitResult.truncated))
        })
      )
      return result
    },
  }
}

function telemetry(session: Pi.AgentSession): Telemetry {
  const stats = session.getSessionStats()
  const contextUsage = stats.contextUsage ?? session.getContextUsage()
  if (!Number.isFinite(stats.tokens.total) || stats.tokens.total <= 0)
    return contextUsage ? { context: contextUsage } : {}
  return {
    usage: {
      ...stats.tokens,
      cost: stats.cost,
      userMessages: stats.userMessages,
      assistantMessages: stats.assistantMessages,
      toolCalls: stats.toolCalls,
      toolResults: stats.toolResults,
    },
    ...(contextUsage ? { context: contextUsage } : {}),
  }
}

function finalAssistantOutcome(session: Pi.AgentSession): SessionOutcome {
  const assistant = session.messages.findLast(
    (message): message is AssistantMessage => message.role === 'assistant'
  )
  if (!assistant)
    return {
      text: '',
      error: 'No assistant response. Check saved history for tool results.',
    }
  if (assistant.stopReason === 'error')
    return {
      text: '',
      error: errorMessage(assistant.errorMessage ?? 'Model provider error.'),
    }
  if (assistant.stopReason === 'aborted') return { text: '', error: 'Run aborted.' }
  const text = assistant.content
    .filter(content => content.type === 'text')
    .map(content => content.text)
    .join('')
    .trim()
  if (!text)
    return {
      text: '',
      error: 'No written answer. Check saved history for tool results.',
    }
  return { text }
}

function turnFailed(session: Pi.AgentSession): boolean {
  const assistant = session.messages.findLast(
    (message): message is AssistantMessage => message.role === 'assistant'
  )
  return (
    assistant === undefined ||
    assistant.stopReason === 'error' ||
    assistant.stopReason === 'aborted'
  )
}

function makeContext(
  request: ChildRequest,
  packageInfo: { readonly version: string },
  resources: Resources,
  invokedSkill: Pi.Skill | undefined,
  session: Pi.AgentSession
): ResourceContext {
  return {
    packageVersion: packageInfo.version,
    cwd: request.cwd,
    access: request.access,
    profile: request.profile,
    resources: resources.provenance,
    ...(invokedSkill === undefined
      ? {}
      : { invokedSkill: { name: invokedSkill.name, path: invokedSkill.filePath } }),
    tools: session.getActiveToolNames(),
  }
}

function syncEmitter(
  emit: ChildEmitter
): (message: ChildMessage) => Effect.Effect<void, ChildError> {
  return message =>
    Effect.try({
      try: () => {
        emit(message)
      },
      catch: toChildError,
    })
}

function abortSession(state: ChildState): Effect.Effect<void, ChildError> {
  const { session } = state
  if (!session) return Effect.void
  return Effect.tryPromise({
    try: () => {
      state.abortPromise ??= session.abort()
      return state.abortPromise
    },
    catch: toChildError,
  }).pipe(Effect.asVoid)
}

const releaseSession = Effect.fnUntraced(function* (
  state: ChildState,
  resource: { readonly runtime: Pi.AgentSessionRuntime },
  signal: AbortSignal | undefined
) {
  if (signal?.aborted) yield* abortSession(state).pipe(Effect.ignore)
  yield* Effect.tryPromise({
    try: () => resource.runtime.dispose(),
    catch: toChildError,
  }).pipe(
    Effect.catch(error =>
      Effect.sync(() => {
        state.shutdownError ??= error
      })
    )
  )
})

function disposeUnmanaged(state: ChildState): Effect.Effect<void, never> {
  if (state.managed) return Effect.void
  const { runtime, session } = state
  if (runtime !== undefined)
    return Effect.tryPromise({
      try: () => runtime.dispose(),
      catch: toChildError,
    }).pipe(
      Effect.catch(error =>
        Effect.sync(() => {
          state.shutdownError ??= error
        })
      ),
      Effect.asVoid
    )
  return Effect.sync(() => {
    try {
      session?.dispose()
    } catch (error) {
      state.shutdownError ??= toChildError(error)
    }
  })
}

function registerAbortSignal(
  state: ChildState,
  session: Pi.AgentSession,
  signal: AbortSignal | undefined
): Effect.Effect<void | (() => void), never> {
  if (!signal) return Effect.void
  const onAbort = () => {
    try {
      state.abortPromise ??= session.abort()
      void state.abortPromise.catch(() => {})
    } catch {}
  }
  return Effect.sync(() => {
    signal.addEventListener('abort', onAbort, { once: true })
    if (signal.aborted) onAbort()
    return () => signal.removeEventListener('abort', onAbort)
  })
}

const awaitAbort = (signal: AbortSignal): Effect.Effect<never, ChildError> =>
  Effect.callback<never, ChildError>(resume => {
    const cancel = () => {
      resume(Effect.fail(new ChildError({ message: RUN_CANCELLED })))
    }
    if (signal.aborted) {
      cancel()
      return
    }
    signal.addEventListener('abort', cancel, { once: true })
    return Effect.sync(() => {
      signal.removeEventListener('abort', cancel)
    })
  })

const openChildOrb = Effect.fnUntraced(function* (
  pi: PiApi,
  request: ChildRequest,
  handle: NonNullable<ChildRequest['orb']>,
  options: {
    readonly skillPaths: readonly string[]
    readonly commandPrefix: string | undefined
    readonly signal: AbortSignal | undefined
    readonly checkWorkspace: CheckChildWorkspace
  }
) {
  const { openOrbReader, openOrbWriter } = yield* Effect.tryPromise({
    try: () => import('../orb/child.ts'),
    catch: toChildError,
  })
  const input = {
    pi,
    reader: handle,
    cwd: request.cwd,
    checkout: request.workspace.checkout,
    skillPaths: options.skillPaths,
    artifacts:
      request.workspace.taskId === undefined
        ? []
        : [taskArtifactsPath(authorityPaths(request.authorityRoot), request.workspace.taskId)],
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  }
  if (handle.record === undefined) {
    const reader = openOrbReader(input)
    return { extensionFactory: reader.extensionFactory, git: reader.git, returnWork: undefined }
  }
  const writer = openOrbWriter({
    ...input,
    record: handle.record,
    ...(options.commandPrefix === undefined ? {} : { commandPrefix: options.commandPrefix }),
    beforeWrite: Effect.gen(function* () {
      if (options.signal?.aborted === true) return yield* Effect.interrupt
      yield* options.checkWorkspace('write')
    }),
  })
  return {
    extensionFactory: writer.extensionFactory,
    git: undefined,
    returnWork: writer.returnWork,
  }
})

let cachedPi: LoadedPiInfo | undefined

const loadPiOnce = (
  host: AgentHost | undefined
): Effect.Effect<LoadedPiInfo, ChildError, FileSystem.FileSystem> => {
  if (host?.pi !== undefined) return Effect.succeed(host.pi)
  if (cachedPi !== undefined) return Effect.succeed(cachedPi)
  return loadPi.pipe(
    Effect.tap(loaded =>
      Effect.sync(() => {
        cachedPi = loaded
      })
    ),
    Effect.mapError(toChildError)
  )
}

const makeLazyChildWebReader = Effect.fnUntraced(function* (options: {
  readonly dataHome: string
  readonly ensureOwner: Effect.Effect<void, BrowserOwnerError>
  readonly resolveAddress?: AddressResolver
  readonly readerScope: Scope.Scope
}): Effect.fn.Return<WebReader> {
  let used = false
  let browserUsed = false
  const browserRenderer = yield* Effect.cached(
    Effect.gen(function* () {
      const { makeSessionRenderer } = yield* Effect.promise(
        () => import('../web/browser-client.ts')
      )
      return yield* Scope.provide(options.readerScope)(
        makeSessionRenderer({
          dataHome: options.dataHome,
          ensureOwner: options.ensureOwner,
        })
      )
    })
  )
  const reader = yield* Effect.cached(
    Effect.gen(function* () {
      const { makeWebReader } = yield* Effect.promise(() => import('../web/reader.ts'))
      return yield* Scope.provide(options.readerScope)(
        makeWebReader({
          renderer: {
            render: (url, maxHtmlChars) =>
              Effect.suspend(() => {
                browserUsed = true
                return Effect.flatMap(browserRenderer, active => active.render(url, maxHtmlChars))
              }),
            endSession: Effect.suspend(() =>
              browserUsed
                ? Effect.flatMap(browserRenderer, active => active.endSession)
                : Effect.void
            ),
          },
          ...(options.resolveAddress === undefined
            ? {}
            : { resolveAddress: options.resolveAddress }),
        })
      )
    })
  )
  return {
    read: (input, signal) =>
      Effect.suspend(() => {
        used = true
        return Effect.flatMap(reader, active => active.read(input, signal))
      }),
    endSession: reason =>
      Effect.suspend(() =>
        used ? Effect.flatMap(reader, active => active.endSession(reason)) : Effect.void
      ),
  }
})

const cachedCodemodeLimits = new Map<string, Pi.ExtensionFactory>()

const acquireSession = Effect.fn('acquireSession')(function* (
  state: ChildState,
  request: ChildRequest,
  options: ChildRunOptions
) {
  const { host, signal, checkWorkspace, ensureBrowserOwner, coordinator, logs, processes } = options
  if (signal?.aborted) return yield* new ChildError({ message: RUN_CANCELLED })
  const { lease, loaded, profile } = yield* Effect.all(
    {
      lease: acquireRuntime(request.dataHome, {
        namespacePath: request.authorityRoot,
        ...(host?.installationPath === undefined
          ? {}
          : { installationPath: host.installationPath(request) }),
      }).pipe(Effect.mapError(toChildError)),
      loaded: loadPiOnce(host),
      profile:
        host?.profile !== undefined && host.profile.name === request.profile
          ? Effect.succeed(host.profile)
          : loadCatalog.pipe(
              Effect.flatMap(catalog => catalog.load(request.profile)),
              Effect.mapError(toChildError)
            ),
    },
    { concurrency: 'unbounded' }
  )
  const readerScope = yield* Effect.scope
  const projectGitRoot = request.workspace.checkout
  const settingsManager = yield* Effect.try({
    try: () =>
      loaded.api.SettingsManager.create(request.cwd, globalPiAgentDir(), {
        projectTrusted: false,
      }),
    catch: toChildError,
  })
  const nativeWrites = makeNativeWrites({
    runPromise: Effect.runPromise,
    onError: message => logs?.writeStderr(`${message}\n`),
  })
  const resolveModelRuntime = () => {
    if (host?.createModelRuntime !== undefined) return host.createModelRuntime(loaded, request)
    if (host?.modelRuntime !== undefined) return Effect.succeed(host.modelRuntime)
    return Effect.tryPromise({
      try: () => loaded.api.ModelRuntime.create({ authPath: globalPiAuthPath() }),
      catch: toChildError,
    })
  }
  const resolveCodemodeOutputLimit = () => {
    if (host?.codemode !== undefined) return Effect.succeed(host.codemode.codemodeOutputLimit)
    const cachedLimit = cachedCodemodeLimits.get(loaded.packageInfo.root)
    if (cachedLimit !== undefined) return Effect.succeed(cachedLimit)
    return loadCodemodeOutputLimit(loaded.packageInfo.root).pipe(
      Effect.tap(factory =>
        Effect.sync(() => {
          cachedCodemodeLimits.set(loaded.packageInfo.root, factory)
        })
      ),
      Effect.mapError(toChildError)
    )
  }
  const { resources, modelRuntime, compaction, codemodeOutputLimit, webReader } = yield* Effect.all(
    {
      resources: composeResources({
        cwd: request.cwd,
        gitRoot: projectGitRoot,
        profile,
      }).pipe(Effect.mapError(toChildError)),
      modelRuntime: resolveModelRuntime(),
      compaction: createBackgroundCompaction(loaded.api, loaded.packageInfo.root, {
        interactive: false,
      }).pipe(Effect.mapError(toChildError)),
      codemodeOutputLimit: resolveCodemodeOutputLimit(),
      webReader: makeLazyChildWebReader({
        dataHome: request.dataHome,
        ensureOwner: ensureBrowserOwner,
        ...(host?.resolveAddress === undefined ? {} : { resolveAddress: host.resolveAddress }),
        readerScope,
      }),
    },
    { concurrency: 'unbounded' }
  )
  const orb =
    request.orb === undefined
      ? undefined
      : yield* openChildOrb(loaded.api, request, request.orb, {
          skillPaths: resources.skillPaths,
          commandPrefix: settingsManager.getShellCommandPrefix(),
          signal,
          checkWorkspace,
        })
  const applyShowingOutputLimit = host?.codemode?.showingOutputLimit ?? showingOutputLimit
  if (signal?.aborted) return yield* new ChildError({ message: RUN_CANCELLED })
  const providerExtensionsFor = host?.providerExtensions
  const services = yield* Effect.tryPromise({
    try: () =>
      loaded.api.createAgentSessionServices({
        cwd: request.cwd,
        agentDir: globalPiAgentDir(),
        modelRuntime,
        settingsManager,
        resourceLoaderOptions: {
          noExtensions: true,
          noThemes: true,
          noPromptTemplates: true,
          appendSystemPrompt: [resources.guidance, childBrief(request)].filter(Boolean),
          skillsOverride: base => {
            const prioritized = prioritizeSkills(
              {
                loadSkills: loaded.api.loadSkills,
                cwd: request.cwd,
                agentDir: globalPiAgentDir(),
                skillPaths: resources.prioritySkillPaths,
              },
              base
            )
            return { ...prioritized, skills: assignedSkills(request, prioritized.skills) }
          },
          ...(providerExtensionsFor === undefined
            ? {}
            : {
                extensionsOverride: base => {
                  const extra = providerExtensionsFor(base.runtime)
                  return extra.length === 0
                    ? base
                    : { ...base, extensions: [...base.extensions, ...extra] }
                },
              }),
          extensionFactories: [
            { name: BACKGROUND_COMPACTION_EXTENSION, factory: compaction.factory },
            {
              name: 'dev:child-workspace',
              factory: childWorkspaceExtension(
                request.workspace,
                request.authorityRoot,
                nativeWrites,
                checkWorkspace
              ),
            },
            ...(request.orb === undefined
              ? [{ name: WEB_EXTENSION, factory: createWebExtension(webReader).factory }]
              : []),
            {
              name: CODEMODE_EXTENSION,
              factory: applyShowingOutputLimit(
                loaded.api.createCodemodeExtension({ mode: 'on', models: false })
              ),
            },
            { name: 'dev:codemode-output-limit', factory: codemodeOutputLimit },
            ...(coordinator === undefined
              ? []
              : [
                  {
                    name: 'dev:coordinator-wait-guard',
                    factory: coordinatorWaitGuard(coordinator),
                  },
                ]),
            ...(orb === undefined ? [] : [{ name: ORB_EXTENSION, factory: orb.extensionFactory }]),
          ],
        },
      }),
    catch: toChildError,
  })
  if (signal?.aborted) return yield* new ChildError({ message: RUN_CANCELLED })
  const startupErrors = services.diagnostics.filter(diagnostic => diagnostic.type === 'error')
  if (startupErrors.length > 0)
    return yield* new ChildError({
      message: startupErrors.map(diagnostic => diagnostic.message).join('; '),
    })
  const requestedModel = request.model
  const explicitModel =
    requestedModel === undefined
      ? undefined
      : yield* Effect.try({
          try: () => resolveExplicitModel(requestedModel, services.modelRuntime),
          catch: toChildError,
        })
  const sessionManager = yield* lease
    .creating(
      Effect.gen(function* () {
        const manager = yield* Effect.try({
          try: () => loaded.api.SessionManager.create(request.cwd, request.sessionDir),
          catch: toChildError,
        })
        const path = manager.getSessionFile()
        if (path === undefined)
          return yield* new ChildError({ message: 'Pi did not assign a history file' })
        yield* lease.protect({ path, sessionId: manager.getSessionId() })
        return manager
      })
    )
    .pipe(Effect.mapError(toChildError))
  const tracker = processes ?? makeChildProcessTracker()
  const nativeEditTools =
    request.access === 'read-only' || orb !== undefined
      ? []
      : [
          loaded.api.defineTool(
            loaded.api.createBashToolDefinition(request.cwd, {
              operations: tracker.operations,
              commandPrefix: settingsManager.getShellCommandPrefix(),
            })
          ),
          loaded.api.defineTool(
            loaded.api.createWriteToolDefinition(request.cwd, {
              operations: nativeWrites.writeOperations,
            })
          ),
          loaded.api.defineTool(
            loaded.api.createEditToolDefinition(request.cwd, {
              operations: nativeWrites.editOperations,
            })
          ),
        ]
  const customTools = [
    ...(request.access === 'read-only'
      ? [createReviewGitTool(request.cwd, logs, tracker, orb?.git)]
      : nativeEditTools),
    ...(coordinator === undefined ? [] : [createCoordinatorWorkTool(coordinator)]),
  ]
  const tools =
    request.access === 'read-only'
      ? [
          ...READ_ONLY_CHILD_TOOLS,
          ...(request.orb === undefined ? [READ_URL_TOOL] : []),
          CODEMODE_TOOL,
          ...(coordinator === undefined ? [] : ['work']),
        ]
      : [`+${CODEMODE_TOOL}`]
  const created = yield* Effect.tryPromise({
    try: () =>
      loaded.api.createAgentSessionFromServices({
        services,
        sessionManager,
        model: explicitModel,
        tools,
        customTools: customTools.length === 0 ? undefined : customTools,
      }),
    catch: toChildError,
  })
  const { session } = created
  state.session = session
  compaction.bindSession(session)
  const { sessionFile } = session
  if (!sessionFile) return yield* new ChildError({ message: 'Pi did not create a history file' })
  state.sessionFile = sessionFile
  yield* Effect.tryPromise({
    try: () => session.bindExtensions({ mode: 'json' }),
    catch: toChildError,
  })
  const runtime = yield* Effect.try({
    try: () =>
      new loaded.api.AgentSessionRuntime(session, services, async () => {
        throw new Error('Delegated agents cannot replace their conversation')
      }),
    catch: toChildError,
  })
  state.runtime = runtime
  fenceRuntimeDisposal(runtime)
  const { model } = session
  if (!model) return yield* new ChildError({ message: 'Pi did not select a model for this run' })
  const modelText = modelReference(model)
  state.model = modelText
  const initialEffort = session.thinkingLevel
  state.effort = initialEffort
  if (request.effort !== undefined) {
    const effort = session.getAvailableThinkingLevels().find(level => level === request.effort)
    if (effort === undefined)
      return yield* new ChildError({
        message: `Unsupported effort "${request.effort}" for ${modelText}`,
      })
    session.setThinkingLevel(effort)
    state.effort = session.thinkingLevel
  }
  const initialPrompt = yield* resolveInitialPrompt(session, request.skill, request.prompt)
  const resourceContext = makeContext(
    request,
    loaded.packageInfo,
    resources,
    initialPrompt.skill,
    session
  )
  return {
    session,
    runtime,
    initialPrompt,
    resourceContext,
    modelText,
    initialEffort,
    sessionFile,
    returnWork: orb?.returnWork,
  }
})

function skillExpanded(session: Pi.AgentSession, skill: Pi.Skill): boolean {
  const first = session.messages.find(message => message.role === 'user')
  if (first === undefined) return false
  const text =
    typeof first.content === 'string'
      ? first.content
      : first.content.flatMap(part => (part.type === 'text' ? [part.text] : [])).join('')
  return text.startsWith(`<skill name="${skill.name}"`)
}

const runSession = Effect.fnUntraced(
  function* (
    state: ChildState,
    request: ChildRequest,
    send: (message: ChildMessage) => Effect.Effect<void, ChildError>,
    emit: ChildEmitter,
    options: ChildRunOptions
  ) {
    const { signal, coordinator } = options
    const resource = yield* Effect.acquireRelease(
      acquireSession(state, request, options),
      acquired => releaseSession(state, acquired, signal)
    )
    state.managed = true
    yield* Effect.acquireRelease(registerAbortSignal(state, resource.session, signal), cleanup =>
      Effect.sync(() => cleanup?.())
    )
    if (signal?.aborted) return yield* new ChildError({ message: 'Run cancelled during startup' })
    yield* send({
      type: 'ready',
      model: resource.modelText,
      effort: resource.session.thinkingLevel,
      sessionFile: resource.sessionFile,
      resources: resource.resourceContext,
    })
    const safeEmit = (message: ChildMessage): void => {
      try {
        emit(message)
      } catch {}
    }
    let lastProgress = 0
    const activity = makeActivitySender(level => {
      safeEmit({ type: 'activity', ...level })
    })
    let observed = initialActivity
    yield* Effect.acquireRelease(
      Effect.sync(() =>
        resource.session.subscribe(event => {
          if (event.type === 'turn_end') {
            const now = Date.now()
            if (now - lastProgress >= PROGRESS_INTERVAL_MS) {
              lastProgress = now
              try {
                const current = telemetry(resource.session)
                state.telemetry = current
                safeEmit({ type: 'progress', usage: current.usage, context: current.context })
              } catch {}
            }
          }
          const next = reduceActivity(observed, event)
          if (next !== observed) {
            observed = next
            activity.offer(liveLevel(next))
          }
        })
      ),
      cleanup =>
        Effect.sync(() => {
          cleanup()
          activity.stop()
        })
    )
    if (signal?.aborted)
      return yield* new ChildError({ message: 'Run cancelled before sending prompt' })
    const { initialPrompt } = resource
    yield* Effect.tryPromise({
      try: () =>
        resource.session.prompt(initialPrompt.text, {
          expandPromptTemplates: initialPrompt.skill !== undefined,
          source: 'rpc',
        }),
      catch: toChildError,
    })
    if (signal?.aborted) return yield* new ChildError({ message: RUN_CANCELLED })
    if (initialPrompt.skill !== undefined && !skillExpanded(resource.session, initialPrompt.skill))
      return yield* new ChildError({
        message: `Pi did not expand the invocation of skill "${initialPrompt.skill.name}"`,
      })
    if (coordinator !== undefined)
      yield* coordinate(
        resource.session,
        coordinator,
        () => signal?.aborted === true || turnFailed(resource.session)
      ).pipe(Effect.mapError(toChildError))
    if (signal?.aborted) return yield* new ChildError({ message: RUN_CANCELLED })
    const outcome = finalAssistantOutcome(resource.session)
    state.telemetry = telemetry(resource.session)
    if (resource.returnWork === undefined) return outcome
    if (signal?.aborted) return yield* new ChildError({ message: RUN_CANCELLED })
    const runReturn = options.checkWorkspace('write').pipe(
      Effect.andThen(resource.returnWork),
      Effect.catch(error =>
        Effect.succeed<OrbReturn>({ kind: 'failed', reason: errorMessage(error) })
      )
    )
    const returned =
      signal === undefined
        ? yield* runReturn
        : yield* Effect.raceFirst(runReturn, awaitAbort(signal))
    if (signal?.aborted) return yield* new ChildError({ message: RUN_CANCELLED })
    state.orbReturn = returned
    return returned.kind === 'failed' && outcome.error === undefined
      ? { ...outcome, error: `The return from the orb failed: ${returned.reason}` }
      : outcome
  },
  (effect, state) =>
    Effect.tapError(effect, () =>
      Effect.sync(() => {
        if (state.session) state.telemetry = telemetry(state.session)
      })
    ),
  Effect.scoped,
  (effect, state) => Effect.ensuring(effect, disposeUnmanaged(state))
)

function childResult(state: ChildState, text: string, error?: string): ChildResultMessage {
  return {
    type: 'result',
    text,
    ...(error === undefined ? {} : { error }),
    ...state.telemetry,
    ...(state.model === undefined ? {} : { model: state.model }),
    ...(state.effort === undefined ? {} : { effort: state.effort }),
    ...(state.sessionFile === undefined ? {} : { sessionFile: state.sessionFile }),
    ...(state.orbReturn === undefined ? {} : { orbReturn: state.orbReturn }),
  }
}

export const runPiChild = Effect.fn('runPiChild')(function* (
  rawRequest: unknown,
  emit: ChildEmitter,
  options: ChildRunOptions
) {
  const send = syncEmitter(emit)
  const state: ChildState = { managed: false }
  const attempt = yield* Effect.result(
    Effect.gen(function* () {
      const request = yield* validateRequest(rawRequest, options.checkWorkspace, options.signal)
      state.request = request
      return yield* Effect.result(runSession(state, request, send, emit, options))
    })
  )

  let result: ChildResultMessage
  if (attempt._tag === 'Failure') {
    const cancelled = options.signal?.aborted === true
    result = childResult(state, '', cancelled ? RUN_CANCELLED : errorMessage(attempt.failure))
  } else if (attempt.success._tag === 'Failure') {
    const cancelled = options.signal?.aborted === true
    result = childResult(
      state,
      '',
      cancelled ? RUN_CANCELLED : errorMessage(attempt.success.failure)
    )
  } else {
    const outcome = attempt.success.success
    if (outcome.error !== undefined) {
      result = childResult(state, outcome.text, outcome.error)
    } else if (state.shutdownError) {
      result = childResult(
        state,
        outcome.text,
        `Agent did not shut down cleanly: ${errorMessage(state.shutdownError)}`
      )
    } else {
      result = childResult(state, outcome.text)
    }
  }
  yield* send(result)
})
