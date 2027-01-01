import { randomUUID } from 'node:crypto'
import type { BashOperations } from '@earendil-works/pi-coding-agent'
import * as Deferred from 'effect/Deferred'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Result from 'effect/Result'
import type { BashQuietObserver } from '../core/bash-quiet.ts'
import { errorText } from '../core/error-text.ts'
import { TecaError, type TecaSession } from '../core/teca-client.ts'
import { scopedGrantOf, WorkspaceError, type WorkspaceExecutionFact } from './domain.ts'
import { isWithin } from './paths.ts'
import {
  leadShellExecution,
  ShellCommandError,
  type LocalQuietShell,
  type makeWorkspaceShell,
  type WorkspaceAdmission,
  type WorkspaceShell,
} from './shell.ts'

type Report = (fact: WorkspaceExecutionFact) => Effect.Effect<void, WorkspaceError>

const READ_ONLY_GIT_HINT =
  '[sandbox hint] .git is read-only inside the VM sandbox. Do not retry git writes or run ! in bash; ask the user to run it on the host with !git ... (for example: !git add ... && git commit -m "...").'
export const OFFLINE_EGRESS_HINT =
  '[sandbox hint] Network egress is disabled by default inside the VM sandbox. Do not retry or run ! in bash; ask the user to run it on the host with !<cmd>, allowlist the domain in .teca.toml, or restart dev with --no-sandbox.'
export const SIMULATOR_BUSY_HINT =
  '[sandbox hint] iOS Simulator contention or state error. Wrap UI/app/test runs with `teca-sim run -- <cmd>`, parallel logic tests with `teca-sim run --shared -- <cmd>`, or check `teca-sim status`.'

const SIMULATOR_CMD_RE = /\b(?:simctl|xcodebuild)\b/i
const SIMULATOR_OUTPUT_RE =
  /No devices are booted|Unable to boot device in current state|CoreSimulatorService|Unable to lookup in current state:\s*Shutdown|DTXConnection|Multiple devices matched|timed out waiting for simulator lease/i
const SIMULATOR_CONTEXT_RE = /\b(?:simctl|xcodebuild|CoreSimulator|iOS Simulator)\b/i

const TAIL_CAPTURE_BYTES = 8 * 1024
const STOP_WAIT = Duration.seconds(5)

export const tecaFailureHint = (output: string, command?: string): string | undefined => {
  if (
    (/read-only file system/i.test(output) && output.includes('.git')) ||
    (output.includes("Unable to create '") && output.includes('index.lock'))
  )
    return READ_ONLY_GIT_HINT
  if (
    output.includes('Could not resolve host') ||
    output.includes('503 Service Unavailable') ||
    /CONNECT tunnel failed.*503/i.test(output) ||
    output.includes('EAI_AGAIN') ||
    /network is unreachable/i.test(output) ||
    output.includes('Failed to connect')
  )
    return OFFLINE_EGRESS_HINT
  if (
    SIMULATOR_OUTPUT_RE.test(output) ||
    (/Failed to launch/i.test(output) &&
      ((command !== undefined && SIMULATOR_CMD_RE.test(command)) ||
        SIMULATOR_CONTEXT_RE.test(output)))
  )
    return SIMULATOR_BUSY_HINT
  return undefined
}

const appendTail = (current: string, chunk: Buffer): string => {
  const next = current + chunk.toString('utf8')
  return next.length <= TAIL_CAPTURE_BYTES ? next : next.slice(next.length - TAIL_CAPTURE_BYTES)
}

const failure = (message: string) => new ShellCommandError({ message })

export const makeTecaBashOperations = (
  session: TecaSession,
  options?: { readonly getQuietObserver?: () => BashQuietObserver | undefined }
): BashOperations => ({
  exec: async (command, cwd, { onData, signal, timeout, env }) => {
    if (signal?.aborted) throw new Error('aborted')
    const timeoutMs = timeout === undefined ? undefined : timeout * 1000
    if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs <= 0))
      throw new Error('Invalid timeout: must be a finite number of seconds')
    const quiet = options?.getQuietObserver?.()?.track({
      id: randomUUID(),
      command,
      cwd,
      pid: () => undefined,
      sandboxed: true,
    })
    let outputTail = ''
    const forward = (chunk: Buffer) => {
      quiet?.onData()
      outputTail = appendTail(outputTail, chunk)
      onData(chunk)
    }
    const cleanEnv =
      env === undefined
        ? undefined
        : Object.fromEntries(
            Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined)
          )
    try {
      if (!isWithin(session.primaryWorkspace, cwd)) await session.attachWorktree(cwd)
      const result = await session.exec(
        {
          argv: ['/bin/bash', '-c', command],
          cwd,
          ...(cleanEnv === undefined ? {} : { env: cleanEnv }),
          ...(timeoutMs === undefined ? {} : { timeoutMs }),
        },
        {
          onStdout: forward,
          onStderr: forward,
          signal,
        }
      )
      if (result.cancelled) {
        quiet?.finish('cancelled')
        throw new Error('aborted')
      }
      if (result.timedOut) {
        quiet?.finish('timeout')
        throw new Error(`timeout:${timeout}`)
      }
      quiet?.finish('completed')
      if (result.exitCode !== 0) {
        const hint = tecaFailureHint(outputTail, command)
        if (hint !== undefined) onData(Buffer.from(`\n${hint}\n`, 'utf8'))
      }
      return { exitCode: result.exitCode }
    } catch (cause) {
      quiet?.finish(signal?.aborted === true ? 'cancelled' : 'completed')
      throw cause
    }
  },
})

export const makeTecaLocalQuietShell = (session: TecaSession): LocalQuietShell => {
  let quietObserver: BashQuietObserver | undefined
  return {
    operations: makeTecaBashOperations(session, {
      getQuietObserver: () => quietObserver,
    }),
    setQuietObserver: observer => {
      quietObserver = observer
    },
  }
}

export const makeTecaWorkspaceShell = (
  admit: Parameters<typeof makeWorkspaceShell>[0],
  session: TecaSession
): Effect.Effect<WorkspaceShell> =>
  Effect.sync(() => {
    let quietObserver: BashQuietObserver | undefined
    let stopping = false
    const active = new Set<AbortController>()
    const launches = new Set<Deferred.Deferred<void>>()
    const settledExecs = new Set<Deferred.Deferred<void>>()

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
        const resolvedAdmission = yield* (
          admission === undefined ? admit(cwd, leadShellExecution) : Effect.succeed(admission)
        ).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              launches.delete(launching)
              Deferred.doneUnsafe(launching, Exit.void)
            })
          )
        )
        const { attachment, execution, scoped } = resolvedAdmission
        const grant = scopedGrantOf(scoped)
        if (grant === undefined)
          return yield* failure('The checkout changed before start. The command did not run.')
        if (grant instanceof WorkspaceError) return yield* grant
        const report: Report = fact => attachment.reportExecution(grant, fact)
        const notLaunched = (reason: string, cause: ShellCommandError | WorkspaceError) =>
          Effect.ignore(report({ kind: 'launch-failed', reason })).pipe(
            Effect.andThen(Effect.fail(cause))
          )
        if (stopping) return yield* notLaunched('shell stopping before launch', failure('stopping'))
        if (signal?.aborted) return yield* notLaunched('aborted before launch', failure('aborted'))

        yield* report({ kind: 'launch-intent', execution }).pipe(
          Effect.catch(cause => notLaunched('launch intent was not recorded', cause))
        )
        yield* report({ kind: 'started' }).pipe(
          Effect.catch(cause => notLaunched('start was not recorded', cause))
        )

        const controller = new AbortController()
        const settled = Deferred.makeUnsafe<void>()
        active.add(controller)
        settledExecs.add(settled)
        const onOuterAbort = () => controller.abort()
        signal?.addEventListener('abort', onOuterAbort, { once: true })
        const quiet = quietObserver?.track({
          id: randomUUID(),
          command,
          cwd,
          pid: () => undefined,
          sandboxed: true,
        })
        let outputTail = ''
        const forward = (chunk: Buffer) => {
          quiet?.onData()
          outputTail = appendTail(outputTail, chunk)
          onData(chunk)
        }
        const cleanEnv =
          env === undefined
            ? undefined
            : Object.fromEntries(
                Object.entries(env).filter(
                  (entry): entry is [string, string] => entry[1] !== undefined
                )
              )
        let disconnected = false
        const outcome = yield* Effect.tryPromise({
          try: async () => {
            if (!isWithin(session.primaryWorkspace, cwd)) await session.attachWorktree(grant.cwd)
            return session.exec(
              {
                argv: ['/bin/bash', '-c', command],
                cwd,
                ...(cleanEnv === undefined ? {} : { env: cleanEnv }),
                ...(timeoutMs === undefined ? {} : { timeoutMs }),
              },
              {
                onStdout: forward,
                onStderr: forward,
                signal: controller.signal,
              }
            )
          },
          catch: cause => {
            disconnected = cause instanceof TecaError && cause.disconnected
            return failure(errorText(cause))
          },
        }).pipe(
          Effect.result,
          Effect.ensuring(
            Effect.sync(() => {
              signal?.removeEventListener('abort', onOuterAbort)
              active.delete(controller)
              settledExecs.delete(settled)
              Deferred.doneUnsafe(settled, Exit.void)
            })
          )
        )
        if (Result.isFailure(outcome)) {
          const cause = outcome.failure
          quiet?.finish(controller.signal.aborted ? 'cancelled' : 'completed')
          yield* Effect.ignore(
            report(
              disconnected
                ? { kind: 'unknown', reason: `teca session disconnected: ${cause.message}` }
                : {
                    kind: 'quiescent',
                    reason: 'The sandboxed command settled with an RPC error',
                    observedEmpty: true,
                  }
            )
          )
          return yield* cause
        }
        const result = outcome.success
        if (result.cancelled) {
          quiet?.finish('cancelled')
          yield* Effect.ignore(
            report({
              kind: 'quiescent',
              reason: 'The sandboxed command was cancelled over RPC',
              observedEmpty: true,
            })
          )
          return yield* failure('aborted')
        }
        if (result.timedOut) {
          quiet?.finish('timeout')
          yield* Effect.ignore(
            report({
              kind: 'quiescent',
              reason: 'The sandboxed command timed out over RPC',
              observedEmpty: true,
            })
          )
          return yield* failure(`timeout:${timeout}`)
        }
        quiet?.finish('completed')
        yield* Effect.ignore(
          report({
            kind: 'quiescent',
            reason: 'The sandboxed command exited over RPC',
            observedEmpty: true,
          })
        )
        if (result.exitCode !== 0) {
          const hint = tecaFailureHint(outputTail, command)
          if (hint !== undefined) onData(Buffer.from(`\n${hint}\n`, 'utf8'))
        }
        return { exitCode: result.exitCode }
      }).pipe(Effect.ensuring(Effect.suspend(() => unused ?? Effect.void)))
    })

    return {
      operations: {
        exec: (command, cwd, options) => Effect.runPromise(execute(command, cwd, options)),
      },
      withAdmission: (admission, onUnused) => {
        let remaining:
          | { readonly admission: WorkspaceAdmission; readonly onUnused: Effect.Effect<void> }
          | undefined = { admission, onUnused }
        return {
          exec: (command, cwd, options) => {
            const current = remaining
            remaining = undefined
            return Effect.runPromise(execute(command, cwd, options, current))
          },
        }
      },
      setQuietObserver: observer => {
        quietObserver = observer
      },
      live: () => active.size,
      stop: Effect.gen(function* () {
        stopping = true
        yield* Effect.forEach([...launches], Deferred.await, {
          discard: true,
          concurrency: 1,
        }).pipe(Effect.timeoutOrElse({ duration: STOP_WAIT, orElse: () => Effect.void }))
        for (const controller of active) controller.abort()
        yield* Effect.forEach([...settledExecs], Deferred.await, {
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
    } satisfies WorkspaceShell
  })
