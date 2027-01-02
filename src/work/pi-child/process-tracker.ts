import { spawn, type ChildProcess } from 'node:child_process'
import { constants as osConstants } from 'node:os'
import type { Writable } from 'node:stream'

import * as Deferred from 'effect/Deferred'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Predicate from 'effect/Predicate'
import * as Result from 'effect/Result'
import * as Schema from 'effect/Schema'
import type * as Pi from '@earendil-works/pi-coding-agent'

import { WorkError } from '../domain.ts'
import { errorText, redactSecrets } from '../../core/error-text.ts'
import type { TecaSession } from '../../core/teca-client.ts'
import { TecaError } from '../../core/teca-client/helpers.ts'
import { makeTecaBashOperations } from '../../workspace/index.ts'
import {
  gitEnvironment as isolatedGitEnvironment,
  gitExecutable,
  resolveIdentityGit,
} from '../../core/git-env.ts'
import {
  killProcessGroup,
  ownedProcesses,
  processGate,
  processGateScript,
  processInfo,
  processTable,
  readOwnedFamily,
  rootIdentityReused,
  signalProcessTree,
  type ObservedProcess,
  type ProcessObservation,
} from '../../core/process-family.ts'

export class ChildError extends Schema.TaggedError<ChildError, { readonly brand: unique symbol }>()(
  'ChildError',
  {
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  }
) {}

export const MAX_GIT_OUTPUT = 64 * 1024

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

export interface ChildLogSink {
  readonly writeStdout: (chunk: Buffer | string) => void
  readonly writeStderr: (chunk: Buffer | string) => void
}

export interface ChildProcessSnapshot {
  readonly processes: readonly ProcessObservation[]
  readonly identityReused: boolean
  readonly sandboxActive?: number
  readonly sandboxDisconnected?: boolean
}

export interface GitResult {
  readonly error?: unknown
  readonly stdout: string
  readonly stderr: string
  readonly truncated: boolean
}

export interface ChildProcessTracker {
  readonly operations: Pi.BashOperations
  readonly bindSandbox: (sandbox: TecaSession, workspace?: string) => void
  readonly runGit: (
    cwd: string,
    args: readonly string[],
    signal: AbortSignal | undefined,
    logs?: ChildLogSink
  ) => Effect.Effect<GitResult>
  readonly snapshot: Effect.Effect<ChildProcessSnapshot, WorkError>
  readonly signalAll: (signal: 'SIGTERM' | 'SIGKILL') => Effect.Effect<string | undefined>
  readonly stopNew: () => void
  readonly awaitLaunches: Effect.Effect<void>
}

interface GitCapture {
  readonly chunks: Buffer[]
  bytes: number
  truncated: boolean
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

export function errorMessage(error: unknown): string {
  return redactSecrets(errorText(error))
}

export function toChildError(error: unknown): ChildError {
  return error instanceof ChildError
    ? error
    : new ChildError({ message: errorMessage(error), cause: error })
}

export function fail(message: string): never {
  throw new ChildError({ message })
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

const killGroup = killProcessGroup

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
  const sandboxExecs = new Set<AbortController>()
  let sandboxSession: TecaSession | undefined
  let sandboxOps: Pi.BashOperations | undefined
  let sandboxDisconnected = false
  let stopping = false

  const sandboxSnapshotFields = () => ({
    ...(sandboxExecs.size > 0 ? { sandboxActive: sandboxExecs.size } : {}),
    ...(sandboxDisconnected ? { sandboxDisconnected: true } : {}),
  })

  const abortSandboxExecs = (): void => {
    for (const controller of sandboxExecs) controller.abort()
  }

  const executeSandboxBash: Pi.BashOperations['exec'] = async (command, cwd, options) => {
    const ops = sandboxOps
    if (ops === undefined) throw new ChildError({ message: 'Sandbox session is not configured' })
    if (stopping)
      throw new ChildError({ message: 'The shell is stopping. The command did not run.' })
    if (options.signal?.aborted) throw new ChildError({ message: 'aborted' })
    const controller = new AbortController()
    const onAbort = () => controller.abort()
    options.signal?.addEventListener('abort', onAbort, { once: true })
    sandboxExecs.add(controller)
    try {
      return await ops.exec(command, cwd, { ...options, signal: controller.signal })
    } catch (cause) {
      if (cause instanceof TecaError && cause.disconnected) sandboxDisconnected = true
      throw cause
    } finally {
      options.signal?.removeEventListener('abort', onAbort)
      sandboxExecs.delete(controller)
    }
  }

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
      Effect.map(outcome => ({ kind: 'exit' as const, outcome }))
    )
    const waitInterrupt = Deferred.await(interrupted).pipe(
      Effect.map(reason => ({ kind: 'interrupt' as const, reason }))
    )
    const outcome = yield* Effect.race(waitExit, waitInterrupt).pipe(
      Effect.flatMap(result => {
        if (result.kind === 'interrupt') {
          return terminateTrackedFamily(entry).pipe(
            Effect.flatMap(state => finishTerminatedFamily(entry, state)),
            Effect.andThen(
              Effect.fail(
                new ChildError({
                  message: result.reason === 'abort' ? 'aborted' : `timeout:${timeout}`,
                })
              )
            )
          )
        }
        return pruneCompletedFamily(entry).pipe(
          Effect.as({
            exitCode:
              result.outcome.code ??
              (result.outcome.signal === null
                ? 1
                : 128 + (osConstants.signals[result.outcome.signal] ?? 0)),
          })
        )
      }),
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
    return outcome
  })

  const executeTrackedGit = Effect.fnUntraced(function* (
    cwd: string,
    args: readonly string[],
    signal: AbortSignal | undefined,
    logs?: ChildLogSink
  ): Effect.fn.Return<GitResult> {
    if (signal?.aborted)
      return {
        error: new ChildError({ message: 'aborted' }),
        stdout: '',
        stderr: '',
        truncated: false,
      }
    if (stopping)
      return {
        error: new ChildError({ message: 'The shell is stopping. The command did not run.' }),
        stdout: '',
        stderr: '',
        truncated: false,
      }
    const stdoutCapture: GitCapture = { chunks: [], bytes: 0, truncated: false }
    const stderrCapture: GitCapture = { chunks: [], bytes: 0, truncated: false }
    const spawned = yield* Effect.result(
      Effect.try({
        try: () => {
          const child = spawn(gitExecutable(), [...SAFE_GIT_OPTIONS, '-C', cwd, ...args], {
            detached: true,
            env: gitEnvironment(),
            stdio: ['ignore', 'pipe', 'pipe'],
          })
          child.stdout?.on('data', (chunk: Buffer | string) => {
            logs?.writeStdout(chunk)
            captureGitChunk(stdoutCapture, chunk)
          })
          child.stderr?.on('data', (chunk: Buffer | string) => {
            logs?.writeStderr(chunk)
            captureGitChunk(stderrCapture, chunk)
          })
          return child
        },
        catch: toChildError,
      })
    )
    if (Result.isFailure(spawned))
      return { error: spawned.failure, stdout: '', stderr: '', truncated: false }
    const child = spawned.success
    const exited = exitOf(child)
    const { pid } = child
    const cleanupChild = (): void => {
      if (pid !== undefined && child.exitCode === null && child.signalCode === null)
        killGroup(pid, 'SIGKILL')
    }
    const interrupted = Deferred.makeUnsafe<void>()
    const onAbort = () => {
      cleanupChild()
      Deferred.doneUnsafe(interrupted, Exit.void)
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    if (signal?.aborted || stopping) onAbort()
    const waitExit = Deferred.await(exited).pipe(
      Effect.map(outcome => ({ kind: 'exit' as const, outcome })),
      Effect.catch(error => Effect.succeed({ kind: 'error' as const, error }))
    )
    const waitAbort = Deferred.await(interrupted).pipe(Effect.as({ kind: 'abort' as const }))
    return yield* Effect.race(waitExit, waitAbort).pipe(
      Effect.flatMap(result => {
        if (result.kind === 'abort') {
          return Effect.sync(cleanupChild).pipe(
            Effect.andThen(
              Deferred.await(exited).pipe(Effect.ignore, Effect.timeoutOption(STOP_WAIT))
            ),
            Effect.map(() => ({
              error: new Error('Git terminated by abort'),
              stdout: capturedGitText(stdoutCapture),
              stderr: capturedGitText(stderrCapture),
              truncated: stdoutCapture.truncated || stderrCapture.truncated,
            }))
          )
        }
        if (result.kind === 'error') {
          return Effect.succeed({
            error: result.error,
            stdout: capturedGitText(stdoutCapture),
            stderr: capturedGitText(stderrCapture),
            truncated: stdoutCapture.truncated || stderrCapture.truncated,
          })
        }
        return Effect.succeed({
          error:
            result.outcome.code === 0
              ? undefined
              : new Error(
                  result.outcome.signal
                    ? `Git terminated by ${result.outcome.signal}`
                    : `Git exited with status ${result.outcome.code}`
                ),
          stdout: capturedGitText(stdoutCapture),
          stderr: capturedGitText(stderrCapture),
          truncated: stdoutCapture.truncated || stderrCapture.truncated,
        })
      }),
      Effect.onInterrupt(() => Effect.sync(cleanupChild)),
      Effect.ensuring(
        Effect.sync(() => {
          signal?.removeEventListener('abort', onAbort)
        })
      )
    )
  })

  const snapshot: Effect.Effect<ChildProcessSnapshot, WorkError> = Effect.gen(function* () {
    const sandboxFields = sandboxSnapshotFields()
    if (families.size === 0) return { processes: [], identityReused: false, ...sandboxFields }
    if (families.size === 1) {
      const [entry] = families
      if (entry === undefined) return { processes: [], identityReused: false, ...sandboxFields }
      const rootExited = entry.child.exitCode !== null || entry.child.signalCode !== null
      const family = yield* readOwnedFamily(
        { pid: entry.root.pid, root: entry.root, known: entry.known },
        { rootExited }
      )
      if (family.reused) return { processes: [], identityReused: true, ...sandboxFields }
      entry.known = family.processes
      if (family.processes.length === 0 && rootExited) families.delete(entry)
      return { processes: family.processes, identityReused: false, ...sandboxFields }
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
    return { processes: [...byPid.values()], identityReused, ...sandboxFields }
  }).pipe(Effect.mapError(cause => new WorkError({ message: errorText(cause), cause })))

  const signalAll = (signal: 'SIGTERM' | 'SIGKILL'): Effect.Effect<string | undefined> =>
    Effect.gen(function* () {
      abortSandboxExecs()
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
        const failure = signalProcessTree(snapped.success.processes, signal)
        if (failure !== undefined) failures.push(failure)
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
      exec: (command, cwd, options) =>
        sandboxOps === undefined
          ? Effect.runPromise(executeBash(command, cwd, options))
          : executeSandboxBash(command, cwd, options),
    },
    bindSandbox: (sandbox, workspace) => {
      if (sandboxSession === sandbox && workspace === undefined) return
      sandboxSession = sandbox
      sandboxOps = makeTecaBashOperations(sandbox, {
        role: 'child',
        ...(workspace === undefined ? {} : { workspace }),
      })
    },
    runGit: executeTrackedGit,
    snapshot,
    signalAll,
    stopNew: () => {
      stopping = true
      abortSandboxExecs()
    },
    awaitLaunches: Effect.suspend(() =>
      Effect.forEach([...launches], Deferred.await, { discard: true, concurrency: 1 }).pipe(
        Effect.timeoutOrElse({ duration: STOP_WAIT, orElse: () => Effect.void })
      )
    ),
  }
}
