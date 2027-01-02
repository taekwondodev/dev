import { flushCompileCache } from 'node:module'
import * as Cause from 'effect/Cause'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Scope from 'effect/Scope'
import type { ExtensionUIContext } from '@earendil-works/pi-coding-agent'
import { errorText } from '../../core/error-text.ts'
import type { PiApi } from '../../core/pi-runtime.ts'
import type { LeadProgramStatus } from '../../core/program-status.ts'
import type { TerminalModule, TerminalModuleSource } from '../../core/terminal-module.ts'
import type { WorkspaceHost, WorkspaceLifecycle } from '../../workspace/index.ts'
import type { CoordinationOptions } from '../../workspace/runtime-coordination.ts'
import { requestCleanup } from '../cleanup-launch.ts'
import { fromPromise, fromSync, type LauncherError } from './cli.ts'
import {
  bindPiRuntimeLifecycle,
  filterToolExpansionStatus,
  installYoloEditorBorder,
  showUpdateNotice,
} from '../pi-hooks.ts'
import { globalPiAgentDir } from '../preferences.ts'
import type { ComposedResources, Profile } from '../profiles.ts'
import type { SessionEnd, SignalCode } from '../session-end.ts'
import {
  interactiveStartup,
  validateDiagnostics,
  type AgentRuntime,
  type RuntimeFactory,
  type SessionGuard,
  type SessionManager,
} from './session-factory.ts'
import type * as LauncherSessionModules from '../session-modules.ts'
import type { PendingUpdate } from '../update-check.ts'

type InteractiveTerminal = NonNullable<
  NonNullable<ConstructorParameters<PiApi['InteractiveMode']>[1]>['terminal']
>

const SWEEP_INTERRUPT_NOTICE =
  'Interrupt received: automatic cleanup, or a confirmed release, runs on until each release already started reaches its recorded result; dev exits 130 after the receipt.'

const quitFailureNotice = (detached: boolean, cause: Cause.Cause<unknown>): string =>
  Cause.hasInterruptsOnly(cause)
    ? `\nThe TUI is closed and its session disposed; ${detached ? 'its checkout access is closed' : 'closing its checkout access was not confirmed, so automatic cleanup rechecks every use'}.\nQuitting was interrupted before automatic cleanup started; nothing was released.\nExit 130: interrupted; no checkout was attempted after the signal.`
    : `\nClosing the session failed (${errorText(Cause.squash(cause))}), so its checkout uses may still be recorded; nothing was cleaned up or released.\nExit 1.`

const unboundQuitFailureNotice = (cause: Cause.Cause<unknown>): string =>
  Cause.hasInterruptsOnly(cause)
    ? '\nQuitting was interrupted.\nExit 130.'
    : `\nClosing the session failed (${errorText(Cause.squash(cause))}).\nExit 1.`

const reported = (effect: Effect.Effect<void>): Effect.Effect<void> =>
  Effect.catchCause(effect, cause =>
    Effect.sync(() => {
      process.stderr.write(`${errorText(Cause.squash(cause))}\n`)
    })
  )

const write = (text: string, stream: NodeJS.WriteStream = process.stdout): Effect.Effect<void> =>
  Effect.sync(() => {
    stream.write(`${text}\n`)
  })

const runInteractive = Effect.fnUntraced(function* (
  api: PiApi,
  runtime: AgentRuntime,
  ending: SessionEnd,
  terminal: InteractiveTerminal | undefined,
  yolo: boolean,
  updateNotice?: {
    readonly update: PendingUpdate
    readonly uiContext: () => ExtensionUIContext | undefined
    readonly tui: TerminalModule | undefined
    readonly formatUpdateNoticeText: typeof LauncherSessionModules.formatUpdateNoticeText
    readonly renderUpdateNoticeLines: typeof LauncherSessionModules.renderUpdateNoticeLines
  }
): Effect.fn.Return<void, LauncherError> {
  const mode = new api.InteractiveMode(runtime, {
    ...interactiveStartup(runtime),
    statusFilter: filterToolExpansionStatus,
    openUrl: null,
    disableBugReport: true,
    ...(terminal === undefined ? {} : { terminal }),
  })
  if (yolo) installYoloEditorBorder(mode, api.theme)
  yield* Effect.raceFirst(
    fromPromise('Pi interactive mode failed', async () => {
      if (updateNotice !== undefined) {
        await mode.init()
        showUpdateNotice(
          mode,
          api,
          updateNotice.update,
          updateNotice.uiContext(),
          updateNotice.tui,
          updateNotice.formatUpdateNoticeText,
          updateNotice.renderUpdateNoticeLines
        )
      }
      await mode.run()
    }),
    ending.requested
  )
  const endedPhase = ending.current().phase
  if (endedPhase === 'quitting' || endedPhase === 'signalled')
    yield* Effect.sync(() => {
      mode.stop()
    })
})

export interface PreparedSession<LeaseError = never> {
  readonly api: PiApi
  readonly createRuntimeFactory: RuntimeFactory
  readonly effectiveCwd: string
  readonly sessions: SessionManager
  readonly profile: Profile
  readonly resources: ComposedResources
  readonly probeRuntime: boolean
  readonly dataHome: string
  readonly installationRoot: string | undefined
  readonly coordination: CoordinationOptions | undefined
  readonly guard: SessionGuard
  readonly workspaceHost: WorkspaceHost | undefined
  readonly workspaceLifecycle: WorkspaceLifecycle | undefined
  readonly activeClose: Effect.Effect<void, unknown>
  readonly closeSandbox?: () => Promise<void>
  readonly releaseLease: Effect.Effect<void, LeaseError>
  readonly readerScope: Scope.Closeable
  readonly terminalModule: TerminalModuleSource
  readonly programStatus: LeadProgramStatus
  readonly sessionModules: typeof LauncherSessionModules
  readonly updateCheck: { readonly pending: PendingUpdate | undefined; readonly due: boolean }
  readonly getUpdateUi: () => ExtensionUIContext | undefined
  readonly exitSignal: { code: SignalCode | undefined } | undefined
  readonly sandboxMode?: 'teca' | 'no-sandbox' | 'broad-root'
}

export const runSessionLifecycle = Effect.fnUntraced(function* <LeaseError>(
  prepared: PreparedSession<LeaseError>
) {
  const {
    api,
    createRuntimeFactory,
    effectiveCwd,
    sessions,
    profile,
    resources,
    probeRuntime,
    dataHome,
    installationRoot,
    coordination,
    guard,
    workspaceHost,
    workspaceLifecycle,
    activeClose,
    closeSandbox,
    releaseLease,
    readerScope,
    terminalModule,
    programStatus,
    sessionModules,
    updateCheck,
    getUpdateUi,
    exitSignal,
    sandboxMode,
  } = prepared
  const {
    fenceRuntimeDisposal,
    formatUpdateNoticeText,
    makeSessionEnd,
    refreshUpdateCheck,
    renderUpdateNoticeLines,
  } = sessionModules
  const pendingUpdate = updateCheck.pending
  const returnCwd = process.cwd()
  const outerScope = yield* Effect.scope
  const ending = makeSessionEnd()
  const recordSignalExit = (code: SignalCode): Effect.Effect<void> =>
    reported(releaseLease.pipe(Effect.orDie)).pipe(
      Effect.andThen(
        Effect.sync(() => {
          process.exitCode = code
          if (exitSignal !== undefined) exitSignal.code = code
        })
      )
    )

  const sessionProgram = Effect.scoped(
    Effect.gen(function* () {
      yield* Effect.acquireRelease(Effect.void, () =>
        activeClose.pipe(
          Effect.ensuring(
            closeSandbox === undefined
              ? Effect.void
              : Effect.promise(() => closeSandbox().catch(() => undefined))
          ),
          Effect.orDie
        )
      )
      const { runtime } = yield* Effect.acquireRelease(
        fromPromise('Cannot create Pi runtime', () =>
          api.createAgentSessionRuntime(createRuntimeFactory, {
            cwd: effectiveCwd,
            agentDir: globalPiAgentDir(),
            sessionManager: sessions,
          })
        ).pipe(
          Effect.map(created =>
            bindPiRuntimeLifecycle(created, {
              fenceCompactionDisposal: fenceRuntimeDisposal,
              parkSessionEnd: ending.parkPiDispose,
              ...(workspaceHost === undefined
                ? {}
                : { bindWorkspaceHost: workspaceHost.bindRuntime }),
              bindSessionGuard: guard.bind,
            })
          )
        ),
        ({ dispose }) => fromPromise('Cannot dispose Pi runtime', dispose).pipe(Effect.orDie)
      )
      yield* fromSync('Pi startup diagnostics failed', () =>
        validateDiagnostics(runtime.services, profile, resources, probeRuntime)
      )

      if (probeRuntime) {
        yield* Effect.sync(() => {
          process.stdout.write('runtime probe: ok\n')
        })
        return
      }
      if ((process.env.PI_OFFLINE ?? '') === '' && updateCheck.due)
        yield* Effect.forkScoped(
          refreshUpdateCheck({
            dataHome,
            ...(installationRoot === undefined ? {} : { installationRoot }),
          }).pipe(Effect.ignore)
        )
      setImmediate(() => flushCompileCache()).unref()
      yield* Scope.provide(outerScope)(ending.watchSignals)
      const tui = terminalModule.current()
      yield* runInteractive(
        api,
        runtime,
        ending,
        tui === undefined ? undefined : programStatus.attach(new tui.ProcessTerminal()),
        sandboxMode === 'no-sandbox',
        pendingUpdate === undefined
          ? undefined
          : {
              update: pendingUpdate,
              uiContext: getUpdateUi,
              tui,
              formatUpdateNoticeText,
              renderUpdateNoticeLines,
            }
      )
    })
  )

  return yield* Effect.gen(function* () {
    yield* Effect.ensuring(sessionProgram, Scope.close(readerScope, Exit.void))
    const ended = ending.current()
    if (ended.phase === 'signalled') {
      yield* recordSignalExit(ended.code)
      return false
    }
    if (ended.phase !== 'quitting') return false
    yield* releaseLease
    yield* Effect.sync(() => {
      try {
        process.chdir(returnCwd)
      } catch {}
    })
    if (workspaceHost !== undefined && workspaceLifecycle !== undefined) {
      const { binding } = workspaceHost.attachment
      const { delegatedCwds } = workspaceHost
      const activeHost = workspaceHost
      const activeLifecycle = workspaceLifecycle
      yield* Effect.uninterruptible(
        Effect.suspend(() => {
          const interruption = ending.beginSweep(SWEEP_INTERRUPT_NOTICE)
          let currentCwd: string | undefined
          try {
            currentCwd = process.cwd()
          } catch {}
          const occupiedPaths = [
            returnCwd,
            ...(currentCwd === undefined ? [] : [currentCwd]),
            binding.conversation.sessionFile,
          ]
          return interruption === undefined
            ? Effect.interrupt
            : Effect.promise(() => import('../quit-runtime.ts')).pipe(
                Effect.flatMap(({ sweepAtQuit }) =>
                  sweepAtQuit(activeLifecycle, {
                    anchorWorkspaceId: binding.workspaceId,
                    delegatedCwds,
                    occupiedPaths,
                    detached: activeHost.isDetached(),
                    proceed: interruption.proceed,
                  })
                )
              )
        })
      )
    }
    requestCleanup(dataHome, 'graceful-exit', coordination)
    return true
  }).pipe(
    Effect.onExit(exit => {
      if (Exit.isSuccess(exit)) return Effect.void
      const ended = ending.current()
      switch (ended.phase) {
        case 'running':
        case 'sweeping':
          return Effect.void
        case 'signalled':
          return (
            Cause.hasInterruptsOnly(exit.cause)
              ? Effect.void
              : write(errorText(Cause.squash(exit.cause)), process.stderr)
          ).pipe(Effect.andThen(recordSignalExit(ended.code)))
        case 'quitting':
          return write(
            workspaceHost === undefined
              ? unboundQuitFailureNotice(exit.cause)
              : quitFailureNotice(workspaceHost.isDetached(), exit.cause)
          )
      }
    })
  )
})
