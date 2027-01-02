import { randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import type { BashOperations } from '@earendil-works/pi-coding-agent'
import * as Deferred from 'effect/Deferred'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Result from 'effect/Result'
import type { BashQuietObserver } from '../core/bash-quiet.ts'
import { errorText } from '../core/error-text.ts'
import type { TecaSession } from '../core/teca-client.ts'
import { TecaError } from '../core/teca-client/helpers.ts'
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

export { hasAppleProjectMarkers } from '../core/teca-client/helpers.ts'

type Report = (fact: WorkspaceExecutionFact) => Effect.Effect<void, WorkspaceError>

export type TecaSandboxHintKind = 'git-ro' | 'offline' | 'simulator' | 'toolchain'

export interface TecaSandboxHint {
  readonly kind: TecaSandboxHintKind
  readonly label: string
  readonly summary: string
  readonly suggestedCommand?: string
  readonly modelText: string
}

export const GIT_HOST_ONLY_HINT =
  '[sandbox hint] This git command requires the host. Re-run only this command with host: true (never pass a leading !).'
const GIT_HOST_ONLY_CHILD_HINT =
  '[sandbox hint] This git command requires the host and cannot run inside the VM sandbox. Stop and report this back to the parent conversation.'
const READ_ONLY_GIT_HINT =
  '[sandbox hint] .git is read-only in the VM. Re-run only the git write with host: true (never pass a leading !).'
const READ_ONLY_GIT_CHILD_HINT =
  '[sandbox hint] .git is read-only inside the VM sandbox. Stop and report this back to the parent conversation so the user can run it on the host.'
export const OFFLINE_EGRESS_HINT =
  '[sandbox hint] Network egress is disabled in the VM. Use read_url for public web pages, docs, or APIs first; otherwise re-run only the network command with host: true (never pass a leading !).'
const OFFLINE_EGRESS_CHILD_HINT =
  '[sandbox hint] Network egress is disabled by default inside the VM sandbox. Use read_url for public web pages, docs, or APIs first; otherwise stop and report this back to the parent conversation so the user can run it on the host.'
export const SIMULATOR_BUSY_HINT =
  '[sandbox hint] iOS Simulator contention or state error. Wrap UI/app/test runs with `teca-sim run -- <cmd>`, parallel logic tests with `teca-sim run --shared -- <cmd>`, or check `teca-sim status`.'

const GIT_HOST_ONLY_RE =
  /teca:\s*(?:git\b.*(?:cannot run inside the VM sandbox|is not allowed in the sandbox|requires host execution|disabled in quarantine|denied by governance)|global git flag(?:\(s\)|s)?.*(?:not allowed|cannot be used)|custom git merge driver is not allowed|inline git URLs? (?:are|is) not allowed in the sandbox|remote\b.*is not configured|.*is not allowed in the sandbox)/i
const TOOLCHAIN_CMD_RE =
  /(?:^|[:\s])(?:\/bin\/bash: (?:line \d+: )?|sh: |zsh: )?(node|npm|npx|xcodebuild|swift|python3|cargo|rg):\s*command not found/i
const SIMULATOR_CMD_RE = /\b(?:simctl|xcodebuild)\b/i
const SIMULATOR_OUTPUT_RE =
  /No devices are booted|Unable to boot device in current state|CoreSimulatorService|Unable to lookup in current state:\s*Shutdown|DTXConnection|Multiple devices matched|timed out waiting for simulator lease/i
const SIMULATOR_CONTEXT_RE = /\b(?:simctl|xcodebuild|CoreSimulator|iOS Simulator)\b/i

const TAIL_CAPTURE_BYTES = 8 * 1024
const STOP_WAIT = Duration.seconds(5)

const singleLineCommand = (command: string | undefined): string | undefined => {
  if (command === undefined) return undefined
  const trimmed = command.trim()
  if (trimmed === '' || trimmed.includes('\n') || trimmed.includes('\r')) return undefined
  return trimmed
}

const isCompoundShellCommand = (command: string | undefined): boolean =>
  command !== undefined && /(?:&&|\|\||[;|])/.test(command)

const hostBangCommand = (command: string | undefined): string | undefined => {
  const line = singleLineCommand(command)
  if (line === undefined) return undefined
  return line.startsWith('!') ? line : `!${line}`
}

const simulatorWrapCommand = (command: string | undefined): string | undefined => {
  const line = singleLineCommand(command)
  if (line === undefined) return undefined
  return /\bteca-sim\b/.test(line) ? line : `teca-sim run -- ${line}`
}

export const classifyTecaFailure = (
  output: string,
  command?: string,
  options?: { readonly role?: 'lead' | 'child' }
): TecaSandboxHint | undefined => {
  const isChild = options?.role === 'child'
  if (GIT_HOST_ONLY_RE.test(output)) {
    const suggestedCommand =
      isChild || isCompoundShellCommand(command) ? undefined : hostBangCommand(command)
    let summary = suggestedCommand === undefined ? 'run on host' : 'run on host:'
    if (isChild) summary = 'report to parent for host run'
    return {
      kind: 'git-ro',
      label: 'git host',
      summary,
      ...(suggestedCommand === undefined ? {} : { suggestedCommand }),
      modelText: isChild ? GIT_HOST_ONLY_CHILD_HINT : GIT_HOST_ONLY_HINT,
    }
  }
  if (
    (/read-only file system/i.test(output) &&
      (output.includes('.git') ||
        output.includes('/Volumes/My Shared Files/git') ||
        (command !== undefined && /\bgit\b/i.test(command)))) ||
    (output.includes("Unable to create '") && output.includes('index.lock'))
  ) {
    const suggestedCommand = isChild ? undefined : hostBangCommand(command)
    let summary = suggestedCommand === undefined ? 'run on host' : 'run on host:'
    if (isChild) summary = 'report to parent for host run'
    return {
      kind: 'git-ro',
      label: '.git ro',
      summary,
      ...(suggestedCommand === undefined ? {} : { suggestedCommand }),
      modelText: isChild ? READ_ONLY_GIT_CHILD_HINT : READ_ONLY_GIT_HINT,
    }
  }
  if (
    output.includes('Could not resolve host') ||
    output.includes('503 Service Unavailable') ||
    /CONNECT tunnel failed.*503/i.test(output) ||
    output.includes('EAI_AGAIN') ||
    /network is unreachable/i.test(output) ||
    output.includes('Failed to connect')
  ) {
    const suggestedCommand = isChild ? undefined : hostBangCommand(command)
    let summary =
      suggestedCommand === undefined
        ? 'try read_url, or run on host'
        : 'try read_url, or run on host:'
    if (isChild) summary = 'use read_url or report to parent'
    return {
      kind: 'offline',
      label: 'offline',
      summary,
      ...(suggestedCommand === undefined ? {} : { suggestedCommand }),
      modelText: isChild ? OFFLINE_EGRESS_CHILD_HINT : OFFLINE_EGRESS_HINT,
    }
  }
  if (
    SIMULATOR_OUTPUT_RE.test(output) ||
    (/Failed to launch/i.test(output) &&
      ((command !== undefined && SIMULATOR_CMD_RE.test(command)) ||
        SIMULATOR_CONTEXT_RE.test(output)))
  ) {
    const suggestedCommand = simulatorWrapCommand(command)
    return {
      kind: 'simulator',
      label: 'sim busy',
      summary: suggestedCommand === undefined ? 'run under teca-sim' : 'run under teca-sim:',
      ...(suggestedCommand === undefined ? {} : { suggestedCommand }),
      modelText: SIMULATOR_BUSY_HINT,
    }
  }
  if (/xcode-select:\s*note:\s*No developer tools were found/i.test(output)) {
    const suggestedCommand = isChild ? undefined : hostBangCommand(command)
    let summary =
      suggestedCommand === undefined
        ? 'Xcode CLT missing in base VM (profile = "default" or host)'
        : 'Xcode CLT missing in base VM (profile = "default" or host):'
    if (isChild) summary = 'Xcode CLT missing in VM; report to parent'
    return {
      kind: 'toolchain',
      label: 'no clt',
      summary,
      ...(suggestedCommand === undefined ? {} : { suggestedCommand }),
      modelText: isChild
        ? '[sandbox hint] Xcode Command Line Tools are not installed in this VM image (base). Stop and report this back to the parent conversation so the user can switch to profile = "default" in .teca.toml or run it on the host.'
        : '[sandbox hint] Xcode Command Line Tools are not installed in this VM image (base). Ask the user to run it on the host with !<cmd>, switch to profile = "default" in .teca.toml, or restart dev with --yolo.',
    }
  }
  const toolchainMatch = TOOLCHAIN_CMD_RE.exec(output)
  if (toolchainMatch?.[1] !== undefined) {
    const tool = toolchainMatch[1]
    return {
      kind: 'toolchain',
      label: `no ${tool}`,
      summary: isChild
        ? `${tool} missing in VM; report to parent`
        : `${tool} missing in VM (.teca.toml or --yolo)`,
      modelText: isChild
        ? `[sandbox hint] Tool \`${tool}\` is not installed in the VM sandbox. Stop and report this back to the parent conversation so the user can install it, update .teca.toml, or run on the host.`
        : `[sandbox hint] Tool \`${tool}\` is not installed in the VM sandbox. Select a profile with it in .teca.toml (or run \`teca init\`), save an image with \`teca save\`, or restart dev with --yolo.`,
    }
  }
  return undefined
}

export const tecaFailureHint = (
  output: string,
  command?: string,
  options?: { readonly role?: 'lead' | 'child' }
): string | undefined => classifyTecaFailure(output, command, options)?.modelText

const appendTail = (current: string, chunk: Buffer): string => {
  const next = current + chunk.toString('utf8')
  return next.length <= TAIL_CAPTURE_BYTES ? next : next.slice(next.length - TAIL_CAPTURE_BYTES)
}

const failure = (message: string) => new ShellCommandError({ message })

const raceAbort = <T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> => {
  if (signal === undefined) return promise
  if (signal.aborted) {
    promise.catch(() => undefined)
    return Promise.reject(new Error('aborted'))
  }
  return new Promise<T>((resolvePromise, rejectPromise) => {
    const onAbort = () => {
      rejectPromise(new Error('aborted'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      value => {
        signal.removeEventListener('abort', onAbort)
        resolvePromise(value)
      },
      (cause: unknown) => {
        signal.removeEventListener('abort', onAbort)
        rejectPromise(cause)
      }
    )
  })
}

const canonicalTargetPath = (path: string): string => {
  const resolved = resolve(path)
  try {
    return realpathSync.native(resolved)
  } catch {
    return resolved
  }
}

export const prepareTecaExec = async (
  session: TecaSession,
  workspace: string,
  signal: AbortSignal | undefined
): Promise<void> => {
  const canonicalPrimary = canonicalTargetPath(session.primaryWorkspace)
  const canonicalTarget = canonicalTargetPath(workspace)
  const info = await raceAbort(session.ensureReady(), signal)
  let target: string | undefined
  if (!isWithin(canonicalPrimary, canonicalTarget)) target = canonicalTarget
  else if (info.shared === true) target = canonicalPrimary
  if (target !== undefined) await raceAbort(session.attachWorktree(target), signal)
}

export const makeTecaBashOperations = (
  session: TecaSession,
  options?: {
    readonly role?: 'lead' | 'child'
    readonly workspace?: string
    readonly getQuietObserver?: () => BashQuietObserver | undefined
  }
): BashOperations => ({
  exec: async (command, cwd, { onData, signal, timeout, env }) => {
    if (signal?.aborted) throw new Error('aborted')
    const timeoutMs = timeout === undefined ? undefined : timeout * 1000
    if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs <= 0))
      throw new Error('Invalid timeout: must be a finite number of seconds')
    let activeRequestId: number | undefined
    const quiet = options?.getQuietObserver?.()?.track({
      id: randomUUID(),
      command,
      cwd,
      pid: () => undefined,
      sandboxed: true,
      inspect: () =>
        activeRequestId === undefined
          ? Promise.resolve(undefined)
          : session.inspectExec(activeRequestId),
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
      await prepareTecaExec(session, options?.workspace ?? cwd, signal)
      const result = await session.exec(
        {
          argv: ['/bin/bash', '-c', command],
          cwd,
          ...(options?.workspace === undefined ? {} : { workspace: options.workspace }),
          ...(cleanEnv === undefined ? {} : { env: cleanEnv }),
          ...(timeoutMs === undefined ? {} : { timeoutMs }),
        },
        {
          onStdout: forward,
          onStderr: forward,
          onRequestId: id => {
            activeRequestId = id
          },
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
        const hint = tecaFailureHint(outputTail, command, { role: options?.role })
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
    const launchAborts = new Set<() => void>()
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
        const controller = new AbortController()
        const onOuterAbort = () => controller.abort()
        let stoppedByShell = false
        let handedOff = false
        const cancelLaunch = () => {
          stoppedByShell = true
          controller.abort()
        }
        const isStopped = () => stopping || stoppedByShell
        signal?.addEventListener('abort', onOuterAbort, { once: true })
        launches.add(launching)
        launchAborts.add(cancelLaunch)
        const admission = provided?.admission
        unused = undefined
        const started = yield* Effect.gen(function* () {
          const resolvedAdmission =
            admission === undefined ? yield* admit(cwd, leadShellExecution) : admission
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
          if (isStopped())
            return yield* notLaunched('shell stopping before launch', failure('stopping'))
          if (signal?.aborted)
            return yield* notLaunched('aborted before launch', failure('aborted'))

          yield* report({ kind: 'launch-intent', execution }).pipe(
            Effect.catch(cause => notLaunched('launch intent was not recorded', cause))
          )
          yield* Effect.tryPromise({
            try: () => prepareTecaExec(session, grant.checkout, controller.signal),
            catch: cause => failure(errorText(cause)),
          }).pipe(
            Effect.catch(cause => {
              if (isStopped())
                return notLaunched('shell stopping before launch', failure('stopping'))
              if (signal?.aborted) return notLaunched('aborted before launch', failure('aborted'))
              return notLaunched(`pre-flight failed: ${cause.message}`, cause)
            })
          )
          if (isStopped())
            return yield* notLaunched('shell stopping before launch', failure('stopping'))
          if (signal?.aborted)
            return yield* notLaunched('aborted before launch', failure('aborted'))

          yield* report({ kind: 'started', tracking: 'rpc' }).pipe(
            Effect.catch(cause => notLaunched('start was not recorded', cause))
          )
          if (isStopped() || signal?.aborted) {
            const reason = isStopped() ? 'stopping' : 'aborted'
            yield* Effect.ignore(
              report({
                kind: 'quiescent',
                reason: `The sandboxed command was ${reason} before RPC dispatch`,
                observedEmpty: true,
              })
            )
            return yield* failure(reason)
          }

          const settled = Deferred.makeUnsafe<void>()
          active.add(controller)
          settledExecs.add(settled)
          handedOff = true
          return { report, settled, checkout: grant.checkout }
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              launchAborts.delete(cancelLaunch)
              launches.delete(launching)
              Deferred.doneUnsafe(launching, Exit.void)
              if (!handedOff) signal?.removeEventListener('abort', onOuterAbort)
            })
          )
        )
        const { report, settled, checkout } = started
        return yield* Effect.gen(function* () {
          let activeRequestId: number | undefined
          const quiet = quietObserver?.track({
            id: randomUUID(),
            command,
            cwd,
            pid: () => undefined,
            sandboxed: true,
            inspect: () =>
              activeRequestId === undefined
                ? Promise.resolve(undefined)
                : session.inspectExec(activeRequestId),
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
            try: () =>
              session.exec(
                {
                  argv: ['/bin/bash', '-c', command],
                  cwd,
                  workspace: checkout,
                  ...(cleanEnv === undefined ? {} : { env: cleanEnv }),
                  ...(timeoutMs === undefined ? {} : { timeoutMs }),
                },
                {
                  onStdout: forward,
                  onStderr: forward,
                  onRequestId: id => {
                    activeRequestId = id
                  },
                  signal: controller.signal,
                }
              ),
            catch: cause => {
              disconnected = cause instanceof TecaError && cause.disconnected
              return failure(errorText(cause))
            },
          }).pipe(Effect.result)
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
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              signal?.removeEventListener('abort', onOuterAbort)
              active.delete(controller)
              settledExecs.delete(settled)
              Deferred.doneUnsafe(settled, Exit.void)
            })
          )
        )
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
        for (const cancel of launchAborts) cancel()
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
