import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { constants as osConstants } from 'node:os'
import type { Writable } from 'node:stream'
import type { BashOperations } from '@earendil-works/pi-coding-agent'
import * as Deferred from 'effect/Deferred'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as FiberSet from 'effect/FiberSet'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import type * as Scope from 'effect/Scope'
import type { BashQuietObserver } from '../core/bash-quiet.ts'
import { errorText } from '../core/error-text.ts'
import {
  familySignature,
  processGate,
  processGateScript,
  processInfo,
  observeFamily,
  processTable,
  rootIdentityReused,
  transientRetry,
  type ObservedProcess,
  ownedProcesses,
  type ProcessObservation,
  type TrackedFamily,
} from '../core/process-family.ts'
import {
  scopedGrantOf,
  WorkspaceError,
  type ScopedOutcome,
  type WorkspaceAttachment,
  type WorkspaceExecution,
  type WorkspaceExecutionFact,
} from './domain.ts'

export interface WorkspaceAdmission {
  readonly attachment: WorkspaceAttachment
  readonly execution: WorkspaceExecution
  readonly scoped: ScopedOutcome | undefined
}

export type ShellExecutionOf = (attachment: WorkspaceAttachment) => WorkspaceExecution

export const leadShellExecution = (attachment: WorkspaceAttachment): WorkspaceExecution => ({
  sessionId: attachment.binding.conversation.sessionId,
  taskKey: 'lead-shell',
  attemptId: randomUUID(),
  generation: 'lead',
})

export interface WorkspaceShell {
  readonly operations: BashOperations
  readonly withAdmission: (
    admission: WorkspaceAdmission,
    onUnused: Effect.Effect<void>
  ) => BashOperations
  readonly setQuietObserver: (observer: BashQuietObserver | undefined) => void
  live(): number
  readonly stop: Effect.Effect<void>
}

export class ShellCommandError extends Schema.TaggedError<
  ShellCommandError,
  { readonly brand: unique symbol }
>()('ShellCommandError', { message: Schema.String }) {}

interface ShellExit {
  readonly code: number | null
  readonly signal: NodeJS.Signals | null
}

interface LiveShell {
  readonly child: ChildProcess
  readonly root: ObservedProcess
  known: readonly ProcessObservation[]
  readonly settled: Deferred.Deferred<void>
}

interface Launched {
  readonly child: ChildProcess
  readonly exited: Deferred.Deferred<ShellExit, ShellCommandError>
  readonly shell: LiveShell
  readonly detach: () => void
  readonly aborted: () => boolean
}

type Report = (fact: WorkspaceExecutionFact) => Effect.Effect<void, WorkspaceError>

const OBSERVATION_INTERVAL = Duration.millis(500)
const EXIT_DRAIN_MS = 100
const STOP_WAIT = Duration.seconds(5)
const KILL_RETRY = Duration.millis(100)

const failure = (message: string) => new ShellCommandError({ message })

const processIdentity = (item: ProcessObservation): string => `${item.pid}:${item.birth ?? ''}`

const terminate = Effect.fnUntraced(
  function* (shell: LiveShell) {
    for (;;) {
      const rootExited = shell.child.exitCode !== null || shell.child.signalCode !== null
      const table = yield* Effect.option(processTable)
      if (Option.isNone(table)) {
        if (rootExited) return
        yield* Effect.sync(() => {
          try {
            process.kill(-shell.root.pid, 'SIGKILL')
          } catch {}
        })
        yield* Effect.sleep(KILL_RETRY)
        continue
      }
      const reused = rootIdentityReused(table.value, shell.root, rootExited)
      const grouped = !reused && table.value.some(item => item.group === shell.root.pid)
      const owned = reused
        ? []
        : ownedProcesses(table.value, shell.root.pid, shell.known, shell.root)
      if (owned.length > 0) shell.known = owned
      const identities = new Set(shell.known.map(processIdentity))
      const tracked = table.value.filter(item => identities.has(processIdentity(item)))
      if (!grouped && tracked.length === 0) return
      yield* Effect.sync(() => {
        if (grouped)
          try {
            process.kill(-shell.root.pid, 'SIGKILL')
          } catch {}
        for (const item of tracked)
          try {
            process.kill(item.pid, 'SIGKILL')
          } catch {}
      })
      yield* Effect.sleep(KILL_RETRY)
    }
  },
  Effect.timeoutOrElse({ duration: STOP_WAIT, orElse: () => Effect.void })
)

const exitOf = (child: ChildProcess): Deferred.Deferred<ShellExit, ShellCommandError> => {
  const exited = Deferred.makeUnsafe<ShellExit, ShellCommandError>()
  child.once('error', cause => Deferred.doneUnsafe(exited, Exit.fail(failure(errorText(cause)))))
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

const SHELL_DID_NOT_START = 'the shell did not start'

export const makeWorkspaceShell = Effect.fnUntraced(function* (
  admit: (
    cwd: string,
    executionOf: ShellExecutionOf
  ) => Effect.Effect<WorkspaceAdmission, WorkspaceError>
): Effect.fn.Return<WorkspaceShell, never, Scope.Scope> {
  const observers = yield* FiberSet.make<void>()
  const runInBackground = yield* FiberSet.runtime(observers)()
  const live = new Map<number, LiveShell>()
  const launches = new Set<Deferred.Deferred<void>>()
  let quietObserver: BashQuietObserver | undefined
  let stopping = false

  const observe = Effect.fnUntraced(
    function* (
      report: Report,
      child: ChildProcess,
      shell: LiveShell,
      exited: Deferred.Deferred<ShellExit, ShellCommandError>
    ) {
      let family: TrackedFamily = {
        pid: shell.root.pid,
        root: shell.root,
        known: shell.known,
        reported: familySignature([shell.root]),
      }
      for (;;) {
        let rootExited = child.exitCode !== null || child.signalCode !== null
        if (!rootExited) {
          yield* Effect.ignore(Deferred.await(exited)).pipe(
            Effect.timeoutOrElse({
              duration: OBSERVATION_INTERVAL,
              orElse: () => Effect.void,
            })
          )
          rootExited = child.exitCode !== null || child.signalCode !== null
        }
        family = yield* observeFamily(family, {
          rootExited,
          report: processes =>
            processes.length === 0 ? Effect.void : report({ kind: 'observed', processes }),
        })
        shell.known = family.known
        if (family.known.length === 0) {
          yield* report({
            kind: 'quiescent',
            reason: 'The shell process group and every tracked descendant were observed gone',
            observedEmpty: true,
          }).pipe(Effect.retry(transientRetry))
          return
        }
        if (rootExited) yield* Effect.sleep(OBSERVATION_INTERVAL)
      }
    },
    (effect, report) =>
      effect.pipe(
        Effect.catch(cause =>
          Effect.ignore(
            report({
              kind: 'unknown',
              reason: `Shell process observation was lost: ${cause.message}`,
            })
          )
        )
      )
  )

  const track = (
    report: Report,
    child: ChildProcess,
    root: ObservedProcess,
    exited: Deferred.Deferred<ShellExit, ShellCommandError>
  ): LiveShell => {
    const shell: LiveShell = { child, root, known: [root], settled: Deferred.makeUnsafe<void>() }
    live.set(root.pid, shell)
    runInBackground(
      observe(report, child, shell, exited).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            live.delete(root.pid)
            Deferred.doneUnsafe(shell.settled, Exit.void)
          })
        )
      )
    )
    return shell
  }

  const launch = Effect.fnUntraced(function* (
    command: string,
    cwd: string,
    env: NodeJS.ProcessEnv | undefined,
    signal: AbortSignal | undefined,
    providedAdmission: WorkspaceAdmission | undefined
  ): Effect.fn.Return<Launched, ShellCommandError | WorkspaceError> {
    const { attachment, execution, scoped } =
      providedAdmission ?? (yield* admit(cwd, leadShellExecution))
    const grant = scopedGrantOf(scoped)
    if (grant === undefined)
      return yield* failure('The checkout changed before start. The command did not run.')
    if (grant instanceof WorkspaceError) return yield* grant
    const report: Report = fact => attachment.reportExecution(grant, fact)
    const notLaunched = (reason: string, cause: ShellCommandError | WorkspaceError) =>
      Effect.ignore(report({ kind: 'launch-failed', reason })).pipe(
        Effect.andThen(Effect.fail(cause))
      )
    const refusal = (): string | undefined => {
      if (stopping) return 'this conversation is stopping its commands'
      if (signal?.aborted === true) return 'aborted'
      return undefined
    }
    const early = refusal()
    if (early !== undefined) return yield* notLaunched(`${early} before launch`, failure(early))

    yield* report({ kind: 'launch-intent', execution }).pipe(
      Effect.catch(cause => notLaunched('launch intent was not recorded', cause))
    )
    const child = yield* Effect.try({
      try: () =>
        spawn('/bin/bash', ['-c', processGateScript, 'dev-shell', command], {
          cwd,
          detached: true,
          env: env ?? process.env,
          stdio: ['ignore', 'pipe', 'pipe', 'pipe'],
        }),
      catch: cause => failure(errorText(cause)),
    }).pipe(Effect.catch(cause => notLaunched('the shell could not be spawned', cause)))
    const exited = exitOf(child)
    const { pid } = child
    if (pid === undefined) {
      const outcome = yield* Effect.exit(Deferred.await(exited))
      return yield* notLaunched(
        SHELL_DID_NOT_START,
        Exit.isFailure(outcome)
          ? failure(SHELL_DID_NOT_START)
          : failure('The shell exited before dev could identify it')
      )
    }

    let gateHandle: Writable | undefined
    const killGated = () => {
      try {
        gateHandle?.destroy()
      } catch {}
      if (child.exitCode !== null || child.signalCode !== null) return
      try {
        process.kill(-pid, 'SIGKILL')
      } catch {}
    }
    const captured = yield* Effect.gen(function* () {
      const gate = yield* Effect.try({
        try: () => processGate(child),
        catch: cause => failure(errorText(cause)),
      })
      gateHandle = gate
      const root = yield* processInfo(pid).pipe(Effect.mapError(cause => failure(cause.message)))
      if (root === undefined) return yield* failure('dev could not identify the new shell')
      return { gate, root }
    }).pipe(
      Effect.catch(cause =>
        Effect.sync(killGated).pipe(Effect.andThen(notLaunched(cause.message, cause)))
      )
    )
    const identity = captured.root
    const gate: Writable = captured.gate
    yield* report({ kind: 'spawned', process: identity }).pipe(
      Effect.catch(cause =>
        Effect.gen(function* () {
          killGated()

          yield* report({ kind: 'launch-failed', reason: cause.message }).pipe(
            Effect.andThen(Effect.ignore(Deferred.await(exited))),
            Effect.catch(() => Effect.sync(() => track(report, child, identity, exited)))
          )
          return yield* cause
        })
      )
    )
    let aborted = false
    let shell: LiveShell | undefined
    const onAbort = () => {
      aborted = true
      if (shell === undefined) killGated()
      else runInBackground(terminate(shell))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    const detach = () => signal?.removeEventListener('abort', onAbort)
    yield* Effect.gen(function* () {
      yield* report({ kind: 'started', tracking: 'process' })
      const late = refusal()
      if (late !== undefined) return yield* failure(late)
      gate.end('\n')
    }).pipe(
      Effect.catch(cause =>
        Effect.gen(function* () {
          detach()
          killGated()
          track(report, child, identity, exited)
          yield* Effect.ignore(Deferred.await(exited))
          return yield* cause
        })
      )
    )
    shell = track(report, child, identity, exited)
    return { child, exited, shell, detach, aborted: () => aborted }
  })

  const execute = Effect.fnUntraced(function* (
    command: string,
    cwd: string,
    options: Parameters<BashOperations['exec']>[2],
    provided?: { readonly admission: WorkspaceAdmission; readonly onUnused: Effect.Effect<void> }
  ): Effect.fn.Return<{ exitCode: number }, ShellCommandError | WorkspaceError> {
    let unused = provided?.onUnused
    return yield* Effect.gen(function* () {
      const { onData, signal, timeout, env } = options
      if (signal?.aborted) return yield* failure('aborted')
      const timeoutMs = timeout === undefined ? undefined : timeout * 1000
      if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs <= 0))
        return yield* failure('Invalid timeout: must be a finite number of seconds')
      if (stopping) return yield* failure('The shell is stopping. The command did not run.')
      const launching = Deferred.makeUnsafe<void>()
      launches.add(launching)
      const admission = provided?.admission
      unused = undefined
      const launched = yield* launch(command, cwd, env, signal, admission).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            launches.delete(launching)
            Deferred.doneUnsafe(launching, Exit.void)
          })
        )
      )
      const { child, exited, shell, detach, aborted } = launched
      const quiet = quietObserver?.track({
        id: randomUUID(),
        command,
        cwd,
        pid: () => child.pid,
        root: () => shell.root,
        known: () => shell.known,
        rootExited: () => child.exitCode !== null || child.signalCode !== null,
      })
      const forwardData =
        quiet === undefined
          ? onData
          : (chunk: Buffer) => {
              quiet.onData()
              onData(chunk)
            }
      child.stdout?.on('data', forwardData)
      child.stderr?.on('data', forwardData)
      let timedOut = false
      const timer =
        timeoutMs === undefined
          ? undefined
          : setTimeout(() => {
              timedOut = true
              runInBackground(terminate(shell))
            }, timeoutMs)
      return yield* Deferred.await(exited).pipe(
        Effect.flatMap(outcome => {
          if (aborted()) {
            quiet?.finish('cancelled')
            return Effect.fail(failure('aborted'))
          }
          if (timedOut) {
            quiet?.finish('timeout')
            return Effect.fail(failure(`timeout:${timeout}`))
          }
          quiet?.finish('completed')
          return Effect.succeed({
            exitCode:
              outcome.code ??
              (outcome.signal === null ? 1 : 128 + (osConstants.signals[outcome.signal] ?? 0)),
          })
        }),
        Effect.ensuring(
          Effect.sync(() => {
            if (timer !== undefined) clearTimeout(timer)
            let finalOutcome: 'cancelled' | 'timeout' | 'completed' = 'completed'
            if (aborted()) finalOutcome = 'cancelled'
            else if (timedOut) finalOutcome = 'timeout'
            quiet?.finish(finalOutcome)
            detach()
          })
        )
      )
    }).pipe(Effect.ensuring(Effect.suspend(() => unused ?? Effect.void)))
  })

  const runPromise = Effect.runPromiseWith(yield* Effect.context<never>())
  return {
    operations: {
      exec: (command, cwd, options) => runPromise(execute(command, cwd, options)),
    },
    withAdmission: (admission, onUnused) => {
      let remaining:
        | { readonly admission: WorkspaceAdmission; readonly onUnused: Effect.Effect<void> }
        | undefined = { admission, onUnused }
      return {
        exec: (command, cwd, options) => {
          const current = remaining
          remaining = undefined
          return runPromise(execute(command, cwd, options, current))
        },
      }
    },
    setQuietObserver: observer => {
      quietObserver = observer
    },
    live: () => live.size,
    stop: Effect.gen(function* () {
      stopping = true
      yield* Effect.forEach([...launches], Deferred.await, { discard: true, concurrency: 1 }).pipe(
        Effect.timeoutOrElse({ duration: STOP_WAIT, orElse: () => Effect.void })
      )
      const shells = [...live.values()]
      yield* Effect.forEach(shells, shell => terminate(shell), {
        concurrency: 'unbounded',
        discard: true,
      })
      yield* Effect.forEach(shells, shell => Deferred.await(shell.settled), {
        discard: true,
        concurrency: 1,
      }).pipe(Effect.timeoutOrElse({ duration: STOP_WAIT, orElse: () => Effect.void }))
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          stopping = false
        })
      )
    ),
  }
})

export interface LocalQuietShell {
  readonly operations: BashOperations
  readonly setQuietObserver: (observer: BashQuietObserver | undefined) => void
}

export const makeLocalQuietShell = (): LocalQuietShell => {
  let quietObserver: BashQuietObserver | undefined
  const operations: BashOperations = {
    exec: (command, cwd, { onData, signal, timeout, env }) =>
      new Promise((resolveExec, rejectExec) => {
        if (signal?.aborted) {
          rejectExec(new Error('aborted'))
          return
        }
        const timeoutMs = timeout === undefined ? undefined : timeout * 1000
        if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs <= 0)) {
          rejectExec(new Error('Invalid timeout: must be a finite number of seconds'))
          return
        }
        const child = spawn('/bin/bash', ['-c', command], {
          cwd,
          detached: true,
          env: env ?? process.env,
          stdio: ['ignore', 'pipe', 'pipe'],
        })
        let settled = false
        let aborted = false
        let timedOut = false
        const killTree = () => {
          if (child.pid === undefined) return
          try {
            process.kill(-child.pid, 'SIGKILL')
          } catch {}
        }
        const quiet = quietObserver?.track({
          id: randomUUID(),
          command,
          cwd,
          pid: () => child.pid,
          rootExited: () => child.exitCode !== null || child.signalCode !== null,
        })
        const forwardData =
          quiet === undefined
            ? onData
            : (chunk: Buffer) => {
                quiet.onData()
                onData(chunk)
              }
        child.stdout?.on('data', forwardData)
        child.stderr?.on('data', forwardData)
        const onAbort = () => {
          aborted = true
          killTree()
        }
        signal?.addEventListener('abort', onAbort, { once: true })
        const timer =
          timeoutMs === undefined
            ? undefined
            : setTimeout(() => {
                timedOut = true
                killTree()
              }, timeoutMs)
        const cleanup = (outcome: 'completed' | 'cancelled' | 'timeout') => {
          if (timer !== undefined) clearTimeout(timer)
          signal?.removeEventListener('abort', onAbort)
          quiet?.finish(outcome)
        }
        child.once('error', cause => {
          if (settled) return
          settled = true
          cleanup('cancelled')
          rejectExec(cause)
        })
        child.once('close', (code, sig) => {
          if (settled) return
          settled = true
          if (aborted) {
            cleanup('cancelled')
            rejectExec(new Error('aborted'))
            return
          }
          if (timedOut) {
            cleanup('timeout')
            rejectExec(new Error(`timeout:${timeout}`))
            return
          }
          cleanup('completed')
          resolveExec({
            exitCode: code ?? (sig === null ? 1 : 128 + (osConstants.signals[sig] ?? 0)),
          })
        })
      }),
  }
  return {
    operations,
    setQuietObserver: observer => {
      quietObserver = observer
    },
  }
}
